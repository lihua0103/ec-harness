// 迁移对账自测：用 $TEMP 下的合成 SQLite（node:sqlite）与临时 PG 库，覆盖三种判定场景。
// 不是业务验收：数据全为合成值（probe-1 / alpha 之类），不含任何真实项目信息。
// 场景一 全一致 → zeroDiff true；场景二 PG 少一行 → missingInPg 1；场景三 值不同 → valueDiffs 1。
// 需要本机 PostgreSQL（PSQL_BIN / PGPASSWORD 可覆盖），不可用时整组 skip 并打印原因。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  readTableMeta,
  reconcileTable,
  resolvePgTarget,
  runPgScript,
} from './reconcile.mjs';
import { AUDIT_GENESIS, auditEventHash, buildCreateTable, migrate, verifyAuditOrder } from './migrate-sqlite-to-pg.mjs';

/** 测试库名带随机后缀，避免并行自测互相覆盖；只在 TEMP 与测试 PG 内操作。 */
const suffix = Math.random().toString(36).slice(2, 10);
const TEST_DB = `zz_pg_migrate_test_${suffix}`;
const connection = resolvePgTarget(['--pg-db', TEST_DB]) ?? {
  host: process.env.PGHOST ?? 'localhost',
  port: Number(process.env.PGPORT ?? 5432),
  user: process.env.PGUSER ?? 'postgres',
  password: process.env.PGPASSWORD ?? '',
  database: TEST_DB,
};

const adminConnection = { ...connection, database: 'postgres' };
const psqlAvailable = (() => {
  try {
    return runPgScript(adminConnection, 'SELECT 1;\n', 15000).code === 0;
  } catch {
    return false;
  }
})();

/** 合成表：主键 (probe_id, part)，含 TEXT/INTEGER 两列，TEXT 里放换行与中文以验证逐字节口径。 */
const createSyntheticDb = (rows) => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-migrate-test-'));
  const file = join(dir, 'probe.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS probe_rows(
    probe_id TEXT NOT NULL,
    part INTEGER NOT NULL,
    label TEXT NOT NULL,
    amount INTEGER NOT NULL,
    PRIMARY KEY(probe_id, part)
  ) STRICT`);
  const insert = db.prepare('INSERT INTO probe_rows(probe_id, part, label, amount) VALUES(?,?,?,?)');
  for (const row of rows) insert.run(row.probe_id, row.part, row.label, row.amount);
  db.close();
  return { dir, file };
};

/** 把合成 SQLite 表搬进临时 PG 库（不复用 migrate 全量逻辑，只造两侧可比的状态）。 */
const seedPg = (file, rows) => {
  const db = new DatabaseSync(file, { readOnly: true });
  const meta = readTableMeta(db, 'probe_rows');
  db.close();
  const ddl = runPgScript(connection, `${buildCreateTable('public', meta)}\n`);
  assert.equal(ddl.code, 0, ddl.stderr);
  runPgScript(connection, 'TRUNCATE public.probe_rows;\n');
  const columns = meta.columns.map((column) => `"${column.name}"`).join(', ');
  for (const row of rows) {
    const values = meta.columns.map((column) => {
      const value = row[column.name];
      return column.declaredType.includes('INT') ? String(value) : `'${String(value).replace(/'/g, "''")}'`;
    }).join(', ');
    const result = runPgScript(connection, `INSERT INTO public.probe_rows (${columns}) VALUES (${values});\n`);
    assert.equal(result.code, 0, result.stderr);
  }
};

const withDb = (rows, fn) => {
  const { dir, file } = createSyntheticDb(rows);
  try {
    seedPg(file, rows);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const BASE_ROWS = [
  { probe_id: 'probe-1', part: 1, label: 'alpha\nline2', amount: 7 },
  { probe_id: 'probe-2', part: 1, label: '中文样本', amount: 0 },
];

test.before(() => {
  if (!psqlAvailable) return;
  const created = runPgScript(adminConnection, `DROP DATABASE IF EXISTS ${TEST_DB};\nCREATE DATABASE ${TEST_DB};\n`);
  assert.equal(created.code, 0, created.stderr);
});

test.after(() => {
  if (!psqlAvailable) return;
  runPgScript(adminConnection, `DROP DATABASE IF EXISTS ${TEST_DB};\n`);
});

test('场景一：两侧全一致 → zeroDiff true', { skip: !psqlAvailable && 'PostgreSQL 不可用' }, () => {
  const result = withDb(BASE_ROWS, (db) => reconcileTable(db, connection, 'public', 'probe_rows'));
  assert.equal(result.zeroDiff, true);
  assert.equal(result.missingInPg, 0);
  assert.equal(result.extraInPg, 0);
  assert.equal(result.valueDiffs, 0);
  assert.equal(result.sqliteRows, 2);
  assert.equal(result.pgRows, 2);
});

test('场景二：PG 少一行 → missingInPg 1，zeroDiff false', { skip: !psqlAvailable && 'PostgreSQL 不可用' }, () => {
  const { dir, file } = createSyntheticDb(BASE_ROWS);
  try {
    seedPg(file, BASE_ROWS.slice(0, 1));
    const db = new DatabaseSync(file, { readOnly: true });
    const result = reconcileTable(db, connection, 'public', 'probe_rows');
    db.close();
    assert.equal(result.missingInPg, 1);
    assert.equal(result.zeroDiff, false);
    assert.deepEqual(result.samples.missingInPg, ['probe-2\u001f1']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('场景三：同主键值不同 → valueDiffs 1，zeroDiff false', { skip: !psqlAvailable && 'PostgreSQL 不可用' }, () => {
  const { dir, file } = createSyntheticDb(BASE_ROWS);
  try {
    seedPg(file, BASE_ROWS.map((row, index) => (index === 0 ? { ...row, amount: 8 } : row)));
    const db = new DatabaseSync(file, { readOnly: true });
    const result = reconcileTable(db, connection, 'public', 'probe_rows');
    db.close();
    assert.equal(result.valueDiffs, 1);
    assert.equal(result.zeroDiff, false);
    assert.equal(result.samples.valueDiffs[0].column, 'amount');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审计链按 sequence 升序回放：prev_hash 承接正确 → ok，换序 → 报首个违例', () => {
  const genesisPrev = AUDIT_GENESIS;
  const first = { sequence: 1, id: 'k1', revision: 1, operation: 'put', details: '{}', created_at: '2026-01-01T00:00:00.000Z' };
  const firstHash = auditEventHash(genesisPrev, first.id, first.revision, first.operation, first.details, first.created_at);
  const second = { sequence: 2, id: 'k2', revision: 1, operation: 'put', details: '{}', created_at: '2026-01-01T00:00:01.000Z', prev_hash: firstHash };
  const rows = [{ ...first, prev_hash: genesisPrev }, second];
  assert.equal(verifyAuditOrder(rows).ok, true);
  const swapped = [second, { ...first, prev_hash: genesisPrev }];
  assert.equal(verifyAuditOrder(swapped).ok, false);
});

test('一次性迁移端到端：合成库导入临时 PG 后对账零差异', { skip: !psqlAvailable && 'PostgreSQL 不可用' }, async () => {
  const { dir, file } = createSyntheticDb(BASE_ROWS);
  try {
    runPgScript(connection, 'TRUNCATE public.probe_rows;\n');
    const summary = await migrate({ sqlitePath: file, connection, schema: 'public' });
    assert.equal(summary.failed.length, 0);
    assert.equal(summary.orderViolations.length, 0);
    assert.equal(summary.reconcile.every((row) => row.zeroDiff), true);
    assert.equal(summary.replayed, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
