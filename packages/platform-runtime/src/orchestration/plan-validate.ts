/** 编排计划的派发前校验：场景注册、角色允许范围、预算上限、依赖无环、谓词归属与自证条件。
 *  每类检查一个小函数，validatePlan 只负责汇总，收集全部问题而不抛错；
 *  explainAdjudicators 给出每个完成条件由哪个注册谓词（机器）判定，供 R07 可解释性验收。 */
import type { OrchestrationPlan, PlanBudget, PlanStep } from './plan-schema.js';

export type PlanProblemCode =
  | 'PLAN_ROLE_NOT_ALLOWED'
  | 'PLAN_BUDGET_EXCEEDED'
  | 'PLAN_DEPENDENCY_CYCLE'
  | 'PLAN_PREDICATE_UNKNOWN'
  | 'PLAN_REQUIRED_PREDICATE_MISSING'
  | 'PLAN_SELF_CERTIFYING_CONDITION'
  | 'PLAN_UNKNOWN_DEPENDENCY';

export interface PlanProblem {
  code: PlanProblemCode;
  stepId?: string;
  detail: string;
}

export interface PlanValidationContext {
  allowedRoles: readonly string[];
  roleExists: (roleId: string) => boolean;
  predicateRegistered: (predicateId: string) => boolean;
  requiredPredicateIds: readonly string[];
  scenarioBudget: PlanBudget;
}

/** 每个完成条件的判定归属：由注册谓词（机器）判定时给出谓词名；未知或仅自述时无归属。 */
export interface PlanAdjudicator {
  stepId: string;
  predicateId: string;
  adjudicatedBy: string | undefined;
}

const roleProblems = (plan: OrchestrationPlan, context: PlanValidationContext): PlanProblem[] => {
  const allowed = new Set(context.allowedRoles);
  const problems: PlanProblem[] = [];
  for (const step of plan.steps) {
    if (!allowed.has(step.roleId)) {
      problems.push({ code: 'PLAN_ROLE_NOT_ALLOWED', stepId: step.stepId, detail: `角色不在允许范围 ${step.roleId}` });
    } else if (!context.roleExists(step.roleId)) {
      problems.push({ code: 'PLAN_ROLE_NOT_ALLOWED', stepId: step.stepId, detail: `角色不存在 ${step.roleId}` });
    }
  }
  return problems;
};

const budgetProblems = (plan: OrchestrationPlan, context: PlanValidationContext): PlanProblem[] => {
  const problems: PlanProblem[] = [];
  const scenario = context.scenarioBudget;
  const over = (label: string, actual: number, cap: number): void => {
    if (actual > cap) problems.push({ code: 'PLAN_BUDGET_EXCEEDED', detail: `${label} 超场景上限 ${actual} > ${cap}` });
  };
  over('budget.maxSteps', plan.budget.maxSteps, scenario.maxSteps);
  over('budget.maxTokens', plan.budget.maxTokens, scenario.maxTokens);
  over('budget.maxDurationMs', plan.budget.maxDurationMs, scenario.maxDurationMs);
  over('budget.maxRetries', plan.budget.maxRetries, scenario.maxRetries);
  over('budget.maxConcurrency', plan.budget.maxConcurrency, scenario.maxConcurrency);
  over('steps.length', plan.steps.length, scenario.maxSteps);
  for (const step of plan.steps) {
    over(`step:${step.stepId}.tokens`, step.budget.tokens, plan.budget.maxTokens);
    over(`step:${step.stepId}.durationMs`, step.budget.durationMs, plan.budget.maxDurationMs);
  }
  return problems;
};

const unknownDependencyProblems = (plan: OrchestrationPlan): PlanProblem[] => {
  const known = new Set(plan.steps.map((step) => step.stepId));
  const problems: PlanProblem[] = [];
  for (const step of plan.steps) {
    for (const dependency of step.dependsOn) {
      if (!known.has(dependency)) {
        problems.push({ code: 'PLAN_UNKNOWN_DEPENDENCY', stepId: step.stepId, detail: `依赖指向不存在的步骤 ${dependency}` });
      }
    }
  }
  return problems;
};

/** 深度优先找环；返回成环路径（如 a -> b -> a），无环返回 undefined。 */
const findCycle = (plan: OrchestrationPlan): string[] | undefined => {
  const byId = new Map(plan.steps.map((step) => [step.stepId, step]));
  const done = new Set<string>();
  const path: string[] = [];
  const onPath = new Set<string>();
  const visit = (step: PlanStep): string[] | undefined => {
    if (done.has(step.stepId)) return undefined;
    path.push(step.stepId);
    onPath.add(step.stepId);
    for (const dependency of step.dependsOn) {
      const next = byId.get(dependency);
      if (next === undefined) continue;
      if (onPath.has(dependency)) {
        return [...path.slice(path.indexOf(dependency)), dependency];
      }
      const cycle = visit(next);
      if (cycle !== undefined) return cycle;
    }
    path.pop();
    onPath.delete(step.stepId);
    done.add(step.stepId);
    return undefined;
  };
  for (const step of plan.steps) {
    const cycle = visit(step);
    if (cycle !== undefined) return cycle;
  }
  return undefined;
};

const dependencyCycleProblems = (plan: OrchestrationPlan): PlanProblem[] => {
  const cycle = findCycle(plan);
  if (cycle === undefined) return [];
  return [{ code: 'PLAN_DEPENDENCY_CYCLE', detail: `步骤依赖成环 ${cycle.join(' -> ')}` }];
};

const predicateProblems = (plan: OrchestrationPlan, context: PlanValidationContext): PlanProblem[] => {
  const problems: PlanProblem[] = [];
  for (const step of plan.steps) {
    for (const predicateId of step.doneWhen.predicateIds) {
      if (!context.predicateRegistered(predicateId)) {
        problems.push({ code: 'PLAN_PREDICATE_UNKNOWN', stepId: step.stepId, detail: `谓词未在版本 ${plan.predicateRegistryRevision} 注册 ${predicateId}` });
      }
    }
  }
  return problems;
};

const requiredPredicateProblems = (plan: OrchestrationPlan, context: PlanValidationContext): PlanProblem[] => {
  const declared = new Set(plan.steps.flatMap((step) => [...step.doneWhen.predicateIds]));
  const problems: PlanProblem[] = [];
  for (const predicateId of context.requiredPredicateIds) {
    if (!declared.has(predicateId)) {
      problems.push({ code: 'PLAN_REQUIRED_PREDICATE_MISSING', detail: `缺少必检谓词 ${predicateId}` });
    }
  }
  return problems;
};

const selfCertifyingProblems = (plan: OrchestrationPlan): PlanProblem[] => {
  const problems: PlanProblem[] = [];
  for (const step of plan.steps) {
    const ownOutputs = new Set(step.outputs);
    const selfDeclared = step.doneWhen.predicateIds.filter((predicateId) => ownOutputs.has(predicateId));
    if (selfDeclared.length > 0 && selfDeclared.length === step.doneWhen.predicateIds.length) {
      problems.push({ code: 'PLAN_SELF_CERTIFYING_CONDITION', stepId: step.stepId, detail: `完成条件只用本步输出自证 ${selfDeclared.join(', ')}` });
    }
  }
  return problems;
};

/** 派发前校验一份编排计划：汇总全部问题返回（不抛错），空数组表示可派发。 */
export function validatePlan(plan: OrchestrationPlan, context: PlanValidationContext): PlanProblem[] {
  return [
    ...roleProblems(plan, context),
    ...budgetProblems(plan, context),
    ...unknownDependencyProblems(plan),
    ...dependencyCycleProblems(plan),
    ...predicateProblems(plan, context),
    ...requiredPredicateProblems(plan, context),
    ...selfCertifyingProblems(plan),
  ];
}

/** 解释每个步骤每个完成条件由谁判定：归属是注册谓词名；未知谓词或仅本步输出自证的没有机器归属。 */
export function explainAdjudicators(plan: OrchestrationPlan, context: PlanValidationContext): PlanAdjudicator[] {
  const adjudicators: PlanAdjudicator[] = [];
  for (const step of plan.steps) {
    const ownOutputs = new Set(step.outputs);
    for (const predicateId of step.doneWhen.predicateIds) {
      const machineVerified = context.predicateRegistered(predicateId) && !ownOutputs.has(predicateId);
      adjudicators.push({
        stepId: step.stepId,
        predicateId,
        adjudicatedBy: machineVerified ? predicateId : undefined,
      });
    }
  }
  return adjudicators;
}
