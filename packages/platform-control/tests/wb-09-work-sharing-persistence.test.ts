/** WB-09 共享范围持久化：work_shares 建表可重复执行、授予后重开同一库文件仍能读到、
 *  重复授予幂等（同一主键只一行并刷新授予时刻）、未装配 shareStore 时回退内存端口仍可用。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import type { WorkRecord } from '../src/store.js';
import type { WorkCommentRecord } from '../src/collaboration/work-comment-store.js';
import { applyWorkCommentSchema } from '../src/collaboration/work-comment-schema.js';
import {
  createWorkCollabService,
  type WorkCollabServiceDeps,
} from '../src/collaboration/work-collab-service.js';
import {
  applyWorkShareSchema,
  createWorkShareStore,
  WORK_SHARE_SCHEMA_ID,
} from '../src/collaboration/work-share-store.js';

const AT = '2026-12-11T00:00:00.000Z';
const operator: Principal = { actorId: 'op-1', kind: 'operator' };

const workRecord = (workId: string): WorkRecord => ({
  workId,
  projectId: 'SYN-001',
  appId: 'listing',
  appVersion: '1.0.0',
  title: '协作工作',
  createdBy: 'op-1',
  state: 'ACTIVE',
  createdAt: AT,
  updatedAt: AT,
  revision: 1,
});

/** 未注入 shareStore 的依赖：只覆盖本用例用到的读口与空写口。 */
const depsWithoutShareStore = (work: WorkRecord): WorkCollabServiceDeps => ({
  getWork: (workId) => {
    if (workId !== work.workId) throw new PlatformError('WORK_NOT_FOUND', workId);
    return work;
  },
  updateWork: () => {},
  insertComment: (input): WorkCommentRecord => ({ ...input, seq: 1 }),
  commentsForWork: () => ({ items: [], total: 0 }),
  authorize: () => {},
  now: () => AT,
});

test('work_shares schema 可重复执行且表名与标识固定', () => {
  const db = new DatabaseSync(':memory:');
  try {
    // 第 7 级阶梯步（applyWorkCommentSchema）同时建出 work_shares，再单独重放也无副作用。
    applyWorkCommentSchema(db);
    applyWorkShareSchema(db);
    applyWorkShareSchema(db);
    assert.equal(WORK_SHARE_SCHEMA_ID, 'dsh.work-shares/1');
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
      .map((row) => String(row.name));
    assert.ok(tables.includes('work_shares'));
  } finally {
    db.close();
  }
});

test('授予后重开同一库文件仍能读到共享范围', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb09-share-'));
  const file = join(dir, 'control.sqlite');
  try {
    const first = new DatabaseSync(file);
    try {
      applyWorkShareSchema(first);
      createWorkShareStore(first, { principalId: operator.actorId, now: () => AT }).set('work-1', 'project');
    } finally {
      first.close();
    }
    const reopened = new DatabaseSync(file);
    try {
      const store = createWorkShareStore(reopened, { principalId: operator.actorId });
      assert.equal(store.get('work-1'), 'project');
      assert.equal(store.get('work-missing'), undefined);
      const row = reopened
        .prepare('SELECT principal_id, granted_by, granted_at FROM work_shares WHERE work_id=?')
        .get('work-1') as Record<string, unknown>;
      assert.equal(String(row.principal_id), operator.actorId);
      assert.equal(String(row.granted_by), operator.actorId);
      assert.equal(String(row.granted_at), AT);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('重复授予幂等：同一主键只一行并刷新授予时刻', () => {
  const db = new DatabaseSync(':memory:');
  try {
    applyWorkShareSchema(db);
    createWorkShareStore(db, { principalId: operator.actorId, now: () => AT }).set('work-1', 'project');
    createWorkShareStore(db, { principalId: operator.actorId, now: () => '2026-12-11T00:01:00.000Z' })
      .set('work-1', 'project');
    const rows = db.prepare('SELECT scope, granted_at FROM work_shares WHERE work_id=?').all('work-1') as
      Array<Record<string, unknown>>;
    assert.equal(rows.length, 1);
    assert.equal(String(rows[0]?.scope), 'project');
    assert.equal(String(rows[0]?.granted_at), '2026-12-11T00:01:00.000Z');
  } finally {
    db.close();
  }
});

test('未装配 shareStore 时回退内存端口仍可用', () => {
  const service = createWorkCollabService(depsWithoutShareStore(workRecord('work-fallback')));
  assert.deepEqual(service.shareScope(operator, 'work-fallback'),
    { workId: 'work-fallback', scope: 'private' });
  assert.deepEqual(service.share(operator, 'work-fallback', { scope: 'team', expectedRevision: 1 }),
    { workId: 'work-fallback', scope: 'team' });
  assert.deepEqual(service.shareScope(operator, 'work-fallback'),
    { workId: 'work-fallback', scope: 'team' });
});
