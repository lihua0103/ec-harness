/** 外部系统交接台账（DLV-08）的持久化 schema：external_handoffs 一张表（STRICT 已去掉：SQLite 专有，
 *  PG 不支持），
 *  一行存一条 HandoffRecord 的规范 JSON；stage 列冗余当前阶段供按阶段查询。
 *  DDL 风格与 autonomy-schema 一致，由 applyExternalHandoffSchema 执行；老库缺 revision 列时按
 *  PRAGMA table_info 判断后补 ALTER，升级与新库建表走同一入口。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** external_handoffs 的 DDL 原文（含 work_id 一条查询索引），由 applyExternalHandoffSchema 执行。
 *  revision 是读—改—写的版本号：整行覆盖只在调用方读到的版本仍为当前版本时成立。 */
export const EXTERNAL_HANDOFF_SCHEMA_DDL = `
    -- 交接台账：record 是整条 HandoffRecord 的规范 JSON，stage 冗余当前阶段。
    CREATE TABLE IF NOT EXISTS external_handoffs(
      handoff_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      counterpart TEXT NOT NULL,
      artifact_digest TEXT NOT NULL,
      stage TEXT NOT NULL CHECK (stage IN ('GENERATED','SENT','RECEIVED','COUNTERPARTY_PROCESSED','RETURN_VERIFIED')),
      record TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS external_handoffs_work ON external_handoffs(work_id);
`;

/** 存量表缺 revision 列时补列；列已有则不动，重复执行无副作用。
 *  列探测用 information_schema（PG 无 PRAGMA，同 misc-crud.ts 的 revision 补列写法）。 */
function addRevisionColumnIfMissing(db: PgConnection): void {
  const columns = db
    .prepare("SELECT 1 AS hit FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='external_handoffs' AND column_name='revision'")
    .all();
  if (columns.length === 0) {
    db.exec('ALTER TABLE external_handoffs ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
  }
}

/** 执行 external_handoffs 的 CREATE TABLE IF NOT EXISTS、存量表补列与索引。
 *  副作用：可能建表、补一列、建索引。 */
export function applyExternalHandoffSchema(db: PgConnection): void {
  db.exec(EXTERNAL_HANDOFF_SCHEMA_DDL);
  addRevisionColumnIfMissing(db);
}
