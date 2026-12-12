/** 角色 × 场景评测集的 schema（TRN-01）：两张表（STRICT 已去掉：SQLite 专有，PG 不支持）。
 *  role_evaluation_sets 每个角色 × 场景一套，entries 存用例与留出集的 JSON 原文，
 *  master_digest 只存评分母本的摘要、不存母本正文；locked_at 只在 LOCKED 时有值，
 *  解冻开新修订即清空。role_evaluation_runs 存每次升档判定的结论快照。
 *  DDL 风格与 review/issue-ledger-schema 一致，重复执行无副作用。sequence 去掉 AUTOINCREMENT
 *  （SQLite 专有），PG 侧自增由 pg/control-schema.sql 的 IDENTITY 提供。 */
import { DatabaseSync } from 'node:sqlite';

/** 本模块 schema 的标识，供迁移与自检对账。 */
export const ROLE_EVALUATION_SCHEMA_ID = 'dsh.role-evaluation-sets/1';

/** 两张表的 DDL 原文，由 applyRoleEvaluationSchema 执行。 */
export const ROLE_EVALUATION_SCHEMA_DDL = `
    -- 每个角色 × 场景一套评测集：entries 存用例与留出集的 JSON，评分母本只留摘要。
    CREATE TABLE IF NOT EXISTS role_evaluation_sets(
      set_id TEXT PRIMARY KEY,
      role_id TEXT NOT NULL,
      scenario_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('DRAFT','LOCKED')),
      locked_at TEXT,
      entries TEXT NOT NULL,
      master_digest TEXT NOT NULL,
      min_pass_rate REAL NOT NULL,
      min_samples INTEGER NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(role_id, scenario_id)
    );

    -- 每次升档判定落一条运行记录：verdict 原样存，失败结论没有通过率/样本数时两列留 NULL。
    -- sequence 是落库序号（自增），「最近一次评测」按它取，不依赖 created_at 的毫秒精度。
    CREATE TABLE IF NOT EXISTS role_evaluation_runs(
      sequence INTEGER PRIMARY KEY,
      run_id TEXT NOT NULL,
      set_id TEXT NOT NULL,
      set_revision INTEGER NOT NULL,
      role_id TEXT NOT NULL,
      scenario_id TEXT NOT NULL,
      samples INTEGER,
      pass_rate REAL,
      verdict TEXT NOT NULL,
      actor TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(run_id)
    );
`;

/** 执行两张表的 CREATE TABLE IF NOT EXISTS。副作用：可能建表；重复执行无副作用。 */
export function applyRoleEvaluationSchema(db: DatabaseSync): void {
  db.exec(ROLE_EVALUATION_SCHEMA_DDL);
}
