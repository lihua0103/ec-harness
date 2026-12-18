/** 运行命令发件箱的持久化（command-outbox-store）：run_command_outbox 表的读写。消息按
 *  idempotency_key 幂等入队，PENDING → CLAIMED → DONE/DEAD 推进；claim_epoch 做领取围栏，
 *  过期未确认的认领可回收再派。全部函数收 db 参数，供 PlatformStore 一行委托；不自带事务。
 *
 *  W3 租户意图层（两路共用 SQL 与 DDL 的出处）：消息增可选 tenantId，给出时按
 *  buildCommandIntent 拆意图键并把 org/entity/action/intent 七列随行落库；旧无归属 bind
 *  （无租户的绑定命令）一律不得出队与认领。租户意图列的懒建 DDL 与到期过滤片段在本文件
 *  导出，pg/store 各委托文件与 command-queue 复用同一文本，SQL 不漂移。 */
import type { PgConnection } from './pg/pg-connection.js';
import { COMMAND_OUTBOX_IDEMPOTENCY_UNKNOWNS_DDL } from './schema-tables.js';
import { buildCommandIntent } from './run-command/command-intent.js';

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
  /** W3 租户归属（org）：给出时按 buildCommandIntent 落意图七列；缺省 undefined 兼容旧调用方
   *  与非业务旧测试，但旧无归属 bind 由 due/claim 拒绝派发（生产绑定命令必须带租户）。 */
  tenantId?: string;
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
  /** 解码还原：org_id 非空的行才出现（旧行无归属时字段缺省）。 */
  tenantId?: string;
  /** W3 效果结果：UNKNOWN（幂等不可证，行 DEAD 且阻塞同实体）或 APPLIED/SAME 等写回结果。 */
  effectResult?: string;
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

// ── W3 租户意图列：两路共用的懒建 DDL 与 SQL 片段 ─────────────────────────────

/** 租户意图列的懒建 DDL（ALTER 幂等可重放，存量库按需补列）：org/entity/action/intent/effect
 *  文本列统一 TEXT，action_version 与 effect_epoch 为 INTEGER；intent_key 普通唯一（同键异
 *  hash 的拒绝靠入队判定），(org_id,entity_type,entity_id) 的 CLAIMED 部分唯一索引兜底防
 *  并发重复认领。两路（本合同模块与 pg/store 委托、command-queue）共用同一文本。 */
export const RUN_COMMAND_INTENT_DDL = `
    ALTER TABLE run_command_outbox ADD COLUMN IF NOT EXISTS org_id TEXT;
    ALTER TABLE run_command_outbox ADD COLUMN IF NOT EXISTS entity_type TEXT;
    ALTER TABLE run_command_outbox ADD COLUMN IF NOT EXISTS entity_id TEXT;
    ALTER TABLE run_command_outbox ADD COLUMN IF NOT EXISTS action TEXT;
    ALTER TABLE run_command_outbox ADD COLUMN IF NOT EXISTS action_version INTEGER;
    ALTER TABLE run_command_outbox ADD COLUMN IF NOT EXISTS intent_key TEXT;
    ALTER TABLE run_command_outbox ADD COLUMN IF NOT EXISTS intent_hash TEXT;
    ALTER TABLE run_command_outbox ADD COLUMN IF NOT EXISTS effect_result TEXT;
    ALTER TABLE run_command_outbox ADD COLUMN IF NOT EXISTS effect_epoch INTEGER;
    CREATE UNIQUE INDEX IF NOT EXISTS run_command_outbox_intent_key ON run_command_outbox(intent_key);
    CREATE UNIQUE INDEX IF NOT EXISTS run_command_outbox_entity_claimed
      ON run_command_outbox(org_id, entity_type, entity_id) WHERE state = 'CLAIMED';
`;

/** 已补齐意图列的连接（每连接只执行一次 DDL，避免调度热路径重复跑 ALTER）。 */
const intentEnsuredConnections = new WeakSet<PgConnection>();

/** 按需补齐租户意图列与两把唯一索引；同一连接只执行一次，重复调用零开销。 */
export function ensureRunCommandIntentColumns(db: PgConnection): void {
  if (db.migratedControlSchema || intentEnsuredConnections.has(db)) return;
  db.exec(RUN_COMMAND_INTENT_DDL);
  intentEnsuredConnections.add(db);
}

/** 旧无归属 bind 的派发禁令片段：无租户的绑定命令不得出队/认领（W3 生产路径绑定必须带租户）。
 *  org_id 为空的历史绑定命令就地冻结，由带租户的重发路径接管。 */
export const RUN_COMMAND_UNOWNED_BIND_GUARD_SQL = "NOT (kind='run.bind-knowledge' AND org_id IS NULL)";

/** 租户作用域片段（两路共用）：生产端口在事务内 set_config('app.org_id', tenantId, true) 后，
 *  队列 SQL 即便无 RLS 也严格按该 org_id 过滤，绝不触其他租户的行；未设值（未设置或空串）时
 *  不加租户约束，兼容旧非绑定任务与既有测试。 */
export const RUN_COMMAND_TENANT_SCOPE_SQL =
  "(COALESCE(current_setting('app.org_id', true), '') = '' OR org_id = current_setting('app.org_id', true))";

/** 到期过滤片段（两路共用）：PENDING 且到期，叠加旧无归属 bind 禁令与租户作用域。 */
export const RUN_COMMAND_DUE_FILTER_SQL =
  `state='PENDING' AND next_attempt_at<=? AND ${RUN_COMMAND_UNOWNED_BIND_GUARD_SQL} AND ${RUN_COMMAND_TENANT_SCOPE_SQL}`;

/** run_command_outbox 一行的解码（单源：pg/store 各委托文件与 command-queue 共用，不再各持
 *  副本）；可空列按 DDL 如实还原为 null，租户与效果结果仅在非空时出现。 */
export const decodeRunCommandRow = (row: Record<string, unknown>): RunCommandMessage => ({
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
  ...(row.org_id === null || row.org_id === undefined ? {} : { tenantId: String(row.org_id) }),
  ...(row.effect_result === null || row.effect_result === undefined ? {} : { effectResult: String(row.effect_result) }),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

/** ack/retry 的契约没有时刻入参，updated_at 只作审计列记调用时刻，不参与调度判定。 */
const nowStamp = (): string => new Date().toISOString();

/** 入队一条运行命令，初始 state=PENDING、attempts=0、claim_epoch=0，next_attempt_at 取 createdAt
 *  （新消息立即可派）。带 tenantId 时先补意图列并按 buildCommandIntent 落意图七列（空/非法租户
 *  在此抛 COMMAND_INTENT_INVALID，即生产 bind 无租户拒绝）。idempotency_key 已存在时不再插行、
 *  返回 DUPLICATE；message_id 主键重复仍抛原始错误。不自带事务。副作用：新键插一行，重复键零
 *  写入。 */
export function runCommandEnqueue(db: PgConnection, record: RunCommandRecord): 'ENQUEUED' | 'DUPLICATE' {
  if (record.tenantId !== undefined) {
    ensureRunCommandIntentColumns(db);
    const intent = buildCommandIntent(record.tenantId, record);
    const result = db
      .prepare(
        `INSERT INTO run_command_outbox(message_id,kind,run_id,idempotency_key,payload_version,payload_digest,payload,
           state,attempts,next_attempt_at,claim_epoch,expected_revision,created_at,updated_at,
           org_id,entity_type,entity_id,action,action_version,intent_key,intent_hash)
         VALUES(?,?,?,?,?,?,?,'PENDING',0,?,0,?,?,?, ?,?,?,?,?,?,?)
         ON CONFLICT(idempotency_key) DO NOTHING`,
      )
      .run(
        record.messageId, record.kind, record.runId, record.idempotencyKey, record.payloadVersion,
        record.payloadDigest, record.payload, record.createdAt, record.expectedRevision, record.createdAt,
        record.createdAt, intent.tenantId, intent.entityType, intent.entityId, intent.action,
        intent.actionVersion, intent.intentKey, intent.intentHash,
      );
    return Number(result.changes) === 1 ? 'ENQUEUED' : 'DUPLICATE';
  }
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

/** 到期待派消息：PENDING 且到期（共用到期过滤片段含旧无归属 bind 禁令），按 created_at 升序取
 *  前 limit 条；没有返回空数组。只读（前置于意图列懒建，禁令列存在才可查询）。 */
export function runCommandDue(db: PgConnection, now: string, limit: number): RunCommandMessage[] {
  ensureRunCommandIntentColumns(db);
  const rows = db
    .prepare(
      `SELECT * FROM run_command_outbox WHERE ${RUN_COMMAND_DUE_FILTER_SQL} ORDER BY created_at, message_id LIMIT ?`,
    )
    .all(now, limit);
  return rows.map((row) => decodeRunCommandRow(row));
}

/** 认领一条消息：仅从 PENDING 认领（叠加旧无归属 bind 禁令），成功时 attempts+1、claim_epoch+1、
 *  写 claimed_by 与 claim_expires_at=now+leaseMs、state='CLAIMED'；返回认领后的消息。非 PENDING
 *  或不存在返回 undefined 且零写入。不自带事务。 */
export function runCommandClaim(
  db: PgConnection,
  messageId: string,
  claimedBy: string,
  now: string,
  leaseMs: number,
): RunCommandMessage | undefined {
  ensureRunCommandIntentColumns(db);
  const expiresAt = new Date(Date.parse(now) + leaseMs).toISOString();
  const result = db
    .prepare(
      `UPDATE run_command_outbox SET state='CLAIMED', claimed_by=?, claim_expires_at=?, attempts=attempts+1,
         claim_epoch=claim_epoch+1, updated_at=?
       WHERE message_id=? AND state='PENDING' AND ${RUN_COMMAND_UNOWNED_BIND_GUARD_SQL}
         AND ${RUN_COMMAND_TENANT_SCOPE_SQL}`,
    )
    .run(claimedBy, expiresAt, now, messageId);
  if (Number(result.changes) !== 1) return undefined;
  const row = db.prepare('SELECT * FROM run_command_outbox WHERE message_id=?').get(messageId);
  return row ? decodeRunCommandRow(row) : undefined;
}

/** 确认执行完成：仅当当前 state='CLAIMED' 且 claim_epoch 与认领时一致才置 DONE 并清空认领；
 *  返回是否改动一行。epoch 过期（被回收后再认领）返回 false 且零写入。不自带事务。 */
export function runCommandAck(db: PgConnection, messageId: string, claimEpoch: number): boolean {
  const result = db
    .prepare(
      `UPDATE run_command_outbox SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, updated_at=?
       WHERE message_id=? AND state='CLAIMED' AND claim_epoch=? AND ${RUN_COMMAND_TENANT_SCOPE_SQL}`,
    )
    .run(nowStamp(), messageId, claimEpoch);
  return Number(result.changes) === 1;
}

/** 失败重试：仅当 CLAIMED 且 epoch 一致才处理；attempts>=maxAttempts 置 DEAD，否则回 PENDING、
 *  写 next_attempt_at 与 last_error 并清空认领。返回最终状态；围栏不符返回 false 且零写入。
 *  不自带事务。 */
export function runCommandRetry(
  db: PgConnection,
  messageId: string,
  claimEpoch: number,
  nextAttemptAt: string,
  lastError: string,
  maxAttempts: number,
): 'PENDING' | 'DEAD' | false {
  const claimed = db
    .prepare(`SELECT attempts FROM run_command_outbox WHERE message_id=? AND state='CLAIMED' AND claim_epoch=?
       AND ${RUN_COMMAND_TENANT_SCOPE_SQL}`)
    .get(messageId, claimEpoch);
  if (!claimed) return false;
  if (Number(claimed.attempts) >= maxAttempts) {
    const dead = db
      .prepare(
        `UPDATE run_command_outbox SET state='DEAD', claimed_by=NULL, claim_expires_at=NULL, last_error=?,
           updated_at=?
         WHERE message_id=? AND state='CLAIMED' AND claim_epoch=? AND ${RUN_COMMAND_TENANT_SCOPE_SQL}`,
      )
      .run(lastError, nowStamp(), messageId, claimEpoch);
    return Number(dead.changes) === 1 ? 'DEAD' : false;
  }
  const retried = db
    .prepare(
      `UPDATE run_command_outbox SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, last_error=?,
         next_attempt_at=?, updated_at=?
       WHERE message_id=? AND state='CLAIMED' AND claim_epoch=? AND ${RUN_COMMAND_TENANT_SCOPE_SQL}`,
    )
    .run(lastError, nextAttemptAt, nowStamp(), messageId, claimEpoch);
  return Number(retried.changes) === 1 ? 'PENDING' : false;
}

/** 回收过期认领：state='CLAIMED' 且 claim_expires_at<now 的消息回到 PENDING、清空认领，
 *  返回回收条数。不自带事务。副作用：至多改回条数行。 */
export function runCommandReclaimExpired(db: PgConnection, now: string): number {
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
export function runCommandDead(db: PgConnection, kind: string, limit: number): RunCommandMessage[] {
  const rows = db
    .prepare("SELECT * FROM run_command_outbox WHERE state='DEAD' AND kind=? ORDER BY updated_at, message_id LIMIT ?")
    .all(kind, limit);
  return rows.map((row) => decodeRunCommandRow(row));
}

/** 某运行的全部命令消息，按 created_at、message_id 升序；没有返回空数组。只读。 */
export function runCommandList(db: PgConnection, runId: string): RunCommandMessage[] {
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

/** PLT-13 的 UNKNOWN 审计落点（导出给 command-queue 复用同一张表与同一种写法）：幂等性不可证
 *  且发件箱行插不进来（幂等键已被既有行占用）时，审计行按 message_id 覆盖式登记。 */
export function recordCommandUnknown(db: PgConnection, record: RunCommandRecord, reason: string): void {
  if (!db.migratedControlSchema) db.exec(COMMAND_OUTBOX_IDEMPOTENCY_UNKNOWNS_DDL);
  db.prepare(
    'INSERT INTO command_outbox_idempotency_unknowns(message_id, idempotency_key, reason, recorded_at) VALUES(?,?,?,?)'
    + ' ON CONFLICT (message_id) DO UPDATE SET idempotency_key=EXCLUDED.idempotency_key, reason=EXCLUDED.reason, recorded_at=EXCLUDED.recorded_at',
  ).run(record.messageId, record.idempotencyKey, reason, record.createdAt);
}

/** 带幂等证明的入队：空幂等键、或同键既有行的 payload_version/payload_digest 不一致 → UNKNOWN
 *  并审计（零入队）；同键同摘要 → DUPLICATE；否则正常入队。不自带事务。 */
export function runCommandEnqueueChecked(db: PgConnection, record: RunCommandRecord): IdempotencyVerdict {
  if (typeof record.idempotencyKey !== 'string' || record.idempotencyKey.trim() === '') {
    recordCommandUnknown(db, record, 'IDEMPOTENCY_KEY_MISSING');
    return { status: 'UNKNOWN', reason: 'IDEMPOTENCY_KEY_MISSING' };
  }
  const existing = db
    .prepare('SELECT payload_version, payload_digest FROM run_command_outbox WHERE idempotency_key=?')
    .get(record.idempotencyKey) as { payload_version?: unknown; payload_digest?: unknown } | undefined;
  if (existing !== undefined) {
    if (Number(existing.payload_version) === record.payloadVersion && String(existing.payload_digest) === record.payloadDigest) {
      return { status: 'DUPLICATE' };
    }
    recordCommandUnknown(db, record, 'IDEMPOTENCY_DIGEST_MISMATCH');
    return { status: 'UNKNOWN', reason: 'IDEMPOTENCY_DIGEST_MISMATCH' };
  }
  return runCommandEnqueue(db, record) === 'ENQUEUED' ? { status: 'ENQUEUED' } : { status: 'DUPLICATE' };
}

/** 某幂等键下记录过 UNKNOWN 的审计行；没有返回空数组。只读。 */
export function runCommandUnknowns(db: PgConnection, idempotencyKey: string): Array<{
  messageId: string; idempotencyKey: string; reason: string; recordedAt: string;
}> {
  if (!db.migratedControlSchema) db.exec(COMMAND_OUTBOX_IDEMPOTENCY_UNKNOWNS_DDL);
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
