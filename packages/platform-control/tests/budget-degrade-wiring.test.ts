/** 预算耗尽降级接线的测试：耗尽判定、降级顺序（会诊 → 第二轮自修 → 可降级供稿）、
 *  确定性校验/来源清单/独立复核不被降级，以及未做项摘要。全部用内存构造的队形，不落真库。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Formation, FormationStep } from '@ec-clinical/platform-runtime';
import {
  budgetExhausted,
  planBudgetDegradation,
  type BudgetDegradeInput,
} from '../src/autonomy/budget-degrade-wiring.js';

const PLAN_BUDGET = {
  maxSteps: 10,
  maxTokens: 1000,
  maxDurationMs: 600000,
  maxRetries: 2,
  maxConcurrency: 2,
};

/** 构造一步：默认 PENDING、无依赖、attempts=0。 */
const stepOf = (stepId: string, roleId: string, overrides: Partial<FormationStep> = {}): FormationStep => ({
  stepId,
  roleId,
  kind: 'lead',
  dependsOn: [],
  state: 'PENDING',
  attempts: 0,
  ...overrides,
});

const formationOf = (
  steps: readonly FormationStep[], degradable: Record<string, string> = {},
): Formation => ({
  scenarioId: 'scenario.budget-degrade',
  planId: 'plan.budget-degrade',
  planVersion: 1,
  maxConcurrency: 2,
  degradable,
  steps,
  degradations: [],
  resolutions: [],
  cancelRequested: false,
});

/** 完整队形：会诊、第二轮自修、可降级供稿、确定性校验、来源清单、独立复核各一步。 */
const FULL_FORMATION = formationOf(
  [
    stepOf('step.consult', 'role.consult'),
    stepOf('step.self-repair', 'role.lead', { attempts: 2 }),
    stepOf('step.contribution', 'role.writer'),
    stepOf('step.deterministic-check', 'role.checker'),
    stepOf('step.source-list', 'role.curator'),
    stepOf('step.review', 'role.reviewer', { kind: 'review' }),
  ],
  { 'step.contribution': 'role.lead' },
);

const inputOf = (overrides: Partial<BudgetDegradeInput> = {}): BudgetDegradeInput => ({
  formation: FULL_FORMATION,
  planBudget: PLAN_BUDGET,
  used: { steps: 1, tokens: 10, durationMs: 1000 },
  roleTable: { consultRoleIds: ['role.consult'], protectedStepIds: ['step.deterministic-check', 'step.source-list'] },
  ...overrides,
});

test('预算未耗尽时 budgetExhausted 返回 false 且无停止项', () => {
  const input = inputOf();
  assert.equal(budgetExhausted(input), false);
  const outcome = planBudgetDegradation(input);
  assert.equal(outcome.exhausted, false);
  assert.deepEqual(outcome.plan.stopOrder, []);
});

test('预算耗尽时 budgetExhausted 返回 true 且降级计划非空', () => {
  const input = inputOf({ used: { steps: 10, tokens: 10, durationMs: 1000 } });
  assert.equal(budgetExhausted(input), true);
  const outcome = planBudgetDegradation(input);
  assert.equal(outcome.exhausted, true);
  assert.ok(outcome.plan.stopOrder.length > 0);
  assert.ok(outcome.summary.length > 0);
});

test('降级顺序为先会诊角色、再第二轮自修、再可降级供稿', () => {
  const outcome = planBudgetDegradation(inputOf({ used: { steps: 10, tokens: 10, durationMs: 1000 } }));
  assert.deepEqual(
    outcome.plan.stopOrder.map((stop) => stop.tier),
    ['consult', 'self-repair', 'contribution'],
  );
  assert.deepEqual(
    outcome.plan.stopOrder.map((stop) => stop.stepId),
    ['step.consult', 'step.self-repair', 'step.contribution'],
  );
});

test('确定性校验、来源清单与独立复核不在停止清单内', () => {
  const outcome = planBudgetDegradation(inputOf({ used: { steps: 10, tokens: 10, durationMs: 1000 } }));
  const stopped = outcome.plan.stopOrder.map((stop) => stop.stepId);
  assert.ok(!stopped.includes('step.deterministic-check'));
  assert.ok(!stopped.includes('step.source-list'));
  assert.ok(!stopped.includes('step.review'));
  assert.equal(outcome.releaseAllowed, false);
  assert.ok(outcome.plan.notDone.some((item) => item.stepId === 'step.review'));
});

test('未做项非空时 summary 含未做语义', () => {
  const outcome = planBudgetDegradation(inputOf({ used: { steps: 10, tokens: 10, durationMs: 1000 } }));
  assert.ok(outcome.notDone.length > 0);
  assert.match(outcome.summary, /未做/);
});
