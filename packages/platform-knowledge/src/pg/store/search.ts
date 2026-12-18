/** 检索域：ftsEnabled / chunksFtsEnabled / profileForRetrieval / scoped / ftsPage。
 *
 *  PG 无 FTS5 虚拟表；中文检索走方案 D（pg/search-indexes.sql）：单字 `body_chars @>`、
 *  双字 `body_bigrams @>`、三字+ `body ILIKE`（trigram 索引），排序按 `char_length(body)`
 *  长度优先（不用 similarity / 出现次数）。修订行的 bigram/chars 列由写入侧维护，本文件只读。
 */
import type { KnowledgeRecord, State } from '../../schema.js';
import { digest, identifier, normalizeDraft } from '../../schema.js';
import { parseProjectProfile } from '../../profile/project-profile.js';
import type { RetrievalProfile } from '../../profile/confirm.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

const TAG_FACETS = ['scenarios', 'edc', 'topics'] as const;
type TagFacet = (typeof TAG_FACETS)[number];

function decode(row: PgRow): KnowledgeRecord {
  const body = normalizeDraft(JSON.parse(String(row.body)));
  if (
    digest(body) !== row.digest ||
    body.knowledgeId !== row.id ||
    body.scope !== row.scope ||
    (body.pluginId ?? null) !== row.plugin_id ||
    (body.projectId ?? null) !== row.project_id ||
    (body.orgId ?? null) !== (row.org_id ?? null) ||
    (body.region ?? null) !== (row.region ?? null)
  )
    throw new Error('KNOWLEDGE_RECORD_CHANGED');
  return {
    ...body,
    revision: Number(row.revision),
    contentDigest: String(row.digest),
    state: String(row.state) as State,
    createdAt: String(row.created_at),
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** 方案 D 正文谓词：单字走 chars、双字走 bigrams、三字+ 走 ILIKE（trigram 索引）。 */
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

/** PG 无 FTS5 运行时探测：方案 D 索引层随 schema 下发，搜索能力恒可用（conn 仅对齐分批签名）。 */
export function ftsEnabled(_conn: PgKnowledgeConn): boolean {
  return true;
}

/** 文档语料检索同样走方案 D，无独立 FTS 开关：恒可用。 */
export function chunksFtsEnabled(_conn: PgKnowledgeConn): boolean {
  return true;
}

/** 检索用档案（PRJ-07）：最新 confirmed 修订优先，无 confirmed 用最新修订并如实记 draft。 */
export function profileForRetrieval(conn: PgKnowledgeConn, projectId: string, asOf?: string): RetrievalProfile | undefined {
  identifier(projectId);
  // 旧绑定没有档案摘要。按签发时间还原已存在的修订及当时的确认状态，避免重启后漂移。
  if (asOf !== undefined) {
    if (!Number.isFinite(Date.parse(asOf))) throw new Error('KNOWLEDGE_BIND_STALE');
    const historical = conn.query(`SELECT p.revision, p.document,
      MAX(p.revision) OVER () AS latest,
      EXISTS(SELECT 1 FROM profile_audit a WHERE a.project_id=p.project_id AND a.revision=p.revision
        AND a.action='confirm' AND a.created_at<=?) AS confirmed
      FROM project_profiles p WHERE p.project_id=? AND p.created_at<=?
      ORDER BY confirmed DESC, p.revision DESC LIMIT 1`, [asOf, projectId, asOf])[0];
    if (!historical) return undefined;
    return {
      profile: parseProjectProfile(JSON.parse(String(historical.document))),
      revision: Number(historical.revision),
      status: historical.confirmed === true ? 'confirmed' : 'draft',
      ...(Number(historical.latest) > Number(historical.revision) ? { pendingRevision: Number(historical.latest) } : {}),
    };
  }
  const maxRow = conn.query('SELECT COALESCE(MAX(revision),0) AS max_revision FROM project_profiles WHERE project_id=?', [projectId])[0];
  const latest = maxRow ? Number(maxRow.max_revision) : 0;
  if (latest === 0) return undefined;
  const confirmedRow = conn.query(
    "SELECT revision FROM project_profiles WHERE project_id=? AND status='confirmed' ORDER BY revision DESC LIMIT 1",
    [projectId],
  )[0];
  const confirmedRevision = confirmedRow ? Number(confirmedRow.revision) : 0;
  const chosenRevision = confirmedRevision > 0 ? confirmedRevision : latest;
  const row = conn.query('SELECT document,status FROM project_profiles WHERE project_id=? AND revision=?', [
    projectId,
    chosenRevision,
  ])[0];
  if (!row)
    throw Object.assign(new Error(`档案修订不存在: ${projectId}@${chosenRevision}`), { code: 'PROFILE_REVISION_NOT_FOUND' });
  let document: unknown;
  try {
    document = JSON.parse(String(row.document));
  } catch {
    throw Object.assign(new Error(`档案修订 ${projectId}@${chosenRevision} 文档不可解析`), { code: 'PROFILE_DOCUMENT_CORRUPT' });
  }
  return {
    profile: parseProjectProfile(document),
    revision: chosenRevision,
    status: row.status === 'confirmed' ? 'confirmed' : 'draft',
    ...(chosenRevision < latest ? { pendingRevision: latest } : {}),
  };
}

/** 作用域可见记录：shared / 本插件 plugin / 本插件本项目的 project；租户 NULL 旧行仅在未提供过滤值时可见。 */
export function scoped(
  conn: PgKnowledgeConn,
  pluginId: string,
  projectId?: string,
  tenant?: { orgId?: string; region?: string },
): KnowledgeRecord[] {
  const orgClause = tenant?.orgId !== undefined ? 'AND (r.org_id=? OR r.org_id IS NULL)' : '';
  const regionClause = tenant?.region !== undefined ? 'AND (r.region=? OR r.region IS NULL)' : '';
  const args: unknown[] = [pluginId, pluginId, projectId ?? ''];
  if (tenant?.orgId !== undefined) args.push(tenant.orgId);
  if (tenant?.region !== undefined) args.push(tenant.region);
  return conn
    .query(
      `SELECT r.* FROM knowledge_revisions r WHERE (r.scope='shared' OR
      (r.plugin_id=? AND r.scope='plugin') OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))
      ${orgClause} ${regionClause} ORDER BY r.id,r.revision DESC`,
      args,
    )
    .map(decode);
}

/** 全文检索分页：方案 D 谓词 + 状态/作用域/租户/标签过滤，每 id 取最新命中修订，
 *  排序（作用域级别 → 正文长度 → id）与 refs 全量在 SQL 内完成，正文只解码当前页。 */
export function ftsPage(
  conn: PgKnowledgeConn,
  match: string,
  states: readonly State[],
  pluginId: string,
  projectId: string | undefined,
  facets: Partial<Record<TagFacet, string[]>>,
  offset: number,
  limit: number,
  tenant?: { orgId?: string; region?: string },
): { items: KnowledgeRecord[]; total: number; refs: Array<{ id: string; revision: number; digest: string; state: string }> } {
  const terms = searchTerms(match);
  const stateList = [...new Set(states)];
  if (terms.length === 0 || stateList.length === 0) return { items: [], total: 0, refs: [] };
  const args: unknown[] = [];
  const predicates = terms.map((term) => {
    const predicate = bodyPredicate('r.body', term);
    args.push(...predicate.args);
    return `(${predicate.sql})`;
  });
  args.push(...stateList, pluginId, pluginId, projectId ?? '');
  const tenantClause =
    (tenant?.orgId !== undefined ? ' AND (r.org_id=? OR r.org_id IS NULL)' : '') +
    (tenant?.region !== undefined ? ' AND (r.region=? OR r.region IS NULL)' : '');
  if (tenant?.orgId !== undefined) args.push(tenant.orgId);
  if (tenant?.region !== undefined) args.push(tenant.region);
  const statePlaceholders = stateList.map(() => '?').join(',');
  const facetClauses: string[] = [];
  for (const facet of TAG_FACETS) {
    const values = facets[facet];
    if (!values?.length) continue;
    const inList = values.map(() => '?').join(',');
    // 无该面标签（字段为空数组）的记录按 v1 语义直接通过过滤。
    facetClauses.push(
      `AND (NOT EXISTS(SELECT 1 FROM knowledge_tags t WHERE t.id=r.id AND t.revision=r.revision AND t.facet='${facet}')
        OR EXISTS(SELECT 1 FROM knowledge_tags t WHERE t.id=r.id AND t.revision=r.revision AND t.facet='${facet}' AND t.value IN (${inList})))`,
    );
    args.push(...values);
  }
  const refRows = conn.query(
    `WITH matched AS (
      SELECT r.id AS id, r.revision AS revision
      FROM knowledge_revisions r
      WHERE ${predicates.join(' AND ')} AND r.state IN (${statePlaceholders}) AND (
        r.scope='shared' OR (r.plugin_id=? AND r.scope='plugin')
        OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))${tenantClause}
      ${facetClauses.join('\n')}
    ),
    newest AS (SELECT id, MAX(revision) AS revision FROM matched GROUP BY id)
    SELECT r.id AS id, r.revision AS revision, r.digest AS digest, r.state AS state
    FROM matched x JOIN newest n ON x.id=n.id AND x.revision=n.revision
    JOIN knowledge_revisions r ON r.id=x.id AND r.revision=n.revision
    ORDER BY CASE r.scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, char_length(r.body), r.id`,
    args,
  );
  const refs = refRows.map((row) => ({
    id: String(row.id),
    revision: Number(row.revision),
    digest: String(row.digest),
    state: String(row.state),
  }));
  const page = refs.slice(offset, offset + limit);
  let items: KnowledgeRecord[] = [];
  if (page.length > 0) {
    // 当前页正文一次批量取回，避免逐条往返（NFR-01）；按 id:revision 建 Map 后按 refs 原顺序组装。
    const placeholders = page.map(() => '(?,?)').join(',');
    const bodyArgs = page.flatMap((ref) => [ref.id, ref.revision]);
    const bodyRows = conn.query(`SELECT * FROM knowledge_revisions WHERE (id, revision) IN (${placeholders})`, bodyArgs);
    const byRef = new Map(bodyRows.map((row) => [`${String(row.id)}:${Number(row.revision)}`, decode(row)]));
    items = page
      .map((ref) => byRef.get(`${ref.id}:${ref.revision}`))
      .filter((record): record is KnowledgeRecord => record !== undefined);
  }
  return { items, total: refs.length, refs };
}
