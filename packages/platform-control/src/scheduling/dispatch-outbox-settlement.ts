/** EL06J：dispatch outbox 围栏结算编排。
 *  - 认领批次用唯一随机 UUID 作 claimed_by（非权限凭据；审计 actor 仍是 principal.actorId）；
 *  - 所有结算分支（complete/retry/release/dead/park/重复抑制）都通过 OutboxSettlementPort 的同步事务围栏，
 *    在 message_id+CLAIMED+本拍 claimed_by 行锁内只做一次状态写与同步审计；
 *  - 原持有者失效返回 false（零写、不记成功），由端口在事务内留 OUTBOX_LATE_RECEIPT_REJECTED 审计；
 *  - 端口/审计抛错统一包装为 OutboxSettlementError，调用方必须原样上抛，禁止换分支二次结算。 */
import type { OutboxSettlementFence, OutboxSettlementPort } from '../store.js';

export const OUTBOX_DUPLICATE_SUPPRESSED = 'OUTBOX_DUPLICATE_SUPPRESSED';

/** 围栏或审计失败：已整体回滚，调用方不得继续走其它结算分支。 */
export class OutboxSettlementError extends Error {
  readonly code: string;

  constructor(code: string, detail?: string) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.name = 'OutboxSettlementError';
    this.code = code;
  }
}

/** 一条 dispatch outbox 消息在本拍认领中的结算目标（claimedBy 是本拍 UUID，不写入审计）。 */
export interface DispatchOutboxTarget {
  messageId: string;
  runId: string;
  claimedBy: string;
  actorId: string;
  attempts: number;
}

export type DispatchRedeliveryVerdict =
  | { outcome: 'cancelled'; reason: 'RUN_CANCELLED' }
  | { outcome: 'terminal'; reason: string }
  | { outcome: 'active'; reason: string };

/** 区分取消、已推进终态与仍可派发状态：QUEUED/STARTING/RUNNING（RunState 正式在途态）及既有
 *  IN_PROGRESS 优先判 active（在途不得 DONE/重复抑制，退避挂起等待推进）；
 *  CANCELLED/已请求取消给 RUN_CANCELLED（不冒充重复）；其余终态（含 UNKNOWN）给 RUN_TERMINAL_<state>。 */
export function classifyDispatchRedelivery(run: { state: string; cancelRequested?: boolean }): DispatchRedeliveryVerdict {
  if (run.state === 'QUEUED' || run.state === 'STARTING' || run.state === 'RUNNING' || run.state === 'IN_PROGRESS') {
    return { outcome: 'active', reason: `RUN_ACTIVE_${run.state}` };
  }
  if (run.cancelRequested === true || run.state === 'CANCELLED') return { outcome: 'cancelled', reason: 'RUN_CANCELLED' };
  return { outcome: 'terminal', reason: `RUN_TERMINAL_${run.state}` };
}

/** 重试/退避毫秒：指数退避并限制上限（attempts 为认领后的次数，最小按 1 计）。 */
export function outboxBackoffMs(attempts: number, baseMs: number, maxMs: number): number {
  const raw = Number.isFinite(attempts) ? Math.trunc(attempts) : 1;
  const exponent = Math.max(0, Math.min(10, raw - 1));
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

function runFenced(
  port: OutboxSettlementPort,
  target: DispatchOutboxTarget,
  action: (fence: OutboxSettlementFence) => void,
): boolean {
  try {
    return port.outboxSettleFenced(target.messageId, target.claimedBy, target.actorId, action);
  } catch (error) {
    if (error instanceof OutboxSettlementError) throw error;
    throw new OutboxSettlementError('OUTBOX_SETTLEMENT_FAILED', error instanceof Error ? error.message : String(error));
  }
}

/** 完成投递（已终态/取消/并发已推进），不写重复抑制审计。 */
export function settleOutboxComplete(port: OutboxSettlementPort, target: DispatchOutboxTarget): boolean {
  return runFenced(port, target, (fence) => {
    fence.complete();
  });
}

/** 真重复抑制：同事务置 DONE 并写 OUTBOX_DUPLICATE_SUPPRESSED（仅 messageId/runId/reason/attempts，无令牌/原文）。 */
export function settleOutboxDuplicateSuppressed(
  port: OutboxSettlementPort,
  target: DispatchOutboxTarget,
  reason: string,
): boolean {
  return runFenced(port, target, (fence) => {
    fence.complete();
    fence.audit(target.actorId, OUTBOX_DUPLICATE_SUPPRESSED, target.runId, {
      messageId: target.messageId,
      runId: target.runId,
      reason,
      attempts: target.attempts,
    });
  });
}

export function settleOutboxRetry(
  port: OutboxSettlementPort,
  target: DispatchOutboxTarget,
  error: string,
  nextAttemptAt: string,
): boolean {
  return runFenced(port, target, (fence) => {
    fence.retry(error, nextAttemptAt);
  });
}

export function settleOutboxRelease(port: OutboxSettlementPort, target: DispatchOutboxTarget, reason: string): boolean {
  return runFenced(port, target, (fence) => {
    fence.release(reason);
  });
}

export function settleOutboxDead(
  port: OutboxSettlementPort,
  target: DispatchOutboxTarget,
  error: string,
  extra?: (fence: OutboxSettlementFence) => void,
): boolean {
  return runFenced(port, target, (fence) => {
    fence.dead(error);
    extra?.(fence);
  });
}

export function settleOutboxPark(
  port: OutboxSettlementPort,
  target: DispatchOutboxTarget,
  reason: string,
  nextAttemptAt: string,
  extra?: (fence: OutboxSettlementFence) => void,
): boolean {
  return runFenced(port, target, (fence) => {
    fence.park(reason, nextAttemptAt);
    extra?.(fence);
  });
}
