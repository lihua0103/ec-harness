/** 交付四轴事实的持久化（DLV-03）：delivery_facts 与 delivery_fact_records 两张表的读写。
 *  当前值每包每轴一行；历史逐次追加，sequence 在同一包同一轴内从 1 递增。detail 列存该轴的
 *  证据段（受众发布的 released / revision，以及可空的 evidenceRef / note）的 JSON。
 *  全部函数收 db 参数，供服务层一行委托；写函数自带事务，其余只读。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { DELIVERY_FACT_AXES, type DeliveryFactAxis } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';

/** detail 列的内存形态：受众发布轴的两个字段可缺，证据引用与备注可空；不含任何结论字段。 */
export interface DeliveryFactDetail {
  /** 受众发布轴：是否已向受众发布。 */
  released?: boolean;
  /** 受众发布轴：对应修订号。 */
  revision?: number;
  /** 证据引用；null 表示明确记为空。 */
  evidenceRef?: string | null;
  /** 备注；null 表示明确记为空。 */
  note?: string | null;
}

/** delivery_facts 一行的内存形态；detail 已解码。 */
export interface DeliveryFactRecord {
  packageId: string;
  axis: DeliveryFactAxis;
  /** 该轴自己的状态文本，枚举由服务层按轴校验，本模块原样存取。 */
  state: string;
  detail: DeliveryFactDetail;
  recordedBy: string;
  recordedAt: string;
}

/** delivery_fact_records 一行的内存形态：同一键的历史，sequence 为追加序号。 */
export interface DeliveryFactHistoryRecord extends DeliveryFactRecord {
  sequence: number;
}

/** 一页按轴查询结果：total 是忽略窗口后的命中总数。 */
export interface DeliveryFactPage {
  items: DeliveryFactRecord[];
  total: number;
}

/** 单页上限：人工翻页入口，超过上限直接拒绝而不截断。 */
const PAGE_LIMIT_MAX = 200;

/** 把行里的 axis 收敛到四轴封闭枚举；越界值在这里显式报错而不是悄悄带出去。 */
function axisOf(value: unknown): DeliveryFactAxis {
  const text = String(value);
  const hit = DELIVERY_FACT_AXES.find((item) => item === text);
  if (hit === undefined) throw new PlatformError('DELIVERY_FACT_ROW_INVALID', `axis=${text}`);
  return hit;
}

/** detail 列的解码：按字段名与类型逐个取，形状不对的键按缺处理，不补默认值。 */
function detailOf(value: unknown): DeliveryFactDetail {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(value));
  } catch {
    throw new PlatformError('DELIVERY_FACT_ROW_INVALID', 'detail');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new PlatformError('DELIVERY_FACT_ROW_INVALID', 'detail');
  }
  const source = parsed as Record<string, unknown>;
  const detail: DeliveryFactDetail = {};
  if (typeof source.released === 'boolean') detail.released = source.released;
  if (typeof source.revision === 'number') detail.revision = source.revision;
  if (source.evidenceRef === null || typeof source.evidenceRef === 'string') detail.evidenceRef = source.evidenceRef;
  if (source.note === null || typeof source.note === 'string') detail.note = source.note;
  return detail;
}

/** 当前值一行的解码。 */
const decodeRow = (row: Record<string, unknown>): DeliveryFactRecord => ({
  packageId: String(row.package_id),
  axis: axisOf(row.axis),
  state: String(row.state),
  detail: detailOf(row.detail),
  recordedBy: String(row.recorded_by),
  recordedAt: String(row.recorded_at),
});

/** 历史一行的解码。 */
const decodeHistoryRow = (row: Record<string, unknown>): DeliveryFactHistoryRecord => ({
  ...decodeRow(row),
  sequence: Number(row.sequence),
});

/** 某包四轴的当前值，按四轴固定键序返回；没有的轴不出现在结果里（缺轴如实缺）。只读。 */
export function deliveryFactsOf(db: PgConnection, packageId: string): DeliveryFactRecord[] {
  const rows = db.prepare(
    `SELECT * FROM delivery_facts WHERE package_id=?
      ORDER BY CASE axis WHEN 'knowledgeState' THEN 0 WHEN 'audienceRelease' THEN 1
                         WHEN 'qcUat' THEN 2 ELSE 3 END`,
  ).all(packageId);
  return rows.map((row) => decodeRow(row));
}

/** 某包某轴的历史，按追加序号升序；没有返回空数组。只读。 */
export function deliveryFactHistory(
  db: PgConnection,
  packageId: string,
  axis: DeliveryFactAxis,
): DeliveryFactHistoryRecord[] {
  const rows = db.prepare(
    'SELECT * FROM delivery_fact_records WHERE package_id=? AND axis=? ORDER BY sequence',
  ).all(packageId, axis);
  return rows.map((row) => decodeHistoryRow(row));
}

/** 按轴写入：一个事务内覆盖该轴的当前值并追加一条历史，返回新历史序号（从 1 起）。
 *  只触碰这一个 (package_id, axis) 键，不读也不改其他轴。副作用：至多覆盖一行、追加一行。 */
export function deliveryFactRecord(db: PgConnection, record: DeliveryFactRecord): number {
  const detail = JSON.stringify(record.detail);
  db.exec('BEGIN IMMEDIATE');
  try {
    const next = db.prepare(
      'SELECT COALESCE(MAX(sequence),0)+1 AS next FROM delivery_fact_records WHERE package_id=? AND axis=?',
    ).get(record.packageId, record.axis);
    const sequence = Number(next?.next ?? 1);
    db.prepare(
      `INSERT INTO delivery_facts(package_id,axis,state,detail,recorded_by,recorded_at) VALUES(?,?,?,?,?,?)
       ON CONFLICT(package_id,axis) DO UPDATE SET state=excluded.state, detail=excluded.detail,
         recorded_by=excluded.recorded_by, recorded_at=excluded.recorded_at`,
    ).run(record.packageId, record.axis, record.state, detail, record.recordedBy, record.recordedAt);
    db.prepare(
      `INSERT INTO delivery_fact_records(package_id,axis,sequence,state,detail,recorded_by,recorded_at)
       VALUES(?,?,?,?,?,?,?)`,
    ).run(record.packageId, record.axis, sequence, record.state, detail, record.recordedBy, record.recordedAt);
    db.exec('COMMIT');
    return sequence;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** 窗口校验：limit 必须 1..200、offset 必须 ≥ 0 的整数，越界以字段名报错。 */
function assertWindow(limit: number, offset: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMIT_MAX) {
    throw new PlatformError('DELIVERY_FACT_QUERY_INVALID', 'limit');
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new PlatformError('DELIVERY_FACT_QUERY_INVALID', 'offset');
  }
}

/** 某轴处于某状态的包，按 package_id 升序分页；total 是忽略窗口后的命中总数。只读。 */
export function deliveryFactPageByAxisState(
  db: PgConnection,
  axis: DeliveryFactAxis,
  state: string,
  limit: number,
  offset: number,
): DeliveryFactPage {
  assertWindow(limit, offset);
  const counted = db.prepare('SELECT COUNT(*) AS total FROM delivery_facts WHERE axis=? AND state=?')
    .get(axis, state);
  const rows = db.prepare(
    'SELECT * FROM delivery_facts WHERE axis=? AND state=? ORDER BY package_id LIMIT ? OFFSET ?',
  ).all(axis, state, limit, offset);
  return { items: rows.map((row) => decodeRow(row)), total: Number(counted?.total ?? 0) };
}
