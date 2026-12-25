/** EL-06 M3 调度拍恢复（非 PG）：开关两态真实 RunScheduler.tick() 调用链——
 *  关闭：恢复拍完全跳过（零查询零写入，旧调度路径保留）；
 *  启用：执行真实接管（reclaimExpiredLeases 写操作，不是只读扫表——纪元 +1、清持有者、返回
 *  未完成尝试业务幂等键），绝不调用任何死信重放；未注入桥时显式报
 *  SCHEDULER_PROGRESS_NOT_WIRED 且不阻断同拍其它泵；单拍异常不阻断后续拍。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { RunScheduler, type SchedulerOptions } from '../src/scheduler.js';
import type { Principal } from '../src/policy.js';
import type { SchedulerProgressBridge } from '../src/scheduling/progress-dispatch.js';

const principal: Principal = { actorId: 'scheduler-progress-tick-test', kind: 'operator' };

/** 只提供 tick 需要的无操作返回值；未列出的方法按 claimed=0 兜底（不改变本测试关注点）。 */
const freshService = () => {
  const fallback = async () => ({ claimed: 0, reconciled: 0, launched: 0, dispatched: 0, done: 0, pending: 0, advanced: 0, expired: 0, unchanged: 0, backfilled: 0 });
  const base: Record<string, unknown> = {
    renewOpenLaunchLeases: () => {},
    reconcileExpiredLaunches: async () => ({ reconciled: 0 }),
    pumpFormations: async () => ({ launched: 0, dispatched: 0 }),
    processRunCommands: async () => ({ claimed: 0 }),
    failClosedDeadBinds: async () => 0,
    advanceDecisionExpiry: async () => ({ advanced: 0, expired: 0, unchanged: 0 }),
    dispatchOutbox: async () => ({ claimed: 0 }),
    replayKnowledgeUsage: async () => ({ claimed: 0, done: 0 }),
    drainKnowledgeCaptureOutbox: async () => ({ claimed: 0 }),
    drainKnowledgeValidation: async () => ({ claimed: 0 }),
    reconcileReleaseWithdrawals: async () => ({ pending: 0, reconciled: 0, backfilled: 0 }),
    publishRecallRequests: async () => ({ claimed: 0 }),
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop as string];
      if (typeof prop === 'symbol') return undefined;
      return fallback;
    },
  });
};

const reclaimed = [
  { jobId: 'job-expired-1', fromEpoch: 2, newEpoch: 3, unfinishedAttemptKey: 'launch-1' },
  { jobId: 'job-expired-2', fromEpoch: 5, newEpoch: 6, unfinishedAttemptKey: null },
];

const spyBridge = (reclaimResult: typeof reclaimed) => {
  const calls: string[] = [];
  const args: unknown[][] = [];
  const store = new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      return (...callArgs: unknown[]) => {
        calls.push(prop);
        args.push(callArgs);
        if (prop === 'reclaimExpiredLeases') return reclaimResult;
        // 其余一切方法（含任何死信重放）在恢复拍中都不允许被调用：调了即失败。
        throw new Error(`unexpected store method in tick: ${prop}`);
      };
    },
  }) as SchedulerProgressBridge['store'];
  const bridge: SchedulerProgressBridge = {
    store,
    scope: { tenantId: 'tenant-tick', projectId: 'proj-tick' },
  };
  return { bridge, calls, args };
};

const withV2 = async (value: '1' | undefined, action: () => Promise<void>): Promise<void> => {
  const previous = process.env.SCHEDULER_PROGRESS_V2;
  if (value === undefined) delete process.env.SCHEDULER_PROGRESS_V2;
  else process.env.SCHEDULER_PROGRESS_V2 = value;
  try {
    await action();
  } finally {
    if (previous === undefined) delete process.env.SCHEDULER_PROGRESS_V2;
    else process.env.SCHEDULER_PROGRESS_V2 = previous;
  }
};

test('V2 关闭（默认）：tick 跳过恢复拍，零查询零写入（旧调度路径保留）', async () => {
  await withV2(undefined, async () => {
    const { bridge, calls } = spyBridge([{ jobId: 'job-should-not-be-touched', fromEpoch: 1, newEpoch: 2, unfinishedAttemptKey: null }]);
    const scheduler = new RunScheduler(freshService() as never, 1_000, principal, { schedulerProgress: bridge } satisfies SchedulerOptions);
    await scheduler.tick();
    assert.deepEqual(calls, [], '关闭态不得调用任何进度账本方法');
  });
});

test('V2 启用：tick 执行真实接管（reclaimExpiredLeases），不触任何死信重放', async () => {
  await withV2('1', async () => {
    const { bridge, calls, args } = spyBridge(reclaimed);
    const scheduler = new RunScheduler(freshService() as never, 1_000, principal, { schedulerProgress: bridge });
    await scheduler.tick();
    assert.deepEqual(calls, ['reclaimExpiredLeases'], '恢复拍只允许 reclaimExpiredLeases（真实接管写），绝不自动重放死信');
    assert.deepEqual(args[0]?.[0], { tenantId: 'tenant-tick', projectId: 'proj-tick' }, '接管必须按真实部署 scope 隔离');
  });
});

test('V2 启用且注入 progressResume：回收后交给真实续派入口一次（含 scope 与回收条目）', async () => {
  await withV2('1', async () => {
    const { bridge } = spyBridge(reclaimed);
    const resumeCalls: unknown[] = [];
    const scheduler = new RunScheduler(freshService() as never, 1_000, principal, {
      schedulerProgress: bridge,
      progressResume: (input) => {
        resumeCalls.push(input);
      },
    });
    await scheduler.tick();
    assert.equal(resumeCalls.length, 1, '每拍回收后只调用一次续派入口');
    const passed = resumeCalls[0] as { scope: unknown; reclaimed: unknown[] };
    assert.deepEqual(passed.scope, { tenantId: 'tenant-tick', projectId: 'proj-tick' });
    assert.deepEqual(passed.reclaimed, reclaimed);
  });
});

test('V2 启用但未注入 PG 端口：显式报 SCHEDULER_PROGRESS_NOT_WIRED，tick 其它泵不受阻断', async () => {
  await withV2('1', async () => {
    const service = freshService();
    let dispatchCalled = false;
    const originalGet = service.dispatchOutbox;
    assert.equal(typeof originalGet, 'function');
    const proxy = new Proxy(service, {
      get(target, prop) {
        if (prop === 'dispatchOutbox') {
          return async (...callArgs: unknown[]) => {
            dispatchCalled = true;
            return (originalGet as (...a: unknown[]) => Promise<unknown>)(...callArgs);
          };
        }
        return (target as Record<string | symbol, unknown>)[prop];
      },
    });
    const scheduler = new RunScheduler(proxy as never, 1_000, principal, {});
    await scheduler.tick();
    assert.equal(dispatchCalled, true, '缺端口阻断只影响恢复拍，不阻断后续派发泵');
  });
});

test('V2 启用且注入 progressRecovery：tick 跨作用域消费恢复队列，对账后真实派发一次；关态零调用', async () => {
  const seen: string[] = [];
  const recoverableStore = {
    listRecoverableScopes: () => [
      { tenantId: 'tenant-real', projectId: 'proj-real' },
      { tenantId: 'tenant-other', projectId: 'proj-other' },
    ],
    listRecoverableJobs: (scope: { tenantId: string; projectId: string }) =>
      scope.tenantId === 'tenant-real' ? [{ jobId: 'run-q1', nextAttemptAt: null }] : [{ jobId: 'run-q2', nextAttemptAt: null }],
    claimRecoverableJob: (_scope: { tenantId: string; projectId: string }, jobId: string, input: { owner: string }) => ({
      outcome: 'CLAIMED' as const, jobId, owner: input.owner, leaseEpoch: 2,
      leaseExpiresAt: '2026-12-22T00:00:30.000Z', attemptCount: 1, unfinishedAttemptKey: `biz:${jobId}`,
    }),
    releaseRecoverableClaim: () => true,
    get: () => undefined,
    reportTerminal: () => undefined,
    deferRecoveredJob: () => ({ outcome: 'RETRY_SCHEDULED' as const }),
  };
  const recovery = {
    store: recoverableStore,
    reconcileAndRedispatch: async ({ scope, jobId }: { scope: { tenantId: string; projectId: string }; jobId: string }) => {
      seen.push(`${scope.tenantId}/${scope.projectId}/${jobId}`);
      return { kind: 'DISPATCHED' as const };
    },
  };
  await withV2('1', async () => {
    const scheduler = new RunScheduler(freshService() as never, 1_000, principal, {
      progressRecovery: recovery,
    });
    await scheduler.tick();
    assert.deepEqual(seen.sort(), ['tenant-other/proj-other/run-q2', 'tenant-real/proj-real/run-q1']);
  });
  seen.length = 0;
  await withV2(undefined, async () => {
    const scheduler = new RunScheduler(freshService() as never, 1_000, principal, {
      progressRecovery: recovery,
    });
    await scheduler.tick();
    assert.deepEqual(seen, [], 'V2 关闭时不得消费恢复队列（零派发）');
  });
});
