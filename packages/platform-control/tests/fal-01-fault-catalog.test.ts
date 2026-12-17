/** FAL-01：异常处置目录必须覆盖架构 §12 的六类四十条，且编目幂等、码唯一、
 *  每条都有处置与结果状态。SQLite 用内存库；PG 用例经 pg-fixture 建带唯一后缀的临时库，
 *  跑完断连并记账延迟删库（运行期零 DROP）。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { applyFaultCatalogSchema } from '../src/fault/fault-catalog-schema.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  FAULT_CATALOG_SECTION12,
  FAULT_CATALOG_V1,
  FAULT_CATEGORIES,
  catalogEntryOf,
  lookupDisposition,
  seedFaultCatalog,
} from '../src/fault/fault-catalog.js';

const T0 = '2026-01-01T00:00:00.000Z';

/** 建内存库并只建 fault_catalog 一张表，调用方负责 close。 */
const faultDb = (t: TestContext): ReturnType<typeof openFixtureDb> => {
  const db = openFixtureDb(t);
  applyFaultCatalogSchema(db);
  return db;
};

test('§12 六类四十条在目录中都有对应条目', (t) => {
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

test('catalog fault codes are unique', (t) => {
  const codes = FAULT_CATALOG_V1.map((entry) => entry.faultCode);
  assert.equal(new Set(codes).size, codes.length);
});

test('every catalog entry has disposition, result category and break mechanism', (t) => {
  for (const entry of FAULT_CATALOG_V1) {
    assert.ok(entry.disposition.trim().length > 0, `${entry.faultCode} missing disposition`);
    assert.ok(FAULT_CATEGORIES.includes(entry.category), `${entry.faultCode} bad category`);
    assert.ok(entry.breakMechanism.trim().length > 0, `${entry.faultCode} missing breakMechanism`);
    assert.ok(entry.ownerRole.trim().length > 0, `${entry.faultCode} missing ownerRole`);
    assert.ok(entry.retryPolicy.length > 0, `${entry.faultCode} missing retryPolicy`);
  }
});

test('seeding is idempotent and the §12 codes are queryable', (t) => {
  const db = faultDb(t);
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
    closeFixtureDb(db);
  }
});

test('PG 控制库 seed 同样幂等：二次新增 0、表内条数等于目录条数', (t) => {
  // 旧写法在收尾同步 DROP ... WITH (FORCE)：该语句在 checkpoint/fsync 拥塞的实例上实测 7 分钟
  // （2026-12-14 空闲 5434 实例 7m6s，打穿 180s 桥超时，r11 终验即死于此）。
  // 建删库改走 pg-fixture 延迟删库口径（运行期零 DROP，与其它 PG 测试一致），
  // 本用例只验 seed 幂等本身；seed/计数/处置查询断言与原来逐字相同。
  const conn = openFixtureDb(t, 'fault');
  try {
    applyFaultCatalogSchema(conn);
    const countRows = (): number =>
      Number((conn.prepare('SELECT COUNT(*) AS n FROM fault_catalog').get() as { n: string | number }).n);
    assert.equal(seedFaultCatalog(conn, T0, 'pg'), FAULT_CATALOG_V1.length);
    assert.equal(countRows(), FAULT_CATALOG_V1.length);
    assert.equal(seedFaultCatalog(conn, T0, 'pg'), 0);
    assert.equal(countRows(), FAULT_CATALOG_V1.length);
    for (const item of FAULT_CATALOG_SECTION12) {
      const code = item.faultCodes[0]!;
      assert.ok(lookupDisposition(conn, code) !== undefined, `${item.sectionItem} -> ${code} not readable on PG`);
    }
  } finally {
    closeFixtureDb(conn);
  }
});
