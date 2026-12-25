// 回填核心 PG-free 单测（fake store / fake embed）：幂等重跑、断点续跑、重试上限后继续、
// 配置级降级立即中止、dry-run 零写入、contextual 文本确定性。
// 运行：node scripts/lib/knowledge-backfill/backfill-core.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { runEmbeddingBackfill } from './backfill-core.cjs';
import { buildContextText, buildEmbeddingInput, contentSha256 } from './contextual-text.cjs';

function fakeStore(chunks) {
  const embeddings = new Map();
  const progress = new Map();
  let embedCalls = 0;
  return {
    embeddings,
    progress,
    calls: { list: 0, upsert: 0 },
    embedCount: () => embedCalls,
    async loadProgress(task) {
      return progress.get(task);
    },
    async saveProgress(task, patch) {
      progress.set(task, { ...patch });
    },
    async listChunksAfter(lastId, batchSize) {
      this.calls.list += 1;
      return chunks.filter((c) => c.chunkId > lastId).slice(0, batchSize);
    },
    async findExisting(orgId, region, chunkId, modelId, modelVersion) {
      const row = embeddings.get(`${orgId}|${region}|${chunkId}|${modelId}|${modelVersion}`);
      return row ? { contentSha256: row.contentSha256 } : undefined;
    },
    async upsertEmbedding(row) {
      this.calls.upsert += 1;
      embeddings.set(`${row.orgId}|${row.region}|${row.chunkId}|${row.modelId}|${row.modelVersion}`, { ...row });
    },
    async countEmbeddable() {
      return chunks.length;
    },
    async countEmbedded(modelId, modelVersion) {
      return [...embeddings.values()].filter((r) => r.modelId === modelId && r.modelVersion === modelVersion).length;
    },
  };
}

const okEmbed = (vector) => async () => ({ status: 'OK', vectors: [vector], failedIndexes: [] });

const CHUNKS = [
  { chunkId: 1, docPath: 'docs/dm/dvp-guide.md', heading: '规则三元组', headingPath: 'DVP > 规则编写 > 规则三元组', body: '正文一', prevHeading: '', nextHeading: '边界用例', orgId: '', region: '', knowledgeId: '', revision: 0 },
  { chunkId: 2, docPath: 'docs/dm/dvp-guide.md', heading: '边界用例', headingPath: 'DVP > 规则编写 > 边界用例', body: '正文二', prevHeading: '规则三元组', nextHeading: '', orgId: '', region: '', knowledgeId: '', revision: 0 },
  { chunkId: 3, docPath: 'docs/edc/build.md', heading: '访视矩阵', headingPath: 'EDC > 构建 > 访视矩阵', body: '正文三', prevHeading: '', nextHeading: '', orgId: '', region: '', knowledgeId: '', revision: 0 },
];

const OPTS = { modelId: 'bge-m3', dim: 2, modelVersion: 'v1', batchSize: 2, maxRetries: 1 };

test('contextual 文本：确定性、含标题/路径/相邻段、同输入同指纹，不依赖外部模型', () => {
  const a = buildEmbeddingInput(CHUNKS[0]);
  const b = buildEmbeddingInput({ ...CHUNKS[0] });
  assert.equal(a, b);
  assert.match(a, /来源：dvp-guide（docs\/dm\/dvp-guide\.md）/);
  assert.match(a, /位置：DVP > 规则编写 > 规则三元组/);
  assert.match(a, /下文相邻段：边界用例/);
  assert.match(a, /正文一/);
  assert.equal(contentSha256(a), contentSha256(b));
  assert.notEqual(contentSha256(a), contentSha256(buildEmbeddingInput(CHUNKS[1])));
});

test('回填主流程：全量嵌入、进度落表、coverage=1', async () => {
  const store = fakeStore(CHUNKS);
  const summary = await runEmbeddingBackfill({ ...OPTS, store, embed: okEmbed([0.1, 0.2]) });
  assert.equal(summary.status, 'done');
  assert.equal(summary.done, 3);
  assert.equal(summary.failed, 0);
  assert.equal(store.calls.upsert, 3);
  assert.equal(summary.coverage.embedded, 3);
  assert.equal(summary.coverage.ratio, 1);
  assert.equal(store.progress.get('knowledge-embedding-backfill').status, 'done');
});

test('幂等重跑：--no-resume 重扫全量，同指纹零 upsert、coverage 稳定（QA-2 重复落库幂等）', async () => {
  const store = fakeStore(CHUNKS);
  await runEmbeddingBackfill({ ...OPTS, store, embed: okEmbed([0.1, 0.2]) });
  const upsertsAfterFirst = store.calls.upsert;
  const second = await runEmbeddingBackfill({ ...OPTS, store, embed: okEmbed([0.9, 0.9]), resume: false });
  assert.equal(second.skipped, 3, '同指纹全部跳过（不重写）');
  assert.equal(store.calls.upsert, upsertsAfterFirst, '幂等跳过不产生新写入');
  assert.equal(second.coverage.embedded, 3);
  assert.equal(second.coverage.ratio, 1);
});

test('断点续跑：中断后 --resume 从 last_id 继续（QA-2 中断一致性）', async () => {
  const store = fakeStore(CHUNKS);
  let calls = 0;
  const flakyEmbed = async () => {
    calls += 1;
    if (calls === 1) return { status: 'OK', vectors: [[0.1, 0.2]], failedIndexes: [] };
    throw new Error('模拟进程中断');
  };
  await assert.rejects(() => runEmbeddingBackfill({ ...OPTS, store, embed: flakyEmbed }), /模拟进程中断/);
  const progress = store.progress.get('knowledge-embedding-backfill');
  assert.equal(progress.lastId, 1, '每条保存进度：中断只丢当前一条');
  assert.equal(progress.done, 1);
  const resumed = await runEmbeddingBackfill({ ...OPTS, store, embed: okEmbed([0.1, 0.2]) });
  assert.equal(resumed.status, 'done');
  assert.equal(resumed.coverage.embedded, 3, '续跑补齐全量');
  const rerun = await runEmbeddingBackfill({ ...OPTS, store, embed: okEmbed([0.1, 0.2]), resume: false });
  assert.equal(rerun.skipped, 3, '重扫后同指纹全跳过');
});

test('重试上限：可重试降级耗尽计 failed 并继续，不中止任务', async () => {
  const store = fakeStore(CHUNKS);
  let attempts = 0;
  const alwaysTimeout = async () => {
    attempts += 1;
    return { status: 'DEGRADED', code: 'EMBEDDING_TIMEOUT', reason: '超时' };
  };
  const summary = await runEmbeddingBackfill({ ...OPTS, maxRetries: 2, store, embed: alwaysTimeout });
  assert.equal(summary.status, 'done');
  assert.equal(summary.failed, 3);
  assert.equal(summary.done, 0);
  assert.equal(attempts, 9, '每条 1+maxRetries 次尝试（3 条 × 3 次）');
  assert.equal(summary.failures[0].code, 'EMBEDDING_TIMEOUT');
});

test('配置级/隐私级降级：立即中止置 degraded，进度保留可续跑（fail closed 不烧全量）', async () => {
  const store = fakeStore(CHUNKS);
  const privacyDenied = async () => ({ status: 'DEGRADED', code: 'PRIVACY_EXTERNAL_NOT_ALLOWED', reason: '外部未审批' });
  const summary = await runEmbeddingBackfill({ ...OPTS, store, embed: privacyDenied });
  assert.equal(summary.status, 'degraded');
  assert.equal(summary.aborted.code, 'PRIVACY_EXTERNAL_NOT_ALLOWED');
  assert.equal(summary.failed, 0, '隐私拒绝不计为数据失败');
  assert.ok(store.progress.get('knowledge-embedding-backfill').status === 'degraded');
});

test('内容变更重算：同 chunk 内容变化 → 指纹失配 → 重新 upsert', async () => {
  const store = fakeStore(CHUNKS);
  await runEmbeddingBackfill({ ...OPTS, store, embed: okEmbed([0.1, 0.2]) });
  const changed = CHUNKS.map((c) => (c.chunkId === 2 ? { ...c, body: '正文二（修订）' } : c));
  // 直接在原 store 上换语料后 --no-resume 重扫：指纹失配必须重写。
  store.listChunksAfter = async (lastId, batchSize) => changed.filter((c) => c.chunkId > lastId).slice(0, batchSize);
  const upsertsBefore = store.calls.upsert;
  const summary = await runEmbeddingBackfill({ ...OPTS, store, embed: okEmbed([0.1, 0.2]), resume: false });
  assert.equal(summary.skipped, 2, '未变更的两条跳过');
  assert.equal(store.calls.upsert, upsertsBefore + 1, '变更的一条重写');
});

test('dry-run：零写入、零进度落表', async () => {
  const store = fakeStore(CHUNKS);
  const summary = await runEmbeddingBackfill({ ...OPTS, store, embed: okEmbed([0.1, 0.2]), dryRun: true });
  assert.equal(summary.status, 'done');
  assert.equal(store.calls.upsert, 0, 'dry-run 不写 embedding');
  assert.equal(store.progress.size, 0, 'dry-run 不落进度');
});

test('参数校验：模型身份三元组缺一拒绝（失败关闭）', async () => {
  const store = fakeStore(CHUNKS);
  await assert.rejects(() => runEmbeddingBackfill({ ...OPTS, modelId: undefined, store, embed: okEmbed([1]) }), /MODEL_IDENTITY_MISSING:modelId/);
  await assert.rejects(() => runEmbeddingBackfill({ ...OPTS, dim: undefined, store, embed: okEmbed([1]) }), /MODEL_IDENTITY_MISSING:dim/);
  await assert.rejects(() => runEmbeddingBackfill({ ...OPTS, modelVersion: '', store, embed: okEmbed([1]) }), /MODEL_IDENTITY_MISSING:modelVersion/);
});
