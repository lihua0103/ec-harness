/** EL-06 M6 恢复入口（非 PG）：开关关零写、缺端口 fail-closed、跨可见 scope 回收+CAS 认领消费、
 *  崩溃遗留（短租约过期）不阻塞 worker 接管、败者不计次、回执带 scope/epoch。
 *  全部使用合成标识与可注入时钟，不落真库。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_PROGRESS_RESUME_SUMMARY,
  RECOVERABLE_PROGRESS_STORE_METHODS,
  assertProgressRecoveryStore,
  createProgressRecoveryRunner,
  reclaimExpiredLeasesAcrossScopes,
} from '../src/scheduling/progress-recovery-store.js';
import { resolveProgressRecoveryWiring } from '../src/scheduling/progress-wiring.js';
import type {
  RecoverableProgressStore,
  ReconcileRedispatchResult,
} from '../src/scheduling/progress-resume.js';
import type { TerminalInput } from '../src/scheduling/progress-lease.js';
import type { SchedulerScope } from '../src/pg/store/scheduler-progress.js';

const S = (tenantId: string, projectId: string): SchedulerScope => ({ tenantId, projectId });

interface Row {
  jobId: string;
  scopeKey: string;
  state: 'QUEUED' | 'RUNNING' | 'DEAD_LETTER' | 'COMPLETED';
  owner: string | null;
  epoch: number;
  expiresAtMs: number;
  attempts: number;
}

const createStore = (rows: Row[], clock: { now: number }) => {
  const calls: string[] = [];
  const store: RecoverableProgressStore & { calls: string[]; rows: Row[] } = {
    calls,
    rows,
    listRecoverableScopes() {
      calls.push('listRecoverableScopes');
      const keys = new Set<string>();
      for (const row of rows) {
        const expired = row.owner !== null && row.expiresAtMs <= clock.now
          && (row.state === 'QUEUED' || row.state === 'RUNNING');
        const due = row.state === 'QUEUED' && row.owner === null;
        if (expired || due) keys.add(row.scopeKey);
      }
      return [...keys].map((key) => {
        const [tenantId, projectId] = key.split('/');
        return { tenantId: tenantId!, projectId: projectId! };
      });
    },
    reclaimExpiredLeases(scope) {
      calls.push(`reclaim:${scope.tenantId}/${scope.projectId}`);
      return rows
        .filter((row) => row.scopeKey === `${scope.tenantId}/${scope.projectId}` && row.owner !== null && row.expiresAtMs <= clock.now)
        .map((row) => {
          const fromEpoch = row.epoch;
          row.owner = null;
          row.epoch += 1;
          row.expiresAtMs = 0;
          row.state = 'QUEUED';
          return { jobId: row.jobId, fromEpoch, newEpoch: row.epoch };
        });
    },
    listRecoverableJobs(scope) {
      calls.push(`list:${scope.tenantId}/${scope.projectId}`);
      return rows
        .filter((row) => row.scopeKey === `${scope.tenantId}/${scope.projectId}` && row.state === 'QUEUED' && row.owner === null)
        .map((row) => ({ jobId: row.jobId, nextAttemptAt: null }));
    },
    claimRecoverableJob(scope, jobId, input) {
      calls.push(`claim:${jobId}`);
      const row = rows.find((item) => item.jobId === jobId && item.scopeKey === `${scope.tenantId}/${scope.projectId}`);
      if (row === undefined || row.state !== 'QUEUED') return { outcome: 'NOT_RECOVERABLE', jobId, reason: 'NOT_QUEUED' };
      if (row.owner !== null && row.expiresAtMs > clock.now && row.owner !== input.owner) {
        return { outcome: 'NOT_RECOVERABLE', jobId, reason: 'HELD' };
      }
      row.epoch += 1;
      row.owner = input.owner;
      row.expiresAtMs = clock.now + (input.ttlMs ?? 30_000);
      return { outcome: 'CLAIMED', jobId, owner: input.owner, leaseEpoch: row.epoch };
    },
    releaseRecoverableClaim(scope, jobId, input) {
      calls.push(`release:${jobId}`);
      const row = rows.find((item) => item.jobId === jobId && item.scopeKey === `${scope.tenantId}/${scope.projectId}`);
      if (row === undefined || row.owner !== input.owner || row.epoch !== input.leaseEpoch) return false;
      row.owner = null;
      row.expiresAtMs = 0;
      return true;
    },
    get() {
      return undefined;
    },
    reportTerminal(scope, jobId, input: TerminalInput) {
      calls.push(`terminal:${jobId}:${input.state}:${String(input.leaseEpoch)}`);
      const row = rows.find((item) => item.jobId === jobId && item.scopeKey === `${scope.tenantId}/${scope.projectId}`);
      if (row === undefined || row.epoch !== input.leaseEpoch) {
        throw Object.assign(new Error('stale'), { code: 'FENCE_STALE_WRITE_REJECTED' });
      }
      row.state = input.state === 'COMPLETED' ? 'COMPLETED' : row.state === 'RUNNING' ? 'RUNNING' : row.state;
      if (input.state !== 'COMPLETED') row.state = 'DEAD_LETTER';
      row.owner = null;
      return row;
    },
    deferRecoveredJob(scope, jobId, policy, claim) {
      calls.push(`defer:${jobId}`);
      const row = rows.find((item) => item.jobId === jobId && item.scopeKey === `${scope.tenantId}/${scope.projectId}`);
      if (row === undefined || row.state !== 'QUEUED') throw new Error('state');
      if (claim !== undefined && (row.owner !== claim.owner || row.epoch !== claim.leaseEpoch)) throw new Error('claim lost');
      row.attempts += 1;
      row.owner = null;
      row.expiresAtMs = 0;
      if (row.attempts >= policy.maxAttempts) {
        row.state = 'DEAD_LETTER';
        return { outcome: 'DEAD_LETTER' as const };
      }
      return { outcome: 'RETRY_SCHEDULED' as const };
    },
  };
  return store;
};

test('开关关闭零查询零写：runner 返回零计数摘要、不触碰 store 任何方法', async () => {
  const clock = { now: 1_000 };
  const store = createStore([
    { jobId: 'job-off', scopeKey: 't/p', state: 'QUEUED', owner: null, epoch: 1, expiresAtMs: 0, attempts: 1 },
  ], clock);
  const runner = createProgressRecoveryRunner({
    store,
    reconcileAndRedispatch: async () => ({ kind: 'DISPATCHED' }),
    env: {},
  });
  assert.equal(runner.enabled, false);
  const summary = await runner.recoverOnce();
  assert.deepEqual(summary, EMPTY_PROGRESS_RESUME_SUMMARY);
  assert.deepEqual(store.calls, [], '开关关闭不得调用 store（零写）');
  assert.deepEqual(resolveProgressRecoveryWiring({ SCHEDULER_PROGRESS_V2: 'off' }, { store }), undefined);
  assert.deepEqual(resolveProgressRecoveryWiring({}, {}), undefined, '关闭时缺 store 也不抛、不写');
});

test('开关开启缺端口/缺方法显式阻断；resolveProgressRecoveryWiring 给出精确 M7 接口', () => {
  assert.throws(
    () => resolveProgressRecoveryWiring({ SCHEDULER_PROGRESS_V2: '1' }, {}),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_PROGRESS_NOT_WIRED',
  );
  const partial = { listRecoverableScopes: () => [], listRecoverableJobs: () => [] };
  assert.throws(
    () => assertProgressRecoveryStore(partial),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_PROGRESS_NOT_WIRED'
      && /claimRecoverableJob/.test((error as Error).message),
  );
  const clock = { now: 2_000 };
  const store = createStore([
    { jobId: 'job-m7', scopeKey: 't/p', state: 'QUEUED', owner: null, epoch: 1, expiresAtMs: 0, attempts: 1 },
  ], clock);
  const wiring = resolveProgressRecoveryWiring({ SCHEDULER_PROGRESS_V2: '1' }, { store, owner: 'resume-m7', maxAttempts: 2 });
  assert.notEqual(wiring, undefined);
  assert.equal(RECOVERABLE_PROGRESS_STORE_METHODS.length, 6);
  assert.equal(wiring?.store, store);
});

test('跨可见 scope 回收过期持有者 + CAS 认领消费；worker 已接管时败者不计次；回执带 scope/epoch', async () => {
  const clock = { now: 5_000 };
  const expired = { jobId: 'job-exp', scopeKey: 't1/p1', state: 'RUNNING' as const, owner: 'dead-worker', epoch: 2, expiresAtMs: 4_000, attempts: 1 };
  // worker 已持有有效租约；模拟恢复方在认领前读到陈旧候选（TOCTOU），持久 CAS 认领必须落空。
  const held = { jobId: 'job-held', scopeKey: 't2/p2', state: 'QUEUED' as const, owner: 'worker-live', epoch: 3, expiresAtMs: 100_000, attempts: 1 };
  const store = createStore([expired, held], clock);
  store.listRecoverableScopes = () => [S('t1', 'p1'), S('t2', 'p2')];
  const realList = store.listRecoverableJobs.bind(store);
  store.listRecoverableJobs = (scope) => (scope.tenantId === 't2'
    ? [{ jobId: 'job-held', nextAttemptAt: null }]
    : realList(scope));
  const runner = createProgressRecoveryRunner({
    store,
    env: { SCHEDULER_PROGRESS_V2: '1' },
    owner: 'resume-1',
    reconcileAndRedispatch: async () => ({ kind: 'DISPATCHED' } as ReconcileRedispatchResult),
  });
  assert.equal(runner.enabled, true);
  const summary = await runner.recoverOnce();
  assert.equal(expired.owner, null, '过期持有者被回收（清持有者）');
  assert.equal(expired.epoch, 4, '回收 +1 后认领再 +1');
  assert.equal(expired.state, 'QUEUED');
  assert.equal(summary.scopes, 2);
  assert.equal(summary.reclaimed, 1, '跨项目只回收真实过期的持有者');
  assert.equal(summary.dispatched, 1);
  assert.equal(summary.considered, 1);
  assert.equal(summary.claimLost, 1, 'worker 已接管的作业认领落空，败者不计次');
  assert.equal(held.owner, 'worker-live', 'worker 已接管的作业不被恢复方抢回');
  assert.equal(held.attempts, 1, '败者不改写尝试次数');
  const receipt = summary.receipts[0];
  assert.equal(receipt?.outcome, 'DISPATCHED');
  assert.deepEqual(receipt?.scope, S('t1', 'p1'));
  assert.equal(receipt?.leaseEpoch, 4);
  // 认领后立即归还：不阻塞 worker 接管。
  assert.equal(expired.owner, null);
  const reclaims = reclaimExpiredLeasesAcrossScopes(store);
  assert.equal(reclaims.length, 2, '按可见 scope 枚举回收（t1 无可回收、t2 持有中）');
});

test('崩溃遗留认领租约到期后可被下一拍重新认领（短租约不永久阻塞）', async () => {
  const clock = { now: 10_000 };
  const row = { jobId: 'job-crash', scopeKey: 't/p', state: 'QUEUED' as const, owner: null as string | null, epoch: 1, expiresAtMs: 0, attempts: 1 };
  const store = createStore([row], clock);
  const runner = createProgressRecoveryRunner({
    store,
    env: { SCHEDULER_PROGRESS_V2: '1' },
    owner: 'resume-crash',
    leaseTtlMs: 5_000,
    reconcileAndRedispatch: async () => ({ kind: 'SKIPPED_ACTIVE' }),
  });
  const first = await runner.recoverOnce();
  assert.equal(first.skippedActive, 1);
  // 模拟认领后进程崩溃未归还：直接写入认领态。
  row.owner = 'resume-dead';
  row.epoch += 1;
  row.expiresAtMs = clock.now + 5_000;
  // 租约未过期：下一拍看不到该行（不抢、不计次）。
  const blocked = await runner.recoverOnce();
  assert.equal(blocked.considered, 0);
  assert.equal(blocked.claimLost, 0);
  // 租约过期：下一拍回收并重新认领，不永久卡死。
  clock.now += 6_000;
  const resumed = await runner.recoverOnce();
  assert.equal(resumed.reclaimed, 1);
  assert.equal(resumed.skippedActive, 1);
  assert.equal(resumed.errors, 0);
  assert.equal(row.attempts, 1, 'park 不消耗次数');
  assert.equal(row.owner, null);
});
