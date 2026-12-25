// 现存库分支供给前的只读最小完整性校验回归：库存在不再盲信「同名即同供给」——
// 新模板克隆（无 store_identity）仍过、缺 knowledge_audit_meta 拒、缺 knowledge_revisions 拒、
// 缺 knowledge_events_prev_hash 索引拒、store_identity 在场时版本高于当前/非数字/仅 foreign
// store_kind 行拒而低于当前（含恰在上限 v22）按阶梯兼容放行、
// 校验失败不写缓存且不污染其他库缓存。校验失败绝不重灌/删除损坏库（fail closed）。
// 真实 PG 用例只在自建隔离实例（EC_TEST_PG_RUN + PG_PSQL_BIN，见 scripts/lib/isolated-pg.cjs）下
// 运行：绝不连共享/既有实例，实例随轮次销毁。运行（仓库根）：
// node scripts/lib/isolated-pg.cjs node --test packages/platform-knowledge/tests/pg-bootstrap-schema-guard.test.mjs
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
// 与 scripts/run-tests.mjs 同一 tsx 解析口径：子进程加载 TS 源（本测试自身只做编排与 psql 取证）。
const TSX_LOADER = createRequire(join(PACKAGE_ROOT, 'scripts', 'run-tests.mjs')).resolve('tsx');

// 派生探测路径：只需是稳定的绝对路径字符串，不要求磁盘存在。
const PATH_FRESH = join(PACKAGE_ROOT, 'knowledge', 'bootstrap-guard-demo-fresh');
const PATH_MIXED = join(PACKAGE_ROOT, 'knowledge', 'bootstrap-guard-demo-mixed');

// 显式映射必须是 { [absolutePath]: dbName } 对象（KNOWLEDGE_PG_DB_MAP 按 JSON 对象解析、按路径键查）：
// 误传裸库名会被当 JSON 字符串丢弃，回落稳定派生库，绕过坏库校验。
const mappingFor = (path, database) => ({ [path]: database });

// 子进程侧映射守卫：KNOWLEDGE_PG_DB_MAP 有值时必须是 JSON 对象字符串，绝不是 [object Object]；
// 显式 delete（raw === undefined，无映射）是合法状态，不作校验。
const CHILD_MAP_GUARD = `
function assertJsonObjectString(raw) {
  if (raw === undefined) return;
  if (raw === '[object Object]') {
    throw new Error('KNOWLEDGE_PG_DB_MAP 必须是 JSON 对象字符串，实际: ' + String(raw));
  }
  const parsed = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('KNOWLEDGE_PG_DB_MAP 必须是 JSON 对象字符串，实际: ' + String(raw));
  }
}
`;

// 隔离实例标记：真实 PG 配置由 deferred-drop.mjs 集中校验（包装器注入，绝不回落硬编码路径/口令）。
// 缺 EC_TEST_PG_RUN → 真实用例显式 skip（绝不探测/连接）；宣称了 run 但环境不完整 → 抛错不吞成 skip。
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
// 子进程同源：口令等凭据一律来自包装器注入的父环境，绝不拼缺省口令。
const env = { ...process.env };

function psql(database, sql) {
  const result = spawnSync(PG.psqlBin, ['-X', '-v', 'ON_ERROR_STOP=1', '-d', testPgUrl(database), '-tAc', sql], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql ${sql} 失败：${result.stderr}`);
  return result.stdout.trim();
}

/** 把指定 SQL 文本幂等灌进指定库（-f 走文件，避开 -c 与 Windows 反斜杠路径的元命令纠缠）。 */
function psqlSqlFile(database, sql, tag) {
  const file = join(sqlDir, `${tag}.sql`);
  writeFileSync(file, sql, 'utf8');
  const result = spawnSync(PG.psqlBin, ['-X', '-v', 'ON_ERROR_STOP=1', '-d', testPgUrl(database), '-qf', file], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql -f ${tag} 失败：${result.stderr}`);
}

/** knowledge-schema.sql 文本：可按需剔除行（构造「缺索引/缺 revisions 表」场景用，绝不 DROP）。
 *  剔 revisions 表须连块剥（CREATE TABLE 语句跨多行），其后对它的单行索引/补列语句按名剔除。 */
function knowledgeSchemaSql({ stripPrevHashIndex = false, stripRevisionsTable = false } = {}) {
  let raw = readFileSync(join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql'), 'utf8');
  if (stripRevisionsTable) {
    const kept = [];
    let inRevisionsTable = false;
    for (const line of raw.split('\n')) {
      if (inRevisionsTable) {
        if (line.trimEnd().endsWith(');')) inRevisionsTable = false;
        continue;
      }
      if (line.includes('CREATE TABLE IF NOT EXISTS knowledge_revisions(')) { inRevisionsTable = true; continue; }
      if (line.includes('knowledge_revisions')) continue;
      kept.push(line);
    }
    raw = kept.join('\n');
  }
  if (!stripPrevHashIndex) return raw;
  return raw.split('\n').filter((line) => !line.includes('knowledge_events_prev_hash')).join('\n');
}

const IDENTITY_TABLE_SQL = (version, column = 'integer', kind = 'platform-knowledge') => `
create table if not exists store_identity (
  store_kind      text primary key,
  schema_version  ${column} not null,
  created_at      timestamptz not null default now()
);
insert into store_identity(store_kind, schema_version) values ('${kind}', '${version}')
on conflict (store_kind) do update set schema_version = excluded.schema_version;
`;

function databasePresent(name) {
  return psql('postgres', `SELECT 1 FROM pg_database WHERE datname='${name}'`) === '1';
}

function ensureDatabase(name) {
  // 统一建库入口建库（本轮库族 ecpknw_ 前缀 + 记账延迟删库）；databasePresent 走 psql 只读目录。
  if (!databasePresent(name)) createFixtureDatabase({ prefix: 'ecpknw_', name });
}

let childDir;
let sqlDir;
function writeChild(name, source) {
  const path = join(childDir, `${name}.mjs`);
  writeFileSync(path, source, 'utf8');
  return path;
}

/** tsx 子进程跑内联脚本：返回 { status, stdout, stderr }；按 markerPrefix 行取 JSON 结果。 */
function runChild(name, source, extraEnv = {}, markerPrefix = name) {
  const result = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(TSX_LOADER).href, writeChild(name, source)],
    { cwd: PACKAGE_ROOT, env: { ...process.env, ...extraEnv }, encoding: 'utf8' },
  );
  const line = result.stdout.split('\n').find((l) => l.startsWith(`${markerPrefix} `));
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, marker: line ? line.slice(markerPrefix.length + 1) : null };
}

/** 供给子进程：resolve + ensure（可带显式映射、可重复多次），逐次回报 ok/错误码。 */
const CHILD_ENSURE_SEQ = (path, map, attempts = 1) => `
import { resolveKnowledgeStoreTarget } from '${PKG_URL}/src/pg/store-target.ts';
import { ensurePgKnowledgeDatabase } from '${PKG_URL}/src/pg/bootstrap.ts';
${CHILD_MAP_GUARD}
const outcomes = [];
for (let i = 0; i < ${attempts}; i++) {
  try {
    if (${JSON.stringify(map)}) process.env.KNOWLEDGE_PG_DB_MAP = ${JSON.stringify(JSON.stringify(map))};
    else delete process.env.KNOWLEDGE_PG_DB_MAP;
    assertJsonObjectString(process.env.KNOWLEDGE_PG_DB_MAP);
    const target = resolveKnowledgeStoreTarget(${JSON.stringify(path)}, process.env);
    ensurePgKnowledgeDatabase(target.database);
    outcomes.push('ok');
  } catch (error) { outcomes.push(error.message); }
}
console.log('ENSURESEQ ' + JSON.stringify(outcomes));
`;

/** 现存库校验子进程：直接对映射库 ensure 一次并回报首个错误码（不重试、不重灌）。 */
const CHILD_ENSURE_ONCE = (path, map, expected) => `
import { resolveKnowledgeStoreTarget } from '${PKG_URL}/src/pg/store-target.ts';
import { ensurePgKnowledgeDatabase } from '${PKG_URL}/src/pg/bootstrap.ts';
${CHILD_MAP_GUARD}
try {
  process.env.KNOWLEDGE_PG_DB_MAP = ${JSON.stringify(JSON.stringify(map))};
  assertJsonObjectString(process.env.KNOWLEDGE_PG_DB_MAP);
  const target = resolveKnowledgeStoreTarget(${JSON.stringify(path)}, process.env);
  ensurePgKnowledgeDatabase(target.database);
  console.log('ENSUREONCE ' + JSON.stringify({ ok: true }));
} catch (error) {
  if (error.message === ${JSON.stringify(expected)}) {
    console.log('ENSUREONCE ' + JSON.stringify({ rejected: error.message }));
  } else { console.error(error.stack ?? String(error)); process.exit(1); }
}
`;

test.before(() => {
  childDir = mkdtempSync(join(tmpdir(), 'pg-bootstrap-guard-child-'));
  sqlDir = mkdtempSync(join(tmpdir(), 'pg-bootstrap-guard-sql-'));
});

test.after(() => {
  if (childDir) rmSync(childDir, { recursive: true, force: true });
  if (sqlDir) rmSync(sqlDir, { recursive: true, force: true });
});

test('① 新模板克隆兼容：无 store_identity 照常供给，重开走现存库校验仍过', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）');
  const first = runChild('guard-fresh-1', CHILD_ENSURE_SEQ(PATH_FRESH, null), {}, 'ENSURESEQ');
  assert.equal(first.status, 0, `首供失败：${first.stderr}`);
  assert.deepEqual(JSON.parse(first.marker), ['ok'], '新模板克隆供给成功');
  const database = JSON.parse(runChild('guard-fresh-resolve', `
import { resolveKnowledgeStoreTarget } from '${PKG_URL}/src/pg/store-target.ts';
console.log('RESOLVE ' + JSON.stringify({ database: resolveKnowledgeStoreTarget(${JSON.stringify(PATH_FRESH)}, process.env).database }));
`, {}, 'RESOLVE').marker).database;
  assert.match(database, /^ecpknw_[0-9a-f]{24}$/, '稳定派生库名形状不变');
  assert.equal(psql(database, "SELECT to_regclass('store_identity') IS NULL"), 't', '新模板装配不含 store_identity（合同前提）');
  const second = runChild('guard-fresh-2', CHILD_ENSURE_SEQ(PATH_FRESH, null), {}, 'ENSURESEQ');
  assert.equal(second.status, 0, `重开失败：${second.stderr}`);
  assert.deepEqual(JSON.parse(second.marker), ['ok'], '无 identity 的现存库通过最小完整性校验');
});

test('② 缺 knowledge_audit_meta：拒 KNOWLEDGE_PG_SCHEMA_MISSING，且不写缓存', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行');
  ensureDatabase('ecpknw_guard_audit_missing'); // 空库：同名但无任何知识表
  const out = runChild('guard-audit-missing', CHILD_ENSURE_SEQ(PATH_MIXED, mappingFor(PATH_MIXED, 'ecpknw_guard_audit_missing'), 2), {}, 'ENSURESEQ');
  assert.equal(out.status, 0, `供给子进程失败：${out.stderr}`);
  assert.deepEqual(JSON.parse(out.marker), ['KNOWLEDGE_PG_SCHEMA_MISSING', 'KNOWLEDGE_PG_SCHEMA_MISSING'], '缺必需表拒绝且二次仍拒（缓存未被污染）');
  assert.equal(psql('ecpknw_guard_audit_missing', "SELECT to_regclass('knowledge_revisions') IS NULL"), 't', '损坏库未被自动重灌（fail closed）');
});

test('③ 缺 knowledge_events_prev_hash 索引：按新约定补齐且不报错', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行');
  ensureDatabase('ecpknw_guard_no_prev_hash_index');
  // 只灌剔除索引行后的 knowledge-schema.sql（构造缺索引的旧库，绝不 DROP 已有索引）。
  psqlSqlFile('ecpknw_guard_no_prev_hash_index', knowledgeSchemaSql({ stripPrevHashIndex: true }), 'schema-without-prev-hash-index');
  const out = runChild('guard-no-index', CHILD_ENSURE_ONCE(PATH_MIXED, mappingFor(PATH_MIXED, 'ecpknw_guard_no_prev_hash_index'), null), {}, 'ENSUREONCE');
  assert.equal(out.status, 0, `供给子进程失败：${out.stderr}`);
  assert.equal(JSON.parse(out.marker).ok, true, '缺 prev_hash 索引不属于关键结构体检两类，按新约定补齐');
  assert.equal(psql('ecpknw_guard_no_prev_hash_index', "SELECT to_regclass('knowledge_events_prev_hash') IS NOT NULL"), 't', '缺失索引已补齐');
});

test('④ store_identity 在场：高于当前版本/非数字拒，低于当前按阶梯兼容放行', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行');
  const provision = (database, version, column = 'integer') => {
    ensureDatabase(database);
    psqlSqlFile(database, knowledgeSchemaSql(), `${database}-schema`);
    psqlSqlFile(database, IDENTITY_TABLE_SQL(version, column), `${database}-identity`);
  };
  provision('ecpknw_guard_identity_v24', 24);
  const future = runChild('guard-v24', CHILD_ENSURE_ONCE(PATH_MIXED, mappingFor(PATH_MIXED, 'ecpknw_guard_identity_v24'), 'KNOWLEDGE_PG_IDENTITY_INCOMPATIBLE'), {}, 'ENSUREONCE');
  assert.equal(future.status, 0, `v24 子进程失败：${future.stderr}`);
  assert.equal(JSON.parse(future.marker).rejected, 'KNOWLEDGE_PG_IDENTITY_INCOMPATIBLE', '高于当前版本（schema-ladder v23）的库拒绝接手');

  provision('ecpknw_guard_identity_text', 'not-a-number', 'text');
  const garbage = runChild('guard-text', CHILD_ENSURE_ONCE(PATH_MIXED, mappingFor(PATH_MIXED, 'ecpknw_guard_identity_text'), 'KNOWLEDGE_PG_IDENTITY_INCOMPATIBLE'), {}, 'ENSUREONCE');
  assert.equal(garbage.status, 0, `非数字子进程失败：${garbage.stderr}`);
  assert.equal(JSON.parse(garbage.marker).rejected, 'KNOWLEDGE_PG_IDENTITY_INCOMPATIBLE', '非数字版本必须拒绝');

  provision('ecpknw_guard_identity_v20', 20);
  const older = runChild('guard-v20', CHILD_ENSURE_ONCE(PATH_MIXED, mappingFor(PATH_MIXED, 'ecpknw_guard_identity_v20'), null), {}, 'ENSUREONCE');
  assert.equal(older.status, 0, `v20 子进程失败：${older.stderr}`);
  assert.equal(JSON.parse(older.marker).ok, true, '低于当前版本按现有兼容合同（assert_schema_version 只拒高于）放行');
});

test('⑤ 实例内多库缓存不串：好库缓存不顶替坏库拒绝，坏库拒绝不污染好库', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行');
  ensureDatabase('ecpknw_guard_cache_corrupt'); // 坏库：存在但无 schema
  const out = runChild('guard-cache-mixed', `
import { resolveKnowledgeStoreTarget } from '${PKG_URL}/src/pg/store-target.ts';
import { ensurePgKnowledgeDatabase } from '${PKG_URL}/src/pg/bootstrap.ts';
${CHILD_MAP_GUARD}
const outcomes = [];
const attempt = (path, map) => {
  try {
    if (map) process.env.KNOWLEDGE_PG_DB_MAP = JSON.stringify(map); else delete process.env.KNOWLEDGE_PG_DB_MAP;
    assertJsonObjectString(process.env.KNOWLEDGE_PG_DB_MAP);
    ensurePgKnowledgeDatabase(resolveKnowledgeStoreTarget(path, process.env).database);
    outcomes.push('ok');
  } catch (error) { outcomes.push(error.message); }
};
attempt(${JSON.stringify(PATH_FRESH)}, null);            // 好库供给并缓存
attempt(${JSON.stringify(PATH_MIXED)}, ${JSON.stringify(mappingFor(PATH_MIXED, 'ecpknw_guard_cache_corrupt'))}); // 坏库 → 拒
attempt(${JSON.stringify(PATH_FRESH)}, null);            // 好库缓存仍有效
attempt(${JSON.stringify(PATH_MIXED)}, ${JSON.stringify(mappingFor(PATH_MIXED, 'ecpknw_guard_cache_corrupt'))}); // 坏库仍未被缓存放行
console.log('MIX ' + JSON.stringify(outcomes));
`, {}, 'MIX');
  assert.equal(out.status, 0, `混合缓存子进程失败：${out.stderr}`);
  assert.deepEqual(JSON.parse(out.marker), ['ok', 'KNOWLEDGE_PG_SCHEMA_MISSING', 'ok', 'KNOWLEDGE_PG_SCHEMA_MISSING'], '缓存按库隔离：坏库拒绝不串好库，好库缓存不顶替坏库校验');
});

test('⑥ 缺 knowledge_revisions：拒 KNOWLEDGE_PG_SCHEMA_MISSING，且不写缓存不重灌', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行');
  ensureDatabase('ecpknw_guard_no_revisions');
  // 只灌剔除 revisions 表（连块）及其索引/补列行后的 knowledge-schema.sql（构造半成品，绝不 DROP）。
  psqlSqlFile('ecpknw_guard_no_revisions', knowledgeSchemaSql({ stripRevisionsTable: true }), 'schema-without-revisions');
  const out = runChild('guard-no-revisions', CHILD_ENSURE_SEQ(PATH_MIXED, mappingFor(PATH_MIXED, 'ecpknw_guard_no_revisions'), 2), {}, 'ENSURESEQ');
  assert.equal(out.status, 0, `供给子进程失败：${out.stderr}`);
  assert.deepEqual(JSON.parse(out.marker), ['KNOWLEDGE_PG_SCHEMA_MISSING', 'KNOWLEDGE_PG_SCHEMA_MISSING'], '缺 revisions 拒绝且二次仍拒（缓存未被污染）');
  assert.equal(psql('ecpknw_guard_no_revisions', "SELECT to_regclass('knowledge_revisions') IS NULL"), 't', '损坏库未被自动重灌（fail closed）');
});

test('⑦ store_identity 边界：恰在上限 v22 放行；仅 foreign store_kind 行拒', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行');
  const provision = (database, identitySql, tag) => {
    ensureDatabase(database);
    psqlSqlFile(database, knowledgeSchemaSql(), `${database}-schema`);
    psqlSqlFile(database, identitySql, `${tag}-identity`);
  };
  provision('ecpknw_guard_identity_v22', IDENTITY_TABLE_SQL(22), 'ecpknw_guard_identity_v22');
  const cap = runChild('guard-v22', CHILD_ENSURE_ONCE(PATH_MIXED, mappingFor(PATH_MIXED, 'ecpknw_guard_identity_v22'), null), {}, 'ENSUREONCE');
  assert.equal(cap.status, 0, `v22 子进程失败：${cap.stderr}`);
  assert.equal(JSON.parse(cap.marker).ok, true, '恰在上限（v22）按兼容合同放行');

  provision('ecpknw_guard_identity_foreign', IDENTITY_TABLE_SQL(21, 'integer', 'other-store'), 'ecpknw_guard_identity_foreign');
  const foreign = runChild('guard-foreign', CHILD_ENSURE_ONCE(PATH_MIXED, mappingFor(PATH_MIXED, 'ecpknw_guard_identity_foreign'), 'KNOWLEDGE_PG_IDENTITY_INCOMPATIBLE'), {}, 'ENSUREONCE');
  assert.equal(foreign.status, 0, `仅 foreign 行子进程失败：${foreign.stderr}`);
  assert.equal(JSON.parse(foreign.marker).rejected, 'KNOWLEDGE_PG_IDENTITY_INCOMPATIBLE', 'store_identity 在场但无 platform-knowledge 行必须拒绝');
});
