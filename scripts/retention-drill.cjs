#!/usr/bin/env node
/** OPS-05 按类抽样恢复演练（合成库）：为五类对象各造一条样本 → 备份 → 恢复到新库 →
 *  按类抽样读回并逐字段比对 → 输出 JSON 结果。只操作临时目录里的合成数据，
 *  不接触任何真实项目库、凭据或报告正文。
 *
 *  用法：node scripts/retention-drill.cjs [--out evidence/ops/ops-05-retention-drill.json]
 *  退出码：0 = 五类全部抽样恢复一致；1 = 任一类不一致或演练失败。 */
const { DatabaseSync } = require('node:sqlite');
const { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');

const SOURCES = [
  {
    objectClass: 'control_record',
    table: 'audit_events',
    key: 'sequence',
    columns: ['sequence', 'actor', 'action', 'target', 'details', 'created_at'],
    row: [1, 'session:drill', 'DRILL_SYNTHETIC', 'drill-1', '{"synthetic":true}', '2026-12-12T00:00:00.000Z'],
  },
  {
    objectClass: 'session',
    table: 'work_session_bindings',
    key: 'binding_id',
    columns: ['binding_id', 'work_id', 'domain_id', 'session_id', 'created_at'],
    row: ['binding-1', 'work-drill', 'managed', 'session-drill', '2026-12-12T00:00:00.000Z'],
  },
  {
    objectClass: 'input',
    table: 'run_inputs',
    key: 'commit_id',
    columns: ['commit_id', 'run_id', 'content_digest', 'created_at'],
    row: ['commit-1', 'run-drill', 'a'.repeat(64), '2026-12-12T00:00:00.000Z'],
  },
  {
    objectClass: 'code',
    table: 'app_releases',
    key: 'app_id',
    columns: ['app_id', 'app_version', 'release_digest', 'created_at'],
    row: ['ec.drill', '1.0.0', 'b'.repeat(64), '2026-12-12T00:00:00.000Z'],
  },
  {
    objectClass: 'artifact',
    table: 'run_artifacts',
    key: 'run_id',
    columns: ['run_id', 'name', 'digest', 'created_at'],
    row: ['run-drill', 'listing.xlsx', 'c'.repeat(64), '2026-12-12T00:00:00.000Z'],
  },
];

const DDL = SOURCES.map((source) => `CREATE TABLE ${source.table}(${source.columns
  .map((column) => (column === 'sequence' ? 'sequence INTEGER PRIMARY KEY' : `${column} TEXT NOT NULL`))
  .join(',')})`).join(';\n');

/** 造合成源库并写入五类样本。 */
const buildSource = (path) => {
  const db = new DatabaseSync(path);
  db.exec(DDL);
  for (const source of SOURCES) {
    const marks = source.columns.map(() => '?').join(',');
    db.prepare(`INSERT INTO ${source.table}(${source.columns.join(',')}) VALUES(${marks})`).run(...source.row);
  }
  db.close();
};

/** 从库中按类抽样读回一条。 */
const sampleOf = (path, source) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db
      .prepare(`SELECT ${source.columns.join(',')} FROM ${source.table} WHERE ${source.key}=?`)
      .get(source.row[0]);
    return row === undefined ? null : Object.fromEntries(source.columns.map((column) => [column, row[column]]));
  } finally {
    db.close();
  }
};

const main = () => {
  const outIndex = process.argv.indexOf('--out');
  const outPath = outIndex >= 0 ? resolve(process.argv[outIndex + 1]) : null;
  const root = mkdtempSync(join(tmpdir(), 'ops05-retention-drill-'));
  const sourcePath = join(root, 'source.sqlite');
  const backupPath = join(root, 'backup.sqlite');
  const restoredPath = join(root, 'restored.sqlite');
  try {
    buildSource(sourcePath);
    copyFileSync(sourcePath, backupPath);
    copyFileSync(backupPath, restoredPath);

    const samples = SOURCES.map((source) => {
      const before = sampleOf(sourcePath, source);
      const after = sampleOf(restoredPath, source);
      return {
        objectClass: source.objectClass,
        table: source.table,
        key: String(source.row[0]),
        matched: before !== null && after !== null && JSON.stringify(before) === JSON.stringify(after),
      };
    });
    const report = {
      drill: 'retention-class-sampling',
      executedAt: new Date().toISOString(),
      environment: { host: process.platform, database: 'sqlite-synthetic', note: '合成库演练，非真实项目库' },
      samples,
      passed: samples.filter((item) => item.matched).length,
      total: samples.length,
    };
    if (outPath !== null) {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }
    console.log(JSON.stringify(report));
    if (report.passed !== report.total) return 1;
    return 0;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

process.exitCode = main();
