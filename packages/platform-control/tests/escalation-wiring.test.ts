/** 升级阶梯接进队形执行链的测试：级别随步骤行落库与读回、轮次上限判定，以及超限步骤在
 *  认领阶段被跳过。端口是内存假实现，不落真库。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Formation, FormationStep } from '@ec-clinical/platform-runtime';
import type {
  FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../src/formation-store.js';
import type { FormationAttemptOutcome, FormationStepAttemptRecord } from '../src/formation-attempt-store.js';
import {
  exhaustedSteps, launchReadySteps, type FormationExecutorPorts, type StepRunRequest,
} from '../src/formation-executor/formation-executor.js';
import {
  escalationLevelOf, formationRecordOf, stepRecordsOf, toFormation,
  type FormationStepWithLevel,
} from '../src/formation-executor/formation-mapping.js';

const FORMATION_ID = 'formation.escalation';
const AT = '2026-12-10T00:00:00.000Z';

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
  scenarioId: 'scenario.escalation',
  planId: 'plan.escalation',
  planVersion: 1,
  maxConcurrency: 2,
  degradable: {},
  steps,
  degradations: [],
  resolutions: [],
  cancelRequested: false,
});

/** 内存假端口：只实现认领路径用到的五个方法。 */
const createPorts = (): {
  ports: FormationExecutorPorts;
  runs: StepRunRequest[];
  attempts: FormationStepAttemptRecord[];
} => {
  const runs: StepRunRequest[] = [];
  const attempts: FormationStepAttemptRecord[] = [];
  const snapshots = new Map<string, FormationSnapshot>();
  const ports: FormationExecutorPorts = {
    formationInsert(formation: FormationRecord, steps: readonly FormationStepRecord[]): void {
      snapshots.set(formation.formationId, { formation, steps: steps.map((step) => ({ ...step })) });
    },
    formationGet(formationId: string): FormationSnapshot | undefined {
      return snapshots.get(formationId);
    },
    formationStepUpdate(_formationId: string, _stepId: string, _patch: FormationStepPatch): boolean {
      return true;
    },
    formationHandoffAppend(): void {},
    formationAttemptInsert(record: FormationStepAttemptRecord): void {
      attempts.push(record);
    },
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
  return { ports, runs, attempts };
};

/** 把队形写进假端口，返回端口与观测数组。 */
const seeded = (formation: Formation) => {
  const state = createPorts();
  state.ports.formationInsert(
    formationRecordOf(FORMATION_ID, 'work.escalation', formation, 'coauthor', { actorId: 'operator.escalation', kind: 'operator' }),
    stepRecordsOf(FORMATION_ID, formation),
  );
  return state;
};

test('无级别步骤 attempts=5 仍被认领（既有行为不变）', () => {
  const formation = formationOf([stepOf('draft', { attempts: 5 })]);
  const { ports, runs, attempts } = seeded(formation);
  assert.deepEqual(exhaustedSteps(formation), []);
  assert.deepEqual(launchReadySteps(ports, FORMATION_ID), [`${FORMATION_ID}:draft:6`]);
  assert.equal(runs.length, 1);
  assert.equal(attempts.length, 1);
});

test('blocking 级别 attempts=2 报超限，兜底为 mark-not-qc-passed', () => {
  const formation = formationOf([stepOf('draft', { attempts: 2, escalationLevel: 'blocking' })]);
  assert.deepEqual(exhaustedSteps(formation), [{
    stepId: 'draft', level: 'blocking', attempts: 2, fallback: 'mark-not-qc-passed',
  }]);
});

test('contributor-conflict 级别 attempts=1 即超限', () => {
  const formation = formationOf([
    stepOf('draft', { attempts: 1, escalationLevel: 'contributor-conflict' }),
  ]);
  const [entry] = exhaustedSteps(formation);
  assert.ok(entry !== undefined);
  assert.equal(entry.level, 'contributor-conflict');
  assert.equal(entry.fallback, 'both-opinions-in-package');
});

test('business-ruling 级别 attempts=99 永不超限', () => {
  const formation = formationOf([
    stepOf('draft', { attempts: 99, escalationLevel: 'business-ruling' }),
  ]);
  assert.deepEqual(exhaustedSteps(formation), []);
  const { ports, runs } = seeded(formation);
  assert.deepEqual(launchReadySteps(ports, FORMATION_ID), [`${FORMATION_ID}:draft:100`]);
  assert.equal(runs.length, 1);
});

test('超限步骤在 launchReadySteps 里被跳过，不产生新 runId', () => {
  const formation = formationOf([
    stepOf('draft', { attempts: 2, escalationLevel: 'blocking' }),
  ]);
  const { ports, runs, attempts } = seeded(formation);
  assert.deepEqual(launchReadySteps(ports, FORMATION_ID), []);
  assert.equal(runs.length, 0);
  assert.equal(attempts.length, 0);
});

test('escalationLevel 经步骤行往返保持', () => {
  const formation = formationOf([
    stepOf('draft', { escalationLevel: 'important' }),
    stepOf('review', { dependsOn: ['draft'] }),
  ]);
  const records = stepRecordsOf(FORMATION_ID, formation);
  assert.equal(records[0]?.escalationLevel, 'important');
  assert.equal(records[1]?.escalationLevel, undefined);
  const roundTripped = toFormation({
    formation: formationRecordOf(FORMATION_ID, 'work.escalation', formation, 'coauthor', { actorId: 'operator.escalation', kind: 'operator' }),
    steps: records,
  });
  assert.equal(escalationLevelOf(roundTripped.steps[0] as FormationStep), 'important');
  assert.deepEqual(roundTripped.steps, formation.steps);
});
