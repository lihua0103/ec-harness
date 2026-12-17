// 决定包缺陷回归：并发裁决比对写入、到期候选键集分页、开包按目录定层级、到期后零写入、
// 写库与审计同事务、审计事件要素齐全、坏行带码错误。
// 存储两条用内存 sqlite 建真实模块表；流程五条用内存假端口。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformStore } from '../src/store.js';
import {
  decisionPackageCompareAndSave,
  decisionPackageDueOpen,
  decisionPackageGet,
  decisionPackageInsert,
  decisionPackageSave,
  type DecisionPackageRecord,
  type DecisionPackageStatus,
} from '../src/decision-package-store.js';
import {
  advanceDueDecisionPackages,
  decideDecisionPackage,
  openDecisionPackage,
  reassignDecisionPackage,
  withdrawDecisionPackage,
  type DecisionPackageFlowPorts,
} from '../src/autonomy/decision-package-flow.js';
import type { BuildDecisionPackageInput, PostHolderDirectory } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../src/registry.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();

const TERMINAL: readonly DecisionPackageStatus[] = ['DECIDED', 'EXPIRED', 'WITHDRAWN'];

const platformCode = (code: string) => (error: unknown): boolean =>
  error instanceof PlatformError && error.code === code;

const recordOf = (packageId: string, patch: Partial<DecisionPackageRecord> = {}): DecisionPackageRecord => ({
  packageId,
  runId: 'run-1',
  workId: null,
  scenarioId: 'triage',
  subject: '是否放量',
  status: 'PENDING',
  level: 0,
  validUntil: at(7200),
  document: '{}',
  createdAt: T0,
  updatedAt: T0,
  ...patch,
});

/** 在临时库上建真实存储表并跑一个用例；退出时关库、删目录。 */
const withStoreDb = (body: (db: PgConnection) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-package-fixes-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = store.db;
      try {
        body(db);
      } finally {
        closeFixtureDb(db);
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('compare-and-save lets only the first of two decisions win and reports the loser as CLOSED', (t) => {
  withStoreDb((db) => {
    decisionPackageInsert(db, recordOf('pkg-1'));
    const decided = recordOf('pkg-1', { status: 'DECIDED', document: '{"decided":true}', updatedAt: at(30) });
    assert.equal(decisionPackageCompareAndSave(db, decided, { status: 'PENDING', level: 0 }), 'SAVED');
    // 第二个裁决者仍按读到的 PENDING/0 写入：命中 0 行，重读发现已是终态。
    assert.throws(
      () => decisionPackageCompareAndSave(db, decided, { status: 'PENDING', level: 0 }),
      platformCode('DECISION_PACKAGE_CLOSED'),
    );
    // 行不存在同样按 CLOSED 报。
    assert.throws(
      () => decisionPackageCompareAndSave(db, recordOf('pkg-missing'), { status: 'PENDING', level: 0 }),
      platformCode('DECISION_PACKAGE_CLOSED'),
    );
    assert.equal(decisionPackageGet(db, 'pkg-1')?.document, '{"decided":true}');
  });
});

test('compare-and-save reports a non-terminal concurrent level change as CHANGED without writing', (t) => {
  withStoreDb((db) => {
    decisionPackageInsert(db, recordOf('pkg-1'));
    assert.equal(decisionPackageSave(db, recordOf('pkg-1', { status: 'ESCALATED', level: 1, updatedAt: at(60) })), true);
    assert.throws(
      () => decisionPackageCompareAndSave(
        db,
        recordOf('pkg-1', { status: 'DECIDED', document: '{"mine":true}', updatedAt: at(70) }),
        { status: 'PENDING', level: 0 },
      ),
      platformCode('DECISION_PACKAGE_CHANGED'),
    );
    const stored = decisionPackageGet(db, 'pkg-1');
    assert.equal(stored?.status, 'ESCALATED');
    assert.equal(stored?.level, 1);
    assert.equal(stored?.document, '{}');
  });
});

test('the due-open page picks up an old open package without a validity and pages by key set', (t) => {
  withStoreDb((db) => {
    const old = '2025-12-31T00:00:00.000Z';
    decisionPackageInsert(db, recordOf('pkg-a', { validUntil: null, updatedAt: old }));
    decisionPackageInsert(db, recordOf('pkg-b', { status: 'ESCALATED', updatedAt: at(1) }));
    // 终态、刚更新过的行都不进候选。
    decisionPackageInsert(db, recordOf('pkg-c', { status: 'DECIDED', updatedAt: old }));
    decisionPackageInsert(db, recordOf('pkg-d', { updatedAt: at(600) }));

    const first = decisionPackageDueOpen(db, at(300), null, 1);
    assert.deepEqual(first.map((row) => row.packageId), ['pkg-a']);
    const second = decisionPackageDueOpen(db, at(300), { updatedAt: first[0]!.updatedAt, packageId: 'pkg-a' }, 1);
    assert.deepEqual(second.map((row) => row.packageId), ['pkg-b']);
    assert.deepEqual(decisionPackageDueOpen(db, at(300), { updatedAt: second[0]!.updatedAt, packageId: 'pkg-b' }, 5), []);
  });
});

test('a corrupt status column is reported as DECISION_PACKAGE_DOCUMENT_INVALID', (t) => {
  // 真表上有 CHECK 约束，坏行只可能来自库外写入或旧 schema；这里用同列形状的无约束表复现解码路径。
  const db = openFixtureDb(t);
  try {
    db.exec(`CREATE TABLE decision_packages(package_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, work_id TEXT,
      scenario_id TEXT NOT NULL, subject TEXT NOT NULL, status TEXT NOT NULL, level INTEGER NOT NULL,
      valid_until TEXT, document TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    db.prepare(`INSERT INTO decision_packages VALUES('pkg-bad','run-1',NULL,'triage','s','BROKEN',0,NULL,'{}',?,?)`)
      .run(T0, T0);
    assert.throws(() => decisionPackageGet(db, 'pkg-bad'), platformCode('DECISION_PACKAGE_DOCUMENT_INVALID'));
  } finally {
    closeFixtureDb(db);
  }
});

/** 假端口：行表、审计流、事务边界与可控目录；compareAndSave / transaction / duePage 按开关装配。 */
interface FakeFlow {
  ports: DecisionPackageFlowPorts;
  rows: Map<string, DecisionPackageRecord>;
  audits: Record<string, unknown>[];
  events: string[];
  duePages: { staleBefore: string; after: { updatedAt: string; packageId: string } | null }[];
  setDirectory(directory: PostHolderDirectory[]): void;
  setNow(now: string): void;
}

const directoryWith = (post: string[], projectOwner: string[], platformOwner: string[]): PostHolderDirectory[] => [
  { postId: 'post-x', holders: post, transitional: false },
  { postId: 'project-owner', holders: projectOwner, transitional: false },
  { postId: 'platform-owner', holders: platformOwner, transitional: false },
];

const fakeFlow = (options: {
  compareAndSave?: boolean;
  transaction?: boolean;
  duePage?: boolean;
  auditThrows?: boolean;
  saveMutates?: boolean;
} = {}): FakeFlow => {
  const rows = new Map<string, DecisionPackageRecord>();
  const audits: Record<string, unknown>[] = [];
  const events: string[] = [];
  const duePages: FakeFlow['duePages'] = [];
  let directory = directoryWith(['u1'], ['po1'], ['plat1']);
  const members = ['u1', 'po1', 'plat1'];
  let now = T0;
  const openRows = (): DecisionPackageRecord[] => [...rows.values()]
    .filter((row) => row.status === 'PENDING' || row.status === 'ESCALATED');
  const ports: DecisionPackageFlowPorts = {
    insert(record) { events.push('insert'); rows.set(record.packageId, record); },
    save(record) {
      events.push('save');
      if (!rows.has(record.packageId)) return false;
      // saveMutates 模拟并发写入者：落库的不是调用方这份记录。
      rows.set(record.packageId, options.saveMutates === true
        ? { ...record, status: 'WITHDRAWN' }
        : record);
      return true;
    },
    get(packageId) { return rows.get(packageId); },
    due(_now, limit) { return openRows().slice(0, limit); },
    routing() { return { directory, projectMembers: members, now }; },
    audit(event) {
      events.push('audit');
      if (options.auditThrows === true) throw new PlatformError('AUTONOMY_AUDIT_EVENT_INVALID', 'audit down');
      audits.push(event as Record<string, unknown>);
    },
  };
  if (options.compareAndSave === true) {
    ports.compareAndSave = (record, expected) => {
      events.push('compareAndSave');
      const current = rows.get(record.packageId);
      if (current === undefined || TERMINAL.includes(current.status)) {
        throw new PlatformError('DECISION_PACKAGE_CLOSED', record.packageId);
      }
      if (current.status !== expected.status || current.level !== expected.level) {
        throw new PlatformError('DECISION_PACKAGE_CHANGED', record.packageId);
      }
      rows.set(record.packageId, record);
      return 'SAVED';
    };
  }
  if (options.transaction === true) {
    ports.transaction = <T>(action: () => T): T => {
      const snapshot = new Map(rows);
      const auditCount = audits.length;
      events.push('begin');
      try {
        const result = action();
        events.push('commit');
        return result;
      } catch (error) {
        rows.clear();
        for (const [id, row] of snapshot) rows.set(id, row);
        audits.length = auditCount;
        events.push('rollback');
        throw error;
      }
    };
  }
  if (options.duePage === true) {
    ports.duePage = (staleBefore, after, limit) => {
      duePages.push({ staleBefore, after });
      const candidates = openRows()
        .filter((row) => row.updatedAt <= staleBefore)
        .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt)
          || left.packageId.localeCompare(right.packageId));
      const rest = after === null
        ? candidates
        : candidates.filter((row) => row.updatedAt > after.updatedAt
          || (row.updatedAt === after.updatedAt && row.packageId > after.packageId));
      return rest.slice(0, limit);
    };
  }
  return {
    ports,
    rows,
    audits,
    events,
    duePages,
    setDirectory(next) { directory = next; },
    setNow(next) { now = next; },
  };
};

const baseInput = (
  packageId = 'pkg-1',
  overrides: Partial<BuildDecisionPackageInput> = {},
): BuildDecisionPackageInput => ({
  packageId,
  subject: '是否按对齐口径放量',
  scenarioId: 'triage',
  evidence: [{ ref: 'knowledge:kb-1@2', label: '口径说明' }, { ref: 'artifact:deadbeef01' }],
  options: [{ id: 'opt-a', summary: '维持现状' }, { id: 'opt-b', summary: '放量一档' }],
  recommendation: 'opt-b',
  counterEvidence: [{ ref: 'run:run-9/steps/1.json' }],
  rejectedOptions: [],
  validUntil: at(7200),
  waitPolicy: { levelTimeoutSeconds: [60, 600, 3600], onExpiry: 'hold' },
  routing: { postId: 'post-x', assignees: ['u1'] },
  createdAt: T0,
  ...overrides,
});

test('opening takes the qualified holders of the post instead of the caller assignees', (t) => {
  const flow = fakeFlow();
  const pkg = openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  assert.equal(pkg.status, 'PENDING');
  assert.equal(pkg.routing.level, 0);
  assert.deepEqual(pkg.routing.assignees, ['u1']);
});

test('opening escalates to the first level with a qualified holder and records earlier levels', (t) => {
  const flow = fakeFlow();
  flow.setDirectory(directoryWith([], ['po1'], ['plat1']));
  const pkg = openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  assert.equal(pkg.status, 'ESCALATED');
  assert.equal(pkg.routing.level, 1);
  assert.deepEqual(pkg.routing.assignees, ['po1']);
  assert.equal(pkg.routing.escalatedAt.length, 2);
  assert.equal(flow.rows.get('pkg-1')?.level, 1);
});

test('opening with no qualified holder at any level throws NO_QUALIFIED_ROUTE and writes nothing', (t) => {
  const flow = fakeFlow();
  flow.setDirectory(directoryWith([], [], []));
  assert.throws(
    () => openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null }),
    platformCode('NO_QUALIFIED_ROUTE'),
  );
  assert.equal(flow.rows.size, 0);
  assert.deepEqual(flow.audits, []);
});

test('an explicit manual dispatch keeps the caller assignee', (t) => {
  const flow = fakeFlow();
  const input = baseInput('pkg-manual', {
    routing: {
      postId: 'post-x',
      assignees: ['manual-1'],
      manualDispatch: { actor: 'boss', at: T0, reason: 'MANUAL_DISPATCH' },
    } as BuildDecisionPackageInput['routing'],
  });
  const pkg = openDecisionPackage(flow.ports, { ...input, runId: 'run-1', workId: null });
  assert.deepEqual(pkg.routing.assignees, ['manual-1']);
});

test('decide, withdraw and reassign refuse an overdue package before the kernel and write nothing', (t) => {
  const flow = fakeFlow();
  openDecisionPackage(flow.ports, { ...baseInput('pkg-exp', { validUntil: at(120) }), runId: 'run-1', workId: null });
  const before = { ...flow.rows.get('pkg-exp')! };
  assert.throws(
    () => decideDecisionPackage(flow.ports, 'pkg-exp', { outcome: 'approve', actor: 'u1', note: '', at: at(120) }),
    platformCode('DECISION_PACKAGE_EXPIRED'),
  );
  assert.throws(
    () => withdrawDecisionPackage(flow.ports, 'pkg-exp', { actor: 'u1', at: at(120) }),
    platformCode('DECISION_PACKAGE_EXPIRED'),
  );
  assert.throws(
    () => reassignDecisionPackage(flow.ports, 'pkg-exp', { actor: 'boss', at: at(121), assignee: 'po1' }),
    platformCode('DECISION_PACKAGE_EXPIRED'),
  );
  assert.deepEqual(flow.rows.get('pkg-exp'), before);
  assert.deepEqual(flow.audits.map((event) => event.type), ['DECISION_PACKAGE_OPENED']);
});

test('open and decide write the row and the audit inside one transaction', (t) => {
  const flow = fakeFlow({ transaction: true, compareAndSave: true });
  openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  assert.deepEqual(flow.events, ['begin', 'insert', 'audit', 'commit']);
  decideDecisionPackage(flow.ports, 'pkg-1', { outcome: 'approve', actor: 'u1', note: '同意', at: at(30) });
  assert.deepEqual(flow.events.slice(4), ['begin', 'compareAndSave', 'audit', 'commit']);
  assert.equal(flow.events.includes('save'), false);
});

test('a failing audit rolls the whole transaction back', (t) => {
  const flow = fakeFlow({ transaction: true, auditThrows: true });
  assert.throws(
    () => openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null }),
    platformCode('AUTONOMY_AUDIT_EVENT_INVALID'),
  );
  assert.equal(flow.rows.size, 0);
  assert.equal(flow.events.at(-1), 'rollback');
});

test('without compareAndSave the write is re-read and a concurrent change reports CHANGED', (t) => {
  const flow = fakeFlow({ saveMutates: true });
  openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  assert.throws(
    () => decideDecisionPackage(flow.ports, 'pkg-1', { outcome: 'approve', actor: 'u1', note: '', at: at(30) }),
    platformCode('DECISION_PACKAGE_CHANGED'),
  );
  assert.deepEqual(flow.audits.map((event) => event.type), ['DECISION_PACKAGE_OPENED']);
});

test('audit events carry the package object, evidence, basis, outcome, action, level and actor', (t) => {
  const flow = fakeFlow();
  openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  const opened = flow.audits[0]!;
  assert.deepEqual(opened.object, { kind: 'decision-package', id: 'pkg-1', version: '0' });
  assert.deepEqual(opened.evidenceRefs, ['knowledge:kb-1@2', 'artifact:deadbeef01', 'run:run-9/steps/1.json']);
  assert.deepEqual(opened.basis, ['knowledge:kb-1@2', 'artifact:deadbeef01']);
  assert.equal(opened.outcome, 'PENDING');
  assert.equal(opened.action, 'OPEN');
  assert.equal(opened.level, 'A1');
  decideDecisionPackage(flow.ports, 'pkg-1', { outcome: 'approve', actor: 'u1', note: '同意', at: at(30) });
  const decided = flow.audits[1]!;
  assert.equal(decided.outcome, 'APPROVE');
  assert.equal(decided.action, 'DECIDE');
  assert.equal(decided.actor, 'u1');
});

test('advance pages the due candidates by key set when the port offers duePage', (t) => {
  const flow = fakeFlow({ duePage: true });
  openDecisionPackage(flow.ports, { ...baseInput('pkg-a', { validUntil: at(120) }), runId: 'run-1', workId: null });
  openDecisionPackage(flow.ports, { ...baseInput('pkg-b', { validUntil: at(120) }), runId: 'run-1', workId: null });
  openDecisionPackage(flow.ports, { ...baseInput('pkg-c', { validUntil: at(120) }), runId: 'run-1', workId: null });
  flow.setNow(at(180));
  assert.deepEqual(advanceDueDecisionPackages(flow.ports, at(180), 1), { advanced: 0, expired: 3, unchanged: 0 });
  // limit=1 时每页一行，末页取空即停：共 4 次分页调用，游标逐页推进到本页最后一行。
  assert.equal(flow.duePages.length, 4);
  assert.equal(flow.duePages[0]?.staleBefore, at(179));
  assert.equal(flow.duePages[0]?.after, null);
  assert.deepEqual(flow.duePages[1]?.after, { updatedAt: T0, packageId: 'pkg-a' });
  assert.deepEqual(flow.duePages[2]?.after, { updatedAt: T0, packageId: 'pkg-b' });
  assert.deepEqual(flow.duePages[3]?.after, { updatedAt: T0, packageId: 'pkg-c' });
  assert.deepEqual([...flow.rows.values()].map((row) => row.status), ['EXPIRED', 'EXPIRED', 'EXPIRED']);
});
