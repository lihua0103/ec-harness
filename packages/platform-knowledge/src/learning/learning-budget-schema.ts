/** KNW-05/KNW-06：学习预算表与预算 CAS。
 *  ADR-0006 D2：结局为 succeeded 的个案占学习预算的上限为 20%（初始值，租户策略只能调低）；
 *  预算不足时先保证失败、未知、QC 与纠正的个案，成功轮个案不开立并记原因码。
 *  表放在独立 schema 文件里（只新增表，不改动任何既有表的结构与数据）；
 *  扣减用乐观锁 CAS（`WHERE succeeded_cases = ?`），并发预留只有一个胜出。
 *  STRICT 已去掉（SQLite 专有，PG 不支持）。 */

export const LEARNING_BUDGET_DEFAULT_CAP_PCT = 20;
/** K-10：上限与 ADR-0006 D2 的 20% 设计上限对齐（原 100 使“只能调低”落空；租户策略只能调低）。 */
export const LEARNING_BUDGET_MAX_CAP_PCT = 20;

export interface LearningBudgetSnapshot {
  scopeId: string;
  totalCases: number;
  succeededCases: number;
  capPct: number;
  /** 当前预算下允许的成功轮个案上限（向下取整）。 */
  maxSucceededCases: number;
  updatedAt: string;
}

export interface LearningBudgetGate {
  /** 尝试为一条成功轮个案预留预算；返回 false = 超预算（不开立）。 */
  tryReserveSucceeded(): boolean;
  /** 预留后开案失败时归还（CAS 扣减；归还失败不影响主流程结果）。 */
  releaseSucceeded(): void;
  snapshot(): LearningBudgetSnapshot;
}

/** 预算表：scope_id 为预算作用域（租户/插件维度由调用方拼装）；只新增表。 */
export interface LearningBudgetOptions {
  scopeId: string;
  /** 学习预算总量（个案容量）；预算周期由调用方决定，这里只记数值。 */
  totalCases: number;
  /** 成功轮占比上限（默认 20，只能调低）。 */
  capPct?: number;
  /** 时钟注入（测试可固定）；缺省取当前时间。 */
  now?: () => string;
}

/** 打开一个预算闸：缺行时按选项播种（幂等，已有行不被覆盖）。 */