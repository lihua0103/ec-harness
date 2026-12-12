/** FAL-07 到期等待策略：决定包 / 派发等待到期后如何处置的显式枚举与纯函数裁决。
 *
 *  需求口径（需求 :331）：到期必须按等待策略处置，绝不默认通过。四种策略都有明确出口：
 *  - ESCALATE：到期升级到下一级路由（ladder 首项；ladder 为空则转阻塞）；
 *  - EXPIRE_BLOCKED：到期标记阻塞，不通过、不派发；
 *  - RETURN_TO_OWNER：到期退回发起人；
 *  - HOLD_WITH_DEADLINE：到期后继续等待，但只有一段硬截止窗口，窗口耗尽同样转阻塞。
 *
 *  本模块是纯函数：不持服务、不碰存储、不读系统时钟；validUntil / now 都由调用方给。
 *  返回值里没有「通过」这个动作——任何策略在任何时点都不可能返回放行。
 */
import { PlatformError } from '../registry.js';

/** 四种等待策略（枚举，必选其一；调用方不得省略，也不存在默认放行）。 */
export const WAIT_POLICIES = ['ESCALATE', 'EXPIRE_BLOCKED', 'RETURN_TO_OWNER', 'HOLD_WITH_DEADLINE'] as const;
export type WaitPolicyName = (typeof WAIT_POLICIES)[number];

/** 裁决动作：唯一「继续等待」出口是 CONTINUE_WAITING（有效期之内），其余出口都不放行。 */
export const WAIT_POLICY_ACTIONS = [
  'CONTINUE_WAITING',
  'ESCALATE',
  'EXPIRE_BLOCKED',
  'RETURN_TO_OWNER',
  'HOLD_WITH_DEADLINE',
] as const;
export type WaitPolicyAction = (typeof WAIT_POLICY_ACTIONS)[number];

/** HOLD_WITH_DEADLINE 的硬截止窗口：到期后再等一天，之后一律转阻塞（不允许无限挂起）。 */
export const HOLD_WINDOW_SECONDS = 24 * 60 * 60;

/** 裁决入参：validUntil 为包/派发的有效期（闭区间，与 decision-package-flow.assertNotDue 同口径）。 */
export interface WaitPolicyDecisionInput {
  validUntil: string;
  now: string;
  policy: WaitPolicyName;
  /** 升级阶梯：按「下一级 → 更高一级」顺序排列的路由标识；ESCALATE 取首项。 */
  escalationLadder?: readonly string[];
}

/** 裁决结果：action 必为五个动作之一；ESCALATE 带 nextRoute，HOLD_WITH_DEADLINE 带硬截止 deadline。 */
export interface WaitPolicyDecision {
  action: WaitPolicyAction;
  nextRoute?: string;
  deadline?: string;
  reason: string;
}

const toEpochMs = (value: string, field: string): number => {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new PlatformError('WAIT_POLICY_TIME_INVALID', `${field}=${value}`);
  return parsed;
};

const isWaitPolicyName = (value: unknown): value is WaitPolicyName =>
  WAIT_POLICIES.some((candidate) => candidate === value);

/** 到期判定：now 达到 validUntil 即算到期（闭区间），有效期之内只返回 CONTINUE_WAITING。 */
export function applyWaitPolicy(input: WaitPolicyDecisionInput): WaitPolicyDecision {
  if (!isWaitPolicyName(input.policy)) {
    throw new PlatformError('WAIT_POLICY_UNKNOWN', String(input.policy));
  }
  const validUntilMs = toEpochMs(input.validUntil, 'validUntil');
  const nowMs = toEpochMs(input.now, 'now');
  if (nowMs < validUntilMs) {
    return { action: 'CONTINUE_WAITING', reason: 'WAITING_WITHIN_VALIDITY' };
  }
  switch (input.policy) {
    case 'ESCALATE': {
      const nextRoute = input.escalationLadder?.[0];
      if (nextRoute === undefined || nextRoute === '') {
        return { action: 'EXPIRE_BLOCKED', reason: 'NO_ESCALATION_ROUTE' };
      }
      return { action: 'ESCALATE', nextRoute, reason: 'ESCALATED_ON_EXPIRY' };
    }
    case 'EXPIRE_BLOCKED':
      return { action: 'EXPIRE_BLOCKED', reason: 'EXPIRED_BLOCKED' };
    case 'RETURN_TO_OWNER':
      return { action: 'RETURN_TO_OWNER', reason: 'EXPIRED_RETURN_TO_OWNER' };
    case 'HOLD_WITH_DEADLINE': {
      const deadlineMs = validUntilMs + HOLD_WINDOW_SECONDS * 1000;
      if (nowMs >= deadlineMs) {
        return { action: 'EXPIRE_BLOCKED', reason: 'HOLD_DEADLINE_REACHED' };
      }
      return {
        action: 'HOLD_WITH_DEADLINE',
        deadline: new Date(deadlineMs).toISOString(),
        reason: 'EXPIRED_HOLD_WITH_DEADLINE',
      };
    }
  }
}
