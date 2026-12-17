// WB-09 工作评论持久化：建表可重复执行、工作内 seq 从 1 递增、插入校验、编辑按 edited_at 做乐观
// 并发、撤回幂等且保留正文、列表按 seq 排序并分页。
// 夹具改为回滚式：隔离运行器同一个库 + 私有 schema，每例事务回滚，不再逐例建库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { withRollbackFixture } from './pg-rollback-fixture.js';
import {
  applyWorkCommentSchema,
  WORK_COMMENT_SCHEMA_ID,
} from '../src/collaboration/work-comment-schema.js';
import {
  workCommentEdit,
  workCommentGet,
  workCommentInsert,
  workCommentListForWork,
  workCommentWithdraw,
  type WorkCommentInsertInput,
} from '../src/collaboration/work-comment-store.js';

const commentInput = (
  commentId: string,
  patch: Partial<WorkCommentInsertInput> = {},
): WorkCommentInsertInput => ({
  commentId,
  workId: 'work-1',
  author: 'reviewer-a',
  body: '请补充剂量调整的依据。',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...patch,
});

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const isInvalidField = (field: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === 'WORK_COMMENT_INVALID' && error.message === field;

test('schema 可重复执行且表名与标识固定', (t) => {
  withRollbackFixture(t, 'pcr_work_comment', applyWorkCommentSchema, (db) => {
    applyWorkCommentSchema(db);
    applyWorkCommentSchema(db);
    assert.equal(WORK_COMMENT_SCHEMA_ID, 'dsh.work-comments/1');
    const tables = db.prepare(
      'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY table_name',
    ).all()
      .map((row) => String(row.name));
    assert.ok(tables.includes('work_comments'));
  });
});

test('同一工作内的 seq 从 1 起严格递增，读回与写入一致', (t) => {
  withRollbackFixture(t, 'pcr_work_comment', applyWorkCommentSchema, (db) => {
    applyWorkCommentSchema(db);
    const first = workCommentInsert(db, commentInput('c-1'));
    const second = workCommentInsert(db, commentInput('c-2'));
    const third = workCommentInsert(db, commentInput('c-3'));
    assert.deepEqual([first.seq, second.seq, third.seq], [1, 2, 3]);
    assert.deepEqual(workCommentGet(db, 'c-2'), second);
    assert.equal(workCommentGet(db, 'c-missing'), undefined);
    // 不同工作各自从 1 开始编号。
    assert.equal(workCommentInsert(db, commentInput('c-4', { workId: 'work-2' })).seq, 1);
  });
});

test('comment_id 重复插入抛 WORK_COMMENT_ALREADY_EXISTS 且不占号', (t) => {
  withRollbackFixture(t, 'pcr_work_comment', applyWorkCommentSchema, (db) => {
    applyWorkCommentSchema(db);
    workCommentInsert(db, commentInput('c-1'));
    assert.throws(
      () => workCommentInsert(db, commentInput('c-1')),
      isPlatformError('WORK_COMMENT_ALREADY_EXISTS'),
    );
    assert.equal(workCommentListForWork(db, 'work-1').total, 1);
    assert.equal(workCommentInsert(db, commentInput('c-2')).seq, 2);
  });
});

test('非法入参抛 WORK_COMMENT_INVALID 并带字段名，零写入', (t) => {
  withRollbackFixture(t, 'pcr_work_comment', applyWorkCommentSchema, (db) => {
    applyWorkCommentSchema(db);
    assert.throws(
      () => workCommentInsert(db, commentInput('c-1', { author: '' })),
      isInvalidField('author'),
    );
    assert.throws(
      () => workCommentInsert(db, commentInput('c-2', { author: 'a'.repeat(201) })),
      isInvalidField('author'),
    );
    assert.throws(
      () => workCommentInsert(db, commentInput('c-3', { body: '   \n\t ' })),
      isInvalidField('body'),
    );
    assert.throws(
      () => workCommentInsert(db, commentInput('c-4', { body: 'b'.repeat(4001) })),
      isInvalidField('body'),
    );
    assert.equal(workCommentListForWork(db, 'work-1').total, 0);
  });
});

test('编辑按 expectedEditedAt 做乐观并发，过期的一方零写入', (t) => {
  withRollbackFixture(t, 'pcr_work_comment', applyWorkCommentSchema, (db) => {
    applyWorkCommentSchema(db);
    workCommentInsert(db, commentInput('c-1'));
    const first = workCommentEdit(
      db, 'c-1', { body: '第一次修改', expectedEditedAt: null }, '2026-01-02T00:00:00.000Z',
    );
    assert.equal(first.body, '第一次修改');
    assert.equal(first.editedAt, '2026-01-02T00:00:00.000Z');
    assert.throws(
      () => workCommentEdit(
        db, 'c-1', { body: '并发的第二次修改', expectedEditedAt: null }, '2026-01-03T00:00:00.000Z',
      ),
      isPlatformError('WORK_COMMENT_REVISION_STALE'),
    );
    assert.equal(workCommentGet(db, 'c-1')?.body, '第一次修改');
    assert.equal(workCommentGet(db, 'c-1')?.editedAt, '2026-01-02T00:00:00.000Z');
    // 拿新的 edited_at 重试即通过。
    const second = workCommentEdit(
      db, 'c-1', { body: '第二次修改', expectedEditedAt: '2026-01-02T00:00:00.000Z' }, '2026-01-03T00:00:00.000Z',
    );
    assert.equal(second.body, '第二次修改');
    assert.equal(second.editedAt, '2026-01-03T00:00:00.000Z');
  });
});

test('撤回后不能编辑，撤回幂等且保留正文', (t) => {
  withRollbackFixture(t, 'pcr_work_comment', applyWorkCommentSchema, (db) => {
    applyWorkCommentSchema(db);
    workCommentInsert(db, commentInput('c-1'));
    const withdrawn = workCommentWithdraw(db, 'c-1', '2026-01-04T00:00:00.000Z');
    assert.equal(withdrawn.withdrawnAt, '2026-01-04T00:00:00.000Z');
    assert.equal(withdrawn.body, commentInput('c-1').body);
    assert.throws(
      () => workCommentEdit(
        db, 'c-1', { body: '撤回后的修改', expectedEditedAt: null }, '2026-01-05T00:00:00.000Z',
      ),
      isPlatformError('WORK_COMMENT_WITHDRAWN'),
    );
    // 幂等：再次撤回不改时间、不报错。
    assert.deepEqual(workCommentWithdraw(db, 'c-1', '2026-01-06T00:00:00.000Z'), withdrawn);
    assert.throws(() => workCommentWithdraw(db, 'c-missing', '2026-01-06T00:00:00.000Z'),
      isPlatformError('WORK_COMMENT_NOT_FOUND'));
  });
});

test('列表按 seq 升序分页，total 忽略窗口', (t) => {
  withRollbackFixture(t, 'pcr_work_comment', applyWorkCommentSchema, (db) => {
    applyWorkCommentSchema(db);
    for (const id of ['c-1', 'c-2', 'c-3']) workCommentInsert(db, commentInput(id));
    workCommentInsert(db, commentInput('other-1', { workId: 'work-2' }));
    const all = workCommentListForWork(db, 'work-1');
    assert.deepEqual(all.items.map((item) => item.commentId), ['c-1', 'c-2', 'c-3']);
    assert.equal(all.total, 3);
    const page = workCommentListForWork(db, 'work-1', 1, 1);
    assert.deepEqual(page.items.map((item) => item.commentId), ['c-2']);
    assert.equal(page.total, 3);
    const empty = workCommentListForWork(db, 'work-1', 2, 2);
    assert.deepEqual(empty.items.map((item) => item.commentId), ['c-3']);
    assert.deepEqual(workCommentListForWork(db, 'work-missing'), { items: [], total: 0 });
  });
});

test('越界分页参数抛 WORK_COMMENT_INVALID 并带字段名', (t) => {
  withRollbackFixture(t, 'pcr_work_comment', applyWorkCommentSchema, (db) => {
    applyWorkCommentSchema(db);
    assert.throws(
      () => workCommentListForWork(db, 'work-1', 0),
      isInvalidField('limit'),
    );
    assert.throws(
      () => workCommentListForWork(db, 'work-1', 201),
      isInvalidField('limit'),
    );
    assert.throws(
      () => workCommentListForWork(db, 'work-1', 50, -1),
      isInvalidField('offset'),
    );
  });
});
