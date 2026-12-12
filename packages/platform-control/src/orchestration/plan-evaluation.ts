/** 计划达成评估（ORC-12）：获准角色执行后，控制面结合步骤终态、工具回执与新增证据，判定
 *  计划处于四态之一——已达成 / 需补查 / 未决 / 应停止。评估只读事实、不做派发；需要新计划
 *  时由调用方按 ORC-02 改派（只改未启动步骤）或按保守队形收口。
 *
 *  判定契约（按优先级，命中即返回，reasons 记录命中的全部依据）：
 *  1. STOP（应停止）：存在不可满足的必备项；或预算已耗尽；或非法计划重出已达 2 次上限。
 *  2. NEEDS_MORE（需补查）：存在证据缺口；或工具回执失效（须重出计划）；或存在失败步骤。
 *  3. PENDING（未决）：存在未终态步骤（PENDING/RUNNING/UNKNOWN），或尚无任何观察事实。
 *  4. ACHIEVED（已达成）：全部步骤终态且成功（DONE/SKIPPED/DEGRADED），且无缺口、无失败。
 *  DEGRADED 算成功终态，但会在 reasons 里注明被降级的步骤。 */
import type { FormationStepState } from '../formation-store.js';

/** 四态封闭枚举。 */
export type PlanEvaluationState = 'ACHIEVED' | 'NEEDS_MORE' | 'PENDING' | 'STOP';

/** 非法计划允许重出的上限；达到上限后只能走已验合约的保守队形或停止。 */
export const MAX_INVALID_PLAN_RETRIES = 2;

/** 成功终态：这些状态的步骤不再需要执行。 */
const SUCCESS_STEP_STATES: readonly FormationStepState[] = ['DONE', 'SKIPPED', 'DEGRADED'];
/** 未终态：只要有一步处于其中，计划就还没跑完。 */
const OPEN_STEP_STATES: readonly FormationStepState[] = ['PENDING', 'RUNNING', 'UNKNOWN'];

/** 评估事实：调用方按计划步骤号给出终态，另带证据缺口、回执与预算等观察。 */
export interface PlanEvaluationFacts {
  /** 步骤号 → 当前状态；缺省视为未开始（PENDING）。 */
  stepStates?: Readonly<Record<string, FormationStepState>>;
  /** 不可满足的必备项（缺证、必备角色不可用等）；非空即应停止。 */
  unsatisfiable?: readonly string[];
  /** 新增证据缺口：需补查后重评估。 */
  gaps?: readonly string[];
  /** 工具回执是否有效；false 表示回执失效，须重出计划。 */
  receiptValid?: boolean;
  /** 预算是否已耗尽。 */
  budgetExhausted?: boolean;
  /** 非法计划已重出的次数。 */
  invalidPlanRetries?: number;
}

/** 评估结论：state 为四态之一，reasons 逐条记录判定依据（人可读、可对账）。 */
export interface PlanEvaluation {
  state: PlanEvaluationState;
  reasons: readonly string[];
}

/** 单步状态的收敛：缺省按 PENDING 处理，非法值由调用方保证不会出现。 */
const stepStateOf = (facts: PlanEvaluationFacts, stepId: string): FormationStepState =>
  facts.stepStates?.[stepId] ?? 'PENDING';

/** 评估一份计划：plan 只用于取步骤号全集；规则见文件头契约。 */
export function evaluatePlan(
  plan: { steps: ReadonlyArray<{ stepId: string }> },
  facts: PlanEvaluationFacts,
): PlanEvaluation {
  const stepIds = plan.steps.map((step) => step.stepId);
  const states = stepIds.map((stepId) => ({ stepId, state: stepStateOf(facts, stepId) }));

  // 1. 应停止：不可满足的必备项、预算耗尽、非法计划重出到上限。
  const stopReasons: string[] = [
    ...(facts.unsatisfiable ?? []).map((item) => `不可满足的必备项 ${item}`),
  ];
  if (facts.budgetExhausted === true) stopReasons.push('预算已耗尽');
  if ((facts.invalidPlanRetries ?? 0) >= MAX_INVALID_PLAN_RETRIES) {
    stopReasons.push(`非法计划重出已达上限 ${facts.invalidPlanRetries}`);
  }
  if (stopReasons.length > 0) return { state: 'STOP', reasons: stopReasons };

  // 2. 需补查：证据缺口、回执失效、失败步骤。
  const failed = states.filter((entry) => entry.state === 'FAILED' || entry.state === 'CANCELLED');
  const moreReasons: string[] = [
    ...(facts.gaps ?? []).map((gap) => `证据缺口 ${gap}`),
  ];
  if (facts.receiptValid === false) moreReasons.push('工具回执失效，须重出计划');
  moreReasons.push(...failed.map((entry) => `步骤失败 ${entry.stepId}:${entry.state}`));
  if (moreReasons.length > 0) return { state: 'NEEDS_MORE', reasons: moreReasons };

  // 3. 未决：还有未终态步骤，或根本没有任何步骤。
  const open = states.filter((entry) => OPEN_STEP_STATES.includes(entry.state));
  if (open.length > 0) {
    return { state: 'PENDING', reasons: open.map((entry) => `步骤未终态 ${entry.stepId}:${entry.state}`) };
  }
  if (states.length === 0) return { state: 'PENDING', reasons: ['计划没有步骤，无法判定达成'] };

  // 4. 已达成：全部步骤都是成功终态。
  const degraded = states.filter((entry) => entry.state === 'DEGRADED');
  const achievedReasons = states.every((entry) => SUCCESS_STEP_STATES.includes(entry.state))
    ? ['全部步骤已成功终态']
    : states.filter((entry) => !SUCCESS_STEP_STATES.includes(entry.state))
      .map((entry) => `步骤未成功 ${entry.stepId}:${entry.state}`);
  if (degraded.length > 0) {
    achievedReasons.push(...degraded.map((entry) => `步骤被降级 ${entry.stepId}:${entry.state}`));
  }
  return { state: 'ACHIEVED', reasons: achievedReasons };
}
