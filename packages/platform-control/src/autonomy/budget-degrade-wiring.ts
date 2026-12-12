/** 预算耗尽降级接线（FAL-09）：把 runtime 的降级顺序内核接到控制面上的薄胶水。
 *  本文件只做「判耗尽 → 调内核 → 整理计划与摘要」，不写库、不落审计、不改队形。
 *  降级顺序（先停会诊角色，再停第二轮自修，再停可降级供稿岗位）与不可降级集合
 *  （确定性校验、来源清单、独立复核）全部由内核 planDegradation 保证，本文件不重排、
 *  不过滤、不吞内核的 DegradeOrderError。时间与用量一律由调用方传入，不读系统时钟。 */
import {
  DEFAULT_COST_MULTIPLIER_CAP,
  planDegradation,
  type DegradeNotDone,
  type DegradePlan,
  type DegradeRoleTable,
  type Formation,
  type PlanBudget,
} from '@ec-clinical/platform-runtime';

/** 已用量：与 PlanBudget 的上限同量纲，由调用方从用量账本取值后传入。 */
export interface BudgetUsage {
  readonly steps: number;
  readonly tokens: number;
  readonly durationMs: number;
}

/** 主路径基线用量：NFR-13 相对倍数判定的分母，由调用方给出；缺省时只按绝对上限判定。 */
export interface BudgetBaseline {
  readonly tokens: number;
  readonly durationMs: number;
}

/** 降级接线入参：队形、角色表与用量都由调用方给出，本文件不改动它们。 */
export interface BudgetDegradeInput {
  readonly formation: Formation;
  readonly planBudget: PlanBudget;
  readonly used: BudgetUsage;
  readonly baseline?: BudgetBaseline;
  readonly roleTable?: DegradeRoleTable;
  /** NFR-13 相对倍数上限（场景声明预算时由调用方换算）；缺省用固定 5 倍 token / 3 倍耗时。 */
  readonly multiplierCap?: { readonly tokens: number; readonly durationMillis: number };
}

/** 降级接线结果：plan 是内核原样产出的计划，summary 是给人看的一句中文摘要。 */
export interface BudgetDegradeOutcome {
  readonly exhausted: boolean;
  readonly plan: DegradePlan;
  readonly notDone: readonly DegradeNotDone[];
  readonly releaseAllowed: boolean;
  readonly summary: string;
}

const TIER_LABELS = {
  consult: '会诊角色',
  'self-repair': '第二轮自修',
  contribution: '可降级供稿',
} as const;

/** 耗尽原因：绝对上限、NFR-13 相对倍数、两者兼有。 */
export type BudgetExhaustionReason = 'NONE' | 'ABSOLUTE' | 'MULTIPLIER' | 'BOTH';

/** NFR-13：实际用量相对主路径基线超过倍数上限即超限；场景声明预算时上限由调用方换算传入，
 *  未声明回退固定 5 倍 token / 3 倍耗时。基线缺失、该轴不为正或用量未知时不判超限。 */
function multiplierExceeded(input: BudgetDegradeInput): boolean {
  const baseline = input.baseline;
  if (baseline === undefined) return false;
  const cap = input.multiplierCap ?? DEFAULT_COST_MULTIPLIER_CAP;
  return (baseline.tokens > 0 && input.used.tokens > baseline.tokens * cap.tokens)
    || (baseline.durationMs > 0 && input.used.durationMs > baseline.durationMs * cap.durationMillis);
}

/** 场景预算声明的最小形状（maxTotalTokens / maxWallMs）；由控制面 Scenario 声明提供。 */
export interface ScenarioBudgetDeclaration {
  readonly maxTotalTokens: number;
  readonly maxWallMs: number;
}

/** 按场景声明换算 NFR-13 倍数上限：场景总量上限 / 主路径基线；基线该轴不为正或未声明时
 *  回退固定缺省倍数，不把未知基线当成 1 倍。 */
export function multiplierCapOf(
  baseline: BudgetBaseline | undefined,
  scenarioBudget: ScenarioBudgetDeclaration | undefined,
): { readonly tokens: number; readonly durationMillis: number } {
  if (scenarioBudget === undefined) return DEFAULT_COST_MULTIPLIER_CAP;
  const ratio = (total: number, base: number | undefined): number | undefined => {
    if (base === undefined || !Number.isFinite(base) || base <= 0) return undefined;
    return Math.max(1, Math.ceil(total / base));
  };
  return {
    tokens: ratio(scenarioBudget.maxTotalTokens, baseline?.tokens) ?? DEFAULT_COST_MULTIPLIER_CAP.tokens,
    durationMillis: ratio(scenarioBudget.maxWallMs, baseline?.durationMs) ?? DEFAULT_COST_MULTIPLIER_CAP.durationMillis,
  };
}

/** 已用是否达到或超过计划预算的任一项绝对上限，或超过 NFR-13 的相对倍数上限。 */
export function budgetExhaustionReason(input: BudgetDegradeInput): BudgetExhaustionReason {
  const { planBudget, used } = input;
  const absolute = used.steps >= planBudget.maxSteps
    || used.tokens >= planBudget.maxTokens
    || used.durationMs >= planBudget.maxDurationMs;
  const multiplier = multiplierExceeded(input);
  if (absolute && multiplier) return 'BOTH';
  if (absolute) return 'ABSOLUTE';
  return multiplier ? 'MULTIPLIER' : 'NONE';
}

/** 已用是否达到或超过计划预算的任一项上限，或超过 NFR-13 的倍数上限。 */
export function budgetExhausted(input: BudgetDegradeInput): boolean {
  return budgetExhaustionReason(input) !== 'NONE';
}

/** 规划预算耗尽后的降级计划：耗尽时按内核顺序停止，未耗尽时无停止项。 */
export function planBudgetDegradation(input: BudgetDegradeInput): BudgetDegradeOutcome {
  const exhausted = budgetExhausted(input);
  const plan = planDegradation(input.formation, exhausted, input.roleTable);
  const counts: Record<keyof typeof TIER_LABELS, number> = { consult: 0, 'self-repair': 0, contribution: 0 };
  for (const stop of plan.stopOrder) counts[stop.tier] += 1;
  const parts: string[] = [];
  if (exhausted) {
    parts.push(`预算耗尽，停止会诊角色 ${counts.consult} 个、第二轮自修 ${counts['self-repair']} 个、可降级供稿 ${counts.contribution} 个`);
  } else {
    parts.push('预算未耗尽，无停止项');
  }
  if (plan.notDone.length === 0) {
    parts.push('无未做项');
  } else {
    const list = plan.notDone.map((item) => `${item.stepId}（${item.roleId}）`).join('、');
    parts.push(`未做 ${plan.notDone.length} 项：${list}`);
  }
  if (!plan.releaseAllowed) parts.push('独立复核未跑，候选不放行');
  return {
    exhausted,
    plan,
    notDone: plan.notDone,
    releaseAllowed: plan.releaseAllowed,
    summary: parts.join('；'),
  };
}
