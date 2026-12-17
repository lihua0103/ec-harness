// 决定包裁决结果回写：用内存库建 decision_audit 表 + 假 Run 端口，覆盖批准写放行依据、重复通知
// 不重写、无 runId 不动、被拒取消排队中的 Run、被拒但 Run 已运行不取消、到期 reject 取消与 hold 不取消。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { RunState, WaitPolicy } from '@ec-clinical/platform-runtime';
import { applyDecisionSchema } from '../src/decision-schema.js';
import { decisionAuditAppend, type DecisionAuditRecord } from '../src/decision-store.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  DECISION_EXPIRED_REASON,
  DECISION_EXPIRY_ACTOR,
  DECISION_PACKAGE_REJECTED_REASON,
  EXPIRED_RUN_CANCELLED_AUDIT,
  REJECTED_IN_FLIGHT_AUDIT,
  REJECTED_RUN_CANCELLED_AUDIT,
  onPackageDecided,
  onPackageExpired,
  type DecisionOutcomeCancel,
  type DecisionOutcomePorts,
  type DecisionOutcomeRun,
  type DecidedOutcomePackage,
  type ExpiredOutcomePackage,
} from '../src/autonomy/decision-outcome.js';

const T0 = '2026-01-01T00:00:00.000Z';

/** 假 Run 端口：内存表 + 取消记录 + 操作审计流；clock 由 setNow 推进；transactions 记事务包裹次数。 */
interface FakePorts {
  ports: DecisionOutcomePorts;
  db: PgConnection;
  runs: Map<string, DecisionOutcomeRun>;
  cancels: DecisionOutcomeCancel[];
  audits: { actor: string; action: string; target: string; details: unknown }[];
  transactions: number;
  setNow(now: string): void;
}

/** 建内存库并只建决策两张表，再包一层假 Run 端口；调用方负责 close。 */
const fakePorts = (t: TestContext, options: { runs?: Record<string, DecisionOutcomeRun>; transaction?: boolean } = {}): FakePorts => {
  const db = openFixtureDb(t);
  applyDecisionSchema(db);
  const runs = new Map<string, DecisionOutcomeRun>(
    Object.entries(options.runs ?? { 'run-1': { state: 'QUEUED', workId: 'work-1', revision: 3 } }),
  );
  const cancels: DecisionOutcomeCancel[] = [];
  const audits: { actor: string; action: string; target: string; details: unknown }[] = [];
  let now = T0;
  let transactions = 0;
  const ports: DecisionOutcomePorts = {
    runOf: (runId) => runs.get(runId),
    appendDecisionAudit: (record: DecisionAuditRecord) => decisionAuditAppend(db, record),
    // 查重只认未拒绝的放行依据：被拒行不是「已写过的放行依据」。
    findApproval: (packageId) => {
      const row = db
        .prepare("SELECT sequence FROM decision_audit WHERE correlation_id=? AND action='run.create' AND rejected=0 ORDER BY sequence ASC LIMIT 1")
        .get(packageId);
      return row === undefined ? undefined : { sequence: Number(row.sequence) };
    },
    cancelRun: (input) => {
      const run = runs.get(input.runId);
      if (run === undefined || run.state !== 'QUEUED') return false;
      cancels.push(input);
      runs.set(input.runId, { ...run, state: 'CANCELLED', revision: run.revision + 1 });
      return true;
    },
    audit: (actor, action, target, details) => { audits.push({ actor, action, target, details }); },
    ...(options.transaction === false ? {} : {
      transaction: <T>(action: () => T): T => {
        transactions++;
        return action();
      },
    }),
    now: () => now,
  };
  return { ports, db, runs, cancels, audits, get transactions() { return transactions; }, setNow: (next) => { now = next; } };
};

/** 一条已批准的包；runId 可用 null 覆盖成无归属包。 */
const decided = (overrides: Partial<DecidedOutcomePackage> = {}): DecidedOutcomePackage => ({
  packageId: 'pkg-1',
  runId: 'run-1',
  workId: 'work-1',
  scenarioId: 'triage',
  level: 0,
  decision: { outcome: 'approve', actor: 'u1', at: T0 },
  ...overrides,
});

/** 一条到期的包。 */
const expired = (overrides: Partial<ExpiredOutcomePackage> = {}): ExpiredOutcomePackage => ({
  packageId: 'pkg-1',
  runId: 'run-1',
  workId: 'work-1',
  scenarioId: 'triage',
  level: 0,
  ...overrides,
});

/** 审计行全量读出（按 sequence 升序）。 */
const auditRows = (db: PgConnection): Array<Record<string, unknown>> =>
  db.prepare('SELECT * FROM decision_audit ORDER BY sequence ASC').all() as Array<Record<string, unknown>>;

const rejectPolicy: WaitPolicy = { levelTimeoutSeconds: [60, 600, 3600], onExpiry: 'reject' };
const holdPolicy: WaitPolicy = { levelTimeoutSeconds: [60, 600, 3600], onExpiry: 'hold' };

test('批准写一条 run.create 放行依据，各字段与派发门口径一致', (t) => {
  const fake = fakePorts(t);
  try {
    const result = onPackageDecided(fake.ports, { package: decided() });
    assert.equal(result.action, 'APPROVAL_RECORDED');
    const rows = auditRows(fake.db);
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.equal(row.action, 'run.create');
    assert.equal(row.rejected, 0);
    assert.equal(row.run_id, 'run-1');
    assert.equal(row.work_id, 'work-1');
    assert.equal(row.scenario_id, 'triage');
    assert.equal(row.autonomy_level, 'A1');
    assert.equal(row.reason, 'HUMAN_APPROVED');
    assert.equal(row.correlation_id, 'pkg-1');
    assert.equal(row.created_at, T0);
    assert.deepEqual(JSON.parse(String(row.basis)), ['HUMAN_APPROVED', 'DECISION_PACKAGE:pkg-1']);
    assert.deepEqual(result, { action: 'APPROVAL_RECORDED', sequence: Number(row.sequence) });
    assert.equal(fake.audits.length, 1);
    assert.equal(fake.audits[0]!.action, 'DECISION_PACKAGE_APPROVAL_RECORDED');
    assert.equal(fake.audits[0]!.target, 'run-1');
    assert.equal(fake.cancels.length, 0);
  } finally {
    closeFixtureDb(fake.db);
  }
});

test('同一包重复通知不写第二条放行依据', (t) => {
  const fake = fakePorts(t);
  try {
    const first = onPackageDecided(fake.ports, { package: decided() });
    const second = onPackageDecided(fake.ports, { package: decided() });
    assert.equal(first.action, 'APPROVAL_RECORDED');
    assert.deepEqual(second, { action: 'NONE' });
    assert.equal(auditRows(fake.db).length, 1);
    assert.equal(fake.audits.length, 1);
  } finally {
    closeFixtureDb(fake.db);
  }
});

test('包没有 runId 时什么都不做', (t) => {
  const fake = fakePorts(t);
  try {
    const approve = onPackageDecided(fake.ports, { package: decided({ runId: null }) });
    const reject = onPackageDecided(fake.ports, {
      package: decided({ runId: null, decision: { outcome: 'reject', actor: 'u1', at: T0 } }),
    });
    const due = onPackageExpired(fake.ports, { package: expired({ runId: null }), waitPolicy: rejectPolicy });
    assert.deepEqual(approve, { action: 'NONE' });
    assert.deepEqual(reject, { action: 'NONE' });
    assert.deepEqual(due, { action: 'NONE' });
    assert.equal(auditRows(fake.db).length, 0);
    assert.equal(fake.audits.length, 0);
    assert.equal(fake.cancels.length, 0);
    assert.equal(fake.runs.get('run-1')!.state, 'QUEUED');
  } finally {
    closeFixtureDb(fake.db);
  }
});

test('包被拒时取消仍在排队的 Run 并记操作审计', (t) => {
  const fake = fakePorts(t);
  try {
    const result = onPackageDecided(fake.ports, {
      package: decided({ decision: { outcome: 'reject', actor: 'u2', at: T0 } }),
    });
    assert.deepEqual(result, { action: 'RUN_CANCELLED' });
    assert.equal(fake.cancels.length, 1);
    assert.equal(fake.cancels[0]!.runId, 'run-1');
    assert.equal(fake.cancels[0]!.reason, DECISION_PACKAGE_REJECTED_REASON);
    assert.equal(fake.cancels[0]!.actor, 'u2');
    assert.equal(fake.cancels[0]!.at, T0);
    assert.equal(fake.cancels[0]!.expectedRevision, 3);
    assert.equal(fake.runs.get('run-1')!.state, 'CANCELLED');
    assert.equal(fake.audits.length, 1);
    assert.equal(fake.audits[0]!.action, REJECTED_RUN_CANCELLED_AUDIT);
    assert.equal(fake.audits[0]!.target, 'run-1');
    assert.equal(auditRows(fake.db).length, 0);
    // 重复通知不再取消（Run 已离开 QUEUED）。
    const again = onPackageDecided(fake.ports, {
      package: decided({ decision: { outcome: 'reject', actor: 'u2', at: T0 } }),
    });
    assert.deepEqual(again, { action: 'NONE', runState: 'CANCELLED' });
    assert.equal(fake.cancels.length, 1);
    assert.equal(fake.audits.length, 1);
  } finally {
    closeFixtureDb(fake.db);
  }
});

test('包被拒但 Run 已在运行时不取消，只留一条执行中拒绝审计并返回当前状态', (t) => {
  const fake = fakePorts(t, { runs: { 'run-1': { state: 'RUNNING', workId: 'work-1', revision: 7 } } });
  try {
    const result = onPackageDecided(fake.ports, {
      package: decided({ decision: { outcome: 'reject', actor: 'u2', at: T0 } }),
    });
    assert.deepEqual(result, { action: 'NONE', runState: 'RUNNING' });
    assert.equal(fake.cancels.length, 0);
    assert.equal(fake.runs.get('run-1')!.state, 'RUNNING');
    // 执行中拒绝不再零审计：至少一条执行中拒绝事实，带 Run 当时状态。
    assert.equal(fake.audits.length, 1);
    assert.equal(fake.audits[0]!.action, REJECTED_IN_FLIGHT_AUDIT);
    assert.equal(fake.audits[0]!.target, 'run-1');
    const details = fake.audits[0]!.details as Record<string, unknown>;
    assert.equal(details.runId, 'run-1');
    assert.equal(details.packageId, 'pkg-1');
    assert.equal(details.runState, 'RUNNING');
    assert.equal(auditRows(fake.db).length, 0, '执行中拒绝不写放行依据');
  } finally {
    closeFixtureDb(fake.db);
  }
});

test('到期且 onExpiry=reject 时取消排队中的 Run，原因 DECISION_EXPIRED', (t) => {
  const fake = fakePorts(t);
  try {
    fake.setNow('2026-01-01T02:00:00.000Z');
    const result = onPackageExpired(fake.ports, { package: expired(), waitPolicy: rejectPolicy });
    assert.deepEqual(result, { action: 'RUN_CANCELLED' });
    assert.equal(fake.cancels.length, 1);
    assert.equal(fake.cancels[0]!.reason, DECISION_EXPIRED_REASON);
    assert.equal(fake.cancels[0]!.actor, DECISION_EXPIRY_ACTOR);
    assert.equal(fake.cancels[0]!.at, '2026-01-01T02:00:00.000Z');
    assert.equal(fake.audits.length, 1);
    assert.equal(fake.audits[0]!.action, EXPIRED_RUN_CANCELLED_AUDIT);
    // 包上带 actor 时记该主体。
    const other = fakePorts(t);
    try {
      onPackageExpired(other.ports, { package: expired({ packageId: 'pkg-2', actor: 'scheduler' }), waitPolicy: rejectPolicy });
      assert.equal(other.cancels[0]!.actor, 'scheduler');
    } finally {
      closeFixtureDb(other.db);
    }
  } finally {
    closeFixtureDb(fake.db);
  }
});

test('到期且 onExpiry=hold 时不取消，零写入', (t) => {
  const fake = fakePorts(t);
  try {
    const result = onPackageExpired(fake.ports, { package: expired(), waitPolicy: holdPolicy });
    assert.deepEqual(result, { action: 'NONE' });
    assert.equal(fake.cancels.length, 0);
    assert.equal(fake.audits.length, 0);
    assert.equal(auditRows(fake.db).length, 0);
    assert.equal(fake.runs.get('run-1')!.state, 'QUEUED');
    // Run 已离开队列时同样不取消。
    fake.runs.set('run-1', { state: 'SUCCEEDED' as RunState, workId: 'work-1', revision: 9 });
    const after = onPackageExpired(fake.ports, { package: expired(), waitPolicy: rejectPolicy });
    assert.deepEqual(after, { action: 'NONE', runState: 'SUCCEEDED' });
    assert.equal(fake.cancels.length, 0);
  } finally {
    closeFixtureDb(fake.db);
  }
});

test('查重只认 rejected=0 的放行依据：同包已有被拒行仍写放行依据', (t) => {
  const fake = fakePorts(t);
  try {
    // 同包号先落一条 rejected=1 的行：它不是放行依据，不能挡住批准。
    decisionAuditAppend(fake.db, {
      runId: 'run-1',
      action: 'run.create',
      scenarioId: 'triage',
      autonomyLevel: 'A1',
      rejected: true,
      reason: 'HUMAN_APPROVAL_REQUIRED',
      basis: JSON.stringify(['HUMAN_APPROVAL_ABSENT']),
      correlationId: 'pkg-1',
      createdAt: T0,
    });
    const result = onPackageDecided(fake.ports, { package: decided() });
    assert.equal(result.action, 'APPROVAL_RECORDED');
    const approvals = auditRows(fake.db).filter((row) => Number(row.rejected) === 0);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]!.correlation_id, 'pkg-1');
  } finally {
    closeFixtureDb(fake.db);
  }
});

test('端口提供 transaction 时放行依据与操作审计同事务提交', (t) => {
  const fake = fakePorts(t);
  try {
    const result = onPackageDecided(fake.ports, { package: decided() });
    assert.equal(result.action, 'APPROVAL_RECORDED');
    assert.equal(fake.transactions, 1, '两步写入包进同一事务');
    assert.equal(auditRows(fake.db).length, 1);
    assert.equal(fake.audits.length, 1);
    // 端口没有 transaction 时退回顺序执行，结果不变。
    const plain = fakePorts(t, { transaction: false });
    try {
      assert.equal(onPackageDecided(plain.ports, { package: decided() }).action, 'APPROVAL_RECORDED');
      assert.equal(plain.transactions, 0);
      assert.equal(auditRows(plain.db).length, 1);
      assert.equal(plain.audits.length, 1);
    } finally {
      closeFixtureDb(plain.db);
    }
  } finally {
    closeFixtureDb(fake.db);
  }
});

test('tenantId 从入参透传进操作审计，缺省记 default', (t) => {
  const fake = fakePorts(t);
  try {
    onPackageDecided(fake.ports, { package: decided(), tenantId: 'org-7' });
    const details = fake.audits[0]!.details as Record<string, unknown>;
    assert.equal(details.tenantId, 'org-7');
    const plain = fakePorts(t);
    try {
      onPackageDecided(plain.ports, { package: decided() });
      const fallback = plain.audits[0]!.details as Record<string, unknown>;
      assert.equal(fallback.tenantId, 'default');
    } finally {
      closeFixtureDb(plain.db);
    }
  } finally {
    closeFixtureDb(fake.db);
  }
});
