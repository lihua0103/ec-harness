/** 控制面存储底座两处扩容：PlatformStore 暴露底层句柄与库文件路径，发布审批写入支持
 *  修订号比对（CAS）。全部用真实临时库，不接触任何既有库文件。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PlatformError } from '../src/registry.js';
import { PlatformStore, facadePgUrlForStore, type ReleaseApprovalRecord } from '../src/store.js';
import { PgConnection } from '../src/pg/pg-connection.js';

const T0 = '2026-01-01T00:00:10.000Z';
const T1 = '2026-01-01T00:00:20.000Z';

/** 临时控制面库：store 建到最新级；用例自己负责关闭与清理。 */
function freshStore(): { dir: string; path: string; store: PlatformStore } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-store-exposure-'));
  const path = join(dir, 'control.sqlite');
  return { dir, path, store: new PlatformStore(path) };
}

const approval = (patch: Partial<ReleaseApprovalRecord> = {}): ReleaseApprovalRecord => ({
  approvalId: 'approval-1',
  appId: 'listing',
  appVersion: '1.0.0',
  releaseDigest: 'a'.repeat(64),
  state: 'ACTIVE',
  approvedBy: 'operator:test',
  approvedAt: T0,
  revision: 1,
  ...patch,
});

const isStale = (error: unknown): boolean =>
  error instanceof PlatformError && error.code === 'APP_APPROVAL_REVISION_STALE';

test('句柄与库文件路径可读：db 可查询，storePath 等于传入路径派生的门面 URL', () => {
  const { dir, path, store } = freshStore();
  try {
    assert.ok(store.db instanceof PgConnection);
    const row = store.db.prepare('SELECT 1 AS one').get() as { one: number };
    assert.equal(row.one, 1);
    // PG 时代 storePath 是由传入路径派生的门面连接串（同一路径恒同一库），且对暴露口隐去凭据（pg:// 前缀）。
    const derived = new URL(facadePgUrlForStore(resolve(path)));
    assert.equal(store.storePath, `pg://${derived.host}${derived.pathname}`);
    assert.equal(store.storePath, store.location);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('不传 expectedRevision 时仍整条 UPSERT，既有调用方行为不变', () => {
  const { dir, store } = freshStore();
  try {
    store.approvalPut(approval());
    assert.equal(store.approvalGet('listing', '1.0.0')?.releaseDigest, 'a'.repeat(64));
    store.approvalPut(approval({ releaseDigest: 'b'.repeat(64), revision: 4, approvedAt: T1 }));
    const stored = store.approvalGet('listing', '1.0.0');
    assert.equal(stored?.releaseDigest, 'b'.repeat(64));
    assert.equal(stored?.revision, 4);
    assert.equal(store.approvalList().length, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expectedRevision = null：首次新建落 revision 1，再次抛 APP_APPROVAL_REVISION_STALE 且不覆盖', () => {
  const { dir, store } = freshStore();
  try {
    store.approvalPut(approval({ revision: 9 }), null);
    const created = store.approvalGet('listing', '1.0.0');
    assert.equal(created?.revision, 1);
    assert.equal(created?.releaseDigest, 'a'.repeat(64));
    assert.throws(() => store.approvalPut(approval({ releaseDigest: 'c'.repeat(64) }), null), isStale);
    const kept = store.approvalGet('listing', '1.0.0');
    assert.equal(kept?.releaseDigest, 'a'.repeat(64));
    assert.equal(kept?.revision, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('数字比对成功：按主键更新且修订号加一', () => {
  const { dir, store } = freshStore();
  try {
    store.approvalPut(approval());
    store.approvalPut(approval({ releaseDigest: 'd'.repeat(64), approvedAt: T1 }), 1);
    const stored = store.approvalGet('listing', '1.0.0');
    assert.equal(stored?.revision, 2);
    assert.equal(stored?.releaseDigest, 'd'.repeat(64));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('数字不符：抛 APP_APPROVAL_REVISION_STALE 且记录未变', () => {
  const { dir, store } = freshStore();
  try {
    store.approvalPut(approval());
    assert.throws(() => store.approvalPut(approval({ releaseDigest: 'e'.repeat(64) }), 7), isStale);
    const stored = store.approvalGet('listing', '1.0.0');
    assert.equal(stored?.releaseDigest, 'a'.repeat(64));
    assert.equal(stored?.revision, 1);
    assert.equal(store.approvalList().length, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('撤销审批也按数字比对：state 变 REVOKED 且修订号加一', () => {
  const { dir, store } = freshStore();
  try {
    store.approvalPut(approval());
    store.approvalPut(
      approval({ state: 'REVOKED', revokedAt: T1, revokeReason: '回滚', approvedAt: T0 }),
      1,
    );
    const stored = store.approvalGet('listing', '1.0.0');
    assert.equal(stored?.state, 'REVOKED');
    assert.equal(stored?.revokeReason, '回滚');
    assert.equal(stored?.revision, 2);
    assert.throws(
      () => store.approvalPut(approval({ state: 'REVOKED', revokedAt: T1, revokeReason: '回滚' }), 1),
      isStale,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧库无 revision 列：读口按缺省 1 返回不抛错，写入时幂等补列且不改阶梯版本号', () => {
  const { dir, store } = freshStore();
  try {
    // 门面模板自带 revision 列；先删掉以模拟「存量库缺列」，幂等补列路径才能被真实走到。
    store.db.exec('ALTER TABLE release_approvals DROP COLUMN revision');
    // PG 门面库没有 user_version（版本随 control-schema.sql 内容进模板库名）；「不改阶梯版本号」
    // 用等价断言表达：补列后列清单恰为补列前再加 revision 一列，无任何其他结构变动。
    const approvalColumns = (): string[] =>
      (
        store.db
          .prepare(
            "SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='release_approvals' ORDER BY ordinal_position",
          )
          .all() as Array<{ name: string }>
      ).map((row) => String(row.name));
    const legacyBody = JSON.stringify({
      approvalId: 'approval-legacy',
      appId: 'legacy-app',
      appVersion: '0.9.0',
      releaseDigest: 'f'.repeat(64),
      state: 'ACTIVE',
      approvedBy: 'operator:test',
      approvedAt: T0,
    });
    store.db
      .prepare(
        `INSERT INTO release_approvals(app_id,app_version,approval_id,release_digest,state,body,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run('legacy-app', '0.9.0', 'approval-legacy', 'f'.repeat(64), 'ACTIVE', legacyBody, T0, T0);
    const legacy = store.approvalGet('legacy-app', '0.9.0');
    assert.equal(legacy?.revision, 1);
    const columnsBefore = approvalColumns();
    assert.equal(columnsBefore.includes('revision'), false);
    store.approvalPut(approval({ appId: 'legacy-app', appVersion: '0.9.0', releaseDigest: 'f'.repeat(64) }), 1);
    const columnsAfter = approvalColumns();
    assert.equal(columnsAfter.includes('revision'), true);
    assert.equal(store.approvalGet('legacy-app', '0.9.0')?.revision, 2);
    assert.deepEqual(
      columnsAfter.filter((column) => column !== 'revision'),
      columnsBefore,
      '幂等补列不得带来 revision 之外的任何结构变动',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
