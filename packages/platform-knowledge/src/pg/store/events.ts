/** 事件与反馈计数：recentEvents / feedbackCounts。
 *
 *  从 store.ts 的同名方法逐字搬移（store.ts:1951-1969、2027-2035），SQL 与返回口径未改：
 *  details 保持 TEXT 原字节（ADR-0007 D7），读时 JSON.parse；反馈按 kind 分组计数，
 *  未出现的 kind 补 0。
 */
import type { FeedbackKind } from '../../feedback.js';
import type { PgKnowledgeConn } from './connection.js';
import { feedbackTenantKey, normalizeNamespace } from './tenant.js';

export function recentEvents(
  conn: PgKnowledgeConn,
  id: string,
  offset: number,
  limit: number,
  namespace?: { orgId: string; region: string },
): Array<{ sequence: number; id: string; revision: number; operation: string; details: unknown; createdAt: string }> {
  // K-13：读取侧与写入侧共用 normalizeTenantKey——调用方传 ''（context.orgId ?? '' 旧口径）与
  // 写入侧 'default' 落库口径此前永不命中；现在两侧都归一到同一键空间。
  const tenant = namespace ? normalizeNamespace(namespace) : undefined;
  const rows = tenant
    ? conn.query('SELECT * FROM knowledge_events WHERE id=? AND org_id=? AND region=? ORDER BY sequence DESC LIMIT ? OFFSET ?', [id, tenant.orgId, tenant.region, limit, offset])
    : conn.query('SELECT * FROM knowledge_events WHERE id=? ORDER BY sequence DESC LIMIT ? OFFSET ?', [id, limit, offset]);
  return rows.map((row) => ({
    sequence: Number(row.sequence),
    id: String(row.id),
    revision: Number(row.revision),
    operation: String(row.operation),
    details: JSON.parse(String(row.details)),
    createdAt: String(row.created_at),
  }));
}

/** K-21：反馈计数带租户命名空间（knowledge_feedback.org_id/region 是 '' 口径的上下文键）。
 *  CR-02（CODE-REVIEW-20261221）：入参强制经 feedbackTenantKey 归一到反馈表行键空间——
 *  调用方传 ''（旧口径）或归一键 'default' 命中同一批行；未提供 namespace 时保持旧全局口径。 */
export function feedbackCounts(
  conn: PgKnowledgeConn,
  knowledgeId: string,
  revision: number,
  namespace?: { orgId: string; region: string },
): Record<FeedbackKind, number> {
  const counts: Record<FeedbackKind, number> = { RETRIEVED: 0, USED: 0, VALIDATED: 0, CORRECTED: 0 };
  const tenant = namespace ? feedbackTenantKey(namespace) : undefined;
  const tenantClause = tenant ? ' AND org_id=? AND region=?' : '';
  const args = tenant ? [knowledgeId, revision, tenant.orgId, tenant.region] : [knowledgeId, revision];
  for (const row of conn.query(`SELECT kind, COUNT(*) AS total FROM knowledge_feedback WHERE knowledge_id=? AND revision=?${tenantClause} GROUP BY kind`, args)) {
    const kind = String(row.kind) as FeedbackKind;
    if (kind in counts) counts[kind] = Number(row.total);
  }
  return counts;
}
