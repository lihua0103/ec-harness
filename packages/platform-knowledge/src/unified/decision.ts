/** 决策点模型（设计 6.1/6.2/6.7）：触发判定、受控免查声明与闭合校验。
 *  触发判定只依赖上下文与决策点声明，不访问数据库（表 23：95 分位 50ms 内，只读声明）。
 *  闭合由平台裁决：存在检索记录，或存在合规的受控免查声明；模型自述不能代替校验。 */
import type {
  ClosureVerdict,
  DecisionPointDeclaration,
  DecisionStatus,
  SkipDeclaration,
  SkipReasonCategory,
} from './types.js';
import { nonEmpty } from './types.js';

export const SKIP_REASON_CATEGORIES: readonly SkipReasonCategory[] = Object.freeze([
  'NO_BUSINESS_JUDGMENT', 'ALREADY_LOADED', 'KNOWLEDGE_UNAVAILABLE',
]);

export class DecisionPointError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'DecisionPointError';
  }
}

export interface TriggerContext {
  /** 知识服务是否可用（纯上下文事实，不查库）。 */
  serviceAvailable?: boolean;
  /** 模型对当前是否存在需要知识支撑的业务判断的意图。 */
  businessJudgment?: boolean;
  /** 模型显式意图：检索或免查。 */
  modelIntent?: 'SEARCH' | 'SKIP';
  /** 本次运行已加载的知识条目标识（用于“所需知识已在本次运行中加载”的免查理由）。 */
  loadedKnowledgeIds?: readonly string[];
}

export interface TriggerPlan {
  action: 'SEARCH' | 'SKIP' | 'NONE' | 'DEGRADE';
  requirement: DecisionPointDeclaration['retrievalRequirement'];
  /** 免查/降级时需要留下的受控声明字段（决策点标识由调用方补全）。 */
  skipDraft?: {
    reasonCategory: SkipReasonCategory;
    basis: string;
    effectiveScope: string;
    expiryCondition: string;
  };
  reason: string;
}

/** M3/D06：不再拒绝整单声明；每个决策点按知识参与证据如实记录，不作为 Run 失败原因。 */

/** 步骤 1–2（设计表 13）：纯函数触发判定，不查库。 */
export function evaluateDecisionTrigger(point: DecisionPointDeclaration, context: TriggerContext = {}): TriggerPlan {
  const available = context.serviceAvailable !== false;
  if (point.retrievalRequirement === 'NEVER') {
    return { action: 'NONE', requirement: 'NEVER', reason: '程序性或状态性步骤，不发起检索' };
  }
  if (!available) {
    return {
      action: 'DEGRADE',
      requirement: point.retrievalRequirement,
      skipDraft: {
        reasonCategory: 'KNOWLEDGE_UNAVAILABLE',
        basis: context.modelIntent === 'SKIP' ? 'decision-context' : 'knowledge-service-unavailable',
        effectiveScope: `decision-point:${point.id}`,
        expiryCondition: 'knowledge-service-restored',
      },
      reason: '知识服务不可用，按第三类免查声明降级',
    };
  }
  if (point.retrievalRequirement === 'REQUIRED') {
    // 必查决策点直接进入检索；模型意图不能使它跳过，也不允许免查。
    return { action: 'SEARCH', requirement: 'REQUIRED', reason: '必查决策点必须检索' };
  }
  // CONDITIONAL：由 Harness 根据上下文判断；不检索时必须留下受控免查声明。
  const wantsSearch = context.modelIntent === 'SEARCH'
    || (context.modelIntent !== 'SKIP' && context.businessJudgment === true);
  if (wantsSearch) {
    return { action: 'SEARCH', requirement: 'CONDITIONAL', reason: '情境判定需要知识支撑' };
  }
  if (context.loadedKnowledgeIds && context.loadedKnowledgeIds.length > 0) {
    return {
      action: 'SKIP',
      requirement: 'CONDITIONAL',
      skipDraft: {
        reasonCategory: 'ALREADY_LOADED',
        basis: `loaded:${context.loadedKnowledgeIds.slice(0, 20).join(',')}`,
        effectiveScope: `run-loaded:${context.loadedKnowledgeIds.slice(0, 20).join(',')}`,
        expiryCondition: 'knowledge-binding-or-release-change',
      },
      reason: '所需知识已在本次运行中加载',
    };
  }
  return {
    action: 'SKIP',
    requirement: 'CONDITIONAL',
    skipDraft: {
      reasonCategory: 'NO_BUSINESS_JUDGMENT',
      basis: 'current-step-has-no-business-judgment',
      effectiveScope: 'current-step',
      expiryCondition: 'knowledge-binding-or-release-change',
    },
    reason: '情境判定确认当前步骤没有业务判断',
  };
}

export interface SkipDeclarationInput {
  decisionPointId?: string;
  reasonCategory: unknown;
  basis: unknown;
  effectiveScope: unknown;
  expiryCondition: unknown;
}

/** 受控免查声明校验：五项齐全、理由类别限定为三类；必查决策点不允许免查。 */
export function validateSkipDeclaration(
  point: DecisionPointDeclaration,
  declaration: SkipDeclarationInput,
): { reasonCategory: SkipReasonCategory; basis: string; effectiveScope: string; expiryCondition: string } {
  if (point.retrievalRequirement === 'REQUIRED' && declaration.reasonCategory !== 'KNOWLEDGE_UNAVAILABLE') {
    throw new DecisionPointError('KNOWLEDGE_REQUIRED_DECISION_POINT_CANNOT_SKIP', `必查决策点 ${point.id} 不允许免查`);
  }
  if (point.retrievalRequirement === 'NEVER') {
    throw new DecisionPointError('KNOWLEDGE_NEVER_DECISION_POINT_NO_SKIP', `不查决策点 ${point.id} 无需免查声明`);
  }
  if (declaration.decisionPointId !== undefined && declaration.decisionPointId !== point.id) {
    throw new DecisionPointError('KNOWLEDGE_SKIP_DECLARATION_INVALID', '免查声明的决策点标识不符');
  }
  if (point.retrievalRequirement === 'REQUIRED' && declaration.reasonCategory !== 'KNOWLEDGE_UNAVAILABLE') {
    throw new DecisionPointError('KNOWLEDGE_REQUIRED_DECISION_POINT_CANNOT_SKIP', `必查决策点 ${point.id} 不允许免查`);
  }
  if (typeof declaration.reasonCategory !== 'string'
      || !SKIP_REASON_CATEGORIES.includes(declaration.reasonCategory as SkipReasonCategory)) {
    throw new DecisionPointError('KNOWLEDGE_SKIP_DECLARATION_INVALID', '免查理由类别非法（仅限三种）');
  }
  if (!nonEmpty(declaration.basis) || !nonEmpty(declaration.effectiveScope) || !nonEmpty(declaration.expiryCondition)) {
    throw new DecisionPointError('KNOWLEDGE_SKIP_DECLARATION_INVALID', '免查声明五项内容必须齐全');
  }
  const reasonCategory = declaration.reasonCategory as SkipReasonCategory;
  if (reasonCategory === 'ALREADY_LOADED' && !/loaded|knowledge|已加载|知识/i.test(declaration.basis)) {
    throw new DecisionPointError('KNOWLEDGE_SKIP_DECLARATION_INVALID', 'ALREADY_LOADED 须给出已加载知识的依据');
  }
  return {
    reasonCategory,
    basis: declaration.basis.trim(),
    effectiveScope: declaration.effectiveScope.trim(),
    expiryCondition: declaration.expiryCondition.trim(),
  };
}

export interface ClosureInput {
  point: DecisionPointDeclaration;
  /** 该决策点是否存在检索/使用记录（平台账本事实，不是模型自述）。 */
  hasUsage: boolean;
  usage?: {
    zeroHit?: boolean;
    noApplicable?: boolean;
    degraded?: boolean;
    hitCount?: number;
    adoptionsDeclared?: boolean;
  };
  /** 生效的受控免查声明。 */
  skip?: SkipDeclaration | undefined;
  /** 免查声明失效（撤回/取代/发布或模板变化）时的原因。 */
  skipInvalidatedReason?: string;
}

/** 平台闭合校验（M3/D06：知识参与证据，不是失败门）：
 *  - 必查/情境的零命中、无适用、未检索、未声明采用均如实记录为事实，不阻断 Run 完成；
 *  - 知识服务不可用仍标注降级；免查声明失效仍要求重新判定（数据完整性，不是知识门禁）。 */
export function evaluateDecisionClosure(input: ClosureInput): ClosureVerdict {
  const { point } = input;
  const required = point.retrievalRequirement === 'REQUIRED';
  if (point.retrievalRequirement === 'NEVER') {
    return { closed: true, status: 'CLOSED', failureCode: null, reason: '不查决策点无需检索或免查', required: false };
  }
  if (input.hasUsage && input.usage) {
    if (input.usage.degraded) {
      if (required) {
        return {
          closed: false, status: 'DEGRADED', failureCode: 'KNOWLEDGE_SERVICE_UNAVAILABLE', required: true,
          reason: '知识服务不可用：必查决策点产物只能作为草稿并标注“待人工确认”，不得标记为完成',
          artifactAnnotation: '知识不可用',
        };
      }
      return {
        closed: true, status: 'CLOSED', failureCode: null, required: false,
        reason: '知识服务不可用，按第三类免查声明降级继续',
        artifactAnnotation: '知识不可用',
      };
    }
    if (input.usage.zeroHit || input.usage.noApplicable) {
      return {
        closed: true, status: 'CLOSED', failureCode: null, required,
        reason: '该决策点已检索、无适用知识：记录为事实并写缺口，不阻断完成',
        artifactAnnotation: '已检索、无适用知识',
      };
    }
    if ((input.usage.hitCount ?? 0) > 0 && input.usage.adoptionsDeclared === false) {
      return {
        closed: true, status: 'CLOSED', failureCode: null, required,
        reason: '模型未声明采用（未声明采用记为未知）',
      };
    }
    return { closed: true, status: 'CLOSED', failureCode: null, required, reason: '存在检索与采用记录' };
  }
  const skip = input.skip;
  if (skip) {
    if (input.skipInvalidatedReason) {
      return {
        closed: false, status: 'PENDING_REDO', failureCode: 'SKIP_DECLARATION_INVALIDATED', required,
        reason: `免查声明已失效：${input.skipInvalidatedReason}；相关决策点需重新判定`,
      };
    }
    if (!skip.active) {
      return {
        closed: false, status: 'PENDING_REDO', failureCode: 'SKIP_DECLARATION_INVALIDATED', required,
        reason: `免查声明已失效：${skip.invalidatedReason ?? 'invalidated'}；相关决策点需重新判定`,
      };
    }
    if (skip.reasonCategory === 'KNOWLEDGE_UNAVAILABLE' && required) {
      return {
        closed: false, status: 'DEGRADED', failureCode: 'KNOWLEDGE_SERVICE_UNAVAILABLE', required: true,
        reason: '必查决策点在知识不可用时只能作为草稿并标注“待人工确认”', artifactAnnotation: '知识不可用',
      };
    }
    return {
      closed: true, status: 'CLOSED', failureCode: null, required,
      reason: '存在合规的受控免查声明',
      ...(skip.reasonCategory === 'KNOWLEDGE_UNAVAILABLE' ? { artifactAnnotation: '知识不可用' } : {}),
    };
  }
  return {
    closed: true, status: 'CLOSED', failureCode: null, required,
    reason: '该决策点未检索：如实记录为知识参与证据，不阻断完成',
  };
}

/** 免查声明失效判定：知识绑定/发布版本变化、依赖知识被撤回/取代、模板版本失效。 */
export function isSkipInvalidated(skip: Pick<SkipDeclaration, 'basis' | 'effectiveScope'>,
  changes: readonly { kind: string; knowledgeId?: string; revision?: number }[]): boolean {
  if (changes.length === 0) return false;
  return changes.some((change) => {
    if (change.kind === 'RELEASE_MOVED' || change.kind === 'TEMPLATE_INVALIDATED') return true;
    if (change.kind === 'REVOKED' || change.kind === 'SUPERSEDED' || change.kind === 'EXPIRED') {
      const target = `${change.knowledgeId ?? ''}@${change.revision ?? ''}`;
      return skip.basis.includes(target) || skip.basis.includes(change.knowledgeId ?? '')
        || skip.effectiveScope.includes(change.knowledgeId ?? '');
    }
    return false;
  });
}

export function decisionStatusForFailure(failureCode: string): DecisionStatus {
  if (failureCode === 'KNOWLEDGE_SERVICE_UNAVAILABLE') return 'DEGRADED';
  if (failureCode === 'SKIP_DECLARATION_INVALIDATED') return 'PENDING_REDO';
  return 'INCOMPLETE';
}
