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

test('Fields retains explicit blanks, inactive status, logging and restrictions and detects each changed raw attribute', async () => {
  const sheets = lenientSheets([['All_CRF', 'ALLCRF']], [['AE', 'X']]);
  const keys = ['DraftFieldActive', 'IsLog', 'ViewRestrictions', 'EntryRestrictions', 'IsRequired'];
  const values = ['FALSE', 'TRUE', 'DM,QC', 'DBD', ''];
  sheets.Fields[0].push(...keys);
  sheets.Fields[1].push(...values);
  const expected = await raveAdapter.parseTemplate(emitSpreadsheetML(sheets));
  const { parseSpreadsheetML } = await import('../src/edc/rave/xls.ts');
  const { reconcile } = await import('../src/kernel/reconcile.ts');
  const output = parseSpreadsheetML(await raveAdapter.emit(expected));
  for (const [i, key] of keys.entries()) {
    const column = output.Fields[0].indexOf(key);
    assert.ok(column >= 0);
    assert.equal(output.Fields[1][column] ?? '', values[i]);
    const altered = structuredClone(output);
    altered.Fields[1][column] = i === 4 ? 'FALSE' : '';
    const actual = await raveAdapter.parseTemplate(emitSpreadsheetML(altered));
    assert.equal(reconcile(expected, actual).mismatch, 1, key);
  }
});

test('compile rejects absent and duplicate matrix grids, except explicit draft U_CRF reconstruction', async () => {
  for (const oid of ['U_CRF', 'EXTRA']) {
    const sheets = lenientSheets([['All_CRF', 'ALLCRF'], [oid, oid]], [['AE', 'X']]);
    const spec = await raveAdapter.parseTemplate(emitSpreadsheetML(sheets));
    const run = (logicMode: 'full' | 'draft') => compile([row(2, 'Adverse Event', 'AE')], [], spec,
      { project: 'DEMO', logicMode, edcFamily: 'rave' });
    assert.throws(() => run('full'), /MATRIX_GRID_MISMATCH/);
    if (oid === 'U_CRF') {
      assert.deepEqual(run('draft').matrices.find(m => m.oid === oid)?.grid?.rows, [['AE', 'X']]);
    } else assert.throws(() => run('draft'), /MATRIX_GRID_MISMATCH/);
  }
  const duplicate = lenientSheets([['All_CRF', 'ALLCRF']], [['AE', 'X']]);
  const spec = await raveAdapter.parseTemplate(emitSpreadsheetML({ ...duplicate, 'Matrix2#ALL_CRF': duplicate['Matrix1#ALLCRF'] }));
  await assert.rejects(raveAdapter.emit(spec), /MATRIX_GRID_MISMATCH/);
});

test('Rave preserves source literals and rejects ambiguous field headers and declarations', async () => {
  const sheets = lenientSheets([['All_CRF', 'ALLCRF']], [['AE', 'X']]);
  sheets.Fields[0].push('DraftFieldActive', 'ViewRestrictions', 'IsRequired');
  sheets.Fields[1].push('', ' QC & DM ', '1');
  const { parseSpreadsheetML } = await import('../src/edc/rave/xls.ts');
  const source = await raveAdapter.parseTemplate(emitSpreadsheetML(sheets));
  const output = parseSpreadsheetML(await raveAdapter.emit(source));
  const value = (key: string) => output.Fields[1][output.Fields[0].indexOf(key)];
  assert.equal(value('IsRequired'), '1');
  assert.equal(value('ViewRestrictions'), ' QC & DM ');
  assert.equal(value('DraftFieldActive'), '');
  sheets.Matrices.push(['Alias', 'ALL_CRF']);
  const duplicate = await raveAdapter.parseTemplate(emitSpreadsheetML(sheets));
  await assert.rejects(raveAdapter.emit(duplicate), /MATRIX_GRID_MISMATCH/);
  sheets.Fields[0].push('ViewRestrictions');
  await assert.rejects(raveAdapter.parseTemplate(emitSpreadsheetML(sheets)), /ALS_COLUMN_DUPLICATE/);
});

test('F21: header-only and missing-folder grids are incomplete, even if a sheet exists', async () => {
  for (const oid of ['U_CRF', 'EXTRA']) {
    for (const rows of [[['Matrix: Extra', 'SUBJ']], [['Matrix: Extra'], ['AE']], [['Matrix: Extra', 'SUBJ'], ['GHOST', 'X']]]) {
      const sheets = lenientSheets([['All_CRF', 'ALLCRF'], [oid, oid]], [['AE', 'X']]);
      sheets['Matrix2#' + oid] = rows;
      const spec = await raveAdapter.parseTemplate(emitSpreadsheetML(sheets));
      const run = (logicMode: 'full' | 'draft') => compile([row(2, 'Adverse Event', 'AE')], [], spec,
        { project: 'DEMO', logicMode, edcFamily: 'rave' });
      assert.throws(() => run('full'), /MATRIX_GRID_MISMATCH/);
      await assert.rejects(raveAdapter.emit(spec), /MATRIX_GRID_MISMATCH/);
      if (oid === 'U_CRF') {
        const rebuilt = run('draft');
        const unique = rebuilt.matrices.find(m => m.oid === oid);
        assert.deepEqual(unique?.grid?.header, ['Matrix: ALL_CRF', 'SUBJ']);
        assert.deepEqual(unique?.grid?.rows, [['AE', 'X']]);
        assert.ok(rebuilt.notes?.some(note => note.includes('K5')));
      } else assert.throws(() => run('draft'), /MATRIX_GRID_MISMATCH/);
    }
  }
});

test('F21: a grid cannot lose all its forms after filtering the reference', async () => {
  const sheets = lenientSheets([['All_CRF', 'ALLCRF'], ['Extra', 'EXTRA']], [['AE', 'X']]);
  sheets.Forms.push(['VS', 'Vital Signs', 'TRUE']);
  sheets['Matrix2#EXTRA'] = [['Matrix: Extra', 'SUBJ'], ['VS', 'X']];
  const spec = await raveAdapter.parseTemplate(emitSpreadsheetML(sheets));
  assert.throws(() => compile([row(2, 'Adverse Event', 'AE')], [], spec,
    { project: 'DEMO', logicMode: 'full', edcFamily: 'rave' }), /MATRIX_GRID_MISMATCH/);
});

test('F20: only the supported non-empty booleans cross both Rave boundaries', async () => {
  for (const name of ['DraftFieldActive', 'IsLog', 'IsRequired']) {
    for (const value of ['', '0', '1', 'Yes', 'NO', 'TRUE', 'false', 'unknown']) {
      const sheets = lenientSheets([['All_CRF', 'ALLCRF']], [['AE', 'X']]);
      sheets.Fields[0].push(name);
      sheets.Fields[1].push(value);
      const input = emitSpreadsheetML(sheets);
      if (value === 'unknown') {
        await assert.rejects(raveAdapter.parseTemplate(input), /FIELD_ATTRIBUTE_UNSUPPORTED/);
        continue;
      }
      const spec = await raveAdapter.parseTemplate(input);
      const { parseSpreadsheetML } = await import('../src/edc/rave/xls.ts');
      const output = parseSpreadsheetML(await raveAdapter.emit(spec));
      assert.equal(output.Fields[1][output.Fields[0].indexOf(name)] ?? '', value);
      const field = spec.forms[0].fields[0];
      field[name === 'IsLog' ? 'isLog' : name === 'IsRequired' ? 'requiredSource' : 'fieldActive'] = 'unknown';
      await assert.rejects(raveAdapter.emit(spec), /FIELD_ATTRIBUTE_UNSUPPORTED/);
    }
  }
});
