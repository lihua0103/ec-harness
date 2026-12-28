/** 角色卡经验内容验证：确定性验证执行体（platform.validator）对岗位经验字段做逐项检查，
 *  签发与卡内容摘要绑定的回执。回执只证明「检查项在签发时全部通过且内容未被改动」，
 *  不冒充业务/QA 人工核验；卡内容变更或回执摘要不符时授权侧仍拒绝生产使用（fail-closed）。 */
import { createHash } from 'node:crypto';
import { CLINICAL_STANDARDS } from '../clinical-standards.js';
import type { ClinicalRoleCardV2 } from './card-v2.js';
import { loadRoleDictionary } from './dictionary.js';

export const ROLE_CARD_VALIDATION_RECEIPT_SCHEMA = 'dsh.role-card-validation-receipt/1';
export const ROLE_CARD_VALIDATOR_ROLE = 'platform.validator';

export const ROLE_CARD_VALIDATION_CHECKS = [
  'dictionary-member',
  'required-fields-nonempty',
  'standards-known',
  'standards-have-verified-rule',
  'checklists-nonempty',
  'definition-of-done-nonempty',
  'experience-levels-declared',
] as const;
export type RoleCardValidationCheck = typeof ROLE_CARD_VALIDATION_CHECKS[number];

export interface RoleCardValidationReceipt {
  readonly schema: typeof ROLE_CARD_VALIDATION_RECEIPT_SCHEMA;
  readonly roleId: string;
  readonly version: string;
  readonly contentDigest: string;
  readonly checks: readonly RoleCardValidationCheck[];
  readonly validatorRole: string;
  readonly validatedAt: string;
}

export interface RoleCardValidationResult {
  readonly ok: boolean;
  readonly problems: readonly string[];
  readonly checks: readonly RoleCardValidationCheck[];
}

const HEX64 = /^[a-f0-9]{64}$/;
const STANDARD_IDS = new Set(CLINICAL_STANDARDS.map((standard) => standard.id));
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** 内容摘要：对参与经验与规范的字段做规范 JSON（对象键排序）后 sha256；不含 provider/verification。 */
export function roleCardContentDigest(card: ClinicalRoleCardV2): string {
  const content = {
    id: card.id,
    version: card.version,
    names: { zh: card.names.zh, en: card.names.en },
    mission: card.mission,
    responsibilities: [...card.responsibilities],
    deliverables: [...card.deliverables],
    definitionOfDone: [...card.definitionOfDone],
    checklists: card.checklists.map((entry) => ({ scenarioFamily: entry.scenarioFamily, items: [...entry.items] })),
    knowledgeLens: {
      topics: [...card.knowledgeLens.topics],
      scenarioFamilies: [...card.knowledgeLens.scenarioFamilies],
      pageSets: [...card.knowledgeLens.pageSets],
      edcFamilies: [...card.knowledgeLens.edcFamilies],
    },
    capabilities: [...card.capabilities],
    dataVisibility: [...card.dataVisibility],
    handoff: { accepts: [...card.handoff.accepts], produces: [...card.handoff.produces] },
    decisionRights: { A3: [...card.decisionRights.A3], A2: [...card.decisionRights.A2], A1: [...card.decisionRights.A1] },
    independence: { mustDifferFrom: [...card.independence.mustDifferFrom], executionDomainLevel: card.independence.executionDomainLevel },
    guidance: card.guidance,
    priority: card.priority,
    standards: [...(card.standards ?? [])],
    experienceLevels: [...(card.experienceLevels ?? [])],
    traits: [...(card.traits ?? [])],
  };
  return createHash('sha256').update(JSON.stringify(content), 'utf8').digest('hex');
}

const hasStandardsWithVerifiedRule = (card: ClinicalRoleCardV2): boolean => {
  const ids = card.standards ?? [];
  if (ids.length === 0) return false;
  return CLINICAL_STANDARDS.some((standard) =>
    ids.includes(standard.id) && standard.rules.some((rule) => rule.status === 'verified'));
};

/** 对一张卡运行全部确定性检查，返回通过与失败项（不抛错）。 */
export function validateRoleCardExperience(
  card: ClinicalRoleCardV2,
  dictionary = loadRoleDictionary(),
): RoleCardValidationResult {
  const problems: string[] = [];
  const passed: RoleCardValidationCheck[] = [];
  const platformRole = card.id.startsWith('platform.');
  if (dictionary.roles.some((entry) => entry.id === card.id)) passed.push('dictionary-member');
  else problems.push(`dictionary-member:${card.id}`);

  const nonEmpty = card.mission.trim().length > 0
    && card.responsibilities.length > 0 && card.deliverables.length > 0
    && card.handoff.accepts.length + card.handoff.produces.length > 0
    && card.guidance.trim().length > 0;
  if (nonEmpty) passed.push('required-fields-nonempty');
  else problems.push('required-fields-nonempty');

  const standards = card.standards ?? [];
  if (standards.every((id) => STANDARD_IDS.has(id))) passed.push('standards-known');
  else problems.push('standards-known');

  if (platformRole || hasStandardsWithVerifiedRule(card)) passed.push('standards-have-verified-rule');
  else problems.push('standards-have-verified-rule');

  if (card.checklists.length > 0 && card.checklists.every((entry) => entry.items.length > 0)) passed.push('checklists-nonempty');
  else problems.push('checklists-nonempty');

  if (card.definitionOfDone.length > 0) passed.push('definition-of-done-nonempty');
  else problems.push('definition-of-done-nonempty');

  if (platformRole || (card.experienceLevels !== undefined && card.experienceLevels.length > 0)) passed.push('experience-levels-declared');
  else problems.push('experience-levels-declared');

  return Object.freeze({ ok: problems.length === 0, problems: Object.freeze(problems), checks: Object.freeze(passed) });
}

/** 签发回执：所有检查通过才签发；未通过返回 undefined（不签半成品）。 */
export function createRoleCardValidationReceipt(
  card: ClinicalRoleCardV2,
  options: { validatedAt: string; dictionary?: ReturnType<typeof loadRoleDictionary> },
): RoleCardValidationReceipt | undefined {
  const result = validateRoleCardExperience(card, options.dictionary);
  if (!result.ok) return undefined;
  return Object.freeze({
    schema: ROLE_CARD_VALIDATION_RECEIPT_SCHEMA,
    roleId: card.id,
    version: card.version,
    contentDigest: roleCardContentDigest(card),
    checks: Object.freeze(ROLE_CARD_VALIDATION_CHECKS.filter((check) => result.checks.includes(check))),
    validatorRole: ROLE_CARD_VALIDATOR_ROLE,
    validatedAt: options.validatedAt,
  });
}

/** 解析回执：封闭键与字段形状校验；畸形返回 undefined（授权侧据此拒绝）。 */
export function parseRoleCardValidationReceipt(value: unknown): RoleCardValidationReceipt | undefined {
  if (!isRecord(value)) return undefined;
  const keys = ['schema', 'roleId', 'version', 'contentDigest', 'checks', 'validatorRole', 'validatedAt'];
  if (Object.keys(value).some((key) => !keys.includes(key))) return undefined;
  if (value.schema !== ROLE_CARD_VALIDATION_RECEIPT_SCHEMA) return undefined;
  if (typeof value.roleId !== 'string' || !value.roleId) return undefined;
  if (typeof value.version !== 'string' || !value.version) return undefined;
  if (typeof value.contentDigest !== 'string' || !HEX64.test(value.contentDigest)) return undefined;
  if (typeof value.validatorRole !== 'string' || value.validatorRole !== ROLE_CARD_VALIDATOR_ROLE) return undefined;
  if (typeof value.validatedAt !== 'string' || Number.isNaN(Date.parse(value.validatedAt))) return undefined;
  if (!Array.isArray(value.checks) || value.checks.length !== ROLE_CARD_VALIDATION_CHECKS.length) return undefined;
  if (ROLE_CARD_VALIDATION_CHECKS.some((check) => !(value.checks as unknown[]).includes(check))) return undefined;
  return Object.freeze({
    schema: ROLE_CARD_VALIDATION_RECEIPT_SCHEMA,
    roleId: value.roleId,
    version: value.version,
    contentDigest: value.contentDigest,
    checks: Object.freeze([...ROLE_CARD_VALIDATION_CHECKS]),
    validatorRole: ROLE_CARD_VALIDATOR_ROLE,
    validatedAt: value.validatedAt,
  });
}

/** 核验回执与卡的绑定：角色/版本/内容摘要逐项一致，且全部检查在通过清单里。 */
export function verifyRoleCardValidationReceipt(
  card: ClinicalRoleCardV2,
  receipt: unknown,
): boolean {
  const parsed = parseRoleCardValidationReceipt(receipt);
  if (parsed === undefined) return false;
  if (parsed.roleId !== card.id || parsed.version !== card.version) return false;
  if (parsed.contentDigest !== roleCardContentDigest(card)) return false;
  return ROLE_CARD_VALIDATION_CHECKS.every((check) => parsed.checks.includes(check));
}
