#!/usr/bin/env node
// OPS-05 保留策略报告：连 PostgreSQL，幂等 seed 五类对象的保留策略后，打印每类的保留期限、
// 恢复路径与到期计数。只统计不删除；删除与抽样恢复按恢复路径由运维执行。
//
// 用法：
//   node scripts/retention-report.mjs --target postgres://user@host:5432/db
//   node scripts/retention-report.mjs --pg-db <库名> [--pg-host <主机>] [--pg-port <端口>] [--pg-user <用户>]
// 口令只从 PGPASSWORD 读取；psql 以 -w 运行，绝不交互式索要口令。
// 退出码：0=成功；1=执行失败；2=用法错误。

import { spawnSync } from 'node:child_process';

/** psql 可执行文件；走环境变量覆盖，默认 PostgreSQL 18（原 scripts/pg-migrate 已随 SQLite 退役删除）。 */
const PSQL_BIN = process.env.PSQL_BIN ?? 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const FIELD_SEPARATOR = '\u001f';

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};

/** 解析 --target 连接串或 --pg-db/PGDATABASE 组合；口令优先连接串，其次 PGPASSWORD。 */
function resolveTarget() {
  const target = flag('target');
  if (target) {
    const url = new URL(target);
    if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw new Error(`--target 不是 postgres 连接串: ${target}`);
    return {
      host: url.hostname || 'localhost',
      port: Number(url.port || 5432),
      user: decodeURIComponent(url.username || 'postgres'),
      // S-11：只有连接串里的口令是百分号编码；PGPASSWORD 是环境变量原文，误解码会把含 % 的口令弄坏。
      password: url.password !== '' ? decodeURIComponent(url.password) : (process.env.PGPASSWORD ?? ''),
      database: decodeURIComponent(url.pathname.replace(/^\//, '') || 'postgres'),
    };
  }
  const database = flag('pg-db') ?? process.env.PGDATABASE;
  if (!database) return undefined;
  return {
    host: flag('pg-host') ?? process.env.PGHOST ?? 'localhost',
    port: Number(flag('pg-port') ?? process.env.PGPORT ?? 5432),
    user: flag('pg-user') ?? process.env.PGUSER ?? 'postgres',
    password: process.env.PGPASSWORD ?? '',
    database,
  };
}

/** 用 tsx 的 ESM API 加载 TypeScript 源码，保证报告与模块共用同一份期限与来源表定义。 */
async function loadPolicyModule() {
  const { register } = await import('../packages/platform-control/node_modules/tsx/dist/esm/api/index.mjs')
    .catch(() => import('tsx/esm/api'));
  register();
  return import('../packages/platform-control/src/ops/retention-policy.ts');
}

const sqlText = (value) => `'${String(value).replace(/'/g, "''")}'`;

const psqlArgs = (target) => [
  '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-w',
  '-h', target.host, '-p', String(target.port), '-U', target.user, '-d', target.database,
  '-F', FIELD_SEPARATOR, '-f', '-',
];

async function main() {
  const target = resolveTarget();
  if (!target) {
    console.error('缺少 --target 或 --pg-db/PGDATABASE');
    return 2;
  }
  const policy = await loadPolicyModule();
  const now = new Date().toISOString();
  const nowMs = Date.parse(now);
  const order = policy.RETENTION_OBJECT_CLASSES.map((objectClass, index) => `WHEN '${objectClass}' THEN ${index + 1}`).join(' ');
  const inserts = policy.RETENTION_OBJECT_CLASSES.map((objectClass) => {
    const defaults = policy.RETENTION_DEFAULTS[objectClass];
    const legalBasis = defaults.legalBasis === null ? 'NULL' : sqlText(defaults.legalBasis);
    return `INSERT INTO retention_policies(object_class,retention_days,restore_path,legal_basis,updated_at)
      VALUES(${sqlText(objectClass)},${defaults.retentionDays},${sqlText(defaults.restorePath)},${legalBasis},${sqlText(now)})
      ON CONFLICT(object_class) DO UPDATE SET retention_days=excluded.retention_days,
        restore_path=excluded.restore_path, legal_basis=excluded.legal_basis, updated_at=excluded.updated_at;`;
  }).join('\n');
  const counts = policy.RETENTION_OBJECT_CLASSES.map((objectClass) => {
    const defaults = policy.RETENTION_DEFAULTS[objectClass];
    const source = policy.RETENTION_SOURCES[objectClass];
    const cutoff = new Date(nowMs - defaults.retentionDays * 86_400_000).toISOString();
    return `SELECT ${sqlText(objectClass)} AS object_class, COUNT(*) AS expired_count
      FROM ${source.table} WHERE ${source.timestampColumn} < ${sqlText(cutoff)};`;
  }).join('\n');
  const script = `${policy.RETENTION_SCHEMA_DDL}
${inserts}
SELECT object_class, retention_days, restore_path FROM retention_policies
  ORDER BY CASE object_class ${order} END;
${counts}`;

  const result = spawnSync(PSQL_BIN, psqlArgs(target), {
    input: script,
    encoding: 'utf8',
    env: { ...process.env, PGPASSWORD: target.password, PGOPTIONS: '-c lc_messages=C', PGCLIENTENCODING: 'UTF8' },
    timeout: 120_000,
    windowsHide: true,
  });
  if (result.error) {
    console.error(result.error.message);
    return 1;
  }
  if (result.status !== 0) {
    console.error(result.stderr.trim());
    return 1;
  }

  const lines = result.stdout.split('\n').filter((line) => line.length > 0);
  const policyRows = lines.slice(0, policy.RETENTION_OBJECT_CLASSES.length).map((line) => line.split(FIELD_SEPARATOR));
  const countRows = lines.slice(policy.RETENTION_OBJECT_CLASSES.length).map((line) => line.split(FIELD_SEPARATOR));
  if (policyRows.length !== policy.RETENTION_OBJECT_CLASSES.length || countRows.length !== policy.RETENTION_OBJECT_CLASSES.length) {
    console.error(`psql 输出行数不符：策略 ${policyRows.length}、计数 ${countRows.length}`);
    return 1;
  }
  let mismatches = 0;
  countRows.forEach(([objectClass, expiredCount], index) => {
    const [rowClass, retentionDays, restorePath] = policyRows[index];
    if (objectClass !== rowClass) {
      console.error(`类别顺序不一致：${rowClass} vs ${objectClass}`);
      mismatches += 1;
      return;
    }
    console.log(`${rowClass}\tretention_days=${retentionDays}\texpired=${expiredCount}\t${restorePath}`);
  });
  // S-10：类别顺序不一致说明 psql 输出不可信，按失败退出，不能继续 return 0。
  return mismatches > 0 ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
