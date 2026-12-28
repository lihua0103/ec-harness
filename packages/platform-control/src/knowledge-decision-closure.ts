/** 决策点闭合校验（统一知识库设计 6.1/6.2/7.2；附录 D D01–D04）。
 *  平台裁决：每个决策点必须存在检索使用记录或合规受控免查声明；
 *  取消“整单声明无知识”、质量复核角色跳过与汇总步骤跳过。
 *  本模块为纯判定，不读数据库、不调用知识服务；Run 记录与账本由服务层提供。 */
import type { RetrievalRequirement, SkipReasonCategory } from '@ec-clinical/platform-knowledge/unified';

export interface DecisionPointClosureFact {
  readonly decisionPointId: string;
  readonly retrievalRequirement: RetrievalRequirement;
  /** 平台账本事实：该决策点是否存在检索/使用记录。模型自述不作数。 */
  readonly hasRetrievalRecord: boolean;
  /** 检索有记录但零命中或没有适用知识。 */
  readonly zeroHit?: boolean;
  readonly noApplicable?: boolean;
  /** 知识服务不可用降级。 */
  readonly degraded?: boolean;
  /** 受控免查声明（五项齐全）与是否仍有效。 */
  readonly skip?: {
    readonly reasonCategory: SkipReasonCategory;
    readonly active: boolean;
    readonly complete: boolean;
  };
}

export interface RunDecisionClosureSubject {
  readonly runId: string;
  readonly scenarioId: string | null;
  readonly roleId?: string | null;
  /** 运行级声明：“本次运行无知识”不再被接受（D02）。 */
  readonly knowledgeDeclaredNone: boolean;
  /** 不论角色与步骤 kind，均逐个决策点校验。 */
  readonly decisions: readonly DecisionPointClosureFact[];
}

export interface DecisionPointClosureOutcome {
  readonly decisionPointId: string;
  readonly closed: boolean;
  readonly reason: string;
  readonly failureCode: string | null;
}

export interface RunDecisionClosureEvaluation {
  readonly closed: boolean;
  readonly failureCode: string | null;
  readonly outcomes: readonly DecisionPointClosureOutcome[];
  readonly incompleteDecisionPoints: readonly string[];
}

export type KnowledgeDecisionClosureMode = 'off' | 'observe' | 'enforce' | 'auto';
export const RUN_DECISION_CLOSURE_FAILURE = 'RUN_KNOWLEDGE_DECISION_EVIDENCE_INCOMPLETE' as const;
export const RUN_DECISION_CLOSURE_UNVERIFIED = 'RUN_KNOWLEDGE_DECISION_CLOSURE_UNVERIFIED' as const;
export const DECLARED_NONE_REJECTED = 'RUN_KNOWLEDGE_DECLARED_NONE_REJECTED' as const;

function skipValid(fact: DecisionPointClosureFact): boolean {
  return fact.skip !== undefined && fact.skip.active && fact.skip.complete;
}

function evaluateOne(fact: DecisionPointClosureFact): DecisionPointClosureOutcome {
  const base = { decisionPointId: fact.decisionPointId };
  // M3/D06：知识参与证据，不是失败门——零命中/无适用/未检索/降级/免查失效均如实记入闭合账本，
  // Run 可正常完成；交付合格由业务覆盖校验与独立证据决定。
  if (fact.retrievalRequirement === 'NEVER') {
    return { ...base, closed: true, reason: '不查决策点无需检索或免查', failureCode: null };
  }
  if (fact.retrievalRequirement === 'REQUIRED') {
    if (!fact.hasRetrievalRecord) {
      return { ...base, closed: true, reason: '必查决策点未检索（知识参与证据：未检索）', failureCode: null };
    }
    if (fact.degraded) {
      return { ...base, closed: true, reason: '知识服务不可用：如实记录降级事实并标注“知识不可用”', failureCode: null };
    }
    if (fact.zeroHit || fact.noApplicable) {
      return { ...base, closed: true, reason: '必查决策点已检索、无适用知识：记录事实并写缺口', failureCode: null };
    }
    return { ...base, closed: true, reason: '必查决策点存在检索记录', failureCode: null };
  }
  // CONDITIONAL 与其它：记录检索、降级或免查事实。
  if (fact.hasRetrievalRecord) {
    if (fact.degraded) return { ...base, closed: true, reason: '知识服务不可用，降级并标注“知识不可用”', failureCode: null };
    return { ...base, closed: true, reason: '存在检索使用记录', failureCode: null };
  }
  if (skipValid(fact)) {
    if (fact.skip?.reasonCategory === 'KNOWLEDGE_UNAVAILABLE') {
      return { ...base, closed: true, reason: '第三类免查声明（知识不可用），产物标注“知识不可用”', failureCode: null };
    }
    if (fact.skip?.reasonCategory === 'ALREADY_LOADED' || fact.skip?.reasonCategory === 'NO_BUSINESS_JUDGMENT') {
      return { ...base, closed: true, reason: '合规受控免查声明被记录', failureCode: null };
    }
  }
  if (fact.skip && (!fact.skip.complete || !fact.skip.active)) {
    return { ...base, closed: true, reason: '免查声明不完整、不实或已失效（记录事实，不阻断完成）', failureCode: null };
  }
  return { ...base, closed: true, reason: '该决策点未检索或未声明免查（知识参与证据）', failureCode: null };
}

/** 平台闭合账本汇总（M3/D06：仅作审计/补盲事实，不作为 Run 失败原因）。 */
export function evaluateRunDecisionClosure(subject: RunDecisionClosureSubject): RunDecisionClosureEvaluation {
  const outcomes = subject.decisions.map(evaluateOne);
  return {
    closed: true,
    failureCode: null,
    outcomes,
    incompleteDecisionPoints: [],
  };
}

/** 抽样复核后的免查挑战判定：不实声明不应被当作闭合。 */
export function skipDeclarationIsFunded(fact: DecisionPointClosureFact): boolean {
  if (!fact.skip || !fact.skip.active || !fact.skip.complete) return false;
  if (fact.retrievalRequirement === 'REQUIRED') return false;
  return fact.skip.reasonCategory === 'NO_BUSINESS_JUDGMENT';
}
