// Phase 1b record 级 embedding 真实数据路径回归（PG-free 假 store / 注入 provider）：
// ACTIVE 修订双写行形状（org/region/knowledge_id/revision/model 三元组/sha256/text/vector）、
// 非 ACTIVE 如实跳过、provider/store 缺席显式降级、激活钩子调度不阻断且失败落事件账、
// flag off 无调度；record 级回填核心幂等/降级/进度；候选 SQL 以 knowledge_id<>'' 聚焦记录行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { runRecordEmbeddingBackfill } from '../../../scripts/lib/knowledge-backfill/backfill-core.cjs';

const CTX = { pluginId: 'pk-emb', orgId: 'acme', region: 'r1' };

const record = (id, over = {}) => ({
  knowledgeId: id,
  scope: 'plugin',
  pluginId: CTX.pluginId,
  orgId: CTX.orgId,
  region: CTX.region,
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
  revision: 2,
  contentDigest: `digest-${id}`,
  state: 'ACTIVE',
  createdAt: '2026-12-21T00:00:00.000Z',
  ...over,
});

const stubEmbedding = (over = {}) => ({
  kind: 'embedding',
  identity: { modelId: 'bge-m3', dim: 4, version: 'v1' },
  async embed(texts) {
    if (over.degraded) return { status: 'DEGRADED', code: over.degraded, reason: 'stub degraded' };
    return { status: 'OK', identity: this.identity, vectors: texts.map((t) => [t.length, 0, 1, 0]), failedIndexes: [] };
  },
});

const passingBaseline = {
  baselineId: 'b',
  golden: { sha256: 'b40b03e8c212' },
  metrics: { recallAtK: 0.9, mrr: 0.85, ndcgAtK: 0.82, safetyPassRate: 1, groundednessRate: 1, conflictExposureRate: 0.2 },
  gate: { pass: true, violations: [] },
};

function fakeStore(opts = {}) {
  const records = opts.records ?? [];
  const calls = { upsertRecordEmbeddings: [], upsertChunkEmbeddings: [], events: [] };
  const store = {
    path: 'pg://emb-test',
    ftsEnabled: true,
    chunksFtsEnabled: true,
    businessOwners: {},
    consumption: {},
    transaction: (fn) => fn(),
    close() {},
    backup() {},
    get(id, revision) {
      return records.find((r) => r.knowledgeId === id && (revision === undefined || r.revision === revision));
    },
    insert(v) { return { ...v, revision: 1, contentDigest: 'd', state: 'ACTIVE', createdAt: '' }; },
    setState() {},
    event(id, revision, operation, details) { calls.events.push({ id, revision, operation, details }); },
    countEvents() { return calls.events.length; },
    recentEvents() { return []; },
    revalidationOpenTargets() { return new Set(); },
    ftsPage() { return { items: [], total: 0, refs: [] }; },
    scoped() { return records; },
    pgvectorAvailable: () => false,
    upsertChunkEmbeddings: opts.upsertChunkEmbeddings,
    docChunksForEmbedding: opts.docChunksForEmbedding,
    calls,
  };
  if (opts.upsertRecordEmbeddings) {
    store.upsertRecordEmbeddings = (rows) => {
      calls.upsertRecordEmbeddings.push(rows);
      return opts.upsertRecordEmbeddings(rows);
    };
  }
  return store;
}

const hybridAssembly = (over = {}) => ({
  config: {
    hybridSearch: { enabled: true },
    embedding: { endpoint: 'http://127.0.0.1:9/v1', model: 'bge-m3', dim: 4, version: 'v1' },
  },
  env: {},
  evalBaseline: passingBaseline,
  embeddingProvider: over.provider ?? stubEmbedding(),
  pgvectorAvailable: false,
  ...over,
});

test('embedKnowledgeRevision：ACTIVE 修订写入形状含 knowledge_id/revision/租户/模型三元组/sha256', async () => {
  const active = record('k-rec');
  const store = fakeStore({
    records: [active],
    upsertRecordEmbeddings: (rows) => ({ written: rows.length }),
  });
  const service = new KnowledgeService(store, { hybridSearch: hybridAssembly() });
  const outcome = await service.embedKnowledgeRevision({ knowledgeId: 'k-rec', tenant: { orgId: 'acme', region: 'r1' } });
  assert.equal(outcome.skipped, false);
  assert.equal(outcome.written, 1);
  assert.equal(outcome.failed, 0);
  const row = store.calls.upsertRecordEmbeddings[0][0];
  assert.deepEqual(
    { orgId: row.orgId, region: row.region, knowledgeId: row.knowledgeId, revision: row.revision },
    { orgId: 'acme', region: 'r1', knowledgeId: 'k-rec', revision: 2 },
  );
  assert.deepEqual({ modelId: row.modelId, dim: row.dim, modelVersion: row.modelVersion }, { modelId: 'bge-m3', dim: 4, modelVersion: 'v1' });
  assert.match(row.contentSha256, /^[0-9a-f]{64}$/);
  assert.equal(typeof row.text, 'string');
  assert.ok(row.text.length > 0);
  assert.deepEqual(row.vector.length, 4);
});

test('embedKnowledgeRevision：非 ACTIVE（CANDIDATE）如实 skipped，不写', async () => {
  const store = fakeStore({
    records: [record('k-cand', { state: 'CANDIDATE' })],
    upsertRecordEmbeddings: (rows) => ({ written: rows.length }),
  });
  const service = new KnowledgeService(store, { hybridSearch: hybridAssembly() });
  const outcome = await service.embedKnowledgeRevision({ knowledgeId: 'k-cand', revision: 2 });
  assert.equal(outcome.skipped, true);
  assert.equal(outcome.written, 0);
  assert.equal(store.calls.upsertRecordEmbeddings.length, 0);
  assert.equal(outcome.degraded, undefined);
});

test('embedKnowledgeRevision：provider DEGRADED → failed=1 + 显式原因码，不写', async () => {
  const store = fakeStore({
    records: [record('k-rec')],
    upsertRecordEmbeddings: (rows) => ({ written: rows.length }),
  });
  const service = new KnowledgeService(store, { hybridSearch: hybridAssembly({ provider: stubEmbedding({ degraded: 'EMBEDDING_TIMEOUT' }) }) });
  const outcome = await service.embedKnowledgeRevision({ knowledgeId: 'k-rec', revision: 2 });
  assert.equal(outcome.failed, 1);
  assert.equal(outcome.written, 0);
  assert.deepEqual(outcome.degraded, { code: 'EMBEDDING_TIMEOUT', reason: 'stub degraded' });
  assert.equal(store.calls.upsertRecordEmbeddings.length, 0);
});

test('embedKnowledgeRevision：store 无 record 向量面 / 修订不可见 → 显式降级（fail-closed）', async () => {
  const bare = new KnowledgeService(fakeStore({ records: [record('k-rec')] }), { hybridSearch: hybridAssembly() });
  const missing = await bare.embedKnowledgeRevision({ knowledgeId: 'k-rec', revision: 2 });
  assert.equal(missing.degraded.code, 'EMBEDDING_STORE_UNAVAILABLE');
  const store = fakeStore({ records: [], upsertRecordEmbeddings: () => ({ written: 0 }) });
  const service = new KnowledgeService(store, { hybridSearch: hybridAssembly() });
  const notFound = await service.embedKnowledgeRevision({ knowledgeId: 'ghost', revision: 1 });
  assert.equal(notFound.degraded.code, 'KNOWLEDGE_REVISION_NOT_FOUND');
});

test('激活钩子 scheduleRecordEmbedding：写入成功无事件，失败落 EMBEDDING_DUAL_WRITE_DEGRADED 且不抛', async () => {
  const okStore = fakeStore({ records: [record('k-ok')], upsertRecordEmbeddings: () => ({ written: 1 }) });
  const okService = new KnowledgeService(okStore, { hybridSearch: hybridAssembly() });
  okService['scheduleRecordEmbedding']({ knowledgeId: 'k-ok', revision: 2 }, { orgId: 'acme', region: 'r1' });
  await okService.drainEmbeddingWrites();
  assert.equal(okStore.calls.upsertRecordEmbeddings.length, 1);
  assert.equal(okStore.calls.events.length, 0);

  const badStore = fakeStore({
    records: [record('k-bad')],
    upsertRecordEmbeddings: () => { throw new Error('pg down'); },
  });
  const badService = new KnowledgeService(badStore, { hybridSearch: hybridAssembly() });
  badService['scheduleRecordEmbedding']({ knowledgeId: 'k-bad', revision: 2 }, { orgId: 'acme', region: 'r1' });
  await badService.drainEmbeddingWrites();
  assert.equal(badStore.calls.upsertRecordEmbeddings.length, 1, '调度后异常发生在 upsert 调用之后，次数已记');
  const degradeEvents = badStore.calls.events.filter((e) => e.operation === 'EMBEDDING_DUAL_WRITE_DEGRADED');
  assert.equal(degradeEvents.length, 1);
  assert.deepEqual({ id: degradeEvents[0].id, revision: degradeEvents[0].revision }, { id: 'k-bad', revision: 2 });

  const degradedStore = fakeStore({ records: [record('k-to')], upsertRecordEmbeddings: (rows) => ({ written: rows.length }) });
  const degradedService = new KnowledgeService(degradedStore, { hybridSearch: hybridAssembly({ provider: stubEmbedding({ degraded: 'EMBEDDING_TIMEOUT' }) }) });
  degradedService['scheduleRecordEmbedding']({ knowledgeId: 'k-to', revision: 2 }, { orgId: 'acme', region: 'r1' });
  await degradedService.drainEmbeddingWrites();
  assert.equal(degradedStore.calls.upsertRecordEmbeddings.length, 0);
  assert.equal(degradedStore.calls.events.filter((e) => e.operation === 'EMBEDDING_DUAL_WRITE_DEGRADED').length, 1);
});

test('flag off（未装配 hybridSearch）：激活钩子无调度，词法/双写均不受影响', async () => {
  const store = fakeStore({ records: [record('k-off')], upsertRecordEmbeddings: () => ({ written: 1 }) });
  const service = new KnowledgeService(store);
  service['scheduleRecordEmbedding']({ knowledgeId: 'k-off', revision: 2 }, { orgId: 'acme', region: 'r1' });
  await service.drainEmbeddingWrites();
  assert.equal(store.calls.upsertRecordEmbeddings.length, 0);
  assert.equal(store.calls.events.length, 0);
  const outcome = await service.embedKnowledgeRevision({ knowledgeId: 'k-off', revision: 2 });
  assert.equal(outcome.degraded.code, 'EMBEDDING_NOT_CONFIGURED');
});

test('record 级回填核心：同 sha 幂等跳过、变更重写、可重试降级计 failed、配置级降级中止', async () => {
  const rows = [
    { orgId: 'acme', region: 'r1', knowledgeId: 'k1', revision: 1, body: '正文一' },
    { orgId: 'acme', region: 'r1', knowledgeId: 'k2', revision: 3, body: '正文二' },
  ];
  const state = { embeddings: new Map(), progress: undefined, embedCalls: 0 };
  const store = {
    async loadProgress(task) { return state.progress; },
    async saveProgress(task, patch) { state.progress = { ...patch }; },
    async listRecordsAfter(offset, batchSize) { return rows.slice(offset, offset + batchSize); },
    async findExistingRecord(orgId, region, knowledgeId, revision, modelId, modelVersion) {
      const key = `${orgId}\u0000${region}\u0000${knowledgeId}@${revision}\u0000${modelId}:${modelVersion}`;
      const hit = state.embeddings.get(key);
      return hit ? { contentSha256: hit.contentSha256 } : undefined;
    },
    async upsertRecordEmbedding(row) {
      const key = `${row.orgId}\u0000${row.region}\u0000${row.knowledgeId}@${row.revision}\u0000${row.modelId}:${row.modelVersion}`;
      state.embeddings.set(key, row);
      state.embedCalls += 1;
    },
    async countEmbeddable() { return rows.length; },
    async countEmbedded(modelId, modelVersion) {
      return [...state.embeddings.values()].filter((r) => r.modelId === modelId && r.modelVersion === modelVersion).length;
    },
  };
  const embed = async (texts) => {
    state.embedCalls += 0; // 与 upsert 计数解耦；此处只记调用
    state.lastInput = texts[0];
    return { status: 'OK', identity: { modelId: 'bge-m3', dim: 4, version: 'v1' }, vectors: [[1, 0, 0, 0]], failedIndexes: [] };
  };
  const first = await runRecordEmbeddingBackfill({ store, embed, modelId: 'bge-m3', dim: 4, modelVersion: 'v1', maxRetries: 1, retryDelayMs: 1 });
  assert.equal(first.status, 'done');
  assert.equal(first.done, 2);
  assert.equal(first.coverage.embedded, 2);
  const sha1 = state.embeddings.get('acme\u0000r1\u0000k1@1\u0000bge-m3:v1').contentSha256;
  const rerun = await runRecordEmbeddingBackfill({ store, embed, modelId: 'bge-m3', dim: 4, modelVersion: 'v1', resume: false, maxRetries: 1, retryDelayMs: 1 });
  assert.equal(rerun.skipped, 2, '同指纹幂等跳过');
  rows[0].body = '正文一（改）';
  const changed = await runRecordEmbeddingBackfill({ store, embed, modelId: 'bge-m3', dim: 4, modelVersion: 'v1', resume: false, maxRetries: 1, retryDelayMs: 1 });
  assert.equal(changed.done >= 1, true, '内容变更重算');
  assert.notEqual(state.embeddings.get('acme\u0000r1\u0000k1@1\u0000bge-m3:v1').contentSha256, sha1);
  assert.equal(state.progress.status, 'done');
  assert.equal(typeof state.progress.lastId, 'number');

  state.embeddings.clear();
  const degraded = await runRecordEmbeddingBackfill({
    store,
    embed: async () => ({ status: 'DEGRADED', code: 'PRIVACY_EXTERNAL_NOT_ALLOWED', reason: '外部端点未审批' }),
    modelId: 'bge-m3', dim: 4, modelVersion: 'v1', resume: false, maxRetries: 0,
  });
  assert.equal(degraded.status, 'degraded');
  assert.deepEqual(degraded.aborted.code, 'PRIVACY_EXTERNAL_NOT_ALLOWED');
  const retryable = await runRecordEmbeddingBackfill({
    store,
    embed: async () => ({ status: 'DEGRADED', code: 'EMBEDDING_TIMEOUT', reason: '超时' }),
    modelId: 'bge-m3', dim: 4, modelVersion: 'v1', resume: false, maxRetries: 1, retryDelayMs: 1,
  });
  assert.equal(retryable.failed, rows.length, '可重试码重试耗尽计入 failed 继续');
  assert.equal(retryable.status, 'done');
});

test("候选 SQL 以 knowledge_id<>'' 聚焦记录行（应用层余弦与 pgvector 两路径一致）", () => {
  const corpusSrc = readFileSync(join(fileURLToPath(new URL('../src/pg/store/corpus.ts', import.meta.url))), 'utf8');
  assert.ok(corpusSrc.includes("WHERE org_id=? AND region=? AND model_id=? AND model_version=? AND knowledge_id<>''"),
    '应用层余弦候选 SQL 应排除无记录归属行');
  assert.ok(corpusSrc.includes("AND knowledge_id<>'' AND vector IS NOT NULL"),
    'pgvector 候选 SQL 应排除无记录归属行');
});
