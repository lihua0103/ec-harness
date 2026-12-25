/** 时间规则契约测试：TemporalSpec ↔ logic 双向转换、五个 kind 的规范形状、逐字段非空守卫、
 *  非严格比较拒绝、等价镜像正规化与非结构化降级。
 *  纪律：窗口/边界数值是测试自定的样例值，不是项目常量；时刻→分钟换算、跨午夜按日期进位、
 *  不完整时刻 fail-closed（PARTIAL_DATE）属用例/执行岗，不在本文件模拟执行器。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLogic } from '../src/firewhen.js';
import { formatTemporal, parseTemporal, sameTemporal, type TemporalSpec } from '../src/time-window.js';

const ORDER: TemporalSpec = { kind: 'order', left: 'Visit Date', right: 'AE Start Date', op: '<' };
const ORDER_LOGIC = 'Visit Date is not missing and AE Start Date is not missing and Visit Date < AE Start Date';

test('order：format ↔ parse 往返，非严格比较与等值拒绝', () => {
  assert.equal(formatTemporal(ORDER), ORDER_LOGIC);
  assert.deepEqual(parseTemporal(ORDER_LOGIC), ORDER);
  assert.equal(parseTemporal(`fire when ${ORDER_LOGIC}`) && true, true, '接受 fire when 前缀');
  assert.equal(parseTemporal(ORDER_LOGIC.replace('Visit Date < AE Start Date', 'Visit Date <= AE Start Date')), null, 'order 拒绝 <=');
  assert.equal(parseTemporal(ORDER_LOGIC.replace('Visit Date < AE Start Date', 'Visit Date = AE Start Date')), null, 'order 拒绝 =');
  assert.equal(parseTemporal(ORDER_LOGIC.replace('and Visit Date < AE Start Date', '')), null, '缺触发比较不是 order');
  assert.equal(parseTemporal(ORDER_LOGIC.replace('AE Start Date is not missing and', '')), null, '守卫不足两条不是 order');
  assert.equal(parseTemporal(`${ORDER_LOGIC} and Age > 17`), null, '多余条件禁入');
  assert.equal(parseTemporal(`${ORDER_LOGIC} and Visit Date is not missing`), null, '守卫重复禁入');
});

test('unequal：format ↔ parse 往返，!= 镜像正规化，等值不触发', () => {
  const spec: TemporalSpec = { kind: 'unequal', left: 'Randomization No', right: 'Visit No', op: '!=' };
  const logic = formatTemporal(spec);
  assert.equal(logic, 'Randomization No is not missing and Visit No is not missing and Randomization No != Visit No');
  assert.deepEqual(parseTemporal(logic), spec);
  const mirroredLogic = logic
    .replace('Randomization No is not missing and Visit No is not missing', 'Visit No is not missing and Randomization No is not missing')
    .replace('Randomization No != Visit No', 'Visit No != Randomization No');
  const mirrored: TemporalSpec = { kind: 'unequal', left: 'Visit No', right: 'Randomization No', op: '!=' };
  assert.deepEqual(parseTemporal(mirroredLogic), mirrored, '镜像文本按原样解析，不改写原文方向');
  assert.equal(sameTemporal(mirrored, spec), true, '镜像在 sameTemporal 下等价（字典序正规化）');
  assert.equal(sameTemporal(spec, mirrored), true);
  assert.equal(parseTemporal('A is not missing and B is not missing and A = B'), null, '等值不触发，不是 unequal');
  assert.equal(parseTemporal('A is not missing and B is not missing and A <> B')?.kind, 'unequal', '<> 归一为 !=');
});

const MIN_ORDER: TemporalSpec = { kind: 'minuteOrder', fields: ['SV.VISDAT', 'SV.VISTIM', 'V1.VSDAT', 'V1.VSTIM'], op: '>' };

test('minuteOrder：format ↔ parse 往返，只认与 0 的严格比较', () => {
  const logic = formatTemporal(MIN_ORDER);
  assert.equal(logic, 'SV.VISDAT is not missing and SV.VISTIM is not missing and V1.VSDAT is not missing and V1.VSTIM is not missing '
    + 'and TimeDiffMinutes(SV.VISDAT, SV.VISTIM, V1.VSDAT, V1.VSTIM) > 0');
  assert.deepEqual(parseTemporal(logic), MIN_ORDER);
  assert.ok(sameTemporal(parseTemporal(logic.replace('V1.VSDAT is not missing and V1.VSTIM is not missing '
    + 'and TimeDiffMinutes(SV.VISDAT, SV.VISTIM, V1.VSDAT, V1.VSTIM) > 0', 'V1.VSDAT is not missing and V1.VSTIM is not missing '
    + 'and TimeDiffMinutes(V1.VSDAT, V1.VSTIM, SV.VISDAT, SV.VISTIM) < 0'))!, MIN_ORDER), '交换参数对并翻转方向是等价镜像');
  assert.equal(parseTemporal(logic.replace('> 0', '>= 0')), null, 'minuteOrder 拒绝 >=');
  assert.equal(parseTemporal(logic.replace('> 0', '<= 0')), null, 'minuteOrder 拒绝 <=');
  assert.equal(parseTemporal(logic.replace('> 0', '= 0')), null, '等值比较不是 minuteOrder');
  assert.equal(parseTemporal(logic.replace('> 0', '> 5')), null, '只认与 0 比');
  assert.equal(parseTemporal(logic.replace('SV.VISDAT is not missing and ', '')), null, '每个涉及字段恰一守卫，缺一不可');
});

const MIN_WINDOW: TemporalSpec = {
  kind: 'minuteWindow', fields: ['Start Date', 'Start Time', 'End Date', 'End Time'],
  min: 0, max: 120, minInclusive: true, maxInclusive: true,
};

test('minuteWindow：format ↔ parse 往返、开闭界、分支顺序不敏感、异目标拒绝', () => {
  const logic = formatTemporal(MIN_WINDOW);
  assert.ok(logic.includes('(TimeDiffMinutes(Start Date, Start Time, End Date, End Time) < 0 '
    + 'or TimeDiffMinutes(Start Date, Start Time, End Date, End Time) > 120)'), 'OR 双界整体括起，开闭界约定同 date-window');
  assert.ok(sameTemporal(parseTemporal(logic)!, MIN_WINDOW));
  const swapped = logic.replace('TimeDiffMinutes(Start Date, Start Time, End Date, End Time) < 0 '
    + 'or TimeDiffMinutes(Start Date, Start Time, End Date, End Time) > 120', 'TimeDiffMinutes(Start Date, Start Time, End Date, End Time) > 120 '
    + 'or TimeDiffMinutes(Start Date, Start Time, End Date, End Time) < 0');
  assert.ok(sameTemporal(parseTemporal(swapped)!, MIN_WINDOW), 'OR 分支互换等价');
  for (const minInclusive of [true, false]) {
    for (const maxInclusive of [true, false]) {
      const spec: TemporalSpec = { ...MIN_WINDOW, minInclusive, maxInclusive };
      const back = parseTemporal(formatTemporal(spec));
      assert.ok(back && sameTemporal(back, spec), `开闭四组合应往返（min=${minInclusive},max=${maxInclusive}）`);
    }
  }
  assert.equal(parseTemporal(formatTemporal({ ...MIN_WINDOW, min: 200, max: 100 })), null, 'min 大于 max 拒绝');
  assert.equal(parseTemporal(logic.replace('TimeDiffMinutes(Start Date, Start Time, End Date, End Time) < 0', 'TimeDiffMinutes(Other Date, Other Time, Start Date, Start Time) < 0')), null, '两界异目标拒绝');
  assert.equal(parseTemporal(logic.replace('> 120', '>= Other Time')), null, '边界值必须是数值');
});

const CLOCK: TemporalSpec = { kind: 'clockRange', field: 'Sample Time', min: 720, max: 1440, minInclusive: false, maxInclusive: false };

test('clockRange：format ↔ parse 往返、窗内触发、严格时刻、同字段双界', () => {
  const logic = formatTemporal(CLOCK);
  assert.equal(logic, 'Sample Time is not missing and MinuteOfDay(Sample Time) > 720 and MinuteOfDay(Sample Time) < 1440');
  assert.deepEqual(parseTemporal(logic), CLOCK, '严格边界（minInclusive=false）用 > / <');
  const inclusive: TemporalSpec = { kind: 'clockRange', field: 'Dose Time', min: 480, max: 1320, minInclusive: true, maxInclusive: true };
  assert.equal(formatTemporal(inclusive), 'Dose Time is not missing and MinuteOfDay(Dose Time) >= 480 and MinuteOfDay(Dose Time) <= 1320');
  assert.deepEqual(parseTemporal(formatTemporal(inclusive)), inclusive);
  assert.equal(parseTemporal('MinuteOfDay(Sample Time) > 720 and MinuteOfDay(Sample Time) < 1440'), null, '缺非空守卫不是 clockRange');
  assert.equal(parseTemporal(`${logic} and Dose Time is not missing`), null, '守卫多于涉及字段禁入');
  assert.equal(parseTemporal(logic.replace('MinuteOfDay(Sample Time) < 1440', 'MinuteOfDay(Other Time) < 1440')), null, '两界异字段拒绝');
  assert.equal(parseTemporal(logic.replace('MinuteOfDay(Sample Time) < 1440', 'MinuteOfDay(Sample Time) < 600')), null, 'min 大于 max 拒绝');
  assert.equal(parseTemporal(logic.replace('< 1440', '<= "noon"')), null, '边界值必须是数值');
});

test('等价镜像正规化：order/minuteOrder/minuteWindow 交换后 sameTemporal 等价', () => {
  const forward: TemporalSpec = { kind: 'order', left: 'AE Start Date', right: 'Visit Date', op: '>' };
  const backward: TemporalSpec = { kind: 'order', left: 'Visit Date', right: 'AE Start Date', op: '<' };
  assert.equal(sameTemporal(forward, backward), true, 'A > B ≡ B < A');
  assert.equal(sameTemporal(backward, forward), true);
  assert.ok(sameTemporal(parseTemporal(formatTemporal(forward))!, backward), '镜像文本解析后与原 spec 等价');

  const diffA: TemporalSpec = { kind: 'minuteOrder', fields: ['V2.VISDAT', 'V2.VISTIM', 'V1.VSDAT', 'V1.VSTIM'], op: '<' };
  const diffB: TemporalSpec = { kind: 'minuteOrder', fields: ['V1.VSDAT', 'V1.VSTIM', 'V2.VISDAT', 'V2.VISTIM'], op: '>' };
  assert.equal(sameTemporal(diffA, diffB), true, '交换 (end,start) 参数对并翻转方向');
  assert.equal(sameTemporal(diffB, diffA), true);

  const winA: TemporalSpec = { kind: 'minuteWindow', fields: ['V2.VISDAT', 'V2.VISTIM', 'V1.VSDAT', 'V1.VSTIM'], min: 0, max: 120, minInclusive: true, maxInclusive: false };
  const winB: TemporalSpec = { kind: 'minuteWindow', fields: ['V1.VSDAT', 'V1.VSTIM', 'V2.VISDAT', 'V2.VISTIM'], min: -120, max: 0, minInclusive: false, maxInclusive: true };
  assert.equal(sameTemporal(winA, winB), true, 'minuteWindow 镜像：界取负、开闭标志互换');
  assert.equal(sameTemporal(winB, winA), true);
  assert.equal(sameTemporal(winA, { ...winB, minInclusive: true }), false, '开闭标志不同不等价');
  assert.equal(sameTemporal(ORDER, { ...ORDER, op: '>' } as TemporalSpec), false, '方向不同不等价');
  assert.equal(sameTemporal(MIN_ORDER, { ...MIN_ORDER, fields: ['SV.VISDAT', 'SV.VISTIM', 'V1.VSDAT', 'V1.VSTIMX'] }), false, '字段不同不等价');
});

test('非结构化与形状不符一律 null，不阻断既有管线', () => {
  assert.equal(parseTemporal('fire when review the date consistency per manual process'), null, '叙述文本 freeform → null');
  assert.equal(parseTemporal('fire when AE Term'), null, '无比较结构 → null');
  assert.equal(parseTemporal(`${ORDER_LOGIC} then junk`), null, '尾词被字段吸收后守卫不一致 → null');
  assert.equal(parseTemporal('A is missing and B is not missing and A < B'), null, '缺失守卫（= null）不是非空守卫');
  assert.equal(parseTemporal('TimeDiffMinutes(A.B, A.C, D.E, D.F) > 0'), null, '分钟差无守卫不是 minuteOrder');
  assert.equal(parseTemporal('X is not missing and Y is not missing and X > "abc"'), null, '右侧必须是字段/数值');
  assert.equal(parseTemporal('A is not missing and B is not missing and DateDiffDays(A, B) < 3'), null, '日期窗口不是时间语法（由 date-window 负责）');
  assert.equal(parseLogic(`${ORDER_LOGIC} then junk`).status, 'structured', '裸字段结尾的尾词按方言吸收进字段名，不硬拒');
});
