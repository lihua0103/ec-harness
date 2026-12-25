/** EL-06 M5/M6 已回收待恢复队列真实消费（非 PG，模拟真实装配端口）：
 *  - 重启后耐久 QUEUED 记录 → 持久 CAS 认领 → 对账真实 Run 状态 → 真实派发一次；派发≠完成；
 *  - 并发败者 claim NOT_RECOVERABLE 不计次、不派发；崩溃遗留认领租约过期后可再被认领；
 *  - 仍活动（SKIPPED_ACTIVE）park 归还认领且不消耗尝试次数；MISSING/异常有界退避、达到上限落死信；
 *  - 真实终态 SUCCEEDED 才按贡献数记 COMPLETED/DEGRADED（零贡献 DEGRADED 不计满足），FAILED 记 FAILED；
 *  - 跨作用域（多项目隔离，不假定单一部署 scope）先回收过期租约再消费；回执带 scope/leaseEpoch；
 *  - 端口不含死信重放（禁止自动重放）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  consumeRecoveredProgressJobs,
  type RecoverableProgressStore,
  type ReconcileRedispatchResult,
} from '../src/scheduling/progress-resume.js';
import type { TerminalInput } from '../src/scheduling/progress-lease.js';
import type { SchedulerScope } from '../src/pg/store/scheduler-progress.js';

interface FakeJob {
  scopeKey: string;
  jobId: string;
  state: 'QUEUED' | 'RUNNING' | 'DEAD_LETTER' | 'COMPLETED' | 'DEGRADED' | 'FAILED';
  leaseOwner: string | null;
  leaseEpoch: number;
  leaseExpiresAtMs: number;
  attemptCount: number;
  nextAttemptAtMs: number | null;
  unfinished: boolean;
}

interface FakeStore extends RecoverableProgressStore {
  readonly terminals: Array<{ scope: string; jobId: string; state: string; leaseEpoch?: number }>;
  readonly defers: Array<{ scope: string; jobId: string; leaseEpoch: number }>;
  readonly reclaimedCalls: string[];
  clock: number;
  job(scopeKey: string, jobId: string): FakeJob | undefined;
}

const scopeKeyOf = (scope: SchedulerScope): string => `${scope.tenantId}/${scope.projectId}`;

const fakeStore = (options: {
  maxAttempts?: number;
  jobs?: Array<{ scope: SchedulerScope; jobId: string; leaseOwner?: string; leaseExpiresAtMs?: number; attemptCount?: number }>;
  clock?: number;
} = {}): FakeStore => {
  const maxAttempts = options.maxAttempts ?? 3;
  const jobs = new Map<string, FakeJob>();
  for (const item of options.jobs ?? [{ scope: { tenantId: 'tenant-a', projectId: 'proj-1' }, jobId: 'run-1' }]) {
    const scopeKey = scopeKeyOf(item.scope);
    jobs.set(`${scopeKey}/${item.jobId}`, {
      scopeKey,
      jobId: item.jobId,
      state: 'QUEUED',
      leaseOwner: item.leaseOwner ?? null,
      leaseEpoch: item.leaseOwner === undefined ? 1 : 2,
      leaseExpiresAtMs: item.leaseExpiresAtMs ?? 0,
      attemptCount: item.attemptCount ?? 1,
      nextAttemptAtMs: null,
      unfinished: true,
    });
  }
  const terminals: FakeStore['terminals'] = [];
  const defers: FakeStore['defers'] = [];
  const reclaimedCalls: string[] = [];
  const store: FakeStore = {
    clock: options.clock ?? 1_000_000,
    terminals,
    defers,
    reclaimedCalls,
    job(scopeKey, jobId) {
      return jobs.get(`${scopeKey}/${jobId}`);
    },
    listRecoverableScopes() {
      const keys = new Set<string>();
      for (const [key, job] of jobs) {
        const scopeKey = key.split('/').slice(0, 2).join('/');
        const expired = job.leaseOwner !== null && job.leaseExpiresAtMs <= store.clock
          && (job.state === 'QUEUED' || job.state === 'RUNNING');
        const due = job.state === 'QUEUED' && job.leaseOwner === null && job.unfinished
          && (job.nextAttemptAtMs === null || job.nextAttemptAtMs <= store.clock);
        if (expired || due) keys.add(scopeKey);
      }
      return [...keys].map((key) => {
        const [tenantId, projectId] = key.split('/');
        return { tenantId: tenantId!, projectId: projectId! };
      });
    },
    reclaimExpiredLeases(scope) {
      const scopeKey = scopeKeyOf(scope);
      reclaimedCalls.push(scopeKey);
      const out: Array<{ jobId: string; fromEpoch: number; newEpoch: number }> = [];
      for (const job of jobs.values()) {
        if (job.scopeKey !== scopeKey) continue;
        if ((job.state === 'QUEUED' || job.state === 'RUNNING') && job.leaseOwner !== null && job.leaseExpiresAtMs <= store.clock) {
          const fromEpoch = job.leaseEpoch;
          job.leaseOwner = null;
          job.leaseEpoch += 1;
          job.leaseExpiresAtMs = 0;
          job.state = 'QUEUED';
          job.nextAttemptAtMs = store.clock;
          out.push({ jobId: job.jobId, fromEpoch, newEpoch: job.leaseEpoch });
        }
      }
      return out;
    },
    listRecoverableJobs(scope) {
      const scopeKey = scopeKeyOf(scope);
      return [...jobs.values()]
        .filter((job) => job.scopeKey === scopeKey && job.state === 'QUEUED' && job.leaseOwner === null && job.unfinished
          && (job.nextAttemptAtMs === null || job.nextAttemptAtMs <= store.clock))
        .map((job) => ({ jobId: job.jobId, nextAttemptAt: null }));
    },
    claimRecoverableJob(scope, jobId, input) {
      const job = jobs.get(`${scopeKeyOf(scope)}/${jobId}`);
      if (job === undefined) return { outcome: 'NOT_RECOVERABLE', jobId, reason: 'MISSING' };
      if (job.state !== 'QUEUED') return { outcome: 'NOT_RECOVERABLE', jobId, reason: 'NOT_QUEUED' };
      if (job.leaseOwner !== null && job.leaseExpiresAtMs > store.clock && job.leaseOwner !== input.owner) {
        return { outcome: 'NOT_RECOVERABLE', jobId, reason: 'HELD' };
      }
      if (job.nextAttemptAtMs !== null && job.nextAttemptAtMs > store.clock) {
        return { outcome: 'NOT_RECOVERABLE', jobId, reason: 'NOT_DUE' };
      }
      if (!job.unfinished) return { outcome: 'NOT_RECOVERABLE', jobId, reason: 'NO_UNFINISHED_ATTEMPT' };
      job.leaseEpoch += 1;
      job.leaseOwner = input.owner;
      job.leaseExpiresAtMs = store.clock + (input.ttlMs ?? 30_000);
      return {
        outcome: 'CLAIMED', jobId, owner: input.owner, leaseEpoch: job.leaseEpoch,
        leaseExpiresAt: new Date(job.leaseExpiresAtMs).toISOString(), attemptCount: job.attemptCount,
        unfinishedAttemptKey: `biz:${jobId}`,
      };
    },
    releaseRecoverableClaim(scope, jobId, input) {
      const job = jobs.get(`${scopeKeyOf(scope)}/${jobId}`);
      if (job === undefined || job.state !== 'QUEUED') return false;
      if (job.leaseOwner !== input.owner || job.leaseEpoch !== input.leaseEpoch) return false;
      job.leaseOwner = null;
      job.leaseExpiresAtMs = 0;
      return true;
    },
    reportTerminal(scope, jobId, input: TerminalInput) {
      const job = jobs.get(`${scopeKeyOf(scope)}/${jobId}`);
      if (job === undefined) throw Object.assign(new Error('missing'), { code: 'SCHEDULER_JOB_NOT_FOUND' });
      if (job.leaseEpoch !== input.leaseEpoch) throw Object.assign(new Error('stale'), { code: 'FENCE_STALE_WRITE_REJECTED' });
      job.state = input.state === 'DEGRADED' ? 'DEGRADED' : input.state === 'COMPLETED' ? 'COMPLETED' : 'FAILED';
      job.unfinished = false;
      job.leaseOwner = null;
      terminals.push({ scope: `${scopeKeyOf(scope)}`, jobId, state: input.state, leaseEpoch: input.leaseEpoch });
      return job;
    },
    deferRecoveredJob(scope, jobId, policy, claim) {
      const job = jobs.get(`${scopeKeyOf(scope)}/${jobId}`);
      if (job === undefined || job.state !== 'QUEUED') {
        throw Object.assign(new Error('state'), { code: 'SCHEDULER_RESUME_STATE_INVALID' });
      }
      if (claim !== undefined && (job.leaseOwner !== claim.owner || job.leaseEpoch !== claim.leaseEpoch)) {
        throw Object.assign(new Error('claim lost'), { code: 'SCHEDULER_RESUME_CLAIM_LOST' });
      }
      if (claim === undefined && job.leaseOwner !== null) {
        throw Object.assign(new Error('held'), { code: 'SCHEDULER_RESUME_STATE_INVALID' });
      }
      const attempts = job.attemptCount + 1;
      job.attemptCount = attempts;
      job.leaseOwner = null;
      job.leaseExpiresAtMs = 0;
      defers.push({ scope: scopeKeyOf(scope), jobId, leaseEpoch: job.leaseEpoch });
      if (attempts >= (policy.maxAttempts ?? maxAttempts)) {
        job.state = 'DEAD_LETTER';
        job.unfinished = false;
        return { outcome: 'DEAD_LETTER' as const };
      }
      job.nextAttemptAtMs = store.clock + 500;
      return { outcome: 'RETRY_SCHEDULED' as const };
    },
  };
  return store;
};

const S = (tenantId: string, projectId: string): SchedulerScope => ({ tenantId, projectId });

test('重启 QUEUED → CAS 认领 → 真实派发一次（派发≠完成不写终态）；已被领取则不再派发', async () => {
  const store = fakeStore();
  const dispatched: string[] = [];
  const resume = async ({ jobId }: { scope: SchedulerScope; jobId: string }): Promise<ReconcileRedispatchResult> => {
    dispatched.push(jobId);
    // 真实 worker 派发后接管并推进（未完成尝试不再挂起）：后续拍不再枚举到该行。
    const job = store.job('tenant-a/proj-1', jobId)!;
    job.unfinished = false;
    return { kind: 'DISPATCHED' };
  };
  const first = await consumeRecoveredProgressJobs({ store, reconcileAndRedispatch: resume, owner: 'resume-1' });
  assert.deepEqual(dispatched, ['run-1']);
  assert.equal(first.dispatched, 1);
  assert.equal(first.considered, 1);
  assert.equal(first.claimLost, 0);
  assert.equal(store.terminals.length, 0, '派发成功不得自动记终态完成');
  assert.deepEqual(first.receipts.map((r) => [r.outcome, r.leaseEpoch]), [['DISPATCHED', 2]]);
  const second = await consumeRecoveredProgressJobs({ store, reconcileAndRedispatch: resume, owner: 'resume-2' });
  assert.equal(second.considered, 0, '已被领取/结算的行不得再次派发');
  assert.equal(second.claimLost, 0, '非候选不产生败者计数（已由 worker 持有不算竞争）');
  assert.deepEqual(dispatched, ['run-1']);
});

test('并发败者：同拍两个消费者只有 CAS 认领胜者派发，败者 claimLost 不计次', async () => {
  const store = fakeStore();
  // 模拟两个消费者在认领前读到同一批候选（TOCTOU）：败者只能靠持久 CAS 认领落空。
  store.listRecoverableScopes = () => [S('tenant-a', 'proj-1')];
  store.listRecoverableJobs = () => [{ jobId: 'run-1', nextAttemptAt: null }];
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let enteredFirst!: () => void;
  const firstEntered = new Promise<void>((resolve) => { enteredFirst = resolve; });
  const resumeLog: string[] = [];
  const resume = async ({ jobId }: { scope: SchedulerScope; jobId: string }): Promise<ReconcileRedispatchResult> => {
    resumeLog.push(jobId);
    enteredFirst();
    await gate;
    store.job('tenant-a/proj-1', jobId)!.unfinished = false;
    return { kind: 'DISPATCHED' };
  };
  const first = consumeRecoveredProgressJobs({ store, reconcileAndRedispatch: resume, owner: 'resume-A' });
  await firstEntered;
  const loser = await consumeRecoveredProgressJobs({ store, reconcileAndRedispatch: resume, owner: 'resume-B' });
  assert.equal(loser.considered, 0, '认领败者不计入消费次数');
  assert.equal(loser.claimLost, 1, '认领败者单独计数');
  assert.deepEqual(loser.receipts, []);
  releaseFirst();
  const winner = await first;
  assert.equal(winner.dispatched, 1);
  assert.deepEqual(resumeLog, ['run-1'], '只有 CAS 胜者触发真实派发');
});

test('崩溃遗留：认领租约过期后可被下一拍重新认领；park 不消耗尝试次数', async () => {
  const store = fakeStore();
  // 模拟上一拍恢复方认领后崩溃（未归还）：当前未见 job（模拟已认领持有中）。
  const job = store.job('tenant-a/proj-1', 'run-1')!;
  job.leaseOwner = 'resume-crashed';
  job.leaseEpoch += 1;
  job.leaseExpiresAtMs = store.clock + 1_000;
  // 未过期前：worker/恢复方都不能抢，败者不计次。
  const blocked = await consumeRecoveredProgressJobs({
    store, reconcileAndRedispatch: async () => ({ kind: 'DISPATCHED' }), owner: 'resume-next',
  });
  assert.equal(blocked.claimLost, 0, '未到期/无候选不泄漏到可恢复枚举');
  // 过期后：下一拍回收+认领继续；SKIPPED_ACTIVE 只归还认领、尝试次数不变。
  store.clock += 2_000;
  const parked = await consumeRecoveredProgressJobs({
    store, reconcileAndRedispatch: async () => ({ kind: 'SKIPPED_ACTIVE' }), owner: 'resume-next',
  });
  assert.equal(parked.skippedActive, 1);
  assert.equal(parked.deferred, 0);
  assert.equal(job.attemptCount, 1, 'park 不得消耗尝试次数');
  assert.equal(job.leaseOwner, null, 'park 必须归还认领以便 worker 接管');
  assert.deepEqual(parked.receipts.map((r) => r.outcome), ['PARKED']);
  assert.equal(store.terminals.length, 0);
  assert.equal(store.defers.length, 0);
});

test('仍活动不派发（SKIPPED_ACTIVE）；未知（MISSING）有界退避、达到上限落死信；端口无死信重放', async () => {
  const store = fakeStore({
    maxAttempts: 2,
    jobs: [
      { scope: S('tenant-a', 'proj-1'), jobId: 'run-active' },
      { scope: S('tenant-a', 'proj-1'), jobId: 'run-missing' },
    ],
  });
  const calls: Record<string, number> = {};
  const resume = async ({ jobId }: { scope: SchedulerScope; jobId: string }): Promise<ReconcileRedispatchResult> => {
    calls[jobId] = (calls[jobId] ?? 0) + 1;
    if (jobId === 'run-active') return { kind: 'SKIPPED_ACTIVE' };
    return { kind: 'MISSING' };
  };
  const first = await consumeRecoveredProgressJobs({ store, reconcileAndRedispatch: resume, owner: 'r1' });
  assert.equal(first.skippedActive, 1);
  assert.equal(first.deferred, 1);
  assert.equal(store.terminals.length, 0, '活动/未知均不得写终态');
  assert.equal(store.defers.some((entry) => entry.jobId === 'run-active'), false, '活动 Run 不得被退避/死信');
  // run-missing: attemptCount 1 → 退避后 2；到点后再失败达到 maxAttempts=2 → DEAD_LETTER。
  store.clock += 1_000;
  const second = await consumeRecoveredProgressJobs({ store, reconcileAndRedispatch: resume, owner: 'r2' });
  assert.equal(second.deadLettered, 1, '两次耗尽落死信');
  assert.equal(store.job('tenant-a/proj-1', 'run-missing')?.state, 'DEAD_LETTER');
  assert.equal(store.job('tenant-a/proj-1', 'run-active')?.attemptCount, 1, '持续 park 不消耗次数');
  const third = await consumeRecoveredProgressJobs({ store, reconcileAndRedispatch: resume, owner: 'r3' });
  assert.equal(third.deadLettered, 0, '死信不得再次被结算或自动重放');
  assert.equal(calls['run-missing'], 2, '死信后不再对账派发（仅 run-active 继续 park）');
  assert.equal(third.skippedActive, 1);
  assert.equal(third.considered, 1, '仅仍活动的 run-active 留在可恢复队列');
  assert.equal('replayDeadLetter' in store, false, '恢复端口不得含死信重放（禁止自动重放）');
});

test('真实终态才结算：SUCCEEDED+贡献 → COMPLETED；SUCCEEDED+零贡献 → DEGRADED；FAILED → FAILED；回执带 scope/epoch', async () => {
  const store = fakeStore({
    jobs: [
      { scope: S('tenant-a', 'proj-1'), jobId: 'run-ok' },
      { scope: S('tenant-a', 'proj-1'), jobId: 'run-zero' },
      { scope: S('tenant-b', 'proj-2'), jobId: 'run-fail' },
    ],
  });
  const resume = async ({ jobId }: { scope: SchedulerScope; jobId: string }): Promise<ReconcileRedispatchResult> => {
    if (jobId === 'run-ok') return { kind: 'RUN_SUCCEEDED', contributions: 2 };
    if (jobId === 'run-zero') return { kind: 'RUN_SUCCEEDED', contributions: 0 };
    return { kind: 'RUN_FAILED' };
  };
  const summary = await consumeRecoveredProgressJobs({ store, reconcileAndRedispatch: resume, owner: 'resume-x' });
  assert.equal(summary.settled, 3);
  const byJob = Object.fromEntries(store.terminals.map((entry) => [entry.jobId, entry.state]));
  assert.equal(byJob['run-ok'], 'COMPLETED');
  assert.equal(byJob['run-zero'], 'DEGRADED', '零贡献不得计满足');
  assert.equal(byJob['run-fail'], 'FAILED');
  const settledReceipts = summary.receipts.filter((r) => r.outcome === 'SETTLED');
  assert.equal(settledReceipts.length, 3);
  for (const receipt of settledReceipts) {
    assert.ok(receipt.scope.tenantId !== '' && receipt.scope.projectId !== '', '终态回执必须带 scope');
    assert.equal(typeof receipt.leaseEpoch, 'number', '终态回执必须带 epoch');
    assert.equal(typeof receipt.state, 'string');
  }
});

test('跨作用域：过期持有者跨项目经回收进入视野；多项目各按自身 scope 对账派发；派发异常按认领退避', async () => {
  const store = fakeStore({
    jobs: [
      { scope: S('tenant-a', 'proj-1'), jobId: 'run-a1', leaseOwner: 'dead-worker', leaseExpiresAtMs: 500 },
      { scope: S('tenant-b', 'proj-2'), jobId: 'run-b1', leaseOwner: 'dead-worker', leaseExpiresAtMs: 500 },
    ],
  });
  const seen: string[] = [];
  const resume = async ({ scope, jobId }: { scope: SchedulerScope; jobId: string }): Promise<ReconcileRedispatchResult> => {
    seen.push(`${scope.tenantId}/${scope.projectId}/${jobId}`);
    if (jobId === 'run-b1') throw Object.assign(new Error('executor busy'), { code: 'EXECUTOR_BUSY' });
    return { kind: 'DISPATCHED' };
  };
  const summary = await consumeRecoveredProgressJobs({ store, reconcileAndRedispatch: resume, owner: 'resume-cross' });
  assert.equal(summary.scopes, 2, '必须跨全部真实存在可恢复/过期租约的作用域，不只单一部署 scope');
  assert.equal(summary.reclaimed, 2, '两个跨项目过期持有者均被回收');
  assert.deepEqual(store.reclaimedCalls.sort(), ['tenant-a/proj-1', 'tenant-b/proj-2']);
  assert.deepEqual(seen.sort(), ['tenant-a/proj-1/run-a1', 'tenant-b/proj-2/run-b1']);
  assert.equal(summary.dispatched, 1);
  assert.equal(summary.deferred, 1, '派发异常进入有界退避（带认领 CAS）');
  assert.equal(store.defers.length, 1);
  assert.equal(store.defers[0]?.jobId, 'run-b1');
  assert.equal(store.defers[0]?.leaseEpoch, 4, '退避回执带认领后 epoch（回收 3 → 认领 4）');
  assert.equal(store.terminals.length, 0);
});

test('M7：PARKED（UNKNOWN/受控）归还认领不计次不退避；PERMANENT_FAILURE 直接落死信；瞬态错误仍退避', async () => {
  const store = fakeStore({
    maxAttempts: 3,
    jobs: [
      { scope: S('tenant-a', 'proj-1'), jobId: 'run-parked' },
      { scope: S('tenant-a', 'proj-1'), jobId: 'run-perm' },
      { scope: S('tenant-a', 'proj-1'), jobId: 'run-transient' },
    ],
  });
  const resume = async ({ jobId }: { scope: SchedulerScope; jobId: string }): Promise<ReconcileRedispatchResult> => {
    if (jobId === 'run-parked') return { kind: 'PARKED', reason: 'UNKNOWN' };
    if (jobId === 'run-perm') return { kind: 'PERMANENT_FAILURE', reasonCode: 'RECOVERY_RUN_NOT_FOUND' };
    throw Object.assign(new Error('busy'), { code: 'EXECUTOR_BUSY' });
  };
  const summary = await consumeRecoveredProgressJobs({ store, reconcileAndRedispatch: resume, owner: 'resume-m7' });
  assert.equal(summary.parked, 1);
  assert.equal(summary.permanentFailures, 1);
  assert.equal(summary.deadLettered, 1, '永久失败直接死信');
  assert.equal(summary.deferred, 1, '瞬态错误有界退避');
  assert.equal(summary.skippedActive, 0);
  assert.equal(store.job('tenant-a/proj-1', 'run-parked')?.attemptCount, 1, 'park 不消耗次数');
  assert.equal(store.job('tenant-a/proj-1', 'run-parked')?.leaseOwner, null);
  assert.equal(store.job('tenant-a/proj-1', 'run-parked')?.state, 'QUEUED', 'UNKNOWN 保持现状不擅结算');
  assert.equal(store.job('tenant-a/proj-1', 'run-perm')?.state, 'DEAD_LETTER');
  assert.equal(store.job('tenant-a/proj-1', 'run-transient')?.state, 'QUEUED');
  assert.deepEqual(summary.receipts.map((r) => r.outcome).sort(), ['DEAD_LETTER', 'DEFERRED', 'PARKED']);
});

test('M7：对账抛永久错误码直接死信，不无限退避', async () => {
  const store = fakeStore();
  const summary = await consumeRecoveredProgressJobs({
    store,
    reconcileAndRedispatch: async () => {
      throw Object.assign(new Error('scope'), { code: 'RECOVERY_SCOPE_MISMATCH' });
    },
    owner: 'resume-perm',
  });
  assert.equal(summary.permanentFailures, 1);
  assert.equal(summary.deadLettered, 1);
  assert.equal(summary.deferred, 0);
  assert.equal(store.job('tenant-a/proj-1', 'run-1')?.state, 'DEAD_LETTER');
});

test('EL06i 旧回收替身兼容：整拍回收抛错原样上抛可追踪不被吞，且不继续认领/派发', async () => {
  const store = fakeStore();
  const legacyCalls: string[] = [];
  store.reclaimExpiredLeases = (scope: SchedulerScope): readonly unknown[] => {
    legacyCalls.push(scopeKeyOf(scope));
    throw Object.assign(new Error('SQLITE_BUSY: legacy store locked'), { code: 'SQLITE_BUSY' });
  };
  const dispatched: string[] = [];
  await assert.rejects(
    consumeRecoveredProgressJobs({
      store,
      reconcileAndRedispatch: async ({ jobId }) => { dispatched.push(jobId); return { kind: 'DISPATCHED' }; },
      owner: 'resume-legacy',
    }),
    /SQLITE_BUSY: legacy store locked/,
  );
  assert.deepEqual(legacyCalls, ['tenant-a/proj-1']);
  assert.deepEqual(dispatched, [], '整拍抛错不得继续认领或派发');
  assert.equal(store.terminals.length, 0);
  assert.equal(store.defers.length, 0);
  assert.equal(store.reclaimedCalls.length, 0, '旧替身抛错路径不得伪造回收计数');
});
