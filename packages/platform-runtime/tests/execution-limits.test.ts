import test from 'node:test';
import assert from 'node:assert/strict';
import type { OrchestrationPlan, PlanStep } from '../src/orchestration/plan-schema.js';
import { Formation, createFormation, claimStep, markStep } from '../src/formation/index.js';
import {
  ScenarioBudget, ScenarioBudgetError, DEFAULT_COST_MULTIPLIER_CAP,
  capPlanBudget, parseScenarioBudget,
  BudgetLedgerError, BudgetLedgerState, createBudgetLedger, reserve, commit, release, extendBudget,
  DegradeOrderError, planDegradation,
  buildCostReport, checkCostMultiplier, costMultiplier,
} from '../src/execution-limits/index.js';

const expectOk = (result: { ok: true; formation: Formation } | { ok: false; code: string }): Formation => {
  if (!result.ok) {
    assert.fail(`期望成功，实际 ${result.code}`);
  }
  return result.formation;
};

const step = (stepId: string, roleId: string, dependsOn: string[]): PlanStep => ({
  stepId,
  roleId,
  dependsOn,
  inputs: [],
  outputs: [],
  alternativeTools: [],
  evidenceRefs: [],
  doneWhen: { predicateIds: [`p-${stepId}`] },
  budget: { tokens: 1000, durationMs: 60000 },
  started: false,
});

const plan = (): OrchestrationPlan => ({
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan-1',
  version: 1,
  scenarioId: 'scenario-dvp',
  predicateRegistryRevision: 'pred-1',
  steps: [
    step('draft', 'lead-writer', []),
    step('consult-x', 'consultant', ['draft']),
    step('feed-a', 'contrib-a', ['draft']),
    step('feed-b', 'contrib-b', ['draft']),
    step('integrate', 'lead-writer', ['consult-x', 'feed-a', 'feed-b']),
    step('review', 'reviewer', ['integrate']),
  ],
  budget: { maxSteps: 16, maxTokens: 100000, maxDurationMs: 600000, maxRetries: 1, maxConcurrency: 4 },
});

const formation = (degradable: Record<string, string> = { 'feed-a': 'lead-writer' }): Formation =>
  createFormation(plan(), { scenarioId: 'scenario-dvp', degradable, maxConcurrency: 4 });

/** 依依赖次序把全部步骤推到 DONE（复核已完成 → 允许放行）。 */
const completeAll = (input: Formation): Formation => {
  let current = input;
  for (const stepId of ['draft', 'consult-x', 'feed-a', 'feed-b', 'integrate', 'review']) {
    const claimed = claimStep(current, { stepId, runId: `run-${stepId}` });
    current = expectOk(claimed);
    const marked = markStep(current, { stepId, runId: `run-${stepId}`, outcome: 'DONE', outputRevision: `rev-${stepId}` });
    current = expectOk(marked);
  }
  return current;
};

/** 把主笔推到第二轮自修：首跑失败、再次认领后处于 RUNNING 且 attempts=2。 */
const secondSelfRepairRound = (input: Formation): Formation => {
  const first = expectOk(claimStep(input, { stepId: 'draft', runId: 'run-draft-1' }));
  const failed = expectOk(markStep(first, { stepId: 'draft', runId: 'run-draft-1', outcome: 'FAILED' }));
  return expectOk(claimStep(failed, { stepId: 'draft', runId: 'run-draft-2' }));
};

const scenarioBudget = (): ScenarioBudget => ({
  maxDepth: 8,
  maxRetries: 1,
  maxConcurrency: 4,
  maxCost: { tokens: 50000, milliseconds: 600000 },
  costMultiplierCap: { tokens: 5, durationMillis: 3 },
});

const expectThrowsCode = (
  action: () => unknown,
  errorClass: new (...args: never[]) => Error & { code: string },
  code: string,
): void => {
  assert.throws(action, (error: unknown) => error instanceof errorClass && error.code === code, `期望 ${code}`);
};

test('ORC-06 parseScenarioBudget 拒绝缺字段、负数与非整数', () => {
  const missing = {
    maxRetries: 1,
    maxConcurrency: 4,
    maxCost: { tokens: 50000, milliseconds: 600000 },
    costMultiplierCap: { tokens: 5, durationMillis: 3 },
  };
  expectThrowsCode(() => parseScenarioBudget(missing), ScenarioBudgetError, 'SCENARIO_BUDGET_INVALID');
  expectThrowsCode(
    () => parseScenarioBudget({ ...scenarioBudget(), maxCost: { tokens: -1, milliseconds: 600000 } }),
    ScenarioBudgetError,
    'SCENARIO_BUDGET_INVALID',
  );
  expectThrowsCode(
    () => parseScenarioBudget({ ...scenarioBudget(), maxConcurrency: 2.5 }),
    ScenarioBudgetError,
    'SCENARIO_BUDGET_INVALID',
  );
  const parsed = parseScenarioBudget(scenarioBudget());
  assert.deepEqual(parsed, scenarioBudget());
  assert.equal(Object.isFrozen(parsed), true);
});

test('ORC-06 capPlanBudget 给出计划预算超出场景上限的项', () => {
  const within = {
    maxSteps: 6, maxRetries: 1, maxConcurrency: 2, maxTokens: 40000, maxDurationMs: 500000,
  };
  assert.deepEqual(capPlanBudget(within, parseScenarioBudget(scenarioBudget())), []);
  const exceeded = {
    maxSteps: 12, maxRetries: 3, maxConcurrency: 8, maxTokens: 80000, maxDurationMs: 900000,
  };
  assert.deepEqual(capPlanBudget(exceeded, parseScenarioBudget(scenarioBudget())), [
    { field: 'maxSteps', plan: 12, cap: 8 },
    { field: 'maxRetries', plan: 3, cap: 1 },
    { field: 'maxConcurrency', plan: 8, cap: 4 },
    { field: 'maxTokens', plan: 80000, cap: 50000 },
    { field: 'maxDurationMs', plan: 900000, cap: 600000 },
  ]);
});

test('ORC-06 reserve 原子预留；余额不足硬停止且原状态不变', () => {
  const initial = createBudgetLedger('scenario-dvp', { tokens: 1000, milliseconds: 60000 });
  const first = reserve(initial, 'step-draft', { tokens: 400, milliseconds: 20000 });
  assert.equal(first.reservation.id, 'res-1');
  assert.equal(first.reservation.status, 'reserved');
  assert.deepEqual(first.state.reserved, { tokens: 400, milliseconds: 20000 });
  assert.deepEqual(initial.reserved, { tokens: 0, milliseconds: 0 });
  assert.deepEqual(initial.reservations, []);
  expectThrowsCode(
    () => reserve(first.state, 'step-feed', { tokens: 700, milliseconds: 10000 }),
    BudgetLedgerError,
    'BUDGET_EXHAUSTED',
  );
  assert.equal(first.state.reservations.length, 1);
  assert.deepEqual(first.state.reserved, { tokens: 400, milliseconds: 20000 });
});

test('ORC-06 commit 与 release 结算预留，释放归还额度', () => {
  const initial = createBudgetLedger('scenario-dvp', { tokens: 1000, milliseconds: 60000 });
  const first = reserve(initial, 'step-draft', { tokens: 400, milliseconds: 20000 });
  const committed = commit(first.state, 'res-1');
  assert.deepEqual(committed.committed, { tokens: 400, milliseconds: 20000 });
  assert.deepEqual(committed.reserved, { tokens: 0, milliseconds: 0 });
  assert.equal(committed.reservations[0]?.status, 'committed');
  const second = reserve(committed, 'step-feed', { tokens: 300, milliseconds: 10000 });
  const released = release(second.state, 'res-2');
  assert.deepEqual(released.reserved, { tokens: 0, milliseconds: 0 });
  // 已提交的 400 不归还：剩余池恰为 token 600/耗时 40000ms。
  const third = reserve(released, 'step-review', { tokens: 600, milliseconds: 40000 });
  assert.deepEqual(third.state.reserved, { tokens: 600, milliseconds: 40000 });
  expectThrowsCode(() => commit(committed, 'res-9'), BudgetLedgerError, 'RESERVATION_NOT_FOUND');
  expectThrowsCode(() => commit(committed, 'res-1'), BudgetLedgerError, 'RESERVATION_ALREADY_SETTLED');
});

test('ORC-06 extendBudget 无审计即拒绝，有审计才生效并留痕', () => {
  const initial = createBudgetLedger('scenario-dvp', { tokens: 1000, milliseconds: 60000 });
  expectThrowsCode(
    () => extendBudget(initial, { additionalTokens: 500, additionalMilliseconds: 30000 }, undefined),
    BudgetLedgerError,
    'BUDGET_EXTENSION_UNAUDITED',
  );
  expectThrowsCode(
    () => extendBudget(initial, { additionalTokens: 500, additionalMilliseconds: 30000 }, { auditRef: '', approvedBy: 'dmm-lead' }),
    BudgetLedgerError,
    'BUDGET_EXTENSION_UNAUDITED',
  );
  assert.deepEqual(initial.caps, { tokens: 1000, milliseconds: 60000 });
  assert.deepEqual(initial.extensions, []);
  const extended = extendBudget(
    initial,
    { additionalTokens: 500, additionalMilliseconds: 30000 },
    { auditRef: 'audit-1', approvedBy: 'dmm-lead' },
  );
  assert.deepEqual(extended.caps, { tokens: 1500, milliseconds: 90000 });
  assert.deepEqual(extended.extensions, [
    { auditRef: 'audit-1', approvedBy: 'dmm-lead', additionalTokens: 500, additionalMilliseconds: 30000 },
  ]);
  assert.deepEqual(initial.extensions, []);
});

test('FAL-09 停止顺序：会诊角色 → 第二轮自修 → 可降级供稿', () => {
  const repairing = secondSelfRepairRound(formation());
  const table = { consultRoleIds: ['consultant'] };
  const plan = planDegradation(repairing, true, table);
  assert.deepEqual(plan.stopOrder.map((stop) => stop.stepId), ['consult-x', 'draft', 'feed-a']);
  assert.deepEqual(plan.stopOrder.map((stop) => stop.tier), ['consult', 'self-repair', 'contribution']);
  assert.equal(plan.stopOrder[2]?.substitute, 'lead-writer');
  assert.match(plan.stopOrder[2]?.note ?? '', /缺contrib-a供稿/);
  assert.deepEqual(plan.stopOrder.map((stop) => stop.roleId), ['consultant', 'lead-writer', 'contrib-a']);
});

test('FAL-09 复核未跑不放行并标注；复核已完成才放行', () => {
  const pendingReview = planDegradation(formation(), true, { consultRoleIds: ['consultant'] });
  assert.equal(pendingReview.releaseAllowed, false);
  assert.ok(pendingReview.notDone.some((item) => item.stepId === 'review' && /复核未跑/.test(item.note)));
  const done = completeAll(formation());
  assert.equal(planDegradation(done, true, { consultRoleIds: ['consultant'] }).releaseAllowed, true);
  assert.equal(planDegradation(done, true, { consultRoleIds: ['consultant'] }).stopOrder.length, 0);
});

test('FAL-09 不可降级集合进入停止清单即 DEGRADE_PROTECTED', () => {
  expectThrowsCode(
    () => planDegradation(formation({ 'feed-a': 'lead-writer', review: 'lead-writer' }), true, { consultRoleIds: ['consultant'] }),
    DegradeOrderError,
    'DEGRADE_PROTECTED',
  );
  expectThrowsCode(
    () => planDegradation(formation(), true, { consultRoleIds: ['consultant'], protectedStepIds: ['feed-a'] }),
    DegradeOrderError,
    'DEGRADE_PROTECTED',
  );
  const quiet = planDegradation(formation(), false, { consultRoleIds: ['consultant'], protectedStepIds: ['feed-a'] });
  assert.deepEqual(quiet.stopOrder, []);
});

test('SCN-08 按角色步骤计量并按场景汇总', () => {
  const report = buildCostReport('scenario-dvp', [
    { stepId: 'draft', roleId: 'lead-writer', usage: { tokens: 1000, milliseconds: 60000 } },
    { stepId: 'feed-a', roleId: 'contrib-a', usage: { tokens: 2000, milliseconds: 120000 } },
    { stepId: 'feed-b', roleId: 'contrib-b', usage: { tokens: 500, milliseconds: 30000 } },
  ]);
  assert.deepEqual(report.lines.map((line) => [line.stepId, line.roleId]), [
    ['draft', 'lead-writer'],
    ['feed-a', 'contrib-a'],
    ['feed-b', 'contrib-b'],
  ]);
  assert.deepEqual(report.total, { tokens: 3500, milliseconds: 210000 });
});

test('SCN-08 上游未声明用量如实显示未知，不填 0', () => {
  const report = buildCostReport('scenario-dvp', [
    { stepId: 'draft', roleId: 'lead-writer', usage: { tokens: 1000, milliseconds: 60000 } },
    { stepId: 'feed-a', roleId: 'contrib-a', usage: { tokens: null, milliseconds: 120000 } },
  ]);
  assert.equal(report.lines[1]?.usage.tokens, null);
  assert.equal(report.total.tokens, null);
  assert.equal(report.total.milliseconds, 180000);
});

test('NFR-13 成本倍数未超上限放行，超过 5 倍/3 倍停止派发并告警', () => {
  const mainPath = { tokens: 1000, milliseconds: 60000 };
  const within = buildCostReport('scenario-dvp', [
    { stepId: 'draft', roleId: 'lead-writer', usage: { tokens: 1500, milliseconds: 60000 } },
    { stepId: 'review', roleId: 'reviewer', usage: { tokens: 500, milliseconds: 60000 } },
  ]);
  assert.deepEqual(costMultiplier(within, mainPath), { tokens: 2, milliseconds: 2 });
  assert.deepEqual(checkCostMultiplier(within, mainPath, DEFAULT_COST_MULTIPLIER_CAP), {
    exceeded: false, stopDispatch: false, alert: null,
  });
  const over = buildCostReport('scenario-dvp', [
    { stepId: 'draft', roleId: 'lead-writer', usage: { tokens: 4000, milliseconds: 60000 } },
    { stepId: 'review', roleId: 'reviewer', usage: { tokens: 2000, milliseconds: 60000 } },
  ]);
  const check = checkCostMultiplier(over, mainPath, DEFAULT_COST_MULTIPLIER_CAP);
  assert.equal(check.exceeded, true);
  assert.equal(check.stopDispatch, true);
  assert.equal(check.alert?.code, 'COST_MULTIPLIER_EXCEEDED');
  assert.deepEqual(check.alert?.breaches, [{ metric: 'tokens', multiplier: 6, cap: 5 }]);
});

test('NFR-13 任一用量未知则该倍数为 null，另一轴照常核对', () => {
  const mainPath = { tokens: 1000, milliseconds: 60000 };
  const report = buildCostReport('scenario-dvp', [
    { stepId: 'draft', roleId: 'lead-writer', usage: { tokens: null, milliseconds: 200000 } },
  ]);
  const multiplier = costMultiplier(report, mainPath);
  assert.equal(multiplier.tokens, null);
  assert.equal(multiplier.milliseconds, 200000 / 60000);
  const check = checkCostMultiplier(report, mainPath, DEFAULT_COST_MULTIPLIER_CAP);
  assert.equal(check.exceeded, true);
  assert.deepEqual(check.alert?.breaches, [{ metric: 'milliseconds', multiplier: 200000 / 60000, cap: 3 }]);
});

test('NFR-13 时长超过 3 倍即超限，倍数上限取自场景预算', () => {
  const mainPath = { tokens: 1000, milliseconds: 60000 };
  const report = buildCostReport('scenario-dvp', [
    { stepId: 'draft', roleId: 'lead-writer', usage: { tokens: 2500, milliseconds: 240000 } },
  ]);
  const budget = parseScenarioBudget(scenarioBudget());
  const check = checkCostMultiplier(report, mainPath, budget.costMultiplierCap);
  assert.equal(check.exceeded, true);
  assert.equal(check.stopDispatch, true);
  assert.deepEqual(check.alert?.breaches, [{ metric: 'milliseconds', multiplier: 4, cap: 3 }]);
});

test('FAL-09 planDegradation 省略角色表按空会诊表规划，不再有会诊层停步', () => {
  const repairing = secondSelfRepairRound(formation());
  const planned = planDegradation(repairing, true);
  // 无会诊角色表：consult 层无停止项，只剩第二轮自修与可降级供稿。
  assert.deepEqual(planned.stopOrder.map((stop) => stop.stepId), ['draft', 'feed-a']);
  assert.deepEqual(planned.stopOrder.map((stop) => stop.tier), ['self-repair', 'contribution']);
  assert.ok(planned.stopOrder.every((stop) => stop.tier !== 'consult'));
  // 复核未跑的约束与显式传表时一致：不放行并在 notDone 标注。
  assert.equal(planned.releaseAllowed, false);
  assert.ok(planned.notDone.some((item) => item.stepId === 'review' && /复核未跑/.test(item.note)));
});

test('ORC-06 extendBudget 负数延期量即拒绝，错误码为 BUDGET_AMOUNT_INVALID', () => {
  const initial = createBudgetLedger('scenario-dvp', { tokens: 1000, milliseconds: 60000 });
  expectThrowsCode(
    () => extendBudget(initial, { additionalTokens: -500, additionalMilliseconds: 30000 }, { auditRef: 'audit-1', approvedBy: 'dmm-lead' }),
    BudgetLedgerError,
    'BUDGET_AMOUNT_INVALID',
  );
  expectThrowsCode(
    () => extendBudget(initial, { additionalTokens: 500, additionalMilliseconds: -1 }, { auditRef: 'audit-1', approvedBy: 'dmm-lead' }),
    BudgetLedgerError,
    'BUDGET_AMOUNT_INVALID',
  );
  assert.deepEqual(initial.caps, { tokens: 1000, milliseconds: 60000 });
  assert.deepEqual(initial.extensions, []);
});

test('FAL-09 同一步骤跨层命中只停一次，不重复进入停止清单（R-06）', () => {
  const drafted = expectOk(markStep(
    expectOk(claimStep(formation(), { stepId: 'draft', runId: 'run-draft-0' })),
    { stepId: 'draft', runId: 'run-draft-0', outcome: 'DONE', outputRevision: 'rev-draft-0' },
  ));
  const first = expectOk(claimStep(drafted, { stepId: 'consult-x', runId: 'run-consult-1' }));
  const failed = expectOk(markStep(first, { stepId: 'consult-x', runId: 'run-consult-1', outcome: 'FAILED' }));
  const repairing = expectOk(claimStep(failed, { stepId: 'consult-x', runId: 'run-consult-2' }));
  const plan = planDegradation(repairing, true, { consultRoleIds: ['consultant'] });
  // consult-x 兼具会诊角色与 attempts>=2；旧实现在 consult 与 self-repair 两层各停一次。
  assert.deepEqual(plan.stopOrder.map((stop) => stop.stepId), ['consult-x', 'feed-a']);
  assert.deepEqual(plan.stopOrder.map((stop) => stop.tier), ['consult', 'contribution']);
});
