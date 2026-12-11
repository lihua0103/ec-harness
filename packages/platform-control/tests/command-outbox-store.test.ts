import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformStore } from '../src/store.js';
import {
  runCommandAck,
  runCommandClaim,
  runCommandDue,
  runCommandEnqueue,
  runCommandList,
  runCommandReclaimExpired,
  runCommandRetry,
  type RunCommandRecord,
} from '../src/command-outbox-store.js';

/** 独立写连接：PlatformStore 负责建表，模块函数直接收这条连接。 */
const writable = (path: string): DatabaseSync => new DatabaseSync(path, { allowExtension: false });

const commandRecord = (messageId: string, overrides: Partial<RunCommandRecord> = {}): RunCommandRecord => ({
  messageId,
  kind: 'run.cancel',
  runId: 'run-1',
  idempotencyKey: `idem-${messageId}`,
  payloadVersion: 1,
  payloadDigest: 'a'.repeat(64),
  payload: '{}',
  expectedRevision: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

test('enqueue is idempotent by key and the message round-trips with its initial state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-command-outbox-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const db = writable(path);
    try {
      assert.equal(runCommandEnqueue(db, commandRecord('m-1')), 'ENQUEUED');
      // 同一 idempotency_key 再入队：不插行。
      assert.equal(runCommandEnqueue(db, commandRecord('m-2', { idempotencyKey: 'idem-m-1' })), 'DUPLICATE');
      const list = runCommandList(db, 'run-1');
      assert.equal(list.length, 1);
      const message = list[0];
      assert.equal(message.messageId, 'm-1');
      assert.equal(message.state, 'PENDING');
      assert.equal(message.attempts, 0);
      assert.equal(message.claimEpoch, 0);
      assert.equal(message.claimedBy, null);
      assert.equal(message.claimExpiresAt, null);
      assert.equal(message.lastError, null);
      assert.equal(message.expectedRevision, null);
      assert.equal(message.nextAttemptAt, message.createdAt);
      assert.deepEqual(runCommandList(db, 'run-absent'), []);
    } finally {
      db.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('due picks only PENDING rows at or before now, oldest first, capped by limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-command-outbox-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const db = writable(path);
    try {
      runCommandEnqueue(db, commandRecord('m-late', { createdAt: '2026-01-01T00:03:00.000Z' }));
      runCommandEnqueue(db, commandRecord('m-early', { createdAt: '2026-01-01T00:01:00.000Z' }));
      runCommandEnqueue(db, commandRecord('m-mid', { createdAt: '2026-01-01T00:02:00.000Z' }));
      // now 恰等于 due 边界：<= now 的都算到期。
      assert.deepEqual(
        runCommandDue(db, '2026-01-01T00:02:00.000Z', 10).map((message) => message.messageId),
        ['m-early', 'm-mid'],
      );
      assert.deepEqual(
        runCommandDue(db, '2026-01-01T00:03:00.000Z', 2).map((message) => message.messageId),
        ['m-early', 'm-mid'],
      );
      // 已认领的不再出现在 due 里。
      runCommandClaim(db, 'm-early', 'worker-1', '2026-01-01T00:03:00.000Z', 60000);
      assert.deepEqual(
        runCommandDue(db, '2026-01-01T00:03:00.000Z', 10).map((message) => message.messageId),
        ['m-mid', 'm-late'],
      );
    } finally {
      db.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('claim bumps attempts and epoch, and ack needs the matching epoch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-command-outbox-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const db = writable(path);
    try {
      runCommandEnqueue(db, commandRecord('m-1'));
      // 非 PENDING 的前置条件：消息不存在时认领返回 undefined。
      assert.equal(runCommandClaim(db, 'm-absent', 'worker-1', '2026-01-01T00:01:00.000Z', 60000), undefined);
      const claimed = runCommandClaim(db, 'm-1', 'worker-1', '2026-01-01T00:01:00.000Z', 60000);
      assert.deepEqual(
        { state: claimed?.state, attempts: claimed?.attempts, epoch: claimed?.claimEpoch, by: claimed?.claimedBy },
        { state: 'CLAIMED', attempts: 1, epoch: 1, by: 'worker-1' },
      );
      assert.equal(claimed?.claimExpiresAt, '2026-01-01T00:02:00.000Z');
      // 已 CLAIMED 的再认领被拒。
      assert.equal(runCommandClaim(db, 'm-1', 'worker-2', '2026-01-01T00:01:30.000Z', 60000), undefined);
      // epoch 不等的 ack 返回 false 且不改状态。
      assert.equal(runCommandAck(db, 'm-1', 2), false);
      assert.equal(runCommandList(db, 'run-1')[0].state, 'CLAIMED');
      // epoch 相等的 ack 置 DONE。
      assert.equal(runCommandAck(db, 'm-1', 1), true);
      const done = runCommandList(db, 'run-1')[0];
      assert.equal(done.state, 'DONE');
      assert.equal(done.claimedBy, null);
      assert.equal(done.claimExpiresAt, null);
      // DONE 之后再 ack 不成立。
      assert.equal(runCommandAck(db, 'm-1', 1), false);
    } finally {
      db.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expired claims are reclaimed and a stale epoch can no longer ack or retry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-command-outbox-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const db = writable(path);
    try {
      runCommandEnqueue(db, commandRecord('m-1'));
      runCommandEnqueue(db, commandRecord('m-2'));
      runCommandClaim(db, 'm-1', 'worker-1', '2026-01-01T00:01:00.000Z', 60000);
      runCommandClaim(db, 'm-2', 'worker-1', '2026-01-01T00:01:00.000Z', 60000);
      // 边界：claim_expires_at 等于 now 不算过期（要求严格小于）。
      assert.equal(runCommandReclaimExpired(db, '2026-01-01T00:02:00.000Z'), 0);
      assert.equal(runCommandReclaimExpired(db, '2026-01-01T00:02:00.001Z'), 2);
      const reclaimed = runCommandList(db, 'run-1');
      assert.equal(reclaimed[0].state, 'PENDING');
      assert.equal(reclaimed[0].claimedBy, null);
      assert.equal(reclaimed[0].claimEpoch, 1);
      // 旧 epoch 的 ack/retry 都失效（消息已回 PENDING，不是 CLAIMED）。
      assert.equal(runCommandAck(db, 'm-1', 1), false);
      assert.equal(runCommandRetry(db, 'm-1', 1, '2026-01-01T00:03:00.000Z', 'late', 5), false);
      // 回收后再认领：epoch 递增到 2。
      assert.equal(runCommandClaim(db, 'm-1', 'worker-2', '2026-01-01T00:03:00.000Z', 60000)?.claimEpoch, 2);
      assert.equal(runCommandAck(db, 'm-1', 2), true);
    } finally {
      db.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('retry returns to PENDING with backoff until the attempt budget runs out, then DEAD', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-command-outbox-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const db = writable(path);
    try {
      runCommandEnqueue(db, commandRecord('m-1'));
      const first = runCommandClaim(db, 'm-1', 'worker-1', '2026-01-01T00:01:00.000Z', 60000);
      assert.equal(first?.claimEpoch, 1);
      // 第一次失败：回到 PENDING，写 next_attempt_at 与 last_error。
      assert.equal(
        runCommandRetry(db, 'm-1', 1, '2026-01-01T00:05:00.000Z', 'executor unavailable', 2),
        'PENDING',
      );
      const retried = runCommandList(db, 'run-1')[0];
      assert.equal(retried.state, 'PENDING');
      assert.equal(retried.attempts, 1);
      assert.equal(retried.nextAttemptAt, '2026-01-01T00:05:00.000Z');
      assert.equal(retried.lastError, 'executor unavailable');
      assert.equal(retried.claimedBy, null);
      // 未到 next_attempt_at 前不 due。
      assert.deepEqual(runCommandDue(db, '2026-01-01T00:04:00.000Z', 10), []);
      const second = runCommandClaim(db, 'm-1', 'worker-2', '2026-01-01T00:05:00.000Z', 60000);
      assert.equal(second?.claimEpoch, 2);
      assert.equal(second?.attempts, 2);
      // attempts 达到上限：置 DEAD。
      assert.equal(
        runCommandRetry(db, 'm-1', 2, '2026-01-01T00:09:00.000Z', 'still down', 2),
        'DEAD',
      );
      const dead = runCommandList(db, 'run-1')[0];
      assert.equal(dead.state, 'DEAD');
      assert.equal(dead.lastError, 'still down');
      assert.equal(dead.claimEpoch, 2);
      assert.equal(runCommandClaim(db, 'm-1', 'worker-3', '2026-01-01T00:09:00.000Z', 60000), undefined);
    } finally {
      db.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
