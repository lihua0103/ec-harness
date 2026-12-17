/** PostgreSQL 版运行命令真实写回的 claim 围栏（command-effect）：apply 的副作用只允许被
 *  仍持有有效认领的执行者落地一次。调用方必须先开事务（conn.isTransaction 校验，事务外
 *  直接抛错）；本函数不自带事务，锁内复核与效果记录都落在调用方的同一事务里。
 *
 *  锁内复核（SELECT … FOR UPDATE 按 message_id 锁行，任一不符即返回 'FENCED' 且零写入、
 *  不执行 apply）：
 *  - 行存在、state='CLAIMED'、claim_epoch 与认领时一致（epoch 被回收再认领即围栏不符）；
 *  - claimed_by 与认领 worker 一致、claim_expires_at 未过期（TEXT 时刻字典序比较，与
 *    run-command.ts 同口径）；
 *  - 租户 org_id、entity_type='run'、entity_id=run_id、action、action_version、intent_key
 *    与 intent_hash 与 buildCommandIntent(tenantId, message) 重算结果逐一相符（租户只来自
 *    入参，不从命令正文推断；重算抛 COMMAND_INTENT_INVALID 也按围栏不符处理）；
 *  - 行上的 expected_revision 与 payload_digest 与认领到的消息一致（防行内容在认领后被改）。
 *
 *  复核通过后同步执行 apply，并把 effect_result=apply 结果、effect_epoch=claim_epoch 以
 *  CAS（effect_epoch IS NULL）写回；CAS 不命中抛错回滚。已记录且非 'UNKNOWN' 的结果在重投
 *  时直接原样返回（不重复执行 apply）；已记录 'UNKNOWN' 的行结果不明，不能按成功重放，
 *  返回 'FENCED'。 */
import type { PgConnection } from '../pg-connection.js';
import type { RunCommandMessage } from '../../command-outbox-store.js';
import { buildCommandIntent, type RunCommandIntent } from '../../run-command/command-intent.js';
import { PlatformError } from '../../registry.js';

/** 效果已记录但结果不明的哨兵：落库为 effect_result='UNKNOWN'，重投时不按成功重放。 */
const UNKNOWN_EFFECT = 'UNKNOWN';

/** ack/retry 的契约没有时刻入参，updated_at 只作审计列记调用时刻，不参与围栏判定。 */
const nowStamp = (): string => new Date().toISOString();

/** 可空 BIGINT 列经驱动回读为字符串，解码处统一 Number()（与 run-command.ts 同口径）。 */
const nullableNumber = (value: unknown): number | null =>
  (value === null || value === undefined ? null : Number(value));

/** 可空文本列：SQL NULL 映射为 null，其余转字符串。 */
const nullableText = (value: unknown): string | null =>
  (value === null || value === undefined ? null : String(value));

/** 行上的预期修订与消息预期修订的 null 安全比对（两者都可为 null）。 */
const sameExpectedRevision = (rowValue: unknown, messageValue: number | null): boolean =>
  nullableNumber(rowValue) === messageValue;

/** 在调用方事务内锁行并复核领取围栏，通过后执行 apply 并同事务 CAS 记录效果：
 *  - 复核失败 / 行缺失 / 已记录 'UNKNOWN' → 返回 'FENCED'，零写入、apply 不执行；
 *  - 已记录且 effect_epoch=claim_epoch → 原样返回已记录结果（重投幂等）；
 *  - 复核通过 → apply() 同步执行并返回其结果，apply 抛错原样抛出由调用方回滚；
 *  - CAS 写 effect_result/effect_epoch 不命中一行 → 抛 RUN_COMMAND_EFFECT_CAS_MISS 回滚。
 *  副作用：至多一次 run_command_outbox 行更新（effect_result/effect_epoch/updated_at）。 */
export function withCommandEffect(
  conn: PgConnection,
  message: RunCommandMessage,
  tenantId: string,
  apply: () => string,
): string | 'FENCED' {
  if (!conn.isTransaction) {
    throw new PlatformError(
      'RUN_COMMAND_EFFECT_OUTSIDE_TRANSACTION',
      'withCommandEffect requires the caller to open the transaction first: the fence lock, '
      + 'apply() and the effect CAS must share one transaction to keep write-back atomic with fencing.',
    );
  }
  const row = conn
    .prepare('SELECT * FROM run_command_outbox WHERE message_id=? FOR UPDATE')
    .get(message.messageId);
  if (row === undefined) return 'FENCED';
  if (String(row.state) !== 'CLAIMED') return 'FENCED';
  if (Number(row.claim_epoch) !== message.claimEpoch) return 'FENCED';
  if (nullableText(row.claimed_by) === null || nullableText(row.claimed_by) !== message.claimedBy) return 'FENCED';
  if (nullableText(row.claim_expires_at) === null || nullableText(row.claim_expires_at)! <= nowStamp()) return 'FENCED';

  // 意图重算：租户只来自入参；非法入参（空租户/空正文/非法版本修订）按围栏不符处理。
  let intent: RunCommandIntent;
  try {
    intent = buildCommandIntent(tenantId, message);
  } catch {
    return 'FENCED';
  }
  if (nullableText(row.org_id) !== intent.tenantId) return 'FENCED';
  if (String(row.entity_type) !== intent.entityType) return 'FENCED';
  if (String(row.entity_id) !== intent.entityId) return 'FENCED';
  if (String(row.action) !== intent.action) return 'FENCED';
  if (Number(row.action_version) !== intent.actionVersion) return 'FENCED';
  if (String(row.intent_key) !== intent.intentKey) return 'FENCED';
  if (String(row.intent_hash) !== intent.intentHash) return 'FENCED';
  if (!sameExpectedRevision(row.expected_revision, message.expectedRevision)) return 'FENCED';
  if (String(row.payload_digest) !== message.payloadDigest) return 'FENCED';

  // 已记录效果：非 UNKNOWN 且同代次 → 重投直接返原结果；UNKNOWN 结果不明不能按成功重放；
  // 其余（他代次记录）按围栏不符处理。三种情况都零写入、apply 不执行。
  const recordedEffect = nullableText(row.effect_result);
  if (recordedEffect !== null) {
    if (recordedEffect === UNKNOWN_EFFECT) return 'FENCED';
    if (nullableNumber(row.effect_epoch) === message.claimEpoch) return recordedEffect;
    return 'FENCED';
  }

  const result = apply();
  const updated = conn
    .prepare(
      `UPDATE run_command_outbox SET effect_result=?, effect_epoch=?, updated_at=?
       WHERE message_id=? AND state='CLAIMED' AND claim_epoch=? AND effect_epoch IS NULL`,
    )
    .run(result, message.claimEpoch, nowStamp(), message.messageId, message.claimEpoch);
  if (Number(updated.changes) !== 1) {
    throw new PlatformError(
      'RUN_COMMAND_EFFECT_CAS_MISS',
      `effect CAS missed for message_id=${message.messageId} claim_epoch=${message.claimEpoch}: `
      + 'throwing to roll back the caller transaction; the effect must not be half-recorded.',
    );
  }
  return result;
}
