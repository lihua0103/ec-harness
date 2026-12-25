/** EL-06 M3 生产注入件（非 PG）：开关解析两态、缺连接/缺真实 scope 显式阻断、真实
 *  scope 透传进 bridge，以及调度拍恢复调用真实接管方法（reclaimExpiredLeases 写操作）
 *  且绝不触死信重放。连接仅在构造 store 时保存引用，非 PG 用例用空对象替身不触发 I/O。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSchedulerProgressWiring,
  reclaimExpiredProgressLeases,
  resolveSchedulerProgressWiring,
  resumeReclaimedJob,
} from '../src/scheduling/progress-wiring.js';
import type { SchedulerProgressBridge } from '../src/scheduling/progress-dispatch.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const dummyConn = {} as PgConnection;

test('resolveSchedulerProgressWiring：V2 关闭返回 undefined（旧路径零写入）；开启缺连接/缺 scope 显式阻断', () => {
  assert.equal(resolveSchedulerProgressWiring({}, { conn: dummyConn, scope: { tenantId: 't', projectId: 'p' } }), undefined);
  assert.equal(
    resolveSchedulerProgressWiring({ SCHEDULER_PROGRESS_V2: '0' }, { conn: dummyConn, scope: { tenantId: 't', projectId: 'p' } }),
    undefined,
  );
  assert.throws(
    () => resolveSchedulerProgressWiring({ SCHEDULER_PROGRESS_V2: '1' }, { scope: { tenantId: 't', projectId: 'p' } }),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_PROGRESS_NOT_WIRED',
  );
  assert.throws(
    () => resolveSchedulerProgressWiring({ SCHEDULER_PROGRESS_V2: '1' }, { conn: dummyConn }),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_SCOPE_INVALID',
  );
});

test('createSchedulerProgressWiring：真实部署 scope 透传进 bridge；空白 scope 不得用固定项目蒙混', () => {
  assert.throws(
    () => createSchedulerProgressWiring({ conn: dummyConn, scope: { tenantId: ' ', projectId: '' } }),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_SCOPE_INVALID',
  );
  const wiring = createSchedulerProgressWiring({
    conn: dummyConn,
    scope: { tenantId: 'org-deploy', projectId: 'proj-deploy' },
    maxAttempts: 4,
    leaseTtlMs: 45_000,
    now: () => 1_000_000,
  });
  assert.deepEqual(wiring.scope, { tenantId: 'org-deploy', projectId: 'proj-deploy' });
  assert.equal(wiring.bridge.scope.tenantId, 'org-deploy');
  assert.equal(wiring.bridge.maxAttempts, 4);
  assert.equal(wiring.bridge.leaseTtlMs, 45_000);
  assert.equal(wiring.bridge.store, wiring.store);
  assert.equal(wiring.bridge.ledger, wiring.ledger);
  const resolved = resolveSchedulerProgressWiring(
    { SCHEDULER_PROGRESS_V2: '1' },
    { conn: dummyConn, scope: { tenantId: 'org-deploy', projectId: 'proj-deploy' } },
  );
  assert.equal(resolved?.bridge.scope.projectId, 'proj-deploy');
});

test('reclaimExpiredProgressLeases：缺端口且 V2 启用路径显式阻断；有端口时只调真实接管方法（写），不触死信重放', () => {
  assert.throws(
    () => reclaimExpiredProgressLeases(undefined),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_PROGRESS_NOT_WIRED',
  );
  const calls: string[] = [];
  const seenScopes: unknown[] = [];
  const store = new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      return (...args: unknown[]) => {
        calls.push(prop);
        if (prop === 'reclaimExpiredLeases') {
          seenScopes.push(args[0]);
          return [{ jobId: 'job-1', fromEpoch: 3, newEpoch: 4, unfinishedAttemptKey: 'launch-9' }];
        }
        throw new Error(`unexpected store method: ${prop}`);
      };
    },
  }) as SchedulerProgressBridge['store'];
  const bridge: SchedulerProgressBridge = { store, scope: { tenantId: 'org-x', projectId: 'proj-x' } };
  const result = reclaimExpiredProgressLeases(bridge);
  assert.deepEqual(calls, ['reclaimExpiredLeases'], '恢复只允许真实接管调用，绝无死信重放');
  assert.deepEqual(seenScopes, [{ tenantId: 'org-x', projectId: 'proj-x' }]);
  assert.deepEqual(result.reclaimed, [{ jobId: 'job-1', fromEpoch: 3, newEpoch: 4, unfinishedAttemptKey: 'launch-9' }]);
  assert.equal(result.scope.tenantId, 'org-x');
});

test('resumeReclaimedJob：同业务幂等键在新纪元续派一次（attempt 复用），有效租约内重复续派被拒', () => {
  const beginAttemptKeys: string[] = [];
  let claimCount = 0;
  const store = new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      return (...args: unknown[]) => {
        if (prop === 'claimLease') {
          claimCount += 1;
          if (claimCount > 1) {
            throw Object.assign(new Error('lease active'), { code: 'LEASE_ACTIVE' });
          }
          return { jobId: 'job-r', owner: String(args[2]), leaseEpoch: 5, leaseExpiresAt: 'x', takeover: true, leaseTakeoverCount: 1 };
        }
        if (prop === 'beginAttempt') {
          const input = args[2] as { idempotencyKey: string; leaseEpoch: number; owner: string };
          beginAttemptKeys.push(input.idempotencyKey);
          return { reused: true, record: { jobId: 'job-r', attempt: 1, idempotencyKey: input.idempotencyKey, startedAt: 'x', failedAt: null, reasonCode: null, nextAttemptAt: null, deadLettered: false } };
        }
        throw new Error(`unexpected store method: ${prop}`);
      };
    },
  }) as SchedulerProgressBridge['store'];
  const bridge: SchedulerProgressBridge = {
    store, scope: { tenantId: 'org-r', projectId: 'proj-r' }, leaseTtlMs: 45_000,
  };
  const reclaimed = { jobId: 'job-r', fromEpoch: 4, newEpoch: 5, unfinishedAttemptKey: 'biz-key-9' };
  const resumed = resumeReclaimedJob(bridge, reclaimed, 'worker-new:1');
  assert.equal(resumed.leaseEpoch, 5);
  assert.equal(resumed.reusedAttempt, true);
  assert.equal(resumed.attemptKey, 'biz-key-9');
  assert.deepEqual(beginAttemptKeys, ['biz-key-9'], '续派必须复用未完成尝试的业务幂等键');
  assert.throws(
    () => resumeReclaimedJob(bridge, reclaimed, 'worker-new:2'),
    (error: unknown) => (error as { code?: string }).code === 'LEASE_ACTIVE',
  );
  assert.throws(
    () => resumeReclaimedJob(bridge, reclaimed, '  '),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_INPUT_INVALID',
  );
});
