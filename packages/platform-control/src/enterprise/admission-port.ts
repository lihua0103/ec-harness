/** PLT-12：控制面侧的真实准入端口（把 platform-identity 的七门判定接成知识消费可用的端口）。
 *
 *  未配置任何运行许可或证据时一律拒绝并给出稳定原因——「未配置即拒」是默认语义，
 *  不能因为没接线就放行。七门证据由 target-environment 取证注入，本模块不伪造。 */
import {
  decideRealUserAdmission,
  type AdmissionGrant,
  type AdmissionSubject,
  type GateEvidence,
} from '@ec-clinical/platform-identity/enterprise';

/** 与知识包 `CrossRegionAdmissionPort` 结构兼容的准入端口（不跨包 import 该类型，避免加重依赖）。 */
export type KnowledgeAdmissionPort = (input: {
  orgId?: string;
  region?: string;
  decisionDomain?: string;
  targetRegion?: string;
}) => { admitted: boolean; refusal?: string };

export interface SevenGateAdmissionInput {
  grants: readonly AdmissionGrant[];
  evidence: readonly GateEvidence[];
  subject: AdmissionSubject;
  now: () => number;
}

/** 七门准入端口：每次调用按当前许可与证据重新裁定；未配置时拒绝原因为 ADMISSION_NO_GRANT。 */
export function createSevenGateAdmissionPort(input: SevenGateAdmissionInput): KnowledgeAdmissionPort {
  return () => {
    const decision = decideRealUserAdmission({
      grants: input.grants,
      evidence: input.evidence,
      subject: input.subject,
      now: input.now(),
    });
    if (decision.admitted) return { admitted: true };
    return {
      admitted: false,
      refusal: `ADMISSION_DENIED:${decision.reasons.join(',')}`,
    };
  };
}

/** 未配置任何许可时的默认端口：拒绝并说明原因，绝不默认放行。 */
export function createUnconfiguredAdmissionPort(): KnowledgeAdmissionPort {
  return () => ({
    admitted: false,
    refusal: 'ADMISSION_DENIED:ADMISSION_NO_GRANT',
  });
}
