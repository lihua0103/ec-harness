/** EL-06 M2 生产作业桥反例（非 PG）：开关两态真实调用链、启用缺端口/缺真实标识显式阻断、
 *  心跳只续租、进展只认可验证变化、零贡献 ⇒ DEGRADED（不计满足）、失败有界退避/死信、
 *  旧纪元迟到写拒绝传播。store 用同形状测试替身（生产必须注入 PgSchedulerProgressStore，
 *  禁内存兜底）；PG 行为见 scheduler-progress-pg.test.ts（只写不跑）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createJobProgressSession,
  progressOwnerOf,
  type SchedulerProgressBridge,
} from '../src/scheduling/progress-dispatch.js';
import type {
  AttemptFailureResult,
  JobProgressSnapshot,
  LeaseGrant,
  ProgressResult,
  TerminalInput,
} from '../src/scheduling/progress-lease.js';

const strictEnv = { SCHEDULER_PROGRESS_V2: '1' };
const offEnv = {};

const snapshotOf = (jobId: string, overrides: Partial<JobProgressSnapshot> = {}): JobProgressSnapshot => ({
  jobId,
  state: 'RUNNING',
  leaseOwner: 'owner',
  leaseEpoch: 1,
  leaseExpiresAt: null,
  heartbeatAt: null,
  progressSeq: 0,
  progressDigest: null,
  artifactDigest: null,
  contributionCount: 0,
  attemptCount: 1,
  nextAttemptAt: null,
  deadLetterReason: null,
  leaseTakeoverCount: 0,
  updatedAt: '2026-12-22T00:00:00.000Z',
  ...overrides,
});

interface Calls {
  registerJob: Array<[string, string]>;
  claimLease: Array<{ scope: string; jobId: string; owner: string; ttlMs?: number }>;
  beginAttempt: Array<{ jobId: string; leaseEpoch: number; idempotencyKey: string }>;
  heartbeat: Array<{ jobId: string; leaseEpoch: number }>;
  progress: Array<{ jobId: string; contributionCount?: number; artifactDigest?: string }>;
  terminal: Array<{ jobId: string; input: TerminalInput }>;
  failure: Array<{ jobId: string; reasonCode: string; maxAttempts: number; idempotencyKey: string }>;
}

const fakeBridge = (calls: Calls, overrides: Partial<SchedulerProgressBridge> = {}): SchedulerProgressBridge => ({
  scope: { tenantId: 'tenant-real', projectId: 'proj-real' },
  store: {
    registerJob(scope, jobId) {
      calls.registerJob.push([scope.tenantId, jobId]);
      return snapshotOf(jobId);
    },
    claimLease(scope, jobId, input): LeaseGrant {
      calls.claimLease.push({ scope: scope.tenantId, jobId, owner: input.owner, ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}) });
      return { jobId, owner: input.owner, leaseEpoch: 4, leaseExpiresAt: '2026-12-22T00:00:30.000Z', takeover: false, leaseTakeoverCount: 0 };
    },
    beginAttempt(scope, jobId, input) {
      calls.beginAttempt.push({ jobId, leaseEpoch: input.leaseEpoch, idempotencyKey: input.idempotencyKey });
      return { reused: false, record: { jobId, attempt: 1, idempotencyKey: input.idempotencyKey, startedAt: 'x', failedAt: null, reasonCode: null, nextAttemptAt: null, deadLettered: false } };
    },
    recordHeartbeat(scope, jobId, input) {
      calls.heartbeat.push({ jobId, leaseEpoch: input.leaseEpoch });
      return snapshotOf(jobId, { leaseEpoch: input.leaseEpoch });
    },
    recordProgress(scope, jobId, input): ProgressResult {
      calls.progress.push({ jobId, ...(input.contributionCount !== undefined ? { contributionCount: input.contributionCount } : {}), ...(input.artifactDigest !== undefined ? { artifactDigest: input.artifactDigest } : {}) });
      return { advanced: true, progressSeq: 1, progressDigest: 'digest-1', snapshot: snapshotOf(jobId) };
    },
    reportTerminal(scope, jobId, input) {
      calls.terminal.push({ jobId, input });
      return snapshotOf(jobId, { state: input.state });
    },
    recordAttemptFailure(scope, jobId, input): AttemptFailureResult {
      calls.failure.push({ jobId, reasonCode: input.reasonCode, maxAttempts: input.maxAttempts, idempotencyKey: input.idempotencyKey });
      return {
        outcome: 'RETRY_SCHEDULED', code: 'RETRY_SCHEDULED', jobId, attempt: 1, attempts: 1, reasonCode: input.reasonCode,
        delayMs: 1_000, nextAttemptAt: '2026-12-22T00:00:01.000Z',
        record: { jobId, attempt: 1, idempotencyKey: input.idempotencyKey, startedAt: 'x', failedAt: 'x', reasonCode: input.reasonCode, nextAttemptAt: '2026-12-22T00:00:01.000Z', deadLettered: false },
      };
    },
    get() { return undefined; },
    listExpiredLeases() { return []; },
    reclaimExpiredLeases() { return []; },
  },
  ...overrides,
});

const emptyCalls = (): Calls => ({ registerJob: [], claimLease: [], beginAttempt: [], heartbeat: [], progress: [], terminal: [], failure: [] });

test('V2 关闭（默认）：返回 no-op 会话，不写任何账本（旧路径保留）', () => {
  const calls = emptyCalls();
  const session = createJobProgressSession({
    env: offEnv, bridge: fakeBridge(calls), jobId: 'run-1', attemptKey: 'launch-1', owner: progressOwnerOf('worker', 'launch-1'),
  });
  assert.equal(session.enabled, false);
  session.heartbeat();
  assert.equal(session.progress({ contributionCount: 2 }), false);
  session.succeed(0);
  assert.equal(session.fail('X'), undefined);
  assert.deepEqual(calls, emptyCalls(), '关闭态不得产生任何账本写入');
});

test('V2 启用但缺 PG 端口/真实 scope/真实 job 标识：显式阻断，不回落内存账本', () => {
  assert.throws(
    () => createJobProgressSession({ env: strictEnv, jobId: 'run-1', attemptKey: 'launch-1', owner: 'owner' }),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_PROGRESS_NOT_WIRED',
  );
  const calls = emptyCalls();
  assert.throws(
    () => createJobProgressSession({
      env: strictEnv,
      bridge: fakeBridge(calls, { scope: { tenantId: '  ', projectId: '' } }),
      scope: { tenantId: '', projectId: '' },
      jobId: 'run-1', attemptKey: 'launch-1', owner: 'owner',
    }),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_SCOPE_INVALID',
  );
  assert.throws(
    () => createJobProgressSession({
      env: strictEnv, bridge: fakeBridge(calls), jobId: '', attemptKey: 'launch-1', owner: 'owner',
    }),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_JOB_IDENTITY_MISSING',
  );
  assert.equal(calls.claimLease.length, 0, '阻断发生在任何账本写入之前');
});

test('V2 启用正常链：真实 job/scope 走 register→claim→beginAttempt(幂等键)，心跳只续租，进展带真实变化', () => {
  const calls = emptyCalls();
  const session = createJobProgressSession({
    env: strictEnv,
    bridge: fakeBridge(calls),
    scope: { tenantId: 'org-real', projectId: 'proj-real' },
    jobId: 'run-real-1',
    attemptKey: 'launch-real-1',
    owner: progressOwnerOf('worker', 'launch-real-1'),
  });
  assert.equal(session.enabled, true);
  assert.equal(session.leaseEpoch, 4);
  assert.deepEqual(calls.registerJob, [['org-real', 'run-real-1']]);
  assert.deepEqual(calls.claimLease, [{ scope: 'org-real', jobId: 'run-real-1', owner: progressOwnerOf('worker', 'launch-real-1'), ttlMs: 30_000 }]);
  assert.deepEqual(calls.beginAttempt, [{ jobId: 'run-real-1', leaseEpoch: 4, idempotencyKey: 'launch-real-1' }]);
  session.heartbeat();
  assert.equal(calls.heartbeat.length, 1);
  assert.equal(calls.progress.length, 0, '心跳不得产生进展写入');
  assert.equal(session.progress({ contributionCount: 2, artifactDigest: 'a'.repeat(64) }), true);
  assert.equal(calls.progress.length, 1);
});

test('终态：零贡献 ⇒ DEGRADED（不计满足），有贡献 ⇒ COMPLETED；失败走有界退避参数', () => {
  const calls = emptyCalls();
  const bridge = fakeBridge(calls);
  const open = () => createJobProgressSession({ env: strictEnv, bridge, jobId: 'job-t', attemptKey: 'launch-t', owner: 'owner-t' });
  open().succeed(0);
  assert.equal(calls.terminal.at(-1)?.input.state, 'DEGRADED');
  open().succeed(3);
  assert.equal(calls.terminal.at(-1)?.input.state, 'COMPLETED');
  const failure = open().fail('WORKER_TIMEOUT');
  assert.equal(failure?.outcome, 'RETRY_SCHEDULED');
  const lastFailure = calls.failure.at(-1);
  assert.equal(lastFailure?.reasonCode, 'WORKER_TIMEOUT');
  assert.equal(lastFailure?.maxAttempts, 3);
  assert.equal(lastFailure?.idempotencyKey, 'launch-t');
});

test('旧纪元/租约被占：claimLease 拒绝在任何账本写入前上抛（迟到写不得进入执行）', () => {
  const calls = emptyCalls();
  const { claimLease } = fakeBridge(calls).store;
  const bridge = fakeBridge(calls, {
    store: {
      ...fakeBridge(calls).store,
      claimLease() {
        throw Object.assign(new Error('stale epoch'), { code: 'FENCE_STALE_WRITE_REJECTED' });
      },
    },
  });
  assert.equal(typeof claimLease, 'function');
  assert.throws(
    () => createJobProgressSession({ env: strictEnv, bridge, jobId: 'job-x', attemptKey: 'launch-x', owner: 'owner-x' }),
    (error: unknown) => (error as { code?: string }).code === 'FENCE_STALE_WRITE_REJECTED',
  );
  assert.equal(calls.beginAttempt.length, 0, '认领失败不得开始尝试');
  assert.equal(calls.progress.length, 0);
  assert.equal(calls.terminal.length, 0);
});

test('跨项目隔离：显式 scope（记录内真实 tenant/project）覆盖 bridge 默认 scope，且逐 run 各自传递', () => {
  const calls = emptyCalls();
  const bridge = fakeBridge(calls);
  createJobProgressSession({
    env: strictEnv, bridge,
    scope: { tenantId: 'org-a', projectId: 'proj-a' },
    jobId: 'run-a', attemptKey: 'launch-a', owner: 'owner-a',
  });
  createJobProgressSession({
    env: strictEnv, bridge,
    scope: { tenantId: 'org-b', projectId: 'proj-b' },
    jobId: 'run-b', attemptKey: 'launch-b', owner: 'owner-b',
  });
  assert.deepEqual(calls.registerJob, [['org-a', 'run-a'], ['org-b', 'run-b']]);
  assert.deepEqual(calls.claimLease.map((entry) => entry.scope), ['org-a', 'org-b']);
});

test('失败超限：recordAttemptFailure 返回 DEAD_LETTER（死信由账本落 PENDING_REPLAY，不自动重放）', () => {
  const calls = emptyCalls();
  const base = fakeBridge(calls);
  const bridge: SchedulerProgressBridge = {
    ...base,
    maxAttempts: 2,
    store: {
      ...base.store,
      recordAttemptFailure(_scope, jobId, input) {
        calls.failure.push({ jobId, reasonCode: input.reasonCode, maxAttempts: input.maxAttempts, idempotencyKey: input.idempotencyKey });
        return {
          outcome: 'DEAD_LETTER', code: 'DEAD_LETTER', jobId, attempt: 2, attempts: 2, reasonCode: input.reasonCode,
          delayMs: null, nextAttemptAt: null,
          record: { jobId, attempt: 2, idempotencyKey: input.idempotencyKey, startedAt: 'x', failedAt: 'x', reasonCode: input.reasonCode, nextAttemptAt: null, deadLettered: true },
        };
      },
    },
  };
  const session = createJobProgressSession({ env: strictEnv, bridge, jobId: 'job-dead', attemptKey: 'launch-dead', owner: 'owner-dead' });
  const outcome = session.fail('MAX_ATTEMPTS');
  assert.equal(outcome?.outcome, 'DEAD_LETTER');
  assert.equal(calls.failure.at(-1)?.maxAttempts, 2);
  assert.equal('replayDeadLetter' in base.store, false, '派发会话端口不得含死信重放');
});

test('abandon：终态只记 FAILED（不调度重试/不落死信，重试归作业自身退避）；保活只发心跳', async () => {
  const calls = emptyCalls();
  const bridge = fakeBridge(calls);
  const session = createJobProgressSession({ env: strictEnv, bridge, jobId: 'job-a', attemptKey: 'launch-a', owner: 'owner-a' });
  session.abandon('OUTCOME_FAILED');
  assert.equal(calls.terminal.at(-1)?.input.state, 'FAILED');
  assert.equal(calls.failure.length, 0, 'abandon 不得写失败退避/死信');
  const { startLeaseKeepalive } = await import('../src/scheduling/progress-dispatch.js');
  const stop = startLeaseKeepalive(session, 300);
  // 心跳间隔 = max(500, ttl/3) = 500ms：等 650ms 至少触发一次。
  await new Promise((resolve) => setTimeout(resolve, 650));
  stop();
  const heartbeatsAfterStop = calls.heartbeat.length;
  assert.ok(heartbeatsAfterStop >= 1, '保活必须只续租（心跳）');
  assert.equal(calls.progress.length, 0, '保活不得推进进展');
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(calls.heartbeat.length, heartbeatsAfterStop, 'stop 后不得再续租');
});
