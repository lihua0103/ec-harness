/** 编译内核合同：kind M/C/X/N 四条路径、drop_rows、OID≤8 硬约束（OID_TOO_LONG fail-closed）、
 *  迁移 OID 豁免、文件夹扁平化与 rave 收尾经验（含 draft 命名）。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile } from '../src/kernel/compile.ts';
import type { BuildSpec } from '../src/model/build-spec.ts';
import type { MatrixRow } from '../src/model/matrix.ts';

function row(row: number, formName: string, formOid: string, visits: string[] = []): MatrixRow {
  return { row, formName, formOid, comments: '', visits };
}

function reference(): BuildSpec {
  return {
    project: 'REF', draftName: 'REF_DRAFT', logicMode: 'full', edcFamily: 'rave',
    forms: [{
      oid: 'AE', name: 'Adverse Event', active: true,
      fields: [
        { oid: 'AETERM', variableOid: 'AETERM', preText: 'term', sasLabel: '', headerText: '', helpText: '', controlType: 'Text', dataFormat: '' },
        { oid: 'AESTDT', variableOid: 'AESTDT', preText: 'start', sasLabel: '', headerText: '', helpText: '', controlType: 'DateTime', dataFormat: 'yyyy-MM-dd', dictionary: 'DATEFMT' },
      ],
    }],
    folders: [],
    matrices: [],
    dictionaries: [{ name: 'DATEFMT', entries: [{ codedData: 'ISO', ordinal: 1, userDataString: 'ISO 8601', specify: false }] }],
    draftMeta: { draftVersion: '9', draftDate: '', logic: { checks: [{ oid: 'BUSINESS' }], derivations: [], customFunctions: [], coderTerms: [], labMappings: [], emailAlerts: [] }, formVisitCounts: {} },
  };
}

const INPUT = { project: 'DEMO', logicMode: 'draft' as const, edcFamily: 'rave', date: '2026-12-16' };

test('kind M migrates the whole form by OID; the migrated OID is exempt from the 8-char check', () => {
  const ref = reference();
  ref.forms[0].oid = 'LONGFORM1';
  const spec = compile([row(2, 'Adverse Event', 'LONGFORM1')], [{ row: 2, oid: 'LONGFORM1', kind: 'M', ops: [] }], ref, INPUT);
  assert.equal(spec.forms[0].oid, 'LONGFORM1');
  assert.deepEqual(spec.forms[0].fields.map((field) => field.oid), ['AETERM', 'AESTDT']);
  // 参考码表随迁移字段带入。
  assert.deepEqual(spec.dictionaries.map((dictionary) => dictionary.name), ['DATEFMT']);
});

test('kind C migrates synonyms across OIDs (src required) and applies ops', () => {
  const spec = compile(
    [row(2, 'Adverse Event', 'AE2')],
    [{ row: 2, oid: 'AE2', kind: 'C', src: 'AE', ops: [{ op: 'drop_fields', variableOids: ['AESTDT'] }] }],
    reference(),
    INPUT,
  );
  assert.equal(spec.forms[0].oid, 'AE2');
  assert.deepEqual(spec.forms[0].fields.map((field) => field.oid), ['AETERM']);
});

test('set_cells payload is whitelisted: unknown keys and identifier keys over 8 chars fail closed', () => {
  assert.throws(
    () => compile([row(2, 'AE', 'AE')], [{ row: 2, oid: 'AE', kind: 'M', ops: [{ op: 'set_cells', cells: { hacker: 'x' } }] }], reference(), INPUT),
    /SET_CELLS_KEY_INVALID/,
  );
  assert.throws(
    () => compile([row(2, 'AE', 'AE')], [{ row: 2, oid: 'AE', kind: 'M', ops: [{ op: 'set_cells', cells: { oid: 'TOOLONG12' } }] }], reference(), INPUT),
    /OID_TOO_LONG/,
  );
  const positive = compile(
    [row(2, 'AE', 'AE')],
    [{ row: 2, oid: 'AE', kind: 'M', ops: [{ op: 'set_cells', cells: { preText: '统一提示', required: 'true' } }] }],
    reference(),
    INPUT,
  );
  assert.deepEqual(positive.forms[0].fields.map((field) => field.preText), ['统一提示', '统一提示']);
  assert.deepEqual(positive.forms[0].fields.map((field) => field.required), [true, true]);
});

test('kind C without src fails closed; missing reference form fails closed', () => {
  assert.throws(() => compile([row(2, 'AE', 'AE2')], [{ row: 2, oid: 'AE2', kind: 'C', ops: [] }], reference(), INPUT), /RULING_SRC_REQUIRED/);
  assert.throws(() => compile([row(2, 'AE', 'AE2')], [{ row: 2, oid: 'AE2', kind: 'C', src: 'NOPE', ops: [] }], reference(), INPUT), /RULING_SOURCE_MISSING/);
});

test('rows without a ruling default to M (migrate by OID); N requires an explicit ruling', () => {
  const spec = compile([row(2, 'Adverse Event', 'AE')], [], reference(), INPUT);
  assert.deepEqual(spec.forms[0].fields.map((field) => field.oid), ['AETERM', 'AESTDT']);
  const explicitN = compile([row(3, 'Demography', 'DM')], [{ row: 3, oid: 'DM', kind: 'N', ops: [] }], reference(), INPUT);
  assert.equal(explicitN.forms[0].fields.length, 0);
});

test('a matrix row whose OID is absent from the reference becomes a new form; explicit M without source fails closed', () => {
  // 无裁决且参考库没有该 OID → 新表单（N，空表，网格经 visitFolderMap 落位）。
  const newForm = compile([row(2, 'Demography', 'DM')], [], reference(), INPUT);
  assert.deepEqual(newForm.forms[0], { oid: 'DM', name: 'Demography', active: true, fields: [] });
  // 显式 kind=M 但参考库没有该 OID → fail-closed。
  assert.throws(
    () => compile([row(2, 'Demography', 'DM')], [{ row: 2, oid: 'DM', kind: 'M', ops: [] }], reference(), INPUT),
    /RULING_SOURCE_MISSING/,
  );
});

test('new OIDs longer than 8 characters fail closed with OID_TOO_LONG', () => {
  assert.throws(
    () => compile([row(2, 'Demography', 'DM')], [{ row: 2, oid: 'TOOLONG12', kind: 'N', ops: [] }], null, INPUT),
    /OID_TOO_LONG/,
  );
  assert.throws(
    () => compile([row(2, 'Demography', 'DM')], [{ row: 2, oid: 'LONGOID12', kind: 'C', src: 'AE', ops: [] }], reference(), INPUT),
    /OID_TOO_LONG/,
  );
});

test('drop_rows rulings remove matrix rows before compilation', () => {
  const spec = compile(
    [row(2, 'AE', 'AE'), row(3, 'DM', 'DM')],
    [{ row: 2, oid: 'AE', kind: 'N', ops: [{ op: 'drop_rows', rows: [3] }] }],
    null,
    INPUT,
  );
  assert.deepEqual(spec.forms.map((form) => form.oid), ['AE']);
});

test('folders stay flat with visit-code OIDs and rave draft conventions apply at the end', () => {
  const spec = compile([row(2, 'AE', 'AE', ['Screening', 'Baseline'])], [{ row: 2, oid: 'AE', kind: 'N', ops: [] }], null, INPUT);
  assert.deepEqual(spec.folders, [{ oid: 'SCREENIN', name: 'Screening' }, { oid: 'BASELINE', name: 'Baseline' }]);
  // rave 收尾：draft 逻辑最小集 + 两矩阵 + 草稿命名（默认今天）。
  assert.deepEqual(spec.draftMeta.logic.checks.map((check) => check.oid), ['CF_DRV_USUBJID', 'Set_Subject_Name']);
  assert.deepEqual(spec.matrices.map((matrix) => matrix.oid), ['ALL_CRF', 'U_CRF']);
  assert.equal(spec.draftName, 'DEV_DEMO_V1_16Dec2026');
  // 访视计数进入 draftMeta（来自真实 Matrix 访视标记）。
  assert.deepEqual(spec.draftMeta.formVisitCounts, { AE: 2 });
  // K5 人工语义：U_CRF 表单集合与 ALL_CRF 相同，单点落位=首夹列。
  assert.deepEqual(spec.matrices[1].formOids, ['AE']);
  assert.equal(spec.matrices[1].placement, 'single-first-folder');
});

test('kernel full mode with logic-bearing reference throws LOGIC_MIGRATION_NOT_IMPLEMENTED (c/G1)', () => {
  // 守卫在内核：full＋带逻辑参考库直接抛（附计数），不产出。
  assert.throws(
    () => compile([row(2, 'Adverse Event', 'AE')], [], reference(), { ...INPUT, logicMode: 'full' }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return /LOGIC_MIGRATION_NOT_IMPLEMENTED/.test(message) && /checks=1/.test(message);
    },
  );
});

test('draft mode with logic-bearing reference records counts in notes (G2)', () => {
  const spec = compile([row(2, 'Adverse Event', 'AE')], [], reference(), { ...INPUT, logicMode: 'draft' });
  assert.ok(
    (spec.notes ?? []).some((note) => note === 'logic layer not carried (draft convention): checks=1, derivations=0, customFunctions=0'),
  );
});

test('full mode with empty-logic reference is a pure clone: controls and texts untouched (c)', () => {
  const ref = reference();
  ref.draftMeta.logic = { checks: [], derivations: [], customFunctions: [], coderTerms: [], labMappings: [], emailAlerts: [] };
  ref.forms[0].fields[0].controlType = 'Dynamic SearchList';
  ref.forms[0].fields[0].headerText = 'keep me';
  const spec = compile([row(2, 'Adverse Event', 'AE')], [], ref, { ...INPUT, logicMode: 'full' });
  assert.equal(spec.forms[0].fields[0].controlType, 'Dynamic SearchList');
  assert.equal(spec.forms[0].fields[0].headerText, 'keep me');
  assert.equal(spec.forms[0].oid, 'AE');
  assert.equal(spec.matrices[0].oid, 'ALL_CRF');
  assert.equal(spec.draftName, 'DEV_DEMO_V1_16Dec2026');
  assert.equal(spec.draftMeta.logic.checks.length, 0);
});

test('reconcile structural compile (G3): compiles against logic-bearing reference without touching logic', () => {
  const ref = reference(); // 带 checks=[BUSINESS]
  ref.forms[0].fields[0].controlType = 'Dynamic SearchList'; // structural 不做控件降级
  const compiled = compile([row(2, 'Adverse Event', 'AE')], [], ref, {
    project: 'DEMO', logicMode: 'full', edcFamily: 'rave', structural: true,
  });
  assert.equal(compiled.forms[0].fields[0].controlType, 'Dynamic SearchList');
  assert.equal(compiled.draftMeta.logic.checks.length, 0);
  assert.equal(compiled.notes, undefined);
  assert.equal(compiled.draftName, '');
  // 该路径可安全用于对账：结构层齐备且不抛。
  assert.equal(compiled.forms.length, 1);
});

test('date contract: non-ISO date fails closed; missing date leaves DraftName empty with note (f)', () => {
  assert.throws(() => compile([row(2, 'AE', 'AE')], [], null, { ...INPUT, date: '16Dec2026' }), /DRAFT_META_INVALID/);
  const noDate = { project: 'DEMO', logicMode: 'draft' as const, edcFamily: 'rave' };
  const spec = compile([row(2, 'AE', 'AE')], [{ row: 2, oid: 'AE', kind: 'N', ops: [] }], null, noDate);
  assert.equal(spec.draftName, '');
  assert.equal(spec.draftMeta.draftDate, '');
  assert.ok((spec.notes ?? []).some((note) => note.includes('DraftName')));
});

// P-25：新表单必须同步落进所有已带网格的 U（Unique）视图——K5 对合规 U 网格 no-op，只写 ALL 会漏出 U_CRF。
test('new forms land in every U view grid, not only ALL (P-25)', () => {
  const ref = reference();
  ref.folders = [{ oid: 'SCR', name: 'Screening' }];
  ref.matrices = [
    { oid: 'ALL_CRF', name: 'All_CRF', formOids: ['AE'], grid: { header: ['Matrix: All_CRF', 'SCR'], rows: [['AE', 'X']] } },
    { oid: 'U_CRF', name: 'Unique_CRF', formOids: ['AE'], placement: 'single-first-folder', grid: { header: ['Matrix: Unique_CRF', 'SCR'], rows: [['AE', 'X']] } },
  ];
  const spec = compile(
    [row(2, 'Adverse Event', 'AE'), row(3, 'Demography', 'DM', ['Screening'])],
    [],
    ref,
    { ...INPUT, visitFolderMap: { Screening: 'SCR' } },
  );
  const all = spec.matrices.find((matrix) => matrix.oid === 'ALL_CRF')!;
  const unique = spec.matrices.find((matrix) => matrix.oid === 'U_CRF')!;
  assert.deepEqual(all.grid!.rows.at(-1), ['DM', 'X']);
  // 修复前：新表单只追加进 ALL，合规 U 网格被 K5 原样保留，DM 漏出 U_CRF。
  assert.deepEqual(unique.grid!.rows.at(-1), ['DM', 'X']);
  assert.deepEqual(unique.formOids, ['AE', 'DM']);
  // K5 对合规 U 网格 no-op：网格不被重建，仍带参考库表头。
  assert.deepEqual(unique.grid!.header, ['Matrix: Unique_CRF', 'SCR']);
});
