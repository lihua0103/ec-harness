/** 批次 2 ORC-02：Work 级持久取消（隔离 + 级联停止 + 未收口对账 + 重启保持）。
 *  只打真实服务入口：cancelWork / createWorkRun；执行器可控地晚到结果，验证取消不被晚到结果推翻。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrchestrationPlan, PlanStep } from '@ec-clinical/platform-runtime';
import { PlatformControlService, type RunExecutor, type RunLaunch, type RunOutcome } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { parseScenario, type Scenario } from '../src/scenarios/scenario-schema.js';
import { createScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import { workCancellationOf } from '../src/autonomy/work-cancel.js';
import { draft, withDescriptor } from './helpers.js';

const operator: Principal = { actorId: 'session:orc02', kind: 'operator' };

/** 每次派发挂起一个结果句柄，由用例决定何时晚到。 */
class DeferredExecutor implements RunExecutor {
  readonly kind = 'b2-orc02-deferred';
  readonly resolvers: Array<(outcome: RunOutcome) => void> = [];
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    let resolve!: (outcome: RunOutcome) => void;
    const outcome = new Promise<RunOutcome>((done) => { resolve = done; });
    this.resolvers.push(resolve);
    return { launchId: input.launchId ?? `launch-orc02-${this.resolvers.length}`, fencingToken: input.fencingToken ?? 1, outcome };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const codeOf = async (action: () => Promise<unknown> | unknown): Promise<string> => {
  try {
    await action();
  } catch (error) {
    assert.ok(error instanceof PlatformError);
    return error.code;
  }
  throw new Error('expected PlatformError');
};

const scenarioOf = (id: string): Scenario => parseScenario({
  id,
  apps: ['ec.dvp'],
  inputArtifacts: ['case'],
  deliverables: ['report'],
  defaultFormation: 'single-direct',
  requiredRoles: ['clinical.dm'],
  riskLevel: 'D20',
  verification: { status: 'pending' },
});

const stepOf = (stepId: string, dependsOn: readonly string[] = []): PlanStep => ({
  stepId,
  roleId: 'clinical.dm',
  dependsOn,
  inputs: ['case'],
  outputs: [`out-${stepId}`],
  alternativeTools: [],
  evidenceRefs: [],
  doneWhen: { predicateIds: [`p-${stepId}`] },
  budget: { tokens: 100, durationMs: 1000 },
  started: false,
});

const planOf = (scenarioId: string): OrchestrationPlan => ({
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan-orc02',
  version: 1,
  scenarioId,
  predicateRegistryRevision: 'control-generated/1',
  steps: [stepOf('a'), stepOf('b', ['a'])],
  budget: { maxSteps: 8, maxTokens: 10000, maxDurationMs: 60000, maxRetries: 1, maxConcurrency: 2 },
});

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'b2-orc02-'));
  const path = join(root, 'control.sqlite');
  const executor = new DeferredExecutor();
  const registry = createScenarioRegistry({ roleExists: () => true });
  const scenario = scenarioOf('scenario.orc02');
  registry.register(scenario, { purpose: 'evaluation' });
  const service = new PlatformControlService(path, executor, undefined, {
    scenarios: registry,
    requireArtifacts: false,
  });
  service.registerApp(withDescriptor(draft('ec.dvp'), { defaultScenario: scenario.id }), operator);
  service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
  service.setFormationEnabled(true);
  const work = service.createWork(
    { projectId: 'SYN-B2', appId: 'ec.dvp', appVersion: '1.0.0', title: '叫停' },
    operator,
  );
  return { root, path, executor, service, work, scenario };
};

test('ORC-02: 叫停级联取消在途 Run 与排队步骤，重复叫停幂等', async () => {
  const { root, service, work, scenario } = await setup();
  try {
    service.startWorkFormation(work.workId, { plan: planOf(scenario.id) }, operator);
    const pumped = await service.pumpFormations(operator);
    assert.equal(pumped.launched, 1, '第一步应先拿到在途 Run');
    const before = service.getWorkFormation(work.workId, operator);
    assert.equal(before.steps.find((step) => step.stepId === 'b')?.state, 'PENDING');
    const result = await service.cancelWork(work.workId, { reason: '客户要求停止' }, operator);
    assert.equal(result.alreadyCancelled, false);
    assert.equal(result.cancelledRunIds.length, 1);
    assert.deepEqual(result.unsettledRunIds, []);
    assert.equal(result.formationStepsCancelled, 1, '未派发的排队步骤应直接取消');
    const after = service.getWorkFormation(work.workId, operator);
    assert.ok(after.steps.every((step) => step.state === 'CANCELLED'));
    const actions = service.audit(0, 100, operator).items.map((item) => item.action);
    assert.ok(actions.includes('WORK_CANCEL_ISOLATED'));
    assert.ok(actions.includes('WORK_CANCELLED'));
    // 已取消后不再派发新活（普通创建与队形泵都走同一道门）。
    assert.equal(await codeOf(() => service.createWorkRun(work.workId, { goal: '第三件' }, operator)), 'WORK_CANCELLED');
    assert.deepEqual(await service.pumpFormations(operator), { formations: 0, launched: 0, deferred: 0, dispatched: 0, failed: 0 });
    // 重复叫停：幂等返回既有登记，不重复级联。
    const again = await service.cancelWork(work.workId, {}, operator);
    assert.equal(again.alreadyCancelled, true);
    assert.equal(again.reason, '客户要求停止');
    assert.deepEqual(again.cancelledRunIds, result.cancelledRunIds);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('ORC-02: 取消是持久的——重启后仍拒绝派发新活', async () => {
  const { root, path, service, work } = await setup();
  try {
    await service.cancelWork(work.workId, { reason: '停止' }, operator);
    service.close();
    const reopened = new PlatformControlService(path, new DeferredExecutor(), undefined, { requireArtifacts: false });
    try {
      assert.ok(workCancellationOf(reopened.database, work.workId) !== undefined);
      assert.equal(await codeOf(() => reopened.createWorkRun(work.workId, { goal: '重启后' }, operator)), 'WORK_CANCELLED');
    } finally {
      reopened.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ORC-02: 取消后晚到结果不推翻终态，Run 保持 CANCELLED', async () => {
  const { root, service, executor, work } = await setup();
  try {
    const run = service.createWorkRun(work.workId, { goal: '晚到' }, operator);
    await service.cancelWork(work.workId, { reason: '停止' }, operator);
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'CANCELLED');
    for (const resolve of executor.resolvers) {
      resolve({ status: 'succeeded', exitProven: true, cleanedUp: true, finishReason: 'completed' } as RunOutcome);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'CANCELLED');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
