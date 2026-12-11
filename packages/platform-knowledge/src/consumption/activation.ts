/** KNW-11：业务裁定激活层级纯函数内核。
 *
 *  只做判定，不 import 服务、存储、网络：
 *  - 业务裁定通道只接受具名业务负责人的 A1 决定，决定必须绑定用途、对象范围、
 *    依据、复评条件、受众与可选有效期；
 *  - 工具回归或技术覆盖通过都不足以激活修订，缺少业务裁定时修订仍是候选；
 *  - 判定按固定顺序逐条检查，命中即返回稳定拒绝码，不抛异常。
 */

import type { ActivationDecision, RevisionLifecycle } from './license.js';

/** 业务激活请求：业务裁定的层级、决定人、自主等级与决定绑定信息。 */
export interface BusinessActivationRequest {
  tier: 'PROJECT_DECISION' | 'BUSINESS_REVIEW';
  decidedBy: string;
  autonomyLevel: 'A0' | 'A1' | 'A2' | 'A3';
  purpose: string;
  objectScope: readonly string[];
  basis: readonly string[];
  reevaluateWhen: string;
  audience: readonly string[];
  validUntil?: string;
}

/** 业务激活拒绝码：每个码对应一种稳定拒绝原因。 */
export type ActivationDenyCode =
  | 'ACTIVATION_TIER_INVALID'
  | 'ACTIVATION_OWNER_MISSING'
  | 'ACTIVATION_REQUIRES_A1'
  | 'ACTIVATION_SCOPE_INCOMPLETE'
  | 'ACTIVATION_AUDIENCE_MISSING'
  | 'ACTIVATION_VALIDITY_INVALID';

/** 业务激活结果：通过时带规范化激活决定，否则只带稳定拒绝码。 */
export type ActivationResult = { ok: true; activation: ActivationDecision } | { ok: false; code: ActivationDenyCode };

/** 判断字符串去掉首尾空白后是否为空。
 *  @param value 待判断的字符串。
 *  @returns 空串或仅含空白时为 true。 */
function isBlank(value: string): boolean {
  return value.trim() === '';
}

/** 判定一份业务激活请求能否形成激活决定。
 *
 *  判定顺序：层级合法 → 具名负责人存在 → 自主等级为 A1 → 用途与范围完整
 *  → 受众存在 → 有效期可解析。任何一步命中即返回该步的拒绝码；
 *  通过时决定人取去掉首尾空白后的名字。
 *
 *  @param request 业务激活请求。
 *  @returns `ok: true` 时带激活决定；否则返回稳定拒绝码。不抛异常。 */
export function decideActivation(request: BusinessActivationRequest): ActivationResult {
  // ① 只能走项目裁定或业务复核两个层级。
  if (request.tier !== 'PROJECT_DECISION' && request.tier !== 'BUSINESS_REVIEW') {
    return { ok: false, code: 'ACTIVATION_TIER_INVALID' };
  }
  // ② 必须有具名业务负责人；缺失即待裁定。
  const decidedBy = request.decidedBy.trim();
  if (decidedBy === '') return { ok: false, code: 'ACTIVATION_OWNER_MISSING' };
  // ③ 只有 A1 决定可以激活业务裁定。
  if (request.autonomyLevel !== 'A1') return { ok: false, code: 'ACTIVATION_REQUIRES_A1' };
  // ④ 用途、对象范围、依据与复评条件必须完整。
  if (
    isBlank(request.purpose) ||
    request.objectScope.length === 0 ||
    request.basis.length === 0 ||
    isBlank(request.reevaluateWhen)
  ) {
    return { ok: false, code: 'ACTIVATION_SCOPE_INCOMPLETE' };
  }
  // ⑤ 决定必须声明受众。
  if (request.audience.length === 0) return { ok: false, code: 'ACTIVATION_AUDIENCE_MISSING' };
  // ⑥ 带有效期时必须可解析。
  if (request.validUntil !== undefined && Number.isNaN(Date.parse(request.validUntil))) {
    return { ok: false, code: 'ACTIVATION_VALIDITY_INVALID' };
  }
  // ⑦ 全部通过，按请求字段形成激活决定。
  return {
    ok: true,
    activation: {
      tier: request.tier,
      decidedBy,
      purpose: request.purpose,
      objectScope: request.objectScope,
      basis: request.basis,
      reevaluateWhen: request.reevaluateWhen,
      validUntil: request.validUntil,
    },
  };
}

/** 判断激活决定在某一时刻是否已失效。
 *  @param activation 激活决定。
 *  @param at 判定时刻的 ISO 时间字符串。
 *  @returns validUntil 存在且 at 晚于它时为 true；无有效期或无法比较时为 false。 */
export function isActivationExpired(activation: ActivationDecision, at: string): boolean {
  if (activation.validUntil === undefined) return false;
  return Date.parse(at) > Date.parse(activation.validUntil);
}

/** 由业务激活结果推导修订的下一个生命周期。
 *  @param current 当前生命周期。
 *  @param input 业务激活结果。
 *  @returns WITHDRAWN 与 ACTIVE 保持不变；激活通过后为 ACTIVE；其余仍为 CANDIDATE。 */
export function nextLifecycle(current: RevisionLifecycle, input: { activation: ActivationResult }): RevisionLifecycle {
  if (current === 'WITHDRAWN') return 'WITHDRAWN';
  if (current === 'ACTIVE') return 'ACTIVE';
  if (input.activation.ok) return 'ACTIVE';
  return 'CANDIDATE';
}
