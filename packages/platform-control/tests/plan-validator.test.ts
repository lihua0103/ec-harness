/** 计划校验（ORC-01）与达成评估（ORC-12）：四类拒绝各一例、合法计划通过、四态各一例。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { OrchestrationPlan, PlanStep } from '@ec-clinical/platform-runtime';
import {
  PLAN_DEPENDENCY_CYCLE,
  PLAN_PARENT_VERSION_INVALID,
  PLAN_REVISION_CONFLICT,
  PLAN_ROLE_UNKNOWN,
  PLAN_STEP_ID_DUPLICATE,
  PLAN_UNKNOWN_DEPENDENCY,
  PLAN_VERSION_NOT_MONOTONIC,
  validatePlan,
} from '../src/orchestration/plan-validator.js';
import { evaluatePlan } from '../src/orchestration/plan-evaluation.js';

const stepOf = (stepId: string, roleId: string, dependsOn: readonly string[] = []): PlanStep => ({
  stepId,
  roleId,
  dependsOn,
  inputs: [],
  outputs: [`out-${stepId}`],
  alternativeTools: [],
  evidenceRefs: [],
  doneWhen: { predicateIds: [`p-${stepId}`] },
  budget: { tokens: 100, durationMs: 1000 },
  started: false,
});

const planOf = (steps: readonly PlanStep[], overrides: Partial<OrchestrationPlan> = {}): OrchestrationPlan => ({
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan-1',
  version: 2,
  parentVersion: 1,
  scenarioId: 'scenario-1',
  predicateRegistryRevision: 'control-generated/1',
  steps,
  budget: { maxSteps: 8, maxTokens: 10000, maxDurationMs: 60000, maxRetries: 1, maxConcurrency: 2 },
  ...overrides,
});

const rolesOf = (...known: string[]) => (roleId: string): boolean => known.includes(roleId);

test('a dependency cycle is rejected with the concrete cycle path', () => {
  const plan = planOf([stepOf('a', 'writer', ['b']), stepOf('b', 'writer', ['a'])]);
  const result = validatePlan(plan, { roleExists: rolesOf('writer') });
  assert.equal(result.ok, false);
  const cycle = result.problems.find((problem) => problem.code === PLAN_DEPENDENCY_CYCLE);
  assert.ok(cycle);
  assert.match(cycle.detail, /a -> b -> a|b -> a -> b/);
});

test('an unknown role and an unknown dependency are both reported', () => {
  const plan = planOf([stepOf('a', 'ghost'), stepOf('b', 'writer', ['missing'])]);
  const result = validatePlan(plan, { roleExists: rolesOf('writer') });
  assert.equal(result.ok, false);
  assert.equal(result.problems.filter((problem) => problem.code === PLAN_ROLE_UNKNOWN).length, 1);
  assert.equal(result.problems.filter((problem) => problem.code === PLAN_UNKNOWN_DEPENDENCY).length, 1);
});

test('duplicate step ids are rejected once per repeat', () => {
  const plan = planOf([stepOf('a', 'writer'), stepOf('a', 'writer'), stepOf('a', 'writer')]);
  const result = validatePlan(plan, { roleExists: rolesOf('writer') });
  assert.equal(result.ok, false);
  assert.equal(result.problems.filter((problem) => problem.code === PLAN_STEP_ID_DUPLICATE).length, 2);
});

test('version must increase past the stored highest version', () => {
  const plan = planOf([stepOf('a', 'writer')], { version: 2, parentVersion: 1 });
  const result = validatePlan(plan, { roleExists: rolesOf('writer'), currentVersion: 2 });
  assert.equal(result.ok, false);
  assert.equal(result.problems[0]?.code, PLAN_VERSION_NOT_MONOTONIC);
});

test('a stale expected revision is a conflict and a wrong parent version is rejected', () => {
  const stale = validatePlan(planOf([stepOf('a', 'writer')]), {
    roleExists: rolesOf('writer'), currentVersion: 2, expectedVersion: 1,
  });
  assert.equal(stale.ok, false);
  assert.ok(stale.problems.some((problem) => problem.code === PLAN_REVISION_CONFLICT));

  const badParent = validatePlan(planOf([stepOf('a', 'writer')], { version: 3, parentVersion: 1 }), {
    roleExists: rolesOf('writer'), currentVersion: 2,
  });
  assert.equal(badParent.ok, false);
  assert.ok(badParent.problems.some((problem) => problem.code === PLAN_PARENT_VERSION_INVALID));
});

test('a legal acyclic plan with known roles passes with no problems', () => {
  const plan = planOf([stepOf('lead', 'clinical.dm-programmer'), stepOf('qc', 'clinical.qc', ['lead'])]);
  const result = validatePlan(plan, {
    roleExists: rolesOf('clinical.dm-programmer', 'clinical.qc'),
    allowedRoles: ['clinical.dm-programmer', 'clinical.qc'],
    currentVersion: 1,
    expectedVersion: 1,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.problems, []);
});

test('evaluation returns STOP for unsatisfiable prerequisites and exhausted budget', () => {
  const plan = planOf([stepOf('a', 'writer')]);
  const stop = evaluatePlan(plan, { unsatisfiable: ['missing-mapping'], stepStates: { a: 'DONE' } });
  assert.equal(stop.state, 'STOP');
  assert.match(stop.reasons[0] ?? '', /missing-mapping/);
  assert.equal(evaluatePlan(plan, { budgetExhausted: true }).state, 'STOP');
});

test('evaluation returns NEEDS_MORE for gaps and invalid receipts, PENDING while open', () => {
  const plan = planOf([stepOf('a', 'writer'), stepOf('b', 'writer', ['a'])]);
  assert.equal(evaluatePlan(plan, { gaps: ['ev-1'], stepStates: { a: 'DONE', b: 'DONE' } }).state, 'NEEDS_MORE');
  assert.equal(evaluatePlan(plan, { receiptValid: false, stepStates: { a: 'DONE', b: 'DONE' } }).state, 'NEEDS_MORE');
  assert.equal(evaluatePlan(plan, { stepStates: { a: 'DONE' } }).state, 'PENDING');
});

test('evaluation returns ACHIEVED only when every step ended successfully', () => {
  const plan = planOf([stepOf('a', 'writer'), stepOf('b', 'writer', ['a'])]);
  assert.equal(evaluatePlan(plan, { stepStates: { a: 'DONE', b: 'DONE' } }).state, 'ACHIEVED');
  const degraded = evaluatePlan(plan, { stepStates: { a: 'DONE', b: 'DEGRADED' } });
  assert.equal(degraded.state, 'ACHIEVED');
  assert.ok(degraded.reasons.some((reason) => reason.includes('DEGRADED')));
  assert.equal(evaluatePlan(plan, { stepStates: { a: 'DONE', b: 'FAILED' } }).state, 'NEEDS_MORE');
});
