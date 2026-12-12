/** PostgreSQL 版 work/app 域 7 个移植函数的合同测试：连真实 PostgreSQL（临时库，跑完删库），
 *  覆盖 workInsert/workList 的正常路径与 appActive/appList/appInsert/appRevoke/appReplaceEnvelope
 *  的正常路径，以及 appRevoke、appReplaceEnvelope 各一条「记录不存在」的边界断言。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  appActive, appGet, appInsert, appList, appReplaceEnvelope, appRevoke, workInsert, workList,
} from '../src/pg/store/work-crud.js';
import { canonical, type AppRecord, type WorkRecord } from '../src/store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
/** 临时库名带进程号与时间戳后缀，避免与其他 PG 测试库冲突；after 里删库。 */
const TEST_DB = `ecpg_workapp_${process.pid}_${Date.now().toString(36)}`;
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

const dropDatabase = (): void => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  } finally {
    admin.close();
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

const appRecord = (appId: string, appVersion: string, overrides: Partial<AppRecord> = {}): AppRecord => ({
  appId,
  appVersion,
  state: 'ACTIVE',
  createdAt: NOW,
  draft: { descriptor: { appId, version: appVersion }, plan: null } as unknown as AppRecord['draft'],
  plan: null as unknown as AppRecord['plan'],
  releaseDigest: `digest-${appId}-${appVersion}`,
  ...overrides,
});

before(() => {
  resetDatabase();
  conn = new PgConnection(DB_URL);
});

after(() => {
  conn?.close();
  dropDatabase();
});

test('① workInsert + workList 过滤、可见性与分页', () => {
  workInsert(conn, workRecord('w-l1', 'p-1', { updatedAt: '2026-01-04T00:00:00.000Z', batch: 'B-1', assignee: 'bob' }));
  workInsert(conn, workRecord('w-l2', 'p-1', { updatedAt: '2026-01-03T00:00:00.000Z', workspaceId: 'ws-1' }));
  workInsert(conn, workRecord('w-l3', 'p-2', { updatedAt: '2026-01-02T00:00:00.000Z', assignee: null }));
  workInsert(conn, workRecord('w-l4', 'p-2', {
    updatedAt: '2026-01-01T00:00:00.000Z', appId: 'app-b', state: 'ARCHIVED',
  }));

  const first = workList(conn, undefined, 0, 2, ['p-1', 'p-2']);
  assert.equal(first.total, 4);
  assert.deepEqual(first.items.map((item) => item.workId), ['w-l1', 'w-l2']);
  const second = workList(conn, undefined, 2, 2, ['p-1', 'p-2']);
  assert.deepEqual(second.items.map((item) => item.workId), ['w-l3', 'w-l4']);

  assert.deepEqual(workList(conn, 'ARCHIVED', 0, 10).items.map((item) => item.workId), ['w-l4']);
  assert.deepEqual(workList(conn, undefined, 0, 10, undefined, { appId: 'app-b' }).items.map((i) => i.workId), ['w-l4']);
  assert.deepEqual(workList(conn, undefined, 0, 10, undefined, { batch: 'B-1' }).items.map((i) => i.workId), ['w-l1']);
  assert.deepEqual(workList(conn, undefined, 0, 10, undefined, { workspaceId: 'ws-1' }).items.map((i) => i.workId),
    ['w-l2']);
  assert.deepEqual(workList(conn, undefined, 0, 10, undefined, { assignee: null }).items.map((i) => i.workId),
    ['w-l2', 'w-l3', 'w-l4']);
  assert.deepEqual(workList(conn, undefined, 0, 10, undefined, { assignee: 'bob' }).items.map((i) => i.workId),
    ['w-l1']);
  assert.deepEqual(workList(conn, undefined, 0, 10, []), { total: 0, items: [] });
  assert.equal(workList(conn, undefined, 0, 10, ['p-2']).total, 2);
});

test('② appInsert + appActive + appList', () => {
  appInsert(conn, appRecord('app-a', '1.0.0'));
  appInsert(conn, appRecord('app-a', '1.1.0', { state: 'REVOKED', revokedAt: NOW, revokeReason: 'old' }));
  appInsert(conn, appRecord('app-b', '2.0.0'));

  assert.equal(appActive(conn, 'app-a', '1.0.0')!.appVersion, '1.0.0');
  assert.equal(appActive(conn, 'app-a', '1.1.0'), undefined);
  assert.equal(appActive(conn, 'app-missing', '1.0.0'), undefined);

  assert.deepEqual(appList(conn).map((item) => `${item.appId}@${item.appVersion}`), [
    'app-a@1.0.0', 'app-a@1.1.0', 'app-b@2.0.0',
  ]);
  assert.deepEqual(appList(conn, 'REVOKED').map((item) => `${item.appId}@${item.appVersion}`), ['app-a@1.1.0']);
});

test('③ appRevoke 正常撤权 + 记录不存在时零写入', () => {
  appRevoke(conn, 'app-b', '2.0.0', 'withdrawn', '2026-02-01T00:00:00.000Z');
  const revoked = appGet(conn, 'app-b', '2.0.0');
  assert.ok(revoked);
  assert.equal(revoked!.state, 'REVOKED');
  assert.equal(revoked!.revokedAt, '2026-02-01T00:00:00.000Z');
  assert.equal(revoked!.revokeReason, 'withdrawn');
  assert.equal(appActive(conn, 'app-b', '2.0.0'), undefined);

  assert.doesNotThrow(() => appRevoke(conn, 'app-none', '9.9.9', 'noop', NOW));
  assert.equal(appGet(conn, 'app-none', '9.9.9'), undefined);
});

test('④ appReplaceEnvelope 替换信封 + 记录不存在时零写入', () => {
  const replacement = appRecord('app-a', '1.0.0', {
    draft: { descriptor: { appId: 'app-a', version: '1.0.0' }, plan: 'v3' } as unknown as AppRecord['draft'],
    plan: { steps: ['v3'] } as unknown as AppRecord['plan'],
    releaseDigest: 'digest-v3',
  });
  appReplaceEnvelope(conn, replacement);
  const replaced = appGet(conn, 'app-a', '1.0.0');
  assert.ok(replaced);
  assert.equal(replaced!.releaseDigest, 'digest-v3');
  assert.deepEqual(replaced!.draft, replacement.draft);
  assert.equal(replaced!.state, 'ACTIVE');
  assert.equal(replaced!.createdAt, NOW);

  assert.doesNotThrow(() => appReplaceEnvelope(conn, appRecord('app-none', '9.9.9')));
  assert.equal(appGet(conn, 'app-none', '9.9.9'), undefined);
});
