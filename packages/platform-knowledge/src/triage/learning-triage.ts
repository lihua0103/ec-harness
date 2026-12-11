/** KNW-30：学习个案分诊闸门纯函数内核。
 *
 *  只做判定，不 import 服务、存储、网络：
 *  - 授权的独立知识智能体按批准计划把个案分诊为八类结果之一；
 *  - 仅可迁移经验经去项目化、去重、独立检验与受众发布后才能供新 Run 采用；
 *  - 判定按固定顺序逐条检查，命中即返回稳定拒绝码，不抛异常。
 */

/** 个案分诊类别：八类互斥的分诊结果。 */
export type TriageCategory =
  | 'personal-preference'
  | 'project-exception'
  | 'business-judgment'
  | 'tool-template-defect'
  | 'scorer-defect'
  | 'transferable-experience'
  | 'undecided'
  | 'no-reuse';

/** 分诊决定：个案、类别、分诊主体与独立性、批准计划、依据和时间。 */
export interface TriageDecision {
  caseId: string;
  category: TriageCategory;
  decidedBy: { subject: string; independent: boolean };
  planId: string;
  reasons: readonly string[];
  at: string;
}

/** 分诊闸门拒绝码：每个码对应一种稳定拒绝原因。 */
export type TriageGateCode =
  | 'TRIAGE_CASE_ID_INVALID'
  | 'TRIAGE_NOT_AUTHORIZED'
  | 'TRIAGE_NOT_INDEPENDENT'
  | 'TRIAGE_PLAN_NOT_APPROVED';

/** 判断字符串去掉首尾空白后是否为空。
 *  @param value 待判断的字符串。
 *  @returns 空串或仅含空白时为 true。 */
function isBlank(value: string): boolean {
  return value.trim() === '';
}

/** 判定一份分诊决定能否被受理。
 *
 *  判定顺序：个案 ID 非空 → 分诊主体在授权清单内 → 分诊主体独立
 *  → 计划在已批准清单内。任何一步命中即返回该步的拒绝码。
 *
 *  @param input 分诊决定、授权主体清单与已批准计划清单。
 *  @returns 稳定拒绝码；全部通过时为 null。不抛异常。 */
export function validateTriageDecision(input: {
  decision: TriageDecision;
  authorizedSubjects: readonly string[];
  approvedPlanIds: readonly string[];
}): TriageGateCode | null {
  // ① 个案 ID 去首尾空白后不能为空。
  if (isBlank(input.decision.caseId)) return 'TRIAGE_CASE_ID_INVALID';
  // ② 分诊主体必须已被授权。
  if (!input.authorizedSubjects.includes(input.decision.decidedBy.subject)) return 'TRIAGE_NOT_AUTHORIZED';
  // ③ 分诊主体必须独立于被分诊个案。
  if (input.decision.decidedBy.independent !== true) return 'TRIAGE_NOT_INDEPENDENT';
  // ④ 分诊必须依据已批准计划。
  if (!input.approvedPlanIds.includes(input.decision.planId)) return 'TRIAGE_PLAN_NOT_APPROVED';
  // ⑤ 全部通过，可以受理。
  return null;
}

/** 采用资格：个案、分诊类别与可迁移抽象的四项发布前提。 */
export interface AdoptionEligibility {
  caseId: string;
  category: TriageCategory;
  deprojected: boolean;
  deduplicated: boolean;
  independentlyVerified: boolean;
  audiencePublished: boolean;
}

/** 采用闸门拒绝码：每个码对应一种稳定拒绝原因。 */
export type AdoptionGateCode =
  | 'TRIAGE_NOT_TRANSFERABLE'
  | 'TRIAGE_NOT_DEPROJECTED'
  | 'TRIAGE_NOT_DEDUPLICATED'
  | 'TRIAGE_NOT_INDEPENDENTLY_VERIFIED'
  | 'TRIAGE_AUDIENCE_UNPUBLISHED';

/** 判定一条分诊结果能否作为可迁移抽象供新 Run 采用。
 *
 *  判定顺序：类别为可迁移经验 → 已去项目化 → 已去重
 *  → 已独立检验 → 已向受众发布。任何一步命中即返回该步的拒绝码。
 *
 *  @param eligibility 采用资格。
 *  @returns 稳定拒绝码；全部通过时为 null。不抛异常。 */
export function adoptionGate(eligibility: AdoptionEligibility): AdoptionGateCode | null {
  // ① 只有可迁移经验可以进入采用通道。
  if (eligibility.category !== 'transferable-experience') return 'TRIAGE_NOT_TRANSFERABLE';
  // ② 必须已去除项目特有信息。
  if (eligibility.deprojected !== true) return 'TRIAGE_NOT_DEPROJECTED';
  // ③ 必须已与既有知识去重。
  if (eligibility.deduplicated !== true) return 'TRIAGE_NOT_DEDUPLICATED';
  // ④ 必须经过独立检验。
  if (eligibility.independentlyVerified !== true) return 'TRIAGE_NOT_INDEPENDENTLY_VERIFIED';
  // ⑤ 必须已向目标受众发布。
  if (eligibility.audiencePublished !== true) return 'TRIAGE_AUDIENCE_UNPUBLISHED';
  // ⑥ 全部通过，可以供新 Run 采用。
  return null;
}
