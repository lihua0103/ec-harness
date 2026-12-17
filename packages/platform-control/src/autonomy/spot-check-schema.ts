/** 控制面 schema（抽检）：抽检样本、误判挂起与档位上限覆盖三张表。DDL 风格与 store.ts 现有建表一致
 *  （CHECK 封闭状态域；STRICT 已去掉：SQLite 专有，PG 不支持）；同一来源只允许一条样本由
 *  UNIQUE(source_kind, source_ref) 在库内强制。
 *  本文件只建表，读写口在 spot-check-store.ts。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** 三张抽检表的 DDL 原文（含三条查询索引），由 applySpotCheckSchema 执行。 */
export const SPOT_CHECK_SCHEMA_DDL = `
    -- 抽检样本：一条被抽中的 A2/A3 决定或自动处置；来源由 source_kind + source_ref 唯一确定。
    CREATE TABLE IF NOT EXISTS spot_checks(
      sample_id TEXT PRIMARY KEY,
      source_kind TEXT NOT NULL CHECK(source_kind IN ('DECISION_AUDIT','DECISION_PACKAGE','AUTO_DISPOSITION')),
      source_ref TEXT NOT NULL,
      run_id TEXT,
      work_id TEXT,
      action TEXT,
      level TEXT NOT NULL CHECK(level IN ('A0','A1','A2','A3')),
      role_id TEXT,
      scenario_id TEXT,
      subject TEXT NOT NULL,
      reason TEXT NOT NULL CHECK(reason IN ('RANDOM','HIGH_APPROVAL_RATE','SHORT_REVIEW','ABNORMAL_DISPOSITION')),
      sampled_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('PENDING','CORRECT','MISJUDGED')),
      verdict_by TEXT,
      verdict_at TEXT,
      verdict_note TEXT,
      plan_json TEXT,
      applied_at TEXT,
      applied_summary_json TEXT,
      UNIQUE(source_kind, source_ref)
    );
    CREATE INDEX IF NOT EXISTS spot_checks_status ON spot_checks(status, sampled_at);
    -- 误判处置的下游挂起：处置流程按计划写入，A1 包裁决后按样本整体解除。
    CREATE TABLE IF NOT EXISTS spot_check_holds(
      hold_id TEXT PRIMARY KEY,
      sample_id TEXT NOT NULL,
      object_kind TEXT NOT NULL CHECK(object_kind IN ('RUN','WORK')),
      object_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('ACTIVE','RELEASED')),
      created_at TEXT NOT NULL,
      released_at TEXT
    );
    CREATE INDEX IF NOT EXISTS spot_check_holds_active ON spot_check_holds(status, object_kind, object_id);
    CREATE INDEX IF NOT EXISTS spot_check_holds_sample ON spot_check_holds(sample_id);
    -- 档位上限覆盖：误判降档后按角色×场景封顶；决策门查这里取上限，没有记录时按原档位。
    CREATE TABLE IF NOT EXISTS autonomy_overrides(
      role_id TEXT NOT NULL,
      scenario_id TEXT NOT NULL,
      max_level TEXT NOT NULL CHECK(max_level IN ('A0','A1','A2','A3')),
      sample_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(role_id, scenario_id)
    );
`;

/** 在事务内执行三张抽检表的 CREATE TABLE IF NOT EXISTS 与三条索引；已建到第 7 级的存量库
 *  由 CREATE TABLE IF NOT EXISTS 补不了新列，故处置汇总列单独补一次。
 *  列探测用 information_schema（PG 无 PRAGMA，同 misc-crud.ts 的 revision 补列写法）。
 *  副作用：可能建表建索引、补列。 */
export function applySpotCheckSchema(db: PgConnection): void {
  db.exec(SPOT_CHECK_SCHEMA_DDL);
  const columns = db
    .prepare("SELECT 1 AS hit FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='spot_checks' AND column_name='applied_summary_json'")
    .all();
  if (columns.length === 0) {
    db.exec('ALTER TABLE spot_checks ADD COLUMN applied_summary_json TEXT');
  }
}
