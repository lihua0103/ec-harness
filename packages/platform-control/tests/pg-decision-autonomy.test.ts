/** pg/store 决策包 5 个 + 自主审计/全局停止/退出证据 3 个方法的 PostgreSQL 合同测试：
 *  连真实 PostgreSQL 临时库（dec_<随机>），用例前建库并应用 pg/control-schema.sql，结束后删库。
 *  覆盖 src/pg/store/formation-decision.ts 与 src/pg/store/autonomy-attempts.ts 新增的 8 个方法。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  decisionPackageCompareAndSave, decisionPackageDue, decisionPackageDueOpen, decisionPackageGet,
  decisionPackageInsert, decisionPackageSave,
} from '../src/pg/store/formation-decision.js';
import {
  autonomyAuditAppend, globalStopGet, globalStopSet, launchExitEvidenceGet,
} from '../src/pg/store/autonomy-attempts.js';
import type { DecisionPackageRecord } from '../src/decision-package-store.js';
import type { AutonomyAuditRecord } from '../src/autonomy-audit-store.js';
import type { GlobalStopRecord } from '../src/global-stop-store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = `dec_${randomBytes(4).toString('hex')}`;

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);
const NOW = '2026-01-01T00:00:00.000Z';

let conn: PgConnection;

const packageRecord = (packageId: string, overrides: Partial<DecisionPackageRecord> = {}): DecisionPackageRecord => ({
  packageId,
  runId: 'run-pkg',
  workId: 'work-pkg',
  scenarioId: 'scenario-a',
  subject: 'subject',
  status: 'PENDING',
  level: 1,
  validUntil: null,
  document: JSON.stringify({ routing: { assignees: ['alice'] } }),
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const auditRecord = (eventId: string, overrides: Partial<AutonomyAuditRecord> = {}): AutonomyAuditRecord => ({
  eventId,
  traceId: 'trace-1',
  eventType: 'dispatch',
  tenantId: 'tenant-1',
  actor: 'operator-1',
  action: 'dispatch',
  autonomyLevel: 'A1',
  outcome: 'OK',
  at: NOW,
  document: '{}',
  ...overrides,
});

/** 按错误码断言（PlatformError.code 不在 message 里）。 */
const expectCode = (action: () => unknown, code: string): void => {
  assert.throws(action, (error: unknown) => (error as { code?: string }).code === code);
};

before(() => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    admin.close();
  }
  conn = new PgConnection(DB_URL);
  conn.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
});

after(() => {
  try {
    conn?.close();
  } finally {
    const admin = new PgConnection(connectionString('postgres'));
    try {
      admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    } finally {
      admin.close();
    }
  }
});

test('① decisionPackageInsert：插入可回读，package_id 重复由主键拒绝', () => {
  decisionPackageInsert(conn, packageRecord('pkg-a'));
  const found = decisionPackageGet(conn, 'pkg-a')!;
  assert.equal(found.packageId, 'pkg-a');
  assert.equal(found.workId, 'work-pkg');
  assert.equal(found.validUntil, null);
  // PG 报错文本随 locale 变，按 SQLSTATE 23505（唯一约束冲突）断言。
  assert.throws(
    () => decisionPackageInsert(conn, packageRecord('pkg-a')),
    (error: unknown) => (error as { code?: string }).code === '23505',
  );
});

test('② decisionPackageSave：命中一行返回 true，不存在返回 false 且零写入', () => {
  const saved = decisionPackageSave(conn, {
    ...packageRecord('pkg-a'), status: 'ESCALATED', level: 2, validUntil: '2026-02-01T00:00:00.000Z',
    document: '{"x":1}', updatedAt: '2026-01-02T00:00:00.000Z',
  });
  assert.equal(saved, true);
  const found = decisionPackageGet(conn, 'pkg-a')!;
  assert.equal(found.status, 'ESCALATED');
  assert.equal(found.level, 2);
  assert.equal(found.validUntil, '2026-02-01T00:00:00.000Z');
  assert.equal(found.document, '{"x":1}');
  assert.equal(decisionPackageSave(conn, packageRecord('pkg-missing')), false);
});

test('③ decisionPackageDue：只取未决且已到期，按 valid_until、package_id 升序并受 limit 限制', () => {
  decisionPackageInsert(conn, packageRecord('due-b', { validUntil: '2026-01-05T00:00:00.000Z' }));
  decisionPackageInsert(conn, packageRecord('due-a', { validUntil: '2026-01-05T00:00:00.000Z' }));
  decisionPackageInsert(conn, packageRecord('due-future', { validUntil: '2027-01-01T00:00:00.000Z' }));
  decisionPackageInsert(conn, packageRecord('due-closed', {
    status: 'DECIDED', validUntil: '2026-01-01T00:00:00.000Z',
  }));
  decisionPackageInsert(conn, packageRecord('due-no-valid'));
  const due = decisionPackageDue(conn, '2026-01-06T00:00:00.000Z', 10);
  assert.deepEqual(due.map((item) => item.packageId), ['due-a', 'due-b']);
  assert.equal(decisionPackageDue(conn, '2026-01-06T00:00:00.000Z', 1).length, 1);
  assert.equal(decisionPackageDue(conn, '2025-12-31T00:00:00.000Z', 10).length, 0);
});

test('④ decisionPackageCompareAndSave：CAS 命中返回 SAVED 并整列覆盖', () => {
  decisionPackageInsert(conn, packageRecord('cas-ok'));
  const result = decisionPackageCompareAndSave(conn, {
    ...packageRecord('cas-ok'), status: 'DECIDED', level: 2, document: '{"done":true}',
    updatedAt: '2026-01-03T00:00:00.000Z',
  }, { status: 'PENDING', level: 1 });
  assert.equal(result, 'SAVED');
  const found = decisionPackageGet(conn, 'cas-ok')!;
  assert.equal(found.status, 'DECIDED');
  assert.equal(found.level, 2);
  assert.equal(found.updatedAt, '2026-01-03T00:00:00.000Z');
});

test('⑤ decisionPackageCompareAndSave：状态/层级被改过抛 DECISION_PACKAGE_CHANGED', () => {
  decisionPackageInsert(conn, packageRecord('cas-changed', { status: 'ESCALATED', level: 3 }));
  expectCode(
    () => decisionPackageCompareAndSave(conn, packageRecord('cas-changed'), { status: 'PENDING', level: 1 }),
    'DECISION_PACKAGE_CHANGED',
  );
});

test('⑥ decisionPackageCompareAndSave：行不存在或已到终态抛 DECISION_PACKAGE_CLOSED', () => {
  decisionPackageInsert(conn, packageRecord('cas-closed', { status: 'WITHDRAWN' }));
  expectCode(
    () => decisionPackageCompareAndSave(conn, packageRecord('cas-closed'), { status: 'PENDING', level: 1 }),
    'DECISION_PACKAGE_CLOSED',
  );
  expectCode(
    () => decisionPackageCompareAndSave(conn, packageRecord('cas-absent'), { status: 'PENDING', level: 1 }),
    'DECISION_PACKAGE_CLOSED',
  );
});

test('⑦ decisionPackageDueOpen：未决且 updated_at<=staleBefore，键集分页 after 生效', () => {
  // 先收掉前几个用例留下的未决行，避免它们进入本用例的到期候选。
  conn.prepare("UPDATE decision_packages SET status='DECIDED' WHERE status IN ('PENDING','ESCALATED')").run();
  decisionPackageInsert(conn, packageRecord('open-1', { updatedAt: '2026-01-01T00:00:00.000Z' }));
  decisionPackageInsert(conn, packageRecord('open-2', { updatedAt: '2026-01-01T00:00:00.000Z' }));
  decisionPackageInsert(conn, packageRecord('open-3', { updatedAt: '2026-01-02T00:00:00.000Z' }));
  decisionPackageInsert(conn, packageRecord('open-new', { updatedAt: '2026-02-01T00:00:00.000Z' }));
  const first = decisionPackageDueOpen(conn, '2026-01-10T00:00:00.000Z', null, 2);
  assert.deepEqual(first.map((item) => item.packageId), ['open-1', 'open-2']);
  const second = decisionPackageDueOpen(conn, '2026-01-10T00:00:00.000Z', {
    updatedAt: first[1].updatedAt, packageId: first[1].packageId,
  }, 2);
  assert.deepEqual(second.map((item) => item.packageId), ['open-3']);
});

test('⑧ globalStopSet：写入后 globalStopGet 能读到，覆盖整行并带回确认人', () => {
  const record: GlobalStopRecord = {
    active: true, epoch: 5, triggeredBy: 'op-1', triggeredAt: NOW, releasedBy: null, releasedAt: null,
  };
  globalStopSet(conn, record);
  const stopped = globalStopGet(conn);
  assert.equal(stopped.active, true);
  assert.equal(stopped.epoch, 5);
  assert.equal(stopped.triggeredBy, 'op-1');
  globalStopSet(conn, {
    active: false, epoch: 6, triggeredBy: 'op-1', triggeredAt: NOW, releasedBy: 'op-2', releasedAt: NOW,
    confirmationBy: 'op-3',
  });
  const released = globalStopGet(conn);
  assert.equal(released.active, false);
  assert.equal(released.epoch, 6);
  assert.equal(released.releasedBy, 'op-2');
  assert.equal(released.confirmationBy, 'op-3');
});

test('⑨ autonomyAuditAppend：返回库内 sequence，event_id 重复幂等返回既有 sequence', () => {
  const first = autonomyAuditAppend(conn, auditRecord('ev-1'));
  const second = autonomyAuditAppend(conn, auditRecord('ev-2'));
  assert.ok(first > 0);
  assert.equal(second, first + 1);
  const replay = autonomyAuditAppend(conn, auditRecord('ev-1', { outcome: 'IGNORED' }));
  assert.equal(replay, first);
  const counted = conn.prepare('SELECT COUNT(*) AS count FROM autonomy_audit_events').get() as { count: unknown };
  assert.equal(Number(counted.count), 2);
  const stored = conn.prepare('SELECT outcome FROM autonomy_audit_events WHERE event_id=?').get('ev-1') as {
    outcome: unknown;
  };
  assert.equal(String(stored.outcome), 'OK');
});

test('⑩ launchExitEvidenceGet：三态解码（1/0/NULL），不存在返回 undefined', () => {
  const insert = conn.prepare(
    `INSERT INTO launch_exit_evidence(launch_id,run_id,exit_scope,process_tree_exited,evidence_ref,observed_at)
     VALUES(?,?,?,?,?,?)`,
  );
  insert.run('launch-yes', 'run-1', 'process-tree', 1, 'ref-1', NOW);
  insert.run('launch-no', 'run-1', 'process-tree', 0, null, NOW);
  insert.run('launch-unknown', 'run-1', 'process-tree', null, null, NOW);
  assert.equal(launchExitEvidenceGet(conn, 'launch-yes')!.processTreeExited, true);
  assert.equal(launchExitEvidenceGet(conn, 'launch-yes')!.evidenceRef, 'ref-1');
  assert.equal(launchExitEvidenceGet(conn, 'launch-no')!.processTreeExited, false);
  assert.equal(launchExitEvidenceGet(conn, 'launch-no')!.evidenceRef, null);
  assert.equal(launchExitEvidenceGet(conn, 'launch-unknown')!.processTreeExited, null);
  assert.equal(launchExitEvidenceGet(conn, 'launch-missing'), undefined);
});
