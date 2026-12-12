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
