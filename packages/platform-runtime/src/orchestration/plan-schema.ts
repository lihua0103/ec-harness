/** 编排计划的结构化定义与解析：有版本、列步骤/角色/依赖/备选工具/证据引用/完成条件及预算。
 *  解析是封闭的（未知键即错、逐字段校验、步骤号去重）；只提供对象与解析，不做场景校验——
 *  场景、角色范围、预算上限、无环、谓词归属属派发前校验，见 plan-validate.ts。
 *  冻结角色上下文（frozenRoleContext）为可选字段：旧计划无此键解析不变，有则须过专件校验。 */
import {
  FrozenRoleContextError,
  verifyFrozenRoleContext,
  type FrozenRoleContext,
} from './frozen-role-context.js';

export {
  createFrozenRoleContext,
  parseFrozenRoleContext,
  verifyFrozenRoleContext,
  frozenRoleContextDigest,
  frozenCanonicalJson,
  FrozenRoleContextError,
  FROZEN_ROLE_CONTEXT_SCHEMA,
  FROZEN_ROLE_SOURCE,
  FROZEN_ROLE_CONTEXT_ERROR,
  FROZEN_SUPPLIER_ROLE_ALIASES,
  type FrozenRoleContext,
  type FrozenRoleContextInput,
} from './frozen-role-context.js';

export interface PlanStepBudget {
  tokens: number;
  durationMs: number;
}

export interface PlanStep {
  stepId: string;
  roleId: string;
  dependsOn: readonly string[];
  inputs: readonly string[];
  outputs: readonly string[];
  alternativeTools: readonly string[];
  evidenceRefs: readonly string[];
  doneWhen: { predicateIds: readonly string[] };
  budget: PlanStepBudget;
  started: boolean;
}

export interface PlanBudget {
  maxSteps: number;
  maxTokens: number;
  maxDurationMs: number;
  maxRetries: number;
  maxConcurrency: number;
}

export interface OrchestrationPlan {
  schema: 'dsh.orchestration-plan/1';
  planId: string;
  version: number;
  parentVersion?: number;
  scenarioId: string;
  triggerObservationRef?: string;
  changeReason?: string;
  predicateRegistryRevision: string;
  steps: readonly PlanStep[];
  budget: PlanBudget;
  /** 可选冻结角色上下文（dsh.frozen-role-context/1）：仅声明供材的场景随计划冻结；旧计划无此键。 */
  frozenRoleContext?: FrozenRoleContext;
}

export class OrchestrationPlanError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

export const ORCHESTRATION_PLAN_SCHEMA = 'dsh.orchestration-plan/1';

const PLAN_KEYS = new Set([
  'schema', 'planId', 'version', 'parentVersion', 'scenarioId',
  'triggerObservationRef', 'changeReason', 'predicateRegistryRevision', 'steps', 'budget',
  'frozenRoleContext',
]);
const STEP_KEYS = new Set([
  'stepId', 'roleId', 'dependsOn', 'inputs', 'outputs',
  'alternativeTools', 'evidenceRefs', 'doneWhen', 'budget', 'started',
]);
const PLAN_BUDGET_KEYS = new Set(['maxSteps', 'maxTokens', 'maxDurationMs', 'maxRetries', 'maxConcurrency']);
const STEP_BUDGET_KEYS = new Set(['tokens', 'durationMs']);
const DONE_WHEN_KEYS = new Set(['predicateIds']);

const invalid = (detail: string): OrchestrationPlanError =>
  new OrchestrationPlanError('ORCHESTRATION_PLAN_INVALID', detail);

const identifier = (value: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const assertClosedKeys = (value: Record<string, unknown>, allowed: Set<string>, label: string): void => {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw invalid(`${label} 含未知键 ${key}`);
  }
};

const parseIdentifier = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !identifier(value)) throw invalid(`${label} 非法: ${String(value)}`);
  return value;
};

const parseIdentifierList = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value)) throw invalid(`${label} 必须是数组`);
  return value.map((item, index) => parseIdentifier(item, `${label}[${index}]`));
};

const parseCount = (value: unknown, label: string, minimum: number): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw invalid(`${label} 必须是不小于 ${minimum} 的整数: ${String(value)}`);
  }
  return value;
};

const parsePositiveVersion = (value: unknown, label: string): number => parseCount(value, label, 1);

const parseOptionalVersion = (value: unknown, label: string): number | undefined => {
  if (value === undefined) return undefined;
  return parsePositiveVersion(value, label);
};

const parseOptionalText = (value: unknown, label: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw invalid(`${label} 必须是非空文案`);
  return value;
};

const parseStepBudget = (value: unknown, label: string): PlanStepBudget => {
  if (!isPlainObject(value)) throw invalid(`${label} 不是对象`);
  assertClosedKeys(value, STEP_BUDGET_KEYS, label);
  return {
    tokens: parseCount(value.tokens, `${label}.tokens`, 1),
    durationMs: parseCount(value.durationMs, `${label}.durationMs`, 1),
  };
};

const parseDoneWhen = (value: unknown, label: string): { predicateIds: readonly string[] } => {
  if (!isPlainObject(value)) throw invalid(`${label} 不是对象`);
  assertClosedKeys(value, DONE_WHEN_KEYS, label);
  const predicateIds = parseIdentifierList(value.predicateIds, `${label}.predicateIds`);
  if (predicateIds.length === 0) throw invalid(`${label}.predicateIds 不得为空`);
  return { predicateIds };
};

const parseStep = (value: unknown, index: number): PlanStep => {
  const label = `steps[${index}]`;
  if (!isPlainObject(value)) throw invalid(`${label} 不是对象`);
  assertClosedKeys(value, STEP_KEYS, label);
  if (typeof value.started !== 'boolean') throw invalid(`${label}.started 必须是布尔值`);
  return {
    stepId: parseIdentifier(value.stepId, `${label}.stepId`),
    roleId: parseIdentifier(value.roleId, `${label}.roleId`),
    dependsOn: parseIdentifierList(value.dependsOn, `${label}.dependsOn`),
    inputs: parseIdentifierList(value.inputs, `${label}.inputs`),
    outputs: parseIdentifierList(value.outputs, `${label}.outputs`),
    alternativeTools: parseIdentifierList(value.alternativeTools, `${label}.alternativeTools`),
    evidenceRefs: parseIdentifierList(value.evidenceRefs, `${label}.evidenceRefs`),
    doneWhen: parseDoneWhen(value.doneWhen, `${label}.doneWhen`),
    budget: parseStepBudget(value.budget, `${label}.budget`),
    started: value.started,
  };
};

const parsePlanBudget = (value: unknown): PlanBudget => {
  if (!isPlainObject(value)) throw invalid('budget 不是对象');
  assertClosedKeys(value, PLAN_BUDGET_KEYS, 'budget');
  return {
    maxSteps: parseCount(value.maxSteps, 'budget.maxSteps', 1),
    maxTokens: parseCount(value.maxTokens, 'budget.maxTokens', 1),
    maxDurationMs: parseCount(value.maxDurationMs, 'budget.maxDurationMs', 1),
    maxRetries: parseCount(value.maxRetries, 'budget.maxRetries', 0),
    maxConcurrency: parseCount(value.maxConcurrency, 'budget.maxConcurrency', 1),
  };
};

const parseSteps = (value: unknown): PlanStep[] => {
  if (!Array.isArray(value)) throw invalid('steps 必须是数组');
  if (value.length === 0) throw invalid('steps 不得为空');
  const steps = value.map((item, index) => parseStep(item, index));
  const seen = new Set<string>();
  for (const step of steps) {
    if (seen.has(step.stepId)) throw invalid(`步骤号重复 ${step.stepId}`);
    seen.add(step.stepId);
  }
  return steps;
};

/** 解析并校验一份编排计划：封闭键、逐字段校验、步骤号唯一；不合法抛 ORCHESTRATION_PLAN_INVALID。 */
export function parseOrchestrationPlan(value: unknown): OrchestrationPlan {
  if (!isPlainObject(value)) throw invalid('编排计划必须是对象');
  assertClosedKeys(value, PLAN_KEYS, '编排计划');
  if (value.schema !== ORCHESTRATION_PLAN_SCHEMA) {
    throw invalid(`schema 必须是 ${ORCHESTRATION_PLAN_SCHEMA}`);
  }
  const version = parsePositiveVersion(value.version, 'version');
  const parentVersion = parseOptionalVersion(value.parentVersion, 'parentVersion');
  const base: OrchestrationPlan = {
    schema: ORCHESTRATION_PLAN_SCHEMA,
    planId: parseIdentifier(value.planId, 'planId'),
    version,
    parentVersion,
    scenarioId: parseIdentifier(value.scenarioId, 'scenarioId'),
    triggerObservationRef: parseOptionalText(value.triggerObservationRef, 'triggerObservationRef'),
    changeReason: parseOptionalText(value.changeReason, 'changeReason'),
    predicateRegistryRevision: parseIdentifier(value.predicateRegistryRevision, 'predicateRegistryRevision'),
    steps: parseSteps(value.steps),
    budget: parsePlanBudget(value.budget),
  };
  if (value.frozenRoleContext === undefined) return base;
  let frozenRoleContext: FrozenRoleContext;
  try {
    const verified = verifyFrozenRoleContext({ ...base, frozenRoleContext: value.frozenRoleContext });
    if (verified === undefined) throw new FrozenRoleContextError('FROZEN_ROLE_CONTEXT_INVALID', 'missing');
    frozenRoleContext = verified;
  } catch (error) {
    if (error instanceof FrozenRoleContextError) throw invalid(`frozenRoleContext: ${error.message}`);
    throw error;
  }
  return { ...base, frozenRoleContext };
}
