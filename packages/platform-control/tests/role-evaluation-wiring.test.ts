/** 角色评测接线用例：内存库 + 真实 schema + 接线装配，覆盖 sets 列表返回、未匹配返回 null
 *  与无 evaluation.read 时的授权错误。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthorizationError, LocalOperatorPolicy, type Principal } from '../src/policy.js';
import { applyRoleEvaluationSchema } from '../src/training/role-evaluation-schema.js';
import type { EvaluationCase } from '../src/training/evaluation-set.js';
import { createRoleEvaluationWiring } from '../src/wiring/role-evaluation-wiring.js';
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
    authorize: (principal, action) => policy.authorize(principal, action),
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
