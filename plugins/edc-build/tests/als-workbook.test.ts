/** ALS 工作簿统一读取器合同：A 类 SpreadsheetML、B/C 类 xlsx 最小夹具、内容嗅探与失败码。
 *  xlsx 夹具用 fflate 现场构造（最小 OOXML）；SpreadsheetML 夹具直接拼最小 XML。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { strToU8, zipSync } from 'fflate';
import { readAlsWorkbook } from '../src/model/als-workbook.ts';

const escapeXml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const cellXml = (value: string): string =>
  value === '' ? '<Cell/>' : `<Cell><Data ss:Type="String">${escapeXml(value)}</Data></Cell>`;

const rowXml = (row: string[]): string => `<Row>${row.map(cellXml).join('')}</Row>`;

function makeSpreadsheetMl(sheets: Array<{ name: string; rows: string[][] }>): string {
  const worksheets = sheets
    .map((sheet) => `<Worksheet ss:Name="${escapeXml(sheet.name)}"><Table>${sheet.rows.map(rowXml).join('')}</Table></Worksheet>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">${worksheets}</Workbook>`;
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
  const sheetXml = sheets.map((sheet, sheetIndex) => {
    const rows = sheet.rows
      .map((row, rowIndex) => {
        const cells = row
          .map((value, columnIndex) =>
            `<c r="${columnName(columnIndex)}${rowIndex + 1}" t="inlineStr"><is><t>${escapeXml(value)}</t></is></c>`)
          .join('');
        return `<row r="${rowIndex + 1}">${cells}</row>`;
      })
      .join('');
    return {
      path: `xl/worksheets/sheet${sheetIndex + 1}.xml`,
      xml: `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`,
    };
  });
  const workbookXml = `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets
    .map((sheet, index) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
    .join('')}</sheets></workbook>`;
  const relsXml = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
    .map((_, index) =>
      `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`)
    .join('')}</Relationships>`;
  const archive: Record<string, Uint8Array> = {
    'xl/workbook.xml': strToU8(workbookXml),
    'xl/_rels/workbook.xml.rels': strToU8(relsXml),
  };
  for (const sheet of sheetXml) archive[sheet.path] = strToU8(sheet.xml);
  return zipSync(archive);
}

const STRUCTURE_HEADER = [
  'FormOID', 'FormName', 'SASDatasetName', 'ItemGroupRepeat', 'ItemGroupActive', 'SASFieldName', 'ItemName',
  'DisplayMode', 'DataFormat', 'CodeListOID', 'AnnotationCodeListOID', 'UnitGroupOID', 'QuestionTxt', 'DefaultValue',
  'Active', 'Required',
];

function spreadsheetMlSheets(): Array<{ name: string; rows: string[][] }> {
  return [
    { name: 'Folders', rows: [['OID', 'Ordinal', 'FolderName'], ['SUBJ', '1', 'Subject'], ['SCR', '2', 'Screening'], ['C1D1', '3', 'Cycle 1 Day 1']] },
    { name: 'Forms', rows: [['OID', 'Ordinal', 'DraftFormName', 'DraftFormActive', 'LogDirection'], ['F1', '1', 'Visit Form', 'TRUE', ''], ['F2', '2', 'AE Log', 'FALSE', 'Landscape']] },
    {
      name: 'Fields',
      rows: [
        ['FormOID', 'FieldOID', 'Ordinal', 'DraftFieldName', 'DraftFieldActive', 'VariableOID', 'DataFormat', 'DataDictionaryName', 'UnitDictionaryName', 'FixedUnit', 'ControlType', 'PreText', 'SASLabel', 'IsRequired'],
        ['F1', 'VSORRES', '1', 'Result', 'TRUE', 'VSORRES', '$4', 'VS', '', 'mg', 'Text', 'Result', 'Result Label', 'TRUE'],
        ['F2', 'AETERM', '2', 'Term', 'FALSE', 'AETERM', '$200', '', '', '', 'Text', 'Term', 'Term Label', 'FALSE'],
      ],
    },
    { name: 'DataDictionaries', rows: [['DataDictionaryName', 'OID'], ['VS', 'VS_OID']] },
    {
      name: 'DataDictionaryEntries',
      rows: [['DataDictionaryName', 'CodedData', 'Ordinal', 'UserDataString', 'Specify'], ['VS', '1', '1', 'Yes', 'FALSE'], ['VS', '2', '2', 'No', 'FALSE']],
    },
    { name: 'Matrix1#DEMO', rows: [['Matrix: DEMO', 'SUBJ', 'SCR', 'C1D1'], ['F1', 'X', '', 'X'], ['F2', '', 'X', '']] },
    { name: 'Checks', rows: [['CheckName', 'Infix'], ['C1', 'if a then b'], ['C2', 'if c then d']] },
  ];
}

function bWorkbookSheets(includeDataStructure = true, dataStructureHeader = STRUCTURE_HEADER): Array<{ name: string; rows: string[][] }> {
  const sheets: Array<{ name: string; rows: string[][] }> = [
    { name: 'Forms', rows: [['OID', 'IsSubjectPage', 'Name', 'FormRepeat'], ['F1', 'N', 'Form One', 'Y'], ['F2', 'N', 'Form Two', 'N']] },
    { name: 'Events', rows: [['OID', 'SortNumber', 'Name', 'EventRepeat', 'EventType'], ['SCR', '1', 'Screening', 'N', 'Scheduled'], ['C1D1', '2', 'Cycle 1 Day 1', 'N', 'Scheduled']] },
    { name: 'EventForm', rows: [['EventOID', 'SortNumber', 'FormOID', 'Active', 'FormName'], ['SCR', '1', 'F1', 'Y', 'Form One'], ['C1D1', '2', 'F1', 'Y', 'Form One'], ['C1D1', '2', 'F2', 'N', 'Form Two']] },
    { name: 'GroupItems', rows: [['FormOID', 'GroupOID', 'ItemOID'], ['F1', 'F1', 'VSORRES']] },
    { name: 'CodeList', rows: [['OID', 'Name'], ['VSDICT', 'Vital Signs Dictionary']] },
    { name: 'CodeListItems', rows: [['CodeListOID', 'SortNumber', 'DisplayValue', 'CodedValue', 'IsUserSpecify'], ['VSDICT', '1', 'Yes', 'Y', 'N'], ['VSDICT', '2', 'No', 'N', 'N']] },
  ];
  if (includeDataStructure) {
    sheets.push({
      name: 'DataStructure',
      rows: [
        dataStructureHeader,
        ['F1', 'Form One', 'F1', 'Y', 'Y', 'VSORRES', 'Result', 'TextField', '$4', 'VSDICT', '', 'KG=[U.1|kg,]', '', '', 'Y', 'Y'],
        ['F1', 'Form One', 'F1', 'Y', 'Y', 'VSORRES2', 'Note', 'TextField', '$200', '', '', '', '', '', 'N', 'N'],
      ],
    });
  }
  return sheets;
}

function cWorkbookSheets(): Array<{ name: string; rows: string[][] }> {
  return [
    { name: 'DataStructure', rows: [STRUCTURE_HEADER, ['G1', 'Group One', 'G1', 'N', 'Y', 'AETERM', 'Term', 'TextField', '$200', '', '', '', '', '', 'Y', 'Y'], ['G1', 'Group One', 'G1', 'N', 'Y', 'AESEV', 'Severity', 'DropDownList', '1', 'AE=[1|Mild,2|Severe,]', '', '', '', '', 'N', 'N']] },
    { name: 'Items', rows: [['ItemGroupOID', 'SortNumber', 'OID', 'Active', 'Required'], ['G1', '1', 'AETERM', 'Y', 'Y'], ['G1', '2', 'AESEV', 'Y', 'N']] },
    { name: 'ItemGroups', rows: [['FormOID', 'SortNumber', 'OID', 'Active', 'Name', 'SASDatasetName'], ['G1', '1', 'G1', 'Y', 'Group One', 'G1']] },
    { name: 'Forms', rows: [['EventOID', 'SortNumber', 'OID', 'IsSubjectPage', 'Active', 'IsNohd5upcpu410k9ykoay', 'Name', 'FormRepeat'], ['SCR', '1', 'G1', 'N', 'Y', 'N', 'Group One', 'N'], ['V1', '2', 'G1', 'N', 'Y', 'N', 'Group One', 'N'], ['V2', '3', 'G1', 'N', 'N', 'N', 'Group One', 'N'], ['V2', '4', 'G2', 'N', 'Y', 'N', 'Group Two', 'N']] },
    { name: 'Events', rows: [['OID', 'SortNumber', 'Name', 'EventRepeat', 'EventType'], ['SCR', '1', 'Screening', 'N', 'Scheduled'], ['V1', '2', 'Visit 1', 'N', 'Scheduled'], ['V2', '3', 'Visit 2', 'N', 'Scheduled']] },
    { name: 'CodeList', rows: [['OID', 'Name'], ['AE', 'AE Dictionary']] },
    { name: 'CodeListItems', rows: [['CodeListOID', 'SortNumber', 'DisplayValue', 'CodedValue'], ['AE', '1', 'Mild', '1'], ['AE', '2', 'Severe', '2']] },
  ];
}

test('SpreadsheetML workbook maps forms, fields, dictionaries and matrix', async () => {
  const design = await readAlsWorkbook(Buffer.from(makeSpreadsheetMl(spreadsheetMlSheets())), { fileName: 'demo.xls' });
  assert.equal(design.format, 'spreadsheet-ml');
  assert.deepEqual(design.warnings, []);
  assert.equal(design.folders.length, 3);
  assert.equal(design.forms.length, 2);
  assert.equal(design.fields.length, 2);
  assert.equal(design.dictionaries.length, 1);
  assert.equal(design.matrices.length, 1);
  assert.equal(design.checkCount, 2);
  assert.deepEqual(design.forms[0], { oid: 'F1', name: 'Visit Form', folderOids: ['SUBJ', 'C1D1'], active: true, isLog: false, ordinal: 1 });
  assert.equal(design.forms[1]?.active, false);
  assert.equal(design.forms[1]?.isLog, true);
  assert.deepEqual(design.fields[0], {
    formOid: 'F1', oid: 'VSORRES', ordinal: 1, label: 'Result', dataFormat: '$4', controlType: 'Text',
    required: true, active: true, dictionary: 'VS', unitDictionary: 'mg', variable: 'VSORRES', sasLabel: 'Result Label',
  });
  assert.equal(design.fields[1]?.required, false);
  assert.equal(design.dictionaries[0]?.oid, 'VS_OID');
  assert.deepEqual(design.dictionaries[0]?.entries, [{ codedValue: '1', userValue: 'Yes' }, { codedValue: '2', userValue: 'No' }]);
  assert.deepEqual(design.matrices[0], {
    name: 'DEMO',
    visits: ['SUBJ', 'SCR', 'C1D1'],
    formVisits: [{ formOid: 'F1', visits: ['SUBJ', 'C1D1'] }, { formOid: 'F2', visits: ['SCR'] }],
  });
});

test('export B workbook reads DataStructure fields and EventForm links', async () => {
  const design = await readAlsWorkbook(makeXlsx(bWorkbookSheets()));
  assert.equal(design.format, 'export-b');
  assert.deepEqual(design.warnings, []);
  assert.equal(design.folders.length, 2);
  assert.equal(design.forms.length, 2);
  assert.equal(design.fields.length, 2);
  assert.equal(design.dictionaries.length, 1);
  assert.deepEqual(design.folders[0], { oid: 'SCR', name: 'Screening', ordinal: 1, eventType: 'Scheduled' });
  assert.deepEqual(design.forms[0]?.folderOids, ['SCR', 'C1D1']);
  assert.deepEqual(design.forms[1]?.folderOids, []);
  assert.deepEqual(design.fields[0], {
    formOid: 'F1', oid: 'VSORRES', ordinal: null, label: 'Result', dataFormat: '$4', controlType: 'TextField',
    required: true, active: true, dictionary: 'VSDICT', unitDictionary: 'KG=[U.1|kg,]', variable: null, sasLabel: null,
  });
  assert.equal(design.fields[1]?.required, false);
  assert.equal(design.fields[1]?.active, false);
  assert.equal(design.dictionaries[0]?.oid, 'VSDICT');
  assert.equal(design.dictionaries[0]?.name, 'Vital Signs Dictionary');
  assert.deepEqual(design.dictionaries[0]?.entries, [{ codedValue: 'Y', userValue: 'Yes' }, { codedValue: 'N', userValue: 'No' }]);
});

test('export C workbook reads DataStructure fields and Forms.EventOID links', async () => {
  const design = await readAlsWorkbook(makeXlsx(cWorkbookSheets()));
  assert.equal(design.format, 'export-c');
  assert.deepEqual(design.warnings, []);
  assert.equal(design.folders.length, 3);
  assert.equal(design.forms.length, 2);
  assert.equal(design.fields.length, 2);
  assert.equal(design.dictionaries.length, 1);
  assert.deepEqual(design.forms[0], { oid: 'G1', name: 'Group One', folderOids: ['SCR', 'V1'], active: true, isLog: null, ordinal: 1 });
  assert.deepEqual(design.forms[1], { oid: 'G2', name: 'Group Two', folderOids: ['V2'], active: true, isLog: null, ordinal: 4 });
  assert.deepEqual(design.fields[0], {
    formOid: 'G1', oid: 'AETERM', ordinal: null, label: 'Term', dataFormat: '$200', controlType: 'TextField',
    required: true, active: true, dictionary: null, unitDictionary: null, variable: null, sasLabel: null,
  });
  assert.equal(design.fields[1]?.dictionary, 'AE=[1|Mild,2|Severe,]');
  assert.deepEqual(design.dictionaries[0]?.entries, [{ codedValue: '1', userValue: 'Mild' }, { codedValue: '2', userValue: 'Severe' }]);
});

test('.xls extension with XML content and BOM/leading whitespace is read as SpreadsheetML', async () => {
  const bytes = Buffer.concat([strToU8('\uFEFF \n\t'), Buffer.from(makeSpreadsheetMl(spreadsheetMlSheets()))]);
  const design = await readAlsWorkbook(bytes, { fileName: 'legacy-als.xls' });
  assert.equal(design.format, 'spreadsheet-ml');
  assert.equal(design.source.fileName, 'legacy-als.xls');
  assert.equal(design.source.bytes, bytes.length);
  assert.match(design.source.sha256, /^[0-9a-f]{64}$/);
  assert.equal(design.forms.length, 2);
  assert.equal(design.fields.length, 2);
  assert.equal(design.fields[0]?.label, 'Result');
});

test('garbage bytes reject with ALS_WORKBOOK_UNREADABLE', async () => {
  await assert.rejects(readAlsWorkbook(new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253])), /ALS_WORKBOOK_UNREADABLE/);
  await assert.rejects(readAlsWorkbook(strToU8('not an excel workbook')), /ALS_WORKBOOK_UNREADABLE/);
});

test('missing DataStructure marks format export-unknown and keeps partial content', async () => {
  const design = await readAlsWorkbook(makeXlsx(bWorkbookSheets(false)));
  assert.equal(design.format, 'export-unknown');
  assert.equal(design.folders.length, 2);
  assert.equal(design.forms.length, 2);
  assert.equal(design.fields.length, 0);
  assert.equal(design.dictionaries.length, 1);
  assert.ok(design.warnings.some((warning) => warning.includes('DataStructure')));
});

test('missing key column in DataStructure is recorded in warnings', async () => {
  const sheets = bWorkbookSheets(true, ['FormOID', 'ItemName']).map((sheet) =>
    sheet.name === 'DataStructure' ? { ...sheet, rows: [['FormOID', 'ItemName'], ['F1', 'Result']] } : sheet);
  const design = await readAlsWorkbook(makeXlsx(sheets));
  assert.equal(design.format, 'export-b');
  assert.equal(design.fields.length, 0);
  assert.ok(design.warnings.some((warning) => warning.includes('missing column SASFieldName')));
});
