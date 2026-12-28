/** 角色卡经验字段派生（架构 §4.4–4.5）：空字段不再保持「有骨架没内容」，而是从岗位职责、
 *  已收录临床标准与平台决策权边界确定性派生——不写单项目经验、不编造公司核验事实，
 *  项目/角色经验仍由学习轮经知识库验证激活后提供。 */
import { standardsForRole } from '../clinical-standards.js';
import type { ClinicalRoleCardV2, RoleCardChecklist, RoleCardDecisionRights } from './card-v2.js';

/** 岗位特质派生：显式声明优先；未声明按角色卡职责里是否承担独立复核/裁决/平台治理判定。 */
export function traitsOfCard(card: Pick<ClinicalRoleCardV2, 'id' | 'traits' | 'responsibilities' | 'mission'>): readonly string[] {
  if (card.traits !== undefined && card.traits.length > 0) return Object.freeze([...card.traits]);
  const traits: string[] = [];
  const text = `${card.mission} ${card.responsibilities.join(' ')}`;
  if (card.id.startsWith('platform.')) traits.push('platform');
  if (/独立复核|independent review/i.test(text)) traits.push('independent-review');
  if (/裁决|adjudicat/i.test(text)) traits.push('arbitration');
  if (!traits.includes('platform') && !traits.includes('independent-review')) traits.push('authoring');
  if (traits.length === 0) traits.push('authoring');
  return Object.freeze(traits);
}

/** 标准 id → 通用知识镜头主题（用于角色卡 topics 未声明时的经验种子/检索镜头映射）。 */
const STANDARD_TOPIC_HINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'cdisc.sdtmig-v3-3-variable-naming': ['standards', 'design'],
  'cdisc.iso-8601-datetime': ['standards', 'firewhen'],
  'cdisc.sdtm-controlled-terminology': ['standards', 'design'],
  'cdisc.ucum-unit': ['standards', 'design'],
  'cdisc.sdtmig-v3-3-visits': ['standards', 'template'],
  'cdisc.sdtmig-v3-3-coding': ['standards', 'protocol'],
  'cdisc.adam-bds': ['standards', 'design'],
  'cdisc.sas-transport-naming': ['standards'],
  'cdisc.cdash': ['standards', 'design'],
  'company.als-rave-conventions': ['template', 'design'],
  'company.dvp-template-schema': ['template', 'writer', 'design'],
  'practice.consistency-check': ['review', 'cases', 'boundary'],
  'practice.delivery-acceptance': ['uat', 'review'],
});

const knowledgeLensOfCard = (card: ClinicalRoleCardV2) => {
  if (card.knowledgeLens.topics.length > 0) return card.knowledgeLens;
  const topics = [...new Set(standardsForRole(card.id)
    .flatMap((standard) => STANDARD_TOPIC_HINTS[standard.id] ?? ['standards']))];
  return Object.freeze({ ...card.knowledgeLens, topics: Object.freeze(topics) });
};

const checklistFromStandards = (card: ClinicalRoleCardV2): readonly RoleCardChecklist[] => {
  const standards = standardsForRole(card.id);
  if (!standards.length) {
    return Object.freeze([Object.freeze({
      scenarioFamily: 'general',
      items: Object.freeze([
        '逐项对照本岗职责与交付物，确认无遗漏',
        '关键判断写明依据与来源；无法验证的假设如实标注',
        ...card.definitionOfDone,
      ]),
    })]);
  }
  const verified = standards.flatMap((standard) => standard.rules
    .filter((rule) => rule.status === 'verified')
    .map((rule) => `[${standard.id}] ${rule.text}`));
  const draft = standards.flatMap((standard) => standard.rules
    .filter((rule) => rule.status === 'draft')
    .map((rule) => `[${standard.id}]（待临床专家确认）${rule.text}`));
  const items = [
    '逐项对照本岗职责与交付物，确认无遗漏',
    '关键判断写明依据与来源；无法验证的假设如实标注',
    ...verified,
    ...draft,
  ];
  return Object.freeze([Object.freeze({ scenarioFamily: 'clinical-standards', items: Object.freeze(items) })]);
};

const decisionRightsOf = (card: ClinicalRoleCardV2, traits: readonly string[]): RoleCardDecisionRights => {
  const current = card.decisionRights;
  if (current && (current.A3.length || current.A2.length || current.A1.length)) {
    return Object.freeze({
      A3: Object.freeze([...current.A3]),
      A2: Object.freeze([...current.A2]),
      A1: Object.freeze([...current.A1]),
    });
  }
  if (traits.includes('platform')) {
    return Object.freeze({
      A3: Object.freeze(['在本岗职责内自主分析、起草候选并记录证据']),
      A2: Object.freeze(['在已批准范围内提出候选与建议']),
      A1: Object.freeze(['涉及业务口径或生产放行的决定']),
    });
  }
  if (traits.includes('independent-review')) {
    return Object.freeze({
      A3: Object.freeze(['独立复核候选交付物并出具分级、定位、带证据的发现']),
      A2: Object.freeze(['对阻断级发现要求生产者修订后复验']),
      A1: Object.freeze(['交付物是否放行的裁定须由负责人或人工确认']),
    });
  }
  return Object.freeze({
    A3: Object.freeze(['在授权范围内自主起草、修订并自检本岗产出']),
    A2: Object.freeze(['记录重要发现、建议与保留意见']),
    A1: Object.freeze(['交付放行及方案层业务口径裁定']),
  });
};

const dataVisibilityOf = (card: ClinicalRoleCardV2, traits: readonly string[]): readonly string[] => {
  if (card.dataVisibility.length > 0) return Object.freeze([...card.dataVisibility]);
  if (traits.includes('independent-review')) {
    return Object.freeze(['授权输入工件与候选交付物', '独立复核不看生产方推理过程']);
  }
  return Object.freeze(['授权输入工件', '本岗位产出的交接工件']);
};

const definitionOfDoneOf = (card: ClinicalRoleCardV2): readonly string[] => {
  if (card.definitionOfDone.length > 0) return Object.freeze([...card.definitionOfDone]);
  const items = [
    `产出完整覆盖本岗职责（${card.responsibilities.join('、') || card.mission}）对应的任务范围，不做抽样截断`,
    `交付物符合本岗交付契约（${card.deliverables.join('、') || '本岗产出'}）并可供下一环节直接使用`,
    '关键判断、假设与未决问题写明依据与来源，不把未验证结果说成完成',
  ];
  const standards = standardsForRole(card.id).filter((standard) => standard.rules.some((rule) => rule.status === 'verified'));
  if (standards.length) {
    items.push(`逐条遵守已核实标准：${standards.map((standard) => standard.name.zh).join('、')}`);
  }
  return Object.freeze(items);
};

/** 确定性派生岗位经验字段：保留已有声明，空字段按标准/职责/特质补齐后返回冻结新卡。 */
export function deriveRoleExperienceCard(card: ClinicalRoleCardV2): ClinicalRoleCardV2 {
  const traits = traitsOfCard(card);
  const definitionOfDone = definitionOfDoneOf(card);
  const checklists = card.checklists.length > 0
    ? card.checklists
    : checklistFromStandards({ ...card, definitionOfDone });
  return Object.freeze({
    ...card,
    knowledgeLens: knowledgeLensOfCard(card),
    definitionOfDone,
    checklists: Object.freeze(checklists.map((entry) => Object.freeze({
      scenarioFamily: entry.scenarioFamily,
      items: Object.freeze([...entry.items]),
    }))),
    dataVisibility: dataVisibilityOf(card, traits),
    decisionRights: decisionRightsOf(card, traits),
    traits,
    ...(card.experienceLevels === undefined && card.id.startsWith('clinical.')
      ? { experienceLevels: Object.freeze(['junior', 'senior', 'expert'] as const) }
      : {}),
  });
}
