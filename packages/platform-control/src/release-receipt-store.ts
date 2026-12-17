/** 放行分级回执的持久化（release-receipt-store）：release_tier_receipts 一张表的读写。
 *  回执记录某次发布在 A1/A2 分级下的判定事实；"最新"按 decided_at 最大的一条取。
 *  全部函数收 db 参数，供 PlatformStore 一行委托；不自带事务。 */
import type { PgConnection } from './pg/pg-connection.js';

/** 放行分级的封闭枚举：A1 为自动放行档，A2 为人工确认档。 */
export type ReleaseTier = 'A1' | 'A2';

/** release_tier_receipts 一行的内存形态。 */
export interface ReleaseTierReceiptRecord {
  receiptId: string;
  appId: string;
  appVersion: string;
  releaseDigest: string;
  tier: ReleaseTier;
  autoReleasable: boolean;
  environment: string;
  dataClass: string;
  independence: string;
  decidedAt: string;
  actor: string;
  /** 回执正文（JSON 字符串），模块原样存取。 */
  document: string;
}

const TIERS: readonly ReleaseTier[] = ['A1', 'A2'];

/** 把行里的 tier 收敛到封闭枚举；越界值在这里显式报错而不是悄悄带出去。 */
function tierOf(value: unknown): ReleaseTier {
  const text = String(value);
  const hit = TIERS.find((item) => item === text);
  if (hit === undefined) throw new Error(`RELEASE_RECEIPT_ROW_INVALID tier=${text}`);
  return hit;
}

/** release_tier_receipts 一行的解码；auto_releasable 由 0/1 转 boolean。 */
const decodeRow = (row: Record<string, unknown>): ReleaseTierReceiptRecord => ({
  receiptId: String(row.receipt_id),
  appId: String(row.app_id),
  appVersion: String(row.app_version),
  releaseDigest: String(row.release_digest),
  tier: tierOf(row.tier),
  autoReleasable: Number(row.auto_releasable) === 1,
  environment: String(row.environment),
  dataClass: String(row.data_class),
  independence: String(row.independence),
  decidedAt: String(row.decided_at),
  actor: String(row.actor),
  document: String(row.document),
});

/** 插入一条放行回执；receipt_id 重复由主键当场拒绝。不自带事务。副作用：插一行。 */
export function releaseReceiptInsert(db: PgConnection, record: ReleaseTierReceiptRecord): void {
  db.prepare(
    `INSERT INTO release_tier_receipts(receipt_id,app_id,app_version,release_digest,tier,auto_releasable,environment,data_class,independence,decided_at,actor,document)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    record.receiptId, record.appId, record.appVersion, record.releaseDigest, record.tier,
    record.autoReleasable ? 1 : 0, record.environment, record.dataClass, record.independence,
    record.decidedAt, record.actor, record.document,
  );
}

/** 按 receipt_id 读取一条放行回执；不存在返回 undefined。只读。 */
export function releaseReceiptGet(db: PgConnection, receiptId: string): ReleaseTierReceiptRecord | undefined {
  const row = db.prepare('SELECT * FROM release_tier_receipts WHERE receipt_id=?').get(receiptId);
  return row ? decodeRow(row) : undefined;
}

/** 取同一 (app_id, app_version, release_digest) 下 decided_at 最大的一条回执，时刻相同按
 *  receipt_id 倒序稳定取一条；没有返回 undefined。只读。 */
export function releaseReceiptLatest(
  db: PgConnection,
  appId: string,
  appVersion: string,
  releaseDigest: string,
): ReleaseTierReceiptRecord | undefined {
  const row = db.prepare(
    `SELECT * FROM release_tier_receipts WHERE app_id=? AND app_version=? AND release_digest=?
     ORDER BY decided_at DESC, receipt_id DESC LIMIT 1`,
  ).get(appId, appVersion, releaseDigest);
  return row ? decodeRow(row) : undefined;
}
