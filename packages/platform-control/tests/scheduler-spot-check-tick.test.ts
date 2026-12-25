// 调度拍里的抽检采样步：配置了采样依赖时每拍采样一次、未配置时该步为无操作、采样抛错不阻断
// 后续派发、非法采样批量仍按既有校验风格抛码。服务用记录调用顺序的替身，不碰真实库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { RunScheduler } from '../src/scheduler.js';
import type { PlatformControlService } from '../src/service.js';
import type { Principal } from '../src/policy.js';

const schedulerPrincipal: Principal = { actorId: 'service:scheduler', kind: 'service' };

/** 记录调用顺序的服务替身：所有拍内步骤都返回空结果。 */
const fakeService = (calls: string[]): PlatformControlService => ({
  renewOpenLaunchLeases: () => {},
  reconcileExpiredLaunches: () => ({ reconciled: 0 }),
  pumpFormations: async () => {
    calls.push('pumpFormations');
    return { formations: 0, launched: 0, deferred: 0, dispatched: 0, failed: 0 };
  },
  processRunCommands: async () => {
    calls.push('processRunCommands');
    return { reclaimed: 0, claimed: 0, done: 0, retried: 0, dead: 0 };
  },
  failClosedDeadBinds: async () => {
    calls.push('failClosedDeadBinds');
    return 0;
  },
  advanceDecisionExpiry: () => {
    calls.push('advanceDecisionExpiry');
    return { advanced: 0, expired: 0, unchanged: 0 };
  },
  dispatchOutbox: async () => {
    calls.push('dispatchOutbox');
    return { claimed: 0, dispatched: 0, retried: 0, dead: 0, skipped: 0, noExecutor: 0 };
  },
  replayKnowledgeUsage: async () => ({ claimed: 0, done: 0, retried: 0, dead: 0 }),
  drainKnowledgeCaptureOutbox: async () => ({ claimed: 0, done: 0, retried: 0, dead: 0 }),
  drainKnowledgeValidation: async () => ({ claimed: 0, done: 0, retried: 0, dead: 0 }),
} as unknown as PlatformControlService);

/** 记录调用的采样替身：默认返回零样本。 */
const fakeSpotCheck = (calls: string[], limits: Array<number | undefined> = [], outcome: 'ok' | 'throw' = 'ok') => ({
  sample: (limit?: number) => {
    calls.push('sample');
    limits.push(limit);
    if (outcome === 'throw') throw new Error('sample exploded');
    return { sampled: 0, candidates: 0, byReason: {} };
  },
});

test('配置了抽检依赖时，一拍采样一次且排在到期推进之后、派发之前', async () => {
  const calls: string[] = [];
  const limits: Array<number | undefined> = [];
  const runner = new RunScheduler(fakeService(calls), 1000, schedulerPrincipal, {
    spotCheck: fakeSpotCheck(calls, limits),
  });
  await runner.tick();
  assert.deepEqual(calls, [
    'pumpFormations',
    'processRunCommands',
    'failClosedDeadBinds',
    'advanceDecisionExpiry',
    'sample',
    'dispatchOutbox',
  ]);
  assert.deepEqual(limits, [undefined], '未给批量时走采样服务默认上限');
});

test('采样批量按选项透传给采样服务', async () => {
  const calls: string[] = [];
  const limits: Array<number | undefined> = [];
  const runner = new RunScheduler(fakeService(calls), 1000, schedulerPrincipal, {
    spotCheck: fakeSpotCheck(calls, limits),
    spotCheckBatchSize: 7,
  });
  await runner.tick();
  assert.deepEqual(limits, [7]);
  assert.equal(calls.filter((call) => call === 'sample').length, 1);
});

test('未配置抽检依赖时不采样，拍内其它步骤顺序不变', async () => {
  const calls: string[] = [];
  const runner = new RunScheduler(fakeService(calls), 1000, schedulerPrincipal);
  await runner.tick();
  assert.deepEqual(calls, [
    'pumpFormations',
    'processRunCommands',
    'failClosedDeadBinds',
    'advanceDecisionExpiry',
    'dispatchOutbox',
  ]);
});

test('采样抛错只记本步失败，后续派发照常执行', async () => {
  const calls: string[] = [];
  const runner = new RunScheduler(fakeService(calls), 1000, schedulerPrincipal, {
    spotCheck: fakeSpotCheck(calls, [], 'throw'),
  });
  await runner.tick();
  assert.deepEqual(calls.slice(-2), ['sample', 'dispatchOutbox'], '采样失败后仍要走到派发');
});

test('非法采样批量按既有校验风格抛码，合法值不抛', () => {
  const service = fakeService([]);
  for (const bad of [0, -1, 1.5, 501, Number.NaN]) {
    assert.throws(
      () => new RunScheduler(service, 1000, schedulerPrincipal, { spotCheckBatchSize: bad }),
      /SCHEDULER_SPOT_CHECK_BATCH_INVALID/,
    );
  }
  for (const good of [1, 50, 500]) {
    assert.doesNotThrow(
      () => new RunScheduler(service, 1000, schedulerPrincipal, { spotCheckBatchSize: good }),
    );
  }
  assert.throws(
    () => new RunScheduler(service, 1000, schedulerPrincipal, { batchSize: 0 }),
    /SCHEDULER_BATCH_INVALID/,
    '既有批量校验码保持不变',
  );
  assert.throws(
    () => new RunScheduler(service, 1000, schedulerPrincipal, { leaseTtlMs: 500 }),
    /SCHEDULER_LEASE_INVALID/,
    '既有租约校验码保持不变',
  );
});


test('配置审计链完整性泵时每拍触发一次增量推进且排在派发之前', async () => {
  const calls: string[] = [];
  const runner = new RunScheduler(fakeService(calls), 1000, schedulerPrincipal, {
    auditIntegrity: {
      advance: async () => {
        calls.push('auditIntegrity');
        return { skipped: false, advancedRows: 0 };
      },
    },
  });
  await runner.tick();
  assert.deepEqual(calls.slice(-2), ['auditIntegrity', 'dispatchOutbox']);
});

test('审计链完整性泵推进抛错只记本步，后续派发照常执行', async () => {
  const calls: string[] = [];
  const runner = new RunScheduler(fakeService(calls), 1000, schedulerPrincipal, {
    auditIntegrity: {
      advance: async () => {
        calls.push('auditIntegrity');
        throw new Error('integrity exploded');
      },
    },
  });
  await runner.tick();
  assert.deepEqual(calls.slice(-2), ['auditIntegrity', 'dispatchOutbox']);
  await new Promise((resolve) => setImmediate(resolve));
});
