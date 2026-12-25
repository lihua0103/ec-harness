/** 派发就绪与整合门禁：RUN-01 在并发上限内放行 PENDING 步骤；ORC-10 要求当前队形版本所需输入
 *  修订齐备或已记录获准降级才派发整合——每份 DONE 供稿依据的草稿修订须等于主笔当前输出修订
 *  （收到过期稿保持等待），缺一份必需交接保持等待，供稿全部获准降级（缺岗已标注）则放行整合。
 *
 *  EL-06 开关 SCHEDULER_PROGRESS_V2 默认关：关闭时保持既有行为（DEGRADED 视为可解锁下游的降级
 *  满足）；开启时 DEGRADED 只记为依赖风险、不计满足（isSatisfied 返回 false 并给出
 *  DEGRADED_NOT_SATISFIED），就绪与整合门禁都不把降级步骤当满足。 */

import {
  Formation, FormationCheck, FormationStep, dependencySatisfied, findStep,
} from './formation-state.js';

/** EL-06 调度进展 v2 开关名；默认关。 */
export const SCHEDULER_PROGRESS_V2_FLAG = 'SCHEDULER_PROGRESS_V2';

/** 开关判定：未设、空串、'0'、'false'、'off'、'no' 视为关闭，其余视为打开。 */
export function schedulerProgressV2Enabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env[SCHEDULER_PROGRESS_V2_FLAG];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

/** 调度判定选项：显式 progressV2 优先，否则读注入 env（缺省 process.env）。 */
export interface SchedulingOptions {
  readonly progressV2?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const progressV2Of = (options?: SchedulingOptions): boolean =>
  options?.progressV2 ?? schedulerProgressV2Enabled(options?.env ?? process.env);

/** 步骤满足判定结果：DONE 满足；开启 v2 时 DEGRADED 不满足并给出 DEGRADED_NOT_SATISFIED。 */
export type StepSatisfaction =
  | { readonly ok: true; readonly satisfied: true }
  | { readonly ok: false; readonly satisfied: false; readonly code: string; readonly reason: string };

/** 单个步骤是否计入「满足」（EL-06 v2 语义）：DONE 满足；DEGRADED 不计满足并给出原因
 *  DEGRADED_NOT_SATISFIED；其余非终态/失败状态一律不满足。开关关闭时既有调度路径仍走
 *  dependencySatisfied（保持旧行为），本函数只表达新口径。 */
export function isSatisfied(step: Pick<FormationStep, 'state'>): StepSatisfaction {
  if (step.state === 'DONE') return { ok: true, satisfied: true };
  if (step.state === 'DEGRADED') {
    return { ok: false, satisfied: false, code: 'DEGRADED_NOT_SATISFIED', reason: 'DEGRADED_NOT_SATISFIED' };
  }
  return {
    ok: false,
    satisfied: false,
    code: 'STEP_NOT_SATISFIED',
    reason: `STEP_STATE_${step.state}`,
  };
}

/** 依赖满足判定：v2 关闭沿用内核 dependencySatisfied；v2 开启逐个依赖按 isSatisfied 判定，
 *  DEGRADED 依赖记为风险不满足。 */
const dependenciesSatisfied = (formation: Formation, step: FormationStep, options?: SchedulingOptions): boolean => {
  if (!progressV2Of(options)) return dependencySatisfied(formation, step);
  for (const dep of step.dependsOn) {
    const target = findStep(formation, dep);
    if (!target) return false;
    if (!isSatisfied(target).ok) return false;
  }
  return true;
};

/** 就绪步骤：依赖满足（DONE 或 DEGRADED）的 PENDING 步骤，按计划顺序放行，使 runningCount + 放行数 ≤ maxConcurrency。 */
export function readySteps(
  formation: Formation,
  limits: { runningCount: number; maxConcurrency: number },
  options?: SchedulingOptions,
): readonly FormationStep[] {
  const budget = limits.maxConcurrency - limits.runningCount;
  const ready: FormationStep[] = [];
  if (budget <= 0) return ready;
  for (const step of formation.steps) {
    if (ready.length >= budget) break;
    if (step.state !== 'PENDING') continue;
    if (!dependenciesSatisfied(formation, step, options)) continue;
    ready.push(step);
  }
  return ready;
}

/** 汇总供稿输入门禁状态：total 为供稿步骤总数，degradedCount 为获准降级数；
 *  任一非降级供稿未 DONE 即 pending，任一 DONE 供稿依据的草稿修订不等于主笔当前输出修订即 mismatch。 */
const integrationInputs = (
  formation: Formation,
  leadRevision: string | undefined,
): { pending: boolean; mismatch: boolean; degradedCount: number; total: number } => {
  let pending = false;
  let mismatch = false;
  let degradedCount = 0;
  let total = 0;
  for (const step of formation.steps) {
    if (step.kind !== 'contribution') continue;
    total += 1;
    if (step.state === 'DEGRADED') {
      degradedCount += 1;
      continue;
    }
    if (step.state !== 'DONE') {
      pending = true;
      continue;
    }
    if (step.inputRevision !== leadRevision) mismatch = true;
  }
  return { pending, mismatch, degradedCount, total };
};

/** 整合门禁结果：v2 开启时额外可能返回 DEGRADED_NOT_SATISFIED。 */
export type IntegrationCheck =
  | FormationCheck
  | { readonly ok: false; readonly code: 'DEGRADED_NOT_SATISFIED' };

/** 整合门禁（保留既有两参签名与 FormationCheck 返回类型，供既有调用方与测试类型兼容）。 */
export function canIntegrate(
  formation: Formation,
  integrationStepId: string,
): FormationCheck;
/** 整合门禁（可显式注入开关，返回类型含 v2 的 DEGRADED_NOT_SATISFIED）。 */
export function canIntegrate(
  formation: Formation,
  integrationStepId: string,
  options?: SchedulingOptions,
): IntegrationCheck;
/** 整合门禁：开关关闭时保持现状（供稿全部获准降级即放行）；开关开启时降级供稿不计满足，
 *  返回 DEGRADED_NOT_SATISFIED。其余口径不变：缺份/未完成返回等待，过期稿返回不匹配。 */
export function canIntegrate(
  formation: Formation,
  integrationStepId: string,
  options?: SchedulingOptions,
): IntegrationCheck {
  const step = findStep(formation, integrationStepId);
  if (!step || step.kind !== 'integration') return { ok: false, code: 'STEP_NOT_FOUND' };
  const lead = formation.steps.find((item) => item.kind === 'lead');
  const inputs = integrationInputs(formation, lead?.outputRevision);
  if (inputs.total === 0) return { ok: false, code: 'INTEGRATION_INPUTS_PENDING' };
  if (progressV2Of(options)) {
    if (inputs.degradedCount > 0) return { ok: false, code: 'DEGRADED_NOT_SATISFIED' };
  } else if (inputs.degradedCount === inputs.total) {
    return { ok: true };
  }
  if (inputs.pending) return { ok: false, code: 'INTEGRATION_INPUTS_PENDING' };
  if (inputs.mismatch) return { ok: false, code: 'INTEGRATION_REVISION_MISMATCH' };
  return { ok: true };
}
