/** 迁移前后的库快照、前后比较与迁移报告组装（STG-01）。只读打开，不做任何写入。 */
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { computeSchemaFingerprint } from './schema-ladder.js';

export interface TableCount { table: string; rows: number }

export interface StoreSnapshot {
  exists: boolean;
  version?: number;
  applicationId?: number;
  /** 按表名排序的各表行数（不含 sqlite_ 系统表）。 */
  tables?: TableCount[];
  fingerprint?: string;
}

/** 只读采集一个库的版本、application_id、各表行数与 schema 指纹，然后关闭连接；
 *  文件不存在返回 { exists: false }。副作用：无（只读连接，用完即关）。 */
export function snapshotOf(path: string): StoreSnapshot {
  if (!existsSync(path)) return { exists: false };
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
    const applicationId = Number(db.prepare('PRAGMA application_id').get()!.application_id);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>)
      .map((row) => row.name).sort()
      .map((table) => ({ table, rows: Number(db.prepare(`SELECT COUNT(*) AS count FROM ${JSON.stringify(table)}`).get()!.count) }));
    return { exists: true, version, applicationId, tables, fingerprint: computeSchemaFingerprint(db) };
  } finally {
    db.close();
  }
}

/** 行数保持校验：迁移前存在的每张表，迁移后同名表行数必须不变（表消失或行数变化都算不保持）。
 *  迁移前快照不存在（新库）视为 true。只读。 */
export function compareSnapshots(before: StoreSnapshot, after: StoreSnapshot): boolean {
  return (before.tables ?? []).every((entry) => {
    const afterEntry = (after.tables ?? []).find((candidate) => candidate.table === entry.table);
    return afterEntry !== undefined && afterEntry.rows === entry.rows;
  });
}

/** 组装迁移报告对象；不做打印与落盘。输入是迁移前后快照、实际执行的级别（版本号）、
 *  生效目标版本、行数校验结论与完成时间。 */
export function buildMigrationReport(
  before: StoreSnapshot,
  after: StoreSnapshot,
  appliedSteps: number[],
  target: number,
  rowsPreserved: boolean,
  finishedAt: string,
): { before: StoreSnapshot; after: StoreSnapshot; appliedSteps: number[]; target: number; rowsPreserved: boolean; finishedAt: string } {
  return { before, after, appliedSteps, target, rowsPreserved, finishedAt };
}
