/** 学习运行时开关：flags / flagSet / flagEvents。
 *
 *  从 store.ts 的同名方法逐字搬移（store.ts:2037-2069），SQL 按 PG 方言改写：开关表
 *  knowledge_runtime_flags 以 key 为主键，写入沿用 `INSERT ... ON CONFLICT(key) DO UPDATE`；
 *  knowledge_runtime_flag_events 的 sequence 在 PG 侧不是 identity（knowledge-schema.sql:323
 *  只有 BIGINT PRIMARY KEY），由本表单列分配（与 validationOutcomeAppend 的 MAX+1 同一口径）。
 *  行不存在 = 默认 ENABLED，读路径不写默认行。
 */
import type { PgKnowledgeConn } from './connection.js';

export function flags(conn: PgKnowledgeConn, key: string): { value: string; code?: string; updatedBy: string; updatedAt: string } | undefined {
  const row = conn.query('SELECT * FROM knowledge_runtime_flags WHERE key=?', [key])[0];
  return row
    ? {
        value: String(row.value),
        ...(row.code !== null ? { code: String(row.code) } : {}),
        updatedBy: String(row.updated_by),
        updatedAt: String(row.updated_at),
      }
    : undefined;
}

/** 开关行与事件行顺序写（与 store.ts 同序：先改开关再记事件，两条独立语句）。 */
export function flagSet(conn: PgKnowledgeConn, key: string, value: 'ENABLED' | 'DISABLED', actor: string, at: string, code?: string): void {
  conn.execute(
    'INSERT INTO knowledge_runtime_flags(key,value,code,updated_by,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,code=excluded.code,updated_by=excluded.updated_by,updated_at=excluded.updated_at',
    [key, value, code ?? null, actor, at],
  );
  conn.execute(
    'INSERT INTO knowledge_runtime_flag_events(sequence,key,value,code,actor,created_at) VALUES((SELECT COALESCE(MAX(sequence),0)+1 FROM knowledge_runtime_flag_events),?,?,?,?,?)',
    [key, value, code ?? null, actor, at],
  );
}

export function flagEvents(conn: PgKnowledgeConn, key: string, limit = 50): Array<{ value: string; code?: string; actor: string; createdAt: string }> {
  return conn.query('SELECT * FROM knowledge_runtime_flag_events WHERE key=? ORDER BY sequence DESC LIMIT ?', [key, limit]).map((row) => ({
    value: String(row.value),
    ...(row.code !== null ? { code: String(row.code) } : {}),
    actor: String(row.actor),
    createdAt: String(row.created_at),
  }));
}
