/** 决策策略表（AUT-01）：场景 × 角色 × 动作 → 档位 A0–A3，按版本并存。
 *  与第 3 级的 decision_policies（作用域文档）不是同一张表：本表是逐条规则的行式存储，
 *  查询按 specificity（场景/角色精确优先）与版本取现役。DDL 风格与其它 schema 文件一致。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** decision_policy 表的 DDL 原文（含一条查询索引），由 applyDecisionPolicySchema 执行。 */
export const DECISION_POLICY_SCHEMA_DDL = `
    -- 逐条策略规则：同一 policy_id 的版本并存，生效时间由 effective_from 界定；level 封闭在 A0–A3。
    CREATE TABLE IF NOT EXISTS decision_policy(
      policy_id TEXT NOT NULL,
      scenario_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      action TEXT NOT NULL,
      level TEXT NOT NULL CHECK(level IN ('A0','A1','A2','A3')),
      version INTEGER NOT NULL,
      effective_from TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(policy_id, version)
    );
    CREATE INDEX IF NOT EXISTS decision_policy_lookup
      ON decision_policy(scenario_id, role_id, action, effective_from);
`;

/** 在事务内执行决策策略表的 CREATE TABLE IF NOT EXISTS 与查询索引。副作用：可能建表建索引。 */
export function applyDecisionPolicySchema(db: PgConnection): void {
  db.exec(DECISION_POLICY_SCHEMA_DDL);
}
