// 单次使用预建库池 builder：跑批前高并发预建一批空测试库，tests/pg-fixture.ts 在
// EC_TEST_DB_POOL=1 时从池里原子认领，替代逐例 CREATE DATABASE。
// 用法：node scripts/build-pg-test-pool.mjs --count 10 [--concurrency 8]
// 目标实例与夹具同口径解析：PG_TEST_* 优先，缺省回落 PG*（facade 口径），再缺省
// localhost:5432 postgres/123456。池库必须与夹具 CREATE 出来的库完全等价（空库，
// 不带 TEMPLATE 克隆——各测试自灌自己的 schema，预灌 control 模板会污染期望空库的测试）。
// 每次构建先清场：DROP 既有 ecctlpool_% 库（单次使用已消耗，可能带测试数据，绝不复用）、
// 删除残留认领标记，再并发 CREATE 全新空库，最后把在场池库名写入池清单。
// 池清单命名沿用模板派生口径（control schema 文本 sha256 前 8 位），schema 变更即换池。
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PSQL_BIN = process.env.PG_PSQL_BIN ?? 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const HOST = process.env.PG_TEST_HOST ?? process.env.PGHOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? process.env.PGPORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? process.env.PGUSER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? process.env.PGPASSWORD ?? '123456';
const POOL_DB_PREFIX = 'ecctlpool_';
const CLAIM_FLAG_PREFIX = 'ecctl-pool-claim-';

const argOf = (name, fallback) => {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? Number(process.argv[index + 1]) : NaN;
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const COUNT = argOf('--count', 10);
const CONCURRENCY = argOf('--concurrency', 8);

const schemaPath = fileURLToPath(new URL('../packages/platform-control/pg/control-schema.sql', import.meta.url));
if (!existsSync(schemaPath)) {
  console.error(`control schema 不存在，无法派生池清单名：${schemaPath}`);
  process.exit(2);
}
const poolHash = createHash('sha256').update(readFileSync(schemaPath, 'utf8')).digest('hex').slice(0, 8);
const poolManifest = join(tmpdir(), `ecctl-pool-${poolHash}.txt`);

const psql = (sql, database = 'postgres') => new Promise((resolve, reject) => {
  execFile(PSQL_BIN, ['-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-A', '-t',
    '-h', HOST, '-p', PORT, '-U', USER, '-d', database, '-c', sql],
  { env: { ...process.env, PGPASSWORD: PASSWORD }, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  (error, stdout, stderr) => (error ? reject(Object.assign(error, { stderr })) : resolve(String(stdout))));
});

const listPoolDatabases = async () =>
  (await psql(`SELECT datname FROM pg_database WHERE datname LIKE '${POOL_DB_PREFIX}%'`))
    .split('\n').map((line) => line.trim()).filter((line) => line.startsWith(POOL_DB_PREFIX));

// 与 store.ts 克隆闸同款的有界并发：逐个取号，跑完再取，直到取尽。
const runLimited = async (items, limit, worker) => {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) await worker(items[cursor++]);
  }));
};

const randomName = () => `${POOL_DB_PREFIX}${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;

try {
  await psql('SELECT 1');
} catch (error) {
  console.error(`PostgreSQL 不可达（${HOST}:${PORT}）：${error.stderr ?? error.message}`);
  process.exit(2);
}

// 清场：既有池库单次使用即消耗（可能带脏数据），全部 FORCE 重建；认领标记一并清零。
const stale = await listPoolDatabases();
for (const database of stale) {
  try {
    await psql(`DROP DATABASE "${database}" WITH (FORCE)`);
  } catch (error) {
    console.error(`DROP ${database} 失败（可能仍有连接）：${error.stderr ?? error.message}`);
    process.exit(2);
  }
}
let clearedFlags = 0;
for (const entry of readdirSync(tmpdir())) {
  if (entry.startsWith(`${CLAIM_FLAG_PREFIX}${POOL_DB_PREFIX}`) && entry.endsWith('.flag')) {
    try { rmSync(join(tmpdir(), entry)); clearedFlags += 1; } catch { /* 残留标记删不掉不阻塞建池 */ }
  }
}
if (stale.length > 0 || clearedFlags > 0) console.log(`清场：DROP ${stale.length} 个旧池库，删 ${clearedFlags} 个残留认领标记`);

// 生成互不重名的候选并高并发 CREATE（42P04 同名已存在按已存在处理）。
const names = new Set();
while (names.size < COUNT) names.add(randomName());
let created = 0;
const failures = [];
await runLimited([...names], CONCURRENCY, async (database) => {
  try {
    await psql(`CREATE DATABASE "${database}"`);
    created += 1;
  } catch (error) {
    if (!String(error.stderr).includes('42P04')) failures.push({ database, message: String(error.stderr ?? error.message) });
  }
});
if (failures.length > 0) {
  for (const failure of failures) console.error(`CREATE ${failure.database} 失败：${failure.message}`);
  process.exit(1);
}

const live = await listPoolDatabases();
if (live.length !== COUNT) {
  console.error(`在场池库 ${live.length} 个 ≠ 请求 ${COUNT} 个，清单不写入`);
  process.exit(1);
}
writeFileSync(poolManifest, `${live.join('\n')}\n`);
console.log(`池就绪：${created} 个新库（并发 ${CONCURRENCY}），清单 ${poolManifest}（${COUNT} 行）`);
