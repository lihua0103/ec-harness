// v18（KNW-22）：消费数据面表结构——revision_lifecycles（按修订的消费裁定）
// 与 consumption_licenses（消费许可登记）。只新增表，不改动任何既有表的结构与数据。
import type { DatabaseSync } from 'node:sqlite';

/** KNW-22：修订生命周期表——每个修订至多一条现行裁定，重裁按主键 (knowledge_id, revision) 覆盖写。
 *  activation 为激活决定的规范 JSON（未裁定为 NULL）；lifecycle 取值封闭。 */
function createRevisionLifecycles(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS revision_lifecycles(
    knowledge_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    lifecycle TEXT NOT NULL CHECK(lifecycle IN ('CANDIDATE','ACTIVE','WITHDRAWN')),
    activation TEXT,
    decided_by TEXT,
    decision_ref TEXT,
    decided_at TEXT,
    PRIMARY KEY(knowledge_id, revision)
  ) STRICT;`);
}

/** KNW-22：消费许可表——同一份许可重复登记幂等：license_id 为许可规范 JSON 的 sha256，
 *  主键冲突即忽略；document 存许可规范 JSON 本身，列是便于按修订检索的投影。 */
function createConsumptionLicenses(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS consumption_licenses(
    license_id TEXT PRIMARY KEY,
    knowledge_id TEXT,
    revision INTEGER,
    subject TEXT,
    role TEXT,
    purpose TEXT,
    region TEXT,
    project_id TEXT,
    not_before TEXT,
    not_after TEXT,
    document TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;`);
  db.exec(`CREATE INDEX IF NOT EXISTS consumption_licenses_by_revision ON consumption_licenses(knowledge_id, revision);`);
}

/** v18 消费数据面建表入口：幂等（CREATE TABLE IF NOT EXISTS），在 KnowledgeStore 建表事务内调用。 */
export function applyConsumptionSchema(db: DatabaseSync): void {
  createRevisionLifecycles(db);
  createConsumptionLicenses(db);
}
