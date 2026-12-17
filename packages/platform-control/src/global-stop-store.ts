/** 全局停止开关的持久化（global-stop-store）：global_stop 单行表的读写。id 固定为 1，
 *  epoch 随每次停止/释放递增；未落库时按全零值（未停止）对待，不隐式写行。 */
import type { PgConnection } from './pg/pg-connection.js';

/** global_stop 一行的内存形态；触发行与释放行的四个可空列未发生时均为 null，
 *  confirmationBy 只在解除时出现（未解除时缺省不写，读回也不带该键）。 */
export interface GlobalStopRecord {
  active: boolean;
  epoch: number;
  triggeredBy: string | null;
  triggeredAt: string | null;
  releasedBy: string | null;
  releasedAt: string | null;
  /** 解除时出具确认的第二人（内核已 trim）。 */
  confirmationBy?: string;
}

/** 解码全局停止行；可空列如实给 null，active 由 0/1 转 boolean；
 *  confirmation_by 列存在且非空才带上该键。 */
const decodeRow = (row: Record<string, unknown>): GlobalStopRecord => {
  const confirmation = row.confirmation_by === null || row.confirmation_by === undefined
    ? undefined
    : String(row.confirmation_by);
  return {
    active: Number(row.active) === 1,
    epoch: Number(row.epoch),
    triggeredBy: row.triggered_by === null || row.triggered_by === undefined ? null : String(row.triggered_by),
    triggeredAt: row.triggered_at === null || row.triggered_at === undefined ? null : String(row.triggered_at),
    releasedBy: row.released_by === null || row.released_by === undefined ? null : String(row.released_by),
    releasedAt: row.released_at === null || row.released_at === undefined ? null : String(row.released_at),
    ...(confirmation === undefined ? {} : { confirmationBy: confirmation }),
  };
};

/** 存量库补 confirmation_by 列；列已有则不动，重复执行无副作用。
 *  新库的建表 DDL 不带该列，首次写入时按需补上。
 *  列探测用 information_schema（PG 无 PRAGMA，同 misc-crud.ts 的 revision 补列写法）。 */
const ensureConfirmationColumn = (db: PgConnection): void => {
  const columns = db
    .prepare("SELECT 1 AS hit FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='global_stop' AND column_name='confirmation_by'")
    .all();
  if (columns.length === 0) {
    db.exec('ALTER TABLE global_stop ADD COLUMN confirmation_by TEXT');
  }
};

/** 读取全局停止状态；没有行时返回全零值（active=false、epoch=0、其余 null），不写库。只读。 */
export function globalStopGet(db: PgConnection): GlobalStopRecord {
  const row = db.prepare('SELECT * FROM global_stop WHERE id=1').get();
  if (!row) {
    return { active: false, epoch: 0, triggeredBy: null, triggeredAt: null, releasedBy: null, releasedAt: null };
  }
  return decodeRow(row);
}

/** 对 id=1 做 UPSERT，覆盖整行状态；解除确认人非空时一并写入。
 *  不自带事务。副作用：可能补一列、插入或覆盖一行。 */
export function globalStopSet(db: PgConnection, record: GlobalStopRecord): void {
  ensureConfirmationColumn(db);
  db.prepare(
    `INSERT INTO global_stop(id,active,epoch,triggered_by,triggered_at,released_by,released_at,confirmation_by)
     VALUES(1,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET active=excluded.active, epoch=excluded.epoch, triggered_by=excluded.triggered_by,
       triggered_at=excluded.triggered_at, released_by=excluded.released_by, released_at=excluded.released_at,
       confirmation_by=excluded.confirmation_by`,
  ).run(
    record.active ? 1 : 0, record.epoch, record.triggeredBy, record.triggeredAt, record.releasedBy, record.releasedAt,
    record.confirmationBy ?? null,
  );
}
