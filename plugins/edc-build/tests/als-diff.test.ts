/** 「AI 库设计 vs 人工 ALS」对照引擎合同：
 *  自比全 1、缺表单、label 归一、空值规则、码表部分重合、矩阵对称差、命名诊断、
 *  manifest 不变量、9 sheet Excel、乱字节拒绝、访视别名归一、xlsx 生成侧。 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { strToU8, zipSync } from 'fflate';
import { Workbook } from '@ec-clinical/platform-workbook';
import { alsDiffRound } from '../src/kernel/als-diff/index.ts';
import { diagnoseNaming } from '../src/kernel/als-diff/naming.ts';
import { readAlsWorkbook } from '../src/model/als-workbook.ts';
import type { AlsDiffRoundInput, DiffItem, MetricKey, Metrics } from '../src/kernel/als-diff/types.ts';

const ESCAPED = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const SPREADSHEET_CELL = (value: string): string =>
  value === '' ? '<Cell/>' : `<Cell><Data ss:Type="String">${ESCAPED(value)}</Data></Cell>`;

function makeSpreadsheetMl(sheets: Array<{ name: string; rows: string[][] }>): string {
  const worksheets = sheets
    .map((sheet) => `<Worksheet ss:Name="${ESCAPED(sheet.name)}"><Table>${sheet.rows
      .map((row) => `<Row>${row.map(SPREADSHEET_CELL).join('')}</Row>`)
      .join('')}</Table></Worksheet>`)
    .join('');
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + `<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">${worksheets}</Workbook>`;
}

interface FixtureDesign {
  folders: string[][];
  forms: string[][];
  fields: string[][];
  dictNames: string[][];
  dictEntries: string[][];
  matrix: string[][];
}

function baseDesign(): FixtureDesign {
  return {
    folders: [
      ['OID', 'Ordinal', 'FolderName'],
      ['SUBJ', '1', 'Subject'],
      ['SCR', '2', 'Screening'],
      ['C1D1', '3', 'Cycle 1 Day 1'],
    ],
    forms: [
      ['OID', 'Ordinal', 'DraftFormName', 'DraftFormActive', 'LogDirection'],
      ['VS', '1', 'Visit Form', 'TRUE', ''],
      ['AE', '2', 'AE Log', 'FALSE', 'Landscape'],
    ],
    fields: [
      ['FormOID', 'FieldOID', 'Ordinal', 'DraftFieldName', 'DraftFieldActive', 'VariableOID', 'DataFormat',
        'DataDictionaryName', 'UnitDictionaryName', 'FixedUnit', 'ControlType', 'PreText', 'SASLabel', 'IsRequired'],
      ['VS', 'VSORRES', '1', 'Result', 'TRUE', 'VSORRES', '$4', 'VS', '', 'mg', 'Text', 'Result', 'Result Label', 'TRUE'],
      ['AE', 'AETERM', '2', 'Term', 'FALSE', 'AETERM', '$200', '', '', '', 'Text', 'Term', 'Term Label', 'FALSE'],
      ['AE', 'AESEV', '3', 'Severity', 'TRUE', 'AESEV', '1', 'VS', '', '', 'DropDownList', 'Severity', 'Severity Label', 'FALSE'],
    ],
    dictNames: [['DataDictionaryName', 'OID'], ['VS', 'VS']],
    dictEntries: [
      ['DataDictionaryName', 'CodedData', 'Ordinal', 'UserDataString', 'Specify'],
      ['VS', '1', '1', 'Yes', 'FALSE'],
      ['VS', '2', '2', 'No', 'FALSE'],
    ],
    matrix: [
      ['Matrix: DEMO', 'SUBJ', 'SCR', 'C1D1'],
      ['VS', 'X', '', 'X'],
      ['AE', '', 'X', ''],
    ],
  };
}

function spreadsheetMlOf(design: FixtureDesign): Uint8Array {
  const xml = makeSpreadsheetMl([
    { name: 'Folders', rows: design.folders },
    { name: 'Forms', rows: design.forms },
    { name: 'Fields', rows: design.fields },
    { name: 'DataDictionaries', rows: design.dictNames },
    { name: 'DataDictionaryEntries', rows: design.dictEntries },
    { name: 'Matrix1#DEMO', rows: design.matrix },
  ]);
  return new Uint8Array(Buffer.from(xml, 'utf8'));
}

// ---------- xlsx（export-b）夹具：现场拼最小 OOXML ----------

function columnName(index: number): string {
  let number = index + 1;
  let name = '';
  while (number > 0) {
    const remainder = (number - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    number = Math.floor((number - 1) / 26);
  }
  return name;
}

function makeXlsx(sheets: Array<{ name: string; rows: string[][] }>): Uint8Array {
  const archive: Record<string, Uint8Array> = {
    'xl/workbook.xml': strToU8(
      '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
      + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
      + sheets.map((sheet, index) => `<sheet name="${ESCAPED(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')
      + '</sheets></workbook>',
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + sheets.map((_, index) =>
        `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('')
      + '</Relationships>',
    ),
  };
  sheets.forEach((sheet, sheetIndex) => {
    const rows = sheet.rows
      .map((row, rowIndex) => `<row r="${rowIndex + 1}">${row
        .map((value, columnIndex) =>
          `<c r="${columnName(columnIndex)}${rowIndex + 1}" t="inlineStr"><is><t>${ESCAPED(value)}</t></is></c>`)
        .join('')}</row>`)
      .join('');
    archive[`xl/worksheets/sheet${sheetIndex + 1}.xml`] = strToU8(
      `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`,
    );
  });
  return zipSync(archive);
}

function bWorkbookXlsx(): Uint8Array {
  const structureHeader = [
    'FormOID', 'FormName', 'SASDatasetName', 'ItemGroupRepeat', 'ItemGroupActive', 'SASFieldName', 'ItemName',
    'DisplayMode', 'DataFormat', 'CodeListOID', 'AnnotationCodeListOID', 'UnitGroupOID', 'QuestionTxt', 'DefaultValue',
    'Active', 'Required',
  ];
  return makeXlsx([
    { name: 'Forms', rows: [['OID', 'IsSubjectPage', 'Name', 'FormRepeat'], ['F1', 'N', 'Form One', 'Y'], ['F2', 'N', 'Form Two', 'N']] },
    { name: 'Events', rows: [['OID', 'SortNumber', 'Name', 'EventRepeat', 'EventType'], ['SCR', '1', 'Screening', 'N', 'Scheduled'], ['C1D1', '2', 'Cycle 1 Day 1', 'N', 'Scheduled']] },
    { name: 'EventForm', rows: [['EventOID', 'SortNumber', 'FormOID', 'Active', 'FormName'], ['SCR', '1', 'F1', 'Y', 'Form One'], ['C1D1', '2', 'F1', 'Y', 'Form One'], ['C1D1', '2', 'F2', 'N', 'Form Two']] },
    { name: 'GroupItems', rows: [['FormOID', 'GroupOID', 'ItemOID'], ['F1', 'F1', 'VSORRES']] },
    { name: 'CodeList', rows: [['OID', 'Name'], ['VSDICT', 'Vital Signs Dictionary']] },
    { name: 'CodeListItems', rows: [['CodeListOID', 'SortNumber', 'DisplayValue', 'CodedValue', 'IsUserSpecify'], ['VSDICT', '1', 'Yes', 'Y', 'N'], ['VSDICT', '2', 'No', 'N', 'N']] },
    {
      name: 'DataStructure',
      rows: [
        structureHeader,
        ['F1', 'Form One', 'F1', 'Y', 'Y', 'VSORRES', 'Result', 'TextField', '$4', 'VSDICT', '', 'KG=[U.1|kg,]', '', '', 'Y', 'Y'],
        ['F1', 'Form One', 'F1', 'Y', 'Y', 'VSORRES2', 'Note', 'TextField', '$200', '', '', '', '', '', 'N', 'N'],
      ],
    },
  ]);
}

// ---------- 公共工具 ----------

const METRIC_KEYS: readonly MetricKey[] = [
  'folderCoverage', 'formCoverage', 'formAttributeConsistency', 'fieldCoverage', 'fieldAttributeConsistency',
  'dictionaryCoverage', 'dictionaryEntryConsistency', 'matrixConsistency', 'namingConformity',
  'formScaleRatio', 'fieldScaleRatio', 'overall',
];

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'als-diff-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function runRound(
  t: TestContext,
  baseline: Uint8Array,
  generated: Uint8Array,
  extra: Partial<AlsDiffRoundInput> = {},
) {
  return alsDiffRound({ roundId: 'r1', runId: 'run1', baseline, generated, outDir: tempDir(t), ...extra });
}

function readItems(path: string): DiffItem[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as DiffItem);
}

async function readWorkbookSheets(path: string): Promise<Array<{ name: string; values: string[] }>> {
  const workbook = await Workbook.open(readFileSync(path));
  try {
    const sheets = await workbook.listSheets();
    const result: Array<{ name: string; values: string[] }> = [];
    for (const sheet of sheets) {
      const content = await workbook.readWorksheet(sheet.id);
      result.push({ name: sheet.name, values: content.cells.map((cell) => cell.value) });
    }
    return result;
  } finally {
    workbook.close();
  }
}

function assertAllMetricsOne(metrics: Metrics): void {
  for (const key of METRIC_KEYS) assert.equal(metrics[key], 1, `${key} 应为 1`);
  assert.deepEqual(metrics.naReasons, {});
}

// ---------- 用例 ----------

test('同一份设计自比：全部指标为 1 且 differingTotal 为 0', async (t) => {
  const bytes = spreadsheetMlOf(baseDesign());
  const result = await runRound(t, bytes, bytes);
  assert.equal(result.manifest.differingTotal, 0);
  assert.deepEqual(result.manifest.attribution, {
    t1: 0, t2: 0, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0,
  });
  assertAllMetricsOne(result.metrics);
  assert.equal(readItems(result.files.itemsPath).length, 0);
  // 传入合法 project/draftName 时草稿名规则也被评估且通过。
  const withDraft = await runRound(t, bytes, bytes, { project: 'DEMO', draftName: 'DEV_DEMO_V0.1_15Dec2026' });
  assert.equal(withDraft.metrics.namingConformity, 1);
});

test('缺一张表单：表单覆盖率下降并出现差异项', async (t) => {
  const baseline = baseDesign();
  const generated = baseDesign();
  generated.forms = generated.forms.filter((row) => row[0] !== 'AE');
  generated.fields = generated.fields.filter((row) => row[0] !== 'AE');
  const result = await runRound(t, spreadsheetMlOf(baseline), spreadsheetMlOf(generated));
  assert.equal(result.metrics.formCoverage, 0.5);
  assert.deepEqual(result.manifest.sections.forms, { baselineCount: 2, generatedCount: 1, matched: 1, differing: 1 });
  assert.ok(result.manifest.differingTotal > 0);
  const items = readItems(result.files.itemsPath);
  assert.ok(items.some((item) => item.section === 'forms' && item.key === 'AE' && item.dimension === 'onlyBaseline'));
  assert.ok(items.some((item) => item.section === 'fields' && item.key === 'AE.AETERM' && item.dimension === 'onlyBaseline'));
  assert.ok(typeof result.metrics.fieldCoverage === 'number' && result.metrics.fieldCoverage < 1);
});

test('字段 label 只差大小写（及末尾标点）不算差异', async (t) => {
  for (const variant of ['result', 'Result.']) {
    const baseline = baseDesign();
    const generated = baseDesign();
    generated.fields[1]![3] = variant;
    const result = await runRound(t, spreadsheetMlOf(baseline), spreadsheetMlOf(generated));
    assert.equal(result.manifest.sections.fields.differing, 0, `variant=${variant}`);
    assert.equal(result.metrics.fieldAttributeConsistency, 1, `variant=${variant}`);
  }
});

test('字段属性一侧为空另一侧非空算差异，两侧都空跳过', async (t) => {
  const baseline = baseDesign();
  const generated = baseDesign();
  baseline.fields[2]![3] = ''; // AE.AETERM 两侧都空
  generated.fields[2]![3] = '';
  generated.fields[3]![3] = ''; // AE.AESEV 仅 AI 侧为空
  const result = await runRound(t, spreadsheetMlOf(baseline), spreadsheetMlOf(generated));
  const items = readItems(result.files.itemsPath).filter((item) => item.section === 'fields');
  assert.equal(items.length, 1);
  assert.equal(items[0]!.key, 'AE.AESEV');
  assert.equal(items[0]!.dimension, 'label');
  assert.equal(items[0]!.baseline, 'Severity');
  assert.equal(items[0]!.generated, null);
  assert.ok(!items.some((item) => item.key === 'AE.AETERM' && item.dimension === 'label'));
  assert.equal(result.metrics.fieldAttributeConsistency, 2 / 3);
});

test('码表条目部分重合：条目一致率按 codedValue 集合交集/并集计算', async (t) => {
  const baseline = baseDesign();
  const generated = baseDesign();
  generated.dictEntries = [
    ['DataDictionaryName', 'CodedData', 'Ordinal', 'UserDataString', 'Specify'],
    ['VS', '2', '1', 'No', 'FALSE'],
    ['VS', '3', '2', 'Maybe', 'FALSE'],
  ];
  const result = await runRound(t, spreadsheetMlOf(baseline), spreadsheetMlOf(generated));
  assert.equal(result.metrics.dictionaryCoverage, 1);
  assert.equal(result.metrics.dictionaryEntryConsistency, 1 / 3);
  assert.deepEqual(result.manifest.sections.dictionaries, { baselineCount: 1, generatedCount: 1, matched: 1, differing: 2 });
  const items = readItems(result.files.itemsPath).filter((item) => item.section === 'dictionaries');
  assert.ok(items.some((item) => item.key === 'VS|1' && item.dimension === 'onlyBaseline' && item.baseline === '1'));
  assert.ok(items.some((item) => item.key === 'VS|3' && item.dimension === 'onlyGenerated' && item.generated === '3'));
});

test('访视矩阵按格子对称差比对', async (t) => {
  const baseline = baseDesign();
  const generated = baseDesign();
  generated.matrix = [
    ['Matrix: DEMO', 'SUBJ', 'SCR', 'C1D1'],
    ['VS', 'X', '', ''],
    ['AE', '', '', 'X'],
  ];
  const result = await runRound(t, spreadsheetMlOf(baseline), spreadsheetMlOf(generated));
  assert.deepEqual(result.manifest.sections.matrices, { baselineCount: 3, generatedCount: 2, matched: 1, differing: 3 });
  assert.equal(result.metrics.matrixConsistency, 0.25);
  const items = readItems(result.files.itemsPath).filter((item) => item.section === 'matrices');
  assert.deepEqual(
    items.map((item) => `${item.key}:${item.dimension}`).sort(),
    ['VS|V1:D1:onlyBaseline', 'AE|V1:D1:onlyGenerated', 'AE|SCR:onlyBaseline'].sort(),
  );
});

test('AI 侧 OID 超 8 字符被命名诊断标出不通过', async (t) => {
  const baseline = baseDesign();
  const generated = baseDesign();
  generated.fields[3]![1] = 'LONG_FIELD_OID';
  const bytes = spreadsheetMlOf(generated);
  const naming = diagnoseNaming(await readAlsWorkbook(bytes), {});
  const fieldRule = naming.rules.find((rule) => rule.rule === 'field-oid');
  assert.ok(fieldRule);
  assert.equal(fieldRule.skipped, false);
  assert.equal(fieldRule.passed, false);
  assert.ok(fieldRule.violations.some((violation) => violation.value === 'LONG_FIELD_OID'));

  const result = await runRound(t, spreadsheetMlOf(baseline), bytes);
  assert.equal(result.metrics.namingConformity, 3 / 4);
  const sheets = await readWorkbookSheets(result.files.excelPath);
  const namingSheet = sheets.find((sheet) => sheet.name === '命名规范诊断');
  assert.ok(namingSheet);
  assert.ok(namingSheet.values.includes('不通过'));
  assert.ok(namingSheet.values.some((value) => value.includes('LONG_FIELD_OID')));

  const withBadDraft = diagnoseNaming(await readAlsWorkbook(bytes), { project: 'DEMO', draftName: 'WRONG_NAME' });
  assert.equal(withBadDraft.rules.find((rule) => rule.rule === 'draft-name')?.passed, false);

  // 表单 OID 规则（2026-12-19 裁定）：^[A-Z][A-Z0-9]{0,7}$，允许序号数字（LB10 通过），九位或小写不通过。
  const design = await readAlsWorkbook(spreadsheetMlOf(baseDesign()));
  const form = (oid: string) => ({ oid, name: 'Form', folderOids: [], active: true, isLog: false, ordinal: 1 });
  const oidNaming = diagnoseNaming({ ...design, forms: [form('LB10'), form('LB10ABCDE'), form('lb10')] }, {});
  const formRule = oidNaming.rules.find((rule) => rule.rule === 'form-oid')!;
  assert.deepEqual(formRule.violations.map((violation) => violation.value).sort(), ['LB10ABCDE', 'lb10']);
});

test('manifest 不变量：items 行数 = Σ differing = differingTotal，attribution 合计 = differingTotal', async (t) => {
  const baseline = baseDesign();
  const generated = baseDesign();
  generated.forms = generated.forms.filter((row) => row[0] !== 'AE');
  generated.fields = generated.fields.filter((row) => row[0] !== 'AE');
  const baselineBytes = spreadsheetMlOf(baseline);
  const generatedBytes = spreadsheetMlOf(generated);
  const result = await runRound(t, baselineBytes, generatedBytes, { roundId: 'round-7', runId: 'run-9' });
  const manifest = JSON.parse(readFileSync(result.files.manifestPath, 'utf8')) as Record<string, unknown>;
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.kind, 'edc-build-round-diff');
  assert.equal(manifest.roundId, 'round-7');
  assert.equal(manifest.runId, 'run-9');
  assert.deepEqual(manifest.baseline, {
    sha256: createHash('sha256').update(baselineBytes).digest('hex'),
    format: 'spreadsheet-ml',
  });
  assert.deepEqual(manifest.generated, {
    sha256: createHash('sha256').update(generatedBytes).digest('hex'),
    format: 'spreadsheet-ml',
  });
  const sections = manifest.sections as Record<string, { differing: number }>;
  const differingSum = Object.values(sections).reduce((sum, section) => sum + section.differing, 0);
  const differingTotal = manifest.differingTotal as number;
  assert.ok(differingTotal > 0);
  assert.equal(differingSum, differingTotal);

  const items = readItems(result.files.itemsPath);
  assert.equal(items.length, differingTotal);
  assert.equal(new Set(items.map((item) => item.id)).size, items.length);
  for (const item of items) {
    assert.ok(item.id.startsWith(`${item.section}:${item.key}:${item.dimension}:`));
    assert.equal(sections[item.section] !== undefined, true);
  }
  for (const [section, summary] of Object.entries(sections)) {
    assert.equal(items.filter((item) => item.section === section).length, summary.differing, section);
  }

  const attribution = manifest.attribution as Record<string, number>;
  assert.deepEqual(Object.keys(attribution).sort(), ['pluginDefect', 't1', 't2', 't3', 'templateDrift', 'unclassified']);
  assert.equal(Object.values(attribution).reduce((sum, value) => sum + value, 0), differingTotal);
  assert.equal(attribution.unclassified, differingTotal);
  assert.equal(attribution.t1, 0);
  assert.equal(attribution.t2, 0);
  assert.equal(attribution.t3, 0);
  assert.equal(attribution.templateDrift, 0);
  assert.equal(attribution.pluginDefect, 0);

  const template = JSON.parse(readFileSync(result.files.attributionTemplatePath, 'utf8')) as {
    roundId: string;
    runId: string;
    differingTotal: number;
    items: Array<{ id: string; section: string; key: string; dimension: string; class: string; reason: string }>;
  };
  assert.equal(template.roundId, 'round-7');
  assert.equal(template.runId, 'run-9');
  assert.equal(template.differingTotal, differingTotal);
  assert.equal(template.items.length, differingTotal);
  assert.deepEqual(template.items.map((item) => item.id), items.map((item) => item.id));
  for (const item of template.items) {
    assert.equal(item.class, 'unclassified');
    assert.equal(item.reason, '');
  }
  assert.equal(basename(result.files.manifestPath), 'round-round-7-diff.json');
  assert.equal(basename(result.files.itemsPath), 'round-round-7-items.ndjson');
  assert.equal(basename(result.files.attributionTemplatePath), 'round-round-7-attribution.template.json');
  assert.equal(basename(result.files.excelPath), 'round-round-7-完整对照差异.xlsx');
  assert.ok(statSync(result.files.excelPath).size > 0);
});

test('Excel 写出且九个 sheet 齐全可读', async (t) => {
  const baseline = baseDesign();
  const generated = baseDesign();
  generated.forms = generated.forms.filter((row) => row[0] !== 'AE');
  generated.fields = generated.fields.filter((row) => row[0] !== 'AE');
  const result = await runRound(t, spreadsheetMlOf(baseline), spreadsheetMlOf(generated), { roundId: 'xl1' });
  const sheets = await readWorkbookSheets(result.files.excelPath);
  assert.deepEqual(sheets.map((sheet) => sheet.name), [
    '汇总', '分节汇总', '访视对照', '表单对照', '字段对照', '码表对照', '访视矩阵', '命名规范诊断', '差异明细',
  ]);
  for (const sheet of sheets) assert.ok(sheet.values.length > 0, `${sheet.name} 应有数据`);
  const detail = sheets.find((sheet) => sheet.name === '差异明细')!;
  const items = readItems(result.files.itemsPath);
  assert.ok(detail.values.includes(items[0]!.id));
  const summary = sheets.find((sheet) => sheet.name === '汇总')!;
  assert.ok(summary.values.includes(String(result.manifest.differingTotal)));
});

test('乱字节基线被拒（ALS_WORKBOOK_UNREADABLE 或 ALS_DIFF_ 前缀错误码）', async (t) => {
  await assert.rejects(
    runRound(t, new Uint8Array([0, 1, 2, 3, 255, 254, 253, 128]), spreadsheetMlOf(baseDesign())),
    /ALS_WORKBOOK_UNREADABLE|ALS_DIFF_/,
  );
});

test('访视 OID 别名归一：SCR/SCREENING、C1D1/V1:D1 视为等价', async (t) => {
  const baseline = baseDesign();
  const generated = baseDesign();
  generated.matrix = [
    ['Matrix: DEMO', 'SUBJ', 'SCREENING', 'V1:D1'],
    ['VS', 'X', '', 'X'],
    ['AE', '', 'X', ''],
  ];
  const result = await runRound(t, spreadsheetMlOf(baseline), spreadsheetMlOf(generated));
  assert.equal(result.manifest.sections.matrices.differing, 0);
  assert.equal(result.metrics.matrixConsistency, 1);
  assert.equal(result.manifest.sections.forms.differing, 0);
  assert.equal(result.metrics.formAttributeConsistency, 1);
});

test('generated 为 xlsx（export-b）时可用，矩阵缺失指标记 NA 且整体比例剔除 NA', async (t) => {
  const bytes = bWorkbookXlsx();
  const result = await runRound(t, bytes, bytes);
  assert.equal(result.manifest.generated.format, 'export-b');
  assert.equal(result.manifest.differingTotal, 0);
  assert.equal(result.metrics.matrixConsistency, 'NA');
  assert.ok(result.metrics.naReasons.matrixConsistency);
  assert.equal(result.metrics.overall, 1);
  assert.equal(result.metrics.namingConformity, 1);
});
