/** 权威元数据（KNW-21）：类型与单点解析校验。纯校验——不读库、不碰服务；
 *  错误沿用包内 `new Error(CODE)` 约定：KNOWLEDGE_AUTHORITY_INVALID / _DATES_INVALID / _CONDITION_INVALID。 */

/** 权威类别（KNW-21）：法规/指南、受控 SOP/WI、模板、技术方法、项目决定、缺陷模式。 */
export type AuthorityCategory = 'regulation' | 'sop' | 'template' | 'method' | 'project-decision' | 'defect-pattern';

/** 类别封闭枚举。 */
export const AUTHORITY_CATEGORIES: readonly AuthorityCategory[] = [
  'regulation',
  'sop',
  'template',
  'method',
  'project-decision',
  'defect-pattern',
];

/** 适用条件字段：法域与项目直取检索上下文，其余九键与项目档案十字段对齐。 */
export type AuthorityConditionField =
  | 'jurisdiction'
  | 'projectId'
  | 'edcFamily'
  | 'edcVersion'
  | 'studyType'
  | 'phase'
  | 'design'
  | 'therapeuticArea'
  | 'deliveryLanguage'
  | 'protocolVersion'
  | 'alsVersion';

/** 条件字段封闭枚举。 */
export const AUTHORITY_CONDITION_FIELDS: readonly AuthorityConditionField[] = [
  'jurisdiction',
  'projectId',
  'edcFamily',
  'edcVersion',
  'studyType',
  'phase',
  'design',
  'therapeuticArea',
  'deliveryLanguage',
  'protocolVersion',
  'alsVersion',
];

/** 单条适用条件：eq 单值 / in 列表；value 形状随 op 封闭。 */
export type AuthorityCondition =
  | { field: AuthorityConditionField; op: 'eq'; value: string }
  | { field: AuthorityConditionField; op: 'in'; value: readonly string[] };

/** 权威元数据（KNW-21）：随草稿落盘的可选块；日期为 YYYY-MM-DD（含当日）。 */
export interface KnowledgeAuthority {
  category: AuthorityCategory;
  /** 权威主体（如 'EMA' / 'NMPA' / 'SOP-CTR-001'）：跨权威升级据此判异。 */
  authority: string;
  /** 声明法域列表（业务法域，非驻留区域）：缺省 = 不限法域；上下文法域未知 → 待补证。 */
  jurisdiction?: readonly string[];
  effectiveFrom?: string;
  expiresAt?: string;
  /** 现行性：verified = 已核对；unknown = 未知（仅 regulation 类别在结果如实标注，不作强制判定）。 */
  currency?: 'verified' | 'unknown';
  conditions?: readonly AuthorityCondition[];
  supportedActions?: readonly string[];
  evidence?: readonly string[];
  /** 模板槽位（category='template' 必填非空）。 */
  templateSlots?: readonly string[];
}

const AUTHORITY_KEYS: readonly string[] = [
  'category',
  'authority',
  'jurisdiction',
  'effectiveFrom',
  'expiresAt',
  'currency',
  'conditions',
  'supportedActions',
  'evidence',
  'templateSlots',
];
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function fail(code: string): never {
  throw new Error(code);
}
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

/** 非空字符串项列表（白名单列表字段通用）：数组、逐项非空字符串、有界；否则 codePrefix:key。 */
function parseStringList(value: unknown, key: string, maxItems: number, maxLength: number, codePrefix = 'KNOWLEDGE_AUTHORITY_INVALID'): string[] {
  if (!Array.isArray(value) || !value.length || value.length > maxItems) fail(`${codePrefix}:${key}`);
  return value.map((item) => {
    if (typeof item !== 'string' || !item.trim() || item.length > maxLength) fail(`${codePrefix}:${key}`);
    return item;
  });
}

/** YYYY-MM-DD 且为真实日历日；否则 KNOWLEDGE_AUTHORITY_DATES_INVALID:key。 */
function parseAuthorityDate(value: unknown, key: string): string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) fail(`KNOWLEDGE_AUTHORITY_DATES_INVALID:${key}`);
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) fail(`KNOWLEDGE_AUTHORITY_DATES_INVALID:${key}`);
  return value;
}

/** 单条条件解析：封闭键、字段/操作符在枚举、value 形状随 op 且非空；否则 KNOWLEDGE_AUTHORITY_CONDITION_INVALID[:why]。 */
function parseAuthorityCondition(value: unknown): AuthorityCondition {
  if (!isPlainObject(value) || Object.keys(value).sort().join(',') !== 'field,op,value')
    fail('KNOWLEDGE_AUTHORITY_CONDITION_INVALID');
  const field = AUTHORITY_CONDITION_FIELDS.find((candidate) => candidate === value.field);
  if (!field) fail('KNOWLEDGE_AUTHORITY_CONDITION_INVALID:field');
  if (value.op === 'eq') {
    if (typeof value.value !== 'string' || !value.value.trim() || value.value.length > 200)
      fail('KNOWLEDGE_AUTHORITY_CONDITION_INVALID:value');
    return { field, op: 'eq', value: value.value };
  }
  if (value.op === 'in') {
    const values = parseStringList(value.value, 'value', 32, 200, 'KNOWLEDGE_AUTHORITY_CONDITION_INVALID');
    return { field, op: 'in', value: values };
  }
  return fail('KNOWLEDGE_AUTHORITY_CONDITION_INVALID:op');
}

/** 解析并校验权威元数据（KNW-21 单点）：封闭键 + 逐字段校验 + 模板槽位要求；返回仅含已知键的规范化对象。
 *  形状/取值非法抛 KNOWLEDGE_AUTHORITY_INVALID[:key]，日期抛 KNOWLEDGE_AUTHORITY_DATES_INVALID[:key]，
 *  条件抛 KNOWLEDGE_AUTHORITY_CONDITION_INVALID[:why]。 */
export function parseKnowledgeAuthority(value: unknown): KnowledgeAuthority {
  if (!isPlainObject(value)) fail('KNOWLEDGE_AUTHORITY_INVALID');
  const unknownKey = Object.keys(value).find((key) => !AUTHORITY_KEYS.includes(key));
  if (unknownKey !== undefined) fail(`KNOWLEDGE_AUTHORITY_INVALID:${unknownKey}`);
  const category = AUTHORITY_CATEGORIES.find((candidate) => candidate === value.category);
  if (!category) fail('KNOWLEDGE_AUTHORITY_INVALID:category');
  if (typeof value.authority !== 'string' || !value.authority.trim() || value.authority.length > 200)
    fail('KNOWLEDGE_AUTHORITY_INVALID:authority');
  const result: KnowledgeAuthority = { category, authority: value.authority };
  if (value.jurisdiction !== undefined) result.jurisdiction = parseStringList(value.jurisdiction, 'jurisdiction', 32, 64);
  const effectiveFrom = value.effectiveFrom === undefined ? undefined : parseAuthorityDate(value.effectiveFrom, 'effectiveFrom');
  const expiresAt = value.expiresAt === undefined ? undefined : parseAuthorityDate(value.expiresAt, 'expiresAt');
  if (effectiveFrom !== undefined && expiresAt !== undefined && effectiveFrom > expiresAt)
    fail('KNOWLEDGE_AUTHORITY_DATES_INVALID:order');
  if (effectiveFrom !== undefined) result.effectiveFrom = effectiveFrom;
  if (expiresAt !== undefined) result.expiresAt = expiresAt;
  if (value.currency !== undefined) {
    const currency = value.currency === 'verified' ? 'verified' : value.currency === 'unknown' ? 'unknown' : fail('KNOWLEDGE_AUTHORITY_INVALID:currency');
    result.currency = currency;
  }
  if (value.conditions !== undefined) {
    if (!Array.isArray(value.conditions) || value.conditions.length > 64) fail('KNOWLEDGE_AUTHORITY_CONDITION_INVALID');
    result.conditions = value.conditions.map(parseAuthorityCondition);
  }
  if (value.supportedActions !== undefined)
    result.supportedActions = parseStringList(value.supportedActions, 'supportedActions', 32, 200);
  if (value.evidence !== undefined) result.evidence = parseStringList(value.evidence, 'evidence', 64, 512);
  if (value.templateSlots !== undefined) result.templateSlots = parseStringList(value.templateSlots, 'templateSlots', 64, 200);
  if (category === 'template' && !result.templateSlots) fail('KNOWLEDGE_AUTHORITY_INVALID:templateSlots');
  return result;
}
