/** 步骤 Run 终态回写（onRunTerminal）用例（C-37）：结算与步骤补丁/交接在同一 Run 终态事务里
 *  是同一原子单元——回写失败必须原样外抛让事务整体回滚，绝不吞错后照常提交（那会让尝试行
 *  已结算而步骤永久卡 RUNNING、下游交接缺失）。端口是内存假实现，不落真库。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Formation, FormationStep } from '@ec-clinical/platform-runtime';
import type {
  FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../src/formation-store.js';
import type {
  FormationAttemptOutcome, FormationStepAttemptRecord,
} from '../src/formation-attempt-store.js';
import type { OrchestrationPlanRecord } from '../src/orchestration-plan-store.js';
import type { FormationExecutorPorts, StepRunRequest } from '../src/formation-executor/formation-executor.js';
import { formationRecordOf, stepRecordsOf, type FormationStepWithLevel } from '../src/formation-executor/formation-mapping.js';
import { createFormationService, type FormationServiceDeps } from '../src/formation-executor/formation-service.js';
import type { RunRecord } from '../src/store.js';
import type { Principal } from '../src/policy.js';

const FORMATION_ID = 'formation.terminal';
const WORK_ID = 'work.terminal';
const AT = '2026-12-10T00:00:00.000Z';
const PRINCIPAL: Principal = { actorId: 'operator.terminal', kind: 'operator' };
const RUN_ID = 'run.terminal.draft.1';
const BARRIER = { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false };

/** 两步队形：draft（RUNNING、认领本 Run）→ review（PENDING、依赖 draft）。 */
const stepOf = (stepId: string, overrides: Partial<FormationStepWithLevel> = {}): FormationStepWithLevel => ({
  stepId,
  roleId: `role.${stepId}`,
  kind: 'lead',
  dependsOn: [],
  state: 'PENDING',
  attempts: 0,
  ...overrides,
});

const formationOf = (steps: readonly FormationStep[]): Formation => ({
  scenarioId: 'scenario.terminal',
  planId: 'plan.terminal',
  planVersion: 1,
  maxConcurrency: 2,
  degradable: {},
  steps,
  degradations: [],
  resolutions: [],
  cancelRequested: false,
});

const runRecordOf = (): RunRecord => ({
  runId: RUN_ID,
  workId: WORK_ID,
  appId: 'app-terminal',
  appVersion: '1.0.0',
  releaseDigest: 'digest-terminal',
  planDigest: 'plan-digest-terminal',
  inputDigest: 'input-digest-terminal',
  input: {},
  model: null,
  dispatchedThrough: null,
  result: null,
  context: {
    goal: 'synthetic goal',
    previousRuns: [],
    truncated: false,
    formation: { formationId: FORMATION_ID, planId: 'plan.terminal', stepId: 'draft', roleId: 'role.draft', attempt: 1 },
  } as RunRecord['context'] & { formation: { formationId: string; planId: string; stepId: string; roleId: string; attempt: number } },
  snapshot: { runId: RUN_ID, state: 'SUCCEEDED', revision: 2, cancelRequested: false, fencingToken: 1, barrier: BARRIER },
  createdAt: AT,
  updatedAt: AT,
});

interface UpdateCall { formationId: string; stepId: string; patch: FormationStepPatch }

interface Harness {
  deps: FormationServiceDeps;
  snapshots: Map<string, FormationSnapshot>;
  updates: UpdateCall[];
  handoffs: Array<{ handoffId: string; fromStep: string; toStep: string }>;
  attempts: Map<string, FormationStepAttemptRecord>;
  audits: Array<{ actorId: string; action: string; target: string; details: Record<string, unknown> }>;
  settleImpl(): void;
}

/** 内存假端口 + 最小服务依赖：settleImpl 由用例改写来模拟结算失败。 */
const harness = (): Harness => {
  const formation = formationOf([
    stepOf('draft', { state: 'RUNNING', attempts: 1, activeRunId: RUN_ID }),
    stepOf('review', { dependsOn: ['draft'] }),
  ]);
  const snapshots = new Map<string, FormationSnapshot>();
  const updates: UpdateCall[] = [];
  const handoffs: Array<{ handoffId: string; fromStep: string; toStep: string }> = [];
  const attempts = new Map<string, FormationStepAttemptRecord>();
  const audits: Harness['audits'] = [];
  let settleThrows = false;

  const ports: FormationExecutorPorts = {
    formationInsert(formationRecord: FormationRecord, steps: readonly FormationStepRecord[]): void {
      snapshots.set(formationRecord.formationId, {
        formation: formationRecord,
        steps: steps.map((step) => ({ ...step, dependsOn: [...step.dependsOn] })),
      });
    },
    formationGet(formationId: string): FormationSnapshot | undefined {
      return snapshots.get(formationId);
    },
    formationStepUpdate(formationId: string, stepId: string, patch: FormationStepPatch): boolean {
      updates.push({ formationId, stepId, patch });
      const snapshot = snapshots.get(formationId);
      const index = snapshot?.steps.findIndex((step) => step.stepId === stepId) ?? -1;
      const current = snapshot?.steps[index];
      if (snapshot === undefined || current === undefined) return false;
      snapshot.steps[index] = {
        ...current,
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.activeRunId !== undefined ? { activeRunId: patch.activeRunId ?? undefined } : {}),
        ...(patch.degradedTo !== undefined ? { degradedTo: patch.degradedTo } : {}),
        updatedAt: patch.updatedAt,
      };
      return true;
    },
    formationHandoffAppend(handoff): void {
      handoffs.push({ handoffId: handoff.handoffId, fromStep: handoff.fromStep, toStep: handoff.toStep });
    },
    formationAttemptInsert(record: FormationStepAttemptRecord): void {
      attempts.set(record.runId, record);
    },
    formationAttemptSettle(
      _formationId: string, _stepId: string, _attempt: number,
      _outcome: FormationAttemptOutcome, _settledAt: string,
    ): boolean {
      if (settleThrows) throw new Error('settle storage failure');
      const record = attempts.get(_formationId === FORMATION_ID ? RUN_ID : '');
      if (record !== undefined) {
        attempts.set(RUN_ID, { ...record, outcome: _outcome, settledAt: _settledAt });
      }
      return true;
    },
    formationAttemptByRun(runId: string): FormationStepAttemptRecord | undefined {
      return attempts.get(runId);
    },
    scenarioOf(): undefined {
      return undefined;
    },
    createStepRun(request: StepRunRequest): string {
      return `${request.formationId}:${request.stepId}:${request.attempt}`;
    },
    async dispatchStepRun(): Promise<void> {},
    runResultOf(runId: string): { outcome: 'DONE'; outputRevision: number } | undefined {
      return runId === RUN_ID ? { outcome: 'DONE', outputRevision: 7 } : undefined;
    },
    now(): string {
      return AT;
    },
  };
  ports.formationInsert(
    formationRecordOf(FORMATION_ID, WORK_ID, formation, 'coauthor', { actorId: PRINCIPAL.actorId, kind: PRINCIPAL.kind }),
    stepRecordsOf(FORMATION_ID, formation),
  );
  ports.formationAttemptInsert({
    formationId: FORMATION_ID, stepId: 'draft', attempt: 1, runId: RUN_ID,
    outcome: null, claimedAt: AT, settledAt: null,
  });

  const snapshot = snapshots.get(FORMATION_ID);
  assert.ok(snapshot !== undefined, '队形必须已落库');
  const deps: FormationServiceDeps = {
    formationInsert: ports.formationInsert,
    formationGet: ports.formationGet,
    formationStepUpdate: ports.formationStepUpdate,
    formationHandoffAppend: ports.formationHandoffAppend,
    formationAttemptInsert: ports.formationAttemptInsert,
    formationAttemptSettle: ports.formationAttemptSettle,
    formationAttemptByRun: ports.formationAttemptByRun,
    runBindingPending(): boolean {
      return false;
    },
    scenarioOf: ports.scenarioOf,
    createStepRun: ports.createStepRun,
    dispatchStepRun: ports.dispatchStepRun,
    runResultOf: ports.runResultOf,
    now: ports.now,
    formationLatestByWork(): FormationSnapshot | undefined {
      return snapshot;
    },
    formationListActive(): FormationSnapshot[] {
      return [snapshot];
    },
    orchestrationPlanGet(): OrchestrationPlanRecord | undefined {
      return undefined;
    },
    orchestrationPlanInsert(): void {},
    activeRunForWork(): undefined {
      return undefined;
    },
    scenarioById(): undefined {
      return undefined;
    },
    defaultScenarioIdOf(): undefined {
      return undefined;
    },
    audit(actorId: string, action: string, target: string, details: Record<string, unknown>): void {
      audits.push({ actorId, action, target, details });
    },
    enabled(): boolean {
      return true;
    },
  };
  return {
    deps,
    snapshots,
    updates,
    handoffs,
    attempts,
    audits,
    settleImpl: () => {
      settleThrows = true;
    },
  };
};

// C-37：结算失败必须外抛（Run 终态事务随之整体回滚），同时留 FORMATION_STEP_SETTLE_FAILED 审计；
// 绝不允许吞错后照常提交，把尝试已结算、步骤仍卡 RUNNING 的残局落库。
test('C-37：结算失败时 onRunTerminal 原样外抛并留审计，不落步骤补丁', () => {
  const state = harness();
  state.settleImpl();
  const service = createFormationService(state.deps);

  assert.throws(() => service.onRunTerminal(runRecordOf()), /settle storage failure/);
  assert.ok(
    state.audits.some((audit) => audit.action === 'FORMATION_STEP_SETTLE_FAILED' && audit.target === RUN_ID),
    '外抛前必须留结算失败审计',
  );
  assert.equal(state.updates.length, 0, '结算失败不得落任何步骤补丁');
  assert.equal(state.handoffs.length, 0, '结算失败不得追加交接');
  const attempt = state.attempts.get(RUN_ID);
  assert.equal(attempt?.outcome, null, '结算失败时尝试行保持未结算（事务回滚语义）');
});

// 正向路径：结算成功才落步骤补丁（DONE + 清认领）并给下游追加交接。
test('C-37 正向：结算成功落 DONE 补丁与下游交接', () => {
  const state = harness();
  const service = createFormationService(state.deps);

  service.onRunTerminal(runRecordOf());

  const patch = state.updates.find((update) => update.stepId === 'draft');
  assert.ok(patch !== undefined, '必须落 draft 步骤补丁');
  assert.equal(patch.patch.state, 'DONE');
  assert.equal(patch.patch.activeRunId, null, 'DONE 清空认领租约');
  assert.deepEqual(state.handoffs.map((handoff) => handoff.toStep), ['review'], '下游交接已追加');
  const attempt = state.attempts.get(RUN_ID);
  assert.equal(attempt?.outcome, 'DONE');
});

// 迟到重复回调：尝试已结算即 IGNORED，不推进、不报错。
test('C-37 迟到回调：尝试已结算时忽略，零写入', () => {
  const state = harness();
  const record = state.attempts.get(RUN_ID);
  assert.ok(record !== undefined);
  state.attempts.set(RUN_ID, { ...record, outcome: 'DONE', settledAt: AT });
  const service = createFormationService(state.deps);

  service.onRunTerminal(runRecordOf());

  assert.equal(state.updates.length, 0);
  assert.equal(state.handoffs.length, 0);
});
