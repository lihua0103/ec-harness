/** 推理通道约定（设计 4.5 / 12.2 / D28）：推理服务须满足零留存、不用于训练；
 *  未核实或不满足时不得把原件送入推理通道，只能改用脱敏后的结构化输入。 */

export interface InferenceChannelAgreement {
  provider: string;
  /** 是否已核实零留存约定。 */
  zeroRetentionVerified: boolean;
  /** 是否已核实不用于训练。 */
  noTrainingVerified: boolean;
  /** 部署位置（如 on-prem / private-cloud / public-cloud）。 */
  deployment?: 'on-prem' | 'private-cloud' | 'public-cloud' | string;
  /** 传输加密与供应方审计安排是否已核实。 */
  transportEncrypted?: boolean;
  auditArrangement?: string;
}

export interface InferenceChannelDecision {
  allowOriginal: boolean;
  mode: 'ORIGINAL' | 'DESENSITIZED_STRUCTURED_INPUT';
  code: string;
  reasons: string[];
}

/** 原件是否允许进入推理通道；未核实的项一律按不满足处理。 */
export function evaluateInferenceChannel(agreement: InferenceChannelAgreement | undefined): InferenceChannelDecision {
  const reasons: string[] = [];
  if (!agreement) reasons.push('AGREEMENT_MISSING');
  else {
    if (!agreement.zeroRetentionVerified) reasons.push('ZERO_RETENTION_UNVERIFIED');
    if (!agreement.noTrainingVerified) reasons.push('NO_TRAINING_UNVERIFIED');
    if (agreement.transportEncrypted !== true) reasons.push('TRANSPORT_ENCRYPTION_UNVERIFIED');
    if (typeof agreement.auditArrangement !== 'string' || !agreement.auditArrangement.trim()) reasons.push('AUDIT_ARRANGEMENT_UNVERIFIED');
    if (typeof agreement.deployment !== 'string' || !agreement.deployment.trim()) reasons.push('DEPLOYMENT_UNVERIFIED');
  }
  if (reasons.length === 0) {
    return { allowOriginal: true, mode: 'ORIGINAL', code: 'INFERENCE_CHANNEL_VERIFIED', reasons: [] };
  }
  return {
    allowOriginal: false,
    mode: 'DESENSITIZED_STRUCTURED_INPUT',
    code: 'INFERENCE_CHANNEL_ORIGINAL_BLOCKED',
    reasons,
  };
}

/** 未核实或不满足时拒绝原件送入推理通道。 */
export function assertInferenceChannelAllowsOriginal(agreement: InferenceChannelAgreement | undefined): void {
  const decision = evaluateInferenceChannel(agreement);
  if (!decision.allowOriginal) {
    throw new Error(`INFERENCE_CHANNEL_ORIGINAL_BLOCKED:${decision.reasons.join(',')}`);
  }
}
