// 混合检索接线回归（KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1，PG-free 假 store）：
// flag off 行为与现状逐字段一致；flag on + 门禁通过走向量 RRF 融合（跨租户候选纵深过滤、
// 向量-only 条目如实并入 total）；同步口缺查询向量/embedding 不可用/门禁不通过 → 词法 + DEGRADED
// 不抛崩；embedDocumentChunks 增量双写幂等形状（context_text 优先、body 回退）。全部合成数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { KnowledgeService } from '../lib/index.js';
import { hybridSearchGate } from '../src/embedding/gate.ts';

const CTX = { pluginId: 'pk-hybrid', orgId: 'acme', region: 'r1' };

/** 合成知识记录（KnowledgeRecord 形状，无 authority/cardMeta → 统一适用判定恒适用）。 */
const record = (id, over = {}) => ({
  knowledgeId: id,
  scope: 'plugin',
  pluginId: CTX.pluginId,
  kind: 'technical_method',
  title: `${id} 方法`,
  problemSignal: '信号',
  cause: '原因',
  method: '方法正文',
  scenarios: [],
  edc: [],
  topics: [],
  preconditions: [],
  notApplicable: [],
  counterexamples: [],
  sources: [],
  revision: 1,
  contentDigest: `digest-${id}`,
  state: 'ACTIVE',
  createdAt: '2026-12-21T00:00:00.000Z',
  ...over,
});

/** 假 store：只实现 search()/searchHybrid()/embedDocumentChunks() 实际触达的面。 */
function fakeStore(opts = {}) {
  const records = opts.records ?? [];
  const calls = { loadChunkEmbeddings: [], recordsForEmbeddingRefs: [], upsertChunkEmbeddings: [] };
  const store = {
    path: 'pg://hybrid-test',
    ftsEnabled: true,
    chunksFtsEnabled: true,
    businessOwners: {},
    consumption: {},
    transaction: (fn) => fn(),
    close() {},
    backup() {},
    // EL12LIVE2A 实时失效闸按 get(id, revision, tenant) 复核当前状态：假 store 按 records 返回真实记录。
    get(id, revision) {
      const hits = records.filter((r) => r.knowledgeId === id && (revision === undefined || r.revision === revision));
      return hits.sort((a, b) => b.revision - a.revision)[0];
    },
    releaseWithdrawal() { return false; },
    insert(value) { return { ...value, revision: 1, contentDigest: 'd', state: 'ACTIVE', createdAt: '' }; },
    setState() {},
    event() {},
    countEvents() { return 0; },
    recentEvents() { return []; },
    revalidationOpenTargets() { return new Set(); },
    /** 词法命中语义由测试用 _lex 控制（与实现解耦的确定性夹具）。 */
    ftsPage(match, states, pluginId, projectId, facets, offset, limit) {
      const hits = records.filter((r) => typeof match === 'string' && r._lex !== undefined && match.includes(`"${r._lex}"`));
      const refs = hits.map((r) => ({ id: r.knowledgeId, revision: r.revision, digest: r.contentDigest, state: r.state }));
      return { items: hits.slice(offset, offset + limit), total: hits.length, refs };
    },
    scoped() { return records; },
    pgvectorAvailable: opts.pgvectorAvailable ?? (() => false),
    loadChunkEmbeddings: opts.loadChunkEmbeddings,
    recordsForEmbeddingRefs: opts.recordsForEmbeddingRefs,
    upsertChunkEmbeddings: opts.upsertChunkEmbeddings,
    docChunksForEmbedding: opts.docChunksForEmbedding,
  };
  if (opts.loadChunkEmbeddings) {
    store.loadChunkEmbeddings = (filters) => {
      calls.loadChunkEmbeddings.push(filters);
      return opts.loadChunkEmbeddings(filters);
    };
  }
  if (opts.recordsForEmbeddingRefs) {
    store.recordsForEmbeddingRefs = (refs, o) => {
      calls.recordsForEmbeddingRefs.push(refs.map((r) => r.knowledgeId));
      return opts.recordsForEmbeddingRefs(refs, o);
    };
  }
  if (opts.upsertChunkEmbeddings) {
    store.upsertChunkEmbeddings = (rows) => {
      calls.upsertChunkEmbeddings.push(rows);
      return opts.upsertChunkEmbeddings(rows);
    };
  }
  store.calls = calls;
  return store;
}

const stubEmbedding = (vectorFor, over = {}) => ({
  kind: 'embedding',
  identity: { modelId: 'bge-m3', dim: 4, version: 'v1' },
  async embed(texts) {
    if (over.degraded) return { status: 'DEGRADED', code: over.degraded, reason: 'stub degraded' };
    const vectors = texts.map(vectorFor);
    return { status: 'OK', identity: this.identity, vectors, failedIndexes: [] };
  },
});

const passingBaseline = {
  baselineId: 'knowledge-recall-20261221',
  golden: { sha256: 'b40b03e8c212' },
  metrics: { recallAtK: 0.9, mrr: 0.85, ndcgAtK: 0.82, safetyPassRate: 1, groundednessRate: 1, conflictExposureRate: 0.2 },
  gate: { pass: true, violations: [] },
};

const hybridAssembly = (over = {}) => ({
  config: {
    hybridSearch: { enabled: true },
    embedding: { endpoint: 'http://127.0.0.1:9/v1', model: 'bge-m3', dim: 4, version: 'v1' },
  },
  env: {},
  evalBaseline: passingBaseline,
  embeddingProvider: stubEmbedding(over.vectorFor ?? (() => [1, 0, 0, 0]), { degraded: over.degraded }),
  pgvectorAvailable: false,
  ...over,
});

test('searchAdaptive（生产入口的语义检索接缝）：未装配 = 与 search() 逐字段一致；装配后自行向量化并走融合', async () => {
  const plain = new KnowledgeService(fakeStore({ records: [record('a-rec', { _lex: 'alpha' })] }));
  const lexicalOptions = { query: 'alpha', states: ['ACTIVE'] };
  assert.deepEqual(await plain.searchAdaptive(CTX, lexicalOptions), plain.search(CTX, lexicalOptions));
  const aRec = record('a-rec', { _lex: 'alpha' });
  const cRec = record('c-rec');
  const store = fakeStore({
    records: [aRec, cRec],
    loadChunkEmbeddings: () => [
      { chunkId: 1, orgId: 'acme', region: 'r1', knowledgeId: 'c-rec', revision: 1, modelId: 'bge-m3', dim: 4, modelVersion: 'v1', contentSha256: 's', contextText: '', vector: [0, 1, 0, 0] },
    ],
    recordsForEmbeddingRefs: (refs) => refs.map((ref) => ({ 'a-rec': aRec, 'c-rec': cRec })[ref.knowledgeId]).filter(Boolean),
  });
  const hybrid = new KnowledgeService(store, { hybridSearch: hybridAssembly({ vectorFor: (text) => (text === 'query gamma' ? [0, 1, 0, 0] : [1, 0, 0, 0]) }) });
  const result = await hybrid.searchAdaptive(CTX, { query: 'query gamma', states: ['ACTIVE'] });
  assert.equal(result.searchMode, 'HYBRID_RRF_APP_COSINE');
  assert.ok(result.items.map((item) => item.knowledgeId).includes('c-rec'), '向量-only 条目经生产入口被召回');
});

test('flag off（未装配 hybridSearch）：行为与现状一致，结果不带 hybrid/degraded 新键', () => {
  const store = fakeStore({ records: [record('a-rec', { _lex: 'alpha' })] });
  const service = new KnowledgeService(store);
  const result = service.search(CTX, { query: 'alpha', states: ['ACTIVE'] });
  assert.equal(result.searchMode, 'FTS5_TRIGRAM');
  assert.equal('hybrid' in result, false);
  assert.equal('degraded' in result, false);
  assert.equal(result.total, 1);
  assert.deepEqual(service.retrievalCapability(), ['FTS5_TRIGRAM', 'SCOPED_UNICODE_SUBSTRING']);
});

test('flag on + 门禁通过：向量-only 条目并入 total，融合元数据与租户过滤如实呈现', () => {
  const aRec = record('a-rec', { _lex: 'alpha' });
  const bRec = record('b-rec', { _lex: 'alpha' });
  const cRec = record('c-rec');
  const store = fakeStore({
    records: [aRec, bRec, cRec],
    // 候选行含他租户 x-rec（模拟存储漏过滤）：服务必须纵深过滤掉，不进融合也不进可见性查询。
    loadChunkEmbeddings: () => [
      { chunkId: 1, orgId: 'acme', region: 'r1', knowledgeId: 'c-rec', revision: 1, modelId: 'bge-m3', dim: 4, modelVersion: 'v1', contentSha256: 's', contextText: '', vector: [0, 1, 0, 0] },
      { chunkId: 2, orgId: 'acme', region: 'r1', knowledgeId: 'a-rec', revision: 1, modelId: 'bge-m3', dim: 4, modelVersion: 'v1', contentSha256: 's', contextText: '', vector: [1, 0, 0, 0] },
      { chunkId: 3, orgId: 'other', region: 'r9', knowledgeId: 'x-rec', revision: 1, modelId: 'bge-m3', dim: 4, modelVersion: 'v1', contentSha256: 's', contextText: '', vector: [0, 1, 0, 0] },
    ],
    recordsForEmbeddingRefs: (refs) => refs.map((ref) => ({ 'a-rec': aRec, 'b-rec': bRec, 'c-rec': cRec })[ref.knowledgeId] ?? undefined).filter(Boolean),
  });
  const service = new KnowledgeService(store, { hybridSearch: hybridAssembly({ vectorFor: (text) => (text.includes('query-gamma') ? [0, 1, 0, 0] : [1, 0, 0, 0]) }) });
  const result = service.search(CTX, { query: 'alpha', states: ['ACTIVE'], queryEmbedding: [0, 1, 0, 0] });
  assert.equal(result.searchMode, 'HYBRID_RRF_APP_COSINE');
  assert.equal(result.ranking, 'hybrid-rrf');
  const ids = result.items.map((item) => item.knowledgeId);
  assert.ok(ids.includes('a-rec') && ids.includes('b-rec'), '词法命中保留');
  assert.ok(ids.includes('c-rec'), '向量-only 条目如实并入结果');
  assert.ok(!ids.includes('x-rec'), '跨租户候选零泄漏');
  assert.equal(result.total, 3, '词法 total 2 + 向量-only 1');
  assert.deepEqual(result.hybrid.fusion, 'rrf');
  assert.equal(result.hybrid.rrfK, 60);
  assert.equal(result.hybrid.mode, 'hybrid-app-cosine');
  assert.deepEqual(result.hybrid.model, { modelId: 'bge-m3', dim: 4, version: 'v1' });
  assert.deepEqual(result.hybrid.channels, { lexical: 'fts-trigram', vector: 'app-cosine' });
  assert.equal(result.hybrid.vectorOnly, 1);
  // 向量候选查询按租户等值过滤下发（K-01/K-14 前置口径）
  assert.deepEqual(store.calls.loadChunkEmbeddings[0], { orgId: 'acme', region: 'r1', modelId: 'bge-m3', modelVersion: 'v1', candidateCap: 2000 });
  // 可见性查询不含他租户候选
  for (const requested of store.calls.recordsForEmbeddingRefs) assert.ok(!requested.includes('x-rec'));
  assert.deepEqual(service.retrievalCapability(), ['FTS5_TRIGRAM', 'SCOPED_UNICODE_SUBSTRING', 'VECTOR_APP_COSINE']);
});

test('flag on 同步口缺查询向量：词法结果 + DEGRADED（不抛崩、不模糊放行）', () => {
  const store = fakeStore({ records: [record('a-rec', { _lex: 'alpha' })], loadChunkEmbeddings: () => [] });
  const service = new KnowledgeService(store, { hybridSearch: hybridAssembly() });
  const result = service.search(CTX, { query: 'alpha', states: ['ACTIVE'] });
  assert.equal(result.searchMode, 'FTS5_TRIGRAM');
  assert.equal(result.total, 1);
  assert.ok(result.degraded.some((d) => d.channel === 'vector' && d.reason === 'QUERY_EMBEDDING_REQUIRED_SYNC'));
  // rerank 未配置按 D1 口径同样如实降级标注（不静默）
  assert.ok(result.degraded.some((d) => d.channel === 'rerank' && d.reason === 'RERANK_NOT_CONFIGURED'));
});

test('flag on 查询向量维度不符：DEGRADED（QUERY_EMBEDDING_DIM_MISMATCH），词法不变', () => {
  const store = fakeStore({ records: [record('a-rec', { _lex: 'alpha' })], loadChunkEmbeddings: () => [] });
  const service = new KnowledgeService(store, { hybridSearch: hybridAssembly() });
  const result = service.search(CTX, { query: 'alpha', states: ['ACTIVE'], queryEmbedding: [1, 2, 3] });
  assert.equal(result.searchMode, 'FTS5_TRIGRAM');
  assert.ok(result.degraded.some((d) => d.reason === 'QUERY_EMBEDDING_DIM_MISMATCH'));
});

test('searchHybrid：embed DEGRADED → 词法 + DEGRADED 透传 provider 原因码', async () => {
  const store = fakeStore({ records: [record('a-rec', { _lex: 'alpha' })], loadChunkEmbeddings: () => [] });
  const service = new KnowledgeService(store, { hybridSearch: hybridAssembly({ degraded: 'EMBEDDING_TIMEOUT' }) });
  const result = await service.searchHybrid(CTX, { query: 'alpha query', states: ['ACTIVE'] });
  assert.equal(result.searchMode, 'FTS5_TRIGRAM');
  assert.equal(result.total, 1);
  assert.ok(result.degraded.some((d) => d.channel === 'vector' && d.reason === 'EMBEDDING_TIMEOUT'));
});

test('searchHybrid：门禁通过时用 provider 嵌入并走融合', async () => {
  const cRec = record('c-rec');
  const store = fakeStore({
    records: [cRec],
    loadChunkEmbeddings: () => [
      { chunkId: 1, orgId: 'acme', region: 'r1', knowledgeId: 'c-rec', revision: 1, modelId: 'bge-m3', dim: 4, modelVersion: 'v1', contentSha256: 's', contextText: '', vector: [0, 1, 0, 0] },
    ],
    recordsForEmbeddingRefs: (refs) => refs.map((ref) => ({ 'c-rec': cRec })[ref.knowledgeId]).filter(Boolean),
  });
  const service = new KnowledgeService(store, { hybridSearch: hybridAssembly({ vectorFor: (t) => (t === 'query gamma' ? [0, 1, 0, 0] : [1, 0, 0, 0]) }) });
  const result = await service.searchHybrid(CTX, { query: 'query gamma', states: ['ACTIVE'] });
  assert.equal(result.searchMode, 'HYBRID_RRF_APP_COSINE');
  assert.deepEqual(result.items.map((item) => item.knowledgeId), ['c-rec']);
});

test('flag on 但评测基线缺失：拒绝启用 hybrid（词法 + EVAL_GATE_NOT_PASSED，fail-closed）', () => {
  const store = fakeStore({ records: [record('a-rec', { _lex: 'alpha' })], loadChunkEmbeddings: () => [] });
  const service = new KnowledgeService(store, { hybridSearch: { ...hybridAssembly(), evalBaseline: undefined } });
  const result = service.search(CTX, { query: 'alpha', states: ['ACTIVE'], queryEmbedding: [1, 0, 0, 0] });
  assert.equal(result.searchMode, 'FTS5_TRIGRAM');
  assert.equal(result.hybrid, undefined, '门禁拒绝时无融合元数据');
  assert.equal(result.degraded.length, 1);
  assert.ok(result.degraded[0].reason.startsWith('EVAL_GATE_NOT_PASSED:'));
  assert.ok(result.degraded[0].reason.includes('EVAL_BASELINE_MISSING'));
  assert.deepEqual(service.retrievalCapability(), ['FTS5_TRIGRAM', 'SCOPED_UNICODE_SUBSTRING']);
});

test('flag on 但门禁不达标：拒绝启用（EVAL_GATE_FAILED）', () => {
  const store = fakeStore({ records: [], loadChunkEmbeddings: () => [] });
  const failing = { ...passingBaseline, gate: { pass: false, violations: [{ field: 'safetyPassRate' }] } };
  const service = new KnowledgeService(store, { hybridSearch: { ...hybridAssembly(), evalBaseline: failing } });
  assert.deepEqual(service.retrievalCapability(), ['FTS5_TRIGRAM', 'SCOPED_UNICODE_SUBSTRING']);
});

test('flag on 门禁通过但 embedding 未配置：词法 + EMBEDDING 未装配 DEGRADED', () => {
  const store = fakeStore({ records: [] });
  const service = new KnowledgeService(store, {
    hybridSearch: { config: { hybridSearch: { enabled: true } }, env: {}, evalBaseline: passingBaseline, pgvectorAvailable: false },
  });
  const result = service.search(CTX, { query: 'alpha', states: ['ACTIVE'] });
  assert.equal(result.searchMode, 'FTS5_TRIGRAM');
  assert.ok(result.degraded.some((d) => d.channel === 'embedding'));
  assert.deepEqual(service.retrievalCapability(), ['FTS5_TRIGRAM', 'SCOPED_UNICODE_SUBSTRING']);
});

test('embedDocumentChunks：context_text 优先、body 回退，幂等双写形状与租户缺省如实', async () => {
  const store = fakeStore({
    docChunksForEmbedding: (docPath) => docPath === 'docs/a.md'
      ? [
          { chunkId: 1, body: '正文一', contextText: null, embeddingText: '正文一' },
          { chunkId: 2, body: '正文二', contextText: '标题上下文', embeddingText: '标题上下文' },
        ]
      : [],
    upsertChunkEmbeddings: (rows) => ({ written: rows.length }),
  });
  const service = new KnowledgeService(store, { hybridSearch: hybridAssembly({ vectorFor: (text) => (text === '标题上下文' ? [0, 0, 1, 0] : [1, 1, 0, 0]) }) });
  const outcome = await service.embedDocumentChunks({ docPath: 'docs/a.md', tenant: { orgId: 'acme', region: 'r1' } });
  assert.equal(outcome.skipped, false);
  assert.equal(outcome.written, 2);
  assert.equal(outcome.failed, 0);
  const rows = store.calls.upsertChunkEmbeddings[0];
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    chunkId: 1, orgId: 'acme', region: 'r1', knowledgeId: '', revision: 0,
    modelId: 'bge-m3', dim: 4, modelVersion: 'v1',
    contentSha256: /^[0-9a-f]{64}$/.test(rows[0].contentSha256) ? rows[0].contentSha256 : null,
    contextText: '', vector: [1, 1, 0, 0],
  });
  assert.equal(rows[0].contentSha256.length, 64);
  assert.equal(rows[1].contextText, '标题上下文');
  assert.deepEqual(rows[1].vector, [0, 0, 1, 0], '嵌入文本取 context_text（缺失回退 body）');
});

test('embedDocumentChunks：provider 缺失 → 显式 EMBEDDING_NOT_CONFIGURED 降级，不写不抛', async () => {
  const store = fakeStore({ records: [] });
  const service = new KnowledgeService(store);
  const outcome = await service.embedDocumentChunks({ docPath: 'docs/a.md' });
  assert.equal(outcome.written, 0);
  assert.equal(outcome.skipped, true);
  assert.equal(outcome.degraded.code, 'EMBEDDING_NOT_CONFIGURED');
});

test('embedDocumentChunks：store 无向量面 → 显式 EMBEDDING_STORE_UNAVAILABLE（fail-closed）', async () => {
  const service = new KnowledgeService(fakeStore({ records: [] }), { hybridSearch: hybridAssembly() });
  const outcome = await service.embedDocumentChunks({ docPath: 'docs/a.md' });
  assert.equal(outcome.degraded.code, 'EMBEDDING_STORE_UNAVAILABLE');
});

test('pgvector 探测注入 true：能力名如实切到 VECTOR_PGVECTOR，检索走 SQL 路径', () => {
  const store = fakeStore({
    records: [],
    pgvectorAvailable: () => true,
    searchChunkEmbeddingsPgvector: () => [],
  });
  const service = new KnowledgeService(store, { hybridSearch: hybridAssembly({ pgvectorAvailable: true }) });
  assert.deepEqual(service.retrievalCapability(), ['FTS5_TRIGRAM', 'SCOPED_UNICODE_SUBSTRING', 'VECTOR_PGVECTOR']);
  const result = service.search(CTX, { query: 'alpha', states: ['ACTIVE'], queryEmbedding: [1, 0, 0, 0] });
  assert.equal(result.searchMode, 'FTS5_TRIGRAM', '无候选时如实词法形状（未命中零）');
});

test('hybridSearchGate 基线缺口径回归（与 eval 脚本 checkGate 同判）', () => {
  assert.equal(hybridSearchGate(undefined).pass, false);
});

test('DEV-04：深分页 offset+limit 超过旧词法 1000 上限时，词法-only 条目仍带正文入页', () => {
  // 1002 条词法命中（均无向量候选）：融合页 [1000,1005) 落在旧 1000 取数窗口之外。
  const records = Array.from({ length: 1002 }, (_, i) => record(`k${i}`, { _lex: 'alpha', title: `合成条目 ${i}` }));
  const store = fakeStore({
    records,
    // 至少一条向量候选才进融合路径（零候选如实词法）：给 k0 一条与查询向量同向的候选（sim=1）。
    loadChunkEmbeddings: () => [
      { chunkId: 1, orgId: 'acme', region: 'r1', knowledgeId: 'k0', revision: 1, modelId: 'bge-m3', dim: 4, modelVersion: 'v1', contentSha256: 's', contextText: '', vector: [0, 1, 0, 0] },
    ],
    recordsForEmbeddingRefs: (refs) => refs.map((ref) => ({ k0: records[0] })[ref.knowledgeId] ?? undefined).filter(Boolean),
  });
  const service = new KnowledgeService(store, { hybridSearch: hybridAssembly() });
  const result = service.search(CTX, { query: 'alpha', states: ['ACTIVE'], queryEmbedding: [0, 1, 0, 0], offset: 1000, limit: 5 });
  assert.equal(result.searchMode, 'HYBRID_RRF_APP_COSINE');
  const ids = result.items.map((item) => item.knowledgeId);
  assert.ok(ids.includes('k1000') && ids.includes('k1001'),
    `深页融合必须带出窗口内词法-only 条目（旧实现 rank/正文窗口错位致整页静默丢条），实际 ${JSON.stringify(ids)}`);
  assert.ok(result.items.every((item) => typeof item.method === 'string' && item.method.length > 0),
    '每个融合条目必须带正文（不得静默缺条）');
  assert.ok(result.items.length <= 5, '页大小不超 limit');
  assert.equal(result.nextOffset, null, '窗口扫尽词法 total 时如实结束分页');
});
