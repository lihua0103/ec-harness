/** 队形成本计量（SCN-08、NFR-13）：按角色步骤计量 token 与耗时、按场景汇总；上游未声明
 *  用量如实记 null，不得填 0。成本倍数＝队形合计相对主路径的倍数，任一用量未知则该倍数
 *  为 null（无法核对即不判超限）；超过场景声明的倍数上限（token ≤5 倍、时长 ≤3 倍，实测后
 *  可回调）返回 COST_MULTIPLIER_EXCEEDED、stopDispatch=true 与一条告警，停止派发新步骤。 */

import { MultiplierCap } from './scenario-budget.js';

/** 单步用量：未知即 null。 */
export interface StepUsage {
  readonly tokens: number | null;
  readonly milliseconds: number | null;
}

/** 一条角色步骤的计量记录。 */
export interface StepUsageLine {
  readonly stepId: string;
  readonly roleId: string;
  readonly usage: StepUsage;
}

export interface CostReport {
  readonly scenarioId: string;
  readonly lines: readonly StepUsageLine[];
  /** 按场景汇总：任一步骤的某轴未知，该轴合计即 null（不填 0）。 */
  readonly total: StepUsage;
}

export interface CostMultiplier {
  readonly tokens: number | null;
  readonly milliseconds: number | null;
}

export interface MultiplierBreach {
  readonly metric: 'tokens' | 'milliseconds';
  readonly multiplier: number;
  readonly cap: number;
}

export interface MultiplierAlert {
  readonly code: 'COST_MULTIPLIER_EXCEEDED';
  readonly breaches: readonly MultiplierBreach[];
}

export type CostMultiplierCheck =
  | { readonly exceeded: false; readonly stopDispatch: false; readonly alert: null }
  | { readonly exceeded: true; readonly stopDispatch: true; readonly alert: MultiplierAlert };

const sumAxis = (values: readonly (number | null)[]): number | null => {
  let total = 0;
  for (const value of values) {
    if (value === null) return null;
    total += value;
  }
  return total;
};

/** 汇总角色步骤用量为场景成本报告：lines 原样保留（按角色步骤可拆分），total 按轴求和，
 *  任一轴出现未知（null）则该轴合计为 null。入参不被改动。 */
export function buildCostReport(scenarioId: string, lines: readonly StepUsageLine[]): CostReport {
  return {
    scenarioId,
    lines: lines.map((line) => Object.freeze({ ...line, usage: Object.freeze({ ...line.usage }) })),
    total: {
      tokens: sumAxis(lines.map((line) => line.usage.tokens)),
      milliseconds: sumAxis(lines.map((line) => line.usage.milliseconds)),
    },
  };
}

/** 队形合计相对主路径的倍数：任一侧该轴未知、或主路径该轴不大于 0（分母无意义）时，
 *  该轴倍数为 null。 */
export function costMultiplier(report: CostReport, mainPath: StepUsage): CostMultiplier {
  const ratio = (total: number | null, base: number | null): number | null =>
    total === null || base === null || base <= 0 ? null : total / base;
  return {
    tokens: ratio(report.total.tokens, mainPath.tokens),
    milliseconds: ratio(report.total.milliseconds, mainPath.milliseconds),
  };
}

/** 核对成本倍数是否超过场景声明的上限（MultiplierCap：token 与 durationMillis 两轴）。
 *  未超限返回 { exceeded:false, stopDispatch:false, alert:null }；超限返回
 *  { exceeded:true, stopDispatch:true, alert }，alert 是一条 COST_MULTIPLIER_EXCEEDED
 *  告警，逐轴列出超限倍数与上限；倍数未知（null）不判超限。 */
export function checkCostMultiplier(report: CostReport, mainPath: StepUsage, caps: MultiplierCap): CostMultiplierCheck {
  const multiplier = costMultiplier(report, mainPath);
  const breaches: MultiplierBreach[] = [];
  if (multiplier.tokens !== null && multiplier.tokens > caps.tokens) {
    breaches.push({ metric: 'tokens', multiplier: multiplier.tokens, cap: caps.tokens });
  }
  if (multiplier.milliseconds !== null && multiplier.milliseconds > caps.durationMillis) {
    breaches.push({ metric: 'milliseconds', multiplier: multiplier.milliseconds, cap: caps.durationMillis });
  }
  if (breaches.length === 0) return { exceeded: false, stopDispatch: false, alert: null };
  return {
    exceeded: true,
    stopDispatch: true,
    alert: { code: 'COST_MULTIPLIER_EXCEEDED', breaches },
  };
}
