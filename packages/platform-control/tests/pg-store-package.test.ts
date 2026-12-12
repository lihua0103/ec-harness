/** PG 版交付包域函数的合同测试：连真实 PostgreSQL（测试库名带随机后缀，跑完删库），
 *  覆盖 delivery-outbox.ts 的 packageGet / packagesForWork / packagesByStates /
 *  packageInsert / packageUpdate 五个函数。每个用例前重建库并应用 pg/control-schema.sql。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  packageGet, packageInsert, packageUpdate, packagesByStates, packagesForWork,
} from '../src/pg/store/delivery-outbox.js';
import type { DeliveryPackageRecord } from '../src/store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = `ecpgpkg_test_${Math.random().toString(36).slice(2, 8)}`;

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);

const NOW = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-01T00:05:00.000Z';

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

const packageRecord = (
  packageId: string,
  overrides: Partial<DeliveryPackageRecord> = {},
): DeliveryPackageRecord => ({
  packageId,
  workId: 'work-pkg',
  runId: 'run-pkg',
  appId: 'app-1',
  state: 'SEALED',
  manifest: { runId: 'run-pkg', appId: 'app-1', appVersion: '1.0.0', artifacts: [], review: null },
  packageDigest: 'digest-1',
  sealedBy: 'op',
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
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  } finally {
    admin.close();
  }
});

test('① packageInsert / packageGet：写入后按 package_id 读回，body 解码且 version 往返', () => {
  packageInsert(conn, packageRecord('pkg-1', { version: 3 }));
  const loaded = packageGet(conn, 'pkg-1');
  assert.equal(loaded?.packageId, 'pkg-1');
  assert.equal(loaded?.state, 'SEALED');
  assert.equal(loaded?.manifest.appVersion, '1.0.0');
  assert.equal(loaded?.revision, 1);
  assert.equal(loaded?.version, 3, 'version 列回读为数字');
  packageInsert(conn, packageRecord('pkg-no-version'));
  assert.equal('version' in (packageGet(conn, 'pkg-no-version') ?? {}), false, '没带版本时不出现该字段');
  assert.equal(packageGet(conn, 'pkg-absent'), undefined);
});

test('② packagesForWork：同 Work 按 created_at 倒序、package_id 升序', () => {
  packageInsert(conn, packageRecord('pkg-w-a', { workId: 'work-pkg-list', createdAt: NOW }));
  packageInsert(conn, packageRecord('pkg-w-b', { workId: 'work-pkg-list', createdAt: LATER }));
  packageInsert(conn, packageRecord('pkg-w-c', { workId: 'work-pkg-list', createdAt: NOW }));
  assert.deepEqual(
    packagesForWork(conn, 'work-pkg-list').map((row) => row.packageId),
    ['pkg-w-b', 'pkg-w-a', 'pkg-w-c'],
  );
  assert.deepEqual(packagesForWork(conn, 'work-none'), []);
});

test('③ packagesByStates：按状态集合过滤、偏移分页，空集返回空数组', () => {
  packageInsert(conn, packageRecord('pkg-s-1', { state: 'RECEIVED', createdAt: '2026-01-01T00:00:01Z' }));
  packageInsert(conn, packageRecord('pkg-s-2', { state: 'RECEIVED', createdAt: '2026-01-01T00:00:02Z' }));
  packageInsert(conn, packageRecord('pkg-s-3', { state: 'WITHDRAWN', createdAt: '2026-01-01T00:00:03Z' }));
  assert.deepEqual(
    packagesByStates(conn, ['RECEIVED']).map((row) => row.packageId),
    ['pkg-s-1', 'pkg-s-2'],
  );
  assert.deepEqual(
    packagesByStates(conn, ['RECEIVED', 'WITHDRAWN'], 1, 2).map((row) => row.packageId),
    ['pkg-s-2', 'pkg-s-3'],
    '按 created_at 升序偏移分页',
  );
  assert.deepEqual(packagesByStates(conn, []), [], '空集不查库、返回空数组');
});

test('④ packageUpdate：修订号相符才更新；冲突或记录不存在返回 false', () => {
  packageInsert(conn, packageRecord('pkg-upd', { revision: 1 }));
  const delivered = packageRecord('pkg-upd', { state: 'DELIVERED', packageDigest: 'digest-2', revision: 2, updatedAt: LATER });
  assert.equal(packageUpdate(conn, delivered, 1), true);
  const current = packageGet(conn, 'pkg-upd');
  assert.equal(current?.state, 'DELIVERED');
  assert.equal(current?.packageDigest, 'digest-2');
  assert.equal(current?.revision, 2);
  assert.equal(packageUpdate(conn, delivered, 1), false, '旧修订号不可重复覆盖');
  assert.equal(packageGet(conn, 'pkg-upd')?.revision, 2, '冲突时库内记录不变');
  assert.equal(packageUpdate(conn, packageRecord('pkg-missing'), 1), false, '记录不存在返回 false');
});
