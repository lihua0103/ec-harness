/** 角色上下文预算表（ORC-11）：context_budgets 按 role_id 存输入规模上限与分段策略。
 *  DDL 风格与 formation-schema / orchestration-schema 一致（CHECK 封闭状态域；STRICT 已去掉：
 *  SQLite 专有，PG 不支持）。
 *  本表自带独立 apply 入口，不并入 store.ts 的建表阶梯。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** 分段策略封闭枚举：single 单段装入；fixed-window 按 max_tokens 窗口强制分段。 */
export type SegmentPolicy = 'single' | 'fixed-window';

/** context_budgets 一行的内存形态；列与 DDL 一致。 */
export interface ContextBudgetRecord {
  roleId: string;
  maxTokens: number;
  segmentPolicy: SegmentPolicy;
  updatedAt: string;
}

/** 预算表 DDL 原文，由 applyContextBudgetSchema 执行。 */
export const CONTEXT_BUDGET_SCHEMA_DDL = `
    -- 每个角色一行：输入规模上限（token）与超限后的分段策略。
    CREATE TABLE IF NOT EXISTS context_budgets(
      role_id TEXT PRIMARY KEY,
      max_tokens INTEGER NOT NULL CHECK (max_tokens > 0),
      segment_policy TEXT NOT NULL CHECK (segment_policy IN ('single','fixed-window')),
      updated_at TEXT NOT NULL
    );
`;

/** 执行 context_budgets 的 CREATE TABLE IF NOT EXISTS。副作用：可能建表。 */
export function applyContextBudgetSchema(db: PgConnection): void {
  db.exec(CONTEXT_BUDGET_SCHEMA_DDL);
}
