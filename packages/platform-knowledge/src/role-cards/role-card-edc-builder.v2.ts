// 二期角色卡 2.0（架构 §4.3 / ROL-09）：EDC 构建师，随 EDC 适配器一起交付。
// 内容取自 §4.3 岗位字典（clinical.edc-builder，R2）与通用职责口径；没有依据的字段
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

const RAW_ROLE_CARD_EDC_BUILDER_V2: ClinicalRoleCardV2 = {
  id: 'clinical.edc-builder',
  version: '2.0.0',
  names: { zh: 'EDC 构建师', en: 'EDC Build Programmer' },
  mission: '按 CRF 与 ALS 设计完成 EDC 研究构建，并做构建核对。',
  responsibilities: ['EDC 构建', '访视与表单配置', '构建核对'],
  deliverables: ['EDC 构建配置', '构建核对记录'],
  definitionOfDone: [],
  checklists: [],
  knowledgeLens: { topics: ['database-design', 'edc-build'], scenarioFamilies: [], pageSets: [], edcFamilies: ['rave', 'zelta'] },
  capabilities: [],
  dataVisibility: [],
  handoff: { accepts: ['CRF 设计', 'ALS'], produces: ['EDC 构建配置', '构建核对记录'] },
  decisionRights: { A3: [], A2: [], A1: [] },
  independence: { mustDifferFrom: [], executionDomainLevel: '' },
  guidance: 'Build the EDC study from the approved CRF and ALS design, configure visits and forms as specified, and run build checks against the design. Record each deviation for designer confirmation before UAT.',
  priority: 100,
  provider: PLATFORM_PROVIDER,
  verification: { status: 'pending' },
  standards: standardsForRole('clinical.edc-builder').map((standard) => standard.id),
};

export const ROLE_CARD_EDC_BUILDER_V2: ClinicalRoleCardV2 = deriveRoleExperienceCard(RAW_ROLE_CARD_EDC_BUILDER_V2);
