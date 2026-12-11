import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cancelFormation, claimStep, createFormation, degradeStep, markStep,
  type Formation, type OrchestrationPlan, type PlanStep,
} from '@ec-clinical/platform-runtime';
import {
  formationViewChanges, stepViewChanges, toFormationView,
} from '../src/formation-executor/formation-view.js';

/** 构造计划步骤：只填视图比较用得上的字段，其余取最小合法形状。 */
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
  planId: 'plan.view',
  version: 3,
  scenarioId: 'scenario.view',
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

/** 可降级表故意逆序写入：alpha 在前、beta 在后。 */
const scenario = {
  scenarioId: 'scenario.view',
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

test('toFormationView 把可降级表按键排序并冻结每个二元组', () => {
  const view = toFormationView(baseFormation());
  assert.deepEqual(view.degradable, [['alpha', 'role.sub-alpha'], ['beta', 'role.sub-beta']]);
  assert.ok(Object.isFrozen(view.degradable));
  const [first] = view.degradable;
  assert.ok(first);
  assert.ok(Object.isFrozen(first));
});

test('toFormationView 把步骤按 stepId 排序，与其声明顺序无关', () => {
  const shuffled = plan([
    planStep('draft', 'role.lead', []),
    planStep('merge', 'role.merge', ['alpha', 'beta']),
    planStep('beta', 'role.beta', ['draft']),
    planStep('alpha', 'role.alpha', ['draft']),
    planStep('check', 'role.review', ['merge']),
  ]);
  const view = toFormationView(createFormation(shuffled, scenario));
  assert.deepEqual(view.steps.map((step) => step.stepId), ['alpha', 'beta', 'check', 'draft', 'merge']);
});

test('toFormationView 的返回值与所有嵌套数组、对象均已冻结', () => {
  const claimed = expectOk(claimStep(readyFormation(), { stepId: 'alpha', runId: 'run-1' }));
  const withRecords: Formation = {
    ...claimed,
    degradations: [{ stepId: 'beta', fromRoleId: 'role.beta', degradedTo: 'role.sub-beta', vacancyNoted: true }],
    resolutions: [{ stepId: 'beta', disposition: 'DONE', evidenceRef: 'evidence.1' }],
  };
  const view = toFormationView(withRecords);
  assert.ok(Object.isFrozen(view));
  assert.ok(Object.isFrozen(view.steps));
  const [first] = view.steps;
  assert.ok(first);
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.dependsOn));
  assert.ok(Object.isFrozen(view.degradable));
  assert.ok(Object.isFrozen(view.degradations));
  assert.ok(Object.isFrozen(view.resolutions));
  const [degradation] = view.degradations;
  assert.ok(degradation);
  assert.ok(Object.isFrozen(degradation));
  const [resolution] = view.resolutions;
  assert.ok(resolution);
  assert.ok(Object.isFrozen(resolution));
});

test('toFormationView 排序 dependsOn，并在源数组 afterward 改动后保持不变', () => {
  const dependsOn: string[] = ['zeta', 'alpha'];
  const source: Formation = {
    scenarioId: 'scenario.manual',
    planId: 'plan.manual',
    planVersion: 1,
    maxConcurrency: 1,
    degradable: {},
    steps: [
      {
        stepId: 'one', roleId: 'role.one', kind: 'lead', dependsOn,
        state: 'PENDING', attempts: 0,
      },
    ],
    degradations: [],
    resolutions: [],
    cancelRequested: false,
  };
  const view = toFormationView(source);
  const [first] = view.steps;
  assert.ok(first);
  assert.deepEqual(first.dependsOn, ['alpha', 'zeta']);
  dependsOn.push('omega');
  assert.deepEqual(first.dependsOn, ['alpha', 'zeta']);
  assert.equal(view.steps.length, 1);
});

test('stepViewChanges 对同一视图返回空数组', () => {
  const formation = baseFormation();
  const changes = stepViewChanges(toFormationView(formation), toFormationView(formation));
  assert.equal(changes.length, 0);
  assert.ok(Object.isFrozen(changes));
});

test('stepViewChanges 在 claimStep 后恰报告一条 updated，fields 含 state 与 activeRunId', () => {
  const before = readyFormation();
  const after = expectOk(claimStep(before, { stepId: 'alpha', runId: 'run-1' }));
  const changes = stepViewChanges(toFormationView(before), toFormationView(after));
  assert.equal(changes.length, 1);
  const [change] = changes;
  assert.ok(change);
  assert.equal(change.kind, 'updated');
  assert.equal(change.stepId, 'alpha');
  if (change.kind !== 'updated') return;
  assert.ok(change.fields.includes('state'));
  assert.ok(change.fields.includes('activeRunId'));
  assert.deepEqual(change.fields, ['activeRunId', 'attempts', 'state']);
  assert.equal(change.after.state, 'RUNNING');
});

test('stepViewChanges 在 markStep 为 DONE 后 fields 含 state 与 outputRevision', () => {
  const claimed = expectOk(claimStep(readyFormation(), { stepId: 'alpha', runId: 'run-1' }));
  const done = expectOk(markStep(claimed, {
    stepId: 'alpha', runId: 'run-1', outcome: 'DONE', outputRevision: 'rev.out', inputRevision: 'rev.in',
  }));
  const changes = stepViewChanges(toFormationView(claimed), toFormationView(done));
  assert.equal(changes.length, 1);
  const [change] = changes;
  assert.ok(change);
  assert.equal(change.kind, 'updated');
  if (change.kind !== 'updated') return;
  assert.ok(change.fields.includes('state'));
  assert.ok(change.fields.includes('outputRevision'));
  assert.deepEqual(change.fields, ['activeRunId', 'inputRevision', 'outputRevision', 'state']);
  assert.equal(change.after.outputRevision, 'rev.out');
});

test('stepViewChanges 只报告实际变化的那个步骤', () => {
  const before = readyFormation();
  const after = expectOk(claimStep(before, { stepId: 'beta', runId: 'run-9' }));
  const changes = stepViewChanges(toFormationView(before), toFormationView(after));
  assert.equal(changes.length, 1);
  assert.deepEqual(changes.map((change) => change.stepId), ['beta']);
});

test('stepViewChanges 报告新增步骤', () => {
  const extended = plan([
    planStep('draft', 'role.lead', []),
    planStep('alpha', 'role.alpha', ['draft']),
    planStep('beta', 'role.beta', ['draft']),
    planStep('merge', 'role.merge', ['alpha', 'beta']),
    planStep('check', 'role.review', ['merge']),
    planStep('alpha2', 'role.alpha2', ['draft']),
  ]);
  const changes = stepViewChanges(
    toFormationView(baseFormation()),
    toFormationView(createFormation(extended, scenario)),
  );
  assert.equal(changes.length, 1);
  const [change] = changes;
  assert.ok(change);
  assert.equal(change.kind, 'added');
  assert.equal(change.stepId, 'alpha2');
  if (change.kind !== 'added') return;
  assert.equal(change.after.roleId, 'role.alpha2');
});

test('stepViewChanges 报告删除步骤', () => {
  const extended = plan([
    planStep('draft', 'role.lead', []),
    planStep('alpha', 'role.alpha', ['draft']),
    planStep('beta', 'role.beta', ['draft']),
    planStep('merge', 'role.merge', ['alpha', 'beta']),
    planStep('check', 'role.review', ['merge']),
    planStep('alpha2', 'role.alpha2', ['draft']),
  ]);
  const changes = stepViewChanges(
    toFormationView(createFormation(extended, scenario)),
    toFormationView(baseFormation()),
  );
  assert.equal(changes.length, 1);
  const [change] = changes;
  assert.ok(change);
  assert.equal(change.kind, 'removed');
  assert.equal(change.stepId, 'alpha2');
  if (change.kind !== 'removed') return;
  assert.equal(change.before.stepId, 'alpha2');
});

test('formationViewChanges 对同一视图返回空 fields', () => {
  const formation = baseFormation();
  const change = formationViewChanges(toFormationView(formation), toFormationView(formation));
  assert.equal(change.fields.length, 0);
  assert.ok(Object.isFrozen(change));
  assert.ok(Object.isFrozen(change.fields));
});

test('formationViewChanges 在 cancelFormation 后报告 cancelRequested 且不含 steps', () => {
  const before = baseFormation();
  const after = expectOk(cancelFormation(before));
  const change = formationViewChanges(toFormationView(before), toFormationView(after));
  assert.deepEqual(change.fields, ['cancelRequested']);
});

test('formationViewChanges 在降级后报告 degradations，同步可降级表时一并报告 degradable', () => {
  const before = baseFormation();
  const firstAttempt = expectOk(claimStep(readyFormation(), { stepId: 'alpha', runId: 'run-1' }));
  const firstFailure = expectOk(markStep(firstAttempt, { stepId: 'alpha', runId: 'run-1', outcome: 'FAILED' }));
  const secondAttempt = expectOk(claimStep(firstFailure, { stepId: 'alpha', runId: 'run-2' }));
  const secondFailure = expectOk(markStep(secondAttempt, { stepId: 'alpha', runId: 'run-2', outcome: 'FAILED' }));
  const degraded = expectOk(degradeStep(secondFailure, { stepId: 'alpha', approved: true }));
  const afterDegrade = formationViewChanges(toFormationView(before), toFormationView(degraded));
  assert.deepEqual(afterDegrade.fields, ['degradations']);
  const narrowed: Formation = { ...degraded, degradable: { beta: 'role.sub-beta' } };
  const withTable = formationViewChanges(toFormationView(before), toFormationView(narrowed));
  assert.deepEqual(withTable.fields, ['degradable', 'degradations']);
  assert.ok(Object.isFrozen(withTable.fields));
});

test('formationViewChanges 对同一份 degradable 的不同键顺序返回空 fields', () => {
  const formation = baseFormation();
  const reordered: Formation = {
    ...formation,
    degradable: { alpha: 'role.sub-alpha', beta: 'role.sub-beta' },
  };
  const change = formationViewChanges(toFormationView(formation), toFormationView(reordered));
  assert.equal(change.fields.length, 0);
});
