import test from 'node:test';
import assert from 'node:assert/strict';
import {
  claimStep, createFormation, markStep,
  type Formation, type OrchestrationPlan, type PlanStep,
} from '@ec-clinical/platform-runtime';
import type { FormationRecord, FormationStepRecord } from '../src/formation-store.js';
import {
  attemptsStarted, formationRecordOf, stepPatches, stepRecordsOf, toFormation,
} from '../src/formation-executor/formation-mapping.js';

/** 构造计划步骤：只填映射用得上的字段，其余取最小合法形状。 */
const planStep = (stepId: string, roleId: string, dependsOn: readonly string[]): PlanStep => ({
  stepId,
  roleId,
  dependsOn,
  inputs: [],
  outputs: [],
  alternativeTools: [],
  evidenceRefs: [],
  doneWhen: { predicateIds: ['predicate.output'] },
  budget: { tokens: 100, durationMs: 1000 },
  started: false,
});

/** 构造编排计划：步骤、版本与预算固定，便于各用例复用一个场景。 */
const plan = (steps: readonly PlanStep[]): OrchestrationPlan => ({
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan.mapping',
  version: 3,
  scenarioId: 'scenario.mapping',
  predicateRegistryRevision: 'predicates.1',
  steps,
  budget: { maxSteps: 10, maxTokens: 10000, maxDurationMs: 60000, maxRetries: 1, maxConcurrency: 2 },
});

/** 五步计划：draft → alpha/beta → merge → check。 */
const basePlan = (): OrchestrationPlan => plan([
  planStep('draft', 'role.lead', []),
  planStep('alpha', 'role.alpha', ['draft']),
  planStep('beta', 'role.beta', ['draft']),
  planStep('merge', 'role.merge', ['alpha', 'beta']),
  planStep('check', 'role.review', ['merge']),
]);

/** 可降级表故意逆序写入：beta 在前、alpha 在后，用于验证往返保持键序。 */
const scenario = {
  scenarioId: 'scenario.mapping',
  maxConcurrency: 2,
  degradable: { beta: 'role.sub-beta', alpha: 'role.sub-alpha' },
};

const baseFormation = (): Formation => createFormation(basePlan(), scenario);

const expectOk = (result: ReturnType<typeof claimStep>): Formation => {
  assert.ok(result.ok, 'runtime 更新应当成功');
  return result.formation;
};

/** 先把主笔步骤做完，使两条供稿步骤的依赖就绪。 */
const readyFormation = (): Formation => {
  const claimed = expectOk(claimStep(baseFormation(), { stepId: 'draft', runId: 'run-draft' }));
  return expectOk(markStep(claimed, {
    stepId: 'draft', runId: 'run-draft', outcome: 'DONE', outputRevision: 'rev.draft',
  }));
};

/** 测试内的完整快照：头行带第 5 级编排列的原始列值（FormationRecord 本身携带）。 */
interface FullSnapshot {
  formation: FormationRecord;
  steps: FormationStepRecord[];
}

/** 用被测函数造快照，供往返用例使用；队形种类固定传 coauthor。 */
const snapshotOf = (formationId: string, formation: Formation): FullSnapshot => ({
  formation: formationRecordOf(formationId, 'work.mapping', formation, 'coauthor', { actorId: 'operator.mapping', kind: 'operator' }),
  steps: stepRecordsOf(formationId, formation),
});

test('队形与步骤行经快照往返后与 runtime 对象相等', () => {
  const claimed = expectOk(claimStep(baseFormation(), { stepId: 'draft', runId: 'run-draft' }));
  // 手动补上降级与处置记录，覆盖两个 JSON 列；步骤仍只带已定义的可选字段。
  const formation: Formation = {
    ...claimed,
    degradations: [{ stepId: 'beta', fromRoleId: 'role.beta', degradedTo: 'role.sub-beta', vacancyNoted: true }],
    resolutions: [{ stepId: 'beta', disposition: 'DONE', evidenceRef: 'evidence.1' }],
    cancelRequested: true,
  };
  const snapshot = snapshotOf('f-round', formation);
  assert.equal(snapshot.formation.state, 'ACTIVE');
  assert.equal(snapshot.formation.formationKind, 'coauthor');
  assert.equal(snapshot.formation.planRevision, 3);
  assert.deepEqual(snapshot.steps.map((step) => step.position), [0, 1, 2, 3, 4]);
  assert.deepEqual(toFormation(snapshot), formation);
});

test('formation_kind 写入调用方传入的队形种类', () => {
  const row = formationRecordOf('f-kind', 'work.mapping', baseFormation(), 'coauthor', { actorId: 'operator.mapping', kind: 'operator' });
  assert.equal(row.formationKind, 'coauthor');
  assert.equal(row.initiatedBy, 'operator.mapping');
  assert.equal(row.initiatorKind, 'operator');
});

test('stepPatches 只含变化步骤且只含变化列', () => {
  const before = readyFormation();
  const claimed = expectOk(claimStep(before, { stepId: 'alpha', runId: 'run-1' }));
  const patches = stepPatches('f-patch', before, claimed);
  assert.equal(patches.length, 1);
  const [entry] = patches;
  assert.ok(entry);
  assert.equal(entry.stepId, 'alpha');
  assert.deepEqual(Object.keys(entry.patch).sort(), ['activeRunId', 'attempts', 'state', 'updatedAt']);
  assert.equal(entry.patch.state, 'RUNNING');
  assert.equal(entry.patch.activeRunId, 'run-1');
  assert.equal(entry.patch.attempts, 1);
  assert.equal(typeof entry.patch.updatedAt, 'string');
  // 未变化的步骤不产出补丁。
  assert.deepEqual(stepPatches('f-patch', before, before), []);
});

test('markStep 为 DONE 的补丁带 state、outputRevision、inputRevision 与清空的活动认领', () => {
  const before = expectOk(claimStep(readyFormation(), { stepId: 'alpha', runId: 'run-1' }));
  const after = expectOk(markStep(before, {
    stepId: 'alpha', runId: 'run-1', outcome: 'DONE', outputRevision: 'rev.out', inputRevision: 'rev.in',
  }));
  const patches = stepPatches('f-done', before, after);
  assert.equal(patches.length, 1);
  const [entry] = patches;
  assert.ok(entry);
  assert.equal(entry.stepId, 'alpha');
  assert.deepEqual(Object.keys(entry.patch).sort(), ['activeRunId', 'inputRevision', 'outputRevision', 'state', 'updatedAt']);
  assert.equal(entry.patch.state, 'DONE');
  assert.equal(entry.patch.activeRunId, null);
  assert.equal(entry.patch.outputRevision, 'rev.out');
  assert.equal(entry.patch.inputRevision, 'rev.in');
});

test('认领一步后 attemptsStarted 恰好产出一条尝试且 runId 等于 activeRunId', () => {
  const before = readyFormation();
  const after = expectOk(claimStep(before, { stepId: 'alpha', runId: 'run-1' }));
  const started = attemptsStarted('f-attempt', before, after);
  assert.deepEqual(started, [{ formationId: 'f-attempt', stepId: 'alpha', attempt: 1, runId: 'run-1' }]);
  assert.equal(after.steps.find((step) => step.stepId === 'alpha')?.activeRunId, started[0]?.runId);
});

test('同一步已处于 RUNNING 时不再产出尝试，下一次认领才产出 attempt 2', () => {
  const before = readyFormation();
  const claimed = expectOk(claimStep(before, { stepId: 'alpha', runId: 'run-1' }));
  assert.equal(attemptsStarted('f-once', before, claimed).length, 1);
  // 同一步已 RUNNING：再比较自身不重复产出。
  assert.deepEqual(attemptsStarted('f-once', claimed, claimed), []);
  const done = expectOk(markStep(claimed, {
    stepId: 'alpha', runId: 'run-1', outcome: 'FAILED',
  }));
  const reclaimed = expectOk(claimStep(done, { stepId: 'alpha', runId: 'run-2' }));
  const started = attemptsStarted('f-once', done, reclaimed);
  assert.deepEqual(started, [{ formationId: 'f-once', stepId: 'alpha', attempt: 2, runId: 'run-2' }]);
});

test('损坏的 JSON 列抛 FORMATION_ROW_INVALID', () => {
  const formation = baseFormation();
  const snapshot = snapshotOf('f-broken', formation);
  const broken: FullSnapshot = {
    formation: { ...snapshot.formation, degradations: '{' },
    steps: snapshot.steps,
  };
  assert.throws(() => toFormation(broken), /FORMATION_ROW_INVALID/);
});

test('degradable 列形状不符也抛 FORMATION_ROW_INVALID', () => {
  const formation = baseFormation();
  const snapshot = snapshotOf('f-broken-map', formation);
  const broken: FullSnapshot = {
    formation: { ...snapshot.formation, degradable: '[]' },
    steps: snapshot.steps,
  };
  assert.throws(() => toFormation(broken), /FORMATION_ROW_INVALID degradable/);
});
