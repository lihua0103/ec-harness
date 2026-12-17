// 门面库目标解析与供给防误建回归：稳定库名（不含 PID）跨进程一致、不同路径隔离、
// 显式映射只读校验、配置缺失显式报错、:memory: 一次性、旧 PID 派生库拒误建（要求显式映射）、
// 映射目标缺失拒克隆空库、实例切换缓存不跨实例别名、跨进程真实重开同库读写。
// 真实 PG 用例只在自建隔离实例（EC_TEST_PG_RUN + PG_PSQL_BIN，见 scripts/lib/isolated-pg.cjs）下
// 运行：绝不连共享/既有实例，实例随轮次销毁，无需 DROP。运行（仓库根）：
// node scripts/lib/isolated-pg.cjs node --test packages/platform-knowledge/tests/pg-store-target.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isolatedPgTarget, testPgUrl } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PKG_URL = pathToFileURL(PACKAGE_ROOT).href;
// 与 scripts/run-tests.mjs 同一 tsx 解析口径：子进程加载 TS 源（本测试自身只做编排与 psql 取证）。
const TSX_LOADER = createRequire(join(PACKAGE_ROOT, 'scripts', 'run-tests.mjs')).resolve('tsx');

// 派生探测路径：只需是稳定的绝对路径字符串，不要求磁盘存在（门面路径早已不是磁盘文件）。
const PATH_A = join(PACKAGE_ROOT, 'knowledge', 'store-target-demo-a');
const PATH_B = join(PACKAGE_ROOT, 'knowledge', 'store-target-demo-b');
const PATH_C = join(PACKAGE_ROOT, 'knowledge', 'store-target-demo-c');
const PATH_D = join(PACKAGE_ROOT, 'knowledge', 'store-target-demo-reopen');

// 隔离实例标记：真实 PG 配置由 deferred-drop.mjs 集中校验（包装器注入，绝不回落硬编码路径/口令）。
// 缺 EC_TEST_PG_RUN → 真实用例显式 skip（绝不探测/连接）；宣称了 run 但环境不完整 → 抛错不吞成 skip。
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const SKIP_REASON = '只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）';
// 子进程同源：口令等凭据一律来自包装器注入的父环境，绝不拼缺省口令。
const env = { ...process.env };

// 纯解析子进程专用合成配方：形状完整但永不连接（65535 在包装器临时端口范围之外），只传给
// 纯解析子进程、不写全局环境——本轮隔离实例与既有实例都不可被它探测/连接。
const PARSE_ENV = (() => {
  const synth = 'postgres://synthetic_parse:synthetic_parse@127.0.0.1:65535/ec_synthetic_parse';
  return { KNOWLEDGE_PG_URL: synth, EC_CLINICAL_PG_URL: synth, DATABASE_URL: synth };
})();

function psql(database, sql) {
  const result = spawnSync(PG.psqlBin, ['-X', '-v', 'ON_ERROR_STOP=1', '-d', testPgUrl(database), '-tAc', sql], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql ${sql} 失败：${result.stderr}`);
  return result.stdout.trim();
}

/** 把本包 pg/*.sql 幂等装配到指定库（走 -f 避免 Windows 反斜杠路径进 -c 元命令）。 */
function psqlFile(database, file) {
  const result = spawnSync(PG.psqlBin, ['-X', '-v', 'ON_ERROR_STOP=1', '-d', testPgUrl(database), '-qf', file], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql -f ${file} 失败：${result.stderr}`);
}

function databasePresent(name) {
  return psql('postgres', `SELECT 1 FROM pg_database WHERE datname='${name}'`) === '1';
}

let childDir;
function writeChild(name, source) {
  const path = join(childDir, `${name}.mjs`);
  writeFileSync(path, source, 'utf8');
  return path;
}

/** tsx 子进程跑内联脚本：返回 { status, stdout, stderr }；按 markerPrefix 行取 JSON 结果（不带凭据）。 */
function runChild(name, source, extraEnv = {}, markerPrefix = name) {
  const result = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(TSX_LOADER).href, writeChild(name, source)],
    { cwd: PACKAGE_ROOT, env: { ...process.env, ...extraEnv }, encoding: 'utf8' },
  );
  const line = result.stdout.split('\n').find((l) => l.startsWith(`${markerPrefix} `));
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, marker: line ? line.slice(markerPrefix.length + 1) : null };
}

/** 纯解析子进程：resolve 目标并回报；同时回报 env 映射是否被解析面改动。 */
const CHILD_RESOLVE = (path) => `
import { resolveKnowledgeStoreTarget } from '${PKG_URL}/src/pg/store-target.ts';
const before = process.env.KNOWLEDGE_PG_DB_MAP ?? null;
const target = resolveKnowledgeStoreTarget(${JSON.stringify(path)}, process.env);
console.log('RESOLVE ' + JSON.stringify({ database: target.database, map: process.env.KNOWLEDGE_PG_DB_MAP ?? null, mapChanged: (process.env.KNOWLEDGE_PG_DB_MAP ?? null) !== before }));
`;

/** 供给子进程：resolve + ensure，回报库名与预期错误码；expected 非空时按捕获回报（exit 0）。 */
const CHILD_ENSURE = (path, expected = '') => `
import { resolveKnowledgeStoreTarget } from '${PKG_URL}/src/pg/store-target.ts';
import { ensurePgKnowledgeDatabase } from '${PKG_URL}/src/pg/bootstrap.ts';
const before = process.env.KNOWLEDGE_PG_DB_MAP ?? null;
try {
  const target = resolveKnowledgeStoreTarget(${JSON.stringify(path)}, process.env);
  const connectionString = ensurePgKnowledgeDatabase(target.database);
  const { PgWorkerBridge } = await import('${PKG_URL}/src/pg/pg-knowledge-store.ts');
  const { resolvePgModulePath } = await import('${PKG_URL}/src/pg/pg-store-options.ts');
  const bridge = new PgWorkerBridge(resolvePgModulePath(), connectionString);
  try {
    const rows = bridge.call('query', { sql: 'SELECT current_database() AS db' }).rows;
    console.log('ENSURE ' + JSON.stringify({ database: target.database, current: String(rows[0].db), map: process.env.KNOWLEDGE_PG_DB_MAP ?? null, mapChanged: (process.env.KNOWLEDGE_PG_DB_MAP ?? null) !== before }));
  } finally { bridge.close(); }
} catch (error) {
  if (${JSON.stringify(expected)} && error.message === ${JSON.stringify(expected)}) {
    console.log('ENSURE ' + JSON.stringify({ rejected: error.message }));
  } else { console.error(error.stack ?? String(error)); process.exit(1); }
}
`;

/** 实例切换子进程：同一库名先在真实实例供给，再把进程 env 切到死端口 ensure——缓存若按
 *  实例+库摘要隔离必然重新探活并失败，不得凭旧缓存直接返回。 */
const CHILD_INSTANCE_SWITCH = (path, deadUrl) => `
import { resolveKnowledgeStoreTarget } from '${PKG_URL}/src/pg/store-target.ts';
import { ensurePgKnowledgeDatabase } from '${PKG_URL}/src/pg/bootstrap.ts';
const good = resolveKnowledgeStoreTarget(${JSON.stringify(path)}, process.env);
ensurePgKnowledgeDatabase(good.database);
process.env.KNOWLEDGE_PG_URL = ${JSON.stringify(deadUrl)};
delete process.env.EC_CLINICAL_PG_URL;
delete process.env.DATABASE_URL;
try {
  ensurePgKnowledgeDatabase(good.database);
  console.log('SWITCH aliased');
} catch {
  console.log('SWITCH rejected');
}
`;

/** 重开写子进程：供给后建探针表写一行，回报库名与 env 映射状态。 */
const CHILD_REOPEN_WRITE = `
import { resolveKnowledgeStoreTarget } from '${PKG_URL}/src/pg/store-target.ts';
import { ensurePgKnowledgeDatabase } from '${PKG_URL}/src/pg/bootstrap.ts';
import { PgWorkerBridge } from '${PKG_URL}/src/pg/pg-knowledge-store.ts';
import { resolvePgModulePath } from '${PKG_URL}/src/pg/pg-store-options.ts';
const before = process.env.KNOWLEDGE_PG_DB_MAP ?? null;
const target = resolveKnowledgeStoreTarget(${JSON.stringify(PATH_D)}, process.env);
const connectionString = ensurePgKnowledgeDatabase(target.database);
const bridge = new PgWorkerBridge(resolvePgModulePath(), connectionString);
try {
  bridge.call('sql', { sql: 'CREATE TABLE IF NOT EXISTS knw_store_target_probe(k TEXT PRIMARY KEY, v TEXT NOT NULL)' });
  bridge.call('query', { sql: "INSERT INTO knw_store_target_probe(k,v) VALUES ('reopen','from-A') ON CONFLICT (k) DO UPDATE SET v=excluded.v" });
  console.log('WRITE ' + JSON.stringify({ database: target.database, map: process.env.KNOWLEDGE_PG_DB_MAP ?? null, mapChanged: (process.env.KNOWLEDGE_PG_DB_MAP ?? null) !== before }));
} finally { bridge.close(); }
`;

/** 重开读子进程：独立进程重开同一门面路径，读回 A 写下的行。 */
const CHILD_REOPEN_READ = `
import { resolveKnowledgeStoreTarget } from '${PKG_URL}/src/pg/store-target.ts';
import { ensurePgKnowledgeDatabase } from '${PKG_URL}/src/pg/bootstrap.ts';
import { PgWorkerBridge } from '${PKG_URL}/src/pg/pg-knowledge-store.ts';
import { resolvePgModulePath } from '${PKG_URL}/src/pg/pg-store-options.ts';
const target = resolveKnowledgeStoreTarget(${JSON.stringify(PATH_D)}, process.env);
const connectionString = ensurePgKnowledgeDatabase(target.database);
const bridge = new PgWorkerBridge(resolvePgModulePath(), connectionString);
try {
  const rows = bridge.call('query', { sql: "SELECT v FROM knw_store_target_probe WHERE k='reopen'" }).rows;
  console.log('READ ' + JSON.stringify({ database: target.database, value: rows.length > 0 ? String(rows[0].v) : null }));
} finally { bridge.close(); }
`;

const NO_URLS = { KNOWLEDGE_PG_URL: '', EC_CLINICAL_PG_URL: '', DATABASE_URL: '' };
// 死端口合成串：端口在包装器临时端口范围之外，任何连接尝试都不会命中本轮隔离实例或既有实例。
const DEAD_URL = 'postgres://synthetic_dead:synthetic_dead@127.0.0.1:65535/postgres';

test.before(() => {
  childDir = mkdtempSync(join(tmpdir(), 'pg-store-target-child-'));
});

test.after(() => {
  if (childDir) rmSync(childDir, { recursive: true, force: true });
});

test('① 跨进程无共享 map：同路径稳定派生 ecpknw_<24hex>，env 不被写回', () => {
  const first = runChild('resolve-a1', CHILD_RESOLVE(PATH_A), PARSE_ENV, 'RESOLVE');
  const second = runChild('resolve-a2', CHILD_RESOLVE(PATH_A), PARSE_ENV, 'RESOLVE');
  assert.equal(first.status, 0, `解析失败：${first.stderr}`);
  const a = JSON.parse(first.marker);
  const b = JSON.parse(second.marker);
  assert.equal(a.database, b.database, '两个独立进程对同一路径派生同一库名（无共享 map）');
  assert.match(a.database, /^ecpknw_[0-9a-f]{24}$/, '稳定库名不含 PID：ecpknw_ + 24 位 hex');
  assert.equal(a.mapChanged, false, '解析不向 KNOWLEDGE_PG_DB_MAP 累积动态映射');
});

test('② 不同路径隔离；相对路径与绝对化形式同名', () => {
  const out = runChild('resolve-ab', `
import { resolveKnowledgeStoreTarget } from '${PKG_URL}/src/pg/store-target.ts';
const a = resolveKnowledgeStoreTarget(${JSON.stringify(PATH_A)}, process.env);
const b = resolveKnowledgeStoreTarget(${JSON.stringify(PATH_B)}, process.env);
const relative = resolveKnowledgeStoreTarget('knowledge/store-target-demo-a', process.env);
console.log('RESOLVE2 ' + JSON.stringify({ a: a.database, b: b.database, rel: relative.database }));
`, PARSE_ENV, 'RESOLVE2');
  assert.equal(out.status, 0, `解析失败：${out.stderr}`);
  const parsed = JSON.parse(out.marker);
  assert.notEqual(parsed.a, parsed.b, '不同路径派生不同库（命名空间隔离）');
  assert.equal(parsed.rel, parsed.a, '相对路径按 cwd 绝对化后与绝对形式同名');
});

test('③ 显式映射只读消费：合法名直读，非法名报错', () => {
  const good = runChild('resolve-map', CHILD_RESOLVE(PATH_A), {
    ...PARSE_ENV,
    KNOWLEDGE_PG_DB_MAP: JSON.stringify({ [PATH_A]: 'knw_legacy_mapped' }),
  }, 'RESOLVE');
  assert.equal(good.status, 0, `解析失败：${good.stderr}`);
  assert.equal(JSON.parse(good.marker).database, 'knw_legacy_mapped', '合法显式映射优先于稳定派生');
  const bad = runChild('resolve-map-bad', CHILD_RESOLVE(PATH_A), {
    ...PARSE_ENV,
    KNOWLEDGE_PG_DB_MAP: JSON.stringify({ [PATH_A]: 'Bad-Name!' }),
  });
  assert.notEqual(bad.status, 0, '非法映射库名必须报错');
  assert.match(bad.stderr, /KNOWLEDGE_PG_DB_MAP_INVALID_NAME/, '非法映射报稳定码');
});

test('③a 显式映射串非法 JSON：显式报错，不静默当空映射', () => {
  const bad = runChild('resolve-map-badjson', `
import { readKnowledgePgDbMap } from '${PKG_URL}/src/pg/store-target.ts';
readKnowledgePgDbMap(process.env);
`, { ...PARSE_ENV, KNOWLEDGE_PG_DB_MAP: '{not-json' });
  assert.notEqual(bad.status, 0, '映射串 JSON 损坏必须报错');
  assert.match(bad.stderr, /KNOWLEDGE_PG_DB_MAP_INVALID_JSON/, 'JSON 损坏报稳定码');
});

test('④ 连接配置缺失：显式报错，不再回落带口令缺省串', () => {
  const out = runChild('resolve-nourl', CHILD_RESOLVE(PATH_A), NO_URLS);
  assert.notEqual(out.status, 0, '三个 URL 环境全缺必须失败');
  assert.match(out.stderr, /KNOWLEDGE_PG_URL_REQUIRED/, '配置缺失报稳定码');
  assert.doesNotMatch(out.stderr, /123456|postgres:\/\/.*:.+@/, '错误输出不携带任何连接串/凭据');
});

test('⑤ :memory: 一次性语义保留', () => {
  const out = runChild('resolve-mem', `
import { resolveKnowledgeStoreTarget } from '${PKG_URL}/src/pg/store-target.ts';
const one = resolveKnowledgeStoreTarget(':memory:', process.env);
const two = resolveKnowledgeStoreTarget(':memory:', process.env);
console.log('MEM ' + JSON.stringify({ one: one.database, two: two.database }));
`, PARSE_ENV, 'MEM');
  assert.equal(out.status, 0, `解析失败：${out.stderr}`);
  const parsed = JSON.parse(out.marker);
  assert.notEqual(parsed.one, parsed.two, '每次解析独立随机临时库');
  assert.match(parsed.one, /^ecpknw_mem_[0-9a-f]{8}$/, 'mem 库名形状不变');
});

test('⑥ 旧 PID 派生库在场：拒建稳定空库，要求显式映射', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）');
  const stable = JSON.parse(runChild('resolve-a3', CHILD_RESOLVE(PATH_A), {}, 'RESOLVE').marker).database;
  const legacy = `ecpknw_${stable.slice(7, 15)}_424242`; // 旧派生形状：sha8(=稳定名前 8 位 hex) + PID
  createFixtureDatabase({ prefix: 'ecpknw_', name: legacy }); // 空库（本轮库族内），记账延迟删库。
  const out = runChild('ensure-legacy', CHILD_ENSURE(PATH_A, 'KNOWLEDGE_PG_LEGACY_DATABASE_PRESENT'), {}, 'ENSURE');
  assert.equal(out.status, 0, `供给子进程失败：${out.stderr}`);
  const parsed = JSON.parse(out.marker);
  assert.equal(parsed.rejected, 'KNOWLEDGE_PG_LEGACY_DATABASE_PRESENT', '旧库在场即拒绝派生名供给');
  assert.equal(databasePresent(stable), false, '绝不另建稳定空库顶替旧项目');
  assert.equal(databasePresent(legacy), true, '旧库原样保留，未被写入或改名');
});

test('⑦ 显式映射定位旧库：可复用既有库（带完整 schema 过现存库校验）', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行');
  const stable = JSON.parse(runChild('resolve-a4', CHILD_RESOLVE(PATH_A), {}, 'RESOLVE').marker).database;
  const legacy = `ecpknw_${stable.slice(7, 15)}_424242`;
  if (!databasePresent(legacy)) createFixtureDatabase({ prefix: 'ecpknw_', name: legacy }); // 幂等：不依赖 ⑥ 的执行顺序
  // 现存库分支供给前有只读完整性校验：旧库须真的带知识 schema 才可复用（空库会被拒）。
  for (const file of ['knowledge-schema.sql', 'search-indexes.sql', 'asset-bytes.sql']) {
    psqlFile(legacy, join(PACKAGE_ROOT, 'pg', file));
  }
  const out = runChild('ensure-mapped', CHILD_ENSURE(PATH_A), {
    KNOWLEDGE_PG_DB_MAP: JSON.stringify({ [PATH_A]: legacy }),
  }, 'ENSURE');
  assert.equal(out.status, 0, `映射供给失败：${out.stderr}`);
  const parsed = JSON.parse(out.marker);
  assert.equal(parsed.database, legacy, '映射路径解析到旧库');
  assert.equal(parsed.current, legacy, '连接串确实指向旧库');
  assert.equal(parsed.mapChanged, false, '供给面同样不写回映射');
});

test('⑧ 映射目标不存在：拒绝克隆空库', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行');
  const out = runChild('ensure-map-missing', CHILD_ENSURE(PATH_B, 'KNOWLEDGE_PG_MAP_TARGET_MISSING'), {
    KNOWLEDGE_PG_DB_MAP: JSON.stringify({ [PATH_B]: 'knw_map_missing' }),
  }, 'ENSURE');
  assert.equal(out.status, 0, `供给子进程失败：${out.stderr}`);
  assert.equal(JSON.parse(out.marker).rejected, 'KNOWLEDGE_PG_MAP_TARGET_MISSING', '映射目标不在场必须显式报错');
  assert.equal(databasePresent('knw_map_missing'), false, '绝不悄悄建出映射名的空库');
});

test('⑨ 实例切换：缓存按实例+库摘要隔离，不跨实例别名', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行');
  const out = runChild('ensure-switch', CHILD_INSTANCE_SWITCH(PATH_C, DEAD_URL), {}, 'SWITCH');
  assert.equal(out.status, 0, `实例切换子进程失败：${out.stderr}`);
  assert.equal(out.marker, 'rejected', '换实例后同一库名必须重新探活，不得凭旧缓存直接返回');
});

test('⑩ 跨进程真实重开：A 写 B 读同一门面库', (t) => {
  if (!PG_READY) return t.skip('只在隔离自建实例运行');
  const write = runChild('reopen-write', CHILD_REOPEN_WRITE, {}, 'WRITE');
  assert.equal(write.status, 0, `写进程失败：${write.stderr}`);
  const written = JSON.parse(write.marker);
  assert.match(written.database, /^ecpknw_[0-9a-f]{24}$/, '重开路径派生稳定库名');
  assert.equal(written.mapChanged, false, '供给（含建库克隆）不写回映射');
  const read = runChild('reopen-read', CHILD_REOPEN_READ, {}, 'READ');
  assert.equal(read.status, 0, `读进程失败：${read.stderr}`);
  const parsed = JSON.parse(read.marker);
  assert.equal(parsed.database, written.database, '独立进程重开同一门面路径读到同一库');
  assert.equal(parsed.value, 'from-A', '重启换 PID 后数据仍在（同库读写贯通）');
});
