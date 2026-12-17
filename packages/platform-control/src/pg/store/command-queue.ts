/** W3 生产命令队列（command-queue）：run_command_outbox 上的租户意图层，due/claim/reclaim 的
 *  单源实体规则出处。带租户的入队按 buildCommandIntent 拆 (intentKey, intentHash) 随行落库；
 *  到期出队按 org+type+id 实体串行——同实体前一条未决（PENDING/CLAIMED，含重试中的 PENDING，
 *  或 effect_result='UNKNOWN' 的 DEAD）阻塞后面的出队；认领用行锁 UPDATE 叠加 CLAIMED 部分
 *  唯一索引兜底防并发（无归属历史行按旧口径兜底认领，合法旧业务不受影响）；过期认领回收时
 *  效果结果已落的按结果结算不重投。收 PgConnection 参数，供 PgPlatformStore 一行委托；不自带
 *  事务。
 *
 *  与共享合同模块（command-outbox-store.ts）的分工：那边承载两路共用的 DDL 与 SQL 片段、单源
 *  行解码与 PENDING 意图入队的 INSERT 语句；本文件做入队判定（同键重复兼容、异摘要/异 hash
 *  明确抛冲突）与调度结算。 */
import { PgConnection } from '../pg-connection.js';
import {
  RUN_COMMAND_DUE_FILTER_SQL,
  RUN_COMMAND_TENANT_SCOPE_SQL,
  RUN_COMMAND_UNOWNED_BIND_GUARD_SQL,
  decodeRunCommandRow,
  ensureRunCommandIntentColumns,
  runCommandEnqueue as runCommandEnqueueShared,
} from '../../command-outbox-store.js';
import type { RunCommandMessage, RunCommandRecord } from '../../command-outbox-store.js';
import { buildCommandIntent, type RunCommandIntent } from '../../run-command/command-intent.js';
import { PlatformError } from '../../registry.js';

/** ack/retry/结算的契约没有时刻入参，updated_at 只作审计列记调用时刻，不参与调度判定。 */
const nowStamp = (): string => new Date().toISOString();

/** 同键异文/异 hash 共用的拒绝码：幂等证明与意图一致性都不成立时明确抛出，不做静默判定。 */
const INTENT_CONFLICT = 'RUN_COMMAND_INTENT_CONFLICT';

/** 带租户意图的入队判定。ENQUEUED 新意图入队；DUPLICATE 幂等兼容（同幂等键同正文，或同意图
 *  同 hash 的重发，仅原行效果已明的才折叠）；UNKNOWN 幂等键缺失——落一行 state='DEAD' 且
 *  effect_result='UNKNOWN' 的队列行阻塞同实体；原行 effect_result='UNKNOWN'（副作用结果不明）
 *  的重发如实回 UNKNOWN 不折为 DUPLICATE。同意图异 hash、同幂等键异摘要一律抛
 *  RUN_COMMAND_INTENT_CONFLICT（明确冲突，绝不以 UNKNOWN 或重复名义吞掉）；空/非法租户在
 *  buildCommandIntent 处抛 COMMAND_INTENT_INVALID（生产 bind 无租户拒绝）。PENDING 插行复用
 *  共享合同的同一 INSERT。 */
export type CommandQueueVerdict =
  | { status: 'ENQUEUED' }
  | { status: 'DUPLICATE' }
  | { status: 'UNKNOWN'; reason: 'IDEMPOTENCY_KEY_MISSING' | 'EFFECT_UNKNOWN' };

/** 幂等键缺失时的 UNKNOWN 队列行：意图七列照落，effect_result='UNKNOWN'、state='DEAD'、
 *  last_error 记原因。idempotency_key NOT NULL，缺失以原文（可能空串）入列，重复空串由唯一
 *  索引兜底为不插行。 */
const insertUnknownRow = (conn: PgConnection, intent: RunCommandIntent, record: RunCommandRecord): void => {
  conn
    .prepare(
      `INSERT INTO run_command_outbox(message_id,kind,run_id,idempotency_key,payload_version,payload_digest,payload,
         state,attempts,next_attempt_at,claim_epoch,last_error,expected_revision,created_at,updated_at,
         org_id,entity_type,entity_id,action,action_version,intent_key,intent_hash,effect_result)
       VALUES(?,?,?,?,?,?,?,'DEAD',0,?,0,?,?,?,?, ?,?,?,?,?,?,?,'UNKNOWN')
       ON CONFLICT(idempotency_key) DO NOTHING`,
    )
    .run(
      record.messageId, record.kind, record.runId, typeof record.idempotencyKey === 'string' ? record.idempotencyKey : '',
      record.payloadVersion, record.payloadDigest, record.payload, record.createdAt, 'IDEMPOTENCY_KEY_MISSING',
      record.expectedRevision, record.createdAt, record.createdAt, intent.tenantId, intent.entityType,
      intent.entityId, intent.action, intent.actionVersion, intent.intentKey, intent.intentHash,
    );
};

/** 带租户意图入队一条命令；判定细则见 CommandQueueVerdict。副作用：至多插一行（PENDING 或
 *  UNKNOWN 的 DEAD 行），重发幂等零写入。 */
export function commandQueueEnqueue(
  conn: PgConnection,
  tenantId: string,
  record: RunCommandRecord,
): CommandQueueVerdict {
  ensureRunCommandIntentColumns(conn);
  const intent = buildCommandIntent(tenantId, record);
  // 同意图键已存在：同 hash 是重发（幂等；UNKNOWN 行的重发如实回 UNKNOWN），异 hash 明确拒绝。
  const sameIntent = conn
    .prepare(`SELECT intent_hash, effect_result FROM run_command_outbox WHERE intent_key=?
       AND ${RUN_COMMAND_TENANT_SCOPE_SQL}`)
    .get(intent.intentKey) as { intent_hash?: unknown; effect_result?: unknown } | undefined;
  if (sameIntent !== undefined) {
    if (String(sameIntent.intent_hash) !== intent.intentHash) {
      throw new PlatformError(INTENT_CONFLICT, `${INTENT_CONFLICT}: intent_key matches a different payload hash`);
    }
    if (sameIntent.effect_result === 'UNKNOWN') return { status: 'UNKNOWN', reason: 'IDEMPOTENCY_KEY_MISSING' };
    return { status: 'DUPLICATE' };
  }
  // 幂等证明：键缺失 → UNKNOWN 队列行阻塞同实体；同键异摘要 → 明确抛冲突（兼容的只有同键同文）。
  if (typeof record.idempotencyKey !== 'string' || record.idempotencyKey.trim() === '') {
    insertUnknownRow(conn, intent, record);
    return { status: 'UNKNOWN', reason: 'IDEMPOTENCY_KEY_MISSING' };
  }
  const sameKey = conn
    .prepare(`SELECT payload_version, payload_digest, effect_result FROM run_command_outbox WHERE idempotency_key=?
       AND ${RUN_COMMAND_TENANT_SCOPE_SQL}`)
    .get(record.idempotencyKey) as { payload_version?: unknown; payload_digest?: unknown; effect_result?: unknown } | undefined;
  if (sameKey !== undefined) {
    if (Number(sameKey.payload_version) !== record.payloadVersion || String(sameKey.payload_digest) !== record.payloadDigest) {
      throw new PlatformError(INTENT_CONFLICT, `${INTENT_CONFLICT}: idempotency key matches a different payload digest`);
    }
    // 副作用结果不明的原行不被折为 DUPLICATE：如实回 UNKNOWN，不入队、不覆盖原行（同实体阻塞照旧）。
    if (sameKey.effect_result === 'UNKNOWN') return { status: 'UNKNOWN', reason: 'EFFECT_UNKNOWN' };
    return { status: 'DUPLICATE' };
  }
  // 新键新意图：PENDING 入队（INSERT 与共享合同同一语句）；intent_key 唯一索引兜底并发同键。
  // 入参租户显式带进 record，共享合同才走带 org_id/意图七列的 INSERT（租户只来自本函数入参）。
  return runCommandEnqueueShared(conn, { ...record, tenantId }) === 'ENQUEUED' ? { status: 'ENQUEUED' } : { status: 'DUPLICATE' };
}

/** 同实体先前未决的阻塞片段（含重试中的 PENDING、CLAIMED、UNKNOWN 的 DEAD）：命令按
 *  created_at、message_id 先后计，前者未决时后者不出队。NULL 归属的旧行永不参与（等值比
 *  较对 NULL 不成立）。 */
const RUN_COMMAND_ENTITY_BLOCKED_SQL = `AND NOT EXISTS (
        SELECT 1 FROM run_command_outbox earlier
        WHERE (earlier.state IN ('PENDING','CLAIMED') OR (earlier.state='DEAD' AND earlier.effect_result='UNKNOWN'))
          AND earlier.org_id = run_command_outbox.org_id
          AND earlier.entity_type = run_command_outbox.entity_type
          AND earlier.entity_id = run_command_outbox.entity_id
          AND (earlier.created_at < run_command_outbox.created_at
            OR (earlier.created_at = run_command_outbox.created_at AND earlier.message_id < run_command_outbox.message_id))
      )`;

/** 到期出队（实体串行）：共用到期过滤片段（含旧无归属 bind 禁令），叠加同实体先前未决阻塞，
 *  按 org_id、entity_type、entity_id、created_at、message_id 升序取前 limit 条；无归属旧行按
 *  created_at 序排在最后，合法旧业务照常出队。没有返回空数组。只读（前置于意图列懒建）。 */
export function commandQueueDue(conn: PgConnection, now: string, limit: number): RunCommandMessage[] {
  ensureRunCommandIntentColumns(conn);
  const rows = conn
    .prepare(
      `SELECT * FROM run_command_outbox WHERE ${RUN_COMMAND_DUE_FILTER_SQL}
       ${RUN_COMMAND_ENTITY_BLOCKED_SQL}
       ORDER BY org_id, entity_type, entity_id, created_at, message_id LIMIT ?`,
    )
    .all(now, limit) as Array<Record<string, unknown>>;
  return rows.map(decodeRunCommandRow);
}

/** 认领守卫：同实体已有别的 CLAIMED 行，或更早序的同实体行仍 PENDING 未决时不得认领——前者
 *  与 CLAIMED 部分唯一索引 (org_id,entity_type,entity_id) 同口径，后者补齐实体串行（早序未决
 *  阻塞后续，越过 due 直呼 claim 也不放行）。NULL 归属的旧行不参与（等值比较对 NULL 不成立），
 *  旧口径兜底认领不受影响。带归属与旧口径两条 UPDATE 共用。 */
const RUN_COMMAND_ENTITY_CLAIM_GUARD_SQL = `AND NOT EXISTS (
        SELECT 1 FROM run_command_outbox other
        WHERE other.message_id<>run_command_outbox.message_id
          AND other.org_id = run_command_outbox.org_id
          AND other.entity_type = run_command_outbox.entity_type
          AND other.entity_id = run_command_outbox.entity_id
          AND (other.state='CLAIMED'
            OR (other.state='PENDING'
              AND (other.created_at < run_command_outbox.created_at
                OR (other.created_at = run_command_outbox.created_at
                  AND other.message_id < run_command_outbox.message_id))))
      )`;

/** 认领 UPDATE 的唯一收口：并发输家撞 (org_id,entity_type,entity_id) 的 CLAIMED 部分唯一索引
 *  （SQLSTATE 23505）时写入已被约束整体拒绝，按认领失败返回 undefined 不向调用方抛错；
 *  其余错误原样上抛。 */
const claimRowOrUndefined = (get: () => Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
  try {
    return get();
  } catch (error) {
    if ((error as { code?: unknown }).code === '23505') return undefined;
    throw error;
  }
};

/** 认领一条命令：带归属行仅从 PENDING 认领，且同实体没有别的 CLAIMED、没有更早序的同实体
 *  PENDING 未决行，成功时 attempts+1、claim_epoch+1、写 claimed_by 与 claim_expires_at=
 *  now+leaseMs、state='CLAIMED'；行锁 UPDATE 串行化同一实体的并发认领，残余竞态由
 *  (org_id,entity_type,entity_id) 的 CLAIMED 部分唯一索引兜底——输家按认领失败返回 undefined，
 *  零写入不抛错。无归属历史行按共享合同旧口径兜底认领（叠加旧无归属 bind 禁令与同一认领
 *  守卫），合法旧业务不受实体规则影响。不满足返回 undefined 且零写入。不自带事务。 */
export function commandQueueClaim(
  conn: PgConnection,
  messageId: string,
  claimedBy: string,
  now: string,
  leaseMs: number,
): RunCommandMessage | undefined {
  ensureRunCommandIntentColumns(conn);
  const expiresAt = new Date(Date.parse(now) + leaseMs).toISOString();
  const owned = claimRowOrUndefined(() =>
    conn
      .prepare(
        `UPDATE run_command_outbox SET state='CLAIMED', claimed_by=?, claim_expires_at=?, attempts=attempts+1,
           claim_epoch=claim_epoch+1, updated_at=?
         WHERE message_id=? AND state='PENDING'
           AND org_id IS NOT NULL AND entity_type IS NOT NULL AND entity_id IS NOT NULL
           AND ${RUN_COMMAND_TENANT_SCOPE_SQL}
           ${RUN_COMMAND_ENTITY_CLAIM_GUARD_SQL}
         RETURNING *`,
      )
      .get(claimedBy, expiresAt, now, messageId) as Record<string, unknown> | undefined,
  );
  if (owned) return decodeRunCommandRow(owned);
  const legacy = claimRowOrUndefined(() =>
    conn
      .prepare(
        `UPDATE run_command_outbox SET state='CLAIMED', claimed_by=?, claim_expires_at=?, attempts=attempts+1,
           claim_epoch=claim_epoch+1, updated_at=?
         WHERE message_id=? AND state='PENDING' AND ${RUN_COMMAND_UNOWNED_BIND_GUARD_SQL}
           AND ${RUN_COMMAND_TENANT_SCOPE_SQL}
           ${RUN_COMMAND_ENTITY_CLAIM_GUARD_SQL}
         RETURNING *`,
      )
      .get(claimedBy, expiresAt, now, messageId) as Record<string, unknown> | undefined,
  );
  return legacy ? decodeRunCommandRow(legacy) : undefined;
}

/** 结算一条已认领命令的效果结果：已确认的 APPLIED/SAME 置 DONE 并把 claim_epoch 记入
 *  effect_epoch 做围栏；其余取值（含 CONFLICT/RUN_NOT_*）不在本函数结算，调用方走 retry 留痕。
 *  围栏不符（epoch 过期被回收再认领）返回 false 且零写入。不自带事务。 */
export function commandQueueSettle(
  conn: PgConnection,
  messageId: string,
  claimEpoch: number,
  effectResult: 'APPLIED' | 'SAME',
): boolean {
  const result = conn
    .prepare(
      `UPDATE run_command_outbox SET state='DONE', effect_result=?, effect_epoch=?, claimed_by=NULL,
         claim_expires_at=NULL, updated_at=?
       WHERE message_id=? AND state='CLAIMED' AND claim_epoch=? AND ${RUN_COMMAND_TENANT_SCOPE_SQL}`,
    )
    .run(effectResult, claimEpoch, nowStamp(), messageId, claimEpoch);
  return Number(result.changes) === 1;
}

/** 过期认领的回收计数：settledDone/settledDead 为按已落效果结果结算的条数（不重投），
 *  reclaimed 为回到 PENDING 等待重派的条数。 */
export interface CommandQueueReclaimResult {
  settledDone: number;
  settledDead: number;
  reclaimed: number;
}

/** 回收过期认领：效果结果已落的按结果结算不重投——APPLIED/SAME 结 DONE、UNKNOWN 判 DEAD；
 *  未落效果结果的照旧回 PENDING（重试预算不动）。三步各返回改动条数，执行顺序保证已结算的
 *  行不会被第三步重复回收。 */
export function commandQueueReclaimExpired(conn: PgConnection, now: string): CommandQueueReclaimResult {
  ensureRunCommandIntentColumns(conn);
  const done = conn
    .prepare(
      `UPDATE run_command_outbox SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, updated_at=?
       WHERE state='CLAIMED' AND claim_expires_at<? AND effect_result IN ('APPLIED','SAME')
         AND ${RUN_COMMAND_TENANT_SCOPE_SQL}`,
    )
    .run(now, now);
  const dead = conn
    .prepare(
      `UPDATE run_command_outbox SET state='DEAD', claimed_by=NULL, claim_expires_at=NULL, updated_at=?
       WHERE state='CLAIMED' AND claim_expires_at<? AND effect_result='UNKNOWN'
         AND ${RUN_COMMAND_TENANT_SCOPE_SQL}`,
    )
    .run(now, now);
  const rest = conn
    .prepare(
      `UPDATE run_command_outbox SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, updated_at=?
       WHERE state='CLAIMED' AND claim_expires_at<? AND ${RUN_COMMAND_TENANT_SCOPE_SQL}`,
    )
    .run(now, now);
  return {
    settledDone: Number(done.changes),
    settledDead: Number(dead.changes),
    reclaimed: Number(rest.changes),
  };
}
