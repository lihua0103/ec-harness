import test from 'node:test';
import assert from 'node:assert/strict';
import type { RunCommandMessage } from '../src/command-outbox-store.js';
import {
  createRunCommandProcessor,
  type RunCommandProcessorOptions,
  type RunCommandProcessorPorts,
} from '../src/run-command/run-command-processor.js';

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

/** 内存假端口：按 command-outbox-store 的状态机语义实现，并记录调用顺序与参数。 */
class MemoryPorts implements RunCommandProcessorPorts {
  readonly messages = new Map<string, RunCommandMessage>();
  readonly events: string[] = [];
  readonly acks: { messageId: string; claimEpoch: number }[] = [];
  readonly retries: {
    messageId: string;
    claimEpoch: number;
    nextAttemptAt: string;
    lastError: string;
    maxAttempts: number;
  }[] = [];
  reclaimed = 0;
  failClaimOf = new Set<string>();
  dueOverride: RunCommandMessage[] | undefined;

  constructor(messages: RunCommandMessage[]) {
    for (const message of messages) this.messages.set(message.messageId, message);
  }

  due(now: string, limit: number): RunCommandMessage[] {
    this.events.push('due');
    if (this.dueOverride !== undefined) return this.dueOverride.slice(0, limit);
    return [...this.messages.values()]
      .filter((message) => message.state === 'PENDING' && message.nextAttemptAt <= now)
      .slice(0, limit);
  }

  claim(messageId: string, claimedBy: string, now: string, leaseMs: number): RunCommandMessage | undefined {
    this.events.push(`claim:${messageId}`);
    const message = this.messages.get(messageId);
    if (message === undefined || message.state !== 'PENDING' || this.failClaimOf.has(messageId)) return undefined;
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
    this.events.push(`ack:${messageId}`);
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
    this.events.push(`retry:${messageId}`);
    const message = this.messages.get(messageId);
    if (message === undefined || message.state !== 'CLAIMED' || message.claimEpoch !== claimEpoch) return false;
    this.retries.push({ messageId, claimEpoch, nextAttemptAt, lastError, maxAttempts });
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
    this.events.push(`reclaim:${now}`);
    return this.reclaimed;
  }
}

/** 固定参数的处理器选项；退避默认立即到期，便于同一个 now 连续 tick。 */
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

test('a DONE handler is acked with the claim epoch and counted as done', async () => {
  const ports = new MemoryPorts([pendingMessage('m-1')]);
  const processor = createRunCommandProcessor(ports, optionsOf());
  processor.register('run.cancel', async () => 'DONE');
  assert.deepEqual(await processor.tick(now), { reclaimed: 0, claimed: 1, done: 1, retried: 0, dead: 0 });
  assert.deepEqual(ports.acks, [{ messageId: 'm-1', claimEpoch: 1 }]);
  assert.equal(ports.messages.get('m-1')?.state, 'DONE');
});

test('a throwing handler retries and turns DEAD once attempts reach maxAttempts', async () => {
  const ports = new MemoryPorts([pendingMessage('m-1')]);
  const processor = createRunCommandProcessor(ports, optionsOf({ maxAttempts: 2 }));
  processor.register('run.cancel', async () => {
    throw new Error('boom');
  });
  assert.deepEqual(await processor.tick(now), { reclaimed: 0, claimed: 1, done: 0, retried: 1, dead: 0 });
  assert.equal(ports.messages.get('m-1')?.lastError, 'boom');
  assert.deepEqual(await processor.tick(now), { reclaimed: 0, claimed: 1, done: 0, retried: 0, dead: 1 });
  assert.equal(ports.messages.get('m-1')?.state, 'DEAD');
  assert.equal(ports.retries.length, 2);
});

test('a DEAD outcome retries with maxAttempts 0 and lands in DEAD immediately', async () => {
  const ports = new MemoryPorts([pendingMessage('m-1')]);
  const processor = createRunCommandProcessor(ports, optionsOf());
  processor.register('run.cancel', async () => 'DEAD');
  assert.deepEqual(await processor.tick(now), { reclaimed: 0, claimed: 1, done: 0, retried: 0, dead: 1 });
  assert.deepEqual(ports.retries, [
    { messageId: 'm-1', claimEpoch: 1, nextAttemptAt: now, lastError: 'RUN_COMMAND_DEAD', maxAttempts: 0 },
  ]);
  assert.equal(ports.messages.get('m-1')?.state, 'DEAD');
});

test('an unregistered kind retries as HANDLER_MISSING until it turns DEAD', async () => {
  const ports = new MemoryPorts([pendingMessage('m-1')]);
  const processor = createRunCommandProcessor(ports, optionsOf({ maxAttempts: 2 }));
  assert.deepEqual(await processor.tick(now), { reclaimed: 0, claimed: 1, done: 0, retried: 1, dead: 0 });
  assert.equal(ports.retries[0].lastError, 'RUN_COMMAND_HANDLER_MISSING');
  assert.deepEqual(await processor.tick(now), { reclaimed: 0, claimed: 1, done: 0, retried: 0, dead: 1 });
  assert.equal(ports.messages.get('m-1')?.state, 'DEAD');
});

test('a failed claim is skipped and leaves every counter at zero', async () => {
  const ports = new MemoryPorts([pendingMessage('m-1')]);
  ports.dueOverride = [pendingMessage('m-1')];
  ports.failClaimOf.add('m-1');
  const processor = createRunCommandProcessor(ports, optionsOf());
  processor.register('run.cancel', async () => 'DONE');
  assert.deepEqual(await processor.tick(now), { reclaimed: 0, claimed: 0, done: 0, retried: 0, dead: 0 });
  assert.equal(ports.acks.length, 0);
});

test('tick reclaims expired leases before due and reports the reclaimed count', async () => {
  const ports = new MemoryPorts([]);
  ports.reclaimed = 3;
  const processor = createRunCommandProcessor(ports, optionsOf());
  assert.deepEqual(await processor.tick(now), { reclaimed: 3, claimed: 0, done: 0, retried: 0, dead: 0 });
  assert.deepEqual(ports.events, [`reclaim:${now}`, 'due']);
});

test('registering the same kind twice throws RUN_COMMAND_HANDLER_DUPLICATE', () => {
  const ports = new MemoryPorts([]);
  const processor = createRunCommandProcessor(ports, optionsOf());
  processor.register('run.cancel', async () => 'DONE');
  assert.throws(() => {
    processor.register('run.cancel', async () => 'DONE');
  }, /RUN_COMMAND_HANDLER_DUPLICATE/);
});
