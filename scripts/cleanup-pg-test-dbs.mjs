// PG 测试库清理（本机恢复后一键执行）。PG 仍在恢复期——本脚本只写未跑，跑前先看 DRY-RUN 输出。
//   预览：node scripts/cleanup-pg-test-dbs.mjs           （默认 DRY-RUN，只列不删）
//   执行：node scripts/cleanup-pg-test-dbs.mjs --yes     （逐库 DROP DATABASE ... WITH (FORCE)）
//   清单模式：node scripts/cleanup-pg-test-dbs.mjs --manifest <path> [--manifest <path2> ...] [--yes]
//     （按清单文件逐行库名 DROP，同样只接受白名单前缀；处理完删除清单文件，不扫全库清单）
// 连接串取 EC_CLINICAL_PG_URL，缺省指向本机测试实例的 postgres 管理库。
import { createRequire } from 'node:module';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
createRequire(join(REPO, 'packages', 'platform-control', 'package.json'))('tsx/esm/api').register();
const { PgConnection } = await import(
  pathToFileURL(join(REPO, 'packages', 'platform-control', 'src', 'pg', 'pg-connection.ts')).href,
);

// 契约（删除白名单）：只删这四个前缀的一次性测试库——演练/自测脚本建完即弃，残留靠本脚本回收。
// 按字面前缀匹配（startsWith），不经 SQL LIKE：bk_ 里的下划线是名字的一部分，不是通配符。
const DROP_PREFIXES = ['ecctl', 'ecpknw', 'ecknw', 'bk_'];
// 契约（保留排除）：优先于白名单。postgres/template0/template1 是系统库；ecctl_tmpl/ecknw_tmpl
// 是建库模板（演练按模板 CREATE DATABASE，删了下次演练就得重灌 schema）；gr_% 归属不明，一律不动。
const KEEP_EXACT = new Set(['postgres', 'template0', 'template1']);
const KEEP_PREFIXES = ['ecctl_tmpl', 'ecknw_tmpl', 'gr_'];

const DEFAULT_PG_URL = 'postgresql://postgres:123456@localhost:5432/postgres';
const adminUrl = process.env.EC_CLINICAL_PG_URL ?? DEFAULT_PG_URL;

const formatBytes = (bytes) => {
  if (!Number.isFinite(bytes)) return '?';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(value >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
};

const quoteIdent = (name) => `"${name.replace(/"/g, '""')}"`;

// 契约：全库只读清单（库名 + 体积）。分类都在 JS 侧做，SQL 不做前缀过滤，白名单只此一处。
function listAllDatabases() {
  const conn = new PgConnection(adminUrl);
  try {
    return conn.prepare('SELECT datname, pg_database_size(datname) AS size FROM pg_database ORDER BY datname')
      .all().map((row) => ({ db: row.datname, size: Number(row.size) }));
  } finally {
    conn.close();
  }
}

function dropDatabase(db) {
  const conn = new PgConnection(adminUrl);
  try {
    conn.exec(`DROP DATABASE IF EXISTS ${quoteIdent(db)} WITH (FORCE)`);
  } finally {
    conn.close();
  }
}

// --manifest <path>（可重复）：只按清单库名处理，不连库扫 pg_database。
function manifestPaths(argv) {
  const paths = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--manifest') {
      const value = argv[i + 1];
      if (!value) throw new Error('--manifest 需要一个清单文件路径参数');
      paths.push(value);
      i += 1;
    }
  }
  return paths;
}

// 清单模式：逐行读库名 → 白名单过滤 → 逐个 DROP → 处理完删清单文件。不带 --manifest 不进本分支。
function runManifestMode(paths, execute) {
  const names = new Set();
  for (const path of paths) {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const db = line.trim();
      if (db) names.add(db);
    }
  }
  const accepted = [];
  const rejected = [];
  for (const db of names) {
    const keep = KEEP_EXACT.has(db) || KEEP_PREFIXES.some((prefix) => db.startsWith(prefix));
    const allowed = !keep && DROP_PREFIXES.some((prefix) => db.startsWith(prefix));
    (allowed ? accepted : rejected).push(db);
  }
  console.log(`清单模式：${paths.length} 份清单，去重后 ${names.size} 个库名`);
  for (const db of rejected.sort()) console.log(`  ? 跳过（不在删除白名单或属保留排除）：${db}`);
  if (!execute) {
    for (const db of accepted.sort()) console.log(`  - ${db}`);
    console.log(`\nDRY-RUN：未删任何库（清单内 ${accepted.length} 个在白名单）。确认无误后加 --yes 执行。`);
    return;
  }
  let dropped = 0;
  const failures = [];
  for (const db of accepted.sort()) {
    try {
      dropDatabase(db);
      dropped += 1;
      console.log(`DROP ${db} ✓`);
    } catch (error) {
      failures.push({ db, error: error?.message ?? String(error) });
      console.error(`DROP ${db} 失败，继续下一库：${error?.message ?? error}`);
    }
  }
  // 处理完删清单：失败库名已在上面的输出里，由人工按汇总复查。
  for (const path of paths) rmSync(path, { force: true });
  console.log(`\n汇总：成功 ${dropped}，失败 ${failures.length}，跳过 ${rejected.length}`);
  if (failures.length) {
    console.error('失败清单：');
    for (const { db, error } of failures) console.error(`  - ${db}: ${error}`);
    process.exitCode = 1;
  }
}

function main() {
  const manifests = manifestPaths(process.argv);
  if (manifests.length) {
    runManifestMode(manifests, process.argv.includes('--yes'));
    return;
  }
  const execute = process.argv.includes('--yes');
  const all = listAllDatabases();
  const droppable = [];
  const keptTemplates = [];
  const unmatched = [];
  for (const { db, size } of all) {
    if (KEEP_EXACT.has(db) || KEEP_PREFIXES.some((prefix) => db.startsWith(prefix))) keptTemplates.push({ db, size });
    else if (DROP_PREFIXES.some((prefix) => db.startsWith(prefix))) droppable.push({ db, size });
    else unmatched.push({ db, size });
  }

  console.log(`连接：${adminUrl.replace(/:\/\/[^@]*@/, '://***@')}`);
  console.log(`\n将删（白名单前缀 ${DROP_PREFIXES.join('、')}）：${droppable.length} 个库`);
  let total = 0;
  for (const { db, size } of droppable) {
    total += size;
    console.log(`  - ${db}  (${formatBytes(size)})`);
  }
  console.log(`合计体积：${formatBytes(total)}`);

  console.log(`\n保留的模板/系统库：${keptTemplates.length} 个（只列不删）`);
  for (const { db, size } of keptTemplates) console.log(`  = ${db}  (${formatBytes(size)})`);
  console.log(`\n未匹配任何前缀的库（归属不明，只列不删）：${unmatched.length} 个`);
  for (const { db, size } of unmatched) console.log(`  ? ${db}  (${formatBytes(size)})`);

  if (!execute) {
    console.log('\nDRY-RUN：未删任何库。确认无误后加 --yes 执行。');
    return;
  }

  let dropped = 0;
  const failures = [];
  for (const { db } of droppable) {
    try {
      dropDatabase(db);
      dropped += 1;
      console.log(`DROP ${db} ✓`);
    } catch (error) {
      failures.push({ db, error: error?.message ?? String(error) });
      console.error(`DROP ${db} 失败，继续下一库：${error?.message ?? error}`);
    }
  }
  console.log(`\n汇总：成功 ${dropped}，失败 ${failures.length}，跳过（保留/不匹配）${keptTemplates.length + unmatched.length}`);
  if (failures.length) {
    console.error('失败清单：');
    for (const { db, error } of failures) console.error(`  - ${db}: ${error}`);
    process.exitCode = 1;
  }
}

main();
