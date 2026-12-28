// 2.0 角色卡合同与解析器（架构 §4.4）：封闭键、逐字段校验、id 必须在岗位字典里。
// provider 只携带提供方插件、插件版本与智能体版本；清单摘要在插件来源的快照候选
// （clinicalRoles.ts 的 ClinicalRoleCandidate）上携带，平台内置卡以平台插件版本为准。
import { identifier } from '../schema.js';
import { CLINICAL_STANDARDS } from '../clinical-standards.js';
import type { RoleDictionaryV1 } from './dictionary.js';

/** 经验档位：同一岗位按战绩区分初阶、资深、专家；与自治档 A1–A3 是两套独立维度。 */
export type RoleExperienceLevel = 'junior' | 'senior' | 'expert';

/** 角色卡可声明的经验档位集合（预登记，顺序即由低到高）。 */
export const ROLE_CARD_EXPERIENCE_LEVELS: readonly RoleExperienceLevel[] = ['junior', 'senior', 'expert'];

export interface RoleCardProvider {
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly agentVersion: string;
}
export interface RoleCardKnowledgeLens {
  readonly topics: readonly string[];
  readonly scenarioFamilies: readonly string[];
  readonly pageSets: readonly string[];
  readonly edcFamilies: readonly string[];
}
export interface RoleCardChecklist {
  readonly scenarioFamily: string;
  readonly items: readonly string[];
}
export interface RoleCardHandoff {
  readonly accepts: readonly string[];
  readonly produces: readonly string[];
}
export interface RoleCardDecisionRights {
  readonly A3: readonly string[];
  readonly A2: readonly string[];
  readonly A1: readonly string[];
}
export interface RoleCardIndependence {
  readonly mustDifferFrom: readonly string[];
  readonly executionDomainLevel: string;
}
export interface RoleCardVerification {
  readonly status: 'pending' | 'verified';
  readonly businessRole?: string;
  readonly qaRole?: string;
  readonly verifiedAt?: string;
}
export interface ClinicalRoleCardV2 {
  readonly id: string;
  readonly version: string;
  readonly names: { readonly zh: string; readonly en: string };
  readonly mission: string;
  readonly responsibilities: readonly string[];
  readonly deliverables: readonly string[];
  readonly definitionOfDone: readonly string[];
  readonly checklists: readonly RoleCardChecklist[];
  readonly knowledgeLens: RoleCardKnowledgeLens;
  readonly capabilities: readonly string[];
  readonly dataVisibility: readonly string[];
  readonly handoff: RoleCardHandoff;
  readonly decisionRights: RoleCardDecisionRights;
  readonly independence: RoleCardIndependence;
  readonly guidance: string;
  readonly priority: number;
  readonly provider: RoleCardProvider;
  readonly verification: RoleCardVerification;
  /** 该岗位可用的经验档位；缺省表示未声明，不推断。 */
  readonly experienceLevels?: readonly RoleExperienceLevel[];
  /** 该岗位适用的临床标准 id；缺省表示未声明，非空时每项必须在 CLINICAL_STANDARDS 中。 */
  readonly standards?: readonly string[];
  /** 岗位特质（如 authoring / independent-review / arbitration / platform）：规划与复核独立性校验按特质判定。 */
  readonly traits?: readonly string[];
}

function fail(detail: string): never { throw new Error(`ROLE_CARD_INVALID:${detail}`); }
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;
const closedKeys = (record: Record<string, unknown>, keys: readonly string[], detail: string): void => {
  for (const key of Object.keys(record)) if (!keys.includes(key)) fail(`${detail}:${key}`);
};
const text = (value: unknown, detail: string, max: number): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(detail);
  return value;
};
const optionalText = (value: unknown, detail: string, max: number): string | undefined => {
  if (value === undefined) return undefined;
  return text(value, detail, max);
};
const strings = (value: unknown, detail: string): readonly string[] => {
  if (!Array.isArray(value) || value.length > 128) fail(detail);
  return Object.freeze(value.map((item: unknown) => text(item, detail, 4096)));
};
const roleIdentifier = (value: unknown, detail: string): string => {
  if (typeof value !== 'string') fail(detail);
  try { identifier(value); } catch { fail(detail); }
  return value;
};
const priorityOf = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail('priority');
  return value;
};

const CARD_KEYS = ['id', 'version', 'names', 'mission', 'responsibilities', 'deliverables', 'definitionOfDone',
  'checklists', 'knowledgeLens', 'capabilities', 'dataVisibility', 'handoff', 'decisionRights', 'independence',
  'guidance', 'priority', 'provider', 'verification', 'experienceLevels', 'standards', 'traits'];

const namesOf = (value: unknown) => {
  if (!isPlainObject(value)) fail('names');
  closedKeys(value, ['zh', 'en'], 'names');
  return Object.freeze({ zh: text(value.zh, 'names', 160), en: text(value.en, 'names', 160) });
};
const knowledgeLensOf = (value: unknown): RoleCardKnowledgeLens => {
  if (!isPlainObject(value)) fail('knowledge-lens');
  closedKeys(value, ['topics', 'scenarioFamilies', 'pageSets', 'edcFamilies'], 'knowledge-lens');
  return Object.freeze({
    topics: strings(value.topics, 'knowledge-lens'),
    scenarioFamilies: strings(value.scenarioFamilies, 'knowledge-lens'),
    pageSets: strings(value.pageSets, 'knowledge-lens'),
    edcFamilies: strings(value.edcFamilies, 'knowledge-lens'),
  });
};
const checklistsOf = (value: unknown): readonly RoleCardChecklist[] => {
  if (!Array.isArray(value) || value.length > 64) fail('checklists');
  return Object.freeze(value.map((entry) => {
    if (!isPlainObject(entry)) fail('checklists');
    closedKeys(entry, ['scenarioFamily', 'items'], 'checklists');
    return Object.freeze({
      scenarioFamily: text(entry.scenarioFamily, 'checklists', 64),
      items: strings(entry.items, 'checklists'),
    });
  }));
};
const handoffOf = (value: unknown): RoleCardHandoff => {
  if (!isPlainObject(value)) fail('handoff');
  closedKeys(value, ['accepts', 'produces'], 'handoff');
  return Object.freeze({ accepts: strings(value.accepts, 'handoff'), produces: strings(value.produces, 'handoff') });
};
const decisionRightsOf = (value: unknown): RoleCardDecisionRights => {
  if (!isPlainObject(value)) fail('decision-rights');
  closedKeys(value, ['A3', 'A2', 'A1'], 'decision-rights');
  return Object.freeze({
    A3: strings(value.A3, 'decision-rights'),
    A2: strings(value.A2, 'decision-rights'),
    A1: strings(value.A1, 'decision-rights'),
  });
};
const independenceOf = (value: unknown): RoleCardIndependence => {
  if (!isPlainObject(value)) fail('independence');
  closedKeys(value, ['mustDifferFrom', 'executionDomainLevel'], 'independence');
  // executionDomainLevel 允许空串：无依据时显式留空（未声明），不编造执行域级别。
  if (typeof value.executionDomainLevel !== 'string' || value.executionDomainLevel.length > 64) fail('independence');
  return Object.freeze({ mustDifferFrom: strings(value.mustDifferFrom, 'independence'), executionDomainLevel: value.executionDomainLevel });
};
const verificationOf = (value: unknown): RoleCardVerification => {
  if (!isPlainObject(value)) fail('verification');
  closedKeys(value, ['status', 'businessRole', 'qaRole', 'verifiedAt'], 'verification');
  if (value.status !== 'pending' && value.status !== 'verified') fail('verification');
  return Object.freeze({
    status: value.status,
    businessRole: optionalText(value.businessRole, 'verification', 160),
    qaRole: optionalText(value.qaRole, 'verification', 160),
    verifiedAt: optionalText(value.verifiedAt, 'verification', 64),
  });
};
const experienceLevelsOf = (value: unknown): readonly RoleExperienceLevel[] => {
  if (!Array.isArray(value) || value.length === 0) fail('experience-levels');
  return Object.freeze(value.map((level: unknown) => {
    if (typeof level !== 'string'
      || !(ROLE_CARD_EXPERIENCE_LEVELS as readonly string[]).includes(level)) fail('experience-levels');
    return level as RoleExperienceLevel;
  }));
};
const traitsOf = (value: unknown): readonly string[] => {
  if (!Array.isArray(value) || value.length > 32) fail('traits');
  return Object.freeze(value.map((entry: unknown) => {
    if (typeof entry !== 'string' || !entry.trim() || entry.length > 64) fail('traits');
    return entry;
  }));
};
const CLINICAL_STANDARD_IDS = new Set(CLINICAL_STANDARDS.map((standard) => standard.id));
const standardsOf = (value: unknown): readonly string[] => {
  if (!Array.isArray(value) || value.length > 64) fail('standards');
  return Object.freeze(value.map((entry: unknown) => {
    if (typeof entry !== 'string' || !CLINICAL_STANDARD_IDS.has(entry)) fail(`standards:${String(entry)}`);
    return entry;
  }));
};
const providerOf = (value: unknown): RoleCardProvider => {
  if (!isPlainObject(value)) fail('provider');
  closedKeys(value, ['pluginId', 'pluginVersion', 'agentVersion'], 'provider');
  return Object.freeze({
    pluginId: roleIdentifier(value.pluginId, 'provider'),
    pluginVersion: text(value.pluginVersion, 'provider', 32),
    agentVersion: text(value.agentVersion, 'provider', 32),
  });
};

/** 契约：把任意输入规范化为封闭键的 2.0 角色卡（字段齐全、guidance ≤4096、decisionRights 只含
 *  A1/A2/A3 三个键），任何畸形都以 ROLE_CARD_INVALID 拒绝；键序与 ROLE_CARDS_V2 一致，摘要复算才可比对。 */
export function normalizeCardV2(value: unknown): ClinicalRoleCardV2 {
  if (!isPlainObject(value)) fail('card');
  closedKeys(value, CARD_KEYS, 'unknown-field');
  if (!Array.isArray(value.responsibilities) || !Array.isArray(value.deliverables)
    || !Array.isArray(value.definitionOfDone) || !Array.isArray(value.capabilities)
    || !Array.isArray(value.dataVisibility)) fail('card');
  if (typeof value.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(value.version)) fail('version');
  return Object.freeze({
    id: roleIdentifier(value.id, 'id'),
    version: value.version,
    names: namesOf(value.names),
    mission: text(value.mission, 'mission', 512),
    responsibilities: strings(value.responsibilities, 'responsibilities'),
    deliverables: strings(value.deliverables, 'deliverables'),
    definitionOfDone: strings(value.definitionOfDone, 'definition-of-done'),
    checklists: checklistsOf(value.checklists),
    knowledgeLens: knowledgeLensOf(value.knowledgeLens),
    capabilities: strings(value.capabilities, 'capabilities'),
    dataVisibility: strings(value.dataVisibility, 'data-visibility'),
    handoff: handoffOf(value.handoff),
    decisionRights: decisionRightsOf(value.decisionRights),
    independence: independenceOf(value.independence),
    guidance: text(value.guidance, 'guidance', 4096),
    priority: priorityOf(value.priority),
    provider: providerOf(value.provider),
    verification: verificationOf(value.verification),
    ...(value.experienceLevels === undefined
      ? {}
      : { experienceLevels: experienceLevelsOf(value.experienceLevels) }),
    ...(value.standards === undefined
      ? {}
      : { standards: standardsOf(value.standards) }),
    ...(value.traits === undefined ? {} : { traits: traitsOf(value.traits) }),
  });
}

/** 契约：在 normalizeCardV2 之上增加字典成员校验——id 不在岗位字典里的卡一律拒绝。 */
export function parseRoleCardV2(value: unknown, dictionary: RoleDictionaryV1): ClinicalRoleCardV2 {
  const card = normalizeCardV2(value);
  if (!dictionary.roles.some((entry) => entry.id === card.id)) fail(`unknown-id:${card.id}`);
  return card;
}
