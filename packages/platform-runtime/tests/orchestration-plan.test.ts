import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OrchestrationPlanError, ContextBudgetError, parseOrchestrationPlan, validatePlan, explainAdjudicators,
  revisePlan, assertReissueAllowed, MAX_PLAN_REISSUES,
  planContextLoad, assertSummaryRetains,
  type OrchestrationPlan, type PlanBudget, type PlanStep,
  type PlanProblem, type PlanValidationContext, type ContextSummary,
} from '../src/orchestration/index.js';

const stepBudget = { tokens: 4000, durationMs: 60_000 };

const baseStep = (overrides: Partial<PlanStep> = {}): PlanStep => ({
  stepId: 'step.draft',
  roleId: 'role.writer',
  dependsOn: [],
  inputs: ['input.chart'],
  outputs: ['output.draft'],
  alternativeTools: ['tool.retrieval'],
  evidenceRefs: ['evidence.chart.v2'],
  doneWhen: { predicateIds: ['draft.complete'] },
  budget: { ...stepBudget },
  started: false,
  ...overrides,
});

const baseBudget = (): PlanBudget => ({
  maxSteps: 4, maxTokens: 20_000, maxDurationMs: 600_000, maxRetries: 2, maxConcurrency: 2,
});

const basePlan = (overrides: {
  steps?: PlanStep[];
  version?: number;
  parentVersion?: number;
  budget?: PlanBudget;
} = {}): OrchestrationPlan => ({
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan.visit-1',
  version: overrides.version ?? 1,
  parentVersion: overrides.parentVersion,
  scenarioId: 'scenario.visit-note',
  predicateRegistryRevision: 'predicates.v7',
  steps: overrides.steps ?? [
    baseStep(),
    baseStep({ stepId: 'step.review', roleId: 'role.reviewer', dependsOn: ['step.draft'], outputs: ['output.review'], doneWhen: { predicateIds: ['review.approved'] } }),
  ],
  budget: overrides.budget ?? baseBudget(),
});

const baseContext = (overrides: Partial<PlanValidationContext> = {}): PlanValidationContext => ({
  allowedRoles: ['role.writer', 'role.reviewer'],
  roleExists: () => true,
  predicateRegistered: (predicateId) => predicateId === 'draft.complete' || predicateId === 'review.approved',
  requiredPredicateIds: ['review.approved'],
  scenarioBudget: baseBudget(),
  ...overrides,
});

const problemCodes = (problems: readonly PlanProblem[]): string[] => problems.map((problem) => problem.code);

const orchestrationError = (error: unknown, code: string): boolean =>
  (error instanceof OrchestrationPlanError || error instanceof ContextBudgetError) && error.code === code;

test('a well-formed plan passes validation and every completion condition has a named adjudicator', () => {
  const plan = basePlan();
  assert.deepEqual(validatePlan(plan, baseContext()), []);
  const adjudicators = explainAdjudicators(plan, baseContext());
  assert.equal(adjudicators.length, 2);
  for (const adjudicator of adjudicators) {
    assert.equal(adjudicator.adjudicatedBy, adjudicator.predicateId);
  }
});

test('R07: an unregistered predicate is rejected before dispatch', () => {
  const plan = basePlan({ steps: [baseStep(), baseStep({ stepId: 'step.review', roleId: 'role.reviewer', dependsOn: ['step.draft'], doneWhen: { predicateIds: ['review.blessed'] } })] });
  const codes = problemCodes(validatePlan(plan, baseContext()));
  assert.ok(codes.includes('PLAN_PREDICATE_UNKNOWN'));
});

test('R07: removing the required review predicate is rejected', () => {
  const plan = basePlan({ steps: [baseStep({ stepId: 'step.review', roleId: 'role.reviewer', doneWhen: { predicateIds: ['draft.complete'] } })] });
  const codes = problemCodes(validatePlan(plan, baseContext()));
  assert.ok(codes.includes('PLAN_REQUIRED_PREDICATE_MISSING'));
  assert.equal(codes.includes('PLAN_PREDICATE_UNKNOWN'), false);
});

test('R07: replacing machine verification with model self-report is rejected', () => {
  const plan = basePlan({ steps: [
    baseStep(),
    baseStep({ stepId: 'step.review', roleId: 'role.reviewer', dependsOn: ['step.draft'], outputs: ['output.review', 'review.approved'], doneWhen: { predicateIds: ['review.approved'] } }),
  ] });
  const codes = problemCodes(validatePlan(plan, baseContext()));
  assert.ok(codes.includes('PLAN_SELF_CERTIFYING_CONDITION'));
  const offenders = explainAdjudicators(plan, baseContext()).filter((item) => item.stepId === 'step.review');
  assert.ok(offenders.some((item) => item.adjudicatedBy === undefined));
});

test('a role outside the allowed range is rejected', () => {
  const codes = problemCodes(validatePlan(basePlan(), baseContext({ allowedRoles: ['role.writer'] })));
  assert.ok(codes.includes('PLAN_ROLE_NOT_ALLOWED'));
});

test('a nonexistent role is rejected even when the range lists it', () => {
  const codes = problemCodes(validatePlan(basePlan(), baseContext({ roleExists: () => false })));
  assert.ok(codes.includes('PLAN_ROLE_NOT_ALLOWED'));
});

test('a plan budget beyond the scenario cap is rejected', () => {
  const codes = problemCodes(validatePlan(basePlan(), baseContext({ scenarioBudget: { ...baseBudget(), maxTokens: 10_000 } })));
  assert.ok(codes.includes('PLAN_BUDGET_EXCEEDED'));
});

test('a per-step budget beyond the plan budget is rejected', () => {
  const problems = validatePlan(basePlan({ steps: [baseStep({ budget: { tokens: 99_000, durationMs: 60_000 } })] }), baseContext());
  assert.ok(problems.some((problem) => problem.code === 'PLAN_BUDGET_EXCEEDED' && problem.detail.includes('step:step.draft.tokens')));
});

test('a dependency cycle is rejected', () => {
  const plan = basePlan({ steps: [
    baseStep({ stepId: 'step.a', dependsOn: ['step.b'] }),
    baseStep({ stepId: 'step.b', dependsOn: ['step.a'] }),
  ] });
  const codes = problemCodes(validatePlan(plan, baseContext()));
  assert.ok(codes.includes('PLAN_DEPENDENCY_CYCLE'));
  assert.equal(codes.includes('PLAN_UNKNOWN_DEPENDENCY'), false);
});

test('a dependency pointing at a missing step is rejected', () => {
  const codes = problemCodes(validatePlan(basePlan({ steps: [baseStep({ dependsOn: ['step.ghost'] })] }), baseContext()));
  assert.ok(codes.includes('PLAN_UNKNOWN_DEPENDENCY'));
});

test('parseOrchestrationPlan rejects unknown keys, bad versions and duplicate step ids', () => {
  assert.throws(() => parseOrchestrationPlan({ ...basePlan(), surprise: 1 }), (error) => orchestrationError(error, 'ORCHESTRATION_PLAN_INVALID'));
  assert.throws(() => parseOrchestrationPlan({ ...basePlan(), version: 0 }), (error) => orchestrationError(error, 'ORCHESTRATION_PLAN_INVALID'));
  assert.throws(() => parseOrchestrationPlan({ ...basePlan(), schema: 'dsh.orchestration-plan/2' }), (error) => orchestrationError(error, 'ORCHESTRATION_PLAN_INVALID'));
  assert.throws(() => parseOrchestrationPlan(basePlan({ steps: [baseStep(), baseStep()] })), (error) => orchestrationError(error, 'ORCHESTRATION_PLAN_INVALID'));
  const parsed = parseOrchestrationPlan(basePlan());
  assert.equal(parsed.version, 1);
});

test('a revision without the current version reference is rejected', () => {
  const current = parseOrchestrationPlan(basePlan());
  const proposal = parseOrchestrationPlan(basePlan({ steps: [baseStep({ alternativeTools: ['tool.retrieval.v2'] })] }));
  assert.throws(
    () => revisePlan(current, proposal, { triggerObservationRef: 'obs.9', changeReason: '工具升级', affectedStepIds: ['step.draft'] }),
    (error) => orchestrationError(error, 'PLAN_VERSION_CONFLICT'),
  );
});

test('a revision without trigger observation or change reason is rejected', () => {
  const current = parseOrchestrationPlan(basePlan());
  const proposal = parseOrchestrationPlan({ ...basePlan({ steps: [baseStep({ alternativeTools: ['tool.retrieval.v2'] })] }), parentVersion: 1 });
  assert.throws(
    () => revisePlan(current, proposal, { triggerObservationRef: '', changeReason: '工具升级', affectedStepIds: ['step.draft'] }),
    (error) => orchestrationError(error, 'PLAN_REVISION_REASON_MISSING'),
  );
  assert.throws(
    () => revisePlan(current, proposal, { triggerObservationRef: 'obs.9', changeReason: '', affectedStepIds: ['step.draft'] }),
    (error) => orchestrationError(error, 'PLAN_REVISION_REASON_MISSING'),
  );
});

test('touching a started step is rejected', () => {
  const current = parseOrchestrationPlan(basePlan({ steps: [
    baseStep({ started: true }),
    baseStep({ stepId: 'step.review', roleId: 'role.reviewer', dependsOn: ['step.draft'], outputs: ['output.review'], doneWhen: { predicateIds: ['review.approved'] } }),
  ] }));
  const proposal = parseOrchestrationPlan({ ...basePlan({ steps: [
    baseStep({ started: true, alternativeTools: ['tool.retrieval.v2'] }),
    baseStep({ stepId: 'step.review', roleId: 'role.reviewer', dependsOn: ['step.draft'], outputs: ['output.review'], doneWhen: { predicateIds: ['review.approved'] } }),
  ] }), parentVersion: 1 });
  assert.throws(
    () => revisePlan(current, proposal, { triggerObservationRef: 'obs.9', changeReason: '换工具', affectedStepIds: ['step.review'] }),
    (error) => orchestrationError(error, 'PLAN_STARTED_STEP_IMMUTABLE'),
  );
});

test('a valid revision bumps the version, points back at the parent and leaves the old plan untouched', () => {
  const current = parseOrchestrationPlan(basePlan());
  const before = JSON.stringify(current);
  const proposal = parseOrchestrationPlan({
    ...basePlan({ steps: [
      baseStep({ alternativeTools: ['tool.retrieval.v2'] }),
      baseStep({ stepId: 'step.review', roleId: 'role.reviewer', dependsOn: ['step.draft'], outputs: ['output.review'], doneWhen: { predicateIds: ['review.approved'] } }),
    ] }),
    parentVersion: 1,
  });
  const revised = revisePlan(current, proposal, {
    triggerObservationRef: 'obs.tool-failure.3', changeReason: '检索工具 v2 可用', affectedStepIds: ['step.draft'],
    context: baseContext(),
  });
  assert.equal(revised.version, 2);
  assert.equal(revised.parentVersion, 1);
  assert.equal(revised.triggerObservationRef, 'obs.tool-failure.3');
  assert.equal(revised.steps[0]?.alternativeTools[0], 'tool.retrieval.v2');
  assert.equal(revised.steps[0]?.started, false);
  assert.equal(JSON.stringify(current), before);
});

test('an invalid reissue is allowed once and hits the reissue limit at two', () => {
  assert.doesNotThrow(() => assertReissueAllowed(0));
  assert.doesNotThrow(() => assertReissueAllowed(1));
  assert.equal(MAX_PLAN_REISSUES, 2);
  assert.throws(() => assertReissueAllowed(2), (error) => orchestrationError(error, 'PLAN_REISSUE_LIMIT'));
});

test('oversized documents and oversized single lines are segmented under the segment strategy', () => {
  const budget = { roleId: 'role.writer', maxInputBytes: 1000, maxSingleLineBytes: 200, strategy: 'segment' as const, chunkBytes: 300 };
  const document = planContextLoad(budget, { totalBytes: 2500, maxLineBytes: 40 });
  assert.equal(document.mode, 'segment');
  assert.ok((document.segments?.length ?? 0) > 1);
  assert.ok((document.segments ?? []).every((segment) => segment.lengthBytes <= 200));
  assert.ok(document.reason?.includes('不读全文'));

  const singleLine = planContextLoad(budget, { totalBytes: 900, maxLineBytes: 5000 });
  assert.equal(singleLine.mode, 'segment');
  assert.ok((singleLine.segments?.length ?? 0) > 1);

  const small = planContextLoad(budget, { totalBytes: 400, maxLineBytes: 100 });
  assert.equal(small.mode, 'inline');
  assert.equal(small.segments, undefined);
});

test('the extract strategy switches to an extraction tool instead of reading everything', () => {
  const budget = { roleId: 'role.reviewer', maxInputBytes: 1000, maxSingleLineBytes: 200, strategy: 'extract' as const, chunkBytes: 300 };
  const plan = planContextLoad(budget, { totalBytes: 9000, maxLineBytes: 10 });
  assert.equal(plan.mode, 'extract');
  assert.equal(plan.segments, undefined);
  assert.ok(plan.reason?.includes('抽取'));

  const longLine = planContextLoad(budget, { totalBytes: 500, maxLineBytes: 4000 });
  assert.equal(longLine.mode, 'extract');
});

test('a compressed summary missing any mandatory item is rejected', () => {
  const summary: ContextSummary = {
    negativeConditions: ['否认过敏史'],
    counterExamples: ['反例：胸痛但心电图正常'],
    permissions: ['允许引用病历摘要'],
    unprovenActions: ['未证实：既往手术时间'],
    resumePoint: '续读病历第 12 节',
  };
  assert.doesNotThrow(() => assertSummaryRetains(summary));
  const keys = ['negativeConditions', 'counterExamples', 'permissions', 'unprovenActions', 'resumePoint'] as const;
  for (const key of keys) {
    const partial: Record<string, unknown> = { ...summary };
    delete partial[key];
    assert.throws(
      () => assertSummaryRetains(partial),
      (error) => orchestrationError(error, 'CONTEXT_SUMMARY_INCOMPLETE'),
      `缺失 ${key} 时必须拒绝`,
    );
  }
  assert.throws(
    () => assertSummaryRetains({ ...summary, permissions: [] }),
    (error) => orchestrationError(error, 'CONTEXT_SUMMARY_INCOMPLETE'),
  );
});
