/** 租约的两张表与写者围栏触发器（writer-lease-schema）。DDL 风格与 store.ts 现有建表一致；
 *  STRICT 已去掉（SQLite 专有，PG 不支持）；writer_handoffs.sequence 去掉 AUTOINCREMENT，
 *  PG 侧自增由 pg/control-schema.sql 的 IDENTITY 提供。 */
import { DatabaseSync } from 'node:sqlite';

export const WRITER_LEASE_DDL = `
    CREATE TABLE IF NOT EXISTS writer_lease(
      lease_id INTEGER PRIMARY KEY CHECK (lease_id = 1),
      owner TEXT,
      epoch INTEGER NOT NULL,
      acquired_at TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      released_at TEXT
    );
    CREATE TABLE IF NOT EXISTS writer_handoffs(
      sequence INTEGER PRIMARY KEY,
      from_owner TEXT,
      to_owner TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      reason TEXT NOT NULL CHECK (reason IN ('acquired','released','expired','owner_dead')),
      at TEXT NOT NULL
    );
`;

/** 在事务内执行两张租约表的 CREATE TABLE IF NOT EXISTS。副作用：可能建表。 */
export function applyWriterLeaseSchema(db: DatabaseSync): void {
  db.exec(WRITER_LEASE_DDL);
}

/** 为每张业务表安装三条 TEMP 触发器（INSERT/UPDATE/DELETE 前检查租约 epoch）：
 *  当 main.writer_lease 的 epoch 不是本 handle 的 epoch 时，写入以 WRITER_LEASE_LOST 中止。
 *  表名含双引号无法安全引用，跳过并记入 unfencedTables。副作用：本连接的 TEMP 触发器。 */
export function installWriterFence(db: DatabaseSync, epoch: number, unfencedTables: string[]): void {
  const tables = db.prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
  for (const { name } of tables) {
    if (name === 'writer_lease' || name === 'writer_handoffs') continue;
    if (name.includes('"')) { unfencedTables.push(name); continue; }
    for (const [suffix, event] of [['i', 'INSERT'], ['u', 'UPDATE'], ['d', 'DELETE']] as const) {
      db.exec(`DROP TRIGGER IF EXISTS temp.fence_${name}_${suffix};
CREATE TEMP TRIGGER fence_${name}_${suffix} BEFORE ${event} ON "${name}"
WHEN COALESCE((SELECT epoch FROM main.writer_lease), -1) <> ${epoch}
BEGIN
  SELECT RAISE(ABORT, 'WRITER_LEASE_LOST');
END`);
    }
  }
}
