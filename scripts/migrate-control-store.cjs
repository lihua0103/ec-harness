/**
 * 控制库收口迁移（STG-10 D3 / 架构 :586「迁移前必须先收口为单库」）。
 *
 * 背景：`.runtime/platform-live/` 下曾并存三个控制库——
 *   control.sqlite（0 字节，从未使用）
 *   workbench.sqlite（旧，32MB，含 55 works / 505 runs / 5747 审计）
 *   workbench-startup.sqlite（旧，585KB，含 12-07 单日 3 works）
 * 历史上服务实际读 workbench-startup.sqlite（旧 `start-control.ps1` 的 --store 指向它），
 * 与架构规定的规范名 control.sqlite 不符，且数据源不清。2026-12-13 起仓库内
 * `scripts/start-control.ps1` 改走规范默认（<DSH_HOME>/platform/control.sqlite），
 * 常驻进程需按停机窗口重启后才实际切到新库。
 *
 * 本脚本按用户裁定执行：**只迁移系统配置数据（应用发布与模型配置），其余业务数据全部丢弃**，
 * 目标库用当前代码 schema（v7）新建，旧库由调用方在迁移成功后删除。
 *
 * 用法：
 *   node scripts/migrate-control-store.cjs --from <旧库> --to <新库> [--dry-run]
 *
 * 退出码：0 成功；1 迁移失败；2 参数/环境错误。
 */
'use strict';

const { existsSync, mkdirSync, rmSync } = require('node:fs');
const { dirname } = require('node:path');

/** 迁移的系统配置表：应用发布清单与模型配置。业务数据（projects/works/runs/audit 等）一律不迁。 */
const CONFIG_TABLES = [
  'app_releases',
  'app_default_releases',
  'model_catalog',
  'model_preferences',
];

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
};

const from = arg('--from');
const to = arg('--to');
const dryRun = process.argv.includes('--dry-run');

if (!from || !to) {
  console.error('用法: node scripts/migrate-control-store.cjs --from <旧库> --to <新库> [--dry-run]');
  process.exit(2);
}
if (!existsSync(from)) {
  console.error(`旧库不存在: ${from}`);
  process.exit(2);
}

/** 读取旧库指定表的全部行（只读，不修改旧库）。 */
const readRows = (db, table) => {
  try {
    return db.prepare(`SELECT * FROM "${table}"`).all();
  } catch {
    return null; // 旧库没有该表
  }
};

/** 按目标表列名过滤并插入；列不存在时跳过该列，避免 schema 差异导致插入失败。 */
const insertRows = (db, table, rows) => {
  if (rows.length === 0) return 0;
  const targetCols = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name));
  const usable = Object.keys(rows[0]).filter((k) => targetCols.has(k));
  if (usable.length === 0) return 0;
  const sql = `INSERT OR REPLACE INTO "${table}"(${usable.map((c) => `"${c}"`).join(',')}) VALUES (${usable.map(() => '?').join(',')})`;
  const stmt = db.prepare(sql);
  let n = 0;
  for (const row of rows) {
    stmt.run(...usable.map((c) => row[c]));
    n += 1;
  }
  return n;
};

const main = async () => {
  // 1. 用平台代码新建目标库，自动跑 schema 阶梯到当前版本（v7）。
  const { PlatformStore } = await import('../packages/platform-control/lib/index.js');
  if (existsSync(to) && !dryRun) {
    console.error(`目标库已存在，拒绝覆盖: ${to}（请先移走）`);
    process.exit(2);
  }
  if (dryRun) {
    console.log(`[dry-run] 将从 ${from} 迁移 ${CONFIG_TABLES.join(', ')} 到 ${to}`);
    return;
  }

  mkdirSync(dirname(to), { recursive: true });
  const store = new PlatformStore(to);
  const db = store.db;

  // 2. 只读打开旧库，逐表搬配置。
  const { DatabaseSync } = require('node:sqlite');
  const src = new DatabaseSync(from, { readOnly: true });
  const report = [];
  try {
    for (const table of CONFIG_TABLES) {
      const rows = readRows(src, table);
      if (rows === null) {
        report.push(`${table}: 旧库无此表，跳过`);
        continue;
      }
      const inserted = insertRows(db, table, rows);
      report.push(`${table}: 旧库 ${rows.length} 行 → 迁入 ${inserted} 行`);
    }
  } finally {
    src.close();
  }

  // 3. 核对目标库行数并输出报告。
  console.log('=== 迁移结果 ===');
  for (const line of report) console.log('  ' + line);
  console.log('=== 目标库核对 ===');
  for (const table of CONFIG_TABLES) {
    const c = db.prepare(`SELECT COUNT(*) c FROM "${table}"`).get().c;
    console.log(`  ${table}=${c}`);
  }
  const version = db.prepare('PRAGMA user_version').get().user_version;
  console.log(`  schema user_version=${version}`);
  store.close();
};

main().catch((error) => {
  console.error('迁移失败:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
