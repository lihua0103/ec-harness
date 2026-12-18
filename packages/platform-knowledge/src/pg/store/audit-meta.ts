/** 元表只允许 SELECT / INSERT。旧单值保留，新值用定长十进制版本键追加，所有角色共用。
 *  事件与锚点用序号本身作版本，库外见证按写出批次编号（重设基线后文件可能变短）。
 *  不得混跑只认识单值的旧写者。备份、恢复须包含整张 knowledge_audit_meta。 */
import { assertInstanceAuditContext } from './instance-org.js';
import type { PgKnowledgeConn } from './connection.js';

type Watermark = 'audit_max_sequence' | 'audit_anchor_max_id';
type MetaKey = Watermark | 'audit_external_tail';

/** 只在现有事务内调用。单库单链，空链首写、事件、锚点和恢复均先持有同一把锁。 */
export function lockAuditChain(conn: PgKnowledgeConn): void {
  assertInstanceAuditContext(conn);
  conn.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':knowledge-audit-chain', 0))");
}

function versionKey(base: MetaKey, version: number): string {
  if (!Number.isSafeInteger(version) || version < 0) throw new Error('KNOWLEDGE_AUDIT_META_INVALID');
  return base + ':v1:' + String(version).padStart(16, '0');
}

function latest(conn: PgKnowledgeConn, base: MetaKey): { version: number; value: string } | undefined {
  const row = conn.query(
    'SELECT key,value FROM knowledge_audit_meta WHERE key>=? AND key<=? ORDER BY key DESC LIMIT 1',
    [versionKey(base, 0), base + ':v1:9999999999999999'],
  )[0];
  if (!row) return;
  const version = Number(String(row.key).slice(-16));
  if (row.key !== versionKey(base, version)) throw new Error('KNOWLEDGE_AUDIT_META_INVALID');
  return { version, value: String(row.value) };
}

export function auditHighWater(conn: PgKnowledgeConn, base: Watermark): number {
  const legacy = String(conn.query('SELECT value FROM knowledge_audit_meta WHERE key=?', [base])[0]?.value ?? '0');
  const floor = Number(legacy);
  const entry = latest(conn, base);
  if (!/^\d+$/.test(legacy) || !Number.isSafeInteger(floor) || (entry && entry.value !== String(entry.version))) {
    throw new Error('KNOWLEDGE_AUDIT_META_INVALID');
  }
  return Math.max(floor, entry?.version ?? 0);
}

export function appendHighWater(conn: PgKnowledgeConn, base: Watermark, next: number): void {
  conn.execute('INSERT INTO knowledge_audit_meta(key,value) VALUES(?,?)', [versionKey(base, next), String(next)]);
}

export function externalTailValue(conn: PgKnowledgeConn): unknown {
  return latest(conn, 'audit_external_tail')?.value
    ?? conn.query("SELECT value FROM knowledge_audit_meta WHERE key='audit_external_tail'")[0]?.value;
}

export function appendExternalTail(conn: PgKnowledgeConn, value: string): void {
  const next = (latest(conn, 'audit_external_tail')?.version ?? 0) + 1;
  conn.execute('INSERT INTO knowledge_audit_meta(key,value) VALUES(?,?)', [versionKey('audit_external_tail', next), value]);
}

/** 不用旧的启动快照代替实时校验，避免把同名非唯一索引或部分索引误认成链保护。 */
export function hasPrevHashIndex(conn: PgKnowledgeConn): boolean {
  return conn.query(
    `SELECT 1 FROM pg_catalog.pg_index i
     JOIN pg_catalog.pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0]
     WHERE i.indrelid=to_regclass('knowledge_events') AND i.indexrelid=to_regclass('knowledge_events_prev_hash')
       AND i.indisunique AND i.indisvalid AND i.indnkeyatts=1 AND i.indpred IS NULL AND a.attname='prev_hash'`,
  ).length > 0;
}
