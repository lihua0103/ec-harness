// TRN-01 角色评测路由：匹配只产出 op、请求体透传到服务、错误码原样抛出；用真实服务 + 内存库
// 跑通 create → edit → lock → evaluate → runs → verdicts → promotion-gate 一条链。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { AuthorizationError, LocalOperatorPolicy, type PlatformAction, type Principal } from '../src/policy.js';
import { applyRoleEvaluationSchema } from '../src/training/role-evaluation-schema.js';
import {
  roleEvaluationRunInsert,
  roleEvaluationRunListFor,
  roleEvaluationSetGetById,
  roleEvaluationSetGetByRoleScenario,
  roleEvaluationSetInsert,
  roleEvaluationSetList,
  roleEvaluationSetMarkLocked,
  roleEvaluationSetUpdate,
} from '../src/training/role-evaluation-store.js';
import { createRoleEvaluationService } from '../src/training/role-evaluation-service.js';
import type { EvaluationCase, EvaluationRun } from '../src/training/evaluation-set.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  handleRoleEvaluationRequest,
  matchRoleEvaluationRoute,
  type RoleEvaluationRouteDeps,
  type RoleEvaluationRouteResult,
} from '../src/training/role-evaluation-routes.js';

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

/** 一对盲测用例：case-h1 是留出，case-t1 是它的配对。 */
const pairedCases = (): EvaluationCase[] => [
  caseOf('case-h1', { blindPairWith: 'case-t1' }),
  caseOf('case-t1', { blindPairWith: 'case-h1' }),
];

const runOf = (setId: string, caseId: string, arm: EvaluationRun['arm'], passed = true): EvaluationRun => ({
  setId,
  caseId,
  arm,
  passed,
  score: passed ? 1 : 0,
});

const createBody = (patch: Record<string, unknown> = {}) => ({
  roleId: 'role-reviewer',
  scenarioId: 'scenario-s1',
  cases: pairedCases(),
  holdoutCaseIds: ['case-h1'],
  minPassRate: 0.5,
  minSamples: 2,
  masterDigest: MASTER_DIGEST,
  ...patch,
});

/** 内存库 + 真实存储端口 + 真实服务 + 路由依赖；时钟固定，鉴权用真实策略。 */
function fixture(t: TestContext, options: { authorize?: (principal: Principal, action: PlatformAction) => void } = {}) {
  const db = openFixtureDb(t);
  applyRoleEvaluationSchema(db);
  let clock = 0;
  const service = createRoleEvaluationService({
    get: (setId) => roleEvaluationSetGetById(db, setId),
    getByRoleScenario: (roleId, scenarioId) => roleEvaluationSetGetByRoleScenario(db, roleId, scenarioId),
    list: (filter) => roleEvaluationSetList(db, filter),
    insert: (record) => roleEvaluationSetInsert(db, record),
    update: (record, expectedRevision) => roleEvaluationSetUpdate(db, record, expectedRevision),
    markLocked: (record, expectedRevision) => roleEvaluationSetMarkLocked(db, record, expectedRevision),
    runInsert: (record) => roleEvaluationRunInsert(db, record),
    runListFor: (setId) => roleEvaluationRunListFor(db, setId),
    seenCaseIds: () => [],
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString(),
  });
  const policy = new LocalOperatorPolicy();
  const deps: RoleEvaluationRouteDeps = {
    service,
    get: (setId) => roleEvaluationSetGetById(db, setId),
    list: (filter) => roleEvaluationSetList(db, filter),
    runListFor: (setId) => roleEvaluationRunListFor(db, setId),
    authorize: options.authorize ?? ((principal, action) => policy.authorize(principal, action)),
  };
  return { db, service, deps };
}

/** 直接调入口：按 pathname 拆分段，query 与请求体由调用点给。 */
const call = async (
  deps: RoleEvaluationRouteDeps,
  method: string,
  path: string,
  options: { body?: unknown; principal?: Principal } = {},
): Promise<RoleEvaluationRouteResult | null> => {
  const url = new URL(path, 'http://127.0.0.1');
  return handleRoleEvaluationRequest(deps, {
    method,
    segments: url.pathname.split('/').filter(Boolean),
    query: url.searchParams,
    readJsonBody: async () => options.body,
    principal: options.principal ?? operator,
  });
};

test('matchRoleEvaluationRoute：九条路由各命中一个 op，非本模块路径返回 null', (t) => {
  assert.deepEqual(matchRoleEvaluationRoute('GET', ['api', 'role-evaluation', 'sets']), { op: 'set.list', params: {} });
  assert.deepEqual(matchRoleEvaluationRoute('POST', ['api', 'role-evaluation', 'sets']), { op: 'set.create', params: {} });
  assert.deepEqual(
    matchRoleEvaluationRoute('GET', ['api', 'role-evaluation', 'sets', 'rs-1']),
    { op: 'set.get', params: { setId: 'rs-1' } },
  );
  assert.deepEqual(
    matchRoleEvaluationRoute('PATCH', ['api', 'role-evaluation', 'sets', 'rs-1']),
    { op: 'set.edit', params: { setId: 'rs-1' } },
  );
  assert.deepEqual(
    matchRoleEvaluationRoute('POST', ['api', 'role-evaluation', 'sets', 'rs-1', 'lock']),
    { op: 'set.lock', params: { setId: 'rs-1' } },
  );
  assert.deepEqual(
    matchRoleEvaluationRoute('POST', ['api', 'role-evaluation', 'sets', 'rs-1', 'evaluate']),
    { op: 'set.evaluate', params: { setId: 'rs-1' } },
  );
  assert.deepEqual(
    matchRoleEvaluationRoute('GET', ['api', 'role-evaluation', 'sets', 'rs-1', 'runs']),
    { op: 'set.runs', params: { setId: 'rs-1' } },
  );
  assert.deepEqual(
    matchRoleEvaluationRoute('GET', ['api', 'role-evaluation', 'verdicts']),
    { op: 'verdict.latest', params: {} },
  );
  assert.deepEqual(
    matchRoleEvaluationRoute('GET', ['api', 'role-evaluation', 'promotion-gate']),
    { op: 'gate.get', params: {} },
  );
  // 带不带 api 前缀都认。
  assert.deepEqual(matchRoleEvaluationRoute('GET', ['role-evaluation', 'verdicts']), { op: 'verdict.latest', params: {} });
});

test('matchRoleEvaluationRoute：方法不符、路径段形状不符一律返回 null', (t) => {
  assert.equal(matchRoleEvaluationRoute('PUT', ['api', 'role-evaluation', 'sets']), null);
  assert.equal(matchRoleEvaluationRoute('DELETE', ['api', 'role-evaluation', 'sets', 'rs-1']), null);
  assert.equal(matchRoleEvaluationRoute('POST', ['api', 'role-evaluation', 'sets', 'rs-1']), null);
  assert.equal(matchRoleEvaluationRoute('GET', ['api', 'role-evaluation', 'sets', 'rs-1', 'lock']), null);
  assert.equal(matchRoleEvaluationRoute('PATCH', ['api', 'role-evaluation', 'sets', 'rs-1', 'lock']), null);
  assert.equal(matchRoleEvaluationRoute('GET', ['api', 'role-evaluation', 'sets', 'rs-1', 'evaluate']), null);
  assert.equal(matchRoleEvaluationRoute('POST', ['api', 'role-evaluation', 'sets', 'rs-1', 'runs']), null);
  assert.equal(matchRoleEvaluationRoute('POST', ['api', 'role-evaluation', 'verdicts']), null);
  assert.equal(matchRoleEvaluationRoute('GET', ['api', 'role-evaluation', 'verdicts', 'extra']), null);
  assert.equal(matchRoleEvaluationRoute('GET', ['api', 'role-evaluation', 'promotion-gate', 'extra']), null);
  assert.equal(matchRoleEvaluationRoute('GET', ['api', 'role-evaluation', 'unknown']), null);
  assert.equal(matchRoleEvaluationRoute('GET', ['api', 'training', 'projects']), null);
  assert.equal(matchRoleEvaluationRoute('GET', ['api', 'works']), null);
});

test('handleRoleEvaluationRequest：非本模块路径返回 null，不调服务', async (t) => {
  const { deps } = fixture(t);
  const result = await call(deps, 'GET', '/api/works');
  assert.equal(result, null);
});

test('set.list：不带过滤列出全部，带 roleId/scenarioId 透传到读口', async (t) => {
  const { deps } = fixture(t);
  assert.equal((await call(deps, 'POST', '/api/role-evaluation/sets', { body: createBody() }))?.status, 201);

  const all = await call(deps, 'GET', '/api/role-evaluation/sets');
  assert.equal(all?.status, 200);
  assert.equal((all?.body as { items: unknown[] }).items.length, 1);

  const hit = await call(deps, 'GET', '/api/role-evaluation/sets?roleId=role-reviewer&scenarioId=scenario-s1');
  assert.equal((hit?.body as { items: unknown[] }).items.length, 1);
  const miss = await call(deps, 'GET', '/api/role-evaluation/sets?roleId=role-other');
  assert.equal((miss?.body as { items: unknown[] }).items.length, 0);
});

test('set.create：201 公开视图，请求体字段透传到服务', async (t) => {
  const { deps } = fixture(t);
  const created = await call(deps, 'POST', '/api/role-evaluation/sets', { body: createBody() });
  assert.equal(created?.status, 201);
  const view = created?.body as { setId: string; state: string; minPassRate: number; createdBy: string };
  assert.equal(view.state, 'DRAFT');
  assert.equal(view.minPassRate, 0.5);
  assert.equal(view.createdBy, operator.actorId);
  assert.equal('scoringKeyRef' in view, false, '对外视图不含评分母本引用');
});

test('set.get：命中 200 公开视图，缺失抛 ROLE_EVALUATION_SET_NOT_FOUND', async (t) => {
  const { deps } = fixture(t);
  const created = await call(deps, 'POST', '/api/role-evaluation/sets', { body: createBody() });
  const setId = (created?.body as { setId: string }).setId;
  const got = await call(deps, 'GET', `/api/role-evaluation/sets/${setId}`);
  assert.equal(got?.status, 200);
  assert.equal((got?.body as { setId: string }).setId, setId);

  await assert.rejects(
    () => call(deps, 'GET', '/api/role-evaluation/sets/rs-missing'),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_SET_NOT_FOUND',
  );
});

test('set.edit：修订号对齐时抬修订，过期抛 ROLE_EVALUATION_REVISION_STALE', async (t) => {
  const { deps } = fixture(t);
  const created = await call(deps, 'POST', '/api/role-evaluation/sets', { body: createBody() });
  const setId = (created?.body as { setId: string }).setId;
  const edited = await call(deps, 'PATCH', `/api/role-evaluation/sets/${setId}`, {
    body: { cases: pairedCases(), holdoutCaseIds: ['case-h1'], minPassRate: 0.75, expectedRevision: 1 },
  });
  assert.equal(edited?.status, 200);
  assert.equal((edited?.body as { revision: number }).revision, 2);
  assert.equal((edited?.body as { minPassRate: number }).minPassRate, 0.75);

  await assert.rejects(
    () => call(deps, 'PATCH', `/api/role-evaluation/sets/${setId}`, {
      body: { cases: pairedCases(), holdoutCaseIds: ['case-h1'], expectedRevision: 1 },
    }),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_REVISION_STALE',
  );
});

test('set.lock：请求体 expectedRevision 透传，命中后 200 LOCKED，缺字段按入参非法拒绝', async (t) => {
  const { deps } = fixture(t);
  const created = await call(deps, 'POST', '/api/role-evaluation/sets', { body: createBody() });
  const setId = (created?.body as { setId: string }).setId;

  // 未冻结时缺 expectedRevision：服务层 requireCount 拒绝。
  await assert.rejects(
    () => call(deps, 'POST', `/api/role-evaluation/sets/${setId}/lock`, { body: {} }),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_INPUT_INVALID',
  );

  const locked = await call(deps, 'POST', `/api/role-evaluation/sets/${setId}/lock`, { body: { expectedRevision: 1 } });
  assert.equal(locked?.status, 200);
  assert.equal((locked?.body as { state: string }).state, 'LOCKED');
});

test('set.evaluate：请求体 runs 透传，返回 200 判定结论并落一条运行记录', async (t) => {
  const { deps, db } = fixture(t);
  const created = await call(deps, 'POST', '/api/role-evaluation/sets', { body: createBody() });
  const setId = (created?.body as { setId: string }).setId;
  await call(deps, 'POST', `/api/role-evaluation/sets/${setId}/lock`, { body: { expectedRevision: 1 } });
  const evaluated = await call(deps, 'POST', `/api/role-evaluation/sets/${setId}/evaluate`, {
    body: {
      runs: [
        runOf(setId, 'case-h1', 'treatment'),
        runOf(setId, 'case-h1', 'control'),
        runOf(setId, 'case-t1', 'treatment'),
      ],
    },
  });
  assert.equal(evaluated?.status, 200);
  assert.deepEqual(evaluated?.body, { ok: true, passRate: 1, samples: 3 });
  assert.equal(roleEvaluationRunListFor(db, setId).length, 1);

  await assert.rejects(
    () => call(deps, 'POST', `/api/role-evaluation/sets/${setId}/evaluate`, { body: {} }),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_INPUT_INVALID',
  );
});

test('set.runs：200 items，条目给公开字段、verdict 还原成结论对象', async (t) => {
  const { deps } = fixture(t);
  const created = await call(deps, 'POST', '/api/role-evaluation/sets', { body: createBody() });
  const setId = (created?.body as { setId: string }).setId;
  const empty = await call(deps, 'GET', `/api/role-evaluation/sets/${setId}/runs`);
  assert.equal(empty?.status, 200);
  assert.equal((empty?.body as { items: unknown[] }).items.length, 0);

  await call(deps, 'POST', `/api/role-evaluation/sets/${setId}/lock`, { body: { expectedRevision: 1 } });
  await call(deps, 'POST', `/api/role-evaluation/sets/${setId}/evaluate`, {
    body: { runs: [runOf(setId, 'case-h1', 'treatment')] },
  });
  const runs = await call(deps, 'GET', `/api/role-evaluation/sets/${setId}/runs`);
  const items = (runs?.body as { items: { verdict: unknown; samples: number | null; actor: string }[] }).items;
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].verdict, { ok: false, code: 'EVALUATION_LOW_SAMPLE' });
  assert.equal(items[0].samples, null);
  assert.equal(items[0].actor, operator.actorId);
  assert.equal(JSON.stringify(items).includes('scoringKeyRef'), false);

  await assert.rejects(
    () => call(deps, 'GET', '/api/role-evaluation/sets/rs-missing/runs'),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_SET_NOT_FOUND',
  );
});

test('verdicts 与 promotion-gate：无评测给 null / allowed false，评测通过后放行', async (t) => {
  const { deps } = fixture(t);
  const created = await call(deps, 'POST', '/api/role-evaluation/sets', { body: createBody() });
  const setId = (created?.body as { setId: string }).setId;

  const before = await call(deps, 'GET', '/api/role-evaluation/verdicts?roleId=role-reviewer&scenarioId=scenario-s1');
  assert.equal(before?.status, 200);
  assert.deepEqual(before?.body, { verdict: null });
  const gateBefore = await call(deps, 'GET', '/api/role-evaluation/promotion-gate?roleId=role-reviewer&scenarioId=scenario-s1');
  assert.deepEqual(gateBefore?.body, { allowed: false });

  await call(deps, 'POST', `/api/role-evaluation/sets/${setId}/lock`, { body: { expectedRevision: 1 } });
  const verdict = (await call(deps, 'POST', `/api/role-evaluation/sets/${setId}/evaluate`, {
    body: {
      runs: [
        runOf(setId, 'case-h1', 'treatment'),
        runOf(setId, 'case-h1', 'control'),
        runOf(setId, 'case-t1', 'treatment'),
      ],
    },
  }))?.body;

  const after = await call(deps, 'GET', '/api/role-evaluation/verdicts?roleId=role-reviewer&scenarioId=scenario-s1');
  assert.deepEqual(after?.body, { verdict });
  const gateAfter = await call(deps, 'GET', '/api/role-evaluation/promotion-gate?roleId=role-reviewer&scenarioId=scenario-s1');
  assert.deepEqual(gateAfter?.body, { allowed: true, verdict });

  // query 缺必填项：服务层 requireText 拒绝。
  await assert.rejects(
    () => call(deps, 'GET', '/api/role-evaluation/verdicts'),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_INPUT_INVALID',
  );
  await assert.rejects(
    () => call(deps, 'GET', '/api/role-evaluation/promotion-gate?roleId=role-reviewer'),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_INPUT_INVALID',
  );
});

test('缺必填字段抛 ROLE_EVALUATION_INPUT_INVALID；请求体非对象同样拒绝', async (t) => {
  const { deps, db } = fixture(t);
  await assert.rejects(
    () => call(deps, 'POST', '/api/role-evaluation/sets', { body: createBody({ roleId: undefined }) }),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_INPUT_INVALID',
  );
  await assert.rejects(
    () => call(deps, 'POST', '/api/role-evaluation/sets', { body: createBody({ minSamples: 0 }) }),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_INPUT_INVALID',
  );
  await assert.rejects(
    () => call(deps, 'POST', '/api/role-evaluation/sets', { body: [1, 2] }),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_INPUT_INVALID',
  );
  assert.equal(roleEvaluationSetList(db).length, 0, '被拒的请求不落库');
});

test('未授权被拒：读路由缺 evaluation.read、写路由缺 evaluation.manage 各拦一条', async (t) => {
  const { deps } = fixture(t);
  await assert.rejects(
    () => call(deps, 'GET', '/api/role-evaluation/sets', { principal: servicePrincipal }),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED',
  );
  await assert.rejects(
    () => call(deps, 'POST', '/api/role-evaluation/sets', { body: createBody(), principal: servicePrincipal }),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED',
  );
});

test('真实服务链：create → edit → lock → evaluate → runs → verdicts → promotion-gate', async (t) => {
  const { deps } = fixture(t);
  const created = await call(deps, 'POST', '/api/role-evaluation/sets', { body: createBody() });
  assert.equal(created?.status, 201);
  const setId = (created?.body as { setId: string }).setId;
  assert.equal((created?.body as { revision: number }).revision, 1);

  const edited = await call(deps, 'PATCH', `/api/role-evaluation/sets/${setId}`, {
    body: { cases: pairedCases(), holdoutCaseIds: ['case-h1'], minSamples: 3, expectedRevision: 1 },
  });
  assert.equal((edited?.body as { revision: number }).revision, 2);

  const locked = await call(deps, 'POST', `/api/role-evaluation/sets/${setId}/lock`, { body: { expectedRevision: 2 } });
  assert.equal((locked?.body as { state: string }).state, 'LOCKED');

  const evaluated = await call(deps, 'POST', `/api/role-evaluation/sets/${setId}/evaluate`, {
    body: {
      runs: [
        runOf(setId, 'case-h1', 'treatment'),
        runOf(setId, 'case-h1', 'control'),
        runOf(setId, 'case-t1', 'treatment'),
      ],
    },
  });
  assert.deepEqual(evaluated?.body, { ok: true, passRate: 1, samples: 3 });

  const runs = await call(deps, 'GET', `/api/role-evaluation/sets/${setId}/runs`);
  assert.equal((runs?.body as { items: unknown[] }).items.length, 1);

  const verdicts = await call(deps, 'GET', '/api/role-evaluation/verdicts?roleId=role-reviewer&scenarioId=scenario-s1');
  assert.deepEqual(verdicts?.body, { verdict: { ok: true, passRate: 1, samples: 3 } });

  const gate = await call(deps, 'GET', '/api/role-evaluation/promotion-gate?roleId=role-reviewer&scenarioId=scenario-s1');
  assert.deepEqual(gate?.body, { allowed: true, verdict: { ok: true, passRate: 1, samples: 3 } });
});
