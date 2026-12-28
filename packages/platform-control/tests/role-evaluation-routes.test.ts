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
import { createRoleEvaluationPreregistrations } from '../src/training/role-evaluation-preregistration.js';
import { DEFAULT_PAIRING_KEY_SPEC } from '../src/training/preregistration.js';
import type { EvaluationCase, EvaluationRun } from '../src/training/evaluation-set.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  handleRoleEvaluationRequest,
  matchRoleEvaluationRoute,
  type RoleEvaluationRouteDeps,
  type RoleEvaluationRouteResult,
} from '../src/training/role-evaluation-routes.js';

const operator: Principal = { actorId: 'qc-lead', kind: 'operator', orgId: 'org-1' };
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
  // B5 CR01：预登记留档补租户/项目绑定列（与 schema-ladder 的 expand 补列同口径）。
  db.exec('ALTER TABLE role_evaluation_preregistrations ADD COLUMN IF NOT EXISTS tenant_id TEXT');
  db.exec('ALTER TABLE role_evaluation_preregistrations ADD COLUMN IF NOT EXISTS project_id TEXT');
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

test('matchRoleEvaluationRoute：预登记登记/留档路由各命中一个 op', (t) => {
  assert.deepEqual(
    matchRoleEvaluationRoute('POST', ['api', 'role-evaluation', 'preregistrations']),
    { op: 'prereg.create', params: {} },
  );
  assert.deepEqual(
    matchRoleEvaluationRoute('GET', ['api', 'role-evaluation', 'preregistrations', 'prereg-1']),
    { op: 'prereg.get', params: { setId: 'prereg-1' } },
  );
  assert.equal(matchRoleEvaluationRoute('PATCH', ['api', 'role-evaluation', 'preregistrations', 'prereg-1']), null);
});

test('preregistrations：POST 登记 201 → GET 留档 200；写读路由分别按 evaluation.manage/read 鉴权', async (t) => {
  const { db, deps: base } = fixture(t);
  const deps: RoleEvaluationRouteDeps = {
    ...base,
    preregistrations: createRoleEvaluationPreregistrations({
      db,
      now: () => '2026-01-01T00:00:00.000Z',
    }),
  };
  const created = await call(deps, 'POST', '/api/role-evaluation/preregistrations', {
    body: {
      setId: 'set-route-1',
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      projectId: 'proj-1',
      evaluationSet: { setId: 'set-route-1', caseIds: ['case-01', 'case-02'] },
      pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
      arms: [
        { armId: 'arm-collab', kind: 'collaboration' },
        { armId: 'arm-single', kind: 'single-run' },
        { armId: 'arm-fixed', kind: 'fixed-script' },
      ],
      strata: ['cluster-1'],
      primaryMetric: 'first-attempt-pass',
      delta: 0.05,
      stoppingRule: 'single-shot-no-retry',
      power: { target: 0.8 },
      seed: 20261222,
      B: 2000,
      minClusters: 1,
      sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
      lockedData: 'd',
      lockedApp: 'a',
      lockedBudget: 'b',
      lockedModelPolicy: 'm',
      lockedKnowledgeVersion: 'k',
      lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
    },
  });
  assert.equal(created?.status, 201);
  const view = created?.body as {
    preregistrationId: string; registeredAt: string; digest: string; tenantId: string; projectId: string;
  };
  assert.equal(view.registeredAt, '2026-01-01T00:00:00.000Z', '登记时刻由服务端时钟落库');
  assert.equal(view.tenantId, 'org-1', '租户只取鉴权主体');
  assert.equal(view.projectId, 'proj-1', '项目经主体授权后绑定留档');

  const got = await call(deps, 'GET', `/api/role-evaluation/preregistrations/${view.preregistrationId}`);
  assert.equal(got?.status, 200);
  assert.equal((got?.body as { preregistrationId: string }).preregistrationId, view.preregistrationId);

  // 客户端自报的 sealed/digest/now/preregistrationId 一律剥掉：封存字段只由服务端生成。
  const replay = await call(deps, 'POST', '/api/role-evaluation/preregistrations', {
    body: {
      setId: 'set-route-2',
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      projectId: 'proj-1',
      evaluationSet: { setId: 'set-route-2', caseIds: ['case-01', 'case-02'] },
      pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
      arms: [
        { armId: 'arm-collab', kind: 'collaboration' },
        { armId: 'arm-single', kind: 'single-run' },
        { armId: 'arm-fixed', kind: 'fixed-script' },
      ],
      strata: ['cluster-1'],
      primaryMetric: 'first-attempt-pass',
      delta: 0.05,
      stoppingRule: 'single-shot-no-retry',
      power: { target: 0.8 },
      seed: 20261222,
      B: 2000,
      minClusters: 1,
      sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
      lockedData: 'd',
      lockedApp: 'a',
      lockedBudget: 'b',
      lockedModelPolicy: 'm',
      lockedKnowledgeVersion: 'k',
      lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
      sealed: true,
      now: '1999-01-01T00:00:00.000Z',
      preregistrationId: 'prereg-fake-from-client',
    },
  });
  assert.equal(replay?.status, 201);
  assert.equal((replay?.body as { registeredAt: string }).registeredAt, '2026-01-01T00:00:00.000Z');
  assert.notEqual((replay?.body as { preregistrationId: string }).preregistrationId, 'prereg-fake-from-client');

  await assert.rejects(
    () => call(deps, 'POST', '/api/role-evaluation/preregistrations', {
      body: { setId: 'set-route-1' },
      principal: servicePrincipal,
    }),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED',
  );
  await assert.rejects(
    () => call(deps, 'GET', `/api/role-evaluation/preregistrations/${view.preregistrationId}`, {
      principal: servicePrincipal,
    }),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED',
  );
});

test('B7 prereg.get：未授权/缺绑定与不存在统一 ROLE_EVALUATION_PREREG_NOT_FOUND（不泄露存在性）', async () => {
  const record = {
    preregistrationId: 'prereg-1',
    digest: 'a'.repeat(64),
    tenantId: 'org-1' as string | null,
    projectId: 'proj-1' as string | null,
    setId: 'set-1',
    roleId: 'dm',
    scenarioId: 'scenario-s1',
    registeredAt: '2026-01-01T00:00:00.000Z',
    createdBy: 'qc-lead',
  };
  let current: typeof record | undefined = record;
  let deny = true;
  const port = {
    get: (id: string) => (current !== undefined && id === record.preregistrationId ? current : undefined),
    register: () => { throw new Error('unused'); },
  };
  const deps = {
    service: {} as never,
    get: () => undefined,
    list: () => [],
    runListFor: () => [],
    authorize: (principal: Principal, action: PlatformAction, resource?: { projectId?: string; orgId?: string }) => {
      if (resource === undefined) return;
      if (deny || resource.projectId !== 'proj-1' || resource.orgId !== 'org-1' || principal.orgId !== 'org-1') {
        throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', resource.projectId);
      }
    },
    preregistrations: port as never,
  } as unknown as RoleEvaluationRouteDeps;
  const asInvisible = (error: unknown) => error instanceof PlatformError
    && error.code === 'ROLE_EVALUATION_PREREG_NOT_FOUND'
    && error.message === '预登记 prereg-1 不存在';
  // 存在但资源域未授权 → 与不存在同码同文案
  await assert.rejects(
    () => call(deps, 'GET', '/api/role-evaluation/preregistrations/prereg-1', { principal: operator }),
    asInvisible,
  );
  // 不存在 → NOT_FOUND
  await assert.rejects(
    () => call(deps, 'GET', '/api/role-evaluation/preregistrations/prereg-missing', { principal: operator }),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_PREREG_NOT_FOUND',
  );
  // 主体缺租户 → 同不可见
  await assert.rejects(
    () => call(deps, 'GET', '/api/role-evaluation/preregistrations/prereg-1', { principal: { actorId: 'qc-lead', kind: 'operator' } }),
    asInvisible,
  );
  // 历史缺绑定留档 → 同不可见
  deny = false;
  current = { ...record, tenantId: null, projectId: null };
  await assert.rejects(
    () => call(deps, 'GET', '/api/role-evaluation/preregistrations/prereg-1', { principal: operator }),
    asInvisible,
  );
  // 授权通过 → 200
  current = record;
  const okResult = await call(deps, 'GET', '/api/role-evaluation/preregistrations/prereg-1', { principal: operator });
  assert.equal(okResult?.status, 200);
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
