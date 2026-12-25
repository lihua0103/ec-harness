/** A01-02 r10-S1：ALS 时间语义源表达式分类测试（DM/QA 闭合 5 类 + QA 拒绝清单反例）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAlsTemporalExpression, summarizeAlsTemporalChecks } from '../src/als-temporal-expression.js';
import { formatTemporal, parseTemporal, sameTemporal, type TemporalSpec } from '../src/time-window.js';

const g = (field: string): string => `isNoqo2p0q(${field} )`;

test('order：==1 ⇔ 左<右、==-1 ⇔ 左>右，宽松空格与冗余括号可解析', () => {
  const a = classifyAlsTemporalExpression(`${g('Var2')} & ${g('Var1')} & compareDateTime(Var1  ,Var2 )==1`);
  assert.deepEqual(a, { status: 'temporal', temporal: { kind: 'order', left: 'Var1', right: 'Var2', op: '<' } });
  const b = classifyAlsTemporalExpression(`${g('Var1')} & ${g('Var2')} & compareDateTime(Var1, Var2) ==-1`);
  assert.deepEqual(b, { status: 'temporal', temporal: { kind: 'order', left: 'Var1', right: 'Var2', op: '>' } });
  const c = classifyAlsTemporalExpression(`${g('Var1')} & ${g('Var2')} & ((compareDateTime(Var1, Var2) = 1))`);
  assert.deepEqual(c, { status: 'temporal', temporal: { kind: 'order', left: 'Var1', right: 'Var2', op: '<' } });
});

test('minuteOrder：textDateTime 组合对，==-1 → op=>（第一组合晚于第二触发）', () => {
  const pre = `${g('Var1')} & ${g('Var2')} & ${g('Var3')} & ${g('Var4')} & `
    + `compareDateTime(textDateTime(Var1 ,Var2 ,'yyyy-MM-dd','HH:mm'),textDateTime(Var3 ,Var4 ,'yyyy-MM-dd','HH:mm')) == -1`;
  assert.deepEqual(classifyAlsTemporalExpression(pre), {
    status: 'temporal',
    temporal: { kind: 'minuteOrder', fields: ['Var1', 'Var2', 'Var3', 'Var4'], op: '>' },
  });
  const early = classifyAlsTemporalExpression(
    `${g('V1')} & ${g('V2')} & ${g('V3')} & ${g('V4')} & `
    + `compareDateTime(textDateTime(V1,V2,'yyyy-MM-dd','HH:mm'),textDateTime(V3,V4,'yyyy-MM-dd','HH:mm'))==1`);
  assert.deepEqual(early, { status: 'temporal', temporal: { kind: 'minuteOrder', fields: ['V1', 'V2', 'V3', 'V4'], op: '<' } });
});

test('unequal：同形同对 ==1 | ==-1 → !=；同向两式/异对/自比/重复全拒', () => {
  const ok = classifyAlsTemporalExpression(
    `${g('Var2')} & ${g('Var1')} & (compareDateTime(Var1 ,Var2 )==1 | compareDateTime(Var1,Var2 )==-1)`);
  assert.deepEqual(ok, { status: 'temporal', temporal: { kind: 'unequal', left: 'Var1', right: 'Var2', op: '!=' } });
  const same = classifyAlsTemporalExpression(
    `${g('Var1')} & ${g('Var2')} & (compareDateTime(Var1,Var2)==1 | compareDateTime(Var1,Var2)==1)`);
  assert.equal(same.status, 'unverified');
  // 完全同文两式按「重复」先拒；同向异文（如钟点双下界）另由 SAME_DIRECTION 覆盖（见 clockRange 用例）。
  assert.match((same as { reason: string }).reason, /TEMPORAL_DUPLICATE/);
  const pairConflict = classifyAlsTemporalExpression(
    `${g('Var1')} & ${g('Var2')} & ${g('Var3')} & ${g('Var4')} & (compareDateTime(Var1,Var2)==1 | compareDateTime(Var3,Var4)==-1)`);
  assert.match((pairConflict as { reason: string }).reason, /TEMPORAL_UNRECOGNIZED:OR_PAIR_CONFLICT/);
  const self = classifyAlsTemporalExpression(`${g('Var1')} & compareDateTime(Var1,Var1)==1`);
  assert.match((self as { reason: string }).reason, /TEMPORAL_SELF_COMPARE/);
  const dup = classifyAlsTemporalExpression(
    `${g('Var1')} & ${g('Var2')} & (compareDateTime(Var1,Var2)==1 | compareDateTime(Var1 , Var2 )==1)`);
  assert.match((dup as { reason: string }).reason, /TEMPORAL_DUPLICATE/);
});

test('clockRange：同字段 12:00==-1 & 24:00==1 → 窗内触发开界 [720,1440]；缺端/同向/异字段拒', () => {
  const ok = classifyAlsTemporalExpression(
    `${g('Var1')} & compareDateTime(Var1 ,'12:00')==-1 & compareDateTime(Var1 ,'24:00')==1`);
  assert.deepEqual(ok, {
    status: 'temporal',
    temporal: { kind: 'clockRange', field: 'Var1', min: 720, max: 1440, minInclusive: false, maxInclusive: false },
  });
  const missing = classifyAlsTemporalExpression(`${g('Var1')} & compareDateTime(Var1 ,'12:00')==-1`);
  assert.match((missing as { reason: string }).reason, /TEMPORAL_MISSING_BOUND/);
  const sameDir = classifyAlsTemporalExpression(
    `${g('Var1')} & compareDateTime(Var1 ,'08:00')==-1 & compareDateTime(Var1 ,'12:00')==-1`);
  assert.match((sameDir as { reason: string }).reason, /TEMPORAL_SAME_DIRECTION/);
  const conflict = classifyAlsTemporalExpression(
    `${g('Var1')} & ${g('Var2')} & compareDateTime(Var1 ,'12:00')==-1 & compareDateTime(Var2 ,'24:00')==1`);
  assert.match((conflict as { reason: string }).reason, /TEMPORAL_FIELD_CONFLICT/);
});

test('minuteWindow：组合对 ==1 | (A,addMinutes(B,120))==-1 → [0,120] 含界越界触发', () => {
  const pre = `${g('Var1')} & ${g('Var2')} & ${g('Var3')} & ${g('Var4')} & `
    + `(compareDateTime(textDateTime(Var1 ,Var2 ,'yyyy-MM-dd','HH:mm'),textDateTime(Var3 ,Var4 ,'yyyy-MM-dd','HH:mm')) == 1 `
    + `| compareDateTime(textDateTime(Var1 ,Var2 ,'yyyy-MM-dd','HH:mm'),addMinutes(textDateTime(Var3 ,Var4 ,'yyyy-MM-dd','HH:mm'),120)) == -1)`;
  assert.deepEqual(classifyAlsTemporalExpression(pre), {
    status: 'temporal',
    temporal: { kind: 'minuteWindow', fields: ['Var1', 'Var2', 'Var3', 'Var4'], min: 0, max: 120, minInclusive: true, maxInclusive: true },
  });
  const wrongSign = classifyAlsTemporalExpression(pre.replace(')) == -1', ')) == 1'));
  assert.match((wrongSign as { reason: string }).reason, /MINUTE_WINDOW_SIGNS/);
});

test('QA 拒绝清单：错守卫/守卫不一致/附加条件/三比较/残留/坏字面量/坏格式', () => {
  const badGuard = classifyAlsTemporalExpression(`foo(Var1,Var2) & compareDateTime(Var1,Var2)==1`);
  assert.match((badGuard as { reason: string }).reason, /TEMPORAL_EXTRA_CONDITION/);
  const guardMismatch = classifyAlsTemporalExpression(`${g('Var3')} & compareDateTime(Var1,Var2)==1`);
  assert.match((guardMismatch as { reason: string }).reason, /TEMPORAL_GUARD_FIELD_MISMATCH/);
  const extra = classifyAlsTemporalExpression(`${g('Var1')} & ${g('Var2')} & Var9 & compareDateTime(Var1,Var2)==1`);
  assert.match((extra as { reason: string }).reason, /TEMPORAL_EXTRA_CONDITION/);
  const three = classifyAlsTemporalExpression(
    `${g('Var1')} & ${g('Var2')} & (compareDateTime(Var1,Var2)==1 | compareDateTime(Var1,Var2)==-1 | compareDateTime(Var2,Var1)==1)`);
  assert.match((three as { reason: string }).reason, /TEMPORAL_COMPARISON_COUNT/);
  const trailing = classifyAlsTemporalExpression(`compareDateTime(Var1,Var2)==1 Var9`);
  assert.match((trailing as { reason: string }).reason, /TRAILING_TOKENS/);
  const badClock = classifyAlsTemporalExpression(
    `${g('Var1')} & compareDateTime(Var1 ,'24:30')==-1 & compareDateTime(Var1 ,'12:00')==1`);
  assert.match((badClock as { reason: string }).reason, /CLOCK_LITERAL/);
  const badFormat = classifyAlsTemporalExpression(
    `compareDateTime(textDateTime(V1,V2,'yyyy-MM-dd','HH'),textDateTime(V3,V4,'yyyy-MM-dd','HH:mm'))==-1`);
  assert.match((badFormat as { reason: string }).reason, /TEXTDATETIME_FORMAT/);
  const pseudo = classifyAlsTemporalExpression(`${g('Var1')} & ${g('Var2')} & textDateTime(Var1 ,Var2 ,'yyyy-MM-dd','HH:mm')`);
  assert.match((pseudo as { reason: string }).reason, /TEMPORAL_EXTRA_CONDITION/);
  const bare = classifyAlsTemporalExpression(`${g('Var1')} & ${g('Var2')} & compareDateTime(Var1,Var2)`);
  assert.match((bare as { reason: string }).reason, /TEMPORAL_UNRECOGNIZED/);
  const guardOnly = classifyAlsTemporalExpression(`${g('Var1')} & ${g('Var2')}`);
  assert.equal(guardOnly.status, 'plain');
});

test('addDay 原分支让位不误吞；无方言行 plain；关键字 and/or 与符号 &/| 等价', () => {
  assert.deepEqual(classifyAlsTemporalExpression(`Var1 > addDay(Var2, -21) & Var1 < addDay(Var2, 35)`), { status: 'daywindow' });
  assert.deepEqual(
    classifyAlsTemporalExpression(`compareDateTime(addDay(Var2, -21), Var1)==1`),
    { status: 'daywindow' },
  );
  assert.deepEqual(classifyAlsTemporalExpression(`Var1 = 3 and Var2 = 'x'`), { status: 'plain' });
  const kw = classifyAlsTemporalExpression(
    `isNoqo2p0q(Var1) and isNoqo2p0q(Var2) and compareDateTime(Var1,Var2)==1`);
  assert.deepEqual(kw, { status: 'temporal', temporal: { kind: 'order', left: 'Var1', right: 'Var2', op: '<' } });
});

test('变量级谓词与 time-window 契约互认：formatTemporal → parseTemporal → sameTemporal', () => {
  const specs: TemporalSpec[] = [
    { kind: 'order', left: 'Var1', right: 'Var2', op: '<' },
    { kind: 'unequal', left: 'Var1', right: 'Var2', op: '!=' },
    { kind: 'minuteOrder', fields: ['V1', 'V2', 'V3', 'V4'], op: '>' },
    { kind: 'minuteWindow', fields: ['V1', 'V2', 'V3', 'V4'], min: 0, max: 120, minInclusive: true, maxInclusive: true },
    { kind: 'clockRange', field: 'Var1', min: 720, max: 1440, minInclusive: false, maxInclusive: false },
  ];
  for (const spec of specs) {
    const back = parseTemporal(formatTemporal(spec));
    assert.ok(back, `${spec.kind} 应被目标文法解析`);
    assert.ok(sameTemporal(spec, back), `${spec.kind} 往返应等价`);
  }
});

test('summarizeAlsTemporalChecks：逐行分类计数 + fail-closed blocked + 坐标留痕', () => {
  const header = ['oid', 'name', 'enablestatus', 'precondition'];
  const rows: unknown[][] = [
    header,
    ['T01', 'n', 'enable', `isNoqo2p0q(A ) & isNoqo2p0q(B ) & compareDateTime(A ,B )==1`],
    ['T02', 'n', 'enable', `isNoqo2p0q(A ) & isNoqo2p0q(B ) & (compareDateTime(A ,B )==1 | compareDateTime(A,B )==-1)`],
    ['T03', 'n', 'enable', `Var1 > addDay(Var2, 1)`],
    ['T04', 'n', 'enable', `A = 1`],
    ['T05', 'n', 'disabled', `compareDateTime(A,B)==9`],
    ['T06', 'n', 'enable', `isNoqo2p0q(A ) & isNoqo2p0q(B ) & compareDateTime(A ,B )==7`],
    ['', 'n', 'enable', `isNoqo2p0q(A ) & compareDateTime(A ,'12:00')==-1 & compareDateTime(A ,'24:00')==1`],
  ];
  const summary = summarizeAlsTemporalChecks(rows);
  assert.deepEqual(summary.counts, { order: 1, minuteOrder: 0, unequal: 1, minuteWindow: 0, clockRange: 0 });
  assert.equal(summary.daywindow, 1);
  assert.equal(summary.plain, 1);
  assert.deepEqual(summary.blocked, [
    { ref: 'T06', sourceRow: 7, reason: summary.blocked[0]?.reason },
    { ref: '', sourceRow: 8, reason: summary.blocked[1]?.reason },
  ]);
  assert.match(summary.blocked[0]?.reason ?? '', /RESULT_LITERAL/);
  assert.match(summary.blocked[1]?.reason ?? '', /CHECK_OID_MISSING/);
});
