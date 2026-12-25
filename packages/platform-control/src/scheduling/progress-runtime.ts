/** EL-06 M1 纯决策运行时（无 I/O、无存储依赖）：有界退避、有效进展判定、心跳 fail-closed、
 *  终态降级判定、租约纪元与超期判定、死信人工批准重放门槛。
 *  生产持久实现在 pg/store/scheduler-progress.ts（scheduler_jobs / scheduler_job_attempts /
 *  scheduler_dead_letters / scheduler_outbox_dedup）；内存账本 ProgressLeaseStore 仅供既有单测，
 *  生产禁止内存兜底（DEV-PLAN EL-06：SCHEDULER_PROGRESS_V2 默认关，开即走 PG 持久实现）。
 *  本文件只承载可脱离 PG 单测的规则，便于在禁 PG 环境验证反例。 */
import { PlatformError } from '../registry.js';
import type { DeadLetterStatus } from './dead-letter.js';

export const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
export const DEFAULT_RETRY_MAX_DELAY_MS = 10 * 60_000;

/** 有界指数退避：attempt 从 1 计，delay = base * 2^(attempt-1)，封顶 maxDelayMs。
 *  入参非法抛 SCHEDULER_PROGRESS_RUNTIME_INVALID，不静默取 0。 */
export function boundedBackoffMs(
  attempt: number,
  baseDelayMs: number = DEFAULT_RETRY_BASE_DELAY_MS,
  maxDelayMs: number = DEFAULT_RETRY_MAX_DELAY_MS,
): number {
  const valid = (value: number, floor: number): value is number =>
    Number.isSafeInteger(value) && value >= floor;
  if (!valid(attempt, 1) || !valid(baseDelayMs, 0) || !valid(maxDelayMs, 0)) {
    throw new PlatformError(
      'SCHEDULER_PROGRESS_RUNTIME_INVALID',
      `boundedBackoffMs attempt=${String(attempt)} base=${String(baseDelayMs)} max=${String(maxDelayMs)}`,
    );
  }
  const shift = Math.min(attempt - 1, 30);
  return Math.min(baseDelayMs * 2 ** shift, maxDelayMs);
}

/** 进展指纹对照基准：作业行上最近一次确认的进展值。 */
export interface ProgressFingerprint {
  readonly progressDigest?: string | null;
  readonly artifactDigest?: string | null;
  readonly contributionCount?: number | null;
}

/** 上报负载：心跳不得携带；进展至少一项不同才有效。 */
export interface ProgressClaim {
  readonly progressDigest?: string;
  readonly artifactDigest?: string;
  readonly contributionCount?: number;
}

/** 有效进展判定：至少一项与现值不同才算进展；心跳不带进展字段时恒为 false（不得当进展）。 */
export function hasVerifiableProgress(prev: ProgressFingerprint, claim: ProgressClaim): boolean {
  const digestChanged = claim.progressDigest !== undefined && claim.progressDigest !== prev.progressDigest;
  const artifactChanged = claim.artifactDigest !== undefined && claim.artifactDigest !== prev.artifactDigest;
  const countChanged = claim.contributionCount !== undefined && claim.contributionCount !== prev.contributionCount;
  return digestChanged || artifactChanged || countChanged;
}

/** 心跳 fail-closed：任何进展字段混入心跳即拒（SCHEDULER_INPUT_INVALID），心跳只表示存活。
 *  收宽为 object 入参：未类型化的调用方混入进展字段也要在运行时被拒，而不只是类型层约束。 */
export function assertHeartbeatCarriesNoProgress(claim: object): void {
  const record = claim as Record<string, unknown>;
  if (record.progressDigest !== undefined || record.artifactDigest !== undefined || record.contributionCount !== undefined) {
    throw new PlatformError('SCHEDULER_INPUT_INVALID', 'heartbeat 不得携带 progressDigest/artifactDigest/contributionCount');
  }
}

/** 终态降级判定：无贡献或贡献全部失败 ⇒ DEGRADED（不得计入满足）；否则 COMPLETED。 */
export function decideTerminalForContributions(
  contributionCount: number,
  contributionFailures = 0,
): 'COMPLETED' | 'DEGRADED' {
  const valid = (value: number): value is number => Number.isSafeInteger(value) && value >= 0;
  if (!valid(contributionCount) || !valid(contributionFailures)) {
    throw new PlatformError('SCHEDULER_PROGRESS_RUNTIME_INVALID', `decideTerminal count=${String(contributionCount)} failures=${String(contributionFailures)}`);
  }
  return contributionCount <= 0 || contributionFailures >= contributionCount ? 'DEGRADED' : 'COMPLETED';
}

/** 租约纪元 CAS 判定：期望纪元给出且不等于当前即旧 worker 迟到写入。 */
export const isStaleEpoch = (currentEpoch: number, expectedEpoch: number | undefined): boolean =>
  expectedEpoch !== undefined && expectedEpoch !== currentEpoch;

/** 租约超期判定：无租约或到期时刻 <= now 视为过期（接管资格由 claim 侧统一裁决）。 */
export const isLeaseExpired = (leaseExpiresAtMs: number | null | undefined, nowMs: number): boolean =>
  leaseExpiresAtMs === null || leaseExpiresAtMs === undefined || leaseExpiresAtMs <= nowMs;

/** 死信重放审批凭据：不采信自由文本姓名——必须带可核对的 approvalRef，并经调用方注入的
 *  真实授权校验器（authorize，如服务层操作员主体+审计查询）确认，否则一律拒绝。 */
export interface DeadLetterReplayApproval {
  readonly approvedBy: string;
  readonly approvalRef?: string;
  readonly approvedAt?: string;
}

/** 死信重放门槛（EL-06 M2）：仅 PENDING_REPLAY、带非空审批人与 approvalRef、且授权校验器
 *  authorize 返回 true 才可重放；校验器缺席/拒绝、已重放、已驳回一律拒绝
 *  （不得仅采信非空姓名，禁止自动重放）。 */
export function canReplayDeadLetter(
  status: DeadLetterStatus,
  approval: DeadLetterReplayApproval | null | undefined,
  authorize: ((approval: DeadLetterReplayApproval) => boolean) | undefined,
): boolean {
  if (status !== 'PENDING_REPLAY') return false;
  if (typeof approveText(approval?.approvedBy) !== 'string') return false;
  if (typeof approveText(approval?.approvalRef) !== 'string') return false;
  if (typeof authorize !== 'function') return false;
  try {
    return authorize(approval as DeadLetterReplayApproval) === true;
  } catch {
    return false;
  }
}

const approveText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
