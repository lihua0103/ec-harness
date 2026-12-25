/** 队形执行器测试：真实 runtime 内核 + 内存假端口。假端口按 formation-store / formation-attempt-store
 *  的内存形态落数据，执行器只经端口读写，验证建队形、就绪认领、终态回写与 UNKNOWN 解除。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  FormationScenarioInput, OrchestrationPlan, PlanStep,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../src/registry.js';
import type {
  FormationHandoffRecord, FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../src/formation-store.js';
import type {
  FormationAttemptOutcome, FormationStepAttemptRecord,
} from '../src/formation-attempt-store.js';
import {
  applyCollaborationContinuation, dispatchStepRuns, formationOf, formationStepView, isFormationComplete,
  launchReadySteps, onStepRunTerminal, resolveStepUnknown, startFormation,
  type CollaborationContinuationPorts, type FormationExecutorPorts, type StepRunRequest, type StepRunResult,
} from '../src/formation-executor/formation-executor.js';
import { createFormationPorts } from '../src/formation-executor/formation-ports.js';
import { formationForScenario } from '../src/scenarios/formations.js';
import { formationScenarioInput, planFromScenario } from '../src/scenarios/plan-from-scenario.js';
import { SCENARIOS_V1 } from '../src/scenarios/scenarios.v1.js';

const FORMATION_ID = 'formation.executor';
const AT = '2026-12-09T00:00:00.000Z';

/** 构造计划步骤：只填执行用得上的字段，其余取最小合法形状。 */
const planStep = (stepId: string, roleId: string, dependsOn: readonly string[]): PlanStep => ({
  stepId,
  roleId,
  dependsOn,
  inputs: [],
  outputs: [],
  alternativeTools: [],
  evidenceRefs: [],
  doneWhen: { predicateIds: [`predicate.${stepId}`] },
  budget: { tokens: 100, durationMs: 1000 },
  started: false,
});

/** 两步最小计划：draft 起草 → review 复核。 */
const twoStepPlan = (scenarioId = 'scenario.executor'): OrchestrationPlan => ({
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan.executor',
  version: 3,
  scenarioId,
  predicateRegistryRevision: 'predicates.1',
  steps: [planStep('draft', 'role.lead', []), planStep('review', 'role.review', ['draft'])],
  budget: { maxSteps: 10, maxTokens: 10000, maxDurationMs: 60000, maxRetries: 1, maxConcurrency: 2 },
});

const SCENARIO: FormationScenarioInput = {
  scenarioId: 'scenario.executor',
  maxConcurrency: 2,
  degradable: {},
};

/** 一次步骤 Run 的假记录：请求与派发标记。 */
interface FakeRun {
  request: StepRunRequest;
  dispatched: boolean;
}

/** 内存假端口的共享状态：快照、尝试、交接、Run 与待回放结果。 */
interface FakeState {
  snapshots: Map<string, FormationSnapshot>;
  attempts: FormationStepAttemptRecord[];
  handoffs: FormationHandoffRecord[];
  runs: Map<string, FakeRun>;
  results: Map<string, StepRunResult>;
  failing: Set<string>;
  dispatchOrder: string[];
}

/** 建一份空状态。 */
const createState = (): FakeState => ({
  snapshots: new Map(),
  attempts: [],
  handoffs: [],
  runs: new Map(),
  results: new Map(),
  failing: new Set(),
  dispatchOrder: [],
});

/** 把步骤补丁落到内存步骤行：activeRunId 为 null 表示清空，其余按字段覆盖。 */
const patchedStep = (current: FormationStepRecord, patch: FormationStepPatch): FormationStepRecord => ({
  ...current,
  ...(patch.state !== undefined ? { state: patch.state } : {}),
  ...(patch.activeRunId !== undefined ? { activeRunId: patch.activeRunId ?? undefined } : {}),
  ...(patch.outputRevision !== undefined ? { outputRevision: patch.outputRevision } : {}),
  ...(patch.inputRevision !== undefined ? { inputRevision: patch.inputRevision } : {}),
  ...(patch.degradedTo !== undefined ? { degradedTo: patch.degradedTo } : {}),
  ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
  updatedAt: patch.updatedAt,
});

/** 按状态构造端口；scenarioOf 只认已登记的场景号，extraScenarios 供合著用例追加登记。 */
const createPorts = (state: FakeState, extraScenarios: readonly FormationScenarioInput[] = []): FormationExecutorPorts & CollaborationContinuationPorts => {
  const scenarios = [SCENARIO, ...extraScenarios];
  const ports: FormationExecutorPorts & CollaborationContinuationPorts = {
    formationInsert(formation: FormationRecord, steps: readonly FormationStepRecord[]): void {
      state.snapshots.set(formation.formationId, {
        formation,
        steps: steps.map((step) => ({ ...step, dependsOn: [...step.dependsOn] })),
      });
    },
    formationGet(formationId: string): FormationSnapshot | undefined {
      return state.snapshots.get(formationId);
    },
    formationStepUpdate(formationId: string, stepId: string, patch: FormationStepPatch): boolean {
      const snapshot = state.snapshots.get(formationId);
      if (snapshot === undefined) return false;
      const index = snapshot.steps.findIndex((step) => step.stepId === stepId);
      const current = snapshot.steps[index];
      if (current === undefined) return false;
      snapshot.steps[index] = patchedStep(current, patch);
      return true;
    },
    formationStepCas(formationId, stepId, patch, expected) {
      const snapshot = state.snapshots.get(formationId);
      const index = snapshot?.steps.findIndex((step) => step.stepId === stepId) ?? -1;
      const current = snapshot?.steps[index];
      if (snapshot === undefined || index < 0 || current === undefined) return false;
      if (current.state !== expected.state || current.attempts !== expected.attempts
        || current.activeRunId !== expected.activeRunId) return false;
      snapshot.steps[index] = patchedStep(current, patch);
      return true;
    },
    formationHandoffAppend(handoff: FormationHandoffRecord): void {
      state.handoffs.push(handoff);
    },
    formationAttemptInsert(record: FormationStepAttemptRecord): void {
      state.attempts.push(record);
    },
    formationAttemptSettle(
      formationId: string,
      stepId: string,
      attempt: number,
      outcome: FormationAttemptOutcome,
      settledAt: string,
    ): boolean {
      const target = state.attempts.find(
        (item) => item.formationId === formationId && item.stepId === stepId
          && item.attempt === attempt && item.outcome === null,
      );
      if (target === undefined) return false;
      target.outcome = outcome;
      target.settledAt = settledAt;
      return true;
    },
    formationAttemptByRun(runId: string): FormationStepAttemptRecord | undefined {
      return state.attempts.find((item) => item.runId === runId);
    },
    scenarioOf(scenarioId: string): FormationScenarioInput | undefined {
      return scenarios.find((item) => item.scenarioId === scenarioId);
    },
    createStepRun(request: StepRunRequest): string {
      const runId = `${request.formationId}:${request.stepId}:${request.attempt}`;
      state.runs.set(runId, {
        request,
        dispatched: false,
      });
      return runId;
    },
    async dispatchStepRun(runId: string): Promise<void> {
      state.dispatchOrder.push(runId);
      if (state.failing.has(runId)) throw new Error(`DISPATCH_FAILED ${runId}`);
      const run = state.runs.get(runId);
      if (run !== undefined) run.dispatched = true;
    },
    runResultOf(runId: string): StepRunResult | undefined {
      return state.results.get(runId);
    },
    now(): string {
      return AT;
    },
  };
  return ports;
};

/** 建好队形与端口，返回三者供各用例使用。 */
const setup = (): { state: FakeState; ports: FormationExecutorPorts } => {
  const state = createState();
  const ports = createPorts(state);
  startFormation(ports, {
    formationId: FORMATION_ID, workId: 'work.executor', plan: twoStepPlan(), formationKind: 'single-direct',
    initiator: { actorId: 'operator.executor', kind: 'operator' },
  });
  return { state, ports };
};

/** 取指定步骤的运行时形态；队形必须存在。 */
const stepOf = (ports: FormationExecutorPorts, stepId: string, formationId = FORMATION_ID) => {
  const formation = formationOf(ports, formationId);
  assert.ok(formation !== undefined, '队形必须存在');
  const step = formation.steps.find((item) => item.stepId === stepId);
  assert.ok(step !== undefined, `步骤 ${stepId} 必须存在`);
  return step;
};

test('建队形：步骤行数等于计划步骤数，首步 PENDING，视图可读；场景未登记抛 FORMATION_SCENARIO_UNKNOWN', () => {
  const { state, ports } = setup();
  const snapshot = state.snapshots.get(FORMATION_ID);
  assert.ok(snapshot !== undefined);
  assert.equal(snapshot.steps.length, 2);
  assert.equal(snapshot.steps[0]?.stepId, 'draft');
  assert.equal(snapshot.steps[0]?.state, 'PENDING');
  assert.equal(snapshot.formation.planRevision, 3);
  assert.equal(snapshot.formation.initiatedBy, 'operator.executor');
  assert.equal(snapshot.formation.initiatorKind, 'operator');
  const view = formationStepView(ports, FORMATION_ID);
  assert.ok(view !== undefined);
  assert.equal(view.steps.length, 2);
  assert.equal(view.steps.find((step) => step.stepId === 'draft')?.state, 'PENDING');

  const missing = createState();
  const missingPorts = createPorts(missing);
  assert.throws(
    () => startFormation(missingPorts, {
      formationId: 'formation.missing',
      workId: 'work.executor',
      plan: twoStepPlan('scenario.missing'),
      formationKind: 'single-direct',
      initiator: { actorId: 'operator.executor', kind: 'operator' },
    }),
    (error: unknown) => error instanceof PlatformError && error.code === 'FORMATION_SCENARIO_UNKNOWN',
  );
});

test('formation_kind 写入调用方传入的队形种类：合著场景判定为 coauthor', () => {
  const target = SCENARIOS_V1.find((item) => item.id === 'dvp.produce');
  assert.ok(target !== undefined, '内置场景 dvp.produce 必须存在');
  const plan = planFromScenario({ scenario: target, planId: 'plan.coauthor', version: 1 });
  const state = createState();
  const ports = createPorts(state, [formationScenarioInput(target, plan)]);
  startFormation(ports, {
    formationId: 'formation.coauthor',
    workId: 'work.executor',
    plan,
    formationKind: formationForScenario(target),
    initiator: { actorId: 'operator.executor', kind: 'operator' },
  });
  const snapshot = state.snapshots.get('formation.coauthor');
  assert.ok(snapshot !== undefined);
  assert.equal(snapshot.formation.formationKind, 'coauthor');
});

test('launchReadySteps：只认领拓扑就绪的首步并建一个 Run，尝试行同时写入，再次调用不重复认领', () => {
  const { state, ports } = setup();
  const launched = launchReadySteps(ports, FORMATION_ID);
  assert.deepEqual(launched, [`${FORMATION_ID}:draft:1`]);
  assert.equal(state.attempts.length, 1);
  const attempt = state.attempts[0];
  assert.ok(attempt !== undefined);
  assert.equal(attempt.stepId, 'draft');
  assert.equal(attempt.attempt, 1);
  assert.equal(attempt.runId, `${FORMATION_ID}:draft:1`);
  assert.equal(attempt.outcome, null);
  assert.equal(attempt.claimedAt, AT);
  assert.equal(attempt.settledAt, null);
  assert.equal(state.runs.size, 1);
  const run = state.runs.get(`${FORMATION_ID}:draft:1`);
  assert.ok(run !== undefined);
  assert.equal(run.request.workId, 'work.executor');
  assert.equal(run.request.planId, 'plan.executor');
  assert.equal(run.request.roleId, 'role.lead');
  assert.equal(run.request.attempt, 1);
  assert.equal(stepOf(ports, 'draft').state, 'RUNNING');
  assert.equal(stepOf(ports, 'review').state, 'PENDING');

  assert.deepEqual(launchReadySteps(ports, FORMATION_ID), []);
  assert.equal(state.attempts.length, 1);
  assert.equal(state.runs.size, 1);
});

test('终态回写：步骤状态与尝试结果一致，下游收到一条锁定输出修订的交接', () => {
  const { state, ports } = setup();
  const [runId] = launchReadySteps(ports, FORMATION_ID);
  assert.ok(runId !== undefined);
  state.results.set(runId, { outcome: 'DONE', outputRevision: 7, artifactDigest: 'digest-draft' });

  assert.equal(onStepRunTerminal(ports, runId), 'SETTLED');
  const draft = stepOf(ports, 'draft');
  assert.equal(draft.state, 'DONE');
  assert.equal(draft.outputRevision, '7');
  assert.equal(draft.activeRunId, undefined);
  const attempt = state.attempts[0];
  assert.ok(attempt !== undefined);
  assert.equal(attempt.outcome, 'DONE');
  assert.equal(attempt.settledAt, AT);
  assert.equal(state.handoffs.length, 1);
  const handoff = state.handoffs[0];
  assert.ok(handoff !== undefined);
  assert.equal(handoff.handoffId, `${FORMATION_ID}:draft:1:review`);
  assert.equal(handoff.fromStep, 'draft');
  assert.equal(handoff.toStep, 'review');
  assert.equal(handoff.runId, runId);
  assert.equal(handoff.revision, '7');
  assert.equal(handoff.artifactDigest, 'digest-draft');
  assert.equal(handoff.createdAt, AT);

  assert.equal(onStepRunTerminal(ports, runId), 'IGNORED');
  assert.equal(state.handoffs.length, 1);
});

test('不是队形里的 runId 返回 IGNORED 且零写入', () => {
  const { state, ports } = setup();
  assert.equal(onStepRunTerminal(ports, `${FORMATION_ID}:ghost:1`), 'IGNORED');
  assert.equal(resolveStepUnknown(ports, {
    runId: `${FORMATION_ID}:ghost:1`,
    disposition: 'DONE',
    evidenceRef: 'evidence.ghost',
  }), 'IGNORED');
  assert.equal(state.attempts.length, 0);
  assert.equal(state.handoffs.length, 0);
});

test('UNKNOWN 占槽：结果取不到按 UNKNOWN 结算，解除后步骤按处置收口并可继续放行下游', () => {
  const { state, ports } = setup();
  const [runId] = launchReadySteps(ports, FORMATION_ID);
  assert.ok(runId !== undefined);

  assert.equal(onStepRunTerminal(ports, runId), 'SETTLED');
  const unknown = stepOf(ports, 'draft');
  assert.equal(unknown.state, 'UNKNOWN');
  assert.equal(unknown.activeRunId, runId);
  const attempt = state.attempts[0];
  assert.ok(attempt !== undefined);
  assert.equal(attempt.outcome, 'UNKNOWN');
  assert.equal(attempt.settledAt, AT);
  assert.deepEqual(launchReadySteps(ports, FORMATION_ID), []);

  assert.equal(resolveStepUnknown(ports, {
    runId,
    disposition: 'DONE',
    evidenceRef: 'evidence.reconcile',
    outputRevision: 11,
  }), 'RESOLVED');
  const resolved = stepOf(ports, 'draft');
  assert.equal(resolved.state, 'DONE');
  assert.equal(resolved.outputRevision, '11');
  assert.equal(resolved.activeRunId, undefined);
  assert.deepEqual(launchReadySteps(ports, FORMATION_ID), [`${FORMATION_ID}:review:1`]);
  assert.equal(state.attempts.length, 2);
});

test('dispatchStepRuns：单个派发失败计数后继续其余', async () => {
  const { state, ports } = setup();
  const runIds = [`${FORMATION_ID}:draft:1`, `${FORMATION_ID}:review:1`];
  state.failing.add(runIds[0] ?? '');
  const result = await dispatchStepRuns(ports, runIds);
  assert.deepEqual(result, { dispatched: 1, failed: 1 });
  assert.deepEqual(state.dispatchOrder, runIds);
});

test('isFormationComplete：全部步骤到终态才为真', () => {
  const { state, ports } = setup();
  const initial = formationOf(ports, FORMATION_ID);
  assert.ok(initial !== undefined);
  assert.equal(isFormationComplete(initial), false);

  const draftRun = launchReadySteps(ports, FORMATION_ID)[0];
  assert.ok(draftRun !== undefined);
  state.results.set(draftRun, { outcome: 'DONE', outputRevision: 1 });
  assert.equal(onStepRunTerminal(ports, draftRun), 'SETTLED');
  const afterDraft = formationOf(ports, FORMATION_ID);
  assert.ok(afterDraft !== undefined);
  assert.equal(isFormationComplete(afterDraft), false);

  const reviewRun = launchReadySteps(ports, FORMATION_ID)[0];
  assert.ok(reviewRun !== undefined);
  state.results.set(reviewRun, { outcome: 'DONE', outputRevision: 2 });
  assert.equal(onStepRunTerminal(ports, reviewRun), 'SETTLED');
  const afterReview = formationOf(ports, FORMATION_ID);
  assert.ok(afterReview !== undefined);
  assert.equal(isFormationComplete(afterReview), true);
});

/** K9 真实合著拓扑夹具：用真实 executor 推进到 integrate DONE（review 仍 PENDING）。 */
const coauthorAtIntegrated = () => {
  const target = SCENARIOS_V1.find((item) => item.id === 'dvp.produce');
  assert.ok(target !== undefined, '内置场景 dvp.produce 必须存在');
  const plan = planFromScenario({ scenario: target, planId: 'plan.coauthor.k9', version: 1 });
  const state = createState();
  const ports = createPorts(state, [formationScenarioInput(target, plan)]);
  const fid = 'formation.coauthor.k9';
  startFormation(ports, {
    formationId: fid, workId: 'work.executor', plan, formationKind: formationForScenario(target),
    initiator: { actorId: 'operator.executor', kind: 'operator' },
  });
  for (let guard = 0; guard < 20; guard += 1) {
    const snapshot = state.snapshots.get(fid);
    if (snapshot?.steps.find((step) => step.stepId === 'integrate')?.state === 'DONE') break;
    const runs = launchReadySteps(ports, fid).filter((runId) => !runId.includes(':review:'));
    assert.ok(runs.length > 0);
    for (const runId of runs) {
      state.results.set(runId, { outcome: 'DONE', outputRevision: 1 });
      assert.equal(onStepRunTerminal(ports, runId), 'SETTLED');
    }
  }
  return { state, ports, fid };
};

test('K9/K10 旧非协作队形不受影响：integrate DONE 后无续作重开时 review 仍按依赖就绪放行，SKIPPED/CANCELLED 不误阻', () => {
  const { state, ports, fid } = coauthorAtIntegrated();
  assert.equal(stepOf(ports, 'integrate', fid).state, 'DONE');
  assert.equal(stepOf(ports, 'lead', fid).state, 'DONE');
  assert.equal(stepOf(ports, 'review', fid).state, 'PENDING');
  // K10/CR03：同轮其它步骤为真正终态 SKIPPED/CANCELLED 时不得误阻独立复核。
  const snapshot = state.snapshots.get(fid);
  assert.ok(snapshot !== undefined);
  const skipped = snapshot.steps.find((step) => step.stepId === 'contribute-1');
  const cancelled = snapshot.steps.find((step) => step.stepId === 'contribute-2');
  assert.ok(skipped !== undefined && cancelled !== undefined);
  skipped.state = 'SKIPPED';
  cancelled.state = 'CANCELLED';
  assert.deepEqual(launchReadySteps(ports, fid), [`${fid}:review:1`]);
});

test('K9 主笔续作门禁：重开主笔 PENDING 后只派主笔新 attempt（同岗=整合岗位），物化完成前不派 review', () => {
  const { state, ports, fid } = coauthorAtIntegrated();
  const leadRole = stepOf(ports, 'lead', fid).roleId;
  assert.equal(stepOf(ports, 'integrate', fid).roleId, leadRole, '真实拓扑 integrate 与主笔同岗');
  const opened = applyCollaborationContinuation(ports, fid, 'lead');
  assert.equal(opened.opened, true);
  assert.equal(opened.reason, 'OPENED');
  assert.equal(opened.stepId, 'lead');
  assert.equal(opened.attempt, 2);
  assert.equal(stepOf(ports, 'lead', fid).attempts, 1, '重开不改 attempts，由 claimStep 原子递增');
  assert.equal(applyCollaborationContinuation(ports, fid, 'lead').reason, 'ALREADY_OPEN', '重复请求不多开');
  const launched = launchReadySteps(ports, fid);
  assert.deepEqual(launched, [`${fid}:lead:2`]);
  assert.equal(state.runs.get(launched[0] ?? '')?.request.roleId, leadRole);
  assert.equal(state.runs.get(launched[0] ?? '')?.request.attempt, 2);
  assert.equal(stepOf(ports, 'review', fid).state, 'PENDING');
  assert.deepEqual(launchReadySteps(ports, fid), [], '主笔续作运行中不派独立复核');
  state.results.set(launched[0] ?? '', { outcome: 'DONE', outputRevision: 2 });
  assert.equal(onStepRunTerminal(ports, launched[0] ?? ''), 'SETTLED');
  assert.deepEqual(launchReadySteps(ports, fid), [`${fid}:review:1`], '主笔续作 DONE 后才放行 review');
});

test('K9 续作重开守卫：取消/STOPPED/非合法终态/补丁未命中均拒绝且不改状态', () => {
  const { state, ports, fid } = coauthorAtIntegrated();
  const snapshot = state.snapshots.get(fid);
  assert.ok(snapshot !== undefined);
  snapshot.formation.cancelRequested = 1;
  assert.equal(applyCollaborationContinuation(ports, fid, 'lead').reason, 'FORMATION_INACTIVE');
  snapshot.formation.cancelRequested = 0;
  snapshot.formation.state = 'STOPPED';
  assert.equal(applyCollaborationContinuation(ports, fid, 'lead').reason, 'FORMATION_INACTIVE');
  snapshot.formation.state = 'ACTIVE';
  assert.equal(applyCollaborationContinuation(ports, fid, 'review').reason, 'ALREADY_OPEN');
  const leadRow = snapshot.steps.find((step) => step.stepId === 'lead');
  assert.ok(leadRow !== undefined);
  leadRow.state = 'FAILED';
  assert.equal(applyCollaborationContinuation(ports, fid, 'lead').reason, 'STATE_NOT_REOPENABLE');
  leadRow.state = 'DONE';
  const rejecting = { formationGet: ports.formationGet, formationStepCas: () => false };
  assert.equal(applyCollaborationContinuation(rejecting, fid, 'lead').reason, 'CAS_CONFLICT');
  assert.equal(stepOf(ports, 'lead', fid).state, 'DONE');
  // K10/CR04：CAS 冲突后重读发现并发者已把目标置为进行中 → 幂等返回 ALREADY_OPEN（不叠加 attempt）。
  const racing = {
    formationGet: ports.formationGet,
    formationStepCas: () => {
      leadRow.state = 'PENDING';
      return false;
    },
  };
  assert.equal(applyCollaborationContinuation(racing, fid, 'lead').reason, 'ALREADY_OPEN');
  assert.equal(stepOf(ports, 'lead', fid).attempts, 1);
});

test('K12 修订计划复核门禁：reviewReadyOf=false 暂不派复核，undefined=非计划兼容放行，true=放行', () => {
  const blocked = coauthorAtIntegrated();
  const gated: FormationExecutorPorts = { ...blocked.ports, reviewReadyOf: () => false };
  assert.deepEqual(launchReadySteps(gated, blocked.fid), [], '最新物化未完成/目标不符暂不派复核');
  assert.equal(stepOf(blocked.ports, 'review', blocked.fid).state, 'PENDING');
  const compat = coauthorAtIntegrated();
  assert.deepEqual(launchReadySteps(compat.ports, compat.fid), [`${compat.fid}:review:1`], '非计划队形不误阻');
  const ready = coauthorAtIntegrated();
  const cleared: FormationExecutorPorts = { ...ready.ports, reviewReadyOf: () => true };
  assert.deepEqual(launchReadySteps(cleared, ready.fid), [`${ready.fid}:review:1`], '物化与目标核对通过后放行');
});

test('K15 协作形态复核门：reviewReadyOf=false 不派发且不建复核 Run；undefined 仅普通兼容放行', () => {
  const blocked = coauthorAtIntegrated();
  let created = 0;
  const gated: FormationExecutorPorts = {
    ...blocked.ports,
    createStepRun: (request) => { created += 1; return blocked.ports.createStepRun(request); },
    reviewReadyOf: () => false,
  };
  assert.deepEqual(launchReadySteps(gated, blocked.fid), []);
  assert.equal(created, 0, '被拦时不建步骤 Run');
  assert.equal(stepOf(blocked.ports, 'review', blocked.fid).state, 'PENDING');
  const allowed = coauthorAtIntegrated();
  const compat: FormationExecutorPorts = { ...allowed.ports, reviewReadyOf: () => undefined };
  assert.deepEqual(launchReadySteps(compat, allowed.fid), [`${allowed.fid}:review:1`], '普通无计划队形兼容放行');
});

test('K13 formation-ports 透传 reviewReadyOf：未注入无端口（非计划兼容），注入后原样透传', () => {
  const calls: Array<[string, string]> = [];
  const ports = createFormationPorts({
    reviewReadyOf: (formationId: string, stepId: string) => { calls.push([formationId, stepId]); return false; },
  } as never, {});
  assert.equal(ports.reviewReadyOf?.('f-1', 'review'), false);
  assert.deepEqual(calls, [['f-1', 'review']]);
  assert.equal(createFormationPorts({} as never, {}).reviewReadyOf, undefined);
});

/** K16 混批夹具：在 K9 合著拓扑（review 已就绪）上追加第二个就绪复核步骤，构成同批多复核步骤。 */
const withSecondReview = () => {
  const fixture = coauthorAtIntegrated();
  const snapshot = fixture.state.snapshots.get(fixture.fid);
  assert.ok(snapshot !== undefined);
  const review = snapshot.steps.find((step) => step.stepId === 'review');
  assert.ok(review !== undefined);
  (snapshot.formation as { maxConcurrency: number }).maxConcurrency = 4;
  snapshot.steps.push({
    ...review, stepId: 'review-2', position: (review.position ?? 0) + 1, state: 'PENDING', attempts: 0,
  });
  return fixture;
};

test('K16 复核门审计抛错混批：先统一预检全部复核门，抛错上抛且本批零创建；false 只暂缓该步', () => {
  const throwing = withSecondReview();
  const runsBefore = throwing.state.runs.size;
  const attemptsBefore = throwing.state.attempts.length;
  let created = 0;
  const calls: string[] = [];
  const throwingPorts: FormationExecutorPorts = {
    ...throwing.ports,
    createStepRun: (request) => { created += 1; return throwing.ports.createStepRun(request); },
    reviewReadyOf: (_formationId, stepId) => {
      calls.push(stepId);
      if (stepId === 'review-2') throw new PlatformError('COLLAB_REVIEW_AUDIT_FAILED', 'audit store offline');
      return true;
    },
  };
  assert.throws(() => launchReadySteps(throwingPorts, throwing.fid), (error: unknown) =>
    error instanceof PlatformError && error.code === 'COLLAB_REVIEW_AUDIT_FAILED');
  assert.deepEqual(calls, ['review', 'review-2'], '按原顺序预检全部复核门');
  assert.equal(created, 0, '复核门抛错时本批零创建（不得先建前面复核步骤 Run）');
  assert.equal(throwing.state.runs.size, runsBefore);
  assert.equal(throwing.state.attempts.length, attemptsBefore);
  assert.equal(stepOf(throwing.ports, 'review', throwing.fid).state, 'PENDING');
  assert.equal(stepOf(throwing.ports, 'review-2', throwing.fid).state, 'PENDING');

  // 反测：复核门 false 只暂缓该步，其余预检通过的可派步骤按原顺序创建（不越过阻塞也不误停全批）。
  const gated = withSecondReview();
  const gatedPorts: FormationExecutorPorts = {
    ...gated.ports,
    reviewReadyOf: (_formationId, stepId) => stepId === 'review',
  };
  assert.deepEqual(launchReadySteps(gatedPorts, gated.fid), [`${gated.fid}:review:1`]);
  assert.equal(stepOf(gated.ports, 'review', gated.fid).state, 'RUNNING');
  assert.equal(stepOf(gated.ports, 'review-2', gated.fid).state, 'PENDING');
});
