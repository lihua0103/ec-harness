/** W5A2 执行事实追加账本：无库正反例（假 db 记录 SQL/参数并模拟唯一约束）+ 迁移与哨兵断言。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { PlatformError } from '../src/registry.js';
import {
  createEvaluationFactStore,
  type EvaluationFact,
  type EvaluationFactScope,
} from '../src/training/role-evaluation-fact-store.js';

type Row = Record<string, unknown>;
interface FakeCall { sql: string; params: unknown[] }

const SCOPE: EvaluationFactScope = {
  tenantId: 'tenant-1',
  projectId: 'project-1',
  preregistrationId: 'prereg-1',
  evaluationSetId: 'set-1',
};

const rowKey = (row: Row): string => JSON.stringify([
  row.tenant_id, row.project_id, row.preregistration_id, row.evaluation_set_id, row.kind, row.fact_key,
]);

const createFakeDb = (options: { failWith?: unknown; ignoreWhere?: boolean } = {}) => {
  const rows: Row[] = [];
  const calls: FakeCall[] = [];
  const db = {
    prepare(sql: string) {
      return {
        run(...params: unknown[]) {
          calls.push({ sql, params });
          if (options.failWith !== undefined) throw options.failWith;
          const next: Row = {
            tenant_id: params[0], project_id: params[1], preregistration_id: params[2],
            evaluation_set_id: params[3], kind: params[4], fact_key: params[5],
            run_id: params[6], actor_id: params[7], created_at: params[8], payload: params[9],
          };
          if (rows.some((row) => rowKey(row) === rowKey(next))) {
            throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
          }
          rows.push(next);
          return { changes: 1 };
        },
        get() {
          throw new Error('unexpected get call');
        },
        all(...params: unknown[]) {
          calls.push({ sql, params });
          if (options.ignoreWhere === true) return [...rows];
          return rows.filter((row) =>
            row.tenant_id === params[0] && row.project_id === params[1]
            && row.preregistration_id === params[2] && row.evaluation_set_id === params[3]);
        },
      };
    },
  };
  return { db: db as unknown as PgConnection, rows, calls };
};

const freezeFact = (overrides: Partial<EvaluationFact> = {}): EvaluationFact => ({
  kind: 'FREEZE',
  key: '@',
  runId: null,
  actorId: 'actor-1',
  createdAt: '2026-12-23T00:00:00.000Z',
  payload: { setRevision: 1 },
  ...overrides,
});

const bindFact = (overrides: Partial<EvaluationFact> = {}): EvaluationFact => {
  const payload = (overrides.payload ?? { sampleId: 'case-1', armId: 'arm-a', attempt: 1 }) as Record<string, unknown>;
  return {
    kind: 'BIND',
    key: JSON.stringify([payload.sampleId, payload.armId, payload.attempt]),
    runId: 'run-1',
    actorId: 'actor-1',
    createdAt: '2026-12-23T00:00:01.000Z',
    payload,
    ...overrides,
  };
};

const rowOf = (overrides: Row = {}): Row => ({
  tenant_id: SCOPE.tenantId,
  project_id: SCOPE.projectId,
  preregistration_id: SCOPE.preregistrationId,
  evaluation_set_id: SCOPE.evaluationSetId,
  kind: 'FREEZE',
  fact_key: '@',
  run_id: null,
  actor_id: 'actor-1',
  created_at: '2026-12-23T00:00:00.000Z',
  payload: JSON.stringify({ setRevision: 1 }),
  ...overrides,
});

const expectFactError = (fn: () => unknown, detail: RegExp): void => {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof PlatformError);
    assert.match(error.message, detail);
    return true;
  });
};

const INSERT_PATTERN =
  /^INSERT INTO role_evaluation_execution_facts\(tenant_id, project_id, preregistration_id, evaluation_set_id, kind, fact_key, run_id, actor_id, created_at, payload\) VALUES\(\?,\?,\?,\?,\?,\?,\?,\?,\?,\?\)$/;

test('FREEZE 正例：只 INSERT、参数完整、可读回、重复被拒', () => {
  const fake = createFakeDb();
  const store = createEvaluationFactStore(fake.db);
  const fact = freezeFact();
  store.append(SCOPE, fact);
  assert.equal(fake.calls.length, 1);
  const call = fake.calls[0];
  assert.ok(call);
  assert.match(call.sql, INSERT_PATTERN);
  assert.equal(/ON CONFLICT/i.test(call.sql), false);
  assert.equal(/\b(UPDATE|DELETE|REPLACE)\b/i.test(call.sql), false);
  assert.deepEqual(call.params, [
    SCOPE.tenantId, SCOPE.projectId, SCOPE.preregistrationId, SCOPE.evaluationSetId,
    'FREEZE', '@', null, 'actor-1', fact.createdAt, JSON.stringify(fact.payload),
  ]);
  assert.deepEqual(store.list(SCOPE), [fact]);
  expectFactError(() => store.append(SCOPE, fact), /执行事实冲突/);
  assert.equal(fake.rows.length, 1);
});

test('BIND：key=JSON.stringify([sampleId,armId,attempt])，attempt 必须安全正整数，同 case×arm×attempt 唯一', () => {
  const fake = createFakeDb();
  const store = createEvaluationFactStore(fake.db);
  const fact = bindFact();
  assert.equal(fact.key, '["case-1","arm-a",1]');
  store.append(SCOPE, fact);
  assert.equal(fake.rows.length, 1);
  const bad: EvaluationFact[] = [
    bindFact({ key: '["case-1","arm-a",2]' }),
    bindFact({ payload: { sampleId: 'case-1', armId: 'arm-a', attempt: 0 } }),
    bindFact({ payload: { sampleId: 'case-1', armId: 'arm-a', attempt: 1.5 } }),
    bindFact({ payload: { sampleId: 'case-1', armId: 'arm-a', attempt: Number.MAX_SAFE_INTEGER + 1 } }),
    bindFact({ payload: { sampleId: 'case-1', armId: 'arm-a', attempt: '1' } }),
    bindFact({ payload: { sampleId: '', armId: 'arm-a', attempt: 1 } }),
    bindFact({ payload: { sampleId: 'case-1', armId: '   ', attempt: 1 } }),
    bindFact({ payload: { sampleId: 'case-1', attempt: 1 } }),
    bindFact({ runId: null }),
  ];
  for (const item of bad) expectFactError(() => store.append(SCOPE, item), /BIND|runId/);
  assert.equal(fake.calls.length, 1);
  // 同作用域同 case×arm×attempt（fact_key 相同）换 runId 再写：主键冲突拒绝。
  expectFactError(() => store.append(SCOPE, bindFact({ runId: 'run-2' })), /执行事实冲突/);
  assert.equal(fake.rows.length, 1);
});

test('FREEZE/SAFETY 批次键 @ 且 runId=null；BIND/TERMINAL/SCORE 键与真实 runId 口径', () => {
  const fake = createFakeDb();
  const store = createEvaluationFactStore(fake.db);
  const at = '2026-12-23T00:00:02.000Z';
  expectFactError(() => store.append(SCOPE, freezeFact({ key: 'x' })), /单键/);
  expectFactError(() => store.append(SCOPE, freezeFact({ runId: 'run-1' })), /FREEZE 为批次键/);
  expectFactError(
    () => store.append(SCOPE, { kind: 'SAFETY', key: 'run-2', runId: 'run-2', actorId: 'actor-1', createdAt: at, payload: {} }),
    /SAFETY 为批次键/,
  );
  expectFactError(
    () => store.append(SCOPE, { kind: 'SAFETY', key: '@', runId: 'run-2', actorId: 'actor-1', createdAt: at, payload: {} }),
    /SAFETY 为批次键/,
  );
  expectFactError(
    () => store.append(SCOPE, { kind: 'SAFETY', key: 'x', runId: null, actorId: 'actor-1', createdAt: at, payload: {} }),
    /单键/,
  );
  expectFactError(
    () => store.append(SCOPE, { kind: 'TERMINAL', key: 'run-4', runId: 'run-3', actorId: 'actor-1', createdAt: at, payload: {} }),
    /TERMINAL 的 key 必须等于 runId/,
  );
  expectFactError(
    () => store.append(SCOPE, { kind: 'TERMINAL', key: 'run-6', runId: null, actorId: 'actor-1', createdAt: at, payload: {} }),
    /TERMINAL 必须携带真实非空 runId/,
  );
  expectFactError(
    () => store.append(SCOPE, { kind: 'SCORE', key: 'run-5', runId: null, actorId: 'actor-1', createdAt: at, payload: {} }),
    /SCORE 必须携带真实非空 runId/,
  );
  assert.equal(fake.calls.length, 0);
  store.append(SCOPE, { kind: 'SAFETY', key: '@', runId: null, actorId: 'actor-1', createdAt: at, payload: { gate: 'pass' } });
  store.append(SCOPE, { kind: 'TERMINAL', key: 'run-3', runId: 'run-3', actorId: 'actor-1', createdAt: at, payload: { state: 'DONE' } });
  store.append(SCOPE, { kind: 'SCORE', key: 'run-4', runId: 'run-4', actorId: 'actor-1', createdAt: at, payload: { score: 1 } });
  assert.equal(fake.rows.length, 3);
});

test('批次读写：createEvaluationFactStore 写读 FREEZE+SAFETY（均 @/runId=null）并拒越界 run', () => {
  const fake = createFakeDb();
  const store = createEvaluationFactStore(fake.db);
  const freeze = freezeFact({ createdAt: '2026-12-23T00:00:00.000Z', payload: { setRevision: 2 } });
  const safety = {
    kind: 'SAFETY' as const,
    key: '@',
    runId: null,
    actorId: 'actor-2',
    createdAt: '2026-12-23T00:00:01.000Z',
    payload: { gate: 'pass', digest: 'abc' },
  };
  store.append(SCOPE, freeze);
  store.append(SCOPE, safety);
  const listed = store.list(SCOPE);
  assert.equal(listed.length, 2);
  assert.deepEqual(listed.map((item) => [item.kind, item.key, item.runId]), [
    ['FREEZE', '@', null],
    ['SAFETY', '@', null],
  ]);
  assert.deepEqual(listed[0], freeze);
  assert.deepEqual(listed[1], safety);
  expectFactError(() => store.append(SCOPE, { ...safety, runId: 'run-x' }), /SAFETY 为批次键/);
  expectFactError(
    () => store.append(SCOPE, { ...safety, createdAt: '2026-12-23T00:00:03.000Z' }),
    /执行事实冲突/,
  );
  assert.equal(fake.rows.length, 2);
});

test('createdAt 规范 ISO 校验：读写均拒非规范时刻', () => {
  const fake = createFakeDb();
  const store = createEvaluationFactStore(fake.db);
  const badTimes = [
    '2026-12-23',
    '2026-12-23T00:00:00Z',
    'not-a-date',
    '2026-12-23T00:00:00.000+00:00',
    ' 2026-12-23T00:00:00.000Z',
  ];
  for (const bad of badTimes) {
    expectFactError(() => store.append(SCOPE, freezeFact({ createdAt: bad })), /createdAt 必须是规范 ISO/);
  }
  assert.equal(fake.calls.length, 0);
  store.append(SCOPE, freezeFact({ createdAt: '2026-12-23T00:00:00.000Z' }));
  const corrupt = createFakeDb();
  corrupt.rows.push(rowOf({ created_at: '2026-12-23T00:00:00Z' }));
  expectFactError(() => createEvaluationFactStore(corrupt.db).list(SCOPE), /执行事实行/);
});

test('作用域四项非空，读写逐项绑定', () => {
  const fake = createFakeDb();
  const store = createEvaluationFactStore(fake.db);
  for (const field of ['tenantId', 'projectId', 'preregistrationId', 'evaluationSetId'] as const) {
    const broken = { ...SCOPE, [field]: '  ' };
    expectFactError(() => store.append(broken, freezeFact()), /scope\./);
    expectFactError(() => store.list(broken), /scope\./);
  }
  assert.equal(fake.calls.length, 0);
  store.append(SCOPE, freezeFact({ payload: { marker: 'a' } }));
  store.append({ ...SCOPE, tenantId: 'tenant-2' }, freezeFact({ payload: { marker: 'b' } }));
  const listed = store.list(SCOPE);
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0]?.payload, { marker: 'a' });
  const select = fake.calls.find((call) => call.sql.startsWith('SELECT '));
  assert.ok(select);
  assert.match(select.sql, /WHERE tenant_id=\? AND project_id=\? AND preregistration_id=\? AND evaluation_set_id=\?/);
  assert.match(select.sql, /ORDER BY created_at ASC, kind ASC, fact_key ASC$/);
  assert.deepEqual(select.params, [SCOPE.tenantId, SCOPE.projectId, SCOPE.preregistrationId, SCOPE.evaluationSetId]);
});

test('读坏行拒不漏：坏 payload/坏 kind/口径不符/作用域不符一律抛 ROW_INVALID，不跳过', () => {
  const corruptions: Row[] = [
    rowOf({ payload: '{bad json' }),
    rowOf({ payload: '[]' }),
    rowOf({ kind: 'BOGUS' }),
    rowOf({ fact_key: 'x' }),
    rowOf({ run_id: 'run-1' }),
    rowOf({ kind: 'TERMINAL', fact_key: 'run-x', run_id: null }),
    rowOf({ kind: 'SAFETY', fact_key: '@', run_id: 'run-1' }),
    rowOf({ kind: 'BIND', fact_key: '@', run_id: 'run-1', payload: JSON.stringify({}) }),
  ];
  for (const bad of corruptions) {
    const fake = createFakeDb();
    fake.rows.push(rowOf(), bad);
    const store = createEvaluationFactStore(fake.db);
    expectFactError(() => store.list(SCOPE), /执行事实行/);
  }
  // 行作用域与查询不一致（即使查询层返回了该行）也拒。
  const scoped = createFakeDb({ ignoreWhere: true });
  scoped.rows.push(rowOf({ tenant_id: 'tenant-x' }), rowOf());
  const scopedStore = createEvaluationFactStore(scoped.db);
  expectFactError(() => scopedStore.list(SCOPE), /作用域与查询不一致/);
  // 读口返回非数组同样显式拒绝。
  const nonArray = {
    prepare: () => ({ run: () => ({ changes: 0 }), get: () => undefined, all: () => null }),
  } as unknown as PgConnection;
  expectFactError(() => createEvaluationFactStore(nonArray).list(SCOPE), /未返回行数组/);
});

test('append 唯一冲突映射 FACT_CONFLICT，其他数据库错误原样上抛', () => {
  const boom = Object.assign(new Error('connection lost'), { code: '57P01' });
  const fake = createFakeDb({ failWith: boom });
  const store = createEvaluationFactStore(fake.db);
  assert.throws(() => store.append(SCOPE, freezeFact()), (error: unknown) => error === boom);
});

test('迁移与注册断言：只扩表/索引、IF NOT EXISTS、哨兵注册、不动旧数据与权限', () => {
  const migration = readFileSync(new URL('../pg/migrations/el-16-execution-facts.sql', import.meta.url), 'utf8');
  assert.ok(migration.includes('CREATE TABLE IF NOT EXISTS role_evaluation_execution_facts'));
  assert.ok(migration.includes(
    'PRIMARY KEY (tenant_id, project_id, preregistration_id, evaluation_set_id, kind, fact_key)',
  ));
  assert.ok(migration.includes("CHECK (kind IN ('FREEZE', 'BIND', 'TERMINAL', 'SCORE', 'SAFETY'))"));
  assert.ok(migration.includes("kind IN ('FREEZE', 'SAFETY') AND fact_key = '@'"));
  assert.ok(migration.includes("kind IN ('TERMINAL', 'SCORE') AND fact_key = run_id"));
  assert.ok(migration.includes("kind = 'BIND' AND fact_key <> '@'"));
  assert.ok(migration.includes("CHECK ((kind IN ('FREEZE', 'SAFETY') AND run_id IS NULL)"));
  assert.ok(migration.includes(
    "OR (kind IN ('BIND', 'TERMINAL', 'SCORE') AND run_id IS NOT NULL AND btrim(run_id) <> ''))",
  ));
  assert.ok(migration.includes('BIND 复合键由 TS 读写双核'));
  for (const column of ['tenant_id', 'project_id', 'preregistration_id', 'evaluation_set_id']) {
    assert.ok(migration.includes(`btrim(${column}) <> ''`), `scope non-empty check missing: ${column}`);
  }
  assert.match(
    migration,
    /CREATE UNIQUE INDEX IF NOT EXISTS role_evaluation_execution_facts_bind_run_uq\s+ON role_evaluation_execution_facts\(run_id\)\s+WHERE kind = 'BIND'/,
  );
  assert.match(
    migration,
    /CREATE UNIQUE INDEX IF NOT EXISTS role_evaluation_execution_facts_kind_run_uq\s+ON role_evaluation_execution_facts\(tenant_id, project_id, preregistration_id, evaluation_set_id, kind, run_id\)\s+WHERE run_id IS NOT NULL/,
  );
  assert.equal(/CREATE TABLE (?!IF NOT EXISTS)/.test(migration), false);
  assert.equal(/CREATE UNIQUE INDEX (?!IF NOT EXISTS)/.test(migration), false);
  assert.equal(/\b(UPDATE|DELETE|DROP|TRUNCATE|ALTER|GRANT|REVOKE|INSERT|ON CONFLICT)\b/i.test(migration), false);

  const storeSource = readFileSync(new URL('../src/store.ts', import.meta.url), 'utf8');
  assert.ok(storeSource.includes("'../pg/migrations/el-16-execution-facts.sql'"));
  assert.ok(storeSource.includes("regclass('role_evaluation_execution_facts')"));
  assert.ok(storeSource.includes("regclass('role_evaluation_execution_facts_bind_run_uq')"));
  assert.ok(storeSource.includes("regclass('role_evaluation_execution_facts_kind_run_uq')"));
  assert.ok(
    storeSource.indexOf('el-16-execution-facts.sql') > storeSource.indexOf('el-16-role-evaluation.sql'),
    '执行事实迁移应注册在 el-16-role-evaluation.sql 之后',
  );
});
