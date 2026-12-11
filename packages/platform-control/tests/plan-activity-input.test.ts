/** 计划活动输入映射：逐字段核对队形/计划/Run 到工作台入参的映射与省略规则。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPlanActivityInput } from '../src/api-data/plan-activity-input.js';
import type { FormationRecord, FormationSnapshot, FormationStepRecord, FormationStepState } from '../src/formation-store.js';
import type { OrchestrationPlanRecord } from '../src/orchestration-plan-store.js';
import type { RunRecord } from '../src/store.js';

const planDocument = (steps: Array<{ stepId: string; roleId: string; outputs?: string[] }>): string =>
  JSON.stringify({
    schema: 'dsh.orchestration-plan/1',
    planId: 'plan-1',
    version: 1,
    scenarioId: 'scenario-1',
    predicateRegistryRevision: 'control-generated/1',
    steps: steps.map((step) => ({
      stepId: step.stepId, roleId: step.roleId, dependsOn: [], inputs: [], outputs: step.outputs ?? [],
      alternativeTools: [], evidenceRefs: [], doneWhen: { predicateIds: [] }, budget: {}, started: false,
    })),
    budget: { maxSteps: 8, maxTokens: 1, maxDurationMs: 1, maxRetries: 0, maxConcurrency: 1 },
  });

const planOf = (overrides: Partial<OrchestrationPlanRecord> & { version: number }): OrchestrationPlanRecord => ({
  workId: 'work-1',
  planId: 'plan-1',
  parentVersion: null,
  scenarioId: 'scenario-1',
  triggerObservationRef: null,
  changeReason: null,
  status: 'ACTIVE',
  digest: 'digest',
  document: planDocument([{ stepId: 'execute', roleId: 'writer', outputs: ['deliverable'] }]),
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const formationStepOf = (
  overrides: Partial<FormationStepRecord> & { stepId: string; position: number; state: FormationStepState },
): FormationStepRecord => ({
  formationId: 'formation-1',
  roleId: 'writer',
  kind: 'lead',
  dependsOn: [],
  attempts: 0,
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const formationOf = (steps: FormationStepRecord[], extra?: Record<string, unknown>): FormationSnapshot => ({
  formation: {
    formationId: 'formation-1', workId: 'work-1', runId: 'formation-1', scenarioId: 'scenario-1',
    formationKind: 'coauthor', planRevision: 1, state: 'ACTIVE',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    ...(extra ?? {}),
  } as FormationRecord,
  steps,
});

/** 记录体的可信上下文：队形步骤身份按 runs.ts 的扩展键位置挂进 context。 */
const contextOf = (formation: Record<string, unknown> | undefined): RunRecord['context'] =>
  (formation === undefined
    ? { goal: '', previousRuns: [], truncated: false }
    : { goal: '', previousRuns: [], truncated: false, formation }) as RunRecord['context'];

const runOf = (runId: string, revision: number, formation?: Record<string, unknown>): RunRecord => ({
  runId,
  workId: 'work-1',
  appId: 'app-1',
  appVersion: '1.0.0',
  releaseDigest: 'release-digest',
  planDigest: 'plan-digest',
  inputDigest: 'input-digest',
  input: {},
  model: null,
  dispatchedThrough: null,
  result: null,
  snapshot: {
    runId, state: 'SUCCEEDED', revision, cancelRequested: false, fencingToken: 0,
    barrier: { inputsSettled: true, descendantsDone: true, artifactsRegistered: true, cleanedUp: true },
  },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...(formation === undefined ? {} : { context: contextOf(formation) }),
});

/** goalOf 测试替身：把步骤快照拼成可断言的目标文本。 */
const goalOf = (step: { stepId: string; roleId: string; kind: string; position: number; outputs: readonly string[] }): string =>
  `${step.roleId}@${step.stepId}:${step.outputs.join('|')}`;

const artifactsOf = (runId: string): readonly { name: string; digest: string }[] =>
  runId === 'run-1' ? [{ name: 'draft', digest: 'd1' }] : [];

test('with a formation every field maps from its source', () => {
  const formation = formationOf(
    [
      formationStepOf({ stepId: 'integrate', position: 1, state: 'RUNNING', roleId: 'editor', kind: 'integration' }),
      formationStepOf({ stepId: 'lead', position: 0, state: 'PENDING', roleId: 'writer', activeRunId: 'run-1' }),
    ],
    {
      degradations: JSON.stringify([{ stepId: 'c-1' }, { stepId: 'c-2' }]),
      resolutions: JSON.stringify([{ stepId: 'c-1' }]),
      cancelRequested: 1,
    },
  );
  const plans = [
    planOf({ version: 1, triggerObservationRef: 'obs-1' }),
    planOf({ version: 2, parentVersion: 1, changeReason: 'reason-2' }),
    planOf({ version: 3, parentVersion: 2, document: planDocument([
      { stepId: 'lead', roleId: 'writer', outputs: ['lead-draft'] },
      { stepId: 'integrate', roleId: 'editor', outputs: ['integrated-draft'] },
    ]) }),
  ];
  const runs = [
    runOf('run-1', 7, { formationId: 'formation-1', stepId: 'lead' }),
    runOf('run-2', 8),
    runOf('run-3', 9, { formationId: 'formation-1', stepId: 'integrate' }),
  ];
  const result = buildPlanActivityInput({ workId: 'work-1', plans, formation, goalOf, runs, artifactsOf });
  assert.deepEqual(result.roleGoals, [
    { roleId: 'editor', goal: 'editor@integrate:integrated-draft' },
    { roleId: 'writer', goal: 'writer@lead:lead-draft' },
  ]);
  assert.deepEqual(result.planVersions, [
    { revision: 1, triggerEvidence: 'obs-1' },
    { revision: 2, triggerEvidence: 'reason-2' },
    { revision: 3 },
  ]);
  assert.deepEqual(result.observedResults, ['lead: PENDING', 'integrate: RUNNING']);
  assert.equal(result.decisionSummary, 'degradations=2; resolutions=1');
  assert.equal(result.changeOrStopReason, 'cancel-requested');
  assert.deepEqual(result.artifacts, [{ artifactId: 'run-1:draft', revision: 7 }]);
  assert.equal('evidence' in result, false);
  assert.equal('knowledgeGaps' in result, false);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.planVersions), true);
});

test('without a formation roleGoals come from plan steps and observed results are omitted', () => {
  const result = buildPlanActivityInput({
    workId: 'work-1',
    plans: [planOf({ version: 1, triggerObservationRef: 'obs-9' })],
    formation: undefined,
    goalOf,
    runs: [runOf('run-9', 2)],
    artifactsOf,
  });
  assert.deepEqual(result.roleGoals, [{ roleId: 'writer', goal: 'writer@execute:deliverable' }]);
  assert.equal('observedResults' in result, false);
  assert.equal('decisionSummary' in result, false);
  assert.equal('changeOrStopReason' in result, false);
  assert.equal('artifacts' in result, false);
});

test('a formation without degradations or cancel request omits both summary fields', () => {
  const result = buildPlanActivityInput({
    workId: 'work-1',
    plans: [planOf({ version: 1 })],
    formation: formationOf([formationStepOf({ stepId: 'lead', position: 0, state: 'PENDING' })], {
      degradations: '[]',
      resolutions: '[]',
      cancelRequested: 0,
    }),
    goalOf,
    runs: [],
    artifactsOf,
  });
  assert.equal('decisionSummary' in result, false);
  assert.equal('changeOrStopReason' in result, false);
});

test('the three red-line fields never appear as keys', () => {
  const result = buildPlanActivityInput({
    workId: 'work-1',
    plans: [planOf({ version: 1 })],
    formation: formationOf([formationStepOf({ stepId: 'lead', position: 0, state: 'PENDING' })]),
    goalOf,
    runs: [],
    artifactsOf,
  });
  for (const key of ['rawThinking', 'restrictedBaselines', 'otherSubjectCredentials']) {
    assert.equal(key in result, false);
  }
});

test('an empty source produces only workId', () => {
  const result = buildPlanActivityInput({
    workId: 'work-1', plans: [], formation: undefined, goalOf, runs: [], artifactsOf,
  });
  assert.deepEqual(result, { workId: 'work-1' });
});
