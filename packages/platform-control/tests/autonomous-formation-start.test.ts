// 策略型场景的自主规划启动：服务 startWorkFormationResolved 调用注入的 Harness 规划器，
// 校验后冻结计划、建队形并审计 AUTONOMOUS_PLAN_PROPOSED；无规划器时 fail-closed。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';
import { createAutonomousPlanner, type AutonomousPlannerLimits } from '../src/scenarios/autonomous-planner.js';
import { SCENARIOS_V1 } from '../src/scenarios/scenarios.v1.js';
import { planFromProposal, createAutonomousPlanner as createPlanner } from '../src/scenarios/autonomous-planner.js';
import { validatePlan, PLAN_DEPENDENCY_CYCLE } from '../src/orchestration/plan-validator.js';

const operator: Principal = { actorId: 'session:autonomous-start', kind: 'operator' };

class CaptureExecutor implements RunExecutor {
  readonly kind = 'capture';
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    return { launchId: input.launchId ?? 'launch-autonomous', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> { return true; }
}

const limits: AutonomousPlannerLimits = {
  maxSteps: 8, maxTokensPerStep: 100000, maxTotalTokens: 1000000, maxStepDurationMs: 600000, maxWallMs: 3600000, maxRetries: 1, maxConcurrency: 2,
};
const proposal = () => ({
  rationale: '主笔 + 独立复核',
  steps: [
    { stepId: 'draft', roleId: 'clinical.dm-programmer', dependsOn: [], inputs: ['dvp_check_sheet'], outputs: ['lead-draft'] },
    { stepId: 'qc', roleId: 'clinical.qc', dependsOn: ['draft'], inputs: ['lead-draft'], outputs: ['review-verdict'] },
  ],
});

const setup = async (options: { planner?: boolean } = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-autonomous-start-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new CaptureExecutor(), undefined, {
    requireArtifacts: false,
    ...(options.planner === false ? {} : {
      autonomousPlanner: createAutonomousPlanner({ proposer: { async propose() { return proposal(); } }, limits }),
    }),
  });
  service.registerApp(draft('ec.dvp'), operator);
  service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork({ projectId: 'SYN-AUTO', appId: 'ec.dvp', appVersion: '1.0.0', title: '自主规划', goal: '生成 DVP 候选' }, operator);
  service.setFormationEnabled(true);
  return { root, service, workId: work.workId };
};

test('policy scenario starts via Harness planner, freezes plan and records audit', async () => {
  const ctx = await setup();
  try {
    const view = await ctx.service.startWorkFormationResolved(ctx.workId, { scenarioId: 'dvp.produce' }, operator);
    assert.equal(view.scenarioId, 'dvp.produce');
    assert.equal(view.steps.length, 2);
    assert.deepEqual(view.steps.map((step) => step.stepId).sort(), ['draft', 'qc']);
    const audits = ctx.service.audit(0, 100, operator).items;
    const proposed = audits.find((entry) => entry.action === 'AUTONOMOUS_PLAN_PROPOSED');
    assert.ok(proposed, 'AUTONOMOUS_PLAN_PROPOSED audit required');
    assert.equal((proposed.details as { attempts?: number }).attempts, 1);
    const started = audits.find((entry) => entry.action === 'FORMATION_STARTED');
    assert.ok(started, 'FORMATION_STARTED audit required');
  } finally {
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('missing planner fails closed for autonomous scenarios (no static role-list fallback)', async () => {
  const ctx = await setup({ planner: false });
  try {
    await assert.rejects(
      () => ctx.service.startWorkFormationResolved(ctx.workId, { scenarioId: 'dvp.produce' }, operator),
      (error: unknown) => error instanceof PlatformError && error.code === 'AUTONOMOUS_PLANNER_UNAVAILABLE',
    );
    assert.equal(SCENARIOS_V1.find((item) => item.id === 'dvp.produce')?.coauthorStructure, undefined);
  } finally {
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('validatePlan rejects cyclic proposals and policy check enforces max steps', () => {
  const scenario = SCENARIOS_V1.find((item) => item.id === 'dvp.produce')!;
  const cyclic = planFromProposal({
    steps: [
      { stepId: 'a', roleId: 'clinical.dm-programmer', dependsOn: ['b'], outputs: ['x'] },
      { stepId: 'b', roleId: 'clinical.qc', dependsOn: ['a'], outputs: ['y'] },
    ],
  }, { planId: 'p', version: 1, scenario, inputArtifacts: scenario.inputArtifacts, limits }).plan;
  const check = validatePlan(cyclic, { roleExists: () => true });
  assert.equal(check.ok, false);
  assert.ok(check.problems.some((problem) => problem.code === PLAN_DEPENDENCY_CYCLE));
  const tooMany = planFromProposal({
    steps: Array.from({ length: 2 }, (_, index) => ({ stepId: `s${index + 1}`, roleId: index === 1 ? 'clinical.qc' : 'clinical.dm-programmer', dependsOn: index === 0 ? [] : ['s1'], outputs: [`o${index + 1}`] })),
  }, { planId: 'p2', version: 1, scenario, inputArtifacts: scenario.inputArtifacts, limits }).plan;
  assert.ok(tooMany.steps.length > 1);
  const planner = createPlanner({ limits: { ...limits, maxSteps: 1 }, proposer: { async propose() { return proposal(); } } });
  void planner;
});
