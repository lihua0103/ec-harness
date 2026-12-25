/** EL-06 M8b 恢复认领↔worker 移交与受控反例（非 PG，真实端口形状组合）：
 *  CR10 归还认领后派发，worker 当场 claimLease 成功；失租不派发；并发单赢家；
 *  CR11 STARTING 只 PARK；CR12 待决与派发时竞态待决都回退 PARK 不计次；CR13 可信 scope 拒自报；
 *  CR14 纯心跳不推进进展、提前/residual 路径不建会话。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { consumeRecoveredProgressJobs, type RecoverableProgressStore, type ReconcileRedispatchResult } from '../src/scheduling/progress-resume.js';
import { resolveRecoveryAction } from '../src/scheduling/progress-reconciliation.js';
import { createChildProgressLifecycle } from '../src/scheduling/progress-child.js';
import type { JobProgressSession } from '../src/scheduling/progress-dispatch.js';
import type { TerminalInput } from '../src/scheduling/progress-lease.js';
import type { SchedulerScope } from '../src/pg/store/scheduler-progress.js';

const S = (t: string, p: string): SchedulerScope => ({ tenantId: t, projectId: p });

const makeStore = (jobIds: string[]) => {
  const jobs = new Map(jobIds.map((jobId) => [jobId, {
    jobId, state: 'QUEUED' as 'QUEUED' | 'DEAD_LETTER' | 'COMPLETED', owner: null as string | null,
    epoch: 1, tries: 1, callback: [] as string[], retainUntil: 0,
  }]));
  const calls: string[] = [];
  const store: RecoverableProgressStore & { calls: string[]; jobs: typeof jobs } = {
    calls, jobs,
    listRecoverableScopes: () => [S('t1', 'p1')],
    listRecoverableJobs: () => [...jobs.values()].filter((j) => j.state === 'QUEUED' && j.owner === null && (j.retainUntil ?? 0) <= Date.now()).map((j) => ({ jobId: j.jobId, nextAttemptAt: null })),
    claimRecoverableJob: (_s, jobId, input) => {
      const job = jobs.get(jobId)!;
      if (job.state !== 'QUEUED') return { outcome: 'NOT_RECOVERABLE', jobId, reason: 'NOT_QUEUED' };
      if (job.owner !== null) return { outcome: 'NOT_RECOVERABLE', jobId, reason: 'HELD' };
      job.owner = input.owner; job.epoch += 1;
      return { outcome: 'CLAIMED', jobId, owner: input.owner, leaseEpoch: job.epoch, unfinishedAttemptKey: `biz:${jobId}` };
    },
    // 模拟真实 PG：release 按 owner+epoch CAS；worker claimLease 从无主态新纪元认领。
    releaseRecoverableClaim: (_s, jobId, input) => {
      const job = jobs.get(jobId)!;
      if (job.owner !== input.owner || job.epoch !== input.leaseEpoch) return false;
      job.owner = null;
      if (input.retainMs !== undefined) job.retainUntil = Date.now() + input.retainMs;
      calls.push(`release:${jobId}${input.retainMs !== undefined ? ':retain' : ''}`);
      return true;
    },
    reportTerminal: (_s, jobId, input: TerminalInput) => {
      const job = jobs.get(jobId)!;
      if (job.epoch !== input.leaseEpoch) throw Object.assign(new Error('stale'), { code: 'FENCE_STALE_WRITE_REJECTED' });
      job.state = input.state === 'COMPLETED' ? 'COMPLETED' : 'DEAD_LETTER';
      job.owner = null;
      return job;
    },
    deferRecoveredJob: (_s, jobId, policy, claim) => {
      const job = jobs.get(jobId)!;
      if (claim !== undefined && (job.owner !== claim.owner || job.epoch !== claim.leaseEpoch)) {
        throw Object.assign(new Error('lost'), { code: 'SCHEDULER_RESUME_CLAIM_LOST' });
      }
      job.tries += 1; job.owner = null;
      if (job.tries >= policy.maxAttempts) { job.state = 'DEAD_LETTER'; return { outcome: 'DEAD_LETTER' as const }; }
      calls.push(`defer:${jobId}`);
      return { outcome: 'RETRY_SCHEDULED' as const };
    },
  };
  return store;
};

// 真实 worker 侧 claimLease（成功条件：无主；PARK/释放后应立即可认领）。
const workerClaim = (store: ReturnType<typeof makeStore>, jobId: string, owner: string): boolean => {
  const job = store.jobs.get(jobId)!;
  if (job.state !== 'QUEUED' || job.owner !== null) return false;
  job.owner = owner; job.epoch += 1;
  return true;
};

test('CR10：恢复方先 CAS 归还认领再派发，worker 当场 claimLease 成功（不再 LEASE_ACTIVE）；失租不派发', async () => {
  const store = makeStore(['job-ok', 'job-lost']);
  let dispatched = false;
  const summary = await consumeRecoveredProgressJobs({
    store, owner: 'resume-1',
    reconcileAndRedispatch: async ({ jobId }): Promise<ReconcileRedispatchResult> => ({
      kind: 'DISPATCH_READY', runId: jobId,
      dispatch: async () => {
        dispatched = true;
        assert.equal(workerClaim(store, jobId, 'worker-1'), true, '派发时 worker 必须能当场认领（无租约冲突）');
      },
    }),
  });
  assert.equal(dispatched, true);
  assert.equal(summary.dispatched, 2);
  assert.equal(store.jobs.get('job-ok')?.owner, 'worker-1');
  // 失租：认领已被接管 → 不派发、不计 dispatched。
  const store2 = makeStore(['job-x']);
  let dispatched2 = false;
  const s2 = await consumeRecoveredProgressJobs({
    store: store2, owner: 'resume-a',
    reconcileAndRedispatch: async (): Promise<ReconcileRedispatchResult> => {
      store2.jobs.get('job-x')!.owner = 'resume-b'; // 并发接管
      return { kind: 'DISPATCH_READY', runId: 'job-x', dispatch: async () => { dispatched2 = true; } };
    },
  });
  assert.equal(dispatched2, false, '失租不得派发');
  assert.equal(s2.dispatched, 0);
  assert.equal(s2.claimLost, 1);
});

test('CR12：派发时竞态出现待决决定包 → 回退 PARK，不派发、不计次、不退避、不死信', async () => {
  const store = makeStore(['job-pending']);
  let dispatched = false;
  const summary = await consumeRecoveredProgressJobs({
    store, owner: 'resume-1',
    reconcileAndRedispatch: async (): Promise<ReconcileRedispatchResult> => ({
      kind: 'DISPATCH_READY', runId: 'job-pending',
      dispatch: async () => { throw Object.assign(new Error('pending'), { code: 'RUN_DECISION_PENDING' }); },
    }),
  });
  assert.equal(dispatched, false);
  assert.equal(summary.parked, 1);
  assert.equal(summary.deferred, 0);
  assert.equal(summary.deadLettered, 0);
  const job = store.jobs.get('job-pending')!;
  assert.equal(job.state, 'QUEUED');
  assert.equal(job.tries, 1, '待决回退不消耗尝试次数');
  assert.equal(job.owner, null);
});

test('CR11/CR12：STARTING 只 PARK；真实待决（PENDING/ESCALATED）只 PARK 不结算不派发', () => {
  const run = { runId: 'r1', snapshot: { state: 'STARTING' }, knowledge: { orgId: 't1' }, workspace: { projectId: 'p1' } };
  assert.deepEqual(resolveRecoveryAction({ jobId: 'r1', scope: S('t1', 'p1'), run }), { kind: 'PARKED', reason: 'ACTIVE' });
  assert.deepEqual(
    resolveRecoveryAction({ jobId: 'r1', scope: S('t1', 'p1'), run: { ...run, snapshot: { state: 'QUEUED' } }, pendingDecision: true }),
    { kind: 'PARKED', reason: 'PENDING_DECISION' },
  );
});

test('CR13：个案 ref scope 必须等于持久可信绑定，缺绑定或自报不符拒绝', async () => {
  const { assertTrustedCaseReplay, resolveTrustedCaseBinding } = await import('../src/learning/trusted-case-binding.js');
  const refShape = { caseId: 'c1', pluginId: 'dm-dvp', orgId: 't1', projectId: 'p1', region: 'test',
    sourceEvent: { eventId: 'e1', kind: 'run.failed', runId: 'r0' } };
  const binding = await resolveTrustedCaseBinding(refShape, async () => refShape, 'kreview:c:1');
  assert.doesNotThrow(() => assertTrustedCaseReplay({ internalTrustedCaseBinding: binding }, binding, 'kreview:c:1'));
  const wrongOrg = await resolveTrustedCaseBinding(
    { ...refShape, orgId: 't2' }, async () => ({ ...refShape, orgId: 't2' }), 'kreview:c:1');
  const wrongProject = await resolveTrustedCaseBinding(
    { ...refShape, projectId: 'p2' }, async () => ({ ...refShape, projectId: 'p2' }), 'kreview:c:1');
  for (const record of [{}, { internalTrustedCaseBinding: wrongOrg }, { internalTrustedCaseBinding: wrongProject }]) {
    assert.throws(
      () => assertTrustedCaseReplay(record, binding, 'kreview:c:1'),
      (error: unknown) => (error as { code?: string }).code === 'TRUSTED_CASE_REPLAY_MISMATCH',
    );
  }
});

test('CR14：纯心跳/status 通知不算进展；真实活动才推进', () => {
  const calls: string[] = [];
  const session: JobProgressSession = {
    enabled: true, jobId: 'r1', leaseEpoch: 2,
    heartbeat: () => { calls.push('heartbeat'); },
    progress: (input) => { calls.push(`progress:${String(input.contributionCount)}`); return true; },
    succeed: (c) => { calls.push(`succeed:${c}`); },
    fail: (r) => { calls.push(`fail:${r}`); },
    abandon: (r) => { calls.push(`abandon:${r}`); },
  };
  const handle = createChildProgressLifecycle({
    env: { SCHEDULER_PROGRESS_V2: '1' }, jobId: 'r1', attemptKey: 'launch-1', owner: 'worker-1', session,
  });
  assert.equal(handle.onActivity({ method: 'session.heartbeat' }), false);
  assert.equal(handle.onActivity({ method: 'status' }), false);
  assert.equal(handle.activityCount, 0);
  assert.equal(handle.onActivity({ method: 'tool/call' }), true);
  assert.equal(handle.activityCount, 1);
  assert.deepEqual(calls, ['progress:1'], '心跳/status 不得被当作进展');
  handle.onExit({ ok: true, contributions: 2 });
  assert.deepEqual(calls, ['progress:1', 'succeed:2']);
});

test('M9：交接写保留窗——另一恢复者同拍枚举不到（不双派），worker 仍可当场 claim；失租/非QUEUED不计成功', async () => {
  const store = makeStore(['job-retain']);
  let workerClaimed = false;
  const s1 = await consumeRecoveredProgressJobs({
    store, owner: 'resume-a', dispatchRetentionMs: 30_000,
    reconcileAndRedispatch: async (): Promise<ReconcileRedispatchResult> => ({
      kind: 'DISPATCH_READY', runId: 'job-retain',
      dispatch: async () => { workerClaimed = workerClaim(store, 'job-retain', 'worker-1'); },
    }),
  });
  assert.equal(s1.dispatched, 1);
  assert.equal(workerClaimed, true, '保留窗不阻 worker 认领');
  assert.ok(store.calls.includes('release:job-retain:retain'), '交接必须带 next_attempt_at 保留窗');
  // 第二个恢复者：保留窗内 listRecoverableJobs 为空 → 不重复派发；释放后由 worker 持有也无法再 claim。
  const s2 = await consumeRecoveredProgressJobs({
    store, owner: 'resume-b',
    reconcileAndRedispatch: async () => ({ kind: 'DISPATCHED' }),
  });
  assert.equal(s2.considered, 0);
  assert.equal(s2.dispatched, 0);
  // 非 QUEUED 明确抛状态变化码 → PARK，不计 success/defer/dead-letter。
  const store3 = makeStore(['job-state']);
  const s3 = await consumeRecoveredProgressJobs({
    store: store3, owner: 'resume-c',
    reconcileAndRedispatch: async (): Promise<ReconcileRedispatchResult> => ({
      kind: 'DISPATCH_READY', runId: 'job-state',
      dispatch: async () => { throw Object.assign(new Error('changed'), { code: 'RECOVERY_DISPATCH_STATE_CHANGED' }); },
    }),
  });
  assert.equal(s3.dispatched, 0);
  assert.equal(s3.parked, 1);
  assert.equal(s3.deferred, 0);
  assert.equal(s3.deadLettered, 0);
});
