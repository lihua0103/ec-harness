import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFormation,
  parseOrchestrationPlan,
  type FormationStep,
  type OrchestrationPlan,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../src/registry.js';
import type { Scenario } from '../src/scenarios/scenario-schema.js';
import { SCENARIOS_V1 } from '../src/scenarios/scenarios.v1.js';
import {
  DEFAULT_PLAN_BUDGET,
  SCENARIO_PLAN_EXPERT_MISSING,
  SCENARIO_PLAN_REVIEWER_MISSING,
  formationScenarioInput,
  planFromScenario,
  type PlanFromScenarioInput,
} from '../src/scenarios/plan-from-scenario.js';

const errorCode = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 未登记队形的测试场景：标识与交付物取 runtime 合同允许的 ASCII 形状。 */
const scenario = (overrides: Partial<Scenario> & Pick<Scenario, 'id'>): Scenario => ({
  apps: ['ec.unit'],
  inputArtifacts: ['unit-input'],
  deliverables: ['unit-output'],
  defaultFormation: 'single-direct',
  requiredRoles: ['clinical.dm'],
  riskLevel: 'standard',
  verification: { status: 'pending' },
  ...overrides,
});

const builtin = (id: string): Scenario => {
  const found = SCENARIOS_V1.find((item) => item.id === id);
  assert.ok(found, `builtin scenario ${id} must exist`);
  return found;
};

/** 生成并过 runtime 封闭解析；返回解析后的计划。 */
const parsedPlan = (input: PlanFromScenarioInput): OrchestrationPlan =>
  parseOrchestrationPlan(planFromScenario(input));

const stepIds = (plan: OrchestrationPlan): string[] => plan.steps.map((step) => step.stepId);

const kinds = (steps: readonly FormationStep[]): Array<{ stepId: string; kind: string }> =>
  steps.map((step) => ({ stepId: step.stepId, kind: step.kind }));

const baseInput = (target: Scenario, planId: string): PlanFromScenarioInput => ({
  scenario: target,
  planId,
  version: 1,
});

// 合著：dvp.produce 8 步（主笔 / 5 供稿 / 整合 / 复核），计划预算低于步骤数时抬到 8；
// 可降级表的值是补位岗位（仲裁岗位，无则主笔），不是说明文字。
test('coauthor plan parses, keeps eight steps and maps contribution steps to substitute roles', () => {
  const dvp = builtin('dvp.produce');
  const plan = parsedPlan({ ...baseInput(dvp, 'plan.dvp.produce'), budget: { maxSteps: 2 } });
  assert.deepEqual(stepIds(plan), [
    'lead', 'contribute-1', 'contribute-2', 'contribute-3', 'contribute-4', 'contribute-5',
    'integrate', 'review',
  ]);
  assert.equal(plan.budget.maxSteps, 8);
  assert.equal(plan.budget.maxTokens, DEFAULT_PLAN_BUDGET.maxTokens);
  assert.deepEqual(plan.steps[0]?.dependsOn, []);
  assert.deepEqual(plan.steps[1]?.dependsOn, ['lead']);
  assert.deepEqual(plan.steps[6]?.dependsOn, ['contribute-1', 'contribute-2', 'contribute-3', 'contribute-4', 'contribute-5']);
  const scenarioInput = formationScenarioInput(dvp, plan);
  assert.deepEqual(Object.keys(scenarioInput.degradable), [
    'contribute-1', 'contribute-2', 'contribute-3', 'contribute-4', 'contribute-5',
  ]);
  assert.equal(scenarioInput.maxConcurrency, plan.budget.maxConcurrency);
  assert.deepEqual(scenarioInput.degradable, {
    'contribute-1': 'clinical.dm-lead',
    'contribute-2': 'clinical.dm-programmer',
    'contribute-3': 'clinical.dm-programmer',
    'contribute-4': 'clinical.dm-programmer',
    'contribute-5': 'clinical.dm-programmer',
  });
  const formation = createFormation(plan, scenarioInput);
  assert.deepEqual(kinds(formation.steps), [
    { stepId: 'lead', kind: 'lead' },
    { stepId: 'contribute-1', kind: 'contribution' },
    { stepId: 'contribute-2', kind: 'contribution' },
    { stepId: 'contribute-3', kind: 'contribution' },
    { stepId: 'contribute-4', kind: 'contribution' },
    { stepId: 'contribute-5', kind: 'contribution' },
    { stepId: 'integrate', kind: 'integration' },
    { stepId: 'review', kind: 'review' },
  ]);
});

// 合著但无独立复核：不出 review 步骤，steps 为 7。
test('coauthor plan without independentReview stops at integration', () => {
  const noReview = scenario({
    id: 'unit.coauthor-no-review',
    defaultFormation: 'coauthor',
    requiredRoles: ['clinical.lead'],
    coauthorStructure: {
      leadAuthor: { roleId: 'clinical.lead', section: '总则' },
      contributions: [{ section: '规则', contributorRoles: ['clinical.dm'], degradable: false }],
    },
  });
  const plan = parsedPlan(baseInput(noReview, 'plan.no-review'));
  assert.deepEqual(stepIds(plan), ['lead', 'contribute-1', 'integrate']);
  assert.equal(formationScenarioInput(noReview, plan).degradable['contribute-1'], undefined);
});

// 单人直达：单步 execute，产出即场景交付物。
test('single-direct plan is one execute step with the scenario deliverables', () => {
  const target = scenario({ id: 'unit.single', defaultFormation: 'single-direct', requiredRoles: ['clinical.dm'] });
  const plan = parsedPlan(baseInput(target, 'plan.single'));
  assert.deepEqual(stepIds(plan), ['execute']);
  assert.deepEqual(plan.steps[0]?.outputs, ['unit-output']);
  const formation = createFormation(plan, formationScenarioInput(target, plan));
  assert.deepEqual(kinds(formation.steps), [{ stepId: 'execute', kind: 'lead' }]);
});

// 生产—QC：生产者出候选、独立复核；复核岗位缺省抛 SCENARIO_PLAN_REVIEWER_MISSING。
test('production-qc plan needs an explicit reviewer and yields produce plus qc-review', () => {
  const target = builtin('dvp.revise');
  assert.throws(() => planFromScenario(baseInput(target, 'plan.qc-missing')), errorCode(SCENARIO_PLAN_REVIEWER_MISSING));
  const plan = parsedPlan({
    ...baseInput(target, 'plan.qc'),
    assignment: { producerRoleId: 'clinical.dm', reviewerRoleId: 'clinical.qc' },
  });
  assert.deepEqual(stepIds(plan), ['produce', 'qc-review']);
  assert.equal(plan.steps[1]?.roleId, 'clinical.qc');
  assert.deepEqual(plan.steps[1]?.dependsOn, ['produce']);
  const formation = createFormation(plan, formationScenarioInput(target, plan));
  assert.deepEqual(kinds(formation.steps), [
    { stepId: 'produce', kind: 'lead' },
    { stepId: 'qc-review', kind: 'review' },
  ]);
});

// 评审会：每个必备岗位一个并行镜头步骤，互不依赖。
test('review-board plan gives each required role an independent lens step', () => {
  const target = scenario({
    id: 'unit.board',
    defaultFormation: 'review-board',
    requiredRoles: ['clinical.dm', 'clinical.stats', 'clinical.medical'],
  });
  const plan = parsedPlan(baseInput(target, 'plan.board'));
  assert.deepEqual(stepIds(plan), ['lens-1', 'lens-2', 'lens-3']);
  for (const step of plan.steps) assert.deepEqual(step.dependsOn, []);
  const formation = createFormation(plan, formationScenarioInput(target, plan));
  assert.equal(formation.steps.length, 3);
  assert.equal(formation.steps[0]?.kind, 'lead');
  assert.equal(formation.steps[2]?.kind, 'review');
});

// 接力：必备岗位依次成链，第 i 步输入取第 i-1 步产出。
test('relay plan chains required roles through previous outputs', () => {
  const target = scenario({
    id: 'unit.relay',
    defaultFormation: 'relay',
    requiredRoles: ['clinical.dm', 'clinical.dbd', 'clinical.stats'],
  });
  const plan = parsedPlan(baseInput(target, 'plan.relay'));
  assert.deepEqual(stepIds(plan), ['relay-1', 'relay-2', 'relay-3']);
  assert.deepEqual(plan.steps[2]?.dependsOn, ['relay-2']);
  assert.deepEqual(plan.steps[2]?.inputs, plan.steps[1]?.outputs);
  const formation = createFormation(plan, formationScenarioInput(target, plan));
  assert.deepEqual(kinds(formation.steps), [
    { stepId: 'relay-1', kind: 'lead' },
    { stepId: 'relay-2', kind: 'integration' },
    { stepId: 'relay-3', kind: 'review' },
  ]);
});

// 会诊：先提问题再由专家给意见；专家岗位缺省抛 SCENARIO_PLAN_EXPERT_MISSING。
test('consult plan raises a question then takes the expert opinion', () => {
  const target = scenario({ id: 'unit.consult', defaultFormation: 'consult', requiredRoles: ['clinical.dm'] });
  assert.throws(() => planFromScenario(baseInput(target, 'plan.consult-missing')), errorCode(SCENARIO_PLAN_EXPERT_MISSING));
  const plan = parsedPlan({
    ...baseInput(target, 'plan.consult'),
    assignment: { producerRoleId: 'clinical.dm', expertRoleId: 'clinical.stats' },
  });
  assert.deepEqual(stepIds(plan), ['raise', 'opinion']);
  assert.deepEqual(plan.steps[1]?.dependsOn, ['raise']);
  assert.deepEqual(plan.steps[1]?.inputs, ['question']);
  const formation = createFormation(plan, formationScenarioInput(target, plan));
  assert.equal(formation.steps.length, 2);
});

// 对练：初阶出件 → 专家出件 → 专家点评；专家岗位缺省抛 SCENARIO_PLAN_EXPERT_MISSING。
test('sparring plan runs novice piece, expert piece and critique', () => {
  const target = scenario({
    id: 'unit.sparring',
    defaultFormation: 'sparring',
    requiredRoles: ['clinical.junior'],
  });
  assert.throws(() => planFromScenario(baseInput(target, 'plan.sparring-missing')), errorCode(SCENARIO_PLAN_EXPERT_MISSING));
  const plan = parsedPlan({
    ...baseInput(target, 'plan.sparring'),
    assignment: { expertRoleId: 'clinical.expert' },
  });
  assert.deepEqual(stepIds(plan), ['novice-piece', 'expert-piece', 'critique']);
  assert.equal(plan.steps[0]?.roleId, 'clinical.junior');
  assert.equal(plan.steps[1]?.roleId, 'clinical.expert');
  assert.deepEqual(plan.steps[2]?.dependsOn, ['expert-piece']);
  const formation = createFormation(plan, formationScenarioInput(target, plan));
  assert.equal(formation.steps.length, 3);
});
