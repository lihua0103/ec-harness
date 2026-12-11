/** Tests for the startup fence (R10): compare the installed epoch inside the control store with the
 *  outside authority sidecar, install once when needed and hand every superseded in-flight Run to
 *  the ports as UNKNOWN / RECOVERY_EPOCH_SUPERSEDED. The module never touches runs itself, so the
 *  tests drive it through fake ports that record what was asked. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '../src/registry.js';
import { PlatformStore } from '../src/store.js';
import { advanceRecoveryEpoch } from '../src/recovery/recovery-epoch.js';
import { installRecoveryFence, readRecoveryFence } from '../src/recovery/epoch-fence.js';
import { applyLevel7Schema } from '../src/recovery/recovery-fence-schema.js';
import {
  AUTHORITY_EPOCH_ABSENT,
  RECOVERY_EPOCH_SUPERSEDED,
  SUPERSEDED_RUN_AUDIT_ACTION,
  ensureStartupFence,
  type StartupFencePorts,
  type StartupFenceRun,
} from '../src/recovery/startup-fence.js';

const T0 = '2026-01-01T00:00:10.000Z';
const T1 = '2026-01-01T00:00:20.000Z';
const T2 = '2026-01-01T00:00:30.000Z';
const ACTOR = 'service:startup';

/** 临时控制面库：PlatformStore 建到最新级；db 是独立裸连接，旁车落在同一目录下。 */
function freshDb(): { dir: string; db: DatabaseSync; store: PlatformStore; storePath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-startup-fence-'));
  const storePath = join(dir, 'control.sqlite');
  const store = new PlatformStore(storePath);
  const db = new DatabaseSync(storePath);
  applyLevel7Schema(db);
  return { dir, db, store, storePath };
}

/** 一次端口调用的记录：谁被要求记 UNKNOWN、带着什么修订号与原因。 */
interface MarkCall {
  runId: string;
  expectedRevision: number;
  reason: string;
  actor: string;
}

/** 假端口：在途清单由用例给定，markRunUnknown 按 refuse 集合返回 false，审计逐条记下。 */
function fakePorts(
  inFlight: StartupFenceRun[],
  options: { refuse?: string[]; throwFor?: string[] } = {},
): StartupFencePorts & { calls: MarkCall[]; audits: Array<{ actor: string; action: string; target: string; details: unknown }> } {
  const calls: MarkCall[] = [];
  const audits: Array<{ actor: string; action: string; target: string; details: unknown }> = [];
  return {
    calls,
    audits,
    inFlightRuns: () => inFlight,
    markRunUnknown: (input) => {
      calls.push({ ...input });
      if (options.throwFor?.includes(input.runId)) throw Object.assign(new Error('boom'), { code: 'RUN_VERSION_CONFLICT' });
      return !options.refuse?.includes(input.runId);
    },
    audit: (actor, action, target, details) => audits.push({ actor, action, target, details }),
  };
}

const runs = (...ids: Array<[string, number]>): StartupFenceRun[] =>
  ids.map(([runId, revision]) => ({ runId, state: 'RUNNING', revision }));

test('首次启动（无栅栏、无旁车）→ NONE，不写栅栏行', () => {
  const { dir, db, store } = freshDb();
  try {
    const ports = fakePorts(runs(['run-a', 3]));
    const report = ensureStartupFence(db, ports, { storePath: join(dir, 'control.sqlite'), actor: ACTOR, now: T0 });
    assert.equal(report.kind, 'NONE');
    assert.equal(report.reason, AUTHORITY_EPOCH_ABSENT);
    assert.equal(report.installed, null);
    assert.deepEqual(report.runsMarkedUnknown, []);
    assert.equal(readRecoveryFence(db), undefined, '首次启动不得写栅栏行');
    assert.deepEqual(ports.calls, [], '首次启动不得处置在途 Run');
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('恢复后（库内 1、旁车 2）→ RECOVERY，装到 2，在途 Run 记 UNKNOWN 并各写一条审计', () => {
  const { dir, db, store, storePath } = freshDb();
  try {
    installRecoveryFence(db, { authorityEpoch: 1, actor: ACTOR, now: T0 });
    advanceRecoveryEpoch(storePath, { reason: 'RESTORE', actor: ACTOR, at: T0 });
    advanceRecoveryEpoch(storePath, { reason: 'RESTORE', actor: ACTOR, at: T1 });
    const ports = fakePorts(runs(['run-a', 7], ['run-b', 11]));
    const report = ensureStartupFence(db, ports, { storePath, actor: ACTOR, now: T2 });
    assert.equal(report.kind, 'RECOVERY');
    assert.equal(report.fromEpoch, 1);
    assert.equal(report.toEpoch, 2);
    assert.equal(report.installed?.kind, 'RECOVERY');
    assert.equal(readRecoveryFence(db)?.installedEpoch, 2);
    assert.deepEqual(
      ports.calls.map((call) => [call.runId, call.expectedRevision, call.reason]),
      [
        ['run-a', 7, RECOVERY_EPOCH_SUPERSEDED],
        ['run-b', 11, RECOVERY_EPOCH_SUPERSEDED],
      ],
      '原因码固定，修订号取快照修订号',
    );
    assert.deepEqual(report.runsMarkedUnknown.sort(), ['run-a', 'run-b']);
    assert.deepEqual(report.runsSkipped, []);
    assert.equal(ports.audits.length, 2, '每记成功一个 Run 一条审计');
    for (const audit of ports.audits) {
      assert.equal(audit.action, SUPERSEDED_RUN_AUDIT_ACTION);
      assert.equal((audit.details as { reason: string }).reason, RECOVERY_EPOCH_SUPERSEDED);
    }
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('已是最新且 SERVING → NONE，不动在途 Run', () => {
  const { dir, db, store, storePath } = freshDb();
  try {
    installRecoveryFence(db, { authorityEpoch: 2, actor: ACTOR, now: T0 });
    advanceRecoveryEpoch(storePath, { reason: 'RESTORE', actor: ACTOR, at: T0 });
    advanceRecoveryEpoch(storePath, { reason: 'RESTORE', actor: ACTOR, at: T1 });
    const ports = fakePorts(runs(['run-a', 7]));
    const report = ensureStartupFence(db, ports, { storePath, actor: ACTOR, now: T2 });
    assert.equal(report.kind, 'NONE');
    assert.equal(report.reason, undefined);
    assert.equal(report.installed, null);
    assert.equal(report.fromEpoch, 2);
    assert.equal(report.toEpoch, 2);
    assert.deepEqual(ports.calls, []);
    assert.deepEqual(ports.audits, []);
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('重复启动幂等：第二次 NONE 且不再处置任何 Run', () => {
  const { dir, db, store, storePath } = freshDb();
  try {
    installRecoveryFence(db, { authorityEpoch: 1, actor: ACTOR, now: T0 });
    advanceRecoveryEpoch(storePath, { reason: 'RESTORE', actor: ACTOR, at: T0 });
    advanceRecoveryEpoch(storePath, { reason: 'RESTORE', actor: ACTOR, at: T1 });
    const first = fakePorts(runs(['run-a', 7]));
    assert.equal(ensureStartupFence(db, first, { storePath, actor: ACTOR, now: T2 }).kind, 'RECOVERY');
    const second = fakePorts(runs(['run-a', 7]));
    const again = ensureStartupFence(db, second, { storePath, actor: ACTOR, now: T2 });
    assert.equal(again.kind, 'NONE');
    assert.deepEqual(again.runsMarkedUnknown, []);
    assert.deepEqual(second.calls, [], '第二次启动不得再要求记 UNKNOWN');
    assert.deepEqual(second.audits, []);
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('markRunUnknown 返回 false → 记入 runsSkipped，不抛', () => {
  const { dir, db, store, storePath } = freshDb();
  try {
    installRecoveryFence(db, { authorityEpoch: 1, actor: ACTOR, now: T0 });
    advanceRecoveryEpoch(storePath, { reason: 'RESTORE', actor: ACTOR, at: T0 });
    advanceRecoveryEpoch(storePath, { reason: 'RESTORE', actor: ACTOR, at: T1 });
    const ports = fakePorts(runs(['run-a', 7], ['run-b', 11]), { refuse: ['run-b'] });
    const report = ensureStartupFence(db, ports, { storePath, actor: ACTOR, now: T2 });
    assert.equal(report.kind, 'RECOVERY');
    assert.deepEqual(report.runsMarkedUnknown, ['run-a']);
    assert.deepEqual(
      report.runsSkipped.map((skip) => skip.runId),
      ['run-b'],
    );
    assert.equal(report.runsSkipped[0].reason, 'RUN_UNKNOWN_REFUSED');
    assert.equal(ports.audits.length, 1, '被拒的 Run 不写审计');
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('代次回退（库内 2、旁车 1）→ 透传 RECOVERY_EPOCH_REGRESSED，不装不改库', () => {
  const { dir, db, store, storePath } = freshDb();
  try {
    installRecoveryFence(db, { authorityEpoch: 2, actor: ACTOR, now: T0 });
    advanceRecoveryEpoch(storePath, { reason: 'RESTORE', actor: ACTOR, at: T0 });
    const ports = fakePorts(runs(['run-a', 7]));
    assert.throws(
      () => ensureStartupFence(db, ports, { storePath, actor: ACTOR, now: T2 }),
      (error: unknown) => error instanceof PlatformError && error.code === 'RECOVERY_EPOCH_REGRESSED',
    );
    assert.equal(readRecoveryFence(db)?.installedEpoch, 2, '回退被拒后库内代次不变');
    assert.deepEqual(ports.calls, [], '回退被拒后不处置在途 Run');
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('无栅栏行但旁车有代次 → FIRST_ADOPTION，在途 Run 全部被要求记 UNKNOWN', () => {
  const { dir, db, store, storePath } = freshDb();
  try {
    advanceRecoveryEpoch(storePath, { reason: 'RESTORE', actor: ACTOR, at: T0 });
    const ports = fakePorts(runs(['run-a', 5], ['run-b', 9]));
    const report = ensureStartupFence(db, ports, { storePath, actor: ACTOR, now: T1 });
    assert.equal(report.kind, 'FIRST_ADOPTION');
    assert.equal(report.fromEpoch, 0);
    assert.equal(report.toEpoch, 1);
    assert.equal(report.installed?.kind, 'FIRST_ADOPTION');
    assert.equal(readRecoveryFence(db)?.installedEpoch, 1);
    assert.deepEqual(report.runsMarkedUnknown.sort(), ['run-a', 'run-b']);
    assert.deepEqual(
      ports.calls.map((call) => [call.runId, call.expectedRevision]),
      [
        ['run-a', 5],
        ['run-b', 9],
      ],
    );
    assert.equal(ports.audits.length, 2);
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
