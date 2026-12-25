/** 预算耗尽降级的泵内接线用例：泵读到编排计划的预算后判定耗尽，留一条 FORMATION_BUDGET_EXHAUSTED
 *  审计（带已用步数、步数上限、停止顺序与未做项）；未耗尽、无计划、时长维度各有独立用例。
 *  端口与计划仓储都是内存假实现，不落真库。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { canIntegrate, readySteps } from '@ec-clinical/platform-runtime';
import type { Formation, FormationStep, PlanBudget } from '@ec-clinical/platform-runtime';
import type {
  FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../src/formation-store.js';
import type { FormationAttemptOutcome, FormationStepAttemptRecord } from '../src/formation-attempt-store.js';
import type { OrchestrationPlanRecord } from '../src/orchestration-plan-store.js';
import type { FormationExecutorPorts, StepRunRequest } from '../src/formation-executor/formation-executor.js';
import {
  formationRecordOf, stepRecordsOf, toFormation, type FormationStepWithLevel,
} from '../src/formation-executor/formation-mapping.js';
import {
  createFormationService, type FormationServiceDeps,
} from '../src/formation-executor/formation-service.js';
import type { Principal } from '../src/policy.js';

const FORMATION_ID = 'formation.budget';
const WORK_ID = 'work.budget';
const AT = '2026-12-10T00:00:00.000Z';
/** 很久以前的创建时刻：与 deps.now() 的差远超 1ms，供时长维度用例使用。 */
const LONG_AGO = '2026-12-09T00:00:00.000Z';
const PRINCIPAL: Principal = { actorId: 'operator.budget', kind: 'operator' };

/** 预算基线：步数、token、时长都给足，只有用例显式覆盖的那一维会触发耗尽。 */
const PLAN_BUDGET: PlanBudget = {
  maxSteps: 10,
  maxTokens: 1000,
  maxDurationMs: 600000,
  maxRetries: 2,
  maxConcurrency: 2,
};

/** 构造一步：默认 PENDING、无依赖、attempts=0。 */
const stepOf = (
  stepId: string, overrides: Partial<FormationStepWithLevel> = {},
): FormationStepWithLevel => ({
  stepId,
  roleId: `role.${stepId}`,
  kind: 'lead',
  dependsOn: [],
  state: 'PENDING',
  attempts: 0,
  ...overrides,
});

/** 构造队形：degradable 按「步骤号 → 补位角色号」给出。 */
const formationOf = (
  steps: readonly FormationStep[], degradable: Record<string, string> = {},
): Formation => ({
  scenarioId: 'scenario.budget',
  planId: 'plan.budget',
  planVersion: 1,
  maxConcurrency: 2,
  degradable,
  steps,
  degradations: [],
  resolutions: [],
  cancelRequested: false,
});

/** 一份能过 parseOrchestrationPlan 的计划文档：步骤只为形状完整，预算由用例给定。 */
const planDocumentOf = (budget: PlanBudget): string => JSON.stringify({
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan.budget',
  version: 1,
  scenarioId: 'scenario.budget',
  predicateRegistryRevision: 'predicates.v1',
  steps: [{
    stepId: 'lead',
    roleId: 'role.lead',
    dependsOn: [],
    inputs: [],
    outputs: [],
    alternativeTools: [],
    evidenceRefs: [],
    doneWhen: { predicateIds: ['done.lead'] },
    budget: { tokens: 1, durationMs: 1 },
    started: false,
  }],
  budget,
});

/** 一条编排计划行：document 由 planDocumentOf 生成。 */
const planRecordOf = (budget: PlanBudget): OrchestrationPlanRecord => ({
  workId: WORK_ID,
  planId: 'plan.budget',
  version: 1,
  parentVersion: null,
  scenarioId: 'scenario.budget',
  triggerObservationRef: null,
  changeReason: null,
  status: 'ACTIVE',
  digest: 'digest.budget',
  document: planDocumentOf(budget),
  createdAt: AT,
});

/** 一条 formationStepUpdate 调用：便于断言补丁内容。 */
interface UpdateCall {
  formationId: string;
  stepId: string;
  patch: FormationStepPatch;
}

/** 一条审计调用：泵内所有审计都落在这里供断言。 */
interface AuditCall {
  actorId: string;
  action: string;
  target: string;
  details: Record<string, unknown>;
}

/** 内存假端口：落库按 formation-store 的内存形态，记录每次步骤更新与步骤 Run 请求。 */
const createPorts = (): {
  ports: FormationExecutorPorts;
  snapshots: Map<string, FormationSnapshot>;
  updates: UpdateCall[];
  runs: StepRunRequest[];
} => {
  const snapshots = new Map<string, FormationSnapshot>();
  const updates: UpdateCall[] = [];
  const runs: StepRunRequest[] = [];
  const ports: FormationExecutorPorts = {
    formationInsert(formation: FormationRecord, steps: readonly FormationStepRecord[]): void {
      snapshots.set(formation.formationId, {
        formation,
        steps: steps.map((step) => ({ ...step, dependsOn: [...step.dependsOn] })),
      });
    },
    formationGet(formationId: string): FormationSnapshot | undefined {
      return snapshots.get(formationId);
    },
    formationStepUpdate(formationId: string, stepId: string, patch: FormationStepPatch): boolean {
      updates.push({ formationId, stepId, patch });
      const snapshot = snapshots.get(formationId);
      if (snapshot === undefined) return false;
      const index = snapshot.steps.findIndex((step) => step.stepId === stepId);
      const current = snapshot.steps[index];
      if (current === undefined) return false;
      snapshot.steps[index] = {
        ...current,
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.degradedTo !== undefined ? { degradedTo: patch.degradedTo } : {}),
        updatedAt: patch.updatedAt,
      };
      return true;
    },
    formationHandoffAppend(): void {},
    formationAttemptInsert(): void {},
    formationAttemptSettle(
      _formationId: string, _stepId: string, _attempt: number,
      _outcome: FormationAttemptOutcome, _settledAt: string,
    ): boolean {
      return false;
    },
    formationAttemptByRun(): FormationStepAttemptRecord | undefined {
      return undefined;
    },
    scenarioOf(): undefined {
      return undefined;
    },
    createStepRun(request: StepRunRequest): string {
      runs.push(request);
      return `${request.formationId}:${request.stepId}:${request.attempt}`;
    },
    async dispatchStepRun(): Promise<void> {},
    runResultOf(): undefined {
      return undefined;
    },
    now(): string {
      return AT;
    },
  };
  return { ports, snapshots, updates, runs };
};

/** 把队形写进假端口（创建时刻可覆盖），返回端口与观测数组。 */
const seeded = (formation: Formation, createdAt: string = AT) => {
  const state = createPorts();
  const record = formationRecordOf(FORMATION_ID, WORK_ID, formation, 'coauthor', {
    actorId: PRINCIPAL.actorId, kind: PRINCIPAL.kind,
  });
  record.createdAt = createdAt;
  state.ports.formationInsert(record, stepRecordsOf(FORMATION_ID, formation));
  return state;
};

/** 组装服务依赖：计划行由用例给定（undefined 表示计划仓储查不到）。 */
const depsOf = (
  state: ReturnType<typeof createPorts>,
  planRecord: OrchestrationPlanRecord | undefined,
  audits: AuditCall[],
): FormationServiceDeps => {
  const snapshot = state.snapshots.get(FORMATION_ID);
  assert.ok(snapshot !== undefined, '队形必须已落库');
  return {
    formationInsert: state.ports.formationInsert,
    formationGet: state.ports.formationGet,
    formationStepUpdate: state.ports.formationStepUpdate,
    formationHandoffAppend: state.ports.formationHandoffAppend,
    formationAttemptInsert: state.ports.formationAttemptInsert,
    formationAttemptSettle: state.ports.formationAttemptSettle,
    formationAttemptByRun: state.ports.formationAttemptByRun,
    runBindingPending(): boolean {
      return false;
    },
    scenarioOf: state.ports.scenarioOf,
    createStepRun: state.ports.createStepRun,
    dispatchStepRun: state.ports.dispatchStepRun,
    runResultOf: state.ports.runResultOf,
    now: state.ports.now,
    formationLatestByWork(): FormationSnapshot | undefined {
      return snapshot;
    },
    formationListActive(): FormationSnapshot[] {
      return [snapshot];
    },
    orchestrationPlanGet(): OrchestrationPlanRecord | undefined {
      return planRecord;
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
};

const budgetAudits = (audits: readonly AuditCall[]): AuditCall[] =>
  audits.filter((item) => item.action === 'FORMATION_BUDGET_EXHAUSTED');

test('步数耗尽：两个终态步骤对 maxSteps=2 触发审计，details 带已用步数与上限', async () => {
  const formation = formationOf([
    stepOf('lead-1', { state: 'DONE' }),
    stepOf('contribute-1', { state: 'DONE' }),
  ]);
  const state = seeded(formation);
  const audits: AuditCall[] = [];

  const result = await createFormationService(
    depsOf(state, planRecordOf({ ...PLAN_BUDGET, maxSteps: 2 }), audits),
  ).pump(PRINCIPAL);

  assert.equal(result.formations, 1);
  const hits = budgetAudits(audits);
  assert.equal(hits.length, 1);
  const hit = hits[0];
  assert.ok(hit !== undefined);
  assert.equal(hit.actorId, PRINCIPAL.actorId);
  assert.equal(hit.target, FORMATION_ID);
  assert.equal(hit.details.formationId, FORMATION_ID);
  assert.equal(hit.details.usedSteps, 2);
  assert.equal(hit.details.maxSteps, 2);
  assert.equal(hit.details.releaseAllowed, true);
});

test('步数未耗尽：只有一个终态步骤对 maxSteps=10 不写审计', async () => {
  const formation = formationOf([
    stepOf('lead-1', { state: 'DONE' }),
    stepOf('contribute-1'),
  ]);
  const state = seeded(formation);
  const audits: AuditCall[] = [];

  const result = await createFormationService(
    depsOf(state, planRecordOf({ ...PLAN_BUDGET, maxSteps: 10 }), audits),
  ).pump(PRINCIPAL);

  assert.equal(result.formations, 1);
  assert.equal(budgetAudits(audits).length, 0);
});

test('计划仓储查不到：不报错、不写审计，泵照常推进', async () => {
  const formation = formationOf([stepOf('lead-1', { state: 'DONE' })]);
  const state = seeded(formation);
  const audits: AuditCall[] = [];

  const result = await createFormationService(depsOf(state, undefined, audits)).pump(PRINCIPAL);

  assert.equal(result.formations, 1);
  assert.equal(budgetAudits(audits).length, 0);
});

test('停止顺序：按内核给出的层序排列（自修在前、可降级供稿在后）', async () => {
  const formation = formationOf(
    [
      stepOf('lead-1', { state: 'DONE' }),
      stepOf('self-repair-1', { attempts: 2 }),
      stepOf('contribute-1'),
    ],
    { 'contribute-1': 'role.lead' },
  );
  const state = seeded(formation);
  const audits: AuditCall[] = [];

  await createFormationService(
    depsOf(state, planRecordOf({ ...PLAN_BUDGET, maxSteps: 1 }), audits),
  ).pump(PRINCIPAL);

  const hits = budgetAudits(audits);
  assert.equal(hits.length, 1);
  const details = hits[0]?.details as Record<string, unknown>;
  const stopped = details.stopped as Array<{ stepId: string; tier: string }>;
  assert.deepEqual(stopped.map((stop) => stop.stepId), ['self-repair-1', 'contribute-1']);
  const observed = stopped.map((stop) => stop.tier);
  const canonical = ['consult', 'self-repair', 'contribution'];
  assert.deepEqual(observed, canonical.filter((tier) => observed.includes(tier)));
});

// R12 死锁修复：可降级供稿在预算停单时落 DEGRADED（degradedTo 记补位角色）而非 SKIPPED——
// 整合门禁只认 DONE/DEGRADED 的供稿，落 SKIPPED 会让 integrate 永远 PENDING、队形永不终态；
// 非供稿层（此处 self-repair-1）保持 SKIPPED。同一次泵不为被停步骤建 Run。
test('预算耗尽：可降级供稿落 DEGRADED（带补位）、非供稿停单步骤落 SKIPPED，且同一次泵不为被停步骤建 Run', async () => {
  const formation = formationOf(
    [
      stepOf('lead-1', { state: 'DONE' }),
      stepOf('self-repair-1', { attempts: 2 }),
      stepOf('contribute-1'),
    ],
    { 'contribute-1': 'role.lead' },
  );
  const state = seeded(formation);
  const audits: AuditCall[] = [];

  const result = await createFormationService(
    depsOf(state, planRecordOf({ ...PLAN_BUDGET, maxSteps: 1 }), audits),
  ).pump(PRINCIPAL);

  assert.equal(budgetAudits(audits).length, 1);
  const steps = state.snapshots.get(FORMATION_ID)?.steps ?? [];
  assert.equal(steps.find((step) => step.stepId === 'self-repair-1')?.state, 'SKIPPED');
  assert.equal(steps.find((step) => step.stepId === 'contribute-1')?.state, 'DEGRADED');
  assert.equal(steps.find((step) => step.stepId === 'contribute-1')?.degradedTo, 'role.lead');
  assert.equal(steps.find((step) => step.stepId === 'lead-1')?.state, 'DONE');
  const degradedStop = (budgetAudits(audits)[0]?.details.stopped as Array<Record<string, unknown>>)
    ?.find((item) => item.stepId === 'contribute-1');
  assert.equal(degradedStop?.state, 'DEGRADED');
  assert.equal(degradedStop?.degradedTo, 'role.lead');
  const launchedIds = state.runs.map((request) => request.stepId);
  assert.ok(!launchedIds.includes('self-repair-1'), `被停步骤不得建 Run，实际 ${launchedIds.join(',')}`);
  assert.ok(!launchedIds.includes('contribute-1'), `被停步骤不得建 Run，实际 ${launchedIds.join(',')}`);
  assert.equal(result.launched, state.runs.length);
});

// C-38：预算降级把（已认领、RUNNING 的）步骤置 SKIPPED 时，必须同时清 activeRunId 释放认领槽，
// 并取消仍处 QUEUED 的步骤 Run；不再留下占槽又继续消耗资源的无主 Run。
test('C-38：停止清单步骤置 SKIPPED 同时清 activeRunId 并取消 QUEUED 步骤 Run', async () => {
  const formation = formationOf(
    [
      stepOf('lead-1', { state: 'DONE' }),
      stepOf('self-repair-1', { attempts: 2, state: 'RUNNING', activeRunId: 'run-queued' }),
      stepOf('contribute-1'),
    ],
    { 'contribute-1': 'role.lead' },
  );
  const state = seeded(formation);
  const audits: AuditCall[] = [];
  const cancelled: string[] = [];
  const deps = depsOf(state, planRecordOf({ ...PLAN_BUDGET, maxSteps: 1 }), audits);
  deps.runStateOf = (runId) => (runId === 'run-queued' ? 'QUEUED' : undefined);
  deps.runStateCancel = (runId) => {
    cancelled.push(runId);
    return true;
  };

  await createFormationService(deps).pump(PRINCIPAL);

  const skippedPatch = state.updates.find((update) => update.stepId === 'self-repair-1' && update.patch.state === 'SKIPPED');
  assert.ok(skippedPatch !== undefined, '停止清单步骤必须落 SKIPPED');
  assert.equal(skippedPatch.patch.activeRunId, null, '置 SKIPPED 必须同时清 activeRunId');
  assert.deepEqual(cancelled, ['run-queued'], 'QUEUED 的步骤 Run 必须被取消');
  assert.ok(
    audits.some((audit) => audit.action === 'FORMATION_STEP_SKIP_RUN_QUEUED_CANCEL' && audit.target === 'run-queued'),
    '取消留审计',
  );
});

// R12 回归：预算耗尽停机后供稿步为 DEGRADED+degradedTo，integrate 在同一拍变就绪并被派发，
// 队形可推进到 integrate/review，不再因 SKIPPED 供稿挂死在 INTEGRATION_INPUTS_PENDING。
test('预算耗尽停机后 integrate 同拍就绪（供稿 DEGRADED 放行整合门禁），队形不再挂死', async () => {
  const formation = formationOf(
    [
      stepOf('lead-1', { state: 'DONE' }),
      stepOf('contribute-1', { kind: 'contribution' }),
      stepOf('contribute-2', { kind: 'contribution' }),
      stepOf('integrate-1', { kind: 'integration', dependsOn: ['contribute-1', 'contribute-2'] }),
      stepOf('review-1', { kind: 'review', dependsOn: ['integrate-1'] }),
    ],
    { 'contribute-1': 'role.lead', 'contribute-2': 'role.lead' },
  );
  const state = seeded(formation);
  const audits: AuditCall[] = [];

  await createFormationService(
    depsOf(state, planRecordOf({ ...PLAN_BUDGET, maxSteps: 1 }), audits),
  ).pump(PRINCIPAL);

  const steps = state.snapshots.get(FORMATION_ID)?.steps ?? [];
  assert.equal(steps.find((step) => step.stepId === 'contribute-1')?.state, 'DEGRADED');
  assert.equal(steps.find((step) => step.stepId === 'contribute-1')?.degradedTo, 'role.lead');
  assert.equal(steps.find((step) => step.stepId === 'contribute-2')?.state, 'DEGRADED');
  assert.equal(steps.find((step) => step.stepId === 'contribute-2')?.degradedTo, 'role.lead');
  // 整合门禁口径：DEGRADED 供稿放行，integrate 不再 INTEGRATION_INPUTS_PENDING。
  const after = toFormation(state.snapshots.get(FORMATION_ID)!);
  assert.deepEqual(canIntegrate(after, 'integrate-1'), { ok: true });
  const runningCount = after.steps.filter((step) => step.state === 'RUNNING' || step.state === 'UNKNOWN').length;
  assert.deepEqual(
    readySteps(after, { runningCount, maxConcurrency: 2 }).map((step) => step.stepId),
    [],
  );
  const launchedIds = state.runs.map((request) => request.stepId);
  assert.ok(launchedIds.includes('integrate-1'), `integrate 必须被派发，实际 ${launchedIds.join(',')}`);
  assert.ok(!launchedIds.includes('review-1'), `review 须等 integrate 完成，实际 ${launchedIds.join(',')}`);
});

test('时长耗尽：maxDurationMs=1 且队形创建于很久以前时触发审计', async () => {
  const formation = formationOf([stepOf('lead-1')]);
  const state = seeded(formation, LONG_AGO);
  const audits: AuditCall[] = [];

  await createFormationService(
    depsOf(state, planRecordOf({ ...PLAN_BUDGET, maxDurationMs: 1 }), audits),
  ).pump(PRINCIPAL);

  const hits = budgetAudits(audits);
  assert.equal(hits.length, 1);
  const details = hits[0]?.details as Record<string, unknown>;
  assert.equal(details.usedSteps, 0);
  assert.equal(details.maxSteps, PLAN_BUDGET.maxSteps);
});
