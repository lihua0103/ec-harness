/** 编排建议的控制面校验：编排者的匹配只是建议，是否执行由控制面裁决——
 *  计划修订未过期、证据引用必须存在（无依据的臆测不得替代操作）、工具在授权范围、
 *  会诊角色被允许、工具调用与会诊次数未到场景上限、token 预算未用尽；
 *  全部通过才返回 accepted，任一不过给出拒绝码，绝不抛错也不替编排者补做操作。 */
import type { OrchestratorProposal } from './proposal.js';

export type ProposalRejectionCode =
  | 'PROPOSAL_PLAN_REVISION_STALE'
  | 'PROPOSAL_EVIDENCE_MISSING'
  | 'PROPOSAL_TOOL_OUT_OF_SCOPE'
  | 'PROPOSAL_CONSULT_ROLE_NOT_ALLOWED'
  | 'PROPOSAL_CAP_EXCEEDED'
  | 'PROPOSAL_BUDGET_EXCEEDED';

export interface ProposalUsage {
  toolCalls: number;
  consults: number;
  tokensUsed: number;
}

export interface ProposalCaps {
  maxToolCalls: number;
  maxConsults: number;
  maxTokens: number;
}

export interface ProposalValidationContext {
  allowedTools: readonly string[];
  consultableRoles: readonly string[];
  evidenceExists: (ref: string) => boolean;
  currentPlanRevision: number;
  usage: ProposalUsage;
  caps: ProposalCaps;
}

export type ProposalVerdict =
  | { accepted: true }
  | { accepted: false; code: ProposalRejectionCode; detail: string };

type ProposalCheck = (proposal: OrchestratorProposal, context: ProposalValidationContext) => ProposalVerdict | undefined;

const rejected = (code: ProposalRejectionCode, detail: string): ProposalVerdict => ({ accepted: false, code, detail });

const revisionCheck: ProposalCheck = (proposal, context) => {
  if (proposal.expectedPlanRevision === context.currentPlanRevision) return undefined;
  return rejected('PROPOSAL_PLAN_REVISION_STALE',
    `期望计划修订 ${proposal.expectedPlanRevision}，但当前修订是 ${context.currentPlanRevision}`);
};

const evidenceCheck: ProposalCheck = (proposal, context) => {
  if (proposal.evidenceRefs.length === 0) {
    return rejected('PROPOSAL_EVIDENCE_MISSING', '证据引用为空：无依据的臆测不得替代操作');
  }
  const missing = proposal.evidenceRefs.filter((ref) => !context.evidenceExists(ref));
  if (missing.length > 0) {
    return rejected('PROPOSAL_EVIDENCE_MISSING', `证据引用不存在 ${missing.join(', ')}`);
  }
  return undefined;
};

/** kind 对应的授权字段与允许集合：只校验该类建议自身的范围，互不牵连。 */
const scopeCheck: ProposalCheck = (proposal, context) => {
  if (proposal.kind === 'tool-selection' && !context.allowedTools.includes(proposal.target.toolId ?? '')) {
    return rejected('PROPOSAL_TOOL_OUT_OF_SCOPE', `工具不在授权范围 ${proposal.target.toolId ?? '缺失'}`);
  }
  if (proposal.kind === 'consult' && !context.consultableRoles.includes(proposal.target.consultRoleId ?? '')) {
    return rejected('PROPOSAL_CONSULT_ROLE_NOT_ALLOWED', `会诊角色不允许 ${proposal.target.consultRoleId ?? '缺失'}`);
  }
  return undefined;
};

/** 每类建议只受自己那一项次数上限约束：到上限（下一次调用就会超出）即拒。 */
const capCheck: ProposalCheck = (proposal, context) => {
  if (proposal.kind === 'tool-selection' && context.usage.toolCalls >= context.caps.maxToolCalls) {
    return rejected('PROPOSAL_CAP_EXCEEDED', `工具调用已达场景上限 ${context.usage.toolCalls}/${context.caps.maxToolCalls}`);
  }
  if (proposal.kind === 'consult' && context.usage.consults >= context.caps.maxConsults) {
    return rejected('PROPOSAL_CAP_EXCEEDED', `会诊次数已达场景上限 ${context.usage.consults}/${context.caps.maxConsults}`);
  }
  return undefined;
};

const budgetCheck: ProposalCheck = (_proposal, context) => {
  if (context.usage.tokensUsed < context.caps.maxTokens) return undefined;
  return rejected('PROPOSAL_BUDGET_EXCEEDED', `token 预算已用尽 ${context.usage.tokensUsed}/${context.caps.maxTokens}`);
};

const PROPOSAL_CHECKS: readonly ProposalCheck[] = [
  revisionCheck,
  evidenceCheck,
  scopeCheck,
  capCheck,
  budgetCheck,
];

/** 控制面校验一条编排建议：按修订、证据、授权、上限、预算依次裁决，返回首个拒绝码，全过返回 accepted。 */
export function validateProposal(proposal: OrchestratorProposal, context: ProposalValidationContext): ProposalVerdict {
  for (const check of PROPOSAL_CHECKS) {
    const verdict = check(proposal, context);
    if (verdict !== undefined) return verdict;
  }
  return { accepted: true };
}
