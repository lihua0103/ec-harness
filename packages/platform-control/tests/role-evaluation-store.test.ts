// TRN-01 角色 × 场景评测集持久化：建表可重复执行、角色 + 场景唯一、修订号做乐观并发、
// 列表按角色/场景过滤、运行记录按集合存取。
// 夹具改为回滚式：隔离运行器同一个库 + 私有 schema，每例事务回滚，不再逐例建库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { withRollbackFixture } from './pg-rollback-fixture.js';
import {
  applyRoleEvaluationSchema,
  ROLE_EVALUATION_SCHEMA_ID,
} from '../src/training/role-evaluation-schema.js';
import {
  roleEvaluationRunInsert,
  roleEvaluationRunListFor,
  roleEvaluationSetGetById,
  roleEvaluationSetGetByRoleScenario,
  roleEvaluationSetInsert,
  roleEvaluationSetList,
  roleEvaluationSetMarkLocked,
  roleEvaluationSetUpdate,
  type RoleEvaluationRunRecord,
  type RoleEvaluationSetRecord,
} from '../src/training/role-evaluation-store.js';

const setRecord = (setId: string, patch: Partial<RoleEvaluationSetRecord> = {}): RoleEvaluationSetRecord => ({
  setId,
  roleId: 'role-reviewer',
  scenarioId: 'scenario-s1',
  revision: 1,
  state: 'DRAFT',
  lockedAt: null,
  entries: {
    cases: [
      { caseId: 'case-h1', roleId: 'role-reviewer', scenarioId: 'scenario-s1', blindPairWith: 'case-t1', scoringKeyRef: 'scoring-key:case-h1' },
      { caseId: 'case-t1', roleId: 'role-reviewer', scenarioId: 'scenario-s1', blindPairWith: 'case-h1', scoringKeyRef: 'scoring-key:case-t1' },
    ],
    holdoutCaseIds: ['case-h1'],
  },
  masterDigest: 'digest-1',
  minPassRate: 0.8,
  minSamples: 2,
  createdBy: 'qc-lead',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...patch,
});

const runRecord = (runId: string, patch: Partial<RoleEvaluationRunRecord> = {}): RoleEvaluationRunRecord => ({
  runId,
  setId: 'set-1',
  setRevision: 1,
  roleId: 'role-reviewer',
  scenarioId: 'scenario-s1',
  samples: 2,
  passRate: 1,
  verdict: '{"ok":true,"passRate":1,"samples":2}',
  actor: 'qc-lead',
  createdAt: '2026-01-02T00:00:00.000Z',
  ...patch,
});

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

test('schema 可重复执行且表名与标识固定', (t) => {
  withRollbackFixture(t, 'pcr_role_evaluation', applyRoleEvaluationSchema, (db) => {
    applyRoleEvaluationSchema(db);
    applyRoleEvaluationSchema(db);
    assert.equal(ROLE_EVALUATION_SCHEMA_ID, 'dsh.role-evaluation-sets/1');
    const tables = db.prepare(
      'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY table_name',
    ).all()
      .map((row) => String(row.name));
    assert.ok(tables.includes('role_evaluation_sets'));
    assert.ok(tables.includes('role_evaluation_runs'));
  });
});

test('评测集按 set_id 与角色 + 场景读回，条目与阈值原样保留', (t) => {
  withRollbackFixture(t, 'pcr_role_evaluation', applyRoleEvaluationSchema, (db) => {
    applyRoleEvaluationSchema(db);
    roleEvaluationSetInsert(db, setRecord('set-1'));
    assert.deepEqual(roleEvaluationSetGetById(db, 'set-1'), setRecord('set-1'));
    assert.deepEqual(roleEvaluationSetGetByRoleScenario(db, 'role-reviewer', 'scenario-s1'), setRecord('set-1'));
    assert.equal(roleEvaluationSetGetById(db, 'set-missing'), undefined);
    assert.equal(roleEvaluationSetGetByRoleScenario(db, 'role-reviewer', 'scenario-other'), undefined);
  });
});

test('同一角色 + 场景只能有一套评测集，set_id 也不能重复', (t) => {
  withRollbackFixture(t, 'pcr_role_evaluation', applyRoleEvaluationSchema, (db) => {
    applyRoleEvaluationSchema(db);
    roleEvaluationSetInsert(db, setRecord('set-1'));
    // 裸 INSERT 的 UNIQUE 失败会把外层事务打进 aborted：用 SAVEPOINT 包住让例内继续可用。
    assert.throws(() => db.transaction(() => roleEvaluationSetInsert(db, setRecord('set-2'))), /UNIQUE/);
    assert.throws(() => db.transaction(() => roleEvaluationSetInsert(db, setRecord('set-1', { scenarioId: 'scenario-s2' }))), /UNIQUE/);
    assert.deepEqual(roleEvaluationSetList(db).map((row) => row.setId), ['set-1']);
  });
});

test('更新要求修订号相符，不符抛 ROLE_EVALUATION_REVISION_STALE 且零写入', (t) => {
  withRollbackFixture(t, 'pcr_role_evaluation', applyRoleEvaluationSchema, (db) => {
    applyRoleEvaluationSchema(db);
    roleEvaluationSetInsert(db, setRecord('set-1'));
    const next = setRecord('set-1', {
      state: 'LOCKED',
      lockedAt: '2026-01-03T00:00:00.000Z',
      masterDigest: 'digest-2',
      minPassRate: 0.9,
      updatedAt: '2026-01-03T00:00:00.000Z',
    });
    assert.equal(roleEvaluationSetUpdate(db, next, 1), 2);
    const stored = roleEvaluationSetGetById(db, 'set-1');
    assert.equal(stored?.revision, 2);
    assert.equal(stored?.state, 'LOCKED');
    assert.equal(stored?.lockedAt, '2026-01-03T00:00:00.000Z');
    assert.equal(stored?.masterDigest, 'digest-2');
    assert.equal(stored?.minPassRate, 0.9);

    assert.throws(
      () => roleEvaluationSetUpdate(db, next, 1),
      isPlatformError('ROLE_EVALUATION_REVISION_STALE'),
    );
    assert.throws(
      () => roleEvaluationSetUpdate(db, setRecord('set-missing'), 1),
      isPlatformError('ROLE_EVALUATION_REVISION_STALE'),
    );
    assert.equal(roleEvaluationSetGetById(db, 'set-1')?.revision, 2);
    assert.equal(roleEvaluationSetGetById(db, 'set-1')?.masterDigest, 'digest-2');
  });
});

test('更新命中 0 行时抛 ROLE_EVALUATION_REVISION_STALE，库里保持前一次写入的结果', (t) => {
  withRollbackFixture(t, 'pcr_role_evaluation', applyRoleEvaluationSchema, (db) => {
    applyRoleEvaluationSchema(db);
    roleEvaluationSetInsert(db, setRecord('set-1'));
    const first = setRecord('set-1', { masterDigest: 'digest-2', updatedAt: '2026-01-03T00:00:00.000Z' });
    assert.equal(roleEvaluationSetUpdate(db, first, 1), 2);

    // 模拟读取与写入之间被别的连接抢先改动：修订号预检查仍通过，但 UPDATE 命中 0 行。
    // PG 版「吞掉所有 UPDATE」：BEFORE 触发器返回 NULL 即静默跳过该行（等价 SQLite RAISE(IGNORE)）。
    db.exec("CREATE OR REPLACE FUNCTION skip_set_update() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN RETURN NULL; END $fn$");
    db.exec('CREATE TRIGGER skip_set_update BEFORE UPDATE ON role_evaluation_sets FOR EACH ROW EXECUTE FUNCTION skip_set_update()');
    const second = setRecord('set-1', { masterDigest: 'digest-3', updatedAt: '2026-01-04T00:00:00.000Z' });
    assert.throws(
      () => roleEvaluationSetUpdate(db, second, 2),
      isPlatformError('ROLE_EVALUATION_REVISION_STALE'),
    );
    db.exec('DROP TRIGGER skip_set_update ON role_evaluation_sets');

    const stored = roleEvaluationSetGetById(db, 'set-1');
    assert.equal(stored?.revision, 2);
    assert.equal(stored?.masterDigest, 'digest-2');
    assert.equal(stored?.updatedAt, '2026-01-03T00:00:00.000Z');
  });
});

test('冻结命中 0 行时抛 ROLE_EVALUATION_REVISION_STALE，库里仍是 DRAFT', (t) => {
  withRollbackFixture(t, 'pcr_role_evaluation', applyRoleEvaluationSchema, (db) => {
    applyRoleEvaluationSchema(db);
    roleEvaluationSetInsert(db, setRecord('set-1'));
    // PG 版「吞掉所有 UPDATE」：BEFORE 触发器返回 NULL 即静默跳过该行（等价 SQLite RAISE(IGNORE)）。
    db.exec("CREATE OR REPLACE FUNCTION skip_set_lock() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN RETURN NULL; END $fn$");
    db.exec('CREATE TRIGGER skip_set_lock BEFORE UPDATE ON role_evaluation_sets FOR EACH ROW EXECUTE FUNCTION skip_set_lock()');
    const locked = setRecord('set-1', { state: 'LOCKED', lockedAt: '2026-01-03T00:00:00.000Z', updatedAt: '2026-01-03T00:00:00.000Z' });
    assert.throws(
      () => roleEvaluationSetMarkLocked(db, locked, 1),
      isPlatformError('ROLE_EVALUATION_REVISION_STALE'),
    );
    db.exec('DROP TRIGGER skip_set_lock ON role_evaluation_sets');

    const stored = roleEvaluationSetGetById(db, 'set-1');
    assert.equal(stored?.state, 'DRAFT');
    assert.equal(stored?.lockedAt, null);
    assert.equal(stored?.revision, 1);
  });
});

test('运行记录按落库序号排序：同一毫秒内写入的两次评测保持写入先后', (t) => {
  withRollbackFixture(t, 'pcr_role_evaluation', applyRoleEvaluationSchema, (db) => {
    applyRoleEvaluationSchema(db);
    // 两条 created_at 完全相同，只有落库顺序能区分先后；run_id 故意逆序，钉住排序不按 run_id。
    roleEvaluationRunInsert(db, runRecord('run-z', { createdAt: '2026-01-02T00:00:00.000Z' }));
    roleEvaluationRunInsert(db, runRecord('run-a', { createdAt: '2026-01-02T00:00:00.000Z' }));
    assert.deepEqual(roleEvaluationRunListFor(db, 'set-1').map((row) => row.runId), ['run-z', 'run-a']);
  });
});

test('列表可按角色或场景过滤，结果按角色、场景稳定排序', (t) => {
  withRollbackFixture(t, 'pcr_role_evaluation', applyRoleEvaluationSchema, (db) => {
    applyRoleEvaluationSchema(db);
    roleEvaluationSetInsert(db, setRecord('set-3', { roleId: 'role-b', scenarioId: 'scenario-s2' }));
    roleEvaluationSetInsert(db, setRecord('set-1', { roleId: 'role-a', scenarioId: 'scenario-s1' }));
    roleEvaluationSetInsert(db, setRecord('set-2', { roleId: 'role-a', scenarioId: 'scenario-s2' }));

    assert.deepEqual(roleEvaluationSetList(db).map((row) => row.setId), ['set-1', 'set-2', 'set-3']);
    assert.deepEqual(roleEvaluationSetList(db, { roleId: 'role-a' }).map((row) => row.setId), ['set-1', 'set-2']);
    assert.deepEqual(roleEvaluationSetList(db, { scenarioId: 'scenario-s2' }).map((row) => row.setId), ['set-2', 'set-3']);
    assert.deepEqual(roleEvaluationSetList(db, { roleId: 'role-a', scenarioId: 'scenario-s2' }).map((row) => row.setId), ['set-2']);
    assert.deepEqual(roleEvaluationSetList(db, { roleId: 'role-none' }), []);
  });
});

test('运行记录按集合存取，失败结论的样本数与通过率保持 null', (t) => {
  withRollbackFixture(t, 'pcr_role_evaluation', applyRoleEvaluationSchema, (db) => {
    applyRoleEvaluationSchema(db);
    // 列表按落库序号排：先插的在前，与 created_at 无关。
    roleEvaluationRunInsert(db, runRecord('run-1', {
      samples: null,
      passRate: null,
      verdict: '{"ok":false,"code":"EVALUATION_LOW_SAMPLE"}',
    }));
    roleEvaluationRunInsert(db, runRecord('run-2', { createdAt: '2026-01-03T00:00:00.000Z' }));
    roleEvaluationRunInsert(db, runRecord('run-other', { setId: 'set-other' }));

    assert.deepEqual(
      roleEvaluationRunListFor(db, 'set-1').map((row) => row.runId),
      ['run-1', 'run-2'],
    );
    const failed = roleEvaluationRunListFor(db, 'set-1')[0];
    assert.equal(failed.samples, null);
    assert.equal(failed.passRate, null);
    assert.equal(failed.verdict, '{"ok":false,"code":"EVALUATION_LOW_SAMPLE"}');
    assert.deepEqual(roleEvaluationRunListFor(db, 'set-missing'), []);
    assert.throws(() => roleEvaluationRunInsert(db, runRecord('run-1')), /UNIQUE/);
  });
});
