/** 由已登记场景生成编排计划（架构 §4.6）：七种队形各自一个生成函数，入口只按队形分派。
 *  产出的计划必须能过 runtime 的 parseOrchestrationPlan；队形推导沿用 formations.ts 的唯一判定。 */
import {
  createFormation,
  type FormationScenarioInput,
  type OrchestrationPlan,
  type PlanBudget,
  type PlanStep,
} from '@ec-clinical/platform-runtime';
import {
  createFrozenRoleContextStrict,
  hasFrozenRoleContext,
  isFrozenRoleContextError,
  verifyFrozenRoleContextStrict,
  type FrozenOrchestrationPlan,
  type FrozenRoleContextLike,
} from './frozen-role-runtime.js';
import { PlatformError } from '../registry.js';
import {
  EDC_ROLE_MIXED,
  edcStableDigest,
  resolveEdcBuildRoles,
  type EdcBuildRoleResolution,
} from './edc-build-roles.js';
import { formationForScenario, type FormationId } from './formations.js';
import type { Scenario } from './scenario-schema.js';

/** 生成计划的谓词登记修订号：控制面只登记按步骤号派生的完成条件。 */
export const PLAN_FROM_SCENARIO_PREDICATES = 'control-generated/1';

/** 计划预算缺省值：与 runtime formation 测试样例同一口径。 */
export const DEFAULT_PLAN_BUDGET: PlanBudget = {
  maxSteps: 16,
  maxTokens: 100000,
  maxDurationMs: 600000,
  maxRetries: 1,
  maxConcurrency: 4,
};

/** 单步预算缺省值：tokens 与时长取 runtime 样例。 */
export const DEFAULT_STEP_BUDGET: PlanStep['budget'] = { tokens: 1000, durationMs: 60000 };

export const SCENARIO_PLAN_REVIEWER_MISSING = 'SCENARIO_PLAN_REVIEWER_MISSING';
export const SCENARIO_PLAN_EXPERT_MISSING = 'SCENARIO_PLAN_EXPERT_MISSING';
export const SCENARIO_PLAN_FORMATION_UNSUPPORTED = 'SCENARIO_PLAN_FORMATION_UNSUPPORTED';

/** 场景成本上限判定结果：用量或上限未声明时 UNKNOWN，不以 0 顶替。 */
export type ScenarioCostVerdict = 'WITHIN' | 'EXCEEDED' | 'UNKNOWN';

/** 场景成本上限判定：成本或上限未知时给 UNKNOWN；超过上限给 EXCEEDED，恰好等于上限仍算 WITHIN。 */
export function scenarioCostVerdict(cost: number | null, costCap: number | undefined): ScenarioCostVerdict {
  if (cost === null || costCap === undefined) return 'UNKNOWN';
  return cost > costCap ? 'EXCEEDED' : 'WITHIN';
}

/** 非合著队形的岗位由调用方指定；producer/learner 缺省回落到 scenario.requiredRoles[0]。 */
export interface PlanRoleAssignment {
  producerRoleId?: string;
  reviewerRoleId?: string;
  expertRoleId?: string;
  learnerRoleId?: string;
}

export interface PlanFromScenarioInput {
  scenario: Scenario;
  planId: string;
  version: number;
  parentVersion?: number;
  changeReason?: string;
  budget?: Partial<PlanBudget>;
  stepBudget?: { tokens: number; durationMs: number };
  assignment?: PlanRoleAssignment;
}

function fail(code: string, detail: string): never {
  throw new PlatformError(code, detail);
}

/** 取必备角色的首位；场景合同保证非空，这里兜底为不支持的队形声明。 */
const firstRequiredRole = (scenario: Scenario): string => {
  const roleId = (scenario.requiredRoles ?? []).at(0);
  if (roleId === undefined) return fail(SCENARIO_PLAN_FORMATION_UNSUPPORTED, `${scenario.id}:requiredRoles`);
  return roleId;
};

/** 构造单步：工具/证据/完成条件/预算/起始状态一律取统一缺省，保证键集与 runtime 封闭合同一致。 */
const buildStep = (
  stepId: string,
  roleId: string,
  dependsOn: readonly string[],
  inputs: readonly string[],
  outputs: readonly string[],
  stepBudget: PlanStep['budget'],
): PlanStep => ({
  stepId,
  roleId,
  dependsOn,
  inputs,
  outputs,
  alternativeTools: [],
  evidenceRefs: [],
  doneWhen: { predicateIds: [`p-${stepId}`] },
  budget: { ...stepBudget },
  started: false,
});

/** 合著：主笔起草 → 每条供稿一个并行步骤 → 主笔整合 → 有独立复核才出复核。 */
const coauthorSteps = (input: PlanFromScenarioInput, stepBudget: PlanStep['budget']): PlanStep[] => {
  const { scenario } = input;
  const structure = scenario.coauthorStructure;
  if (!structure) return fail(SCENARIO_PLAN_FORMATION_UNSUPPORTED, `${scenario.id}:coauthorStructure`);
  const leadRoleId = structure.leadAuthor.roleId;
  const lead = buildStep('lead', leadRoleId, [], scenario.inputArtifacts, ['lead-draft'], stepBudget);
  const contributions = structure.contributions.map((row, index) => {
    const roleId = row.contributorRoles.at(0);
    if (roleId === undefined) {
      return fail(SCENARIO_PLAN_FORMATION_UNSUPPORTED, `${scenario.id}:contributions[${index}]`);
    }
    const stepId = `contribute-${index + 1}`;
    return buildStep(stepId, roleId, ['lead'], ['lead-draft'], [`contribution-${index + 1}`], stepBudget);
  });
  const integrate = buildStep(
    'integrate',
    leadRoleId,
    contributions.map((step) => step.stepId),
    contributions.flatMap((step) => step.outputs),
    ['integrated-draft'],
    stepBudget,
  );
  const steps = [lead, ...contributions, integrate];
  if (structure.independentReview) {
    steps.push(buildStep(
      'review',
      structure.independentReview.roleId,
      ['integrate'],
      ['integrated-draft'],
      ['review-verdict'],
      stepBudget,
    ));
  }
  return steps;
};

/** 单人直达：一个角色一步完成，产出即场景交付物。 */
const singleDirectSteps = (input: PlanFromScenarioInput, stepBudget: PlanStep['budget']): PlanStep[] => {
  const { scenario, assignment } = input;
  const roleId = assignment?.producerRoleId ?? firstRequiredRole(scenario);
  return [buildStep('execute', roleId, [], scenario.inputArtifacts, scenario.deliverables, stepBudget)];
};

/** 生产—QC：生产者出候选，独立复核出结论；复核岗位必须由调用方显式指定。 */
const productionQcSteps = (input: PlanFromScenarioInput, stepBudget: PlanStep['budget']): PlanStep[] => {
  const { scenario, assignment } = input;
  const reviewerRoleId = assignment?.reviewerRoleId;
  if (reviewerRoleId === undefined) return fail(SCENARIO_PLAN_REVIEWER_MISSING, scenario.id);
  const producerRoleId = assignment?.producerRoleId ?? firstRequiredRole(scenario);
  return [
    buildStep('produce', producerRoleId, [], scenario.inputArtifacts, ['candidate'], stepBudget),
    buildStep('qc-review', reviewerRoleId, ['produce'], ['candidate'], ['review-verdict'], stepBudget),
  ];
};

/** 评审会：每个必备岗位按自己的镜头并行审同一件东西，互不依赖。 */
const reviewBoardSteps = (input: PlanFromScenarioInput, stepBudget: PlanStep['budget']): PlanStep[] => {
  const { scenario } = input;
  return (scenario.requiredRoles ?? []).map((roleId, index) => buildStep(
    `lens-${index + 1}`,
    roleId,
    [],
    scenario.inputArtifacts,
    [`lens-finding-${index + 1}`],
    stepBudget,
  ));
};

/** 接力：必备岗位依次成链，下一步的输入是上一步的产出。 */
const relaySteps = (input: PlanFromScenarioInput, stepBudget: PlanStep['budget']): PlanStep[] => {
  const { scenario } = input;
  const steps: PlanStep[] = [];
  (scenario.requiredRoles ?? []).forEach((roleId, index) => {
    const previous = steps.at(-1);
    steps.push(buildStep(
      `relay-${index + 1}`,
      roleId,
      previous ? [previous.stepId] : [],
      previous ? previous.outputs : scenario.inputArtifacts,
      [`relay-output-${index + 1}`],
      stepBudget,
    ));
  });
  return steps;
};

/** 会诊：提出一个具体问题，专家给结构化意见；专家岗位必须由调用方显式指定。 */
const consultSteps = (input: PlanFromScenarioInput, stepBudget: PlanStep['budget']): PlanStep[] => {
  const { scenario, assignment } = input;
  const expertRoleId = assignment?.expertRoleId;
  if (expertRoleId === undefined) return fail(SCENARIO_PLAN_EXPERT_MISSING, scenario.id);
  const producerRoleId = assignment?.producerRoleId ?? firstRequiredRole(scenario);
  return [
    buildStep('raise', producerRoleId, [], scenario.inputArtifacts, ['question'], stepBudget),
    buildStep('opinion', expertRoleId, ['raise'], ['question'], ['expert-opinion'], stepBudget),
  ];
};

/** 对练：初阶角色出件，专家出件并点评；专家岗位必须由调用方显式指定。 */
const sparringSteps = (input: PlanFromScenarioInput, stepBudget: PlanStep['budget']): PlanStep[] => {
  const { scenario, assignment } = input;
  const expertRoleId = assignment?.expertRoleId;
  if (expertRoleId === undefined) return fail(SCENARIO_PLAN_EXPERT_MISSING, scenario.id);
  const learnerRoleId = assignment?.learnerRoleId ?? firstRequiredRole(scenario);
  return [
    buildStep('novice-piece', learnerRoleId, [], scenario.inputArtifacts, ['novice-draft'], stepBudget),
    buildStep('expert-piece', expertRoleId, ['novice-piece'], ['novice-draft'], ['expert-draft'], stepBudget),
    buildStep('critique', expertRoleId, ['expert-piece'], ['expert-draft'], ['critique'], stepBudget),
  ];
};

/** 按队形分派到各自的生成函数；封闭清单外的队形一律拒绝。 */
const stepsForFormation = (
  formation: FormationId,
  input: PlanFromScenarioInput,
  stepBudget: PlanStep['budget'],
): PlanStep[] => {
  switch (formation) {
    case 'coauthor': return coauthorSteps(input, stepBudget);
    case 'single-direct': return singleDirectSteps(input, stepBudget);
    case 'production-qc': return productionQcSteps(input, stepBudget);
    case 'review-board': return reviewBoardSteps(input, stepBudget);
    case 'relay': return relaySteps(input, stepBudget);
    case 'consult': return consultSteps(input, stepBudget);
    case 'sparring': return sparringSteps(input, stepBudget);
    default: return fail(SCENARIO_PLAN_FORMATION_UNSUPPORTED, formation);
  }
};

/** 计划预算：覆盖缺省值，且 maxSteps 不得小于实际步骤数（不足时抬到步骤数）。 */
const planBudget = (overrides: Partial<PlanBudget> | undefined, stepCount: number): PlanBudget => {
  const merged: PlanBudget = { ...DEFAULT_PLAN_BUDGET, ...overrides };
  return { ...merged, maxSteps: Math.max(merged.maxSteps, stepCount) };
};

/** EL-14：供材/执行分列伴随件（纯重建结果，无缓存、可序列化）。
 *  planKey 是冻结身份键：绑定冻结场景供材声明与计划（planId/version/scenarioId/步骤），
 *  供消费方核对同一性；结果整体深冻结，防止被后续改写。 */
export interface EdcBuildFrozenCompanion extends EdcBuildRoleResolution {
  readonly planKey: string;
}

const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
  }
  return value;
};

/** 不可变场景版本指纹：完整场景对象的规范 JSON 摘要（JSON 往返后同一）。 */
const scenarioVersionDigest = (scenario: Scenario): string =>
  edcStableDigest(JSON.parse(JSON.stringify(scenario)));

/** 由冻结场景声明与真实计划校验供材/执行分列伴随件：只认随计划冻结的 frozenRoleContext，
 *  必须与冻结场景同版（scenario id 与完整场景规范摘要一致）、与真实步骤分列一致；
 *  历史计划无冻结件时不可用现行场景重建（fail-closed），供材不得混入执行步骤。
 *  未声明供材的旧场景返回 undefined，保持兼容。 */
export function edcBuildRolesFrom(scenario: Scenario, plan: OrchestrationPlan): EdcBuildFrozenCompanion | undefined {
  const supplierRoles = scenario.supplyRoles;
  if (supplierRoles === undefined) return undefined;
  if (scenario.id !== 'edc.build') return fail(EDC_ROLE_MIXED, `${scenario.id}:supplyRoles`);
  if (plan.scenarioId !== scenario.id) {
    return fail(EDC_ROLE_MIXED, `${scenario.id}:plan scenario mismatch ${plan.scenarioId}`);
  }
  if (!hasFrozenRoleContext(plan)) {
    return fail(EDC_ROLE_MIXED, `${scenario.id}:frozenRoleContext missing`);
  }
  let context: FrozenRoleContextLike | undefined;
  try {
    context = verifyFrozenRoleContextStrict(plan);
  } catch (error) {
    // 冻结件错配/篡改映射为 EDC_ROLE_MIXED；旧运行时缺能力等显式 PlatformError 原样上抛。
    if (isFrozenRoleContextError(error)) {
      const detail = error instanceof Error ? error.message : String(error);
      return fail(EDC_ROLE_MIXED, `${scenario.id}:frozenRoleContext ${detail}`);
    }
    throw error;
  }
  if (context === undefined) return fail(EDC_ROLE_MIXED, `${scenario.id}:frozenRoleContext missing`);
  const scenarioDigest = scenarioVersionDigest(scenario);
  if (context.scenarioId !== scenario.id || context.scenarioDigest !== scenarioDigest) {
    return fail(EDC_ROLE_MIXED, `${scenario.id}:frozen scenario mismatch`);
  }
  if (context.supplierRoles.length !== supplierRoles.length
    || context.supplierRoles.some((roleId, index) => roleId !== supplierRoles[index])) {
    return fail(EDC_ROLE_MIXED, `${scenario.id}:frozen supplier mismatch`);
  }
  const executionRoles = [...new Set(plan.steps.map((step) => step.roleId))];
  if (executionRoles.length === 0) return fail(EDC_ROLE_MIXED, `${scenario.id}:executionRoles`);
  const resolved = resolveEdcBuildRoles({
    frozenPlan: { scenarioId: scenario.id, supplierRoles: context.supplierRoles, executionRoles: context.executionRoles },
  });
  // 消费校验：解析结果须与冻结件及真实步骤逐项一致，供材不得出现在执行角色中。
  if (resolved.source !== 'frozen-plan'
    || resolved.scenarioId !== scenario.id
    || resolved.supplierRoles.length !== context.supplierRoles.length
    || resolved.supplierRoles.some((roleId, index) => roleId !== context.supplierRoles[index])
    || resolved.executionRoles.length !== context.executionRoles.length
    || resolved.executionRoles.some((roleId, index) => roleId !== context.executionRoles[index])
    || resolved.executionRoles.some((roleId) => context.supplierRoles.includes(roleId))) {
    return fail(EDC_ROLE_MIXED, `${scenario.id}:frozen plan mismatch`);
  }
  const planKey = edcStableDigest({
    scenarioId: scenario.id,
    scenarioDigest,
    supplierRoles: context.supplierRoles,
    planId: plan.planId,
    version: plan.version,
    steps: plan.steps,
  });
  return deepFreeze({ ...resolved, planKey });
}

/** 入口：按场景队形生成计划；计划字段与步骤全部取本模块的固定口径。
 *  ORC-06：场景声明了预算时，单步预算与计划总量上限取场景声明；显式入参仍优先。 */
export function planFromScenario(input: PlanFromScenarioInput): OrchestrationPlan {
  const scenarioBudget = input.scenario.budget;
  const stepBudget = input.stepBudget
    ?? (scenarioBudget === undefined
      ? DEFAULT_STEP_BUDGET
      : { tokens: scenarioBudget.maxTokensPerStep, durationMs: scenarioBudget.maxWallMs });
  const steps = stepsForFormation(
    formationForScenario(input.scenario),
    input,
    stepBudget,
  );
  const budgetOverrides: Partial<PlanBudget> = {
    ...(scenarioBudget === undefined
      ? {}
      : { maxTokens: scenarioBudget.maxTotalTokens, maxDurationMs: scenarioBudget.maxWallMs }),
    ...(input.budget ?? {}),
  };
  const basePlan: OrchestrationPlan = {
    schema: 'dsh.orchestration-plan/1',
    planId: input.planId,
    version: input.version,
    ...(input.parentVersion === undefined ? {} : { parentVersion: input.parentVersion }),
    scenarioId: input.scenario.id,
    ...(input.changeReason === undefined ? {} : { changeReason: input.changeReason }),
    predicateRegistryRevision: PLAN_FROM_SCENARIO_PREDICATES,
    steps,
    budget: planBudget(budgetOverrides, steps.length),
  };
  // 生成时真冻结：声明了供材的场景把场景版本指纹与供材/执行分列随计划冻结（校验与生成分离，
  // 由 runtime 专件 createFrozenRoleContext 生成、verifyFrozenRoleContext 校验）；旧无供材场景不产出。
  let plan: FrozenOrchestrationPlan = basePlan;
  if (input.scenario.supplyRoles !== undefined) {
    if (input.scenario.id !== 'edc.build') return fail(EDC_ROLE_MIXED, `${input.scenario.id}:supplyRoles`);
    const executionRoles = [...new Set(steps.map((step) => step.roleId))];
    if (executionRoles.length === 0) return fail(EDC_ROLE_MIXED, `${input.scenario.id}:executionRoles`);
    try {
      const frozenRoleContext = createFrozenRoleContextStrict({
        scenarioId: input.scenario.id,
        scenarioDigest: scenarioVersionDigest(input.scenario),
        supplierRoles: input.scenario.supplyRoles,
        executionRoles,
        planWithoutContext: basePlan as unknown as Record<string, unknown>,
      });
      plan = { ...basePlan, frozenRoleContext };
    } catch (error) {
      // 冻结件生成被拒映射 EDC_ROLE_MIXED；旧运行时缺能力等显式 PlatformError 原样上抛。
      if (isFrozenRoleContextError(error)) {
        const detail = error instanceof Error ? error.message : String(error);
        return fail(EDC_ROLE_MIXED, `${input.scenario.id}:${detail}`);
      }
      throw error;
    }
  }
  // 生产生成即校验：声明了供材的场景必须能从冻结件验出匹配伴随件，否则 fail-closed。
  const companion = edcBuildRolesFrom(input.scenario, plan);
  if (input.scenario.supplyRoles !== undefined
    && (companion === undefined || companion.scenarioId !== plan.scenarioId || companion.planKey.length === 0)) {
    return fail(EDC_ROLE_MIXED, `${plan.scenarioId}:companion`);
  }
  return plan;
}

/** 建队形入参：可降级供稿步骤 → 补位岗位 roleId（runtime degradeStep 把该值写入 degradedTo）。
 *  补位岗位取供稿行的 arbitrationRole，没有仲裁岗位取主笔 leadAuthor.roleId；说明文字不进此映射。 */
export function formationScenarioInput(
  scenario: Scenario,
  plan: OrchestrationPlan,
): FormationScenarioInput {
  const degradable: Record<string, string> = {};
  const structure = scenario.coauthorStructure;
  if (structure && formationForScenario(scenario) === 'coauthor') {
    const stepIds = new Set(plan.steps.map((step) => step.stepId));
    structure.contributions.forEach((row, index) => {
      const stepId = `contribute-${index + 1}`;
      if (!row.degradable || !stepIds.has(stepId)) return;
      degradable[stepId] = row.arbitrationRole ?? structure.leadAuthor.roleId;
    });
  }
  // 策略型（自主规划）场景没有固定合著结构：按运行时推导的步骤类别，供稿步骤可降级，补位角色取主步骤岗位
  // （与合著模板同一语义：主笔补位供稿并保留缺岗标注）；主步骤/整合/复核不可降级。
  else if (scenario.planningMode === 'autonomous') {
    const formed = createFormation(plan, {
      scenarioId: scenario.id,
      degradable: {},
      maxConcurrency: plan.budget.maxConcurrency,
    });
    const leadRole = formed.steps.find((step) => step.kind === 'lead')?.roleId;
    if (leadRole !== undefined) {
      for (const step of formed.steps) {
        if (step.kind === 'contribution') degradable[step.stepId] = leadRole;
      }
    }
  }
  return {
    scenarioId: scenario.id,
    degradable,
    maxConcurrency: plan.budget.maxConcurrency,
  };
}
