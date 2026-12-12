/** 事件投影台账域（R5）：projection / projectionsFor / recordProjection / claimProjection /
 *  projectionMetrics。
 *
 *  从 store.ts 的同名方法搬移（store.ts:2234-2295），逻辑与 SQL 未改语义：列名、ORDER BY、
 *  指标口径一致；PG 侧差异只有 COUNT/SUM 返回字符串（Number 归一）。detail/created_at/
 *  claimed_at 保持 TEXT 原字节，读时 JSON.parse（ADR-0007 D7）。
 */
import { canonical } from '../../schema.js';
import type { ProjectionOutcome, ProjectionRecord } from '../../store.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

function decodeProjection(row: PgRow): ProjectionRecord {
  return {
    projectionKey: String(row.projection_key),
    pluginId: String(row.plugin_id),
    eventId: String(row.event_id),
    contributor: String(row.contributor),
    projectionVersion: String(row.projection_version),
    outcome: String(row.outcome) as ProjectionOutcome,
    ...(row.knowledge_id === null ? {} : { knowledgeId: String(row.knowledge_id) }),
    detail: JSON.parse(String(row.detail)),
    createdAt: String(row.created_at),
    ...(row.claimed_at !== null && row.claimed_at !== undefined ? { claimedAt: String(row.claimed_at) } : {}),
    ...(row.claimant !== null && row.claimant !== undefined ? { claimant: String(row.claimant) } : {}),
  };
}

/** 按 projection_key 读一条投影台账。入参 key 为主键；命中返回解码后的 ProjectionRecord，
 *  未命中返回 undefined。只读，无副作用。 */
export function projection(conn: PgKnowledgeConn, key: string): ProjectionRecord | undefined {
  const row = conn.query('SELECT * FROM knowledge_projections WHERE projection_key=?', [key])[0];
  return row ? decodeProjection(row) : undefined;
}

/** 按插件的投影台账（M2-02 智能体侧读取）。入参 pluginId 过滤插件，limit 为条数上限，
 *  outcome 可选结局过滤；返回按 created_at DESC, projection_key DESC 排序的列表。只读。 */
export function projectionsFor(conn: PgKnowledgeConn, pluginId: string, limit: number, outcome?: ProjectionOutcome): ProjectionRecord[] {
  const rows = outcome
    ? conn.query(
        'SELECT * FROM knowledge_projections WHERE plugin_id=? AND outcome=? ORDER BY created_at DESC, projection_key DESC LIMIT ?',
        [pluginId, outcome, limit],
      )
    : conn.query(
        'SELECT * FROM knowledge_projections WHERE plugin_id=? ORDER BY created_at DESC, projection_key DESC LIMIT ?',
        [pluginId, limit],
      );
  return rows.map(decodeProjection);
}

/** 写入一条投影台账，无返回值。只追加不改写：detail 用 canonical 序列化后存 TEXT；
 *  重复 (plugin,event,contributor,projection_version) 由唯一索引 kp_event 拒绝并抛错（非幂等）。 */
export function recordProjection(conn: PgKnowledgeConn, value: ProjectionRecord): void {
  conn.execute(
    'INSERT INTO knowledge_projections(projection_key,plugin_id,event_id,contributor,projection_version,outcome,knowledge_id,detail,created_at,claimed_at,claimant) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    [
      value.projectionKey,
      value.pluginId,
      value.eventId,
      value.contributor,
      value.projectionVersion,
      value.outcome,
      value.knowledgeId ?? null,
      canonical(value.detail),
      value.createdAt,
      value.claimedAt ?? null,
      value.claimant ?? null,
    ],
  );
}

/** R5：认领一条待分析投影。入参 projectionKey 主键、claimant 认领主体、claimedAt 认领时间；
 *  返回 true=已认领（本次成功或此前已被认领），false=该行不存在。
 *  幂等/并发：认领判定收敛到单条 CAS UPDATE（WHERE claimant IS NULL），并发认领只有一个写者
 *  生效；重复认领返回 true 但保留原 claimant/claimed_at，不覆盖。 */
export function claimProjection(conn: PgKnowledgeConn, projectionKey: string, claimant: string, claimedAt: string): boolean {
  const won = conn.query(
    'UPDATE knowledge_projections SET claimant=?,claimed_at=? WHERE projection_key=? AND claimant IS NULL RETURNING projection_key',
    [claimant, claimedAt, projectionKey],
  );
  if (won.length === 1) return true;
  return conn.query('SELECT 1 AS present FROM knowledge_projections WHERE projection_key=?', [projectionKey]).length === 1;
}

/** R5 指标：按 pluginId 聚合投影台账。返回投递/待分析（PENDING_ANALYSIS 且未认领）/
 *  已认领/候选产出/明确不产出的计数；COUNT/SUM 的字符串结果经 Number 归一，无行时全 0。只读。 */
export function projectionMetrics(
  conn: PgKnowledgeConn,
  pluginId: string,
): { delivered: number; pendingAnalysis: number; claimed: number; candidate: number; noReusable: number } {
  const row = conn.query(
    `SELECT
       COUNT(*) AS delivered,
       SUM(CASE WHEN outcome='PENDING_ANALYSIS' AND claimant IS NULL THEN 1 ELSE 0 END) AS pending_analysis,
       SUM(CASE WHEN claimant IS NOT NULL THEN 1 ELSE 0 END) AS claimed,
       SUM(CASE WHEN outcome='CANDIDATE' THEN 1 ELSE 0 END) AS candidate,
       SUM(CASE WHEN outcome='NO_REUSABLE_CONCLUSION' THEN 1 ELSE 0 END) AS no_reusable
     FROM knowledge_projections WHERE plugin_id=?`,
    [pluginId],
  )[0];
  return {
    delivered: Number(row?.delivered ?? 0),
    pendingAnalysis: Number(row?.pending_analysis ?? 0),
    claimed: Number(row?.claimed ?? 0),
    candidate: Number(row?.candidate ?? 0),
    noReusable: Number(row?.no_reusable ?? 0),
  };
}
