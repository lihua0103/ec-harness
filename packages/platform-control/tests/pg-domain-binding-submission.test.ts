/** PostgreSQL 版「执行域 / Work-Session 绑定 / 提交意图」方法（domain-binding-submission.ts）的合同测试：
 *  连真实 PostgreSQL，用随机临时库（dbd_<随机>），用例前建库并应用 pg/control-schema.sql，跑完删库。
 *  覆盖 14 个方法的读写、列表排序与三处 CAS（修订号 / 状态）冲突场景。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  bindingForSession,
  bindingInsert,
  bindingUpdate,
  bindingsForWork,
  domainGet,
  domainInsert,
  domainList,
  domainUpdate,
  primaryBindingForWork,
  submissionByRequest,
  submissionGet,
  submissionInsert,
  submissionUpdate,
  submissionsForWork,
} from '../src/pg/store/domain-binding-submission.js';
import type {
  ExecutionDomainRecord,
  SubmissionRecord,
  WorkSessionBindingRecord,
} from '../src/store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = `dbd_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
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

const domainRecord = (
  domainId: string,
  createdAt: string,
  overrides: Partial<ExecutionDomainRecord> = {},
): ExecutionDomainRecord => ({
  domainId,
  owner: 'org-a',
  kind: 'local',
  capabilities: ['shell'],
  state: 'HEALTHY',
  revision: 1,
  createdBy: 'alice',
  createdAt,
  updatedAt: createdAt,
  ...overrides,
});

const bindingRecord = (
  bindingId: string,
  workId: string,
  relation: WorkSessionBindingRecord['relation'],
  createdAt: string,
  overrides: Partial<WorkSessionBindingRecord> = {},
): WorkSessionBindingRecord => ({
  bindingId,
  workId,
  domainId: 'dom-1',
  sessionId: `sess-${bindingId}`,
  releaseDigest: 'd'.repeat(64),
  relation,
  revision: 1,
  createdBy: 'alice',
  createdAt,
  ...overrides,
});

const submissionRecord = (
  submissionId: string,
  requestId: string,
  createdAt: string,
  overrides: Partial<SubmissionRecord> = {},
): SubmissionRecord => ({
  submissionId,
  workId: 'w-1',
  domainId: 'dom-1',
  sessionId: 'sess-1',
  requestId,
  inputDigest: 'i'.repeat(64),
  submittedBy: 'alice',
  state: 'RECORDED',
  createdAt,
  updatedAt: createdAt,
  ...overrides,
});

before(() => {
  resetDatabase();
  conn = new PgConnection(DB_URL);
});

after(() => {
  conn?.close();
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  } finally {
    admin.close();
  }
});

test('domainInsert / domainGet：插入后按 id 查回，字段一致', () => {
  const record = domainRecord('dom-1', '2026-01-01T00:00:01.000Z');
  domainInsert(conn, record);
  assert.deepEqual(domainGet(conn, record.domainId), record);
  assert.equal(domainGet(conn, 'dom-missing'), undefined);
});

test('domainList：按 owner 过滤，按 created_at 升序', () => {
  domainInsert(conn, domainRecord('dom-late', '2026-01-01T00:00:09.000Z'));
  domainInsert(conn, domainRecord('dom-other', '2026-01-01T00:00:05.000Z', { owner: 'org-b' }));
  assert.deepEqual(
    domainList(conn, 'org-a').map((row) => row.domainId),
    ['dom-1', 'dom-late'],
  );
  assert.deepEqual(
    domainList(conn, 'org-b').map((row) => row.domainId),
    ['dom-other'],
  );
});

test('domainUpdate：修订号相符才写，过期修订号返回 false 且零写入', () => {
  const next = domainRecord('dom-1', '2026-01-01T00:00:01.000Z', { state: 'DEGRADED', revision: 2 });
  assert.equal(domainUpdate(conn, next, 1), true);
  assert.deepEqual(domainGet(conn, 'dom-1'), next);
  assert.equal(domainUpdate(conn, { ...next, state: 'UNKNOWN', revision: 3 }, 1), false);
  assert.deepEqual(domainGet(conn, 'dom-1'), next);
  assert.equal(domainUpdate(conn, { ...next, revision: 3 }, 2), true);
  assert.equal(domainGet(conn, 'dom-1')?.revision, 3);
  assert.equal(domainUpdate(conn, domainRecord('dom-missing', NOW), 1), false);
});

test('bindingInsert / bindingsForWork：按 workId 取回，按 created_at 升序', () => {
  bindingInsert(conn, bindingRecord('b-2', 'w-1', 'fork', '2026-01-01T00:00:07.000Z'));
  bindingInsert(conn, bindingRecord('b-1', 'w-1', 'primary', '2026-01-01T00:00:03.000Z'));
  assert.deepEqual(
    bindingsForWork(conn, 'w-1').map((row) => row.bindingId),
    ['b-1', 'b-2'],
  );
  assert.deepEqual(bindingsForWork(conn, 'w-missing'), []);
});

test('primaryBindingForWork：只取 relation=primary 的最新一条', () => {
  bindingInsert(conn, bindingRecord('b-3', 'w-1', 'primary', '2026-01-01T00:00:11.000Z'));
  assert.equal(primaryBindingForWork(conn, 'w-1')?.bindingId, 'b-3');
  assert.equal(primaryBindingForWork(conn, 'w-2'), undefined);
});

test('bindingForSession：按 (domainId, sessionId) 取最早一条', () => {
  bindingInsert(conn, bindingRecord('b-4', 'w-2', 'reopened', '2026-01-01T00:00:13.000Z', { sessionId: 'sess-target' }));
  bindingInsert(conn, bindingRecord('b-5', 'w-3', 'primary', '2026-01-01T00:00:15.000Z', { sessionId: 'sess-target' }));
  assert.equal(bindingForSession(conn, 'dom-1', 'sess-target')?.bindingId, 'b-4');
  assert.equal(bindingForSession(conn, 'dom-1', 'sess-missing'), undefined);
});

test('bindingUpdate：修订号相符才写，过期修订号返回 false 且零写入', () => {
  const demoted = bindingRecord('b-3', 'w-1', 'primary', '2026-01-01T00:00:11.000Z', { revision: 2 });
  assert.equal(bindingUpdate(conn, demoted, 1), true);
  assert.deepEqual(
    bindingsForWork(conn, 'w-1').find((row) => row.bindingId === 'b-3'),
    demoted,
  );
  assert.equal(bindingUpdate(conn, { ...demoted, revision: 3 }, 1), false);
  assert.equal(bindingUpdate(conn, bindingRecord('b-missing', 'w-1', 'primary', NOW), 1), false);
});

test('submissionInsert / submissionGet：插入后按 id 查回，字段一致', () => {
  const record = submissionRecord('sub-1', 'req-1', '2026-01-01T00:00:01.000Z');
  submissionInsert(conn, record);
  assert.deepEqual(submissionGet(conn, record.submissionId), record);
  assert.equal(submissionGet(conn, 'sub-missing'), undefined);
});

test('submissionByRequest：唯一自然键命中同一条意图', () => {
  const record = submissionRecord('sub-2', 'req-2', '2026-01-01T00:00:04.000Z', { sessionId: 'sess-2' });
  submissionInsert(conn, record);
  assert.deepEqual(submissionByRequest(conn, 'dom-1', 'sess-2', 'req-2'), record);
  assert.equal(submissionByRequest(conn, 'dom-1', 'sess-1', 'req-2'), undefined);
});

test('submissionsForWork：按 created_at 升序返回', () => {
  submissionInsert(conn, submissionRecord('sub-3', 'req-3', '2026-01-01T00:00:09.000Z'));
  assert.deepEqual(
    submissionsForWork(conn, 'w-1').map((row) => row.submissionId),
    ['sub-1', 'sub-2', 'sub-3'],
  );
  assert.deepEqual(submissionsForWork(conn, 'w-missing'), []);
});

test('submissionUpdate：期望状态相符才推进，终态不会被盲目改写', () => {
  const accepted = submissionRecord('sub-1', 'req-1', '2026-01-01T00:00:01.000Z', {
    state: 'ACCEPTED',
    admission: 'receipt-1',
    updatedAt: '2026-01-01T00:00:20.000Z',
  });
  assert.equal(submissionUpdate(conn, accepted, 'RECORDED'), true);
  assert.deepEqual(submissionGet(conn, 'sub-1'), accepted);
  assert.equal(submissionUpdate(conn, { ...accepted, state: 'CONSUMED' }, 'RECORDED'), false);
  assert.deepEqual(submissionGet(conn, 'sub-1'), accepted);
  assert.equal(submissionUpdate(conn, { ...accepted, state: 'CONSUMED' }, 'ACCEPTED'), true);
  assert.equal(submissionGet(conn, 'sub-1')?.state, 'CONSUMED');
});
