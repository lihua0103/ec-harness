/** EL14ALS1 合成测试：手写 SpreadsheetML 字节 ↔ 外部独立期望逐表语义核对（不读取成品、不调用生成器/旧适配器）。
 *  覆盖：正例（稀疏 ss:Index、双 Matrix、共享字典引用、单条目字典条目级期望）、逐表差异与各自一致率、
 *  额外/遗漏/未核项计入分母、draft 冒充 full、空/畸形期望拒、缺/重列、重键、未知布尔、孤儿引用与错索引。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readAlsEvidence } from '../src/edc/rave/als-evidence-grid.js';
import { compareAlsEvidence, validateAlsEvidenceExpectation, verifyAlsEvidenceSpreadsheetMl } from '../src/edc/rave/als-evidence-compare.js';
import type { AlsEvidenceExpectation, AlsEvidenceReport, AlsEvidenceSheetReport } from '../src/edc/rave/als-evidence-types.js';

type CellSpec = string | { index: number; value: string };
interface SyntheticSheet {
  name: string;
  rows: CellSpec[][];
}

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function cellXml(cell: CellSpec): string {
  if (typeof cell === 'string') {
    return cell === '' ? '<Cell/>' : `<Cell><Data ss:Type="String">${esc(cell)}</Data></Cell>`;
  }
  return `<Cell ss:Index="${cell.index}"><Data ss:Type="String">${esc(cell.value)}</Data></Cell>`;
}

/** 合成手写 XML：仅拼最小 SpreadsheetML 标签，不调用任何产品写出/生成器。 */
function workbookXml(sheets: readonly SyntheticSheet[]): Buffer {
  const body = sheets.map((sheet) => {
    const rows = sheet.rows.map((row) => `<Row>${row.map(cellXml).join('')}</Row>`).join('');
    return `<Worksheet ss:Name="${esc(sheet.name)}"><Table>${rows}</Table></Worksheet>`;
  }).join('');
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">${body}</Workbook>`,
    'utf8',
  );
}

function baseSheets(): SyntheticSheet[] {
  return [
    {
      name: 'CRFDraft',
      rows: [
        ['DraftName', 'DraftMode', 'ProjectName'],
        ['DEV_P1_V1_01Jan2026', 'draft', 'P1'],
      ],
    },
    {
      name: 'Forms',
      rows: [
        ['OID', 'DraftFormActive', 'DraftFormName'],
        ['F1', 'Yes', 'Form One'],
        ['F2', 'No', 'Form Two'],
      ],
    },
    {
      name: 'Folders',
      rows: [
        ['OID', 'FolderName'],
        ['V1', 'Visit 1'],
        ['V2', 'Visit 2'],
      ],
    },
    {
      name: 'DataDictionaries',
      rows: [
        ['DataDictionaryName', 'OID'],
        ['DSEX', 'DICT_SEX'],
        ['DSHARED', 'DICT_SHARED'],
        ['DSONE', 'DICT_ONE'],
      ],
    },
    {
      name: 'DataDictionaryEntries',
      rows: [
        ['DataDictionaryName', 'CodedData', 'Ordinal', 'UserDataString', 'Specify'],
        ['DSEX', 'M', '1', 'Male', 'No'],
        ['DSEX', 'F', '2', 'Female', 'No'],
        ['DSHARED', 'A', '1', 'Alpha', 'Yes'],
        ['DSHARED', 'B', '2', 'Beta', 'No'],
        ['DSONE', 'X', '1', 'Only', 'No'],
      ],
    },
    {
      name: 'Fields',
      rows: [
        ['FormOID', 'FieldOID', 'Ordinal', 'DraftFieldActive', 'IsLog', 'ViewRestrictions', 'EntryRestrictions', 'DataDictionaryName'],
        ['F1', 'AGE', '1', 'Yes', 'No', 'R1,R2', 'R1', ''],
        ['F1', 'SEX', '2', 'Yes', 'No', 'R1', 'R1,R2', 'DSEX'],
        ['F2', 'NOTE', '1', 'No', 'Yes', '', 'R1', 'DSHARED'],
        // 稀疏 ss:Index 跳过第 3 列 Ordinal：映射必须按原始列位，不得按位置猜列。
        [{ index: 1, value: 'F2' }, { index: 2, value: 'ONE' }, { index: 4, value: 'Yes' }, { index: 5, value: 'No' },
          { index: 6, value: 'R1' }, { index: 7, value: 'R1' }, { index: 8, value: 'DSONE' }],
      ],
    },
    {
      name: 'Matrix1#ALLCRF',
      rows: [
        ['Matrix: ALL CRF', 'V1', 'V2'],
        ['F1', 'X', ''],
        ['F2', '', 'X'],
      ],
    },
    {
      name: 'Matrix2#UCRF',
      rows: [
        ['Matrix: UCRF', 'V1'],
        ['F2', 'X'],
      ],
    },
  ];
}

function baseExpectation(): AlsEvidenceExpectation {
  return {
    sheetId: 'S1',
    draft: { name: 'DEV_P1_V1_01Jan2026', mode: 'draft', declaredMode: 'draft', logicMode: 'draft' },
    forms: [
      { oid: 'F1', draftFormActive: true },
      { oid: 'F2', draftFormActive: false },
    ],
    folders: ['V1', 'V2'],
    matrices: [
      { oid: 'ALLCRF', sheetName: 'Matrix1#ALLCRF', visits: ['V1', 'V2'], forms: ['F1', 'F2'], present: ['V1/F1', 'V2/F2'] },
      { oid: 'UCRF', sheetName: 'Matrix2#UCRF', visits: ['V1'], forms: ['F2'], present: ['V1/F2'] },
    ],
    fields: [
      { fieldId: 'F1/AGE', draftFieldActive: true, isLog: false, restrictions: ['EntryRestrictions=R1', 'ViewRestrictions=R1,R2'], dictionaryName: null },
      { fieldId: 'F1/SEX', draftFieldActive: true, isLog: false, restrictions: ['EntryRestrictions=R1,R2', 'ViewRestrictions=R1'], dictionaryName: 'DSEX' },
      { fieldId: 'F2/NOTE', draftFieldActive: false, isLog: true, restrictions: ['EntryRestrictions=R1'], dictionaryName: 'DSHARED' },
      { fieldId: 'F2/ONE', draftFieldActive: true, isLog: false, restrictions: ['EntryRestrictions=R1', 'ViewRestrictions=R1'], dictionaryName: 'DSONE', dictionaryEntryId: 'DSONE#X' },
    ],
    dictionaries: [
      {
        name: 'DSEX',
        oid: 'DICT_SEX',
        entries: [
          { codedData: 'M', ordinal: 1, userDataString: 'Male', specify: false },
          { codedData: 'F', ordinal: 2, userDataString: 'Female', specify: false },
        ],
      },
      {
        name: 'DSHARED',
        oid: 'DICT_SHARED',
        entries: [
          { codedData: 'A', ordinal: 1, userDataString: 'Alpha', specify: true },
          { codedData: 'B', ordinal: 2, userDataString: 'Beta', specify: false },
        ],
      },
      {
        name: 'DSONE',
        oid: 'DICT_ONE',
        entries: [
          { codedData: 'X', ordinal: 1, userDataString: 'Only', specify: false },
        ],
      },
    ],
  };
}

/** 单表旧兼容期望（无矩阵归属）：仅对恰一张 Matrix 网格有效。 */
function legacyExpectation(): AlsEvidenceExpectation {
  const base = baseExpectation();
  return {
    ...(base.sheetId !== undefined ? { sheetId: base.sheetId } : {}),
    draft: base.draft,
    forms: base.forms,
    folders: base.folders,
    grid: { visits: ['V1', 'V2'], forms: ['F1', 'F2'], present: ['V1/F1', 'V2/F2'] },
    fields: base.fields,
    dictionaries: base.dictionaries,
  };
}

function sheetOf(sheets: SyntheticSheet[], name: string): SyntheticSheet {
  const found = sheets.find((sheet) => sheet.name === name);
  if (!found) throw new Error(`synthetic sheet not found: ${name}`);
  return found;
}

function mutated(mutator: (sheets: SyntheticSheet[]) => void): Buffer {
  const sheets = baseSheets();
  mutator(sheets);
  return workbookXml(sheets);
}

function reportSheet(report: AlsEvidenceReport, name: string): AlsEvidenceSheetReport {
  const found = report.sheets.find((sheet) => sheet.sheet === name);
  if (!found) throw new Error(`report sheet not found: ${name}`);
  return found;
}

function assertErrorCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof Error && (error as { code?: string }).code === code);
}

test('正例：真实 SpreadsheetML（稀疏 ss:Index、双 Matrix 按 OID 归属、共享字典引用）与独立期望逐表一致', () => {
  const report = verifyAlsEvidenceSpreadsheetMl(workbookXml(baseSheets()), baseExpectation());
  assert.equal(report.ok, true);
  assert.equal(report.sheetId, 'S1');
  assert.equal(report.differences.length, 0);
  assert.equal(report.unverified.length, 0);
  assert.deepEqual(report.sheets.map((sheet) => sheet.sheet), [
    'CRFDraft', 'Forms', 'Folders', 'Fields', 'DataDictionaries', 'DataDictionaryEntries', 'Matrix1#ALLCRF', 'Matrix2#UCRF',
  ]);
  for (const sheet of report.sheets) {
    assert.equal(sheet.consistencyRate, 1);
    assert.equal(sheet.total, sheet.matched);
    assert.ok(sheet.total > 0);
  }
  assert.equal(reportSheet(report, 'Fields').total, 4);
  assert.equal(reportSheet(report, 'Matrix1#ALLCRF').total, 6);
  assert.equal(reportSheet(report, 'Matrix2#UCRF').total, 3);
  assert.equal('consistencyRate' in report, false);
});

test('读取：保留稀疏列位与单元格原值，统计共享字典引用', () => {
  const actual = readAlsEvidence(workbookXml(baseSheets()));
  assert.equal(actual.draft.mode, 'draft');
  assert.equal(actual.source.sha256.length, 64);
  assert.deepEqual(actual.fields.find((field) => field.fieldId === 'F2/ONE'), {
    fieldId: 'F2/ONE',
    formOid: 'F2',
    fieldOid: 'ONE',
    draftFieldActive: true,
    isLog: false,
    restrictions: ['ViewRestrictions=R1', 'EntryRestrictions=R1'],
    dictionaryName: 'DSONE',
  });
  assert.deepEqual(actual.fields.find((field) => field.fieldId === 'F1/SEX')?.restrictions, ['ViewRestrictions=R1', 'EntryRestrictions=R1,R2']);
  assert.deepEqual(Object.fromEntries(actual.dictionaries.map((dictionary) => [dictionary.name, dictionary.referenceCount])), {
    DSEX: 1,
    DSHARED: 1,
    DSONE: 1,
  });
  assert.deepEqual(actual.grid, { visits: ['V1', 'V2'], forms: ['F1', 'F2'], cells: ['V1/F1', 'V1/F2', 'V2/F2'] });
  assert.deepEqual(actual.matrices.map((matrix) => [matrix.oid, matrix.sheetName, matrix.label]), [
    ['ALLCRF', 'Matrix1#ALLCRF', 'ALL CRF'],
    ['UCRF', 'Matrix2#UCRF', 'UCRF'],
  ]);
});

test('反例：逐表差异与各自一致率，额外/遗漏/未核计入分母，draft 冒充 full 被拒', () => {
  const base = baseExpectation();
  const negative: AlsEvidenceExpectation = {
    ...base,
    draft: { ...base.draft, declaredMode: 'full' },
    forms: [
      { oid: 'F1', draftFormActive: true },
      { oid: 'F2', draftFormActive: true },
      { oid: 'F3', draftFormActive: true },
    ],
    folders: ['V1', 'V3'],
    matrices: [
      { oid: 'ALLCRF', sheetName: 'Matrix1#ALLCRF', visits: ['V1', 'V3'], forms: ['F1', 'F2'], present: ['V1/F1', 'V3/F1'] },
      { oid: 'UCRF', sheetName: 'Matrix2#UCRF', visits: ['V1'], forms: ['F2'], present: ['V1/F2'] },
    ],
    fields: [
      base.fields[0]!,
      {
        fieldId: 'F1/SEX',
        draftFieldActive: false,
        isLog: false,
        restrictions: ['ViewRestrictions=R1', 'EntryRestrictions=R1,R2', 'ViewRestrictions=R9'],
        dictionaryName: 'DSHARED',
      },
      base.fields[3]!,
    ],
    dictionaries: [
      { name: 'DSEX', oid: 'DICT_SEX', entries: [{ codedData: 'M', ordinal: 9, userDataString: 'Man', specify: true }] },
      base.dictionaries[1]!,
      base.dictionaries[2]!,
      { name: 'DSX', oid: 'DICT_X', entries: [{ codedData: 'Z', ordinal: 1, userDataString: 'Zed', specify: false }] },
    ],
  };
  const report = verifyAlsEvidenceSpreadsheetMl(workbookXml(baseSheets()), negative);
  assert.equal(report.ok, false);
  assert.equal('consistencyRate' in report, false);

  const draft = reportSheet(report, 'CRFDraft');
  assert.deepEqual({ total: draft.total, matched: draft.matched, mismatched: draft.mismatched }, { total: 3, matched: 2, mismatched: 1 });
  assert.equal(draft.consistencyRate, 2 / 3);
  assert.ok(draft.differences.some((diff) => diff.code === 'DRAFT_CLAIMS_FULL'));

  const forms = reportSheet(report, 'Forms');
  assert.deepEqual({ total: forms.total, matched: forms.matched, mismatched: forms.mismatched, missing: forms.missing, extra: forms.extra }, {
    total: 3, matched: 1, mismatched: 1, missing: 1, extra: 0,
  });
  assert.equal(forms.consistencyRate, 1 / 3);
  assert.deepEqual(forms.differences.map((diff) => diff.code).sort(), ['FORM_ACTIVE_MISMATCH', 'FORM_MISSING']);

  const folders = reportSheet(report, 'Folders');
  assert.deepEqual({ total: folders.total, matched: folders.matched, missing: folders.missing, extra: folders.extra }, {
    total: 3, matched: 1, missing: 1, extra: 1,
  });
  assert.equal(folders.consistencyRate, 1 / 3);

  const matrix = reportSheet(report, 'Matrix1#ALLCRF');
  assert.deepEqual({ total: matrix.total, matched: matrix.matched, missing: matrix.missing, extra: matrix.extra }, {
    total: 8, matched: 4, missing: 2, extra: 2,
  });
  assert.equal(matrix.consistencyRate, 0.5);
  assert.deepEqual(new Set(matrix.differences.map((diff) => diff.code)), new Set(['GRID_VISIT_MISSING', 'GRID_VISIT_UNEXPECTED', 'GRID_CELL_MISSING', 'GRID_CELL_UNEXPECTED']));
  const matrix2 = reportSheet(report, 'Matrix2#UCRF');
  assert.deepEqual({ total: matrix2.total, matched: matrix2.matched }, { total: 3, matched: 3 });
  assert.equal(matrix2.consistencyRate, 1);

  const fields = reportSheet(report, 'Fields');
  assert.deepEqual({ total: fields.total, matched: fields.matched, mismatched: fields.mismatched, extra: fields.extra, missing: fields.missing }, {
    total: 4, matched: 2, mismatched: 1, extra: 1, missing: 0,
  });
  assert.equal(fields.consistencyRate, 0.5);
  assert.deepEqual(new Set(fields.differences.map((diff) => diff.code)), new Set([
    'FIELD_ACTIVE_MISMATCH', 'RESTRICTION_LOST', 'DICTIONARY_REFERENCE_MISMATCH', 'FIELD_UNEXPECTED',
  ]));

  const dictionaries = reportSheet(report, 'DataDictionaries');
  assert.deepEqual({ total: dictionaries.total, matched: dictionaries.matched, mismatched: dictionaries.mismatched, missing: dictionaries.missing }, {
    total: 4, matched: 2, mismatched: 1, missing: 1,
  });
  assert.equal(dictionaries.consistencyRate, 0.5);
  assert.deepEqual(new Set(dictionaries.differences.map((diff) => diff.code)), new Set([
    'DICTIONARY_REFERENCE_COUNT_MISMATCH', 'DICTIONARY_MISSING',
  ]));

  const entries = reportSheet(report, 'DataDictionaryEntries');
  assert.deepEqual({ total: entries.total, matched: entries.matched, mismatched: entries.mismatched, missing: entries.missing, extra: entries.extra }, {
    total: 6, matched: 3, mismatched: 1, missing: 1, extra: 1,
  });
  assert.equal(entries.consistencyRate, 0.5);
  assert.deepEqual(new Set(entries.differences.map((diff) => diff.code)), new Set([
    'ENTRY_ORDINAL_MISMATCH', 'ENTRY_USER_DATA_MISMATCH', 'ENTRY_SPECIFY_MISMATCH', 'ENTRY_MISSING', 'ENTRY_UNEXPECTED',
  ]));
  assert.ok(report.differences.every((diff) => typeof diff.sheet === 'string'));
});

test('边界：显式 DraftMode=full 且期望 full 通过；草稿字节对 full 期望判冒充', () => {
  const fullSheets = baseSheets();
  const draftRow = sheetOf(fullSheets, 'CRFDraft').rows[1]!;
  draftRow[1] = 'FULL';
  const full = baseExpectation();
  const fullExpectation: AlsEvidenceExpectation = {
    ...full,
    draft: { name: 'DEV_P1_V1_01Jan2026', mode: 'full', declaredMode: 'full' },
  };
  const okReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(fullSheets), fullExpectation);
  assert.equal(okReport.ok, true);
  assert.equal(reportSheet(okReport, 'CRFDraft').matched, 3);

  const draftBytes = workbookXml(baseSheets());
  const claimed = verifyAlsEvidenceSpreadsheetMl(draftBytes, fullExpectation);
  assert.equal(claimed.ok, false);
  const draft = reportSheet(claimed, 'CRFDraft');
  assert.deepEqual(new Set(draft.differences.map((diff) => diff.code)), new Set(['DRAFT_MODE_MISMATCH', 'DRAFT_CLAIMS_FULL']));
});

test('未核项：多条目字典的字段条目级期望记 unverified，缺证不计通过', () => {
  const expectation = baseExpectation();
  const withEntry: AlsEvidenceExpectation = {
    ...expectation,
    fields: expectation.fields.map((field) => field.fieldId === 'F1/SEX'
      ? { ...field, dictionaryEntryId: 'DSEX#M' }
      : field),
  };
  const report = verifyAlsEvidenceSpreadsheetMl(workbookXml(baseSheets()), withEntry);
  assert.equal(report.ok, false);
  const fields = reportSheet(report, 'Fields');
  assert.deepEqual({ total: fields.total, matched: fields.matched, mismatched: fields.mismatched, unverified: fields.unverified }, {
    total: 4, matched: 3, mismatched: 0, unverified: 1,
  });
  assert.equal(fields.consistencyRate, 0.75);
  assert.equal(fields.differences.length, 0);
  assert.equal(fields.unverifiedItems.length, 1);
  assert.ok(fields.unverifiedItems[0]!.startsWith('F1/SEX:'));
  assert.equal(report.unverified.length, 1);
});

test('期望校验：空期望与畸形期望拒绝（防假绿）', () => {
  const actual = readAlsEvidence(workbookXml(baseSheets()));
  const cases: AlsEvidenceExpectation[] = [];
  const emptyForms = baseExpectation();
  cases.push({ ...emptyForms, forms: [] });
  const emptyFolders = baseExpectation();
  cases.push({ ...emptyFolders, folders: [] });
  const emptyMatrices = baseExpectation();
  cases.push({ ...emptyMatrices, matrices: [] });
  const emptyVisits = baseExpectation();
  cases.push({ ...emptyVisits, matrices: [{ ...emptyVisits.matrices![0]!, visits: [] }] });
  const emptyMatrixForms = baseExpectation();
  cases.push({ ...emptyMatrixForms, matrices: [{ ...emptyMatrixForms.matrices![0]!, forms: [] }] });
  const emptyPresent = baseExpectation();
  cases.push({ ...emptyPresent, matrices: [{ ...emptyPresent.matrices![0]!, present: [] }] });
  const emptyLegacyGrid = legacyExpectation();
  cases.push({ ...emptyLegacyGrid, grid: { ...emptyLegacyGrid.grid!, visits: [] } });
  const emptyFields = baseExpectation();
  cases.push({ ...emptyFields, fields: [] });
  const emptyDictionaries = baseExpectation();
  cases.push({ ...emptyDictionaries, dictionaries: [] });
  for (const expectation of cases) {
    assertErrorCode(() => compareAlsEvidence(actual, expectation), 'ALS_EVIDENCE_EXPECTATION_EMPTY');
    assertErrorCode(() => validateAlsEvidenceExpectation(expectation), 'ALS_EVIDENCE_EXPECTATION_EMPTY');
  }

  const duplicateField = baseExpectation();
  assertErrorCode(() => validateAlsEvidenceExpectation({ ...duplicateField, fields: [...duplicateField.fields, duplicateField.fields[0]!] }), 'ALS_EVIDENCE_EXPECTATION_INVALID');
  const orphanRef = baseExpectation();
  assertErrorCode(() => validateAlsEvidenceExpectation({
    ...orphanRef,
    fields: [...orphanRef.fields, { fieldId: 'F2/NEW', draftFieldActive: true, isLog: false, restrictions: [], dictionaryName: 'NOPE' }],
  }), 'ALS_EVIDENCE_EXPECTATION_INVALID');
  const badPair = baseExpectation();
  assertErrorCode(() => validateAlsEvidenceExpectation({
    ...badPair,
    matrices: [{ ...badPair.matrices![0]!, present: ['V1/F1', 'V9/F1'] }],
  }), 'ALS_EVIDENCE_EXPECTATION_INVALID');
  const duplicateMatrixOid = baseExpectation();
  assertErrorCode(() => validateAlsEvidenceExpectation({
    ...duplicateMatrixOid,
    matrices: [...duplicateMatrixOid.matrices!, duplicateMatrixOid.matrices![0]!],
  }), 'ALS_EVIDENCE_EXPECTATION_INVALID');
  const badMatrixOid = baseExpectation();
  assertErrorCode(() => validateAlsEvidenceExpectation({
    ...badMatrixOid,
    matrices: [{ ...badMatrixOid.matrices![0]!, oid: '' }],
  }), 'ALS_EVIDENCE_EXPECTATION_INVALID');
  const bothAttribution = legacyExpectation();
  assertErrorCode(() => validateAlsEvidenceExpectation({ ...bothAttribution, matrices: baseExpectation().matrices }), 'ALS_EVIDENCE_EXPECTATION_INVALID');
  const noAttribution = baseExpectation();
  assertErrorCode(() => validateAlsEvidenceExpectation({
    draft: noAttribution.draft,
    forms: noAttribution.forms,
    folders: noAttribution.folders,
    fields: noAttribution.fields,
    dictionaries: noAttribution.dictionaries,
  } as AlsEvidenceExpectation), 'ALS_EVIDENCE_EXPECTATION_INVALID');
  const badEntryPrefix = baseExpectation();
  assertErrorCode(() => validateAlsEvidenceExpectation({
    ...badEntryPrefix,
    fields: badEntryPrefix.fields.map((field) => field.fieldId === 'F2/ONE' ? { ...field, dictionaryEntryId: 'DSHARED#A' } : field),
  }), 'ALS_EVIDENCE_EXPECTATION_INVALID');
  const badMode = baseExpectation();
  assertErrorCode(() => validateAlsEvidenceExpectation({
    ...badMode,
    draft: { ...badMode.draft, mode: 'preview' as unknown as 'draft' },
  }), 'ALS_EVIDENCE_EXPECTATION_INVALID');
  assertErrorCode(() => validateAlsEvidenceExpectation(null as unknown as AlsEvidenceExpectation), 'ALS_EVIDENCE_EXPECTATION_INVALID');
});

test('严格映射：缺列/重列/DataDictionaries 不猜列/重键/未知布尔/孤儿/越界/重表/错索引均拒绝', () => {
  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    const fields = sheetOf(sheets, 'Fields');
    fields.rows[0] = fields.rows[0]!.filter((cell) => cell !== 'IsLog');
  })), 'ALS_EVIDENCE_COLUMN_MISSING');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    const forms = sheetOf(sheets, 'Forms');
    forms.rows[0] = ['OID', 'DraftFormActive', 'OID'];
  })), 'ALS_EVIDENCE_COLUMN_DUPLICATE');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    const dictionaries = sheetOf(sheets, 'DataDictionaries');
    dictionaries.rows = [['OID'], ['DICT_SEX'], ['DICT_SHARED'], ['DICT_ONE']];
  })), 'ALS_EVIDENCE_COLUMN_MISSING');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    const fields = sheetOf(sheets, 'Fields');
    fields.rows[1]![4] = 'maybe';
  })), 'ALS_EVIDENCE_BOOLEAN_UNKNOWN');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    const fields = sheetOf(sheets, 'Fields');
    fields.rows[1]![3] = '';
  })), 'ALS_EVIDENCE_BOOLEAN_UNKNOWN');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    const fields = sheetOf(sheets, 'Fields');
    fields.rows.push(['F1', 'AGE', '9', 'Yes', 'No', 'R1', 'R1', '']);
  })), 'ALS_EVIDENCE_KEY_DUPLICATE');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    const fields = sheetOf(sheets, 'Fields');
    fields.rows[3]![0] = 'F9';
  })), 'ALS_EVIDENCE_ORPHAN');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    const entries = sheetOf(sheets, 'DataDictionaryEntries');
    entries.rows.push(['NOPE', 'Z', '1', 'Zed', 'No']);
  })), 'ALS_EVIDENCE_ORPHAN');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    const matrix = sheetOf(sheets, 'Matrix1#ALLCRF');
    matrix.rows[0]![2] = 'V9';
  })), 'ALS_EVIDENCE_ORPHAN');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    const matrix = sheetOf(sheets, 'Matrix2#UCRF');
    matrix.rows[1]![0] = 'F9';
  })), 'ALS_EVIDENCE_ORPHAN');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    const matrix = sheetOf(sheets, 'Matrix2#UCRF');
    matrix.rows[1]!.push('X', 'EXTRA');
  })), 'ALS_EVIDENCE_ORPHAN_CELL');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    const filtered = sheets.filter((sheet) => !sheet.name.startsWith('Matrix'));
    sheets.length = 0;
    sheets.push(...filtered);
  })), 'ALS_EVIDENCE_SHEET_MISSING');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    const matrix = sheetOf(sheets, 'Matrix2#UCRF');
    matrix.rows[0]![0] = 'Not Matrix';
  })), 'ALS_EVIDENCE_MATRIX_LABEL_INVALID');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    const matrix = sheetOf(sheets, 'Matrix2#UCRF');
    matrix.rows.push(['F2', 'X']);
  })), 'ALS_EVIDENCE_KEY_DUPLICATE');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    sheetOf(sheets, 'Matrix2#UCRF').name = 'Matrix2#ALLCRF';
  })), 'ALS_EVIDENCE_MATRIX_OID_DUPLICATE');

  assertErrorCode(() => readAlsEvidence(mutated((sheets) => {
    sheetOf(sheets, 'Matrix1#ALLCRF').rows[1]![1] = 'Y';
  })), 'ALS_EVIDENCE_MATRIX_MARK_INVALID');

  const withDuplicateSheet = [...baseSheets(), sheetOf(baseSheets(), 'Forms')];
  assertErrorCode(() => readAlsEvidence(workbookXml(withDuplicateSheet)), 'ALS_SHEET_DUPLICATE');

  const badIndexXml = '<?xml version="1.0" encoding="UTF-8"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">'
    + '<Worksheet ss:Name="Fields"><Table><Row><Cell ss:Index="2"><Data ss:Type="String">A</Data></Cell>'
    + '<Cell ss:Index="1"><Data ss:Type="String">B</Data></Cell></Row></Table></Worksheet></Workbook>';
  assertErrorCode(() => readAlsEvidence(Buffer.from(badIndexXml, 'utf8')), 'ALS_CELL_INDEX_INVALID');
});

test('Matrix 归属：单表旧 grid 兼容，多表无归属拒，跨表同键允许且串位双向差异', () => {
  const singleSheets = baseSheets().filter((sheet) => sheet.name !== 'Matrix2#UCRF');
  const single = verifyAlsEvidenceSpreadsheetMl(workbookXml(singleSheets), legacyExpectation());
  assert.equal(single.ok, true);
  assert.deepEqual(single.sheets.map((sheet) => sheet.sheet), [
    'CRFDraft', 'Forms', 'Folders', 'Fields', 'DataDictionaries', 'DataDictionaryEntries', 'Matrix1#ALLCRF',
  ]);
  assert.deepEqual({ total: reportSheet(single, 'Matrix1#ALLCRF').total, rate: reportSheet(single, 'Matrix1#ALLCRF').consistencyRate }, { total: 6, rate: 1 });
  assertErrorCode(() => verifyAlsEvidenceSpreadsheetMl(workbookXml(baseSheets()), legacyExpectation()), 'ALS_EVIDENCE_MATRIX_ATTRIBUTION_REQUIRED');

  const sharedSheets = baseSheets();
  sheetOf(sharedSheets, 'Matrix2#UCRF').rows.push(['F1', 'x']);
  const sharedExpect = baseExpectation();
  const sharedMatrices = sharedExpect.matrices!.map((matrix) => matrix.oid === 'UCRF'
    ? { ...matrix, forms: ['F2', 'F1'], present: ['V1/F2', 'V1/F1'] }
    : matrix);
  const shared = verifyAlsEvidenceSpreadsheetMl(workbookXml(sharedSheets), { ...sharedExpect, matrices: sharedMatrices });
  assert.equal(shared.ok, true);
  assert.equal(reportSheet(shared, 'Matrix2#UCRF').total, 5);
  assert.equal(reportSheet(shared, 'Matrix1#ALLCRF').total, 6);

  const swappedSheets = baseSheets();
  sheetOf(swappedSheets, 'Matrix2#UCRF').rows = [
    ['Matrix: UCRF', 'V1', 'V2'],
    ['F2', 'X', ''],
    ['F1', '', ''],
  ];
  const swapped = baseExpectation();
  const swappedMatrices = swapped.matrices!.map((matrix) => matrix.oid === 'ALLCRF'
    ? { ...matrix, present: ['V1/F2'] }
    : { ...matrix, visits: ['V1', 'V2'], forms: ['F1', 'F2'], present: ['V1/F1'] });
  const swappedReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(swappedSheets), { ...swapped, matrices: swappedMatrices });
  assert.equal(swappedReport.ok, false);
  const a = reportSheet(swappedReport, 'Matrix1#ALLCRF');
  const b = reportSheet(swappedReport, 'Matrix2#UCRF');
  assert.deepEqual(new Set(a.differences.map((diff) => diff.code)), new Set(['GRID_CELL_MISSING', 'GRID_CELL_UNEXPECTED']));
  assert.deepEqual(new Set(b.differences.map((diff) => diff.code)), new Set(['GRID_CELL_MISSING', 'GRID_CELL_UNEXPECTED']));
  assert.ok(a.differences.some((diff) => diff.code === 'GRID_CELL_MISSING' && diff.key === 'cell:V1/F2'));
  assert.ok(a.differences.some((diff) => diff.code === 'GRID_CELL_UNEXPECTED' && diff.key === 'cell:V1/F1'));
  assert.ok(b.differences.some((diff) => diff.code === 'GRID_CELL_MISSING' && diff.key === 'cell:V1/F1'));
  assert.ok(b.differences.some((diff) => diff.code === 'GRID_CELL_UNEXPECTED' && diff.key === 'cell:V1/F2'));
  assert.ok((a.consistencyRate ?? 1) < 1 && (b.consistencyRate ?? 1) < 1);
  assert.equal('consistencyRate' in swappedReport, false);
});

test('Matrix 归属：漏表/增表出差异，同 label 不同 OID 按 OID 隔离', () => {
  const missingExpect = baseExpectation();
  const withMissing = {
    ...missingExpect,
    matrices: [...missingExpect.matrices!, { oid: 'MISSING', sheetName: 'Matrix3#MISSING', visits: ['V1'], forms: ['F1'], present: ['V1/F1'] }],
  };
  const missingReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(baseSheets()), withMissing);
  assert.equal(missingReport.ok, false);
  const missingSheet = reportSheet(missingReport, 'Matrix3#MISSING');
  assert.deepEqual({ total: missingSheet.total, matched: missingSheet.matched, missing: missingSheet.missing, rate: missingSheet.consistencyRate }, {
    total: 4, matched: 0, missing: 4, rate: 0,
  });
  assert.deepEqual(new Set(missingSheet.differences.map((diff) => diff.code)), new Set([
    'MATRIX_SHEET_MISSING', 'GRID_VISIT_MISSING', 'GRID_FORM_MISSING', 'GRID_CELL_MISSING',
  ]));

  const extraExpect = baseExpectation();
  const onlyOne = { ...extraExpect, matrices: [extraExpect.matrices![0]!] };
  const extraReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(baseSheets()), onlyOne);
  assert.equal(extraReport.ok, false);
  const extraSheet = reportSheet(extraReport, 'Matrix2#UCRF');
  assert.deepEqual({ total: extraSheet.total, matched: extraSheet.matched, extra: extraSheet.extra, rate: extraSheet.consistencyRate }, {
    total: 4, matched: 0, extra: 4, rate: 0,
  });
  assert.deepEqual(new Set(extraSheet.differences.map((diff) => diff.code)), new Set([
    'MATRIX_SHEET_UNEXPECTED', 'GRID_VISIT_UNEXPECTED', 'GRID_FORM_UNEXPECTED', 'GRID_CELL_UNEXPECTED',
  ]));

  const sameLabelSheets = baseSheets();
  sheetOf(sameLabelSheets, 'Matrix2#UCRF').rows[0] = ['Matrix: ALL CRF', 'V1'];
  const actual = readAlsEvidence(workbookXml(sameLabelSheets));
  assert.deepEqual(actual.matrices.map((matrix) => [matrix.oid, matrix.label]), [['ALLCRF', 'ALL CRF'], ['UCRF', 'ALL CRF']]);
  const sameLabelExpect = baseExpectation();
  const sameLabelMatrices = sameLabelExpect.matrices!.map((matrix) => matrix.oid === 'UCRF'
    ? { ...matrix, forms: ['F1'], present: ['V1/F1'] }
    : matrix);
  const sameLabelReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(sameLabelSheets), { ...sameLabelExpect, matrices: sameLabelMatrices });
  assert.equal(sameLabelReport.ok, false);
  assert.equal(reportSheet(sameLabelReport, 'Matrix1#ALLCRF').matched, 6);
  assert.equal(reportSheet(sameLabelReport, 'Matrix1#ALLCRF').differences.length, 0);
  const changed = reportSheet(sameLabelReport, 'Matrix2#UCRF');
  assert.deepEqual(new Set(changed.differences.map((diff) => diff.code)), new Set(['GRID_FORM_MISSING', 'GRID_FORM_UNEXPECTED', 'GRID_CELL_MISSING', 'GRID_CELL_UNEXPECTED']));
});

test('字典条目结构化键：A/B+C 与 A+B/C 同时存在分母为 2 不塌缩，删任一/额外/错位/重复均检出', () => {
  const collisionSheets = (): SyntheticSheet[] => {
    const sheets = baseSheets();
    sheetOf(sheets, 'DataDictionaries').rows.push(['A/B', 'DICT_AB'], ['A', 'DICT_A']);
    sheetOf(sheets, 'DataDictionaryEntries').rows.push(
      ['A/B', 'C', '1', 'AB C', 'No'],
      ['A', 'B/C', '2', 'A BC', 'Yes'],
    );
    return sheets;
  };
  const collisionExpectation = (): AlsEvidenceExpectation => {
    const base = baseExpectation();
    return {
      ...base,
      dictionaries: [
        ...base.dictionaries,
        { name: 'A/B', oid: 'DICT_AB', entries: [{ codedData: 'C', ordinal: 1, userDataString: 'AB C', specify: false }] },
        { name: 'A', oid: 'DICT_A', entries: [{ codedData: 'B/C', ordinal: 2, userDataString: 'A BC', specify: true }] },
      ],
    };
  };

  // 仅含撞键两条的独立合成：分母必须为 2。
  const pairSheets = baseSheets();
  const pairFields = sheetOf(pairSheets, 'Fields');
  pairFields.rows = [pairFields.rows[0]!, pairFields.rows[1]!];
  const pairDictionaries = sheetOf(pairSheets, 'DataDictionaries');
  pairDictionaries.rows = [pairDictionaries.rows[0]!, ['A/B', 'DICT_AB'], ['A', 'DICT_A']];
  const pairEntries = sheetOf(pairSheets, 'DataDictionaryEntries');
  pairEntries.rows = [
    pairEntries.rows[0]!,
    ['A/B', 'C', '1', 'AB C', 'No'],
    ['A', 'B/C', '2', 'A BC', 'Yes'],
  ];
  const pairBase = baseExpectation();
  const pairExpectation: AlsEvidenceExpectation = {
    ...pairBase,
    fields: [pairBase.fields[0]!],
    dictionaries: [
      { name: 'A/B', oid: 'DICT_AB', entries: [{ codedData: 'C', ordinal: 1, userDataString: 'AB C', specify: false }] },
      { name: 'A', oid: 'DICT_A', entries: [{ codedData: 'B/C', ordinal: 2, userDataString: 'A BC', specify: true }] },
    ],
  };
  const pairReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(pairSheets), pairExpectation);
  assert.equal(pairReport.ok, true);
  const pairEntriesReport = reportSheet(pairReport, 'DataDictionaryEntries');
  assert.deepEqual({ total: pairEntriesReport.total, matched: pairEntriesReport.matched }, { total: 2, matched: 2 });

  const positive = verifyAlsEvidenceSpreadsheetMl(workbookXml(collisionSheets()), collisionExpectation());
  assert.equal(positive.ok, true);
  const positiveEntries = reportSheet(positive, 'DataDictionaryEntries');
  // 基础 5 条 + 撞键 2 条，分母为 7 且全匹配（A/B+C 与 A+B/C 各占 1 条，不再合并成 1 条）。
  assert.deepEqual({ total: positiveEntries.total, matched: positiveEntries.matched }, { total: 7, matched: 7 });
  assert.equal(positiveEntries.differences.length, 0);

  const missingFirst = collisionSheets();
  sheetOf(missingFirst, 'DataDictionaryEntries').rows.splice(6, 1);
  const missingFirstReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(missingFirst), collisionExpectation());
  assert.equal(missingFirstReport.ok, false);
  const firstEntries = reportSheet(missingFirstReport, 'DataDictionaryEntries');
  assert.deepEqual({ total: firstEntries.total, matched: firstEntries.matched, missing: firstEntries.missing }, { total: 7, matched: 6, missing: 1 });
  assert.ok(firstEntries.differences.some((diff) => diff.code === 'ENTRY_MISSING' && diff.key === '["A/B","C"]'));

  const missingSecond = collisionSheets();
  sheetOf(missingSecond, 'DataDictionaryEntries').rows.splice(7, 1);
  const missingSecondReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(missingSecond), collisionExpectation());
  assert.equal(missingSecondReport.ok, false);
  const secondEntries = reportSheet(missingSecondReport, 'DataDictionaryEntries');
  assert.deepEqual({ total: secondEntries.total, matched: secondEntries.matched, missing: secondEntries.missing }, { total: 7, matched: 6, missing: 1 });
  assert.ok(secondEntries.differences.some((diff) => diff.code === 'ENTRY_MISSING' && diff.key === '["A","B/C"]'));

  const extra = collisionSheets();
  sheetOf(extra, 'DataDictionaryEntries').rows.push(['A/B', 'D', '3', 'AB D', 'No']);
  const extraReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(extra), collisionExpectation());
  assert.equal(extraReport.ok, false);
  const extraEntries = reportSheet(extraReport, 'DataDictionaryEntries');
  assert.deepEqual({ total: extraEntries.total, matched: extraEntries.matched, extra: extraEntries.extra }, { total: 8, matched: 7, extra: 1 });
  assert.ok(extraEntries.differences.some((diff) => diff.code === 'ENTRY_UNEXPECTED' && diff.key === '["A/B","D"]'));

  const shifted = collisionSheets();
  sheetOf(shifted, 'DataDictionaryEntries').rows[7]![2] = '9';
  const shiftedReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(shifted), collisionExpectation());
  assert.equal(shiftedReport.ok, false);
  const shiftedEntries = reportSheet(shiftedReport, 'DataDictionaryEntries');
  assert.deepEqual({ total: shiftedEntries.total, matched: shiftedEntries.matched, mismatched: shiftedEntries.mismatched }, { total: 7, matched: 6, mismatched: 1 });
  assert.ok(shiftedEntries.differences.some((diff) => diff.code === 'ENTRY_ORDINAL_MISMATCH' && diff.key === '["A","B/C"]'));

  const duplicate = collisionSheets();
  sheetOf(duplicate, 'DataDictionaryEntries').rows.push(['A/B', 'C', '1', 'AB C', 'No']);
  assertErrorCode(() => readAlsEvidence(workbookXml(duplicate)), 'ALS_EVIDENCE_KEY_DUPLICATE');

  const legacyKey = baseSheets();
  sheetOf(legacyKey, 'DataDictionaryEntries').rows[1]![2] = '9';
  const legacyReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(legacyKey), baseExpectation());
  const legacyEntries = reportSheet(legacyReport, 'DataDictionaryEntries');
  // 普通键（无 `/`）保持 `字典名/条目编码` 显示键兼容。
  assert.ok(legacyEntries.differences.some((diff) => diff.code === 'ENTRY_ORDINAL_MISMATCH' && diff.key === 'DSEX/M'));
});

test('Matrix 报告：matrixOid 明示（含缺表/增表/旧单表），原 sheetName 不变，同 label 异 OID 可辨', () => {
  const report = verifyAlsEvidenceSpreadsheetMl(workbookXml(baseSheets()), baseExpectation());
  assert.equal(report.ok, true);
  assert.equal(reportSheet(report, 'Matrix1#ALLCRF').matrixOid, 'ALLCRF');
  assert.equal(reportSheet(report, 'Matrix2#UCRF').matrixOid, 'UCRF');
  assert.equal('matrixOid' in reportSheet(report, 'CRFDraft'), false);

  const base = baseExpectation();
  const missingExpectation: AlsEvidenceExpectation = {
    ...base,
    matrices: [...base.matrices!, { oid: 'MISSING', sheetName: 'Matrix3#MISSING', visits: ['V1'], forms: ['F1'], present: ['V1/F1'] }],
  };
  const missingReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(baseSheets()), missingExpectation);
  const missingSheet = reportSheet(missingReport, 'Matrix3#MISSING');
  assert.equal(missingSheet.sheet, 'Matrix3#MISSING');
  assert.equal(missingSheet.matrixOid, 'MISSING');

  const onlyOne: AlsEvidenceExpectation = { ...baseExpectation(), matrices: [baseExpectation().matrices![0]!] };
  const extraReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(baseSheets()), onlyOne);
  const extraSheet = reportSheet(extraReport, 'Matrix2#UCRF');
  assert.equal(extraSheet.sheet, 'Matrix2#UCRF');
  assert.equal(extraSheet.matrixOid, 'UCRF');

  const sameLabelSheets = baseSheets();
  sheetOf(sameLabelSheets, 'Matrix2#UCRF').rows[0] = ['Matrix: ALL CRF', 'V1'];
  const sameLabelReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(sameLabelSheets), baseExpectation());
  assert.equal(sameLabelReport.ok, true);
  assert.equal(reportSheet(sameLabelReport, 'Matrix1#ALLCRF').sheet, 'Matrix1#ALLCRF');
  assert.equal(reportSheet(sameLabelReport, 'Matrix1#ALLCRF').matrixOid, 'ALLCRF');
  assert.equal(reportSheet(sameLabelReport, 'Matrix2#UCRF').sheet, 'Matrix2#UCRF');
  assert.equal(reportSheet(sameLabelReport, 'Matrix2#UCRF').matrixOid, 'UCRF');

  const singleSheets = baseSheets().filter((sheet) => sheet.name !== 'Matrix2#UCRF');
  const legacyReport = verifyAlsEvidenceSpreadsheetMl(workbookXml(singleSheets), legacyExpectation());
  assert.equal(legacyReport.ok, true);
  assert.equal(reportSheet(legacyReport, 'Matrix1#ALLCRF').sheet, 'Matrix1#ALLCRF');
  assert.equal(reportSheet(legacyReport, 'Matrix1#ALLCRF').matrixOid, 'ALLCRF');
});
