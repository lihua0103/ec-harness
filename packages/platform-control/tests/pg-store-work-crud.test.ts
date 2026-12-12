/** PostgreSQL 版 work-crud 移植函数的合同测试：连真实 PostgreSQL（测试库 ecpgcrud_test），
 *  每个用例前重建库并应用 pg/control-schema.sql，覆盖 14 个函数的正常路径与两条关键断言
 *  （workUpdate 的修订号乐观锁、workQuery 的非法游标）。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { PlatformError } from '../src/registry.js';
import {
  appGet, draftGet, draftPut, openReviewForRun, reviewGet, reviewInsert, reviewUpdate,
  reviewsForRun, workCommentInsert, workCommentsForWork, workFacets, workGet, workQuery, workUpdate,
} from '../src/pg/store/work-crud.js';
import { canonical, type AppRecord, type ProjectRecord, type ReviewRecord, type WorkRecord,
  type WorkspaceRecord } from '../src/store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = 'ecpgcrud_test';
const NOW = '2026-01-01T00:00:00.000Z';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);

let conn: PgConnection;

const resetDatabase = (): void => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    admin.exec(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    admin.close();
  }
  const fresh = new PgConnection(DB_URL);
  try {
    fresh.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
  } finally {
    fresh.close();
  }
};

const workRecord = (workId: string, projectId: string, overrides: Partial<WorkRecord> = {}): WorkRecord => ({
  workId,
  projectId,
  appId: 'app-a',
  appVersion: '1.0.0',
  title: workId,
  createdBy: 'alice',
  state: 'ACTIVE',
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const insertWork = (work: WorkRecord): void => {
  conn.prepare('INSERT INTO works(work_id,project_id,app_id,app_version,state,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(work.workId, work.projectId, work.appId, work.appVersion, work.state, canonical(work), work.createdAt, work.updatedAt);
};

const reviewRecord = (reviewId: string, runId: string, overrides: Partial<ReviewRecord> = {}): ReviewRecord => ({
  reviewId,
  runId,
  state: 'REQUESTED',
  requestedBy: 'alice',
  revision: 1,
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

before(() => {
  resetDatabase();
  conn = new PgConnection(DB_URL);
});

after(() => {
  conn?.close();
});

test('① workGet 回读与缺失', () => {
  const work = workRecord('w-get', 'p-1');
  insertWork(work);
  assert.deepEqual(workGet(conn, 'w-get'), work);
  assert.equal(workGet(conn, 'w-missing'), undefined);
});

test('② workQuery 过滤 + 分页游标', () => {
  insertWork(workRecord('w-q1', 'p-2', { updatedAt: '2026-01-03T00:00:00.000Z', batch: 'B-1', assignee: 'bob' }));
  insertWork(workRecord('w-q2', 'p-2', { updatedAt: '2026-01-02T00:00:00.000Z', title: 'Alpha 工作' }));
  insertWork(workRecord('w-q3', 'p-2', { updatedAt: '2026-01-01T00:00:00.000Z', assignee: null }));
  const first = workQuery(conn, { projectId: 'p-2' }, null, 2);
  assert.deepEqual(first.items.map((item) => item.workId), ['w-q1', 'w-q2']);
  assert.ok(first.nextCursor);
  const second = workQuery(conn, { projectId: 'p-2' }, first.nextCursor, 2);
  assert.deepEqual(second.items.map((item) => item.workId), ['w-q3']);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(workQuery(conn, { batch: 'B-1' }, null, 10).items.map((item) => item.workId), ['w-q1']);
  assert.deepEqual(workQuery(conn, { assignee: null, projectId: 'p-2' }, null, 10).items.map((item) => item.workId),
    ['w-q2', 'w-q3']);
  assert.deepEqual(workQuery(conn, { q: 'alpha' }, null, 10).items.map((item) => item.workId), ['w-q2']);
  assert.deepEqual(workQuery(conn, { projectIds: [] }, null, 10), { items: [], nextCursor: null });
});

test('③ workQuery 非法游标抛 WORK_PAGE_INVALID', () => {
  assert.throws(() => workQuery(conn, {}, 'not-a-base64-cursor', 10), (error: unknown) =>
    error instanceof PlatformError && error.code === 'WORK_PAGE_INVALID');
});

test('④ workUpdate 正常更新递增修订号', () => {
  const work = workRecord('w-upd', 'p-3', { revision: 1 });
  insertWork(work);
  workUpdate(conn, { ...work, state: 'ARCHIVED', updatedAt: '2026-02-01T00:00:00.000Z' }, 1);
  const after = workGet(conn, 'w-upd');
  assert.ok(after);
  assert.equal(after!.state, 'ARCHIVED');
  assert.equal(after!.revision, 2);
});

test('⑤ workUpdate 旧修订号更新失败（乐观锁）', () => {
  const work = workRecord('w-lock', 'p-3', { revision: 3 });
  insertWork(work);
  assert.throws(() => workUpdate(conn, { ...work, state: 'ARCHIVED' }, 2), (error: unknown) =>
    error instanceof PlatformError && error.code === 'WORK_REVISION_STALE');
  assert.equal(workGet(conn, 'w-lock')!.revision, 3);
  assert.equal(workGet(conn, 'w-lock')!.state, 'ACTIVE');
});

test('⑥ workFacets 五维桶（含项目名标签）', () => {
  const project: ProjectRecord = {
    projectId: 'p-3', name: '项目三', code: 'P3', source: 'local', createdBy: 'alice', createdAt: NOW,
  };
  conn.prepare('INSERT INTO projects(project_id,body) VALUES(?,?)').run('p-3', canonical(project));
  const workspace: WorkspaceRecord = {
    workspaceId: 'ws-f', projectId: 'p-3', name: '工作区', directory: 'D:/ws', revision: 1,
    createdBy: 'alice', createdAt: NOW,
  };
  conn.prepare('INSERT INTO project_workspaces(workspace_id,project_id,directory,body) VALUES(?,?,?,?)')
    .run('ws-f', 'p-3', 'D:/ws', canonical(workspace));
  insertWork(workRecord('w-f1', 'p-3', { workspaceId: 'ws-f', batch: 'B-9' }));
  insertWork(workRecord('w-f2', 'p-3'));
  const facets = workFacets(conn, ['p-3']);
  assert.deepEqual(facets.states, [{ key: 'ACTIVE', count: 3 }, { key: 'ARCHIVED', count: 1 }]);
  assert.deepEqual(facets.projectIds, [{ key: 'p-3', count: 4, label: '项目三' }]);
  assert.deepEqual(facets.workspaces, [{ key: 'ws-f', count: 1, label: '工作区' }]);
  assert.deepEqual(facets.batches, [{ key: 'B-9', count: 1 }]);
  assert.deepEqual(workFacets(conn, []), {
    states: [], appIds: [], projectIds: [], workspaces: [], batches: [],
  });
});

test('⑦ workCommentInsert 分配工作内 seq', () => {
  const first = workCommentInsert(conn, { commentId: 'c-1', workId: 'w-c', author: 'alice', body: '  第一  ', createdAt: NOW });
  assert.equal(first.seq, 1);
  assert.equal(first.body, '第一');
  const second = workCommentInsert(conn, { commentId: 'c-2', workId: 'w-c', author: 'bob', body: '第二', createdAt: NOW });
  assert.equal(second.seq, 2);
  assert.throws(() => workCommentInsert(conn, { commentId: 'c-1', workId: 'w-c', author: 'bob', body: 'x', createdAt: NOW }),
    (error: unknown) => error instanceof PlatformError && error.code === 'WORK_COMMENT_ALREADY_EXISTS');
});

test('⑧ workCommentsForWork 分页与 total', () => {
  const page = workCommentsForWork(conn, 'w-c', 1, 1);
  assert.equal(page.total, 2);
  assert.deepEqual(page.items.map((item) => item.commentId), ['c-2']);
  assert.throws(() => workCommentsForWork(conn, 'w-c', 0, 0),
    (error: unknown) => error instanceof PlatformError && error.code === 'WORK_COMMENT_INVALID');
});

test('⑨ appGet 按版本与最新一条', () => {
  const draft = { descriptor: { appId: 'app-a', version: '1.0.0' }, plan: null } as unknown as AppRecord['draft'];
  const record: AppRecord = {
    appId: 'app-a', appVersion: '1.0.0', state: 'ACTIVE', createdAt: NOW, draft,
    plan: null as unknown as AppRecord['plan'], releaseDigest: 'digest-1',
  };
  const body = { ...record };
  conn.prepare('INSERT INTO app_releases(app_id,app_version,release_digest,state,body,created_at) VALUES(?,?,?,?,?,?)')
    .run(record.appId, record.appVersion, record.releaseDigest, record.state, canonical(body), record.createdAt);
  const got = appGet(conn, 'app-a', '1.0.0');
  assert.ok(got);
  assert.equal(got!.appId, 'app-a');
  assert.equal(appGet(conn, 'app-a')!.appVersion, '1.0.0');
  assert.equal(appGet(conn, 'app-a', '9.9.9'), undefined);
});

test('⑩ reviewInsert + reviewGet', () => {
  const record = reviewRecord('r-1', 'run-1');
  reviewInsert(conn, record);
  assert.deepEqual(reviewGet(conn, 'r-1'), record);
  assert.equal(reviewGet(conn, 'r-missing'), undefined);
});

test('⑪ reviewsForRun 与 openReviewForRun', () => {
  reviewInsert(conn, reviewRecord('r-2', 'run-1', { createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' }));
  assert.deepEqual(reviewsForRun(conn, 'run-1').map((item) => item.reviewId), ['r-1', 'r-2']);
  assert.equal(openReviewForRun(conn, 'run-1')!.reviewId, 'r-2');
  assert.equal(openReviewForRun(conn, 'run-none'), undefined);
});

test('⑫ reviewUpdate 修订号 CAS', () => {
  const current = reviewGet(conn, 'r-1')!;
  const next = { ...current, state: 'APPROVED' as const, revision: 2, updatedAt: '2026-03-01T00:00:00.000Z' };
  assert.equal(reviewUpdate(conn, next, 1), true);
  assert.equal(reviewGet(conn, 'r-1')!.state, 'APPROVED');
  assert.equal(reviewUpdate(conn, { ...next, state: 'REJECTED' }, 1), false);
  assert.equal(reviewGet(conn, 'r-1')!.state, 'APPROVED');
});

test('⑬ draftGet 缺省值与回读', () => {
  assert.deepEqual(draftGet(conn, 'w-d', 'alice'), { text: '', revision: 0, updatedAt: '' });
  assert.equal(draftPut(conn, 'w-d', 'alice', '草稿', 0)!.revision, 1);
  assert.equal(draftGet(conn, 'w-d', 'alice').text, '草稿');
});

test('⑭ draftPut 修订号不符返回 null', () => {
  assert.equal(draftPut(conn, 'w-d', 'alice', '过期写入', 0), null);
  assert.equal(draftGet(conn, 'w-d', 'alice').text, '草稿');
});
