/** 超轮次步骤转降级的测试：degradeExhaustedSteps 把已用尽轮次的步骤置 DEGRADED 并返回清单，
 *  队形泵对每条转降级留一条 FORMATION_STEP_EXHAUSTED 审计。端口是内存假实现，不落真库。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Formation, FormationStep } from '@ec-clinical/platform-runtime';
import type {
  FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../src/formation-store.js';
import type { FormationAttemptOutcome, FormationStepAttemptRecord } from '../src/formation-attempt-store.js';
import {
  degradeExhaustedSteps, type FormationExecutorPorts, type StepRunRequest,
} from '../src/formation-executor/formation-executor.js';
import {
  formationRecordOf, stepRecordsOf, type FormationStepWithLevel,
} from '../src/formation-executor/formation-mapping.js';
import {
  createFormationService, type FormationServiceDeps,
} from '../src/formation-executor/formation-service.js';
import type { Principal } from '../src/policy.js';

const FORMATION_ID = 'formation.degrade';
const WORK_ID = 'work.degrade';
const AT = '2026-12-10T00:00:00.000Z';
const PRINCIPAL: Principal = { actorId: 'operator.degrade', kind: 'operator' };

/** 构造一步：默认无依赖、PENDING、attempts=0，级别按用例给。 */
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

/** 构造队形：只填判定用得上的字段。 */
const formationOf = (steps: readonly FormationStep[]): Formation => ({
  scenarioId: 'scenario.degrade',
  planId: 'plan.degrade',
  planVersion: 1,
  maxConcurrency: 2,
  degradable: {},
  steps,
  degradations: [],
  resolutions: [],
  cancelRequested: false,
});

/** 一条 formationStepUpdate 调用：便于断言补丁内容。 */
interface UpdateCall {
  formationId: string;
  stepId: string;
  patch: FormationStepPatch;
}

/** 内存假端口：落库按 formation-store 的内存形态，记录每次步骤更新。 */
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

/** 把队形写进假端口，返回端口与观测数组。 */
const seeded = (formation: Formation) => {
  const state = createPorts();
  state.ports.formationInsert(
    formationRecordOf(FORMATION_ID, WORK_ID, formation, 'coauthor', {
      actorId: 'operator.degrade', kind: 'operator',
    }),
    stepRecordsOf(FORMATION_ID, formation),
  );
  return state;
};

test('blocking 且 attempts=2：返回 1 条，步骤被置 DEGRADED 并记兜底去向', () => {
  const formation = formationOf([stepOf('draft', { attempts: 2, escalationLevel: 'blocking' })]);
  const { ports, snapshots, updates } = seeded(formation);

  const exhausted = degradeExhaustedSteps(ports, FORMATION_ID);

  assert.equal(exhausted.length, 1);
  assert.deepEqual(exhausted[0], {
    stepId: 'draft',
    level: 'blocking',
    attempts: 2,
    fallback: 'mark-not-qc-passed',
  });
  assert.equal(updates.length, 1);
  assert.equal(updates[0]?.formationId, FORMATION_ID);
  assert.equal(updates[0]?.stepId, 'draft');
  assert.equal(updates[0]?.patch.state, 'DEGRADED');
  assert.equal(updates[0]?.patch.degradedTo, 'escalation:mark-not-qc-passed');
  assert.equal(updates[0]?.patch.updatedAt, AT);
  assert.equal(snapshots.get(FORMATION_ID)?.steps[0]?.state, 'DEGRADED');
});

// C-39：只有可再尝试状态（PENDING/FAILED）的步骤才参与轮次耗尽判定与 DEGRADED 覆写；
// DONE 等终态步骤与在跑（RUNNING 且认领租约未清）步骤轮次再超限也不得被改写。
test('C-39：DONE/RUNNING 步骤轮次再超限也不降级，只统计 PENDING/FAILED', () => {
  const formation = formationOf([
    stepOf('done', { attempts: 2, escalationLevel: 'blocking', state: 'DONE' }),
    stepOf('running', { attempts: 2, escalationLevel: 'blocking', state: 'RUNNING', activeRunId: 'run-x' }),
    stepOf('pending', { attempts: 2, escalationLevel: 'blocking' }),
  ]);
  const { ports, updates, snapshots } = seeded(formation);

  const exhausted = degradeExhaustedSteps(ports, FORMATION_ID);

  assert.deepEqual(exhausted.map((item) => item.stepId), ['pending'], '只统计可再尝试状态');
  assert.equal(updates.length, 1);
  assert.equal(updates[0]?.stepId, 'pending');
  assert.equal(snapshots.get(FORMATION_ID)?.steps.find((step) => step.stepId === 'done')?.state, 'DONE', 'DONE 不被覆写');
  assert.equal(snapshots.get(FORMATION_ID)?.steps.find((step) => step.stepId === 'running')?.state, 'RUNNING', '在跑步骤不被提前降级');
  assert.equal(snapshots.get(FORMATION_ID)?.steps.find((step) => step.stepId === 'running')?.activeRunId, 'run-x', '认领租约不被清');
});

test('business-ruling 且 attempts=99：无轮次上限，返回空数组且不写步骤', () => {
  const formation = formationOf([stepOf('draft', { attempts: 99, escalationLevel: 'business-ruling' })]);
  const { ports, updates } = seeded(formation);

  const exhausted = degradeExhaustedSteps(ports, FORMATION_ID);

  assert.deepEqual(exhausted, []);
  assert.equal(updates.length, 0);
});

test('无级别步骤：返回空数组且不写步骤', () => {
  const formation = formationOf([stepOf('draft', { attempts: 5 })]);
  const { ports, updates } = seeded(formation);

  const exhausted = degradeExhaustedSteps(ports, FORMATION_ID);

  assert.deepEqual(exhausted, []);
  assert.equal(updates.length, 0);
});

test('队形不存在：返回空数组且不写步骤', () => {
  const { ports, updates } = createPorts();

  const exhausted = degradeExhaustedSteps(ports, 'formation.missing');

  assert.deepEqual(exhausted, []);
  assert.equal(updates.length, 0);
});

test('队形泵：超轮次步骤转降级并留一条 FORMATION_STEP_EXHAUSTED 审计', async () => {
  const formation = formationOf([stepOf('draft', { attempts: 2, escalationLevel: 'blocking' })]);
  const state = seeded(formation);
  const audits: Array<{ actorId: string; action: string; target: string; details: Record<string, unknown> }> = [];
  const snapshot = state.snapshots.get(FORMATION_ID);
  assert.ok(snapshot !== undefined, '队形必须已落库');

  const deps: FormationServiceDeps = {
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
    orchestrationPlanGet(): undefined {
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

  const result = await createFormationService(deps).pump(PRINCIPAL);

  assert.equal(result.formations, 1);
  assert.equal(result.launched, 0);
  assert.equal(state.runs.length, 0);
  const exhaustedAudits = audits.filter((item) => item.action === 'FORMATION_STEP_EXHAUSTED');
  assert.equal(exhaustedAudits.length, 1);
  const audit = exhaustedAudits[0];
  assert.ok(audit !== undefined);
  assert.equal(audit.actorId, PRINCIPAL.actorId);
  assert.equal(audit.target, FORMATION_ID);
  assert.deepEqual(audit.details, {
    formationId: FORMATION_ID,
    stepId: 'draft',
    level: 'blocking',
    attempts: 2,
    fallback: 'mark-not-qc-passed',
  });
  assert.equal(state.snapshots.get(FORMATION_ID)?.steps[0]?.state, 'DEGRADED');
});
