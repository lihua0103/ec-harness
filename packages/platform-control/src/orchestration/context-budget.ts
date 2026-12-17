/** 角色上下文预算与分段策略（ORC-11）：每个角色 Run 有输入规模上限；超过上限强制分段，
 *  平台不把全文装入一个上下文。预算按角色从 context_budgets 读取，未配置时回落到文档化
 *  默认值并显式标注来源（角色卡 v2 目前没有上下文预算字段，默认值待角色卡补充）。
 *  分段是纯函数：给定输入 token 数与预算，产出连续、不重叠、覆盖完整区间的段表。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import type { ContextBudgetRecord, SegmentPolicy } from './context-budget-schema.js';

/** 分段策略：single 不替调用方切分（超限即改用抽取工具）；fixed-window 按预算窗口切分。 */
export type { SegmentPolicy } from './context-budget-schema.js';

/** 预算配置：输入规模上限（token）与超限后的分段策略。 */
export interface ContextBudgetConfig {
  maxTokens: number;
  segmentPolicy: SegmentPolicy;
}

/** 解析后的角色预算：带来源标注，default 表示文档化默认值（待角色卡补充）。 */
export interface ContextBudget extends ContextBudgetConfig {
  roleId: string;
  source: 'role-card' | 'default';
  note?: string;
}

/** 文档化默认值：角色卡 v2 尚无上下文预算字段，未配置角色一律用这一组值。 */
export const DEFAULT_CONTEXT_BUDGET: ContextBudgetConfig = { maxTokens: 32000, segmentPolicy: 'fixed-window' };

/** 默认值来源标注：写进返回值，调用方可对账“这是默认值，不是角色卡配置”。 */
export const DEFAULT_CONTEXT_BUDGET_NOTE = '默认值，待角色卡补充';

/** 输入 token 数非法（负数或非整数）。 */
export const CONTEXT_BUDGET_INPUT_INVALID = 'CONTEXT_BUDGET_INPUT_INVALID';
/** 预算非法（maxTokens 非正整数）。 */
export const CONTEXT_BUDGET_INVALID = 'CONTEXT_BUDGET_INVALID';

/** 一段装入区间：from/to 是 token 偏移的半开区间 [from, to)，tokens = to - from。 */
export interface ContextSegment {
  index: number;
  from: number;
  to: number;
  tokens: number;
}

/** 分段结果：forced 为 true 表示输入超过预算、段表是强制切分或须改用抽取工具的信号。 */
export interface Segmentation {
  segments: readonly ContextSegment[];
  forced: boolean;
}

/** 取一个角色的预算：显式配置优先，否则回落到文档化默认值并标注来源。只读。 */
export function contextBudgetFor(
  roleId: string,
  overrides?: Readonly<Record<string, ContextBudgetConfig>>,
): ContextBudget {
  const configured = overrides?.[roleId];
  if (configured !== undefined) {
    return { roleId, maxTokens: configured.maxTokens, segmentPolicy: configured.segmentPolicy, source: 'role-card' };
  }
  return {
    roleId,
    maxTokens: DEFAULT_CONTEXT_BUDGET.maxTokens,
    segmentPolicy: DEFAULT_CONTEXT_BUDGET.segmentPolicy,
    source: 'default',
    note: DEFAULT_CONTEXT_BUDGET_NOTE,
  };
}

/** 分段策略的落地：未超限单段；fixed-window 超限按预算窗口连续切分（不漏不重）；
 *  single 超限只给一段全量区间并置 forced，调用方必须改用抽取工具、不得直接装入全文（X-03）。 */
export function segment(inputTokens: number, budget: ContextBudgetConfig): Segmentation {
  if (!Number.isSafeInteger(inputTokens) || inputTokens < 0) {
    throw new PlatformError(CONTEXT_BUDGET_INPUT_INVALID, `inputTokens=${String(inputTokens)}`);
  }
  if (!Number.isSafeInteger(budget.maxTokens) || budget.maxTokens <= 0) {
    throw new PlatformError(CONTEXT_BUDGET_INVALID, `maxTokens=${String(budget.maxTokens)}`);
  }
  if (inputTokens <= budget.maxTokens) {
    return { segments: [{ index: 0, from: 0, to: inputTokens, tokens: inputTokens }], forced: false };
  }
  if (budget.segmentPolicy === 'single') {
    return { segments: [{ index: 0, from: 0, to: inputTokens, tokens: inputTokens }], forced: true };
  }
  const segments: ContextSegment[] = [];
  for (let from = 0; from < inputTokens; from += budget.maxTokens) {
    const to = Math.min(from + budget.maxTokens, inputTokens);
    segments.push({ index: segments.length, from, to, tokens: to - from });
  }
  return { segments, forced: true };
}

/** 读一个角色的预算行；不存在返回 undefined。只读。 */
export function contextBudgetGet(db: PgConnection, roleId: string): ContextBudgetRecord | undefined {
  const row = db.prepare('SELECT * FROM context_budgets WHERE role_id=?').get(roleId);
  if (row === undefined) return undefined;
  return {
    roleId: String(row.role_id),
    maxTokens: Number(row.max_tokens),
    segmentPolicy: String(row.segment_policy) as SegmentPolicy,
    updatedAt: String(row.updated_at),
  };
}

/** 写一个角色的预算行（存在即覆盖）；不自带事务。副作用：插一行或改一行。 */
export function contextBudgetUpsert(db: PgConnection, record: ContextBudgetRecord): void {
  db.prepare(
    `INSERT INTO context_budgets(role_id,max_tokens,segment_policy,updated_at) VALUES(?,?,?,?)
     ON CONFLICT(role_id) DO UPDATE SET max_tokens=excluded.max_tokens,
       segment_policy=excluded.segment_policy, updated_at=excluded.updated_at`,
  ).run(record.roleId, record.maxTokens, record.segmentPolicy, record.updatedAt);
}
