// KG5 AC1-3 接线回归（PG-free）：/inventory-facts 走 CONTROL_READ_ROUTES 可信只读通道
// （计数租户=已认证主体；body 自报主体/租户一律 KNOWLEDGE_INVENTORY_INPUT_REJECTED，缺租户授权 403
// 不得返回 0）；/review/candidates/hold 与候选终态同强度：输入严判不强转（held/knowledgeId/
// revision/expectedVersion/reasonCode 类型不符 400；evidenceRef 缺失/非字符串/形态不符 400
// EVIDENCE_INVALID），reasonCode/evidenceRef 用 revision-hold.ts 导出的真实封闭判定（HTTP 与 service
// 同一真源，词表外 reasonCode 在路由即拒，不落到 mock 服务兜底）；KNOWLEDGE_HOLD_VERSION_STALE→409、
// KNOWLEDGE_HOLD_STORE_UNSUPPORTED→503；候选清单批量附带 held/holdVersion（无记录默认 false/0）；
// accept/终态在 FOR UPDATE 后锁持有行拒绝 held（同租户精确对），反向（held=false）不误伤。
// KG5-SVC r3：真实调用正反测——真实 KnowledgeService.searchPinned 显式候选按可信快照租户精确修订
// 复核隔离标记（held 不返回、未挂候选照常、异域标记不误杀、判定读不到 fail-closed）；真实
// setRevisionHold 经 HTTP 写入/幂等重放/版本陈旧/恢复/无标记恢复拒绝与无连接 503。
// 并行模块（revision-hold.ts / read-facts/inventory-facts.ts / store.inventoryFacts）已合并入 src，
// 经 tests/src-loader.mjs 映射后联测，不写 lib、不连 PG。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createKnowledgeServiceServer, credentialAuthenticator, KnowledgeService } from '../lib/index.js';
import { acceptReviewCandidate, revisionHoldsFor, setCandidateState } from '../lib/review.js';
import { knowledgeErrorStatus } from '../lib/http.js';
import { digest } from '../lib/schema.js';

const tenant = { orgId: 't1', region: 'r1' };

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

async function postJson(origin, path, token, body) {
  const response = await fetch(origin + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body ?? {}),
  });
  return { status: response.status, payload: await response.json() };
}

async function httpFixture(t, { principals, service }) {
  const credentials = principals.map((principal) => ({ principal, token: randomUUID() }));
  const authenticator = credentialAuthenticator(credentials);
  const origin = await listen(t, createKnowledgeServiceServer({
    service,
    authenticator,
    serviceAuthenticator: authenticator,
  }));
  const tokenOf = (index) => credentials[index].token;
  return { origin, tokenOf };
}

test('错误映射：VERSION_STALE→409、STORE_UNSUPPORTED→503、TENANT_REQUIRED→403', () => {
  assert.equal(knowledgeErrorStatus('KNOWLEDGE_HOLD_VERSION_STALE'), 409);
  assert.equal(knowledgeErrorStatus('KNOWLEDGE_HOLD_STORE_UNSUPPORTED'), 503);
  assert.equal(knowledgeErrorStatus('KNOWLEDGE_INVENTORY_TENANT_REQUIRED'), 403);
  assert.equal(knowledgeErrorStatus('KNOWLEDGE_REVIEW_CANDIDATE_HELD'), 403);
});

test('inventory-facts: 可信租户只读计数；body 自报主体拒绝；缺租户授权 403 不给 0', async (t) => {
  const seen = [];
  const service = {
    // 与真实 KnowledgeService.inventoryFacts 同合同（缺租户授权拒绝，不返回 0）：
    // 夹具复刻合同仅为验证 http 路由接线与 403 映射；服务本体由合并后类型检查与联测覆盖。
    inventoryFacts(principal) {
      seen.push(principal);
      if (typeof principal.orgId !== 'string' || principal.orgId.trim() === ''
        || typeof principal.region !== 'string' || principal.region.trim() === '')
        throw new Error('KNOWLEDGE_INVENTORY_TENANT_REQUIRED');
      return { totalRevisions: 3, distinctItems: 2, latestRevisions: 2, historyRevisions: 1, heldCandidates: 1 };
    },
  };
  const { origin, tokenOf } = await httpFixture(t, {
    principals: [
      { ...tenant, actorId: 'user:op', kind: 'operator' },
      { actorId: 'user:noTenant', kind: 'service' },
    ],
    service,
  });
  const ok = await postJson(origin, '/inventory-facts', tokenOf(0), {});
  assert.equal(ok.status, 200);
  assert.equal(ok.payload.ok, true);
  assert.equal(ok.payload.result.totalRevisions, 3);
  assert.deepEqual(seen[0], { ...tenant, actorId: 'user:op', kind: 'operator' });

  const selfReport = await postJson(origin, '/inventory-facts', tokenOf(0), { orgId: 'other', region: 'r9' });
  assert.equal(selfReport.status, 400);
  assert.equal(selfReport.payload.error, 'KNOWLEDGE_INVENTORY_INPUT_REJECTED');

  const contextField = await postJson(origin, '/inventory-facts', tokenOf(0), { context: { orgId: 'other' } });
  assert.equal(contextField.status, 400);
  assert.equal(contextField.payload.error, 'KNOWLEDGE_INVENTORY_INPUT_REJECTED');

  const noTenant = await postJson(origin, '/inventory-facts', tokenOf(1), {});
  assert.equal(noTenant.status, 403);
  assert.equal(noTenant.payload.error, 'KNOWLEDGE_INVENTORY_TENANT_REQUIRED');
  assert.equal(seen.length, 1, '缺租户主体不得触达清点（不给 0 充数）');
});

test('review/candidates/hold: 真词表写入返回 {held,version,changed}；严判输入；种类不足 403', async (t) => {
  const calls = [];
  const service = {
    setReviewCandidateHold(principal, context, input) {
      calls.push({ principal, context, input });
      return { held: input.held, version: input.expectedVersion + 1, changed: true };
    },
  };
  const { origin, tokenOf } = await httpFixture(t, {
    principals: [{ ...tenant, actorId: 'user:op', kind: 'operator' }],
    service,
  });
  const hold = { knowledgeId: 'cand1', revision: 2, expectedVersion: 0, reasonCode: 'TEST_ARTIFACT', evidenceRef: 'case-2026-001' };
  const ok = await postJson(origin, '/review/candidates/hold', tokenOf(0), { ...hold, held: true, context: { pluginId: 'p1' } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.payload.result, { held: true, version: 1, changed: true });
  assert.equal(calls[0].context.orgId, 't1', '租户取已认证主体');
  assert.equal(calls[0].principal.actorId, 'user:op', '身份来自已验证主体，不经 body');

  const release = await postJson(origin, '/review/candidates/hold', tokenOf(0),
    { ...hold, held: false, reasonCode: 'RELEASE_HOLD' });
  assert.equal(release.status, 200);
  assert.deepEqual(release.payload.result, { held: false, version: 1, changed: true });
  assert.equal(calls.length, 2, '合法写入恰好两次触达服务');

  for (const [label, patch] of [
    ['held 非布尔', { held: 'true' }],
    ['revision 字符串', { revision: '2' }],
    ['knowledgeId 缺失', { knowledgeId: undefined }],
    // KG5-SVC r3：词表外 reasonCode 由路由按 revision-hold.ts 共用判定先行拒绝——即使 mock 服务
    // 必回 200，也不得触达（修前该用例落到 mock 得 200，测试失败即缺陷证据）。
    ['词表外 reasonCode', { reasonCode: 'LEGAL_HOLD' }],
    ['evidenceRef 缺失', { evidenceRef: undefined }],
    ['evidenceRef 非字符串', { evidenceRef: 42 }],
    ['evidenceRef 带路径分隔（封闭格式外）', { evidenceRef: '../escape/case' }],
    ['evidenceRef 带空白', { evidenceRef: 'case 2026 001' }],
  ]) {
    const bad = await postJson(origin, '/review/candidates/hold', tokenOf(0),
      { ...hold, held: true, ...patch });
    assert.equal(bad.status, 400, `${label} 必须 400（严判不强转）`);
    assert.ok(['KNOWLEDGE_HOLD_INPUT_INVALID', 'KNOWLEDGE_HOLD_EVIDENCE_INVALID'].includes(bad.payload.error), label);
  }
  assert.equal(calls.length, 2, '非法输入全部被路由拒绝，未触达服务（词表外不得 mock 必回 200）');

  const denying = {
    setReviewCandidateHold() {
      throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
    },
  };
  const deniedOrigin = await httpFixture(t, {
    principals: [{ ...tenant, actorId: 'user:op', kind: 'operator' }],
    service: denying,
  });
  const denied = await postJson(deniedOrigin.origin, '/review/candidates/hold', deniedOrigin.tokenOf(0),
    { ...hold, held: true });
  assert.equal(denied.status, 403);
  assert.equal(denied.payload.error, 'KNOWLEDGE_REVIEW_NOT_ALLOWED');
});

test('revisionHoldsFor: 同租户精确 (id,revision) 对批量读；BIGINT 安全转 number；无记录/无连接默认 false/0', async (t) => {
  const queries = [];
  const store = {
    getConnection: () => ({
      query(sql, params) {
        queries.push({ sql, params });
        return [
          { knowledge_id: 'cand1', revision: 2, held: true, version: '7' },
          { knowledge_id: 'cand2', revision: 5, held: false, version: 0 },
        ];
      },
    }),
  };
  const marks = revisionHoldsFor(store, tenant, [
    { knowledgeId: 'cand1', revision: 2 }, { knowledgeId: 'cand2', revision: 9 },
  ]);
  assert.equal(queries.length, 1, '批量一次查询');
  assert.ok(queries[0].sql.includes('org_id = ? AND region = ?'));
  assert.ok(queries[0].sql.includes('(knowledge_id = ? AND revision = ?) OR (knowledge_id = ? AND revision = ?)'));
  assert.deepEqual(queries[0].params.slice(0, 2), ['t1', 'r1']);
  assert.deepEqual(marks.get('cand1@2'), { held: true, version: 7 }, 'PG BIGINT 字符串安全转 number');
  assert.deepEqual(marks.get('cand2@9'), { held: false, version: 0 }, '无精确对默认 false/0');

  const forUpdate = revisionHoldsFor(store, tenant, [{ knowledgeId: 'cand1', revision: 2 }], { forUpdate: true });
  assert.ok(queries[1].sql.endsWith(' FOR UPDATE'));
  assert.deepEqual(forUpdate.get('cand1@2'), { held: true, version: 7 });

  assert.equal(revisionHoldsFor(store, tenant, []).size, 0);
  const noConnectionStore = { getConnection: undefined };
  assert.equal(revisionHoldsFor(noConnectionStore, tenant, [{ knowledgeId: 'cand1', revision: 2 }]).size, 0);

  const corrupt = {
    getConnection: () => ({ query: () => [{ knowledge_id: 'cand1', revision: 2, held: true, version: '99999999999999999999' }] }),
  };
  assert.throws(() => revisionHoldsFor(corrupt, tenant, [{ knowledgeId: 'cand1', revision: 2 }]),
    /KNOWLEDGE_HOLD_VERSION_INVALID/);
});

/** 持有闸夹具：先锁 knowledge_revisions 再锁持有行；holds 按脚本返回。 */
function holdGateStore(holdsRows, queries) {
  const record = { knowledgeId: 'cand1', revision: 2, orgId: 't1', region: 'r1', state: 'ACTIVE' };
  return {
    getConnection: () => ({
      query(sql, params) {
        queries.push({ sql, params });
        return sql.includes('knowledge_revision_holds') ? holdsRows : [];
      },
    }),
    transaction: (fn) => fn(),
    get: () => record,
  };
}

const gateContext = { ...tenant, pluginId: 'p1' };
const gatePrincipal = { ...tenant, actorId: 'user:op', kind: 'operator' };

test('acceptReviewCandidate: FOR UPDATE 后锁持有行；held=true 拒绝（并发互穿条件：行锁 SQL 与租户参数核验）', () => {
  const queries = [];
  const store = holdGateStore([{ knowledge_id: 'cand1', revision: 2, held: true, version: '3' }], queries);
  assert.throws(() => acceptReviewCandidate(store, gateContext, gatePrincipal, 'cand1', 2),
    /KNOWLEDGE_REVIEW_CANDIDATE_HELD/);
  assert.ok(queries[0].sql.includes('FOR UPDATE'), '先锁 knowledge_revisions 行');
  assert.ok(queries[1].sql.includes('knowledge_revision_holds') && queries[1].sql.includes('FOR UPDATE'), '后锁持有行（与 setRevisionHold 互斥）');
  assert.deepEqual(queries[1].params.slice(0, 2), ['t1', 'r1'], '持有闸同租户过滤');
  assert.deepEqual(queries[1].params.slice(2), ['cand1', 2], '精确 (id,revision) 对');
});

test('acceptReviewCandidate 反向：held=false 不误伤（闸放行，进入下游证据闸）', () => {
  const queries = [];
  const store = holdGateStore([{ knowledge_id: 'cand1', revision: 2, held: false, version: '2' }], queries);
  assert.throws(() => acceptReviewCandidate(store, gateContext, gatePrincipal, 'cand1', 2),
    (error) => error instanceof Error && error.message !== 'KNOWLEDGE_REVIEW_CANDIDATE_HELD',
    '未持有修订不得被持有闸拒绝');
  assert.equal(queries.length, 2, '闸查询已执行');
});

test('setCandidateState: held=true 拒绝终态迁移；held=false 不误伤', () => {
  const heldQueries = [];
  assert.throws(
    () => setCandidateState(holdGateStore([{ knowledge_id: 'cand1', revision: 2, held: true, version: '3' }], heldQueries),
      gateContext, gatePrincipal, 'cand1', 2, 'REVOKED', 'duplicate'),
    /KNOWLEDGE_REVIEW_CANDIDATE_HELD/,
  );
  const freeQueries = [];
  assert.throws(
    () => setCandidateState(holdGateStore([{ knowledge_id: 'cand1', revision: 2, held: false, version: '2' }], freeQueries),
      gateContext, gatePrincipal, 'cand1', 2, 'REVOKED', 'duplicate'),
    (error) => error instanceof Error && error.message !== 'KNOWLEDGE_REVIEW_CANDIDATE_HELD',
    '未持有修订的终态处置不得被持有闸拒绝',
  );
});

// ===== KG5-SVC r3：真实调用正反测（真实 KnowledgeService，不 mock 服务方法）=====

const pinnedTenant = { orgId: 't1', region: 'r1' };
const pinnedContext = { ...pinnedTenant, pluginId: 'dm-dvp' };

/** 合成候选记录（只含检索链路真实读取的字段；正文均为脱敏合成文本）。 */
function pinnedRecord(knowledgeId, revision, state, title, overrides = {}) {
  const contentDigest = digest(`${knowledgeId}:${revision}:${state}:${title}`);
  return {
    knowledgeId, revision, state, contentDigest,
    pluginId: pinnedContext.pluginId,
    orgId: overrides.orgId === undefined ? pinnedTenant.orgId : overrides.orgId,
    region: overrides.region === undefined ? pinnedTenant.region : overrides.region,
    title, problemSignal: title, cause: title, method: title,
    kind: 'METHOD', scope: 'ORG',
    scenarios: [], edc: [], topics: [], preconditions: [], notApplicable: [],
    sources: [], sourceRefs: [], sourceEvidence: [], citations: [], evidence: [],
    createdAt: '2026-12-22T00:00:00.000Z',
  };
}

function pinnedSnapshot(records, context = pinnedContext) {
  const refs = records.map((record) => ({ knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest }));
  return { context, records: refs, snapshotDigest: digest({ context, records: refs }) };
}

const keyOf = (item) => `${item.knowledgeId}@${item.revision}`;

/** 检索夹具存储：真实 get/releaseWithdrawal 域语义 + 可脚本化持有连接（持行只对 (t1,r1,cand-held,2) 生效）。 */
function pinnedStoreFixture({ rows, latest, withConnection = true, holdQueryFails = false }) {
  const calls = { get: [], releaseWithdrawal: [], holds: [] };
  const matchTenant = (rowTenant, tenant) =>
    (rowTenant.orgId ?? '') === (tenant?.orgId ?? '') && (rowTenant.region ?? '') === (tenant?.region ?? '');
  const store = {
    get(id, revision, tenant) {
      calls.get.push({ id, revision, tenant });
      if (revision === undefined) {
        const candidates = latest.filter((item) => item.id === id && matchTenant(item.tenant, tenant));
        if (!candidates.length) return undefined;
        const rev = Math.max(...candidates.map((item) => item.revision));
        return rows.find((row) => row.record.knowledgeId === id && row.record.revision === rev && matchTenant(row.tenant, tenant))?.record;
      }
      return rows.find((row) => row.record.knowledgeId === id && row.record.revision === revision && matchTenant(row.tenant, tenant))?.record;
    },
    releaseWithdrawal(id, revision, tenant) {
      calls.releaseWithdrawal.push({ id, revision, tenant });
      return undefined;
    },
    regionRevocationState() {
      return { trusted: true, watermark: 0, recordedAt: '2026-12-22T00:00:00.000Z' };
    },
  };
  if (withConnection) {
    store.getConnection = () => ({
      query(sql, params) {
        if (holdQueryFails) throw new Error('PG SCRIPTED DOWN');
        calls.holds.push({ sql, params });
        if (!sql.includes('knowledge_revision_holds')) return [];
        return params[0] === 't1' && params[1] === 'r1' && params[2] === 'cand-held' && params[3] === 2
          ? [{ knowledge_id: 'cand-held', revision: 2, held: true, version: '3' }]
          : [];
      },
    });
  }
  return { store, calls };
}

test('searchPinned 显式候选复核（真实 service）：held 精确修订不返回、未挂候选照常返回、判定只按可信租户', () => {
  const held = pinnedRecord('cand-held', 2, 'CANDIDATE', 'held-synthetic-body');
  const free = pinnedRecord('cand-free', 1, 'CANDIDATE', 'free-synthetic-body');
  const active = pinnedRecord('act-1', 1, 'ACTIVE', 'active-synthetic-body');
  const { store, calls } = pinnedStoreFixture({
    rows: [
      { tenant: pinnedTenant, record: held },
      { tenant: pinnedTenant, record: free },
      { tenant: pinnedTenant, record: active },
    ],
    latest: [
      { tenant: pinnedTenant, id: 'cand-held', revision: 2 },
      { tenant: pinnedTenant, id: 'cand-free', revision: 1 },
      { tenant: pinnedTenant, id: 'act-1', revision: 1 },
    ],
  });
  const service = new KnowledgeService(store);
  const snapshot = pinnedSnapshot([held, free, active]);

  const byDefault = service.searchPinned(pinnedContext, snapshot, {}, { frozenProfile: null });
  assert.deepEqual(byDefault.items.map(keyOf), ['act-1@1'], '缺省状态闸不变');
  assert.equal(calls.holds.length, 0, '缺省读取不对候选做持有查询（闸在状态过滤之后）');

  const explicit = service.searchPinned(pinnedContext, snapshot, { states: ['CANDIDATE', 'ACTIVE'] }, { frozenProfile: null });
  assert.deepEqual(explicit.items.map(keyOf).sort(), ['act-1@1', 'cand-free@1'],
    '显式候选读取：held 精确修订不返回，合法未挂候选照常返回');
  assert.equal(JSON.stringify(explicit).includes('held-synthetic-body'), false, 'held 修订正文不得泄露');
  assert.equal(calls.holds.length, 2, '放行的 CANDIDATE 记录逐条做持有复核（ACTIVE 不查）');
  for (const entry of calls.holds) {
    assert.ok(entry.sql.includes('knowledge_revision_holds'));
    assert.deepEqual(entry.params.slice(0, 2), ['t1', 'r1'], '持有判定租户=可信快照域，不采信调用方自报');
    assert.ok(Number.isSafeInteger(entry.params[3]), '持有判定按精确修订号取参');
  }
});

test('searchPinned 跨租户：同键异域持行不误杀、异域正文不泄露', () => {
  const heldT1 = pinnedRecord('cand-held', 2, 'CANDIDATE', 'held-t1-body');
  const mirrorT2 = pinnedRecord('cand-held', 2, 'CANDIDATE', 'mirror-t2-body', { orgId: 't2', region: 'r2' });
  const tenantT2 = { orgId: 't2', region: 'r2' };
  const contextT2 = { ...tenantT2, pluginId: pinnedContext.pluginId };
  const { store, calls } = pinnedStoreFixture({
    rows: [
      { tenant: pinnedTenant, record: heldT1 },
      { tenant: tenantT2, record: mirrorT2 },
    ],
    latest: [
      { tenant: pinnedTenant, id: 'cand-held', revision: 2 },
      { tenant: tenantT2, id: 'cand-held', revision: 2 },
    ],
  });
  const service = new KnowledgeService(store);
  const snapshotT2 = pinnedSnapshot([mirrorT2], contextT2);
  const resultT2 = service.searchPinned(contextT2, snapshotT2, { states: ['CANDIDATE'] }, { frozenProfile: null });
  assert.deepEqual(resultT2.items.map(keyOf), ['cand-held@2'],
    't1 的隔离标记不得跨租户杀掉 t2 的同键修订（精确域匹配）');
  assert.equal(JSON.stringify(resultT2).includes('held-t1-body'), false, '他租户正文不得泄露');
  for (const entry of calls.holds) assert.deepEqual(entry.params.slice(0, 2), ['t2', 'r2'], '判定只查本域持行');
});

test('searchPinned 判定读不到不放行（fail-closed）：无连接 503 码、查询失败原样抛出', () => {
  const held = pinnedRecord('cand-held', 2, 'CANDIDATE', 'held-synthetic-body');
  const noConnection = pinnedStoreFixture({
    rows: [{ tenant: pinnedTenant, record: held }],
    latest: [{ tenant: pinnedTenant, id: 'cand-held', revision: 2 }],
    withConnection: false,
  });
  const service = new KnowledgeService(noConnection.store);
  const snapshot = pinnedSnapshot([held]);
  assert.throws(
    () => service.searchPinned(pinnedContext, snapshot, { states: ['CANDIDATE'] }, { frozenProfile: null }),
    /KNOWLEDGE_HOLD_STORE_UNSUPPORTED/,
    '无底层连接读不到判定：不放行（fail-closed）',
  );
  // 缺省状态闸不含 CANDIDATE：记录先被状态闸排除，不触达持有判定（合法未挂契约与既有路径不变）。
  const byDefault = service.searchPinned(pinnedContext, snapshot, {}, { frozenProfile: null });
  assert.deepEqual(byDefault.items, []);

  const broken = pinnedStoreFixture({
    rows: [{ tenant: pinnedTenant, record: held }],
    latest: [{ tenant: pinnedTenant, id: 'cand-held', revision: 2 }],
    holdQueryFails: true,
  });
  const brokenService = new KnowledgeService(broken.store);
  assert.throws(
    () => brokenService.searchPinned(pinnedContext, snapshot, { states: ['CANDIDATE'] }, { frozenProfile: null }),
    /PG SCRIPTED DOWN/,
    '持有查询失败原样抛出，不静默当未持有',
  );
});

/** 真实 setRevisionHold 写入夹具：事务/行锁/种子判定/持行 CAS/审计事件按 SQL 脚本化（PG-free）。 */
function holdWriteStoreFixture() {
  const events = [];
  const holds = new Map();
  const records = new Map([
    ['cand-real', pinnedRecord('cand-real', 2, 'CANDIDATE', 'hold-write-synthetic-body')],
    ['cand-nohold', pinnedRecord('cand-nohold', 1, 'CANDIDATE', 'nohold-synthetic-body')],
  ]);
  const conn = {
    query(sql, params) {
      if (sql.includes('FROM knowledge_revisions')) return [{ revision: params[1] }];
      if (sql.includes('knowledge_seed_states')) return [];
      if (sql.includes('knowledge_revision_holds')) {
        const row = holds.get(`${params[2]}@${params[3]}`);
        return row ? [{ held: row.held, version: String(row.version) }] : [];
      }
      return [];
    },
    execute(sql, params) {
      if (sql.includes('INSERT INTO knowledge_revision_holds')) {
        holds.set(`${params[2]}@${params[3]}`, {
          held: true, version: Number(params[4]), reason_code: params[5], evidence_ref: params[6], held_by: params[7],
        });
        return 1;
      }
      if (sql.includes('UPDATE knowledge_revision_holds SET held=FALSE')) {
        const row = holds.get(`${params[5]}@${params[6]}`);
        row.held = false;
        row.version = Number(params[0]);
        row.released_by = params[1];
        return 1;
      }
      return 0;
    },
  };
  const store = {
    getConnection: () => conn,
    transaction: (fn) => fn(),
    get(id, _revision, tenant) {
      const record = records.get(id);
      if (!record || (record.orgId ?? '') !== (tenant?.orgId ?? '') || (record.region ?? '') !== (tenant?.region ?? '')) return undefined;
      return record;
    },
    event(knowledgeId, revision, operation, details) {
      events.push({ knowledgeId, revision, operation, details });
    },
  };
  return { store, events, holds };
}

test('真实 setRevisionHold 经 HTTP：写入/幂等重放/版本陈旧 409/恢复/无标记恢复 409/无连接 503', async (t) => {
  const { store, events, holds } = holdWriteStoreFixture();
  const realService = new KnowledgeService(store);
  const { origin, tokenOf } = await httpFixture(t, {
    principals: [{ ...pinnedTenant, actorId: 'user:op', kind: 'operator' }],
    service: realService,
  });
  const command = {
    context: { pluginId: 'dm-dvp' },
    knowledgeId: 'cand-real', revision: 2, expectedVersion: 0,
    held: true, reasonCode: 'TEST_ARTIFACT', evidenceRef: 'case-2026-042',
  };

  const held = await postJson(origin, '/review/candidates/hold', tokenOf(0), command);
  assert.equal(held.status, 200);
  assert.deepEqual(held.payload.result, { held: true, version: 1, changed: true });
  assert.equal(events.length, 1, '首次写入恰一条审计事件');
  assert.equal(events[0].operation, 'REVISION_HOLD_SET');
  assert.equal(events[0].details.evidenceRef, 'case-2026-042');
  assert.equal(events[0].details.actorId, 'user:op', '身份取已验证主体（body 无 actor 字段）');
  assert.deepEqual(holds.get('cand-real@2'), {
    held: true, version: 1, reason_code: 'TEST_ARTIFACT', evidence_ref: 'case-2026-042', held_by: 'user:op',
  });

  const replay = await postJson(origin, '/review/candidates/hold', tokenOf(0), { ...command, expectedVersion: 1 });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.payload.result, { held: true, version: 1, changed: false }, '同版本同目标幂等重放不重写');
  assert.equal(events.length, 1, '幂等重放不写审计');

  const stale = await postJson(origin, '/review/candidates/hold', tokenOf(0), { ...command, expectedVersion: 0 });
  assert.equal(stale.status, 409);
  assert.equal(stale.payload.error, 'KNOWLEDGE_HOLD_VERSION_STALE');

  const released = await postJson(origin, '/review/candidates/hold', tokenOf(0),
    { ...command, expectedVersion: 1, held: false, reasonCode: 'RELEASE_HOLD' });
  assert.equal(released.status, 200);
  assert.deepEqual(released.payload.result, { held: false, version: 2, changed: true });
  assert.equal(events[1].operation, 'REVISION_HOLD_RELEASED');
  assert.equal(events[1].details.previousHeld, true);

  const notHeld = await postJson(origin, '/review/candidates/hold', tokenOf(0),
    { ...command, knowledgeId: 'cand-nohold', revision: 1, expectedVersion: 0, held: false, reasonCode: 'RELEASE_HOLD' });
  assert.equal(notHeld.status, 409);
  assert.equal(notHeld.payload.error, 'KNOWLEDGE_HOLD_NOT_HELD', '无生效持行的恢复不得重隔离');

  const unsupportedService = new KnowledgeService({ get: () => undefined, transaction: (fn) => fn() });
  const unsupportedOrigin = await httpFixture(t, {
    principals: [{ ...pinnedTenant, actorId: 'user:op', kind: 'operator' }],
    service: unsupportedService,
  });
  const unsupported = await postJson(unsupportedOrigin.origin, '/review/candidates/hold', unsupportedOrigin.tokenOf(0),
    { ...command, evidenceRef: 'case-2026-043' });
  assert.equal(unsupported.status, 503);
  assert.equal(unsupported.payload.error, 'KNOWLEDGE_HOLD_STORE_UNSUPPORTED');
});
