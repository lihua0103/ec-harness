/** 资深临床角色经验目录（架构 §4.3–4.5）：把平台 2.0 角色卡、适用临床标准与知识镜头
 *  组装成 Harness 可直接使用的岗位经验：规划器用它从全量岗位里选角与分工；Worker 用它把
 *  本岗使命、职责、交付物、完成判据、检查清单、标准与检索镜头注入步骤提示。
 *
 *  本模块只做只读派生，不写单项目经验：内容全部来自 ROLE_CARDS_V2 的静态声明与
 *  CLINICAL_STANDARDS 的已收录规则；项目/角色经验一律经知识库捕获—验证—激活后由检索注入。 */
import { CLINICAL_STANDARDS, standardsForRole, standardsGuidanceForRole } from '../clinical-standards.js';
import type { ClinicalRoleCardV2, RoleCardChecklist, RoleExperienceLevel } from './card-v2.js';
import { ROLE_CARDS_V2 } from './role-cards.v2.js';

/** 岗位特质：规划器与校验器只按特质判定职责边界，不按角色名称清单写死。
 *  - independent-review：可承担独立复核（复核岗位不得与编写岗位同一角色）。
 *  - arbitration：可承担分歧裁决。
 *  - platform：平台治理岗位，不进入业务交付链路。 */
export type RoleTrait = 'authoring' | 'independent-review' | 'arbitration' | 'platform';

export interface RoleExperienceBundle {
  readonly roleId: string;
  readonly version: string;
  readonly names: { readonly zh: string; readonly en: string };
  readonly mission: string;
  readonly responsibilities: readonly string[];
  readonly deliverables: readonly string[];
  readonly definitionOfDone: readonly string[];
  readonly checklists: readonly RoleCardChecklist[];
  readonly standards: readonly { id: string; name: string; verifiedRules: readonly string[]; draftRules: readonly string[] }[];
  readonly knowledgeTopics: readonly string[];
  readonly experienceLevels: readonly RoleExperienceLevel[];
  readonly traits: readonly string[];
  readonly independence: { mustDifferFrom: readonly string[] };
  readonly guidance: string;
}

/** 岗位经验目录（规划器可见的最小完整投影）：不带任何凭据或项目数据。 */
export interface RoleCatalogueEntry {
  readonly id: string;
  readonly version: string;
  readonly names: { readonly zh: string; readonly en: string };
  readonly mission: string;
  readonly responsibilities: readonly string[];
  readonly deliverables: readonly string[];
  readonly definitionOfDone: readonly string[];
  readonly standards: readonly string[];
  readonly knowledgeTopics: readonly string[];
  readonly capabilities: readonly string[];
  readonly experienceLevels: readonly RoleExperienceLevel[];
  readonly traits: readonly string[];
  readonly independence: { mustDifferFrom: readonly string[] };
}

const cardById = (roleId: string): ClinicalRoleCardV2 | undefined =>
  ROLE_CARDS_V2.find((card) => card.id === roleId);

const standardProjectionOf = (roleId: string): RoleExperienceBundle['standards'] =>
  Object.freeze(standardsForRole(roleId).map((standard) => Object.freeze({
    id: standard.id,
    name: standard.name.zh,
    verifiedRules: Object.freeze(standard.rules.filter((rule) => rule.status === 'verified').map((rule) => rule.text)),
    draftRules: Object.freeze(standard.rules.filter((rule) => rule.status === 'draft').map((rule) => rule.text)),
  })));

const experienceLevelsOf = (card: ClinicalRoleCardV2): readonly RoleExperienceLevel[] =>
  card.experienceLevels ?? (card.id.startsWith('clinical.') ? ['junior', 'senior', 'expert'] : []);

/** 单岗位经验包：角色卡静态声明 + 适用标准（区分已核实/待确认规则）+ 知识镜头主题。 */
export function roleExperienceBundleOf(roleId: string): RoleExperienceBundle | undefined {
  const card = cardById(roleId);
  if (card === undefined) return undefined;
  return Object.freeze({
    roleId: card.id,
    version: card.version,
    names: Object.freeze({ ...card.names }),
    mission: card.mission,
    responsibilities: Object.freeze([...card.responsibilities]),
    deliverables: Object.freeze([...card.deliverables]),
    definitionOfDone: Object.freeze([...card.definitionOfDone]),
    checklists: Object.freeze(card.checklists.map((entry) => Object.freeze({
      scenarioFamily: entry.scenarioFamily,
      items: Object.freeze([...entry.items]),
    }))),
    standards: standardProjectionOf(roleId),
    knowledgeTopics: Object.freeze([...card.knowledgeLens.topics]),
    experienceLevels: Object.freeze([...experienceLevelsOf(card)]),
    traits: Object.freeze([...(card.traits ?? [])]),
    independence: Object.freeze({ mustDifferFrom: Object.freeze([...card.independence.mustDifferFrom]) }),
    guidance: card.guidance,
  });
}

/** 该岗位的检索镜头主题（角色知识镜头声明的 topics）。 */
export function roleKnowledgeTopics(roleId: string): readonly string[] {
  return cardById(roleId)?.knowledgeLens.topics ?? Object.freeze([]);
}

/** 角色是否具备某特质（如 independent-review）；未知岗位返回 false。 */
export function roleHasTrait(roleId: string, trait: RoleTrait | string): boolean {
  return cardById(roleId)?.traits?.includes(trait) ?? false;
}

/** 独立复核岗位特质判定：只有显式声明 independent-review 的岗位可担任独立复核。 */
export const isIndependentReviewRole = (roleId: string): boolean => roleHasTrait(roleId, 'independent-review');

/** 岗位存在判定（规划器与计划校验的岗位字典读口）。 */
export const roleCatalogueHas = (roleId: string): boolean => cardById(roleId) !== undefined;

/** 全量岗位目录（规划器输入）：含全系统 ROLE_CARDS_V2 岗位与其经验结构。 */
export function roleCatalogueForPlanner(): readonly RoleCatalogueEntry[] {
  return Object.freeze(ROLE_CARDS_V2.map((card) => Object.freeze({
    id: card.id,
    version: card.version,
    names: Object.freeze({ ...card.names }),
    mission: card.mission,
    responsibilities: Object.freeze([...card.responsibilities]),
    deliverables: Object.freeze([...card.deliverables]),
    definitionOfDone: Object.freeze([...card.definitionOfDone]),
    standards: Object.freeze([...(card.standards ?? [])]),
    knowledgeTopics: Object.freeze([...card.knowledgeLens.topics]),
    capabilities: Object.freeze([...card.capabilities]),
    experienceLevels: Object.freeze([...experienceLevelsOf(card)]),
    traits: Object.freeze([...(card.traits ?? [])]),
    independence: Object.freeze({ mustDifferFrom: Object.freeze([...card.independence.mustDifferFrom]) }),
  })).sort((a, b) => a.id.localeCompare(b.id)));
}

/** 岗位经验提示段：供 Worker 在步骤提示里自动注入（使命/职责/交付/完成判据/检查清单/标准/镜头）。
 *  无该岗位卡时返回空串（不编造）。 */
export function roleExperienceGuidance(roleId: string): string {
  const bundle = roleExperienceBundleOf(roleId);
  if (bundle === undefined) return '';
  const lines: string[] = [`【资深岗位经验：${bundle.names.zh}（${bundle.roleId}@${bundle.version}）】`];
  lines.push(`使命：${bundle.mission}`);
  if (bundle.responsibilities.length) lines.push(`职责：${bundle.responsibilities.join('；')}`);
  if (bundle.deliverables.length) lines.push(`交付物：${bundle.deliverables.join('；')}`);
  if (bundle.definitionOfDone.length) {
    lines.push('完成判据：');
    for (const item of bundle.definitionOfDone) lines.push(`- ${item}`);
  }
  for (const checklist of bundle.checklists) {
    if (!checklist.items.length) continue;
    lines.push(`检查清单（${checklist.scenarioFamily}）：`);
    for (const item of checklist.items) lines.push(`- ${item}`);
  }
  if (bundle.experienceLevels.length) {
    lines.push(`经验档位：${bundle.experienceLevels.join(' → ')}（由低到高）；资深档要求按本岗标准与完成判据独立判断，不把未验证假设写成结论。`);
  }
  if (bundle.knowledgeTopics.length) {
    lines.push(`知识镜头主题（检索时按任务需要自选，不限于固定组合）：${bundle.knowledgeTopics.join('、')}。`);
  }
  const standards = standardsGuidanceForRole(roleId);
  if (standards) lines.push(standards);
  return lines.join('\n');
}

/** 全部已收录标准（供角色卡校验与测试读取）。 */
export const ROLE_EXPERIENCE_STANDARD_IDS: readonly string[] = Object.freeze(CLINICAL_STANDARDS.map((standard) => standard.id));
