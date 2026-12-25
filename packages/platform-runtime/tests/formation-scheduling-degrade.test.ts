/** EL-06 调度调度降级语义：开关 SCHEDULER_PROGRESS_V2 默认关时与现状等价；开启时 DEGRADED
 *  步骤不计满足（DEGRADED_NOT_SATISFIED），就绪与整合门禁都不把降级当满足。用真实队形内核构造，
 *  不依赖系统时间与存储。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { OrchestrationPlan, PlanStep } from '../src/orchestration/plan-schema.js';
import {
  canIntegrate,
  claimStep,
  createFormation,
  degradeStep,
  findStep,
  isSatisfied,
  markStep,
  readySteps,
  schedulerProgressV2Enabled,
  SCHEDULER_PROGRESS_V2_FLAG,
  type Formation,
  type FormationResult,
} from '../src/formation/index.js';

const expectOk = (result: FormationResult): Formation => {
  assert.equal(result.ok, true, `期望成功，实际 ${JSON.stringify(result)}`);
  return result.formation;
};

const stepOf = (stepId: string, roleId: string, dependsOn: string[]): PlanStep => ({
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
  planId: 'plan.el06',
  version: 1,
  scenarioId: 'scenario.el06',
  predicateRegistryRevision: 'pred.el06',
  steps: [
    stepOf('draft', 'lead', []),
    stepOf('feed-a', 'contrib-a', ['draft']),
    stepOf('feed-b', 'contrib-b', ['draft']),
    stepOf('integrate', 'lead', ['feed-a', 'feed-b']),
    stepOf('review', 'reviewer', ['integrate']),
  ],
  budget: { maxSteps: 16, maxTokens: 100000, maxDurationMs: 600000, maxRetries: 1, maxConcurrency: 4 },
});

const baseFormation = (): Formation => createFormation(plan(), {
  scenarioId: 'scenario.el06',
  degradable: { 'feed-a': 'lead', 'feed-b': 'lead' },
  maxConcurrency: 4,
});

/** 主笔完成、feed-a 重试耗尽后获准降级为 DEGRADED、feed-b 正常供稿。 */
const formationWithDegradedContribution = (): Formation => {
  let f = baseFormation();
  f = expectOk(claimStep(f, { stepId: 'draft', runId: 'run-draft-1' }));
  f = expectOk(markStep(f, { stepId: 'draft', runId: 'run-draft-1', outcome: 'DONE', outputRevision: 'rev-draft-1' }));
  f = expectOk(claimStep(f, { stepId: 'feed-a', runId: 'run-a-1' }));
  f = expectOk(markStep(f, { stepId: 'feed-a', runId: 'run-a-1', outcome: 'FAILED' }));
  f = expectOk(claimStep(f, { stepId: 'feed-a', runId: 'run-a-2' }));
  f = expectOk(markStep(f, { stepId: 'feed-a', runId: 'run-a-2', outcome: 'FAILED' }));
  f = expectOk(degradeStep(f, { stepId: 'feed-a', approved: true }));
  f = expectOk(claimStep(f, { stepId: 'feed-b', runId: 'run-b-1' }));
  f = expectOk(markStep(f, {
    stepId: 'feed-b',
    runId: 'run-b-1',
    outcome: 'DONE',
    outputRevision: 'rev-feed-b-1',
    inputRevision: 'rev-draft-1',
  }));
  return f;
};

/** 全部供稿正常完成（无 DEGRADED）。 */
const formationAllDone = (): Formation => {
  let f = baseFormation();
  f = expectOk(claimStep(f, { stepId: 'draft', runId: 'run-draft-1' }));
  f = expectOk(markStep(f, { stepId: 'draft', runId: 'run-draft-1', outcome: 'DONE', outputRevision: 'rev-draft-1' }));
  for (const stepId of ['feed-a', 'feed-b']) {
    f = expectOk(claimStep(f, { stepId, runId: `run-${stepId}-1` }));
    f = expectOk(markStep(f, {
      stepId,
      runId: `run-${stepId}-1`,
      outcome: 'DONE',
      outputRevision: `rev-${stepId}-1`,
      inputRevision: 'rev-draft-1',
    }));
  }
  return f;
};

const LIMITS = { runningCount: 0, maxConcurrency: 4 } as const;

test('开关 SCHEDULER_PROGRESS_V2 默认关，仅显式真值视为打开', () => {
  assert.equal(SCHEDULER_PROGRESS_V2_FLAG, 'SCHEDULER_PROGRESS_V2');
  assert.equal(schedulerProgressV2Enabled({}), false);
  assert.equal(schedulerProgressV2Enabled({ SCHEDULER_PROGRESS_V2: '' }), false);
  assert.equal(schedulerProgressV2Enabled({ SCHEDULER_PROGRESS_V2: '0' }), false);
  assert.equal(schedulerProgressV2Enabled({ SCHEDULER_PROGRESS_V2: 'false' }), false);
  assert.equal(schedulerProgressV2Enabled({ SCHEDULER_PROGRESS_V2: 'off' }), false);
  assert.equal(schedulerProgressV2Enabled({ SCHEDULER_PROGRESS_V2: 'no' }), false);
  assert.equal(schedulerProgressV2Enabled({ SCHEDULER_PROGRESS_V2: '1' }), true);
  assert.equal(schedulerProgressV2Enabled({ SCHEDULER_PROGRESS_V2: 'TRUE' }), true);
  assert.equal(schedulerProgressV2Enabled({ SCHEDULER_PROGRESS_V2: 'on' }), true);
});

test('开关关闭等价现状：DEGRADED 仍满足依赖、放行整合', () => {
  const f = formationWithDegradedContribution();
  const degraded = findStep(f, 'feed-a');
  assert.equal(degraded?.state, 'DEGRADED');
  // 新口径 isSatisfied 对 DEGRADED 恒不满足；开关关闭时调度走旧口径，与现状一致。
  assert.deepEqual(isSatisfied(degraded!), {
    ok: false,
    satisfied: false,
    code: 'DEGRADED_NOT_SATISFIED',
    reason: 'DEGRADED_NOT_SATISFIED',
  });

  assert.deepEqual(
    readySteps(f, LIMITS, { progressV2: false }).map((step) => step.stepId),
    ['integrate'],
  );
  assert.deepEqual(canIntegrate(f, 'integrate', { progressV2: false }), { ok: true });
  // 缺省环境变量关闭时同样保持现状。
  assert.deepEqual(
    readySteps(f, LIMITS, { env: {} }).map((step) => step.stepId),
    ['integrate'],
  );
  assert.deepEqual(canIntegrate(f, 'integrate', { env: {} }), { ok: true });
});

test('开关开启：DEGRADED 不计满足并给出 DEGRADED_NOT_SATISFIED，依赖阻塞就绪与整合', () => {
  const f = formationWithDegradedContribution();
  const degraded = findStep(f, 'feed-a');
  assert.equal(degraded?.state, 'DEGRADED');

  assert.deepEqual(isSatisfied(degraded!), {
    ok: false,
    satisfied: false,
    code: 'DEGRADED_NOT_SATISFIED',
    reason: 'DEGRADED_NOT_SATISFIED',
  });
  assert.deepEqual(isSatisfied(findStep(f, 'feed-b')!), { ok: true, satisfied: true });

  // DEGRADED 依赖不再满足：整合步骤不就绪；整合门禁同样拒绝。
  assert.deepEqual(readySteps(f, LIMITS, { progressV2: true }), []);
  assert.deepEqual(canIntegrate(f, 'integrate', { progressV2: true }), {
    ok: false,
    code: 'DEGRADED_NOT_SATISFIED',
  });
  // 环境变量打开与显式开关等价。
  assert.deepEqual(readySteps(f, LIMITS, { env: { SCHEDULER_PROGRESS_V2: '1' } }), []);
  assert.deepEqual(canIntegrate(f, 'integrate', { env: { SCHEDULER_PROGRESS_V2: 'true' } }), {
    ok: false,
    code: 'DEGRADED_NOT_SATISFIED',
  });
});

test('开关开启但全部供稿 DONE：满足与整合门禁照常放行', () => {
  const f = formationAllDone();
  assert.deepEqual(isSatisfied(findStep(f, 'feed-a')!), { ok: true, satisfied: true });
  assert.deepEqual(
    readySteps(f, LIMITS, { progressV2: true }).map((step) => step.stepId),
    ['integrate'],
  );
  assert.deepEqual(canIntegrate(f, 'integrate', { progressV2: true }), { ok: true });
  const changed = expectOk(claimStep(f, { stepId: 'integrate', runId: 'run-integrate-1' }));
  assert.equal(findStep(changed, 'integrate')?.state, 'RUNNING');
});
