/** PostgreSQL 版运行命令发件箱的调度方法（runCommandDue / Claim / Ack / Retry / ReclaimExpired）：
 *  供 PgPlatformStore 一行委托；不自带事务（调用方按需包 transaction）。
 *
 *  W3 单源化：due/claim/reclaim 全部走 command-queue 的单源实体规则（实体串行出队、旧无归属
 *  bind 派发禁令、过期认领按 effect_result 结算，其中 claim 对无归属的历史行保留旧口径兜底，
 *  合法旧业务不受影响）；ack/retry 与共享合同模块（command-outbox-store.ts）共用同一 SQL，
 *  本文件不再持有多份解码与重复语句。 */
import { PgConnection } from '../pg-connection.js';
import { runCommandAck as runCommandAckShared, runCommandRetry as runCommandRetryShared } from '../../command-outbox-store.js';
import type { RunCommandMessage } from '../../command-outbox-store.js';
import { commandQueueClaim, commandQueueDue, commandQueueReclaimExpired } from './command-queue.js';

/** 到期待派消息：command-queue 单源实体规则（含旧无归属 bind 禁令与同实体先前未决阻塞）。
 *  合同说明见 command-queue.ts 同名函数。只读。 */
export function runCommandDue(conn: PgConnection, now: string, limit: number): RunCommandMessage[] {
  return commandQueueDue(conn, now, limit);
}

/** 认领一条消息：command-queue 单源实体规则（带归属行走锁 + 部分唯一索引兜底，无归属历史行
 *  旧口径兜底）。合同说明见 command-queue.ts 同名函数。 */
export function runCommandClaim(
  conn: PgConnection,
  messageId: string,
  claimedBy: string,
  now: string,
  leaseMs: number,
): RunCommandMessage | undefined {
  return commandQueueClaim(conn, messageId, claimedBy, now, leaseMs);
}

/** 确认执行完成：与共享合同模块同一 SQL（claim_epoch 围栏）。 */
export function runCommandAck(conn: PgConnection, messageId: string, claimEpoch: number): boolean {
  return runCommandAckShared(conn, messageId, claimEpoch);
}

/** 失败重试：与共享合同模块同一 SQL（attempts 预算与 epoch 围栏）。 */
export function runCommandRetry(
  conn: PgConnection,
  messageId: string,
  claimEpoch: number,
  nextAttemptAt: string,
  lastError: string,
  maxAttempts: number,
): 'PENDING' | 'DEAD' | false {
  return runCommandRetryShared(conn, messageId, claimEpoch, nextAttemptAt, lastError, maxAttempts);
}

/** 回收过期认领：command-queue 单源实体规则——效果结果已落的按结果结算不重投（APPLIED/SAME
 *  结 DONE、UNKNOWN 判 DEAD），未落结果的回 PENDING；返回处理的行数总数（结算与重派合计）。 */
export function runCommandReclaimExpired(conn: PgConnection, now: string): number {
  const result = commandQueueReclaimExpired(conn, now);
  return result.settledDone + result.settledDead + result.reclaimed;
}
