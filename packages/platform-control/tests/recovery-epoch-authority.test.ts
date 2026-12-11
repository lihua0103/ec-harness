/** Tests for the recovery epoch authority sidecar (R10): monotonic epochs outside the control
 *  store, chain verification, torn-tail tolerance and input validation. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformError } from '../src/registry.js';
import {
  advanceRecoveryEpoch,
  readRecoveryEpoch,
  recoveryEpochPath,
  verifyRecoveryEpochLog,
  verifyRecoveryEpochLogText,
  type RecoveryEpochLogVerdict,
} from '../src/recovery/recovery-epoch.js';

const newStore = (): { dir: string; storePath: string } => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-recovery-epoch-'));
  return { dir, storePath: join(dir, 'control.sqlite') };
};

const logText = (storePath: string): string => readFileSync(recoveryEpochPath(storePath), 'utf8');

const expectEpochError = (block: () => unknown, code: string): void => {
  assert.throws(block, (error: unknown) => error instanceof PlatformError && error.code === code);
};

test('missing sidecar reads as epoch 0 and the read never creates the file', () => {
  const { dir, storePath } = newStore();
  try {
    assert.deepEqual(readRecoveryEpoch(storePath), { epoch: 0 });
    assert.deepEqual(verifyRecoveryEpochLog(storePath), { ok: true, epoch: 0 });
    assert.equal(existsSync(recoveryEpochPath(storePath)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('three advances produce epochs 1,2,3 in a three-line verifiable log', () => {
  const { dir, storePath } = newStore();
  try {
    const first = advanceRecoveryEpoch(storePath, { reason: 'restore-1', actor: 'ops', at: '2026-01-01T00:00:00.000Z' });
    const second = advanceRecoveryEpoch(storePath, { reason: 'restore-2', actor: 'ops', at: '2026-01-02T00:00:00.000Z' });
    const third = advanceRecoveryEpoch(storePath, { reason: 'restore-3', actor: 'ops', at: '2026-01-03T00:00:00.000Z' });
    assert.deepEqual([first.epoch, second.epoch, third.epoch], [1, 2, 3]);
    assert.equal(first.prevDigest, '0'.repeat(64));
    assert.equal(second.prevDigest, first.digest);
    assert.equal(third.prevDigest, second.digest);
    const current = readRecoveryEpoch(storePath);
    assert.equal(current.epoch, 3);
    assert.equal(current.record?.digest, third.digest);
    assert.equal(logText(storePath).trim().split('\n').length, 3);
    assert.deepEqual(verifyRecoveryEpochLog(storePath), { ok: true, epoch: 3 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tampering a middle record fails verification and reading with RECOVERY_EPOCH_CHAIN_INVALID', () => {
  const expectChainBroken = (verdict: RecoveryEpochLogVerdict, detailPattern: RegExp): void => {
    if (verdict.ok) throw new Error(`expected a broken-chain verdict, got ok epoch ${verdict.epoch}`);
    assert.equal(verdict.code, 'RECOVERY_EPOCH_CHAIN_INVALID');
    assert.match(verdict.detail, detailPattern);
  };
  const runCase = (mutate: (record: { epoch: number; reason: string }) => void): void => {
    const fresh = newStore();
    try {
      advanceRecoveryEpoch(fresh.storePath, { reason: 'restore-1', actor: 'ops', at: '2026-01-01T00:00:00.000Z' });
      advanceRecoveryEpoch(fresh.storePath, { reason: 'restore-2', actor: 'ops', at: '2026-01-02T00:00:00.000Z' });
      advanceRecoveryEpoch(fresh.storePath, { reason: 'restore-3', actor: 'ops', at: '2026-01-03T00:00:00.000Z' });
      const lines = logText(fresh.storePath).split('\n');
      const middle = JSON.parse(lines[1]) as { epoch: number; reason: string };
      mutate(middle);
      lines[1] = JSON.stringify(middle);
      const tampered = lines.join('\n');
      expectChainBroken(verifyRecoveryEpochLogText(tampered), /record 2/);
      writeFileSync(recoveryEpochPath(fresh.storePath), tampered, 'utf8');
      expectEpochError(() => readRecoveryEpoch(fresh.storePath), 'RECOVERY_EPOCH_CHAIN_INVALID');
      expectChainBroken(verifyRecoveryEpochLog(fresh.storePath), /record 2/);
    } finally {
      rmSync(fresh.dir, { recursive: true, force: true });
    }
  };
  runCase((record) => {
    record.epoch = 9;
  });
  runCase((record) => {
    record.reason = 'forged';
  });
});

test('a torn trailing half-line is ignored as an unfinished advance', () => {
  const { dir, storePath } = newStore();
  try {
    advanceRecoveryEpoch(storePath, { reason: 'restore-1', actor: 'ops', at: '2026-01-01T00:00:00.000Z' });
    const last = advanceRecoveryEpoch(storePath, { reason: 'restore-2', actor: 'ops', at: '2026-01-02T00:00:00.000Z' });
    appendFileSync(recoveryEpochPath(storePath), '{"epoch":3,"at":"2026-01-0', 'utf8');
    const current = readRecoveryEpoch(storePath);
    assert.equal(current.epoch, 2);
    assert.equal(current.record?.digest, last.digest);
    assert.deepEqual(verifyRecoveryEpochLog(storePath), { ok: true, epoch: 2 });
    // The next advance continues from the last complete record, replacing the torn tail.
    const next = advanceRecoveryEpoch(storePath, { reason: 'restore-3', actor: 'ops', at: '2026-01-03T00:00:00.000Z' });
    assert.equal(next.epoch, 3);
    assert.equal(next.prevDigest, last.digest);
    assert.deepEqual(verifyRecoveryEpochLog(storePath), { ok: true, epoch: 3 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('blank reason or actor and a backwards or non-ISO at are rejected without appending', () => {
  const { dir, storePath } = newStore();
  try {
    advanceRecoveryEpoch(storePath, { reason: 'restore-1', actor: 'ops', at: '2026-01-02T00:00:00.000Z' });
    expectEpochError(() => advanceRecoveryEpoch(storePath, { reason: '  ', actor: 'ops', at: '2026-01-03T00:00:00.000Z' }), 'RECOVERY_EPOCH_INPUT_INVALID');
    expectEpochError(() => advanceRecoveryEpoch(storePath, { reason: 'restore-2', actor: '', at: '2026-01-03T00:00:00.000Z' }), 'RECOVERY_EPOCH_INPUT_INVALID');
    expectEpochError(() => advanceRecoveryEpoch(storePath, { reason: 'restore-2', actor: 'ops', at: '2026-01-01T00:00:00.000Z' }), 'RECOVERY_EPOCH_TIME_INVALID');
    expectEpochError(() => advanceRecoveryEpoch(storePath, { reason: 'restore-2', actor: 'ops', at: 'yesterday' }), 'RECOVERY_EPOCH_TIME_INVALID');
    assert.equal(logText(storePath).trim().split('\n').length, 1);
    assert.deepEqual(verifyRecoveryEpochLog(storePath), { ok: true, epoch: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('identical input from zero yields identical digest sequences on separate stores', () => {
  const input = { reason: 'restore', actor: 'ops', at: '2026-01-01T00:00:00.000Z' };
  const first = newStore();
  const second = newStore();
  try {
    const a1 = advanceRecoveryEpoch(first.storePath, { ...input });
    const b1 = advanceRecoveryEpoch(second.storePath, { ...input });
    assert.equal(a1.digest, b1.digest);
    assert.equal(logText(first.storePath), logText(second.storePath));
    assert.deepEqual(verifyRecoveryEpochLog(first.storePath), verifyRecoveryEpochLog(second.storePath));
  } finally {
    rmSync(first.dir, { recursive: true, force: true });
    rmSync(second.dir, { recursive: true, force: true });
  }
});
