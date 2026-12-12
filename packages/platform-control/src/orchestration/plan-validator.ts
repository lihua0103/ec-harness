/** 控制面计划校验（ORC-01）：模型生成的编排计划在派发前重新校验——版本单调、步骤号唯一、
 *  依赖引用完整且无环、角色在角色目录内；修订号与调用方读到的版本不符（CAS 冲突）拒绝。
 *  纯函数：不读库、不写库，角色是否存在一律经注入的 roleExists 查询，不依赖岗位字典实现。
 *  问题码风格沿用 runtime 的 plan-validate（PLAN_* 常量），一次汇总全部问题而不抛错。 */
import type { OrchestrationPlan, PlanStep } from '@ec-clinical/platform-runtime';

/** 步骤号重复（同一计划里两次出现）。 */
export const PLAN_STEP_ID_DUPLICATE = 'PLAN_STEP_ID_DUPLICATE';
/** 依赖指向计划里不存在的步骤。 */
export const PLAN_UNKNOWN_DEPENDENCY = 'PLAN_UNKNOWN_DEPENDENCY';
/** 步骤依赖成环；detail 带具体环路径。 */
export const PLAN_DEPENDENCY_CYCLE = 'PLAN_DEPENDENCY_CYCLE';
/** 角色字典查无此岗位。 */
export const PLAN_ROLE_UNKNOWN = 'PLAN_ROLE_UNKNOWN';
/** 角色不在场景允许范围（上限）。 */
export const PLAN_ROLE_NOT_ALLOWED = 'PLAN_ROLE_NOT_ALLOWED';
/** 新版本号不大于库中现存最高版本：版本必须严格递增。 */
export const PLAN_VERSION_NOT_MONOTONIC = 'PLAN_VERSION_NOT_MONOTONIC';
/** parentVersion 必须小于 version，且声明了就必须等于库中现存最高版本（版本链不跳级）。 */
export const PLAN_PARENT_VERSION_INVALID = 'PLAN_PARENT_VERSION_INVALID';
/** 调用方读到的修订号与库中最高版本不一致：拒改，什么都不动。 */
export const PLAN_REVISION_CONFLICT = 'PLAN_REVISION_CONFLICT';
/** 步骤声明的证据引用在已知证据集合里查不到（ORC-01）：不得以臆造的引用通过派发。 */
export const PLAN_EVIDENCE_REF_UNKNOWN = 'PLAN_EVIDENCE_REF_UNKNOWN';
/** 控制面生成的谓词登记修订号：此口径下完成条件只能是按步骤号派生的 `p-<stepId>`。 */
export const CONTROL_GENERATED_PREDICATES = 'control-generated/1';
/** 完成条件不在控制面登记的谓词集合内（ORC-01）：控制生成口径下不得自报谓词。 */
export const PLAN_PREDICATE_UNREGISTERED = 'PLAN_PREDICATE_UNREGISTERED';

/** 计划问题码封闭清单。 */
export type PlanProblemCode =
  | typeof PLAN_STEP_ID_DUPLICATE
  | typeof PLAN_UNKNOWN_DEPENDENCY
  | typeof PLAN_DEPENDENCY_CYCLE
  | typeof PLAN_ROLE_UNKNOWN
  | typeof PLAN_ROLE_NOT_ALLOWED
  | typeof PLAN_VERSION_NOT_MONOTONIC
  | typeof PLAN_PARENT_VERSION_INVALID
  | typeof PLAN_REVISION_CONFLICT
  | typeof PLAN_EVIDENCE_REF_UNKNOWN
  | typeof PLAN_PREDICATE_UNREGISTERED;

/** 一条校验问题：code 稳定可对账，detail 给人看，stepId 只在问题定位到步骤时出现。 */
export interface PlanProblem {
  code: PlanProblemCode;
  detail: string;
  stepId?: string;
}

/** 校验上下文：roleExists 是岗位字典查询；allowedRoles 是场景允许角色上限（缺省不设上限）；
 *  currentVersion 是库中该 plan 的现存最高版本；expectedVersion 是调用方读到的修订号（CAS）。
 *  knownEvidenceRefs 是控制面承认的证据集合（已封存输入、场景输入工件等）；给出时才校验证据引用
 *  的存在性，未给出不臆造不拒绝。scenarioInputArtifacts 为场景声明的输入工件，随证据集合一并算可解析。 */
export interface PlanValidationContext {
  roleExists: (roleId: string) => boolean;
  allowedRoles?: readonly string[];
  currentVersion?: number;
  expectedVersion?: number;
  knownEvidenceRefs?: readonly string[];
  scenarioInputArtifacts?: readonly string[];
}

/** 校验结论：ok 等价于 problems 为空，调用方两者都可读。 */
export interface PlanValidationResult {
  ok: boolean;
  problems: readonly PlanProblem[];
}

/** 步骤号唯一性：按出现顺序，第二次及以后出现的步骤号各报一条。 */
const duplicateStepProblems = (steps: readonly PlanStep[]): PlanProblem[] => {
  const seen = new Set<string>();
  const problems: PlanProblem[] = [];
  for (const step of steps) {
    if (seen.has(step.stepId)) {
      problems.push({ code: PLAN_STEP_ID_DUPLICATE, stepId: step.stepId, detail: `步骤号重复 ${step.stepId}` });
    }
    seen.add(step.stepId);
  }
  return problems;
};

/** 依赖引用完整性：每个 dependsOn 都必须命中计划里的步骤号。 */
const unknownDependencyProblems = (steps: readonly PlanStep[]): PlanProblem[] => {
  const known = new Set(steps.map((step) => step.stepId));
  const problems: PlanProblem[] = [];
  for (const step of steps) {
    for (const dependency of step.dependsOn) {
      if (!known.has(dependency)) {
        problems.push({ code: PLAN_UNKNOWN_DEPENDENCY, stepId: step.stepId, detail: `依赖指向不存在的步骤 ${dependency}` });
      }
    }
  }
  return problems;
};

/** 深度优先找环；返回成环路径（如 a -> b -> a），无环返回 undefined。 */
export function findDependencyCycle(plan: OrchestrationPlan): readonly string[] | undefined {
  const byId = new Map(plan.steps.map((step) => [step.stepId, step]));
  const done = new Set<string>();
  const path: string[] = [];
  const onPath = new Set<string>();
  const visit = (stepId: string): string[] | undefined => {
    if (done.has(stepId)) return undefined;
    path.push(stepId);
    onPath.add(stepId);
    const step = byId.get(stepId);
    for (const dependency of step?.dependsOn ?? []) {
      if (!byId.has(dependency)) continue;
      if (onPath.has(dependency)) return [...path.slice(path.indexOf(dependency)), dependency];
      const cycle = visit(dependency);
      if (cycle !== undefined) return cycle;
    }
    path.pop();
    onPath.delete(stepId);
    done.add(stepId);
    return undefined;
  };
  for (const step of plan.steps) {
    const cycle = visit(step.stepId);
    if (cycle !== undefined) return cycle;
  }
  return undefined;
}

/** 无环性：有环只报一条，detail 带环路径供对账。 */
const cycleProblems = (plan: OrchestrationPlan): PlanProblem[] => {
  const cycle = findDependencyCycle(plan);
  if (cycle === undefined) return [];
  return [{ code: PLAN_DEPENDENCY_CYCLE, detail: `步骤依赖成环 ${cycle.join(' -> ')}` }];
};

/** 角色校验：字典查无 → PLAN_ROLE_UNKNOWN；场景设了上限且不在其中 → PLAN_ROLE_NOT_ALLOWED。 */
const roleProblems = (plan: OrchestrationPlan, context: PlanValidationContext): PlanProblem[] => {
  const allowed = context.allowedRoles === undefined ? undefined : new Set(context.allowedRoles);
  const problems: PlanProblem[] = [];
  for (const step of plan.steps) {
    if (!context.roleExists(step.roleId)) {
      problems.push({ code: PLAN_ROLE_UNKNOWN, stepId: step.stepId, detail: `角色不存在 ${step.roleId}` });
    } else if (allowed !== undefined && !allowed.has(step.roleId)) {
      problems.push({ code: PLAN_ROLE_NOT_ALLOWED, stepId: step.stepId, detail: `角色不在允许范围 ${step.roleId}` });
    }
  }
  return problems;
};

/** 版本校验：新版本严格大于现存最高版本；parentVersion 小于 version 且声明时等于现存最高版本；
 *  CAS 冲突（调用方读到的版本不是现存最高版本）单独成码。 */
const versionProblems = (plan: OrchestrationPlan, context: PlanValidationContext): PlanProblem[] => {
  const problems: PlanProblem[] = [];
  if (context.expectedVersion !== undefined && context.currentVersion !== undefined
    && context.expectedVersion !== context.currentVersion) {
    problems.push({
      code: PLAN_REVISION_CONFLICT,
      detail: `修订号冲突 expected=${context.expectedVersion} current=${context.currentVersion}`,
    });
  }
  if (context.currentVersion !== undefined && plan.version <= context.currentVersion) {
    problems.push({
      code: PLAN_VERSION_NOT_MONOTONIC,
      detail: `版本必须严格递增 ${plan.version} <= ${context.currentVersion}`,
    });
  }
  if (plan.parentVersion !== undefined) {
    if (plan.parentVersion >= plan.version) {
      problems.push({
        code: PLAN_PARENT_VERSION_INVALID,
        detail: `parentVersion 必须小于 version ${plan.parentVersion} >= ${plan.version}`,
      });
    } else if (context.currentVersion !== undefined && plan.parentVersion !== context.currentVersion) {
      problems.push({
        code: PLAN_PARENT_VERSION_INVALID,
        detail: `parentVersion 必须是现存最高版本 ${plan.parentVersion} != ${context.currentVersion}`,
      });
    }
  }
  return problems;
};

/** 证据引用存在性（ORC-01）：可解析集合 = 控制面承认的证据 ∪ 场景输入工件 ∪ 计划内步骤号与产出。
 *  只校验计划的证据引用，不要求每个步骤必须引用；未给 knownEvidenceRefs 时不做本项校验。 */
const evidenceProblems = (plan: OrchestrationPlan, context: PlanValidationContext): PlanProblem[] => {
  if (context.knownEvidenceRefs === undefined) return [];
  const resolvable = new Set<string>([
    ...context.knownEvidenceRefs,
    ...(context.scenarioInputArtifacts ?? []),
    ...plan.steps.map((step) => step.stepId),
    ...plan.steps.flatMap((step) => step.outputs),
  ]);
  const problems: PlanProblem[] = [];
  for (const step of plan.steps) {
    for (const ref of step.evidenceRefs) {
      if (!resolvable.has(ref)) {
        problems.push({ code: PLAN_EVIDENCE_REF_UNKNOWN, stepId: step.stepId, detail: `证据引用查无 ${ref}` });
      }
    }
  }
  return problems;
};

/** 完成条件存在性（ORC-01）：控制面生成口径下谓词只能按步骤号派生 `p-<stepId>`；
 *  其他谓词登记修订号没有控制面台账，不臆造校验规则。 */
const predicateProblems = (plan: OrchestrationPlan): PlanProblem[] => {
  if (plan.predicateRegistryRevision !== CONTROL_GENERATED_PREDICATES) return [];
  const problems: PlanProblem[] = [];
  for (const step of plan.steps) {
    const expected = `p-${step.stepId}`;
    if (step.doneWhen.predicateIds.length !== 1 || step.doneWhen.predicateIds[0] !== expected) {
      problems.push({
        code: PLAN_PREDICATE_UNREGISTERED,
        stepId: step.stepId,
        detail: `完成条件须为 ${expected}，实际 ${step.doneWhen.predicateIds.join(',')}`,
      });
    }
  }
  return problems;
};

/** 校验一份计划：汇总全部问题返回（不抛错），problems 为空表示可派发。 */
export function validatePlan(plan: OrchestrationPlan, context: PlanValidationContext): PlanValidationResult {
  const problems = [
    ...versionProblems(plan, context),
    ...duplicateStepProblems(plan.steps),
    ...unknownDependencyProblems(plan.steps),
    ...cycleProblems(plan),
    ...roleProblems(plan, context),
    ...evidenceProblems(plan, context),
    ...predicateProblems(plan),
  ];
  return { ok: problems.length === 0, problems };
}
