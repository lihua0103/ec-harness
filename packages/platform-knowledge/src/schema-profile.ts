// PRJ-01..05（v17）：项目档案数据面表结构——project_profiles（按修订的档案文档）
// 与 profile_audit（人工更正留痕）。只新增表，不改动任何既有表的结构与数据。
import type { DatabaseSync } from 'node:sqlite';

/** PRJ-02/04：项目档案修订表——同 (project_id, input_digest) 幂等；方案/ALS 换版产生新修订，旧行原样保留。 */
function createProjectProfiles(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS project_profiles(
    project_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    document TEXT NOT NULL,
    input_digest TEXT NOT NULL,
    protocol_version TEXT NOT NULL,
    als_version TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('draft','confirmed')),
    actor TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(project_id, revision)
  ) STRICT;`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS pp_input_digest ON project_profiles(project_id, input_digest);`);
  db.exec(`CREATE INDEX IF NOT EXISTS pp_project_revision ON project_profiles(project_id, revision DESC);`);
}

/** PRJ-05：档案更正审计表——一次更正一条，字段级留痕（谁、哪一版、改了什么、为什么）。 */
function createProfileAudit(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS profile_audit(
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    action TEXT NOT NULL,
    field TEXT NOT NULL,
    actor TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;`);
}

/** v17 项目档案表建表入口：幂等（CREATE TABLE IF NOT EXISTS），在 KnowledgeStore 建表事务内调用。 */
export function applyProfileSchema(db: DatabaseSync): void {
  createProjectProfiles(db);
  createProfileAudit(db);
}
