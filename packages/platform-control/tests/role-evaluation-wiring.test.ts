/** 角色评测接线用例：内存库 + 真实 schema + 接线装配，覆盖 sets 列表返回、未匹配返回 null
 *  与无 evaluation.read 时的授权错误。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthorizationError, LocalOperatorPolicy, type Principal } from '../src/policy.js';
import { DirectoryAccessPolicy } from '../src/identity-access.js';
import { PlatformError } from '../src/registry.js';
import { applyRoleEvaluationSchema } from '../src/training/role-evaluation-schema.js';
import type { EvaluationCase } from '../src/training/evaluation-set.js';
import { DEFAULT_PAIRING_KEY_SPEC } from '../src/training/preregistration.js';
import {
  createRoleEvaluationPreregistrations,
  roleEvaluationPreregistrationGetById,
} from '../src/training/role-evaluation-preregistration.js';
import {
  clearRoleEvaluationGateRuntime,
  registerRoleEvaluationGateRuntime,
  type RoleEvaluationGatePort,
} from '../src/training/role-evaluation-gate.js';
import { actualRunFactsOf } from '../src/training/role-evaluation-wiring.js';
import { createRoleEvaluationWiring } from '../src/wiring/role-evaluation-wiring.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

const operator: Principal = { actorId: 'qc-lead', kind: 'operator' };
/** 服务主体没有 evaluation.read / evaluation.manage，用来验证鉴权拦截。 */
const servicePrincipal: Principal = { actorId: 'svc-1', kind: 'service' };

const MASTER_DIGEST = 'a'.repeat(64);

const caseOf = (caseId: string, patch: Partial<EvaluationCase> = {}): EvaluationCase => ({
  caseId,
  roleId: 'role-reviewer',
  scenarioId: 'scenario-s1',
  scoringKeyRef: `scoring-key:${caseId}`,
  ...patch,
});

const createBody = () => ({
  roleId: 'role-reviewer',
  scenarioId: 'scenario-s1',
  cases: [caseOf('case-h1', { blindPairWith: 'case-t1' }), caseOf('case-t1', { blindPairWith: 'case-h1' })],
  holdoutCaseIds: ['case-h1'],
  minPassRate: 0.5,
  minSamples: 2,
  masterDigest: MASTER_DIGEST,
});

/** 内存库 + 接线；时钟固定，鉴权用真实策略。 */
const fixture = (t: import('node:test').TestContext) => {
  const db = openFixtureDb(t);
  applyRoleEvaluationSchema(db);
  let clock = 0;
  const policy = new LocalOperatorPolicy();
  const wiring = createRoleEvaluationWiring({
    db,
    authorize: (principal, action, resource) => policy.authorize(principal, action, resource),
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString(),
  });
  t.after(() => closeFixtureDb(db));
  return { wiring };
};

/** 直接调接线入口：按 pathname 拆分段，query 与请求体由调用点给。 */
const call = async (
  wiring: ReturnType<typeof fixture>['wiring'],
  method: string,
  path: string,
  options: { body?: unknown; principal?: Principal } = {},
) => {
  const url = new URL(path, 'http://127.0.0.1');
  return wiring.handle(
    method,
    url.pathname.split('/').filter(Boolean),
    url.searchParams,
    async () => options.body,
    options.principal ?? operator,
  );
};

test('sets 列表：建一套后按过滤返回 { items }', async (t) => {
  const { wiring } = fixture(t);
  const created = await call(wiring, 'POST', '/api/role-evaluation/sets', { body: createBody() });
  assert.equal(created?.status, 201);

  const all = await call(wiring, 'GET', '/api/role-evaluation/sets');
  assert.equal(all?.status, 200);
  const body = all?.body as { items: Array<{ setId: string; state: string }> };
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].state, 'DRAFT');

  const hit = await call(wiring, 'GET', '/api/role-evaluation/sets?roleId=role-reviewer&scenarioId=scenario-s1');
  assert.equal((hit?.body as { items: unknown[] }).items.length, 1);
  const miss = await call(wiring, 'GET', '/api/role-evaluation/sets?roleId=role-other');
  assert.equal((miss?.body as { items: unknown[] }).items.length, 0);
});

test('未匹配路径：返回 null，不调服务', async (t) => {
  const { wiring } = fixture(t);
  assert.equal(await call(wiring, 'GET', '/api/works'), null);
  assert.equal(await call(wiring, 'GET', '/api/role-evaluation/unknown'), null);
});

test('无 evaluation.read 的主体：抛授权错误', async (t) => {
  const { wiring } = fixture(t);
  await assert.rejects(
    () => call(wiring, 'GET', '/api/role-evaluation/sets', { principal: servicePrincipal }),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED',
  );
});

/* ---------- B6：生产接线授权透传（resource）与真实租户列/旧库显式迁移错误（非 PG） ---------- */

/** B6 预登记表内存假库（含租户/项目绑定列）。 */
const fakePreregDbB6 = () => {
  const rows = new Map<string, Record<string, unknown>>();
  const db = {
    prepare(sql: string) {
      return {
        get: (id: unknown) => rows.get(String(id)),
        all: (...args: unknown[]) => {
          if (sql.includes('FROM role_evaluation_runs')) return [];
          if (sql.includes('AND tenant_id=? AND project_id=? AND created_by=?')) {
            return [...rows.values()].filter((row) => row.set_id === args[0] && row.role_id === args[1]
              && row.scenario_id === args[2] && row.tenant_id === args[3] && row.project_id === args[4]
              && row.created_by === args[5]);
          }
          return [...rows.values()];
        },
        run: (...args: unknown[]) => {
          if (sql.includes('INSERT INTO role_evaluation_preregistrations')) {
            rows.set(String(args[0]), {
              preregistration_id: args[0], digest: args[1], set_id: args[2], role_id: args[3],
              scenario_id: args[4], content: args[5], registered_at: args[6], created_by: args[7],
              tenant_id: args[8], project_id: args[9],
            });
          }
          return { changes: 1 };
        },
      };
    },
    exec: () => undefined,
  };
  return { db: db as unknown as PgConnection, rows };
};

/** B6 评测集/运行表内存假库：一条 LOCKED 集合 set-a + 可插入运行记录。 */
const fakeSetsDbB6 = (): PgConnection => {
  const setRow = {
    set_id: 'set-a', role_id: 'dm', scenario_id: 'scenario-s1', revision: 1, state: 'LOCKED',
    locked_at: '2026-12-22T00:00:00.000Z', entries: JSON.stringify({ cases: [], holdoutCaseIds: [] }),
    master_digest: 'a'.repeat(64), min_pass_rate: 0.5, min_samples: 2, created_by: 'qc-1',
    created_at: '2026-12-22T00:00:00.000Z', updated_at: '2026-12-22T00:00:00.000Z',
  };
  const db = {
    prepare(sql: string) {
      return {
        get: (...args: unknown[]) => (sql.includes('FROM role_evaluation_sets WHERE set_id=?')
          && args[0] === setRow.set_id ? setRow : undefined),
        all: () => [],
        run: () => ({ changes: 1 }),
      };
    },
    exec: () => undefined,
  };
  return db as unknown as PgConnection;
};

test('B6 生产接线：同租户项目实际可评；同项目无权/异项目/异租户均拒（authorize 透传 resource）', async (t) => {
  const previous = process.env.EVAL_PREREG_V1;
  process.env.EVAL_PREREG_V1 = '1';
  const prereg = fakePreregDbB6();
  const bindings: string[] = [];
  const gate: RoleEvaluationGatePort = {
    run: (input) => {
      bindings.push(`${input.preregistrationBinding?.tenantId ?? '?'}/${input.preregistrationBinding?.projectId ?? '?'}`);
      return {
        ok: true, samples: 20, passRate: 1, preregistrationDigest: 'a'.repeat(64),
        binding: input.preregistrationBinding,
      } as never;
    },
  };
  registerRoleEvaluationGateRuntime({
    gate,
    preregistrationGet: (id) => roleEvaluationPreregistrationGetById(prereg.db, id),
    preregistrations: createRoleEvaluationPreregistrations({
      db: prereg.db,
      now: () => '2026-12-22T00:00:00.000Z',
    }),
  });
  t.after(() => {
    clearRoleEvaluationGateRuntime();
    if (previous === undefined) delete process.env.EVAL_PREREG_V1;
    else process.env.EVAL_PREREG_V1 = previous;
  });
  // 真实 DirectoryAccessPolicy：只有 qc-1 能访问 proj-a；若 wiring 丢 resource 则越权会被放行。
  const policy = new DirectoryAccessPolicy({
    allows: (principal, projectId) => principal.actorId === 'qc-1' && principal.orgId === 'tenant-a' && projectId === 'proj-a',
  }, { testAdapter: true });
  const wiring = createRoleEvaluationWiring({
    db: fakeSetsDbB6(),
    now: () => '2026-12-22T00:00:10.000Z',
    authorize: (principal, action, resource) => policy.authorize(principal, action, resource),
  });
  const invoke = (method: string, path: string, body: unknown, principal: Principal) => {
    const url = new URL(path, 'http://127.0.0.1');
    return wiring.handle(method, url.pathname.split('/').filter(Boolean), url.searchParams, async () => body, principal);
  };
  const owner: Principal = { actorId: 'qc-1', kind: 'operator', orgId: 'tenant-a' };
  const preregBody = {
    evaluationSet: { setId: 'set-a', caseIds: ['case-01'] },
    pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
    arms: [
      { armId: 'arm-collab', kind: 'collaboration', role: 'treatment' },
      { armId: 'arm-single', kind: 'single-run' },
      { armId: 'arm-script', kind: 'fixed-script', role: 'control' },
    ],
    strata: ['cluster-a'], primaryMetric: 'first-attempt-pass', delta: 0.05,
    stoppingRule: 'single-shot-no-retry', power: { target: 0.8 }, seed: 20261222, B: 2000, minClusters: 1,
    sensitivityPlan: ['exclude', 'worst-case', 'best-case'], lockedData: 'd', lockedApp: 'a', lockedBudget: 'b',
    lockedModelPolicy: 'm', lockedKnowledgeVersion: 'k', lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
    setId: 'set-a', roleId: 'dm', scenarioId: 'scenario-s1', projectId: 'proj-a',
  };
  const created = await invoke('POST', '/api/role-evaluation/preregistrations', preregBody, owner);
  assert.equal(created?.status, 201);
  const preregistrationId = (created?.body as { preregistrationId: string }).preregistrationId;
  const evaluated = await invoke(
    'POST', '/api/role-evaluation/sets/set-a/evaluate',
    { runs: [], gate: { preregistrationId } }, owner,
  );
  assert.equal(evaluated?.status, 200);
  assert.deepEqual(evaluated?.body, { ok: true, samples: 20, passRate: 1 });
  assert.deepEqual(bindings, ['tenant-a/proj-a']);
  await assert.rejects(
    () => invoke('POST', '/api/role-evaluation/preregistrations', preregBody, { actorId: 'qc-2', kind: 'operator', orgId: 'tenant-a' }),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
  );
  await assert.rejects(
    () => invoke('POST', '/api/role-evaluation/preregistrations', { ...preregBody, projectId: 'proj-b' }, owner),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
  );
  await assert.rejects(
    () => invoke('POST', '/api/role-evaluation/preregistrations', preregBody, { actorId: 'qc-1', kind: 'operator', orgId: 'tenant-b' }),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
  );
  await assert.rejects(
    () => invoke('POST', '/api/role-evaluation/sets/set-a/evaluate', { runs: [], gate: { preregistrationId } }, { actorId: 'qc-2', kind: 'operator', orgId: 'tenant-a' }),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
  );
  await assert.rejects(
    () => invoke('POST', '/api/role-evaluation/sets/set-a/evaluate', { runs: [], gate: { preregistrationId } }, { actorId: 'qc-1', kind: 'operator', orgId: 'tenant-b' }),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_ORG_ACCESS_DENIED',
  );
  assert.equal(bindings.length, 1, '越权请求不得进入评测闸');
});

test('B6 实际运行事实读口：同租户项目可读；缺 org_id 列显式 ROLE_EVALUATION_STORAGE_NOT_MIGRATED 不静默全拒', () => {
  const stub = (row: Record<string, unknown> | undefined, error?: Error): PgConnection => ({
    prepare: () => ({
      get: () => {
        if (error !== undefined) throw error;
        return row;
      },
    }),
  }) as unknown as PgConnection;
  assert.deepEqual(
    actualRunFactsOf(stub({
      run_id: 'run-1', created_at: '2026-12-22T01:00:00.000Z',
      project_id: 'proj-a', run_org_id: 'tenant-a', work_org_id: 'tenant-a',
    }))('run-1'),
    { runId: 'run-1', createdAt: '2026-12-22T01:00:00.000Z', tenantId: 'tenant-a', projectId: 'proj-a' },
  );
  assert.throws(
    () => actualRunFactsOf(stub(undefined, new Error('column r.org_id does not exist')))('run-1'),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_STORAGE_NOT_MIGRATED',
  );
  assert.equal(
    actualRunFactsOf(stub({
      run_id: 'run-1', created_at: '2026-12-22T01:00:00.000Z',
      project_id: 'proj-a', run_org_id: null, work_org_id: null,
    }))('run-1')?.tenantId,
    null,
  );
});
