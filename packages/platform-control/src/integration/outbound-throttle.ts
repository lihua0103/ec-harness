/** ENT-05：连接器出站节流（令牌桶，按连接器独立）。
 *
 *  出站写入不是「能连就能打」：每个连接器有独立的出站速率上限与突发额度，超限的入队被拒绝并
 *  返回可重试等待时间，调用方据此退避，而不是把对端打满或无限重试。
 *  口径：
 *  - 窗口内匀速补充令牌（limitPerWindow / windowMs），突发额度 = burst（缺省同 limitPerWindow）；
 *  - 每个连接器独立计数，互不挤占；
 *  - 时钟注入（毫秒），同一输入序列结果确定，便于测试；
 *  - acquire 只在放行时扣令牌；拒绝不改状态（可原样重试）。
 *  进程内状态：单写者控制面下足够；多进程部署由各进程各自的额度保守约束，不会放宽上限。
 */
import { PlatformError } from '../registry.js';

/** 出站节流参数：窗口、窗口内允许次数、突发额度。 */
export interface OutboundThrottleOptions {
  /** 每个窗口允许的出站次数（必须为正整数）。 */
  limitPerWindow: number;
  /** 窗口长度（毫秒，正整数）。 */
  windowMs: number;
  /** 突发额度（正整数，缺省等于 limitPerWindow）。 */
  burst?: number;
}

/** 放行/拒绝结论：拒绝时给出建议等待毫秒数（>0）。 */
export type OutboundThrottleVerdict =
  | { allowed: true; remaining: number }
  | { allowed: false; retryAfterMs: number };

/** 节流端口。 */
export interface OutboundThrottle {
  acquire(connectorId: string, atMs: number): OutboundThrottleVerdict;
  /** 只读：当前可用令牌数（不足时按 0 返回）。 */
  remaining(connectorId: string, atMs: number): number;
}

/** 默认参数：每分钟 60 次、突发 10 次。 */
export const DEFAULT_OUTBOUND_THROTTLE: OutboundThrottleOptions = { limitPerWindow: 60, windowMs: 60_000, burst: 10 };

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/** 创建令牌桶节流：参数非法即抛 INTEGRATION_THROTTLE_INVALID（不静默降级成不限速）。 */
export function createOutboundThrottle(options: OutboundThrottleOptions = DEFAULT_OUTBOUND_THROTTLE): OutboundThrottle {
  const limit = options.limitPerWindow;
  const windowMs = options.windowMs;
  const burst = options.burst ?? options.limitPerWindow;
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(windowMs) || windowMs < 1
    || !Number.isSafeInteger(burst) || burst < 1) {
    throw new PlatformError('INTEGRATION_THROTTLE_INVALID');
  }
  const refillPerMs = limit / windowMs;
  const buckets = new Map<string, Bucket>();
  const bucketOf = (connectorId: string, atMs: number): Bucket => {
    const existing = buckets.get(connectorId);
    if (existing === undefined) {
      const created: Bucket = { tokens: burst, updatedAt: atMs };
      buckets.set(connectorId, created);
      return created;
    }
    const elapsed = Math.max(0, atMs - existing.updatedAt);
    existing.tokens = Math.min(burst, existing.tokens + elapsed * refillPerMs);
    existing.updatedAt = Math.max(existing.updatedAt, atMs);
    return existing;
  };
  return {
    acquire(connectorId: string, atMs: number): OutboundThrottleVerdict {
      const bucket = bucketOf(connectorId, atMs);
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        return { allowed: true, remaining: Math.floor(bucket.tokens) };
      }
      const retryAfterMs = Math.max(1, Math.ceil((1 - bucket.tokens) / refillPerMs));
      return { allowed: false, retryAfterMs };
    },
    remaining(connectorId: string, atMs: number): number {
      return Math.floor(bucketOf(connectorId, atMs).tokens);
    },
  };
}

/** 超限即抛 INTEGRATION_RATE_LIMITED（detail = 建议等待毫秒），调用方必须退避而不是重试打满。 */
export function assertWithinOutboundLimit(
  throttle: OutboundThrottle,
  connectorId: string,
  atMs: number,
): { remaining: number } {
  const verdict = throttle.acquire(connectorId, atMs);
  if (!verdict.allowed) throw new PlatformError('INTEGRATION_RATE_LIMITED', String(verdict.retryAfterMs));
  return { remaining: verdict.remaining };
}
