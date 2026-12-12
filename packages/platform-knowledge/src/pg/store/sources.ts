/** 文控源↔知识记录映射（KNW-26 来源换版影响接入）：PG 侧与 store.ts 同名方法同语义。
 *
 *  导入/发布路径登记 knowledge@revision 引用的来源修订；来源换版时 registry.registerSource
 *  按 source_id 反查受影响知识。同一 (knowledge_id, revision, source_id) 幂等 upsert。
 *  来源登记（registerSource）复用 registry 的封闭键/权利/同一性校验，SQL 走本连接契约
 *  （conn.query/execute），不另开 SQLite 连接、不使用 prepare。
 */
import { digest } from '../../schema.js';
import {
  notifySourceChanged,
  sourceError,
  validateRegistration,
  type SourceChangeImpactSink,
  type SourceRegistration,
  type SourceRegistrationResult,
} from '../../sources/registry.js';
import type { PgKnowledgeConn } from './connection.js';

export function linkKnowledgeSource(
  conn: PgKnowledgeConn,
  input: { knowledgeId: string; revision: number; sourceId: string; sourceRevision: number },
): void {
  conn.execute(
    `INSERT INTO knowledge_source_record_links(knowledge_id,revision,source_id,source_revision,linked_at) VALUES(?,?,?,?,?)
      ON CONFLICT(knowledge_id,revision,source_id) DO UPDATE SET source_revision=EXCLUDED.source_revision, linked_at=EXCLUDED.linked_at`,
    [input.knowledgeId, input.revision, input.sourceId, input.sourceRevision, new Date().toISOString()],
  );
}

export function knowledgeLinkedToSource(
  conn: PgKnowledgeConn,
  sourceId: string,
): Array<{ knowledgeId: string; revision: number }> {
  return conn
    .query('SELECT knowledge_id, revision FROM knowledge_source_record_links WHERE source_id=? ORDER BY knowledge_id, revision', [sourceId])
    .map((row) => ({ knowledgeId: String(row.knowledge_id), revision: Number(row.revision) }));
}

function maxRevision(conn: PgKnowledgeConn, sourceId: string): number {
  const row = conn.query('SELECT MAX(revision) AS highest FROM knowledge_sources WHERE source_id=?', [sourceId])[0];
  const highest = row === undefined ? undefined : row.highest;
  return typeof highest === 'number' ? highest : Number(highest ?? 0);
}

function insertSourceRow(
  conn: PgKnowledgeConn,
  source: SourceRegistration,
  actor: string,
  sourceId: string,
  revision: number,
  locatorDigest: string,
): SourceRegistrationResult {
  conn.execute(
    `INSERT INTO knowledge_sources(
      source_id, revision, category, authority, locator, locator_digest, owner, rights, body_class, supersedes, derived_from, registered_by, registered_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      sourceId,
      revision,
      source.category,
      source.authority,
      JSON.stringify(source.locator),
      locatorDigest,
      source.owner,
      JSON.stringify(source.rights),
      source.bodyClass,
      source.supersedes === undefined ? null : source.supersedes,
      source.derivedFrom === undefined ? null : source.derivedFrom,
      actor,
      new Date().toISOString(),
    ],
  );
  return { sourceId, revision, created: true };
}

/** 未显式给出来源 ID：按 (category, authority, locator_digest) 去重，命中返回已有 source_id 且不新建行；未命中自动派生 ID。 */
function registerAutoSource(
  conn: PgKnowledgeConn,
  source: SourceRegistration,
  actor: string,
  locatorDigest: string,
): SourceRegistrationResult {
  const hit = conn.query(
    'SELECT source_id FROM knowledge_sources WHERE category=? AND authority=? AND locator_digest=? ORDER BY source_id LIMIT 1',
    [source.category, source.authority, locatorDigest],
  )[0];
  if (hit !== undefined) {
    const sourceId = String(hit.source_id);
    return { sourceId, revision: maxRevision(conn, sourceId), created: false };
  }
  const sourceId = 'src-' + digest([source.category, source.authority, source.locator]).slice(0, 24);
  return insertSourceRow(conn, source, actor, sourceId, 1, locatorDigest);
}

/** 显式给出来源 ID：省略修订且来源已存在视为重复导入（不新建行）；给修订则必须递增，旧行保留。 */
function registerPinnedSource(
  conn: PgKnowledgeConn,
  source: SourceRegistration,
  actor: string,
  locatorDigest: string,
  sourceId: string,
  revision: number | undefined,
  impact: SourceChangeImpactSink | undefined,
): SourceRegistrationResult {
  const highest = maxRevision(conn, sourceId);
  if (revision === undefined) {
    if (highest > 0) return { sourceId, revision: highest, created: false };
    return insertSourceRow(conn, source, actor, sourceId, 1, locatorDigest);
  }
  const existing = conn.query('SELECT 1 FROM knowledge_sources WHERE source_id=? AND revision=?', [sourceId, revision]);
  if (existing.length > 0) throw sourceError('SOURCE_REVISION_EXISTS', `修订已登记: ${sourceId}@${revision}`);
  if (highest > 0 && revision <= highest) throw sourceError('SOURCE_REVISION_BACKWARD', `修订号必须递增: ${revision} <= ${highest}`);
  const result = insertSourceRow(conn, source, actor, sourceId, revision, locatorDigest);
  // 首次登记不是变更事件；已有历史修订后的新修订才触发影响索引与重评。
  if (highest > 0) notifySourceChanged(impact, sourceId, actor);
  return result;
}

/** 登记来源（KNW-20/KNW-26）：与 SQLite registry.registerSource 同口径，写本连接指向的 PG 库。 */
export function registerSource(
  conn: PgKnowledgeConn,
  source: SourceRegistration,
  actor: string,
  impact?: SourceChangeImpactSink,
): SourceRegistrationResult {
  validateRegistration(source, actor);
  const locatorDigest = digest(source.locator);
  if (source.sourceId === undefined) return registerAutoSource(conn, source, actor, locatorDigest);
  return registerPinnedSource(conn, source, actor, locatorDigest, source.sourceId, source.revision, impact);
}
