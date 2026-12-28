// 二期角色卡 2.0（架构 §4.3 / ROL-09）：统计编程员。
// 内容取自 §4.3 岗位字典（clinical.stat-programmer，R2）与通用职责口径；没有依据的字段
// （checklists、decisionRights、dataVisibility 等）一律留空数组，保持结构完整，不编造内容。
// 核验事实：业务与 QA 核验尚未发生，verification 一律 pending。
import type { ClinicalRoleCardV2 } from './card-v2.js';
import { deriveRoleExperienceCard } from './role-card-derivation.js';
import { standardsForRole } from '../clinical-standards.js';

// 与首批卡（role-cards.v2.ts）同一平台提供方口径。
const PLATFORM_PROVIDER = {
  pluginId: 'ec-platform-knowledge',
  pluginVersion: '0.1.0',
  agentVersion: '1.1.0',
} as const;

const RAW_ROLE_CARD_STAT_PROGRAMMER_V2: ClinicalRoleCardV2 = {
  id: 'clinical.stat-programmer',
  version: '2.0.0',
  names: { zh: '统计编程员', en: 'Statistical Programmer' },
  mission: '按统计分析计划编写分析程序，产出 TLF 并支持独立复核。',
  responsibilities: ['统计分析程序', 'TLF 产出', '复核支持'],
  deliverables: ['分析程序', 'TLF 输出'],
  definitionOfDone: [],
  checklists: [],
  knowledgeLens: { topics: ['analysis', 'programming'], scenarioFamilies: [], pageSets: [], edcFamilies: [] },
  capabilities: [],
  dataVisibility: [],
  handoff: { accepts: ['SAP 与 TLF 规格'], produces: ['分析程序', 'TLF 输出'] },
  decisionRights: { A3: [], A2: [], A1: [] },
  independence: { mustDifferFrom: [], executionDomainLevel: '' },
  guidance: 'Write analysis programs to the statistical analysis plan and produce TLFs with traceable derivations. Keep programs reviewable and flag specification ambiguities before execution.',
  priority: 100,
  provider: PLATFORM_PROVIDER,
  verification: { status: 'pending' },
  standards: standardsForRole('clinical.stat-programmer').map((standard) => standard.id),
};

export const ROLE_CARD_STAT_PROGRAMMER_V2: ClinicalRoleCardV2 = deriveRoleExperienceCard(RAW_ROLE_CARD_STAT_PROGRAMMER_V2);
