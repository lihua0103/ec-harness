/** CTL-WR-04 围栏回归：租约被接管后，旧实例的**直写**（不经 transaction）与事务写入都必须
 *  以 WRITER_LEASE_LOST 拒绝，且 model_catalog 不新增行。
 *  直写围栏实现在 PgPlatformStore 的连接收口（FencedPgConnection），与 transaction() 入口共用判据。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import { PlatformError } from '../src/registry.js';
import type { ModelCatalogRecord } from '../src/models.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = 'ecpgfence_test';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);

const NOW = '2026-01-01T00:00:00.000Z';

const catalogRow = (catalogId: string): ModelCatalogRecord => ({
  catalogId,
  runtimeBundleDigest: 'd'.repeat(64),
  entries: [],
  catalogDigest: 'd'.repeat(64),
  createdAt: NOW,
  updatedAt: NOW,
});

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms: number): void => { Atomics.wait(sleepBuffer, 0, 0, ms); };

const resetDatabase = (): void => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    admin.exec(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    admin.close();
  }
  const conn = new PgConnection(DB_URL);
  try {
    conn.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
  } finally {
    conn.close();
  }
};

const countCatalogRows = (): number => {
  const conn = new PgConnection(DB_URL);
  try {
    const row = conn.prepare('SELECT COUNT(*) AS n FROM model_catalog').get() as { n: string | number };
    return Number(row.n);
  } finally {
    conn.close();
  }
};

const clearLease = (): void => {
  const conn = new PgConnection(DB_URL);
  try {
    conn.exec('DELETE FROM writer_handoffs; DELETE FROM writer_lease;');
  } finally {
    conn.close();
  }
};

const isLeaseLost = (error: unknown): boolean =>
  error instanceof PlatformError && error.code === 'WRITER_LEASE_LOST';

before(() => resetDatabase());
after(() => clearLease());

test('① 租约被接管后旧实例直写 modelCatalogPut 抛 WRITER_LEASE_LOST 且不落库', () => {
  clearLease();
  const old = new PgPlatformStore({ connectionString: DB_URL, writerLease: { ttlMs: 400, heartbeatMs: 0 } });
  let taker: PgPlatformStore | undefined;
  try {
    assert.equal(old.writerLeaseStatus()?.epoch, 1);
    sleepSync(550);
    taker = new PgPlatformStore({ connectionString: DB_URL, writerLease: { ttlMs: 30_000, heartbeatMs: 10_000 } });
    assert.equal(taker.writerLeaseStatus()?.epoch, 2, '接管者应为 epoch 2');
    assert.throws(() => old.modelCatalogPut(catalogRow('catalog-direct')), isLeaseLost);
    assert.equal(countCatalogRows(), 0, '旧写者直写不应落库');
  } finally {
    taker?.close();
    old.close();
  }
});

test('② 同一场景下事务内写入仍被拒（入口判据不变）', () => {
  clearLease();
  const old = new PgPlatformStore({ connectionString: DB_URL, writerLease: { ttlMs: 400, heartbeatMs: 0 } });
  let taker: PgPlatformStore | undefined;
  try {
    sleepSync(550);
    taker = new PgPlatformStore({ connectionString: DB_URL, writerLease: { ttlMs: 30_000, heartbeatMs: 10_000 } });
    assert.throws(
      () => old.transaction(() => old.modelCatalogPut(catalogRow('catalog-txn'))),
      isLeaseLost,
    );
    assert.equal(countCatalogRows(), 0);
  } finally {
    taker?.close();
    old.close();
  }
});

test('③ 持租约实例的直写正常提交（围栏不误伤合法写者）', () => {
  clearLease();
  const holder = new PgPlatformStore({ connectionString: DB_URL, writerLease: { ttlMs: 30_000, heartbeatMs: 10_000 } });
  try {
    holder.modelCatalogPut(catalogRow('catalog-ok'));
    assert.equal(countCatalogRows(), 1);
    assert.equal(holder.modelCatalogGet()?.catalogId, 'catalog-ok');
  } finally {
    holder.close();
  }
});

test('④ 未启用租约的实例直写不受围栏影响', () => {
  clearLease();
  const plain = new PgPlatformStore(DB_URL);
  try {
    plain.modelCatalogPut(catalogRow('catalog-no-lease'));
    assert.equal(plain.modelCatalogGet()?.catalogId, 'catalog-no-lease');
  } finally {
    plain.close();
  }
});
