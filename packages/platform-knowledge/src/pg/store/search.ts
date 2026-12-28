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

export const TAG_FACETS = ['scenarios', 'edc', 'topics'] as const;
export type TagFacet = (typeof TAG_FACETS)[number];

export function decode(row: PgRow): KnowledgeRecord {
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

/** KG5 r1 AC3 检索隔离：state='CANDIDATE' 且同租户同修订 hold(held=true) 的行不可见于检索。
 *  - 只挡 CANDIDATE：现有 ACTIVE 与历史/终态即使残留 hold 行也照常可见（ACTIVE 不可改口径）；
 *  - hold 行按行租户精确钉住（COALESCE 归一，与 K-14 / inventory 同口径），他租户或另一
 *    region 的 hold 既不串入也不误伤本租户行；
 *  - holds 表缺失时查询原样抛错（fail-closed，与 inventory 口径一致：不可用 ≠ 未隔离）。 */
/** 租户可见性 SQL：租户精确匹配 + 受控种子（importSeeds 登记且 tenantless 的 plug-in 记录）全租户可见。
 *  M1-01：受控种子与未知归属旧行分开——未登记的 NULL 旧行仍按 K-14 隐藏。 */
function tenantVisibility(alias: string, hasOrg: boolean, hasRegion: boolean): string {
  const parts: string[] = [];
  if (hasOrg) parts.push(`COALESCE(${alias}.org_id,'')=?`);
  if (hasRegion) parts.push(`COALESCE(${alias}.region,'')=?`);
  if (parts.length === 0) return '';
  const seed = ` OR (${alias}.scope='plugin' AND ${alias}.org_id IS NULL AND ${alias}.region IS NULL`
    + ` AND EXISTS (SELECT 1 FROM knowledge_seed_states s WHERE s.plugin_id=${alias}.plugin_id AND s.knowledge_id=${alias}.id))`;
  return ` AND ((${parts.join(' AND ')})${seed})`;
}

/** 方案 D 正文谓词：单字走 chars、双字走 bigrams、三字+ 走 ILIKE（trigram 索引）。 */
export function bodyPredicate(column: string, term: string): { sql: string; args: string[] } {
  if ([...term].length === 1) return { sql: `${column}_chars @> ARRAY[?]::text[]`, args: [term] };
  if ([...term].length === 2) return { sql: `${column}_bigrams @> ARRAY[?]::text[]`, args: [term] };
  return { sql: `${column} ILIKE ? ESCAPE '\\'`, args: [`%${escapeLike(term)}%`] };
}

/** 匹配串解析：服务层传 `"词1" "词2"`（FTS 语法），取引号内词；无引号时按空白切分。 */
export function searchTerms(match: string): string[] {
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

/** 作用域可见记录：shared / 本插件 plugin / 本插件本项目的 project。
 *  K-14：带租户上下文时精确匹配（COALESCE 与 get() 同口径），NULL/'' 旧行不再对所有租户可见。 */
export function scoped(
  conn: PgKnowledgeConn,
  pluginId: string,
  projectId?: string,
  tenant?: { orgId?: string; region?: string },
): KnowledgeRecord[] {
  const orgClause = tenantVisibility('r', tenant?.orgId !== undefined, tenant?.region !== undefined);
  const args: unknown[] = [pluginId, pluginId, projectId ?? ''];
  if (tenant?.orgId !== undefined) args.push(tenant.orgId);
  if (tenant?.region !== undefined) args.push(tenant.region);
  return conn
    .query(
      `SELECT r.* FROM knowledge_revisions r WHERE (r.scope='shared' OR
      (r.plugin_id=? AND r.scope='plugin') OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))
      ${orgClause} ORDER BY r.id,r.revision DESC`,
      args,
    )
    .map(decode);
}

/** 全文检索分页：方案 D 谓词 + 状态/作用域/租户/标签过滤，每 id 取最新命中修订，
 *  排序（作用域级别 → 正文长度 → id）与 refs 全量在 SQL 内完成，正文只解码当前页。
 *  租户隔离：唯一索引 kr_namespace(org_id,region,id,revision) 允许两租户同 id+revision，
 *  终表 JOIN 按 matched 行的 (org_id,region) 身份钉住（IS NOT DISTINCT FROM，NULL 遗留行同语义），
 *  正文批量查询与正文 Map 键同样含租户，他租户同键行既不混入 refs 也不覆盖当前租户正文。 */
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
  probes?: ReadonlyArray<{ id: string; revision: number }>,
): { items: KnowledgeRecord[]; total: number; refs: Array<{ id: string; revision: number; digest: string; state: string }>; rankData?: FtsRankData } {
  const terms = searchTerms(match);
  const stateList = [...new Set(states)];
  // EL12LIVE2B2R(CR02)：探针校验前移——空 terms/空状态早返同样不漏 KNOWLEDGE_PROBE_DUP_ID 校验。
  const probeList = probes !== undefined && probes.length > 0 ? [...probes] : [];
  if (probeList.length > 0) {
    const seenProbeIds = new Set<string>();
    for (const probe of probeList) {
      if (seenProbeIds.has(probe.id)) throw new Error('KNOWLEDGE_PROBE_DUP_ID');
      seenProbeIds.add(probe.id);
    }
  }
  // CR02：空匹配/空状态时探针在场仍返回 rankData（全 null 名次+空邻窗）；未传探针行为不变。
  if (terms.length === 0 || stateList.length === 0)
    return {
      items: [],
      total: 0,
      refs: [],
      ...(probeList.length > 0
        ? { rankData: { probeRanks: probeList.map((probe) => ({ id: probe.id, revision: probe.revision, rank: null })), windowRefs: [] } }
        : {}),
    };
  const args: unknown[] = [];
  const predicates = terms.map((term) => {
    const predicate = bodyPredicate('r.body', term);
    args.push(...predicate.args);
    return `(${predicate.sql})`;
  });
  args.push(...stateList, pluginId, pluginId, projectId ?? '');
  // K-14 统一口径：有租户上下文精确匹配（NULL 旧行不可见）；'' 上下文经 COALESCE 匹配 ''/NULL 旧行。
  const tenantClause = tenantVisibility('r', tenant?.orgId !== undefined, tenant?.region !== undefined);
  if (tenant?.orgId !== undefined) args.push(tenant.orgId);
  if (tenant?.region !== undefined) args.push(tenant.region);
  const statePlaceholders = stateList.map(() => '?').join(',');
  const facetClauses: string[] = [];
  for (const facet of TAG_FACETS) {
    const values = facets[facet];
    if (!values?.length) continue;
    const inList = values.map(() => '?').join(',');
    // 无该面标签（字段为空数组）的记录按 v1 语义直接通过过滤。
    // K-18：facet 子查询按行租户钉住标签行（标签写入侧把缺省租户归一为 'default'），
    // 他租户同 id+revision 的标签不再参与过滤，也不得借标签过滤放行他租户行。
    facetClauses.push(
      `AND (NOT EXISTS(SELECT 1 FROM knowledge_tags t WHERE t.id=r.id AND t.revision=r.revision AND t.facet='${facet}' AND t.org_id=COALESCE(r.org_id,'default') AND t.region=COALESCE(r.region,'default'))
        OR EXISTS(SELECT 1 FROM knowledge_tags t WHERE t.id=r.id AND t.revision=r.revision AND t.facet='${facet}' AND t.org_id=COALESCE(r.org_id,'default') AND t.region=COALESCE(r.region,'default') AND t.value IN (${inList})))`,
    );
    args.push(...values);
  }
  const refRows = conn.query(
    `WITH matched AS (
      SELECT r.id AS id, r.revision AS revision, r.org_id AS org_id, r.region AS region
      FROM knowledge_revisions r
      WHERE ${predicates.join(' AND ')} AND r.state IN (${statePlaceholders}) AND (
        r.scope='shared' OR (r.plugin_id=? AND r.scope='plugin')
        OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))${tenantClause}
      ${facetClauses.join('\n')}
    ),
    newest AS (SELECT id, MAX(revision) AS revision FROM matched GROUP BY id)
    SELECT r.id AS id, r.revision AS revision, r.digest AS digest, r.state AS state, r.org_id AS org_id, r.region AS region
    FROM matched x JOIN newest n ON x.id=n.id AND x.revision=n.revision
    JOIN knowledge_revisions r ON r.id=x.id AND r.revision=n.revision
      AND r.org_id IS NOT DISTINCT FROM x.org_id AND r.region IS NOT DISTINCT FROM x.region
    ORDER BY CASE r.scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, char_length(r.body), r.id`,
    args,
  );
  const refs = refRows.map((row) => ({
    id: String(row.id),
    revision: Number(row.revision),
    digest: String(row.digest),
    state: String(row.state),
    tenant: `${row.org_id ?? ''}\u0000${row.region ?? ''}\u0000`,
  }));
  const page = refs.slice(offset, offset + limit);
  let items: KnowledgeRecord[] = [];
  if (page.length > 0) {
    // 当前页正文一次批量取回，避免逐条往返（NFR-01）；正文查询带租户条件，Map 键含行租户
    // （org/region），同 (id,revision) 的他租户行不会被命中、也不会覆盖当前租户或 NULL 遗留行的正文。
    const placeholders = page.map(() => '(?,?)').join(',');
    const bodyArgs: unknown[] = page.flatMap((ref) => [ref.id, ref.revision]);
    const bodyTenantClause = tenantVisibility('kr', tenant?.orgId !== undefined, tenant?.region !== undefined);
    if (tenant?.orgId !== undefined) bodyArgs.push(tenant.orgId);
    if (tenant?.region !== undefined) bodyArgs.push(tenant.region);
    const bodyRows = conn.query(
      `SELECT * FROM knowledge_revisions kr WHERE (kr.id, kr.revision) IN (${placeholders})${bodyTenantClause}`,
      bodyArgs,
    );
    const byRef = new Map(
      bodyRows.map((row) => [`${row.org_id ?? ''}\u0000${row.region ?? ''}\u0000${String(row.id)}:${Number(row.revision)}`, decode(row)]),
    );
    items = page
      .map((ref) => byRef.get(`${ref.tenant}${ref.id}:${ref.revision}`))
      .filter((record): record is KnowledgeRecord => record !== undefined);
  }
  // EL12LIVE2B2：探针批查（旧回落同法）——refs 已是 newest-per-id 全序（内存数组），绝对名次即下标；
  // K=probes.length，邻窗 [max(0,offset-K), min(total,offset+limit)) 兼容超尾；不跨版借分，重复 id 拒绝。
  // 注意：本口 rank 基于词面 refs 全序，不含实时失效闸；闸后名次由消费方按同法在闸后重排。
  let rankData: FtsRankData | undefined;
  if (probeList.length > 0) {
    const rankByKey = new Map<string, number>();
    refs.forEach((ref, index) => rankByKey.set(`${ref.id}\u0000${ref.revision}`, index));
    const start = Math.max(0, offset - probeList.length);
    rankData = {
      probeRanks: probeList.map((probe) => ({
        id: probe.id,
        revision: probe.revision,
        rank: rankByKey.get(`${probe.id}\u0000${probe.revision}`) ?? null,
      })),
      windowRefs: refs
        .slice(start, Math.min(refs.length, offset + limit))
        .map(({ id, revision, digest, state }) => ({ id, revision, digest, state })),
    };
  }
  return {
    items,
    total: refs.length,
    refs: refs.map(({ id, revision, digest, state }) => ({ id, revision, digest, state })),
    ...(rankData !== undefined ? { rankData } : {}),
  };
}

/** EL12LIVE2B2：探针名次批查出参（fusion-page B1 的 rank 数据口，旧口缺省不产出）。 */
export interface FtsRankData {
  probeRanks: Array<{ id: string; revision: number; rank: number | null }>;
  windowRefs: Array<{ id: string; revision: number; digest: string; state: string }>;
}

/** ===== 混合检索：向量候选 → 可见记录（KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1）=====
 *  按 (id,revision,org,region) 精确钉住取回知识记录，套用与 ftsPage 完全相同的
 *  作用域（shared/本插件/本项目）+ 状态 + 租户谓词——向量召回绝不绕过可见性过滤（K-01/K-14）。
 *  返回保持入参顺序（调用方按相似度排序），不可见/越租户的候选被剔除（如实缩减，不补位猜测）。 */
export function recordsForEmbeddingRefs(
  conn: PgKnowledgeConn,
  refs: ReadonlyArray<{ knowledgeId: string; revision: number; orgId: string; region: string }>,
  options: { states: readonly State[]; pluginId: string; projectId?: string; orgId?: string; region?: string },
): KnowledgeRecord[] {
  const stateList = [...new Set(options.states)];
  if (refs.length === 0 || stateList.length === 0) return [];
  const args: unknown[] = [];
  const tupleClauses = refs.map((ref) => {
    args.push(ref.knowledgeId, ref.revision, ref.orgId, ref.region);
    return '(r.id=? AND r.revision=? AND r.org_id IS NOT DISTINCT FROM ? AND r.region IS NOT DISTINCT FROM ?)';
  });
  args.push(...stateList, options.pluginId, options.pluginId, options.projectId ?? '');
  if (options.orgId !== undefined) args.push(options.orgId);
  if (options.region !== undefined) args.push(options.region);
  // K-14 统一口径：与 ftsPage/scoped 同谓词（含受控种子全局可见），向量召回不引入更宽的租户可见性。
  const tenantClause = tenantVisibility('r', options.orgId !== undefined, options.region !== undefined);
  const statePlaceholders = stateList.map(() => '?').join(',');
  const rows = conn.query(
    `SELECT r.* FROM knowledge_revisions r WHERE (${tupleClauses.join(' OR ')})
     AND r.state IN (${statePlaceholders}) AND (r.scope='shared' OR (r.plugin_id=? AND r.scope='plugin')
     OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))${tenantClause}`,
    args,
  );
  const byKey = new Map<string, KnowledgeRecord>();
  for (const row of rows) {
    const record = decode(row);
    byKey.set(`${record.knowledgeId}@${record.revision}`, record);
  }
  // 只按入参顺序保留可见记录；向量候选若被可见性谓词剔除即如实缺席。
  return refs
    .map((ref) => byKey.get(`${ref.knowledgeId}@${ref.revision}`))
    .filter((record): record is KnowledgeRecord => record !== undefined);
}
