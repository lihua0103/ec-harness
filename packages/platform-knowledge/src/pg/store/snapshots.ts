/** 快照域：optionalSnapshot / snapshot。
 *
 *  从 store.ts 的同名方法搬移（store.ts:2215-2232），SQL 未改语义；PG 侧差异：
 *  body 仍是 TEXT 原字节（ADR-0007 D7），读取时在 JS 里 JSON.parse，不转 jsonb。
 *  写入由 core-crud.ts 的 saveSnapshot 负责（同表 knowledge_snapshots）。
 */
import type { PgKnowledgeConn } from './connection.js';

/** 可选读取：无快照返回 undefined，与存储/JSON 解析失败区分（解析失败照常抛错）。 */
export function optionalSnapshot(conn: PgKnowledgeConn, id: string): unknown | undefined {
  const row = conn.query('SELECT body FROM knowledge_snapshots WHERE id=?', [id])[0];
  return row ? JSON.parse(String(row.body)) : undefined;
}

/** 必读：无快照抛 KNOWLEDGE_SNAPSHOT_NOT_FOUND。 */
export function snapshot(conn: PgKnowledgeConn, id: string): unknown {
  const row = conn.query('SELECT body FROM knowledge_snapshots WHERE id=?', [id])[0];
  if (!row) throw new Error('KNOWLEDGE_SNAPSHOT_NOT_FOUND');
  return JSON.parse(String(row.body));
}
