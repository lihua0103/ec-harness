import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '../src/registry.js';
import { CONTROL_SCHEMA_VERSION, PlatformStore } from '../src/store.js';
import {
  installRecoveryFence,
  planFenceTransition,
  type FenceInstallInput,
} from '../src/recovery/epoch-fence.js';
import { RECOVERY_FENCE_PHASES } from '../src/recovery/recovery-fence-schema.js';

const T0 = '2026-01-01T00:00:10.000Z';
const T1 = '2026-01-01T00:00:20.000Z';

/** 建到最新级的临时库：store 持有主连接，db 是同一文件的裸连接。 */
function freshDb(): { dir: string; db: DatabaseSync; store: PlatformStore } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-recovery-fence-repair-'));
  const store = new PlatformStore(join(dir, 'control.sqlite'));
  const db = new DatabaseSync(join(dir, 'control.sqlite'));
  return { dir, db, store };
}

const tableExists = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 AS one FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;

const columnExists = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Array<{ name: string }>).some(
    (entry) => entry.name === column,
  );

/** 第 7 级建出的四张表与 outbox 的代次列：用于判定库是否已处于第 7 级形态。 */
const LEVEL7_TABLES = ['usage_reports', 'external_handoffs', 'issue_ledgers', 'recovery_fence'];
const assertLevel7Absent = (db: DatabaseSync): void => {
  for (const table of LEVEL7_TABLES) assert.equal(tableExists(db, table), false, `${table} 不应存在于第 6 级`);
  assert.equal(columnExists(db, 'outbox_messages', 'recovery_epoch'), false, '第 6 级的 outbox 不该有代次列');
};

test('recovery_fence.phase 的 CHECK 与相位全集一致：每个合法相位都能插入，未知相位被拒', () => {
  const { dir, db, store } = freshDb();
  try {
    assert.deepEqual([...RECOVERY_FENCE_PHASES], ['SERVING', 'DRAINING', 'FENCED', 'RECOVERING']);
    for (const phase of RECOVERY_FENCE_PHASES) {
      db.prepare('DELETE FROM recovery_fence').run();
      db.prepare(
        'INSERT INTO recovery_fence(fence_id,installed_epoch,phase,installed_at,actor,reason) VALUES(1,1,?,?,?,NULL)',
      ).run(phase, T0, 'user:op');
      const row = db.prepare('SELECT phase FROM recovery_fence WHERE fence_id = 1').get() as { phase: string };
      assert.equal(row.phase, phase);
    }
    db.prepare('DELETE FROM recovery_fence').run();
    assert.throws(
      () =>
        db
          .prepare(
            'INSERT INTO recovery_fence(fence_id,installed_epoch,phase,installed_at,actor,reason) VALUES(1,1,?,?,?,NULL)',
          )
          .run('PAUSED', T0, 'user:op'),
      /CHECK constraint failed/,
      '相位全集之外的取值必须被库侧拒绝',
    );
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planFenceTransition 按安全整数口径校验：2**53、1.5、-1 均判非法', () => {
  for (const authority of [2 ** 53, 1.5, -1]) {
    assert.throws(
      () => planFenceTransition(undefined, authority),
      (error: unknown) => error instanceof PlatformError && error.code === 'RECOVERY_EPOCH_INVALID',
      `authorityEpoch ${String(authority)} 应判非法`,
    );
  }
  for (const installed of [2 ** 53, 1.5, -1]) {
    assert.throws(
      () => planFenceTransition(installed, 2),
      (error: unknown) => error instanceof PlatformError && error.code === 'RECOVERY_EPOCH_INVALID',
      `installedEpoch ${String(installed)} 应判非法`,
    );
  }
  assert.equal(planFenceTransition(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), 'NORMAL');
});

test('NORMAL 幂等路径同样校验入参：已安装且代次相等、缺 now 抛 RECOVERY_EPOCH_INPUT_INVALID', () => {
  const { dir, db, store } = freshDb();
  try {
    installRecoveryFence(db, { authorityEpoch: 4, actor: 'user:op', now: T0 });
    const missingNow = { authorityEpoch: 4, actor: 'user:op' } as unknown as FenceInstallInput;
    assert.throws(
      () => installRecoveryFence(db, missingNow),
      (error: unknown) => error instanceof PlatformError && error.code === 'RECOVERY_EPOCH_INPUT_INVALID',
    );
    const blankReason = { authorityEpoch: 4, actor: 'user:op', now: T1, reason: '  ' } as FenceInstallInput;
    assert.throws(
      () => installRecoveryFence(db, blankReason),
      (error: unknown) => error instanceof PlatformError && error.code === 'RECOVERY_EPOCH_INPUT_INVALID',
    );
    const report = installRecoveryFence(db, { authorityEpoch: 4, actor: 'user:op', now: T1 });
    assert.equal(report.kind, 'RECOVERY');
    assert.equal(report.fromEpoch, 4);
    assert.equal(report.toEpoch, 4);
    assert.equal(
      Number((db.prepare('SELECT COUNT(*) AS count FROM recovery_fence_events').get() as { count: number }).count),
      1,
      '幂等路径不追加事件',
    );
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('第 6 级建出的库不建第 7 级结构；user_version 被抬到 7 后重开补跑第 7 级', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-recovery-fence-repair-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path, { schemaTargetVersion: 6 }).close();
    const stopped = new DatabaseSync(path, { readOnly: true, allowExtension: false });
    try {
      assert.equal(Number((stopped.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), 6);
      assertLevel7Absent(stopped);
    } finally {
      stopped.close();
    }

    const bare = new DatabaseSync(path);
    try {
      bare.exec('PRAGMA user_version=7;');
    } finally {
      bare.close();
    }

    new PlatformStore(path).close();
    const ro = new DatabaseSync(path, { readOnly: true, allowExtension: false });
    try {
      assert.equal(Number((ro.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), CONTROL_SCHEMA_VERSION);
      for (const table of LEVEL7_TABLES) assert.equal(tableExists(ro, table), true, `补跑后缺 ${table}`);
      assert.equal(columnExists(ro, 'outbox_messages', 'recovery_epoch'), true, '补跑后 outbox 缺代次列');
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('第 7 级结构齐备的库重开不重复建表、版本不变', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-recovery-fence-repair-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path).close();
    new PlatformStore(path).close();
    const ro = new DatabaseSync(path, { readOnly: true, allowExtension: false });
    try {
      assert.equal(Number((ro.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), CONTROL_SCHEMA_VERSION);
      for (const table of LEVEL7_TABLES) assert.equal(tableExists(ro, table), true, `重开后缺 ${table}`);
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
