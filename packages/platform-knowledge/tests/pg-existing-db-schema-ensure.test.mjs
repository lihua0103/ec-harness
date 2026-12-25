// 现存旧库启动补齐回归：已存在的库缺 knowledge_assets.bytes 列、缺 learning_case_decisions 表
// （模拟线上旧库）时，bootstrap 现存库分支先重放三个幂等建表脚本，补齐表/列/索引后再过校验；
// 再次 bootstrap 不报错（幂等）。真实 PG 用例只在自建隔离实例（EC_TEST_PG_RUN + PG_PSQL_BIN）下
// 运行。运行（仓库根）：
// node scripts/lib/isolated-pg.cjs node packages/platform-knowledge/scripts/run-tests.mjs tests/pg-existing-db-schema-ensure.test.mjs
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
const PROBE_PATH = join(PACKAGE_ROOT, 'knowledge', 'existing-schema-ensure-demo');
const mappingFor = (path, database) => ({ [path]: database });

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

/** 现存库供给子进程：映射到指定库跑一次 ensure，输出 ok 或错误消息。 */
function runEnsureOnce(name, database) {
  const file = join(childDir, `${name}.mjs`);
  writeFileSync(file, `
import { resolveKnowledgeStoreTarget } from '${PKG_URL}/src/pg/store-target.ts';
import { ensurePgKnowledgeDatabase } from '${PKG_URL}/src/pg/bootstrap.ts';
try {
  process.env.KNOWLEDGE_PG_DB_MAP = ${JSON.stringify(JSON.stringify(mappingFor(PROBE_PATH, database)))};
  const target = resolveKnowledgeStoreTarget(${JSON.stringify(PROBE_PATH)}, process.env);
  ensurePgKnowledgeDatabase(target.database);
  console.log('ENSURE ' + JSON.stringify({ ok: true }));
} catch (error) {
  console.log('ENSURE ' + JSON.stringify({ error: error.message }));
  process.exit(1);
}
`, 'utf8');
  const result = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(TSX_LOADER).href, file],
    { cwd: PACKAGE_ROOT, env: { ...process.env }, encoding: 'utf8' },
  );
  const line = result.stdout.split('\n').find((l) => l.startsWith('ENSURE '));
  return { status: result.status, stderr: result.stderr, marker: line ? JSON.parse(line.slice('ENSURE '.length)) : null };
}

test.before(() => {
  childDir = mkdtempSync(join(tmpdir(), 'pg-existing-schema-child-'));
  sqlDir = mkdtempSync(join(tmpdir(), 'pg-existing-schema-sql-'));
});

test.after(() => {
  if (childDir) rmSync(childDir, { recursive: true, force: true });
  if (sqlDir) rmSync(sqlDir, { recursive: true, force: true });
});

test('① 现存旧库缺 bytes 列与 learning_case_decisions 表：bootstrap 补齐，二次运行幂等', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）');
  const database = 'ecpknw_existing_schema_ensure';
  ensureDatabase(database);
  psqlSqlFile(database, schemaWithoutDecisionsTable(), 'schema-without-decisions');
  assert.equal(psql(database, "SELECT to_regclass('learning_case_decisions') IS NULL"), 't', '构造前提：缺 learning_case_decisions');
  assert.equal(
    psql(database, "SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='knowledge_assets' AND column_name='bytes'"),
    '0',
    '构造前提：knowledge_assets 缺 bytes 列',
  );

  const first = runEnsureOnce('existing-schema-1', database);
  assert.equal(first.status, 0, `首供失败：${first.stderr} ${JSON.stringify(first.marker)}`);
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
  assert.equal(psql(database, "SELECT to_regprocedure('public.zh_bigrams(text)') IS NOT NULL"), 't', 'zh_bigrams 函数已补齐');
  assert.equal(
    psql(database, "SELECT count(*) FROM pg_indexes WHERE schemaname='public' AND indexname IN ('kr_namespace','kr_body_bigrams_gin')"),
    '2',
    '缺失索引已补齐',
  );

  const second = runEnsureOnce('existing-schema-2', database);
  assert.equal(second.status, 0, `二次供给失败：${second.stderr} ${JSON.stringify(second.marker)}`);
  assert.equal(second.marker?.ok, true, '再次 bootstrap 不报错（幂等）');
});

test('② 缺 knowledge_revisions 且带身份声明的库：仍被关键结构体检拒绝', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行');
  const database = 'ecpknw_existing_schema_no_revisions';
  ensureDatabase(database);
  psqlSqlFile(database, `
CREATE TABLE IF NOT EXISTS knowledge_audit_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS store_identity(
  store_kind TEXT PRIMARY KEY, schema_version INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO store_identity(store_kind, schema_version) VALUES ('platform-knowledge', 22)
ON CONFLICT (store_kind) DO UPDATE SET schema_version = excluded.schema_version;
`, 'identity-without-revisions');
  assert.equal(psql(database, "SELECT to_regclass('knowledge_revisions') IS NULL"), 't');

  const out = runEnsureOnce('existing-schema-no-revisions', database);
  assert.equal(out.status, 1, '缺核心表必须拒绝');
  assert.equal(out.marker?.error, 'KNOWLEDGE_PG_SCHEMA_MISSING', '保留原错误码 KNOWLEDGE_PG_SCHEMA_MISSING');
  assert.equal(psql(database, "SELECT to_regclass('knowledge_revisions') IS NULL"), 't', '被拒绝前未执行补齐建表');
});
