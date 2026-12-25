// 直接连接串模式（不经 bootstrap）的启动补齐回归：new PgKnowledgeStore({connectionString}) 打开
// 旧库时复用同一连接先体检再幂等补齐；全新库（两表皆无）建全；仅有 knowledge_audit_meta 而缺
// knowledge_revisions 的库拒绝 KNOWLEDGE_PG_SCHEMA_MISSING。真实 PG 用例只在自建隔离实例运行。
// 运行（仓库根）：
// node scripts/lib/isolated-pg.cjs node packages/platform-knowledge/scripts/run-tests.mjs tests/pg-direct-connection-schema-ensure.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isolatedPgTarget, testPgUrl } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PKG_URL = pathToFileURL(PACKAGE_ROOT).href;
const TSX_LOADER = createRequire(join(PACKAGE_ROOT, 'scripts', 'run-tests.mjs')).resolve('tsx');

const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const env = { ...process.env };

function psql(database, sql) {
  const result = spawnSync(PG.psqlBin, ['-X', '-v', 'ON_ERROR_STOP=1', '-d', testPgUrl(database), '-tAc', sql], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql ${sql} 失败：${result.stderr}`);
  return result.stdout.trim();
}

let childDir;
let sqlDir;
function psqlSqlFile(database, sql, tag) {
  const file = join(sqlDir, `${tag}.sql`);
  writeFileSync(file, sql, 'utf8');
  const result = spawnSync(PG.psqlBin, ['-X', '-v', 'ON_ERROR_STOP=1', '-d', testPgUrl(database), '-qf', file], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql -f ${tag} 失败：${result.stderr}`);
}

/** knowledge-schema.sql 文本：剥离 learning_case_decisions 建表块（构造缺该表的旧库，绝不 DROP）。 */
function schemaWithoutDecisionsTable() {
  const kept = [];
  let skipping = false;
  for (const line of readFileSync(join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql'), 'utf8').split('\n')) {
    if (skipping) {
      if (line.trimEnd().endsWith(');')) skipping = false;
      continue;
    }
    if (line.includes('CREATE TABLE IF NOT EXISTS learning_case_decisions(')) { skipping = true; continue; }
    kept.push(line);
  }
  return kept.join('\n');
}

function databasePresent(name) {
  return psql('postgres', `SELECT 1 FROM pg_database WHERE datname='${name}'`) === '1';
}

function ensureDatabase(name) {
  if (!databasePresent(name)) createFixtureDatabase({ prefix: 'ecpknw_', name });
}

/** 子进程用连接串直接 new PgKnowledgeStore 打开指定库（连接串在子进程内派生，绝不打印）。 */
function runDirectOpen(name, database) {
  const file = join(childDir, `${name}.mjs`);
  writeFileSync(file, `
import { PgKnowledgeStore } from '${PKG_URL}/src/pg/pg-knowledge-store.ts';
try {
  const url = new URL(process.env.KNOWLEDGE_PG_URL);
  url.pathname = '/' + encodeURIComponent(${JSON.stringify(database)});
  const store = new PgKnowledgeStore({ connectionString: url.toString() });
  store.close();
  console.log('OPEN ' + JSON.stringify({ ok: true }));
} catch (error) {
  console.log('OPEN ' + JSON.stringify({ error: error.message }));
  process.exit(1);
}
`, 'utf8');
  const result = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(TSX_LOADER).href, file],
    { cwd: PACKAGE_ROOT, env: { ...process.env }, encoding: 'utf8' },
  );
  const line = result.stdout.split('\n').find((l) => l.startsWith('OPEN '));
  return { status: result.status, stderr: result.stderr, marker: line ? JSON.parse(line.slice('OPEN '.length)) : null };
}

test.before(() => {
  childDir = mkdtempSync(join(tmpdir(), 'pg-direct-open-child-'));
  sqlDir = mkdtempSync(join(tmpdir(), 'pg-direct-open-sql-'));
});

test.after(() => {
  if (childDir) rmSync(childDir, { recursive: true, force: true });
  if (sqlDir) rmSync(sqlDir, { recursive: true, force: true });
});

test('① 直接连接串打开旧库：补齐 bytes 列与 learning_case_decisions 表，重复打开幂等', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）');
  const database = 'ecpknw_direct_open_old';
  ensureDatabase(database);
  psqlSqlFile(database, schemaWithoutDecisionsTable(), 'schema-without-decisions');
  assert.equal(psql(database, "SELECT to_regclass('learning_case_decisions') IS NULL"), 't', '构造前提：缺表');

  const first = runDirectOpen('direct-old-1', database);
  assert.equal(first.status, 0, `直接打开失败：${first.stderr} ${JSON.stringify(first.marker)}`);
  assert.equal(first.marker?.ok, true);
  assert.equal(psql(database, "SELECT to_regclass('learning_case_decisions') IS NOT NULL"), 't', '缺失表已补齐');
  assert.equal(
    psql(database, "SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='knowledge_assets' AND column_name='bytes' AND data_type='bytea'"),
    '1',
    'knowledge_assets.bytes 列已补齐',
  );
  assert.equal(
    psql(database, "SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='knowledge_revisions' AND column_name IN ('body_bigrams','body_chars')"),
    '2',
    '检索列已补齐',
  );

  const second = runDirectOpen('direct-old-2', database);
  assert.equal(second.status, 0, `重复打开失败：${second.stderr} ${JSON.stringify(second.marker)}`);
  assert.equal(second.marker?.ok, true, '重复直接打开幂等');
});

test('② 直接连接串打开全新库：建全 schema', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行');
  const database = 'ecpknw_direct_open_fresh';
  ensureDatabase(database);
  assert.equal(psql(database, "SELECT to_regclass('knowledge_revisions') IS NULL AND to_regclass('knowledge_audit_meta') IS NULL"), 't');

  const out = runDirectOpen('direct-fresh', database);
  assert.equal(out.status, 0, `全新库打开失败：${out.stderr} ${JSON.stringify(out.marker)}`);
  assert.equal(out.marker?.ok, true);
  assert.equal(psql(database, "SELECT to_regclass('knowledge_revisions') IS NOT NULL AND to_regclass('learning_case_decisions') IS NOT NULL"), 't', '全新库已建全表');
  assert.equal(
    psql(database, "SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='knowledge_assets' AND column_name='bytes'"),
    '1',
    '全新库含 bytes 列',
  );
});

test('③ 直接连接串打开仅有 knowledge_audit_meta 的库：拒 KNOWLEDGE_PG_SCHEMA_MISSING 且不补建', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行');
  const database = 'ecpknw_direct_open_no_revisions';
  ensureDatabase(database);
  psqlSqlFile(database, 'CREATE TABLE IF NOT EXISTS knowledge_audit_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);', 'audit-meta-only');
  assert.equal(psql(database, "SELECT to_regclass('knowledge_revisions') IS NULL"), 't');

  const out = runDirectOpen('direct-no-revisions', database);
  assert.equal(out.status, 1, '缺核心表必须拒绝');
  assert.equal(out.marker?.error, 'KNOWLEDGE_PG_SCHEMA_MISSING', '保留原错误码');
  assert.equal(psql(database, "SELECT to_regclass('knowledge_revisions') IS NULL"), 't', '拒绝前未执行补齐建表');
});
