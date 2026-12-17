/** withRollbackPlatformStore 的真实行为测试：固定 slot schema 跨 12+ 轮复用、写后下一轮
 *  不可见、不同轮写同键无残留、异常轮整体回滚且异常透传、异步回调拒绝、事务内显式 reconnect
 *  被 fail-closed 拒绝（PG_RECONNECT_IN_TRANSACTION：桥不重建、深度不清零，同事务的第二次
 *  受控写仍随例末回滚）、真实 writerLease 在场（空壳/禁租约实现直接失败）。全部经夹具在
 *  隔离运行器内跑，测试进程不建库、不删除任何对象。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  decisionPackageGet,
  decisionPackageInsert,
  type DecisionPackageRecord,
} from '../src/decision-package-store.js';
import { withRollbackPlatformStore } from './rollback-platform-store.js';

const packageRecord = (packageId: string, patch: Partial<DecisionPackageRecord> = {}): DecisionPackageRecord => ({
  packageId,
  runId: 'run-1',
  workId: 'work-1',
  scenarioId: 'scenario.a',
  subject: 'runtime.upgrade',
  status: 'PENDING',
  level: 2,
  validUntil: '2026-01-02T00:00:00.000Z',
  document: '{"kind":"runtime.upgrade"}',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...patch,
});

const currentSchemaOf = (db: PgConnection): string | null => {
  const row = db.prepare('SELECT current_schema()::text AS s').get() as { s: string | null } | undefined;
  return row?.s ?? null;
};

test('across 13 rounds on the fixed slot schema, writes never survive into the next round', () => {
  for (let round = 1; round <= 13; round += 1) {
    withRollbackPlatformStore((store) => {
      const db = store.db;
      // 上一轮已整体回滚：固定键在本轮开头必然不可见。
      assert.equal(decisionPackageGet(db, 'pkg-fixed'), undefined);
      // 不同轮写同键：无残留、无唯一冲突，当轮写入当轮可读。
      decisionPackageInsert(db, packageRecord('pkg-fixed', {
        updatedAt: `2026-01-01T00:00:${String(round).padStart(2, '0')}Z`,
      }));
      decisionPackageInsert(db, packageRecord(`pkg-round-${round}`));
      assert.deepEqual(decisionPackageGet(db, `pkg-round-${round}`), packageRecord(`pkg-round-${round}`));
      // 真实 writerLease 在场：租约状态非空且 epoch 至少 1（空壳、禁租约或 mock 在这里直接失败）。
      const lease = store.writerLeaseStatus();
      assert.notEqual(lease, null);
      assert.equal(lease!.epoch >= 1, true);
      // 嵌套事务照常可用（SAVEPOINT），随例末整体回滚。
      store.transaction(() => {
        decisionPackageInsert(db, packageRecord('pkg-nested-outer'));
        store.transaction(() => {
          decisionPackageInsert(db, packageRecord('pkg-nested-inner'));
          assert.notEqual(decisionPackageGet(db, 'pkg-nested-inner'), undefined);
        });
        assert.notEqual(decisionPackageGet(db, 'pkg-nested-outer'), undefined);
      });
    });
  }
});

test('a round that throws after writing rolls everything back and passes the exception through', () => {
  const boom = new Error('写入后失败的一轮');
  assert.throws(
    () => withRollbackPlatformStore((store) => {
      decisionPackageInsert(store.db, packageRecord('pkg-doomed'));
      throw boom;
    }),
    (error) => error === boom,
  );
  // 异常轮已整体回滚：写入不落盘，下一轮从干净状态开始。
  withRollbackPlatformStore((store) => {
    assert.equal(decisionPackageGet(store.db, 'pkg-doomed'), undefined);
  });
});

test('async callbacks are rejected outright before the rollback sentinel fires', () => {
  assert.throws(
    () => withRollbackPlatformStore(() => Promise.resolve('async')),
    (error) => error instanceof Error && error.message.includes('同步函数'),
  );
});

test('reconnect inside the rollback transaction is refused fail-closed and the same-transaction write still rolls back with the example', () => {
  withRollbackPlatformStore((store) => {
    const schema = currentSchemaOf(store.db);
    assert.notEqual(schema, null);
    assert.notEqual(schema, 'public');
    // 事务内显式重连必须被 fail-closed 拒绝：不得重建桥、不得清零深度（否则例末回滚失效、写入裸提交）。
    assert.throws(
      () => store.db.reconnect(),
      (error: unknown) => (error as { code?: string }).code === 'PG_RECONNECT_IN_TRANSACTION',
    );
    assert.equal(store.db.isTransaction, true, 'reconnect 被拒后仍在同一事务（深度未被清零）');
    // 同一事务内的第二次受控写仍落 slot schema：当轮可读，例末整体 ROLLBACK 后不落盘。
    decisionPackageInsert(store.db, packageRecord('pkg-after-reconnect'));
    assert.notEqual(decisionPackageGet(store.db, 'pkg-after-reconnect'), undefined);
  });
  withRollbackPlatformStore((store) => {
    assert.equal(decisionPackageGet(store.db, 'pkg-after-reconnect'), undefined);
  });
});
