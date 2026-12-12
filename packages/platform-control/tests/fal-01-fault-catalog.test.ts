/** FAL-01：异常处置目录必须覆盖架构 §12 的六类四十条，且编目幂等、码唯一、
 *  每条都有处置与结果状态。SQLite 用内存库；PG 用例建带唯一后缀的临时库，跑完 DROP。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { PgConnection } from '../src/pg/pg-connection.js';
import { applyFaultCatalogSchema } from '../src/fault/fault-catalog-schema.js';
import {
  FAULT_CATALOG_SECTION12,
  FAULT_CATALOG_V1,
  FAULT_CATEGORIES,
  catalogEntryOf,
  lookupDisposition,
  seedFaultCatalog,
} from '../src/fault/fault-catalog.js';

const T0 = '2026-01-01T00:00:00.000Z';

/** PG 连接口径与其它 PG 测试一致；口令默认 123456。 */
const PG_HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PG_PORT = process.env.PG_TEST_PORT ?? '5432';
const PG_USER = process.env.PG_TEST_USER ?? 'postgres';
const PG_PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const pgConnectionString = (database: string): string =>
  `postgresql://${PG_USER}:${PG_PASSWORD}@${PG_HOST}:${PG_PORT}/${database}`;

/** 建内存库并只建 fault_catalog 一张表，调用方负责 close。 */
const faultDb = (): DatabaseSync => {
  const db = new DatabaseSync(':memory:');
  applyFaultCatalogSchema(db);
  return db;
};

test('§12 六类四十条在目录中都有对应条目', () => {
  assert.equal(FAULT_CATALOG_SECTION12.length, 40);
  const items = FAULT_CATALOG_SECTION12.map((item) => item.sectionItem);
  assert.equal(new Set(items).size, 40);
  for (const item of FAULT_CATALOG_SECTION12) {
    assert.ok(item.faultCodes.length > 0, `${item.sectionItem} has no catalog code`);
    for (const code of item.faultCodes) {
      assert.ok(catalogEntryOf(code) !== undefined, `${item.sectionItem} -> ${code} not catalogued`);
    }
  }
  assert.ok(FAULT_CATALOG_V1.length >= FAULT_CATALOG_SECTION12.length);
});

test('catalog fault codes are unique', () => {
  const codes = FAULT_CATALOG_V1.map((entry) => entry.faultCode);
  assert.equal(new Set(codes).size, codes.length);
});

test('every catalog entry has disposition, result category and break mechanism', () => {
  for (const entry of FAULT_CATALOG_V1) {
    assert.ok(entry.disposition.trim().length > 0, `${entry.faultCode} missing disposition`);
    assert.ok(FAULT_CATEGORIES.includes(entry.category), `${entry.faultCode} bad category`);
    assert.ok(entry.breakMechanism.trim().length > 0, `${entry.faultCode} missing breakMechanism`);
    assert.ok(entry.ownerRole.trim().length > 0, `${entry.faultCode} missing ownerRole`);
    assert.ok(entry.retryPolicy.length > 0, `${entry.faultCode} missing retryPolicy`);
  }
});

test('seeding is idempotent and the §12 codes are queryable', () => {
  const db = faultDb();
  try {
    const first = seedFaultCatalog(db, T0);
    assert.equal(first, FAULT_CATALOG_V1.length);
    const countRows = (): number =>
      (db.prepare('SELECT COUNT(*) AS n FROM fault_catalog').get() as { n: number }).n;
    const rows = countRows();
    assert.equal(rows, FAULT_CATALOG_V1.length);
    assert.equal(seedFaultCatalog(db, T0), 0);
    assert.equal(countRows(), rows);
    for (const item of FAULT_CATALOG_SECTION12) {
      const code = item.faultCodes[0]!;
      assert.ok(lookupDisposition(db, code) !== undefined, `${item.sectionItem} -> ${code} not readable`);
    }
  } finally {
    db.close();
  }
});

test('PG 控制库 seed 同样幂等：二次新增 0、表内条数等于目录条数', () => {
  const database = `ecfault_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const admin = new PgConnection(pgConnectionString('postgres'));
  try {
    admin.exec(`CREATE DATABASE ${database}`);
  } finally {
    admin.close();
  }
  let conn: PgConnection | undefined;
  try {
    conn = new PgConnection(pgConnectionString(database));
    // PgConnection 与 PgPlatformStore.db 同一断言方式：schema 参数按 DatabaseSync 声明，运行时传连接。
    const db = conn as unknown as DatabaseSync;
    applyFaultCatalogSchema(db);
    const countRows = (): number =>
      Number((conn!.prepare('SELECT COUNT(*) AS n FROM fault_catalog').get() as { n: string | number }).n);
    assert.equal(seedFaultCatalog(db, T0, 'pg'), FAULT_CATALOG_V1.length);
    assert.equal(countRows(), FAULT_CATALOG_V1.length);
    assert.equal(seedFaultCatalog(db, T0, 'pg'), 0);
    assert.equal(countRows(), FAULT_CATALOG_V1.length);
    for (const item of FAULT_CATALOG_SECTION12) {
      const code = item.faultCodes[0]!;
      assert.ok(lookupDisposition(db, code) !== undefined, `${item.sectionItem} -> ${code} not readable on PG`);
    }
  } finally {
    conn?.close();
    const cleanup = new PgConnection(pgConnectionString('postgres'));
    try {
      cleanup.exec(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    } finally {
      cleanup.close();
    }
  }
  const verify = new PgConnection(pgConnectionString('postgres'));
  try {
    assert.equal(verify.prepare('SELECT 1 AS n FROM pg_database WHERE datname = ?').get(database), undefined);
  } finally {
    verify.close();
  }
});
