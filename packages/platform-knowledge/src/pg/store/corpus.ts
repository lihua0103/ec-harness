/** 文档语料域：replaceDocChunks / corpusDocState / searchChunksFts / searchChunksLike。
 *
 *  从 SQLite store.ts 搬移语义：按文档整体替换分片（幂等重导）、按 digest+分片数比对、
 *  检索返回带引用的行。PG 无 FTS5 虚拟表，检索改走方案 D（pg/search-indexes.sql）：
 *  单字 `body_chars @>`、双字 `body_bigrams @>`、三字+ `body ILIKE`（trigram 索引），
 *  排序按 `char_length(body)` 长度优先。写入时用 zh_bigrams/zh_chars 同步维护两列。
 */
import type { CorpusChunk } from '../../corpus.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** 方案 D 正文谓词（列名带别名，如 c.body）。 */
function bodyPredicate(column: string, term: string): { sql: string; args: string[] } {
  if ([...term].length === 1) return { sql: `${column}_chars @> ARRAY[?]::text[]`, args: [term] };
  if ([...term].length === 2) return { sql: `${column}_bigrams @> ARRAY[?]::text[]`, args: [term] };
  return { sql: `${column} ILIKE ? ESCAPE '\\'`, args: [`%${escapeLike(term)}%`] };
}

/** 匹配串解析：服务层传 `"词1" "词2"`（FTS 语法），取引号内词；无引号时按空白切分。 */
function searchTerms(match: string): string[] {
  const quoted = [...match.matchAll(/"([^"]*)"/g)].map((m) => m[1]).filter(Boolean);
  return quoted.length > 0 ? quoted : match.split(/\s+/).filter(Boolean);
}

/** 文档前缀过滤：`doc_path LIKE '前缀%'`，多前缀 OR。 */
function prefixClause(prefixes?: readonly string[]): { clause: string; args: string[] } {
  if (!prefixes?.length) return { clause: '', args: [] };
  return {
    clause: ` AND (${prefixes.map(() => "c.doc_path LIKE ? ESCAPE '\\'").join(' OR ')})`,
    args: prefixes.map((prefix) => `${escapeLike(prefix)}%`),
  };
}

/** 返回列：与 SQLite knowledge_chunks 同列（不带上游的 bigram/chars 辅助列）。 */
const CHUNK_COLUMNS =
  'c.chunk_id, c.doc_path, c.doc_digest, c.line_start, c.line_end, c.heading, c.heading_path, c.body, c.locale, c.indexed_at';

/** 去掉内部用于取 total 的窗口列，保持与 SQLite 版返回同构。 */
function stripCount(row: PgRow): Record<string, unknown> {
  const { total_count: _totalCount, ...rest } = row;
  return rest;
}

/** 按文档整体替换分片（幂等重导）：同一事务内删旧、插入新分片并同步维护 bigram/chars 列。 */
export function replaceDocChunks(
  conn: PgKnowledgeConn,
  docPath: string,
  docDigest: string,
  chunks: ReadonlyArray<CorpusChunk>,
): { docPath: string; docDigest: string; chunks: number } {
  return conn.transaction(() => {
    conn.execute('DELETE FROM knowledge_chunks WHERE doc_path=?', [docPath]);
    const maxRow = conn.query('SELECT COALESCE(MAX(chunk_id),0) AS max FROM knowledge_chunks')[0];
    let chunkId = 1 + Number(maxRow ? maxRow.max : 0);
    const indexedAt = new Date().toISOString();
    for (const chunk of chunks) {
      conn.execute(
        `INSERT INTO knowledge_chunks
         (chunk_id,doc_path,doc_digest,line_start,line_end,heading,heading_path,body,locale,indexed_at,body_bigrams,body_chars)
         VALUES(?,?,?,?,?,?,?,?,?,?,zh_bigrams(?),zh_chars(?))`,
        [
          chunkId, docPath, docDigest, chunk.lineStart, chunk.lineEnd,
          chunk.heading, chunk.headingPath.join(' / '), chunk.body, chunk.locale, indexedAt,
          chunk.body, chunk.body,
        ],
      );
      chunkId++;
    }
    return { docPath, docDigest, chunks: chunks.length };
  });
}

/** 语料当前状态：每文档 digest 与分片数（重导前比对，避免无谓重写）。 */
export function corpusDocState(conn: PgKnowledgeConn, docPath: string): { docDigest: string; chunks: number } | undefined {
  const row = conn.query(
    'SELECT doc_digest, COUNT(*) AS chunks FROM knowledge_chunks WHERE doc_path=? GROUP BY doc_digest',
    [docPath],
  )[0];
  return row ? { docDigest: String(row.doc_digest), chunks: Number(row.chunks) } : undefined;
}

/** 语料检索：方案 D 谓词，长度优先排序；引用（doc_path/行号/标题路径/digest）随行返回。 */
export function searchChunksFts(
  conn: PgKnowledgeConn,
  match: string,
  offset: number,
  limit: number,
  docPrefixes?: readonly string[],
): { items: Array<Record<string, unknown>>; total: number } {
  const terms = searchTerms(match);
  if (terms.length === 0) return { items: [], total: 0 };
  const args: unknown[] = [];
  const predicates = terms.map((term) => {
    const predicate = bodyPredicate('c.body', term);
    args.push(...predicate.args);
    return `(${predicate.sql})`;
  });
  const prefix = prefixClause(docPrefixes);
  const where = `WHERE ${predicates.join(' AND ')}${prefix.clause}`;
  const all = [...args, ...prefix.args];
  const rows = conn.query(
    `SELECT ${CHUNK_COLUMNS}, COUNT(*) OVER () AS total_count FROM knowledge_chunks c ${where}
     ORDER BY char_length(c.body), c.doc_path, c.line_start LIMIT ? OFFSET ?`,
    [...all, limit, offset],
  );
  const total = rows.length > 0
    ? Number(rows[0].total_count)
    : Number(conn.query(`SELECT COUNT(*) AS total FROM knowledge_chunks c ${where}`, all)[0]?.total ?? 0);
  return { items: rows.map(stripCount), total };
}

/** 短词降级：SQL LIKE 扫描语料正文（语义弱于方案 D 路径，searchMode 如实区分）。多词按 AND 组合。 */
export function searchChunksLike(
  conn: PgKnowledgeConn,
  terms: readonly string[],
  offset: number,
  limit: number,
  docPrefixes?: readonly string[],
): { items: Array<Record<string, unknown>>; total: number } {
  if (!terms.length) return { items: [], total: 0 };
  const clauses = terms.map(() => `lower(c.body) LIKE ? ESCAPE '\\'`);
  const args = terms.map((term) => `%${escapeLike(term)}%`);
  const prefix = prefixClause(docPrefixes);
  const where = `WHERE ${clauses.join(' AND ')}${prefix.clause}`;
  const all = [...args, ...prefix.args];
  const rows = conn.query(
    `SELECT ${CHUNK_COLUMNS}, COUNT(*) OVER () AS total_count FROM knowledge_chunks c ${where}
     ORDER BY c.doc_path, c.line_start LIMIT ? OFFSET ?`,
    [...all, limit, offset],
  );
  const total = rows.length > 0
    ? Number(rows[0].total_count)
    : Number(conn.query(`SELECT COUNT(*) AS total FROM knowledge_chunks c ${where}`, all)[0]?.total ?? 0);
  return { items: rows.map(stripCount), total };
}

/** ===== 混合检索向量通道（KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1 / D2 / D5）=====
 *  只读 knowledge_chunk_embeddings（v24 主存：vector_json/vector_real 文本退路 + 条件 pgvector 列）。
 *  租户隔离：候选集合先按 (org_id,region) 等值过滤再算相似度（K-01/K-14 口径）；knowledge_id 为空
 *  （语料分块无记录归属）的行不参与记录级融合，不猜造归属。 */
export interface ChunkEmbeddingRow {
  chunkId: number;
  orgId: string;
  region: string;
  knowledgeId: string;
  revision: number;
  modelId: string;
  dim: number;
  modelVersion: string;
  contentSha256: string;
  contextText: string;
  vector: number[];
}

/** pgvector 探测：扩展未装载 → 应用层余弦退路（D2）。只读系统目录，不安装扩展。 */
export function pgvectorAvailable(conn: PgKnowledgeConn): boolean {
  return conn.query("SELECT 1 AS ok FROM pg_extension WHERE extname='vector'").length > 0;
}

function parseVector(json: string, dim: number, chunkId: number): number[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error(`KNOWLEDGE_EMBEDDING_VECTOR_CORRUPT:chunk=${chunkId}`);
  }
  if (!Array.isArray(parsed) || parsed.length !== dim || parsed.some((v) => typeof v !== 'number' || !Number.isFinite(v)))
    throw new Error(`KNOWLEDGE_EMBEDDING_VECTOR_CORRUPT:chunk=${chunkId}`);
  return parsed;
}

function mapEmbeddingRow(row: PgRow): ChunkEmbeddingRow {
  const dim = Number(row.dim);
  return {
    chunkId: Number(row.chunk_id),
    orgId: String(row.org_id ?? ''),
    region: String(row.region ?? ''),
    knowledgeId: String(row.knowledge_id ?? ''),
    revision: Number(row.revision ?? 0),
    modelId: String(row.model_id),
    dim,
    modelVersion: String(row.model_version),
    contentSha256: String(row.content_sha256),
    contextText: String(row.context_text ?? ''),
    vector: parseVector(String(row.vector_json), dim, Number(row.chunk_id)),
  };
}

/** 应用层余弦退路的候选装载：租户 (org_id,region) 等值 + 模型身份三元组过滤，candidateCap 封顶。 */
export function loadChunkEmbeddings(
  conn: PgKnowledgeConn,
  filters: { orgId: string; region: string; modelId: string; modelVersion: string; candidateCap: number },
): ChunkEmbeddingRow[] {
  return conn
    .query(
      `SELECT chunk_id, org_id, region, knowledge_id, revision, model_id, dim, model_version,
              content_sha256, context_text, vector_json
       FROM knowledge_chunk_embeddings
       WHERE org_id=? AND region=? AND model_id=? AND model_version=? AND knowledge_id<>''
       ORDER BY chunk_id LIMIT ?`,
      [filters.orgId, filters.region, filters.modelId, filters.modelVersion, filters.candidateCap],
    )
    .map(mapEmbeddingRow);
}

/** pgvector 主路径（D2）：租户过滤在 SQL 内先于向量排序，`<=>` 余弦距离取 topK。
 *  仅在 pgvectorAvailable(conn) 为真时调用；扩展列（search-indexes.sql 条件补列）缺失时报错可见。 */
export function searchChunkEmbeddingsPgvector(
  conn: PgKnowledgeConn,
  queryVector: readonly number[],
  filters: { orgId: string; region: string; modelId: string; modelVersion: string; topK: number },
): ChunkEmbeddingRow[] {
  return conn
    .query(
      `SELECT chunk_id, org_id, region, knowledge_id, revision, model_id, dim, model_version,
              content_sha256, context_text, vector_json
       FROM knowledge_chunk_embeddings
       WHERE org_id=? AND region=? AND model_id=? AND model_version=? AND knowledge_id<>'' AND vector IS NOT NULL
       ORDER BY vector <=> ?::vector LIMIT ?`,
      [filters.orgId, filters.region, filters.modelId, filters.modelVersion, `[${queryVector.join(',')}]`, filters.topK],
    )
    .map(mapEmbeddingRow);
}

export interface ChunkEmbeddingUpsertRow {
  chunkId: number;
  orgId: string;
  region: string;
  knowledgeId: string;
  revision: number;
  modelId: string;
  dim: number;
  modelVersion: string;
  contentSha256: string;
  contextText: string;
  vector: readonly number[];
}

/** 增量双写（D5）：同 (org,region,chunk,model,version) 幂等 upsert；vector_json 与 vector_real 同笔写入
 *  （CHECK 锁一致性）。写入失败由调用方显式记 DEGRADED，绝不静默丢。 */
export function upsertChunkEmbeddings(conn: PgKnowledgeConn, rows: ReadonlyArray<ChunkEmbeddingUpsertRow>): { written: number } {
  if (rows.length === 0) return { written: 0 };
  return conn.transaction(() => {
    let written = 0;
    for (const row of rows) {
      conn.execute(
        `INSERT INTO knowledge_chunk_embeddings
           (chunk_id, org_id, region, knowledge_id, revision, model_id, dim, model_version,
            content_sha256, context_text, vector_json, vector_real, embedded_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (org_id, region, chunk_id, model_id, model_version) DO UPDATE SET
           knowledge_id=excluded.knowledge_id, revision=excluded.revision, dim=excluded.dim,
           content_sha256=excluded.content_sha256, context_text=excluded.context_text,
           vector_json=excluded.vector_json, vector_real=excluded.vector_real, embedded_at=excluded.embedded_at`,
        [
          row.chunkId, row.orgId, row.region, row.knowledgeId, row.revision, row.modelId, row.dim, row.modelVersion,
          row.contentSha256, row.contextText, JSON.stringify(row.vector), [...row.vector], new Date().toISOString(),
        ],
      );
      written += 1;
    }
    return { written };
  });
}

/** record 级 embedding upsert（Phase 1b 真实数据路径）：ACTIVE 知识修订正文 → 同表复用。
     *  chunk_id 按 (org,region,knowledge_id,revision,model) 复用已分配值，缺省全局 MAX+1 新分配
     *  （与语料分块键共键空间，但 record 行不写 knowledge_chunks，仅以 knowledge_id/revision 挂记录——
     *  检索侧 searchChunkEmbeddings* 按 knowledge_id 经 recordsForEmbeddingRefs 映射回记录）。
     *  幂等：同键重跑覆盖同 content_sha256；写入失败由调用方显式 DEGRADED，不静默。 */
export interface RecordEmbeddingUpsertRow {
  orgId: string;
  region: string;
  knowledgeId: string;
  revision: number;
  modelId: string;
  dim: number;
  modelVersion: string;
  contentSha256: string;
  text: string;
  vector: readonly number[];
}

export function upsertKnowledgeRecordEmbeddings(conn: PgKnowledgeConn, rows: ReadonlyArray<RecordEmbeddingUpsertRow>): { written: number } {
  if (rows.length === 0) return { written: 0 };
  return conn.transaction(() => {
    let written = 0;
    for (const row of rows) {
      const existing = conn.query(
        `SELECT chunk_id FROM knowledge_chunk_embeddings
         WHERE org_id=? AND region=? AND knowledge_id=? AND revision=? AND model_id=? AND model_version=?
         LIMIT 1`,
        [row.orgId, row.region, row.knowledgeId, row.revision, row.modelId, row.modelVersion],
      )[0];
      let chunkId: number;
      if (existing !== undefined) {
        chunkId = Number(existing.chunk_id);
      } else {
        const maxRow = conn.query('SELECT COALESCE(MAX(chunk_id),0) AS max FROM knowledge_chunk_embeddings')[0];
        chunkId = 1 + Number(maxRow ? maxRow.max : 0);
      }
      conn.execute(
        `INSERT INTO knowledge_chunk_embeddings
           (chunk_id, org_id, region, knowledge_id, revision, model_id, dim, model_version,
            content_sha256, context_text, vector_json, vector_real, embedded_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (org_id, region, chunk_id, model_id, model_version) DO UPDATE SET
           knowledge_id=excluded.knowledge_id, revision=excluded.revision, dim=excluded.dim,
           content_sha256=excluded.content_sha256, context_text=excluded.context_text,
           vector_json=excluded.vector_json, vector_real=excluded.vector_real, embedded_at=excluded.embedded_at`,
        [
          chunkId, row.orgId, row.region, row.knowledgeId, row.revision, row.modelId, row.dim, row.modelVersion,
          row.contentSha256, row.text, JSON.stringify(row.vector), [...row.vector], new Date().toISOString(),
        ],
      );
      written += 1;
    }
    return { written };
  });
}

/** 嵌入取文本：优先 context_text（回填/写入侧填充），缺失回退 body（contextual text 口径，D5）。 */
export function docChunksForEmbedding(
  conn: PgKnowledgeConn,
  docPath: string,
): Array<{ chunkId: number; body: string; contextText: string | null; embeddingText: string }> {
  return conn
    .query('SELECT chunk_id, body, context_text FROM knowledge_chunks WHERE doc_path=? ORDER BY chunk_id', [docPath])
    .map((row) => {
      const body = String(row.body ?? '');
      const contextText = row.context_text === null || row.context_text === undefined ? null : String(row.context_text);
      return { chunkId: Number(row.chunk_id), body, contextText, embeddingText: contextText !== null && contextText !== '' ? contextText : body };
    });
}
