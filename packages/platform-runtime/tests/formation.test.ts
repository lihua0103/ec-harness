import test from 'node:test';
import assert from 'node:assert/strict';
import type { OrchestrationPlan, PlanStep } from '../src/orchestration/plan-schema.js';
import {
  Formation, FormationCheck, FormationResult, FormationStep,
  createFormation, claimStep, markStep, resolveUnknownStep, readySteps, canIntegrate,
  degradeStep, assertFinalizable, cancelFormation, findStep,
} from '../src/formation/index.js';
import { FormationError } from '../src/formation/formation-state.js';

const expectOk = (result: FormationResult): Formation => {
  assert.equal(result.ok, true, `期望成功，实际 ${JSON.stringify(result)}`);
  return result.formation;
};

const expectCode = (result: FormationResult | FormationCheck, expected: string): void => {
  assert.equal(result.ok, false, `期望 ${expected}，实际成功 ${JSON.stringify(result)}`);
  assert.equal(result.code, expected);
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
  version: 3,
  scenarioId: 'scenario-daily-report',
  predicateRegistryRevision: 'pred-1',
  steps: [
    step('draft', 'lead-writer', []),
    step('feed-a', 'contrib-a', ['draft']),
    step('feed-b', 'contrib-b', ['draft']),
    step('feed-c', 'contrib-c', ['draft']),
    step('feed-d', 'contrib-d', ['draft']),
    step('integrate', 'lead-writer', ['feed-a', 'feed-b', 'feed-c', 'feed-d']),
    step('review', 'reviewer', ['integrate']),
  ],
  budget: { maxSteps: 16, maxTokens: 100000, maxDurationMs: 600000, maxRetries: 1, maxConcurrency: 4 },
});

const formation = (maxConcurrency = 4): Formation => createFormation(plan(), {
  scenarioId: 'scenario-daily-report',
  degradable: {
    'feed-a': 'lead-writer',
    'feed-b': 'lead-writer',
    'feed-c': 'lead-writer',
    'feed-d': 'lead-writer',
  },
  maxConcurrency,
});

test('createFormation 拒绝零步骤计划：空队形构造期 fail-closed', () => {
  const emptyPlan: OrchestrationPlan = { ...plan(), steps: [] };
  assert.throws(
    () => createFormation(emptyPlan, { scenarioId: 'scenario-daily-report', degradable: {}, maxConcurrency: 4 }),
    (error: unknown) => error instanceof FormationError && error.code === 'FORMATION_PLAN_INVALID',
  );
});

const FEED_REVISION = 'rev-feed-1';

const formationAfterDraft = (): Formation => {
  let current = formation();
  current = expectOk(claimStep(current, { stepId: 'draft', runId: 'run-draft-1' }));
  current = expectOk(markStep(current, { stepId: 'draft', runId: 'run-draft-1', outcome: 'DONE', outputRevision: 'rev-draft-1' }));
  return current;
};
const FEEDS: readonly (readonly [string, string])[] = [
  ['feed-a', FEED_REVISION], ['feed-b', FEED_REVISION], ['feed-c', FEED_REVISION], ['feed-d', FEED_REVISION],
];
const CANDIDATE = 'rev-candidate-1';

const formationAfterFeeds = (revisions: Record<string, string>, inputRevisions?: Record<string, string>): Formation => {
  let current = formation();
  current = expectOk(claimStep(current, { stepId: 'draft', runId: 'run-draft-1' }));
  current = expectOk(markStep(current, { stepId: 'draft', runId: 'run-draft-1', outcome: 'DONE', outputRevision: 'rev-draft-1' }));
  for (const [stepId, revision] of Object.entries(revisions)) {
    current = expectOk(claimStep(current, { stepId, runId: `run-${stepId}` }));
    current = expectOk(markStep(current, {
      stepId,
      runId: `run-${stepId}`,
      outcome: 'DONE',
      outputRevision: revision,
      inputRevision: inputRevisions?.[stepId] ?? 'rev-draft-1',
    }));
  }
  return current;
};

const formationAfterFeedsAll = (): Formation =>
  formationAfterFeeds({ 'feed-a': FEED_REVISION, 'feed-b': FEED_REVISION, 'feed-c': FEED_REVISION, 'feed-d': FEED_REVISION });

const completedFormation = (reviewRevision: string): Formation => {
  let current = formationAfterFeedsAll();
  current = expectOk(claimStep(current, { stepId: 'integrate', runId: 'run-integrate-1' }));
  current = expectOk(markStep(current, { stepId: 'integrate', runId: 'run-integrate-1', outcome: 'DONE', outputRevision: CANDIDATE }));
  current = expectOk(claimStep(current, { stepId: 'review', runId: 'run-review-1' }));
  current = expectOk(markStep(current, { stepId: 'review', runId: 'run-review-1', outcome: 'DONE', outputRevision: reviewRevision }));
  return current;
};

const finalizeEvidence = (reviewRevision: string, sourceListComplete: boolean) => ({
  candidateRevision: CANDIDATE,
  reviewOutputRevision: reviewRevision,
  sourceListComplete,
});

const feedId = (n: number): string => `feed-${['a', 'b', 'c', 'd'][n]}`;

test('主笔完成后四个供稿步骤可同时 RUNNING；上限为 2 时只放行两个', () => {
  let f = formation(4);
  f = expectOk(claimStep(f, { stepId: 'draft', runId: 'run-draft-1' }));
  f = expectOk(markStep(f, { stepId: 'draft', runId: 'run-draft-1', outcome: 'DONE', outputRevision: 'rev-draft-1' }));
  const all = readySteps(f, { runningCount: 0, maxConcurrency: 4 });
  assert.deepEqual(all.map((s) => s.stepId), ['feed-a', 'feed-b', 'feed-c', 'feed-d']);
  const limited = readySteps(f, { runningCount: 0, maxConcurrency: 2 });
  assert.deepEqual(limited.map((s) => s.stepId), ['feed-a', 'feed-b']);
  const limitedByRunning = readySteps(f, { runningCount: 3, maxConcurrency: 4 });
  assert.deepEqual(limitedByRunning.map((s) => s.stepId), ['feed-a']);
  for (let i = 0; i < 4; i += 1) {
    f = expectOk(claimStep(f, { stepId: feedId(i), runId: `run-${feedId(i)}` }));
  }
  assert.equal(f.steps.filter((s) => s.state === 'RUNNING').length, 4);
});

test('同一步骤并发认领只准一个：第二次认领 STEP_SLOT_OCCUPIED', () => {
  let f = formationAfterDraft();
  f = expectOk(claimStep(f, { stepId: 'feed-a', runId: 'run-a1' }));
  expectCode(claimStep(f, { stepId: 'feed-a', runId: 'run-a2' }), 'STEP_SLOT_OCCUPIED');
  assert.equal(findStep(f, 'feed-a')?.activeRunId, 'run-a1');
  assert.equal(findStep(f, 'feed-a')?.attempts, 1);
});

test('UNKNOWN 占用槽位：期间再认领被拒，可由同一认领按证据处置收口', () => {
  let f = formationAfterDraft();
  f = expectOk(claimStep(f, { stepId: 'feed-a', runId: 'run-a1' }));
  f = expectOk(markStep(f, { stepId: 'feed-a', runId: 'run-a1', outcome: 'UNKNOWN' }));
  assert.equal(findStep(f, 'feed-a')?.state, 'UNKNOWN');
  expectCode(claimStep(f, { stepId: 'feed-a', runId: 'run-a2' }), 'STEP_SLOT_OCCUPIED');
  expectCode(
    markStep(f, { stepId: 'feed-a', runId: 'run-a1', outcome: 'DONE', outputRevision: 'rev-a1' }),
    'STEP_NOT_RUNNING',
  );
  assert.equal(findStep(f, 'feed-a')?.state, 'UNKNOWN');
  f = expectOk(resolveUnknownStep(f, {
    stepId: 'feed-a',
    runId: 'run-a1',
    disposition: 'DONE',
    evidenceRef: 'ev-a-unknown',
    outputRevision: 'rev-a1',
  }));
  assert.equal(findStep(f, 'feed-a')?.state, 'DONE');
  assert.equal(findStep(f, 'feed-a')?.outputRevision, 'rev-a1');
  assert.equal(f.resolutions.some((item) => item.stepId === 'feed-a' && item.evidenceRef === 'ev-a-unknown'), true);
});

test('过期 worker 晚到提交：STALE_ATTEMPT_SUBMISSION 且状态不变', () => {
  let f = formation();
  expectCode(markStep(f, { stepId: 'draft', runId: 'run-ghost', outcome: 'DONE' }), 'STALE_ATTEMPT_SUBMISSION');
  f = expectOk(claimStep(f, { stepId: 'draft', runId: 'run-d1' }));
  f = expectOk(markStep(f, { stepId: 'draft', runId: 'run-d1', outcome: 'FAILED' }));
  f = expectOk(claimStep(f, { stepId: 'draft', runId: 'run-d2' }));
  const before = f;
  expectCode(markStep(f, { stepId: 'draft', runId: 'run-d1', outcome: 'DONE', outputRevision: 'rev-late' }), 'STALE_ATTEMPT_SUBMISSION');
  assert.equal(findStep(f, 'draft')?.state, 'RUNNING');
  assert.equal(findStep(f, 'draft')?.activeRunId, 'run-d2');
  assert.equal(findStep(f, 'draft')?.outputRevision, undefined);
  assert.deepEqual(f, before);
});

test('失败重试一次：首次 FAILED 后可再认领，第二次 FAILED 后 STEP_ATTEMPT_EXHAUSTED', () => {
  let f = formationAfterDraft();
  f = expectOk(claimStep(f, { stepId: 'feed-a', runId: 'run-a1' }));
  f = expectOk(markStep(f, { stepId: 'feed-a', runId: 'run-a1', outcome: 'FAILED' }));
  assert.equal(findStep(f, 'feed-a')?.state, 'FAILED');
  assert.equal(findStep(f, 'feed-a')?.attempts, 1);
  f = expectOk(claimStep(f, { stepId: 'feed-a', runId: 'run-a2' }));
  f = expectOk(markStep(f, { stepId: 'feed-a', runId: 'run-a2', outcome: 'FAILED' }));
  expectCode(claimStep(f, { stepId: 'feed-a', runId: 'run-a3' }), 'STEP_ATTEMPT_EXHAUSTED');
});

test('整合等待：缺一份 INTEGRATION_INPUTS_PENDING，依据旧草稿修订 INTEGRATION_REVISION_MISMATCH，齐备可整合', () => {
  const missing = formationAfterFeeds({ 'feed-a': FEED_REVISION, 'feed-b': FEED_REVISION, 'feed-c': FEED_REVISION });
  expectCode(canIntegrate(missing, 'integrate'), 'INTEGRATION_INPUTS_PENDING');
  const mismatched = formationAfterFeeds(
    { 'feed-a': FEED_REVISION, 'feed-b': FEED_REVISION, 'feed-c': FEED_REVISION, 'feed-d': FEED_REVISION },
    { 'feed-d': 'rev-draft-0' },
  );
  expectCode(canIntegrate(mismatched, 'integrate'), 'INTEGRATION_REVISION_MISMATCH');
  const ready = formationAfterFeedsAll();
  assert.deepEqual(canIntegrate(ready, 'integrate'), { ok: true });
  let f = expectOk(claimStep(ready, { stepId: 'integrate', runId: 'run-integrate-1' }));
  assert.equal(findStep(f, 'integrate')?.state, 'RUNNING');
});

test('主笔输出修订前进后：依据旧草稿修订的供稿仍 INTEGRATION_REVISION_MISMATCH', () => {
  let f = formation();
  f = expectOk(claimStep(f, { stepId: 'draft', runId: 'run-draft-1' }));
  f = expectOk(markStep(f, { stepId: 'draft', runId: 'run-draft-1', outcome: 'DONE', outputRevision: 'rev-draft-2' }));
  for (const id of ['feed-a', 'feed-b', 'feed-c', 'feed-d']) {
    f = expectOk(claimStep(f, { stepId: id, runId: `run-${id}` }));
    f = expectOk(markStep(f, {
      stepId: id,
      runId: `run-${id}`,
      outcome: 'DONE',
      outputRevision: FEED_REVISION,
      inputRevision: 'rev-draft-1',
    }));
  }
  expectCode(canIntegrate(f, 'integrate'), 'INTEGRATION_REVISION_MISMATCH');
});

test('降级：主笔与复核不可降级；供稿未获准拒绝；获准后 DEGRADED 带缺岗标注，整合依赖视为满足', () => {
  let f = formation();
  expectCode(degradeStep(f, { stepId: 'draft', approved: true }), 'STEP_NOT_DEGRADABLE');
  expectCode(degradeStep(f, { stepId: 'review', approved: true }), 'STEP_NOT_DEGRADABLE');
  expectCode(degradeStep(f, { stepId: 'integrate', approved: true }), 'STEP_NOT_DEGRADABLE');
  expectCode(degradeStep(f, { stepId: 'feed-a', approved: true }), 'DEGRADATION_NOT_PENDING');
  f = expectOk(claimStep(f, { stepId: 'draft', runId: 'run-draft-1' }));
  f = expectOk(markStep(f, { stepId: 'draft', runId: 'run-draft-1', outcome: 'DONE', outputRevision: 'rev-draft-1' }));
  f = expectOk(claimStep(f, { stepId: 'feed-a', runId: 'run-a1' }));
  f = expectOk(markStep(f, { stepId: 'feed-a', runId: 'run-a1', outcome: 'FAILED' }));
  f = expectOk(claimStep(f, { stepId: 'feed-a', runId: 'run-a2' }));
  f = expectOk(markStep(f, { stepId: 'feed-a', runId: 'run-a2', outcome: 'FAILED' }));
  expectCode(degradeStep(f, { stepId: 'feed-a', approved: false }), 'DEGRADATION_NOT_APPROVED');
  f = expectOk(degradeStep(f, { stepId: 'feed-a', approved: true }));
  const feedA: FormationStep | undefined = findStep(f, 'feed-a');
  assert.equal(feedA?.state, 'DEGRADED');
  assert.equal(feedA?.degradedTo, 'lead-writer');
  assert.equal(f.degradations.length, 1);
  assert.equal(f.degradations[0]?.fromRoleId, 'contrib-a');
  assert.equal(f.degradations[0]?.degradedTo, 'lead-writer');
  assert.equal(f.degradations[0]?.vacancyNoted, true);
  let g = f;
  for (const id of ['feed-b', 'feed-c', 'feed-d']) {
    g = expectOk(claimStep(g, { stepId: id, runId: `run-${id}` }));
    g = expectOk(markStep(g, {
      stepId: id,
      runId: `run-${id}`,
      outcome: 'DONE',
      outputRevision: FEED_REVISION,
      inputRevision: 'rev-draft-1',
    }));
  }
  assert.deepEqual(canIntegrate(g, 'integrate'), { ok: true });
  g = expectOk(claimStep(g, { stepId: 'integrate', runId: 'run-integrate-1' }));
  assert.equal(findStep(g, 'integrate')?.state, 'RUNNING');
});

test('收尾：齐备可收尾；复核修订落后 REVIEW_STALE；复核 FAILED 或来源不全不可放行', () => {
  const done = completedFormation(CANDIDATE);
  assert.deepEqual(assertFinalizable(done, finalizeEvidence(CANDIDATE, true)), { ok: true });
  expectCode(assertFinalizable(done, finalizeEvidence('rev-candidate-0', true)), 'REVIEW_STALE');
  expectCode(assertFinalizable(done, finalizeEvidence(CANDIDATE, false)), 'SOURCE_LIST_INCOMPLETE');
  expectCode(assertFinalizable(formation(), finalizeEvidence(CANDIDATE, true)), 'STEPS_NOT_TERMINAL');
  let failedReview = formationAfterFeedsAll();
  failedReview = expectOk(claimStep(failedReview, { stepId: 'integrate', runId: 'run-integrate-1' }));
  failedReview = expectOk(markStep(failedReview, { stepId: 'integrate', runId: 'run-integrate-1', outcome: 'DONE', outputRevision: CANDIDATE }));
  failedReview = expectOk(claimStep(failedReview, { stepId: 'review', runId: 'run-review-1' }));
  failedReview = expectOk(markStep(failedReview, { stepId: 'review', runId: 'run-review-1', outcome: 'FAILED' }));
  expectCode(assertFinalizable(failedReview, finalizeEvidence(CANDIDATE, true)), 'REVIEW_FAILED_NOT_RELEASABLE');
});

test('单步骤队形：无复核步骤跳过复核门，终态与来源门禁照查', () => {
  const soloPlan = (): OrchestrationPlan => ({
    schema: 'dsh.orchestration-plan/1',
    planId: 'plan-solo',
    version: 3,
    scenarioId: 'scenario-daily-report',
    predicateRegistryRevision: 'pred-1',
    steps: [step('solo', 'lead-writer', [])],
    budget: { maxSteps: 16, maxTokens: 100000, maxDurationMs: 600000, maxRetries: 1, maxConcurrency: 4 },
  });
  let f = createFormation(soloPlan(), { scenarioId: 'scenario-daily-report', degradable: {}, maxConcurrency: 4 });
  assert.equal(findStep(f, 'solo')?.kind, 'lead');
  expectCode(
    assertFinalizable(f, { candidateRevision: 'rev-solo-1', sourceListComplete: true }),
    'STEPS_NOT_TERMINAL',
  );
  f = expectOk(claimStep(f, { stepId: 'solo', runId: 'run-solo-1' }));
  f = expectOk(markStep(f, { stepId: 'solo', runId: 'run-solo-1', outcome: 'DONE', outputRevision: 'rev-solo-1' }));
  assert.deepEqual(assertFinalizable(f, { candidateRevision: 'rev-solo-1', sourceListComplete: true }), { ok: true });
  expectCode(
    assertFinalizable(f, { candidateRevision: 'rev-solo-1', sourceListComplete: false }),
    'SOURCE_LIST_INCOMPLETE',
  );
});

test('UNKNOWN 处置：FAILED 后可按重试规则再次认领，resolutions 留记录', () => {
  let f = formationAfterDraft();
  f = expectOk(claimStep(f, { stepId: 'feed-a', runId: 'run-a1' }));
  f = expectOk(markStep(f, { stepId: 'feed-a', runId: 'run-a1', outcome: 'UNKNOWN' }));
  f = expectOk(resolveUnknownStep(f, { stepId: 'feed-a', runId: 'run-a1', disposition: 'FAILED', evidenceRef: 'ev-a-unknown' }));
  assert.equal(findStep(f, 'feed-a')?.state, 'FAILED');
  assert.equal(findStep(f, 'feed-a')?.activeRunId, undefined);
  f = expectOk(claimStep(f, { stepId: 'feed-a', runId: 'run-a2' }));
  assert.equal(findStep(f, 'feed-a')?.state, 'RUNNING');
  assert.equal(f.resolutions.length, 1);
  assert.equal(f.resolutions[0]?.stepId, 'feed-a');
  assert.equal(f.resolutions[0]?.disposition, 'FAILED');
  assert.equal(f.resolutions[0]?.evidenceRef, 'ev-a-unknown');
});

test('UNKNOWN 处置为 DONE：记输出修订并清空租约，其余供稿完成后依赖步骤就绪', () => {
  let f = formationAfterDraft();
  f = expectOk(claimStep(f, { stepId: 'feed-a', runId: 'run-a1' }));
  f = expectOk(markStep(f, { stepId: 'feed-a', runId: 'run-a1', outcome: 'UNKNOWN' }));
  f = expectOk(resolveUnknownStep(f, {
    stepId: 'feed-a',
    runId: 'run-a1',
    disposition: 'DONE',
    evidenceRef: 'ev-a-done',
    outputRevision: 'rev-a-done',
  }));
  const feedA = findStep(f, 'feed-a');
  assert.equal(feedA?.state, 'DONE');
  assert.equal(feedA?.outputRevision, 'rev-a-done');
  assert.equal(feedA?.activeRunId, undefined);
  for (const id of ['feed-b', 'feed-c', 'feed-d']) {
    f = expectOk(claimStep(f, { stepId: id, runId: `run-${id}` }));
    f = expectOk(markStep(f, {
      stepId: id,
      runId: `run-${id}`,
      outcome: 'DONE',
      outputRevision: FEED_REVISION,
      inputRevision: 'rev-draft-1',
    }));
  }
  const ready = readySteps(f, { runningCount: 0, maxConcurrency: 4 });
  assert.deepEqual(ready.map((s) => s.stepId), ['integrate']);
});

test('UNKNOWN 处置拒绝：runId 不符、证据引用为空、对非 UNKNOWN 步骤调用各自被拒', () => {
  let f = formationAfterDraft();
  f = expectOk(claimStep(f, { stepId: 'feed-a', runId: 'run-a1' }));
  f = expectOk(markStep(f, { stepId: 'feed-a', runId: 'run-a1', outcome: 'UNKNOWN' }));
  expectCode(resolveUnknownStep(f, { stepId: 'feed-a', runId: 'run-ghost', disposition: 'FAILED', evidenceRef: 'ev-1' }), 'STALE_ATTEMPT_SUBMISSION');
  expectCode(resolveUnknownStep(f, { stepId: 'feed-a', runId: 'run-a1', disposition: 'FAILED', evidenceRef: '' }), 'RESOLUTION_EVIDENCE_REQUIRED');
  let g = formationAfterDraft();
  g = expectOk(claimStep(g, { stepId: 'feed-a', runId: 'run-a1' }));
  expectCode(resolveUnknownStep(g, { stepId: 'feed-a', runId: 'run-a1', disposition: 'DONE', evidenceRef: 'ev-2' }), 'STEP_NOT_UNKNOWN');
  assert.equal(f.resolutions.length, 0);
});

test('供稿全部获准降级：整合放行，缺岗标注可从 degradations 读取', () => {
  let f = formation();
  f = expectOk(claimStep(f, { stepId: 'draft', runId: 'run-draft-1' }));
  f = expectOk(markStep(f, { stepId: 'draft', runId: 'run-draft-1', outcome: 'DONE', outputRevision: 'rev-draft-1' }));
  for (const id of ['feed-a', 'feed-b', 'feed-c', 'feed-d']) {
    f = expectOk(claimStep(f, { stepId: id, runId: `run-${id}-1` }));
    f = expectOk(markStep(f, { stepId: id, runId: `run-${id}-1`, outcome: 'FAILED' }));
    f = expectOk(claimStep(f, { stepId: id, runId: `run-${id}-2` }));
    f = expectOk(markStep(f, { stepId: id, runId: `run-${id}-2`, outcome: 'FAILED' }));
    f = expectOk(degradeStep(f, { stepId: id, approved: true }));
  }
  assert.equal(f.steps.filter((s) => s.state === 'DEGRADED').length, 4);
  assert.equal(f.degradations.length, 4);
  assert.equal(f.degradations.every((record) => record.vacancyNoted), true);
  assert.deepEqual(canIntegrate(f, 'integrate'), { ok: true });
  const g = expectOk(claimStep(f, { stepId: 'integrate', runId: 'run-integrate-1' }));
  assert.equal(findStep(g, 'integrate')?.state, 'RUNNING');
});

test('级联取消：PENDING 变 SKIPPED，RUNNING 保留并标记取消已请求，取消后不再派发', () => {
  let f = formation();
  f = expectOk(claimStep(f, { stepId: 'draft', runId: 'run-draft-1' }));
  f = expectOk(cancelFormation(f));
  assert.equal(f.cancelRequested, true);
  assert.equal(findStep(f, 'draft')?.state, 'RUNNING');
  assert.equal(findStep(f, 'feed-a')?.state, 'SKIPPED');
  assert.equal(findStep(f, 'review')?.state, 'SKIPPED');
  expectCode(claimStep(f, { stepId: 'feed-a', runId: 'run-a1' }), 'STEP_NOT_READY');
  f = expectOk(markStep(f, { stepId: 'draft', runId: 'run-draft-1', outcome: 'CANCELLED' }));
  assert.equal(findStep(f, 'draft')?.state, 'CANCELLED');
});

test('入参队形不可变：冻结对象上调用各函数不抛错，原对象保持不变', () => {
  const f = formation();
  const snapshot = JSON.stringify(f);
  const claimed = expectOk(claimStep(f, { stepId: 'draft', runId: 'run-draft-1' }));
  assert.equal(findStep(f, 'draft')?.state, 'PENDING');
  assert.equal(findStep(claimed, 'draft')?.state, 'RUNNING');
  expectCode(markStep(f, { stepId: 'draft', runId: 'run-draft-1', outcome: 'DONE' }), 'STALE_ATTEMPT_SUBMISSION');
  const cancelled = expectOk(cancelFormation(f));
  assert.equal(findStep(f, 'feed-a')?.state, 'PENDING');
  assert.equal(findStep(cancelled, 'feed-a')?.state, 'SKIPPED');
  assert.deepEqual(canIntegrate(f, 'integrate'), { ok: false, code: 'INTEGRATION_INPUTS_PENDING' });
  expectCode(degradeStep(f, { stepId: 'draft', approved: true }), 'STEP_NOT_DEGRADABLE');
  assert.equal(JSON.stringify(f), snapshot);
});
