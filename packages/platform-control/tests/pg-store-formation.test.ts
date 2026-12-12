/** 队形与决策的 PostgreSQL 移植合同测试：连真实 PostgreSQL（测试库 ecpgfrm_test），覆盖
 *  src/pg/store/formation-decision.ts 的 18 个方法。每个用例前重建库并应用 pg/control-schema.sql。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  decisionAuditAppend, decisionAuditLatestForRun, decisionPackageGet, decisionPackageListByRun,
  decisionPackageListForAssignee, decisionPackageQuery, decisionPolicyForScenario,
  decisionPolicyGetActive, decisionPolicyPut, formationAttemptByRun, formationAttemptInsert,
  formationAttemptSettle, formationGet, formationHandoffAppend, formationInsert,
  formationLatestByWork, formationListActive, formationStepUpdate,
} from '../src/pg/store/formation-decision.js';
import type { FormationRecord, FormationStepRecord } from '../src/formation-store.js';
import type { DecisionPolicyRecord } from '../src/decision-store.js';
import type { DecisionPackageRecord } from '../src/decision-package-store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = 'ecpgfrm_test';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);

const NOW = '2026-01-01T00:00:00.000Z';

let conn: PgConnection;

const resetDatabase = (): void => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    admin.exec(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    admin.close();
  }
  const fresh = new PgConnection(DB_URL);
  try {
    fresh.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
  } finally {
    fresh.close();
  }
};

const formation = (formationId: string, workId: string, createdAt = NOW): FormationRecord => ({
  formationId,
  workId,
  runId: `run-${formationId}`,
  scenarioId: 'scenario-a',
  formationKind: 'sequential',
  planRevision: 1,
  state: 'ACTIVE',
  planId: `plan-${formationId}`,
  planVersion: 1,
  maxConcurrency: 2,
  degradable: '{}',
  degradations: '[]',
  resolutions: '[]',
  cancelRequested: 0,
  initiatedBy: 'operator-1',
  initiatorKind: 'operator',
  createdAt,
  updatedAt: createdAt,
});

const step = (formationId: string, stepId: string, position: number, dependsOn: string[] = []): FormationStepRecord => ({
  formationId,
  stepId,
  roleId: 'role-a',
  kind: 'work',
  dependsOn,
  position,
  state: 'PENDING',
  attempts: 0,
  updatedAt: NOW,
});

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

/** 决定包插入不在本批方法里，测试直接写行。 */
const insertPackage = (record: DecisionPackageRecord): void => {
  conn.prepare(
    `INSERT INTO decision_packages(package_id,run_id,work_id,scenario_id,subject,status,level,valid_until,document,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    record.packageId, record.runId, record.workId, record.scenarioId, record.subject, record.status,
    record.level, record.validUntil, record.document, record.createdAt, record.updatedAt,
  );
};

const policy = (policyId: string, overrides: Partial<DecisionPolicyRecord> = {}): DecisionPolicyRecord => ({
  policyId,
  scope: 'global',
  version: 1,
  status: 'active',
  document: JSON.stringify({ schema: 'dsh.decision-policy/1', version: 1, entries: [] }),
  createdBy: 'operator-1',
  createdAt: NOW,
  ...overrides,
});

before(() => {
  resetDatabase();
  conn = new PgConnection(DB_URL);
});

after(() => {
  conn?.close();
});

test('① formationInsert + formationGet：头行与步骤按 position 读回', () => {
  formationInsert(conn, formation('f-1', 'work-1'), [
    step('f-1', 's-b', 2, ['s-a']),
    step('f-1', 's-a', 1),
  ]);
  const snapshot = formationGet(conn, 'f-1');
  assert.ok(snapshot);
  assert.equal(snapshot!.formation.formationId, 'f-1');
  assert.equal(snapshot!.formation.initiatedBy, 'operator-1');
  assert.equal(snapshot!.steps.length, 2);
  assert.deepEqual(snapshot!.steps.map((item) => item.stepId), ['s-a', 's-b']);
  assert.deepEqual(snapshot!.steps[1].dependsOn, ['s-a']);
});

test('② formationGet 不存在返回 undefined', () => {
  assert.equal(formationGet(conn, 'f-missing'), undefined);
});

test('③ formationLatestByWork：同 work 取 created_at 最新', () => {
  formationInsert(conn, formation('f-2-old', 'work-2', '2026-01-01T00:00:00.000Z'), [step('f-2-old', 's-a', 1)]);
  formationInsert(conn, formation('f-2-new', 'work-2', '2026-02-01T00:00:00.000Z'), [step('f-2-new', 's-a', 1)]);
  assert.equal(formationLatestByWork(conn, 'work-2')!.formation.formationId, 'f-2-new');
  assert.equal(formationLatestByWork(conn, 'work-missing'), undefined);
});

test('④ formationListActive：只列仍有非终态步骤的队形', () => {
  formationInsert(conn, formation('f-active', 'work-3'), [step('f-active', 's-a', 1)]);
  formationInsert(conn, formation('f-done', 'work-3'), [step('f-done', 's-a', 1)]);
  conn.prepare("UPDATE formation_steps SET state='DONE' WHERE formation_id='f-done'").run();
  const ids = formationListActive(conn).map((item) => item.formation.formationId);
  assert.ok(ids.includes('f-active'));
  assert.ok(!ids.includes('f-done'));
});

test('⑤ formationStepUpdate：改状态与 activeRunId，未命中返回 false', () => {
  assert.equal(formationStepUpdate(conn, 'f-1', 's-a', { state: 'RUNNING', activeRunId: 'run-x', updatedAt: NOW }), true);
  const snapshot = formationGet(conn, 'f-1')!;
  assert.equal(snapshot.steps[0].state, 'RUNNING');
  assert.equal(snapshot.steps[0].activeRunId, 'run-x');
  assert.equal(formationStepUpdate(conn, 'f-1', 's-missing', { state: 'DONE', updatedAt: NOW }), false);
});

test('⑥ formationHandoffAppend：追加后可按 work 关联查到；重复键被 UNIQUE 拒绝', () => {
  formationHandoffAppend(conn, {
    handoffId: 'h-1', formationId: 'f-1', fromStep: 's-a', toStep: 's-b', runId: 'run-h',
    artifactDigest: 'digest-1', revision: 'r1', createdAt: NOW,
  });
  const rows = conn
    .prepare('SELECT h.* FROM formation_handoffs h JOIN formations f ON f.formation_id=h.formation_id WHERE f.work_id=?')
    .all('work-1');
  assert.equal(rows.length, 1);
  assert.equal(String(rows[0].handoff_id), 'h-1');
  assert.throws(() => formationHandoffAppend(conn, {
    handoffId: 'h-2', formationId: 'f-1', fromStep: 's-a', toStep: 's-b', runId: 'run-h',
    revision: 'r1', createdAt: NOW,
  }), /duplicate key|unique|唯一约束/i);
});

test('⑦ formationAttemptInsert + formationAttemptByRun：未结算回读 outcome=null', () => {
  formationAttemptInsert(conn, {
    formationId: 'f-1', stepId: 's-a', attempt: 1, runId: 'run-attempt-1',
    outcome: null, claimedAt: NOW, settledAt: null,
  });
  const found = formationAttemptByRun(conn, 'run-attempt-1');
  assert.ok(found);
  assert.equal(found!.attempt, 1);
  assert.equal(found!.outcome, null);
  assert.equal(found!.settledAt, null);
  assert.equal(formationAttemptByRun(conn, 'run-missing'), undefined);
});

test('⑧ formationAttemptSettle：只在未结算时写入，二次结算返回 false', () => {
  assert.equal(formationAttemptSettle(conn, 'f-1', 's-a', 1, 'DONE', '2026-01-02T00:00:00.000Z'), true);
  const settled = formationAttemptByRun(conn, 'run-attempt-1')!;
  assert.equal(settled.outcome, 'DONE');
  assert.equal(settled.settledAt, '2026-01-02T00:00:00.000Z');
  assert.equal(formationAttemptSettle(conn, 'f-1', 's-a', 1, 'FAILED', NOW), false);
  assert.equal(formationAttemptByRun(conn, 'run-attempt-1')!.outcome, 'DONE');
  assert.equal(formationAttemptSettle(conn, 'f-1', 's-a', 9, 'DONE', NOW), false);
});

test('⑨ decisionPolicyPut + decisionPolicyGetActive：同 scope 只留一条 active', () => {
  decisionPolicyPut(conn, policy('p-g1'));
  decisionPolicyPut(conn, policy('p-g2', { version: 2 }));
  const active = decisionPolicyGetActive(conn, 'global');
  assert.ok(active);
  assert.equal(active!.policyId, 'p-g2');
  const actives = conn.prepare("SELECT * FROM decision_policies WHERE scope='global' AND status='active'").all();
  assert.equal(actives.length, 1);
  assert.equal(decisionPolicyGetActive(conn, 'scenario', 'scenario-missing'), undefined);
});

test('⑩ decisionPolicyPut：retired 记录不动现役策略', () => {
  decisionPolicyPut(conn, policy('p-retired', { status: 'retired', version: 3 }));
  assert.equal(decisionPolicyGetActive(conn, 'global')!.policyId, 'p-g2');
});

test('⑪ decisionPolicyGetActive：scenario 与 global 各自独立', () => {
  decisionPolicyPut(conn, policy('p-s1', { scope: 'scenario', scenarioId: 'scenario-a' }));
  decisionPolicyPut(conn, policy('p-s2', { scope: 'scenario', scenarioId: 'scenario-a', version: 2 }));
  assert.equal(decisionPolicyGetActive(conn, 'scenario', 'scenario-a')!.policyId, 'p-s2');
  assert.equal(decisionPolicyGetActive(conn, 'global')!.policyId, 'p-g2');
});

test('⑫ decisionPolicyForScenario：scenario active 优先，缺省回退 global', () => {
  assert.equal(decisionPolicyForScenario(conn, 'scenario-a')!.version, 1);
  assert.equal(decisionPolicyForScenario(conn, 'scenario-b')!.version, 1);
  assert.equal(decisionPolicyForScenario(conn, 'scenario-b')!.entries.length, 0);
});

test('⑬ decisionAuditAppend 返回递增 sequence，decisionAuditLatestForRun 只取未拒绝的最新一条', () => {
  const first = decisionAuditAppend(conn, {
    runId: 'run-audit', action: 'dispatch', autonomyLevel: 'A1', rejected: false, basis: 'basis-1', createdAt: NOW,
  });
  const second = decisionAuditAppend(conn, {
    runId: 'run-audit', action: 'dispatch', autonomyLevel: 'A1', rejected: true, basis: 'basis-2', createdAt: NOW,
  });
  assert.ok(second > first);
  const latest = decisionAuditLatestForRun(conn, 'run-audit', 'dispatch');
  assert.ok(latest);
  assert.equal(latest!.basis, 'basis-1');
  assert.equal(latest!.rejected, false);
  assert.equal(decisionAuditLatestForRun(conn, 'run-audit', 'other-action'), undefined);
});

test('⑭ decisionPackageGet + decisionPackageListByRun：按 created_at、package_id 升序', () => {
  insertPackage(packageRecord('pkg-2', { createdAt: '2026-01-02T00:00:00.000Z' }));
  insertPackage(packageRecord('pkg-1', { createdAt: '2026-01-01T00:00:00.000Z' }));
  insertPackage(packageRecord('pkg-3', { runId: 'run-other' }));
  assert.equal(decisionPackageGet(conn, 'pkg-2')!.packageId, 'pkg-2');
  assert.equal(decisionPackageGet(conn, 'pkg-missing'), undefined);
  assert.deepEqual(decisionPackageListByRun(conn, 'run-pkg').map((item) => item.packageId), ['pkg-1', 'pkg-2']);
});

test('⑮ decisionPackageQuery：status/assignee 组合筛选与 total 语义', () => {
  insertPackage(packageRecord('pkg-decided', {
    runId: 'run-decided', status: 'DECIDED', document: JSON.stringify({ routing: { assignees: ['alice'] } }),
  }));
  insertPackage(packageRecord('pkg-bob', { document: JSON.stringify({ routing: { assignees: ['bob'] } }) }));
  insertPackage(packageRecord('pkg-bad-json', { document: 'not-json' }));
  const openAlice = decisionPackageQuery(conn, { status: 'OPEN', assignee: 'alice', limit: 10, offset: 0 });
  assert.deepEqual(openAlice.items.map((item) => item.packageId).sort(), ['pkg-1', 'pkg-2', 'pkg-3']);
  assert.equal(openAlice.total, 3);
  const all = decisionPackageQuery(conn, { limit: 10, offset: 0 });
  assert.equal(all.total, 6);
  assert.equal(all.items.length, 6);
  const paged = decisionPackageQuery(conn, { limit: 2, offset: 1 });
  assert.equal(paged.total, 6);
  assert.equal(paged.items.length, 2);
  assert.throws(() => decisionPackageQuery(conn, { limit: 0, offset: 0 }), /DECISION_PACKAGE_QUERY_INVALID|limit/);
  assert.throws(() => decisionPackageQuery(conn, { limit: 10, offset: -1 }), /DECISION_PACKAGE_QUERY_INVALID|offset/);
});

test('⑯ decisionPackageQuery：workId 与 runId 条件叠加', () => {
  const page = decisionPackageQuery(conn, { runId: 'run-pkg', workId: 'work-pkg', limit: 10, offset: 0 });
  assert.equal(page.total, 4);
  assert.equal(decisionPackageQuery(conn, { runId: 'run-pkg', workId: 'work-none', limit: 10, offset: 0 }).total, 0);
});

test('⑰ decisionPackageListForAssignee：未决且候选含该人，valid_until 为 NULL 的排最前', () => {
  insertPackage(packageRecord('pkg-late', { validUntil: '2026-03-01T00:00:00.000Z' }));
  const page = decisionPackageListForAssignee(conn, 'alice', 10, 0);
  assert.equal(page.total, 4);
  assert.equal(page.items[0].validUntil, null);
  assert.equal(page.items[page.items.length - 1].packageId, 'pkg-late');
  assert.ok(!page.items.some((item) => item.packageId === 'pkg-decided'));
  assert.equal(decisionPackageListForAssignee(conn, 'nobody', 10, 0).total, 0);
});

test('⑱ decisionPackageListForAssignee：assignees 非数组或非法 JSON 不命中', () => {
  insertPackage(packageRecord('pkg-no-routing', { document: JSON.stringify({ subject: 'x' }) }));
  insertPackage(packageRecord('pkg-not-array', { document: JSON.stringify({ routing: { assignees: 'alice' } }) }));
  assert.equal(decisionPackageListForAssignee(conn, 'alice', 10, 0).total, 4);
});
