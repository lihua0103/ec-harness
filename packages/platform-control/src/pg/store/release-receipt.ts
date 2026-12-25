/** PostgreSQL 版放行回执与绑定写回域函数：release_tier_receipts 的读写、outbox_messages 的派发
 *  意图存在性、runs 的绑定写回。SQL 与 SQLite 版（release-receipt-store.ts /
 *  run-knowledge-apply-store.ts）同口径，差异集中在：
 *  - `?` 占位符交给 PgConnection.prepare 里的 toPgPlaceholders 转换；
 *  - BIGINT 列（revision/auto_releasable）经驱动回读为字符串，解码处统一 Number()；
 *  - 条件更新的命中行数由 PgConnection.run 换算（rowCount），口径同 SQLite 的 changes。
 *  全部函数收 conn 参数，供 PgPlatformStore 一行委托；多语句方法不自带事务——绑定写回与
 *  派发消息必须由调用方包在同一事务里。 */
import type { PgConnection, PgRow } from '../pg-connection.js';
import { canonical } from '../../canonical.js';
import type { RunRecord } from '../../store.js';
import { knowledgeOfBinding, type RunKnowledgeApplyResult } from '../../run-knowledge-apply-store.js';
import type { RunKnowledgeBindingResult, RunKnowledgeRecord } from '../../service.js';
import type { ReleaseTier, ReleaseTierReceiptRecord } from '../../release-receipt-store.js';

const TIERS: readonly ReleaseTier[] = ['A1', 'A2'];

/** 把行里的 tier 收敛到封闭枚举；越界值在这里显式报错而不是悄悄带出去。 */
function tierOf(value: unknown): ReleaseTier {
  const text = String(value);
  const hit = TIERS.find((item) => item === text);
  if (hit === undefined) throw new Error(`RELEASE_RECEIPT_ROW_INVALID tier=${text}`);
  return hit;
}

/** release_tier_receipts 一行的解码；auto_releasable 由 0/1 转 boolean。 */
const decodeRow = (row: PgRow): ReleaseTierReceiptRecord => ({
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
export function releaseReceiptInsert(conn: PgConnection, record: ReleaseTierReceiptRecord): void {
  conn.prepare(
    `INSERT INTO release_tier_receipts(receipt_id,app_id,app_version,release_digest,tier,auto_releasable,environment,data_class,independence,decided_at,actor,document)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    record.receiptId, record.appId, record.appVersion, record.releaseDigest, record.tier,
    record.autoReleasable ? 1 : 0, record.environment, record.dataClass, record.independence,
    record.decidedAt, record.actor, record.document,
  );
}

/** 按 receipt_id 读取一条放行回执；不存在返回 undefined。只读。 */
export function releaseReceiptGet(
  conn: PgConnection,
  receiptId: string,
): ReleaseTierReceiptRecord | undefined {
  const row = conn.prepare('SELECT * FROM release_tier_receipts WHERE receipt_id=?').get(receiptId);
  return row ? decodeRow(row) : undefined;
}

/** 取同一 (app_id, app_version, release_digest) 下 decided_at 最大的一条回执，时刻相同按
 *  receipt_id 倒序稳定取一条；没有返回 undefined。只读。 */
export function releaseReceiptLatest(
  conn: PgConnection,
  appId: string,
  appVersion: string,
  releaseDigest: string,
): ReleaseTierReceiptRecord | undefined {
  const row = conn.prepare(
    `SELECT * FROM release_tier_receipts WHERE app_id=? AND app_version=? AND release_digest=?
     ORDER BY decided_at DESC, receipt_id DESC LIMIT 1`,
  ).get(appId, appVersion, releaseDigest);
  return row ? decodeRow(row) : undefined;
}

/** 查派发意图 dispatch-<runId> 是否已存在；只读。 */
export function outboxDispatchExists(conn: PgConnection, runId: string): boolean {
  return conn.prepare('SELECT 1 FROM outbox_messages WHERE message_id=?').get(`dispatch-${runId}`) !== undefined;
}

/** 在一个调用里把绑定写回 Run 并补入派发消息（调用方必须已开事务）：
 *  - Run 不存在 → RUN_NOT_FOUND；state 非 QUEUED → RUN_NOT_QUEUED（均零写入）；
 *  - 已有绑定：bindId 与 bindDigest 都相同 → 派发消息缺失才补入并返回 SAME；否则 CONFLICT；
 *  - 没有绑定：按读到的修订号条件更新（run_id 与 revision 都匹配才写）——写 knowledge、
 *    修订号加一、updated_at 置 now，再补入派发消息返回 APPLIED；条件不命中（并发改了
 *    修订号）抛 RUN_KNOWLEDGE_BINDING_CAS_MISS 且零写入，
 *    由调用方事务回滚、processor 有限退避重试（超限 DEAD 关闭）；异绑定 CONFLICT 语义不变。
 *  副作用：至多一次 runs 行更新与一次派发消息入队（经 enqueueDispatch）。 */
export function runApplyKnowledgeBinding(
  conn: PgConnection,
  runId: string,
  binding: RunKnowledgeBindingResult,
  now: string,
  enqueueDispatch: () => void,
): RunKnowledgeApplyResult {
  const row = conn.prepare('SELECT state, revision, body FROM runs WHERE run_id=?').get(runId);
  if (row === undefined) return 'RUN_NOT_FOUND';
  if (String(row.state) !== 'QUEUED') return 'RUN_NOT_QUEUED';
  const record = JSON.parse(String(row.body)) as RunRecord;
  const knowledge = record.knowledge as RunKnowledgeRecord | undefined;
  if (knowledge?.bindId !== undefined || knowledge?.bindDigest !== undefined) {
    if (knowledge?.bindId !== binding.bindId || knowledge?.bindDigest !== binding.bindDigest) return 'CONFLICT';
    if (!outboxDispatchExists(conn, runId)) enqueueDispatch();
    return 'SAME';
  }
  const currentRevision = Number(row.revision);
  const nextRevision = currentRevision + 1;
  const next: RunRecord = {
    ...record,
    snapshot: { ...record.snapshot, revision: nextRevision },
    knowledge: knowledgeOfBinding(binding),
    updatedAt: now,
  };
  const updated = conn
    .prepare('UPDATE runs SET body=?, revision=?, updated_at=? WHERE run_id=? AND revision=?')
    .run(canonical(next), nextRevision, now, runId, currentRevision);
  if (Number(updated.changes) !== 1) {
    // A01-G r7：UPDATE 修订竞争=CAS 落空，不是异绑定事实；绑定尚未写回，绝不能按
    // CONFLICT 固化为已完成——抛错使整个事务回滚（零写入），交 processor 有限退避重试，超限由 DEAD 关闭。
    throw new Error('RUN_KNOWLEDGE_BINDING_CAS_MISS');
  }
  enqueueDispatch();
  return 'APPLIED';
}
