/** 事件与反馈计数：recentEvents / feedbackCounts。
 *
 *  从 store.ts 的同名方法逐字搬移（store.ts:1951-1969、2027-2035），SQL 与返回口径未改：
 *  details 保持 TEXT 原字节（ADR-0007 D7），读时 JSON.parse；反馈按 kind 分组计数，
 *  未出现的 kind 补 0。
 */
import type { FeedbackKind } from '../../feedback.js';
import type { PgKnowledgeConn } from './connection.js';

export function recentEvents(
  conn: PgKnowledgeConn,
  id: string,
  offset: number,
  limit: number,
  namespace?: { orgId: string; region: string },
): Array<{ sequence: number; id: string; revision: number; operation: string; details: unknown; createdAt: string }> {
  const rows = namespace
    ? conn.query('SELECT * FROM knowledge_events WHERE id=? AND org_id=? AND region=? ORDER BY sequence DESC LIMIT ? OFFSET ?', [id, namespace.orgId, namespace.region, limit, offset])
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

export function feedbackCounts(conn: PgKnowledgeConn, knowledgeId: string, revision: number): Record<FeedbackKind, number> {
  const counts: Record<FeedbackKind, number> = { RETRIEVED: 0, USED: 0, VALIDATED: 0, CORRECTED: 0 };
  for (const row of conn.query('SELECT kind, COUNT(*) AS total FROM knowledge_feedback WHERE knowledge_id=? AND revision=? GROUP BY kind', [
    knowledgeId, revision,
  ])) {
    const kind = String(row.kind) as FeedbackKind;
    if (kind in counts) counts[kind] = Number(row.total);
  }
  return counts;
}
