/** EL-06 M7 受管 child-process 控制进程进度（非 PG）：开关关零写；只在控制进程心跳/进展/结算；
 *  活动变化才推进进展；心跳 CAS 失败触发 onLeaseLost 且终态不再写；退出只结算一次；零贡献降级。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  childProgressHeartbeatMs,
  createChildProgressLifecycle,
} from '../src/scheduling/progress-child.js';
import type { JobProgressSession } from '../src/scheduling/progress-dispatch.js';

const fakeSession = () => {
  const calls: string[] = [];
  let heartbeatCalls = 0;
  const session: JobProgressSession = {
    enabled: true,
    jobId: 'run-1',
    leaseEpoch: 3,
    heartbeat() {
      heartbeatCalls += 1;
      calls.push('heartbeat');
      if (this.leaseLost === true) throw Object.assign(new Error('stale'), { code: 'FENCE_STALE_WRITE_REJECTED' });
    },
    progress(input) {
      calls.push(`progress:${String(input.contributionCount ?? '')}:${String(input.artifactDigest ?? '')}`);
      return true;
    },
    succeed(contributions) {
      calls.push(`succeed:${contributions}`);
    },
    fail(reason) { calls.push(`fail:${reason}`); },
    abandon(reason) { calls.push(`abandon:${reason}`); },
  } as JobProgressSession & { leaseLost?: boolean };
  return { session, calls, heartbeatCalls: () => heartbeatCalls };
};

test('开关关闭零写：no-op、不调用 session、退出不结算', () => {
  const { session, calls } = fakeSession();
  const handle = createChildProgressLifecycle({
    env: {}, jobId: 'run-1', attemptKey: 'launch-1', owner: 'worker-1', session,
  });
  assert.equal(handle.enabled, false);
  assert.equal(handle.heartbeat(), false);
  assert.equal(handle.onActivity({ method: 'x' }), false);
  handle.onExit({ ok: true, contributions: 2 });
  assert.deepEqual(calls, [], '关闭时不得写任何账本');
});

test('控制进程心跳只续租；进展只在真实活动变化时上报；退出只结算一次且成功零贡献降级', () => {
  const { session, calls } = fakeSession();
  const handle = createChildProgressLifecycle({
    env: { SCHEDULER_PROGRESS_V2: '1' }, jobId: 'run-1', attemptKey: 'launch-1', owner: 'worker-1', session,
  });
  assert.equal(handle.enabled, true);
  assert.equal(handle.leaseEpoch, 3);
  assert.equal(handle.heartbeat(), true);
  assert.equal(handle.onActivity({ method: 'tool/call' }), true);
  assert.equal(handle.onActivity({ method: 'tool/call' }), true);
  assert.equal(handle.activityCount, 2);
  handle.onExit({ ok: true, contributions: 0 });
  handle.onExit({ ok: true, contributions: 5 });
  assert.deepEqual(calls, ['heartbeat', 'progress:1:', 'progress:2:', 'succeed:0'], '零贡献走 succeed(0)→DEGRADED；重复退出不得二次结算');
  assert.equal(handle.settled, true);
  // 退出后心跳/活动不再写。
  assert.equal(handle.heartbeat(), false);
  assert.equal(handle.onActivity({}), false);
  assert.equal(calls.length, 4);
});

test('心跳 CAS 失败（租约被接管）触发 onLeaseLost 并中止结算；失败退出走 abandon 不写成功', () => {
  const { session, calls } = fakeSession();
  (session as unknown as { leaseLost?: boolean }).leaseLost = true;
  const lost: unknown[] = [];
  const handle = createChildProgressLifecycle({
    env: { SCHEDULER_PROGRESS_V2: '1' }, jobId: 'run-1', attemptKey: 'launch-1', owner: 'worker-1',
    session, onLeaseLost: (error) => lost.push(error),
  });
  assert.equal(handle.heartbeat(), false);
  assert.equal(handle.leaseLost, true);
  assert.equal(lost.length, 1, 'CAS 失败必须通知调用方中止子进程');
  handle.onExit({ ok: true, contributions: 3 });
  assert.equal(calls.filter((c) => c.startsWith('succeed')).length, 0, '租约丢失后终态不得再写');
  const ok = fakeSession();
  const failed = createChildProgressLifecycle({
    env: { SCHEDULER_PROGRESS_V2: '1' }, jobId: 'run-2', attemptKey: 'launch-2', owner: 'worker-2', session: ok.session,
  });
  failed.onExit({ ok: false, contributions: 0 });
  assert.deepEqual(ok.calls, ['abandon:CHILD_WORKER_FAILED']);
  assert.equal(childProgressHeartbeatMs(30_000), 10_000);
  assert.equal(childProgressHeartbeatMs(undefined), 10_000);
  assert.equal(childProgressHeartbeatMs(300), 1_000);
});

test('启用但缺端口/缺 scope/缺标识：构造时显式阻断（fail-closed），不落入 no-op', () => {
  assert.throws(
    () => createChildProgressLifecycle({
      env: { SCHEDULER_PROGRESS_V2: '1' }, jobId: 'run-1', attemptKey: 'launch-1', owner: 'worker-1',
    }),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_PROGRESS_NOT_WIRED',
  );
});
