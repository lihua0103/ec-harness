/** DVP 交付物写出：IR → 公司模板工作簿（默认 8 sheet：治理 3 + 规则 2 + 人工 2 + 系统功能 1；
 *  template 配置可按实物差量去 Query Type 列/去 Programming 页/改字段级页名/加 Subject Status 与 Matrix 页/治理页换序）。
 *  纪律：生成物一律候选（CANDIDATE）；UAT 三列（TEST CASE / DM / DBD Comments）永远留空不伪填；
 *  辅助 sheet（Sheet2/分配/Sheet10/WpsReserved）不属于交付结构，不生成。 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { DvpError } from './parse.js';
import { serializeXlsx, type XlsxSheet } from './xlsx-out.js';
import {
  GOVERNANCE_SHEETS,
  defaultTemplateMappings,
  headerSemanticallyMatches,
  transplantToTemplate,
  workbookSheetRowValues,
  workbookSheetStats,
  type TransplantReceipt,
} from './template-xlsx.js';
import { parseWorkbookInputJson, type TemplateOptions, type WorkbookInput } from './input.js';
import { pageRulesFromSections, reconcileCoverage } from './coverage.js';

const PLACEHOLDER = '（由项目团队填写）';

/** B 列渲染（写簿与测试同源）：'mark' 风格 "Add/V1.0"（既有契约）；'version' 风格（DXP 实物形态）只写版本号数字（V1.0→1.0），无标记留空。 */
export function changeMarkText(t: Pick<TemplateOptions, 'changeMarkStyle'>, mark: { action: string; version: string } | null): string {
  if (!mark) return '';
  return t.changeMarkStyle === 'version' ? mark.version.replace(/^v/i, '') : `${mark.action}/${mark.version}`;
}

function changeMarkCell(t: Pick<TemplateOptions, 'changeMarkStyle'>, rule: { changeMark: { action: string; version: string } | null; changeMarkRaw?: string }): string {
  return rule.changeMarkRaw ?? changeMarkText(t, rule.changeMark);
}

function boolText(value: boolean | string | null): string {
  if (value === null) return '';
  return typeof value === 'string' ? value : value ? 'TRUE' : 'FALSE';
}

const EDIT_CHECKS_HEADERS = [
  'Unique ID (provided by DBD)', 'Add/Delete/Update', 'Visit(s) Applied To', 'Form Name',
  'Query Targeted Field', 'Related Field', 'Query Type', 'Discrepancy Text Message', 'Logic',
];
const FIELD_LEVEL_HEADERS = [
  'Add/Delete/Update', 'FormOID', 'Form Name', 'FieldOID', 'PreText', 'ControlType', 'DataFormat',
  'IsLog', 'IsRequired', 'QueryFutureDate', 'QueryNonConformance',
];
/** DXP-604-101 实物 ALS 页 14 列表头——字节级原文（含换行与尾随空格，2026-11-21 repr 定谳；
 *  公司实物即此形态，含 "Is\r\nRequired\r\n(True/False)" 之类换行，不做"纠正"）。 */
const FIELD_LEVEL_HEADERS_ALS = [
  'Add/Delete/Update\r\n (applicable for database amendment)', 'FormOID', 'Form Name', 'FieldOID', 'PreText', 'ControlType', 'DataFormat',
  'Is\r\nRequired\r\n(True/False)', 'Query\r\nFuture\r\nDate\r\n(True / False)', 'Query\r\nNon-Conformance\r\n(True / False)',
  'Test Subject Number ', 'Pass / Fail?', 'DM Comments ', 'DBD Comments',
];
/** DXP 实物 Edit Checks 第 9/10 列表头——字节级原文（I 列尾随空格+字面 CRLF，J 列仅尾随空格；2026-11-22 原始字节定谳）。 */
const EDIT_CHECKS_TESTCASE_HEADERS = ['Testcase Query Fired \r\n', 'Testcase Query not Fired '];
/** DXP-604-101 实物 Manual Review 表头——字节级原文（字面 CRLF，2026-11-22 原始字节定谳；第 5 列为 Field Name）。 */
const MANUAL_REVIEW_HEADERS = [
  'Unique ID \r\n(provided by DBD)\r\n', 'Add/Delete/Update (applicable for database amendment)', 'Visits Applied To', 'Form Name', 'Field Name',
  'Report Description', 'Discrepancy Text Message', 'Logic',
];
/** DXP-604-101 实物 Manual Review 首行填写说明（公司标准模板文字，字面 CRLF）。 */
const MANUAL_REVIEW_NOTE_STD = [
  'Note for Listing Programmer: \r\n1. 所有的Data listing的最初几列固定为：Protocol, Site, Subject, Visit;\r\n2. 所有的Data listing的最后几列固定为：Flag (New/Old), Review Comments, Initial/Date\r\n3. Flag (New/Old)：所有与上一次Data Listing呈现的完全一致的记录标记为Old, 否则标记为New.',
];
const MANUAL_PROGRAMMING_HEADERS = [
  'Unique ID', 'Add-Delete-Update', 'Visit(s) Applied To', 'Form Name', 'Related Fields',
  'Report Description', 'Discrepancy Text', 'Assign', 'Logic', 'Column Heading',
  'TEST CASE - Subject ID', 'DM Comments', 'DBD Comments',
];
/** DXP-604-101 实物 Dynamic 页 8 列表头——字节级原文（col1 尾随字面 CRLF、"provide by DBD" 为公司拼写）。 */
const DYNAMIC_HEADERS = [
  'Unique ID (provide by DBD)\r\n', 'Add/Delete/Update (applicable for database amendment)', 'CRF Page / Domain Name', 'Field Name', 'Type',
  'Visits Applied To', 'Discrepancy Text Message', 'Condition ( For internal use)',
];
/** DXP 实物 Version History 表头——双语字节级原文（列内折行为字面 CRLF）。 */
const VERSION_HEADERS = ['Version\r\n版本', 'Version Date\r\n版本日期', 'Modified By\r\n更新者', 'Comments\r\n备注'];
/** DXP-604-101/V6.0 实物形态：Edit Checks 无 Query Type 列（8 列）——字节级原文（"provide by DBD" 公司拼写、
 *  "Add/ Delete/ Update" 空格、列尾字面 CRLF，2026-11-22 原始字节定谳）。 */
const EDIT_CHECKS_HEADERS_NO_QT = [
  'Unique ID (provide by DBD)\r\n', 'Add/ Delete/ Update (applicable for database amendment)', 'Visit(s) Applied To\r\n', 'Form Name\r\n',
  'Query Targeted Field\r\n', 'Related Field', 'Discrepancy Text Message\r\n', 'Logic\r\n',
];
/** V6.0 实物表头原文（含 folrder 拼写——公司实物即此拼法，不做"纠正"）。 */
const SUBJECT_STATUS_HEADERS = ['状态', '条件'];
const MATRIX_BASE_HEADERS = ['Matrices', 'folrder', 'OID'];

/** DXP-604-101 实物 Cover 版式（2026-11-22 原始字节定谳）：R3 标题（实物合并 A3:B3，行数组序列化不含合并）、
 *  R7-R10/R12-R14 七个标签字段（字节级原文，双语+冒号，标签内折行为字面 CRLF）。值列仅回填调用方显式提供的
 *  project 字段，人员签署栏永远留空占位。 */
function coverRows(project: WorkbookInput['project']): string[][] {
  const label = (key: keyof NonNullable<WorkbookInput['project']>, fallback: string): string =>
    project && project[key] ? String(project[key]) : fallback;
  const version = project?.dvpVersion ? String(project.dvpVersion) : PLACEHOLDER;
  const date = project?.dvpDate ? String(project.dvpDate) : '';
  return [
    ['', ''],
    ['', ''],
    ['Data Validation Plan\r\n数据核查计划', ''],
    ['', ''],
    ['', ''],
    ['', ''],
    ['Sponsor:\r\n申办方：', label('sponsor', PLACEHOLDER)],
    ['Protocol No:\r\n方案号：', label('protocolNumber', PLACEHOLDER)],
    ['WuXi Project ID:\r\nWuXi 项目ID：', label('studyCode', PLACEHOLDER)],
    ['DVP Version / Date:\r\n数据核查计划版本：', date ? `${version} / ${date}` : version],
    ['', ''],
    ['Lead Data Manager:\r\n数据管理经理：', PLACEHOLDER],
    ['Data Manager: \r\n数据管理员：', PLACEHOLDER],
    ['Lead Database Developer:\r\n数据库开发负责人：', PLACEHOLDER],
  ];
}

/** DXP-604-101 实物 Approval Form：R1 标题字节级原文；正文 28 处合并为绘图层网格（单元格标签不可读），
 *  按公司惯例以四角色签署行近似还原（A:F 六列宽度对齐实物合并跨度），签署栏永远留空由项目团队线下填写。 */
function approvalRows(): string[][] {
  const rows: string[][] = [['Data Validation Plan Approval Form\r\n数据核查计划审批表', '', '', '', '', '']];
  for (const role of ['Drafted By 起草', 'Reviewed By (Data Management) 数据管理审核', 'Reviewed By (DBD) 数据库审核', 'Approved By 批准']) {
    rows.push([role, '', '', '', '', '']);
  }
  return rows;
}

/** 组 Edit Checks 表头（写簿与测试同源）：Query Type 列由旋钮决定；DXP 实物 10 列形态另加 Testcase 两列。 */
export function composeEditChecksHeaders(t: Pick<TemplateOptions, 'editChecksQueryType' | 'editChecksTestcaseColumns'>): string[] {
  const showQueryType = t.editChecksQueryType !== false;
  const withTestcase = t.editChecksTestcaseColumns === true;
  return [
    ...(showQueryType ? EDIT_CHECKS_HEADERS : EDIT_CHECKS_HEADERS_NO_QT),
    ...(withTestcase ? EDIT_CHECKS_TESTCASE_HEADERS : []),
  ];
}

/** 组字段级页表头（写簿与测试同源）：default 11 列；als 布局 14 列（无 IsLog，尾四列恒留空）。 */
export function composeFieldLevelHeaders(t: Pick<TemplateOptions, 'fieldLevelLayout'>): string[] {
  return t.fieldLevelLayout === 'als' ? FIELD_LEVEL_HEADERS_ALS : FIELD_LEVEL_HEADERS;
}

/** 公司惯例尾词规范化：已含目标尾词不动；句尾既有「请核实/请核查」（含尾随标点）替换为新尾词；否则追加。
 *  DXP 实物差异文本形如「……，请核查。」（逗号+句号）：尾词自带逗号时，先把句尾既有逗号/句号归一，
 *  避免出现「。。」「，，」。 */
function applyTail(text: string, tail?: string): string {
  if (!tail) return text;
  const t = text.replace(/\s+$/, '');
  if (t.endsWith(tail)) return t;
  let base = t.replace(/(请核实|请核查)[。．.；;！!？?]*$/, '');
  if (/^[，,]/.test(tail)) base = base.replace(/[。，,]$/, '');
  return base + tail;
}

/** 按 sheet 名整行覆盖表头（template.sheetHeaders）：键=生成的 sheet 名；
 *  用于对齐实物逐字节列形（typo/换行/尾随空格），缺省仍用内建常量。 */
function headerFor(t: TemplateOptions, name: string, fallback: string[]): string[] {
  return t.sheetHeaders?.[name] ?? fallback;
}

function isReservedUatHeader(value: string | undefined): boolean {
  return /test\s*case\s*-\s*subject\s*id|testcase\s*(query\s*)?subject|dm comments|dbd comments/i.test(value ?? '');
}

function sourceCellRow(headers: string[], values: string[]): string[] {
  const width = Math.max(headers.length, values.length);
  return Array.from({ length: width }, (_, i) => isReservedUatHeader(headers[i]) ? '' : values[i] ?? '');
}

/** Version History 是运行时记录页：母本不预置历史行。调用方未提供 versionHistory 时，用本次生成的
 *  版本/日期/操作者（project 元数据）合成一条运行历史行；无证据的列留空，不编造签署人与备注。 */
function runtimeVersionRows(project: WorkbookInput['project']): WorkbookInput['versionHistory'] {
  const version = project?.dvpVersion ? String(project.dvpVersion) : '';
  const date = project?.dvpDate ? String(project.dvpDate) : '';
  const modifiedBy = project?.createdBy ? String(project.createdBy) : '';
  return version || date || modifiedBy ? [{ version, date, modifiedBy, comments: '' }] : [];
}

/** 按模板差量配置组 sheet。默认（无 template 配置）保持既有 8 页输出；V6.0 形态按需开启。
 *  随 sheet 一并产出填列义务列保真度报告（sheet 组装点才知道各页表头/数据行的确切结构）。 */
function buildSheets(input: WorkbookInput): { sheets: XlsxSheet[]; fidelity: ColumnFidelity[] } {
  const t = input.template;
  const showQueryType = t.editChecksQueryType !== false;
  const withTestcase = t.editChecksTestcaseColumns === true;
  const ecHeaders = headerFor(t, 'Edit Checks', composeEditChecksHeaders(t));
  const ecRow = (r: WorkbookInput['crossField'][number]): string[] => {
    if (r.sourceCells) return sourceCellRow(ecHeaders, r.sourceCells);
    const base = [r.id, changeMarkCell(t, r), r.visits, r.formName, r.targetField, r.relatedFieldsRaw ?? r.relatedFields.join('\n')];
    const body = showQueryType ? [...base, r.queryType, applyTail(r.discrepancyText, t.discrepancyTail), r.logic]
      : [...base, applyTail(r.discrepancyText, t.discrepancyTail), r.logic];
    return withTestcase ? [...body, r.testcaseFired ?? '', r.testcaseNotFired ?? ''] : body;
  };
  const dynamicName = t.dynamicSheetName ?? 'Dynamic';
  const versionRows = input.versionHistory.length ? input.versionHistory : runtimeVersionRows(input.project);
  const sheets: XlsxSheet[] = [
    { name: 'Cover', rows: coverRows(input.project) },
    { name: 'DVP Approval Form', rows: approvalRows() },
    {
      name: 'Version History',
      rows: [headerFor(t, 'Version History', VERSION_HEADERS), ...versionRows.map((r) => [r.version, r.date, r.modifiedBy, r.comments])],
    },
    {
      name: 'Edit Checks',
      rows: [ecHeaders, ...input.crossField.map(ecRow)],
    },
    {
      name: t.fieldLevelSheetName ?? 'Edit Checks(Field Level)',
      rows: t.fieldLevelLayout === 'als' ? (() => {
        const headers = headerFor(t, t.fieldLevelSheetName ?? 'Edit Checks(Field Level)', FIELD_LEVEL_HEADERS_ALS);
        return [
        headers,
        ...input.fieldLevel.map((s) => {
          if (s.sourceCells) return sourceCellRow(headers, s.sourceCells);
          const extra = s.extra ?? [];
          const width = Math.max(headers.length, 10 + extra.length);
          const cells = [
            changeMarkCell(t, s), s.formOid, s.formName, s.fieldOid, s.preText, s.controlType, s.dataFormat,
            s.isRequiredRaw ?? boolText(s.isRequired), s.queryFutureDateRaw ?? boolText(s.queryFutureDate), s.queryNonConformanceRaw ?? boolText(s.queryNonConformance),
            ...Array.from({ length: width - 10 }, () => ''),
          ];
          for (let i = 0; i < extra.length; i++) cells[10 + i] = extra[i];
          return cells;
        }),
        ];
      })() : [
        headerFor(t, t.fieldLevelSheetName ?? 'Edit Checks(Field Level)', FIELD_LEVEL_HEADERS), ...input.fieldLevel.map((s) => s.sourceCells ? sourceCellRow(headerFor(t, t.fieldLevelSheetName ?? 'Edit Checks(Field Level)', FIELD_LEVEL_HEADERS), s.sourceCells) : [
          changeMarkCell(t, s), s.formOid, s.formName, s.fieldOid, s.preText, s.controlType, s.dataFormat,
          boolText(s.isLogRaw ?? s.isLog), boolText(s.isRequiredRaw ?? s.isRequired), boolText(s.queryFutureDateRaw ?? s.queryFutureDate), boolText(s.queryNonConformanceRaw ?? s.queryNonConformance),
        ]),
      ],
    },
    {
      name: 'Manual Review',
      rows: (() => {
        const headers = t.sheetHeaders?.['Manual Review'] ?? MANUAL_REVIEW_HEADERS;
        return [
          ...(t.manualReviewNote ?? MANUAL_REVIEW_NOTE_STD).map((line) => [line]),
          headers,
          ...input.manualReview.map((r) => {
            const cells = r.sourceCells ? sourceCellRow(headers, r.sourceCells) : [
              r.id, changeMarkCell(t, r), r.visits, r.formName, r.relatedFields,
              applyTail(r.reportDescription, t.discrepancyTail), applyTail(r.discrepancyText, t.discrepancyTail), r.logic,
              ...(r.extra ?? []),
            ];
            return cells.length >= headers.length ? cells : [...cells, ...Array.from({ length: headers.length - cells.length }, () => '')];
          }),
        ];
      })(),
    },
    {
      name: 'Manual Review for Programming',
      rows: [headerFor(t, 'Manual Review for Programming', MANUAL_PROGRAMMING_HEADERS), ...input.manualReviewProgramming.map((r) => r.sourceCells ? sourceCellRow(headerFor(t, 'Manual Review for Programming', MANUAL_PROGRAMMING_HEADERS), r.sourceCells) : [
        r.id, changeMarkCell(t, r), r.visits, r.formName, r.relatedFields,
        r.reportDescription, r.discrepancyText, r.programming?.assign ?? '', r.logic,
        r.programming?.columnHeading ?? '', '', '', '',
      ])],
    },
    {
      name: dynamicName,
      rows: [headerFor(t, dynamicName, DYNAMIC_HEADERS), ...input.dynamic.map((s) => s.sourceCells ? sourceCellRow(headerFor(t, dynamicName, DYNAMIC_HEADERS), s.sourceCells) : [
        s.id, changeMarkCell(t, s), s.formName, s.fieldName, s.type,
        s.visits ?? '', s.discrepancyText ?? '', s.condition ?? '', ...(s.extra ?? []),
      ])],
    },
  ];
  if (t.includeProgramming === false) {
    const idx = sheets.findIndex((s) => s.name === 'Manual Review for Programming');
    if (idx >= 0) sheets.splice(idx, 1);
  }
  if (input.subjectStatus.length > 0 || t.includeSubjectStatus === true) {
    sheets.push({
      name: 'Subject Status',
      rows: [SUBJECT_STATUS_HEADERS, ...input.subjectStatus.map((r) => [r.status, r.condition])],
    });
  }
  if (input.matrix.length > 0 || t.includeMatrix === true) {
    const width = input.matrix.reduce((m, r) => Math.max(m, r.forms.length), 0);
    const headers = [...MATRIX_BASE_HEADERS, ...Array.from({ length: width }, () => '新增form')];
    sheets.push({
      name: 'Matrix',
      rows: [headers, ...input.matrix.map((r) => [
        r.id, r.folder, r.oid, ...r.forms, ...Array.from({ length: width - r.forms.length }, () => ''),
      ])],
    });
  }
  if (t.governanceOrder === 'approval-first') {
    const cover = sheets.findIndex((s) => s.name === 'Cover');
    const approval = sheets.findIndex((s) => s.name === 'DVP Approval Form');
    if (cover >= 0 && approval >= 0) [sheets[0], sheets[1]] = [sheets[1], sheets[0]];
  }
  if (t.sheetOrder) {
    const order = (name: string): number => {
      const i = t.sheetOrder!.indexOf(name);
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    sheets.sort((a, b) => order(a.name) - order(b.name));
  }
  return { sheets, fidelity: collectColumnFidelity(sheets, input.template) };
}

/** 填列义务门禁（表头语义匹配，不锁死字面）：模板声明了的列就必须有人负责填。
 *  教训（2026-12）：访视适用列「模板有列、链条无源、写簿无门」，整列静默空 197 行无人察觉。
 *  门禁是结果边界信号不是过程约束：照常写出候选件（CANDIDATE 纪律不硬拒），
 *  空值率进 WriteResult.columnFidelity，整列空/部分空在 notices 升级 FILL_COLUMN_*，
 *  调用方（模型）必须处置——回填、给待确认清单（emptyKeys 即清单底稿）或说明依据。
 *  怎么推导访视名是模型侧自由（知识种子 dm-dvp.visits.evidence 只给证据优先级，不给步骤）。 */
const FILL_OBLIGATION_COLUMN_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  // 注意列形是「Visit(s) Applied To」——visit 与 applied 之间隔着 "(s) "，不能用 visits?\s*applied。
  ['visits-applied', /visit.*applied/i],
  // R6 教训：MR「Query Targeted Field」332/332 空、Dynamic「Discrepancy Text Message」236/236 空——
  // 两列是规则页的身份/业务列，整列为空等于该页结构失效，必须进入保真口径。
  ['query-targeted-field', /query\s*targeted\s*field/i],
  ['discrepancy-text', /discrepancy\s*text/i],
];

/** 母本交付件硬门禁：这两类列（语义同上）整列为空时拒绝落盘，而不是只发通知。
 *  与 visits-applied 的区别：访视列允许个别行缺证据留空并进待确认清单；行身份/业务提示列不允许整列空。 */
const REQUIRED_FILL_COLUMN_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['query-targeted-field', /query\s*targeted\s*field/i],
  ['discrepancy-text', /discrepancy\s*text/i],
];

/** 空值行标识截断上限：待确认清单底稿够用即可，全量以源 documentJson 为准。 */
const EMPTY_KEYS_CAP = 50;

export interface ColumnFidelity {
  sheet: string;
  /** 表头原文（换行/连续空白折叠为单空格）。 */
  column: string;
  /** 非空数据行数。 */
  filled: number;
  /** 数据行总数（无数据行时不产出该列报告）。 */
  total: number;
  status: 'ALL_EMPTY' | 'PARTIAL' | 'FILLED';
  /** 空值行标识（首列 Unique ID；缺标识时给 #行号），截前 EMPTY_KEYS_CAP 条——待确认清单底稿。 */
  emptyKeys: string[];
  /** true=最终/生成表头真实声明了该列；false=生成侧义务列未落位时的合成条目。
   *  硬门禁只看真实声明的列——母本页本来就没有该列时走映射/结构诊断，不在列保真层重复拒绝。 */
  declared?: boolean;
}

function collectColumnFidelity(sheets: XlsxSheet[], t: TemplateOptions): ColumnFidelity[] {
  const out: ColumnFidelity[] = [];
  for (const sheet of sheets) {
    // Manual Review 页表头前有填写说明行（行数由 manualReviewNote 决定），其余页表头在第 0 行。
    const offset = sheet.name === 'Manual Review' ? (t.manualReviewNote ?? MANUAL_REVIEW_NOTE_STD).length : 0;
    const headers = sheet.rows[offset];
    if (!headers) continue;
    const dataRows = sheet.rows.slice(offset + 1);
    if (dataRows.length === 0) continue;
    headers.forEach((header, col) => {
      if (!FILL_OBLIGATION_COLUMN_PATTERNS.some(([, pattern]) => pattern.test(header))) return;
      let filled = 0;
      const emptyKeys: string[] = [];
      dataRows.forEach((row, i) => {
        if (String(row[col] ?? '').trim()) filled += 1;
        else if (emptyKeys.length < EMPTY_KEYS_CAP) emptyKeys.push(String(row[0] ?? '').trim() || `#${i + 1}`);
      });
      out.push({
        sheet: sheet.name,
        column: header.replace(/\s+/g, ' ').trim(),
        filled,
        total: dataRows.length,
        status: filled === 0 ? 'ALL_EMPTY' : filled === dataRows.length ? 'FILLED' : 'PARTIAL',
        emptyKeys,
        declared: true,
      });
    });
  }
  return out;
}

/** P0-P2 保真终局化（修 AF-6）：移植模式下保真不再按生成页算——对最终 buffer 的真实行逐列重算，
 *  FILL_COLUMN_* 通知与最终文件同一数据源，不可能再矛盾。历史失真：母本移植列映射按表头语义自动
 *  对齐，语义形近但不同名的义务列不落位时，生成页保真仍报 FILLED，最终 XLSX 整列静默空（EC
 *  「Visit(s) Applied To」197 行教训）。最终页未声明义务列而生成侧义务列又无语义落位的，
 *  按 FR-008 合成 ALL_EMPTY 条目（emptyKeys=最终文件行键底稿），杜绝"保真全绿 + 生成列被静默丢弃"；
 *  最终页已声明义务列时以终局值为唯一口径，不叠加合成条目（防同一丢列双计数）。 */
function finalColumnFidelity(
  buffer: Uint8Array,
  receipts: readonly TransplantReceipt[],
  generated: readonly ColumnFidelity[],
  templateIssues: string[],
): ColumnFidelity[] {
  const out: ColumnFidelity[] = [];
  for (const receipt of receipts) {
    if (receipt.status !== 'TRANSPLANTED') continue;
    const pageGenerated = generated.filter((f) => f.sheet === receipt.generatedSheet);
    const rows = workbookSheetRowValues(buffer, receipt.templateSheet);
    const headerIdx = receipt.headerRow === undefined ? -1 : rows.findIndex((r) => r.num === receipt.headerRow);
    if (headerIdx < 0) {
      // 防御路径：移植合同保证表头行逐字节保留，读不回说明最终文件异常——fail-closed 诚实降级，
      // 义务列一律按 ALL_EMPTY 报告并留 templateIssues，绝不沿用生成侧的乐观值。
      templateIssues.push(`TEMPLATE_FIDELITY_UNRESOLVED:${receipt.templateSheet}`);
      for (const f of pageGenerated) {
        out.push({
          sheet: receipt.templateSheet, column: f.column, filled: 0,
          total: receipt.dataRows ?? f.total, status: 'ALL_EMPTY', emptyKeys: [], declared: false,
        });
      }
      continue;
    }
    const headerRow = rows[headerIdx];
    const dataRows = rows.slice(headerIdx + 1);
    if (dataRows.length === 0) continue; // 无数据行不产出报告（与生成侧口径一致）。
    const keyOf = (cells: Map<number, string>, i: number): string => String(cells.get(0) ?? '').trim() || `#${i + 1}`;
    let declared = false;
    headerRow.cells.forEach((text, col) => {
      if (!FILL_OBLIGATION_COLUMN_PATTERNS.some(([, pattern]) => pattern.test(text))) return;
      declared = true;
      let filled = 0;
      const emptyKeys: string[] = [];
      dataRows.forEach((row, i) => {
        if (String(row.cells.get(col) ?? '').trim()) filled += 1;
        else if (emptyKeys.length < EMPTY_KEYS_CAP) emptyKeys.push(keyOf(row.cells, i));
      });
      out.push({
        sheet: receipt.templateSheet,
        column: String(text).replace(/\s+/g, ' ').trim(),
        filled,
        total: dataRows.length,
        status: filled === 0 ? 'ALL_EMPTY' : filled === dataRows.length ? 'FILLED' : 'PARTIAL',
        emptyKeys,
        declared: true,
      });
    });
    if (declared) continue; // 最终文件已声明义务列：以上终局值即唯一口径，不叠加合成条目（防同一丢列双计数）。
    // 生成侧义务列未落位且最终页完全没有义务列（如母本页只有两列）：合成 ALL_EMPTY 条目如实披露。
    for (const f of pageGenerated) {
      const landed = [...headerRow.cells.values()].some((t) => headerSemanticallyMatches(String(t), f.column));
      if (landed) continue;
      out.push({
        sheet: receipt.templateSheet,
        column: f.column,
        filled: 0,
        total: dataRows.length,
        status: 'ALL_EMPTY',
        emptyKeys: dataRows.slice(0, EMPTY_KEYS_CAP).map((row, i) => keyOf(row.cells, i)),
        declared: false,
      });
    }
  }
  return out;
}

function countIssues(input: WorkbookInput): Record<string, number> {
  const issues: Record<string, number> = {};
  const bump = (key: string, rules: Array<{ issues: string[] }>): void => {
    const n = rules.filter((r) => r.issues.length).length;
    if (n) issues[key] = n;
  };
  bump('crossField', input.crossField);
  bump('fieldLevel', input.fieldLevel);
  bump('manualReview', input.manualReview);
  bump('manualReviewProgramming', input.manualReviewProgramming);
  bump('dynamic', input.dynamic);
  bump('subjectStatus', input.subjectStatus);
  bump('matrix', input.matrix);
  return issues;
}

export interface WriteResult {
  outputPath: string;
  sha256: string;
  sheets: Array<{ name: string; rows: number }>;
  issues: Record<string, number>;
  notices: string[];
  /** 填列义务列保真度（孤儿列防线）：照常写出候选件，但 ALL_EMPTY/PARTIAL 必须由调用方处置——
   *  回填、给待确认清单（emptyKeys 即清单底稿）或在交付汇报中说明依据；整列静默空是缺陷。 */
  columnFidelity: ColumnFidelity[];
  /** 母本移植模式（template.templatePath）下的移植回执：母本路径/摘要 + 逐页状态。 */
  template?: { templatePath: string; sha256: string; receipts: TransplantReceipt[] };
  /** 模板注册表解析回执（缺陷 c）：templatePath 缺省且解析到注册表版本时回报——run 记录模板指纹用。 */
  registry?: { version: number; sha256: string; sourceProject?: string; pinnedVersion: number | null };
  /** 锚点对账回执（缺陷 f）：提供 coverage 清单时的三分账结果（锚漏写/锚外写/量级护栏）。 */
  coverage?: {
    manifestSha256: string;
    rows: import('./coverage.js').ReconcileRow[];
    guardrailFail: boolean;
    totals: import('./coverage.js').ReconcileResult['totals'];
  };
  /** 移植级问题汇总（映射失败页、数据页未映射等）；非空即表示回执/最终文件有需要人工处置的点。 */
  templateIssues?: string[];
  /** KT-0f 预留：列回归批次栅栏要求回执携带**当前批次制品摘要**（worker 的 runtimeBundleDigest，
   *  或插件自身 build digest）。摘要在批次内不一致的写回由评分端 harness 拒收并计数
   *  （`STALE_WORKER_WRITEBACK_REJECTED`）。本票只预留结构：字段只能由部署/宿主身份通道填充，
   *  **不提供调用方（模型）自行声明的入口**，未填充时保持缺省而不是编造。 */
  runtimeBundleDigest?: string;
  buildDigest?: string;
}

/** 模板注册表解析回调（缺陷 c）：工具层注入（读平台注册表最新版），write 层保持无 ctx 依赖。
 *  返回 undefined = 注册表为空（调用方决定报错语义）。 */
export interface RegistryTemplate {
  assetBase64: string;
  version: number;
  sha256: string;
  sourceProject?: string;
  pinnedVersion?: number | null;
}

/** 治理页集合上移至 template-xlsx（P0-P3：移植侧映射外母本页分类共用同一口径，防"治理页"定义分裂）。 */

const NOTICES = [
  'CANDIDATE：生成工作簿为候选草稿，交付前必须由项目团队按公司模板复核、补全（含 Cover/Approval 签署）并走正式审批。',
  'UAT_COLUMNS_LEFT_EMPTY：TEST CASE / DM Comments / DBD Comments 永远留空，由项目团队行内留档，插件不伪填。',
  'AUXILIARY_SHEETS_NOT_GENERATED：Sheet2/分配/Sheet10/WpsReserved 等辅助 sheet 不属于交付结构，未生成。',
  'COVER_COMPANY_LAYOUT：Cover/Approval 按公司实物版式生成；项目元数据仅回填调用方显式提供的 project 字段，签署栏永远留空。',
  // P0-P3：issues 口径注明（AF-7 残留③）——计数是"生成输入中带问题规则的分区计数"，
  // 不是最终文件的规则数统计；移植模式下与最终文件内容脱节属已知口径，不作最终文件质量声明。
  'ISSUES_COUNT_SCOPE：issues 为生成输入规则的问题计数（移植模式不按最终文件重算），不得当作最终文件规则数。',
];

/** 目录内路径归一：拒绝越界。先 realpath 解析 base 与 resolved 的真实路径（含符号链接重解析），
 *  再比前缀，不能只比字符串（§8 真实路径语义；对齐 dm-listing service.assertDirectory）。 */
export function resolveWithinDirectory(base: string, ref: string, code: string): string {
  let realBase: string;
  try { realBase = realpathSync(base); } catch { throw new DvpError(code); }
  const resolved = resolve(realBase, ref);
  let realResolved: string;
  try {
    realResolved = realpathSync(resolved);
  } catch {
    // 目标或其父目录尚不存在：向上找最近的存在祖先做 realpath，再拼接剩余路径段，
    // 防父级符号链接逃逸。找不到任何存在祖先才拒绝。
    let ancestor = resolved;
    const tail: string[] = [];
    while (true) {
      const parent = resolve(ancestor, '..');
      if (parent === ancestor) { throw new DvpError(code); }
      tail.unshift(basename(ancestor));
      ancestor = parent;
      try { realResolved = resolve(realpathSync(ancestor), ...tail); break; } catch { /* 继续向上 */ }
    }
  }
  const prefix = realBase.endsWith(sep) ? realBase : realBase + sep;
  if (realResolved !== realBase && !realResolved.startsWith(prefix)) throw new DvpError(code);
  return realResolved;
}

/** 写出 DVP 草稿工作簿。outputPath 必须落在 directory 内；默认拒绝覆盖已存在文件。
 *  template.templatePath 提供时改为母本移植：生成数据行落进公司实物母本（治理页/样式/页可见性逐字节保留；
 *  Version History 由本次运行写入，不继承母本历史行）。
 *  templatePath 缺省且 useRegistry!==false 时经 options.resolveTemplate 解析平台模板注册表最新版
 *  （缺陷 c：内置模板自动跟随最新；注册表空 → TEMPLATE_REGISTRY_EMPTY 显式失败，不静默降级骨架）。
 *  documentJson 带 coverage 清单时写盘前强制锚点对账 + 量级护栏（缺陷 f；护栏 FAIL 硬拒）。 */
export function writeDvpWorkbook(
  directory: string,
  outputPath: string,
  documentJson: string,
  options: { overwrite?: boolean; preview?: boolean; expectedSha256?: string; resolveTemplate?: () => RegistryTemplate | undefined } = {},
): WriteResult {
  let base: string;
  try { base = realpathSync(resolve(directory)); } catch { throw new DvpError('DIRECTORY_NOT_FOUND'); }
  const target = resolveWithinDirectory(base, outputPath, 'OUTPUT_OUTSIDE_DIRECTORY');
  if (!/\.xlsx$/i.test(target)) throw new DvpError('OUTPUT_NOT_XLSX');
  const parent = dirname(target);
  let parentOk = false;
  try { parentOk = statSync(parent).isDirectory(); } catch { parentOk = false; }
  if (!parentOk) throw new DvpError('OUTPUT_DIRECTORY_NOT_FOUND');
  if (existsSync(target) && !options.overwrite) throw new DvpError('OVERWRITE_NOT_ALLOWED');

  const { input, unknownKeys, bulkSources } = parseWorkbookInputJson(documentJson, base);
  const { sheets, fidelity } = buildSheets(input);
  let buffer: Buffer;
  let templateInfo: WriteResult['template'];
  let registryInfo: WriteResult['registry'];
  let templateNotices: string[] = [];
  let effectiveFidelity: ColumnFidelity[] = fidelity;
  const templateIssues: string[] = [];
  // 缺陷 c：显式 templatePath 优先；缺省时解析注册表（resolveTemplate 由工具层注入，
  // 未注入（如单测直调）保持既有骨架行为——契约不变）。
  let registryNotice: string | undefined;
  let registryAssetBytes: Buffer | undefined;
  if (input.template.templatePath === undefined && input.template.useRegistry !== false && options.resolveTemplate) {
    const resolved = options.resolveTemplate();
    if (!resolved) throw new DvpError('TEMPLATE_REGISTRY_EMPTY', '模板注册表为空：请先经控制面 /templates/register 注册母本，或显式传 template.templatePath，或 template.useRegistry=false');
    // H02-02 导出校验（§6）：按模板版本、归属、长度、内容 digest、授权及固定引用逐项校验，
    // 核对每个 pin 能读回相同字节；未知归属/坏摘要/空模板/依赖缺失隔离并报错，模板消费不静默用默认版。
    if (!Number.isInteger(resolved.version) || resolved.version < 1)
      throw new DvpError('TEMPLATE_VERSION_INVALID', `模板版本非法：${String(resolved.version)}（须为正整数）`);
    if (typeof resolved.sourceProject !== 'string' || !resolved.sourceProject.trim())
      throw new DvpError('TEMPLATE_UNRESOLVED', '模板归属未知：受控资产库模板必须声明 sourceProject（归属），拒绝消费无归属模板');
    if (resolved.pinnedVersion !== undefined && resolved.pinnedVersion !== null && resolved.pinnedVersion !== resolved.version)
      throw new DvpError('TEMPLATE_PIN_MISMATCH', `固定引用失配：pinnedVersion=${String(resolved.pinnedVersion)} 与解析版本 v${resolved.version} 不一致，拒绝消费`);
    if (typeof resolved.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(resolved.sha256))
      throw new DvpError('TEMPLATE_DIGEST_INVALID', `模板摘要非法：${String(resolved.sha256)}（须为 64 位十六进制）`);
    if (typeof resolved.assetBase64 !== 'string' || !resolved.assetBase64)
      throw new DvpError('TEMPLATE_ASSET_EMPTY', '模板资产为空：受控资产库未返回母本字节，拒绝消费空模板');
    // base64 字符集先行校验（Node 解码对非法字符静默忽略，会掩盖坏输入）。
    if (!/^[A-Za-z0-9+/=\r\n]+$/.test(resolved.assetBase64))
      throw new DvpError('TEMPLATE_ASSET_INVALID_BASE64', '模板资产不是合法 base64');
    if (resolved.assetBase64.length > 42_000_000)
      throw new DvpError('TEMPLATE_ASSET_TOO_LARGE', '模板资产 base64 长度超出 42MB 编码上限（解码≈32MB）');
    const assetBytes = Buffer.from(resolved.assetBase64, 'base64');
    if (!assetBytes.length)
      throw new DvpError('TEMPLATE_ASSET_EMPTY', '模板资产解码后为空：拒绝消费空模板');
    if (assetBytes.length > 32_000_000)
      throw new DvpError('TEMPLATE_ASSET_TOO_LARGE', `模板资产解码后 ${assetBytes.length} 字节，超出 32MB 上限`);
    // 内容 digest 核对：读回字节 sha256 必须与声明摘要逐字节一致（坏摘要隔离，绝不静默用默认版）。
    const actualSha256 = createHash('sha256').update(assetBytes).digest('hex');
    if (actualSha256 !== resolved.sha256)
      throw new DvpError('TEMPLATE_DIGEST_MISMATCH', `模板内容摘要失配：声明 ${resolved.sha256}，读回 ${actualSha256}，坏摘要隔离`);
    // 边界契约：注册表母本只在内存中消费，不落工作区磁盘。
    // 母本含已交付 DVP 的规则行；落盘到 agent 工作区（原 .dvp-template-cache）会让通用 shell/脚本
    // 绕过 dm_dvp_read_workbook 的护栏直接读取，等于向生成侧暴露已交付 DVP。此处改为纯内存传递。
    registryAssetBytes = assetBytes;
    registryInfo = {
      version: resolved.version,
      sha256: resolved.sha256,
      ...(resolved.sourceProject !== undefined ? { sourceProject: resolved.sourceProject } : {}),
      pinnedVersion: resolved.pinnedVersion ?? null,
    };
    // 移植分支会整体重赋 templateNotices——注册表指纹在最终 notices 组装处合并（不在此处 push）。
    registryNotice = `TEMPLATE_REGISTRY:v${resolved.version}:${resolved.sha256}（内置模板自动跟随最新版）`;
  }
  // 缺陷 f：锚点对账门禁——先量级护栏（抓巨差）后逐条三分账（锚漏写/锚外写）；护栏 FAIL 硬拒写盘。
  let coverageReceipt: WriteResult['coverage'];
  if (input.coverage) {
    const manifestJson = JSON.stringify(input.coverage);
    const result = reconcileCoverage(input.coverage, pageRulesFromSections({
      crossField: input.crossField,
      fieldLevel: input.fieldLevel,
      manualReview: input.manualReview,
      manualReviewProgramming: input.manualReviewProgramming,
      dynamic: input.dynamic,
    }));
    coverageReceipt = {
      manifestSha256: createHash('sha256').update(manifestJson).digest('hex'),
      rows: result.rows,
      guardrailFail: result.guardrailFail,
      totals: result.totals,
    };
    if (result.guardrailFail) {
      const detail = result.rows
        .filter((r) => r.guardrail === 'FAIL')
        .map((r) => `${r.page}: 已写 ${r.written} / 锚点 ${r.anchors}（${Math.round((r.ratio ?? 0) * 100)}%）`)
        .join('；');
      throw new DvpError('COVERAGE_GUARDRAIL_FAIL', `量级护栏未过：${detail}。写簿条数显著低于应写清单——按锚点补齐规则或修正清单，不接受「模型认为写完了」。`);
    }
  }
  if (input.template.templatePath !== undefined || registryAssetBytes !== undefined) {
    let bytes: Buffer;
    let templateLabel: string;
    if (registryAssetBytes !== undefined) {
      bytes = registryAssetBytes;
      templateLabel = `registry:v${registryInfo!.version}:${registryInfo!.sha256}`;
    } else {
      const resolvedTemplate = resolveWithinDirectory(base, input.template.templatePath!, 'TEMPLATE_PATH_OUTSIDE_DIRECTORY');
      if (!/\.xlsx$/i.test(resolvedTemplate)) throw new DvpError('TEMPLATE_NOT_XLSX');
      try { bytes = readFileSync(resolvedTemplate); } catch { throw new DvpError('TEMPLATE_FILE_NOT_FOUND'); }
      templateLabel = resolvedTemplate;
    }
    const mappings = input.template.templateMapping ?? defaultTemplateMappings(input.template.fieldLevelLayout);
    const transplanted = transplantToTemplate(new Uint8Array(bytes), sheets, mappings);
    buffer = transplanted.buffer;
    templateInfo = {
      templatePath: templateLabel,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      receipts: transplanted.receipts,
    };
    // D5/D6：未映射生成页按页类分列（治理页=母本逐字节保留，合法；数据页=显式列出，不得静默丢弃）；
    // 失败映射页的旧母本行已在 transplantToTemplate 内剔除（dataRowsCleared）。
    const transplantedNames = new Set(
      transplanted.receipts.filter((r) => r.status === 'TRANSPLANTED').map((r) => r.generatedSheet),
    );
    const unmapped = sheets.map((s) => s.name).filter((n) => !transplantedNames.has(n));
    const unmappedGovernance = unmapped.filter((n) => GOVERNANCE_SHEETS.has(n));
    const unmappedData = unmapped.filter((n) => !GOVERNANCE_SHEETS.has(n));
    // 可选映射（如 Version History）母本缺页不算映射失败，不阻断写盘。
    const optionalTemplates = new Set(mappings.filter((m) => m.optional).map((m) => m.templateSheet));
    for (const r of transplanted.receipts) {
      if (r.status !== 'TRANSPLANTED' && !optionalTemplates.has(r.templateSheet))
        templateIssues.push(`TEMPLATE_MAPPING_FAILED:${r.templateSheet}:${r.status}`);
      // P0-P3：旧数据行剔除失败（定位不到 sheetData）必须进 templateIssues——旧行保留不再是静默路径。
      if (r.dataRowsClearFailed) templateIssues.push(`TEMPLATE_DATA_ROWS_CLEAR_FAILED:${r.templateSheet}`);
    }
    // DVP-RUN-ISSUES 20261204 ②：写簿落盘前对必需规则页强制零残留校验——映射失败的必需页若
    // 未能清除母本旧数据行（dataRowsClearFailed，即旧行仍保留）即拒绝写盘；templateIssues 中
    // DATA_ROWS_CLEAR_FAILED/MAPPING_FAILED 同样阻断（映射失败=旧行可能残留或缺页）。
    // 治理页（GOVERNANCE_SHEETS）属母本逐字节保留，不在必需规则页之列。已映射成功的页，母本
    // 数据行已被生成行逐格替换，不存在旧数据残留。
    const blockingIssues = templateIssues.filter((i) =>
      i.startsWith('TEMPLATE_DATA_ROWS_CLEAR_FAILED:') || i.startsWith('TEMPLATE_MAPPING_FAILED:'));
    if (blockingIssues.length) {
      throw new DvpError(
        'TEMPLATE_DATA_RESIDUE_REFUSED',
        `${blockingIssues.join('、')}，写簿拒绝落盘：必需规则页必须零母本旧数据行残留且映射完整（治理页除外）。请修正母本/映射后重试，绝不交付含旧数据或缺页的候选件。`,
      );
    }
    // P0-P3：映射清单外的母本自带数据页显式列出（治理页不列，属设计保留）——无静默保留路径。
    for (const name of transplanted.templateSideDataSheets) {
      templateIssues.push(`TEMPLATE_TEMPLATE_SIDE_DATA_SHEET:${name}`);
    }
    // P0-P2 保真终局化（AF-6）：保真按最终 buffer 逐列重算（不再沿用生成页数值）；
    // 生成侧义务列语义映射丢失时合成 ALL_EMPTY 条目——杜绝"保真全绿 + 最终文件整列空"。
    effectiveFidelity = finalColumnFidelity(new Uint8Array(buffer), transplanted.receipts, fidelity, templateIssues);
    // R6 契约缺口：MR「Query Targeted Field」与 Dynamic「Discrepancy Text Message」整列为空仍落盘，
    // 交付件因此 100% 差异。两列是行身份/业务提示列，不是可留空的可选列——母本真实声明了该列却整列空即拒绝落盘。
    // 只看 declared=true（母本页本来没有该列时走映射/结构诊断，不在列保真层重复拒绝）。
    // 拒绝发生在落盘与 write-once 记账之前：本次不产文件、不消耗写簿配额，补齐输入后可在同一工作区重试。
    const requiredEmpty = effectiveFidelity.filter((f) =>
      f.declared === true
      && REQUIRED_FILL_COLUMN_PATTERNS.some(([, pattern]) => pattern.test(f.column))
      && f.status === 'ALL_EMPTY');
    if (requiredEmpty.length > 0) {
      const detail = requiredEmpty
        .map((f) => `${f.sheet}|${f.column}|${f.filled}/${f.total} empty${f.emptyKeys.length ? `（如 ${f.emptyKeys.slice(0, 5).join(', ')}）` : ''}`)
        .join('；');
      throw new DvpError(
        'REQUIRED_COLUMN_ALL_EMPTY',
        `必需业务列整列为空：${detail}。这两类列是规则页的行身份/业务提示，不允许整列静默空。`
        + '请从 ALS/CRF/方案/应写清单推导逐行真实值后重建输入；本次未落盘、未消耗一次写簿配额，可在同一工作区重试。',
      );
    }
    templateNotices = [
      `TEMPLATE_TRANSPLANT_SOURCE:${templateInfo.sha256}`,
      'TEMPLATE_TRANSPLANT：治理页（Cover/Approval Form）与母本其余内容逐字节保留；Version History 按本次运行写入（不继承母本历史）；数据行克隆母本骨架行（逐格沿用 s= 样式，只换值）。',
      ...transplanted.receipts.map((r) => `TEMPLATE_TRANSPLANT:${r.status}:${r.templateSheet}<-${r.generatedSheet}:${r.dataRows ?? 0}rows/${r.columns ?? 0}cols/${r.mappedColumns ?? 0}mapped`),
      ...transplanted.receipts
        .filter((r) => r.status !== 'TRANSPLANTED' && r.dataRowsCleared !== undefined)
        .map((r) => `TEMPLATE_DATA_ROWS_CLEARED:${r.templateSheet}:${r.dataRowsCleared}`),
      ...(unmapped.length ? [`TEMPLATE_TRANSPLANT_UNMAPPED_GENERATED_SHEET:${unmapped.join(',')}`] : []),
      ...(unmappedGovernance.length ? [`TEMPLATE_GOVERNANCE_SHEET_PRESERVED:${unmappedGovernance.join(',')}`] : []),
      ...(unmappedData.length ? [`TEMPLATE_DATA_SHEET_NOT_MAPPED:${unmappedData.join(',')}`] : []),
      ...transplanted.templateSideDataSheets.map((n) => `TEMPLATE_TEMPLATE_SIDE_DATA_SHEET:${n}`),
      ...transplanted.receipts
        .filter((r) => r.dataRowsClearFailed)
        .map((r) => `TEMPLATE_DATA_ROWS_CLEAR_FAILED:${r.templateSheet}`),
      ...templateIssues,
    ];
  } else {
    buffer = serializeXlsx(sheets);
  }
  // D5/D7：回执必须以最终文件为准——页名/行数从落盘 buffer 读回，禁止报移植前的生成页。
  // 回执声称已落位的页若不在最终文件中，说明合同被违反：拒绝写盘，不留半成品。
  const finalStats = workbookSheetStats(new Uint8Array(buffer));
  const expectedSheets = templateInfo
    ? templateInfo.receipts.filter((r) => r.status === 'TRANSPLANTED').map((r) => r.templateSheet)
    : sheets.map((s) => s.name);
  const missingSheets = expectedSheets.filter((n) => !finalStats.some((s) => s.name === n));
  if (missingSheets.length) throw new DvpError('WRITE_RECEIPT_MISMATCH', `最终文件缺失回执声明的页：${missingSheets.join(',')}`);
  const receiptSha256 = createHash('sha256').update(buffer).digest('hex');
  if (options.expectedSha256 !== undefined && options.expectedSha256 !== receiptSha256) {
    throw new DvpError('DVP_PREVIEW_MISMATCH', '预审后草稿或模板已变化，请重新预审。');
  }
  if (!options.preview) {
    mkdirSync(parent, { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    try {
      writeFileSync(tmp, buffer);
      renameSync(tmp, target);
    } catch (cause) {
      try { unlinkSync(tmp); } catch { /* 清理失败不掩盖原错误 */ }
      throw cause;
    }
    const onDiskSha256 = createHash('sha256').update(readFileSync(target)).digest('hex');
    if (onDiskSha256 !== receiptSha256) {
      throw new DvpError('WRITE_RECEIPT_MISMATCH', '落盘文件与写簿回执摘要不一致。');
    }
  }
  return {
    outputPath: target,
    sha256: receiptSha256,
    // 回执行数来自最终文件（行数-1 = 首行表头之后），与既有口径一致；治理页按母本实际行数。
    sheets: finalStats.map((s) => ({ name: s.name, rows: Math.max(0, s.rows - 1) })),
    issues: countIssues(input),
    columnFidelity: effectiveFidelity,
    ...(templateInfo ? { template: templateInfo } : {}),
    ...(registryInfo ? { registry: registryInfo } : {}),
    ...(coverageReceipt ? { coverage: coverageReceipt } : {}),
    ...(templateIssues.length ? { templateIssues } : {}),
    notices: [
      ...NOTICES,
      ...(registryNotice ? [registryNotice] : []),
      ...templateNotices,
      ...bulkSources,
      // 缺陷 f：三分账结果进 notices——锚漏写/锚外写由调用方逐条处置（补齐或说明来源），插件不静默。
      ...(coverageReceipt
        ? [
          `COVERAGE_RECONCILE:锚点 ${coverageReceipt.totals.anchors}/已写 ${coverageReceipt.totals.written}/命中 ${coverageReceipt.totals.matched}`,
          ...coverageReceipt.rows
            .filter((r) => r.anchorMissing.length)
            .map((r) => `COVERAGE_ANCHOR_MISSING:${r.page}:${r.anchorMissing.join(',')}`),
          ...coverageReceipt.rows
            .filter((r) => r.uncovered.length)
            .map((r) => `COVERAGE_UNCOVERED_RULES:${r.page}:${r.uncovered.slice(0, 50).join(',')}${r.uncovered.length > 50 ? ` (+${r.uncovered.length - 50} more)` : ''}`),
        ]
        : []),
      ...effectiveFidelity
        .filter((f) => f.status !== 'FILLED')
        .map((f) => `${f.status === 'ALL_EMPTY' ? 'FILL_COLUMN_ALL_EMPTY' : 'FILL_COLUMN_PARTIAL'}:${f.sheet}|${f.column}|${f.total - f.filled}/${f.total} empty`),
      ...(unknownKeys.length ? [`UNKNOWN_KEYS_IGNORED:${unknownKeys.join(',')}`] : []),
    ],
  };
}

/** 冒烟辅助（测试用）：读取写出文件字节。 */
export function readWrittenWorkbook(path: string): Buffer {
  return readFileSync(path);
}
