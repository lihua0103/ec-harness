/** EL-06 调度进展/心跳分离与租约接管测试：心跳不推进进展；进展需可验证变化；租约过期后被
 *  新 worker 接管一次且旧 epoch 迟到写入被拒；重启恢复按幂等键不重复；有界重试超限进死信。
 *  另含 SCHEDULER_PROGRESS_V2 开启时执行器把无贡献/耗尽失败/超时供稿落 DEGRADED 且不计满足的回归。
 *  全部使用合成标识与可注入时钟，不落真库。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { FormationScenarioInput, OrchestrationPlan, PlanStep } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../src/registry.js';
import {
  ProgressLeaseStore,
  recordHeartbeat,
  recordProgress,
  type ProgressLeaseStoreOptions,
} from '../src/scheduling/progress-lease.js';
import type {
  FormationHandoffRecord, FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../src/formation-store.js';
import type {
  FormationAttemptOutcome, FormationStepAttemptRecord,
} from '../src/formation-attempt-store.js';
import {
  launchReadySteps,
  onStepRunTerminal,
  startFormation,
  type FormationExecutorPorts,
  type StepRunRequest,
  type StepRunResult,
} from '../src/formation-executor/formation-executor.js';

const isPlatformError = (code: string) => (error: unknown): boolean =>
  error instanceof PlatformError && error.code === code;

const T0 = Date.parse('2026-12-22T00:00:00.000Z');

const createClockStore = (options: Omit<ProgressLeaseStoreOptions, 'now'> = {}) => {
  let now = T0;
  const store = new ProgressLeaseStore({
    now: () => now,
    leaseTtlMs: 1_000,
    ...options,
  });
  return {
    store,
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
};

const claim = (store: ProgressLeaseStore, jobId: string, owner: string, ttlMs = 1_000) =>
  store.claimLease(jobId, { owner, ttlMs });

test('心跳只表示存活：recordHeartbeat 不推进 progressSeq/progressDigest，也不改步骤状态', () => {
  const clock = createClockStore();
  const { store } = clock;
  store.registerJob('job-heartbeat', { stepId: 'step-1' });
  const grant = claim(store, 'job-heartbeat', 'worker-1');
  const first = recordProgress(store, 'job-heartbeat', {
    leaseEpoch: grant.leaseEpoch,
    owner: 'worker-1',
    artifactDigest: 'artifact-a1',
    contributionCount: 1,
  });
  assert.equal(first.advanced, true);
  assert.equal(first.progressSeq, 1);
  assert.match(first.progressDigest ?? '', /^[a-f0-9]{64}$/);

  clock.advance(100);
  const hb = recordHeartbeat(store, 'job-heartbeat', {
    leaseEpoch: grant.leaseEpoch,
    owner: 'worker-1',
  });
  assert.equal(hb.heartbeatAt, new Date(T0 + 100).toISOString());
  assert.equal(hb.progressSeq, 1);
  assert.equal(hb.progressDigest, first.progressDigest);
  assert.equal(hb.artifactDigest, 'artifact-a1');
  assert.equal(hb.contributionCount, 1);
  assert.equal(hb.state, 'QUEUED');
  assert.equal(hb.leaseEpoch, grant.leaseEpoch);
  assert.equal(hb.leaseExpiresAt, new Date(T0 + 100 + 1_000).toISOString());

  // 连续心跳仍不推进进展。
  clock.advance(100);
  const again = store.recordHeartbeat('job-heartbeat', { leaseEpoch: grant.leaseEpoch, owner: 'worker-1' });
  assert.equal(again.progressSeq, 1);
  assert.equal(again.progressDigest, first.progressDigest);
  assert.equal(again.heartbeatAt, new Date(T0 + 200).toISOString());
});

test('进展必须带可验证变化：摘要/贡献计数不变时拒绝推进返回 PROGRESS_UNCHANGED', () => {
  const clock = createClockStore();
  const { store } = clock;
  store.registerJob('job-progress', { stepId: 'step-1' });
  const grant = claim(store, 'job-progress', 'worker-1');
  const base = { leaseEpoch: grant.leaseEpoch, owner: 'worker-1' };

  const first = store.recordProgress('job-progress', { ...base, artifactDigest: 'artifact-a1', contributionCount: 1 });
  assert.equal(first.advanced, true);
  assert.equal(first.progressSeq, 1);

  const repeated = store.recordProgress('job-progress', { ...base, artifactDigest: 'artifact-a1', contributionCount: 1 });
  assert.equal(repeated.advanced, false);
  assert.equal(repeated.code, 'PROGRESS_UNCHANGED');
  assert.equal(repeated.progressSeq, 1);

  const empty = store.recordProgress('job-progress', base);
  assert.equal(empty.advanced, false);
  assert.equal(empty.code, 'PROGRESS_UNCHANGED');
  assert.equal(empty.progressSeq, 1);

  const countChanged = store.recordProgress('job-progress', { ...base, contributionCount: 2 });
  assert.equal(countChanged.advanced, true);
  assert.equal(countChanged.progressSeq, 2);
  assert.notEqual(countChanged.progressDigest, first.progressDigest);

  const digestChanged = store.recordProgress('job-progress', { ...base, progressDigest: 'custom-progress-digest' });
  assert.equal(digestChanged.advanced, true);
  assert.equal(digestChanged.progressSeq, 3);
  assert.equal(digestChanged.progressDigest, 'custom-progress-digest');

  assert.throws(
    () => store.recordProgress('job-progress', { ...base, contributionCount: -1 }),
    isPlatformError('PROGRESS_COUNT_INVALID'),
  );
});

test('租约过期被新 worker 接管一次，旧 epoch 迟到写入与回报全部被拒', () => {
  const clock = createClockStore();
  const { store } = clock;
  store.registerJob('job-lease', { stepId: 'step-1' });
  const first = claim(store, 'job-lease', 'worker-1');
  store.recordProgress('job-lease', {
    leaseEpoch: first.leaseEpoch,
    owner: 'worker-1',
    artifactDigest: 'artifact-a1',
  });

  // 未过期时他人认领被拒。
  assert.throws(() => claim(store, 'job-lease', 'worker-2'), isPlatformError('LEASE_ACTIVE'));
  // 期望纪元不匹配（CAS）拒绝。
  assert.throws(
    () => store.claimLease('job-lease', { owner: 'worker-2', ttlMs: 1_000, expectedEpoch: first.leaseEpoch + 5 }),
    isPlatformError('FENCE_STALE_WRITE_REJECTED'),
  );

  clock.advance(1_001);
  const takeover = store.claimLease('job-lease', { owner: 'worker-2', ttlMs: 1_000, expectedEpoch: first.leaseEpoch });
  assert.equal(takeover.takeover, true);
  assert.equal(takeover.leaseEpoch, first.leaseEpoch + 1);
  assert.equal(takeover.leaseTakeoverCount, 1);

  // 同一过期只接管一次：新租约生效期间第三个 worker 无法再接管。
  assert.throws(() => claim(store, 'job-lease', 'worker-3'), isPlatformError('LEASE_ACTIVE'));

  // 旧租约持有者迟到心跳、进展与终态回报都被 CAS 拒绝，且不改任何进展。
  assert.throws(
    () => store.recordHeartbeat('job-lease', { leaseEpoch: first.leaseEpoch, owner: 'worker-1' }),
    isPlatformError('FENCE_STALE_WRITE_REJECTED'),
  );
  assert.throws(
    () => store.recordProgress('job-lease', {
      leaseEpoch: first.leaseEpoch,
      owner: 'worker-1',
      artifactDigest: 'artifact-late',
    }),
    isPlatformError('FENCE_STALE_WRITE_REJECTED'),
  );
  assert.throws(
    () => store.reportTerminal('job-lease', {
      leaseEpoch: first.leaseEpoch,
      owner: 'worker-1',
      state: 'COMPLETED',
    }),
    isPlatformError('FENCE_STALE_WRITE_REJECTED'),
  );
  const afterReject = store.get('job-lease');
  assert.equal(afterReject?.progressSeq, 1);
  assert.equal(afterReject?.artifactDigest, 'artifact-a1');
  assert.equal(afterReject?.state, 'QUEUED');

  // 新持有者 epoch 有效：可推进进展与终态回报。
  const hb = store.recordHeartbeat('job-lease', { leaseEpoch: takeover.leaseEpoch, owner: 'worker-2' });
  assert.equal(hb.leaseEpoch, takeover.leaseEpoch);
  const next = store.recordProgress('job-lease', {
    leaseEpoch: takeover.leaseEpoch,
    owner: 'worker-2',
    contributionCount: 1,
  });
  assert.equal(next.advanced, true);
  assert.equal(next.progressSeq, 2);
  const terminal = store.reportTerminal('job-lease', {
    leaseEpoch: takeover.leaseEpoch,
    owner: 'worker-2',
    state: 'DEGRADED',
    reasonCode: 'ALL_CONTRIBUTIONS_FAILED',
  });
  assert.equal(terminal.state, 'DEGRADED');

  // 再次过期后可被接管，但接管计数递增、epoch 继续单调。
  clock.advance(1_001);
  const secondTakeover = store.claimLease('job-lease', { owner: 'worker-3', ttlMs: 1_000 });
  assert.equal(secondTakeover.takeover, true);
  assert.equal(secondTakeover.leaseEpoch, takeover.leaseEpoch + 1);
  assert.equal(secondTakeover.leaseTakeoverCount, 2);
});

test('重启恢复按幂等键不重复建尝试；有界重试退避递增，超过上限返回 DEAD_LETTER', () => {
  const clock = createClockStore({ maxDelayMs: 1_000 });
  const { store } = clock;
  store.registerJob('job-retry', { stepId: 'step-1' });
  const grant = claim(store, 'job-retry', 'worker-1', 10_000);
  const base = { leaseEpoch: grant.leaseEpoch, owner: 'worker-1' };

  const started = store.beginAttempt('job-retry', { ...base, idempotencyKey: 'attempt-key-1' });
  assert.equal(started.reused, false);
  assert.equal(started.record.attempt, 1);
  const replayedStart = store.beginAttempt('job-retry', { ...base, idempotencyKey: 'attempt-key-1' });
  assert.equal(replayedStart.reused, true);
  assert.equal(store.attemptsOf('job-retry').length, 1);

  const fail1 = store.recordAttemptFailure('job-retry', {
    ...base,
    idempotencyKey: 'attempt-key-1',
    reasonCode: 'MODEL_TIMEOUT',
    maxAttempts: 3,
    baseDelayMs: 100,
  });
  assert.equal(fail1.outcome, 'RETRY_SCHEDULED');
  assert.equal(fail1.code, 'RETRY_SCHEDULED');
  assert.equal(fail1.attempt, 1);
  assert.equal(fail1.attempts, 1);
  assert.equal(fail1.delayMs, 100);
  assert.equal(fail1.nextAttemptAt, new Date(T0 + 100).toISOString());
  const replay1 = store.recordAttemptFailure('job-retry', {
    ...base,
    idempotencyKey: 'attempt-key-1',
    reasonCode: 'MODEL_TIMEOUT',
    maxAttempts: 3,
    baseDelayMs: 100,
  });
  assert.deepEqual(replay1, fail1, '同幂等键重放返回首次结果');
  assert.equal(store.attemptsOf('job-retry').length, 1, '重启恢复按幂等键不重复建记录');

  clock.advance(100);
  const fail2 = store.recordAttemptFailure('job-retry', {
    ...base,
    idempotencyKey: 'attempt-key-2',
    reasonCode: 'MODEL_GATEWAY_UNAVAILABLE',
    maxAttempts: 3,
    baseDelayMs: 100,
  });
  assert.equal(fail2.outcome, 'RETRY_SCHEDULED');
  assert.equal(fail2.attempt, 2);
  assert.equal(fail2.delayMs, 200);
  assert.equal(fail2.nextAttemptAt, new Date(T0 + 100 + 200).toISOString());

  clock.advance(200);
  const fail3 = store.recordAttemptFailure('job-retry', {
    ...base,
    idempotencyKey: 'attempt-key-3',
    reasonCode: 'WORKER_TIMEOUT',
    maxAttempts: 3,
    baseDelayMs: 100,
  });
  assert.equal(fail3.outcome, 'DEAD_LETTER');
  assert.equal(fail3.code, 'DEAD_LETTER');
  assert.equal(fail3.attempt, 3);
  assert.equal(fail3.attempts, 3);
  assert.equal(fail3.reasonCode, 'WORKER_TIMEOUT');
  assert.equal(fail3.delayMs, null);
  assert.equal(fail3.nextAttemptAt, null);

  const attempts = store.attemptsOf('job-retry');
  assert.equal(attempts.length, 3);
  assert.deepEqual(attempts.map((item) => item.attempt), [1, 2, 3]);
  assert.deepEqual(attempts.map((item) => item.reasonCode), ['MODEL_TIMEOUT', 'MODEL_GATEWAY_UNAVAILABLE', 'WORKER_TIMEOUT']);
  assert.equal(attempts[0]?.nextAttemptAt, new Date(T0 + 100).toISOString());
  assert.equal(attempts[1]?.nextAttemptAt, new Date(T0 + 300).toISOString());
  assert.equal(attempts[2]?.deadLettered, true);

  const dead = store.get('job-retry');
  assert.equal(dead?.state, 'DEAD_LETTER');
  assert.equal(dead?.deadLetterReason, 'WORKER_TIMEOUT');
  assert.equal(dead?.nextAttemptAt, null);
  assert.equal(dead?.attemptCount, 3);

  // 死信后不得自动续派/继续尝试。
  assert.throws(() => claim(store, 'job-retry', 'worker-2'), isPlatformError('DEAD_LETTER'));
  assert.throws(
    () => store.recordAttemptFailure('job-retry', {
      ...base,
      idempotencyKey: 'attempt-key-4',
      reasonCode: 'AGAIN',
      maxAttempts: 3,
    }),
    isPlatformError('DEAD_LETTER'),
  );
});

// ── 执行器 v2 降级回归（SCHEDULER_PROGRESS_V2 开启）────────────────────────────

const FORMATION_ID = 'formation.el06';
const AT = '2026-12-22T00:00:00.000Z';

const planStep = (stepId: string, roleId: string, dependsOn: readonly string[]): PlanStep => ({
  stepId,
  roleId,
  dependsOn,
  inputs: [],
  outputs: [],
  alternativeTools: [],
  evidenceRefs: [],
  doneWhen: { predicateIds: [`predicate.${stepId}`] },
  budget: { tokens: 100, durationMs: 1_000 },
  started: false,
});

const plan: OrchestrationPlan = {
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan.el06',
  version: 1,
  scenarioId: 'scenario.el06',
  predicateRegistryRevision: 'predicates.el06',
  steps: [
    planStep('draft', 'role.lead', []),
    planStep('feed', 'role.contrib', ['draft']),
    planStep('integrate', 'role.lead', ['feed']),
    planStep('review', 'role.review', ['integrate']),
  ],
  budget: { maxSteps: 10, maxTokens: 10_000, maxDurationMs: 60_000, maxRetries: 1, maxConcurrency: 2 },
};

const scenario: FormationScenarioInput = {
  scenarioId: 'scenario.el06',
  maxConcurrency: 2,
  degradable: {},
};

interface ExecutorState {
  snapshots: Map<string, FormationSnapshot>;
  attempts: FormationStepAttemptRecord[];
  handoffs: FormationHandoffRecord[];
  results: Map<string, StepRunResult>;
}

const createExecutorPorts = (state: ExecutorState, progressV2: boolean): FormationExecutorPorts => ({
  formationInsert(formation: FormationRecord, steps: readonly FormationStepRecord[]): void {
    state.snapshots.set(formation.formationId, {
      formation,
      steps: steps.map((step) => ({ ...step, dependsOn: [...step.dependsOn] })),
    });
  },
  formationGet(formationId: string): FormationSnapshot | undefined {
    return state.snapshots.get(formationId);
  },
  formationStepUpdate(formationId: string, stepId: string, patch: FormationStepPatch): boolean {
    const snapshot = state.snapshots.get(formationId);
    const current = snapshot?.steps.find((step) => step.stepId === stepId);
    if (snapshot === undefined || current === undefined) return false;
    Object.assign(current, {
      ...current,
      ...(patch.state !== undefined ? { state: patch.state } : {}),
      ...(patch.activeRunId !== undefined ? { activeRunId: patch.activeRunId ?? undefined } : {}),
      ...(patch.outputRevision !== undefined ? { outputRevision: patch.outputRevision } : {}),
      ...(patch.inputRevision !== undefined ? { inputRevision: patch.inputRevision } : {}),
      ...(patch.degradedTo !== undefined ? { degradedTo: patch.degradedTo } : {}),
      ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
      updatedAt: patch.updatedAt,
    });
    return true;
  },
  formationHandoffAppend(handoff: FormationHandoffRecord): void {
    state.handoffs.push(handoff);
  },
  formationAttemptInsert(record: FormationStepAttemptRecord): void {
    state.attempts.push({ ...record });
  },
  formationAttemptSettle(
    formationId: string,
    stepId: string,
    attempt: number,
    outcome: FormationAttemptOutcome,
    settledAt: string,
  ): boolean {
    const target = state.attempts.find((item) => item.formationId === formationId
      && item.stepId === stepId && item.attempt === attempt && item.outcome === null);
    if (target === undefined) return false;
    target.outcome = outcome;
    target.settledAt = settledAt;
    return true;
  },
  formationAttemptByRun(runId: string): FormationStepAttemptRecord | undefined {
    return state.attempts.find((item) => item.runId === runId);
  },
  scenarioOf(scenarioId: string): FormationScenarioInput | undefined {
    return scenarioId === scenario.scenarioId ? scenario : undefined;
  },
  createStepRun(request: StepRunRequest): string {
    return `${request.formationId}:${request.stepId}:${request.attempt}`;
  },
  async dispatchStepRun(): Promise<void> {
    // 内存假端口不真正派发。
  },
  runResultOf(runId: string): StepRunResult | undefined {
    return state.results.get(runId);
  },
  now: (): string => AT,
  progressV2,
});

const setupExecutor = (progressV2: boolean) => {
  const state: ExecutorState = {
    snapshots: new Map(),
    attempts: [],
    handoffs: [],
    results: new Map(),
  };
  const ports = createExecutorPorts(state, progressV2);
  startFormation(ports, {
    formationId: FORMATION_ID,
    workId: 'work.el06',
    plan,
    formationKind: 'single-direct',
    initiator: { actorId: 'operator.el06', kind: 'operator' },
  });
  const stepOf = (portsOf: FormationExecutorPorts, stepId: string) => {
    const snapshot = portsOf.formationGet(FORMATION_ID);
    const step = snapshot?.steps.find((item) => item.stepId === stepId);
    assert.ok(step !== undefined, `步骤 ${stepId} 必须存在`);
    return step;
  };
  const completeDraft = () => {
    const [draftRun] = launchReadySteps(ports, FORMATION_ID);
    assert.ok(draftRun !== undefined);
    state.results.set(draftRun, { outcome: 'DONE', outputRevision: 1, artifactDigest: 'digest-draft' });
    assert.equal(onStepRunTerminal(ports, draftRun), 'SETTLED');
    return draftRun;
  };
  return { state, ports, stepOf, completeDraft };
};

test('v2 开启：供稿 DONE 但无贡献落 DEGRADED，下游依赖不满足不就绪', () => {
  const { state, ports, stepOf, completeDraft } = setupExecutor(true);
  completeDraft();

  const [feedRun] = launchReadySteps(ports, FORMATION_ID);
  assert.ok(feedRun !== undefined);
  state.results.set(feedRun, { outcome: 'DONE' });
  assert.equal(onStepRunTerminal(ports, feedRun), 'SETTLED');

  const feed = stepOf(ports, 'feed');
  assert.equal(feed.state, 'DEGRADED');
  assert.equal(feed.degradedTo, 'escalation:no_contribution');
  assert.equal(feed.activeRunId, undefined);
  const attempt = state.attempts.find((item) => item.stepId === 'feed');
  assert.equal(attempt?.outcome, 'FAILED');
  assert.equal(state.handoffs.some((handoff) => handoff.fromStep === 'feed'), false);

  // DEGRADED 计入依赖风险但不计满足：integrate 不就绪。
  assert.deepEqual(launchReadySteps(ports, FORMATION_ID), []);
});

test('v2 开启：供稿重试耗尽且超时落 DEGRADED；v2 关闭时保持既有 DONE/FAILED 行为', () => {
  const { state, ports, stepOf, completeDraft } = setupExecutor(true);
  completeDraft();

  const [firstRun] = launchReadySteps(ports, FORMATION_ID);
  assert.ok(firstRun !== undefined);
  state.results.set(firstRun, { outcome: 'FAILED', failureReason: 'MODEL_GATEWAY_UNAVAILABLE' });
  assert.equal(onStepRunTerminal(ports, firstRun), 'SETTLED');
  assert.equal(stepOf(ports, 'feed').state, 'FAILED');
  // 既有失败处置接线把首次失败退回 PENDING 后才可再认领第二次尝试。
  ports.formationStepUpdate(FORMATION_ID, 'feed', { state: 'PENDING', updatedAt: AT });

  const [secondRun] = launchReadySteps(ports, FORMATION_ID);
  assert.ok(secondRun !== undefined);
  state.results.set(secondRun, { outcome: 'FAILED', timedOut: true, failureReason: 'WORKER_TIMEOUT' });
  assert.equal(onStepRunTerminal(ports, secondRun), 'SETTLED');

  const feed = stepOf(ports, 'feed');
  assert.equal(feed.state, 'DEGRADED');
  assert.equal(feed.degradedTo, 'escalation:timeout');
  assert.deepEqual(launchReadySteps(ports, FORMATION_ID), []);

  // 开关关闭：同样的无贡献 DONE 仍按既有 DONE 处理（行为不变）。
  const legacy = setupExecutor(false);
  legacy.completeDraft();
  const [legacyFeedRun] = launchReadySteps(legacy.ports, FORMATION_ID);
  assert.ok(legacyFeedRun !== undefined);
  legacy.state.results.set(legacyFeedRun, { outcome: 'DONE' });
  assert.equal(onStepRunTerminal(legacy.ports, legacyFeedRun), 'SETTLED');
  assert.equal(legacy.stepOf(legacy.ports, 'feed').state, 'DONE');
});
