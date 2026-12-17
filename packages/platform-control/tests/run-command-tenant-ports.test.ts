import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunCommandProcessorPorts } from '../src/run-command/run-command-ports.js';
import type { RunCommandMessage } from '../src/command-outbox-store.js';
import type { PlatformStorePort } from '../src/store.js';

const now = '2026-01-01T00:00:10.000Z';
const tenant = 'org-a';

/** run_command_outbox 一行的内存形态（纯 mock 用，不触真实存储）。 */
const messageOf = (messageId: string, tenantId?: string): RunCommandMessage => ({
  messageId,
  kind: 'run.bind-knowledge',
  runId: 'run-1',
  idempotencyKey: `idem-${messageId}`,
  payloadVersion: 1,
  payloadDigest: 'a'.repeat(64),
  payload: '{}',
  state: 'PENDING',
  attempts: 0,
  nextAttemptAt: '2026-01-01T00:00:00.000Z',
  claimedBy: null,
  claimExpiresAt: null,
  claimEpoch: 0,
  lastError: null,
  expectedRevision: null,
  ...(tenantId === undefined ? {} : { tenantId }),
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

/** 纯 mock 记录：事务进出、set_config 取值、五端口转发参数与罐头返回。 */
interface TenantStoreMock {
  store: PlatformStorePort;
  state: {
    orgContext: string;
    begun: number;
    committed: number;
    rolledBack: number;
    depthAtAction: number[];
    setConfigValues: string[];
    dueCalls: Array<[string, number]>;
    claimCalls: Array<[string, string, string, number]>;
    ackCalls: Array<[string, number]>;
    retryCalls: Array<[string, number, string, string, number]>;
    reclaimCalls: string[];
  };
}

/** 只实现端口装配用到的 transaction、db 与五个 runCommand* 成员的 store 替身：事务模拟
 *  PG 语义（is_local=true 的 set_config 随提交/回滚失效，异常回滚重抛）；db 只认两条租户
 *  上下文语句，其余 SQL 直接抛错保持替身诚实。 */
const tenantStoreMock = (canned: { due?: RunCommandMessage[]; claimed?: RunCommandMessage } = {}): TenantStoreMock => {
  const state = {
    orgContext: '',
    begun: 0,
    committed: 0,
    rolledBack: 0,
    depthAtAction: [] as number[],
    setConfigValues: [] as string[],
    dueCalls: [] as Array<[string, number]>,
    claimCalls: [] as Array<[string, string, string, number]>,
    ackCalls: [] as Array<[string, number]>,
    retryCalls: [] as Array<[string, number, string, string, number]>,
    reclaimCalls: [] as string[],
  };
  const db = {
    prepare: (sql: string) => ({
      get: (...args: unknown[]) => {
        if (sql.includes("current_setting('app.org_id'")) return { org_id: state.orgContext.length > 0 ? state.orgContext : null };
        if (sql.includes("set_config('app.org_id'")) {
          state.setConfigValues.push(String(args[0]));
          state.orgContext = String(args[0]);
          return { set_config: args[0] };
        }
        throw new Error(`unexpected sql in tenant mock: ${sql}`);
      },
    }),
  };
  const store = {
    transaction: <T,>(action: () => T): T => {
      state.begun += 1;
      state.depthAtAction.push(state.begun - state.committed - state.rolledBack - 1);
      const previous = state.orgContext;
      try {
        const result = action();
        state.committed += 1;
        state.orgContext = previous;
        return result;
      } catch (error) {
        state.rolledBack += 1;
        state.orgContext = previous;
        throw error;
      }
    },
    db,
    runCommandDue: (at: string, limit: number): RunCommandMessage[] => {
      state.dueCalls.push([at, limit]);
      return canned.due ?? [];
    },
    runCommandClaim: (messageId: string, claimedBy: string, at: string, leaseMs: number): RunCommandMessage | undefined => {
      state.claimCalls.push([messageId, claimedBy, at, leaseMs]);
      return canned.claimed;
    },
    runCommandAck: (messageId: string, claimEpoch: number): boolean => {
      state.ackCalls.push([messageId, claimEpoch]);
      return true;
    },
    runCommandRetry: (
      messageId: string,
      claimEpoch: number,
      nextAttemptAt: string,
      lastError: string,
      maxAttempts: number,
    ): 'PENDING' | 'DEAD' | false => {
      state.retryCalls.push([messageId, claimEpoch, nextAttemptAt, lastError, maxAttempts]);
      return 'PENDING';
    },
    runCommandReclaimExpired: (at: string): number => {
      state.reclaimCalls.push(at);
      return 3;
    },
  } as unknown as PlatformStorePort;
  return { store, state };
};

/** 端口工厂测试入口：缺省即本测试租户；空白租户用例绕开它直接调工厂，避免默认参数吃掉 undefined。 */
const portsOf = (store: PlatformStorePort, tenantId: string = tenant) =>
  createRunCommandProcessorPorts(store, { workerId: 'worker-default', leaseMs: 60_000, tenantId });

const platformErrorOf = (error: unknown): { code: string; message: string } => {
  assert.ok(error instanceof Error);
  return { code: (error as { code?: string }).code ?? '', message: error.message };
};

test('空白租户在工厂即拒绝：未触事务，绝不空租户绕过', () => {
  for (const tenantId of [undefined, '', '   ']) {
    const { store, state } = tenantStoreMock();
    assert.throws(
      () => createRunCommandProcessorPorts(store, { workerId: 'worker-default', leaseMs: 60_000, tenantId }),
      (error: unknown) => platformErrorOf(error).code === 'RUN_COMMAND_TENANT_REQUIRED',
    );
    assert.equal(state.begun, 0);
  }
});

test('五个端口都在短事务内参数化设 app.org_id，且同步收尾不悬挂', () => {
  const { store, state } = tenantStoreMock({ claimed: messageOf('m-1', tenant) });
  const ports = portsOf(store);
  // 每个端口调用都落在顶层事务里（depthAtAction 全为 0），返回即事务已收尾。
  assert.ok(Array.isArray(ports.due(now, 7)));
  assert.equal(ports.claim('m-1', 'worker-1', now, 30_000)?.messageId, 'm-1');
  assert.equal(ports.ack('m-1', 1), true);
  assert.equal(ports.retry('m-1', 1, now, 'boom', 3), 'PENDING');
  assert.equal(ports.reclaimExpired(now), 3);
  assert.deepEqual(state.depthAtAction, [0, 0, 0, 0, 0]);
  assert.equal(state.begun, 5);
  assert.equal(state.committed, 5);
  assert.equal(state.rolledBack, 0);
  // is_local=true：每次 set_config 都带目标租户，事务收尾后上下文失效。
  assert.deepEqual(state.setConfigValues, [tenant, tenant, tenant, tenant, tenant]);
  assert.equal(state.orgContext, '');
  // 转发参数如实透传（缺省补齐之外的路径不变）。
  assert.deepEqual(state.dueCalls, [[now, 7]]);
  assert.deepEqual(state.ackCalls, [['m-1', 1]]);
  assert.deepEqual(state.retryCalls, [['m-1', 1, now, 'boom', 3]]);
  assert.deepEqual(state.reclaimCalls, [now]);
});

test('claim 的 workerId 与租约缺省补齐保持原语义', () => {
  const { store, state } = tenantStoreMock({ claimed: messageOf('m-1', tenant) });
  const ports = portsOf(store);
  ports.claim('m-1', '', now, 0);
  assert.deepEqual(state.claimCalls, [['m-1', 'worker-default', now, 60_000]]);
  ports.claim('m-1', 'worker-1', now, 30_000);
  assert.deepEqual(state.claimCalls[1], ['m-1', 'worker-1', now, 30_000]);
});

test('上下文已被别的租户占据即拒绝：内部调用零执行、事务回滚', () => {
  const { store, state } = tenantStoreMock({ due: [messageOf('m-1', tenant)] });
  state.orgContext = 'org-b';
  const ports = portsOf(store);
  assert.throws(() => ports.due(now, 7), (error: unknown) => platformErrorOf(error).code === 'RUN_KNOWLEDGE_TENANT_CONTEXT_MISMATCH');
  assert.deepEqual(state.setConfigValues, []);
  assert.deepEqual(state.dueCalls, []);
  assert.equal(state.begun, 1);
  assert.equal(state.rolledBack, 1);
  assert.equal(state.committed, 0);
  // 回滚后上下文失效，后续同租户调用放行。
  state.orgContext = '';
  assert.deepEqual(ports.due(now, 7), [messageOf('m-1', tenant)]);
});

test('返回消息不属目标租户即拒绝（含旧无归属行），事务回滚不透出', () => {
  // 异租户消息在 due 与 claim 两路都被复核拦下。
  for (const cannedTenant of ['org-b', undefined]) {
    const { store, state } = tenantStoreMock({ due: [messageOf('m-1', cannedTenant)], claimed: messageOf('m-1', cannedTenant) });
    const ports = portsOf(store);
    assert.throws(() => ports.due(now, 7), (error: unknown) => platformErrorOf(error).code === 'RUN_KNOWLEDGE_TENANT_CONTEXT_MISMATCH');
    assert.throws(() => ports.claim('m-1', 'worker-1', now, 30_000), (error: unknown) => platformErrorOf(error).code === 'RUN_KNOWLEDGE_TENANT_CONTEXT_MISMATCH');
    assert.equal(state.rolledBack, 2);
    assert.equal(state.committed, 0);
  }
  // 本租户消息照常透传。
  const ok = tenantStoreMock({ due: [messageOf('m-1', tenant)], claimed: messageOf('m-1', tenant) });
  const okPorts = portsOf(ok.store);
  assert.deepEqual(okPorts.due(now, 7), [messageOf('m-1', tenant)]);
  assert.equal(okPorts.claim('m-1', 'worker-1', now, 30_000)?.tenantId, tenant);
});
