/** PostgreSQL 版基线读写（misc-crud 的 baselineInsert / baselinesForWork）的合同测试：
 *  连真实 PostgreSQL（测试库 ecpgbaseline_test），用例前重建库并应用 pg/control-schema.sql，
 *  覆盖「插入一条基线 → 按 workId 查回 → 字段值一致」与「同一 workId 多条基线按 revision 升序返回」。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import type { InputBaselineRecord } from '../src/store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = 'ecpgbaseline_test';
const NOW = '2026-01-01T00:00:00.000Z';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);

let store: PgPlatformStore;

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

const baselineRecord = (
  workId: string,
  revision: number,
  overrides: Partial<InputBaselineRecord> = {},
): InputBaselineRecord => ({
  baselineId: `bl-${workId}-${revision}`,
  workId,
  revision,
  sourceRef: `dir:/syn/${workId}/v${revision}`,
  digest: String(revision).repeat(64).slice(0, 64),
  createdBy: 'alice',
  createdAt: NOW,
  ...overrides,
});

before(() => {
  resetDatabase();
  store = new PgPlatformStore(DB_URL);
});

after(() => {
  store?.close();
});

test('baselineInsert / baselinesForWork：插入一条后按 workId 查回，字段值一致', () => {
  const record = baselineRecord('w-one', 1);
  store.baselineInsert(record);
  const history = store.baselinesForWork('w-one');
  assert.equal(history.length, 1);
  assert.deepEqual(history[0], record);
  assert.deepEqual(store.baselinesForWork('w-missing'), []);
});

test('baselinesForWork：同一 workId 多条基线按 revision 升序返回，且不混入其他 Work', () => {
  store.baselineInsert(baselineRecord('w-multi', 2));
  store.baselineInsert(baselineRecord('w-multi', 1));
  store.baselineInsert(baselineRecord('w-multi', 3));
  store.baselineInsert(baselineRecord('w-other', 1));
  const history = store.baselinesForWork('w-multi');
  assert.deepEqual(history.map((entry) => entry.revision), [1, 2, 3]);
  assert.ok(history.every((entry) => entry.workId === 'w-multi'));
  assert.equal(history[0]?.digest, baselineRecord('w-multi', 1).digest);
  assert.equal(store.baselinesForWork('w-other').length, 1);
});
