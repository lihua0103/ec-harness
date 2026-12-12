/** 控制面 schema 第 3 级（decision-policies）：决策策略与决策审计两张表。DDL 风格与
 *  store.ts 现有建表一致（CHECK 封闭状态域；STRICT 已去掉：SQLite 专有，PG 不支持）；「每个 scope 至多一条 active」
 *  由两条部分唯一索引在库内强制。decision_audit.sequence 去掉 AUTOINCREMENT（SQLite 专有），
 *  PG 侧自增由 pg/control-schema.sql 的 IDENTITY 提供。 */
import { DatabaseSync } from 'node:sqlite';

/** 决策两张表（decision_policies / decision_audit）与两条部分唯一索引的 DDL 原文，由 applyDecisionSchema 执行。 */
export const DECISION_SCHEMA_DDL = `
    -- 决策策略：scope='scenario' 时 scenario_id 必填、同场景至多一条 active；全局至多一条 active。
    CREATE TABLE IF NOT EXISTS decision_policies(
      policy_id TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK(scope IN ('global','scenario')),
      scenario_id TEXT,
      version INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active','retired')),
      document TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS decision_policy_scenario_active
      ON decision_policies(scenario_id) WHERE status='active' AND scenario_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS decision_policy_global_active
      ON decision_policies(scenario_id) WHERE status='active' AND scenario_id IS NULL;
    -- 决策审计：只追加的事实流；rejected 用 0/1 存布尔，basis 是作出裁断时的依据文本。
    CREATE TABLE IF NOT EXISTS decision_audit(
      sequence INTEGER PRIMARY KEY,
      run_id TEXT,
      work_id TEXT,
      action TEXT NOT NULL,
      scenario_id TEXT,
      role_id TEXT,
      autonomy_level TEXT NOT NULL,
      rejected INTEGER NOT NULL CHECK(rejected IN (0,1)),
      reason TEXT,
      basis TEXT NOT NULL,
      policy_version INTEGER,
      correlation_id TEXT,
      created_at TEXT NOT NULL
    );
`;

/** 在事务内执行两张决策表的 CREATE TABLE IF NOT EXISTS 与两条部分唯一索引。副作用：可能建表建索引。 */
export function applyDecisionSchema(db: DatabaseSync): void {
  db.exec(DECISION_SCHEMA_DDL);
}
