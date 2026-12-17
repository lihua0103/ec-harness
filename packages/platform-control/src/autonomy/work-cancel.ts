/** Work 级持久取消（ORC-02）：叫停一个 Work 后不再派发新活，重启也保持取消——取消标记落表，
 *  不是内存开关。级联停止的范围（哪些 Run/排队步骤）与未收口 Run 如实记录，供对账读口使用。
 *  一张表 CREATE TABLE IF NOT EXISTS，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';

/** 一次 Work 取消的登记：原因、操作人、级联到的 Run 与未收口（执行器未确认停止）的 Run。 */
export interface WorkCancellationRecord {
  workId: string;
  reason: string;
  cancelledBy: string;
  cancelledAt: string;
  /** 级联取消的 Run（按取消顺序）。 */
  runIds: string[];
  /** 未收口的 Run：停止已请求、执行器尚未确认；对账读口按此清单继续核对。 */
  unsettled: string[];
}

/** 建表：一个 Work 至多一条取消登记（持久取消，不因重启失效）。 */
export function applyWorkCancellationSchema(db: PgConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS work_cancellations(
    work_id TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    cancelled_by TEXT NOT NULL,
    cancelled_at TEXT NOT NULL,
    run_ids TEXT NOT NULL,
    unsettled TEXT NOT NULL
  )`);
}

const jsonList = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value)) throw new PlatformError('WORK_CANCEL_INVALID', field);
  return value.map((item, index) => {
    if (typeof item !== 'string' || !item.trim()) throw new PlatformError('WORK_CANCEL_INVALID', `${field}[${index}]`);
    return item.trim();
  });
};

const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new PlatformError('WORK_CANCEL_INVALID', field);
  return value.trim();
};

/** 写入取消登记；形状非法抛 WORK_CANCEL_INVALID（零写入）。不自带事务。 */
export function workCancellationPut(db: PgConnection, record: WorkCancellationRecord): void {
  const workId = requireText(record.workId, 'workId');
  db.prepare(
    `INSERT INTO work_cancellations(work_id,reason,cancelled_by,cancelled_at,run_ids,unsettled)
     VALUES(?,?,?,?,?,?)`,
  ).run(
    workId,
    requireText(record.reason, 'reason'),
    requireText(record.cancelledBy, 'cancelledBy'),
    requireText(record.cancelledAt, 'cancelledAt'),
    JSON.stringify(jsonList(record.runIds, 'runIds')),
    JSON.stringify(jsonList(record.unsettled, 'unsettled')),
  );
}

/** 级联结束后回填 Run 清单与未收口清单；只允许已登记行更新（无行返回 false）。 */
export function workCancellationUpdateRuns(
  db: PgConnection,
  workId: string,
  runIds: readonly string[],
  unsettled: readonly string[],
): boolean {
  const result = db.prepare(
    'UPDATE work_cancellations SET run_ids=?, unsettled=? WHERE work_id=?',
  ).run(JSON.stringify(jsonList([...runIds], 'runIds')), JSON.stringify(jsonList([...unsettled], 'unsettled')), workId);
  return Number(result.changes) === 1;
}

/** 读取消登记；未取消返回 undefined。只读。 */
export function workCancellationOf(db: PgConnection, workId: string): WorkCancellationRecord | undefined {
  const row = db.prepare('SELECT * FROM work_cancellations WHERE work_id=?').get(workId);
  if (row === undefined) return undefined;
  const decode = (value: unknown): string[] => {
    try {
      const parsed: unknown = JSON.parse(String(value));
      return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
    } catch {
      return [];
    }
  };
  return {
    workId: String(row.work_id),
    reason: String(row.reason),
    cancelledBy: String(row.cancelled_by),
    cancelledAt: String(row.cancelled_at),
    runIds: decode(row.run_ids),
    unsettled: decode(row.unsettled),
  };
}
