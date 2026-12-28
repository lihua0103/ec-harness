/** EL-06 M1 PG 并发/重启恢复验收（只写暂不跑：本票禁 PG；由带隔离器的门禁执行
 *  `node scripts/lib/run-tests-with-d-tmp.mjs tsx --test tests/scheduler-progress-pg.test.ts`）。
 *  用例口径 = DEV-PLAN EL-06 正/反向验收：过期租约被新 worker 接管一次；旧租约持有者迟到
 *  写入被拒；心跳不推进进展；无贡献 DEGRADED 不计满足；同幂等键重启重放不重复建尝试；
 *  失败重试有上限并落死信（PENDING_REPLAY、approved_by 为空）；死信无审批不得重放、
 *  真实审批才可重放；同 outbox 事件重复派发被抑制并计数；租户/项目隔离不串号。
 *  存储为生产端口 pg/store/scheduler-progress.ts（无内存兜底）；DDL 来自
 *  pg/migrations/el-06-scheduler.sql + el-06-scheduler-progress.sql（本套件内按注册顺序应用）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  PgSchedulerDeadLetterLedger,
  PgSchedulerOutboxDedupStore,
  PgSchedulerProgressStore,
  schedulerScopedPhysicalKey,
  type SchedulerScope,
} from '../src/pg/store/scheduler-progress.js';
import { suppressDuplicateDispatch } from '../src/scheduling/dead-letter.js';
import { decideTerminalForContributions } from '../src/scheduling/progress-runtime.js';

const scope: SchedulerScope = { tenantId: 'tenant-el06', projectId: 'proj-el06' };
const otherScope: SchedulerScope = { tenantId: 'tenant-other', projectId: 'proj-el06' };

const applyEl06Migrations = (conn: PgConnection): void => {
  const migrationsDir = fileURLToPath(new URL('../pg/migrations/', import.meta.url));
  conn.exec(readFileSync(`${migrationsDir}el-06-scheduler.sql`, 'utf8'));
  conn.exec(readFileSync(`${migrationsDir}el-06-scheduler-progress.sql`, 'utf8'));
};

test('过期租约被新 worker 接管一次；旧纪元持有者迟到终态被拒', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06');
  try {
    applyEl06Migrations(conn);
    let nowMs = 1_000_000;
    const store = new PgSchedulerProgressStore(conn, { now: () => nowMs });
    store.registerJob(scope, 'job-takeover', { stepId: 'step-1' });
    const first = store.claimLease(scope, 'job-takeover', { owner: 'worker-a', ttlMs: 1_000 });
    assert.equal(first.leaseEpoch, 1);
    assert.equal(first.takeover, false);
    // 他人有效租约期内认领被拒。
    assert.throws(
      () => store.claimLease(scope, 'job-takeover', { owner: 'worker-b' }),
      (error: unknown) => (error as { code?: string }).code === 'LEASE_ACTIVE',
    );
    // 租约过期：新 worker 接管一次，纪元 +1、接管计数 +1。
    nowMs += 2_000;
    const second = store.claimLease(scope, 'job-takeover', { owner: 'worker-b', ttlMs: 1_000 });
    assert.equal(second.takeover, true);
    assert.equal(second.leaseEpoch, 2);
    assert.equal(second.leaseTakeoverCount, 1);
    // 旧 worker（epoch=1）迟到终态回报被 CAS 拒绝。
    assert.throws(
      () => store.reportTerminal(scope, 'job-takeover', { leaseEpoch: first.leaseEpoch, owner: 'worker-a', state: 'COMPLETED' }),
      (error: unknown) => (error as { code?: string }).code === 'FENCE_STALE_WRITE_REJECTED',
    );
    // 接管后的租约有效：再次认领不产生第二次接管。
    const third = store.claimLease(scope, 'job-takeover', { owner: 'worker-b' });
    assert.equal(third.takeover, false);
    assert.equal(third.leaseEpoch, 2);
    assert.equal(third.leaseTakeoverCount, 1);
  } finally {
    closeFixtureDb(conn);
  }
});

test('心跳只表示存活不推进进展；无变化进展返回 PROGRESS_UNCHANGED；无贡献终态为 DEGRADED', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06');
  try {
    applyEl06Migrations(conn);
    const store = new PgSchedulerProgressStore(conn);
    store.registerJob(scope, 'job-heartbeat');
    const grant = store.claimLease(scope, 'job-heartbeat', { owner: 'worker-h', ttlMs: 60_000 });
    store.heartbeat(scope, 'job-heartbeat', { leaseEpoch: grant.leaseEpoch, owner: 'worker-h' });
    store.heartbeat(scope, 'job-heartbeat', { leaseEpoch: grant.leaseEpoch, owner: 'worker-h' });
    const afterHeartbeats = store.get(scope, 'job-heartbeat');
    assert.equal(afterHeartbeats?.progressSeq, 0, '心跳不得推进 progressSeq');
    assert.notEqual(afterHeartbeats?.heartbeatAt, null);
    const unchanged = store.recordProgress(scope, 'job-heartbeat', {
      leaseEpoch: grant.leaseEpoch, contributionCount: 0,
    });
    assert.equal(unchanged.advanced, false);
    assert.equal(unchanged.code, 'PROGRESS_UNCHANGED');
    const advanced = store.recordProgress(scope, 'job-heartbeat', {
      leaseEpoch: grant.leaseEpoch, contributionCount: 2, artifactDigest: 'a'.repeat(64),
    });
    assert.equal(advanced.advanced, true);
    assert.equal(advanced.snapshot.progressSeq, 1);
    // 无贡献 ⇒ DEGRADED（不计满足）。
    assert.equal(decideTerminalForContributions(0), 'DEGRADED');
    const terminal = store.reportTerminal(scope, 'job-heartbeat', {
      leaseEpoch: grant.leaseEpoch, owner: 'worker-h', state: 'DEGRADED',
    });
    assert.equal(terminal.state, 'DEGRADED');
  } finally {
    closeFixtureDb(conn);
  }
});

test('重启恢复按幂等键不重复建尝试；同键重放结果不变；两次耗尽落死信（>= maxAttempts）；真实审批重放同事务复位作业且同键幂等', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06');
  try {
    applyEl06Migrations(conn);
    let nowMs = 2_000_000;
    const clock = (): number => nowMs;
    const firstProcess = new PgSchedulerProgressStore(conn, { now: clock });
    firstProcess.registerJob(scope, 'job-retry');
    const grant = firstProcess.claimLease(scope, 'job-retry', { owner: 'worker-r', ttlMs: 600_000 });
    const begin = firstProcess.beginAttempt(scope, 'job-retry', { leaseEpoch: grant.leaseEpoch, owner: 'worker-r', idempotencyKey: 'k-1' });
    assert.equal(begin.reused, false);
    assert.equal(begin.record.attempt, 1);
    // 模拟 worker 重启：同库同 schema 新建 store 实例，同幂等键重放不得重复建尝试。
    const restartedProcess = new PgSchedulerProgressStore(conn, { now: clock });
    const replay = restartedProcess.beginAttempt(scope, 'job-retry', { leaseEpoch: grant.leaseEpoch, owner: 'worker-r', idempotencyKey: 'k-1' });
    assert.equal(replay.reused, true);
    assert.equal(replay.record.attempt, 1);
    // 两次耗尽（maxAttempts=2）：第 1 次失败退避并推进作业 next_attempt_at。
    const retry1 = restartedProcess.recordAttemptFailure(scope, 'job-retry', {
      leaseEpoch: grant.leaseEpoch, owner: 'worker-r', idempotencyKey: 'k-1',
      reasonCode: 'MODEL_TIMEOUT', maxAttempts: 2, baseDelayMs: 500, maxDelayMs: 4_000,
    });
    assert.equal(retry1.outcome, 'RETRY_SCHEDULED');
    assert.equal(retry1.attempt, 1);
    assert.equal(retry1.delayMs, 500);
    const jobAfterRetry = restartedProcess.get(scope, 'job-retry');
    assert.equal(jobAfterRetry?.attemptCount, 1);
    assert.equal(jobAfterRetry?.nextAttemptAt, retry1.nextAttemptAt, '已有 attempt 失败也必须更新作业 next_attempt_at');
    // 同幂等键重放：结果不变（不新增尝试、不重算退避、不改原因码）。
    const replayFailure = restartedProcess.recordAttemptFailure(scope, 'job-retry', {
      leaseEpoch: grant.leaseEpoch, owner: 'worker-r', idempotencyKey: 'k-1',
      reasonCode: 'OTHER_REASON', maxAttempts: 2, baseDelayMs: 500, maxDelayMs: 4_000,
    });
    assert.equal(replayFailure.outcome, 'RETRY_SCHEDULED');
    assert.equal(replayFailure.attempt, 1);
    assert.equal(replayFailure.reasonCode, 'MODEL_TIMEOUT');
    assert.equal(replayFailure.nextAttemptAt, retry1.nextAttemptAt);
    assert.equal(restartedProcess.get(scope, 'job-retry')?.nextAttemptAt, retry1.nextAttemptAt);
    // 第 2 次尝试（新幂等键）失败：attempt=2 >= maxAttempts=2 → 死信（两次耗尽）。
    nowMs += 600;
    const begin2 = restartedProcess.beginAttempt(scope, 'job-retry', { leaseEpoch: grant.leaseEpoch, owner: 'worker-r', idempotencyKey: 'k-2' });
    assert.equal(begin2.reused, false);
    assert.equal(begin2.record.attempt, 2);
    const dead = restartedProcess.recordAttemptFailure(scope, 'job-retry', {
      leaseEpoch: grant.leaseEpoch, owner: 'worker-r', idempotencyKey: 'k-2',
      reasonCode: 'MODEL_TIMEOUT', maxAttempts: 2, baseDelayMs: 500, maxDelayMs: 4_000,
    });
    assert.equal(dead.outcome, 'DEAD_LETTER');
    assert.equal(dead.attempt, 2);
    const deadJob = restartedProcess.get(scope, 'job-retry');
    assert.equal(deadJob?.state, 'DEAD_LETTER');
    assert.equal(deadJob?.attemptCount, 2);
    assert.equal(deadJob?.nextAttemptAt, null);
    const ledger = new PgSchedulerDeadLetterLedger(conn, { now: clock });
    const listed = ledger.listDeadLetters(scope);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.jobId, 'job-retry');
    assert.equal(listed[0]?.status, 'PENDING_REPLAY');
    assert.equal(listed[0]?.approvedBy, null);
    // 死信不得被自动/无审批重放；仅非空姓名不足以放行（须经真实授权校验器确认，M2）。
    const authorize = (approval: { approvedBy: string; approvalRef?: string }): boolean =>
      approval.approvalRef === 'approval-real-001';
    assert.throws(
      () => ledger.replayDeadLetter(scope, { jobId: 'job-retry', approval: { approvedBy: '  ', approvalRef: 'approval-real-001' } }, authorize),
      (error: unknown) => (error as { code?: string }).code === 'DEAD_LETTER_REPLAY_NOT_PERMITTED',
    );
    assert.throws(
      () => ledger.replayDeadLetter(scope, { jobId: 'job-retry', approval: { approvedBy: 'operator-1' } }, authorize),
      (error: unknown) => (error as { code?: string }).code === 'DEAD_LETTER_REPLAY_NOT_PERMITTED',
    );
    assert.throws(
      () => ledger.replayDeadLetter(scope, { jobId: 'job-retry', approval: { approvedBy: 'operator-1', approvalRef: 'forged-ref' } }, authorize),
      (error: unknown) => (error as { code?: string }).code === 'DEAD_LETTER_REPLAY_NOT_PERMITTED',
    );
    const beforeReplay = restartedProcess.get(scope, 'job-retry');
    assert.equal(beforeReplay?.state, 'DEAD_LETTER', '审批反例不得改动作业或死信');
    assert.equal(new PgSchedulerDeadLetterLedger(conn, { now: clock }).listDeadLetters(scope)[0]?.status, 'PENDING_REPLAY');
    // 真实审批重放：同一事务复位作业（state=QUEUED、清死信原因与租约、纪元 +1）并留审计。
    const replayed = ledger.replayDeadLetter(
      scope, { jobId: 'job-retry', approval: { approvedBy: 'operator-1', approvalRef: 'approval-real-001' } }, authorize,
    );
    assert.equal(replayed.status, 'REPLAYED');
    assert.equal(replayed.approvedBy, 'operator-1');
    assert.notEqual(replayed.replayedAt, null);
    const resetJob = restartedProcess.get(scope, 'job-retry');
    assert.equal(resetJob?.state, 'QUEUED');
    assert.equal(resetJob?.deadLetterReason, null);
    assert.equal(resetJob?.leaseOwner, null);
    assert.notEqual(resetJob?.nextAttemptAt, null);
    assert.equal(resetJob?.leaseEpoch, (beforeReplay?.leaseEpoch ?? 0) + 1);
    // 同审批键重放幂等：原样返回，不重复复位、不改 replayed_at。
    const again = ledger.replayDeadLetter(
      scope, { jobId: 'job-retry', approval: { approvedBy: 'operator-1', approvalRef: 'approval-real-001' } }, authorize,
    );
    assert.equal(again.replayedAt, replayed.replayedAt);
    assert.equal(restartedProcess.get(scope, 'job-retry')?.leaseEpoch, (beforeReplay?.leaseEpoch ?? 0) + 1);
    // 换审批人重放已重放死信仍拒绝。
    assert.throws(
      () => ledger.replayDeadLetter(scope, { jobId: 'job-retry', approval: { approvedBy: 'operator-2', approvalRef: 'approval-real-001' } }, authorize),
      (error: unknown) => (error as { code?: string }).code === 'DEAD_LETTER_REPLAY_NOT_PERMITTED',
    );
    // 复位后的作业可被新 worker 接管并按新纪元继续尝试（attempt=3 不撞主键）。
    const newGrant = restartedProcess.claimLease(scope, 'job-retry', { owner: 'worker-new', ttlMs: 60_000 });
    assert.equal(newGrant.leaseEpoch, (beforeReplay?.leaseEpoch ?? 0) + 2);
    const nextAttempt = restartedProcess.beginAttempt(scope, 'job-retry', {
      leaseEpoch: newGrant.leaseEpoch, owner: 'worker-new', idempotencyKey: 'k-3',
    });
    assert.equal(nextAttempt.record.attempt, 3);
  } finally {
    closeFixtureDb(conn);
  }
});

test('过期租约真实接管（M3）：纪元 +1/清持有者/接管计数 +1，只接管一次，旧纪元迟到写拒，同业务幂等键续跑不重复建尝试', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06');
  try {
    applyEl06Migrations(conn);
    let nowMs = 5_000_000;
    const clock = (): number => nowMs;
    const store = new PgSchedulerProgressStore(conn, { now: clock });
    store.registerJob(scope, 'job-reclaim');
    const grant = store.claimLease(scope, 'job-reclaim', { owner: 'worker-old', ttlMs: 1_000 });
    const begin = store.beginAttempt(scope, 'job-reclaim', { leaseEpoch: grant.leaseEpoch, owner: 'worker-old', idempotencyKey: 'biz-key-1' });
    assert.equal(begin.reused, false);
    nowMs += 2_000;
    const reclaimed = store.reclaimExpiredLeases(scope);
    assert.deepEqual(reclaimed, [{
      jobId: 'job-reclaim', fromEpoch: grant.leaseEpoch, newEpoch: grant.leaseEpoch + 1, unfinishedAttemptKey: 'biz-key-1',
    }]);
    const afterReclaim = store.get(scope, 'job-reclaim');
    assert.equal(afterReclaim?.leaseOwner, null);
    assert.equal(afterReclaim?.leaseEpoch, grant.leaseEpoch + 1);
    assert.equal(afterReclaim?.leaseTakeoverCount, 1);
    // M4：回收同时写耐久待恢复记录（state=QUEUED + next_attempt_at），供真实派发端续派。
    assert.equal(afterReclaim?.state, 'QUEUED');
    assert.notEqual(afterReclaim?.nextAttemptAt, null);
    // 同一过期只接管一次：已清持有者后再次回收为空。
    assert.deepEqual(store.reclaimExpiredLeases(scope), []);
    // 旧纪元持有者迟到写被纪元 CAS 拒（产生任何新业务副作用前）。
    assert.throws(
      () => store.reportTerminal(scope, 'job-reclaim', { leaseEpoch: grant.leaseEpoch, owner: 'worker-old', state: 'COMPLETED' }),
      (error: unknown) => (error as { code?: string }).code === 'FENCE_STALE_WRITE_REJECTED',
    );
    // 新 worker 取得新纪元，按回收返回的同一业务幂等键续跑：attempt 复用，不重复建记录。
    const resumed = store.claimLease(scope, 'job-reclaim', { owner: 'worker-new', ttlMs: 60_000 });
    assert.equal(resumed.leaseEpoch, grant.leaseEpoch + 2);
    const replay = store.beginAttempt(scope, 'job-reclaim', {
      leaseEpoch: resumed.leaseEpoch, owner: 'worker-new', idempotencyKey: reclaimed[0]!.unfinishedAttemptKey ?? 'biz-key-1',
    });
    assert.equal(replay.reused, true);
    assert.equal(replay.record.attempt, 1);
    // 跨项目隔离：其他 scope 回收不到本 scope 的作业。
    assert.deepEqual(store.reclaimExpiredLeases(otherScope), []);
    // 新纪元可正常写终态。
    assert.equal(
      store.reportTerminal(scope, 'job-reclaim', { leaseEpoch: resumed.leaseEpoch, owner: 'worker-new', state: 'COMPLETED' }).state,
      'COMPLETED',
    );
  } finally {
    closeFixtureDb(conn);
  }
});

test('M5 可恢复队列：跨项目枚举回收留下的 QUEUED 耐久行；失败有界退避到 PENDING_REPLAY 死信后不再可恢复', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06');
  try {
    applyEl06Migrations(conn);
    let nowMs = 7_000_000;
    const clock = (): number => nowMs;
    const store = new PgSchedulerProgressStore(conn, { now: clock });
    const scopeB: SchedulerScope = { tenantId: 'tenant-b', projectId: 'proj-b' };
    // 两个真实项目各造一条回收留下的耐久恢复行。
    for (const [target, jobId] of [[scope, 'job-rec-a'], [scopeB, 'job-rec-b']] as const) {
      store.registerJob(target, jobId);
      const grant = store.claimLease(target, jobId, { owner: 'worker-old', ttlMs: 1_000 });
      store.beginAttempt(target, jobId, { leaseEpoch: grant.leaseEpoch, owner: 'worker-old', idempotencyKey: `biz:${jobId}` });
    }
    nowMs += 2_000;
    assert.equal(store.reclaimExpiredLeases(scope).length, 1);
    assert.equal(store.reclaimExpiredLeases(scopeB).length, 1);
    const scopes = store.listRecoverableScopes();
    assert.deepEqual(scopes.map((item) => `${item.tenantId}/${item.projectId}`).sort(), ['tenant-el06/proj-el06', 'tenant-b/proj-b'].sort());
    const jobsA = store.listRecoverableJobs(scope);
    assert.equal(jobsA.length, 1);
    assert.equal(jobsA[0]?.jobId, 'job-rec-a');
    assert.equal(jobsA[0]?.unfinishedAttemptKey, 'biz:job-rec-a');
    // 有界退避（M6 同口径 >= maxAttempts）：attemptCount 1 → 第 2 次尝试退避、第 3 次达到 maxAttempts=3 落死信。
    const first = store.deferRecoveredJob(scope, 'job-rec-a', { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 4_000 });
    assert.equal(first.outcome, 'RETRY_SCHEDULED');
    assert.deepEqual(first.scope, scope);
    const second = store.deferRecoveredJob(scope, 'job-rec-a', { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 4_000 });
    assert.equal(second.outcome, 'DEAD_LETTER');
    assert.equal(store.get(scope, 'job-rec-a')?.state, 'DEAD_LETTER');
    const deadLetters = new PgSchedulerDeadLetterLedger(conn, { now: clock }).listDeadLetters(scope);
    assert.equal(deadLetters.length, 1);
    assert.equal(deadLetters[0]?.status, 'PENDING_REPLAY');
    assert.equal(deadLetters[0]?.approvedBy, null, '自动落死信不得带审批人，禁止自动重放');
    // 死信不再属于可恢复行；另一项目行不受影响。
    assert.equal(store.listRecoverableJobs(scope).length, 0);
    assert.equal(store.listRecoverableJobs(scopeB).length, 1);
    // 跨项目隔离：scope 查不到 scopeB 行的恢复操作。
    assert.throws(
      () => store.deferRecoveredJob(scope, 'job-rec-b', { maxAttempts: 3 }),
      (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_JOB_NOT_FOUND',
    );
  } finally {
    closeFixtureDb(conn);
  }
});

test('M6：跨项目过期持有者经可见 scope 枚举并回收；恢复 CAS 认领胜者唯一、败者不计次、过期认领可再接管', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06');
  try {
    applyEl06Migrations(conn);
    let nowMs = 9_000_000;
    const clock = (): number => nowMs;
    const store = new PgSchedulerProgressStore(conn, { now: clock });
    const scopeB: SchedulerScope = { tenantId: 'tenant-b', projectId: 'proj-b' };
    // 两个项目各一条：持有者已死但租约过期（M5 只枚举无主行会漏掉）。
    for (const [target, jobId] of [[scope, 'job-exp-a'], [scopeB, 'job-exp-b']] as const) {
      store.registerJob(target, jobId);
      const grant = store.claimLease(target, jobId, { owner: 'dead-worker', ttlMs: 1_000 });
      store.beginAttempt(target, jobId, { leaseEpoch: grant.leaseEpoch, owner: 'dead-worker', idempotencyKey: `biz:${jobId}` });
    }
    nowMs += 2_000;
    assert.deepEqual(
      store.listRecoverableScopes().map((item) => `${item.tenantId}/${item.projectId}`).sort(),
      ['tenant-b/proj-b', 'tenant-el06/proj-el06'].sort(),
      '跨项目过期持有者必须进入可见 scope 枚举',
    );
    assert.equal(store.reclaimExpiredLeases(scope).length, 1);
    assert.equal(store.reclaimExpiredLeases(scopeB).length, 1);
    assert.deepEqual(store.listRecoverableScopes().map((item) => `${item.tenantId}/${item.projectId}`).sort(), ['tenant-b/proj-b', 'tenant-el06/proj-el06'].sort());
    // 持久 CAS 认领：胜者唯一，并发败者 NOT_RECOVERABLE（不计次、不改行）。
    const first = store.claimRecoverableJob(scope, 'job-exp-a', { owner: 'resume-A', ttlMs: 5_000 });
    assert.equal(first.outcome, 'CLAIMED');
    if (first.outcome !== 'CLAIMED') throw new Error('expected CLAIMED');
    assert.equal(first.unfinishedAttemptKey, 'biz:job-exp-a');
    const loser = store.claimRecoverableJob(scope, 'job-exp-a', { owner: 'resume-B', ttlMs: 5_000 });
    assert.deepEqual(loser, { outcome: 'NOT_RECOVERABLE', jobId: 'job-exp-a', reason: 'HELD' });
    const held = store.get(scope, 'job-exp-a');
    assert.equal(held?.leaseOwner, 'resume-A');
    assert.equal(held?.attemptCount, 1);
    // 归还认领（park）：只清租约、不消耗次数；只有认领者可归还。
    assert.equal(store.releaseRecoverableClaim(scope, 'job-exp-a', { owner: 'resume-B', leaseEpoch: first.leaseEpoch }), false);
    assert.equal(store.releaseRecoverableClaim(scope, 'job-exp-a', { owner: 'resume-A', leaseEpoch: first.leaseEpoch }), true);
    const parked = store.get(scope, 'job-exp-a');
    assert.equal(parked?.leaseOwner, null);
    assert.equal(parked?.attemptCount, 1, 'park 不消耗尝试次数');
    // 崩溃遗留：认领租约过期后可被下一拍重新认领（不永久阻塞）。
    const crashClaim = store.claimRecoverableJob(scope, 'job-exp-a', { owner: 'resume-crashed', ttlMs: 1_000 });
    assert.equal(crashClaim.outcome, 'CLAIMED');
    nowMs += 2_000;
    const recovered = store.claimRecoverableJob(scope, 'job-exp-a', { owner: 'resume-next', ttlMs: 5_000 });
    assert.equal(recovered.outcome, 'CLAIMED');
    // 终态按认领纪元 CAS：旧纪元迟到回报被拒。
    assert.throws(
      () => store.reportTerminal(scope, 'job-exp-a', {
        leaseEpoch: first.leaseEpoch, owner: 'resume-A', state: 'COMPLETED',
      }),
      (error: unknown) => (error as { code?: string }).code === 'FENCE_STALE_WRITE_REJECTED',
    );
    if (recovered.outcome !== 'CLAIMED') throw new Error('expected CLAIMED');
    const terminal = store.reportTerminal(scope, 'job-exp-a', {
      leaseEpoch: recovered.leaseEpoch, owner: 'resume-next', state: 'COMPLETED',
    });
    assert.equal(terminal.state, 'COMPLETED');
    assert.equal(terminal.leaseEpoch, recovered.leaseEpoch);
    // 跨项目隔离：scope 查不到/认领不到其他项目作业（缺失即抛 SCHEDULER_JOB_NOT_FOUND）。
    assert.throws(
      () => store.claimRecoverableJob(scope, 'job-exp-b', { owner: 'resume-A' }),
      (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_JOB_NOT_FOUND',
    );
  } finally {
    closeFixtureDb(conn);
  }
});

test('同 outbox 事件重放两次只产生一次副作用并计数抑制；租户/项目隔离不串号', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06');
  try {
    applyEl06Migrations(conn);
    const dedup = new PgSchedulerOutboxDedupStore(conn, scope);
    const dispatched: string[] = [];
    const event = { eventId: 'evt-1', eventType: 'run.dispatch', aggregateId: 'run-1' };
    const first = suppressDuplicateDispatch(dedup, event, (target) => {
      dispatched.push(target.eventId);
      return 'ok';
    });
    assert.equal(first.dispatched, true);
    assert.equal(first.suppressed, false);
    const second = suppressDuplicateDispatch(dedup, event, () => {
      dispatched.push('must-not-run');
      return 'bad';
    });
    assert.equal(second.suppressed, true);
    assert.equal(second.code, 'OUTBOX_DUPLICATE_SUPPRESSED');
    assert.deepEqual(dispatched, ['evt-1'], '重复派发不得再次触发副作用');
    assert.equal(dedup.outboxDedupFind('evt-1')?.suppressionCount, 1);
    // 租户/项目隔离：其他 scope 查不到本 scope 的作业与去重账。
    const store = new PgSchedulerProgressStore(conn);
    store.registerJob(scope, 'job-isolated');
    assert.notEqual(store.get(scope, 'job-isolated'), undefined);
    assert.equal(store.get(otherScope, 'job-isolated'), undefined);
    assert.equal(new PgSchedulerOutboxDedupStore(conn, otherScope).outboxDedupFind('evt-1'), undefined);
  } finally {
    closeFixtureDb(conn);
  }
});

const insertDeadLetterRow = (
  conn: PgConnection,
  tenantId: string,
  projectId: string,
  physicalJobId: string,
  reasonCode: string,
): void => {
  conn.prepare(
    `INSERT INTO scheduler_dead_letters(tenant_id,project_id,job_id,attempts,reason_code,first_failed_at,last_failed_at,status,approved_by,replayed_at)
     VALUES(?,?,?,1,?,'2026-12-23T00:00:00.000Z','2026-12-23T00:00:00.000Z','PENDING_REPLAY',NULL,NULL)`,
  ).run(tenantId, projectId, physicalJobId, reasonCode);
};

test('EL06d 死信跨租户/跨项目同 jobId 不互占键：各自落账、列表只读本域、审批只影响本域', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06d');
  try {
    applyEl06Migrations(conn);
    let nowMs = 11_000_000;
    const clock = (): number => nowMs;
    const store = new PgSchedulerProgressStore(conn, { now: clock });
    const ledger = new PgSchedulerDeadLetterLedger(conn, { now: clock });
    const scopeC: SchedulerScope = { tenantId: 'tenant-el06', projectId: 'proj-other' };
    for (const target of [scope, otherScope, scopeC]) {
      store.registerJob(target, 'job-shared');
      const grant = store.claimLease(target, 'job-shared', { owner: 'w-old', ttlMs: 1_000 });
      store.beginAttempt(target, 'job-shared', { leaseEpoch: grant.leaseEpoch, owner: 'w-old', idempotencyKey: 'biz-shared' });
      nowMs += 2_000;
      store.reclaimExpiredLeases(target);
      const dead = store.deferRecoveredJob(target, 'job-shared', { maxAttempts: 1 });
      assert.equal(dead.outcome, 'DEAD_LETTER');
    }
    for (const target of [scope, otherScope, scopeC]) {
      const rows = ledger.listDeadLetters(target);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.jobId, 'job-shared', '对外必须返回原逻辑 ID');
      assert.equal(rows[0]?.status, 'PENDING_REPLAY');
    }
    const physical = conn.prepare(
      'SELECT job_id FROM scheduler_dead_letters WHERE tenant_id=? AND project_id=?',
    ).get(scope.tenantId, scope.projectId);
    assert.notEqual(String(physical?.job_id), 'job-shared', '物理键必须域化，不得把原 ID 直接当全局主键');
    const authorize = (approval: { approvedBy: string; approvalRef?: string }): boolean => approval.approvalRef === 'ref-el06d';
    const replayed = ledger.replayDeadLetter(scope, { jobId: 'job-shared', approval: { approvedBy: 'op-1', approvalRef: 'ref-el06d' } }, authorize);
    assert.equal(replayed.status, 'REPLAYED');
    assert.equal(replayed.jobId, 'job-shared');
    assert.equal(ledger.listDeadLetters(otherScope)[0]?.status, 'PENDING_REPLAY');
    assert.equal(ledger.listDeadLetters(scopeC)[0]?.status, 'PENDING_REPLAY');
    assert.equal(ledger.dismissDeadLetter(otherScope, { jobId: 'job-shared' }).status, 'DISMISSED');
    assert.equal(ledger.listDeadLetters(scope)[0]?.status, 'REPLAYED');
  } finally {
    closeFixtureDb(conn);
  }
});

test('EL06d outbox 去重跨租户/跨项目同 eventId 不互占键：各自首次派发、抑制计数独立、物理键域化', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06d');
  try {
    applyEl06Migrations(conn);
    const scopeC: SchedulerScope = { tenantId: 'tenant-el06', projectId: 'proj-other' };
    const dedups = [scope, otherScope, scopeC].map((target) => new PgSchedulerOutboxDedupStore(conn, target));
    const event = { eventId: 'evt-shared', eventType: 'run.dispatch', aggregateId: 'run-shared' };
    for (const dedup of dedups) {
      assert.equal(dedup.outboxDedupInsert({
        ...event, recordedAt: '2026-12-23T00:00:00.000Z', suppressionCount: 0, lastSuppressedAt: null,
      }), true);
      assert.equal(dedup.outboxDedupFind('evt-shared')?.eventId, 'evt-shared');
    }
    assert.equal(dedups[0]!.outboxDedupInsert({
      ...event, recordedAt: '2026-12-23T00:00:00.000Z', suppressionCount: 0, lastSuppressedAt: null,
    }), false);
    const first = suppressDuplicateDispatch(dedups[0]!, event, () => 'ok');
    assert.equal(first.suppressed, true, '同域已有行必须抑制，不得因其他域占键而误派发');
    assert.equal(dedups[0]!.outboxDedupFind('evt-shared')?.suppressionCount, 1);
    assert.equal(dedups[1]!.outboxDedupFind('evt-shared')?.suppressionCount, 0);
    assert.equal(dedups[2]!.outboxDedupFind('evt-shared')?.suppressionCount, 0);
    const rows = conn.prepare('SELECT event_id FROM scheduler_outbox_dedup').all();
    assert.equal(rows.length, 3);
    assert.equal(rows.some((row) => String(row.event_id) === 'evt-shared'), false, '新行物理键必须域化');
  } finally {
    closeFixtureDb(conn);
  }
});

test('EL06d 同域非空历史行兼容：复用原始键不重复插行、解码原 ID；空域行不读；伪前缀逻辑 ID 往返', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06d');
  try {
    applyEl06Migrations(conn);
    insertDeadLetterRow(conn, scope.tenantId, scope.projectId, 'job-legacy', 'LEGACY_FAIL');
    // 死信账物理主键仍是单列全局 job_id（EL-06d：域隔离靠域化物理键，不改编目键），
    // 空域历史行与本域历史行不可能同物理键并存，夹具用不同 ID 只验证「空域行不读」。
    insertDeadLetterRow(conn, '', '', 'job-legacy-empty-scope', 'EMPTY_SCOPE');
    const ledger = new PgSchedulerDeadLetterLedger(conn);
    const listed = ledger.listDeadLetters(scope);
    assert.equal(listed.length, 1, '空域历史行不得被本域读到');
    assert.equal(listed[0]?.jobId, 'job-legacy');
    assert.equal(listed[0]?.reasonCode, 'LEGACY_FAIL');
    const recorded = ledger.recordDeadLetter(scope, { jobId: 'job-legacy', attempts: 2, reasonCode: 'NEW_ATTEMPT' });
    assert.equal(recorded.jobId, 'job-legacy');
    assert.equal(recorded.reasonCode, 'LEGACY_FAIL');
    assert.equal(
      Number(conn.prepare('SELECT COUNT(*) AS c FROM scheduler_dead_letters WHERE tenant_id=? AND project_id=?')
        .get(scope.tenantId, scope.projectId)?.c),
      1,
    );
    assert.equal(ledger.dismissDeadLetter(scope, { jobId: 'job-legacy' }).status, 'DISMISSED');
    conn.prepare(
      `INSERT INTO scheduler_outbox_dedup(tenant_id,project_id,event_id,event_type,aggregate_id,recorded_at,suppression_count,last_suppressed_at)
       VALUES(?,?,?,?,?,?,0,NULL)`,
    ).run(scope.tenantId, scope.projectId, 'evt-legacy', 'legacy.type', null, '2026-12-23T00:00:00.000Z');
    const dedup = new PgSchedulerOutboxDedupStore(conn, scope);
    assert.equal(dedup.outboxDedupInsert({
      eventId: 'evt-legacy', eventType: 'legacy.type', recordedAt: '2026-12-23T00:00:00.000Z', suppressionCount: 0, lastSuppressedAt: null,
    }), false);
    assert.equal(dedup.outboxDedupFind('evt-legacy')?.eventId, 'evt-legacy');
    const suppressed = suppressDuplicateDispatch(dedup, { eventId: 'evt-legacy', eventType: 'legacy.type' }, () => 'must-not');
    assert.equal(suppressed.suppressed, true);
    assert.equal(
      Number(conn.prepare('SELECT suppression_count FROM scheduler_outbox_dedup WHERE tenant_id=? AND project_id=? AND event_id=?')
        .get(scope.tenantId, scope.projectId, 'evt-legacy')?.suppression_count),
      1,
      '抑制计数必须累加到历史原始行，不新插域化行',
    );
    const weird: SchedulerScope = { tenantId: 'tenant-weird', projectId: 'proj-weird' };
    const weirdId = 'el06d:v1:tenant-weird:proj-weird:leaf';
    const weirdLedger = new PgSchedulerDeadLetterLedger(conn);
    const weirdRow = weirdLedger.recordDeadLetter(weird, { jobId: weirdId, attempts: 1, reasonCode: 'WEIRD' });
    assert.equal(weirdRow.jobId, weirdId);
    assert.equal(weirdLedger.listDeadLetters(weird)[0]?.jobId, weirdId);
    assert.equal(weirdLedger.listDeadLetters(weird)[0]?.reasonCode, 'WEIRD');
    const weirdDedup = new PgSchedulerOutboxDedupStore(conn, weird);
    assert.equal(weirdDedup.outboxDedupInsert({
      eventId: weirdId, eventType: 'x', recordedAt: '2026-12-23T00:00:00.000Z', suppressionCount: 0, lastSuppressedAt: null,
    }), true);
    assert.equal(weirdDedup.outboxDedupFind(weirdId)?.eventId, weirdId);
  } finally {
    closeFixtureDb(conn);
  }
});

test('EL06d 歧义与伪键反例：同域历史原始行与域化行并存拒绝；跨域伪前缀行不读；重放失败事务回滚', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06d');
  try {
    applyEl06Migrations(conn);
    const ambig: SchedulerScope = { tenantId: 'tenant-ambig', projectId: 'proj-ambig' };
    insertDeadLetterRow(conn, ambig.tenantId, ambig.projectId, 'job-ambig', 'LEGACY_RAW');
    insertDeadLetterRow(conn, ambig.tenantId, ambig.projectId, schedulerScopedPhysicalKey(ambig, 'job-ambig'), 'SCOPED');
    const ledger = new PgSchedulerDeadLetterLedger(conn);
    assert.throws(
      () => ledger.listDeadLetters(ambig),
      (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_SCOPE_KEY_CONFLICT',
    );
    assert.throws(
      () => ledger.recordDeadLetter(ambig, { jobId: 'job-ambig', attempts: 1, reasonCode: 'X' }),
      (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_SCOPE_KEY_CONFLICT',
    );
    assert.throws(
      () => ledger.dismissDeadLetter(ambig, { jobId: 'job-ambig' }),
      (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_SCOPE_KEY_CONFLICT',
    );
    assert.throws(
      () => ledger.replayDeadLetter(
        ambig, { jobId: 'job-ambig', approval: { approvedBy: 'op', approvalRef: 'ref' } }, () => true,
      ),
      (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_SCOPE_KEY_CONFLICT',
    );
    const forgedScope: SchedulerScope = { tenantId: 'tenant-forged', projectId: 'proj-forged' };
    const crossKey = schedulerScopedPhysicalKey({ tenantId: 'tenant-other', projectId: 'proj-other' }, 'job-forged');
    insertDeadLetterRow(conn, forgedScope.tenantId, forgedScope.projectId, crossKey, 'FORGED');
    // EL-06e：解出域与行域不一致的历史恰似前缀键按原始键返回，不阻断本域读取（行域仍受 WHERE 限定）。
    assert.equal(ledger.listDeadLetters(forgedScope)[0]?.jobId, crossKey);
    conn.prepare(
      `INSERT INTO scheduler_outbox_dedup(tenant_id,project_id,event_id,event_type,aggregate_id,recorded_at,suppression_count,last_suppressed_at)
       VALUES(?,?,?,?,?,?,0,NULL)`,
    ).run(forgedScope.tenantId, forgedScope.projectId, crossKey, 'forged.type', null, '2026-12-23T00:00:00.000Z');
    const forgedDedup = new PgSchedulerOutboxDedupStore(conn, forgedScope);
    assert.equal(forgedDedup.outboxDedupFind('job-forged'), undefined, '跨域伪前缀行不得按原 ID 读出');
    const rollbackScope: SchedulerScope = { tenantId: 'tenant-rb', projectId: 'proj-rb' };
    const store = new PgSchedulerProgressStore(conn);
    store.registerJob(rollbackScope, 'job-rb');
    ledger.recordDeadLetter(rollbackScope, { jobId: 'job-rb', attempts: 1, reasonCode: 'MANUAL' });
    assert.throws(
      () => ledger.replayDeadLetter(
        rollbackScope, { jobId: 'job-rb', approval: { approvedBy: 'op', approvalRef: 'ref-rb' } }, () => true,
      ),
      (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_JOB_STATE_INVALID',
    );
    assert.equal(ledger.listDeadLetters(rollbackScope)[0]?.status, 'PENDING_REPLAY', '失败必须整体回滚，死信不得停在 REPLAYED');
    assert.equal(store.get(rollbackScope, 'job-rb')?.state, 'QUEUED');
  } finally {
    closeFixtureDb(conn);
  }
});

test('EL06e 尝试账跨租户/跨项目同 jobId 与同幂等键不互占键：attempt/幂等键按域独立，jobs 保持逻辑 ID', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06e');
  try {
    applyEl06Migrations(conn);
    const store = new PgSchedulerProgressStore(conn);
    const scopeC: SchedulerScope = { tenantId: 'tenant-el06', projectId: 'proj-other' };
    for (const target of [scope, otherScope, scopeC]) {
      store.registerJob(target, 'job-shared-att');
      const grant = store.claimLease(target, 'job-shared-att', { owner: 'w', ttlMs: 60_000 });
      const begin = store.beginAttempt(target, 'job-shared-att', {
        leaseEpoch: grant.leaseEpoch, owner: 'w', idempotencyKey: 'k-shared',
      });
      assert.equal(begin.reused, false);
      assert.equal(begin.record.attempt, 1, '各域都从 attempt=1 开始，不因其他域占键冲突');
      const replay = store.beginAttempt(target, 'job-shared-att', {
        leaseEpoch: grant.leaseEpoch, owner: 'w', idempotencyKey: 'k-shared',
      });
      assert.equal(replay.reused, true);
      const second = store.beginAttempt(target, 'job-shared-att', {
        leaseEpoch: grant.leaseEpoch, owner: 'w', idempotencyKey: 'k-shared-2',
      });
      assert.equal(second.reused, false);
      assert.equal(second.record.attempt, 2);
    }
    const attemptJobs = conn.prepare('SELECT job_id FROM scheduler_job_attempts ORDER BY job_id').all()
      .map((row) => String(row.job_id));
    assert.equal(attemptJobs.length, 6);
    assert.equal(new Set(attemptJobs).size, 3, '三个域各一条域化物理 job_id，同域多 attempt 共用一个物理键');
    assert.equal(attemptJobs.includes('job-shared-att'), false, '尝试账物理键必须域化');
    const jobJobs = conn.prepare('SELECT job_id FROM scheduler_jobs ORDER BY job_id').all()
      .map((row) => String(row.job_id));
    assert.deepEqual(jobJobs, ['job-shared-att', 'job-shared-att', 'job-shared-att'], 'scheduler_jobs 保持逻辑 ID 不变');
  } finally {
    closeFixtureDb(conn);
  }
});

test('EL06e 明确域历史多 attempt 兼容：不按歧义拒绝，复用原始物理键延续 attempt 序列，跨域不读', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06e');
  try {
    applyEl06Migrations(conn);
    let nowMs = 15_000_000;
    const clock = (): number => nowMs;
    const store = new PgSchedulerProgressStore(conn, { now: clock });
    store.registerJob(scope, 'job-legacy-att');
    conn.prepare('UPDATE scheduler_jobs SET attempt_count=2 WHERE tenant_id=? AND project_id=? AND job_id=?')
      .run(scope.tenantId, scope.projectId, 'job-legacy-att');
    const insertLegacyAttempt = (attempt: number, key: string, failed: boolean): void => {
      conn.prepare(
        `INSERT INTO scheduler_job_attempts(tenant_id,project_id,job_id,attempt,idempotency_key,lease_owner,lease_epoch,started_at,failed_at,reason_code,next_attempt_at,dead_lettered)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,FALSE)`,
      ).run(scope.tenantId, scope.projectId, 'job-legacy-att', attempt, key, 'old-worker', 1,
        '2026-12-23T00:00:00.000Z', failed ? '2026-12-23T00:00:01.000Z' : null, failed ? 'LEGACY_FAIL' : null,
        failed ? '2026-12-23T00:00:02.000Z' : null);
    };
    insertLegacyAttempt(1, 'legacy-k1', true);
    insertLegacyAttempt(2, 'legacy-k2', false);
    // EL06f：全局 PK(job_id,attempt)/UNIQUE(job_id,idempotency_key) 不含域列，跨域夹具必须使用
    // 可构造的不同 attempt 与 key（同逻辑 jobId 跨域不串由本域谓词与谱系解析保证，不靠复写全局键）。
    conn.prepare(
      'INSERT INTO scheduler_job_attempts(tenant_id,project_id,job_id,attempt,idempotency_key,started_at) VALUES(?,?,?,?,?,?)',
    ).run(otherScope.tenantId, otherScope.projectId, 'job-legacy-att', 7, 'other-legacy-k7', '2026-12-23T00:00:00.000Z');
    store.registerJob(otherScope, 'job-legacy-att');
    const grant = store.claimLease(scope, 'job-legacy-att', { owner: 'w-new', ttlMs: 60_000 });
    const reused = store.beginAttempt(scope, 'job-legacy-att', {
      leaseEpoch: grant.leaseEpoch, owner: 'w-new', idempotencyKey: 'legacy-k2',
    });
    assert.equal(reused.reused, true, '历史未完成幂等键必须复用，不被当歧义');
    assert.equal(reused.record.attempt, 2);
    const failed = store.recordAttemptFailure(scope, 'job-legacy-att', {
      leaseEpoch: grant.leaseEpoch, owner: 'w-new', idempotencyKey: 'legacy-k2',
      reasonCode: 'LEGACY_TIMEOUT', maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 1_000,
    });
    assert.equal(failed.outcome, 'RETRY_SCHEDULED');
    assert.equal(failed.attempt, 2);
    const next = store.beginAttempt(scope, 'job-legacy-att', {
      leaseEpoch: grant.leaseEpoch, owner: 'w-new', idempotencyKey: 'legacy-k3',
    });
    assert.equal(next.reused, false);
    assert.equal(next.record.attempt, 3, '新尝试延续历史序列，不重复 attempt');
    const legacyRows = conn.prepare(
      'SELECT job_id, attempt FROM scheduler_job_attempts WHERE tenant_id=? AND project_id=? ORDER BY attempt',
    ).all(scope.tenantId, scope.projectId);
    assert.equal(legacyRows.length, 3);
    assert.equal(
      legacyRows.every((row) => String(row.job_id) === 'job-legacy-att'), true,
      '新行沿用历史原始物理键，不另立域化谱系',
    );
    nowMs += 120_000;
    assert.equal(store.reclaimExpiredLeases(scope).length, 1);
    const recoverable = store.listRecoverableJobs(scope);
    assert.equal(recoverable.length, 1);
    assert.equal(recoverable[0]?.unfinishedAttemptKey, 'legacy-k3');
    const otherRows = conn.prepare(
      'SELECT job_id, attempt, idempotency_key FROM scheduler_job_attempts WHERE tenant_id=? AND project_id=?',
    ).all(otherScope.tenantId, otherScope.projectId);
    assert.deepEqual(
      otherRows.map((row) => [String(row.job_id), Number(row.attempt), String(row.idempotency_key)]),
      [['job-legacy-att', 7, 'other-legacy-k7']],
      '跨域同号 jobId 各自独立行，不被本域操作挪用/覆盖',
    );
    const otherRecoverable = store.listRecoverableJobs(otherScope);
    assert.equal(otherRecoverable.length, 1);
    assert.equal(otherRecoverable[0]?.unfinishedAttemptKey, 'other-legacy-k7', '跨域同逻辑 jobId 各读本域谱系');
  } finally {
    closeFixtureDb(conn);
  }
});

test('EL06g 过期租约混合顺序：坏 job 谱系冲突按 job 隔离零写，正常过期租约照常回收不回滚', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06g');
  try {
    applyEl06Migrations(conn);
    let nowMs = 30_000_000;
    const store = new PgSchedulerProgressStore(conn, { now: () => nowMs });
    store.registerJob(scope, 'job-exp-healthy-a');
    store.claimLease(scope, 'job-exp-healthy-a', { owner: 'w-a', ttlMs: 1_000 });
    store.registerJob(scope, 'job-exp-conflict');
    store.claimLease(scope, 'job-exp-conflict', { owner: 'w-b', ttlMs: 1_000 });
    store.registerJob(scope, 'job-exp-healthy-c');
    store.claimLease(scope, 'job-exp-healthy-c', { owner: 'w-c', ttlMs: 1_000 });
    const insertAttempt = (physicalJobId: string, attempt: number, key: string): void => {
      conn.prepare(
        'INSERT INTO scheduler_job_attempts(tenant_id,project_id,job_id,attempt,idempotency_key,started_at) VALUES(?,?,?,?,?,?)',
      ).run(scope.tenantId, scope.projectId, physicalJobId, attempt, key, '2026-12-23T00:00:00.000Z');
    };
    insertAttempt('job-exp-healthy-a', 1, 'k-exp-a');
    insertAttempt('job-exp-conflict', 1, 'raw-exp-k');
    insertAttempt(schedulerScopedPhysicalKey(scope, 'job-exp-conflict'), 2, 'scoped-exp-k');
    insertAttempt('job-exp-healthy-c', 1, 'k-exp-c');
    nowMs += 10_000;
    const records: Array<{ stage: string; jobId: string }> = [];
    const reclaimed = store.reclaimExpiredLeases(scope, (record) => records.push(record));
    assert.deepEqual(reclaimed.map((entry) => [entry.jobId, entry.unfinishedAttemptKey]), [
      ['job-exp-healthy-a', 'k-exp-a'],
      ['job-exp-healthy-c', 'k-exp-c'],
    ]);
    assert.deepEqual(records.map((record) => [record.stage, record.jobId]), [
      ['reclaimExpiredLeases', 'job-exp-conflict'],
    ]);
    const bad = store.get(scope, 'job-exp-conflict');
    assert.equal(bad?.leaseOwner, 'w-b', '冲突 job 零写：持有者/纪元/状态原样');
    assert.equal(bad?.leaseEpoch, 1);
    assert.equal(bad?.leaseTakeoverCount, 0);
    const healthyA = store.get(scope, 'job-exp-healthy-a');
    assert.equal(healthyA?.leaseOwner, null);
    assert.equal(healthyA?.leaseEpoch, 2);
    assert.equal(healthyA?.state, 'QUEUED');
  } finally {
    closeFixtureDb(conn);
  }
});

test('EL06e 尝试账历史原始键与域化键并存按歧义拒绝，不静默混用两套谱系', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06e');
  try {
    applyEl06Migrations(conn);
    const store = new PgSchedulerProgressStore(conn);
    store.registerJob(scope, 'job-mix-att');
    const grant = store.claimLease(scope, 'job-mix-att', { owner: 'w', ttlMs: 60_000 });
    conn.prepare(
      'INSERT INTO scheduler_job_attempts(tenant_id,project_id,job_id,attempt,idempotency_key,started_at) VALUES(?,?,?,?,?,?)',
    ).run(scope.tenantId, scope.projectId, 'job-mix-att', 1, 'raw-k', '2026-12-23T00:00:00.000Z');
    conn.prepare(
      'INSERT INTO scheduler_job_attempts(tenant_id,project_id,job_id,attempt,idempotency_key,started_at) VALUES(?,?,?,?,?,?)',
    ).run(scope.tenantId, scope.projectId, schedulerScopedPhysicalKey(scope, 'job-mix-att'), 1, 'scoped-k', '2026-12-23T00:00:00.000Z');
    assert.throws(
      () => store.beginAttempt(scope, 'job-mix-att', { leaseEpoch: grant.leaseEpoch, owner: 'w', idempotencyKey: 'new-k' }),
      (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_SCOPE_KEY_CONFLICT',
    );
  } finally {
    closeFixtureDb(conn);
  }
});

test('EL06e 历史恰似前缀键：非规范/跨域形态按原 ID 读取与复用，同域规范形态被域化解释遮蔽拒绝', (t: TestContext) => {
  const conn = openFixtureDb(t, 'el06e');
  try {
    applyEl06Migrations(conn);
    const prefixScope: SchedulerScope = { tenantId: 'tenant-prefix', projectId: 'proj-prefix' };
    const malformedPrefix = 'el06d:v1:legacy-shape-job';
    const foreignShape = schedulerScopedPhysicalKey({ tenantId: 'tenant-x', projectId: 'proj-x' }, 'leaf');
    insertDeadLetterRow(conn, prefixScope.tenantId, prefixScope.projectId, malformedPrefix, 'LEGACY_PREFIX');
    insertDeadLetterRow(conn, prefixScope.tenantId, prefixScope.projectId, foreignShape, 'FOREIGN_SHAPE');
    const ledger = new PgSchedulerDeadLetterLedger(conn);
    const listed = ledger.listDeadLetters(prefixScope);
    assert.deepEqual(listed.map((row) => row.jobId).sort(), [foreignShape, malformedPrefix].sort());
    const reused = ledger.recordDeadLetter(prefixScope, { jobId: malformedPrefix, attempts: 2, reasonCode: 'NEW' });
    assert.equal(reused.jobId, malformedPrefix);
    assert.equal(reused.reasonCode, 'LEGACY_PREFIX', '复用历史行不重复插行');
    assert.equal(ledger.dismissDeadLetter(prefixScope, { jobId: malformedPrefix }).status, 'DISMISSED');
    const shadowScope: SchedulerScope = { tenantId: 'tenant-shadow', projectId: 'proj-shadow' };
    const shadowRawId = schedulerScopedPhysicalKey(shadowScope, 'leaf');
    insertDeadLetterRow(conn, shadowScope.tenantId, shadowScope.projectId, shadowRawId, 'SHADOW');
    const shadowLedger = new PgSchedulerDeadLetterLedger(conn);
    assert.equal(shadowLedger.listDeadLetters(shadowScope)[0]?.jobId, 'leaf');
    assert.throws(
      () => shadowLedger.recordDeadLetter(shadowScope, { jobId: shadowRawId, attempts: 1, reasonCode: 'X' }),
      (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_SCOPE_KEY_CONFLICT',
    );
    const dedup = new PgSchedulerOutboxDedupStore(conn, prefixScope);
    conn.prepare(
      `INSERT INTO scheduler_outbox_dedup(tenant_id,project_id,event_id,event_type,aggregate_id,recorded_at,suppression_count,last_suppressed_at)
       VALUES(?,?,?,?,?,?,0,NULL)`,
    ).run(prefixScope.tenantId, prefixScope.projectId, malformedPrefix, 'legacy.type', null, '2026-12-23T00:00:00.000Z');
    assert.equal(dedup.outboxDedupFind(malformedPrefix)?.eventId, malformedPrefix);
    assert.equal(dedup.outboxDedupInsert({
      eventId: malformedPrefix, eventType: 'legacy.type', recordedAt: '2026-12-23T00:00:00.000Z',
      suppressionCount: 0, lastSuppressedAt: null,
    }), false);
  } finally {
    closeFixtureDb(conn);
  }
});

process.on('exit', () => {});
