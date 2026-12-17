// 测试残留库清扫：门禁跑完后清掉本轮产生的测试数据库（2026-12-15 用户裁定：测试后应自行清理）。
//   预览：node scripts/cleanup-test-databases.mjs           （默认 DRY-RUN，只列不删）
//   执行：node scripts/cleanup-test-databases.mjs --yes     （逐库 DROP DATABASE ... WITH (FORCE)）
//   指定实例：--url <连接串>（优先级高于环境变量与缺省值）
// 连接串取第一个非空：--url 参数 > EC_CLINICAL_PG_URL > 本机测试实例的 postgres 管理库。
// 连接串与库名只在控制台输出（连接串脱敏），不写入任何文件。
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { Client } = createRequire(join(REPO, 'packages', 'platform-control', 'package.json'))('pg');

const DEFAULT_ADMIN_URL = 'postgresql://postgres:123456@localhost:5432/postgres';

// 契约（保护白名单，一律不动）：
//  - postgres/template0/template1：PG 系统库。
//  - dsh_control/dsh_knowledge/sysmain-dev/expert_survey：平台与业务真实库，非测试产物
//    （证据：evidence/ops/pg-backup-20261212/manifest.json、docs/adr/ADR-0007-POSTGRESQL-STORAGE.md）。
//  - ecctltest_template 及其带后缀变体：storage contract 模板库，跨轮复用。
//  - ecctl_tmpl/ecknw_tmpl/knwdvptmpl：演练建库模板（按模板 CREATE DATABASE，删了就得重灌 schema）。
//  - gr_：归属不明，一律不动（沿用 scripts/cleanup-pg-test-dbs.mjs 的既有约定）。
// 其余全部用户库都按测试残留处理（ecpknw_/ecctlx_/ecpgctl_/ecctltest 克隆/knw 系列等）。
const PROTECTED_EXACT = new Set(['postgres', 'template0', 'template1', 'dsh_control', 'dsh_knowledge', 'sysmain-dev', 'expert_survey']);
const PROTECTED_PREFIXES = ['ecctltest_template', 'ecctl_tmpl', 'ecknw_tmpl', 'knwdvptmpl', 'gr_'];

const isProtected = (db) => PROTECTED_EXACT.has(db) || PROTECTED_PREFIXES.some((prefix) => db.startsWith(prefix));
const quoteIdent = (name) => `"${name.replace(/"/g, '""')}"`;
const maskUrl = (url) => url.replace(/:\/\/[^@]*@/, '://***@');

// --url 参数优先于环境变量，两者都缺省用本机测试实例。
function resolveAdminUrl(argv, env) {
  const flag = argv.indexOf('--url');
  if (flag >= 0) {
    const value = argv[flag + 1];
    if (!value) throw new Error('--url 需要一个连接串参数');
    return value;
  }
  return env.EC_CLINICAL_PG_URL ?? DEFAULT_ADMIN_URL;
}

async function main() {
  const adminUrl = resolveAdminUrl(process.argv, process.env);
  const execute = process.argv.includes('--yes');
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    const { rows } = await client.query('SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname');
    const all = rows.map((row) => row.datname);
    const candidates = all.filter((db) => !isProtected(db));
    const kept = all.filter(isProtected);
    console.log(`连接：${maskUrl(adminUrl)}`);
    console.log(`将删（保护白名单之外的全部用户库）：${candidates.length} 个库`);
    for (const db of candidates) console.log(`  - ${db}`);
    console.log(`保留（受保护白名单）：${kept.length} 个库`);
    for (const db of kept) console.log(`  = ${db}`);
    if (!execute) {
      console.log(`\nDRY-RUN：候选 ${candidates.length} 个，未删任何库。确认无误后加 --yes 执行。`);
      console.log(`cleaned=0 failed=0 kept(protected)=${kept.length}`);
      return;
    }
    let cleaned = 0;
    const failures = [];
    for (const db of candidates) {
      try {
        await client.query(`DROP DATABASE IF EXISTS ${quoteIdent(db)} WITH (FORCE)`);
        cleaned += 1;
        console.log(`DROP ${db} ✓`);
      } catch (error) {
        failures.push({ db, error: error?.message ?? String(error) });
        console.error(`DROP ${db} 失败，继续下一库：${error?.message ?? error}`);
      }
    }
    console.log(`\ncleaned=${cleaned} failed=${failures.length} kept(protected)=${kept.length}`);
    if (failures.length) {
      console.error('失败清单：');
      for (const { db, error } of failures) console.error(`  - ${db}: ${error}`);
      process.exitCode = 1;
    }
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(`清扫失败：${error?.message ?? error}`);
  process.exitCode = 1;
});
