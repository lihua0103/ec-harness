/** rulings.test.ts — 第七轮小修：重复裁决 fail-closed、visitFolderMap 三例、K5 空 X 反例、
 *  网格逐格往返（任意多列 X）、两类 notes 共存。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { normalizeRulings } from '../src/model/rulings.ts';
import { compile } from '../src/kernel/compile.ts';
import { ruleById, isUniqueMatrix, isAllMatrix } from '../src/kernel/conventions.ts';
import { raveAdapter } from '../src/edc/rave/adapter.ts';
import { emitSpreadsheetML } from '../src/edc/rave/xls.ts';
import type { BuildSpec } from '../src/model/build-spec.ts';
import type { MatrixRow as GridRow } from '../src/model/matrix.ts';

test('duplicate ruling rows are rejected with RULING_DUPLICATE_ROW; distinct rows pass (2)', () => {
  const base = { oid: 'AE', kind: 'N', ops: [] };
  assert.throws(() => normalizeRulings([{ row: 2, ...base }, { row: 2, ...base }]), /RULING_DUPLICATE_ROW/);
  const rulings = normalizeRulings([
    { row: 2, oid: 'AE', kind: 'N', ops: [] },
    { row: 3, oid: 'DM', kind: 'N', ops: [] },
  ]);
  assert.deepEqual(rulings.map((ruling) => ruling.row), [2, 3]);
});

function reference(): BuildSpec {
  return {
    project: 'DEMO', draftName: '', logicMode: 'full', edcFamily: 'rave',
    forms: [{ oid: 'AE', name: 'Adverse Event', active: true, fields: [] }],
    folders: [{ oid: 'SUBJ', name: 'Subject' }],
    folderRows: [['SUBJ', '1', 'Subject']],
    matrices: [{
      oid: 'ALL_CRF', name: 'All_CRF', formOids: ['AE'],
      grid: { header: ['Matrix: All_CRF', 'SUBJ'], rows: [['AE', 'X']] },
    }],
    dictionaries: [],
    draftMeta: { draftVersion: '0.1', draftDate: '2026-12-15', logic: { checks: [], derivations: [], customFunctions: [], coderTerms: [], labMappings: [], emailAlerts: [] }, formVisitCounts: {} },
  };
}
const row = (row: number, formName: string, formOid: string, visits: string[]): GridRow => ({ row, formName, formOid, comments: '', visits });

test('visitFolderMap (8a): new form with mapping gets X in the mapped folder column', () => {
  const spec = compile(
    [row(2, 'AE', 'AE', []), row(3, 'New Form', 'ZZ', ['Subject'])],
    [],
    reference(),
    { project: 'DEMO', logicMode: 'draft', edcFamily: 'rave', date: '2026-12-16', visitFolderMap: { Subject: 'SUBJ' } },
  );
  const allGrid = spec.matrices.find((matrix) => isAllMatrix(matrix)) ?? spec.matrices[0];
  const zz = allGrid.grid!.rows.find((entry) => entry[0] === 'ZZ')!;
  // X 落在 SUBJ 列（表头第 2 格）。
  assert.equal(zz[1], 'X');
});

test('visitFolderMap (8b): marked new form without mapping fails closed listing visit names', () => {
  assert.throws(
    () => compile(
      [row(3, 'New Form', 'ZZ', ['Screening', 'Serum Tumor'])],
      [],
      reference(),
      { project: 'DEMO', logicMode: 'draft', edcFamily: 'rave', date: '2026-12-16' },
    ),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return /VISIT_FOLDER_MAPPING_MISSING/.test(message) && message.includes('Screening') && message.includes('Serum Tumor');
    },
  );
});

test('visitFolderMap (item 4): non-string mapping value fails with VISIT_FOLDER_MAP_INVALID; string value passes', async () => {
  const { apply, setAlsOutputLimitForTests } = await import('../src/index.ts');
  const registered: Array<{ name: string; execute: (args: never, exec: never) => Promise<unknown> }> = [];
  const fakeCtx = {
    tools: { register: (tool: { name: string; execute: unknown }) => registered.push(tool as never) },
    effect: () => {},
    clinicalKnowledge: { registerAgentManifest: () => () => {}, registerValidator: () => () => {}, importSeeds: () => ({}) },
  } as unknown as Parameters<typeof apply>[0];
  apply(fakeCtx);
  const call = (name: string, args: Record<string, unknown>) =>
    registered.find((tool) => tool.name === name)!.execute(args as never, { signal: new AbortController().signal } as never) as Promise<Record<string, unknown>>;
  const reference = b64(emitSpreadsheetML({
    Forms: [['OID', 'DraftFormName', 'DraftFormActive'], ['AE', 'Adverse Event', 'TRUE']],
    Fields: [['FormOID', 'FieldOID', 'VariableOID', 'PreText', 'SASLabel', 'ControlType'], ['AE', 'AETERM', 'AETERM', 'term', 'TERM', 'Text']],
    Folders: [['OID', 'FolderName'], ['SUBJ', 'Subject']],
    Matrices: [['MatrixName', 'OID'], ['All_CRF', 'ALL_CRF']],
    'Matrix1#ALLCRF': [['Matrix: All_CRF', 'SUBJ'], ['AE', 'X']],
  }));
  const bad = await call('edc_build_compile', {
    matrixBase64: b64(matrixXlsx()), referenceAlsBase64: reference, edcFamily: 'rave', project: 'DEMO', date: '2026-12-16',
    visitFolderMap: JSON.stringify({ Subject: { broken: 1 } }),
  });
  assert.equal(bad.code, 'VISIT_FOLDER_MAP_INVALID');
  const good = await call('edc_build_compile', {
    matrixBase64: b64(matrixXlsx()), referenceAlsBase64: reference, edcFamily: 'rave', project: 'DEMO', date: '2026-12-16',
    visitFolderMap: JSON.stringify({ Subject: 'SUBJ' }),
  });
  assert.equal(good.ok, true);
});

function b64(buffer: Buffer): string { return buffer.toString('base64'); }
function matrixXlsx(): Buffer {
  const cell = (ref: string, value: string) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
  const rows = [['Form', 'FormOID', 'Participant Identifier', 'Unscheduled Visit'], ['AE', 'AE', 'X', '']];
  const sheetRows = rows.map((cells, index) => `<row r="${index + 1}">${cells.map((value, column) => cell(`${String.fromCharCode(65 + column)}${index + 1}`, value)).join('')}</row>`).join('');
  return Buffer.from(zipSync({
    'xl/workbook.xml': strToU8('<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="M" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': strToU8(`<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`),
  }));
}

test('K5 empty-X counterexample: U grid with rows but no X is non-compliant and rebuilt (6)', () => {
  const spec: BuildSpec = {
    project: 'DEMO', draftName: '', logicMode: 'draft', edcFamily: 'rave',
    forms: [{ oid: 'AE', name: 'AE', active: true, fields: [] }, { oid: 'VS', name: 'VS', active: true, fields: [] }],
    folders: [{ oid: 'SUBJ', name: 'Subject' }],
    matrices: [
      { oid: 'ALL_CRF', name: 'All_CRF', formOids: ['AE', 'VS'], grid: { header: ['Matrix: All_CRF', 'SUBJ'], rows: [['AE', 'X'], ['VS', 'X']] } },
      { oid: 'U_CRF', name: 'U_CRF', formOids: ['AE', 'VS'], grid: { header: ['Matrix: U_CRF', 'SUBJ'], rows: [['AE'], ['VS']] } },
    ],
    dictionaries: [],
    draftMeta: { draftVersion: '0.1', draftDate: '2026-12-15', logic: { checks: [], derivations: [], customFunctions: [], coderTerms: [], labMappings: [], emailAlerts: [] }, formVisitCounts: {} },
  };
  const result = ruleById('two-matrices').apply(structuredClone(spec));
  const rebuilt = result.matrices.find((matrix) => isUniqueMatrix(matrix))!;
  // 重建后：与 ALL 网格同表头，每张表单恰一个 X 落在首夹列。
  assert.deepEqual(rebuilt.grid!.header, ['Matrix: All_CRF', 'SUBJ']);
  assert.deepEqual(rebuilt.grid!.rows, [['AE', 'X'], ['VS', 'X']]);
});

test('grid roundtrip: scattered multi-column X grid survives parse→emit→parse cell-for-cell (8)', async () => {
  const sheets = {
    Forms: [['OID', 'DraftFormName', 'DraftFormActive'], ['AE', 'Adverse Event', 'TRUE'], ['CM', 'Concomitant', 'TRUE']],
    Fields: [['FormOID', 'FieldOID', 'VariableOID', 'PreText', 'SASLabel', 'ControlType'], ['AE', 'AETERM', 'AETERM', 't', 'T', 'Text']],
    Folders: [['OID', 'FolderName'], ['SCR', 'Screening'], ['EOT', 'End of Treatment'], ['UN', 'Unscheduled']],
    Matrices: [['MatrixName', 'OID'], ['All_CRF', 'ALL_CRF']],
    'Matrix1#ALLCRF': [
      ['Matrix: All_CRF', 'SUBJ', 'SCR', 'EOT', 'UN'],
      ['AE', 'X', '', 'X', ''],
      ['CM', '', 'X', '', 'X'],
    ],
  };
  const first = await raveAdapter.parseTemplate(emitSpreadsheetML(sheets));
  const second = await raveAdapter.parseTemplate(await raveAdapter.emit(first));
  const gridA = first.matrices.find((matrix) => matrix.grid)!.grid!;
  const gridB = second.matrices.find((matrix) => matrix.grid)!.grid!;
  assert.deepEqual(gridB.header, gridA.header);
  assert.deepEqual(gridB.rows, gridA.rows);
  assert.deepEqual(second.folderRows, first.folderRows);
});

test('both note kinds coexist: op notes and stage notes survive the merge (1)', () => {
  const noDate = { project: 'DEMO', logicMode: 'draft' as const, edcFamily: 'rave' };
  const spec = compile(
    [row(2, 'AE', 'AE', [])],
    [{ row: 2, oid: 'AE', kind: 'N', ops: [{ op: 'drop_fields', variableOids: ['NOT_THERE'] }] }],
    null,
    noDate,
  );
  const notes = spec.notes ?? [];
  assert.ok(notes.some((note) => note.startsWith('drop_fields: 0 个字段匹配')), 'op 级 notes 应保留');
  assert.ok(notes.some((note) => note.startsWith('K6: 未提供 date')), '阶段级 notes 应存在');
});
