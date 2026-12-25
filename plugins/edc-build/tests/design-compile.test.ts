/** 库设计草稿编译合同：设计 JSON 校验与 SpreadsheetML 产出、任意格式 ALS 规范化往返。
 *  xlsx 夹具用 fflate 现场构造（最小 OOXML）；SpreadsheetML 夹具直接拼最小 XML。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { strToU8, zipSync } from 'fflate';
import { designToSpreadsheetML, normalizeAlsWorkbook, type DesignInput } from '../src/kernel/design-compile/index.ts';
import { readAlsWorkbook } from '../src/model/als-workbook.ts';
import { parseSpreadsheetML } from '../src/edc/rave/xls.ts';

function baseDesign(): DesignInput {
  return {
    project: 'DEMO',
    edcFamily: 'rave',
    draftVersion: '0.1',
    date: '2026-12-16',
    folders: [
      { oid: 'SUBJ', name: 'Subject', ordinal: 1, eventType: null },
      { oid: 'SCR', name: 'Screening', ordinal: 2, eventType: null },
      { oid: 'C1D1', name: 'Cycle 1 Day 1', ordinal: 3, eventType: null },
    ],
    forms: [
      { oid: 'VS', name: 'Vital Signs', folderOids: ['SUBJ', 'C1D1'], active: true, isLog: false, ordinal: 1 },
      { oid: 'AE', name: 'Adverse Event', folderOids: ['SCR'], active: false, isLog: true, ordinal: 2 },
    ],
    fields: [
      {
        formOid: 'VS', oid: 'VSORRES', ordinal: 1, label: 'Result', dataFormat: '$4', controlType: 'Text',
        required: true, active: true, dictionary: 'VS', unitDictionary: null, variable: 'VSORRES', sasLabel: 'Result Label',
      },
      {
        formOid: 'AE', oid: 'AETERM', ordinal: 2, label: 'Term', dataFormat: '$200', controlType: 'Text',
        required: false, active: false, dictionary: null, unitDictionary: null, variable: 'AETERM', sasLabel: 'Term Label',
      },
    ],
    dictionaries: [
      { oid: 'VS', name: 'VS', entries: [{ codedValue: '1', userValue: 'Yes' }, { codedValue: '2', userValue: 'No' }] },
    ],
  };
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function cellXml(value: string): string {
  return value === '' ? '<Cell/>' : `<Cell><Data ss:Type="String">${escapeXml(value)}</Data></Cell>`;
}

function makeSpreadsheetMl(sheets: Array<{ name: string; rows: string[][] }>): Uint8Array {
  const worksheets = sheets
    .map((sheet) => `<Worksheet ss:Name="${escapeXml(sheet.name)}"><Table>${sheet.rows.map((row) => `<Row>${row.map(cellXml).join('')}</Row>`).join('')}</Table></Worksheet>`)
    .join('');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">${worksheets}</Workbook>`;
  return strToU8(xml);
}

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
  const archive: Record<string, Uint8Array> = {};
  sheets.forEach((sheet, sheetIndex) => {
    const rows = sheet.rows
      .map((row, rowIndex) => {
        const cells = row
          .map((value, columnIndex) => `<c r="${columnName(columnIndex)}${rowIndex + 1}" t="inlineStr"><is><t>${escapeXml(value)}</t></is></c>`)
          .join('');
        return `<row r="${rowIndex + 1}">${cells}</row>`;
      })
      .join('');
    archive[`xl/worksheets/sheet${sheetIndex + 1}.xml`] = strToU8(
      `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`,
    );
  });
  const workbookXml = `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets
    .map((sheet, index) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
    .join('')}</sheets></workbook>`;
  const relsXml = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
    .map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`)
    .join('')}</Relationships>`;
  archive['xl/workbook.xml'] = strToU8(workbookXml);
  archive['xl/_rels/workbook.xml.rels'] = strToU8(relsXml);
  return zipSync(archive);
}

function spreadsheetMlFixture(): Uint8Array {
  return makeSpreadsheetMl([
    { name: 'Folders', rows: [['OID', 'Ordinal', 'FolderName'], ['SCR', '1', 'Screening'], ['C1D1', '2', 'Cycle 1 Day 1']] },
    { name: 'Forms', rows: [['OID', 'Ordinal', 'DraftFormName', 'DraftFormActive', 'LogDirection'], ['AE', '1', 'Adverse Event', 'TRUE', ''], ['DM', '2', 'Demography', 'FALSE', 'Landscape']] },
    {
      name: 'Fields',
      rows: [
        ['FormOID', 'FieldOID', 'Ordinal', 'DraftFieldName', 'DraftFieldActive', 'VariableOID', 'DataFormat', 'DataDictionaryName', 'UnitDictionaryName', 'ControlType', 'PreText', 'SASLabel', 'IsRequired'],
        ['AE', 'AETERM', '1', 'Term', 'TRUE', 'AETERM', '$200', 'AEDICT', '', 'Text', 'Term', 'Term Label', 'TRUE'],
        ['DM', 'DMSEX', '2', 'Sex', 'FALSE', 'DMSEX', '1', '', '', 'Text', 'Sex', 'Sex Label', 'FALSE'],
      ],
    },
    { name: 'DataDictionaries', rows: [['DataDictionaryName', 'OID'], ['AEDICT', 'AEDICT']] },
    { name: 'DataDictionaryEntries', rows: [['DataDictionaryName', 'CodedData', 'Ordinal', 'UserDataString', 'Specify'], ['AEDICT', '1', '1', 'Mild', 'FALSE'], ['AEDICT', '2', '2', 'Severe', 'FALSE']] },
    { name: 'Matrix1#ALLCRF', rows: [['Matrix: ALL_CRF', 'SCR', 'C1D1'], ['AE', 'X', ''], ['DM', '', 'X']] },
  ]);
}

function bWorkbookFixture(): Uint8Array {
  return makeXlsx([
    { name: 'Forms', rows: [['OID', 'IsSubjectPage', 'Name', 'FormRepeat'], ['AE', 'N', 'Adverse Event', 'Y'], ['DM', 'N', 'Demography', 'N']] },
    { name: 'Events', rows: [['OID', 'SortNumber', 'Name', 'EventRepeat', 'EventType'], ['SCR', '1', 'Screening', 'N', 'Scheduled'], ['C1D1', '2', 'Cycle 1 Day 1', 'N', 'Scheduled']] },
    { name: 'EventForm', rows: [['EventOID', 'SortNumber', 'FormOID', 'Active', 'FormName'], ['SCR', '1', 'AE', 'Y', 'Adverse Event'], ['C1D1', '2', 'AE', 'Y', 'Adverse Event'], ['C1D1', '2', 'DM', 'N', 'Demography']] },
    { name: 'GroupItems', rows: [['FormOID', 'GroupOID', 'ItemOID'], ['AE', 'AE', 'AETERM']] },
    { name: 'CodeList', rows: [['OID', 'Name'], ['AEDICT', 'AE Dictionary']] },
    { name: 'CodeListItems', rows: [['CodeListOID', 'DisplayValue', 'CodedValue'], ['AEDICT', 'Mild', '1'], ['AEDICT', 'Severe', '2']] },
    {
      name: 'DataStructure',
      rows: [
        ['FormOID', 'FormName', 'SASDatasetName', 'ItemGroupRepeat', 'ItemGroupActive', 'SASFieldName', 'ItemName', 'DisplayMode', 'DataFormat', 'CodeListOID', 'AnnotationCodeListOID', 'UnitGroupOID', 'QuestionTxt', 'DefaultValue', 'Active', 'Required'],
        ['AE', 'Adverse Event', 'AE', 'Y', 'Y', 'AETERM', 'Term', 'TextField', '$200', 'AEDICT', '', '', '', '', 'Y', 'Y'],
        ['DM', 'Demography', 'DM', 'Y', 'Y', 'DMSEX', 'Sex', 'TextField', '1', '', '', '', '', '', 'N', 'N'],
      ],
    },
  ]);
}

test('minimal valid design emits parseable SpreadsheetML with matching counts', async () => {
  const result = await designToSpreadsheetML(baseDesign());
  assert.match(result.draftName, /^DEV_DEMO_V0\.1_16Dec2026$/);
  assert.match(result.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(result.specSummary, { forms: 2, fields: 2, folders: 3, dictionaries: 1 });
  const grid = parseSpreadsheetML(Buffer.from(result.alsBase64, 'base64'));
  for (const name of ['Folders', 'Forms', 'Fields', 'DataDictionaries', 'DataDictionaryEntries', 'Matrix1#ALLCRF']) {
    assert.ok(Array.isArray(grid[name]), `missing sheet ${name}`);
  }
  assert.equal(grid['Forms'].length - 1, 2);
  assert.equal(grid['Fields'].length - 1, 2);
  assert.equal(grid['DataDictionaries'].length - 1, 1);
  assert.deepEqual(grid['Matrix1#ALLCRF'][0], ['Matrix: All_CRF', 'SUBJ', 'SCR', 'C1D1']);
  const parsed = await readAlsWorkbook(Buffer.from(result.alsBase64, 'base64'));
  assert.equal(parsed.forms.length, 2);
  assert.equal(parsed.fields.length, 2);
  assert.equal(parsed.dictionaries.length, 1);
});

test('duplicate OID is rejected with DESIGN_OID_DUPLICATE', async () => {
  const duplicateForm = baseDesign();
  duplicateForm.forms[1].oid = 'VS';
  await assert.rejects(designToSpreadsheetML(duplicateForm), /DESIGN_OID_DUPLICATE/);
  const duplicateFolder = baseDesign();
  duplicateFolder.folders[1].oid = 'SUBJ';
  await assert.rejects(designToSpreadsheetML(duplicateFolder), /DESIGN_OID_DUPLICATE/);
  const duplicateField = baseDesign();
  duplicateField.fields.push({ ...duplicateField.fields[0] });
  await assert.rejects(designToSpreadsheetML(duplicateField), /DESIGN_OID_DUPLICATE/);
});

test('field referencing undefined form is rejected', async () => {
  const design = baseDesign();
  design.fields[0].formOid = 'ZZ';
  await assert.rejects(designToSpreadsheetML(design), /DESIGN_FORM_REF_MISSING/);
});

test('OID longer than 8 characters is rejected', async () => {
  const design = baseDesign();
  design.folders[0].oid = 'ABCDEFGHI';
  await assert.rejects(designToSpreadsheetML(design), /DESIGN_OID_TOO_LONG/);
  const fieldDesign = baseDesign();
  fieldDesign.fields[0].oid = 'VERYLONGOID';
  await assert.rejects(designToSpreadsheetML(fieldDesign), /DESIGN_OID_TOO_LONG/);
});

test('field referencing undefined dictionary is rejected', async () => {
  const design = baseDesign();
  design.fields[0].dictionary = 'MISSING';
  await assert.rejects(designToSpreadsheetML(design), /DESIGN_DICTIONARY_REF_MISSING/);
  const unitDesign = baseDesign();
  unitDesign.fields[0].unitDictionary = 'MISSING';
  await assert.rejects(designToSpreadsheetML(unitDesign), /DESIGN_DICTIONARY_REF_MISSING/);
});

test('dataFormat outside the whitelist is rejected', async () => {
  const design = baseDesign();
  design.fields[0].dataFormat = 'bogus-format';
  await assert.rejects(designToSpreadsheetML(design), /DESIGN_DATA_FORMAT_INVALID/);
  const emptyFormat = baseDesign();
  emptyFormat.fields[0].dataFormat = '';
  await assert.rejects(designToSpreadsheetML(emptyFormat), /DESIGN_DATA_FORMAT_INVALID/);
});

test('strict accepts numeric-suffixed form OID like LB10', async () => {
  const design = baseDesign();
  design.forms.push({ oid: 'LB10', name: 'Lab 10', folderOids: ['SCR'], active: true, isLog: false, ordinal: 3 });
  design.fields.push({
    formOid: 'LB10', oid: 'LBORRES', ordinal: 1, label: 'Result', dataFormat: '$10', controlType: 'Text',
    required: null, active: true, dictionary: null, unitDictionary: null, variable: 'LBORRES', sasLabel: null,
  });
  const result = await designToSpreadsheetML(design);
  assert.deepEqual(result.specSummary, { forms: 3, fields: 3, folders: 3, dictionaries: 1 });
  const parsed = await readAlsWorkbook(Buffer.from(result.alsBase64, 'base64'));
  assert.ok(parsed.forms.some((form) => form.oid === 'LB10'));
  assert.equal(parsed.fields.length, 3);
});

test('strict rejects OID naming violations', async () => {
  const cases: Array<[string, (design: DesignInput) => void, RegExp]> = [
    ['folder lowercase', (design) => { design.folders[0].oid = 'subj'; }, /DESIGN_OID_INVALID/],
    ['field lowercase', (design) => { design.fields[0].oid = 'vsorres'; }, /DESIGN_OID_INVALID/],
    ['dictionary lowercase', (design) => { design.dictionaries[0].oid = 'vs'; }, /DESIGN_OID_INVALID/],
    ['form starts with digit', (design) => { design.forms[0].oid = '1VS'; }, /DESIGN_OID_INVALID/],
    ['form with underscore', (design) => { design.forms[0].oid = 'V_S'; }, /DESIGN_OID_INVALID/],
    ['form lowercase', (design) => { design.forms[0].oid = 'vs'; }, /DESIGN_OID_INVALID/],
    ['form over 8 chars', (design) => { design.forms[0].oid = 'ABCDEFGHI'; }, /DESIGN_OID_TOO_LONG/],
  ];
  for (const [label, mutate, expected] of cases) {
    const design = baseDesign();
    mutate(design);
    await assert.rejects(designToSpreadsheetML(design), expected, label);
  }
});

test('strict rejects undefined folder refs and duplicate dictionary codedValue', async () => {
  const badFolderRef = baseDesign();
  badFolderRef.forms[0].folderOids = ['NOPE'];
  await assert.rejects(designToSpreadsheetML(badFolderRef), /DESIGN_FOLDER_REF_MISSING/);
  const duplicateCoded = baseDesign();
  duplicateCoded.dictionaries[0].entries.push({ codedValue: '1', userValue: 'Again' });
  await assert.rejects(designToSpreadsheetML(duplicateCoded), /DESIGN_DICTIONARY_ENTRY_INVALID/);
});

test('supported real-export data formats are accepted', async () => {
  const design = baseDesign();
  const formats = ['$4', '12.5', 'dd MMM yyyy', '{yyyy}-{MM}-{dd}', 'HH:nn', 'date', 'datetime', 'integer', 'float'];
  design.forms.push({ oid: 'LB', name: 'Lab', folderOids: ['SCR'], active: true, isLog: false, ordinal: 3 });
  formats.forEach((format, index) => {
    design.fields.push({
      formOid: 'LB', oid: `F${index}`, ordinal: index + 1, label: `Field ${index}`, dataFormat: format, controlType: 'Text',
      required: null, active: true, dictionary: null, unitDictionary: null, variable: `F${index}`, sasLabel: null,
    });
  });
  const result = await designToSpreadsheetML(design);
  assert.equal(result.specSummary.fields, 2 + formats.length);
});

test('normalizing a B-class xlsx fixture keeps form, field and dictionary counts', async () => {
  const source = await readAlsWorkbook(bWorkbookFixture());
  const result = await normalizeAlsWorkbook(bWorkbookFixture());
  assert.equal(result.specSummary.forms, source.forms.length);
  assert.equal(result.specSummary.fields, source.fields.length);
  assert.equal(result.specSummary.dictionaries, source.dictionaries.length);
  const parsed = await readAlsWorkbook(Buffer.from(result.alsBase64, 'base64'));
  assert.equal(parsed.forms.length, source.forms.length);
  assert.equal(parsed.fields.length, source.fields.length);
  assert.equal(parsed.dictionaries.length, source.dictionaries.length);
  assert.ok(result.warnings.some((warning) => warning.includes('eventType')));
});

test('normalizing a SpreadsheetML fixture round-trips counts through parseSpreadsheetML', async () => {
  const source = await readAlsWorkbook(spreadsheetMlFixture());
  const result = await normalizeAlsWorkbook(spreadsheetMlFixture());
  assert.equal(result.specSummary.forms, source.forms.length);
  assert.equal(result.specSummary.fields, source.fields.length);
  assert.equal(result.specSummary.dictionaries, source.dictionaries.length);
  const grid = parseSpreadsheetML(Buffer.from(result.alsBase64, 'base64'));
  assert.equal(grid['Forms'].length - 1, source.forms.length);
  assert.equal(grid['Fields'].length - 1, source.fields.length);
  assert.equal(grid['DataDictionaries'].length - 1, source.dictionaries.length);
  const parsed = await readAlsWorkbook(Buffer.from(result.alsBase64, 'base64'));
  assert.equal(parsed.forms.length, source.forms.length);
  assert.equal(parsed.fields.length, source.fields.length);
  assert.equal(parsed.dictionaries.length, source.dictionaries.length);
});

test('empty label only adds a warning and does not reject the design', async () => {
  const design = baseDesign();
  design.fields[0].label = null;
  const result = await designToSpreadsheetML(design);
  assert.equal(result.specSummary.forms, 2);
  assert.equal(result.specSummary.fields, 2);
  assert.ok(result.warnings.some((warning) => warning.includes('VS.VSORRES') && warning.includes('label 为空')));
  const parsed = await readAlsWorkbook(Buffer.from(result.alsBase64, 'base64'));
  assert.equal(parsed.fields.length, 2);
  assert.equal(parsed.fields.find((field) => field.oid === 'VSORRES')?.label, null);
});

function lenientSpreadsheetMlFixture(): Uint8Array {
  return makeSpreadsheetMl([
    { name: 'Folders', rows: [['OID', 'Ordinal', 'FolderName'], ['SUBJ', '1', 'Subject']] },
    { name: 'Forms', rows: [['OID', 'Ordinal', 'DraftFormName', 'DraftFormActive', 'LogDirection'], ['ae', '1', 'Lower Form', 'TRUE', ''], ['LB10', '2', 'Numeric Form', 'FALSE', 'Landscape']] },
    {
      name: 'Fields',
      rows: [
        ['FormOID', 'FieldOID', 'Ordinal', 'DraftFieldName', 'DraftFieldActive', 'VariableOID', 'DataFormat', 'DataDictionaryName', 'UnitDictionaryName', 'ControlType', 'PreText', 'SASLabel', 'IsRequired'],
        ['ae', 'LONGFIELDNAME', '1', 'Long', 'TRUE', 'LONG', '$4', 'MISSINGDICT', '', 'Text', 'Long', 'Long Label', 'TRUE'],
        ['LB10', 'MixedCase', '2', 'Mixed', 'FALSE', 'MIXED', '', '', '', 'Text', 'Mixed', 'Mixed Label', 'FALSE'],
      ],
    },
    { name: 'DataDictionaries', rows: [['DataDictionaryName', 'OID'], ['baddictname', 'baddictname']] },
    { name: 'DataDictionaryEntries', rows: [['DataDictionaryName', 'CodedData', 'Ordinal', 'UserDataString', 'Specify'], ['baddictname', '1', '1', 'Yes', 'FALSE']] },
    { name: 'Matrix1#ALLCRF', rows: [['Matrix: ALL_CRF', 'SUBJ'], ['ae', 'X'], ['LB10', '']] },
  ]);
}

test('lenient normalization keeps invalid OIDs, empty dataFormat and undefined dictionary refs with warnings', async () => {
  const source = await readAlsWorkbook(lenientSpreadsheetMlFixture());
  const result = await normalizeAlsWorkbook(lenientSpreadsheetMlFixture());
  assert.deepEqual(result.specSummary, { forms: 2, fields: 2, folders: 1, dictionaries: 1 });
  assert.equal(result.specSummary.forms, source.forms.length);
  assert.equal(result.specSummary.fields, source.fields.length);
  assert.equal(result.specSummary.folders, source.folders.length);
  assert.equal(result.specSummary.dictionaries, source.dictionaries.length);
  const text = result.warnings.join('\n');
  assert.match(text, /form OID 命名不合规/);
  assert.match(text, /field OID 命名不合规/);
  assert.match(text, /dictionary OID 命名不合规/);
  assert.match(text, /field dataFormat 为空或不在白名单/);
  assert.match(text, /field dictionary 引用未定义码表/);
  const parsed = await readAlsWorkbook(Buffer.from(result.alsBase64, 'base64'));
  assert.equal(parsed.forms.length, source.forms.length);
  assert.equal(parsed.fields.length, source.fields.length);
  assert.equal(parsed.folders.length, source.folders.length);
  assert.equal(parsed.dictionaries.length, source.dictionaries.length);
  assert.ok(parsed.forms.some((form) => form.oid === 'ae'));
  assert.equal(parsed.fields.find((field) => field.oid === 'LONGFIELDNAME')?.dictionary, 'MISSINGDICT');
  assert.equal(parsed.fields.find((field) => field.oid === 'MixedCase')?.dataFormat, null);
});

test('draft version and date defaults produce DEV draft name', async () => {
  const design = baseDesign();
  delete design.draftVersion;
  delete design.date;
  const result = await designToSpreadsheetML(design);
  assert.match(result.draftName, /^DEV_DEMO_V0\.1_\d{1,2}[A-Z][a-z]{2}\d{4}$/);
  const custom = baseDesign();
  custom.draftVersion = '2.0';
  custom.date = '2027-01-05';
  const customResult = await designToSpreadsheetML(custom);
  // P-28：DDMonYYYY 的 DD 保留两位（规范示例 15Dec2026、benchmark 按 \d{2} 判定）。
  assert.equal(customResult.draftName, 'DEV_DEMO_V2.0_05Jan2027');
});
