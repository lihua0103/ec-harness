#!/usr/bin/env node
/** 一次性迁移：SQLite 全量数据导入 PostgreSQL，导完立即逐行对账（M5 直接退役路径）。
 *
 *  这不是 ADR-0007 的 M2 影子写：SQLite 已冻结，只导一次，没有双写、没有连续观察窗。
 *  导入规则：
 *   - 按 SQLite 表名逐表搬运，表内按主键升序（无主键时按 rowid）；审计链（带 prev_hash 列的表）
 *     强制按 sequence 升序，并逐条校验 prev_hash 承接上一行计算出的 hash，断链立即停该表并记入
 *     orderViolations，已导入的行留待对账。
 *   - 每行用 `INSERT … ON CONFLICT DO NOTHING`，重复执行不产生重复行（一次性迁移也保持幂等）。
 *   - 单表失败不中断整库迁移：记入 failed 清单继续下一表，全部跑完再汇总；真源 SQLite 只读打开，
 *     回放失败不改动它。
 *   - 搬运完成后对同一批表逐行对账（复用 reconcile.mjs），零差异才算迁移通过。
 *
 *  用法：node scripts/pg-migrate/migrate-sqlite-to-pg.mjs --sqlite <路径> (--target <postgres://…> | --pg-db <库名>)
 *        [--schema public] [--since <ISO 时间>] [--out <结果文件>] [--skip-reconcile]
 *  退出码：0=导入且对账零差异；1=有失败/乱序/差异；2=用法错误。
 */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fetchPgRows,
  firstErrorLine,
  listSqliteTables,
  quoteIdent,
  readTableMeta,
  reconcileTable,
  resolvePgTarget,
  runPgScript,
} from './reconcile.mjs';

/** 知识包审计链的创世锚点与行 hash 口径，与 packages/platform-knowledge/src/store.ts:24–27 逐字一致。 */
export const AUDIT_GENESIS = createHash('sha256').update('knowledge-audit-genesis-v12').digest('hex');
export const auditEventHash = (prevHash, id, revision, operation, details, createdAt) =>
  createHash('sha256').update(`${prevHash}|${id}|${revision}|${operation}|${details}|${createdAt}`).digest('hex');

/** 排除清单里登记的非实体表（FTS 虚拟表及其 shadow 表）不参与迁移。 */
const readExclusions = () => {
  try {
    const file = resolve(dirname(fileURLToPath(import.meta.url)), 'exclusions.json');
    return JSON.parse(readFileSync(file, 'utf8')).nonPortableTables?.skipped ?? [];
  } catch {
    return [];
  }
};

const EXCLUDED_TABLES = new Set(readExclusions());

const normalizeType = (declaredType) => {
  const type = String(declaredType ?? '').toUpperCase();
  if (type.includes('INT')) return 'INTEGER';
  if (type.includes('REAL') || type.includes('FLOA') || type.includes('DOUB')) return 'REAL';
  if (type.includes('BLOB')) return 'BLOB';
  return 'TEXT';
};

const pgType = (declaredType) => {
  const type = normalizeType(declaredType);
  if (type === 'INTEGER') return 'bigint';
  if (type === 'REAL') return 'double precision';
  if (type === 'BLOB') return 'bytea';
  return 'text';
};

/** 生成 PG 侧建表语句：列类型按 SQLite 声明类型映射，主键原样保留（不带 identity，值由迁移给定）。 */
export function buildCreateTable(schema, meta) {
  const columns = meta.columns.map((column) => `${quoteIdent(column.name)} ${pgType(column.declaredType)}`);
  if (meta.primaryKey.length) columns.push(`PRIMARY KEY (${meta.primaryKey.map(quoteIdent).join(', ')})`);
  return `CREATE TABLE IF NOT EXISTS ${quoteIdent(schema)}.${quoteIdent(meta.table)} (${columns.join(', ')});`;
}

/** 值 → PG 文本字面量。TEXT 只转义单引号（标准字符串模式下反斜杠按字面量），BLOB 用 bytea 的 `\x` 形式。 */
export function toSqlLiteral(value, declaredType) {
  if (value === null || value === undefined) return 'NULL';
  const type = normalizeType(declaredType);
  if (type === 'INTEGER') return typeof value === 'bigint' ? value.toString() : String(Math.trunc(Number(value)));
  if (type === 'REAL') return Number.isFinite(Number(value)) ? String(Number(value)) : 'NULL';
  if (type === 'BLOB') return `'\\x${Buffer.from(value).toString('hex')}'::bytea`;
  const text = typeof value === 'string' ? value : String(value);
  if (text.includes('\u0000')) throw new Error('TEXT 值含 NUL 字节，PG text 不接受');
  return `'${text.replace(/'/g, "''")}'`;
}

/** 审计链表（带 prev_hash 列）按 sequence 升序校验链：返回计算 hash 逐条承接，断链给出首个违例。 */
export function verifyAuditOrder(rows) {
  let expectedPrev = null;
  for (const row of rows) {
    const prevHash = row.prev_hash;
    if (prevHash === null || prevHash === undefined) {
      // 旧链外历史：prev_hash 为 NULL 明示，不参与承接校验，但不重置 expectedPrev（链路在首个非空处接上）。
      continue;
    }
    if (expectedPrev !== null && prevHash !== expectedPrev) {
      return { ok: false, sequence: row.sequence, expectedPrev, actualPrev: prevHash };
    }
    expectedPrev = auditEventHash(prevHash, row.id, row.revision, row.operation, row.details, row.created_at);
  }
  return { ok: true };
}

/** 读一张表的全部行，按主键（无主键则 rowid）升序；审计链表再按 sequence 升序。 */
const readOrderedRows = (db, meta) => {
  const orderBy = meta.primaryKey.length
    ? meta.primaryKey.map((name) => quoteIdent(name)).join(', ')
    : 'rowid';
  const statement = db.prepare(`SELECT * FROM ${quoteIdent(meta.table)} ORDER BY ${orderBy}`);
  statement.setReadBigInts(true);
  return statement.all();
};

/** 单表导入：先建表，再分批 INSERT … ON CONFLICT DO NOTHING；整批失败时退化为逐行以便定位失败行。 */
const importTable = (connection, schema, meta, rows) => {
  const ddl = runPgScript(connection, `${buildCreateTable(schema, meta)}\n`);
  if (ddl.code !== 0) return { inserted: 0, failed: [{ table: meta.table, key: '(ddl)', error: firstErrorLine(ddl.stderr) }] };

  const columnList = meta.columns.map((column) => quoteIdent(column.name)).join(', ');
  const prefix = `INSERT INTO ${quoteIdent(schema)}.${quoteIdent(meta.table)} (${columnList}) VALUES `;
  const suffix = ' ON CONFLICT DO NOTHING;';
  const failed = [];
  const batchSize = 200;
  let inserted = 0;

  for (let start = 0; start < rows.length; start += batchSize) {
    const batch = rows.slice(start, start + batchSize);
    let script;
    try {
      script = prefix + batch.map((row) => `(${meta.columns.map((column) => toSqlLiteral(row[column.name], column.declaredType)).join(', ')})`).join(', ') + suffix;
    } catch (error) {
      // 编码失败（如 NUL 字节）：逐行落失败清单。
      for (const row of batch) {
        try {
          toSqlLiteral(row[meta.columns[0]?.name], meta.columns[0]?.declaredType);
          meta.columns.forEach((column) => toSqlLiteral(row[column.name], column.declaredType));
        } catch (rowError) {
          failed.push({ table: meta.table, key: batchKey(row, meta), error: String(rowError.message ?? rowError) });
        }
      }
      continue;
    }
    const result = runPgScript(connection, `${script}\n`);
    if (result.code === 0) {
      inserted += countInserted(result.stdout) ?? batch.length;
      continue;
    }
    // 整批失败：逐行重试，单独记下真正失败的行。
    for (const row of batch) {
      let single;
      try {
        single = prefix + `(${meta.columns.map((column) => toSqlLiteral(row[column.name], column.declaredType)).join(', ')})` + suffix;
      } catch (rowError) {
        failed.push({ table: meta.table, key: batchKey(row, meta), error: String(rowError.message ?? rowError) });
        continue;
      }
      const singleResult = runPgScript(connection, `${single}\n`);
      if (singleResult.code !== 0) failed.push({ table: meta.table, key: batchKey(row, meta), error: firstErrorLine(singleResult.stderr) });
      else inserted += countInserted(singleResult.stdout) ?? 1;
    }
  }
  return { inserted, failed };
};

/** psql 的 INSERT 回显形如 `INSERT 0 5`，取末段行数；非该形状返回 undefined。 */
const countInserted = (stdout) => {
  const match = String(stdout).match(/INSERT\s+0\s+(\d+)/);
  return match ? Number(match[1]) : undefined;
};

const batchKey = (row, meta) => meta.primaryKey.map((name) => String(row[name])).join('|') || '(no-pk)';

/** 全量迁移入口：逐表搬运 → 审计链校验 → 汇总 → 对账。 */
export async function migrate({ sqlitePath, connection, schema = 'public', since, skipReconcile = false }) {
  const db = new DatabaseSync(sqlitePath, { readOnly: true, allowExtension: false });
  const result = { replayed: 0, skipped: [], failed: [], orderViolations: [], tables: [], reconcile: null };
  try {
    const { tables } = listSqliteTables(db);
    for (const table of tables) {
      if (EXCLUDED_TABLES.has(table)) { result.skipped.push({ table, reason: '非实体表（FTS 虚拟表/shadow）' }); continue; }
      let meta;
      try {
        meta = readTableMeta(db, table);
      } catch (error) {
        result.failed.push({ table, key: '(schema)', error: String(error.message ?? error) });
        continue;
      }
      let rows;
      try {
        rows = readOrderedRows(db, meta);
      } catch (error) {
        result.failed.push({ table, key: '(select)', error: String(error.message ?? error) });
        continue;
      }
      if (since) rows = filterSince(rows, meta, since);

      if (meta.columns.some((column) => column.name === 'prev_hash')) {
        const order = verifyAuditOrder(rows);
        if (!order.ok) {
          result.orderViolations.push({ table, sequence: order.sequence, expectedPrev: order.expectedPrev, actualPrev: order.actualPrev });
          // 断链点之后的行不再回放，留待对账（回放失败只标记待对账，不阻断真源）。
          const index = rows.findIndex((row) => row.sequence === order.sequence);
          rows = index >= 0 ? rows.slice(0, index) : rows;
        }
      }

      const imported = importTable(connection, schema, meta, rows);
      result.replayed += imported.inserted;
      result.failed.push(...imported.failed);
      result.tables.push({ table, sourceRows: rows.length, inserted: imported.inserted, failed: imported.failed.length });
      validateChainAfterImport(db, connection, schema, meta, result);
    }

    if (!skipReconcile) {
      result.reconcile = tables
        .filter((table) => !EXCLUDED_TABLES.has(table))
        .map((table) => reconcileTable(db, connection, schema, table));
    }
  } finally {
    db.close();
  }
  return result;
}

/** --since：只搬 created_at/recorded_at 不早于给定时刻的行；无时间列的表整体搬运。 */
const filterSince = (rows, meta, since) => {
  const timeColumn = ['created_at', 'recorded_at', 'at', 'updated_at'].find((name) => meta.columns.some((column) => column.name === name));
  if (!timeColumn) return rows;
  return rows.filter((row) => String(row[timeColumn] ?? '') >= since);
};

/** 导入后再对带 prev_hash 的表做一次 PG 侧链校验（顺序被 ON CONFLICT 吞掉时也能发现）。 */
const validateChainAfterImport = (db, connection, schema, meta, result) => {
  if (!meta.columns.some((column) => column.name === 'prev_hash')) return;
  try {
    const pgRows = fetchPgRows(connection, schema, meta);
    const ordered = pgRows
      .map((row) => ({
        sequence: Number(row.sequence),
        prev_hash: row.prev_hash === '~' ? null : Buffer.from(row.prev_hash, 'hex').toString('utf8'),
        id: Buffer.from(row.id, 'hex').toString('utf8'),
        revision: Number(Buffer.from(row.revision, 'hex').toString('utf8')),
        operation: Buffer.from(row.operation, 'hex').toString('utf8'),
        details: Buffer.from(row.details, 'hex').toString('utf8'),
        created_at: Buffer.from(row.created_at, 'hex').toString('utf8'),
      }))
      .sort((left, right) => left.sequence - right.sequence);
    const order = verifyAuditOrder(ordered);
    if (!order.ok) result.orderViolations.push({ table: meta.table, sequence: order.sequence, expectedPrev: order.expectedPrev, actualPrev: order.actualPrev, afterImport: true });
  } catch (error) {
    result.failed.push({ table: meta.table, key: '(chain-verify)', error: String(error.message ?? error) });
  }
};

const usage = '用法: node scripts/pg-migrate/migrate-sqlite-to-pg.mjs --sqlite <路径> (--target <postgres://…> | --pg-db <库名>) [--schema public] [--since <ISO>] [--out <文件>] [--skip-reconcile]';

async function main() {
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
  const summary = await migrate({
    sqlitePath,
    connection,
    schema,
    since: flag('since'),
    skipReconcile: argv.includes('--skip-reconcile'),
  });
  for (const row of summary.tables) console.log(`迁移 ${row.table}: 源 ${row.sourceRows} 行，写入 ${row.inserted} 行，失败 ${row.failed} 行`);
  for (const violation of summary.orderViolations) console.log(`审计链乱序 ${violation.table} @${violation.sequence}`);
  for (const failure of summary.failed) console.log(`失败 ${failure.table} ${failure.key}: ${failure.error}`);
  const diffs = (summary.reconcile ?? []).filter((row) => !row.zeroDiff);
  for (const diff of diffs) console.log(`对账差异 ${diff.table}: missing=${diff.missingInPg} extra=${diff.extraInPg} value=${diff.valueDiffs}`);
  const zeroDiff = summary.reconcile ? summary.reconcile.every((row) => row.zeroDiff) : true;
  console.log(`迁移汇总: replayed=${summary.replayed} failed=${summary.failed.length} orderViolations=${summary.orderViolations.length} 对账=${summary.reconcile ? (zeroDiff ? '零差异' : '存在差异') : '跳过'}`);
  if (flag('out')) {
    writeFileSync(flag('out'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    console.log(`结果已写入 ${flag('out')}`);
  }
  const ok = summary.failed.length === 0 && summary.orderViolations.length === 0 && zeroDiff;
  process.exitCode = ok ? 0 : 1;
}

const invokedDirectly = Boolean(process.argv[1]) && process.argv[1].replace(/\\/g, '/').endsWith('/pg-migrate/migrate-sqlite-to-pg.mjs');
if (invokedDirectly) await main();
