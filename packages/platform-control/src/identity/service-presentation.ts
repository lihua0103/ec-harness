/** 服务间调用统一验身（IDN-04/IDN-06）：下游 knowledge/control 的服务调用只走这里。
 *
 *  基础判定复用 identity 的 verifyServicePresentation（可信上游、受众、用途授权/接受、
 *  有效期、委托主体），本模块在其上补齐控制面关心的三项：委托项目可见性、调用区域用途与
 *  撤回名单。判定是纯数据入、结论出；需要失败关闭的调用方用 assertServiceCallAllowed，
 *  它抛的 `SERVICE_PRESENTATION_ACCESS_DENIED` 在 HTTP 层按 403 落定。 */
import {
  verifyServicePresentation,
  type ServiceDenyCode,
  type ServicePresentation,
  type ServiceTrust,
} from '@ec-clinical/platform-identity/enterprise';
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';

/** 控制面在 identity 内核之上新增的拒绝码。 */
export type ServiceCallDenyCode =
  | ServiceDenyCode
  | 'SERVICE_REGION_MISMATCH'
  | 'SERVICE_PROJECT_NOT_VISIBLE'
  | 'SERVICE_DELEGATION_REVOKED';

/** 一次服务调用的附加约束；未给字段表示不额外限制。 */
export interface ServiceCallConstraints {
  /** 调用实际发生在哪个区域；与要求区域不符即拒。 */
  region?: string;
  /** 本入口要求调用落在哪个区域；未给时不校验区域。 */
  requiredRegion?: string;
  /** 委托主体可见的项目集合；委托带 projectId 且不在集合内即拒。 */
  visibleProjectIds?: readonly string[];
  /** 已撤回的主体（服务身份或被委托主体）；命中即拒，撤回后不再放行。 */
  revokedSubjects?: readonly string[];
}

/** 一次服务调用的完整输入。 */
export interface ServiceCallInput {
  presentation: ServicePresentation;
  trust: ServiceTrust;
  request: { purpose: string; at: string };
  constraints?: ServiceCallConstraints;
}

/** 调用判定：接受时带主体、委托与授权决策号，拒绝时给第一个失败码与同一决策号，
 *  两侧审计据此关联到同一次授权判定（IDN-04）。 */
export type ServiceCallDecision =
  | { accepted: true; subjectService: string; delegation: ServicePresentation['delegation']; decisionId: string }
  | { accepted: false; code: ServiceCallDenyCode; decisionId: string };

/** 授权决策号：对调用的事实（主体服务、受众、用途、时刻、委托主体与项目）取 sha256 前缀。
 *  同一输入重放得到同一决策号，供控制面与知识侧审计对齐；不同读者看到同一值。
 *  纯函数，不读时钟。 */
export function serviceCallDecisionIdOf(input: ServiceCallInput): string {
  const lines = [
    `subject:${input.presentation.subjectService}`,
    `audience:${input.presentation.audience}`,
    `purpose:${input.request.purpose}`,
    `at:${input.request.at}`,
    `delegation:${input.presentation.delegation?.subject ?? ''}`,
    `delegationKind:${input.presentation.delegation?.kind ?? ''}`,
    `project:${input.presentation.delegation?.projectId ?? ''}`,
  ].sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** 按固定顺序判定一次服务调用：先走 identity 内核，再查区域、委托项目可见性与撤回名单。
 *  纯函数，不读时钟、不写存储、不抛异常；每条结论都带授权决策号（IDN-04）。 */
export function verifyServiceCall(input: ServiceCallInput): ServiceCallDecision {
  const decisionId = serviceCallDecisionIdOf(input);
  const decision = verifyServicePresentation({
    presentation: input.presentation,
    trust: input.trust,
    request: input.request,
  });
  if (!decision.accepted) return { accepted: false, code: decision.code, decisionId };
  const delegation = decision.delegation;
  if (delegation === null) return { accepted: false, code: 'SERVICE_DELEGATION_SUBJECT_MISSING', decisionId };
  const constraints = input.constraints ?? {};
  if (
    constraints.requiredRegion !== undefined &&
    constraints.region !== constraints.requiredRegion
  ) {
    return { accepted: false, code: 'SERVICE_REGION_MISMATCH', decisionId };
  }
  const projectId = delegation.projectId;
  if (
    projectId !== undefined &&
    constraints.visibleProjectIds !== undefined &&
    !constraints.visibleProjectIds.includes(projectId)
  ) {
    return { accepted: false, code: 'SERVICE_PROJECT_NOT_VISIBLE', decisionId };
  }
  const revoked = constraints.revokedSubjects ?? [];
  if (
    revoked.includes(decision.subjectService) ||
    (delegation.subject.length > 0 && revoked.includes(delegation.subject))
  ) {
    return { accepted: false, code: 'SERVICE_DELEGATION_REVOKED', decisionId };
  }
  return { accepted: true, subjectService: decision.subjectService, delegation, decisionId };
}

/** 失败关闭入口：未通过即抛 `SERVICE_PRESENTATION_ACCESS_DENIED`（HTTP 403），detail 带拒绝码。 */
export function assertServiceCallAllowed(input: ServiceCallInput): Extract<ServiceCallDecision, { accepted: true }> {
  const decision = verifyServiceCall(input);
  if (!decision.accepted) {
    throw new PlatformError('SERVICE_PRESENTATION_ACCESS_DENIED', decision.code);
  }
  return decision;
}
