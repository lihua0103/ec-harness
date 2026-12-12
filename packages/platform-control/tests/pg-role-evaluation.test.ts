/** pg/store 角色评估域 8 个方法的 PostgreSQL 合同测试：连真实 PostgreSQL 临时库
 *  （role_<随机>），用例前建库并应用 pg/control-schema.sql，结束后删库。
 *  覆盖 src/pg/store/role-evaluation.ts 的 8 个域函数。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  roleEvaluationRunInsert, roleEvaluationRunListFor, roleEvaluationSetGetById,
  roleEvaluationSetGetByRoleScenario, roleEvaluationSetInsert, roleEvaluationSetList,
  roleEvaluationSetMarkLocked, roleEvaluationSetUpdate,
} from '../src/pg/store/role-evaluation.js';
import type { RoleEvaluationRunRecord, RoleEvaluationSetRecord } from '../src/training/role-evaluation-store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = `role_${randomBytes(4).toString('hex')}`;

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);
const NOW = '2026-01-01T00:00:00.000Z';

let conn: PgConnection;

const setRecord = (setId: string, overrides: Partial<RoleEvaluationSetRecord> = {}): RoleEvaluationSetRecord => ({
  setId,
  roleId: 'role-a',
  scenarioId: 'scenario-a',
  revision: 1,
  state: 'DRAFT',
  lockedAt: null,
  entries: {
    cases: [{ caseId: 'case-1', roleId: 'role-a', scenarioId: 'scenario-a', scoringKeyRef: 'ref-1' }],
    holdoutCaseIds: ['case-holdout-1'],
  },
  masterDigest: 'sha256:master',
  minPassRate: 0.8,
  minSamples: 30,
  createdBy: 'operator-1',
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const runRecord = (runId: string, overrides: Partial<RoleEvaluationRunRecord> = {}): RoleEvaluationRunRecord => ({
  runId,
  setId: 'set-a',
  setRevision: 1,
  roleId: 'role-a',
  scenarioId: 'scenario-a',
  samples: 40,
  passRate: 0.9,
  verdict: JSON.stringify({ verdict: 'PROMOTE' }),
  actor: 'operator-1',
  createdAt: NOW,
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

test('① roleEvaluationSetInsert / GetById：插入可回读，entries 与数值列解码正确，主键重复拒绝', () => {
  roleEvaluationSetInsert(conn, setRecord('set-a'));
  const found = roleEvaluationSetGetById(conn, 'set-a')!;
  assert.equal(found.setId, 'set-a');
  assert.equal(found.roleId, 'role-a');
  assert.equal(found.scenarioId, 'scenario-a');
  assert.equal(found.revision, 1);
  assert.equal(found.state, 'DRAFT');
  assert.equal(found.lockedAt, null);
  assert.equal(found.masterDigest, 'sha256:master');
  assert.equal(found.minPassRate, 0.8);
  assert.equal(found.minSamples, 30);
  assert.deepEqual(found.entries.cases.map((item) => item.caseId), ['case-1']);
  assert.deepEqual(found.entries.holdoutCaseIds, ['case-holdout-1']);
  assert.equal(roleEvaluationSetGetById(conn, 'set-missing'), undefined);
  assert.throws(
    () => roleEvaluationSetInsert(conn, setRecord('set-a')),
    (error: unknown) => (error as { code?: string }).code === '23505',
  );
});

test('② GetByRoleScenario：命中返回该套，未命中返回 undefined', () => {
  const found = roleEvaluationSetGetByRoleScenario(conn, 'role-a', 'scenario-a')!;
  assert.equal(found.setId, 'set-a');
  assert.equal(roleEvaluationSetGetByRoleScenario(conn, 'role-a', 'scenario-missing'), undefined);
  assert.equal(roleEvaluationSetGetByRoleScenario(conn, 'role-missing', 'scenario-a'), undefined);
});

test('③ SetUpdate：revision 递增并整列覆盖，陈旧 revision 抛 ROLE_EVALUATION_REVISION_STALE', () => {
  const next = roleEvaluationSetUpdate(conn, setRecord('set-a', {
    revision: 2,
    state: 'LOCKED',
    lockedAt: NOW,
    entries: { cases: [], holdoutCaseIds: [] },
    masterDigest: 'sha256:master-2',
    minPassRate: 0.7,
    minSamples: 25,
    updatedAt: '2026-01-02T00:00:00.000Z',
  }), 1);
  assert.equal(next, 2);
  const found = roleEvaluationSetGetById(conn, 'set-a')!;
  assert.equal(found.revision, 2);
  assert.equal(found.state, 'LOCKED');
  assert.equal(found.lockedAt, NOW);
  assert.deepEqual(found.entries, { cases: [], holdoutCaseIds: [] });
  assert.equal(found.minPassRate, 0.7);
  assert.equal(found.minSamples, 25);
  expectCode(() => roleEvaluationSetUpdate(conn, setRecord('set-a', { revision: 2 }), 1), 'ROLE_EVALUATION_REVISION_STALE');
  expectCode(() => roleEvaluationSetUpdate(conn, setRecord('set-absent'), 1), 'ROLE_EVALUATION_REVISION_STALE');
});

test('④ MarkLocked：冻结不改 revision，同 revision 二次锁定幂等成功，错 revision 拒绝', () => {
  roleEvaluationSetInsert(conn, setRecord('set-lock', { roleId: 'role-b', scenarioId: 'scenario-b' }));
  roleEvaluationSetMarkLocked(conn, setRecord('set-lock', {
    roleId: 'role-b', scenarioId: 'scenario-b', state: 'LOCKED', lockedAt: NOW,
    updatedAt: '2026-01-03T00:00:00.000Z',
  }), 1);
  const first = roleEvaluationSetGetById(conn, 'set-lock')!;
  assert.equal(first.state, 'LOCKED');
  assert.equal(first.revision, 1);
  assert.equal(first.lockedAt, NOW);
  assert.equal(first.entries.cases.length, 1);
  // 已锁定再锁：revision 未变，同一 expectedRevision 下幂等成功、条目不变。
  roleEvaluationSetMarkLocked(conn, setRecord('set-lock', {
    roleId: 'role-b', scenarioId: 'scenario-b', state: 'LOCKED', lockedAt: NOW,
    updatedAt: '2026-01-04T00:00:00.000Z',
  }), 1);
  const second = roleEvaluationSetGetById(conn, 'set-lock')!;
  assert.equal(second.state, 'LOCKED');
  assert.equal(second.revision, 1);
  assert.equal(second.updatedAt, '2026-01-04T00:00:00.000Z');
  assert.equal(second.entries.cases.length, 1);
  expectCode(
    () => roleEvaluationSetMarkLocked(conn, setRecord('set-lock', { state: 'LOCKED', lockedAt: NOW }), 9),
    'ROLE_EVALUATION_REVISION_STALE',
  );
});

test('⑤ SetList：按 roleId/scenarioId 过滤并按 role_id、scenario_id 稳定排序', () => {
  roleEvaluationSetInsert(conn, setRecord('set-z', { roleId: 'role-z', scenarioId: 'scenario-z' }));
  roleEvaluationSetInsert(conn, setRecord('set-y', { roleId: 'role-a', scenarioId: 'scenario-y' }));
  const all = roleEvaluationSetList(conn);
  assert.deepEqual(all.map((item) => item.setId), ['set-a', 'set-y', 'set-lock', 'set-z']);
  assert.deepEqual(
    roleEvaluationSetList(conn, { roleId: 'role-a' }).map((item) => item.setId),
    ['set-a', 'set-y'],
  );
  assert.deepEqual(
    roleEvaluationSetList(conn, { roleId: 'role-a', scenarioId: 'scenario-y' }).map((item) => item.setId),
    ['set-y'],
  );
  assert.deepEqual(roleEvaluationSetList(conn, { roleId: 'role-none' }), []);
});

test('⑥ RunInsert / RunListFor：按落库序号升序，可空样本数/通过率如实解码，run_id 重复拒绝', () => {
  roleEvaluationRunInsert(conn, runRecord('run-1', { createdAt: '2026-01-05T00:00:00.000Z' }));
  roleEvaluationRunInsert(conn, runRecord('run-2', {
    samples: null, passRate: null, verdict: JSON.stringify({ verdict: 'BLOCKED' }),
    createdAt: '2026-01-05T00:00:00.000Z',
  }));
  const runs = roleEvaluationRunListFor(conn, 'set-a');
  assert.deepEqual(runs.map((item) => item.runId), ['run-1', 'run-2']);
  assert.equal(runs[0].samples, 40);
  assert.equal(runs[0].passRate, 0.9);
  assert.equal(runs[0].setRevision, 1);
  assert.equal(runs[1].samples, null);
  assert.equal(runs[1].passRate, null);
  assert.equal(runs[1].verdict, JSON.stringify({ verdict: 'BLOCKED' }));
  assert.deepEqual(roleEvaluationRunListFor(conn, 'set-none'), []);
  assert.throws(
    () => roleEvaluationRunInsert(conn, runRecord('run-1')),
    (error: unknown) => (error as { code?: string }).code === '23505',
  );
});
