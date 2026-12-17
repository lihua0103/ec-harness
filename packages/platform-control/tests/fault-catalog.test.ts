/** 异常处置目录（FAL-01）与失败决策器（FAL-05）：编目可查、未编目返回 undefined、
 *  三分支决策、超时边界与等待点出口全覆盖。用内存库，不接真实存储。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { applyFaultCatalogSchema } from '../src/fault/fault-catalog-schema.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  FAULT_CATALOG_V1,
  FAULT_CATEGORIES,
  catalogEntryOf,
  lookupDisposition,
  seedFaultCatalog,
} from '../src/fault/fault-catalog.js';
import {
  WAIT_EXITS,
  decideStepFailure,
  isStepTimedOut,
  waitExitOf,
} from '../src/fault/fault-disposition.js';

const T0 = '2026-01-01T00:00:00.000Z';

/** 建内存库并只建 fault_catalog 一张表，调用方负责 close。 */
const faultDb = (t: TestContext): PgConnection => {
  const db = openFixtureDb(t);
  applyFaultCatalogSchema(db);
  return db;
};

test('catalog seeds and is readable back by code (FAL-01)', (t) => {
  const db = faultDb(t);
  try {
    const inserted = seedFaultCatalog(db, T0);
    assert.equal(inserted, FAULT_CATALOG_V1.length);
    const viewed = lookupDisposition(db, 'RUN_DISPATCH_DEAD_LETTERED');
    assert.ok(viewed !== undefined);
    assert.equal(viewed.category, 'dead-letter');
    assert.equal(viewed.retryPolicy, 'replay-after-fix');
    assert.equal(viewed.timeoutMs, null);
    assert.ok(viewed.breakMechanism.length > 0);
  } finally {
    closeFixtureDb(db);
  }
});

test('an un-catalogued code returns undefined — contract missing (FAL-01)', (t) => {
  const db = faultDb(t);
  try {
    seedFaultCatalog(db, T0);
    assert.equal(lookupDisposition(db, 'NOT_A_REGISTERED_CODE'), undefined);
    assert.equal(catalogEntryOf('NOT_A_REGISTERED_CODE'), undefined);
  } finally {
    closeFixtureDb(db);
  }
});

test('seeding twice is idempotent', (t) => {
  const db = faultDb(t);
  try {
    assert.equal(seedFaultCatalog(db, T0), FAULT_CATALOG_V1.length);
    assert.equal(seedFaultCatalog(db, T0), 0);
  } finally {
    closeFixtureDb(db);
  }
});

test('attempts=0 → retry (FAL-05 retry-once first branch)', (t) => {
  const decision = decideStepFailure({ attempts: 0, stepId: 'step-1', failedRole: 'clinical.dm' });
  assert.deepEqual(decision, { action: 'retry' });
});

test('attempts=1 with a degradable role → degrade to that role', (t) => {
  const decision = decideStepFailure({
    attempts: 1,
    stepId: 'step-2',
    failedRole: 'clinical.dm',
    degradableMap: { 'step-2': 'clinical.dm-lead' },
  });
  assert.deepEqual(decision, { action: 'degrade', role: 'clinical.dm-lead' });
});

test('attempts=1 without a degradable role → mark-not-qc-passed', (t) => {
  const noMap = decideStepFailure({ attempts: 1, stepId: 'step-3', failedRole: 'clinical.qc' });
  assert.deepEqual(noMap, { action: 'mark-not-qc-passed' });
  const otherStep = decideStepFailure({
    attempts: 1,
    stepId: 'step-3',
    failedRole: 'clinical.qc',
    degradableMap: { 'step-9': 'clinical.dm-lead' },
  });
  assert.deepEqual(otherStep, { action: 'mark-not-qc-passed' });
});

test('isStepTimedOut honours the boundary and disables non-positive timeouts', (t) => {
  assert.equal(isStepTimedOut(1_000, 1_000, 0), false);
  assert.equal(isStepTimedOut(1_000, 1_000, -5), false);
  assert.equal(isStepTimedOut(1_000, 1_999, 1_000), false);
  assert.equal(isStepTimedOut(1_000, 2_000, 1_000), true);
  assert.equal(isStepTimedOut(1_000, 2_001, 1_000), true);
});

test('every wait point has an exit and a break mechanism; lookup works (FAL-01)', (t) => {
  assert.ok(WAIT_EXITS.length > 0);
  for (const item of WAIT_EXITS) {
    assert.ok(item.exit.length > 0, `${item.waitPoint} missing exit`);
    assert.ok(item.breakMechanism.length > 0, `${item.waitPoint} missing breakMechanism`);
    assert.equal(waitExitOf(item.waitPoint), item);
  }
  assert.equal(waitExitOf('not.a.wait-point'), undefined);
});

test('the catalog covers registered codes and reports which category is thin', (t) => {
  // 编目条目必须唯一且类别在封闭枚举内：同码同类别只出现一次。
  const keys = FAULT_CATALOG_V1.map((entry) => `${entry.faultCode}/${entry.category}`);
  assert.equal(new Set(keys).size, keys.length);
  for (const entry of FAULT_CATALOG_V1) assert.ok(FAULT_CATEGORIES.includes(entry.category));
  const counts = Object.fromEntries(
    FAULT_CATEGORIES.map((category) => [category, FAULT_CATALOG_V1.filter((entry) => entry.category === category).length]),
  );
  // 六类都至少有一条真实码可编目；无类别缺席。
  for (const category of FAULT_CATEGORIES) assert.ok(counts[category] > 0, `${category} has no entry`);
});
