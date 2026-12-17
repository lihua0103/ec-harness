/** ORC/QCP 接线用例：场景预算声明进计划（ORC-06）、NFR-13 倍数上限换算、ORC-11 强制分段、
 *  ORC-03 建议裁决、ORC-01 派发前校验、ORC-05 阶梯兜底、QCP-01 复核独立性/派发、QCP-03 发现级别、
 *  QCP-05 模型审阅、QCP-07 输入侧引用、SCN-07 步骤凭据/预算列、SCN-08 按角色计量、ORC-12 新修订。
 *  以纯函数/规格层用例为主；QCP-01 派发与 SCN-07 建表用临时库验证。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrchestrationPlan, PlanStep } from '@ec-clinical/platform-runtime';
import { createPeerReviewRunSpec } from '../src/review/peer-review-run.js';
import { contextBudgetFor, segment } from '../src/orchestration/context-budget.js';
import { validatePlan } from '../src/orchestration/plan-validator.js';
import { budgetExhausted, multiplierCapOf } from '../src/autonomy/budget-degrade-wiring.js';
import { decideRound } from '../src/formation-executor/escalation-ladder.js';
import { launchReadySteps, type FormationExecutorPorts, type StepRunRequest } from '../src/formation-executor/formation-executor.js';
import { planRevisionDecision, roleStepBudgetFacts } from '../src/formation-executor/formation-service.js';
import { applyFormationSchema } from '../src/formation-schema.js';
import { formationInsert, formationStepUpdate, formationStepsList } from '../src/formation-store.js';
import { planFromScenario } from '../src/scenarios/plan-from-scenario.js';
import { parseScenario, type Scenario } from '../src/scenarios/scenario-schema.js';
import { PlatformControlService, validateFindingReferences, validateFindings, type RunExecutor } from '../src/service.js';
import { admitRelease, releaseTierInputOf } from '../src/delivery/release-admission.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';
import { parseProposal } from '@ec-clinical/platform-runtime';
import { validateProposal } from '@ec-clinical/platform-runtime';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

const scenarioBase = {
  id: 'scenario.wiring',
  apps: ['app.wiring'],
  inputArtifacts: ['case'],
  deliverables: ['report'],
  defaultFormation: 'single-direct',
  requiredRoles: ['role.producer'],
  riskLevel: 'D20',
  verification: { status: 'pending' },
} as const;

const scenarioWithBudget = (): Scenario => parseScenario({
  ...scenarioBase,
  budget: { maxTokensPerStep: 500, maxTotalTokens: 1200, maxWallMs: 30000 },
});

const stepOf = (stepId: string, roleId: string): PlanStep => ({
  stepId,
  roleId,
  dependsOn: [],
  inputs: [],
  outputs: [`out-${stepId}`],
  alternativeTools: [],
  evidenceRefs: [],
  doneWhen: { predicateIds: [`p-${stepId}`] },
  budget: { tokens: 100, durationMs: 1000 },
  started: false,
});

const planOf = (steps: readonly PlanStep[]): OrchestrationPlan => ({
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan-wiring',
  version: 1,
  scenarioId: scenarioBase.id,
  predicateRegistryRevision: 'control-generated/1',
  steps,
  budget: { maxSteps: 8, maxTokens: 10000, maxDurationMs: 60000, maxRetries: 1, maxConcurrency: 2 },
});

test('ORC-06/SCN-08: 场景预算声明进入生成计划的步预算与总量上限', (t) => {
  const plan = planFromScenario({
    scenario: scenarioWithBudget(),
    planId: 'plan-budget',
    version: 1,
  });
  assert.deepEqual(plan.steps[0]?.budget, { tokens: 500, durationMs: 30000 });
  assert.equal(plan.budget.maxTokens, 1200);
  assert.equal(plan.budget.maxDurationMs, 30000);
});

test('ORC-06: 畸形场景预算在登记前以 SCENARIO_INVALID 拒绝', (t) => {
  assert.throws(
    () => parseScenario({ ...scenarioBase, budget: { maxTokensPerStep: 0, maxTotalTokens: 1, maxWallMs: 1 } }),
    (error: unknown) => (error as { code?: string }).code === 'SCENARIO_INVALID',
  );
  assert.throws(
    () => parseScenario({ ...scenarioBase, budget: { maxTokensPerStep: 1, maxTotalTokens: 1, maxWallMs: 1, extra: 1 } }),
    (error: unknown) => (error as { code?: string }).code === 'SCENARIO_INVALID',
  );
});

test('NFR-13: 场景预算换算倍数上限，无声明回退固定 5 倍/3 倍', (t) => {
  const baseline = { tokens: 600, durationMs: 10000 };
  assert.deepEqual(multiplierCapOf(baseline, { maxTotalTokens: 1200, maxWallMs: 30000 }), {
    tokens: 2,
    durationMillis: 3,
  });
  assert.deepEqual(multiplierCapOf(baseline, undefined), { tokens: 5, durationMillis: 3 });
  // 场景上限换算出的 2 倍 token 比用量 1300 小：按倍数触发耗尽（绝对上限给足）。
  const input = {
    formation: {
      scenarioId: 's', planId: 'p', planVersion: 1, maxConcurrency: 1, degradable: {}, steps: [],
      degradations: [], resolutions: [], cancelRequested: false,
    },
    planBudget: { maxSteps: 10, maxTokens: 10000, maxDurationMs: 600000, maxRetries: 1, maxConcurrency: 1 },
    used: { steps: 0, tokens: 1300, durationMs: 0 },
    baseline,
    multiplierCap: multiplierCapOf(baseline, { maxTotalTokens: 1200, maxWallMs: 30000 }),
  };
  assert.equal(budgetExhausted(input), true);
});

test('ORC-11: 超角色上下文预算强制分段，不整篇装入', (t) => {
  const budget = contextBudgetFor('clinical.qc');
  const segmentation = segment(budget.maxTokens + 10, budget);
  assert.equal(segmentation.forced, true);
  assert.equal(segmentation.segments.length, 2);
  const inline = segment(budget.maxTokens - 1, budget);
  assert.equal(inline.forced, false);
});

test('ORC-01: 派发前校验拒绝未知依赖与越界角色', (t) => {
  const bad = planOf([{ ...stepOf('a', 'role.producer'), dependsOn: ['missing'] }]);
  const rejected = validatePlan(bad, { roleExists: () => true });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.problems[0]?.code, 'PLAN_UNKNOWN_DEPENDENCY');
  const ok = validatePlan(planOf([stepOf('a', 'role.producer')]), { roleExists: () => true });
  assert.equal(ok.ok, true);
});

test('ORC-03: 建议校验拒绝过期修订与缺失证据', (t) => {
  const proposal = parseProposal({
    kind: 'consult',
    stepRef: 'a',
    expectedPlanRevision: 1,
    triggerObservationRef: 'obs-1',
    rationale: '需要数据管理裁定',
    expectedObservation: '拿到裁定意见',
    evidenceRefs: ['a'],
    target: { consultRoleId: 'role.expert' },
  });
  const context = {
    allowedTools: [],
    consultableRoles: ['role.expert'],
    evidenceExists: (ref: string) => ref === 'a',
    currentPlanRevision: 1,
    usage: { toolCalls: 0, consults: 0, tokensUsed: 0 },
    caps: { maxToolCalls: 1, maxConsults: 1, maxTokens: 100 },
  };
  assert.equal(validateProposal(proposal, context).accepted, true);
  const stale = validateProposal(proposal, { ...context, currentPlanRevision: 2 });
  assert.equal(stale.accepted, false);
  const missing = validateProposal(proposal, { ...context, evidenceExists: () => false });
  assert.equal(missing.accepted, false);
});

test('ORC-05: 五级阶梯用尽轮次转兜底降级', (t) => {
  assert.deepEqual(decideRound('blocking', 1), {
    level: 'blocking', attempts: 1, roundLimit: 2, exhausted: false, action: 'retry',
  });
  assert.equal(decideRound('blocking', 2)?.action, 'fallback');
  assert.equal(decideRound('business-ruling', 99)?.exhausted, false);
});

test('QCP-01: 复核岗位落在编写岗位即拒绝，独立岗位产出平级规格', (t) => {
  assert.throws(
    () => createPeerReviewRunSpec({
      workId: 'work-1', sourceRunId: 'run-1', reviewerRoleId: 'role.producer',
      writingRoleIds: ['role.producer'], visibleInputs: ['artifact-1'],
    }),
    (error: unknown) => (error as { code?: string }).code === 'PEER_REVIEW_SELF_ASSIGNED',
  );
  const spec = createPeerReviewRunSpec({
    workId: 'work-1', sourceRunId: 'run-1', reviewerRoleId: 'role.reviewer',
    writingRoleIds: ['role.producer'], visibleInputs: ['artifact-1'],
  });
  assert.equal(spec.kind, 'peer-review');
  assert.equal(spec.route.executionDomain, 'independent-review');
  assert.equal(spec.toolFace.includes('platform_knowledge_capture'), false);
});

test('QCP-03: 发现级别限五级枚举，未知级别拒绝', (t) => {
  const findings = validateFindings([{ key: 'f1', kind: 'qc', escalationLevel: 'blocking' }]);
  assert.equal(findings[0]?.escalationLevel, 'blocking');
  assert.throws(
    () => validateFindings([{ key: 'f2', kind: 'qc', escalationLevel: 'critical' }]),
    (error: unknown) => (error as { code?: string }).code === 'RUN_FINDING_INVALID',
  );
});

test('QCP-05: 模型审阅记录随回执留存，缺省时按既有门禁判定', (t) => {
  const config = {
    environment: 'production' as const,
    dataClass: 'real' as const,
    regulated: false,
    signingRulesKnown: true,
    tenantCap: 'A3' as const,
  };
  const scenario = {
    coauthorStructure: {
      leadAuthor: { roleId: 'clinical.dm', section: 's0' },
      contributions: [{ section: 's1', contributorRoles: ['clinical.writer'], degradable: false }],
      independentReview: { roleId: 'clinical.qc' },
    },
  };
  const input = releaseTierInputOf({ config, scenario, trackRecordMet: true });
  const review = {
    modelId: 'model.qc', family: 'clinical-qc', verdict: 'PASS',
    evidenceRefs: ['artifact:evidence-1'], at: '2026-12-12T00:00:00.000Z',
  };
  const withReview = admitRelease(input, { decidedAt: '2026-12-12T00:00:00.000Z', actor: 'qa' }, review);
  assert.equal(withReview.verdict.tier, 'A2');
  assert.deepEqual(withReview.receipt.modelReview, review);
  const without = admitRelease(input, { decidedAt: '2026-12-12T00:00:00.000Z', actor: 'qa' });
  assert.equal(without.receipt.modelReview, undefined);
  assert.equal(without.verdict.autoReleasable, true);
});

test('QCP-07: 输入侧引用优先按标识符校验，缺标识符时退化类型匹配并记 TYPE_ONLY', (t) => {
  const findings = [{ key: 'f1', evidenceRefs: ['als_form'] }];
  const typeOnly = validateFindingReferences(findings, { inputManifest: { artifacts: ['als_form'] }, knowledgeIds: [] });
  assert.equal(typeOnly.checked, true);
  assert.equal(typeOnly.inputRefMode, 'TYPE_ONLY');
  assert.deepEqual(typeOnly.violations, []);
  const byId = validateFindingReferences(
    [{ key: 'f1', evidenceRefs: ['artifact-1'] }],
    { inputArtifactNames: ['artifact-1'] },
  );
  assert.equal(byId.inputRefMode, 'ID');
  assert.deepEqual(byId.violations, []);
  const missing = validateFindingReferences(
    [{ key: 'f1', evidenceRefs: ['missing'] }],
    { inputArtifactNames: ['artifact-1'], knowledgeIds: ['knw-1'] },
  );
  assert.equal(missing.violations.length, 1);
});

test('SCN-07: formation_steps 具备 credential_ref / budget_json 两列，可写可读', (t) => {
  const db = openFixtureDb(t);
  try {
    applyFormationSchema(db);
    const columns = (
      db.prepare(
        "SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='formation_steps'",
      ).all() as Array<{ name: string }>
    ).map((column) => String(column.name));
    assert.equal(columns.includes('credential_ref'), true);
    assert.equal(columns.includes('budget_json'), true);
    const at = '2026-12-12T00:00:00.000Z';
    formationInsert(db, {
      formationId: 'f1', workId: 'w1', runId: 'f1', scenarioId: 's1', formationKind: 'single',
      planRevision: 1, state: 'ACTIVE', planId: 'p1', planVersion: 1, maxConcurrency: 1,
      degradable: '{}', degradations: '[]', resolutions: '[]', cancelRequested: 0,
      createdAt: at, updatedAt: at,
    }, [{
      formationId: 'f1', stepId: 'step-a', roleId: 'clinical.qc', kind: 'lead', dependsOn: [],
      position: 0, state: 'PENDING', attempts: 0, updatedAt: at,
    }]);
    formationStepUpdate(db, 'f1', 'step-a', {
      credentialRef: 'cred-1', budgetJson: JSON.stringify({ tokens: 500, durationMs: 1000 }), updatedAt: at,
    });
    const step = formationStepsList(db, 'f1')[0];
    assert.equal(step?.credentialRef, 'cred-1');
    assert.equal(step?.budgetJson, JSON.stringify({ tokens: 500, durationMs: 1000 }));
  } finally {
    closeFixtureDb(db);
  }
});

test('SCN-08: 按角色+步骤归集 token，场景声明单步上限时判定超限', (t) => {
  const plan = { steps: [{ stepId: 'a', roleId: 'r1' }, { stepId: 'b', roleId: 'r2' }] };
  const facts = roleStepBudgetFacts(plan, { r1: 100, r2: 900 }, { maxTokensPerStep: 500, maxTotalTokens: 1200, maxWallMs: 30000 });
  assert.equal(facts.declared, true);
  assert.equal(facts.totalTokens, 1000);
  assert.equal(facts.overStepCap, true);
  assert.deepEqual(facts.byStep, [
    { stepId: 'a', roleId: 'r1', tokens: 100 },
    { stepId: 'b', roleId: 'r2', tokens: 900 },
  ]);
  // 无声明回退现有固定倍数；角色未知不填 0。
  const fallback = roleStepBudgetFacts(plan, { r1: 100 }, undefined);
  assert.equal(fallback.declared, false);
  assert.equal(fallback.overStepCap, false);
  assert.equal(fallback.totalTokens, undefined);
});

test('ORC-11/ORC-12: 强制分段随步骤 Run 输入下发；评估结果变化生成新修订', (t) => {
  const at = '2026-12-12T00:00:00.000Z';
  const snapshot = {
    formation: {
      formationId: 'f1', workId: 'w1', runId: 'f1', scenarioId: 's1', formationKind: 'single',
      planRevision: 1, state: 'ACTIVE', planId: 'p1', planVersion: 1, maxConcurrency: 1,
      degradable: '{}', degradations: '[]', resolutions: '[]', cancelRequested: 0,
      createdAt: at, updatedAt: at,
    },
    steps: [{
      formationId: 'f1', stepId: 'step-a', roleId: 'clinical.qc', kind: 'lead' as const,
      dependsOn: [], position: 0, state: 'PENDING' as const, attempts: 0, updatedAt: at,
    }],
  };
  const captured: StepRunRequest[] = [];
  const ports = {
    formationGet: () => snapshot,
    formationStepUpdate: () => true,
    formationAttemptInsert: () => undefined,
    createStepRun: (request: StepRunRequest) => {
      captured.push(request);
      return 'run-review';
    },
    now: () => at,
  } as unknown as FormationExecutorPorts;
  const segments = { 'step-a': [{ stepId: 'step-a', roleId: 'clinical.qc', segments: [{ index: 0, from: 0, to: 10, tokens: 10 }] }] };
  assert.deepEqual(launchReadySteps(ports, 'f1', segments), ['run-review']);
  assert.deepEqual(captured[0]?.contextSegments, segments['step-a']);

  const decision = planRevisionDecision({ planId: 'p1', version: 1 }, [{ planId: 'p1', version: 1, changeReason: null }], 'ACHIEVED');
  assert.equal(decision.shouldRevise, true);
  assert.equal(decision.marker, 'plan-evaluation:ACHIEVED');
  assert.equal(decision.nextVersion, 2);
  const recorded = planRevisionDecision(
    { planId: 'p1', version: 1 },
    [
      { planId: 'p1', version: 1, changeReason: null },
      { planId: 'p1', version: 2, changeReason: 'plan-evaluation:ACHIEVED' },
    ],
    'ACHIEVED',
  );
  assert.equal(recorded.shouldRevise, false);
  assert.equal(planRevisionDecision({ planId: 'p1', version: 1 }, [], 'PENDING').shouldRevise, false);
});

test('QCP-01: 复核 Run 真正落库到同一 Work 并完成派发，复核岗位绑 clinical.qc', async (t) => {
  const operator: Principal = { actorId: 'session:qcp-01', kind: 'operator' };
  const executor: RunExecutor = {
    kind: 'recording',
    async dispatch(input) {
      return { launchId: input.launchId ?? 'launch', fencingToken: input.fencingToken ?? 1 };
    },
    async cancel() {
      return true;
    },
  };
  const root = await mkdtemp(join(tmpdir(), 'dsh-qcp-01-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor);
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-QCP-01', appId: 'listing', appVersion: '1.0.0', title: '独立复核派发' },
      operator,
    );
    const source = service.createWorkRun(work.workId, { goal: 'source-run' }, operator);
    const spec = await service.createPeerReviewRun(work.workId, {
      sourceRunId: source.runId,
      reviewerRoleId: 'clinical.qc',
      writingRoleIds: ['role.producer'],
      visibleInputs: [],
    }, operator);
    const review = service.getRun(spec.runId, operator);
    assert.equal(review.workId, work.workId);
    assert.equal(review.clinicalRoleSelection?.roles?.[0]?.id, 'clinical.qc');
    assert.notEqual(review.snapshot.state, 'QUEUED');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
