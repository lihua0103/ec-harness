import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRunCommandProcessorPorts } from '../src/run-command/run-command-ports.js';
import type { RunCommandRecord } from '../src/command-outbox-store.js';
import { PlatformStore } from '../src/store.js';
import { PlatformError } from '../src/registry.js';

const now = '2026-01-01T00:00:10.000Z';

const commandRecord = (messageId: string, overrides: Partial<RunCommandRecord> = {}): RunCommandRecord => ({
  messageId,
  kind: 'run.bind-knowledge',
  runId: 'run-1',
  idempotencyKey: `idem-${messageId}`,
  payloadVersion: 1,
  payloadDigest: 'a'.repeat(64),
  payload: '{}',
  expectedRevision: null,
  tenantId: 'tenant-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

/** 临时库 + 端口；每个用例独立目录，结束即清。 */
function storeWithPorts() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-run-command-ports-'));
  const store = new PlatformStore(join(dir, 'control.sqlite'));
  return { dir, store, ports: createRunCommandProcessorPorts(store, { workerId: 'worker-1', leaseMs: 30_000, tenantId: 'tenant-1' }) };
}

test('端口往返：入队、到期、领取、确认', () => {
  const { dir, store, ports } = storeWithPorts();
  try {
    assert.equal(store.runCommandEnqueue(commandRecord('m-1')), 'ENQUEUED');
    assert.deepEqual(ports.due(now, 10).map((message) => message.messageId), ['m-1']);
    const claimed = ports.claim('m-1', 'worker-1', now, 30_000);
    assert.equal(claimed?.state, 'CLAIMED');
    assert.equal(claimed?.claimEpoch, 1);
    assert.equal(claimed?.claimedBy, 'worker-1');
    // 已认领的消息不能被二次领取。
    assert.equal(ports.claim('m-1', 'worker-1', now, 30_000), undefined);
    assert.equal(ports.ack('m-1', claimed.claimEpoch), true);
    assert.equal(store.runCommandDue(now, 10).length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('端口往返：重试到 DEAD 且死信按 kind 可查', () => {
  const { dir, store, ports } = storeWithPorts();
  try {
    store.runCommandEnqueue(commandRecord('m-2', { kind: 'run.bind-knowledge' }));
    store.runCommandEnqueue(commandRecord('m-other', { kind: 'run.cancel', idempotencyKey: 'idem-other' }));
    const claimed = ports.claim('m-2', 'worker-1', now, 30_000);
    assert.equal(claimed?.state, 'CLAIMED');
    // maxAttempts=1：一次重试即转 DEAD。
    assert.equal(ports.retry('m-2', claimed.claimEpoch, now, 'boom', 1), 'DEAD');
    const dead = store.runCommandDead('run.bind-knowledge', 10);
    assert.deepEqual(dead.map((message) => message.messageId), ['m-2']);
    assert.equal(dead[0].lastError, 'boom');
    // m-other 仍是 PENDING，不在 run.cancel 死信里；陌生 kind 无死信。
    assert.deepEqual(store.runCommandDead('run.cancel', 10), []);
    assert.deepEqual(store.runCommandDead('run.absent', 10), []);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('端口往返：过期认领回收后消息重新到期', () => {
  const { dir, store, ports } = storeWithPorts();
  try {
    store.runCommandEnqueue(commandRecord('m-3'));
    const claimed = ports.claim('m-3', 'worker-1', now, 1_000);
    assert.equal(claimed?.state, 'CLAIMED');
    const later = '2026-01-01T00:01:10.000Z';
    assert.equal(ports.reclaimExpired(later), 1);
    assert.deepEqual(ports.due(later, 10).map((message) => message.messageId), ['m-3']);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('缺租户拒绝：工厂未传 tenantId 抛 RUN_COMMAND_TENANT_REQUIRED', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-run-command-ports-'));
  const store = new PlatformStore(join(dir, 'control.sqlite'));
  try {
    assert.throws(
      () => createRunCommandProcessorPorts(store, { workerId: 'worker-1', leaseMs: 30_000 }),
      (error: unknown) => error instanceof PlatformError && error.code === 'RUN_COMMAND_TENANT_REQUIRED',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
