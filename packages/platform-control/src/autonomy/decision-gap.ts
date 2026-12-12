/** 决策缺口的处置分派（AUT-03）：把「缺可选信息 / 禁止动作 / 缺授权 / 需必要业务判断」四类缺口
 *  映射成 continue（带标注继续草拟）、reject（拒绝受限动作）、close（缺授权即关闭有关读取）、
 *  wait（进等待决定状态）四种处置，并把场景未声明的可选字段翻成可审计的标注文案。
 *  纯函数：不持服务、不碰存储、不读系统时钟。
 *  可选缺口一律不得转等待或拒绝：等待有到期处置、超时默认通过已被禁止，把可选缺口做成等待等于
 *  换一条超时放行路径；因此本模块的 optional 分支只有 continue，没有任何返回 wait/reject 的分支。 */
import type { Scenario } from '../scenarios/scenario-schema.js';

/** 缺口类别：四类各对应一种处置，类别名与架构 §4.5 的故障语义同口径。 */
export type DecisionGapKind = 'optional' | 'forbidden' | 'authority_unavailable' | 'business_judgement';

/** 缺口处置：继续草拟 / 拒绝 / 关闭 / 等待。 */
export type DecisionGapDisposition = 'continue' | 'reject' | 'close' | 'wait';

/** 四类缺口 → 四种处置的唯一对照表：调用方不得自行映射，避免同一缺口在不同入口得到不同处置。 */
export const DECISION_GAP_DISPOSITION: Readonly<Record<DecisionGapKind, DecisionGapDisposition>> = {
  optional: 'continue',
  forbidden: 'reject',
  authority_unavailable: 'close',
  business_judgement: 'wait',
};

/** 一条可选缺口：稳定码加中英双语标注文案；标注随草拟产物与审计一起留存。 */
export interface OptionalGap {
  code: string;
  zh: string;
  en: string;
}

/** 场景可选字段未声明时的标注文案：只说明「按什么口径继续草拟」，不编造未声明的事实。 */
export const OPTIONAL_SCENARIO_FIELD_GAPS: Readonly<Record<string, { zh: string; en: string }>> = {
  'scenario.allowedRoles': {
    zh: '场景未声明允许角色上限，按必备角色下限继续草拟，不额外放开角色。',
    en: 'The scenario declares no allowed-role ceiling; drafting continues on the required-role floor, without widening the role set.',
  },
  'scenario.defaultAutonomy': {
    zh: '场景未声明默认自治档位，按全局保守默认 A1 继续草拟并沿用该标注。',
    en: 'The scenario declares no default autonomy level; drafting continues on the global conservative default A1 with this annotation.',
  },
  'scenario.budget': {
    zh: '场景未声明预算上限，按平台缺省倍数继续草拟，超额由预算硬停兜底。',
    en: 'The scenario declares no budget ceiling; drafting continues on the platform default multipliers, with budget hard-stops as the backstop.',
  },
  'scenario.notes': {
    zh: '场景未填写待核验说明，继续草拟，但不把未核验事项当成已确认。',
    en: 'The scenario carries no review notes; drafting continues, without treating unverified items as confirmed.',
  },
  'scenario.independenceConstraints': {
    zh: '场景未声明独立性约束，放行按「有独立复核」的既有口径判定并在回执标注该缺口。',
    en: 'The scenario declares no independence constraints; release keeps the existing independent-review reading and the receipt carries this gap.',
  },
  'scenario.knowledgePolicy': {
    zh: '场景未声明知识策略，按全局保守默认继续草拟：候选不进生产检索、交付物必须带证据引用。',
    en: 'The scenario declares no knowledge policy; drafting continues on the global conservative defaults: no candidates in production retrieval, citations required.',
  },
};

/** 缺口类别 → 处置（唯一出口）。 */
export function dispositionOf(kind: DecisionGapKind): DecisionGapDisposition {
  return DECISION_GAP_DISPOSITION[kind];
}

/** 场景未声明的可选字段 → 可选缺口清单，顺序固定（允许角色、默认档位、预算、待核验说明）；
 *  全部声明时返回空数组。场景合同已保证必备字段在位，本函数只看可选声明。只读。 */
export function optionalScenarioGaps(
  scenario: Pick<Scenario, 'allowedRoles' | 'defaultAutonomy' | 'budget' | 'notes'>
    & Partial<Pick<Scenario, 'independenceConstraints' | 'knowledgePolicy'>>,
): OptionalGap[] {
  const gaps: OptionalGap[] = [];
  const undeclared: Array<[string, unknown]> = [
    ['scenario.allowedRoles', scenario.allowedRoles],
    ['scenario.defaultAutonomy', scenario.defaultAutonomy],
    ['scenario.budget', scenario.budget],
    ['scenario.notes', scenario.notes],
    ['scenario.independenceConstraints', scenario.independenceConstraints],
    ['scenario.knowledgePolicy', scenario.knowledgePolicy],
  ];
  for (const [code, declared] of undeclared) {
    if (declared !== undefined) continue;
    const annotation = OPTIONAL_SCENARIO_FIELD_GAPS[code];
    if (annotation === undefined) continue;
    gaps.push({ code, zh: annotation.zh, en: annotation.en });
  }
  return gaps;
}

/** 可选缺口 → 继续草拟的结论：conclusion 恒为 continue（不因缺口数量改判），codes 去重保序，
 *  annotations 与 codes 一一对应。传空清单时 codes 为空，调用方按「不写标注」处理。 */
export function optionalGapContinuation(gaps: readonly OptionalGap[]): {
  conclusion: 'continue';
  codes: string[];
  annotations: OptionalGap[];
} {
  const seen = new Set<string>();
  const annotations: OptionalGap[] = [];
  for (const gap of gaps) {
    if (seen.has(gap.code)) continue;
    seen.add(gap.code);
    annotations.push({ code: gap.code, zh: gap.zh, en: gap.en });
  }
  return { conclusion: 'continue', codes: annotations.map((gap) => gap.code), annotations };
}
