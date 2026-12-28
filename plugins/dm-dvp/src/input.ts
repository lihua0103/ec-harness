/** dm_dvp_write_workbook 输入归一：把外部 documentJson 宽容归一为各区 IR。
 *  与 parse 端共享 rules.ts 语义；写出生成物一律 CANDIDATE。
 *  区值可为内联数组，可为相对 directory 的文件引用（NDJSON：每行一个 JSON；或 JSON 数组文件），
 *  也可为多文件合并引用对象 {files:["相对路径.ndjson",...]}（顺序拼接，全量合并分窗文件）
 *  ——千级规则的全量物化靠 bulk 引用，不靠单轮内联。 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import {
  coerceChangeMark, coerceRuleInput, parseBool,
  validateCrossFieldRule, validateDynamic, validateFieldLevel, validateManualReviewListingLevel,
  type CrossFieldRule, type DynamicSpec, type FieldLevelSpec, type ManualReviewRule, type VersionRow,
} from './rules.js';
import { parseCoverageManifest, type CoverageManifest } from './coverage.js';
import type { TemplateSheetMapping } from './template-xlsx.js';

const asString = (value: unknown): string => typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value).trim();
const asBool = (value: unknown): boolean | null => typeof value === 'boolean' ? value : parseBool(asString(value));

/** 列头语义归一：与 template-xlsx 的 norm 同口径（小写、去空白/括号/斜杠等非字母数字汉字）。 */
const normKey = (value: string): string => value.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');

/** 按语义别名取值：模型常直接拿模板列头原文（含换行/括号/True/False）当 JSON 键，
 *  只认 camelCase 会把整列值静默丢掉（R3：FEC H/I/J、MR E 写后补写的根因）。
 *  canonical 命中优先；否则按归一后的键名匹配别名。 */
function pickAlias(rec: Record<string, unknown>, canonical: string, aliases: readonly string[] = []): unknown {
  if (rec[canonical] !== undefined) return rec[canonical];
  const wanted = new Set([canonical, ...aliases].map(normKey));
  for (const [key, value] of Object.entries(rec)) {
    if (wanted.has(normKey(key))) return value;
  }
  return undefined;
}

/** 布尔列别名：允许模板列头的 "(True/False)" 限定后缀（归一后为 ...truefalse）。 */
function pickBoolean(rec: Record<string, unknown>, canonical: string): unknown {
  if (rec[canonical] !== undefined) return rec[canonical];
  const target = normKey(canonical);
  for (const [key, value] of Object.entries(rec)) {
    const normalized = normKey(key);
    if (normalized === target || normalized === `${target}truefalse`) return value;
  }
  return undefined;
}

export interface ProjectMeta {
  studyCode?: string; studyTitle?: string; protocolNumber?: string; sponsor?: string;
  dvpVersion?: string; dvpDate?: string; createdBy?: string;
}

export interface WorkbookInput {
  project?: ProjectMeta;
  crossField: CrossFieldRule[];
  fieldLevel: FieldLevelSpec[];
  manualReview: ManualReviewRule[];
  manualReviewProgramming: ManualReviewRule[];
  dynamic: DynamicSpec[];
  versionHistory: VersionRow[];
  subjectStatus: SubjectStatusRow[];
  matrix: MatrixRow[];
  template: TemplateOptions;
  /** 锚点对账（缺陷 f）：应写清单——内联对象或文件引用（相对 directory）；提供时写簿前强制对账+量级护栏。 */
  coverage?: CoverageManifest;
}

export class InputError extends Error { constructor(readonly code: string) { super(code); } }

const SECTION_CAPS = {
  crossField: 2000, fieldLevel: 3000, manualReview: 2000, manualReviewProgramming: 2000, dynamic: 3000, versionHistory: 100,
  subjectStatus: 100, matrix: 300,
} as const;
type SectionKey = keyof typeof SECTION_CAPS;

/** 真实 DVP 实物中存在「受试者状态定义」页：状态名 + 【表单.字段】条件记法（V6.0 实物含此页）。 */
export interface SubjectStatusRow { status: string; condition: string; issues: string[]; }

/** Matrix 页：访视→该访视显示的表单矩阵行（V6.0 实物含此页）。 */
export interface MatrixRow { id: string; folder: string; oid: string; forms: string[]; issues: string[]; }

/** sheet 集/列的差量配置：公司内项目间形态有差量（V2.0 12 页 vs V6.0 10 页），模板不是单一形态。
 *  全部默认保留现有 8 页输出（既有测试契约不变）；V6.0 形态按需开启。 */
export interface TemplateOptions {
  /** 治理页顺序：默认 cover-first（现契约）；实物 V6.0 是 approval-first。 */
  governanceOrder?: 'cover-first' | 'approval-first';
  /** Edit Checks 是否含 Query Type 列（V2.0 实例有、V6.0 无）。默认 true。 */
  editChecksQueryType?: boolean;
  /** 字段级 sheet 名：默认 'Edit Checks(Field Level)'；V6.0 实物为 'Edit Checks Rave'。 */
  fieldLevelSheetName?: string;
  /** Dynamic sheet 名：默认 'Dynamic'；个别实物为 'Dynamics'。 */
  dynamicSheetName?: string;
  /** 是否生成 Manual Review for Programming 页（V6.0 实物无此页）。默认 true。 */
  includeProgramming?: boolean;
  /** 是否生成 Subject Status 页。默认 false（rows>0 时也自动生成）。 */
  includeSubjectStatus?: boolean;
  /** 是否生成 Matrix 页。默认 false（rows>0 时也自动生成）。 */
  includeMatrix?: boolean;
  /** Edit Checks 是否追加 Testcase Query Fired / not Fired 两列（DXP 实物 10 列形态，无 Query Type）。
   *  两列值按 UAT 纪律留空，由项目团队行内留档。默认 false。 */
  editChecksTestcaseColumns?: boolean;
  /** 字段级页列布局：'default' 为既有 11 列（含 IsLog）；'als' 为 ALS 实物 14 列布局
   *  （无 IsLog，尾接 Test Subject Number / Pass / Fail? / DM Comments / DBD Comments 四列且恒留空）。 */
  fieldLevelLayout?: 'default' | 'als';
  /** Manual Review 页顶部说明行（实物为给 Listing 程序员的注意事项文字块，逐行输出）。 */
  manualReviewNote?: string[];
  /** 按 sheet 名整行覆盖表头（对齐实物逐字节列形，含换行/尾随空格等脏字符；
   *  键=生成的 sheet 名，如 'Edit Checks'/'Manual Review'/'Dynamic'/'Version History'；
   *  列数须与该页旋钮语义一致，超出行按原语义写出不裁剪。 */
  sheetHeaders?: Record<string, string[]>;
  /** 差异文本尾词规范化（公司惯例如「请核查」）：写簿时对 Edit Checks 与 Manual Review 的差异文本
   *  统一为该尾词结尾（已含该尾词不动；以「请核实」结尾的旧文本替换为该尾词）。 */
  discrepancyTail?: string;
  /** B 列（Add/Delete/Update）渲染风格：'mark' 为既有 "Add/V1.0" 标记（默认，契约不变）；
   *  'version' 为实物形态——只写版本号数字（V1.0 → 1.0），无标记时留空。 */
  changeMarkStyle?: 'mark' | 'version';
  /** sheet 输出顺序按名单重排（名单外的 sheet 保持相对顺序排在其后）；如实物 ALS 在 Edit Checks 之前。 */
  sheetOrder?: string[];
  /** 母本移植：公司实物 DVP 母本工作簿路径（相对 directory，必须落在 directory 内）。
   *  设置后写簿改为母本移植模式：生成数据行落进母本对应页，治理页/样式/页可见性逐字节保留；
   *  缺省页映射见 template-xlsx 的 DEFAULT_MAPPINGS，可经 templateMapping 覆盖。 */
  templatePath?: string;
  /** 母本移植页映射（templatePath 模式下生效）：缺省替换默认映射（不合并）。
   *  map 键=生成列下标（0 基字符串），值=母本列下标；省略 map 时按表头语义自动对齐。 */
  templateMapping?: TemplateSheetMapping[];
  /** 缺省模板注册表（缺陷 c）：templatePath 缺省时是否解析平台模板注册表最新版。
   *  默认 true（内置模板自动跟随最新）；显式 false 恢复无母本骨架生成。 */
  useRegistry?: boolean;
}

function asRecord(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError(code);
  return value as Record<string, unknown>;
}

export function coerceFieldLevel(value: unknown): FieldLevelSpec {
  const rec = asRecord(value, 'FIELD_LEVEL_NOT_OBJECT');
  const spec: FieldLevelSpec = {
    changeMark: coerceChangeMark(pickAlias(rec, 'changeMark', [
      'Add/Delete/Update', 'Add / Delete / Update', 'Add-Delete-Update',
      'Add/Delete/Update (applicable for database amendment)',
      'Add/ Delete/ Update (applicable for database amendment)',
    ])),
    changeMarkRaw: typeof rec.changeMarkRaw === 'string' ? rec.changeMarkRaw : undefined,
    formOid: asString(pickAlias(rec, 'formOid')),
    formName: asString(pickAlias(rec, 'formName', ['Form Name', 'Form'])),
    fieldOid: asString(pickAlias(rec, 'fieldOid')),
    preText: asString(pickAlias(rec, 'preText')),
    controlType: asString(pickAlias(rec, 'controlType')),
    dataFormat: asString(pickAlias(rec, 'dataFormat')),
    isLog: asBool(pickBoolean(rec, 'isLog')),
    isRequired: asBool(pickBoolean(rec, 'isRequired')),
    queryFutureDate: asBool(pickBoolean(rec, 'queryFutureDate')),
    queryNonConformance: asBool(pickBoolean(rec, 'queryNonConformance')),
    anchorRef: rec.anchorRef === undefined ? undefined : asString(rec.anchorRef) || undefined,
    issues: [],
  };
  // 源模板原值透传：字符串原样保留（不 trim 不归一），写簿层原样输出；缺省走 boolText 归一。
  if (typeof rec.isLogRaw === 'string') spec.isLogRaw = rec.isLogRaw;
  if (typeof rec.isRequiredRaw === 'string') spec.isRequiredRaw = rec.isRequiredRaw;
  if (typeof rec.queryFutureDateRaw === 'string') spec.queryFutureDateRaw = rec.queryFutureDateRaw;
  if (typeof rec.queryNonConformanceRaw === 'string') spec.queryNonConformanceRaw = rec.queryNonConformanceRaw;
  const extraRaw = rec.extra ?? rec.extraCells;
  if (extraRaw !== undefined && extraRaw !== null) spec.extra = Array.isArray(extraRaw) ? extraRaw.map(asString) : [asString(extraRaw)];
  if (Array.isArray(rec.sourceCells)) spec.sourceCells = rec.sourceCells.map(asString);
  spec.issues = validateFieldLevel(spec);
  return spec;
}

export function coerceManualReview(value: unknown): ManualReviewRule {
  const rec = asRecord(value, 'MANUAL_REVIEW_NOT_OBJECT');
  const rule: ManualReviewRule = {
    id: asString(pickAlias(rec, 'id', ['Unique ID', 'Unique ID (provided by DBD)'])),
    changeMark: coerceChangeMark(pickAlias(rec, 'changeMark', [
      'Add/Delete/Update', 'Add / Delete / Update', 'Add-Delete-Update',
      'Add/Delete/Update (applicable for database amendment)',
      'Add/ Delete/ Update (applicable for database amendment)',
    ])),
    changeMarkRaw: typeof rec.changeMarkRaw === 'string' ? rec.changeMarkRaw : undefined,
    visits: asString(pickAlias(rec, 'visits', ['Visits Applied To', 'Visit(s) Applied To', 'Visit'])),
    formName: asString(pickAlias(rec, 'formName', ['Form Name', 'Form', 'CRF Name'])),
    // 母本/交付件 MR 列头常为 Field Name / Query Targeted Field（模板核对口径），
    // 模型按列头或 crossField 习惯键（targetField/targetedField）传值时不得静默丢值。
    relatedFields: asString(pickAlias(rec, 'relatedFields', [
      'Field Name', 'Field Name(s)', 'Related Field', 'Field',
      'Query Targeted Field', 'targetField', 'targetedField',
    ])),
    reportDescription: asString(pickAlias(rec, 'reportDescription', ['Report Description'])),
    discrepancyText: asString(pickAlias(rec, 'discrepancyText', ['Discrepancy Text Message', 'Discrepancy Text'])),
    logic: asString(pickAlias(rec, 'logic', ['Logic'])),
    anchorRef: rec.anchorRef === undefined ? undefined : asString(rec.anchorRef) || undefined,
    programming: null,
    issues: [],
  };
  if (rec.programming && typeof rec.programming === 'object' && !Array.isArray(rec.programming)) {
    const p = rec.programming as Record<string, unknown>;
    // 写出方向：TEST CASE / DM Comments / DBD Comments 永远留空（UAT 行内留档由项目团队执行），只接受 assign/columnHeading。
    rule.programming = {
      assign: asString(p.assign), columnHeading: asString(p.columnHeading),
      testCaseSubjectCount: 0, dmCommentCount: 0, dbdCommentCount: 0,
    };
  }
  const extraRaw = rec.extra ?? rec.extraCells;
  if (extraRaw !== undefined && extraRaw !== null) {
    rule.extra = Array.isArray(extraRaw) ? extraRaw.map((c) => asString(c)) : [asString(extraRaw)];
  }
  if (Array.isArray(rec.sourceCells)) rule.sourceCells = rec.sourceCells.map(asString);
  if (!rule.id) rule.issues.push('MISSING_UNIQUE_ID');
  if (!rule.formName) rule.issues.push('MISSING_FORM_NAME');
  // Query Targeted Field 是 Manual Review 的行身份列：整列空会让该页结构失效（R6：332/332 空）。
  // 必填诊断在行级暴露，写簿层另对母本交付件做整列空硬门禁。
  if (!rule.relatedFields) rule.issues.push('MISSING_TARGET_FIELD');
  if (!rule.reportDescription && !rule.discrepancyText) rule.issues.push('MISSING_REVIEW_DESCRIPTION');
  return rule;
}
export function coerceDynamic(value: unknown): DynamicSpec {
  const rec = asRecord(value, 'DYNAMIC_NOT_OBJECT');
  const spec: DynamicSpec = {
    id: asString(pickAlias(rec, 'id', ['Unique ID', 'Unique ID (provide by DBD)', 'Unique ID (provided by DBD)'])),
    changeMark: coerceChangeMark(pickAlias(rec, 'changeMark', [
      'Add/Delete/Update', 'Add / Delete / Update', 'Add-Delete-Update',
      'Add/Delete/Update (applicable for database amendment)',
      'Add/ Delete/ Update (applicable for database amendment)',
    ])),
    changeMarkRaw: typeof rec.changeMarkRaw === 'string' ? rec.changeMarkRaw : undefined,
    formName: asString(pickAlias(rec, 'formName', ['CRF Page / Domain Name', 'CRF Page/Domain Name', 'crfPageDomain'])),
    fieldName: asString(pickAlias(rec, 'fieldName', ['Field Name'])),
    type: asString(pickAlias(rec, 'type', ['Type'])),
    visits: asString(pickAlias(rec, 'visits', ['Visits Applied To', 'Visit(s) Applied To', 'Visit'])),
    discrepancyText: asString(pickAlias(rec, 'discrepancyText', ['Discrepancy Text Message', 'Discrepancy Text', 'message'])),
    condition: asString(pickAlias(rec, 'condition', ['Condition ( For internal use)', 'Condition (For internal use)', 'Condition'])),
    anchorRef: rec.anchorRef === undefined ? undefined : asString(rec.anchorRef) || undefined,
    issues: [],
  };
  if (Array.isArray(rec.extra)) spec.extra = rec.extra.map((v) => asString(v));
  else if (Array.isArray(rec.extraCells)) spec.extra = rec.extraCells.map((v) => asString(v));
  if (Array.isArray(rec.sourceCells)) spec.sourceCells = rec.sourceCells.map(asString);
  spec.issues = validateDynamic(spec);
  return spec;
}

/** 版本行宽容归一：canonical 键 version/date/modifiedBy/comments；别名 author/by→modifiedBy、change/description→comments。 */
export function coerceVersionRow(value: unknown): VersionRow {
  const rec = asRecord(value, 'VERSION_ROW_NOT_OBJECT');
  return {
    version: asString(rec.version), date: asString(rec.date),
    modifiedBy: asString(rec.modifiedBy ?? rec.author ?? rec.by),
    comments: asString(rec.comments ?? rec.change ?? rec.description),
  };
}

/** 受试者状态行宽容归一：canonical 键 status/condition；别名 state/name→status、rule/criteria→condition。 */
export function coerceSubjectStatus(value: unknown): SubjectStatusRow {
  const rec = asRecord(value, 'SUBJECT_STATUS_NOT_OBJECT');
  const row: SubjectStatusRow = {
    status: asString(rec.status ?? rec.state ?? rec.name),
    condition: asString(rec.condition ?? rec.rule ?? rec.criteria),
    issues: [],
  };
  if (!row.status) row.issues.push('MISSING_STATUS');
  if (!row.condition) row.issues.push('MISSING_CONDITION');
  return row;
}

/** Matrix 行宽容归一：canonical 键 id/folder/oid/forms；别名 matrix/matrices→id、folrder→folder（实物表头拼写别名）、formList→forms；
 *  forms 可为数组或分号/换行分隔文本。 */
export function coerceMatrixRow(value: unknown): MatrixRow {
  const rec = asRecord(value, 'MATRIX_NOT_OBJECT');
  const rawForms = rec.forms ?? rec.formList;
  const forms = Array.isArray(rawForms)
    ? rawForms.map((f) => asString(f)).filter((f) => f !== '')
    : asString(rawForms).split(/[;\n；]/).map((s) => s.trim()).filter((s) => s !== '');
  const row: MatrixRow = {
    id: asString(rec.id ?? rec.matrix ?? rec.matrices),
    folder: asString(rec.folder ?? rec.folrder),
    oid: asString(rec.oid),
    forms,
    issues: [],
  };
  if (!row.id) row.issues.push('MISSING_MATRIX_ID');
  return row;
}

/** 项目元数据宽容归一：canonical 键见 KNOWN_PROJECT_KEYS；未识别键逐条上报，不静默丢弃。 */
export function coerceProject(value: unknown): ProjectMeta {
  const rec = asRecord(value, 'PROJECT_NOT_OBJECT');
  return {
    studyCode: asString(rec.studyCode ?? rec.code) || undefined,
    studyTitle: asString(rec.studyTitle ?? rec.name ?? rec.title) || undefined,
    protocolNumber: asString(rec.protocolNumber ?? rec.protocolNo ?? rec.registry) || undefined,
    sponsor: asString(rec.sponsor) || undefined,
    dvpVersion: asString(rec.dvpVersion ?? rec.version) || undefined,
    dvpDate: asString(rec.dvpDate ?? rec.date) || undefined,
    createdBy: asString(rec.createdBy ?? rec.author) || undefined,
  };
}

/** 逐条目未知键上报清单：canonical 键 + 已声明别名都算已知；其余记 `区[i].键`，不静默丢弃。 */
const MANUAL_REVIEW_KEYS = new Set(['id', 'changeMark', 'changeMarkRaw', 'visits', 'formName', 'form', 'relatedFields', 'relatedField', 'targetField', 'targetedField', 'Query Targeted Field', 'reportDescription', 'discrepancyText', 'message', 'logic', 'anchorRef', 'programming', 'extra', 'extraCells', 'sourceCells']);
const KNOWN_ITEM_KEYS: Record<SectionKey, ReadonlySet<string>> = {
  crossField: new Set(['id', 'changeMark', 'changeMarkRaw', 'visits', 'formName', 'form', 'targetField', 'targetedField', 'fields', 'relatedFields', 'relatedFieldsRaw', 'sourceCells', 'relatedField', 'queryType', 'discrepancyText', 'message', 'logic', 'testcaseFired', 'testcaseNotFired', 'anchorRef']),
  fieldLevel: new Set(['changeMark', 'changeMarkRaw', 'formOid', 'formName', 'fieldOid', 'preText', 'controlType', 'dataFormat', 'isLog', 'isRequired', 'queryFutureDate', 'queryNonConformance', 'isLogRaw', 'isRequiredRaw', 'queryFutureDateRaw', 'queryNonConformanceRaw', 'extra', 'extraCells', 'sourceCells', 'anchorRef']),
  manualReview: MANUAL_REVIEW_KEYS,
  manualReviewProgramming: MANUAL_REVIEW_KEYS,
  dynamic: new Set([
    'id', 'Unique ID', 'Unique ID (provide by DBD)', 'Unique ID (provided by DBD)',
    'changeMark', 'changeMarkRaw', 'Add/Delete/Update', 'Add / Delete / Update', 'Add-Delete-Update',
    'Add/Delete/Update (applicable for database amendment)', 'Add/ Delete/ Update (applicable for database amendment)',
    'formName', 'CRF Page / Domain Name', 'CRF Page/Domain Name', 'crfPageDomain',
    'fieldName', 'Field Name', 'type', 'Type',
    'visits', 'Visits Applied To', 'Visit(s) Applied To', 'Visit',
    'discrepancyText', 'Discrepancy Text Message', 'Discrepancy Text', 'message',
    'condition', 'Condition ( For internal use)', 'Condition (For internal use)',
    'extra', 'extraCells', 'sourceCells', 'anchorRef',
  ]),
  versionHistory: new Set(['version', 'date', 'modifiedBy', 'author', 'by', 'comments', 'change', 'description']),
  subjectStatus: new Set(['status', 'state', 'name', 'condition', 'rule', 'criteria']),
  matrix: new Set(['id', 'matrix', 'matrices', 'folder', 'folrder', 'oid', 'forms', 'formList']),
};
const KNOWN_PROJECT_KEYS = new Set(['studyCode', 'code', 'studyTitle', 'name', 'title', 'protocolNumber', 'protocolNo', 'registry', 'sponsor', 'dvpVersion', 'version', 'dvpDate', 'date', 'createdBy', 'author']);

/** 列头别名键（归一后）同样算已知：coerceFieldLevel/coerceManualReview 会消费它们，
 *  不能再落入 UNKNOWN_KEYS_IGNORED（R3：按模板列头传键时被误报为未知键）。 */
const COLUMN_ALIAS_KEYS: Partial<Record<SectionKey, ReadonlySet<string>>> = {
  fieldLevel: new Set([
    'adddeleteupdate', 'adddeleteupdateapplicablefordatabaseamendment',
    'formname', 'form', 'islog', 'isrequired', 'isrequiredtruefalse',
    'queryfuturedate', 'queryfuturedatetruefalse',
    'querynonconformance', 'querynonconformancetruefalse',
  ].map(normKey)),
  manualReview: new Set([
    'uniqueid', 'uniqueidprovidedbydbd',
    'adddeleteupdate', 'adddeleteupdateapplicablefordatabaseamendment', 'adddeleteupdate',
    'visitsappliedto', 'visitsappliedto', 'visit',
    'formname', 'form', 'crfname',
    'fieldname', 'fieldnames', 'relatedfield', 'field',
    'reportdescription', 'discrepancytextmessage', 'discrepancytext', 'logic',
  ].map(normKey)),
};

function unknownItemKeys(section: SectionKey, raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const known = KNOWN_ITEM_KEYS[section];
  const knownNorm = new Set([...known].map(normKey));
  const aliases = COLUMN_ALIAS_KEYS[section];
  const out: string[] = [];
  raw.forEach((item, i) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      for (const k of Object.keys(item as Record<string, unknown>)) {
        const normalized = normKey(k);
        if (!known.has(k) && !knownNorm.has(normalized) && !(aliases?.has(normalized) ?? false)) {
          out.push(`${section}[${i}].${k}`);
        }
      }
    }
  });
  return out;
}

/** 解析写出入参 documentJson（上限 4MB；各区分条上限见 SECTION_CAPS）。
 *  区值可为内联数组、文件引用（见 readBulkItems）或多文件合并引用对象 {files:[...]}（见 sectionOf）；
 *  bulk 来源以 bulkSources 回报（BULK_SOURCE，多文件逐文件一条）。
 *  未识别键（顶层/条目/项目级/template 级）合并记入 unknownKeys，不硬拒；写端以 notices 逐条暴露。 */
export function parseWorkbookInputJson(text: string, directory?: string): { input: WorkbookInput; unknownKeys: string[]; bulkSources: string[] } {
  if (text.length > 4_000_000) throw new InputError('DOCUMENT_PAYLOAD_TOO_LARGE');
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new InputError('INVALID_DOCUMENT_JSON'); }
  const rec = asRecord(parsed, 'DOCUMENT_NOT_OBJECT');
  const bulkSources: string[] = [];
  const templateUnknown: string[] = [];
  const template = coerceTemplateOptions(rec.template, templateUnknown);
  const unknownList = [
    ...Object.keys(rec).filter((k) => !(k in SECTION_CAPS) && k !== 'project' && k !== 'template' && k !== 'coverage'),
    ...templateUnknown,
    ...(rec.project === undefined || rec.project === null ? [] : unknownProjectKeys(rec.project)),
    ...(Object.keys(SECTION_CAPS) as SectionKey[]).flatMap((key) => unknownItemKeys(key, rec[key])),
  ];
  const unknownKeys = unknownList.length > 80 ? [...unknownList.slice(0, 80), `(+${unknownList.length - 80} more)`] : unknownList;
  const issues: Record<string, number> = {};
  const coverage = rec.coverage === undefined || rec.coverage === null
    ? undefined
    : typeof rec.coverage === 'string'
      ? parseCoverageManifest(JSON.parse(readCoverageRef(directory, rec.coverage)))
      : parseCoverageManifest(rec.coverage);
  return {
    input: {
      project: rec.project === undefined || rec.project === null ? undefined : coerceProject(rec.project),
      crossField: sectionOf(rec, 'crossField', SECTION_CAPS.crossField, (v) => {
        const rule = coerceRuleInput(v);
        const enriched = { ...rule, issues: validateCrossFieldRule(rule) };
        if (enriched.issues.length) issues.crossField = (issues.crossField ?? 0) + 1;
        return enriched;
      }, directory, bulkSources) as CrossFieldRule[],
      fieldLevel: sectionOf(rec, 'fieldLevel', SECTION_CAPS.fieldLevel, (v) => { const s = coerceFieldLevel(v); if (s.issues.length) issues.fieldLevel = (issues.fieldLevel ?? 0) + 1; return s; }, directory, bulkSources) as FieldLevelSpec[],
      manualReview: sectionOf(rec, 'manualReview', SECTION_CAPS.manualReview, (v) => {
        const rule = coerceManualReview(v);
        // R7：人工复核页 listing 级口径——明显字段级方案条款型行在此附加阻断级诊断（写簿层拒绝落盘）；
        // manualReviewProgramming 是编程侧事项页，不套 listing 级口径。
        const listingIssues = validateManualReviewListingLevel(rule);
        if (listingIssues.length) rule.issues = [...new Set([...rule.issues, ...listingIssues])];
        return rule;
      }, directory, bulkSources) as ManualReviewRule[],
      manualReviewProgramming: sectionOf(rec, 'manualReviewProgramming', SECTION_CAPS.manualReviewProgramming, coerceManualReview, directory, bulkSources) as ManualReviewRule[],
      dynamic: sectionOf(rec, 'dynamic', SECTION_CAPS.dynamic, coerceDynamic, directory, bulkSources) as DynamicSpec[],
      versionHistory: sectionOf(rec, 'versionHistory', SECTION_CAPS.versionHistory, coerceVersionRow, directory, bulkSources) as VersionRow[],
      subjectStatus: sectionOf(rec, 'subjectStatus', SECTION_CAPS.subjectStatus, coerceSubjectStatus, directory, bulkSources) as SubjectStatusRow[],
      matrix: sectionOf(rec, 'matrix', SECTION_CAPS.matrix, coerceMatrixRow, directory, bulkSources) as MatrixRow[],
      template,
      ...(coverage !== undefined ? { coverage } : {}),
    },
    unknownKeys,
    bulkSources,
  };
}

/** coverage 文件引用：相对 directory、不得越界、≤8MB（与 bulk 引用同边界纪律）。 */
function readCoverageRef(directory: string | undefined, ref: string): string {
  if (!directory) throw new InputError('COVERAGE_REF_REQUIRES_DIRECTORY');
  let base: string;
  try { base = realpathSync(resolve(directory)); } catch { throw new InputError('BULK_DIRECTORY_NOT_FOUND'); }
  const target = resolve(base, ref);
  const prefix = base.endsWith(sep) ? base : base + sep;
  if (target !== base && !target.startsWith(prefix)) throw new InputError('COVERAGE_REF_OUTSIDE_DIRECTORY');
  let st: import('node:fs').Stats;
  try { st = statSync(target); } catch { throw new InputError('COVERAGE_FILE_NOT_FOUND'); }
  if (!st.isFile()) throw new InputError('COVERAGE_FILE_NOT_FOUND');
  if (st.size > 8_000_000) throw new InputError('COVERAGE_FILE_TOO_LARGE');
  // 真实路径复核：目标或中间目录是符号链接时，realpath 解析后再比前缀（防引用文件软链越界读取）。
  let real: string;
  try { real = realpathSync(target); } catch { throw new InputError('COVERAGE_FILE_NOT_FOUND'); }
  if (real !== base && !real.startsWith(prefix)) throw new InputError('COVERAGE_REF_OUTSIDE_DIRECTORY');
  return readFileSync(real, 'utf8');
}

function unknownProjectKeys(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.keys(raw as Record<string, unknown>).filter((k) => !KNOWN_PROJECT_KEYS.has(k)).map((k) => `project.${k}`);
}

/** 区值为字符串时视为文件引用：NDJSON（每行一个 JSON，空行跳过）或 JSON 数组文件。
 *  必须落在 directory 内（realpath 归一防符号链接逃逸）；8MB 上限；坏行/缺文件/越界逐错误码上报。
 *  refLabel（多文件合并引用模式）提供时，文件级错误码带 `<文件>:` 前缀逐文件定位；单文件模式错误码不变。 */
const BULK_FILE_MAX_BYTES = 8_000_000;

function readBulkItems(directory: string, ref: string, cap: number, key: SectionKey, refLabel?: string): { items: unknown[]; notice: string } {
  const fileCode = (code: string, suffix = ''): string => refLabel ? `${code}:${refLabel}${suffix}` : `${code}${suffix}`;
  let base: string;
  try { base = realpathSync(resolve(directory)); } catch { throw new InputError('BULK_DIRECTORY_NOT_FOUND'); }
  const target = resolve(base, ref);
  const prefix = base.endsWith(sep) ? base : base + sep;
  if (target !== base && !target.startsWith(prefix)) throw new InputError(fileCode('BULK_REF_OUTSIDE_DIRECTORY'));
  let st: import('node:fs').Stats;
  try { st = statSync(target); } catch { throw new InputError(fileCode('BULK_FILE_NOT_FOUND')); }
  if (!st.isFile()) throw new InputError(fileCode('BULK_FILE_NOT_FOUND'));
  if (st.size > BULK_FILE_MAX_BYTES) throw new InputError(fileCode('BULK_FILE_TOO_LARGE'));
  // 真实路径复核：目标或中间目录是符号链接时，realpath 解析后再比前缀，越界一律拒绝。
  let real: string;
  try { real = realpathSync(target); } catch { throw new InputError(fileCode('BULK_FILE_NOT_FOUND')); }
  if (real !== base && !real.startsWith(prefix)) throw new InputError(fileCode('BULK_REF_OUTSIDE_DIRECTORY'));
  const text = readFileSync(real, 'utf8');
  let items: unknown[];
  if (text.trimStart().startsWith('[')) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new InputError(fileCode('BULK_FILE_BAD_JSON')); }
    if (!Array.isArray(parsed)) throw new InputError(fileCode('BULK_FILE_NOT_ARRAY'));
    items = parsed;
  } else {
    items = [];
    const lines = text.split(/\r?\n/);
    lines.forEach((line, i) => {
      const t = line.trim();
      if (!t) return;
      try { items.push(JSON.parse(t)); } catch { throw new InputError(fileCode('BULK_FILE_BAD_LINE', `:${i + 1}`)); }
    });
  }
  if (items.length > cap) throw new InputError(`SECTION_TOO_LARGE:${key}`);
  const rel = relative(base, target).replaceAll(sep, '/');
  return { items, notice: `BULK_SOURCE:${key}=${rel}(${items.length} rows)` };
}

const KNOWN_TEMPLATE_KEYS = new Set(['governanceOrder', 'editChecksQueryType', 'fieldLevelSheetName', 'dynamicSheetName', 'includeProgramming', 'includeSubjectStatus', 'includeMatrix', 'editChecksTestcaseColumns', 'fieldLevelLayout', 'discrepancyTail', 'manualReviewNote', 'sheetHeaders', 'changeMarkStyle', 'sheetOrder', 'templatePath', 'templateMapping', 'useRegistry']);

/** template 配置宽容归一：未知键上报（记 `template.键`）；非法治理顺序/表名硬拒。 */
function coerceTemplateOptions(raw: unknown, unknownOut: string[]): TemplateOptions {
  if (raw === undefined || raw === null) return {};
  const rec = asRecord(raw, 'TEMPLATE_NOT_OBJECT');
  for (const k of Object.keys(rec)) if (!KNOWN_TEMPLATE_KEYS.has(k)) unknownOut.push(`template.${k}`);
  const governanceOrder = (asString(rec.governanceOrder) || undefined) as TemplateOptions['governanceOrder'];
  if (governanceOrder && governanceOrder !== 'cover-first' && governanceOrder !== 'approval-first') throw new InputError('TEMPLATE_BAD_GOVERNANCE_ORDER');
  const fieldLevelSheetName = asString(rec.fieldLevelSheetName) || undefined;
  if (fieldLevelSheetName && (fieldLevelSheetName.length > 31 || /[\[\]:*?\\/]/.test(fieldLevelSheetName))) throw new InputError('INVALID_SHEET_NAME');
  const dynamicSheetName = asString(rec.dynamicSheetName) || undefined;
  if (dynamicSheetName && (dynamicSheetName.length > 31 || /[\[\]:*?\\/]/.test(dynamicSheetName))) throw new InputError('INVALID_SHEET_NAME');
  const manualReviewNoteRaw = rec.manualReviewNote;
  if (manualReviewNoteRaw !== undefined && manualReviewNoteRaw !== null) {
    if (!Array.isArray(manualReviewNoteRaw) || manualReviewNoteRaw.length > 20 || manualReviewNoteRaw.some((l) => typeof l !== 'string' || l.length > 500)) {
      throw new InputError('TEMPLATE_BAD_MANUAL_REVIEW_NOTE');
    }
  }
  const fieldLevelLayout = (asString(rec.fieldLevelLayout) || undefined) as TemplateOptions['fieldLevelLayout'];
  if (fieldLevelLayout && fieldLevelLayout !== 'default' && fieldLevelLayout !== 'als') throw new InputError('TEMPLATE_BAD_FIELD_LEVEL_LAYOUT');
  const discrepancyTail = asString(rec.discrepancyTail) || undefined;
  if (discrepancyTail && discrepancyTail.length > 20) throw new InputError('TEMPLATE_BAD_DISCREPANCY_TAIL');
  const sheetHeadersRaw = rec.sheetHeaders;
  if (sheetHeadersRaw !== undefined && sheetHeadersRaw !== null) {
    if (typeof sheetHeadersRaw !== 'object' || Array.isArray(sheetHeadersRaw)) throw new InputError('TEMPLATE_BAD_SHEET_HEADERS');
    const entries = Object.entries(sheetHeadersRaw as Record<string, unknown>);
    if (entries.length > 12) throw new InputError('TEMPLATE_BAD_SHEET_HEADERS');
    for (const [k, v] of entries) {
      if (!Array.isArray(v) || v.length > 20 || v.some((c) => typeof c !== 'string' || c.length > 200)) {
        throw new InputError('TEMPLATE_BAD_SHEET_HEADERS');
      }
    }
  }
  const changeMarkStyle = (asString(rec.changeMarkStyle) || undefined) as TemplateOptions['changeMarkStyle'];
  if (changeMarkStyle && changeMarkStyle !== 'mark' && changeMarkStyle !== 'version') throw new InputError('TEMPLATE_BAD_CHANGE_MARK_STYLE');
  const sheetOrderRaw = rec.sheetOrder;
  if (sheetOrderRaw !== undefined && sheetOrderRaw !== null) {
    if (!Array.isArray(sheetOrderRaw) || sheetOrderRaw.length > 20 || sheetOrderRaw.some((l) => typeof l !== 'string' || l.length > 60)) {
      throw new InputError('TEMPLATE_BAD_SHEET_ORDER');
    }
  }
  const templatePath = asString(rec.templatePath) || undefined;
  if (templatePath && (templatePath.length > 500 || templatePath.includes('\0'))) throw new InputError('TEMPLATE_BAD_PATH');
  const templateMappingRaw = rec.templateMapping;
  if (templateMappingRaw !== undefined && templateMappingRaw !== null) {
    if (!Array.isArray(templateMappingRaw) || templateMappingRaw.length === 0 || templateMappingRaw.length > 8) {
      throw new InputError('TEMPLATE_BAD_TEMPLATE_MAPPING');
    }
    for (const item of templateMappingRaw) {
      const m = asRecord(item, 'TEMPLATE_BAD_TEMPLATE_MAPPING');
      if (!asString(m.templateSheet) || !asString(m.generatedSheet)) throw new InputError('TEMPLATE_BAD_TEMPLATE_MAPPING');
      if (asString(m.templateSheet).length > 64 || asString(m.generatedSheet).length > 64) throw new InputError('TEMPLATE_BAD_TEMPLATE_MAPPING');
      if (m.map !== undefined && m.map !== null) {
        const mapRec = asRecord(m.map, 'TEMPLATE_BAD_TEMPLATE_MAPPING');
        if (Object.keys(mapRec).length > 200) throw new InputError('TEMPLATE_BAD_TEMPLATE_MAPPING');
        for (const [k, v] of Object.entries(mapRec)) {
          if (!/^\d+$/.test(k) || typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 199) {
            throw new InputError('TEMPLATE_BAD_TEMPLATE_MAPPING');
          }
        }
      }
      if (m.headerRows !== undefined && (typeof m.headerRows !== 'number' || !Number.isInteger(m.headerRows) || m.headerRows < 1 || m.headerRows > 50)) {
        throw new InputError('TEMPLATE_BAD_TEMPLATE_MAPPING');
      }
      if (m.maxCols !== undefined && (typeof m.maxCols !== 'number' || !Number.isInteger(m.maxCols) || m.maxCols < 1 || m.maxCols > 256)) {
        throw new InputError('TEMPLATE_BAD_TEMPLATE_MAPPING');
      }
      if (m.preserveTemplateRows !== undefined && typeof m.preserveTemplateRows !== 'boolean') {
        throw new InputError('TEMPLATE_BAD_TEMPLATE_MAPPING');
      }
      if (m.optional !== undefined && typeof m.optional !== 'boolean') {
        throw new InputError('TEMPLATE_BAD_TEMPLATE_MAPPING');
      }
    }
  }
  const templateMapping = templateMappingRaw === undefined || templateMappingRaw === null
    ? undefined
    : (templateMappingRaw as Array<Record<string, unknown>>).map((m) => ({
      templateSheet: asString(m.templateSheet),
      generatedSheet: asString(m.generatedSheet),
      ...(m.map !== undefined && m.map !== null
        ? { map: Object.fromEntries(Object.entries(m.map as Record<string, unknown>).map(([k, v]) => [k, Number(v)])) }
        : {}),
      ...(m.headerRows !== undefined ? { headerRows: Number(m.headerRows) } : {}),
      ...(m.maxCols !== undefined ? { maxCols: Number(m.maxCols) } : {}),
      ...(m.preserveTemplateRows === true ? { preserveTemplateRows: true } : {}),
      ...(m.preserveTemplateRows === false ? { preserveTemplateRows: false } : {}),
      ...(m.optional === true ? { optional: true } : {}),
    }));
  return {
    governanceOrder,
    editChecksQueryType: asBool(rec.editChecksQueryType) ?? undefined,
    fieldLevelSheetName,
    dynamicSheetName,
    includeProgramming: asBool(rec.includeProgramming) ?? undefined,
    includeSubjectStatus: asBool(rec.includeSubjectStatus) ?? undefined,
    includeMatrix: asBool(rec.includeMatrix) ?? undefined,
    editChecksTestcaseColumns: asBool(rec.editChecksTestcaseColumns) ?? undefined,
    fieldLevelLayout,
    manualReviewNote: manualReviewNoteRaw === undefined || manualReviewNoteRaw === null ? undefined : [...manualReviewNoteRaw as string[]],
    discrepancyTail,
    sheetHeaders: sheetHeadersRaw === undefined || sheetHeadersRaw === null
      ? undefined
      : Object.fromEntries(Object.entries(sheetHeadersRaw as Record<string, string[]>).map(([k, v]) => [k, [...v]])),
    changeMarkStyle,
    sheetOrder: sheetOrderRaw === undefined || sheetOrderRaw === null ? undefined : [...sheetOrderRaw as string[]],
    templatePath,
    templateMapping,
    useRegistry: asBool(rec.useRegistry) ?? undefined,
  };
}

/** 区值多文件合并引用对象（R14 全量合并窗口）：{files:["相对路径1.ndjson","相对路径2.ndjson",...]}。
 *  封闭形状：只允许 files 键、非空字符串数组、≤64 个文件（真实字段级窗口可达 18+ 个；
 *  总行数仍受 SECTION_CAPS 约束、各文件仍受 ≤8MB 与越界约束）——其余形状硬拒（BULK_FILES_INVALID）。 */
const BULK_FILES_MAX_COUNT = 64;

function bulkFileRefs(raw: unknown, key: SectionKey): string[] {
  const rec = raw as Record<string, unknown>;
  for (const k of Object.keys(rec)) if (k !== 'files') throw new InputError(`BULK_FILES_INVALID:${key}`);
  const files = rec.files;
  if (!Array.isArray(files) || files.length === 0 || files.length > BULK_FILES_MAX_COUNT) {
    throw new InputError(`BULK_FILES_INVALID:${key}`);
  }
  return files.map((f) => {
    if (typeof f !== 'string' || !f.trim()) throw new InputError(`BULK_FILES_INVALID:${key}`);
    return f;
  });
}

function sectionOf(input: Record<string, unknown>, key: SectionKey, cap: number, coerce: (v: unknown) => unknown, directory: string | undefined, bulkSources: string[]): unknown[] {
  const raw = input[key];
  if (raw === undefined || raw === null) return [];
  let items: unknown[];
  if (typeof raw === 'string') {
    if (!directory) throw new InputError(`BULK_REF_REQUIRES_DIRECTORY:${key}`);
    const bulk = readBulkItems(directory, raw, cap, key);
    items = bulk.items;
    bulkSources.push(bulk.notice);
  } else if (Array.isArray(raw)) {
    items = raw;
  } else if (raw && typeof raw === 'object' && 'files' in (raw as Record<string, unknown>)) {
    // 多文件合并引用：顺序拼接成一个区；每个文件沿用单文件全部约束（相对 directory、不得越界、
    // ≤8MB、坏行按 BULK_FILE_BAD_LINE:<文件>:<行号> 逐文件定位），notices 逐文件回报 BULK_SOURCE。
    if (!directory) throw new InputError(`BULK_REF_REQUIRES_DIRECTORY:${key}`);
    items = [];
    for (const ref of bulkFileRefs(raw, key)) {
      const bulk = readBulkItems(directory, ref, cap, key, ref);
      items.push(...bulk.items);
      bulkSources.push(bulk.notice);
    }
    if (items.length > cap) throw new InputError(`SECTION_TOO_LARGE:${key}`);
  } else {
    throw new InputError(`SECTION_NOT_ARRAY:${key}`);
  }
  if (items.length > cap) throw new InputError(`SECTION_TOO_LARGE:${key}`);
  return items.map((item) => coerce(item));
}
