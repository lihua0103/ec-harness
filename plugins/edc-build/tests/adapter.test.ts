/** Rave 适配器集成：编译产物 emit → parseTemplate 往返；必需 sheet/列缺失 fail-closed。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile } from '../src/kernel/compile.ts';
import { raveAdapter } from '../src/edc/rave/adapter.ts';
import { emitSpreadsheetML } from '../src/edc/rave/xls.ts';
import type { BuildSpec } from '../src/model/build-spec.ts';
import type { MatrixRow } from '../src/model/matrix.ts';

function row(row: number, formName: string, formOid: string): MatrixRow {
  return { row, formName, formOid, comments: '', visits: ['Screening'] };
}

function reference(): BuildSpec {
  return {
    project: 'REF', draftName: '', logicMode: 'full', edcFamily: 'rave',
    forms: [{
      oid: 'AE', name: 'Adverse Event', active: true,
      fields: [
        { oid: 'AETERM', variableOid: 'AETERM', preText: 'term', sasLabel: '', headerText: '', helpText: '', controlType: 'Text', dataFormat: '' },
      ],
    }],
    folders: [], matrices: [],
    dictionaries: [{ name: 'YESNO', entries: [{ codedData: 'Y', ordinal: 1, userDataString: '是', specify: true }] }],
    draftMeta: { draftVersion: '1', draftDate: '', logic: { checks: [], derivations: [], customFunctions: [], coderTerms: [], labMappings: [], emailAlerts: [] }, formVisitCounts: {} },
  };
}

test('compile -> emit -> parseTemplate round-trips forms, dictionaries and draft logic', async () => {
  const spec = compile(
    [row(2, 'Adverse Event', 'AE2'), row(3, 'Demography', 'DM')],
    [{ row: 2, oid: 'AE2', kind: 'C', src: 'AE', ops: [] }, { row: 3, oid: 'DM', kind: 'N', ops: [] }],
    reference(),
    { project: 'DEMO', logicMode: 'draft', edcFamily: 'rave', draftVersion: '1', date: '2026-12-16' },
  );
  const emitted = await raveAdapter.emit(spec);
  const parsed = await raveAdapter.parseTemplate(emitted);
  // (d) 网格 sheet 名按真实 Rave 导出写法（OID 归一）：Matrix1#ALLCRF / Matrix2#UCRF。
  const emittedText = emitted.toString('utf8');
  assert.ok(emittedText.includes('ss:Name="Matrix1#ALLCRF"'));
  assert.ok(emittedText.includes('ss:Name="Matrix2#UCRF"'));
  assert.deepEqual(parsed.forms.map((form) => form.oid), ['AE2', 'DM']);
  assert.deepEqual(parsed.forms[0].fields.map((field) => field.oid), ['AETERM']);
  assert.equal(parsed.forms[0].fields[0].preText, 'term');
  assert.deepEqual(parsed.dictionaries.map((dictionary) => dictionary.name), ['YESNO']);
  assert.deepEqual(parsed.draftMeta.logic.checks.map((check) => check.oid), ['CF_DRV_USUBJID', 'Set_Subject_Name']);
  assert.deepEqual(parsed.matrices.map((matrix) => matrix.oid), ['ALL_CRF', 'U_CRF']);
  assert.equal(parsed.draftName, 'DEV_DEMO_V1_16Dec2026');
  // 自对账：编译产物 ↔ 解析产物应当全行 same。
  const { reconcile } = await import('../src/kernel/reconcile.ts');
  const result = reconcile(spec, parsed);
  assert.equal(result.same, result.rows);
});

test('missing required sheet fails closed with ALS_SHEET_MISSING', async () => {
  // 少了 Forms sheet：只剩 Fields 与 Folders。
  const sheets = {
    Fields: [['FormOID', 'FieldOID', 'VariableOID'], ['AE', 'AETERM', 'AETERM']],
    Folders: [['FolderOID'], ['SCRN']],
  };
  await assert.rejects(raveAdapter.parseTemplate(emitSpreadsheetML(sheets)), /ALS_SHEET_MISSING/);
});

test('missing required column fails closed with ALS_COLUMN_MISSING', async () => {
  // Forms 缺 FormName 列。
  const sheets = {
    Forms: [['FormOID'], ['AE']],
    Fields: [['FormOID', 'FieldOID', 'VariableOID'], ['AE', 'AETERM', 'AETERM']],
    Folders: [['FolderOID'], ['SCRN']],
  };
  await assert.rejects(raveAdapter.parseTemplate(emitSpreadsheetML(sheets)), /ALS_COLUMN_MISSING/);
});

/** E1/E2 读入宽容的最小真实形状夹具（列名按探针实测；空单元格用 '' 占位）。 */
function lenientSheets(matrixRows: string[][], gridRows: string[][]): Record<string, string[][]> {
  return {
    Forms: [['OID', 'DraftFormName', 'DraftFormActive'], ['AE', 'Adverse Event', 'TRUE']],
    Fields: [['FormOID', 'FieldOID', 'VariableOID', 'PreText', 'SASLabel', 'ControlType'], ['AE', 'AETERM', 'AETERM', ' term ', 'TERM', 'Text']],
    Folders: [['OID', 'FolderName'], ['SUBJ', 'Subject']],
    Matrices: [['MatrixName', 'OID'], ...matrixRows],
    'Matrix1#ALLCRF': [['Matrix: ALL_CRF', 'SUBJ'], ...gridRows],
  };
}

test('E1: blank Matrices declaration rows are ignored and recorded in parseNotes', async () => {
  const spec = await raveAdapter.parseTemplate(emitSpreadsheetML(lenientSheets(
    [['All_CRF', 'ALLCRF'], ['', ''], ['', '']],
    [['AE', 'X']],
  )));
  assert.deepEqual(spec.matrices.map((matrix) => matrix.oid), ['ALLCRF']);
  assert.deepEqual(spec.parseNotes, ['Matrices: 2 blank rows ignored']);
});

test('E1: orphan grid rows (empty or literal undefined FormOID) are ignored and recorded', async () => {
  const spec = await raveAdapter.parseTemplate(emitSpreadsheetML(lenientSheets(
    [['All_CRF', 'ALLCRF']],
    [['AE', 'X'], [''], ['undefined'], ['GHOST']],
  )));
  assert.deepEqual(spec.matrices[0].formOids, ['AE']);
  assert.deepEqual(spec.parseNotes, ['Grid ALLCRF: 3 rows ignored']);
});

test('E2: declaration without grid yields gridMissing + parseNote (no throw); emit refuses it', async () => {
  const spec = await raveAdapter.parseTemplate(emitSpreadsheetML(lenientSheets(
    [['All_CRF', 'ALLCRF'], ['Unique_CRF', 'U_CRF']],
    [['AE', 'X']],
  )));
  const unique = spec.matrices.find((matrix) => matrix.oid === 'U_CRF')!;
  assert.equal(unique.gridMissing, true);
  assert.equal(unique.formOids.length, 0);
  assert.deepEqual(spec.parseNotes, ['Matrix U_CRF declared without grid']);
  await assert.rejects(raveAdapter.emit(spec), /MATRIX_GRID_MISMATCH/);
});
