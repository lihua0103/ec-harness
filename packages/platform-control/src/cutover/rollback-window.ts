/** STG-05 写切换回退窗口：单行表（window_id 恒为 1），记录写切换开启的 30 天回退窗口与关闭判据。
 *  关闭判据来自需求：窗口到期（now ≥ closes_at）且未触发回退、恢复演练通过，三者同时满足才允许
 *  关闭；任一不满足都返回拒绝原因，不做部分写入。表由本模块的 CREATE TABLE IF NOT EXISTS 自带，
 *  SQLite 与 PG 两套 schema 文件只追加同构 DDL。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';

/** 回退窗口默认天数（STG-05：写切换后保留 30 天回退窗口）。 */
export const ROLLBACK_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** rollback_window 单行表的 DDL；幂等，可随每次调用重放。 */
export const ROLLBACK_WINDOW_SCHEMA_DDL = `
    CREATE TABLE IF NOT EXISTS rollback_window(
      window_id INTEGER PRIMARY KEY CHECK(window_id = 1),
      opened_at TEXT NOT NULL,
      closes_at TEXT NOT NULL,
      closed_at TEXT,
      rollback_triggered INTEGER NOT NULL DEFAULT 0 CHECK(rollback_triggered IN (0,1)),
      restore_drill_passed INTEGER NOT NULL DEFAULT 0 CHECK(restore_drill_passed IN (0,1))
    );
`;

/** rollback_window 一行的内存形态；closed_at 未关闭时为 null，布尔列由 0/1 还原。 */
export interface RollbackWindowRecord {
  windowId: number;
  openedAt: string;
  closesAt: string;
  closedAt: string | null;
  rollbackTriggered: boolean;
  restoreDrillPassed: boolean;
}

/** 关闭判据的入参：回退是否已触发、恢复演练是否通过。 */
export interface RollbackCloseInput {
  rollbackTriggered: boolean;
  restoreDrillPassed: boolean;
}

/** 拒绝关闭的固定原因码。 */
export type RollbackCloseRefusal =
  | 'ROLLBACK_WINDOW_NOT_OPEN'
  | 'ROLLBACK_WINDOW_ALREADY_CLOSED'
  | 'ROLLBACK_WINDOW_NOT_DUE'
  | 'ROLLBACK_WINDOW_ROLLBACK_TRIGGERED'
  | 'ROLLBACK_WINDOW_DRILL_NOT_PASSED';

/** 一次关闭尝试的结局：成功时带关闭后的行；拒绝时带原因码与说明。 */
export interface RollbackCloseResult {
  closed: boolean;
  window: RollbackWindowRecord | null;
  reason?: RollbackCloseRefusal;
  detail: string;
}

/** 建表（幂等）。副作用：可能建表。 */
export function ensureRollbackWindowSchema(db: PgConnection): void {
  db.exec(ROLLBACK_WINDOW_SCHEMA_DDL);
}

/** 第 10 级阶梯入口：建 rollback_window；CREATE TABLE IF NOT EXISTS 可重放。 */
export function applyRollbackWindowSchema(db: PgConnection): void {
  ensureRollbackWindowSchema(db);
}

const decodeRow = (row: unknown): RollbackWindowRecord | undefined => {
  if (!row || typeof row !== 'object') return undefined;
  const r = row as Record<string, unknown>;
  return {
    windowId: Number(r.window_id),
    openedAt: String(r.opened_at),
    closesAt: String(r.closes_at),
    closedAt: r.closed_at === null || r.closed_at === undefined ? null : String(r.closed_at),
    rollbackTriggered: Number(r.rollback_triggered) === 1,
    restoreDrillPassed: Number(r.restore_drill_passed) === 1,
  };
};

/** 读当前窗口；尚未开启时返回 undefined。 */
export function rollbackWindowOf(db: PgConnection): RollbackWindowRecord | undefined {
  if (!db.migratedControlSchema) ensureRollbackWindowSchema(db);
  return decodeRow(db.prepare('SELECT * FROM rollback_window WHERE window_id = 1').get());
}

/** 开启回退窗口：已存在（无论是否关闭）时幂等返回既有行，不移动 opened_at/closes_at。
 *  now 为窗口开启时刻，closes_at = opened_at + days（默认 30）天。 */
export function openRollbackWindow(db: PgConnection, now: string, days = ROLLBACK_WINDOW_DAYS): RollbackWindowRecord {
  if (!Number.isSafeInteger(days) || days < 1) throw new PlatformError('ROLLBACK_WINDOW_DAYS_INVALID');
  const openedAt = new Date(now);
  if (Number.isNaN(openedAt.getTime())) throw new PlatformError('ROLLBACK_WINDOW_TIME_INVALID');
  if (!db.migratedControlSchema) ensureRollbackWindowSchema(db);
  const closesAt = new Date(openedAt.getTime() + days * DAY_MS).toISOString();
  db.prepare(
    `INSERT INTO rollback_window(window_id, opened_at, closes_at, closed_at, rollback_triggered, restore_drill_passed)
     VALUES(1, ?, ?, NULL, 0, 0) ON CONFLICT DO NOTHING`,
  ).run(openedAt.toISOString(), closesAt);
  const window = rollbackWindowOf(db);
  if (!window) throw new PlatformError('ROLLBACK_WINDOW_OPEN_FAILED');
  return window;
}

/** 按判据关闭窗口：窗口存在、未关闭、已到 closes_at、未触发回退且恢复演练通过，才落 closed_at。
 *  任一不满足返回拒绝原因，不写库。 */
export function closeRollbackWindow(
  db: PgConnection,
  now: string,
  input: RollbackCloseInput,
): RollbackCloseResult {
  const window = rollbackWindowOf(db);
  if (!window) {
    return { closed: false, window: null, reason: 'ROLLBACK_WINDOW_NOT_OPEN', detail: '回退窗口尚未开启' };
  }
  if (window.closedAt !== null) {
    return { closed: false, window, reason: 'ROLLBACK_WINDOW_ALREADY_CLOSED', detail: `窗口已于 ${window.closedAt} 关闭` };
  }
  const nowMs = Date.parse(now);
  if (Number.isNaN(nowMs)) throw new PlatformError('ROLLBACK_WINDOW_TIME_INVALID');
  if (nowMs < Date.parse(window.closesAt)) {
    return { closed: false, window, reason: 'ROLLBACK_WINDOW_NOT_DUE', detail: `窗口未到期（closes_at=${window.closesAt}）` };
  }
  if (input.rollbackTriggered) {
    return {
      closed: false,
      window,
      reason: 'ROLLBACK_WINDOW_ROLLBACK_TRIGGERED',
      detail: '回退已触发，窗口不得按「未触发回退」判据关闭',
    };
  }
  if (!input.restoreDrillPassed) {
    return {
      closed: false,
      window,
      reason: 'ROLLBACK_WINDOW_DRILL_NOT_PASSED',
      detail: '恢复演练未通过，窗口不得关闭',
    };
  }
  const closedAt = new Date(nowMs).toISOString();
  db.prepare(
    `UPDATE rollback_window SET closed_at = ?, rollback_triggered = ?, restore_drill_passed = ?
     WHERE window_id = 1 AND closed_at IS NULL`,
  ).run(closedAt, input.rollbackTriggered ? 1 : 0, input.restoreDrillPassed ? 1 : 0);
  return { closed: true, window: rollbackWindowOf(db) ?? window, detail: `窗口已于 ${closedAt} 关闭` };
}
