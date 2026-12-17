import test from 'node:test';
import assert from 'node:assert/strict';
import type { RunCommandMessage } from '../src/command-outbox-store.js';
import {
  createRunCommandProcessor,
  type RunCommandProcessorOptions,
  type RunCommandProcessorPorts,
} from '../src/run-command/run-command-processor.js';

/** run-command processor 的 stale claim epoch 合同验证（纯内存，W3 离线覆盖）：处理期间租约
 *  过期易主后，旧 worker 的 DONE ack 因 epoch 围栏不符被拒，处理器按既有合同把该条处置记为
 *  IGNORED（不计任何落点），行保持在新 owner 手里。这只验证处理器与内存假端口的合同，
 *  不证明下游实际副作用仅一次——真实围栏属 W3。 */

/** 一条 PENDING 消息的固定形状；测试只改关心的列。 */
function pendingMessage(messageId: string, overrides: Partial<RunCommandMessage> = {}): RunCommandMessage {
  return {
    messageId,
    kind: 'run.cancel',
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
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** 内存假端口：状态机语义与 command-outbox-store 一致；额外提供 stealLeaseOf 构造租约易主。 */
class MemoryPorts implements RunCommandProcessorPorts {
  readonly messages = new Map<string, RunCommandMessage>();
  readonly acks: { messageId: string; claimEpoch: number }[] = [];

  constructor(messages: RunCommandMessage[]) {
    for (const message of messages) this.messages.set(message.messageId, message);
  }

  due(now: string, limit: number): RunCommandMessage[] {
    return [...this.messages.values()]
      .filter((message) => message.state === 'PENDING' && message.nextAttemptAt <= now)
      .slice(0, limit);
  }

  claim(messageId: string, claimedBy: string, now: string, leaseMs: number): RunCommandMessage | undefined {
    const message = this.messages.get(messageId);
    if (message === undefined || message.state !== 'PENDING') return undefined;
    const claimed: RunCommandMessage = {
      ...message,
      state: 'CLAIMED',
      attempts: message.attempts + 1,
      claimEpoch: message.claimEpoch + 1,
      claimedBy,
      claimExpiresAt: new Date(Date.parse(now) + leaseMs).toISOString(),
    };
    this.messages.set(messageId, claimed);
    return claimed;
  }

  ack(messageId: string, claimEpoch: number): boolean {
    const message = this.messages.get(messageId);
    if (message === undefined || message.state !== 'CLAIMED' || message.claimEpoch !== claimEpoch) return false;
    this.acks.push({ messageId, claimEpoch });
    this.messages.set(messageId, { ...message, state: 'DONE', claimedBy: null, claimExpiresAt: null });
    return true;
  }

  retry(
    messageId: string,
    claimEpoch: number,
    nextAttemptAt: string,
    lastError: string,
    maxAttempts: number,
  ): 'PENDING' | 'DEAD' | false {
    const message = this.messages.get(messageId);
    if (message === undefined || message.state !== 'CLAIMED' || message.claimEpoch !== claimEpoch) return false;
    if (message.attempts >= maxAttempts) {
      this.messages.set(messageId, { ...message, state: 'DEAD', claimedBy: null, claimExpiresAt: null, lastError });
      return 'DEAD';
    }
    this.messages.set(messageId, {
      ...message,
      state: 'PENDING',
      claimedBy: null,
      claimExpiresAt: null,
      nextAttemptAt,
      lastError,
    });
    return 'PENDING';
  }

  reclaimExpired(now: string): number {
    void now;
    return 0;
  }

  /** 模拟租约过期后由另一个 worker 重新认领：state 回 PENDING（epoch 不变），再按 claim 语义
   *  认领（epoch 加一、attempts 加一）。返回认领后的消息；仅对 CLAIMED 行有效。 */
  stealLeaseOf(messageId: string, anotherWorker: string, now: string, leaseMs: number): RunCommandMessage | undefined {
    const message = this.messages.get(messageId);
    if (message === undefined || message.state !== 'CLAIMED') return undefined;
    const pending: RunCommandMessage = { ...message, state: 'PENDING', claimedBy: null, claimExpiresAt: null };
    this.messages.set(messageId, pending);
    return this.claim(messageId, anotherWorker, now, leaseMs);
  }
}

/** 固定参数的处理器选项；退避默认立即到期。 */
function optionsOf(overrides: Partial<RunCommandProcessorOptions> = {}): RunCommandProcessorOptions {
  return {
    workerId: 'worker-1',
    leaseMs: 30_000,
    maxAttempts: 2,
    batchSize: 10,
    backoffMs: () => 0,
    ...overrides,
  };
}

const now = '2026-01-01T00:00:10.000Z';

test('an ack rejected on a stale claim epoch is ignored and leaves the row to the current owner', async () => {
  const ports = new MemoryPorts([pendingMessage('m-1')]);
  const processor = createRunCommandProcessor(ports, optionsOf());
  processor.register('run.cancel', async () => {
    // 处理期间租约过期、被 worker-2 重新认领：本 worker 持有的 claimEpoch(1) 已成 stale。
    ports.stealLeaseOf('m-1', 'worker-2', now, 30_000);
    return 'DONE';
  });
  assert.deepEqual(await processor.tick(now), { reclaimed: 0, claimed: 1, done: 0, retried: 0, dead: 0 });
  const stored = ports.messages.get('m-1');
  assert.equal(stored?.state, 'CLAIMED');
  assert.equal(stored?.claimedBy, 'worker-2');
  assert.equal(stored?.claimEpoch, 2);
  assert.deepEqual(ports.acks, []);
});
