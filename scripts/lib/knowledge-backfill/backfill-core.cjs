// embedding 存量回填核心（KNOWLEDGE-UPGRADE-PLAN-20261221 D5：在线低峰、可重入、断点续跑、幂等）。
// store 与 provider 均为注入（真实 PG store 见 pg-chunk-store.cjs；测试用 fake store），
// 核心逻辑无 I/O 依赖，PG-free 可单测。合同：
//  - 幂等：同 chunk 同 content_sha256 直接跳过（不重写）；内容变更 → 重新 upsert（同主键覆盖）。
//  - 断点：进度表按 task 记 last_id/done/failed，每处理完一条即保存（中断最多重做一条）；
//    --resume 从 last_id 续跑；--no-resume 进度清零重扫（跳过同指纹，验证落库幂等）。
//  - 重试上限：DEGRADED 可重试码（超时/端点不可达/重试耗尽）按 maxRetries 重试；耗尽计 failed 继续。
//  - 失败关闭：配置级/隐私级降级（NOT_CONFIGURED/PRIVACY_*/CREDENTIAL_MISSING/RESPONSE_INVALID）
//    立即中止任务置 status=degraded（不烧全量失败），进度已保存可续跑。
//  - 覆盖率：coverage = 已嵌入(该模型版本) / 可嵌入；dry-run 只算不写（零 upsert、零进度落表）。
const { buildEmbeddingInput, contentSha256 } = require('./contextual-text.cjs');

const RETRYABLE_CODES = new Set(['EMBEDDING_TIMEOUT', 'EMBEDDING_ENDPOINT_UNAVAILABLE', 'EMBEDDING_RETRY_EXHAUSTED']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runEmbeddingBackfill(options) {
  const {
    store,
    embed,
    modelId,
    dim,
    modelVersion,
    taskName = 'knowledge-embedding-backfill',
    batchSize = 50,
    maxRetries = 3,
    resume = true,
    dryRun = false,
    retryDelayMs = 100,
    limit,
    log = () => {},
  } = options;
  if (!store || typeof embed !== 'function') throw new Error('KNOWLEDGE_BACKFILL_INVALID_OPTIONS');
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error('KNOWLEDGE_BACKFILL_INVALID_BATCH_SIZE');
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) throw new Error('KNOWLEDGE_BACKFILL_INVALID_MAX_RETRIES');
  for (const [field, value] of [['modelId', modelId], ['dim', dim], ['modelVersion', modelVersion]]) {
    if (value === undefined || value === null || value === '') throw new Error(`KNOWLEDGE_BACKFILL_MODEL_IDENTITY_MISSING:${field}`);
  }

  const saved = resume ? await store.loadProgress(taskName) : undefined;
  const start = saved ?? { lastId: 0, done: 0, failed: 0, status: 'running' };
  let { lastId, done, failed } = start;
  let skipped = 0;
  let status = 'running';
  let aborted;
  const saveProgress = async () => {
    if (!dryRun) await store.saveProgress(taskName, { lastId, done, failed, status });
  };
  await saveProgress();

  const failures = [];
  outer: while (true) {
    const rows = await store.listChunksAfter(lastId, batchSize);
    if (!rows || rows.length === 0) break;
    for (const row of rows) {
      const input = buildEmbeddingInput(row);
      const sha = contentSha256(input);
      const existing = await store.findExisting(row.orgId, row.region, row.chunkId, modelId, modelVersion);
      if (existing && existing.contentSha256 === sha) {
        skipped += 1;
        done += 1;
        lastId = row.chunkId;
        await saveProgress();
        continue;
      }
      let outcome;
      let attempts = 0;
      for (; attempts <= maxRetries; attempts += 1) {
        outcome = await embed([input]);
        if (outcome.status === 'OK' && outcome.vectors[0] !== undefined) break;
        if (outcome.status !== 'DEGRADED' || !RETRYABLE_CODES.has(outcome.code)) break;
        if (attempts < maxRetries) await sleep(retryDelayMs * (attempts + 1));
      }
      if (outcome.status === 'OK' && outcome.vectors[0] !== undefined) {
        if (!dryRun) {
          await store.upsertEmbedding({
            chunkId: row.chunkId, orgId: row.orgId, region: row.region,
            knowledgeId: row.knowledgeId ?? '', revision: row.revision ?? 0,
            modelId, dim, modelVersion, contentSha256: sha,
            contextText: input, vector: outcome.vectors[0],
          });
        }
        done += 1;
        if (outcome.failedIndexes.length > 0) log(`warn: chunk ${row.chunkId} 部分失败已计入 failedIndexes`);
      } else {
        const code = outcome.status === 'DEGRADED' ? outcome.code : 'EMBEDDING_RESPONSE_INVALID';
        const reason = outcome.status === 'DEGRADED' ? outcome.reason : outcome.failureReason ?? '单条向量缺失';
        if (!RETRYABLE_CODES.has(code)) {
          // 配置级/隐私级降级：立即中止（fail closed，不烧全量），进度保留可续跑。
          status = 'degraded';
          aborted = { code, reason };
          await saveProgress();
          break outer;
        }
        failed += 1;
        failures.push({ chunkId: row.chunkId, code, reason });
        log(`warn: chunk ${row.chunkId} 嵌入失败（重试 ${attempts + 1} 次耗尽）：${code} ${reason}`);
      }
      lastId = row.chunkId;
      await saveProgress();
    }
    if (rows.length < batchSize) break;
    if (limit !== undefined && done >= limit) break;
  }
  if (!aborted) status = 'done';
  await saveProgress();

  const embeddable = await store.countEmbeddable();
  const embedded = dryRun ? skipped : await store.countEmbedded(modelId, modelVersion);
  return {
    task: taskName,
    status,
    aborted: aborted ?? null,
    done,
    failed,
    skipped,
    lastId,
    failures: failures.slice(0, 10),
    coverage: { embedded, embeddable, ratio: embeddable > 0 ? embedded / embeddable : 1 },
  };
}

/** record 级回填（Phase 1b 真实数据路径）：ACTIVE 知识修订正文 → knowledge_chunk_embeddings，
 *  行带 knowledge_id/revision（检索侧 searchChunkEmbeddings* 经 recordsForEmbeddingRefs 映射回记录）。
 *  语义与 runEmbeddingBackfill 同款：同 content_sha256 幂等跳过；可重试码按 maxRetries 重试；
 *  配置级/隐私级降级立即中止置 degraded（进度保留可续跑）。断点按 OFFSET 记 progress.last_id
 *  （行集按 (id,revision) 排序；行集变化时靠 content_sha256 幂等去重兜底，不假称精确断点）。
 *  store 合同（record 版）：loadProgress/saveProgress/listRecordsAfter(offset,batchSize)/
 *  findExistingRecord(org,region,knowledgeId,revision,modelId,modelVersion)/upsertRecordEmbedding(row)/
 *  countEmbeddable()/countEmbedded(modelId,modelVersion)。 */
async function runRecordEmbeddingBackfill(options) {
  const {
    store,
    embed,
    modelId,
    dim,
    modelVersion,
    taskName = 'knowledge-embedding-backfill-revisions',
    batchSize = 50,
    maxRetries = 3,
    resume = true,
    dryRun = false,
    retryDelayMs = 100,
    limit,
    log = () => {},
  } = options;
  if (!store || typeof embed !== 'function') throw new Error('KNOWLEDGE_BACKFILL_INVALID_OPTIONS');
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error('KNOWLEDGE_BACKFILL_INVALID_BATCH_SIZE');
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) throw new Error('KNOWLEDGE_BACKFILL_INVALID_MAX_RETRIES');
  for (const [field, value] of [['modelId', modelId], ['dim', dim], ['modelVersion', modelVersion]]) {
    if (value === undefined || value === null || value === '') throw new Error(`KNOWLEDGE_BACKFILL_MODEL_IDENTITY_MISSING:${field}`);
  }
  const saved = resume ? await store.loadProgress(taskName) : undefined;
  let offset = saved ? saved.lastId : 0;
  let done = saved ? saved.done : 0;
  let failed = saved ? saved.failed : 0;
  let skipped = 0;
  let status = 'running';
  let aborted;
  const saveProgress = async () => {
    if (!dryRun) await store.saveProgress(taskName, { lastId: offset, done, failed, status });
  };
  await saveProgress();
  const failures = [];
  outer: while (true) {
    const rows = await store.listRecordsAfter(offset, batchSize);
    if (!rows || rows.length === 0) break;
    for (const row of rows) {
      const input = String(row.body ?? '');
      const sha = contentSha256(input);
      const existing = await store.findExistingRecord(row.orgId, row.region, row.knowledgeId, row.revision, modelId, modelVersion);
      if (existing && existing.contentSha256 === sha) {
        skipped += 1;
        done += 1;
        await saveProgress();
        continue;
      }
      let outcome;
      let attempts = 0;
      for (; attempts <= maxRetries; attempts += 1) {
        outcome = await embed([input]);
        if (outcome.status === 'OK' && outcome.vectors[0] !== undefined) break;
        if (outcome.status !== 'DEGRADED' || !RETRYABLE_CODES.has(outcome.code)) break;
        if (attempts < maxRetries) await sleep(retryDelayMs * (attempts + 1));
      }
      if (outcome.status === 'OK' && outcome.vectors[0] !== undefined) {
        if (!dryRun) {
          await store.upsertRecordEmbedding({
            orgId: row.orgId, region: row.region, knowledgeId: row.knowledgeId, revision: row.revision,
            modelId, dim, modelVersion, contentSha256: sha, contextText: input, vector: outcome.vectors[0],
          });
        }
        done += 1;
      } else {
        const code = outcome.status === 'DEGRADED' ? outcome.code : 'EMBEDDING_RESPONSE_INVALID';
        const reason = outcome.status === 'DEGRADED' ? outcome.reason : outcome.failureReason ?? '单条向量缺失';
        if (!RETRYABLE_CODES.has(code)) {
          status = 'degraded';
          aborted = { code, reason, knowledgeId: row.knowledgeId, revision: row.revision };
          await saveProgress();
          break outer;
        }
        failed += 1;
        failures.push({ knowledgeId: row.knowledgeId, revision: row.revision, code, reason });
        log(`warn: 修订 ${row.knowledgeId}@${row.revision} 嵌入失败（重试 ${attempts + 1} 次耗尽）：${code} ${reason}`);
      }
      offset += 1;
      await saveProgress();
    }
    if (rows.length < batchSize) break;
    if (limit !== undefined && done >= limit) break;
  }
  if (!aborted) status = 'done';
  await saveProgress();
  const embeddable = await store.countEmbeddable();
  const embedded = dryRun ? skipped : await store.countEmbedded(modelId, modelVersion);
  return {
    task: taskName,
    status,
    aborted: aborted ?? null,
    done,
    failed,
    skipped,
    lastId: offset,
    failures: failures.slice(0, 10),
    coverage: { embedded, embeddable, ratio: embeddable > 0 ? embedded / embeddable : 1 },
  };
}

module.exports = { runEmbeddingBackfill, runRecordEmbeddingBackfill, RETRYABLE_CODES };
