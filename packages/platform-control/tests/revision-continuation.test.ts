/** K9 协作续作闭环测试（非 PG）：真实合著拓扑（integrate 与主笔同岗）+ 真实 executor 调度/结算 +
 *  真实协作接线（生产修订服务，内存仓库/分配器）+ 固定执行主体夹具；后续主笔/复核 run 全部由
 *  applyCollaborationContinuation 重开 + launchReadySteps 真实建出，不直注假后续 run。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { InMemoryRevisionAllocator } from '../src/delivery/revision-allocator.js';
import type { RunRecord } from '../src/store.js';
import type {
  FormationHandoffRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../src/formation-store.js';
import type { FormationAttemptOutcome, FormationStepAttemptRecord } from '../src/formation-attempt-store.js';
import {
  createProductionRevisionService, deserializeRevisionPlan, serializeRevisionPlan,
  type RevisionProductionStore,
} from '../src/collaboration/revision-production.js';
import type { RevisionPlanRepository } from '../src/collaboration/revision-service.js';
import type { ExecutionActorResolver } from '../src/collaboration/revision-actor.js';
import { createCollaborationRevisionWiring } from '../src/collaboration/revision-wiring.js';
import {
  applyCollaborationContinuation, launchReadySteps, onStepRunTerminal, startFormation,
  type CollaborationContinuationPorts, type FormationExecutorPorts, type StepRunRequest, type StepRunResult,
} from '../src/formation-executor/formation-executor.js';
import { formationForScenario } from '../src/scenarios/formations.js';
import { formationScenarioInput, planFromScenario } from '../src/scenarios/plan-from-scenario.js';
import { SCENARIOS_V1 } from '../src/scenarios/scenarios.v1.js';

const FID = 'formation.k9';
const PLAN_ID = `collab-plan-${FID}`;
const AT = '2026-12-22T00:00:00.000Z';
const SHA = (c: string) => c.repeat(64);
const isCode = (code: string) => (error: unknown) => error instanceof PlatformError && error.code === code;

interface K9State {
  snapshots: Map<string, FormationSnapshot>;
  attempts: FormationStepAttemptRecord[];
  handoffs: FormationHandoffRecord[];
  runs: Map<string, { request: StepRunRequest }>;
  results: Map<string, StepRunResult>;
  artifactSha: Map<string, string>;
}

const patchedStep = (current: FormationStepRecord, patch: FormationStepPatch): FormationStepRecord => ({
  ...current,
  ...(patch.state !== undefined ? { state: patch.state } : {}),
  ...(patch.activeRunId !== undefined ? { activeRunId: patch.activeRunId ?? undefined } : {}),
  ...(patch.outputRevision !== undefined ? { outputRevision: patch.outputRevision } : {}),
  ...(patch.inputRevision !== undefined ? { inputRevision: patch.inputRevision } : {}),
  ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
  updatedAt: patch.updatedAt,
});

function setupK9() {
  const target = SCENARIOS_V1.find((item) => item.id === 'dvp.produce');
  assert.ok(target !== undefined, '内置场景 dvp.produce 必须存在');
  const plan = planFromScenario({ scenario: target, planId: 'plan.k9', version: 1 });
  const stepRoles = new Map(plan.steps.map((step) => [step.stepId, step.roleId]));
  const state: K9State = {
    snapshots: new Map(), attempts: [], handoffs: [], runs: new Map(), results: new Map(), artifactSha: new Map(),
  };
  const scenarioInput = formationScenarioInput(target, plan);
  const ports: FormationExecutorPorts & CollaborationContinuationPorts = {
    formationInsert(formation, steps) {
      state.snapshots.set(formation.formationId, { formation, steps: steps.map((step) => ({ ...step, dependsOn: [...step.dependsOn] })) });
    },
    formationGet: (formationId) => state.snapshots.get(formationId),
    formationStepUpdate(formationId, stepId, patch) {
      const snapshot = state.snapshots.get(formationId);
      const index = snapshot?.steps.findIndex((step) => step.stepId === stepId) ?? -1;
      if (snapshot === undefined || index < 0) return false;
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
    formationHandoffAppend: (handoff) => { state.handoffs.push(handoff); },
    formationAttemptInsert: (record) => { state.attempts.push(record); },
    formationAttemptSettle(formationId, stepId, attempt, outcome, settledAt) {
      const row = state.attempts.find((item) => item.formationId === formationId && item.stepId === stepId
        && item.attempt === attempt && item.outcome === null);
      if (row === undefined) return false;
      row.outcome = outcome; row.settledAt = settledAt;
      return true;
    },
    formationAttemptByRun: (runId) => state.attempts.find((item) => item.runId === runId),
    scenarioOf: (scenarioId) => (scenarioId === scenarioInput.scenarioId ? scenarioInput : undefined),
    createStepRun(request) {
      const runId = `run-${request.formationId}-${request.stepId}-${request.attempt}`;
      state.runs.set(runId, { request });
      return runId;
    },
    dispatchStepRun: async () => {},
    runResultOf: (runId) => state.results.get(runId),
    now: () => AT,
  };
  startFormation(ports, {
    formationId: FID, workId: 'work.k9', plan, formationKind: formationForScenario(target),
    initiator: { actorId: 'operator.k9', kind: 'operator' },
  });
  const snapshots = new Map<string, string>();
  const repo: RevisionPlanRepository = {
    createAttempt() {},
    load(planId) {
      const raw = snapshots.get(planId);
      return raw === undefined ? undefined : deserializeRevisionPlan(raw) ?? undefined;
    },
    save(plan) { snapshots.set(plan.planId, serializeRevisionPlan(plan)); },
    takeover(prev, next) {
      snapshots.set(prev.planId, serializeRevisionPlan(prev));
      snapshots.set(next.planId, serializeRevisionPlan(next));
    },
    listAttempts() { return []; },
  };
  const allocator = new InMemoryRevisionAllocator({ now: () => AT });
  let seq = 0;
  const service = createProductionRevisionService({
    store: {} as RevisionProductionStore, now: () => AT, uuid: () => `k9-${++seq}`,
    repository: repo, allocator,
  });
  const denied = new Set<string>();
  const actorOfKind = (stepId: string): string => {
    if (stepId === 'lead') return 'user:lead-1';
    if (stepId === 'integrate') return 'user:int-1';
    if (stepId === 'review') return 'user:qc-1';
    return 'user:dm-1';
  };
  // 固定岗位执行夹具：角色取自计划冻结岗位（不回显查询），身份按拓扑固定；查询与固定值不符即 null。
  const executionActorOf: ExecutionActorResolver = (query) => {
    const roleId = stepRoles.get(query.stepId);
    if (roleId === undefined || roleId !== query.roleId) return null;
    if (query.runId !== `run-${FID}-${query.stepId}-${query.attempt}`) return null;
    if (denied.has(query.runId)) return null;
    return {
      actorId: actorOfKind(query.stepId), kind: 'operator', roleId,
      formationId: query.formationId, stepId: query.stepId, attempt: query.attempt, runId: query.runId,
      tenantId: query.tenantId, projectId: query.projectId, regionId: query.regionId,
      source: 'test:fixed-execution-record', authorizationRef: 'exec-grant:grant-1',
    };
  };
  const verdicts = new Map<number, 'approve' | 'request_revision'>();
  const wiring = createCollaborationRevisionWiring({
    store: {} as RevisionProductionStore,
    revisionService: service,
    executionActorOf,
    qcVerdictOf: (query) => ({
      decision: verdicts.get(query.attempt) ?? 'approve',
      targetRevision: query.targetRevision,
      targetSha256: query.targetSha256,
      targetReceiptId: query.targetReceiptId,
      actorId: query.actorId,
    }),
    env: { COLLAB_REVISION_FLOW: '1' } as NodeJS.ProcessEnv,
    artifactsOf: (runId) => [{
      name: 'dvp.xlsx', digest: state.artifactSha.get(runId) ?? SHA('1'), bytes: 128,
      mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', createdAt: AT,
    }],
  });
  return { plan, stepRoles, state, ports, service, wiring, denied, verdicts };
}

type Setup = ReturnType<typeof setupK9>;

const runRecordOf = (runId: string): RunRecord => ({
  runId, workId: 'work.k9', appId: 'ec.dvp', appVersion: '1.0.0',
  releaseDigest: SHA('a'), planDigest: SHA('b'), inputDigest: SHA('c'),
  knowledge: { snapshotDigest: SHA('d'), total: 1, pluginId: 'ec.dvp', orgId: 'org-1', region: 'CN', boundAt: AT },
  model: { provider: 'p', model: 'm-1' } as never,
  snapshot: { runId, state: 'SUCCEEDED' } as never,
} as unknown as RunRecord);

/** 按 K9 服务顺序完成一个步骤 Run：协作接线 →（必要时）受控重开 → 队形结算。 */
function complete(h: Setup, runId: string, outcome: 'DONE' | 'FAILED', sha?: string) {
  if (sha !== undefined) h.state.artifactSha.set(runId, sha);
  const attempt = h.state.attempts.find((item) => item.runId === runId);
  assert.ok(attempt !== undefined, `run ${runId} 必须由真实 executor 建出`);
  assert.equal(attempt.outcome, null, '只有未结算尝试进入协作链');
  const snapshot = h.state.snapshots.get(FID);
  assert.ok(snapshot !== undefined);
  h.state.results.set(runId, { outcome });
  const wiringResult = h.wiring.onStepRunTerminal({
    formation: snapshot, run: runRecordOf(runId), attempt, outcome,
    projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN', artifact: h.wiring.artifactOfRun(runId),
  });
  if (wiringResult.continuation !== undefined) {
    const reopened = applyCollaborationContinuation(h.ports, FID, wiringResult.continuation === 'LEAD' ? 'lead' : 'review');
    assert.ok(reopened.opened || reopened.reason === 'ALREADY_OPEN', `续作重开应成功：${reopened.reason}`);
  }
  assert.equal(onStepRunTerminal(h.ports, runId), 'SETTLED');
  return wiringResult;
}

const stepStateOf = (h: Setup, stepId: string) =>
  h.state.snapshots.get(FID)?.steps.find((step) => step.stepId === stepId);

/** 用真实 launchReadySteps/complete 推进到整合完成（不派 review），核对整合后主笔已被受控重开。 */
function driveUntilIntegrated(h: Setup) {
  for (let guard = 0; guard < 30; guard += 1) {
    if (stepStateOf(h, 'integrate')?.state === 'DONE') return;
    const runs = launchReadySteps(h.ports, FID).filter((runId) => !runId.includes('-review-'));
    assert.ok(runs.length > 0, '仍有可推进步骤');
    for (const runId of runs) complete(h, runId, 'DONE');
  }
  assert.fail('未能推进到整合完成');
}

test('K9 续作闭环：真实拓扑 integrate 与主笔同岗→整合后受控重开主笔→真实物化→才放行独立 QC', () => {
  const h = setupK9();
  assert.equal(h.stepRoles.get('integrate'), h.stepRoles.get('lead'), '真实拓扑 integrate 与主笔同岗');
  driveUntilIntegrated(h);
  assert.equal(h.service.getPlan(PLAN_ID).state, 'INTEGRATED');
  assert.equal(stepStateOf(h, 'lead')?.state, 'PENDING');
  assert.equal(stepStateOf(h, 'lead')?.attempts, 1, '重开不改 attempts');
  assert.equal(stepStateOf(h, 'review')?.state, 'PENDING');
  // 下一次真实派发只放行主笔 attempt 2（同岗），review 被物化门禁挡住。
  const lead2 = launchReadySteps(h.ports, FID);
  assert.equal(lead2.length, 1);
  assert.match(lead2[0] ?? '', /-lead-2$/);
  assert.equal(h.state.runs.get(lead2[0] ?? '')?.request.roleId, h.stepRoles.get('lead'));
  assert.deepEqual(launchReadySteps(h.ports, FID), []);
  complete(h, lead2[0] ?? '', 'DONE', SHA('1'));
  assert.equal(h.service.getPlan(PLAN_ID).state, 'MATERIALIZED');
  assert.equal(h.service.getPlan(PLAN_ID).materialized[0]?.actorId, 'user:lead-1');
  // 物化完成后才派独立 QC。
  const review1 = launchReadySteps(h.ports, FID);
  assert.equal(review1.length, 1);
  assert.match(review1[0] ?? '', /-review-1$/);
  complete(h, review1[0] ?? '', 'DONE');
  const view = h.service.getPlan(PLAN_ID);
  assert.equal(view.state, 'APPROVED');
  assert.equal(view.draft?.actorId, 'user:lead-1');
  assert.equal(view.integrations[0]?.actorId, 'user:int-1');
  assert.equal(view.integrations[0]?.roleId, h.stepRoles.get('integrate'));
  assert.equal(view.materialized[0]?.actorId, 'user:lead-1');
  assert.equal(view.qcDecisions[0]?.actorId, 'user:qc-1');
});

test('K9 QC 退回续作：复核退回只判 REVISE→重开主笔新 attempt 物化→重开复核第二轮→通过', () => {
  const h = setupK9();
  driveUntilIntegrated(h);
  const lead2 = launchReadySteps(h.ports, FID)[0] ?? '';
  complete(h, lead2, 'DONE', SHA('1'));
  const review1 = launchReadySteps(h.ports, FID)[0] ?? '';
  // K10：技术成功 DONE + 显式受信判词 request_revision → 必须退回（不再按 DONE 批准）。
  h.verdicts.set(1, 'request_revision');
  complete(h, review1, 'DONE');
  assert.equal(h.service.getPlan(PLAN_ID).state, 'REVISE');
  assert.equal(stepStateOf(h, 'review')?.state, 'DONE');
  assert.equal(stepStateOf(h, 'lead')?.state, 'PENDING');
  const lead3 = launchReadySteps(h.ports, FID);
  assert.equal(lead3.length, 1);
  assert.match(lead3[0] ?? '', /-lead-3$/);
  complete(h, lead3[0] ?? '', 'DONE', SHA('2'));
  const afterRevise = h.service.getPlan(PLAN_ID);
  assert.equal(afterRevise.state, 'MATERIALIZED');
  assert.equal(afterRevise.materialized.length, 2);
  assert.equal(afterRevise.materialized[1]?.round, 1);
  assert.equal(afterRevise.materialized[1]?.actorId, 'user:lead-1');
  assert.equal(stepStateOf(h, 'review')?.state, 'PENDING', '新物化轮次重开独立复核');
  const review2 = launchReadySteps(h.ports, FID);
  assert.equal(review2.length, 1);
  assert.match(review2[0] ?? '', /-review-2$/);
  complete(h, review2[0] ?? '', 'DONE');
  const final = h.service.getPlan(PLAN_ID);
  assert.equal(final.state, 'APPROVED');
  assert.equal(final.qcDecisions.length, 2);
  assert.equal(final.qcDecisions[1]?.targetRevision, afterRevise.materialized[1]?.revision);
  assert.equal(stepStateOf(h, 'lead')?.attempts, 3);
  assert.equal(stepStateOf(h, 'review')?.attempts, 2);
});

test('K9 不多开/无授权不降级：重复重开 ALREADY_OPEN、迟到回调无续作、缺授权不结算不重派', () => {
  const h = setupK9();
  driveUntilIntegrated(h);
  assert.equal(applyCollaborationContinuation(h.ports, FID, 'lead').reason, 'ALREADY_OPEN');
  const lead2 = launchReadySteps(h.ports, FID)[0] ?? '';
  // 无授权：受信执行记录缺失 → 协作写拒绝，不结算、不降级、步骤保持 RUNNING 不被重派、review 仍被挡。
  h.denied.add(lead2);
  assert.throws(() => complete(h, lead2, 'DONE', SHA('1')), isCode('COLLAB_EXECUTION_IDENTITY_MISSING'));
  assert.equal(h.service.getPlan(PLAN_ID).state, 'INTEGRATED');
  assert.equal(stepStateOf(h, 'lead')?.state, 'RUNNING');
  assert.equal(h.state.attempts.find((item) => item.runId === lead2)?.outcome, null);
  assert.deepEqual(launchReadySteps(h.ports, FID), []);
  h.denied.delete(lead2);
  // 恢复授权后重放同一终态：幂等物化并放行复核；迟到整合回调无续作提示。
  complete(h, lead2, 'DONE', SHA('1'));
  const review1 = launchReadySteps(h.ports, FID)[0] ?? '';
  complete(h, review1, 'DONE');
  const integrateRun = h.state.attempts.find((item) => item.stepId === 'integrate');
  assert.ok(integrateRun !== undefined);
  const late = h.wiring.onStepRunTerminal({
    formation: h.state.snapshots.get(FID) as FormationSnapshot,
    run: runRecordOf(integrateRun.runId), attempt: integrateRun, outcome: 'DONE',
    projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN', artifact: h.wiring.artifactOfRun(integrateRun.runId),
  });
  assert.equal(late.action, 'INTEGRATED');
  assert.equal(late.continuation, undefined, '已批准后的迟到整合回调不得再请求主笔续作');
  assert.equal(h.service.getPlan(PLAN_ID).state, 'APPROVED');
});
