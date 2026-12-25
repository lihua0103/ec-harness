/** A01 队形门禁测试：真实 runtime 内核 + 真实 dvp.produce 合著拓扑 + 内存端口。验证主责（lead）
 *  未完成时供稿被预算降级（DEGRADED）后，整合（integrate）不得经降级供稿越过主责启动；主责
 *  DONE 后照常放行（合法降级保留），与主责无依赖关系的并行步骤不误阻；并直测导出纯谓词
 *  hasIncompleteLeadUpstream（存量派发路径复用同一闸）。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { FormationScenarioInput } from '@ec-clinical/platform-runtime';
import type {
  FormationHandoffRecord, FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../src/formation-store.js';
import type {
  FormationAttemptOutcome, FormationStepAttemptRecord,
} from '../src/formation-attempt-store.js';
import {
  formationOf, hasIncompleteLeadUpstream, launchReadySteps, onStepRunTerminal, startFormation,
  type FormationExecutorPorts, type StepRunRequest, type StepRunResult,
} from '../src/formation-executor/formation-executor.js';
import { formationForScenario } from '../src/scenarios/formations.js';
import { formationScenarioInput, planFromScenario } from '../src/scenarios/plan-from-scenario.js';
import { SCENARIOS_V1 } from '../src/scenarios/scenarios.v1.js';

const AT = '2026-12-24T00:00:00.000Z';
const FID = 'formation.a01.gates';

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
}

/** 建一份空状态。 */
const createState = (): FakeState => ({
  snapshots: new Map(),
  attempts: [],
  handoffs: [],
  runs: new Map(),
  results: new Map(),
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

/** 内存假端口：按 formation-store / formation-attempt-store 的内存形态落数据，执行器只经端口读写。 */
const createPorts = (
  state: FakeState,
  extraScenarios: readonly FormationScenarioInput[] = [],
): FormationExecutorPorts => {
  const scenarios = [...extraScenarios];
  const ports: FormationExecutorPorts = {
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
      state.runs.set(runId, { request, dispatched: false });
      return runId;
    },
    async dispatchStepRun(runId: string): Promise<void> {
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

/** 取指定步骤的运行时形态；队形与步骤必须存在。 */
const stepOf = (ports: FormationExecutorPorts, stepId: string, formationId = FID) => {
  const formation = formationOf(ports, formationId);
  assert.ok(formation !== undefined, '队形必须存在');
  const step = formation.steps.find((item) => item.stepId === stepId);
  assert.ok(step !== undefined, `步骤 ${stepId} 必须存在`);
  return step;
};

/** 整合未被越过的统一断言：仍 PENDING、零 Run、零尝试行。 */
const assertIntegrateUntouched = (state: FakeState, ports: FormationExecutorPorts): void => {
  assert.equal(stepOf(ports, 'integrate').state, 'PENDING');
  assert.ok([...state.runs.keys()].every((runId) => !runId.includes(':integrate:')), '整合零建 Run');
  assert.equal(state.attempts.some((item) => item.stepId === 'integrate'), false, '整合零尝试行');
};

/** A01 夹具：真实 dvp.produce 合著拓扑（lead → 供稿 → integrate → review），并按预算停单同口径
 *  把主责、整合、复核之外的全部步骤经真实端口落 DEGRADED（degradedTo 记兜底去向），主责保持未完成。 */
const a01Fixture = (): { state: FakeState; ports: FormationExecutorPorts } => {
  const target = SCENARIOS_V1.find((item) => item.id === 'dvp.produce');
  assert.ok(target !== undefined, '内置场景 dvp.produce 必须存在');
  const plan = planFromScenario({ scenario: target, planId: 'plan.a01.gates', version: 1 });
  const state = createState();
  const ports = createPorts(state, [formationScenarioInput(target, plan)]);
  startFormation(ports, {
    formationId: FID, workId: 'work.executor', plan, formationKind: formationForScenario(target),
    initiator: { actorId: 'operator.executor', kind: 'operator' },
  });
  const snapshot = state.snapshots.get(FID);
  assert.ok(snapshot !== undefined);
  (snapshot.formation as { maxConcurrency: number }).maxConcurrency = 8;
  const feedIds = snapshot.steps
    .filter((step) => step.stepId !== 'lead' && step.stepId !== 'integrate' && step.stepId !== 'review')
    .map((step) => step.stepId);
  assert.ok(feedIds.length > 0, '真实拓扑必须有依赖主责的供稿步骤');
  for (const stepId of feedIds) {
    assert.equal(
      ports.formationStepUpdate(FID, stepId, {
        state: 'DEGRADED', degradedTo: 'escalation:mark-not-qc-passed', updatedAt: AT,
      }),
      true,
      '供稿经真实端口落 DEGRADED 必须命中',
    );
  }
  const integrate = snapshot.steps.find((step) => step.stepId === 'integrate');
  assert.ok(integrate !== undefined, '真实拓扑必须有 integrate 步骤');
  assert.ok(
    integrate.dependsOn.length > 0 && integrate.dependsOn.every((id) => feedIds.includes(id)),
    'integrate 须经降级供稿依赖主责（A01 缺陷前提）',
  );
  return { state, ports };
};

test('A01 负向：主责未完成（PENDING/RUNNING/FAILED）时供稿全降级也不放行整合，零建 Run', () => {
  const { state, ports } = a01Fixture();
  // 主责 PENDING：唯一可派的是主责本身；整合不得经降级供稿越过主责。
  assert.deepEqual(launchReadySteps(ports, FID), [`${FID}:lead:1`]);
  assertIntegrateUntouched(state, ports);
  // 主责 RUNNING：整合仍被拦，本拍零派发。
  assert.deepEqual(launchReadySteps(ports, FID), []);
  assertIntegrateUntouched(state, ports);
  // 主责 FAILED（真实终态回写，仍可重试=未完成）：整合同样不得越过。
  const leadRun = `${FID}:lead:1`;
  state.results.set(leadRun, { outcome: 'FAILED', failureReason: 'a01-lead-failed' });
  assert.equal(onStepRunTerminal(ports, leadRun), 'SETTLED');
  assert.equal(stepOf(ports, 'lead').state, 'FAILED');
  const retried = launchReadySteps(ports, FID);
  assert.ok(retried.every((runId) => runId.includes(':lead:')), '只允许重试主责本身');
  assertIntegrateUntouched(state, ports);
});

test('A01 正向：主责 DONE 后整合经降级供稿照常放行，合法降级不被改写', () => {
  const { state, ports } = a01Fixture();
  const leadRun = launchReadySteps(ports, FID)[0];
  assert.ok(leadRun !== undefined);
  state.results.set(leadRun, { outcome: 'DONE', outputRevision: 1, artifactDigest: 'digest.a01.lead' });
  assert.equal(onStepRunTerminal(ports, leadRun), 'SETTLED');
  assert.equal(stepOf(ports, 'lead').state, 'DONE');
  assert.deepEqual(launchReadySteps(ports, FID), [`${FID}:integrate:1`], '主责 DONE 后整合放行');
  const integrate = stepOf(ports, 'integrate');
  assert.equal(integrate.state, 'RUNNING');
  assert.equal(integrate.activeRunId, `${FID}:integrate:1`);
  const attempt = state.attempts.find((item) => item.stepId === 'integrate');
  assert.ok(attempt !== undefined);
  assert.equal(attempt.attempt, 1);
  assert.equal(attempt.runId, `${FID}:integrate:1`);
  const snapshot = state.snapshots.get(FID);
  assert.ok(snapshot !== undefined);
  for (const row of snapshot.steps) {
    if (row.stepId === 'lead' || row.stepId === 'integrate' || row.stepId === 'review') continue;
    assert.equal(row.state, 'DEGRADED', '合法降级保留：供稿不被重派或改写');
    assert.ok(row.degradedTo !== undefined);
  }
});

test('A01 不误阻并行：与主责无依赖关系的并行步骤照常派发，整合仍被拦', () => {
  const { state, ports } = a01Fixture();
  const snapshot = state.snapshots.get(FID);
  assert.ok(snapshot !== undefined);
  const contribute1 = snapshot.steps.find((step) => step.stepId === 'contribute-1');
  assert.ok(contribute1 !== undefined, '真实拓扑必须有 contribute-1');
  snapshot.steps.push({
    ...contribute1,
    stepId: 'parallel-consult',
    dependsOn: [],
    state: 'PENDING',
    attempts: 0,
    position: (contribute1.position ?? 0) + 100,
  });
  assert.deepEqual(
    launchReadySteps(ports, FID),
    [`${FID}:lead:1`, `${FID}:parallel-consult:1`],
    '并行步骤不误阻，整合仍被拦',
  );
  assertIntegrateUntouched(state, ports);
  assert.deepEqual(launchReadySteps(ports, FID), [], '主责与并行在跑时本拍零派发');
});

test('A01 纯谓词：hasIncompleteLeadUpstream 按 kind/dependsOn 判上游闭包，不依赖目标自身状态', () => {
  const rows = [
    { stepId: 'lead', kind: 'lead', state: 'RUNNING', dependsOn: [] as string[] },
    { stepId: 'feed-1', kind: 'contribution', state: 'DEGRADED', dependsOn: ['lead'] },
    { stepId: 'integrate', kind: 'contribution', state: 'PENDING', dependsOn: ['feed-1'] },
    { stepId: 'parallel', kind: 'contribution', state: 'PENDING', dependsOn: [] },
  ];
  assert.equal(hasIncompleteLeadUpstream(rows, 'integrate'), true, 'RUNNING 主责未完成：经降级供稿越过判真');
  assert.equal(hasIncompleteLeadUpstream(rows, 'parallel'), false, '无主责依赖的并行步骤不误判');
  assert.equal(hasIncompleteLeadUpstream(rows, 'ghost'), false, '未知步骤无上游即放行');
  const leadDoneRows = rows.map((row) => (row.stepId === 'lead' ? { ...row, state: 'DONE' } : row));
  assert.equal(hasIncompleteLeadUpstream(leadDoneRows, 'integrate'), false, '主责 DONE 后放行');
  const runningTarget = rows.map((row) => (row.stepId === 'integrate' ? { ...row, state: 'RUNNING' } : row));
  assert.equal(hasIncompleteLeadUpstream(runningTarget, 'integrate'), true, '目标自身 RUNNING 仍可判');
  // R2：上游闭包悬空 id 阻断收口；目标自身未知保持原语义 false。
  const dangling = [
    { stepId: 'lead', kind: 'lead', state: 'DONE', dependsOn: [] as string[] },
    { stepId: 'integrate', kind: 'contribution', state: 'PENDING', dependsOn: ['ghost-feed'] },
  ];
  assert.equal(hasIncompleteLeadUpstream(dangling, 'integrate'), true, '真实上游 id 悬空即阻断');
  assert.equal(hasIncompleteLeadUpstream(dangling, 'ghost-feed'), false, '目标自身未知保持原语义');
});

test('A01-R2 补丁写失败：整批上抛、外层事务回滚零遗留，同号重试不重', () => {
  const { state, ports } = a01Fixture();
  let failLeadPatch = true;
  const failingPorts: FormationExecutorPorts = {
    ...ports,
    formationStepUpdate: (formationId, stepId, patch) => {
      if (failLeadPatch && stepId === 'lead') return false;
      return ports.formationStepUpdate(formationId, stepId, patch);
    },
  };
  // 模拟生产外层同步事务：抛错即整批回滚（含已建 Run），不吞错；非真 PG，仅内存等价回放。
  const runInTransaction = (): string[] => {
    const runsBefore = new Map(state.runs);
    const attemptsBefore = state.attempts.length;
    try {
      return launchReadySteps(failingPorts, FID);
    } catch (error) {
      state.runs = runsBefore;
      state.attempts.length = attemptsBefore;
      throw error;
    }
  };
  assert.throws(() => runInTransaction(), (error: unknown) =>
    error instanceof PlatformError && error.code === 'FORMATION_STEP_PATCH_MISSED');
  assert.equal(state.runs.size, 0, '回滚后零遗留 Run');
  assert.equal(state.attempts.length, 0, '回滚后零遗留尝试行');
  failLeadPatch = false;
  assert.deepEqual(launchReadySteps(failingPorts, FID), [`${FID}:lead:1`], '同号重试不重（attempt 仍为 1）');
  assert.equal(stepOf(ports, 'lead').attempts, 1);
  assert.equal(stepOf(ports, 'lead').state, 'RUNNING');
});

test('A01-R2 悬空依赖：dependsOn 引用不存在步骤的下游不被派发，无关并行照常', () => {
  const { state, ports } = a01Fixture();
  const snapshot = state.snapshots.get(FID);
  assert.ok(snapshot !== undefined);
  const contribute1 = snapshot.steps.find((step) => step.stepId === 'contribute-1');
  assert.ok(contribute1 !== undefined, '真实拓扑必须有 contribute-1');
  snapshot.steps.push({
    ...contribute1,
    stepId: 'dangling-step',
    dependsOn: ['ghost-upstream'],
    state: 'PENDING',
    attempts: 0,
    position: (contribute1.position ?? 0) + 200,
  });
  assert.deepEqual(launchReadySteps(ports, FID), [`${FID}:lead:1`], '只派主责，悬空步被阻断');
  assert.equal(stepOf(ports, 'dangling-step').state, 'PENDING');
  assert.ok([...state.runs.keys()].every((runId) => !runId.includes(':dangling-step:')), '悬空步零建 Run');
});
