/** EL12LIVE2A（§9）：实时召回专用 live 分页端口（PG 下推）。
 *
 *  与历史 ftsPage 分开，历史口合同/行为不变；本口只供 service 实时召回消费。
 *  - 精确同域（缺省空串 '' 归一，非通配）：修订行 COALESCE(org_id,'')=?' 与 COALESCE(region,'')=?；
 *    撤回台账与 releaseWithdrawal 同口径精确等值 org_id=?/region=?（不做通配/不跨租户）。
 *  - 判定顺序与实时失效闸同语义：先按旧 ftsPage 的匹配/状态/作用域/标签过滤取每 id 最新命中修订（matched/newest/hits），
 *    再逐条判失效：自身状态 REVOKED/CONFLICT/SUPERSEDED；最新修订（同域、不限状态）为 REVOKED/CONFLICT；
 *    最新为 ACTIVE 且修订更新 → SUPERSEDED；同域撤回台账命中 → WITHDRAWN；其余有效。
 *  - 同快照：有效 total、LIMIT/OFFSET 页与有界排除集在单条 SQL/单次查询内产出（超尾页仍返回有效 total）；
 *    正文只解码当前页，不逐行回查。
 *  - 排除披露只覆盖同域查询命中项且有上界（LIVE_FTS_EXCLUSION_CAP）；超出置 excludedTruncated，不静默丢。 */
import type { KnowledgeRecord, State } from '../../schema.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';
import { bodyPredicate, decode, searchTerms, TAG_FACETS, type TagFacet } from './search.js';

/** 单次实时召回可披露的同域命中失效项上界（超出不返回 ID，只置 excludedTruncated）。 */
export const LIVE_FTS_EXCLUSION_CAP = 200;
export type LiveFtsExclusionReason = 'REVOKED' | 'CONFLICT' | 'SUPERSEDED' | 'WITHDRAWN';
export interface LiveFtsExcluded {
  knowledgeId: string;
  revision: number;
  reason: LiveFtsExclusionReason;
}
export interface LiveFtsPageResult {
  items: KnowledgeRecord[];
  total: number;
  refs: Array<{ id: string; revision: number; digest: string; state: string }>;
  excluded: LiveFtsExcluded[];
  excludedTruncated: boolean;
  /** EL12LIVE2B2：仅调用方传入 probes 时返回（非融合旧口行为与形状不变）。 */
  rankData?: LiveFtsRankData;
}

/** EL12LIVE2B2：K 个已过滤向量候选对有效词面全序的精确 (id,revision) 命中名次。 */
export interface LiveFtsProbeRank {
  id: string;
  revision: number;
  /** 有效词面全序绝对名次（0 基，与 applicability/fusion-page 同基数）；不在池内（含跨版）为 null，不跨版借分。 */
  rank: number | null;
}

/** EL12LIVE2B2：批查产出——仅 K 交集绝对名次与邻窗 refs，不全量导出词面池。 */
export interface LiveFtsRankData {
  probeRanks: LiveFtsProbeRank[];
  /** 邻窗 [max(0,offset-K), min(total,offset+limit))（K=probes.length）有效词面 refs，按绝对名次升序。 */
  windowRefs: Array<{ id: string; revision: number; digest: string; state: string }>;
}

export function liveFtsPage(
  conn: PgKnowledgeConn,
  match: string,
  states: readonly State[],
  pluginId: string,
  projectId: string | undefined,
  facets: Partial<Record<TagFacet, string[]>>,
  offset: number,
  limit: number,
  tenant: { orgId: string; region: string },
  probes?: ReadonlyArray<{ id: string; revision: number }>,
): LiveFtsPageResult {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1)
    throw new Error('KNOWLEDGE_PAGE_INVALID');
  const terms = searchTerms(match);
  const stateList = [...new Set(states)];
  // EL12LIVE2B2R(CR02)：探针校验前移——空 terms/空状态早返同样不漏 KNOWLEDGE_PROBE_DUP_ID 校验。
  const probeList = probes && probes.length > 0 ? [...probes] : [];
  if (probeList.length > 0) {
    const seenProbeIds = new Set<string>();
    for (const probe of probeList) {
      if (seenProbeIds.has(probe.id)) throw new Error('KNOWLEDGE_PROBE_DUP_ID');
      seenProbeIds.add(probe.id);
    }
  }
  // CR02：空匹配/空状态时探针在场仍返回 rankData 合同形状（全 null 名次+空邻窗）；未传探针行为不变。
  if (terms.length === 0 || stateList.length === 0)
    return {
      items: [],
      total: 0,
      refs: [],
      excluded: [],
      excludedTruncated: false,
      ...(probeList.length > 0
        ? { rankData: { probeRanks: probeList.map((probe) => ({ id: probe.id, revision: probe.revision, rank: null })), windowRefs: [] } }
        : {}),
    };
  const orgId = tenant.orgId ?? '';
  const region = tenant.region ?? '';
  const args: unknown[] = [];
  const predicates = terms.map((term) => {
    const predicate = bodyPredicate('r.body', term);
    args.push(...predicate.args);
    return `(${predicate.sql})`;
  });
  args.push(...stateList, pluginId, pluginId, projectId ?? '');
  args.push(orgId, region);
  const statePlaceholders = stateList.map(() => '?').join(',');
  const facetClauses: string[] = [];
  for (const facet of TAG_FACETS) {
    const values = facets[facet];
    if (!values?.length) continue;
    const inList = values.map(() => '?').join(',');
    // 同 ftsPage：无该面标签直接通过；标签子查询按行租户钉住（K-18）。
    facetClauses.push(
      `AND (NOT EXISTS(SELECT 1 FROM knowledge_tags t WHERE t.id=r.id AND t.revision=r.revision AND t.facet='${facet}' AND t.org_id=COALESCE(r.org_id,'default') AND t.region=COALESCE(r.region,'default'))
        OR EXISTS(SELECT 1 FROM knowledge_tags t WHERE t.id=r.id AND t.revision=r.revision AND t.facet='${facet}' AND t.org_id=COALESCE(r.org_id,'default') AND t.region=COALESCE(r.region,'default') AND t.value IN (${inList})))`,
    );
    args.push(...values);
  }
  // 最新修订：同域、不限状态（同 liveRecallExclusion 的 store.get(id, undefined, tenant) 口径）。
  args.push(orgId, region);
  // 撤回台账：精确等值（同 release.releaseWithdrawal）。
  args.push(orgId, region);
  // 页 LIMIT/OFFSET 与排除上界（多取 1 条用于判断截断）。
  args.push(limit, offset, LIVE_FTS_EXCLUSION_CAP + 1);
  // EL12LIVE2B2：探针模式（同一单 SQL 快照）——ranked 对 valid 全序编号，批查仅邻窗 refs 与 K 交集
  // 绝对名次；窗口上界 min(total,offset+limit) 由 abs_rank<=offset+limit 天然夹住，超尾安全；不全量导出。
  const rankWindowStart = Math.max(0, offset - probeList.length);
  if (probeList.length > 0) {
    args.push(rankWindowStart, offset + limit);
    for (const probe of probeList) args.push(probe.id, probe.revision);
  }
  const rankCte = probeList.length > 0
    ? `,
    ranked AS (
      SELECT v.*, ROW_NUMBER() OVER (ORDER BY CASE v.scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, char_length(v.body), v.id) AS abs_rank
      FROM valid v
    )`
    : '';
  const rankTail = probeList.length > 0 ? ', NULL::bigint AS abs_rank' : '';
  const rankProbeBranches = probeList.length > 0
    ? `
    UNION ALL
    SELECT 'window' AS kind, w.id AS id, w.revision AS revision, w.digest AS digest, w.state AS state,
      NULL::text AS created_at, NULL::text AS body, NULL::text AS scope, NULL::text AS plugin_id,
      NULL::text AS project_id, NULL::text AS org_id, NULL::text AS region, NULL::text AS live_exclusion,
      NULL::bigint AS total, w.abs_rank AS abs_rank
    FROM (
      SELECT id, revision, digest, state, abs_rank FROM ranked
      WHERE abs_rank > ? AND abs_rank <= ? ORDER BY abs_rank
    ) w
    UNION ALL
    SELECT 'probe' AS kind, p.id AS id, p.revision AS revision, NULL::text AS digest,
      NULL::text AS state, NULL::text AS created_at, NULL::text AS body, NULL::text AS scope,
      NULL::text AS plugin_id, NULL::text AS project_id, NULL::text AS org_id, NULL::text AS region,
      NULL::text AS live_exclusion, NULL::bigint AS total, rk.abs_rank AS abs_rank
    FROM (VALUES ${probeList.map(() => '(?, CAST(? AS bigint))').join(',')}) AS p(id, revision)
    LEFT JOIN ranked rk ON rk.id=p.id AND rk.revision=p.revision`
    : '';
  const rows = conn.query(
    `WITH matched AS (
      SELECT r.id AS id, r.revision AS revision, r.org_id AS org_id, r.region AS region
      FROM knowledge_revisions r
      WHERE ${predicates.join(' AND ')} AND r.state IN (${statePlaceholders}) AND (
        r.scope='shared' OR (r.plugin_id=? AND r.scope='plugin')
        OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))
        AND COALESCE(r.org_id,'')=? AND COALESCE(r.region,'')=?
      ${facetClauses.join('\n')}
    ),
    newest AS (SELECT id, MAX(revision) AS revision FROM matched GROUP BY id),
    hits AS (
      SELECT r.id AS id, r.revision AS revision, r.digest AS digest, r.state AS state,
        r.created_at AS created_at, r.body AS body, r.scope AS scope, r.plugin_id AS plugin_id,
        r.project_id AS project_id, r.org_id AS org_id, r.region AS region
      FROM matched x JOIN newest n ON x.id=n.id AND x.revision=n.revision
      JOIN knowledge_revisions r ON r.id=x.id AND r.revision=n.revision
        AND r.org_id IS NOT DISTINCT FROM x.org_id AND r.region IS NOT DISTINCT FROM x.region
    ),
    latest AS (
      SELECT k.id AS id, k.revision AS revision, k.state AS state FROM (
        SELECT k2.id AS id, k2.revision AS revision, k2.state AS state,
          ROW_NUMBER() OVER (PARTITION BY k2.id ORDER BY k2.revision DESC) AS rn
        FROM knowledge_revisions k2
        WHERE COALESCE(k2.org_id,'')=? AND COALESCE(k2.region,'')=?
          AND k2.id IN (SELECT h.id FROM hits h)
      ) k WHERE k.rn=1
    ),
    classified AS (
      SELECT h.id AS id, h.revision AS revision, h.digest AS digest, h.state AS state,
        h.created_at AS created_at, h.body AS body, h.scope AS scope, h.plugin_id AS plugin_id,
        h.project_id AS project_id, h.org_id AS org_id, h.region AS region,
        CASE
          WHEN h.state IN ('REVOKED','CONFLICT','SUPERSEDED') THEN h.state
          WHEN lt.state IN ('REVOKED','CONFLICT') THEN lt.state
          WHEN lt.state='ACTIVE' AND lt.revision > h.revision THEN 'SUPERSEDED'
          WHEN EXISTS (SELECT 1 FROM knowledge_release_withdrawals w
                       WHERE w.knowledge_id=h.id AND w.revision=h.revision
                         AND w.org_id=? AND w.region=?) THEN 'WITHDRAWN'
          ELSE NULL
        END AS live_exclusion
      FROM hits h JOIN latest lt ON lt.id=h.id
    ),
    valid AS (SELECT * FROM classified WHERE live_exclusion IS NULL)${rankCte},
    page AS (
      SELECT id, revision, digest, state, created_at, body, scope, plugin_id, project_id, org_id, region
      FROM valid
      ORDER BY CASE scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, char_length(body), id
      LIMIT ? OFFSET ?
    ),
    excluded AS (
      SELECT id, revision, live_exclusion FROM classified WHERE live_exclusion IS NOT NULL
      ORDER BY CASE scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, char_length(body), id
      LIMIT ?
    )
    SELECT 'meta' AS kind, NULL::text AS id, NULL::bigint AS revision, NULL::text AS digest,
      NULL::text AS state, NULL::text AS created_at, NULL::text AS body, NULL::text AS scope,
      NULL::text AS plugin_id, NULL::text AS project_id, NULL::text AS org_id, NULL::text AS region,
      NULL::text AS live_exclusion, (SELECT COUNT(*) AS total FROM valid) AS total${rankTail}
    UNION ALL
    SELECT 'excluded' AS kind, e.id AS id, e.revision AS revision, NULL::text AS digest,
      NULL::text AS state, NULL::text AS created_at, NULL::text AS body, NULL::text AS scope,
      NULL::text AS plugin_id, NULL::text AS project_id, NULL::text AS org_id, NULL::text AS region,
      e.live_exclusion AS live_exclusion, NULL::bigint AS total${rankTail}
    FROM excluded e${rankProbeBranches}
    UNION ALL
    SELECT 'page' AS kind, p.id AS id, p.revision AS revision, p.digest AS digest,
      p.state AS state, p.created_at AS created_at, p.body AS body, p.scope AS scope,
      p.plugin_id AS plugin_id, p.project_id AS project_id, p.org_id AS org_id, p.region AS region,
      NULL::text AS live_exclusion, NULL::bigint AS total${rankTail}
    FROM page p`,
    args,
  );
  let total = 0;
  const excluded: LiveFtsExcluded[] = [];
  const items: KnowledgeRecord[] = [];
  const refs: LiveFtsPageResult['refs'] = [];
  const windowRows: Array<{ id: string; revision: number; digest: string; state: string; absRank: number }> = [];
  const probeRankByKey = new Map<string, number | null>();
  for (const row of rows) {
    const kind = String(row.kind);
    if (kind === 'meta') {
      total = Number(row.total) || 0;
    } else if (kind === 'excluded') {
      excluded.push({
        knowledgeId: String(row.id),
        revision: Number(row.revision),
        reason: String(row.live_exclusion) as LiveFtsExclusionReason,
      });
    } else if (kind === 'window') {
      windowRows.push({
        id: String(row.id),
        revision: Number(row.revision),
        digest: String(row.digest),
        state: String(row.state),
        absRank: Number(row.abs_rank),
      });
    } else if (kind === 'probe') {
      const rawRank = row.abs_rank;
      probeRankByKey.set(
        `${String(row.id)}\u0000${Number(row.revision)}`,
        rawRank === null || rawRank === undefined ? null : Number(rawRank) - 1,
      );
    } else if (kind === 'page') {
      const record = decode({
        id: row.id,
        revision: row.revision,
        digest: row.digest,
        state: row.state,
        created_at: row.created_at,
        body: row.body,
        scope: row.scope,
        plugin_id: row.plugin_id,
        project_id: row.project_id,
        org_id: row.org_id,
        region: row.region,
      } as PgRow);
      items.push(record);
      refs.push({ id: record.knowledgeId, revision: record.revision, digest: record.contentDigest, state: record.state });
    }
  }
  const excludedTruncated = excluded.length > LIVE_FTS_EXCLUSION_CAP;
  // 探针批查产出：邻窗按绝对名次升序（SQL 序不依赖，JS 再排保证确定性）；探针不在有效池（含跨版）为 null。
  const rankData: LiveFtsRankData | undefined = probeList.length > 0
    ? {
        windowRefs: windowRows
          .sort((a, b) => a.absRank - b.absRank)
          .map((w) => ({ id: w.id, revision: w.revision, digest: w.digest, state: w.state })),
        probeRanks: probeList.map((probe) => ({
          id: probe.id,
          revision: probe.revision,
          rank: probeRankByKey.get(`${probe.id}\u0000${probe.revision}`) ?? null,
        })),
      }
    : undefined;
  return {
    items,
    total,
    refs,
    excluded: excludedTruncated ? excluded.slice(0, LIVE_FTS_EXCLUSION_CAP) : excluded,
    excludedTruncated,
    ...(rankData !== undefined ? { rankData } : {}),
  };
}
