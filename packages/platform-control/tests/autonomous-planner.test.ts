// 自主编排规划器：场景政策 + 全量岗位目录 → Harness 提案 → 规范计划 → 政策校验与重规划；
// 模型提案方两种路由格式的请求/响应解析（假 fetch，无网络）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOrchestrationPlan } from '@ec-clinical/platform-runtime';
import { roleCatalogueForPlanner } from '@ec-clinical/platform-knowledge/role-cards';
import { SCENARIOS_V1 } from '../src/scenarios/scenarios.v1.js';
import { PlatformError } from '../src/registry.js';
import {
  AUTONOMOUS_PLAN_INVALID,
  AUTONOMOUS_PLAN_PROPOSAL_INVALID,
  buildPlanRequest,
  createAutonomousPlanner,
  createModelPlanProposer,
  planFromProposal,
  validateAutonomousPlanPolicy,
  type AutonomousPlannerLimits,
} from '../src/scenarios/autonomous-planner.js';
import { createPlannerFromDeploymentConfig } from '../src/scenarios/planner-config.js';
import { formationKindOfPlan } from '../src/scenarios/formations.js';
import { formationScenarioInput } from '../src/scenarios/plan-from-scenario.js';

const limits: AutonomousPlannerLimits = {
  maxSteps: 10,
  maxTokensPerStep: 200000,
  maxTotalTokens: 2000000,
  maxStepDurationMs: 3600000,
  maxWallMs: 7200000,
  maxRetries: 1,
  maxConcurrency: 4,
};
const scenario = SCENARIOS_V1.find((item) => item.id === 'dvp.produce');
if (!scenario) throw new Error('dvp.produce policy scenario missing');

const validProposal = () => ({
  rationale: '主笔 + 供稿 + 独立复核',
  steps: [
    { stepId: 'lead', roleId: 'clinical.dm-programmer', dependsOn: [], inputs: ['dvp_check_sheet'], outputs: ['lead-draft'] },
    { stepId: 'contribute-1', roleId: 'clinical.dm', dependsOn: ['lead'], inputs: ['lead-draft'], outputs: ['contribution-1'] },
    { stepId: 'contribute-2', roleId: 'clinical.dbd', dependsOn: ['lead'], inputs: ['lead-draft'], outputs: ['contribution-2'] },
    { stepId: 'integrate', roleId: 'clinical.dm-programmer', dependsOn: ['contribute-1', 'contribute-2'], inputs: ['contribution-1', 'contribution-2'], outputs: ['integrated-draft'] },
    { stepId: 'review', roleId: 'clinical.qc', dependsOn: ['integrate'], inputs: ['integrated-draft'], outputs: ['review-verdict'] },
  ],
  budget: { maxConcurrency: 2 },
});

test('policy-only scenario carries no fixed role list or coauthor structure', () => {
  assert.equal(scenario.planningMode, 'autonomous');
  assert.equal(scenario.requiredRoles, undefined);
  assert.equal(scenario.allowedRoles, undefined);
  assert.equal(scenario.coauthorStructure, undefined);
  assert.ok(scenario.independenceConstraints?.reviewerMustBePeerRun);
  const request = buildPlanRequest({ workId: 'w1', goal: '生成 DVP', appId: 'ec.dvp', scenario, inputArtifacts: scenario.inputArtifacts, planId: 'p1', planVersion: 1 });
  assert.equal(request.roleCatalogue.length, roleCatalogueForPlanner().length);
  assert.equal(request.feedback, undefined);
});

test('proposal becomes a valid plan; policy check requires independent review and forbids platform roles', () => {
  const { plan } = planFromProposal(validProposal(), { planId: 'p1', version: 1, scenario, inputArtifacts: scenario.inputArtifacts, limits });
  const parsed = parseOrchestrationPlan(JSON.parse(JSON.stringify(plan)));
  assert.equal(parsed.steps.length, 5);
  assert.equal(parsed.budget.maxTokens, 2000000);
  assert.equal(parsed.budget.maxConcurrency, 2);
  assert.equal(parsed.steps[0]?.budget.tokens, 200000);
  assert.equal(formationKindOfPlan(parsed), 'coauthor');
  assert.deepEqual(validateAutonomousPlanPolicy(parsed, scenario, limits), []);

  const noReview = validProposal();
  noReview.steps = noReview.steps.slice(0, 4);
  const builtNoReview = planFromProposal(noReview, { planId: 'p2', version: 1, scenario, inputArtifacts: scenario.inputArtifacts, limits }).plan;
  assert.ok(validateAutonomousPlanPolicy(builtNoReview, scenario, limits).includes('independent-review-role-missing'));

  const platformRole = validProposal();
  platformRole.steps[0] = { ...platformRole.steps[0], roleId: 'platform.knowledge-engineer' };
  const builtPlatform = planFromProposal(platformRole, { planId: 'p3', version: 1, scenario, inputArtifacts: scenario.inputArtifacts, limits }).plan;
  assert.ok(validateAutonomousPlanPolicy(builtPlatform, scenario, limits).some((item) => item.startsWith('platform-role-in-business-plan')));

  const reviewerAlsoWrites = validProposal();
  reviewerAlsoWrites.steps[1] = { ...reviewerAlsoWrites.steps[1], roleId: 'clinical.qc' };
  const builtWriterReviewer = planFromProposal(reviewerAlsoWrites, { planId: 'p4', version: 1, scenario, inputArtifacts: scenario.inputArtifacts, limits }).plan;
  assert.ok(validateAutonomousPlanPolicy(builtWriterReviewer, scenario, limits).includes('reviewer-also-writes:clinical.qc'));

  assert.throws(
    () => planFromProposal({ steps: [] }, { planId: 'p5', version: 1, scenario, inputArtifacts: scenario.inputArtifacts, limits }),
    (error: unknown) => error instanceof PlatformError && error.code === AUTONOMOUS_PLAN_PROPOSAL_INVALID,
  );
});

test('autonomous plan marks contribution steps degradable to the lead role (no fixed coauthor template needed)', () => {
  const { plan } = planFromProposal(validProposal(), { planId: 'p-deg', version: 1, scenario, inputArtifacts: scenario.inputArtifacts, limits });
  const input = formationScenarioInput(scenario, plan);
  assert.deepEqual(input.degradable, {
    'contribute-1': 'clinical.dm-programmer',
    'contribute-2': 'clinical.dm-programmer',
  });
});

test('non-ASCII inputs/outputs from the Harness are normalized to stable ASCII identifiers', () => {
  const proposal = validProposal();
  proposal.steps[0] = {
    stepId: 'lead', roleId: 'clinical.dm-programmer', dependsOn: [],
    inputs: ['方案文档(1-Protocal)', 'als_form_visit_matrix'], outputs: ['DVP 初稿（主笔）'],
  };
  const { plan } = planFromProposal(proposal, { planId: 'p-ascii', version: 1, scenario, inputArtifacts: scenario.inputArtifacts, limits });
  const parsed = parseOrchestrationPlan(JSON.parse(JSON.stringify(plan)));
  const ident = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
  for (const item of [...(parsed.steps[0]?.inputs ?? []), ...(parsed.steps[0]?.outputs ?? [])]) assert.match(item, ident);
  assert.equal(parsed.steps[0]?.inputs[1], 'als_form_visit_matrix');
  assert.equal(parsed.steps[0]?.inputs.length, 2);
  assert.equal(parsed.steps[0]?.outputs.length, 1);
  assert.equal(validateAutonomousPlanPolicy(parsed, scenario, limits).length, 0);
});

test('planner feeds validation problems back to the proposer and fails closed after max attempts', async () => {
  const requests: Array<{ feedback?: readonly string[] }> = [];
  let calls = 0;
  const planner = createAutonomousPlanner({
    limits,
    proposer: {
      async propose(request) {
        requests.push({ ...(request.feedback ? { feedback: request.feedback } : {}) });
        calls += 1;
        if (calls === 1) {
          const bad = validProposal();
          bad.steps = bad.steps.slice(0, 4);
          return bad;
        }
        return validProposal();
      },
    },
  });
  const outcome = await planner.plan({
    workId: 'w2', goal: '生成 DVP', appId: 'ec.dvp', scenario, inputArtifacts: scenario.inputArtifacts, planId: 'plan-auto', planVersion: 1,
  });
  assert.equal(outcome.attempts, 2);
  assert.equal(calls, 2);
  assert.deepEqual(requests[1]?.feedback, ['independent-review-role-missing']);

  const failing = createAutonomousPlanner({
    limits,
    proposer: { async propose() { return { steps: [] }; } },
  });
  await assert.rejects(
    () => failing.plan({ workId: 'w3', goal: 'x', appId: 'ec.dvp', scenario, inputArtifacts: [], planId: 'p', planVersion: 1 }),
    (error: unknown) => error instanceof PlatformError && error.code === AUTONOMOUS_PLAN_INVALID,
  );
});

test('deployment config builds a model planner; missing key or limits fail closed', () => {
  const config = {
    format: 'openai-completions' as const,
    baseUrl: 'https://planner.example/v1',
    model: 'planner-model',
    apiKeyEnv: 'PLANNER_KEY',
    limits,
  };
  assert.throws(() => createPlannerFromDeploymentConfig(config, {}), /apiKey/);
  const built = createPlannerFromDeploymentConfig(config, { PLANNER_KEY: 'synthetic-key' });
  assert.ok(built !== undefined);
  assert.throws(() => createPlannerFromDeploymentConfig({ ...config, limits: { maxSteps: 0 } }, { PLANNER_KEY: 'k' }), (error: unknown) => (error as { code?: string }).code === 'AUTONOMOUS_PLANNER_LIMITS_INVALID');
  assert.equal(createPlannerFromDeploymentConfig({ ...config, enabled: false }, {}), undefined);
});

test('model proposer formats openai-completions and anthropic-messages requests and parses JSON', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) as Record<string, unknown>, headers: init.headers as Record<string, string> });
    const content = JSON.stringify(validProposal());
    return {
      ok: true,
      status: 200,
      async json() {
        return calls.length === 1
          ? { choices: [{ message: { content: `\`\`\`json\n${content}\n\`\`\`` } }] }
          : { content: [{ type: 'text', text: content }] };
      },
    } as unknown as Response;
  }) as unknown as typeof fetch;
  const request = buildPlanRequest({ workId: 'w9', goal: '生成 DVP', appId: 'ec.dvp', scenario, inputArtifacts: scenario.inputArtifacts, planId: 'p9', planVersion: 1 });

  const openai = createModelPlanProposer({ format: 'openai-completions', baseUrl: 'https://x.example/v1/', apiKey: 'k1', model: 'm1', fetchImpl });
  const a = await openai.propose(request) as { steps: unknown[] };
  assert.equal(a.steps.length, 5);
  assert.equal(calls[0]?.url, 'https://x.example/v1/chat/completions');
  assert.equal((calls[0]?.headers as Record<string, string>).authorization, 'Bearer k1');

  const anthropic = createModelPlanProposer({ format: 'anthropic-messages', baseUrl: 'https://y.example/anthropic', apiKey: 'k2', model: 'm2', fetchImpl });
  const b = await anthropic.propose(request) as { steps: unknown[] };
  assert.equal(b.steps.length, 5);
  assert.equal(calls[1]?.url, 'https://y.example/anthropic/v1/messages');
  assert.equal((calls[1]?.headers as Record<string, string>)['x-api-key'], 'k2');
});
