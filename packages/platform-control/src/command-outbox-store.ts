/** 运行命令发件箱的持久化（command-outbox-store）：run_command_outbox 表的读写。消息按
 *  idempotency_key 幂等入队，PENDING → CLAIMED → DONE/DEAD 推进；claim_epoch 做领取围栏，
 *  过期未确认的认领可回收再派。全部函数收 db 参数，供 PlatformStore 一行委托；不自带事务。 */
import { DatabaseSync } from 'node:sqlite';
import { COMMAND_OUTBOX_IDEMPOTENCY_UNKNOWNS_DDL } from './schema-tables.js';

/** 消息状态的封闭枚举：PENDING 待派、CLAIMED 已认领、DONE 已确认、DEAD 死信。 */
export type RunCommandState = 'PENDING' | 'CLAIMED' | 'DONE' | 'DEAD';

/** run_command_outbox 入队时由调用方给出的字段；其余列由本模块按初始语义补齐。 */
export interface RunCommandRecord {
  messageId: string;
  kind: string;
  runId: string;
  /** 幂等键：全表唯一，重复入队不再插行。 */
  idempotencyKey: string;
  payloadVersion: number;
  payloadDigest: string;
  /** 命令正文（JSON 字符串，由调用方固定格式）。 */
  payload: string;
  /** 命令对运行修订的 CAS 期望；不约束时为 null。 */
  expectedRevision: number | null;
  createdAt: string;
}

/** run_command_outbox 一行的内存形态；可空列与 DDL 一致，缺省以 null 显式表达。 */
export interface RunCommandMessage {
  messageId: string;
  kind: string;
  runId: string;
  idempotencyKey: string;
  payloadVersion: number;
  payloadDigest: string;
  payload: string;
  state: RunCommandState;
  attempts: number;
  nextAttemptAt: string;
  claimedBy: string | null;
  claimExpiresAt: string | null;
  claimEpoch: number;
  lastError: string | null;
  expectedRevision: number | null;
  createdAt: string;
  updatedAt: string;
}

const RUN_COMMAND_STATES: readonly RunCommandState[] = ['PENDING', 'CLAIMED', 'DONE', 'DEAD'];

/** 把行里的 state 收敛到封闭枚举；越界值在这里显式报错而不是悄悄带出去。 */
function runCommandStateOf(value: unknown): RunCommandState {
  const text = String(value);
  const hit = RUN_COMMAND_STATES.find((item) => item === text);
  if (hit === undefined) throw new Error(`RUN_COMMAND_ROW_INVALID state=${text}`);
  return hit;
}

/** 可空文本列：SQL NULL 映射为 null，其余转字符串。 */
function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** 可空整数列：SQL NULL 映射为 null，其余转数字。 */
function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

/** run_command_outbox 一行的解码；可空列按 DDL 如实还原为 null。 */
const decodeRunCommandRow = (row: Record<string, unknown>): RunCommandMessage => ({
  messageId: String(row.message_id),
  kind: String(row.kind),
  runId: String(row.run_id),
  idempotencyKey: String(row.idempotency_key),
  payloadVersion: Number(row.payload_version),
  payloadDigest: String(row.payload_digest),
  payload: String(row.payload),
  state: runCommandStateOf(row.state),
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

/** 入队一条运行命令，初始 state=PENDING、attempts=0、claim_epoch=0，next_attempt_at 取 createdAt
 *  （新消息立即可派）。idempotency_key 已存在时不再插行、返回 DUPLICATE；message_id 主键重复
 *  仍抛原始 SqliteError。不自带事务。副作用：新键插一行，重复键零写入。 */
export function runCommandEnqueue(db: DatabaseSync, record: RunCommandRecord): 'ENQUEUED' | 'DUPLICATE' {
  const result = db
    .prepare(
      `INSERT INTO run_command_outbox(message_id,kind,run_id,idempotency_key,payload_version,payload_digest,payload,
         state,attempts,next_attempt_at,claim_epoch,expected_revision,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,'PENDING',0,?,0,?,?,?)
       ON CONFLICT(idempotency_key) DO NOTHING`,
    )
    .run(
      record.messageId, record.kind, record.runId, record.idempotencyKey, record.payloadVersion,
      record.payloadDigest, record.payload, record.createdAt, record.expectedRevision, record.createdAt,
      record.createdAt,
    );
  return Number(result.changes) === 1 ? 'ENQUEUED' : 'DUPLICATE';
}

/** 到期待派消息：state='PENDING' 且 next_attempt_at<=now，按 created_at 升序取前 limit 条；
 *  没有返回空数组。只读。 */
export function runCommandDue(db: DatabaseSync, now: string, limit: number): RunCommandMessage[] {
  const rows = db
    .prepare(
      "SELECT * FROM run_command_outbox WHERE state='PENDING' AND next_attempt_at<=? ORDER BY created_at, message_id LIMIT ?",
    )
    .all(now, limit);
  return rows.map((row) => decodeRunCommandRow(row));
}

/** 认领一条消息：仅从 PENDING 认领，成功时 attempts+1、claim_epoch+1、写 claimed_by 与
 *  claim_expires_at=now+leaseMs、state='CLAIMED'；返回认领后的消息。非 PENDING 或不存在返回
 *  undefined 且零写入。不自带事务。 */
export function runCommandClaim(
  db: DatabaseSync,
  messageId: string,
  claimedBy: string,
  now: string,
  leaseMs: number,
): RunCommandMessage | undefined {
  const expiresAt = new Date(Date.parse(now) + leaseMs).toISOString();
  const result = db
    .prepare(
      `UPDATE run_command_outbox SET state='CLAIMED', claimed_by=?, claim_expires_at=?, attempts=attempts+1,
         claim_epoch=claim_epoch+1, updated_at=?
       WHERE message_id=? AND state='PENDING'`,
    )
    .run(claimedBy, expiresAt, now, messageId);
  if (Number(result.changes) !== 1) return undefined;
  const row = db.prepare('SELECT * FROM run_command_outbox WHERE message_id=?').get(messageId);
  return row ? decodeRunCommandRow(row) : undefined;
}

/** 确认执行完成：仅当当前 state='CLAIMED' 且 claim_epoch 与认领时一致才置 DONE 并清空认领；
 *  返回是否改动一行。epoch 过期（被回收后再认领）返回 false 且零写入。不自带事务。 */
export function runCommandAck(db: DatabaseSync, messageId: string, claimEpoch: number): boolean {
  const result = db
    .prepare(
      `UPDATE run_command_outbox SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, updated_at=?
       WHERE message_id=? AND state='CLAIMED' AND claim_epoch=?`,
    )
    .run(nowStamp(), messageId, claimEpoch);
  return Number(result.changes) === 1;
}

/** 失败重试：仅当 CLAIMED 且 epoch 一致才处理；attempts>=maxAttempts 置 DEAD，否则回 PENDING、
 *  写 next_attempt_at 与 last_error 并清空认领。返回最终状态；围栏不符返回 false 且零写入。
 *  不自带事务。 */
export function runCommandRetry(
  db: DatabaseSync,
  messageId: string,
  claimEpoch: number,
  nextAttemptAt: string,
  lastError: string,
  maxAttempts: number,
): 'PENDING' | 'DEAD' | false {
  const claimed = db
    .prepare("SELECT attempts FROM run_command_outbox WHERE message_id=? AND state='CLAIMED' AND claim_epoch=?")
    .get(messageId, claimEpoch);
  if (!claimed) return false;
  if (Number(claimed.attempts) >= maxAttempts) {
    const dead = db
      .prepare(
        `UPDATE run_command_outbox SET state='DEAD', claimed_by=NULL, claim_expires_at=NULL, last_error=?,
           updated_at=?
         WHERE message_id=? AND state='CLAIMED' AND claim_epoch=?`,
      )
      .run(lastError, nowStamp(), messageId, claimEpoch);
    return Number(dead.changes) === 1 ? 'DEAD' : false;
  }
  const retried = db
    .prepare(
      `UPDATE run_command_outbox SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, last_error=?,
         next_attempt_at=?, updated_at=?
       WHERE message_id=? AND state='CLAIMED' AND claim_epoch=?`,
    )
    .run(lastError, nextAttemptAt, nowStamp(), messageId, claimEpoch);
  return Number(retried.changes) === 1 ? 'PENDING' : false;
}

/** 回收过期认领：state='CLAIMED' 且 claim_expires_at<now 的消息回到 PENDING、清空认领，
 *  返回回收条数。不自带事务。副作用：至多改回条数行。 */
export function runCommandReclaimExpired(db: DatabaseSync, now: string): number {
  const result = db
    .prepare(
      `UPDATE run_command_outbox SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, updated_at=?
       WHERE state='CLAIMED' AND claim_expires_at< ?`,
    )
    .run(now, now);
  return Number(result.changes);
}

/** 某 kind 的死信消息：state='DEAD' 且 kind 相符，按 updated_at 升序取前 limit 条；没有返回
 *  空数组。只读。 */
export function runCommandDead(db: DatabaseSync, kind: string, limit: number): RunCommandMessage[] {
  const rows = db
    .prepare("SELECT * FROM run_command_outbox WHERE state='DEAD' AND kind=? ORDER BY updated_at, message_id LIMIT ?")
    .all(kind, limit);
  return rows.map((row) => decodeRunCommandRow(row));
}

/** 某运行的全部命令消息，按 created_at、message_id 升序；没有返回空数组。只读。 */
export function runCommandList(db: DatabaseSync, runId: string): RunCommandMessage[] {
  const rows = db
    .prepare('SELECT * FROM run_command_outbox WHERE run_id=? ORDER BY created_at, message_id')
    .all(runId);
  return rows.map((row) => decodeRunCommandRow(row));
}

/** PLT-13：不可证幂等的命令不留待重放。幂等键缺失或与既有行摘要不符时落 UNKNOWN 并写审计行；
 *  UNKNOWN 行不进入 PENDING/CLAIMED，执行器永远不会重放它。 */
export type IdempotencyVerdict =
  | { status: 'ENQUEUED' }
  | { status: 'DUPLICATE' }
  | { status: 'UNKNOWN'; reason: 'IDEMPOTENCY_KEY_MISSING' | 'IDEMPOTENCY_DIGEST_MISMATCH' };

function recordUnknown(db: DatabaseSync, record: RunCommandRecord, reason: string): void {
  db.exec(COMMAND_OUTBOX_IDEMPOTENCY_UNKNOWNS_DDL);
  db.prepare(
    'INSERT OR REPLACE INTO command_outbox_idempotency_unknowns(message_id, idempotency_key, reason, recorded_at) VALUES(?,?,?,?)',
  ).run(record.messageId, record.idempotencyKey, reason, record.createdAt);
}

/** 带幂等证明的入队：空幂等键、或同键既有行的 payload_version/payload_digest 不一致 → UNKNOWN
 *  并审计（零入队）；同键同摘要 → DUPLICATE；否则正常入队。不自带事务。 */
export function runCommandEnqueueChecked(db: DatabaseSync, record: RunCommandRecord): IdempotencyVerdict {
  if (typeof record.idempotencyKey !== 'string' || record.idempotencyKey.trim() === '') {
    recordUnknown(db, record, 'IDEMPOTENCY_KEY_MISSING');
    return { status: 'UNKNOWN', reason: 'IDEMPOTENCY_KEY_MISSING' };
  }
  const existing = db
    .prepare('SELECT payload_version, payload_digest FROM run_command_outbox WHERE idempotency_key=?')
    .get(record.idempotencyKey) as { payload_version?: unknown; payload_digest?: unknown } | undefined;
  if (existing !== undefined) {
    if (Number(existing.payload_version) === record.payloadVersion && String(existing.payload_digest) === record.payloadDigest) {
      return { status: 'DUPLICATE' };
    }
    recordUnknown(db, record, 'IDEMPOTENCY_DIGEST_MISMATCH');
    return { status: 'UNKNOWN', reason: 'IDEMPOTENCY_DIGEST_MISMATCH' };
  }
  return runCommandEnqueue(db, record) === 'ENQUEUED' ? { status: 'ENQUEUED' } : { status: 'DUPLICATE' };
}

/** 某幂等键下记录过 UNKNOWN 的审计行；没有返回空数组。只读。 */
export function runCommandUnknowns(db: DatabaseSync, idempotencyKey: string): Array<{
  messageId: string; idempotencyKey: string; reason: string; recordedAt: string;
}> {
  db.exec(COMMAND_OUTBOX_IDEMPOTENCY_UNKNOWNS_DDL);
  const rows = db
    .prepare('SELECT * FROM command_outbox_idempotency_unknowns WHERE idempotency_key=? ORDER BY recorded_at')
    .all(idempotencyKey);
  return rows.map((row) => ({
    messageId: String((row as Record<string, unknown>).message_id),
    idempotencyKey: String((row as Record<string, unknown>).idempotency_key),
    reason: String((row as Record<string, unknown>).reason),
    recordedAt: String((row as Record<string, unknown>).recorded_at),
  }));
}
