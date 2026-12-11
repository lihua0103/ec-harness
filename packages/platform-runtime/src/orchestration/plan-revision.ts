/** 重规划修订与重出预算：新计划必须引用现有计划版本、带触发观察与变更原因；
 *  仅未启动步骤可改，已启动步骤保持原文；新版本 = 旧版本 + 1，parentVersion 指回旧版；
 *  修订结果本身也要过 validatePlan。非法计划最多重出两次，之后只走已验合约的保守队形。 */
import type { OrchestrationPlan, PlanStep } from './plan-schema.js';
import { OrchestrationPlanError } from './plan-schema.js';
import { validatePlan, type PlanProblem, type PlanValidationContext } from './plan-validate.js';

export interface PlanRevisionRequest {
  triggerObservationRef: string;
  changeReason: string;
  affectedStepIds: readonly string[];
  /** 提供时对修订结果再跑一次 validatePlan；有问题抛 PLAN_REVISION_INVALID。 */
  context?: PlanValidationContext;
}

/** 非法计划重出上限：达到后不再接受新的重出，只能切换到已验合约的保守队形。 */
export const MAX_PLAN_REISSUES = 2;

const revisionError = (code: string, detail: string): OrchestrationPlanError =>
  new OrchestrationPlanError(code, detail);

/** 步骤正文的稳定签名（不含 started 标志）：字段一致即视为未改动。 */
const stepSignature = (step: PlanStep): string => {
  const sorted = (values: readonly string[]): string => [...values].sort().join('|');
  return [
    step.roleId,
    sorted(step.dependsOn), sorted(step.inputs), sorted(step.outputs),
    sorted(step.alternativeTools), sorted(step.evidenceRefs), sorted(step.doneWhen.predicateIds),
    String(step.budget.tokens), String(step.budget.durationMs),
  ].join('#');
};

/** 版本引用：proposal 必须声明自己基于 current.version（parentVersion），且属于同一 planId。 */
const assertReferencesCurrent = (current: OrchestrationPlan, proposal: OrchestrationPlan): void => {
  if (proposal.planId !== current.planId || proposal.parentVersion !== current.version) {
    throw revisionError('PLAN_VERSION_CONFLICT',
      `proposal 基于 ${proposal.parentVersion ?? '无'}，但现有计划版本是 ${current.version}`);
  }
};

/** 变更原因：触发观察与变更原因缺一不可。 */
const assertRevisionReason = (request: PlanRevisionRequest): void => {
  if (!request.triggerObservationRef.trim() || !request.changeReason.trim()) {
    throw revisionError('PLAN_REVISION_REASON_MISSING', '修订必须带触发观察与变更原因');
  }
};

/** 不可变规则：已启动步骤在 proposal 里必须原样保留；新步骤不得宣称已启动；受影响步骤必须是未启动步骤。 */
const assertStartedStepsImmutable = (current: OrchestrationPlan, proposal: OrchestrationPlan, affectedStepIds: readonly string[]): void => {
  const proposed = new Map(proposal.steps.map((step) => [step.stepId, step]));
  for (const step of current.steps) {
    if (!step.started) continue;
    const revised = proposed.get(step.stepId);
    if (revised === undefined || stepSignature(revised) !== stepSignature(step)) {
      throw revisionError('PLAN_STARTED_STEP_IMMUTABLE', `已启动步骤不可改 ${step.stepId}`);
    }
  }
  const existing = new Set(current.steps.map((step) => step.stepId));
  for (const step of proposal.steps) {
    if (!existing.has(step.stepId) && step.started) {
      throw revisionError('PLAN_STARTED_STEP_IMMUTABLE', `新增步骤不得标记已启动 ${step.stepId}`);
    }
  }
  for (const stepId of affectedStepIds) {
    const currentStep = current.steps.find((step) => step.stepId === stepId);
    if (currentStep === undefined) {
      throw revisionError('PLAN_REVISION_INVALID', `受影响步骤不存在 ${stepId}`);
    }
    if (currentStep.started) {
      throw revisionError('PLAN_STARTED_STEP_IMMUTABLE', `受影响步骤已启动 ${stepId}`);
    }
  }
};

/** 未启动步骤按 proposal 重建并强制 started=false；已启动步骤逐字段沿用 current，保证不可变。 */
const mergeSteps = (current: OrchestrationPlan, proposal: OrchestrationPlan): PlanStep[] =>
  proposal.steps.map((step) => {
    const previous = current.steps.find((candidate) => candidate.stepId === step.stepId);
    if (previous !== undefined && previous.started) return { ...previous };
    return { ...step, started: false };
  });

const assertRevisionValid = (revised: OrchestrationPlan, context: PlanValidationContext): void => {
  const problems: readonly PlanProblem[] = validatePlan(revised, context);
  if (problems.length > 0) {
    const detail = problems.map((problem) => `${problem.code}: ${problem.detail}`).join('; ');
    throw revisionError('PLAN_REVISION_INVALID', `修订未通过派发前校验 ${detail}`);
  }
};

/** 依据现有计划生成下一版修订：校验版本引用、变更原因与不可变步骤；提供 context 时再过一遍派发前校验。
 *  返回全新对象，不改动 current 或 proposal。 */
export function revisePlan(
  current: OrchestrationPlan,
  proposal: OrchestrationPlan,
  request: PlanRevisionRequest,
): OrchestrationPlan {
  assertReferencesCurrent(current, proposal);
  assertRevisionReason(request);
  assertStartedStepsImmutable(current, proposal, request.affectedStepIds);
  const revised: OrchestrationPlan = {
    schema: current.schema,
    planId: current.planId,
    version: current.version + 1,
    parentVersion: current.version,
    scenarioId: current.scenarioId,
    triggerObservationRef: request.triggerObservationRef,
    changeReason: request.changeReason,
    predicateRegistryRevision: proposal.predicateRegistryRevision,
    steps: mergeSteps(current, proposal),
    budget: { ...proposal.budget },
  };
  if (request.context !== undefined) assertRevisionValid(revised, request.context);
  return revised;
}

/** 非法计划重出预算：invalidReissues 达到上限（默认 2）即抛 PLAN_REISSUE_LIMIT。 */
export function assertReissueAllowed(invalidReissues: number, max: number = MAX_PLAN_REISSUES): void {
  if (!Number.isSafeInteger(invalidReissues) || invalidReissues < 0) {
    throw revisionError('PLAN_REISSUE_LIMIT', `重出计数非法 ${String(invalidReissues)}`);
  }
  if (invalidReissues >= max) {
    throw revisionError('PLAN_REISSUE_LIMIT', `非法计划已重出 ${invalidReissues} 次，之后仅可走已验合约的保守队形`);
  }
}
