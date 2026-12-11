/** 场景预算与成本倍数上限（ORC-06、NFR-13）：每个场景签最大深度、重试、并发、费用，
 *  场景预算是编排计划预算（PlanBudget）的上限；成本倍数上限取 NFR-13 的决定
 *  （token ≤5 倍、时长 ≤3 倍，不能取代绝对上限）。解析缺字段、负数、非整数即
 *  SCENARIO_BUDGET_INVALID，绝不带默认值放行。 */

import { PlanBudget } from '../orchestration/plan-schema.js';

/** 费用量：token 与耗时（毫秒）。预算、预留、计量共用同一口径。 */
export interface CostAmount {
  readonly tokens: number;
  readonly milliseconds: number;
}

/** 成本倍数上限：token 倍数与时长倍数（字段名取自架构 §11.4 的口径）。 */
export interface MultiplierCap {
  readonly tokens: number;
  readonly durationMillis: number;
}

export interface ScenarioBudget {
  readonly maxDepth: number;
  readonly maxRetries: number;
  readonly maxConcurrency: number;
  readonly maxCost: CostAmount;
  readonly costMultiplierCap: MultiplierCap;
}

export class ScenarioBudgetError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

/** NFR-13 声明的默认倍数上限：token 5 倍、时长 3 倍（实测后可回调）。 */
export const DEFAULT_COST_MULTIPLIER_CAP: MultiplierCap = Object.freeze({ tokens: 5, durationMillis: 3 });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const requireNonNegativeInt = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ScenarioBudgetError('SCENARIO_BUDGET_INVALID', `${label} 必须是不小于 0 的整数`);
  }
  return value;
};

const requireObject = (value: unknown, label: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new ScenarioBudgetError('SCENARIO_BUDGET_INVALID', `${label} 必须是对象`);
  return value;
};

/** 解析场景预算：缺字段、负数、非整数、非对象即 ScenarioBudgetError('SCENARIO_BUDGET_INVALID')；
 *  通过后返回冻结对象，入参不被改动。 */
export function parseScenarioBudget(input: unknown): ScenarioBudget {
  const record = requireObject(input, '场景预算');
  const maxCost = requireObject(record['maxCost'], 'maxCost');
  const costMultiplierCap = requireObject(record['costMultiplierCap'], 'costMultiplierCap');
  const budget: ScenarioBudget = {
    maxDepth: requireNonNegativeInt(record['maxDepth'], 'maxDepth'),
    maxRetries: requireNonNegativeInt(record['maxRetries'], 'maxRetries'),
    maxConcurrency: requireNonNegativeInt(record['maxConcurrency'], 'maxConcurrency'),
    maxCost: {
      tokens: requireNonNegativeInt(maxCost['tokens'], 'maxCost.tokens'),
      milliseconds: requireNonNegativeInt(maxCost['milliseconds'], 'maxCost.milliseconds'),
    },
    costMultiplierCap: {
      tokens: requireNonNegativeInt(costMultiplierCap['tokens'], 'costMultiplierCap.tokens'),
      durationMillis: requireNonNegativeInt(costMultiplierCap['durationMillis'], 'costMultiplierCap.durationMillis'),
    },
  };
  return Object.freeze({
    ...budget,
    maxCost: Object.freeze({ ...budget.maxCost }),
    costMultiplierCap: Object.freeze({ ...budget.costMultiplierCap }),
  });
}

export type PlanBudgetField = 'maxSteps' | 'maxRetries' | 'maxConcurrency' | 'maxTokens' | 'maxDurationMs';

/** 计划预算超出场景上限的项：field 是 PlanBudget 的字段名，cap 是对应场景上限值。 */
export interface PlanBudgetExceeded {
  readonly field: PlanBudgetField;
  readonly plan: number;
  readonly cap: number;
}

/** 计划预算对场景上限逐项核对（maxSteps↔maxDepth、maxTokens↔maxCost.tokens、
 *  maxDurationMs↔maxCost.milliseconds、重试与并发同名）；返回超出项，顺序固定；
 *  全部在上限内返回空数组。绝对上限之外的成本倍数上限由 cost-report 单独核对。 */
export function capPlanBudget(planBudget: PlanBudget, scenarioBudget: ScenarioBudget): readonly PlanBudgetExceeded[] {
  const checks: readonly { field: PlanBudgetField; plan: number; cap: number }[] = [
    { field: 'maxSteps', plan: planBudget.maxSteps, cap: scenarioBudget.maxDepth },
    { field: 'maxRetries', plan: planBudget.maxRetries, cap: scenarioBudget.maxRetries },
    { field: 'maxConcurrency', plan: planBudget.maxConcurrency, cap: scenarioBudget.maxConcurrency },
    { field: 'maxTokens', plan: planBudget.maxTokens, cap: scenarioBudget.maxCost.tokens },
    { field: 'maxDurationMs', plan: planBudget.maxDurationMs, cap: scenarioBudget.maxCost.milliseconds },
  ];
  return checks
    .filter((check) => check.plan > check.cap)
    .map((check) => Object.freeze({ field: check.field, plan: check.plan, cap: check.cap }));
}
