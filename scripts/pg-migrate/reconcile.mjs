#!/usr/bin/env node
/** 迁移后逐行对账（M5 直接退役路径的一次性迁移验收核心）。
 *
 *  一次性迁移不再有「连续 14 天零差异观察窗」：SQLite 冻结后导一次 PG，导完立即逐表逐行比对，
 *  零差异即通过，有差异则列出清单并以退出码 1 失败。不再有双写漂移，故不排除任何表。
 *
 *  本模块同时提供迁移脚本复用的 PG 访问层（psql 子进程 + 连接解析 + 标识符引用）：
 *  仓库没有 pg 客户端依赖，统一用 PostgreSQL 18 自带的 psql.exe，脚本从 stdin 喂入。
 *
 *  用法：node scripts/pg-migrate/reconcile.mjs --sqlite <sqlite路径> --target <postgres://…>
 *        或 node scripts/pg-migrate/reconcile.mjs --sqlite <路径> --pg-db <库名> [--schema public]
 *        [--out <结果文件>]
 *  退出码：0=全表零差异；1=存在差异或执行失败；2=用法错误。
 */
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';

/** psql 可执行文件；与 scripts/pg-adapter 一样走环境变量覆盖，默认 PostgreSQL 18。 */
export const PSQL_BIN = process.env.PSQL_BIN ?? 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
/** PG 侧 NULL 哨兵：所有非空值都编码成十六进制（只含 0-9a-f），`~` 不可能与真实值相撞。 */
export const NULL_MARK = '~';
const FIELD_SEPARATOR = '\u001f';

/** 解析 --target postgres://user:pass@host:port/db 或 --pg-db 组合；口令优先取连接串，其次 PGPASSWORD。 */
export function resolvePgTarget(argv = process.argv.slice(2), env = process.env) {
  const flag = (name) => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const target = flag('target');
  if (target) {
    const url = new URL(target);
    if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw new Error(`--target 不是 postgres 连接串: ${target}`);
    return {
      host: url.hostname || 'localhost',
      port: Number(url.port || 5432),
      user: decodeURIComponent(url.username || 'postgres'),
      password: decodeURIComponent(url.password || env.PGPASSWORD || ''),
      database: decodeURIComponent(url.pathname.replace(/^\//, '') || 'postgres'),
    };
  }
  const database = flag('pg-db') ?? env.PGDATABASE;
  if (!database) return undefined;
  return {
    host: flag('pg-host') ?? env.PGHOST ?? 'localhost',
    port: Number(flag('pg-port') ?? env.PGPORT ?? 5432),
    user: flag('pg-user') ?? env.PGUSER ?? 'postgres',
    password: flag('pg-pass') ?? env.PGPASSWORD ?? '',
    database,
  };
}

/** 引用一个 PG 标识符（表名/列名/库名）；内部双引号按标准转义。 */
export const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** 跑一段 psql 脚本（stdin 喂入），返回退出码与输出；不抛错，调用方自行判定。 */
export function runPgScript(connection, script, timeoutMs = 600000) {
  const args = [
    '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1',
    '-h', connection.host, '-p', String(connection.port), '-U', connection.user,
    '-d', connection.database, '-F', FIELD_SEPARATOR, '-f', '-',
  ];
  const result = spawnSync(PSQL_BIN, args, {
    input: script,
    encoding: 'utf8',
    env: { ...process.env, PGOPTIONS: '-c lc_messages=C', PGPASSWORD: connection.password ?? '' },
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** 取 psql 输出里的一行数据单元（用于 count 之类的小查询）；失败返回 undefined。 */
export function queryPgRows(connection, sql) {
  const result = runPgScript(connection, `${sql}\n`);
  if (result.code !== 0) throw new Error(firstErrorLine(result.stderr));
  const text = result.stdout.replace(/\r\n/g, '\n').trimEnd();
  if (text.length === 0) return [];
  return text.split('\n').map((line) => line.split(FIELD_SEPARATOR));
}

/** 取 stderr 首条 ERROR 行，作为失败清单里的短消息。 */
export const firstErrorLine = (stderr) => {
  const line = String(stderr ?? '').replace(/\r\n/g, '\n').split('\n').find((item) => /ERROR|FATAL|错误|致命/.test(item));
  return (line ?? String(stderr ?? '').split('\n')[0] ?? '').trim();
};

const normalizeType = (declaredType) => {
  const type = String(declaredType ?? '').toUpperCase();
  if (type.includes('INT')) return 'INTEGER';
  if (type.includes('REAL') || type.includes('FLOA') || type.includes('DOUB')) return 'REAL';
  if (type.includes('BLOB')) return 'BLOB';
  return 'TEXT';
};

/** SQLite 值 → 对账规范形态：TEXT 原样文本（与 PG 侧解码后的文本直接比较）、INTEGER 十进制文本、
 *  REAL 数值规范化、BLOB 原始字节十六进制（与 PG 侧 `encode(col,'hex')` 同形）。 */
export function sqliteValueToCanonical(value, declaredType) {
  if (value === null || value === undefined) return NULL_MARK;
  const type = normalizeType(declaredType);
  if (type === 'INTEGER') return typeof value === 'bigint' ? value.toString() : String(Math.trunc(Number(value)));
  if (type === 'REAL') return String(Number(value));
  if (type === 'BLOB') return Buffer.from(value).toString('hex');
  return typeof value === 'string' ? value : String(value);
}

/** PG 侧单元是「列值编码后的十六进制」或 NULL 哨兵；TEXT/数值列按 utf8 文本编码，BLOB 列按原始字节编码，
 *  与 sqliteValueToCanonical 同一规范形态。 */
export function pgCellToCanonical(cell, declaredType) {
  if (cell === NULL_MARK) return NULL_MARK;
  const type = normalizeType(declaredType);
  if (type === 'BLOB') return cell;
  const text = Buffer.from(cell, 'hex').toString('utf8');
  if (type === 'REAL') return String(Number(text));
  return text;
}

/** 读 SQLite 表结构：列名、声明类型、主键顺序。 */
export function readTableMeta(db, table) {
  const columns = db
    .prepare(`PRAGMA table_info(${quoteSection(table)})`)
    .all()
    .map((row) => ({ name: String(row.name), declaredType: String(row.type ?? ''), pk: Number(row.pk ?? 0) }));
  const primaryKey = columns.filter((column) => column.pk > 0).sort((left, right) => left.pk - right.pk).map((column) => column.name);
  return { table, columns, primaryKey };
}

const quoteSection = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** 列出 SQLite 主库里的真实表（排除 FTS 虚拟表与其 shadow 表、sqlite_* 内部表）。 */
export function listSqliteTables(db) {
  const rows = db.prepare('PRAGMA table_list').all();
  const tables = [];
  const skipped = [];
  for (const row of rows) {
    if (row.schema !== 'main') continue;
    if (row.type === 'table' && !String(row.name).startsWith('sqlite_')) tables.push(String(row.name));
    else if (row.type === 'virtual' || row.type === 'shadow') skipped.push({ table: String(row.name), kind: String(row.type) });
  }
  return { tables: tables.sort(), skipped };
}

/** 逐行比对一张表；rows 列表按主键比较，缺行/多行/值不同都计入差异。 */
export function compareTable({ table, columns, primaryKey, sqliteRows, pgRows }) {
  const keyOf = (row, toCanonical) => primaryKey.map((name) => {
    const column = columns.find((item) => item.name === name);
    const value = Array.isArray(row) ? undefined : row[name];
    return toCanonical(value, column.declaredType);
  }).join(FIELD_SEPARATOR);

  const sqliteMap = new Map();
  for (const row of sqliteRows) sqliteMap.set(keyOf(row, sqliteValueToCanonical), row);
  const pgMap = new Map();
  for (const row of pgRows) pgMap.set(keyOf(row, (value, type) => pgCellToCanonical(value, type)), row);

  const missingInPg = [];
  const extraInPg = [];
  const valueDiffs = [];
  for (const [key, row] of sqliteMap) {
    if (!pgMap.has(key)) { missingInPg.push(key); continue; }
    const pgRow = pgMap.get(key);
    for (const column of columns) {
      const left = sqliteValueToCanonical(row[column.name], column.declaredType);
      const right = pgCellToCanonical(pgRow[column.name], column.declaredType);
      if (left !== right) valueDiffs.push({ key, column: column.name, sqlite: left, pg: right });
    }
  }
  for (const key of pgMap.keys()) if (!sqliteMap.has(key)) extraInPg.push(key);
  const zeroDiff = missingInPg.length === 0 && extraInPg.length === 0 && valueDiffs.length === 0;
  return {
    table,
    sqliteRows: sqliteRows.length,
    pgRows: pgRows.length,
    missingInPg: missingInPg.length,
    extraInPg: extraInPg.length,
    valueDiffs: valueDiffs.length,
    zeroDiff,
    samples: {
      missingInPg: missingInPg.slice(0, 10),
      extraInPg: extraInPg.slice(0, 10),
      valueDiffs: valueDiffs.slice(0, 10),
    },
  };
}

/** 从 PG 读一张表的全部行，列值统一编码成十六进制（NULL → 哨兵），避免分隔符与类型歧义。
 *  BLOB 列按原始字节 `encode(col,'hex')`，其余列按 `col::text` 的 utf8 字节编码，与 SQLite 侧口径一致。 */
export function fetchPgRows(connection, schema, meta) {
  const expressions = meta.columns
    .map((column) => (normalizeType(column.declaredType) === 'BLOB'
      ? `COALESCE(encode(${quoteIdent(column.name)},'hex'),'${NULL_MARK}')`
      : `COALESCE(encode(convert_to((${quoteIdent(column.name)})::text,'UTF8'),'hex'),'${NULL_MARK}')`))
    .join(', ');
  const order = meta.primaryKey.length ? ` ORDER BY ${meta.primaryKey.map(quoteIdent).join(', ')}` : '';
  const sql = `SELECT ${expressions} FROM ${quoteIdent(schema)}.${quoteIdent(meta.table)}${order};`;
  const rows = queryPgRows(connection, sql);
  return rows.map((cells) => Object.fromEntries(meta.columns.map((column, index) => [column.name, cells[index] ?? NULL_MARK])));
}

/** 对一张表做逐行对账（读两侧 → compareTable）。 */
export function reconcileTable(db, connection, schema, table) {
  const meta = readTableMeta(db, table);
  const statement = db.prepare(`SELECT * FROM ${quoteSection(table)}`);
  statement.setReadBigInts(true);
  const sqliteRows = statement.all();
  const pgRows = fetchPgRows(connection, schema, meta);
  return compareTable({ table, columns: meta.columns, primaryKey: meta.primaryKey, sqliteRows, pgRows });
}

/** 对 SQLite 文件里所有真实表做逐行对账；返回汇总（zeroDiff 全表成立才算通过）。 */
export function reconcileAll({ sqlitePath, connection, schema = 'public' }) {
  const db = new DatabaseSync(sqlitePath, { readOnly: true, allowExtension: false });
  try {
    const { tables, skipped } = listSqliteTables(db);
    const results = tables.map((table) => reconcileTable(db, connection, schema, table));
    return {
      schema,
      tables: results,
      skippedTables: skipped,
      zeroDiff: results.every((row) => row.zeroDiff),
    };
  } finally {
    db.close();
  }
}

const usage = '用法: node scripts/pg-migrate/reconcile.mjs --sqlite <sqlite路径> (--target <postgres://…> | --pg-db <库名>) [--schema public] [--out <文件>]';

function main() {
  const argv = process.argv.slice(2);
  const flag = (name) => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const sqlitePath = flag('sqlite');
  const connection = resolvePgTarget(argv);
  if (!sqlitePath || !connection) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const schema = flag('schema') ?? 'public';
  const summary = reconcileAll({ sqlitePath, connection, schema });
  for (const row of summary.tables) {
    const verdict = row.zeroDiff ? 'ZERO_DIFF' : `DIFF(missing=${row.missingInPg},extra=${row.extraInPg},value=${row.valueDiffs})`;
    console.log(`对账 ${row.table}: sqlite=${row.sqliteRows} pg=${row.pgRows} → ${verdict}`);
  }
  for (const skipped of summary.skippedTables) console.log(`跳过非实体表 ${skipped.table}（${skipped.kind}）`);
  console.log(`对账汇总: ${summary.zeroDiff ? '零差异' : '存在差异'}（${summary.tables.length} 张表）`);
  if (flag('out')) {
    writeFileSync(flag('out'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    console.log(`结果已写入 ${flag('out')}`);
  }
  process.exitCode = summary.zeroDiff ? 0 : 1;
}

const invokedDirectly = Boolean(process.argv[1]) && process.argv[1].replace(/\\/g, '/').endsWith('/pg-migrate/reconcile.mjs');
if (invokedDirectly) main();
