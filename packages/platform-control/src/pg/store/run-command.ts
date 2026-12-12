/** PostgreSQL 版运行命令发件箱的调度方法（runCommandDue / Claim / Ack / Retry / ReclaimExpired）：
 *  与 SQLite 版 command-outbox-store.ts 同口径，收 PgConnection 参数，供 PgPlatformStore 一行委托；
 *  不自带事务（调用方按需包 transaction）。入队/死信/列表已在 delivery-outbox.ts 与 run-artifacts.ts。
 *
 *  与 SQLite 版的差异集中在：
 *  - 领取/确认/重试用 `UPDATE ... WHERE ... RETURNING`，按返回行数判成功（SQLite 看 changes）；
 *  - BIGINT 列（attempts/claim_epoch/expected_revision）经驱动回读为字符串，解码处统一 Number()；
 *  - 时间列是 TEXT，字典序比较口径与 SQLite 一致，不做显式类型转换。 */
import { PgConnection } from '../pg-connection.js';
import type { RunCommandMessage } from '../../command-outbox-store.js';

const nullableText = (value: unknown): string | null =>
  (value === null || value === undefined ? null : String(value));

const nullableNumber = (value: unknown): number | null =>
  (value === null || value === undefined ? null : Number(value));

/** 与 delivery-outbox 的 decodeRunCommandRow 同口径（该函数未导出，本文件独立解码）。 */
const decodeRunCommandRow = (row: Record<string, unknown>): RunCommandMessage => ({
  messageId: String(row.message_id),
  kind: String(row.kind),
  runId: String(row.run_id),
  idempotencyKey: String(row.idempotency_key),
  payloadVersion: Number(row.payload_version),
  payloadDigest: String(row.payload_digest),
  payload: String(row.payload),
  state: String(row.state) as RunCommandMessage['state'],
  attempts: Number(row.attempts),
  nextAttemptAt: String(row.next_attempt_at),
  claimedBy: nullableText(row.claimed_by),
  claimExpiresAt: nullableText(row.claim_expires_at),
  claimEpoch: Number(row.claim_epoch),
  lastError: nullableText(row.last_error),
  expectedRevision: nullableNumber(row.expected_revision),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

/** ack/retry 的契约没有时刻入参，updated_at 只作审计列记调用时刻，不参与调度判定。 */
const nowStamp = (): string => new Date().toISOString();

/** 到期待派消息：state='PENDING' 且 next_attempt_at<=now，按 created_at、message_id 升序取前 limit 条；
 *  没有返回空数组。只读。 */
export function runCommandDue(conn: PgConnection, now: string, limit: number): RunCommandMessage[] {
  const rows = conn
    .prepare(
      "SELECT * FROM run_command_outbox WHERE state='PENDING' AND next_attempt_at<=? ORDER BY created_at, message_id LIMIT ?",
    )
    .all(now, limit) as Array<Record<string, unknown>>;
  return rows.map(decodeRunCommandRow);
}

/** 认领一条消息：仅从 PENDING 认领（主键 + 状态的 CAS），成功时 attempts+1、claim_epoch+1、
 *  写 claimed_by 与 claim_expires_at=now+leaseMs、state='CLAIMED'；返回认领后的消息。
 *  非 PENDING 或不存在返回 undefined 且零写入（并发重复领取只有一个能命中）。不自带事务。 */
export function runCommandClaim(
  conn: PgConnection,
  messageId: string,
  claimedBy: string,
  now: string,
  leaseMs: number,
): RunCommandMessage | undefined {
  const expiresAt = new Date(Date.parse(now) + leaseMs).toISOString();
  const row = conn
    .prepare(
      `UPDATE run_command_outbox SET state='CLAIMED', claimed_by=?, claim_expires_at=?, attempts=attempts+1,
         claim_epoch=claim_epoch+1, updated_at=?
       WHERE message_id=? AND state='PENDING' RETURNING *`,
    )
    .get(claimedBy, expiresAt, now, messageId) as Record<string, unknown> | undefined;
  return row ? decodeRunCommandRow(row) : undefined;
}

/** 确认执行完成：仅当当前 state='CLAIMED' 且 claim_epoch 与认领时一致才置 DONE 并清空认领；
 *  返回是否改动一行。epoch 过期（被回收后再认领）返回 false 且零写入。不自带事务。 */
export function runCommandAck(conn: PgConnection, messageId: string, claimEpoch: number): boolean {
  const result = conn
    .prepare(
      `UPDATE run_command_outbox SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, updated_at=?
       WHERE message_id=? AND state='CLAIMED' AND claim_epoch=?`,
    )
    .run(nowStamp(), messageId, claimEpoch);
  return result.changes === 1;
}

/** 失败重试：仅当 CLAIMED 且 epoch 一致才处理；attempts>=maxAttempts 置 DEAD，否则回 PENDING、
 *  写 next_attempt_at 与 last_error 并清空认领。返回最终状态；围栏不符返回 false 且零写入。
 *  不自带事务。 */
export function runCommandRetry(
  conn: PgConnection,
  messageId: string,
  claimEpoch: number,
  nextAttemptAt: string,
  lastError: string,
  maxAttempts: number,
): 'PENDING' | 'DEAD' | false {
  const claimed = conn
    .prepare("SELECT attempts FROM run_command_outbox WHERE message_id=? AND state='CLAIMED' AND claim_epoch=?")
    .get(messageId, claimEpoch);
  if (!claimed) return false;
  if (Number(claimed.attempts) >= maxAttempts) {
    const dead = conn
      .prepare(
        `UPDATE run_command_outbox SET state='DEAD', claimed_by=NULL, claim_expires_at=NULL, last_error=?,
           updated_at=?
         WHERE message_id=? AND state='CLAIMED' AND claim_epoch=?`,
      )
      .run(lastError, nowStamp(), messageId, claimEpoch);
    return dead.changes === 1 ? 'DEAD' : false;
  }
  const retried = conn
    .prepare(
      `UPDATE run_command_outbox SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, last_error=?,
         next_attempt_at=?, updated_at=?
       WHERE message_id=? AND state='CLAIMED' AND claim_epoch=?`,
    )
    .run(lastError, nextAttemptAt, nowStamp(), messageId, claimEpoch);
  return retried.changes === 1 ? 'PENDING' : false;
}

/** 回收过期认领：state='CLAIMED' 且 claim_expires_at<now 的消息回到 PENDING、清空认领，
 *  返回回收条数。不自带事务。副作用：至多改回条数行。 */
export function runCommandReclaimExpired(conn: PgConnection, now: string): number {
  const result = conn
    .prepare(
      `UPDATE run_command_outbox SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, updated_at=?
       WHERE state='CLAIMED' AND claim_expires_at<?`,
    )
    .run(now, now);
  return Number(result.changes);
}
