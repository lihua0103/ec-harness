/** 完整对照差异 Excel 的 9 个 sheet 构造：汇总、分节汇总、访视对照、表单对照、字段对照、码表对照、
 *  访视矩阵、命名规范诊断、差异明细。只产出 XlsxSheet 数据，序列化交给 xlsx.ts。 */
import type {
  AlsDictionary,
  AlsField,
  AlsFolder,
  AlsForm,
} from '../../model/als-design.js';
import type {
  DictionaryRow,
  FieldRow,
  FolderRow,
  FormRow,
  MatrixRow,
} from './compare.js';
import type { DiffItem, DiffManifest, MetricKey, Metrics, MetricValue, NamingDiagnosis, SectionSummaries } from './types.js';
import type { XlsxSheet } from './xlsx.js';

export const DIFF_SHEET_NAMES = [
  '汇总',
  '分节汇总',
  '访视对照',
  '表单对照',
  '字段对照',
  '码表对照',
  '访视矩阵',
  '命名规范诊断',
  '差异明细',
] as const;

export interface DiffWorkbookInput {
  manifest: DiffManifest;
  metrics: Metrics;
  naming: NamingDiagnosis;
  folders: readonly FolderRow[];
  forms: readonly FormRow[];
  fields: readonly FieldRow[];
  dictionaries: readonly DictionaryRow[];
  matrices: readonly MatrixRow[];
  items: readonly DiffItem[];
}

const SECTION_LABELS: Record<keyof SectionSummaries, string> = {
  folders: '访视',
  forms: '表单',
  fields: '字段',
  dictionaries: '码表',
  matrices: '访视矩阵',
};

const METRIC_LABELS: Record<MetricKey, string> = {
  folderCoverage: '访视覆盖率',
  formCoverage: '表单覆盖率',
  formAttributeConsistency: '表单属性一致率',
  fieldCoverage: '字段覆盖率',
  fieldAttributeConsistency: '字段属性一致率',
  dictionaryCoverage: '码表覆盖率',
  dictionaryEntryConsistency: '码表条目一致率',
  matrixConsistency: '访视矩阵一致率',
  namingConformity: '命名规范符合率',
  formScaleRatio: '规模比（表单）',
  fieldScaleRatio: '规模比（字段）',
  overall: '整体比例',
};

const METRIC_ORDER: readonly MetricKey[] = [
  'folderCoverage',
  'formCoverage',
  'formAttributeConsistency',
  'fieldCoverage',
  'fieldAttributeConsistency',
  'dictionaryCoverage',
  'dictionaryEntryConsistency',
  'matrixConsistency',
  'namingConformity',
  'formScaleRatio',
  'fieldScaleRatio',
  'overall',
];

const ATTRIBUTION_KEYS = ['t1', 't2', 't3', 'templateDrift', 'pluginDefect', 'unclassified'] as const;

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function booleanText(value: boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  return value ? 'TRUE' : 'FALSE';
}

function metricText(value: MetricValue): string {
  if (value === 'NA') return 'NA';
  return String(Number(value.toFixed(6)));
}

function summarySheet(input: DiffWorkbookInput): string[][] {
  const { manifest, metrics } = input;
  const rows: string[][] = [
    ['项目', '值', '说明'],
    ['roundId', manifest.roundId, ''],
    ['runId', manifest.runId, ''],
    ['baseline.format', manifest.baseline.format, ''],
    ['baseline.sha256', manifest.baseline.sha256, ''],
    ['generated.format', manifest.generated.format, ''],
    ['generated.sha256', manifest.generated.sha256, ''],
    ['differingTotal', String(manifest.differingTotal), ''],
  ];
  for (const key of ATTRIBUTION_KEYS) rows.push([`attribution.${key}`, String(manifest.attribution[key]), '']);
  rows.push(['', '', '']);
  rows.push(['指标', '值', '说明']);
  for (const key of METRIC_ORDER) {
    rows.push([METRIC_LABELS[key], metricText(metrics[key]), metrics.naReasons[key] ?? '']);
  }
  return rows;
}

function sectionSummarySheet(sections: SectionSummaries): string[][] {
  const rows: string[][] = [['分节', '基线数', '生成数', '匹配数', '差异数']];
  for (const section of Object.keys(SECTION_LABELS) as Array<keyof SectionSummaries>) {
    const summary = sections[section];
    rows.push([
      `${section}（${SECTION_LABELS[section]}）`,
      String(summary.baselineCount),
      String(summary.generatedCount),
      String(summary.matched),
      String(summary.differing),
    ]);
  }
  return rows;
}

function folderSheet(rows: readonly FolderRow[]): string[][] {
  const header = [
    'key', 'baseline.OID', 'baseline.Name', 'baseline.Ordinal', 'baseline.EventType',
    'generated.OID', 'generated.Name', 'generated.Ordinal', 'generated.EventType', 'status', 'diffs',
  ];
  const body = rows.map((row) => {
    const left: AlsFolder | undefined = row.baseline;
    const right: AlsFolder | undefined = row.generated;
    return [
      row.key,
      cellText(left?.oid), cellText(left?.name), cellText(left?.ordinal), cellText(left?.eventType),
      cellText(right?.oid), cellText(right?.name), cellText(right?.ordinal), cellText(right?.eventType),
      row.status, row.diffs.join('; '),
    ];
  });
  return [header, ...body];
}

function formSheet(rows: readonly FormRow[]): string[][] {
  const header = [
    'key', 'baseline.OID', 'baseline.Name', 'baseline.FolderOids', 'baseline.Active', 'baseline.IsLog', 'baseline.Ordinal',
    'generated.OID', 'generated.Name', 'generated.FolderOids', 'generated.Active', 'generated.IsLog', 'generated.Ordinal',
    'status', 'diffs',
  ];
  const body = rows.map((row) => {
    const left: AlsForm | undefined = row.baseline;
    const right: AlsForm | undefined = row.generated;
    return [
      row.key,
      cellText(left?.oid), cellText(left?.name), cellText(left?.folderOids), booleanText(left?.active), booleanText(left?.isLog), cellText(left?.ordinal),
      cellText(right?.oid), cellText(right?.name), cellText(right?.folderOids), booleanText(right?.active), booleanText(right?.isLog), cellText(right?.ordinal),
      row.status, row.diffs.join('; '),
    ];
  });
  return [header, ...body];
}

function fieldSheet(rows: readonly FieldRow[]): string[][] {
  const header = [
    'key', 'baseline.FormOID', 'baseline.OID', 'baseline.Label', 'baseline.DataFormat', 'baseline.ControlType',
    'baseline.Required', 'baseline.Dictionary', 'baseline.UnitDictionary', 'baseline.Variable',
    'generated.FormOID', 'generated.OID', 'generated.Label', 'generated.DataFormat', 'generated.ControlType',
    'generated.Required', 'generated.Dictionary', 'generated.UnitDictionary', 'generated.Variable',
    'status', 'diffs',
  ];
  const body = rows.map((row) => {
    const left: AlsField | undefined = row.baseline;
    const right: AlsField | undefined = row.generated;
    return [
      row.key,
      cellText(left?.formOid), cellText(left?.oid), cellText(left?.label), cellText(left?.dataFormat), cellText(left?.controlType),
      booleanText(left?.required), cellText(left?.dictionary), cellText(left?.unitDictionary), cellText(left?.variable),
      cellText(right?.formOid), cellText(right?.oid), cellText(right?.label), cellText(right?.dataFormat), cellText(right?.controlType),
      booleanText(right?.required), cellText(right?.dictionary), cellText(right?.unitDictionary), cellText(right?.variable),
      row.status, row.diffs.join('; '),
    ];
  });
  return [header, ...body];
}

function codedValuesText(dictionary: AlsDictionary | undefined): string {
  if (!dictionary) return '';
  return dictionary.entries.map((entry) => entry.codedValue ?? '').join('|');
}

function dictionarySheet(rows: readonly DictionaryRow[]): string[][] {
  const header = [
    'key', 'baseline.OID', 'baseline.Name', 'baseline.EntryCount', 'baseline.CodedValues',
    'generated.OID', 'generated.Name', 'generated.EntryCount', 'generated.CodedValues',
    'matchBy', 'status', 'diffs',
  ];
  const body = rows.map((row) => [
    row.key,
    cellText(row.baseline?.oid), cellText(row.baseline?.name), cellText(row.baseline?.entries.length), codedValuesText(row.baseline),
    cellText(row.generated?.oid), cellText(row.generated?.name), cellText(row.generated?.entries.length), codedValuesText(row.generated),
    row.matchBy, row.status, row.diffs.join('; '),
  ]);
  return [header, ...body];
}

function matrixSheet(rows: readonly MatrixRow[]): string[][] {
  const header = ['formKey', 'visitKey', 'baseline', 'generated', 'status'];
  const body = rows.map((row) => [
    row.formKey, row.visitKey, row.baseline ? '1' : '0', row.generated ? '1' : '0', row.status,
  ]);
  return [header, ...body];
}

function violationSummary(naming: NamingDiagnosis): string[][] {
  const header = ['规则', '检查项', '是否适用', '总项数', '不通过数', '是否通过', '不通过明细'];
  const rating = naming.evaluated === 0 ? 'NA' : `${naming.passed}/${naming.evaluated}`;
  const rows: string[][] = [[
    'namingConformity', '命名规范符合率', naming.evaluated === 0 ? '跳过' : '适用',
    String(naming.evaluated), String(naming.evaluated - naming.passed),
    naming.conformity === 'NA' ? 'NA' : (naming.passed === naming.evaluated ? '通过' : '不通过'),
    rating,
  ]];
  for (const rule of naming.rules) {
    const shown = rule.violations.slice(0, 50).map((violation) => `${violation.target}=${violation.value}`).join('; ');
    const suffix = rule.violations.length > 50 ? `; …（共 ${rule.violations.length} 项）` : '';
    rows.push([
      rule.rule,
      rule.label,
      rule.skipped ? '跳过' : '适用',
      String(rule.total),
      String(rule.failed),
      rule.skipped ? '跳过' : (rule.passed ? '通过' : '不通过'),
      `${shown}${suffix}`,
    ]);
  }
  return [header, ...rows];
}

function detailSheet(items: readonly DiffItem[]): string[][] {
  const header = ['id', 'section', 'key', 'dimension', 'baseline', 'generated'];
  const body = items.map((item) => [
    item.id,
    item.section,
    item.key,
    item.dimension,
    cellText(item.baseline),
    cellText(item.generated),
  ]);
  return [header, ...body];
}

export function buildDiffWorkbookSheets(input: DiffWorkbookInput): XlsxSheet[] {
  const sheets: XlsxSheet[] = [
    { name: DIFF_SHEET_NAMES[0], rows: summarySheet(input) },
    { name: DIFF_SHEET_NAMES[1], rows: sectionSummarySheet(input.manifest.sections) },
    { name: DIFF_SHEET_NAMES[2], rows: folderSheet(input.folders) },
    { name: DIFF_SHEET_NAMES[3], rows: formSheet(input.forms) },
    { name: DIFF_SHEET_NAMES[4], rows: fieldSheet(input.fields) },
    { name: DIFF_SHEET_NAMES[5], rows: dictionarySheet(input.dictionaries) },
    { name: DIFF_SHEET_NAMES[6], rows: matrixSheet(input.matrices) },
    { name: DIFF_SHEET_NAMES[7], rows: violationSummary(input.naming) },
    { name: DIFF_SHEET_NAMES[8], rows: detailSheet(input.items) },
  ];
  return sheets;
}
