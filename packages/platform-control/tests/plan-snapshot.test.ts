/** 计划快照映射：核对计划步骤 × 队形状态 × 活动 Run 状态到 E3 响应的五种状态映射。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { planSnapshotOf } from '../src/api-data/plan-snapshot.js';
import type { FormationSnapshot, FormationStepRecord, FormationStepState } from '../src/formation-store.js';
import type { OrchestrationPlanRecord } from '../src/orchestration-plan-store.js';

const planOf = (version: number): OrchestrationPlanRecord => ({
  workId: 'work-1',
  planId: 'plan-1',
  version,
  parentVersion: version > 1 ? version - 1 : null,
  scenarioId: 'scenario-1',
  triggerObservationRef: null,
  changeReason: null,
  status: 'ACTIVE',
  digest: 'digest',
  document: JSON.stringify({
    schema: 'dsh.orchestration-plan/1',
    planId: 'plan-1',
    version,
    scenarioId: 'scenario-1',
    predicateRegistryRevision: 'control-generated/1',
    steps: [
      { stepId: 'pending-no-run', roleId: 'writer' },
      { stepId: 'pending-with-run', roleId: 'writer' },
      { stepId: 'done', roleId: 'reviewer' },
      { stepId: 'not-in-formation', roleId: 'writer' },
    ],
    budget: { maxSteps: 8, maxTokens: 1, maxDurationMs: 1, maxRetries: 0, maxConcurrency: 1 },
  }),
  createdAt: '2026-01-01T00:00:00.000Z',
});

const formationStepOf = (
  stepId: string,
  state: FormationStepState,
  activeRunId?: string,
): FormationStepRecord => ({
  formationId: 'formation-1',
  stepId,
  roleId: 'writer',
  kind: 'lead',
  dependsOn: [],
  position: 0,
  state,
  attempts: 0,
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...(activeRunId === undefined ? {} : { activeRunId }),
});

const formationOf = (steps: FormationStepRecord[]): FormationSnapshot => ({
  formation: {
    formationId: 'formation-1', workId: 'work-1', runId: 'formation-1', scenarioId: 'scenario-1',
    formationKind: 'coauthor', planRevision: 5, state: 'ACTIVE',
    planId: 'plan-1', planVersion: 5, maxConcurrency: 1, degradable: '{}',
    degradations: '[]', resolutions: '[]', cancelRequested: 0,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  },
  steps,
});

const runStateOf = (runId: string): string | undefined =>
  runId === 'run-queued' ? 'QUEUED' : runId === 'run-running' ? 'RUNNING' : undefined;

const snapshotOf = (formation: FormationSnapshot | undefined) =>
  planSnapshotOf({ plan: planOf(5), formation, runStateOf });

test('a queued run keeps the pending step queued', () => {
  const formation = formationOf([formationStepOf('pending-with-run', 'PENDING', 'run-queued')]);
  assert.equal(snapshotOf(formation).stepStates['pending-with-run'], 'queued');
});

test('a running run maps the pending step to running', () => {
  const formation = formationOf([formationStepOf('pending-with-run', 'PENDING', 'run-running')]);
  assert.equal(snapshotOf(formation).stepStates['pending-with-run'], 'running');
});

test('a pending step whose run cannot be found counts as queued', () => {
  const formation = formationOf([formationStepOf('pending-with-run', 'PENDING', 'run-gone')]);
  assert.equal(snapshotOf(formation).stepStates['pending-with-run'], 'queued');
});

test('a pending step without an active run is not started', () => {
  const formation = formationOf([formationStepOf('pending-no-run', 'PENDING')]);
  assert.equal(snapshotOf(formation).stepStates['pending-no-run'], 'not-started');
});

test('a non-pending formation state counts as started', () => {
  const formation = formationOf([formationStepOf('done', 'DONE')]);
  assert.equal(snapshotOf(formation).stepStates['done'], 'running');
});

test('a plan step missing from the formation is not started', () => {
  const formation = formationOf([formationStepOf('pending-no-run', 'PENDING')]);
  const result = snapshotOf(formation);
  assert.equal(result.stepStates['not-in-formation'], 'not-started');
  assert.deepEqual(Object.keys(result.stepStates).sort(), [
    'done', 'not-in-formation', 'pending-no-run', 'pending-with-run',
  ]);
});

test('revision fields both take the plan record version', () => {
  const result = snapshotOf(undefined);
  assert.equal(result.plan.revision, 5);
  assert.equal(result.expectedPlanRevision, 5);
  assert.deepEqual(result.plan.steps.map((step) => step.stepId), [
    'pending-no-run', 'pending-with-run', 'done', 'not-in-formation',
  ]);
  assert.deepEqual(result.plan.steps[0], { stepId: 'pending-no-run', roleId: 'writer' });
  assert.equal(Object.isFrozen(result.stepStates), true);
});
