/** KG5 r1 AC1-3：控制面审核清点与候选隔离处置（HTTP 路由 + 访问面接线 + 审核委托映射）。
 *  覆盖：GET /api/knowledge/review/inventory 200 脱敏聚合透传、租户只来自已授权主体（请求体不参与）；
 *  POST /api/knowledge/review/hold 命令透传（CR-02：revision 正安全整数、expectedVersion 非负安全整数
 *  合法 0 放行、held 必须布尔、reasonCode 封闭枚举、evidenceRef 必填封闭格式，非法一律 400 禁静默补值）；
 *  访问面能力缺席
 *  503 KNOWLEDGE_SERVICE_UNAVAILABLE（不静默）；service 主体 403；managedReview 无桥绑定时显式
 *  拒绝（403，禁止绕过直连）；HttpKnowledgeAccess：hold 经 REVIEW_PURPOSES 显式映射
 *  purpose=knowledge.review.state（服务凭据委托通道，主体自报头不参与），形状不符 fail-closed；
 *  inventory 走与 /knowledge/read 同 CONTROL_READ_ROUTES 可信服务读通道（body 恒空）。
 *  全部合成数据/临时目录，不触真实业务库。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer } from '../src/http.js';
import { HttpKnowledgeAccess, REVIEW_PURPOSES } from '@ec-clinical/platform-knowledge/access';
import { EnterpriseClinicalPolicy } from '../src/identity/enterprise-clinical-policy.js';

const operator = { actorId: 'user:kg5', kind: 'operator', orgId: 'acme', region: 'eu' };
const serviceActor = { actorId: 'service:worker', kind: 'service' };
const FACTS = {
  totalRevisions: 12, distinctItems: 5, latestRevisions: 5, historyRevisions: 7,
  byState: { ACTIVE: 3, CANDIDATE: 4, REVOKED: 1, SUPERSEDED: 2, CONFLICT: 2 },
  nonCardRevisions: 6, heldCandidates: 2, incompleteCardRevisions: 1, unparseableRevisions: 0,
};

const setup = async (authenticate = () => operator, access = null, policy) => {
  const root = await mkdtemp(join(tmpdir(), 'kg5-inventory-hold-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, policy, { requireArtifacts: false });
  if (access !== null) service.setKnowledgeAccess(access);
  const api = await startWorkbenchServer({ service, authenticate });
  return { root, service, api };
};
const teardown = async (ctx) => {
  await ctx.api.close();
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

test('KG5 AC1：GET /api/knowledge/review/inventory 200 脱敏聚合透传（租户只来自授权主体）', async () => {
  let seen = null;
  const access = { inventoryFacts: async (principal) => { seen = principal; return FACTS; } };
  const ctx = await setup(undefined, access);
  try {
    const res = await fetch(`${ctx.api.url}/api/knowledge/review/inventory`);
    assert.equal(res.status, 200, '审核清点路由必须存在');
    assert.deepEqual(await res.json(), FACTS);
    assert.equal(seen.kind, 'operator');
    assert.equal(seen.orgId, 'acme');
    assert.equal(seen.region, 'eu');
  } finally { await teardown(ctx); }
});

test('KG5 AC1：访问面缺 inventoryFacts 能力 → 503 KNOWLEDGE_SERVICE_UNAVAILABLE，不静默', async () => {
  const ctx = await setup(undefined, {});
  try {
    const res = await fetch(`${ctx.api.url}/api/knowledge/review/inventory`);
    assert.equal(res.status, 503);
    assert.equal(((await res.json())).code, 'KNOWLEDGE_SERVICE_UNAVAILABLE');
  } finally { await teardown(ctx); }
});

test('KG5 AC1-3：service 主体不可达（403，仅 operator）', async () => {
  const access = {
    inventoryFacts: async () => FACTS,
    setReviewCandidateHold: async () => ({ held: true, version: 1, changed: true }),
  };
  const ctx = await setup(() => serviceActor, access);
  try {
    const list = await fetch(`${ctx.api.url}/api/knowledge/review/inventory`);
    assert.equal(list.status, 403, 'service 主体不得读审核清点');
    const hold = await fetch(`${ctx.api.url}/api/knowledge/review/hold`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ knowledgeId: 'k-1', revision: 1, expectedVersion: 0, held: true, reasonCode: 'RELEASE_HOLD', evidenceRef: 'ev-1' }),
    });
    assert.equal(hold.status, 403, 'service 主体不得执行隔离命令');
  } finally { await teardown(ctx); }
});

test('KG5 AC3：POST /api/knowledge/review/hold 200 命令透传（合法 expectedVersion 0 与正整数均放行）', async () => {
  const seen = [];
  const access = { setReviewCandidateHold: async (principal, context, input) => {
    seen.push(input);
    return { held: true, version: input.expectedVersion + 1, changed: true };
  } };
  const ctx = await setup(undefined, access);
  try {
    const res = await fetch(`${ctx.api.url}/api/knowledge/review/hold`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ knowledgeId: 'k-1', revision: 2, expectedVersion: 2, held: true, reasonCode: 'RELEASE_HOLD', evidenceRef: 'ev-1' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { held: true, version: 3, changed: true });
    // 合法 0：首次隔离（尚无隔离行）CAS 版本为 0，必须放行，不得被防呆误拒。
    const first = await fetch(`${ctx.api.url}/api/knowledge/review/hold`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ knowledgeId: 'k-2', revision: 1, expectedVersion: 0, held: true, reasonCode: 'TEST_ARTIFACT', evidenceRef: 'ev.2-x' }),
    });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { held: true, version: 1, changed: true });
    assert.deepEqual(seen, [
      { knowledgeId: 'k-1', revision: 2, expectedVersion: 2, held: true, reasonCode: 'RELEASE_HOLD', evidenceRef: 'ev-1' },
      { knowledgeId: 'k-2', revision: 1, expectedVersion: 0, held: true, reasonCode: 'TEST_ARTIFACT', evidenceRef: 'ev.2-x' },
    ]);
  } finally { await teardown(ctx); }
});

test('KG5 AC3：隔离命令防呆 400（CR-02：禁静默补值——revision/expectedVersion/held/reasonCode/evidenceRef/knowledgeId 逐项拒绝）', async () => {
  const access = { setReviewCandidateHold: async () => ({ held: true, version: 1, changed: true }) };
  const ctx = await setup(undefined, access);
  try {
    const post = (payload) => fetch(`${ctx.api.url}/api/knowledge/review/hold`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const valid = { knowledgeId: 'k-1', revision: 1, expectedVersion: 0, held: true, reasonCode: 'RELEASE_HOLD', evidenceRef: 'ev-1' };
    const cases = [
      ['缺 knowledgeId', { ...valid, knowledgeId: '' }, 'knowledgeId'],
      ['revision 0（正安全整数）', { ...valid, revision: 0 }, 'revision'],
      ['revision 小数（非安全整数语义）', { ...valid, revision: 1.5 }, 'revision'],
      ['expectedVersion -1（非负安全整数）', { ...valid, expectedVersion: -1 }, 'expectedVersion'],
      ['缺 held（不得静默变恢复）', { ...valid, held: undefined }, 'held'],
      ['held 字符串强转歧义', { ...valid, held: 'true' }, 'held'],
      ['reasonCode 不在封闭枚举', { ...valid, reasonCode: 'QC-HOLD' }, 'reasonCode'],
      ['缺 evidenceRef', { ...valid, evidenceRef: undefined }, 'evidenceRef'],
      ['evidenceRef 路径形态', { ...valid, evidenceRef: '../x' }, 'evidenceRef'],
      ['evidenceRef 空白', { ...valid, evidenceRef: 'ev 1' }, 'evidenceRef'],
    ];
    for (const [label, payload] of cases) {
      const res = await post(payload);
      assert.equal(res.status, 400, `${label} 必须 400`);
      const body = await res.json();
      assert.equal(body.code, 'REQUEST_JSON_INVALID', `${label} 错误码必须 REQUEST_JSON_INVALID`);
    }
  } finally { await teardown(ctx); }
});

test('KG5 AC3：managedReview 无桥绑定 → 403 显式拒绝，禁止绕过直连访问面', async () => {
  let calls = 0;
  const access = {
    setReviewCandidateHold: async () => { calls += 1; return { held: true, version: 1, changed: true }; },
    reviewCandidates: async () => [],
  };
  const ctx = await setup(undefined, access);
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const res = await fetch(`${ctx.api.url}/api/knowledge/review/hold`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ knowledgeId: 'k-1', revision: 1, expectedVersion: 0, held: true, reasonCode: 'RELEASE_HOLD', evidenceRef: 'ev-1' }),
    });
    assert.equal(res.status, 403, 'managedReview 无对应绑定必须显式拒绝');
    assert.equal(calls, 0, '拒绝路径不得触达访问面（不绕过桥）');
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
    await teardown(ctx);
  }
});

test('KG5 AC3：HttpKnowledgeAccess 委托 /review/candidates/hold purpose=knowledge.review.state（不携带主体自报头）', async () => {
  assert.equal(REVIEW_PURPOSES['/review/candidates/hold'], 'knowledge.review.state');
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { held: true, version: 7, changed: true } }) };
  };
  try {
    const access = new HttpKnowledgeAccess('http://127.0.0.1:9', {
      reviewDelegation: {
        origin: 'http://127.0.0.1:9', subjectService: 'service:control', keyId: 'k1', audience: 'knowledge',
        sign: async () => ({ token: 'deleg-token', signature: 'sig' }),
      },
    });
    const result = await access.setReviewCandidateHold(
      { actorId: 'user:op', kind: 'operator', orgId: 'acme', region: 'eu' },
      { pluginId: 'dm-dvp', projectId: 'study-a', orgId: 'acme', region: 'eu' },
      { knowledgeId: 'k-1', revision: 2, expectedVersion: 1, held: true, reasonCode: 'RELEASE_HOLD' });
    assert.deepEqual(result, { held: true, version: 7, changed: true });
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0].url).pathname, '/review/candidates/hold');
    assert.equal(calls[0].init.headers['x-dsh-purpose'], 'knowledge.review.state');
    assert.equal(calls[0].init.headers['x-dsh-subject'], undefined, '委托通道不携带主体自报头');
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      context: { pluginId: 'dm-dvp', projectId: 'study-a', orgId: 'acme', region: 'eu' },
      knowledgeId: 'k-1', revision: 2, expectedVersion: 1, held: true, reasonCode: 'RELEASE_HOLD',
    });
  } finally { globalThis.fetch = realFetch; }
});

test('KG5 AC3：委托形状不符 fail-closed（revision<1 → PRESENTATION_DENIED，不出网）', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); throw new Error('MUST_NOT_FETCH'); };
  try {
    const access = new HttpKnowledgeAccess('http://127.0.0.1:9', {
      reviewDelegation: {
        origin: 'http://127.0.0.1:9', subjectService: 'service:control', keyId: 'k1', audience: 'knowledge',
        sign: async () => ({ token: 'deleg-token', signature: 'sig' }),
      },
    });
    await assert.rejects(
      () => access.setReviewCandidateHold(
        { actorId: 'user:op', kind: 'operator', orgId: 'acme', region: 'eu' },
        { pluginId: 'dm-dvp', projectId: 'study-a', orgId: 'acme', region: 'eu' },
        { knowledgeId: 'k-1', revision: 0, expectedVersion: 1, held: true, reasonCode: 'RELEASE_HOLD' }),
      /KNOWLEDGE_SERVICE_PRESENTATION_DENIED/,
    );
    assert.equal(calls.length, 0, '形状拒绝不得出网');
  } finally { globalThis.fetch = realFetch; }
});

test('KG5 AC1：HttpKnowledgeAccess 清点走可信服务读通道（Bearer 服务凭据、body 恒空、无主体自报头）', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: FACTS }) };
  };
  try {
    const access = new HttpKnowledgeAccess('http://127.0.0.1:9', { serviceToken: 'service-cred' });
    const facts = await access.inventoryFacts({ actorId: 'user:op', kind: 'operator', orgId: 'acme', region: 'eu' });
    assert.deepEqual(facts, FACTS);
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0].url).pathname, '/inventory-facts');
    assert.equal(calls[0].init.headers.authorization, 'Bearer service-cred');
    assert.equal(calls[0].init.body, '{}', '清点 body 恒空，租户不来自请求体');
    assert.equal(calls[0].init.headers['x-dsh-subject'], undefined, '可信服务通道不携带主体自报头');
  } finally { globalThis.fetch = realFetch; }
});

test('KG5 r3/r4：代理 HTTP 层错误映射——HELD/TENANT_REQUIRED 403、HOLD_STORE_UNSUPPORTED 503、VERSION_STALE/NOT_HELD 409', async () => {
  const cases = [
    ['KNOWLEDGE_REVIEW_CANDIDATE_HELD', 'hold', 403],
    ['KNOWLEDGE_INVENTORY_TENANT_REQUIRED', 'inventory', 403],
    ['KNOWLEDGE_HOLD_STORE_UNSUPPORTED', 'hold', 503],
    ['KNOWLEDGE_HOLD_VERSION_STALE', 'hold', 409],
    ['KNOWLEDGE_HOLD_NOT_HELD', 'hold', 409],
  ];
  for (const [code, capability, expected] of cases) {
    const access = {
      setReviewCandidateHold: async () => { throw new Error(code); },
      inventoryFacts: async () => { throw new Error(code); },
    };
    const ctx = await setup(undefined, access);
    try {
      const res = capability === 'hold'
        ? await fetch(`${ctx.api.url}/api/knowledge/review/hold`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ knowledgeId: 'k-1', revision: 1, expectedVersion: 0, held: true, reasonCode: 'RELEASE_HOLD', evidenceRef: 'ev-1' }),
        })
        : await fetch(`${ctx.api.url}/api/knowledge/review/inventory`);
      assert.equal(res.status, expected, `${code} 代理必须映射 ${expected}`);
      assert.equal(((await res.json())).code, code, `${code} 错误码必须原样带出，不静默折成 500`);
    } finally { await teardown(ctx); }
  }
});

test('KG5 r3：managedReview 合法桥绑定正向——reviewer 经临床审核桥绑定候选后透传隔离命令（200）', async () => {
  const clock = Date.parse('2026-12-01T12:00:00.000Z');
  const at = (delta) => new Date(clock + delta).toISOString();
  const tenant = { orgId: 'org.kg5', region: 'CN' };
  const policy = new EnterpriseClinicalPolicy({ ...tenant, intervalMs: 60000, now: () => clock, allowedApps: ['listing'] });
  policy.sync({
    ...tenant, source: 'corp', capturedAt: at(-1000),
    projects: [{ projectId: 'proj-x', members: [
      { subjectId: 'user:kg5-rev', state: 'active', effectiveAt: at(-3000), expiresAt: at(8000), clinicalRoles: ['clinical.qc'] },
    ] }],
  });
  const reviewer = { ...tenant, actorId: 'user:kg5-rev', kind: 'operator', role: 'reviewer' };
  const seen = [];
  const access = {
    reviewCandidates: async (principal, context, query) => {
      seen.push({ context, query });
      return [{ candidateId: 'k-pos', revision: 2, projectId: 'proj-x' }];
    },
    setReviewCandidateHold: async (principal, context, input) => {
      seen.push({ holdContext: context, input });
      return { held: true, version: 3, changed: true };
    },
  };
  const ctx = await setup(() => reviewer, access, policy);
  try {
    const res = await fetch(`${ctx.api.url}/api/knowledge/review/hold`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ knowledgeId: 'k-pos', revision: 2, expectedVersion: 1, held: true, reasonCode: 'RELEASE_HOLD', evidenceRef: 'ev-1' }),
    });
    assert.equal(res.status, 200, 'managedReview 下桥绑定候选命中必须放行');
    assert.deepEqual(await res.json(), { held: true, version: 3, changed: true });
    assert.deepEqual(seen[0].query, { projectId: 'proj-x', candidateId: 'k-pos' }, '必须先经桥绑定候选检索');
    assert.equal(seen[1].holdContext.projectId, 'proj-x', '隔离命令上下文租户必须来自桥绑定结果');
    assert.equal(seen[1].input.knowledgeId, 'k-pos', '命令透传不得改写');
    assert.equal(seen[1].input.evidenceRef, 'ev-1', 'KG5-SVC r3：evidenceRef 合同必填并无条件转发');
  } finally { await teardown(ctx); }
});
