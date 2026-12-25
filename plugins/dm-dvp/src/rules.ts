/** DVP 规则 IR：列语义对齐公司模板（docs/DVP-TEMPLATE-SCHEMA.md，实例 TAISHAN-304 V2.0 结构）。
 *  本模块只定义数据形状、诊断校验与外部输入宽容归一；生成物一律是候选（CANDIDATE），不是已验证 DVP。 */
import type {LogicParseResult} from './firewhen.js';
import {parseLogic} from './firewhen.js';

export type QueryType = 'Date' | 'Custom' | 'Missing' | 'Range';
export const QUERY_TYPES: readonly QueryType[] = ['Date', 'Custom', 'Missing', 'Range'];

/** Dynamic Type 8 枚举：按 Rave 公司模板实物词表（基线与实物 Type 列实际使用 Subject Status；
 *  docs/DVP-TEMPLATE-SCHEMA.md §9.2 记 Subject Status 为工作簿定义层术语）。越枚举记
 *  DYNAMIC_TYPE_UNRECOGNIZED 并在 preview/write 阻断（R5：生成侧不得误用动作名）。
 *  多 EDC 词形差异走适配器维度：其他 EDC 适配器可传入自身词表（如 Participant Status）；Rave 交付件按此表。 */
export type DynamicType = 'Dynamic Field' | 'Dynamic Search list' | 'Dynamic Page' | 'Derivation' | 'Dynamic Visit' | 'Subject Status' | 'Dynamic Option' | 'Add Event';
export const DYNAMIC_TYPES: readonly DynamicType[] = ['Dynamic Field', 'Dynamic Search list', 'Dynamic Page', 'Derivation', 'Dynamic Visit', 'Subject Status', 'Dynamic Option', 'Add Event'];
/** Rave 实物词：受试者状态动作的 Type 值为 Subject Status（与 Subject Status 定义页同源词，不判为混淆）。 */
export const SUBJECT_STATUS_DYNAMIC_TYPE: DynamicType = 'Subject Status';
export const SUBJECT_STATUS_SHEET_NAME = 'Subject Status';
/** 其他 EDC 适配器可能使用的本地词（如 Participant Status）；不属于 Rave 模板词表，写进 Rave Type 列按越枚举阻断。 */
export const PARTICIPANT_STATUS_DYNAMIC_TYPE_ALIAS = 'Participant Status';
/** 阻断级诊断码：preview 与正式写簿同口径拒绝落盘（不是仅计数）——
 *  R5/R7 真实缺陷：Related Field 丢失 / 日期窗口逻辑退化 / Dynamic 类型越枚举 / ManualReview 字段级方案条款混入 listing 页。 */
export const BLOCKING_ISSUE_CODES = ['RELATED_FIELDS_REQUIRED', 'LOGIC_NOT_STRUCTURED', 'DYNAMIC_TYPE_UNRECOGNIZED', 'MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING'] as const;
export function isBlockingIssue(issue: string): boolean {
  return BLOCKING_ISSUE_CODES.some((code) => issue === code || issue.startsWith(`${code}:`));
}
/** 字段引用归一：忽略大小写、空白与 . _ - 分隔（EX.EXDAT / EX EXDAT / EXEXDAT 视为同一字段引用）。 */
export function normalizeFieldRef(text: string): string {
  return text.replace(/[\s._-]+/g, '').toLowerCase();
}

export interface ChangeMark { action: 'Add' | 'Update' | 'Delete'; version: string; }

export interface CrossFieldRule {
  id: string;
  changeMark: ChangeMark | null;
  /** 源模板变更标记原文；存在时写簿层不经过 mark/version 归一。 */
  changeMarkRaw?: string;
  visits: string;
  formName: string;
  targetField: string;
  relatedFields: string[];
  /** 源模板相关字段列原文透传；存在时写簿层原样写出，列表 IR 仍保留用于语义校验。 */
  relatedFieldsRaw?: string;
  /** Ordered source-cell projection for exact template transport; IR fields remain available for validation. */
  sourceCells?: string[];
  queryType: QueryType | string;
  discrepancyText: string;
  logic: string;
  /** DXP 实物形态：Testcase 两列的示例值（触发的用例值 / 未触发的用例值，由生成方按逻辑推导，
   *  交付前由项目团队核对；UAT 三列留空纪律不涉及这两列——它们是规则行内的测试示例，不是行内 UAT 留档）。 */
  testcaseFired?: string;
  testcaseNotFired?: string;
  /** 锚点对账（缺陷 f）：本规则对应的应写清单锚点 id（应写清单见 docs/DVP-RULE-COUNTING-SPEC.md）。 */
  anchorRef?: string;
  logicParse?: LogicParseResult;
  issues: string[];
}

export interface FieldLevelSpec {
  changeMark: ChangeMark | null;
  /** 源模板变更标记原文；存在时写簿层不经过 mark/version 归一。 */
  changeMarkRaw?: string;
  formOid: string; formName: string; fieldOid: string; preText: string;
  controlType: string; dataFormat: string;
  isLog: boolean | null; isRequired: boolean | null;
  queryFutureDate: boolean | null; queryNonConformance: boolean | null;
  /** 锚点对账（缺陷 f）：对应的应写清单锚点 id。 */
  anchorRef?: string;
  /** 源模板布尔列原值透传：传入字符串时写簿层原样输出；缺省仍按 boolText 归一。 */
  isLogRaw?: string;
  isRequiredRaw?: string;
  queryFutureDateRaw?: string;
  queryNonConformanceRaw?: string;
  /** 源模板字段级规则 IR 之外的尾随列，按原序透传；缺省不生成尾列。 */
  extra?: string[];
  sourceCells?: string[];
  issues: string[];
}

export interface ManualReviewProgramming {
  assign: string; columnHeading: string;
  /** 条数在任何情况下都返回。 */
  testCaseSubjectCount: number; dmCommentCount: number; dbdCommentCount: number;
  /** TEST CASE / DM / DBD 评审意见原值一并返回。 */
  testCase?: string; dmComment?: string; dbdComment?: string;
}

export interface ManualReviewRule {
  id: string;
  sheet?: string;
  changeMark: ChangeMark | null;
  /** 源模板变更标记原文；存在时写簿层不经过 mark/version 归一。 */
  changeMarkRaw?: string;
  visits: string; formName: string;
  relatedFields: string; reportDescription: string; discrepancyText: string;
  logic: string;
  /** 锚点对账（缺陷 f）：对应的应写清单锚点 id。 */
  anchorRef?: string;
  programming: ManualReviewProgramming | null;
  /** 附加单元格（对齐实物 MR 多出的列，如 Pass/Fail、核查结论等；由生成方按实物列形提供，候选内容）。 */
  extra?: string[];
  sourceCells?: string[];
  issues: string[];
}

export interface DynamicSpec {
  id: string;
  changeMark: ChangeMark | null;
  /** 源模板变更标记原文；存在时写簿层不经过 mark/version 归一。 */
  changeMarkRaw?: string;
  formName: string; fieldName: string; type: string;
  visits?: string; discrepancyText?: string; condition?: string;
  /** 锚点对账（缺陷 f）：对应的应写清单锚点 id。 */
  anchorRef?: string;
  /** 源模板中超出规则 IR 的尾随列，按原序写出；缺省不产生尾列。 */
  extra?: string[];
  sourceCells?: string[];
  issues: string[];
}

export interface VersionRow { version: string; date: string; modifiedBy: string; comments: string; }

export interface DvpDocument {
  workbookPath: string; sha256: string;
  sheets: Array<{ name: string; sheetId: string; visibility: string; role: string; note?: string }>;
  versionHistory: VersionRow[];
  crossField: CrossFieldRule[];
  fieldLevel: FieldLevelSpec[];
  manualReview: ManualReviewRule[];
  dynamic: DynamicSpec[];
}

export class RulesInputError extends Error { constructor(readonly code: string) { super(code); } }

const TEXT_CAP = 4000, ID_CAP = 80;

export function parseChangeMark(raw: string): ChangeMark | null {
  const text = raw.trim();
  if (!text) return null;
  const slash = text.indexOf('/');
  if (slash < 0) return { action: 'Update', version: text };
  const action = text.slice(0, slash).trim();
  const version = text.slice(slash + 1).trim();
  if (!['Add', 'Update', 'Delete'].includes(action)) return null;
  return { action: action as ChangeMark['action'], version };
}

export function parseBool(raw: string): boolean | null {
  const text = raw.trim().toLowerCase();
  if (!text) return null;
  if (['true', '1', 'yes'].includes(text)) return true;
  if (['false', '0', 'no'].includes(text)) return false;
  return null;
}

/** 列表单元格拆分：换行/分号/逗号；不用斜杠（字段名可能含斜杠）。 */
export function splitList(value: string): string[] {
  return value.split(/\r?\n|\s*[;,]\s*/).map((s) => s.trim()).filter(Boolean);
}

/** 逻辑与 Related Field 的绑定校验（阻断级）：
 *  - 逻辑不能解析为结构化比较/缺失结构（自由文本/乱码）→ LOGIC_NOT_STRUCTURED（日期窗口等逻辑不得退化为叙述文本）；
 *  - 结构化逻辑引用了 targetField 以外的字段而 relatedFields 为空 → RELATED_FIELDS_REQUIRED（Related Field 丢失）；
 *  - 单字段规则（逻辑只引用 targetField）不要求 relatedFields，不误报。 */
function validateLogicBinding(rule: CrossFieldRule): string[] {
  if (!rule.logic) return [];
  const parsed = parseLogic(rule.logic);
  if (parsed.status !== 'structured') {
    return [`LOGIC_NOT_STRUCTURED:${parsed.diagnostics[0]?.code ?? 'NOT_STRUCTURED'}`];
  }
  if (rule.relatedFields.length > 0) return [];
  const target = normalizeFieldRef(rule.targetField);
  const outside = [...new Set(parsed.fields.filter((field) => normalizeFieldRef(field) !== target))];
  if (outside.length === 0) return [];
  return [`RELATED_FIELDS_REQUIRED:${outside.join(',')}`];
}

export function validateCrossFieldRule(rule: CrossFieldRule): string[] {
  const issues: string[] = [];
  if (!rule.id) issues.push('MISSING_UNIQUE_ID');
  else if (rule.id.length > ID_CAP) issues.push('ID_TOO_LONG');
  if (!rule.formName) issues.push('MISSING_FORM_NAME');
  if (!rule.targetField) issues.push('MISSING_TARGET_FIELD');
  if (!QUERY_TYPES.includes(rule.queryType as QueryType)) issues.push(`QUERY_TYPE_UNRECOGNIZED:${rule.queryType || '(empty)'}`);
  if (!rule.discrepancyText) issues.push('MISSING_DISCREPANCY_TEXT');
  else if (rule.discrepancyText.length > TEXT_CAP) issues.push('DISCREPANCY_TEXT_TOO_LONG');
  if (!rule.logic) issues.push('MISSING_LOGIC');
  else if (rule.logic.length > TEXT_CAP) issues.push('LOGIC_TOO_LONG');
  issues.push(...validateLogicBinding(rule));
  return issues;
}

export function validateFieldLevel(spec: FieldLevelSpec): string[] {
  const issues: string[] = [];
  if (!spec.formOid) issues.push('MISSING_FORM_OID');
  if (!spec.fieldOid) issues.push('MISSING_FIELD_OID');
  if (!spec.formName) issues.push('MISSING_FORM_NAME');
  for (const [key, value] of [['isLog', spec.isLog], ['isRequired', spec.isRequired], ['queryFutureDate', spec.queryFutureDate], ['queryNonConformance', spec.queryNonConformance]] as const) {
    if (value === null) issues.push(`BOOL_UNPARSEABLE:${key}`);
  }
  return issues;
}

/** Dynamic 行校验：必填项 + 目标适配器词表（默认 Rave 实物 8 枚举，含 Subject Status）；
 *  越枚举记 DYNAMIC_TYPE_UNRECOGNIZED 并在 preview/write 阻断（R5/R7）。
 *  Subject Status 是 Rave 模板 Type 列的合法登记值（基线实物使用），不得判为混淆；
 *  Participant Status 等其他 EDC 本地词由适配器词表表达，不在 Rave 词表内按越枚举阻断。
 *  Discrepancy Text Message 是 Dynamic 页的业务提示列：整列空会让该页失去可执行语义（R6：236/236 空），
 *  行级必填诊断 + 写簿层母本交付件整列空硬门禁双保险。 */
export function validateDynamic(spec: DynamicSpec, vocabulary: readonly string[] = DYNAMIC_TYPES): string[] {
  const issues: string[] = [];
  if (!spec.id) issues.push('MISSING_UNIQUE_ID');
  else if (spec.id.length > ID_CAP) issues.push('ID_TOO_LONG');
  if (!spec.formName) issues.push('MISSING_FORM_NAME');
  if (!spec.type) issues.push('MISSING_TYPE');
  else if (!vocabulary.includes(spec.type)) issues.push(`DYNAMIC_TYPE_UNRECOGNIZED:${spec.type}`);
  if (!spec.discrepancyText) issues.push('MISSING_DISCREPANCY_TEXT');
  return issues;
}

/** ManualReview listing 级口径校验（R7）：人工复核页承载 listing 级审阅（Raw data / Data listing），
 *  行必须带 listing 级语义特征（LISTING_* 编号、Data listing / Raw data / Rawdata、All field / 所有字段）。
 *  明显字段级方案条款型行（无任何 listing 特征，且 ID 形如 MR-001 / 单字段点号引用 / 引用方案章节条款）
 *  记 MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING 阻断，避免把字段级核对写进人工 listing 页。 */
const LISTING_LEVEL_SIGNAL = /listing|raw\s*data|rawdata|all\s*field|所有字段|全部字段/i;
const FIELD_LEVEL_PROTOCOL_CLAUSE = /方案\s*(?:§|第\s*[0-9一二三四五六七八九十]|章节)|protocol\s*(?:§|section)/i;
const FIELD_LEVEL_MR_ID = /^MR[_-]?\d+$/i;
const DOTTED_FIELD_REF = /(?:^|[\s,;，；])[A-Za-z][A-Za-z0-9_]*\.[A-Za-z0-9_]+(?:$|[\s,;，；])/;

export function validateManualReviewListingLevel(
  rule: Pick<ManualReviewRule, 'id' | 'relatedFields' | 'reportDescription' | 'discrepancyText' | 'logic'>,
): string[] {
  const text = [rule.id, rule.relatedFields, rule.reportDescription, rule.discrepancyText, rule.logic].join('\n');
  if (LISTING_LEVEL_SIGNAL.test(text)) return [];
  const fieldLevelId = FIELD_LEVEL_MR_ID.test(rule.id.trim());
  const protocolClause = FIELD_LEVEL_PROTOCOL_CLAUSE.test(text);
  const dottedField = DOTTED_FIELD_REF.test(rule.relatedFields);
  if (!fieldLevelId && !protocolClause && !dottedField) return [];
  return [`MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING:${rule.id || '(row)'}`];
}

/** 附带逻辑解析（fire-when）并合并诊断；不修改输入对象。 */
export function withLogicParse(rule: CrossFieldRule): CrossFieldRule {
  const logicParse = rule.logic ? parseLogic(rule.logic) : undefined;
  const issues = [
    ...rule.issues,
    ...validateCrossFieldRule(rule),
    ...(logicParse?.diagnostics.map((d) => `LOGIC:${d.code}`) ?? []),
  ];
  return {...rule, logicParse, issues: [...new Set(issues)]};
}

const asString = (value: unknown): string => typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value).trim();
const asStringArray = (value: unknown): string[] => Array.isArray(value) ? value.map(asString).filter((s) => s) : splitList(asString(value));

/** 宽容归一外部传入的单条规则：字符串字段强制 string，relatedFields 接受数组或分隔文本。
 *  识别别名：form→formName、fields 数组（首元素→targetField、其余→relatedFields）、
 *  message→discrepancyText、targetedField→targetField、relatedField→relatedFields；
 *  其余未识别键由 input 层逐条上报（UNKNOWN_KEYS_IGNORED），不静默丢弃。 */
export function coerceRuleInput(value: unknown): CrossFieldRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RulesInputError('RULE_NOT_OBJECT');
  const rec = value as Record<string, unknown>;
  const changeMark = coerceChangeMark(rec.changeMark);
  const fieldList = asStringArray(rec.fields);
  const relatedRaw = rec.relatedFields === undefined ? rec.relatedField : rec.relatedFields;
  const rule: CrossFieldRule = {
    id: asString(rec.id),
    changeMark,
    changeMarkRaw: typeof rec.changeMarkRaw === 'string' ? rec.changeMarkRaw : undefined,
    visits: asString(rec.visits),
    formName: asString(rec.formName ?? rec.form),
    targetField: asString(rec.targetField ?? rec.targetedField) || fieldList[0] || '',
    relatedFields: relatedRaw === undefined ? fieldList.slice(1) : asStringArray(relatedRaw),
    relatedFieldsRaw: typeof rec.relatedFieldsRaw === 'string' ? rec.relatedFieldsRaw : undefined,
    sourceCells: Array.isArray(rec.sourceCells) ? rec.sourceCells.map(asString) : undefined,
    queryType: asString(rec.queryType),
    discrepancyText: asString(rec.discrepancyText ?? rec.message),
    logic: asString(rec.logic),
    testcaseFired: rec.testcaseFired === undefined ? undefined : asString(rec.testcaseFired),
    testcaseNotFired: rec.testcaseNotFired === undefined ? undefined : asString(rec.testcaseNotFired),
    anchorRef: rec.anchorRef === undefined ? undefined : asString(rec.anchorRef) || undefined,
    issues: [],
  };
  return {...rule, issues: validateCrossFieldRule(rule)};
}

/** Add/Delete/Update 变更标记归一：'Add/V2.0' 文本或 {action,version} 对象；未知动作 → null。 */
export function coerceChangeMark(raw: unknown): ChangeMark | null {
  if (typeof raw === 'string') return parseChangeMark(raw);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const action = asString((raw as Record<string, unknown>).action);
    if (['Add', 'Update', 'Delete'].includes(action)) {
      return { action: action as ChangeMark['action'], version: asString((raw as Record<string, unknown>).version) };
    }
  }
  return null;
}

/** 解析工具入参 rulesJson：接受规则数组或 {crossField:[...]}。 */
export function parseRulesJson(text: string): CrossFieldRule[] {
  if (text.length > 1_000_000) throw new RulesInputError('RULES_PAYLOAD_TOO_LARGE');
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new RulesInputError('INVALID_RULES_JSON'); }
  let list: unknown[] | null = null;
  if (Array.isArray(parsed)) list = parsed;
  else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).crossField)) {
    list = (parsed as Record<string, unknown>).crossField as unknown[];
  }
  if (!list) throw new RulesInputError('RULES_SHAPE_UNSUPPORTED');
  if (list.length > 2000) throw new RulesInputError('TOO_MANY_RULES');
  return list.map((item) => coerceRuleInput(item));
}
