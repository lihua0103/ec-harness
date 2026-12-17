/** 控制面 schema 第 6 级（review）：问题台账一张表。每个应用一份台账，整份 IssueLedger 作为
 *  JSON 文档存一行；revision 做乐观并发，updated_at 记最后写入时刻。STRICT 已去掉（SQLite 专有，
 *  PG 不支持），DDL 风格与
 *  autonomy-schema 一致。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** 问题台账表的 DDL 原文（app_id 即主键），由 applyIssueLedgerSchema 执行。 */
export const ISSUE_LEDGER_SCHEMA_DDL = `
    -- 每个应用一份台账：ledger 存整份 IssueLedger 的 JSON，revision 每次写入加一。
    CREATE TABLE IF NOT EXISTS issue_ledgers(
      app_id TEXT PRIMARY KEY,
      ledger TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
`;

/** 执行问题台账表的 CREATE TABLE IF NOT EXISTS。副作用：可能建表。 */
export function applyIssueLedgerSchema(db: PgConnection): void {
  db.exec(ISSUE_LEDGER_SCHEMA_DDL);
}
