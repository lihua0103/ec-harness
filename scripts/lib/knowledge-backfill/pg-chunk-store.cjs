// 回填核心的真实 PG store 实现（store 合同见 backfill-core.cjs 头注释）。
// 连接串只读环境：KNOWLEDGE_PG_URL > EC_CLINICAL_PG_URL > DATABASE_URL（与
// packages/platform-knowledge/src/pg/store-target.ts:36 同序），全缺显式报错，绝不打印连接串。
// pg 驱动沿用既有先例从 packages/platform-control 解析（scripts/knowledge-retrieval-benchmark.mjs:230）。
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { join, resolve, dirname } = require('node:path');

const REPO_ROOT = resolve(dirname(__filename), '../..');
const PG_DRIVER_PACKAGE = join(REPO_ROOT, 'packages', 'platform-control');

async function loadPgClient() {
  const requireFromPackage = createRequire(PG_DRIVER_PACKAGE + '/');
  const modulePath = requireFromPackage.resolve('pg');
  const namespace = await import(pathToFileURL(modulePath).href);
  return namespace.default?.Client ?? namespace.Client;
}

function resolvePgUrl(env = process.env) {
  const url = env.KNOWLEDGE_PG_URL ?? env.EC_CLINICAL_PG_URL ?? env.DATABASE_URL;
  if (!url) throw new Error('KNOWLEDGE_PG_URL_REQUIRED');
  return url;
}

const CHUNK_ROWS_SQL = `
WITH ctx AS (
  SELECT c.chunk_id, c.doc_path, c.heading, c.heading_path, c.body,
         LAG(c.heading) OVER (PARTITION BY c.doc_path ORDER BY c.line_start, c.chunk_id) AS prev_heading,
         LEAD(c.heading) OVER (PARTITION BY c.doc_path ORDER BY c.line_start, c.chunk_id) AS next_heading
  FROM knowledge_chunks c
  WHERE c.chunk_id > $1
)
SELECT chunk_id, doc_path, heading, heading_path, body,
       COALESCE(prev_heading, '') AS prev_heading, COALESCE(next_heading, '') AS next_heading,
       '' AS org_id, '' AS region, '' AS knowledge_id, 0 AS revision
FROM ctx ORDER BY chunk_id LIMIT $2`;

/** 创建 PG 回填 store。client 为已连接的 pg Client（由调用方连接并负责 close）。 */
function createPgChunkStore(client) {
  return {
    async loadProgress(task) {
      const { rows } = await client.query('SELECT last_id, done, failed, status FROM knowledge_backfill_progress WHERE task=$1', [task]);
      return rows[0] ? { lastId: Number(rows[0].last_id), done: Number(rows[0].done), failed: Number(rows[0].failed), status: rows[0].status } : undefined;
    },
    async saveProgress(task, patch) {
      await client.query(
        `INSERT INTO knowledge_backfill_progress(task, last_id, done, failed, status, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (task) DO UPDATE SET last_id=$2, done=$3, failed=$4, status=$5, updated_at=$6`,
        [task, patch.lastId, patch.done, patch.failed, patch.status, new Date().toISOString()],
      );
    },
    async listChunksAfter(lastId, batchSize) {
      const { rows } = await client.query(CHUNK_ROWS_SQL, [lastId, batchSize]);
      return rows.map((r) => ({
        chunkId: Number(r.chunk_id), docPath: r.doc_path, heading: r.heading, headingPath: r.heading_path,
        body: r.body, prevHeading: r.prev_heading, nextHeading: r.next_heading,
        orgId: r.org_id, region: r.region, knowledgeId: r.knowledge_id, revision: Number(r.revision),
      }));
    },
    async findExisting(orgId, region, chunkId, modelId, modelVersion) {
      const { rows } = await client.query(
        'SELECT content_sha256 FROM knowledge_chunk_embeddings WHERE org_id=$1 AND region=$2 AND chunk_id=$3 AND model_id=$4 AND model_version=$5',
        [orgId, region, chunkId, modelId, modelVersion],
      );
      return rows[0] ? { contentSha256: rows[0].content_sha256 } : undefined;
    },
    async upsertEmbedding(row) {
      await client.query(
        `INSERT INTO knowledge_chunk_embeddings
           (chunk_id, org_id, region, knowledge_id, revision, model_id, dim, model_version,
            content_sha256, context_text, vector_json, vector_real, embedded_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::real[],$13)
         ON CONFLICT (org_id, region, chunk_id, model_id, model_version) DO UPDATE SET
           knowledge_id=$4, revision=$5, dim=$7, content_sha256=$9, context_text=$10,
           vector_json=$11, vector_real=$12::real[], embedded_at=$13`,
        [row.chunkId, row.orgId, row.region, row.knowledgeId, row.revision, row.modelId, row.dim, row.modelVersion,
          row.contentSha256, row.contextText, JSON.stringify(row.vector), row.vector, new Date().toISOString()],
      );
    },
    async countEmbeddable() {
      const { rows } = await client.query('SELECT COUNT(*) AS n FROM knowledge_chunks');
      return Number(rows[0].n);
    },
    async countEmbedded(modelId, modelVersion) {
      const { rows } = await client.query(
        'SELECT COUNT(*) AS n FROM knowledge_chunk_embeddings WHERE model_id=$1 AND model_version=$2',
        [modelId, modelVersion],
      );
      return Number(rows[0].n);
    },
  };
}

const RECORD_ROWS_SQL = `
SELECT COALESCE(org_id, '') AS org_id, COALESCE(region, '') AS region,
       id AS knowledge_id, revision, body
FROM knowledge_revisions
WHERE state = 'ACTIVE'
ORDER BY id, revision
OFFSET $1 LIMIT $2`;

/** record 级回填 store（Phase 1b）：ACTIVE 知识修订 → knowledge_chunk_embeddings（knowledge_id/revision 挂记录）。
 *  chunk_id 按 (org,region,knowledge,revision,model) 复用已分配值，缺省 MAX(chunk_id)+1 新分配；
 *  与语料分块键共键空间但 record 行不写 knowledge_chunks。进度 last_id 存 OFFSET（行集变化靠指纹幂等）。 */
function createPgRecordStore(client) {
  return {
    async loadProgress(task) {
      const { rows } = await client.query('SELECT last_id, done, failed, status FROM knowledge_backfill_progress WHERE task=$1', [task]);
      return rows[0] ? { lastId: Number(rows[0].last_id), done: Number(rows[0].done), failed: Number(rows[0].failed), status: rows[0].status } : undefined;
    },
    async saveProgress(task, patch) {
      await client.query(
        `INSERT INTO knowledge_backfill_progress(task, last_id, done, failed, status, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (task) DO UPDATE SET last_id=$2, done=$3, failed=$4, status=$5, updated_at=$6`,
        [task, patch.lastId, patch.done, patch.failed, patch.status, new Date().toISOString()],
      );
    },
    async listRecordsAfter(offset, batchSize) {
      const { rows } = await client.query(RECORD_ROWS_SQL, [offset, batchSize]);
      return rows.map((r) => ({
        orgId: String(r.org_id ?? ''), region: String(r.region ?? ''),
        knowledgeId: String(r.knowledge_id), revision: Number(r.revision), body: String(r.body ?? ''),
      }));
    },
    async findExistingRecord(orgId, region, knowledgeId, revision, modelId, modelVersion) {
      const { rows } = await client.query(
        `SELECT chunk_id, content_sha256 FROM knowledge_chunk_embeddings
         WHERE org_id=$1 AND region=$2 AND knowledge_id=$3 AND revision=$4 AND model_id=$5 AND model_version=$6
         LIMIT 1`,
        [orgId, region, knowledgeId, revision, modelId, modelVersion],
      );
      return rows[0] ? { contentSha256: rows[0].content_sha256 } : undefined;
    },
    async upsertRecordEmbedding(row) {
      await client.query(
        `WITH alloc AS (
           SELECT COALESCE((SELECT chunk_id FROM knowledge_chunk_embeddings
             WHERE org_id=$1 AND region=$2 AND knowledge_id=$3 AND revision=$4 AND model_id=$5 AND model_version=$6
             LIMIT 1),
             (SELECT COALESCE(MAX(chunk_id),0)+1 FROM knowledge_chunk_embeddings)) AS chunk_id
         )
         INSERT INTO knowledge_chunk_embeddings
           (chunk_id, org_id, region, knowledge_id, revision, model_id, dim, model_version,
            content_sha256, context_text, vector_json, vector_real, embedded_at)
         SELECT alloc.chunk_id, $1,$2,$3,$4,$5,$7,$6,$8,$9,$10,$11::real[],$12 FROM alloc
         ON CONFLICT (org_id, region, chunk_id, model_id, model_version) DO UPDATE SET
           knowledge_id=excluded.knowledge_id, revision=excluded.revision, dim=excluded.dim,
           content_sha256=excluded.content_sha256, context_text=excluded.context_text,
           vector_json=excluded.vector_json, vector_real=excluded.vector_real, embedded_at=excluded.embedded_at`,
        [row.orgId, row.region, row.knowledgeId, row.revision, row.modelId, row.modelVersion, row.dim,
          row.contentSha256, row.contextText, JSON.stringify(row.vector), row.vector, new Date().toISOString()],
      );
    },
    async countEmbeddable() {
      const { rows } = await client.query(`SELECT COUNT(*) AS n FROM knowledge_revisions WHERE state='ACTIVE'`);
      return Number(rows[0].n);
    },
    async countEmbedded(modelId, modelVersion) {
      const { rows } = await client.query(
        `SELECT COUNT(DISTINCT (org_id, region, knowledge_id, revision)) AS n FROM knowledge_chunk_embeddings
         WHERE model_id=$1 AND model_version=$2 AND knowledge_id<>''`,
        [modelId, modelVersion],
      );
      return Number(rows[0].n);
    },
  };
}

module.exports = { loadPgClient, resolvePgUrl, createPgChunkStore, createPgRecordStore };
