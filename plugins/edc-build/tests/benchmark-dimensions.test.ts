/** benchmark-dimensions 维度表测试：全合成 BuildSpec，无任何真实文件测量值。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BENCHMARK_DIMENSIONS } from '../src/kernel/benchmark-dimensions.js';
import type { BuildSpec, DraftLogicSpec, FieldSpec, FormSpec } from '../src/model/build-spec.js';

function field(oid: string, overrides: Partial<FieldSpec> = {}): FieldSpec {
  return {
    oid,
    variableOid: oid,
    preText: 'Was the event recorded?',
    sasLabel: 'Event Recorded',
    headerText: '',
    helpText: '',
    controlType: 'LongText',
    dataFormat: '',
    ...overrides,
  };
}

function form(oid: string, fields: FieldSpec[]): FormSpec {
  return { oid, name: oid, active: true, fields };
}

function fields(count: number, overrides: Partial<FieldSpec> = {}): FieldSpec[] {
  return Array.from({ length: count }, (_, i) => field(`F${i + 1}`, overrides));
}

/** 基准 spec：除字典名外处处合规范（密度 12、双矩阵、draft 逻辑 2/1/1、全空辅助集）。 */
function baseSpec(overrides: Partial<BuildSpec> = {}): BuildSpec {
  return {
    project: 'DEMO',
    draftName: 'DEV_DEMO_V0.1_15Dec2026',
    logicMode: 'draft',
    edcFamily: 'rave',
    forms: [form('AE', fields(12))],
    folders: [{ oid: 'V1', name: 'V1' }],
    matrices: [
      { oid: 'ALL_CRF', name: 'ALL_CRF', formOids: ['AE'] },
      { oid: 'U_CRF', name: 'U_CRF', formOids: ['AE'] },
    ],
    dictionaries: [{ name: 'CLYNNO', entries: [{ codedData: 'Y', ordinal: 1, userDataString: 'Yes', specify: false }] }],
    draftMeta: {
      draftVersion: '0.1',
      draftDate: '2026-12-15',
      logic: {
        checks: [{ oid: 'SYS01' }, { oid: 'SYS02' }],
        derivations: [{ oid: 'DRV01' }],
        customFunctions: [{ oid: 'CF01' }],
        coderTerms: [],
        labMappings: [],
        emailAlerts: [],
      },
      formVisitCounts: { AE: 1 },
    },
    ...overrides,
  };
}

function withLogic(spec: BuildSpec, logic: Partial<DraftLogicSpec>): BuildSpec {
  return { ...spec, draftMeta: { ...spec.draftMeta, logic: { ...spec.draftMeta.logic, ...logic } } };
}

function describeOf(id: string): (spec: BuildSpec) => string {
  const dim = BENCHMARK_DIMENSIONS.find((d) => d.id === id);
  assert.ok(dim, `维度 ${id} 不存在`);
  return dim.describe;
}

const EMPTY_SPEC = baseSpec({ forms: [], folders: [], matrices: [], dictionaries: [] });

test('logic-mode：draft/full 两类', () => {
  const describe = describeOf('logic-mode');
  assert.equal(describe(baseSpec()), 'draft');
  assert.equal(describe(baseSpec({ logicMode: 'full' })), 'full');
  assert.equal(describe(EMPTY_SPEC), 'draft');
});

test('logic-checks-count：阈值 2 两侧＋缺数据', () => {
  const describe = describeOf('logic-checks-count');
  assert.equal(describe(baseSpec()), 'checks=2');
  assert.equal(describe(withLogic(baseSpec(), { checks: [{ oid: 'A' }, { oid: 'B' }, { oid: 'C' }] })), 'checks=3');
  assert.equal(describe(withLogic(baseSpec(), { checks: [{ oid: 'A' }] })), 'checks=1');
  assert.equal(describe(withLogic(EMPTY_SPEC, { checks: [] })), 'checks=0');
});

test('logic-derivations-count：阈值 1 两侧＋缺数据', () => {
  const describe = describeOf('logic-derivations-count');
  assert.equal(describe(baseSpec()), 'derivations=1');
  assert.equal(describe(withLogic(baseSpec(), { derivations: [] })), 'derivations=0');
  assert.equal(describe(withLogic(baseSpec(), { derivations: [{ oid: 'A' }, { oid: 'B' }] })), 'derivations=2');
});

test('logic-custom-functions-count：阈值 1 两侧＋缺数据', () => {
  const describe = describeOf('logic-custom-functions-count');
  assert.equal(describe(baseSpec()), 'customFunctions=1');
  assert.equal(describe(withLogic(baseSpec(), { customFunctions: [] })), 'customFunctions=0');
  assert.equal(describe(withLogic(baseSpec(), { customFunctions: [{ oid: 'A' }, { oid: 'B' }] })), 'customFunctions=2');
});

test('logic-aux-sets-empty：置空 0 与非 0 两侧＋缺数据', () => {
  const describe = describeOf('logic-aux-sets-empty');
  assert.equal(describe(baseSpec()), 'coder=0;lab=0;email=0');
  assert.equal(describe(withLogic(baseSpec(), { coderTerms: ['T1'] })), 'coder=1;lab=0;email=0');
  assert.equal(describe(withLogic(baseSpec(), { labMappings: ['L1'], emailAlerts: ['E1'] })), 'coder=0;lab=1;email=1');
  assert.equal(describe(withLogic(EMPTY_SPEC, { coderTerms: [], labMappings: [], emailAlerts: [] })), 'coder=0;lab=0;email=0');
});

test('pre-text-filled：全填/缺一/空 spec', () => {
  const describe = describeOf('pre-text-filled');
  assert.equal(describe(baseSpec()), 'all-filled');
  assert.equal(describe(baseSpec({ forms: [form('AE', [...fields(11), field('F12', { preText: ' ' })])] })), 'has-empty');
  assert.equal(describe(EMPTY_SPEC), 'no-fields');
});

test('sas-label-fill-rate：95% 阈值两侧＋空 spec', () => {
  const describe = describeOf('sas-label-fill-rate');
  const atThreshold = fields(20).map((f, i) => (i === 19 ? { ...f, sasLabel: '' } : f));
  assert.equal(describe(baseSpec({ forms: [form('AE', atThreshold)] })), '>=95%'); // 19/20
  const belowThreshold = fields(19).map((f, i) => (i === 18 ? { ...f, sasLabel: '' } : f));
  assert.equal(describe(baseSpec({ forms: [form('AE', belowThreshold)] })), '<95%'); // 18/19
  assert.equal(describe(EMPTY_SPEC), 'no-fields');
});

test('header-text-empty：全空/非空/空 spec', () => {
  const describe = describeOf('header-text-empty');
  assert.equal(describe(baseSpec()), 'all-empty');
  assert.equal(describe(baseSpec({ forms: [form('AE', [...fields(11), field('F12', { headerText: 'H' })])] })), 'has-text');
  assert.equal(describe(EMPTY_SPEC), 'no-fields');
});

test('help-text-empty-or-pending：空/允许的 pending 标注/其它内容/空 spec', () => {
  const describe = describeOf('help-text-empty-or-pending');
  assert.equal(describe(baseSpec()), 'empty-or-pending-note');
  const placeholder = field('F1', {
    helpText: 'NOTE: to be configured as DynamicSearchList in Rave Studio (pending manual review)',
  });
  assert.equal(describe(baseSpec({ forms: [form('AE', [...fields(11), placeholder])] })), 'empty-or-pending-note');
  assert.equal(describe(baseSpec({ forms: [form('AE', [...fields(11), field('F12', { helpText: 'see manual' })])] })), 'unexpected-content');
  assert.equal(describe(EMPTY_SPEC), 'no-fields');
});

test('control-types-standard：白名单内/动态组件越界（含排序）/空 spec', () => {
  const describe = describeOf('control-types-standard');
  const mixed = [field('F1', { controlType: 'RadioButton(Vertical)' }), field('F2', { controlType: 'DropDownList' }), field('F3', { controlType: 'DateTime' }), field('F4', { controlType: 'CheckBox' }), field('F5', { controlType: 'Text' })];
  assert.equal(describe(baseSpec({ forms: [form('AE', [...fields(7), ...mixed])] })), 'all-standard');
  assert.equal(describe(baseSpec({ forms: [form('AE', [...fields(11), field('F12', { controlType: 'DynamicSearchList' })])] })), 'non-standard:DynamicSearchList');
  const twoBad = [...fields(10), field('F11', { controlType: 'DynamicSearchList' }), field('F12', { controlType: 'Dynamic Options' })];
  assert.equal(describe(baseSpec({ forms: [form('AE', twoBad)] })), 'non-standard:Dynamic Options|DynamicSearchList');
  assert.equal(describe(EMPTY_SPEC), 'no-fields');
});

test('dictionary-specify-false：全 FALSE/含 TRUE/无码表', () => {
  const describe = describeOf('dictionary-specify-false');
  assert.equal(describe(baseSpec()), 'all-false');
  const withTrue = [{ name: 'CLYNNO', entries: [{ codedData: 'Y', ordinal: 1, userDataString: 'Yes', specify: true }] }];
  assert.equal(describe(baseSpec({ dictionaries: withTrue })), 'has-true:CLYNNO');
  assert.equal(describe(baseSpec({ dictionaries: [] })), 'all-false');
});

test('other-specify-pairing：有配对/缺 OTH 同级字段/无 Other 选项', () => {
  const describe = describeOf('other-specify-pairing');
  const otherDict = { name: 'CLDEMO', entries: [{ codedData: 'OTH', ordinal: 9, userDataString: 'Other', specify: false }] };
  const paired = [field('F1', { dictionary: 'CLDEMO' }), field('F1OTH', { controlType: 'LongText' }), ...fields(3, {})];
  assert.equal(describe(baseSpec({ forms: [form('AE', paired)], dictionaries: [otherDict] })), 'all-paired');
  const unpaired = [field('F1', { dictionary: 'CLDEMO' }), ...fields(3)];
  assert.equal(describe(baseSpec({ forms: [form('AE', unpaired)], dictionaries: [otherDict] })), 'unpaired:AE.F1');
  const otherUppercase = { name: 'CLDEMO', entries: [{ codedData: 'OTH', ordinal: 9, userDataString: 'OTHER', specify: false }] };
  assert.equal(describe(baseSpec({ forms: [form('AE', unpaired)], dictionaries: [otherUppercase] })), 'unpaired:AE.F1');
  assert.equal(describe(baseSpec()), 'all-paired'); // 码表无 Other 选项 → 空满足
});

test('matrices-two-views：双矩阵/缺一/命名不符/Unique_CRF 变体', () => {
  const describe = describeOf('matrices-two-views');
  assert.equal(describe(baseSpec()), 'count=2;all=true;unique=true');
  assert.equal(describe(baseSpec({ matrices: [{ oid: 'ALL_CRF', name: 'ALL_CRF', formOids: ['AE'] }] })), 'count=1;all=true;unique=false');
  assert.equal(
    describe(baseSpec({ matrices: [{ oid: 'M1', name: 'M1', formOids: ['AE'] }, { oid: 'M2', name: 'M2', formOids: ['AE'] }] })),
    'count=2;all=false;unique=false',
  );
  const variant = [{ oid: 'ALL_CRF', name: 'ALL_CRF', formOids: ['AE'] }, { oid: 'XYZ', name: 'Unique_CRF', formOids: ['AE'] }];
  assert.equal(describe(baseSpec({ matrices: variant })), 'count=2;all=true;unique=true');
  assert.equal(describe(baseSpec({ matrices: [] })), 'count=0;all=false;unique=false');
});

test('draft-name-template：匹配模板/项目不符/版本与日期段不符/空项目', () => {
  const describe = describeOf('draft-name-template');
  assert.equal(describe(baseSpec()), 'matches-dev-template');
  assert.equal(describe(baseSpec({ draftName: 'DEV_OTHER_V0.1_15Dec2026' })), 'non-conforming');
  assert.equal(describe(baseSpec({ draftName: 'DEV_DEMO_V0.1_2026-12-15' })), 'non-conforming');
  assert.equal(describe(baseSpec({ project: 'DEMO2', draftName: 'DEV_DEMO2_V0.1_15Dec2026' })), 'matches-dev-template');
});

test('form-oid-format：合规（含序号数字）/小写/数字开头/九位（多违例排序）', () => {
  const describe = describeOf('form-oid-format');
  assert.equal(describe(baseSpec()), 'all-conform');
  const numeric = [form('LB10', fields(12)), form('PR4', fields(12)), form('VS2', fields(12))];
  assert.equal(describe(baseSpec({ forms: numeric })), 'all-conform');
  const bad = [form('ae', fields(12)), form('1AB', fields(12)), form('A12345678', fields(12))];
  assert.equal(describe(baseSpec({ forms: bad })), 'violations:1AB,A12345678,ae');
  assert.equal(describe(baseSpec({ forms: [] })), 'all-conform');
});

test('unit-mode-field-carried：缺省 0/显式 0/非 0', () => {
  const describe = describeOf('unit-mode-field-carried');
  assert.equal(describe(baseSpec()), 'unitDictRows=0');
  assert.equal(describe(baseSpec({ unitDictionaryEntryCount: 0 })), 'unitDictRows=0');
  assert.equal(describe(baseSpec({ unitDictionaryEntryCount: 7 })), 'unitDictRows=7');
});

test('form-field-density：区间两端 10/12 过、9/13 不过、多表排序', () => {
  const describe = describeOf('form-field-density');
  assert.equal(describe(baseSpec({ forms: [form('AE', fields(10))] })), 'all-in-10-12');
  assert.equal(describe(baseSpec({ forms: [form('AE', fields(12))] })), 'all-in-10-12');
  assert.equal(describe(baseSpec({ forms: [form('AE', fields(9))] })), 'out:AE=9');
  assert.equal(describe(baseSpec({ forms: [form('AE', fields(13))] })), 'out:AE=13');
  assert.equal(describe(baseSpec({ forms: [form('SV', fields(8)), form('AE', fields(13))] })), 'out:AE=13;SV=8');
  assert.equal(describe(baseSpec({ forms: [] })), 'all-in-10-12');
});

test('labels-english：全英文/含非 ASCII/空 spec', () => {
  const describe = describeOf('labels-english');
  assert.equal(describe(baseSpec()), 'all-english');
  assert.equal(describe(baseSpec({ forms: [form('AE', [...fields(11), field('F12', { preText: '是否记录？' })])] })), 'non-english-labels');
  assert.equal(describe(baseSpec({ forms: [form('AE', [...fields(11), field('F12', { sasLabel: 'Café' })])] })), 'non-english-labels');
  assert.equal(describe(EMPTY_SPEC), 'all-english');
});

test('yn-question-format：问句/非问句/无 YN 码表', () => {
  const describe = describeOf('yn-question-format');
  const ynDict = { name: 'YN', entries: [{ codedData: 'Y', ordinal: 1, userDataString: 'Yes', specify: false }] };
  assert.equal(describe(baseSpec({ forms: [form('AE', [field('F1', { dictionary: 'YN' }), ...fields(3)])], dictionaries: [ynDict] })), 'all-question-format');
  assert.equal(
    describe(baseSpec({ forms: [form('AE', [field('F1', { dictionary: 'YN', preText: 'Record the event' }), ...fields(3)])], dictionaries: [ynDict] })),
    'violations:AE.F1',
  );
  const nameContainingYn = { name: 'CLYNX', entries: [{ codedData: 'Y', ordinal: 1, userDataString: 'Yes', specify: false }] };
  assert.equal(describe(baseSpec({ dictionaries: [nameContainingYn] })), 'all-question-format'); // \bYN\b 不匹配 CLYNX
  assert.equal(describe(baseSpec({ dictionaries: [] })), 'all-question-format');
});

test('维度表完整性：id 唯一、convention 非空、describe 纯函数（两次调用同结果）', () => {
  const ids = BENCHMARK_DIMENSIONS.map((d) => d.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const dim of BENCHMARK_DIMENSIONS) {
    assert.ok(dim.convention.length > 0, `${dim.id} 缺 convention`);
    assert.equal(dim.describe(baseSpec()), dim.describe(baseSpec()), `${dim.id} 非纯函数`);
  }
});

test('空 spec：每个维度都不抛错且返回非空类别串', () => {
  for (const dim of BENCHMARK_DIMENSIONS) {
    const category = dim.describe(EMPTY_SPEC);
    assert.equal(typeof category, 'string', `${dim.id} 未返回字符串`);
    assert.ok(category.length > 0, `${dim.id} 返回空类别`);
  }
});
