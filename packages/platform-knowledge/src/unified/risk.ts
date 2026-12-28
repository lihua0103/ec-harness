/** 知识风险分层（设计 §4.1 / D-06）：按误用后果判断，缺省保守 CLINICAL_JUDGMENT；
 *  只能升级不能降级；降为 LOW 仅限 operator 带依据或 validator 验证通过；
 *  模型/自动触发不得自报 LOW。分级归属与复核时限待专家签核（SG-08）。 */
export type RiskTier = 'LOW' | 'CLINICAL_JUDGMENT' | 'HIGH';

export const DEFAULT_RISK_TIER: RiskTier = 'CLINICAL_JUDGMENT';

const RANK: Record<RiskTier, number> = { LOW: 0, CLINICAL_JUDGMENT: 1, HIGH: 2 };

export function isRiskTier(value: unknown): value is RiskTier {
  return value === 'LOW' || value === 'CLINICAL_JUDGMENT' || value === 'HIGH';
}

/** 写入时确定初始风险档：缺省保守 CLINICAL_JUDGMENT；只有显式 HIGH 可提升，LOW 不被自动采纳。 */
export function initialRiskTier(requested: unknown): RiskTier {
  return requested === 'HIGH' ? 'HIGH' : DEFAULT_RISK_TIER;
}

export interface RiskAdjustmentRequest {
  readonly next: RiskTier;
  readonly channel: 'operator' | 'validator' | 'model' | 'auto';
  readonly basis?: string;
  readonly validationPassed?: boolean;
}

/** 风险调整：升级总是允许；降级仅 operator 带依据或 validator 验证通过；其余保持原档。 */
export function applyRiskTier(current: RiskTier, request: RiskAdjustmentRequest): RiskTier {
  if (RANK[request.next] > RANK[current]) return request.next;
  if (RANK[request.next] === RANK[current]) return current;
  if (request.channel === 'operator' && typeof request.basis === 'string' && request.basis.trim().length > 0) {
    return request.next;
  }
  if (request.channel === 'validator' && request.validationPassed === true) return request.next;
  return current;
}
