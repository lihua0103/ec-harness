/** 「四问」判定内核：当前准入 → 不可逆或越界 → 需人担责 → 独立证据，再取档位、检查保守默认禁用情形。
 *  纯函数：不读外部状态、无副作用，输出完整 DecisionRecord（档位、原因、依据、策略版）供派发前留审计。 */
import { lookupRule, type AutonomyLevel, type DecisionPolicy } from './decision-policy.js';
import {
  matchNoConservativeDefaultSituation, resolveScenarioDefault,
  type ConservativeDefaultAnnotation, type DecisionScenario,
} from './conservative-defaults.js';

export type DecisionRejectionReason = 'ACTION_FORBIDDEN' | 'ACTION_NOT_APPROVED' | 'CONSERVATIVE_DEFAULT_NOT_ALLOWED';

export interface AutonomyCatalog {
  forbidden: readonly string[];
  irreversibleRequiringSignoff: readonly string[];
  humanAccountability: readonly string[];
  approved: readonly string[];
}

export interface DecideAutonomyInput {
  action: string;
  /** 人工是否已点击批准；禁止事项与未批准动作不因此放行。 */
  humanApproved?: boolean;
  /** 发起者的角色 ID；缺省按通配处理，只命中通配角色的策略规则。 */
  roleId?: string;
  policy?: DecisionPolicy;
  scenario?: DecisionScenario;
  catalog: AutonomyCatalog;
  independentEvidence: boolean;
  uncertainSituations: readonly string[];
}

export interface DecisionRecord {
  level: AutonomyLevel;
  rejected: boolean;
  reason?: DecisionRejectionReason;
  basis: string[];
  conservativeDefault: boolean;
  policyVersion?: number;
  scenarioDefaultAnnotation?: ConservativeDefaultAnnotation;
}

/** 自治档位顺序表：下标越大越自主；岗位档位内核等封顶判定共用，勿另抄一份。 */
export const LEVEL_ORDER: readonly AutonomyLevel[] = ['A0', 'A1', 'A2', 'A3'];

/** 逐步判定积累的中间态：当前允许的最宽档位与已命中的依据清单。 */
interface JudgementState {
  ceiling: AutonomyLevel;
  basis: string[];
}

/** 第 5 步的取档结果：档位加来源标记（是否保守默认、策略版、全局标注文案）。 */
interface LevelResolution {
  level: AutonomyLevel;
  conservativeDefault: boolean;
  policyVersion?: number;
  scenarioDefaultAnnotation?: ConservativeDefaultAnnotation;
}

const capLevel = (level: AutonomyLevel, ceiling: AutonomyLevel): AutonomyLevel =>
  LEVEL_ORDER.indexOf(level) <= LEVEL_ORDER.indexOf(ceiling) ? level : ceiling;

const recordOf = (
  resolved: LevelResolution,
  rejected: boolean,
  reason: DecisionRejectionReason | undefined,
  basis: string[],
): DecisionRecord => ({
  level: resolved.level,
  rejected,
  ...(reason !== undefined ? { reason } : {}),
  basis,
  conservativeDefault: resolved.conservativeDefault,
  ...(resolved.policyVersion !== undefined ? { policyVersion: resolved.policyVersion } : {}),
  ...(resolved.scenarioDefaultAnnotation !== undefined ? { scenarioDefaultAnnotation: resolved.scenarioDefaultAnnotation } : {}),
});

/** 第 1 问：当前准入——动作在禁止清单里则 A0 直接拒绝，人工批准也不改变结论。 */
const forbiddenDecision = (input: DecideAutonomyInput): DecisionRecord | undefined => {
  if (!input.catalog.forbidden.includes(input.action)) return undefined;
  return recordOf({ level: 'A0', conservativeDefault: false, policyVersion: input.policy?.version },
    true, 'ACTION_FORBIDDEN', ['ACTION_FORBIDDEN']);
};

/** 第 2 问：不可逆或越界——需签署的不可逆动作把档位上限压到 A1；不在批准清单的动作以 A0 拒绝。 */
const applyIrreversibilityAndApproval = (input: DecideAutonomyInput, state: JudgementState): DecisionRecord | undefined => {
  if (input.catalog.irreversibleRequiringSignoff.includes(input.action)) {
    state.ceiling = capLevel(state.ceiling, 'A1');
    state.basis.push('IRREVERSIBLE_REQUIRES_SIGNOFF');
  }
  if (!input.catalog.approved.includes(input.action)) {
    return recordOf({ level: 'A0', conservativeDefault: false, policyVersion: input.policy?.version },
      true, 'ACTION_NOT_APPROVED', [...state.basis, 'ACTION_NOT_APPROVED']);
  }
  return undefined;
};

/** 第 3 问：是否需人担责——需人担责的事项档位上限压到 A1。 */
const applyHumanAccountability = (input: DecideAutonomyInput, state: JudgementState): void => {
  if (input.catalog.humanAccountability.includes(input.action)) {
    state.ceiling = capLevel(state.ceiling, 'A1');
    state.basis.push('HUMAN_ACCOUNTABILITY_REQUIRED');
  }
};

/** 第 4 问：是否有独立证据——证据缺失时不得升到 A2/A3，上限压到 A1。 */
const applyIndependentEvidence = (input: DecideAutonomyInput, state: JudgementState): void => {
  if (!input.independentEvidence) {
    state.ceiling = capLevel(state.ceiling, 'A1');
    state.basis.push('INDEPENDENT_EVIDENCE_MISSING');
  }
};

/** 第 5 步：取档位——命中策略规则取规则档位（再经上限压制）；无规则回退场景/全局保守默认并标注。 */
const resolveLevel = (input: DecideAutonomyInput, state: JudgementState): LevelResolution => {
  const policy = input.policy;
  const rule = policy !== undefined
    ? lookupRule(policy, { scenarioId: input.scenario?.id ?? '*', roleId: input.roleId ?? '*', action: input.action })
    : undefined;
  if (policy === undefined || rule === undefined) {
    const fallback = resolveScenarioDefault(input.scenario);
    return {
      level: capLevel(fallback.level, state.ceiling),
      conservativeDefault: true,
      policyVersion: policy?.version,
      scenarioDefaultAnnotation: fallback.annotation,
    };
  }
  return { level: capLevel(rule.level, state.ceiling), conservativeDefault: false, policyVersion: policy.version };
};

/** 第 6 步：保守默认禁用情形——命中「不得使用保守默认」四类之一则拒绝，basis 带对应标注文案键。 */
const conservativeDefaultRejection = (
  input: DecideAutonomyInput,
  resolved: LevelResolution,
  basis: string[],
): DecisionRecord | undefined => {
  const situation = matchNoConservativeDefaultSituation(input.uncertainSituations);
  if (situation === undefined) return undefined;
  return recordOf(resolved, true, 'CONSERVATIVE_DEFAULT_NOT_ALLOWED', [...basis, situation]);
};

/** 派发前的自治档位判定：按四问顺序检查并产出 DecisionRecord；拒绝结论不因人工批准或策略档位翻案。 */
export function decideAutonomy(input: DecideAutonomyInput): DecisionRecord {
  const forbidden = forbiddenDecision(input);
  if (forbidden) return forbidden;

  const state: JudgementState = { ceiling: 'A3', basis: [] };
  const approvalRejection = applyIrreversibilityAndApproval(input, state);
  if (approvalRejection) return approvalRejection;

  applyHumanAccountability(input, state);
  applyIndependentEvidence(input, state);

  const resolved = resolveLevel(input, state);
  const blocked = conservativeDefaultRejection(input, resolved, state.basis);
  if (blocked) return blocked;

  return recordOf(resolved, false, undefined, state.basis);
}
