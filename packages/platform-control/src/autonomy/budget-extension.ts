/** 计划预算扩限（ORC-06）：受审计的扩限登记与合并。
 *
 *  「不可静默扩限」落在两处：①扩限只能经控制面的显式入口写入，每次写入必带原因、操作人与
 *  审计；②扩限只允许上调（next > previous），从不允许借扩限名义下调预算。判定端（队形泵）
 *  只读这张表并与计划声明预算取较大值，不会因为缺行就放宽。
 *  一张表 CREATE TABLE IF NOT EXISTS，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { PlanBudget } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';

/** 可扩限的预算维度：与 PlanBudget 的三个数值上限同口径。 */
export type BudgetExtensionField = 'maxSteps' | 'maxTokens' | 'maxDurationMs';

/** 全部可扩限维度（顺序固定，供遍历与审计）。 */
export const BUDGET_EXTENSION_FIELDS: readonly BudgetExtensionField[] = [
  'maxSteps', 'maxTokens', 'maxDurationMs',
];

/** 一条扩限登记：维度、原值、新值与依据。 */
export interface WorkBudgetExtensionRecord {
  extensionId: string;
  workId: string;
  field: BudgetExtensionField;
  previous: number;
  next: number;
  reason: string;
  grantedBy: string;
  grantedAt: string;
}

/** 建表：一条扩限一行；同一 Work 同一维度的多条登记按时间先后取最后一行的 next。 */
export function applyWorkBudgetExtensionSchema(db: PgConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS work_budget_extensions(
    extension_id TEXT PRIMARY KEY,
    work_id TEXT NOT NULL,
    field TEXT NOT NULL,
    previous INTEGER NOT NULL,
    next INTEGER NOT NULL,
    reason TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    granted_at TEXT NOT NULL,
    CHECK(field IN ('maxSteps','maxTokens','maxDurationMs'))
  )`);
}

/** 插入一条扩限登记；形状非法抛 BUDGET_EXTENSION_INVALID（零写入）。不自带事务。 */
export function workBudgetExtensionInsert(db: PgConnection, record: WorkBudgetExtensionRecord): void {
  if (typeof record.workId !== 'string' || !record.workId.trim()) {
    throw new PlatformError('BUDGET_EXTENSION_INVALID', 'workId');
  }
  if (!BUDGET_EXTENSION_FIELDS.includes(record.field)) {
    throw new PlatformError('BUDGET_EXTENSION_INVALID', `field:${String(record.field)}`);
  }
  if (!Number.isSafeInteger(record.previous) || !Number.isSafeInteger(record.next) || record.next <= record.previous) {
    throw new PlatformError('BUDGET_EXTENSION_INVALID', `next:${String(record.next)}`);
  }
  if (typeof record.reason !== 'string' || !record.reason.trim()) {
    throw new PlatformError('BUDGET_EXTENSION_INVALID', 'reason');
  }
  if (typeof record.grantedBy !== 'string' || !record.grantedBy.trim()) {
    throw new PlatformError('BUDGET_EXTENSION_INVALID', 'grantedBy');
  }
  db.prepare(
    `INSERT INTO work_budget_extensions(extension_id,work_id,field,previous,next,reason,granted_by,granted_at)
     VALUES(?,?,?,?,?,?,?,?)`,
  ).run(
    record.extensionId, record.workId, record.field, record.previous, record.next,
    record.reason, record.grantedBy, record.grantedAt,
  );
}

/** 该 Work 的扩限结果：每个维度取最后一条登记的 next；没有登记的维度不写键。只读。 */
export function workBudgetExtensionOf(
  db: PgConnection,
  workId: string,
): Partial<Record<BudgetExtensionField, number>> {
  // rowid 在 PG 无对应物：改用 extension_id 列定序（主键，与插入序等价的确定序列）。
  const rows = db.prepare(
    'SELECT field, next FROM work_budget_extensions WHERE work_id=? ORDER BY granted_at ASC, extension_id ASC',
  ).all(workId);
  const extension: Partial<Record<BudgetExtensionField, number>> = {};
  for (const row of rows) {
    const field = String(row.field);
    if (!BUDGET_EXTENSION_FIELDS.includes(field as BudgetExtensionField)) continue;
    extension[field as BudgetExtensionField] = Number(row.next);
  }
  return extension;
}

/** 合并：声明预算为底，扩限只抬高不降低（扩限值小于声明值时以声明值为准）。纯函数。 */
export function mergeBudgetExtension(
  base: PlanBudget,
  extension: Partial<Record<BudgetExtensionField, number>> | undefined,
): PlanBudget {
  if (extension === undefined) return { ...base };
  const raise = (field: BudgetExtensionField): number => {
    const next = extension[field];
    return next !== undefined && Number.isSafeInteger(next) && next > base[field] ? next : base[field];
  };
  return {
    ...base,
    maxSteps: raise('maxSteps'),
    maxTokens: raise('maxTokens'),
    maxDurationMs: raise('maxDurationMs'),
  };
}
