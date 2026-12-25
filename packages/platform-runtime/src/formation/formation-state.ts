/** 队形状态内核：类型定义与 createFormation。队形由编排计划与场景信息推导，岗位次序固定为
 *  主笔起草 → 供稿（可并行）→ 主笔整合 → 独立复核；所有更新函数（step-claim / degradation /
 *  finalize）先复制再改写，入参永不变动，结果一律以冻结的新对象返回。 */

import { OrchestrationPlan, PlanStep } from '../orchestration/plan-schema.js';

export type StepKind = 'lead' | 'contribution' | 'integration' | 'review';
export type StepState =
  | 'PENDING' | 'RUNNING' | 'UNKNOWN' | 'DONE' | 'FAILED' | 'CANCELLED' | 'SKIPPED' | 'DEGRADED';
export type StepOutcome = 'DONE' | 'FAILED' | 'UNKNOWN' | 'CANCELLED';

export type FormationErrorCode =
  | 'STEP_NOT_FOUND' | 'STEP_NOT_READY' | 'STEP_SLOT_OCCUPIED' | 'STEP_ATTEMPT_EXHAUSTED'
  | 'STALE_ATTEMPT_SUBMISSION' | 'RESOLUTION_EVIDENCE_REQUIRED' | 'STEP_NOT_UNKNOWN' | 'STEP_NOT_RUNNING'
  | 'INTEGRATION_INPUTS_PENDING' | 'INTEGRATION_REVISION_MISMATCH'
  | 'STEP_NOT_DEGRADABLE' | 'DEGRADATION_NOT_APPROVED' | 'DEGRADATION_NOT_PENDING'
  | 'STEPS_NOT_TERMINAL' | 'REVIEW_STALE' | 'REVIEW_FAILED_NOT_RELEASABLE' | 'SOURCE_LIST_INCOMPLETE';

export interface FormationStep {
  stepId: string;
  roleId: string;
  kind: StepKind;
  dependsOn: readonly string[];
  state: StepState;
  activeRunId?: string;
  attempts: number;
  outputRevision?: string;
  inputRevision?: string;
  degradedTo?: string;
}

/** UNKNOWN 步骤的处置方式：按证据收口为 FAILED（可按重试规则再认领）或 DONE（记输出修订）。 */
export type ResolutionDisposition = 'FAILED' | 'DONE';

/** UNKNOWN 步骤的处置记录：一次按证据的收口对应一条。 */
export interface FormationResolution {
  stepId: string;
  disposition: ResolutionDisposition;
  evidenceRef: string;
}

export interface FormationDegradation {
  stepId: string;
  fromRoleId: string;
  degradedTo: string;
  vacancyNoted: boolean;
}

export interface FormationScenarioInput {
  scenarioId: string;
  degradable: Readonly<Record<string, string>>;
  maxConcurrency: number;
}

export interface Formation {
  scenarioId: string;
  planId: string;
  planVersion: number;
  maxConcurrency: number;
  degradable: Readonly<Record<string, string>>;
  steps: readonly FormationStep[];
  degradations: readonly FormationDegradation[];
  resolutions: readonly FormationResolution[];
  cancelRequested: boolean;
}

export type FormationResult =
  | { ok: true; formation: Formation }
  | { ok: false; code: FormationErrorCode };
export type FormationCheck =
  | { ok: true }
  | { ok: false; code: FormationErrorCode };

export class FormationError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

/** FAL-05：角色步骤只重试一次，两次失败后尝试耗尽、供稿步骤进入待降级。 */
export const MAX_STEP_ATTEMPTS = 2;

export const findStep = (formation: Formation, stepId: string): FormationStep | undefined =>
  formation.steps.find((step) => step.stepId === stepId);

/** 依赖满足：每个依赖步骤为 DONE，或已获准降级（DEGRADED，缺岗已标注、补位生效）。 */
export const dependencySatisfied = (formation: Formation, step: FormationStep): boolean => {
  for (const dep of step.dependsOn) {
    const target = findStep(formation, dep);
    if (!target) return false;
    if (target.state !== 'DONE' && target.state !== 'DEGRADED') return false;
  }
  return true;
};

/** 复制队形（含全部嵌套对象）：更新函数先复制再改写，入参永不变动。 */
export const copyFormation = (formation: Formation): Formation => ({
  ...formation,
  degradable: { ...formation.degradable },
  steps: formation.steps.map((step) => ({ ...step })),
  degradations: formation.degradations.map((record) => ({ ...record })),
  resolutions: formation.resolutions.map((record) => ({ ...record })),
});

/** 冻结队形及其全部嵌套对象；createFormation 与每个更新结果都以冻结对象返回。 */
export const deepFreezeFormation = (formation: Formation): Formation => {
  Object.freeze(formation.degradable);
  for (const step of formation.steps) Object.freeze(step);
  Object.freeze(formation.steps);
  for (const record of formation.degradations) Object.freeze(record);
  Object.freeze(formation.degradations);
  for (const record of formation.resolutions) Object.freeze(record);
  Object.freeze(formation.resolutions);
  Object.freeze(formation);
  return formation;
};

/** 以更新函数替换指定步骤，返回冻结的新队形；原队形不变。 */
export const replaceStep = (
  formation: Formation,
  stepId: string,
  update: (step: FormationStep) => FormationStep,
): Formation => {
  const next = copyFormation(formation);
  next.steps = next.steps.map((step) => (step.stepId === stepId ? update(step) : step));
  return deepFreezeFormation(next);
};

const everyDepSettled = (deps: ReadonlySet<string>, settled: ReadonlySet<string>): boolean => {
  for (const dep of deps) {
    if (!settled.has(dep)) return false;
  }
  return true;
};

/** 稳定拓扑序：并列时按计划内声明顺序；依赖引用未知步骤或成环即 FormationError。 */
const stableTopoOrder = (steps: readonly PlanStep[]): readonly string[] => {
  const known = new Set(steps.map((step) => step.stepId));
  const waiting = steps.map((step) => ({ stepId: step.stepId, deps: new Set(step.dependsOn) }));
  for (const item of waiting) {
    for (const dep of item.deps) {
      if (!known.has(dep)) {
        throw new FormationError('FORMATION_PLAN_DEPENDENCY_UNKNOWN', `步骤 ${item.stepId} 依赖未定义步骤 ${dep}`);
      }
    }
  }
  const order: string[] = [];
  const settled = new Set<string>();
  while (waiting.length > 0) {
    const ready = waiting.filter((item) => everyDepSettled(item.deps, settled));
    if (ready.length === 0) throw new FormationError('FORMATION_PLAN_CYCLIC', '计划依赖图存在环');
    for (const item of ready) {
      settled.add(item.stepId);
      order.push(item.stepId);
    }
    for (const item of ready) {
      waiting.splice(waiting.indexOf(item), 1);
    }
  }
  return order;
};

const requireOrdered = (order: readonly string[], index: number, label: string): string => {
  const value = order[index];
  if (value === undefined) throw new FormationError('FORMATION_PLAN_INVALID', label);
  return value;
};

/** 依队形次序推导岗位：拓扑序首位为主笔、末位为独立复核；复核的供稿上游中拓扑序最后一位为整合，其余为供稿。 */
const inferStepKinds = (steps: readonly PlanStep[], order: readonly string[]): Map<string, StepKind> => {
  const kinds = new Map<string, StepKind>();
  for (const step of steps) kinds.set(step.stepId, 'contribution');
  const byId = new Map(steps.map((step): [string, PlanStep] => [step.stepId, step]));
  const position = new Map(order.map((id, index): [string, number] => [id, index]));
  if (order.length === 1) {
    const only = order[0];
    if (only !== undefined) kinds.set(only, 'lead');
    return kinds;
  }
  const leadId = requireOrdered(order, 0, '拓扑序缺少主笔步骤');
  const reviewId = requireOrdered(order, order.length - 1, '拓扑序缺少复核步骤');
  kinds.set(reviewId, 'review');
  kinds.set(leadId, 'lead');
  const review = byId.get(reviewId);
  let integrationId: string | undefined;
  let best = -1;
  for (const dep of review ? review.dependsOn : []) {
    if (kinds.get(dep) !== 'contribution') continue;
    const at = position.get(dep) ?? -1;
    if (at > best) {
      best = at;
      integrationId = dep;
    }
  }
  if (integrationId === undefined) {
    const previous = order[order.length - 2];
    if (previous !== undefined && kinds.get(previous) === 'contribution') integrationId = previous;
  }
  if (integrationId !== undefined) kinds.set(integrationId, 'integration');
  return kinds;
};

/** 由编排计划与场景信息构造冻结的队形：全部步骤 PENDING、零次尝试、无降级记录、未请求取消。 */
export function createFormation(plan: OrchestrationPlan, scenario: FormationScenarioInput): Formation {
  // 零步骤计划推导不出主笔/复核次序，空队形会绕过全部步骤门禁直达收尾：构造期 fail-closed 拒绝。
  if (plan.steps.length < 1) {
    throw new FormationError('FORMATION_PLAN_INVALID', '计划至少需要一个步骤');
  }
  if (!Number.isSafeInteger(scenario.maxConcurrency) || scenario.maxConcurrency < 1) {
    throw new FormationError('FORMATION_SCENARIO_INVALID', 'maxConcurrency 必须是不小于 1 的整数');
  }
  const known = new Set(plan.steps.map((step) => step.stepId));
  for (const stepId of Object.keys(scenario.degradable)) {
    if (!known.has(stepId)) throw new FormationError('FORMATION_SCENARIO_INVALID', `可降级角色表引用未知步骤 ${stepId}`);
  }
  const order = stableTopoOrder(plan.steps);
  const kinds = inferStepKinds(plan.steps, order);
  const steps: FormationStep[] = plan.steps.map((step) => ({
    stepId: step.stepId,
    roleId: step.roleId,
    kind: kinds.get(step.stepId) ?? 'contribution',
    dependsOn: [...step.dependsOn],
    state: 'PENDING',
    attempts: 0,
  }));
  const formation: Formation = {
    scenarioId: scenario.scenarioId,
    planId: plan.planId,
    planVersion: plan.version,
    maxConcurrency: scenario.maxConcurrency,
    degradable: { ...scenario.degradable },
    steps,
    degradations: [],
    resolutions: [],
    cancelRequested: false,
  };
  return deepFreezeFormation(formation);
}
