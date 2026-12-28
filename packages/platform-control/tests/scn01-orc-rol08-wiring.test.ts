// SCN-01 场景契约新增字段、ORC-01 计划证据/完成条件校验、ORC-12 计划重出与保守队形降级、
// ROL-08 未核验角色卡不得进生产队形的聚焦用例。全部合成场景与临时目录，不读真实项目数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrchestrationPlan, PlanStep } from '@ec-clinical/platform-runtime';
import { parseScenario, type Scenario } from '../src/scenarios/scenario-schema.js';
import { createScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import {
  PLAN_EVIDENCE_REF_UNKNOWN,
  PLAN_PREDICATE_UNREGISTERED,
  validatePlan,
} from '../src/orchestration/plan-validator.js';
import { releaseTierInputOf, admitRelease } from '../src/delivery/release-admission.js';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft, withDescriptor } from './helpers.js';

const operator: Principal = { actorId: 'session:scn01-orc', kind: 'operator' };

const scenarioOf = (id: string, extra: Record<string, unknown> = {}): Scenario => parseScenario({
  id,
  apps: ['ec.dvp'],
  inputArtifacts: ['case'],
  deliverables: ['report'],
  defaultFormation: 'single-direct',
  requiredRoles: ['clinical.dm'],
  riskLevel: 'D20',
  verification: { status: 'pending' },
  ...extra,
});

const step = (patch: Partial<PlanStep> & Pick<PlanStep, 'stepId'>): PlanStep => ({
  roleId: 'clinical.dm',
  dependsOn: [],
  inputs: ['case'],
  outputs: [`out-${patch.stepId}`],
  alternativeTools: [],
  evidenceRefs: [],
  doneWhen: { predicateIds: [`p-${patch.stepId}`] },
  budget: { tokens: 100, durationMs: 1000 },
  started: false,
  ...patch,
});

const planOf = (steps: readonly PlanStep[], patch: Partial<OrchestrationPlan> = {}): OrchestrationPlan => ({
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan-synthetic',
  version: 1,
  scenarioId: 'scenario.cluster',
  predicateRegistryRevision: 'control-generated/1',
  steps,
  budget: { maxSteps: 8, maxTokens: 10000, maxDurationMs: 60000, maxRetries: 1, maxConcurrency: 2 },
  ...patch,
});

const recordingExecutor: RunExecutor = {
  kind: 'recording',
  async dispatch(input) {
    return { launchId: input.launchId ?? 'launch', fencingToken: input.fencingToken ?? 1 };
  },
  async cancel() {
    return true;
  },
};

// ── SCN-01：独立性约束与知识策略进封闭契约，并被放行判定采信 ──────────────
test('SCN-01: independence constraints and knowledge policy are closed-contract fields with real consumers', () => {
  const declared = scenarioOf('scenario.scn01.full', {
    independenceConstraints: { reviewerMustDifferFromWritingRoles: true, reviewerMustBePeerRun: true },
    knowledgePolicy: { allowedTopics: ['listing'], candidatesExcluded: true, citationsRequired: true },
  });
  assert.deepEqual(declared.independenceConstraints, {
    reviewerMustDifferFromWritingRoles: true,
    reviewerMustBePeerRun: true,
  });
  assert.equal(declared.knowledgePolicy?.citationsRequired, true);

  // 候选进生产检索是平台不变量：场景声明不得放宽。
  assert.throws(() => scenarioOf('scenario.scn01.relax', {
    knowledgePolicy: { allowedTopics: [], candidatesExcluded: false, citationsRequired: true },
  }), (error: unknown) => error instanceof PlatformError && error.code === 'SCENARIO_INVALID');
  assert.throws(() => scenarioOf('scenario.scn01.unknown', {
    independenceConstraints: { reviewerMustDifferFromWritingRoles: true },
  }), (error: unknown) => error instanceof PlatformError && error.code === 'SCENARIO_INVALID');

  const registry = createScenarioRegistry({ roleExists: () => true });
  registry.register(declared, { purpose: 'evaluation' });
  assert.equal(registry.get('scenario.scn01.full').knowledgePolicy?.candidatesExcluded, true);

  // 独立性约束声明「复核不必与编写岗位分离」时，放行判定按无独立 QC 处理（不得口头保证独立性）。
  const structure = {
    leadAuthor: { roleId: 'clinical.dm', section: 'draft' },
    contributions: [{ section: 'rules', contributorRoles: ['clinical.dbs'], degradable: true }],
    independentReview: { roleId: 'clinical.qc' },
  };
  const config = { environment: 'development', dataClass: 'synthetic', regulated: false, signingRulesKnown: true } as const;
  const allowed = releaseTierInputOf({ config, scenario: { coauthorStructure: structure } });
  assert.equal(allowed.independence, 'human-review');
  const weakened = releaseTierInputOf({
    config,
    scenario: {
      coauthorStructure: structure,
      independenceConstraints: { reviewerMustDifferFromWritingRoles: false, reviewerMustBePeerRun: true },
    },
  });
  assert.equal(weakened.independence, 'none');
  assert.equal(admitRelease(weakened, { decidedAt: '2026-12-12T00:00:00.000Z', actor: 'op' }).verdict.autoReleasable, false);
});

// ── ORC-01：证据引用与完成条件的存在性校验 ──────────────────────────────
test('ORC-01: unknown evidence refs and self-declared predicates are refused before dispatch', () => {
  const context = { roleExists: () => true, knownEvidenceRefs: ['sealed-input-1'], scenarioInputArtifacts: ['case'] };
  const clean = validatePlan(planOf([step({ stepId: 'lead', evidenceRefs: ['sealed-input-1'] })]), context);
  assert.equal(clean.ok, true);

  const fabricated = validatePlan(planOf([step({ stepId: 'lead', evidenceRefs: ['sealed-input-404'] })]), context);
  assert.equal(fabricated.ok, false);
  assert.deepEqual(fabricated.problems.map((problem) => problem.code), [PLAN_EVIDENCE_REF_UNKNOWN]);

  const invented = validatePlan(planOf([
    step({ stepId: 'lead', doneWhen: { predicateIds: ['my-own-predicate'] } }),
  ]), context);
  assert.equal(invented.ok, false);
  assert.deepEqual(invented.problems.map((problem) => problem.code), [PLAN_PREDICATE_UNREGISTERED]);

  // 未给出证据集合时不做存在性校验（不臆造拒绝）。
  assert.equal(validatePlan(planOf([step({ stepId: 'lead', evidenceRefs: ['whatever'] })]), {
    roleExists: () => true,
  }).ok, true);
});

// ── ORC-12 / ROL-08：服务路径上的重出、保守队形降级与角色卡核验闸 ──────────
test('ORC-12: invalid plans get two repair attempts and then fall back to the verified conservative formation', async () => {
  const registry = createScenarioRegistry({ roleExists: () => true });
  const scenario = scenarioOf('scenario.orc12');
  registry.register(scenario, { purpose: 'evaluation' });
  const root = await mkdtemp(join(tmpdir(), 'dsh-orc12-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), recordingExecutor, undefined, {
    scenarios: registry,
    requireArtifacts: false,
  });
  try {
    service.registerApp(withDescriptor(draft('ec.dvp'), { defaultScenario: scenario.id }), operator);
    service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
    service.setFormationEnabled(true);
    const work = service.createWork(
      { projectId: 'SYN-ORC-12', appId: 'ec.dvp', appVersion: '1.0.0', title: '计划重出' },
      operator,
    );
    const cyclic = planOf([
      step({ stepId: 'a', dependsOn: ['b'] }),
      step({ stepId: 'b', dependsOn: ['a'] }),
    ], { scenarioId: scenario.id });

    assert.throws(
      () => service.startWorkFormation(work.workId, { plan: cyclic, planAttempt: 0 }, operator),
      (error: unknown) => error instanceof PlatformError
        && error.code === 'ORCHESTRATION_PLAN_REPAIR_REQUIRED'
        && error.message.startsWith('1:'),
    );
    const rejected = service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'ORCHESTRATION_PLAN_REPAIR_REQUESTED');
    assert.equal(rejected.length, 1, '重出请求应留审计');

    const view = service.startWorkFormation(work.workId, { plan: cyclic, planAttempt: 2 }, operator);
    assert.ok(view.steps.length > 0, '保守队形应已启动');
    const fallback = service.audit(0, 100, operator).items
      .find((entry) => entry.action === 'FORMATION_PLAN_FALLBACK_CONSERVATIVE');
    assert.ok(fallback !== undefined, '降级应留审计');
    assert.match(String((fallback!.details as { rejectedProblems: string }).rejectedProblems), /PLAN_DEPENDENCY_CYCLE/);

    assert.throws(
      () => service.startWorkFormation(work.workId, { plan: cyclic, planAttempt: 3 }, operator),
      (error: unknown) => error instanceof PlatformError && error.code === 'FORMATION_PLAN_ATTEMPT_INVALID',
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('ROL-08: unverified role cards cannot enter a production formation when the verification port is wired', async () => {
  const registry = createScenarioRegistry({ roleExists: () => true });
  const scenario = scenarioOf('scenario.rol08');
  registry.register(scenario, { purpose: 'evaluation' });
  const root = await mkdtemp(join(tmpdir(), 'dsh-rol08-'));
  const verified = new Set<string>();
  const service = new PlatformControlService(join(root, 'control.sqlite'), recordingExecutor, undefined, {
    scenarios: registry,
    requireArtifacts: false,
    roleCardVerified: (roleId) => verified.has(roleId),
  });
  try {
    service.registerApp(withDescriptor(draft('ec.dvp'), { defaultScenario: scenario.id }), operator);
    service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
    service.setFormationEnabled(true);
    const work = service.createWork(
      { projectId: 'SYN-ROL-08', appId: 'ec.dvp', appVersion: '1.0.0', title: '角色卡核验' },
      operator,
    );
    assert.throws(
      () => service.startWorkFormation(work.workId, { scenarioId: scenario.id }, operator),
      (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_CARD_UNVERIFIED',
    );
    verified.add('clinical.dm');
    const view = service.startWorkFormation(work.workId, { scenarioId: scenario.id }, operator);
    assert.ok(view.steps.length > 0, '核验后应放行生产队形');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('R1-C QA02: start后撤卡阻新派发可恢复（pump 预检核本步现值，服务级接线）；未装配延续旧语义', async () => {
  const registry = createScenarioRegistry({ roleExists: () => true });
  const scenario = scenarioOf('scenario.qa02.pumpgate', { apps: ['ec.qa02'] });
  registry.register(scenario, { purpose: 'evaluation' });
  const root = await mkdtemp(join(tmpdir(), 'dsh-qa02-'));
  const verified = new Set<string>(['clinical.dm']);
  const service = new PlatformControlService(join(root, 'control.sqlite'), recordingExecutor, undefined, {
    scenarios: registry,
    requireArtifacts: false,
    roleCardVerified: (roleId) => verified.has(roleId),
  });
  try {
    service.registerApp(withDescriptor(draft('ec.qa02'), { defaultScenario: scenario.id }), operator);
    service.setDefaultRelease('ec.qa02', '1.0.0', { expectedRevision: null }, operator);
    service.setFormationEnabled(true);
    const work = service.createWork(
      { projectId: 'SYN-QA02', appId: 'ec.qa02', appVersion: '1.0.0', title: '派步角色卡现值核验' },
      operator,
    );
    const view = service.startWorkFormation(work.workId, { scenarioId: scenario.id }, operator);
    assert.ok(view.steps.length > 0, '核验通过时 start 放行队形');
    // start 后撤卡：pump 预检核本步现值，暂缓派发（零新 Run），步骤保持 PENDING 可恢复。
    verified.delete('clinical.dm');
    const blocked = await service.pumpFormations(operator);
    assert.equal(blocked.launched, 0, '撤卡后 pump 不派发');
    const pendingView = service.getWorkFormation(work.workId, operator);
    assert.equal(pendingView.steps[0]?.state, 'PENDING', '撤卡步保持 PENDING');
    const blockedAudits = service.audit(0, 100, operator).items.filter(
      (item) => item.action === 'FORMATION_STEP_ROLECARD_BLOCKED',
    );
    assert.ok(blockedAudits.length >= 1, '撤卡暂缓留受控审计');
    // 恢复核验：下一拍按原规则派发（可恢复）。
    verified.add('clinical.dm');
    const recovered = await service.pumpFormations(operator);
    assert.ok(recovered.launched >= 1, '核验恢复后 pump 正常派发');
    const recoveredView = service.getWorkFormation(work.workId, operator);
    assert.notEqual(recoveredView.steps[0]?.state, 'PENDING', '恢复后步骤进入认领态');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
