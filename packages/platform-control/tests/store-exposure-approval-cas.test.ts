/** 控制面存储底座两处扩容：PlatformStore 暴露底层句柄与库文件路径，发布审批写入支持
 *  修订号比对（CAS）。全部用真实临时库，不接触任何既有库文件。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '../src/registry.js';
import { PlatformStore, type ReleaseApprovalRecord } from '../src/store.js';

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

test('句柄与库文件路径可读：db 可查询，storePath 等于传入路径', () => {
  const { dir, path, store } = freshStore();
  try {
    assert.ok(store.db instanceof DatabaseSync);
    const row = store.db.prepare('SELECT 1 AS one').get() as { one: number };
    assert.equal(row.one, 1);
    assert.equal(store.storePath, resolve(path));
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
    const versionBefore = Number((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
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
    const columnsBefore = store.db.prepare('PRAGMA table_info(release_approvals)').all() as Array<{ name: string }>;
    assert.equal(columnsBefore.some((column) => column.name === 'revision'), false);
    store.approvalPut(approval({ appId: 'legacy-app', appVersion: '0.9.0', releaseDigest: 'f'.repeat(64) }), 1);
    const columnsAfter = store.db.prepare('PRAGMA table_info(release_approvals)').all() as Array<{ name: string }>;
    assert.equal(columnsAfter.some((column) => column.name === 'revision'), true);
    assert.equal(store.approvalGet('legacy-app', '0.9.0')?.revision, 2);
    const versionAfter = Number((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    assert.equal(versionAfter, versionBefore);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
