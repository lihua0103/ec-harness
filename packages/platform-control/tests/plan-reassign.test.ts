/** 计划改派：六种结果各一例，写入顺序、新版本行字段与审计摘要逐项断言。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { reassignPlan, type ReassignOutcome, type ReassignPorts } from '../src/formation-executor/plan-reassign.js';
import type { OrchestrationPlanRecord } from '../src/orchestration-plan-store.js';

const planDocument = (): string => JSON.stringify({
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan-1',
  version: 2,
  parentVersion: 1,
  scenarioId: 'scenario-1',
  predicateRegistryRevision: 'control-generated/1',
  steps: [
    { stepId: 'lead', roleId: 'writer', dependsOn: [], inputs: [], outputs: ['lead-draft'],
      alternativeTools: [], evidenceRefs: [], doneWhen: { predicateIds: [] }, budget: {}, started: false },
    { stepId: 'review', roleId: 'reader', dependsOn: [], inputs: [], outputs: ['verdict'],
      alternativeTools: [], evidenceRefs: [], doneWhen: { predicateIds: [] }, budget: {}, started: false },
  ],
  budget: { maxSteps: 8, maxTokens: 1, maxDurationMs: 1, maxRetries: 0, maxConcurrency: 1 },
});

const activePlan = (): OrchestrationPlanRecord => ({
  workId: 'work-1',
  planId: 'plan-1',
  version: 2,
  parentVersion: 1,
  scenarioId: 'scenario-1',
  triggerObservationRef: 'obs-1',
  changeReason: 'reason-1',
  status: 'ACTIVE',
  digest: 'digest-2',
  document: planDocument(),
  createdAt: '2026-01-01T00:00:00.000Z',
});

/** 端口替身：记录调用顺序与落库行，可注入已启动步骤与 CAS 结果。 */
const portsOf = (options: { started?: string[]; supersedeOk?: boolean; withPlan?: boolean } = {}): {
  ports: ReassignPorts;
  calls: string[];
  saved: OrchestrationPlanRecord[];
} => {
  const calls: string[] = [];
  const saved: OrchestrationPlanRecord[] = [];
  const started = new Set(options.started ?? []);
  const ports: ReassignPorts = {
    activePlanOf: () => (options.withPlan === false ? undefined : activePlan()),
    stepStartedOf: (_workId, stepId) => started.has(stepId),
    digestOf: (plan) => `digest:${plan.version}`,
    now: () => '2026-01-02T00:00:00.000Z',
    supersedePlan: () => {
      calls.push('supersede');
      return options.supersedeOk !== false;
    },
    saveNewPlan: (record) => {
      calls.push('save');
      saved.push(record);
    },
  };
  return { ports, calls, saved };
};

const inputOf = (changes: Array<{ stepId: string; toRoleId: string }>, expectedPlanRevision = 2) => ({
  workId: 'work-1',
  changes,
  expectedPlanRevision,
});

const parse = (record: OrchestrationPlanRecord) => JSON.parse(record.document) as {
  version: number;
  parentVersion: number;
  steps: Array<{ stepId: string; roleId: string }>;
};

test('a work without an active plan is rejected', () => {
  const { ports } = portsOf({ withPlan: false });
  const outcome = reassignPlan(ports, inputOf([{ stepId: 'lead', toRoleId: 'editor' }]));
  assert.deepEqual(outcome, { ok: false, code: 'PLAN_NOT_FOUND' });
});

test('a stale expected revision is rejected with PLAN_REVISION_CONFLICT', () => {
  const { ports, calls } = portsOf();
  const outcome = reassignPlan(ports, inputOf([{ stepId: 'lead', toRoleId: 'editor' }], 1));
  assert.deepEqual(outcome, { ok: false, code: 'PLAN_REVISION_CONFLICT' });
  assert.deepEqual(calls, []);
});

test('an empty change list or an empty toRoleId is rejected as invalid input', () => {
  const { ports, calls } = portsOf();
  assert.deepEqual(reassignPlan(ports, inputOf([])), { ok: false, code: 'REASSIGN_INPUT_INVALID' });
  assert.deepEqual(reassignPlan(ports, inputOf([{ stepId: 'lead', toRoleId: '  ' }])), {
    ok: false, code: 'REASSIGN_INPUT_INVALID',
  });
  assert.deepEqual(calls, []);
});

test('a change referencing a step outside the plan is rejected', () => {
  const { ports, calls } = portsOf();
  const outcome = reassignPlan(ports, inputOf([{ stepId: 'no-such-step', toRoleId: 'editor' }]));
  assert.deepEqual(outcome, { ok: false, code: 'STEP_NOT_FOUND' });
  assert.deepEqual(calls, []);
});

test('a started step is rejected and listed among the untouched steps', () => {
  const { ports, calls } = portsOf({ started: ['review'] });
  const outcome = reassignPlan(ports, inputOf([{ stepId: 'lead', toRoleId: 'editor' }, { stepId: 'review', toRoleId: 'editor' }]));
  assert.equal(outcome.ok, false);
  assert.equal((outcome as Extract<ReassignOutcome, { ok: false }>).code, 'STEP_ALREADY_STARTED');
  assert.deepEqual((outcome as Extract<ReassignOutcome, { ok: false }>).untouchedSteps, ['review']);
  assert.deepEqual(calls, []);
});

test('a successful reassign supersedes first, then saves the new version', () => {
  const { ports, calls, saved } = portsOf();
  const outcome = reassignPlan(ports, inputOf([{ stepId: 'lead', toRoleId: 'editor' }]));
  assert.ok(outcome.ok);
  assert.deepEqual(calls, ['supersede', 'save']);
  assert.deepEqual(outcome.affectedSteps, ['lead']);
  assert.deepEqual(outcome.untouchedSteps, []);
  assert.equal(outcome.newPlanRevision, 3);
  assert.deepEqual(outcome.auditSummary, {
    planId: 'plan-1',
    fromRevision: 2,
    toRevision: 3,
    changes: [{ stepId: 'lead', fromRoleId: 'writer', toRoleId: 'editor' }],
  });
  assert.equal(saved.length, 1);
  const record = saved[0];
  assert.equal(record.workId, 'work-1');
  assert.equal(record.planId, 'plan-1');
  assert.equal(record.version, 3);
  assert.equal(record.parentVersion, 2);
  assert.equal(record.changeReason, 'reassign:1');
  assert.equal(record.triggerObservationRef, null);
  assert.equal(record.status, 'ACTIVE');
  assert.equal(record.scenarioId, 'scenario-1');
  assert.equal(record.digest, 'digest:3');
  assert.equal(record.createdAt, '2026-01-02T00:00:00.000Z');
  const document = parse(record);
  assert.equal(document.version, 3);
  assert.equal(document.parentVersion, 2);
  assert.equal(document.steps.find((step) => step.stepId === 'lead')?.roleId, 'editor');
  assert.equal(document.steps.find((step) => step.stepId === 'review')?.roleId, 'reader');
});

test('a change to the same role is not effective and writes nothing', () => {
  const { ports, calls } = portsOf();
  const outcome = reassignPlan(ports, inputOf([{ stepId: 'lead', toRoleId: 'writer' }]));
  assert.ok(outcome.ok);
  assert.deepEqual(outcome.affectedSteps, []);
  assert.equal(outcome.newPlanRevision, 2);
  assert.deepEqual(outcome.auditSummary.changes, []);
  assert.deepEqual(calls, []);
});

test('the last change for the same step wins and affectedSteps keep first-seen order', () => {
  const { ports, saved } = portsOf();
  const outcome = reassignPlan(ports, inputOf([
    { stepId: 'review', toRoleId: 'auditor' },
    { stepId: 'lead', toRoleId: 'ignored' },
    { stepId: 'lead', toRoleId: 'editor' },
  ]));
  assert.ok(outcome.ok);
  assert.deepEqual(outcome.affectedSteps, ['review', 'lead']);
  assert.equal(outcome.auditSummary.changes[1]?.toRoleId, 'editor');
  assert.equal(parse(saved[0]).steps.find((step) => step.stepId === 'lead')?.roleId, 'editor');
});

test('a lost CAS race reports PLAN_REVISION_CONFLICT without saving a new plan', () => {
  const { ports, calls, saved } = portsOf({ supersedeOk: false });
  const outcome = reassignPlan(ports, inputOf([{ stepId: 'lead', toRoleId: 'editor' }]));
  assert.deepEqual(outcome, { ok: false, code: 'PLAN_REVISION_CONFLICT' });
  assert.deepEqual(calls, ['supersede']);
  assert.deepEqual(saved, []);
});

test('the reassign input is not mutated', () => {
  const { ports } = portsOf();
  const input = inputOf([{ stepId: 'lead', toRoleId: 'editor' }]);
  const before = JSON.stringify(input);
  reassignPlan(ports, input);
  assert.equal(JSON.stringify(input), before);
});
