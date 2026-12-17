/** Control-plane schema ladder engine (architecture §6.1): replaying per-version steps from an
 *  empty store to the current version, one transaction per step with rollback on failure.
 *  No DDL lives here; steps come from src/schema-tables.ts and src/writer-lease-schema.ts. */
import type { PgConnection } from './pg/pg-connection.js';
import { createHash } from 'node:crypto';

/** 阶梯的一级：version 是该步执行完之后的 user_version，apply 在该级事务内执行。 */
export interface SchemaStep {
  version: number;            // 该步执行完之后的 user_version
  name: string;
  convergent: boolean;        // true：只要当前版本小于 version+1 就执行（用于收敛旧库）；false：只在当前版本小于 version 时执行
  apply: (db: PgConnection) => void;
}
/** applySchemaLadder 的返回：applied 是实际执行的级别，version 是最终 user_version。 */
export interface SchemaLadderResult { applied: number[]; version: number }

/** 某一级执行失败；抛出前该级事务已回滚。version 是失败的级别，cause 是原始错误。 */
export class SchemaStepFailure extends Error {
  constructor(
    readonly version: number,
    readonly stepName: string,
    override readonly cause: unknown,
  ) {
    super(`SCHEMA_STEP_FAILED version=${version} name=${stepName}`);
  }
}

/** 读取行结果时形状不符：code 形如 row_shape / row_not_number / row_not_text，detail 带列名。 */
class SchemaLadderRowError extends Error {
  constructor(
    readonly code: string,
    detail: string,
  ) {
    super(`SCHEMA_LADDER_ROW_INVALID code=${code} column=${detail}`);
  }
}

/** 运行时形状校验：row 是带 key 列的对象（同步查询的行结果）时为真。 */
function isRowWith(row: unknown, key: string): row is Record<string, unknown> {
  return typeof row === 'object' && row !== null && key in row;
}

/** 从一行查询结果里读指定列的数值；行不是对象、缺列或值不是 number 时抛 SchemaLadderRowError。 */
function readRowNumber(row: unknown, key: string): number {
  if (!isRowWith(row, key)) throw new SchemaLadderRowError('row_shape', key);
  const value: unknown = row[key];
  if (typeof value !== 'number') throw new SchemaLadderRowError('row_not_number', key);
  return value;
}

/** 从多行查询结果里读指定列的文本，顺序与入参行序一致；任一行不是对象、缺列或值不是
 *  string 时抛 SchemaLadderRowError。 */
function readRowText(rows: readonly unknown[], key: string): string[] {
  return rows.map((row) => {
    if (!isRowWith(row, key)) throw new SchemaLadderRowError('row_shape', key);
    const value: unknown = row[key];
    if (typeof value !== 'string') throw new SchemaLadderRowError('row_not_text', key);
    return value;
  });
}

/** 同 readRowText，但允许该列为 NULL（如 PRAGMA table_info 的 dflt_value）；其余非文本抛
 *  SchemaLadderRowError。 */
function readRowTextOrNull(rows: readonly unknown[], key: string): Array<string | null> {
  return rows.map((row) => {
    if (!isRowWith(row, key)) throw new SchemaLadderRowError('row_shape', key);
    const value: unknown = row[key];
    if (value === null) return null;
    if (typeof value !== 'string') throw new SchemaLadderRowError('row_not_text', key);
    return value;
  });
}

/** 读 user_version。空库返回 0；不做任何写入。 */
export function readSchemaVersion(db: PgConnection): number {
  return readRowNumber(db.prepare('PRAGMA user_version').get(), 'user_version');
}

/** 该级在当前版本下是否要执行：收敛步（convergent）在 current < version + 1 时执行（用于收敛旧库），
 *  普通步在 current < version 时执行；且该级不得越过 target。纯函数，供阶梯执行与迁移计划共用。 */
export function stepApplies(step: SchemaStep, currentVersion: number, targetVersion: number): boolean {
  if (step.version > targetVersion) return false;
  return step.convergent ? currentVersion < step.version + 1 : currentVersion < step.version;
}

/** 按名排序的持久表名列表；sqlite_ 系统表除外。只读。 */
function listSchemaTables(db: PgConnection): string[] {
  return readRowText(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all(),
    'name',
  ).sort();
}

/** 一张表按列名排序的列声明（name/type/notnull/dflt_value/pk）；与列的物理顺序无关。只读。 */
function readTableColumns(db: PgConnection, table: string): Array<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }> {
  const rows: readonly unknown[] = db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all();
  const names = readRowText(rows, 'name');
  const types = readRowText(rows, 'type');
  const defaults = readRowTextOrNull(rows, 'dflt_value');
  return rows
    .map((row, index) => ({
      name: names[index],
      type: types[index],
      notnull: readRowNumber(row, 'notnull'),
      dflt_value: defaults[index],
      pk: readRowNumber(row, 'pk'),
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** 显式创建（origin='c'）的索引定义，按名排序，sql 压成单空白。只读。 */
function readIndexDefinitions(db: PgConnection): Array<{ name: string; tbl_name: string; sql: string | null }> {
  const rows: readonly unknown[] = db
    .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
    .all();
  const names = readRowText(rows, 'name');
  const tableNames = readRowText(rows, 'tbl_name');
  const definitions = readRowText(rows, 'sql');
  return definitions
    .map((sql, index) => ({ name: names[index], tbl_name: tableNames[index], sql: sql.replace(/\s+/g, ' ') }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** 逻辑 schema 的 sha256 指纹：表/列/索引的名字与声明，与列序和空白无关，
 *  所以「空库一次建到最新」与「旧库升级到最新」同指纹。只读。 */
export function computeSchemaFingerprint(db: PgConnection): string {
  const shape = {
    tables: listSchemaTables(db).map((table) => ({ name: table, columns: readTableColumns(db, table) })),
    indexes: readIndexDefinitions(db),
  };
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex');
}

/** 按阶梯逐级执行到 target（默认最新）。每级一个事务：apply → 固定 application_id/user_version → COMMIT；
 *  任一失败回滚该级并抛 SchemaStepFailure。当前版本大于最新版本时抛 PLATFORM_STORE_IDENTITY_MISMATCH，
 *  target 超过最新时抛 SCHEMA_TARGET_UNKNOWN。副作用：按级提交的 schema 变更与版本号。 */
export function applySchemaLadder(
  db: PgConnection,
  steps: SchemaStep[],
  options: { applicationId: number; targetVersion?: number },
): SchemaLadderResult {
  const latest = steps.reduce((max, step) => Math.max(max, step.version), 0);
  const target = options.targetVersion ?? latest;
  if (target > latest) throw new Error('SCHEMA_TARGET_UNKNOWN');
  let current = readSchemaVersion(db);
  // A store newer than this build can never be migrated downwards.
  if (current > latest) throw new Error('PLATFORM_STORE_IDENTITY_MISMATCH');
  const applied: number[] = [];
  for (const step of steps) {
    if (!stepApplies(step, current, target)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      step.apply(db);
      db.exec(`PRAGMA application_id=${options.applicationId};`);
      db.exec(`PRAGMA user_version=${step.version};`);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* the transaction was already unwound: nothing to undo */ }
      throw new SchemaStepFailure(step.version, step.name, error);
    }
    applied.push(step.version);
    current = readSchemaVersion(db);
  }
  return { applied, version: current };
}
