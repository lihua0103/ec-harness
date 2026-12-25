// v22 角色列启动补齐回归：已存在库（含旧模板克隆）缺 role_id/scenario/role_version 三列与
// lc_role/lp_role 索引时，bootstrap 现存库分支幂等补齐；重跑不报错；目标表不存在的库跳过、不建表。
// 真实 PG 用例只在自建隔离实例（EC_TEST_PG_RUN + PG_PSQL_BIN，见 scripts/lib/isolated-pg.cjs）下
// 运行：绝不连共享/既有实例，实例随轮次销毁。运行（仓库根）：
// node scripts/lib/isolated-pg.cjs node packages/platform-knowledge/scripts/run-tests.mjs tests/pg-ensure-learning-role-columns.test.mjs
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

const PROBE_PATH = join(PACKAGE_ROOT, 'knowledge', 'ensure-role-columns-demo');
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

/** knowledge-schema.sql 文本：剔除 v22 角色列与索引行（构造旧模板/旧库场景，绝不 DROP）。 */
function schemaWithoutRoleColumns() {
  return readFileSync(join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql'), 'utf8')
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      if (trimmed === 'role_id TEXT,' || trimmed === 'scenario TEXT,' || trimmed === 'role_version TEXT,') return false;
      if (line.includes('CREATE INDEX IF NOT EXISTS lc_role') || line.includes('CREATE INDEX IF NOT EXISTS lp_role')) return false;
      return true;
    })
    .join('\n');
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

const ROLE_COLUMN_COUNT_SQL = `SELECT count(*) FROM information_schema.columns
  WHERE table_schema='public' AND is_nullable='YES'
    AND ((table_name='learning_cases' AND column_name IN ('role_id','scenario','role_version'))
      OR (table_name='learning_proposals' AND column_name IN ('role_id','scenario','role_version')))`;
const ROLE_INDEX_COUNT_SQL = `SELECT count(*) FROM pg_indexes
  WHERE schemaname='public' AND indexname IN ('lc_role','lp_role')`;

test.before(() => {
  childDir = mkdtempSync(join(tmpdir(), 'pg-ensure-role-child-'));
  sqlDir = mkdtempSync(join(tmpdir(), 'pg-ensure-role-sql-'));
});

test.after(() => {
  if (childDir) rmSync(childDir, { recursive: true, force: true });
  if (sqlDir) rmSync(sqlDir, { recursive: true, force: true });
});

test('① 现存库缺 v22 三列与索引：bootstrap 补齐，二次运行幂等', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）');
  const database = 'ecpknw_ensure_role_missing';
  ensureDatabase(database);
  psqlSqlFile(database, schemaWithoutRoleColumns(), 'schema-without-role-columns');
  assert.equal(psql(database, ROLE_COLUMN_COUNT_SQL), '0', '构造前提：旧库缺三列');
  assert.equal(psql(database, ROLE_INDEX_COUNT_SQL), '0', '构造前提：旧库缺索引');

  const first = runEnsureOnce('ensure-missing-1', database);
  assert.equal(first.status, 0, `首供失败：${first.stderr} ${JSON.stringify(first.marker)}`);
  assert.equal(first.marker?.ok, true);
  assert.equal(psql(database, ROLE_COLUMN_COUNT_SQL), '6', '两表各补 3 个可空列');
  assert.equal(psql(database, ROLE_INDEX_COUNT_SQL), '2', 'lc_role/lp_role 两个索引补齐');
  assert.equal(
    psql(database, "SELECT count(*) FROM pg_indexes WHERE schemaname='public' AND indexname='lc_role' AND indexdef LIKE '%(org_id, region, role_id)'"),
    '1',
    'lc_role 索引列定义与 v22 一致',
  );

  const second = runEnsureOnce('ensure-missing-2', database);
  assert.equal(second.status, 0, `二次供给失败：${second.stderr} ${JSON.stringify(second.marker)}`);
  assert.equal(second.marker?.ok, true, '列与索引已存在时重跑不报错（幂等）');
  assert.equal(psql(database, ROLE_COLUMN_COUNT_SQL), '6');
  assert.equal(psql(database, ROLE_INDEX_COUNT_SQL), '2');
});
