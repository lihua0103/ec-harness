import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { PgConnection } from '../src/pg/pg-connection.js';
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
function freshDb(t: TestContext): { db: PgConnection; store: PlatformStore } {
  const store = new PlatformStore(':memory:');
  return { db: store.db, store };
}

test('recovery_fence.phase 的 CHECK 与相位全集一致：每个合法相位都能插入，未知相位被拒', (t) => {
  const { db, store } = freshDb(t);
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
      /CHECK constraint|violates check constraint/i,
      '相位全集之外的取值必须被库侧拒绝',
    );
  } finally {
    store.close();
    store.close();
  }
});

test('planFenceTransition 按安全整数口径校验：2**53、1.5、-1 均判非法', (t) => {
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

test('NORMAL 幂等路径同样校验入参：已安装且代次相等、缺 now 抛 RECOVERY_EPOCH_INPUT_INVALID', (t) => {
  const { db, store } = freshDb(t);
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
    store.close();
    store.close();
  }
});


