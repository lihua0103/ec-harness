/** R5/R7 生成侧整改回归：阻断级诊断（Related Field 丢失/逻辑退化/Dynamic 越枚举、
 *  ManualReview 字段级方案条款混入 listing 页）、页义与种子、SKILL 文本口径一致。全部合成夹具，无项目答案。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from '@deepseek-ai/cordis';
import {
  validateCrossFieldRule, validateDynamic, validateManualReviewListingLevel, isBlockingIssue, normalizeFieldRef,
  DYNAMIC_TYPES, SUBJECT_STATUS_DYNAMIC_TYPE, PARTICIPANT_STATUS_DYNAMIC_TYPE_ALIAS, SUBJECT_STATUS_SHEET_NAME,
  type CrossFieldRule, type DynamicSpec,
} from '../src/rules.js';
import { dvpSeeds } from '../src/knowledge-seeds.js';
import { apply } from '../src/index.ts';

const baseRule = (): CrossFieldRule => ({
  id: 'EC-001', changeMark: null, visits: 'V1', formName: 'EX', targetField: 'EXENDAT',
  relatedFields: ['EXSTART'], queryType: 'Date', discrepancyText: 'End precedes start.',
  logic: 'fire when EXENDAT < EXSTART', issues: [],
});
const baseDynamic = (): DynamicSpec => ({
  id: 'DY-001', changeMark: null, formName: 'VS', fieldName: 'VSPOS', type: 'Dynamic Field',
  discrepancyText: 'Check position.', issues: [],
});

test('R5 阻断：Related Field 丢失/逻辑退化判阻断，合法单字段不误杀', () => {
  assert.deepEqual(validateCrossFieldRule(baseRule()), []);
  const lostRelated = validateCrossFieldRule({ ...baseRule(), relatedFields: [], logic: 'fire when EXENDAT < EXSTART' });
  assert.ok(lostRelated.includes('RELATED_FIELDS_REQUIRED:EXSTART'));
  assert.ok(lostRelated.some(isBlockingIssue));
  // 日期窗口退化为单字段 missing 且引用非 targetField 字段
  const degraded = validateCrossFieldRule({ ...baseRule(), relatedFields: [], logic: 'fire when EX.EXDAT is not missing' });
  assert.ok(degraded.includes('RELATED_FIELDS_REQUIRED:EX.EXDAT'));
  // 字段引用归一：点号/空格/大小写差异视为同一字段
  assert.equal(normalizeFieldRef('AE.END_DATE'), normalizeFieldRef('ae end date'));
  // 合法单字段规则（Logic 只引用 targetField）不要求 relatedFields
  assert.deepEqual(validateCrossFieldRule({ ...baseRule(), relatedFields: [], logic: 'fire when EXENDAT > 0' }), []);
  // 自由文本/无法解析逻辑 → LOGIC_NOT_STRUCTURED 阻断
  const freeform = validateCrossFieldRule({ ...baseRule(), logic: 'review the date window manually' });
  assert.ok(freeform.some((issue) => issue.startsWith('LOGIC_NOT_STRUCTURED:')));
  assert.ok(freeform.some(isBlockingIssue));
  // 非阻断诊断不被误判为阻断
  assert.equal(isBlockingIssue('MISSING_DISCREPANCY_TEXT'), false);
  assert.equal(isBlockingIssue('QUERY_TYPE_UNRECOGNIZED:Numeric'), false);
});

test('R5/R7 阻断：Dynamic Rave 8 枚举含 Subject Status 合法，Participant Status 按越枚举阻断，不判 Subject Status 混淆', () => {
  for (const type of DYNAMIC_TYPES) {
    assert.equal(validateDynamic({ ...baseDynamic(), type }).some(isBlockingIssue), false, `合法枚举不得阻断：${type}`);
  }
  assert.equal(SUBJECT_STATUS_DYNAMIC_TYPE, 'Subject Status');
  assert.equal(PARTICIPANT_STATUS_DYNAMIC_TYPE_ALIAS, 'Participant Status');
  assert.equal(SUBJECT_STATUS_SHEET_NAME, 'Subject Status');
  assert.ok(DYNAMIC_TYPES.includes('Subject Status'));
  assert.equal(DYNAMIC_TYPES.includes('Participant Status' as never), false);
  assert.deepEqual(validateDynamic({ ...baseDynamic(), type: 'Subject Status' }), [], 'Subject Status 是 Rave 实物合法枚举，不得判混淆');
  const participant = validateDynamic({ ...baseDynamic(), type: 'Participant Status' });
  assert.ok(participant.includes('DYNAMIC_TYPE_UNRECOGNIZED:Participant Status'));
  assert.ok(participant.some(isBlockingIssue));
  const outOfEnum = validateDynamic({ ...baseDynamic(), type: 'Require' });
  assert.ok(outOfEnum.includes('DYNAMIC_TYPE_UNRECOGNIZED:Require'));
  assert.ok(outOfEnum.some(isBlockingIssue));
  // 适配器维度：其他 EDC 传入自身词表时允许其本地词（如 Participant Status）
  assert.deepEqual(validateDynamic({ ...baseDynamic(), type: 'Participant Status' }, ['Participant Status']), []);
});

test('R7 阻断：ManualReview 字段级方案条款行判阻断，listing 级行（LISTING_* / All field / Raw data）放行', () => {
  const fieldLevel = validateManualReviewListingLevel({
    id: 'MR-001', relatedFields: 'AE.AESER',
    reportDescription: '方案§10.2.2：严重不良事件获知后 24 小时内填写报告表，人工核对一致性。',
    discrepancyText: 'SAE 报告时限需人工核对。', logic: '',
  });
  assert.ok(fieldLevel.includes('MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING:MR-001'));
  assert.ok(fieldLevel.some(isBlockingIssue));
  // 单字段点号引用即字段级特征（即使编号不是 MR-xxx）
  assert.ok(validateManualReviewListingLevel({
    id: 'CHK-01', relatedFields: 'AE.AESER', reportDescription: '字段级核对。', discrepancyText: '请核实。', logic: '',
  }).some((i) => i.startsWith('MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING:')));
  // 方案章节条款引用同样判字段级
  assert.ok(validateManualReviewListingLevel({
    id: 'ITEM-01', relatedFields: 'AE Term', reportDescription: '方案§5.1：核对报告时限。', discrepancyText: '请核实。', logic: '',
  }).some((i) => i.startsWith('MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING:')));
  // listing 级正例放行：LISTING_* 编号 + 表单名 All field + Logic Raw data
  assert.deepEqual(validateManualReviewListingLevel({
    id: 'LISTING_XX_01', relatedFields: '某表单\nAll field',
    reportDescription: '1.核查异常描述是否合理。', discrepancyText: '异常描述不合理，请核查。', logic: 'Raw data\n字段A=字段B',
  }), []);
  // 无 listing 编号但含 Rawdata / All field 语义同样放行
  assert.deepEqual(validateManualReviewListingLevel({
    id: 'CHK-02', relatedFields: '实验室检查\nAll field', reportDescription: '审阅 Data listing。',
    discrepancyText: '记录不一致，请核查。', logic: 'Rawdata',
  }), []);
});

test('知识种子：Dynamic Rave 8 枚举（Subject Status 合法、适配器口径）；ManualReview listing 级可执行清单', () => {
  const dynamicSeed = dvpSeeds.find((seed) => seed.knowledgeId === 'dm-dvp.dynamic.type-map');
  assert.ok(dynamicSeed, '缺少 dynamic.type-map 种子');
  for (const enumValue of DYNAMIC_TYPES) {
    assert.ok(dynamicSeed.abstraction.method.includes(enumValue), `Dynamic 映射种子缺少枚举：${enumValue}`);
  }
  for (const phrase of ['设置字段可见/设置字段可编辑→Dynamic Field', '设置表单可见/页可见→Dynamic Page', '设置受试者状态→Subject Status', '新增访视/新增事件→Add Event', 'Subject Status 是 Rave 模板的合法登记值', '多 EDC 词形差异由适配器维度表达']) {
    assert.ok(dynamicSeed.abstraction.method.includes(phrase), `Dynamic 映射种子缺少：${phrase}`);
  }
  assert.equal(dynamicSeed.abstraction.method.includes('不得把 Subject Status 写进 Dynamic 页 Type 列'), false, '不得再把 Subject Status 判为混用');
  for (const phrase of [
    '全类别覆盖纪律', 'Derivation 承载自动填充/默认值/计算派生类', 'Dynamic Visit 承载访视排程/事件排程类',
    '把全部动态规则都写成 Dynamic Field 单一类', '覆盖缩量缺陷',
  ]) {
    assert.ok(dynamicSeed.abstraction.method.includes(phrase), `Dynamic 映射种子缺少全类别覆盖口径：${phrase}`);
  }
  assert.equal(dynamicSeed.abstraction.version, '1.3.0');
  const queryTypeSeed = dvpSeeds.find((seed) => seed.knowledgeId === 'dm-dvp.conventions.querytype-vocab');
  assert.ok(queryTypeSeed, '缺少 querytype-vocab 种子');
  for (const phrase of [
    '整列不得留空', '每行必填', '禁止把多条件逻辑退化成单字段 is [not] missing', '逻辑退化缺陷',
  ]) {
    assert.ok(queryTypeSeed.abstraction.method.includes(phrase), `Query Type 种子缺少必填/逻辑退化口径：${phrase}`);
  }
  assert.equal(queryTypeSeed.abstraction.version, '1.2.0');
  const manualSeed = dvpSeeds.find((seed) => seed.knowledgeId === 'dm-dvp.manualreview.atom-structure');
  assert.ok(manualSeed, '缺少 manualreview.atom-structure 种子');
  for (const phrase of [
    '一行对应一个表单主题', '编号列出若干原子核查项', '不把同一表单的多个审阅事项拆成多行独立审阅事项',
    'listing 级审阅', '字段级审阅', 'LISTING_<表单或主题缩写>_<序号>', 'All field', 'Raw data（或 Rawdata）',
    'MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING',
  ]) {
    assert.ok(manualSeed.abstraction.method.includes(phrase), `ManualReview 种子缺少：${phrase}`);
  }
  for (const phrase of [
    '全量覆盖与范围保真纪律', '必须覆盖 ALS/方案全部 ManualReview 主题与条目', '不得无证据收窄到个别访视', '范围失真缺陷',
  ]) {
    assert.ok(manualSeed.abstraction.method.includes(phrase), `ManualReview 种子缺少全量覆盖口径：${phrase}`);
  }
  assert.equal(manualSeed.abstraction.version, '1.3.0');
});

test('SKILL 文本：ManualReview 页义统一、EditChecks 保留 Related Field 与日期窗口不退化、Dynamic 映射与术语区分', () => {
  const skills: Array<{ name: string; content: string }> = [];
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
    },
    effect: () => {},
    inject: () => {},
    skills: { register: (skill: { name: string; content: string }) => { skills.push(skill); return () => {}; } },
    tools: { register: () => {} },
  };
  apply(ctx as unknown as Context);
  const content = skills.find((entry) => entry.name === 'dm-dvp')?.content ?? '';
  assert.ok(content.length > 0, 'apply 必须注册 dm-dvp 技能');
  for (const phrase of [
    'RELATED_FIELDS_REQUIRED',
    'LOGIC_NOT_STRUCTURED',
    'DYNAMIC_TYPE_UNRECOGNIZED',
    'MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING',
    'Related Field 列保留源规则原始关联字段值',
    '日期窗口/时序/跨字段逻辑必须保留完整结构化比较',
    '一行对应一个表单主题，正文用编号列出若干原子核查项',
    'listing 级审阅（Raw data / Data listing）与字段级审阅不混写',
    'LISTING_<表单或主题缩写>_<序号>',
    'All field',
    'Raw data（或 Rawdata）',
    '设置受试者状态→Subject Status',
    '新增访视/事件→Add Event',
    'Subject Status 是合法枚举',
    'Query Type 必填，严禁留空',
    '取值限 Date | Custom | Missing | Range',
    '禁止把多条件逻辑简化成单字段 is [not] missing',
    'Visits Applied To 保持 All 或完整适用访视集合，不得无依据收窄',
    '不得只写 Dynamic Field',
  ]) {
    assert.ok(content.includes(phrase), `skill 正文缺少 R5/R7 口径：${phrase}`);
  }
  // Query Type 枚举与 rules.ts QUERY_TYPES 同口径（四枚举）：不得再写「必要时 Derivation」引导
  //（Dynamic 段的 Derivation 是动态类别名，不在本断言范围）。
  assert.equal(content.includes('必要时 Derivation'), false, 'Query Type 枚举不得引导 Derivation');
  assert.equal(content.includes('ManualReview 以独立审阅事项为单位'), false, 'ManualReview 页义不得再写成独立审阅事项');
  assert.equal(content.includes('DYNAMIC_TYPE_TERM_CONFUSION'), false, '不得再把 Subject Status 判为术语混淆');
  assert.equal(content.includes('设置受试者状态→Participant Status'), false, '不得再把 Participant Status 强推为 Rave Type 词');
});
