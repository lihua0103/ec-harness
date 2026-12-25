/** 七条经验规则各一例 + 非 rave 族不应用 rave 专属规则（族收窄合同）。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyConventions, draftNameOf, ruleById, folderOidOf } from '../src/kernel/conventions.ts';
import type { BuildSpec } from '../src/model/build-spec.ts';

function spec(overrides: Partial<BuildSpec>): BuildSpec {
  return {
    project: 'DEMO',
    draftName: '',
    logicMode: 'draft',
    edcFamily: 'rave',
    forms: [{
      oid: 'AE', name: 'Adverse Event', active: true,
      fields: [{
        oid: 'AETERM', variableOid: 'AETERM', preText: '不良事件名称', sasLabel: '', headerText: '标题', helpText: '帮助',
        controlType: 'Text', dataFormat: '',
      }],
    }],
    folders: [],
    matrices: [],
    dictionaries: [{ name: 'YESNO', entries: [{ codedData: 'Y', ordinal: 1, userDataString: '是', specify: true }, { codedData: 'N', ordinal: 2, userDataString: '否', specify: false }] }],
    draftMeta: { draftVersion: '1', draftDate: '2026-12-16', logic: { checks: [{ oid: 'BUSINESS_CHECK' }], derivations: [], customFunctions: [], coderTerms: ['T1'], labMappings: ['L1'], emailAlerts: ['E1'] }, formVisitCounts: {} },
    ...overrides,
  };
}

test('K1 logic-draft: rave draft collapses logic layer to the system-level minimal set', () => {
  const result = ruleById('logic-draft').apply(spec({}));
  assert.deepEqual(result.draftMeta.logic.checks.map((c) => c.oid), ['CF_DRV_USUBJID', 'Set_Subject_Name']);
  assert.deepEqual(result.draftMeta.logic.derivations.map((d) => d.oid), ['DRV_NOW']);
  assert.deepEqual(result.draftMeta.logic.customFunctions.map((f) => f.oid), ['C_DRV_USUBJID']);
  assert.deepEqual(result.draftMeta.logic.coderTerms, []);
  assert.deepEqual(result.draftMeta.logic.labMappings, []);
  assert.deepEqual(result.draftMeta.logic.emailAlerts, []);
  const full = ruleById('logic-draft').apply(spec({ logicMode: 'full' }));
  assert.deepEqual(full.draftMeta.logic.checks.map((c) => c.oid), ['BUSINESS_CHECK']);
});

test('K2 pretext-only: HeaderText and HelpText emptied, PreText kept', () => {
  const result = ruleById('pretext-only').apply(spec({}));
  assert.equal(result.forms[0].fields[0].preText, '不良事件名称');
  assert.equal(result.forms[0].fields[0].headerText, '');
  assert.equal(result.forms[0].fields[0].helpText, '');
});

test('K3 conventional-controls: dynamic controls degrade to LongText with pending-review note', () => {
  const dynamic = spec({});
  dynamic.forms[0].fields.push({
    oid: 'DMSEARCH', variableOid: 'DMSEARCH', preText: '中心', sasLabel: '', headerText: '', helpText: '',
    controlType: 'DynamicSearchList', dataFormat: '',
  });
  const result = ruleById('conventional-controls').apply(dynamic);
  assert.equal(result.forms[0].fields[1].controlType, 'LongText');
  assert.equal(result.forms[0].fields[1].helpNote, 'NOTE: to be configured as DynamicSearchList in Rave Studio (pending manual review)');
  assert.equal(result.forms[0].fields[0].controlType, 'Text');
});

test('K4 other-paired: dictionary Specify flags forced false', () => {
  const result = ruleById('other-paired').apply(spec({}));
  assert.ok(result.dictionaries[0].entries.every((entry) => entry.specify === false));
});

test('K5 two-matrices: U_CRF mirrors the ALL_CRF form set with single-first-folder placement; existing pair is no-op', () => {
  const counted = spec({
    forms: [
      { oid: 'AE', name: 'AE', active: true, fields: [] },
      { oid: 'VS', name: 'VS', active: true, fields: [] },
      { oid: 'PE', name: 'PE', active: true, fields: [] },
    ],
  });
  counted.draftMeta.formVisitCounts = { AE: 1, VS: 2, PE: 1 };
  const result = ruleById('two-matrices').apply(counted);
  // (d) 命名按规范 K5：All_CRF（OID=ALL_CRF）＋Unique_CRF（OID=U_CRF）。
  assert.deepEqual(result.matrices[0], { oid: 'ALL_CRF', name: 'All_CRF', formOids: ['AE', 'VS', 'PE'] });
  // 人工语义（2026-12-16 实测）：U_CRF 表单集合与 ALL_CRF 完全相同，单点落位=首个夹列。
  // 无 ALL 网格表头（合成路径）时表头由文件夹清单合成（本例无文件夹）。
  assert.deepEqual(result.matrices[1], {
    oid: 'U_CRF', name: 'Unique_CRF', formOids: ['AE', 'VS', 'PE'], placement: 'single-first-folder',
    grid: { header: ['Matrix: Unique_CRF'], rows: [['AE'], ['VS'], ['PE']] },
  });
  // 已带 ALL+U 矩阵（如真实导出解析所得）以文件为准：no-op（U 网格合规：每行恰一个 X）。
  const fromFile = spec({});
  fromFile.matrices = [
    { oid: 'ALL_CRF', name: 'All_CRF', formOids: ['AE'], grid: { header: ['Matrix: All_CRF', 'SUBJ'], rows: [['AE', 'X']] } },
    { oid: 'U_CRF', name: 'U_CRF', formOids: ['AE'], grid: { header: ['Matrix: U_CRF', 'SUBJ'], rows: [['AE', 'X']] } },
    { oid: 'AE', name: 'AddMatrix_AE', formOids: ['AE'] },
  ];
  assert.deepEqual(ruleById('two-matrices').apply(structuredClone(fromFile)).matrices, fromFile.matrices);
});

test('K6 draft-naming: DEV_<project>_V<version>_<DDMonYYYY>; invalid date keeps original', () => {
  assert.equal(draftNameOf('DEMO', '1', '2026-12-16'), 'DEV_DEMO_V1_16Dec2026');
  const named = ruleById('draft-naming').apply(spec({ draftName: 'placeholder' }));
  assert.equal(named.draftName, 'DEV_DEMO_V1_16Dec2026');
  const badDate = ruleById('draft-naming').apply(spec({ draftName: 'placeholder', draftMeta: { draftVersion: '2', draftDate: '16/12/2026', logic: { checks: [], derivations: [], customFunctions: [], coderTerms: [], labMappings: [], emailAlerts: [] }, formVisitCounts: {} } }));
  assert.equal(badDate.draftName, 'placeholder');
});

test('K6 draft-naming: project/draftVersion outside the token whitelist fail closed', () => {
  assert.throws(() => draftNameOf('项目A', '1', '2026-12-16'), /DRAFT_META_INVALID/);
  assert.throws(() => draftNameOf('DEMO', '1; DROP', '2026-12-16'), /DRAFT_META_INVALID/);
  assert.throws(() => ruleById('draft-naming').apply(spec({ project: 'a/b' })), /DRAFT_META_INVALID/);
  assert.equal(draftNameOf('DEMO-1', '2_x', '2026-12-16'), 'DEV_DEMO-1_V2_x_16Dec2026');
});

test('K7 conventional-structure: uppercase form OIDs, flat visit-code folders, units stay on fields', () => {
  const messy = spec({});
  messy.forms[0].oid = 'ae1';
  messy.forms[0].fields[0].dictionary = 'UNIT_weight';
  messy.forms[0].fields[0].unit = 'kg';
  messy.folders.push({ oid: 'TOOLONGFOLDER', name: 'Screening!' });
  const result = ruleById('conventional-structure').apply(messy);
  assert.equal(result.forms[0].oid, 'AE1');
  assert.equal(result.forms[0].fields[0].dictionary, undefined);
  assert.equal(result.forms[0].fields[0].unit, 'kg');
  assert.equal(result.folders[0].oid, 'SCREENIN');
});

test('K7 form OID normalization follows ^[A-Z][A-Z0-9]{0,7}$ and keeps numeric suffixes', () => {
  const numeric = spec({});
  numeric.forms = [
    { ...numeric.forms[0], oid: 'lb10' },
    { ...numeric.forms[0], oid: 'pr_4' },
    { ...numeric.forms[0], oid: '1vs2' },
  ];
  const result = ruleById('conventional-structure').apply(numeric);
  assert.deepEqual(result.forms.map((form) => form.oid), ['LB10', 'PR4', 'VS2']);
});

test('K7 idempotence: folder OIDs already visit-code shaped are kept as-is (real exports)', () => {
  const shaped = spec({});
  shaped.folders.push({ oid: 'AE', name: 'Adverse Event' }, { oid: 'C1D1', name: 'C1D1' });
  const once = ruleById('conventional-structure').apply(structuredClone(shaped));
  assert.deepEqual(once.folders, shaped.folders);
  const twice = ruleById('conventional-structure').apply(once);
  assert.deepEqual(twice.folders, shaped.folders);
});

test('K5 no-op: a spec already carrying ALL*+U* matrices from a real export is left untouched', () => {
  const fromFile = spec({});
  fromFile.matrices = [
    { oid: 'ALL_CRF', name: 'All_CRF', formOids: ['AE'], grid: { header: ['Matrix: All_CRF', 'SUBJ'], rows: [['AE', 'X']] } },
    { oid: 'U_CRF', name: 'U_CRF', formOids: ['AE'], grid: { header: ['Matrix: U_CRF', 'SUBJ'], rows: [['AE', 'X']] } },
    { oid: 'AE', name: 'AddMatrix_AE', formOids: ['AE'] },
  ];
  const result = ruleById('two-matrices').apply(structuredClone(fromFile));
  assert.deepEqual(result.matrices, fromFile.matrices);
});

test('K5 rebuilds the UCRF grid when U is declared without grid (draft04_conv case, E4)', () => {
  const fromFile = spec({
    forms: [
      { oid: 'AE', name: 'AE', active: true, fields: [] },
      { oid: 'VS', name: 'VS', active: true, fields: [] },
    ],
  });
  fromFile.matrices = [
    { oid: 'ALL_CRF', name: 'All_CRF', formOids: ['AE', 'VS'] },
    { oid: 'U_CRF', name: 'U_CRF', formOids: [], gridMissing: true },
  ];
  const result = ruleById('two-matrices').apply(structuredClone(fromFile));
  // U_CRF（仅声明无网格）视为缺失：照常构建 UCRF 网格，全部表单＋单点落位；原 gridMissing 声明被替换。
  assert.deepEqual(result.matrices, [
    { oid: 'ALL_CRF', name: 'All_CRF', formOids: ['AE', 'VS'] },
    {
      oid: 'U_CRF', name: 'Unique_CRF', formOids: ['AE', 'VS'], placement: 'single-first-folder',
      grid: { header: ['Matrix: Unique_CRF'], rows: [['AE'], ['VS']] },
    },
  ]);
  assert.ok(result.matrices.every((matrix) => !matrix.gridMissing));
});

test('K2 migrates HeaderText into empty PreText; both-empty fields recorded in notes (a)', () => {
  const s = spec({});
  s.forms[0].fields = [
    { oid: 'F1', variableOid: 'F1', preText: '', sasLabel: '', headerText: 'X', helpText: '', controlType: 'Text', dataFormat: '' },
    { oid: 'F2', variableOid: 'F2', preText: '', sasLabel: '', headerText: '', helpText: '', controlType: 'Text', dataFormat: '' },
    { oid: 'F3', variableOid: 'F3', preText: 'kept', sasLabel: '', headerText: 'old', helpText: '', controlType: 'Text', dataFormat: '' },
  ];
  const result = ruleById('pretext-only').apply(s);
  const [f1, f2, f3] = result.forms[0].fields;
  assert.equal(f1.preText, 'X');
  assert.equal(f1.headerText, '');
  assert.equal(f2.preText, '');
  assert.equal(f3.preText, 'kept');
  assert.equal(f3.headerText, '');
  // 两者都空 → 不造标签，OID 记入 notes。
  assert.ok((result.notes ?? []).some((note) => note.includes('AE.F2') && note.includes('1 个字段')));
  assert.ok(!(result.notes ?? []).some((note) => note.includes('AE.F1')));
});

test('family narrowing: rave-only rules are not applied to other families', () => {
  const result = applyConventions(spec({ logicMode: 'draft', draftName: 'placeholder' }), 'zelta');
  // logic-draft / pretext-only / other-paired / two-matrices 都是 rave 专属，不生效。
  assert.deepEqual(result.draftMeta.logic.checks.map((c) => c.oid), ['BUSINESS_CHECK']);
  assert.equal(result.forms[0].fields[0].headerText, '标题');
  assert.equal(result.dictionaries[0].entries[0].specify, true);
  // 通用规则（conventional-controls/draft-naming/conventional-structure）照常生效。
  assert.equal(result.draftName, 'DEV_DEMO_V1_16Dec2026');
});

test('folder OID helper truncates to 8 chars and dedupes with numeric suffix', () => {
  const taken = new Set<string>();
  assert.equal(folderOidOf('Screening', taken), 'SCREENIN');
  assert.equal(folderOidOf('Screening', taken), 'SCREENI1');
});

// P-28：DDMonYYYY 的 DD 保留两位（benchmark-dimensions 按 \d{2} 判定），且按真实日历校验。
test('K6 two-digit day: leading zero kept; pseudo dates keep original (P-28)', () => {
  assert.equal(draftNameOf('DEMO', '1', '2026-01-05'), 'DEV_DEMO_V1_05Jan2026');
  assert.equal(draftNameOf('DEMO', '1', '2026-12-16'), 'DEV_DEMO_V1_16Dec2026');
  // 不存在的日/月组合不造名（返回空串=保持原 draftName）。
  assert.equal(draftNameOf('DEMO', '1', '2026-02-30'), '');
  assert.equal(draftNameOf('DEMO', '1', '2026-04-31'), '');
  assert.equal(draftNameOf('DEMO', '1', '2025-02-29'), '');
  // 闰年真实存在的日期放行。
  assert.equal(draftNameOf('DEMO', '1', '2024-02-29'), 'DEV_DEMO_V1_29Feb2024');
});

// P-19：K7 改 OID 必须同步重写所有引用结构（矩阵 formOids＋网格首列/夹列、folderRows 首列、formVisitCounts 键）。
test('K7 syncs every structure referencing form/folder OIDs (P-19)', () => {
  const messy = spec({});
  messy.forms[0].oid = 'ae1';
  messy.forms.push({ ...messy.forms[0], oid: 'VS2', fields: [] });
  messy.folders.push({ oid: 'SCREENING_VISIT', name: 'Screening' });
  messy.matrices = [
    { oid: 'ALL_CRF', name: 'All_CRF', formOids: ['ae1', 'VS2'] },
    {
      oid: 'U_CRF', name: 'Unique_CRF', formOids: ['ae1', 'VS2'], placement: 'single-first-folder',
      grid: { header: ['Matrix: Unique_CRF', 'SCREENING_VISIT'], rows: [['ae1', 'X'], ['VS2', 'X']] },
    },
  ];
  messy.folderRows = [['SCREENING_VISIT', '1', 'Screening']];
  messy.draftMeta.formVisitCounts = { ae1: 2, VS2: 1 };
  const result = ruleById('conventional-structure').apply(messy);
  assert.equal(result.forms[0].oid, 'AE1');
  assert.deepEqual(result.matrices[0].formOids, ['AE1', 'VS2']);
  assert.deepEqual(result.matrices[1].formOids, ['AE1', 'VS2']);
  assert.deepEqual(result.matrices[1].grid!.header, ['Matrix: Unique_CRF', 'SCREENIN']);
  assert.deepEqual(result.matrices[1].grid!.rows, [['AE1', 'X'], ['VS2', 'X']]);
  assert.deepEqual(result.folderRows, [['SCREENIN', '1', 'Screening']]);
  assert.deepEqual(result.draftMeta.formVisitCounts, { AE1: 2, VS2: 1 });
  // 幂等：同步后的 OID 已达标，再跑一遍不变。
  const twice = ruleById('conventional-structure').apply(structuredClone(result));
  assert.deepEqual(twice.matrices, result.matrices);
});

// P-19：归一化后空 OID 或跨表单撞 OID 直接 fail-closed，不静默合并。
test('K7 fails closed on empty or colliding normalized form OIDs (P-19)', () => {
  const empty = spec({});
  empty.forms[0].oid = '123';
  assert.throws(() => ruleById('conventional-structure').apply(empty), /OID_EMPTY/);
  const colliding = spec({});
  colliding.forms.push({ ...colliding.forms[0], oid: 'vs_1', fields: [] });
  colliding.forms[0].oid = 'VS1';
  assert.throws(() => ruleById('conventional-structure').apply(colliding), /FORM_OID_NOT_UNIQUE/);
});
