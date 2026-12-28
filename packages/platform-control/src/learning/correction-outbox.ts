/** EL-11 决策证据 outbox 排水泵（PC→PK 跨服务投递的 PC 侧，契约见 DEV-PLAN §4.7/§4.9）。
 *  CR03 租约：complete/retry 必须携带本次认领的 (claimedBy, claimToken)，旧 token 迟到拒绝（CORRECTION_OUTBOX_LATE_RECEIPT）；
 *  attempts 只在真实失败（retry）递增，第 5 次实际失败转 DEAD；deliver 未装配只如实报 pending/dead，不伪造成功。
 *  EL11O1：空白 claim_token 不投递不结算；仅真实 deliver 失败（含异步 reject/非 Error）走 Retry 且原始错误不外泄；
 *  complete/retry 失败绝不二次结算，行留 CLAIMED 等 TTL 回池按幂等键重投；逐行隔离，批尾抛受控聚合错误。 */
import type { CorrectionDecisionOutboxMessage } from './correction-pg.js';

export interface CorrectionDecisionOutboxPort {
  /** 认领持有者 ownerRef 即行上落下的 claimedBy：complete/retry 必须原样携带它；缺省服务主体。 */
  clinicalCorrectionDecisionOutboxClaim(nowIso: string, limit: number, claimTtlMs: number, ownerRef?: string): readonly CorrectionDecisionOutboxMessage[];
  clinicalCorrectionDecisionOutboxComplete(messageId: string, claimedBy: string, claimToken: string): void;
  clinicalCorrectionDecisionOutboxRetry(messageId: string, claimedBy: string, claimToken: string, error: string, nextAttemptAt: string): void;
  clinicalCorrectionDecisionOutboxCounts(): { pending: number; delivered: number; dead: number };
}

/** deliver 合同保持原样：void 或 Promise<void>；仅有真实投递失败才走 Retry。 */
export type CorrectionDecisionOutboxDelivery = (message: CorrectionDecisionOutboxMessage) => void | Promise<void>;

export interface CorrectionDecisionOutboxDrainOptions {
  deliver?: CorrectionDecisionOutboxDelivery;
  limit?: number;
  now?: Date;
  claimTtlMs?: number;
  operatorRef?: string;
}

export interface CorrectionDecisionOutboxDrainResult {
  pending: number;
  delivered: number;
  retried: number;
  dead: number;
  deliverConfigured: boolean;
}

export type CorrectionOutboxDrainStage = 'CLAIM_TOKEN' | 'COMPLETE' | 'RETRY';
export type CorrectionOutboxDrainCode = 'INVALID_CLAIM_TOKEN' | 'CORRECTION_OUTBOX_LATE_RECEIPT' | 'SETTLEMENT_FAILED';
export interface CorrectionOutboxDrainFailure { messageId: string; stage: CorrectionOutboxDrainStage; code: CorrectionOutboxDrainCode; }

/** 批尾受控聚合错误：只回显 messageId/阶段/受控码，不回显原始错误/payload/令牌。 */
export class CorrectionOutboxDrainError extends Error {
  readonly code = 'CORRECTION_OUTBOX_DRAIN_FAILED';
  constructor(readonly failures: readonly CorrectionOutboxDrainFailure[]) {
    super(`CORRECTION_OUTBOX_DRAIN_FAILED:${failures.map((failure) => `${failure.stage}:${failure.code}`).join(',')}`);
    this.name = 'CorrectionOutboxDrainError';
  }
}

/** 受控投递失败码（与 correction-outbox-deliver 的封闭回执错误同源）：仅此类错误允许把受控码
 *  写进 outbox.lastError 便于排障（码后可带一个 TOKEN 形状的拒绝后缀）；其余原始错误一律收敛为
 *  DELIVERY_FAILED，绝不外泄原始文本/令牌。 */
const CONTROLLED_DELIVERY_FAILURE = /^(?:CORRECTION_OUTBOX_RECEIPT_INVALID|CORRECTION_OUTBOX_PAYLOAD_INVALID)(?::[A-Za-z0-9][A-Za-z0-9._:/-]{0,159})?$/;
function deliveryFailureCode(error: unknown): string {
  const text = error instanceof Error ? error.message : '';
  return CONTROLLED_DELIVERY_FAILURE.test(text) ? text : 'DELIVERY_FAILED';
}

const DEFAULT_LIMIT = 50;
const DEFAULT_CLAIM_TTL_MS = 60_000;
const RETRY_BASE_MS = 60_000;
const DEAD_ATTEMPTS = 5;
/** 认领缺省持有者：未指定 operatorRef 的排水泵与存储端口认领同一值。 */
export const DEFAULT_CORRECTION_OUTBOX_HOLDER = 'service:platform-control';

export function correctionDecisionOutboxRetryDelay(attempts: number, now = new Date()): string {
  return new Date(now.getTime() + RETRY_BASE_MS * 2 ** Math.max(0, attempts)).toISOString();
}

/** 结算异常归类为受控码（非 Error 安全，不回显原始文本/令牌）。 */
export function correctionOutboxSettlementCode(error: unknown): 'CORRECTION_OUTBOX_LATE_RECEIPT' | 'SETTLEMENT_FAILED' {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return code === 'CORRECTION_OUTBOX_LATE_RECEIPT' || text.includes('CORRECTION_OUTBOX_LATE_RECEIPT')
    ? 'CORRECTION_OUTBOX_LATE_RECEIPT'
    : 'SETTLEMENT_FAILED';
}

/** 单行隔离：无效 token 不投递不结算；deliver 失败只走 Retry（固定受控码）；complete 失败不转 Retry。 */
async function processClaimedRow(
  port: CorrectionDecisionOutboxPort, deliver: CorrectionDecisionOutboxDelivery, message: CorrectionDecisionOutboxMessage,
  holder: string, now: Date, failures: CorrectionOutboxDrainFailure[],
): Promise<'delivered' | 'retried' | 'none'> {
  const rawToken = message.claimToken;
  const claimToken = typeof rawToken === 'string' && rawToken.trim().length > 0 ? rawToken : undefined;
  if (claimToken === undefined) {
    failures.push({ messageId: message.messageId, stage: 'CLAIM_TOKEN', code: 'INVALID_CLAIM_TOKEN' });
    return 'none';
  }
  try {
    await deliver(message);
  } catch (error) {
    try {
      port.clinicalCorrectionDecisionOutboxRetry(
        message.messageId, holder, claimToken, deliveryFailureCode(error),
        correctionDecisionOutboxRetryDelay(message.attempts, now),
      );
    } catch (retryError) {
      failures.push({ messageId: message.messageId, stage: 'RETRY', code: correctionOutboxSettlementCode(retryError) });
      return 'none';
    }
    return message.attempts + 1 < DEAD_ATTEMPTS ? 'retried' : 'none';
  }
  try {
    port.clinicalCorrectionDecisionOutboxComplete(message.messageId, holder, claimToken);
  } catch (completeError) {
    failures.push({ messageId: message.messageId, stage: 'COMPLETE', code: correctionOutboxSettlementCode(completeError) });
    return 'none';
  }
  return 'delivered';
}

/** 排水泵：未装配只报真实计数；装配后逐行隔离投递，批尾有失败即抛受控聚合错误；正常路径返回原计数。 */
export async function drainClinicalCorrectionDecisionOutbox(
  port: CorrectionDecisionOutboxPort,
  options: CorrectionDecisionOutboxDrainOptions = {},
): Promise<CorrectionDecisionOutboxDrainResult> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const holder = options.operatorRef ?? DEFAULT_CORRECTION_OUTBOX_HOLDER;
  const before = port.clinicalCorrectionDecisionOutboxCounts();
  if (options.deliver === undefined) {
    return { pending: before.pending, delivered: 0, retried: 0, dead: before.dead, deliverConfigured: false };
  }
  // 认领持有者就是本次结算要携带的 claimedBy：行上落谁，complete/retry 就用谁。
  const claimed = port.clinicalCorrectionDecisionOutboxClaim(
    nowIso, options.limit ?? DEFAULT_LIMIT, options.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS, holder,
  );
  let delivered = 0;
  let retried = 0;
  const failures: CorrectionOutboxDrainFailure[] = [];
  for (const message of claimed) {
    const outcome = await processClaimedRow(port, options.deliver, message, holder, now, failures);
    if (outcome === 'delivered') delivered += 1;
    else if (outcome === 'retried') retried += 1;
  }
  if (failures.length > 0) throw new CorrectionOutboxDrainError(failures);
  const after = port.clinicalCorrectionDecisionOutboxCounts();
  return { pending: after.pending, delivered, retried, dead: after.dead, deliverConfigured: true };
}
