/** 自主编排规划器（架构 §4.7）：场景只给底线政策，系统 Harness 编排者（platform.orchestrator）
 *  读取全量 ROLE_CARDS_V2 岗位目录后自主选择岗位、步骤与分工；本模块只负责：
 *  1) 组装规划请求（目标 + 场景政策 + 岗位目录 + 预算/独立性约束）；
 *  2) 解析 Harness 提案为规范编排计划（封闭结构、统一谓词登记、步骤预算）；
 *  3) 校验（岗位存在、独立复核岗位与编写岗位分离、预算上限、依赖无环、步骤数上限）；
 *  4) 失败时把校验问题反馈给编排者重规划（有界重试），仍失败即 fail-closed；
 *  5) 供材场景随计划冻结供材/执行分列（沿用 EL-14 冻结口径）。
 *  预算上限与重试次数全部来自场景政策或部署配置（AutonomousPlannerLimits），不在代码里写死缺省值。 */
import { createHash } from 'node:crypto';
import {
  parseOrchestrationPlan,
  type OrchestrationPlan,
  type PlanBudget,
  type PlanStep,
} from '@ec-clinical/platform-runtime';
import {
  isIndependentReviewRole,
  roleCatalogueForPlanner,
  roleHasTrait,
  roleCatalogueHas,
  type RoleCatalogueEntry,
} from '@ec-clinical/platform-knowledge/role-cards';
import { PlatformError } from '../registry.js';
import { validatePlan, CONTROL_GENERATED_PREDICATES } from '../orchestration/plan-validator.js';
import {
  createFrozenRoleContextStrict,
  isFrozenRoleContextError,
  verifyFrozenRoleContextStrict,
  type FrozenOrchestrationPlan,
} from './frozen-role-runtime.js';
import { edcStableDigest } from './edc-build-roles.js';
import type { Scenario } from './scenario-schema.js';

/** 部署配置的规划器上限（全部必需，不设隐式缺省）。 */
export interface AutonomousPlannerLimits {
  readonly maxSteps: number;
  readonly maxTokensPerStep: number;
  readonly maxTotalTokens: number;
  readonly maxStepDurationMs: number;
  readonly maxWallMs: number;
  readonly maxRetries: number;
  readonly maxConcurrency: number;
}

export interface AutonomousPlanRequest {
  readonly workId: string;
  readonly goal: string;
  readonly appId: string;
  readonly scenario: Scenario;
  readonly inputArtifacts: readonly string[];
  readonly roleCatalogue: readonly RoleCatalogueEntry[];
  readonly planId: string;
  readonly planVersion: number;
  readonly feedback?: readonly string[];
}

export interface AutonomousPlanProposer {
  propose(request: AutonomousPlanRequest): Promise<unknown>;
}

export interface AutonomousPlanner {
  plan(input: {
    workId: string;
    goal: string;
    appId: string;
    scenario: Scenario;
    inputArtifacts: readonly string[];
    planId: string;
    planVersion: number;
  }): Promise<{ plan: OrchestrationPlan; rationale?: string; attempts: number }>;
}

export const AUTONOMOUS_PLAN_PROPOSAL_INVALID = 'AUTONOMOUS_PLAN_PROPOSAL_INVALID';
export const AUTONOMOUS_PLAN_INVALID = 'AUTONOMOUS_PLAN_INVALID';
export const AUTONOMOUS_PLANNER_LIMITS_INVALID = 'AUTONOMOUS_PLANNER_LIMITS_INVALID';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const PLAN_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

/** 输入/输出工件名规范化：Harness 可给自然语言描述（如「方案文档(1-Protocal)」），
 *  规范计划合同只收 ASCII 标识符；非标识符确定性转为稳定 ASCII 标签（保留可读前缀+内容摘要），
 *  不拒绝企划、不改变步骤依赖与产出关系。 */
const safeArtifactIdentifier = (raw: string, prefix: string, index: number): string => {
  if (PLAN_IDENTIFIER.test(raw)) return raw;
  const cleaned = raw.normalize('NFKC')
    .replace(/[^A-Za-z0-9._:/-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  const hash = createHash('sha1').update(raw, 'utf8').digest('hex').slice(0, 8);
  const base = cleaned && /^[A-Za-z0-9]/.test(cleaned) ? cleaned : `${prefix}-${index + 1}-${hash}`;
  return base.length <= 160 ? base : base.slice(0, 160);
};

const requirePositive = (limits: AutonomousPlannerLimits, key: keyof AutonomousPlannerLimits): number => {
  const value = limits[key];
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new PlatformError(AUTONOMOUS_PLANNER_LIMITS_INVALID, `${String(key)}=${String(value)}`);
  }
  return value;
};

export function assertPlannerLimits(limits: AutonomousPlannerLimits): void {
  for (const key of ['maxSteps', 'maxTokensPerStep', 'maxTotalTokens', 'maxStepDurationMs', 'maxWallMs', 'maxConcurrency'] as const) {
    requirePositive(limits, key);
  }
  if (!Number.isSafeInteger(limits.maxRetries) || limits.maxRetries < 0) {
    throw new PlatformError(AUTONOMOUS_PLANNER_LIMITS_INVALID, `maxRetries=${String(limits.maxRetries)}`);
  }
}

const PLAN_ATTEMPT_LIMIT = 2;

/** 规划请求：目标 + 场景政策（无固定角色清单）+ 全量岗位目录 + 规划要求。 */
export function buildPlanRequest(input: {
  workId: string;
  goal: string;
  appId: string;
  scenario: Scenario;
  inputArtifacts: readonly string[];
  planId: string;
  planVersion: number;
  feedback?: readonly string[];
}): AutonomousPlanRequest {
  return Object.freeze({
    workId: input.workId,
    goal: input.goal,
    appId: input.appId,
    scenario: input.scenario,
    inputArtifacts: Object.freeze([...input.inputArtifacts]),
    roleCatalogue: roleCatalogueForPlanner(),
    planId: input.planId,
    planVersion: input.planVersion,
    ...(input.feedback && input.feedback.length ? { feedback: Object.freeze([...input.feedback]) } : {}),
  });
}

/** Harness 提案 → 规范编排计划。提案形状：{ rationale?, steps:[{ stepId, roleId, dependsOn?, inputs?, outputs?, responsibility? }], budget? }。
 *  多余键忽略但不参与执行；结构畸形（无步骤/非数组/非对象）抛 AUTONOMOUS_PLAN_PROPOSAL_INVALID。 */
export function planFromProposal(
  proposal: unknown,
  input: { planId: string; version: number; scenario: Scenario; inputArtifacts: readonly string[]; limits: AutonomousPlannerLimits },
): { plan: OrchestrationPlan; rationale?: string } {
  if (!isRecord(proposal)) throw new PlatformError(AUTONOMOUS_PLAN_PROPOSAL_INVALID, 'proposal');
  const rawSteps = proposal.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new PlatformError(AUTONOMOUS_PLAN_PROPOSAL_INVALID, 'steps');
  }
  if (rawSteps.length > input.limits.maxSteps) {
    throw new PlatformError(AUTONOMOUS_PLAN_PROPOSAL_INVALID, `steps>${input.limits.maxSteps}`);
  }
  const scenarioBudget = input.scenario.budget;
  const stepTokens = Math.min(scenarioBudget?.maxTokensPerStep ?? input.limits.maxTokensPerStep, input.limits.maxTokensPerStep);
  const stepDurationMs = Math.min(scenarioBudget?.maxWallMs ?? input.limits.maxStepDurationMs, input.limits.maxStepDurationMs);
  const steps: PlanStep[] = rawSteps.map((raw, index) => {
    if (!isRecord(raw)) throw new PlatformError(AUTONOMOUS_PLAN_PROPOSAL_INVALID, `steps[${index}]`);
    const stepId = raw.stepId;
    const roleId = raw.roleId;
    if (typeof stepId !== 'string' || !stepId.trim()) throw new PlatformError(AUTONOMOUS_PLAN_PROPOSAL_INVALID, `steps[${index}].stepId`);
    if (typeof roleId !== 'string' || !roleId.trim()) throw new PlatformError(AUTONOMOUS_PLAN_PROPOSAL_INVALID, `steps[${index}].roleId`);
    const list = (value: unknown, fallback: readonly string[], prefix: string): string[] => Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item, itemIndex) => safeArtifactIdentifier(item.trim(), prefix, itemIndex))
      : [...fallback].map((item, itemIndex) => safeArtifactIdentifier(item, prefix, itemIndex));
    const dependsOn = list(raw.dependsOn, [], 'dep');
    const inputs = list(raw.inputs, index === 0 ? input.inputArtifacts : [], 'input');
    const outputs = list(raw.outputs, [`output-${stepId}`], 'output');
    return {
      stepId,
      roleId,
      dependsOn,
      inputs,
      outputs,
      alternativeTools: [],
      evidenceRefs: [],
      doneWhen: { predicateIds: [`p-${stepId}`] },
      budget: { tokens: stepTokens, durationMs: stepDurationMs },
      started: false,
    } satisfies PlanStep;
  });
  const budgetSpec = isRecord(proposal.budget) ? proposal.budget : {};
  const bound = (value: unknown, fallback: number, max: number): number =>
    typeof value === 'number' && Number.isSafeInteger(value) ? Math.min(Math.max(value, 1), max) : fallback;
  const budget: PlanBudget = {
    maxSteps: Math.min(input.limits.maxSteps, scenarioBudget?.maxDepth ?? input.limits.maxSteps),
    maxTokens: Math.min(scenarioBudget?.maxTotalTokens ?? input.limits.maxTotalTokens, input.limits.maxTotalTokens),
    maxDurationMs: Math.min(scenarioBudget?.maxWallMs ?? input.limits.maxWallMs, input.limits.maxWallMs),
    maxRetries: input.limits.maxRetries,
    maxConcurrency: bound(budgetSpec.maxConcurrency, Math.min(input.limits.maxConcurrency, steps.length), input.limits.maxConcurrency),
  };
  const plan: OrchestrationPlan = {
    schema: 'dsh.orchestration-plan/1',
    planId: input.planId,
    version: input.version,
    scenarioId: input.scenario.id,
    changeReason: 'autonomous-plan',
    predicateRegistryRevision: CONTROL_GENERATED_PREDICATES,
    steps,
    budget,
  };
  // 供材场景随计划冻结供材/执行分列（EL-14）：供材不得出现在执行步骤。
  let frozen: FrozenOrchestrationPlan = plan;
  if (input.scenario.supplyRoles !== undefined) {
    if (input.scenario.id !== 'edc.build') throw new PlatformError(AUTONOMOUS_PLAN_INVALID, 'supplyRoles');
    const executionRoles = [...new Set(steps.map((step) => step.roleId))];
    const supplier = input.scenario.supplyRoles;
    if (executionRoles.some((roleId) => supplier.includes(roleId))) {
      throw new PlatformError(AUTONOMOUS_PLAN_INVALID, 'supply-role-in-execution');
    }
    try {
      const frozenRoleContext = createFrozenRoleContextStrict({
        scenarioId: input.scenario.id,
        scenarioDigest: stableScenarioDigest(input.scenario),
        supplierRoles: supplier,
        executionRoles,
        planWithoutContext: plan as unknown as Record<string, unknown>,
      });
      frozen = { ...plan, frozenRoleContext };
      verifyFrozenRoleContextStrict(frozen);
    } catch (error) {
      if (isFrozenRoleContextError(error)) {
        throw new PlatformError(AUTONOMOUS_PLAN_INVALID, `frozenRoleContext:${error instanceof Error ? error.message : String(error)}`);
      }
      throw error;
    }
  }
  try {
    const parsed = parseOrchestrationPlan(JSON.parse(JSON.stringify(frozen)));
    const rationale = typeof proposal.rationale === 'string' && proposal.rationale.trim() ? proposal.rationale.trim().slice(0, 2000) : undefined;
    return { plan: parsed, ...(rationale === undefined ? {} : { rationale }) };
  } catch (error) {
    throw new PlatformError(AUTONOMOUS_PLAN_PROPOSAL_INVALID, error instanceof Error ? error.message.slice(0, 300) : 'plan');
  }
}

const stableScenarioDigest = (scenario: Scenario): string =>
  edcStableDigest(JSON.parse(JSON.stringify(scenario)));

/** 自主计划政策校验：岗位目录成员、独立复核分离、预算与步骤上限。返回问题清单（空=通过）。 */
export function validateAutonomousPlanPolicy(
  plan: OrchestrationPlan,
  scenario: Scenario,
  limits: AutonomousPlannerLimits,
): string[] {
  const problems: string[] = [];
  if (plan.steps.length > limits.maxSteps) problems.push(`steps>${limits.maxSteps}`);
  const roleIds = [...new Set(plan.steps.map((step) => step.roleId))];
  const nonCatalogue = roleIds.filter((roleId) => !roleCatalogueHas(roleId));
  if (nonCatalogue.length) problems.push(`role-not-in-catalogue:${nonCatalogue.join(',')}`);
  const platformRoles = roleIds.filter((roleId) => roleHasTrait(roleId, 'platform'));
  if (platformRoles.length) problems.push(`platform-role-in-business-plan:${platformRoles.join(',')}`);
  const reviewerRoles = new Set(roleIds.filter((roleId) => isIndependentReviewRole(roleId)));
  const writingRoles = new Set(roleIds.filter((roleId) => !isIndependentReviewRole(roleId)));
  const constraints = scenario.independenceConstraints;
  if (constraints?.reviewerMustDifferFromWritingRoles || constraints?.reviewerMustBePeerRun) {
    if (reviewerRoles.size === 0) problems.push('independent-review-role-missing');
    for (const reviewer of reviewerRoles) {
      const uses = plan.steps.filter((step) => step.roleId === reviewer).length;
      if (writingRoles.has(reviewer) || uses > 1) problems.push(`reviewer-also-writes:${reviewer}`);
    }
  }
  if (scenario.budget?.maxTotalTokens !== undefined && plan.budget.maxTokens > scenario.budget.maxTotalTokens) {
    problems.push('budget-max-tokens-exceeds-policy');
  }
  if (scenario.budget?.maxWallMs !== undefined && plan.budget.maxDurationMs > scenario.budget.maxWallMs) {
    problems.push('budget-max-duration-exceeds-policy');
  }
  return problems;
}


/** 构造自主编排规划器：propose 失败或计划不合政策时把问题清单反馈给提案方重试，达上限 fail-closed。 */
export function createAutonomousPlanner(options: {
  proposer: AutonomousPlanProposer;
  limits: AutonomousPlannerLimits;
  maxPlanAttempts?: number;
}): AutonomousPlanner {
  assertPlannerLimits(options.limits);
  const maxAttempts = options.maxPlanAttempts ?? PLAN_ATTEMPT_LIMIT;
  return {
    async plan(input) {
      let feedback: string[] = [];
      let lastProblems: string[] = [];
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const request = buildPlanRequest({ ...input, feedback });
        let proposal: unknown;
        try {
          proposal = await options.proposer.propose(request);
        } catch (error) {
          const message = error instanceof Error ? error.message.slice(0, 200) : 'UNKNOWN';
          lastProblems = [`proposer-error:${message}`];
          feedback = lastProblems;
          // 限流（http-429）是窗口级故障：立刻重试只会加重限流，交由上层退避后再规划。
          if (/http-429|rate.?limit|too many requests/i.test(message)) break;
          continue;
        }
        let built: { plan: OrchestrationPlan; rationale?: string };
        try {
          built = planFromProposal(proposal, {
            planId: input.planId,
            version: input.planVersion,
            scenario: input.scenario,
            inputArtifacts: input.inputArtifacts,
            limits: options.limits,
          });
        } catch (error) {
          lastProblems = [error instanceof Error ? error.message.slice(0, 200) : 'PROPOSAL_INVALID'];
          feedback = lastProblems;
          continue;
        }
        const planCheck = validatePlan(built.plan, {
          roleExists: roleCatalogueHas,
          ...(input.scenario.allowedRoles && input.scenario.allowedRoles.length ? { allowedRoles: input.scenario.allowedRoles } : {}),
          ...(input.scenario.inputArtifacts.length ? { scenarioInputArtifacts: input.scenario.inputArtifacts } : {}),
        });
        const policyProblems = validateAutonomousPlanPolicy(built.plan, input.scenario, options.limits);
        const problems = [...planCheck.problems.map((problem) => `${problem.code}:${problem.stepId ?? '-'}`), ...policyProblems];
        if (problems.length === 0) {
          return { plan: built.plan, ...(built.rationale === undefined ? {} : { rationale: built.rationale }), attempts: attempt };
        }
        lastProblems = problems;
        feedback = problems;
      }
      throw new PlatformError(AUTONOMOUS_PLAN_INVALID, lastProblems.join(','));
    },
  };
}

/** 模型提案方配置：支持 OpenAI 兼容 chat/completions 与 Anthropic messages 两种路由格式。 */
export interface ModelPlanProposerConfig {
  readonly format: 'openai-completions' | 'anthropic-messages';
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly proposerId?: string;
}

const PROPOSER_SYSTEM_PROMPT = [
  '你是临床数据 AI 平台（DSH）的系统编排者（platform.orchestrator），负责为一项工作任务自主编排角色与步骤。',
  '你会在用户消息里收到：工作目标（goal）、应用与输入工件类型、场景底线政策（预算、独立性约束、交付物类型）以及全量岗位目录（roleCatalogue，来自平台 ROLE_CARDS_V2）。',
  '请自主判断需要哪些临床/平台岗位、如何分工以及步骤依赖，并只输出一个 JSON 对象，不要输出其他文字。JSON 形状：',
  '{"rationale":"一句话说明分工依据","steps":[{"stepId":"稳定步骤号(字母数字-_)","roleId":"岗位目录里的 id","dependsOn":["上游步骤号"],"inputs":["输入工件名"],"outputs":["输出工件名"],"responsibility":"本步骤职责与交付范围"}],"budget":{"maxConcurrency":1}}',
  '编排规则：',
  '1) roleId 必须来自 roleCatalogue，不得编造岗位；不要使用 traits 含 platform 的平台治理岗位。',
  '2) 步骤图必须无环；拓扑序第一步是主步骤（lead），若需要多人供稿可并行多步再由主步骤整合，最后一步为独立复核（当场景政策要求独立复核时必须有 traits 含 independent-review 的岗位，且该复核岗位不得同时是编写岗位）。',
  '3) outputs 步骤号内唯一、稳定；inputs 引用输入工件名或上游 outputs 名；inputs/outputs 只使用 ASCII 标识符（字母数字._:/-），不要写中文描述或空格。按任务实际需要选最少够用的岗位与步骤，不堆砌不相关岗位。',
  '4) 步骤数、预算不得超过场景政策上限；不需要人工确认，计划将由控制面校验、冻结并审计。',
].join('\n');

const extractJsonObject = (text: string): unknown => {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) throw new PlatformError(AUTONOMOUS_PLAN_PROPOSAL_INVALID, 'no-json-object');
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    throw new PlatformError(AUTONOMOUS_PLAN_PROPOSAL_INVALID, 'json-parse');
  }
};

const plannerUserMessage = (request: AutonomousPlanRequest): string => {
  const scenarioLine = {
    id: request.scenario.id,
    apps: request.scenario.apps,
    inputArtifacts: request.scenario.inputArtifacts,
    deliverables: request.scenario.deliverables,
    budget: request.scenario.budget ?? null,
    independenceConstraints: request.scenario.independenceConstraints ?? null,
    knowledgePolicy: request.scenario.knowledgePolicy ?? null,
    riskLevel: request.scenario.riskLevel,
  };
  return JSON.stringify({
    workId: request.workId,
    appId: request.appId,
    goal: request.goal,
    inputArtifacts: request.inputArtifacts,
    scenarioPolicy: scenarioLine,
    roleCatalogue: request.roleCatalogue,
    ...(request.feedback && request.feedback.length ? { previousPlanProblems: request.feedback } : {}),
  });
};

/** 创建基于部署模型路由的提案方（真实模型调用）；网络/HTTP 失败抛错，由规划器记入重试反馈。 */
export function createModelPlanProposer(config: ModelPlanProposerConfig): AutonomousPlanProposer {
  if (!config.baseUrl.trim() || !config.apiKey.trim() || !config.model.trim()) {
    throw new PlatformError('AUTONOMOUS_PLANNER_MODEL_INVALID', 'baseUrl/apiKey/model');
  }
  const fetchImpl = config.fetchImpl ?? fetch;
  const base = config.baseUrl.replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? 120_000;
  const maxTokens = config.maxTokens ?? 4096;
  return {
    async propose(request) {
      const user = plannerUserMessage(request);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        let text: string;
        if (config.format === 'anthropic-messages') {
          const response = await fetchImpl(`${base}/v1/messages`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-api-key': config.apiKey,
              'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify({
              model: config.model,
              max_tokens: maxTokens,
              system: PROPOSER_SYSTEM_PROMPT,
              messages: [{ role: 'user', content: user }],
            }),
            signal: controller.signal,
          });
          if (!response.ok) throw new Error(`http-${response.status}`);
          const json = await response.json() as { content?: Array<{ type?: string; text?: string }> };
          text = (json.content ?? []).filter((item) => item.type === 'text' && typeof item.text === 'string').map((item) => item.text).join('\n');
        } else {
          const response = await fetchImpl(`${base}/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
            body: JSON.stringify({
              model: config.model,
              max_tokens: maxTokens,
              messages: [
                { role: 'system', content: PROPOSER_SYSTEM_PROMPT },
                { role: 'user', content: user },
              ],
            }),
            signal: controller.signal,
          });
          if (!response.ok) throw new Error(`http-${response.status}`);
          const json = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
          text = json.choices?.[0]?.message?.content ?? '';
        }
        if (!text.trim()) throw new PlatformError(AUTONOMOUS_PLAN_PROPOSAL_INVALID, 'empty-response');
        return extractJsonObject(text);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
