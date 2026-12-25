/** 日期窗口契约测试：DateWindowSpec ↔ logic 双向转换、DateDiffDays 方言、引用收集、渲染与整规则边界用例。
 *  纪律：窗口数值是测试自定的样例值，不是项目常量；用例产物是候选（CANDIDATE），不构成验证证据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLogic, operandText } from '../src/firewhen.js';
import { renderChecks } from '../src/render.js';
import { suggestCases } from '../src/cases.js';
import { validateCrossFieldRule, type CrossFieldRule } from '../src/rules.js';
import { formatDateWindow, parseDateWindow, sameDateWindow, type DateWindowSpec } from '../src/date-window.js';

const SPEC: DateWindowSpec = { start: 'V1.VSDAT', end: 'SV.VISDAT', min: 21, max: 35, minInclusive: true, maxInclusive: true };
const WIN = formatDateWindow(SPEC);

const baseRule = (logic: string, relatedFields: string[] = ['V1.VSDAT']): CrossFieldRule => ({
  id: 'EC-W01', changeMark: null, visits: 'V1', formName: 'SV', targetField: 'SV.VISDAT',
  relatedFields, queryType: 'Date', discrepancyText: 'Visit date out of window.',
  logic, issues: [],
});

function functionLeftText(logic: string): string | null {
  const parsed = parseLogic(logic);
  if (parsed.ast && parsed.ast.kind === 'comparison' && parsed.ast.left.kind === 'function') return operandText(parsed.ast.left);
  return null;
}

test('formatDateWindow ↔ parseDateWindow 往返：开闭四组合', () => {
  for (const minInclusive of [true, false]) {
    for (const maxInclusive of [true, false]) {
      const spec: DateWindowSpec = { start: 'V1.VSDAT', end: 'SV.VISDAT', min: 21, max: 35, minInclusive, maxInclusive };
      const back = parseDateWindow(formatDateWindow(spec));
      assert.ok(back, `应解析出窗口（min=${minInclusive},max=${maxInclusive}）`);
      assert.ok(sameDateWindow(back, spec), '往返应保持逐字段相等');
    }
  }
});

test('parseDateWindow：接受 fire when 前缀、大小写混用与开闭界语义', () => {
  const logic = 'fire when V1.VSDAT is NOT missing AND SV.VISDAT is not missing and '
    + '(DateDiffDays(SV.VISDAT, V1.VSDAT) <= 21 or DateDiffDays(SV.VISDAT, V1.VSDAT) >= 35)';
  assert.deepEqual(parseDateWindow(logic), { start: 'V1.VSDAT', end: 'SV.VISDAT', min: 21, max: 35, minInclusive: false, maxInclusive: false });
});

test('parseDateWindow：多余条件/坏守卫/异目标/尾巴/形状不符一律 null', () => {
  const extra = `${WIN} and A > 1`;
  assert.equal(parseDateWindow(extra), null, '多余第三个合取条件');
  assert.equal(parseDateWindow(`${WIN} and OTHER is not missing`), null, '多余第三条守卫');
  const badGuard = WIN.replace('V1.VSDAT is not missing', 'OTHER is not missing');
  assert.equal(parseDateWindow(badGuard), null, '守卫字段与窗口字段不一致');
  assert.equal(parseDateWindow('(DateDiffDays(SV.VISDAT, V1.VSDAT) < 21 or DateDiffDays(SV.VISDAT, V1.VSDAT) > 35)'), null, '缺非空守卫');
  assert.equal(parseDateWindow('V1.VSDAT is not missing and SV.VISDAT is not missing and DateDiffDays(SV.VISDAT, V1.VSDAT) < 21'), null, '只有下界');
  assert.equal(parseDateWindow('V1.VSDAT is not missing and SV.VISDAT is not missing and (DateDiffDays(SV.VISDAT, V1.VSDAT) < 21 or DateDiffDays(OTHER.FDAT, V1.VSDAT) > 35)'), null, '两组函数参数异目标');
  assert.equal(parseDateWindow(`${WIN} then junk`), null, '逻辑末尾多余内容');
  assert.equal(parseDateWindow('A != B'), null, '普通不等值不是窗口');
  assert.equal(parseDateWindow('A = B'), null, '字段等值不是窗口');
  assert.equal(parseDateWindow('A is missing and SV.VISDAT is not missing and (DateDiffDays(SV.VISDAT, A) < 3 or DateDiffDays(SV.VISDAT, A) > 13)'), null, '缺失守卫（= null）不是非空守卫');
  assert.equal(parseDateWindow('V1.VSDAT is not missing and SV.VISDAT is not missing and (DateDiffDays(SV.VISDAT, V1.VSDAT) < SV.VISDAT or DateDiffDays(SV.VISDAT, V1.VSDAT) > 35)'), null, '边界值必须是数值');
  assert.equal(parseDateWindow('V1.VSDAT is not missing and SV.VISDAT is not missing and (DateDiffDays(SV.VISDAT, V1.VSDAT) = 21 or DateDiffDays(SV.VISDAT, V1.VSDAT) > 35)'), null, '等值比较不构成开区间窗口');
  assert.equal(parseDateWindow('V1.VSDAT is not missing and SV.VISDAT is not missing and (DateDiffDays(TODAY(), V1.VSDAT) < 3 or DateDiffDays(TODAY(), V1.VSDAT) > 13)'), null, '函数参数必须是字段');
  assert.equal(parseDateWindow('V1.VSDAT is not missing and SV.VISDAT is not missing and (DateDiffDays(SV.VISDAT, V1.VSDAT) < 35 or DateDiffDays(SV.VISDAT, V1.VSDAT) > 21)'), null, 'min 大于 max 是空窗口');
  assert.equal(parseDateWindow('A > 1 and B < 2'), null, '普通复合逻辑不是窗口');
});

test('sameDateWindow：逐字段严格相等', () => {
  assert.ok(sameDateWindow(SPEC, { ...SPEC }));
  assert.ok(!sameDateWindow(SPEC, { ...SPEC, min: 20 }));
  assert.ok(!sameDateWindow(SPEC, { ...SPEC, maxInclusive: false }));
  assert.ok(!sameDateWindow(SPEC, { ...SPEC, start: 'EX.EXSTDAT' }));
  assert.ok(!sameDateWindow(SPEC, { ...SPEC, end: 'LB.LBDAT' }));
});

test('parseLogic：DateDiffDays 结构化且函数参数字段进入引用收集', () => {
  const parsed = parseLogic(WIN);
  assert.equal(parsed.status, 'structured');
  assert.deepEqual(parsed.fields, ['V1.VSDAT', 'SV.VISDAT']);
});

test('parseLogic：TODAY() 无参函数兼容保持', () => {
  const parsed = parseLogic('AEENDT > TODAY()');
  assert.equal(parsed.status, 'structured');
  assert.deepEqual(parsed.fields, ['AEENDT']);
  if (parsed.ast && parsed.ast.kind === 'comparison' && parsed.ast.right?.kind === 'function') {
    assert.equal(operandText(parsed.ast.right), 'TODAY()');
  } else {
    assert.fail('TODAY() 应解析为函数操作数');
  }
});

test('parseLogic：未知 WORD() 与逗号仍降级 freeform，不扩大方言面', () => {
  assert.equal(parseLogic('FOO(A, B) > 1').status, 'freeform');
});

test('operandText：函数调用文本保留字段原名与参数序', () => {
  assert.equal(functionLeftText('DateDiffDays(SV.VISDAT, V1.VSDAT) <= 35'), 'DateDiffDays(SV.VISDAT, V1.VSDAT)');
  assert.equal(functionLeftText('DateDiffDays(SV.VISDAT,V1.VSDAT)<=35'), 'DateDiffDays(SV.VISDAT, V1.VSDAT)');
});

test('render：普通 != / 缺失语义不被误拦', () => {
  const ne = renderChecks([baseRule('A != B')], 'rave-steps').rules[0];
  assert.equal(ne.status, 'structured');
  assert.equal(ne.steps[0]?.operator, 'NotEqual');
  assert.deepEqual(ne.warnings, []);
  const nullCheck = renderChecks([baseRule('A is not missing')], 'rave-steps').rules[0];
  assert.equal(nullCheck.steps[0]?.operator, 'IsPopulated');
});

test('render：窗口逻辑 rave-steps 逐字保留函数操作数并标手工，generic-expression 原文承载', () => {
  const rave = renderChecks([baseRule(WIN)], 'rave-steps').rules[0];
  assert.equal(rave.status, 'structured');
  const fnSteps = rave.steps.filter((s) => s.variable === 'DateDiffDays(SV.VISDAT, V1.VSDAT)');
  assert.deepEqual(fnSteps.map((s) => s.operator), ['LessThan', 'GreaterThan']);
  assert.ok(rave.warnings.includes('NEEDS_MANUAL_FUNCTION_OPERAND'), '计算型操作数须标手工');
  assert.ok(rave.warnings.includes('NEEDS_MANUAL_GROUPING'), 'AND/OR 混合沿用既有分组标记');
  const generic = renderChecks([baseRule(WIN)], 'generic-expression').rules[0];
  assert.equal(generic.status, 'structured');
  assert.ok((generic.expression ?? '').includes('DateDiffDays(SV.VISDAT, V1.VSDAT) < 21'));
});

test('cases：窗口逻辑产整规则边界用例，不再落入复合 unresolved', () => {
  const report = suggestCases([baseRule(WIN)]).reports[0];
  assert.equal(report.logicStatus, 'structured');
  const byName = new Map(report.candidates.map((c) => [c.caseName, c]));
  assert.equal(byName.get('WINDOW_LOWER_BOUND')?.kind, 'boundary', '含下界：差=21 是恰边界不触发');
  assert.equal(byName.get('WINDOW_BELOW_LOWER')?.kind, 'positive', '差=20 应触发');
  assert.equal(byName.get('WINDOW_UPPER_BOUND')?.kind, 'boundary', '含上界：差=35 是恰边界不触发');
  assert.equal(byName.get('WINDOW_ABOVE_UPPER')?.kind, 'positive', '差=36 应触发');
  assert.equal(byName.get('WINDOW_INTERIOR_NO_TRIGGER')?.kind, 'negative', '窗内差=22 不应触发');
  assert.equal(byName.get('WINDOW_GUARD_MISSING_NO_TRIGGER')?.kind, 'negative', '起点缺失不触发');
  const lower = byName.get('WINDOW_LOWER_BOUND');
  assert.deepEqual(lower?.assignments.map((a) => a.field), ['V1.VSDAT', 'SV.VISDAT']);
  assert.ok((lower?.assignments[1]?.value ?? '').includes('+21日'));
  assert.ok(report.candidates.every((c) => c.kind !== 'unresolved'));
});

test('cases：开闭界翻转边界用例期望', () => {
  const exclusive = suggestCases([baseRule(formatDateWindow({ ...SPEC, minInclusive: false, maxInclusive: true }))]).reports[0];
  assert.equal(exclusive.candidates.find((c) => c.caseName === 'WINDOW_LOWER_BOUND')?.kind, 'positive', '不含下界：差=21 应触发');
  assert.equal(exclusive.candidates.find((c) => c.caseName === 'WINDOW_UPPER_BOUND')?.kind, 'boundary', '含上界：差=35 不触发');
});

test('cases：非窗口复合逻辑维持 unresolved，单函数比较走逐比较用例', () => {
  const composite = suggestCases([baseRule('A > 1 and B < 2')]).reports[0];
  assert.ok(composite.candidates.every((c) => c.caseName === 'COMPOSITE_LOGIC_NEEDS_WHOLE_RULE_CASES'));
  const single = suggestCases([baseRule('DateDiffDays(SV.VISDAT, V1.VSDAT) <= 35')]).reports[0];
  assert.equal(single.logicStatus, 'structured');
  assert.ok(single.candidates.length > 0);
  assert.equal(single.candidates[0]?.assignments[0]?.field, 'DateDiffDays(SV.VISDAT, V1.VSDAT)');
});

test('rules：窗口逻辑引用收集生效，relatedFields 缺失阻断、齐全通过；普通规则不受影响', () => {
  const missing = validateCrossFieldRule(baseRule(WIN, []));
  assert.ok(missing.some((issue) => issue.startsWith('RELATED_FIELDS_REQUIRED')), '引用字段须按来源逐个登记');
  assert.ok(!missing.some((issue) => issue.startsWith('LOGIC_NOT_STRUCTURED')), '窗口逻辑必须保持结构化');
  assert.deepEqual(validateCrossFieldRule(baseRule(WIN, ['V1.VSDAT', 'SV.VISDAT'])), []);
  assert.deepEqual(validateCrossFieldRule(baseRule('AESTDT > AEENDT')), []);
});

test('parseDateWindow：结构 AC（CR-01）——守卫不得混入 OR，边界必须整体位于同一 OR', () => {
  const cr01 = '(V1.VSDAT is not missing or DateDiffDays(SV.VISDAT, V1.VSDAT) < 21) and SV.VISDAT is not missing and DateDiffDays(SV.VISDAT, V1.VSDAT) > 35';
  assert.equal(parseDateWindow(cr01), null, '总监反例：守卫混入 OR 不再被接受');
  assert.equal(parseDateWindow('V1.VSDAT is not missing and SV.VISDAT is not missing and DateDiffDays(SV.VISDAT, V1.VSDAT) < 21 and DateDiffDays(SV.VISDAT, V1.VSDAT) > 35'), null, '全 AND 顶层边界不是窗口结构');
  assert.equal(parseDateWindow('V1.VSDAT is not missing and (SV.VISDAT is not missing or DateDiffDays(SV.VISDAT, V1.VSDAT) < 21) and DateDiffDays(SV.VISDAT, V1.VSDAT) > 35'), null, '守卫混入 OR 第二变体');
  assert.equal(parseDateWindow('V1.VSDAT is not missing and SV.VISDAT is not missing and (DateDiffDays(SV.VISDAT, V1.VSDAT) < 21 and DateDiffDays(SV.VISDAT, V1.VSDAT) > 35)'), null, '边界用 AND 合取不是 OR 析取');
  assert.equal(parseDateWindow('V1.VSDAT is not missing and SV.VISDAT is not missing and (DateDiffDays(SV.VISDAT, V1.VSDAT) < 21 or DateDiffDays(SV.VISDAT, V1.VSDAT) > 35 or DateDiffDays(SV.VISDAT, V1.VSDAT) > 36)'), null, 'OR 多分支拒绝');
  assert.deepEqual(parseDateWindow('SV.VISDAT is not missing and V1.VSDAT is not missing and (DateDiffDays(SV.VISDAT, V1.VSDAT) > 35 or DateDiffDays(SV.VISDAT, V1.VSDAT) < 21)'), SPEC, '守卫与 OR 顺序交换仍等价接受');
});

test('parseDateWindow/cases：合法次日窗口 [1,1]', () => {
  const nextDay: DateWindowSpec = { start: 'V1.VSDAT', end: 'SV.VISDAT', min: 1, max: 1, minInclusive: true, maxInclusive: true };
  const back = parseDateWindow(formatDateWindow(nextDay));
  assert.ok(back, '次日窗口应解析');
  assert.ok(back && sameDateWindow(back, nextDay), '次日窗口往返逐键一致');
  const report = suggestCases([baseRule(formatDateWindow(nextDay))]).reports[0];
  assert.ok(!report.candidates.some((c) => c.caseName === 'WINDOW_INTERIOR_NO_TRIGGER'), '单日窗无窗内反例');
  assert.equal(report.candidates.find((c) => c.caseName === 'WINDOW_LOWER_BOUND')?.kind, 'boundary');
  assert.equal(report.candidates.find((c) => c.caseName === 'WINDOW_UPPER_BOUND')?.kind, 'boundary');
  assert.ok(report.candidates.some((c) => c.caseName === 'WINDOW_BELOW_LOWER' && c.kind === 'positive'));
  assert.ok(report.candidates.some((c) => c.caseName === 'WINDOW_ABOVE_UPPER' && c.kind === 'positive'));
});
