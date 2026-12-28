/** A01-02 r10-RN v2：时间谓词操作数绑定单测（AC08 出口单一全地址；合成夹具，不含业务数据）。
 *  覆盖：五类 kind 全地址绑定（含 .Rn 词形保留）、缺失/歧义/同地址/分钟两端对全同逐条未核、
 *  R1 分钟共用日期但不同时间合法、R2 变量与动作 RN 两向矛盾均拒、B1 双载/全无窗拒、B2 spec 收窄、
 *  两参旧路径行为不变。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { bindTemporalSpec, type TemporalBinding } from '../src/als-temporal-binding.ts';
import { deriveAlsDateWindows, compareAlsDateWindows, type AlsDateWindow, type AlsWindowWrittenRule } from '../src/als-date-window.ts';
import type { AlsAddressResolution } from '../src/als-temporal-address.ts';
import type { TemporalSpec } from '../src/time-window.ts';
import { formatTemporal, parseTemporal, sameTemporal } from '../src/time-window.ts';
import type { DateWindowSpec } from '../src/date-window.ts';

const okAt = (address: string): AlsAddressResolution => ({ status: 'ok', address, event: '' });
const lookupOf = (table: Record<string, string>) =>
  (checkOid: string, variable: string): AlsAddressResolution => {
    const address = table[`${checkOid}|${variable}`];
    return address !== undefined ? okAt(address) : { status: 'unresolved', reason: `VAR_MAP_MISSING:${variable}@${checkOid}` };
  };
const boundOf = (binding: TemporalBinding): TemporalSpec => {
  assert.equal(binding.reason, undefined, `应绑定成功：${binding.reason ?? ''}`);
  assert.notEqual(binding.bound, undefined);
  return binding.bound!;
};

test('五类 kind 全地址绑定：order/unequal 双端、minute 双对、clockRange 单字段；.Rn 词形保留不剥', () => {
  const lookup = lookupOf({ 'CHK1|D1': 'V1.F1.DAT', 'CHK1|D2': 'V2.F2.DAT', 'CHK1|T1': 'V1.F1.TIM.R2', 'CHK1|T2': 'V2.F2.TIM', 'CHK1|CLK': 'V3.F3.CLK' });
  const order = boundOf(bindTemporalSpec('CHK1', { kind: 'order', left: 'D1', right: 'D2', op: '<' }, lookup, []));
  assert.deepEqual(order, { kind: 'order', left: 'V1.F1.DAT', right: 'V2.F2.DAT', op: '<' });
  const unequal = boundOf(bindTemporalSpec('CHK1', { kind: 'unequal', left: 'D1', right: 'D2', op: '!=' }, lookup, []));
  assert.deepEqual(unequal, { kind: 'unequal', left: 'V1.F1.DAT', right: 'V2.F2.DAT', op: '!=' });
  const minute = boundOf(bindTemporalSpec('CHK1', { kind: 'minuteWindow', fields: ['D1', 'T1', 'D2', 'T2'], min: 0, max: 30, minInclusive: true, maxInclusive: true }, lookup, []));
  assert.deepEqual(minute, { kind: 'minuteWindow', fields: ['V1.F1.DAT', 'V1.F1.TIM.R2', 'V2.F2.DAT', 'V2.F2.TIM'], min: 0, max: 30, minInclusive: true, maxInclusive: true });
  const clock = boundOf(bindTemporalSpec('CHK1', { kind: 'clockRange', field: 'CLK', min: 0, max: 720, minInclusive: false, maxInclusive: false }, lookup, []));
  assert.deepEqual(clock, { kind: 'clockRange', field: 'V3.F3.CLK', min: 0, max: 720, minInclusive: false, maxInclusive: false });
});

test('槽位缺失/歧义逐条未核沿 VAR_MAP_ 族；order 同地址、minute 两端完整日期+时间对全同拒', () => {
  const missing = bindTemporalSpec('CHK1', { kind: 'order', left: 'D1', right: 'NOPE', op: '<' }, lookupOf({ 'CHK1|D1': 'V1.F1.DAT' }), []);
  assert.match(missing.reason ?? '', /^VAR_MAP_MISSING:NOPE$/);
  const dupIssues = ['DUPLICATE_VARIABLE_ADDRESS:chk1|d1 rows=2,3'];
  const ambiguous = bindTemporalSpec('CHK1', { kind: 'order', left: 'D1', right: 'D2', op: '<' }, lookupOf({ 'CHK1|D1': 'V1.F1.DAT', 'CHK1|D2': 'V2.F2.DAT' }), dupIssues);
  assert.match(ambiguous.reason ?? '', /^VAR_MAP_AMBIGUOUS:D1$/);
  const sameAddr = bindTemporalSpec('CHK1', { kind: 'unequal', left: 'D1', right: 'D2', op: '!=' }, lookupOf({ 'CHK1|D1': 'A.B.C', 'CHK1|D2': 'a.b.c' }), []);
  assert.match(sameAddr.reason ?? '', /^VAR_MAP_SAME_ADDRESS:A\.B\.C$/);
  const samePair = bindTemporalSpec('CHK1', { kind: 'minuteWindow', fields: ['D1', 'T1', 'D2', 'T2'], min: 0, max: 30, minInclusive: true, maxInclusive: true }, lookupOf({ 'CHK1|D1': 'V1.F1.DAT', 'CHK1|T1': 'V1.F1.TIM', 'CHK1|D2': 'V1.F1.DAT', 'CHK1|T2': 'V1.F1.TIM' }), []);
  assert.match(samePair.reason ?? '', /^VAR_MAP_SAME_MINUTE_PAIR:V1\.F1\.DAT,V1\.F1\.TIM,V1\.F1\.DAT,V1\.F1\.TIM$/);
});

test('QA R1：分钟窗两端共用同一日期分量但时间不同 → 合法绑定，不以日期重复一刀切', () => {
  const lookup = lookupOf({ 'CHK1|D1': 'V1.F1.DAT', 'CHK1|T1': 'V1.F1.TIM2359', 'CHK1|T2': 'V1.F1.TIM0010' });
  const binding = bindTemporalSpec('CHK1', { kind: 'minuteWindow', fields: ['D1', 'T1', 'D1', 'T2'], min: 0, max: 30, minInclusive: true, maxInclusive: true }, lookup, []);
  assert.equal(binding.reason, undefined);
  assert.deepEqual(binding.bound, { kind: 'minuteWindow', fields: ['V1.F1.DAT', 'V1.F1.TIM2359', 'V1.F1.DAT', 'V1.F1.TIM0010'], min: 0, max: 30, minInclusive: true, maxInclusive: true });
});

const CHECKS_HEADER = ['OID', 'Name', 'EnableStatus', 'ExecuteWhenMigrating', 'Description', 'AnchorDataPoint', 'PreCondition'];
const VARIABLES_HEADER_R2 = ['CheckOID', 'VariableName', 'EventOID', 'FormOID', 'ItemGroupOID', 'ItemOID', 'RecordNo', 'PageNo', 'EventNo', 'GetValueType', 'LogicalRecordPosition', 'Scope', 'SortBy', 'ModifyWithoutActive', 'IsInactivedCalculate'];
const ACTIONS_HEADER = ['CheckOID', 'EventOID', 'FormOID', 'ItemGroupOID', 'ItemOID', 'RecordNo', 'PageNo', 'EventNo', 'LogicalRecordPosition', 'Scope', 'SortBy', 'FollowVariableName', 'ActionType', 'ActionString', 'ActionOptions', 'ActionDynamicOption'];
const r2vars = (over: Record<string, string>): string[] => VARIABLES_HEADER_R2.map((name) => over[name] ?? '');
const r2action = (over: Record<string, string>): string[] => ACTIONS_HEADER.map((name) => over[name] ?? '');
const GUARD1 = 'isNoqo2p0q(Var1 ) & ';
const orderPre = (a: string, b: string): string => `${GUARD1}isNoqo2p0q(${b} ) & compareDateTime(${a} ,${b} )==1`;
const R2_VARS = [
  r2vars({ CheckOID: 'VS2_01', VariableName: 'Var1', EventOID: 'V1', FormOID: 'EC', ItemOID: 'ECSTDAT', GetValueType: 'StandardValue' }),
  r2vars({ CheckOID: 'VS2_01', VariableName: 'Var2', EventOID: 'V2', FormOID: 'VS2', ItemOID: 'VSTIM', RecordNo: '1', GetValueType: 'StandardValue' }),
];
const orderDerive = (actions: string[][]): AlsDateWindow[] => deriveAlsDateWindows(
  [CHECKS_HEADER, rowOf(CHECKS_HEADER)],
  [VARIABLES_HEADER_R2, ...R2_VARS],
  [ACTIONS_HEADER, ...actions],
);
const rowOf = (header: readonly string[]): string[] => {
  const over: Record<string, string> = { OID: 'VS2_01', Name: 'N', EnableStatus: 'Enable', PreCondition: orderPre('Var1', 'Var2') };
  return header.map((name) => over[name] ?? '');
};

test('QA R2：变量与动作记录号两向矛盾均拒——变量有 RN 动作无、变量无 RN 动作有，地址词形不剥不猜', () => {
  const varHasRn = orderDerive([r2action({ CheckOID: 'VS2_01', EventOID: 'V2', FormOID: 'VS2', ItemOID: 'VSTIM', ActionType: 'OpenQuery' })]);
  assert.match(varHasRn[0].reason ?? '', /^ACTION_TARGET_NOT_ENDPOINT:V2\.VS2\.VSTIM$/, '变量端点 V2.VS2.VSTIM.R1，动作同址无 RN 不属端点');
  assert.equal(varHasRn[0].temporal, undefined, '错位窗整条未核：reason 载，不产半核 temporal');
  const varsNoRn = deriveAlsDateWindows(
    [CHECKS_HEADER, rowOf(CHECKS_HEADER)],
    [VARIABLES_HEADER_R2, R2_VARS[0]!, r2vars({ CheckOID: 'VS2_01', VariableName: 'Var2', EventOID: 'V2', FormOID: 'VS2', ItemOID: 'VSTIM', GetValueType: 'StandardValue' })],
    [ACTIONS_HEADER, r2action({ CheckOID: 'VS2_01', EventOID: 'V2', FormOID: 'VS2', ItemOID: 'VSTIM', RecordNo: '1', ActionType: 'OpenQuery' })],
  );
  assert.match(varsNoRn[0].reason ?? '', /^ACTION_TARGET_NOT_ENDPOINT:V2\.VS2\.VSTIM\.R1$/, '变量端点无 RN，动作 R1 不属端点');
});

test('QA B1/B2：双载（spec+temporal）与全无窗 UNVERIFIED carrier_invalid；reason-only 沿原格式', () => {
  const STUB: DateWindowSpec = { start: 'A', end: 'B', min: 0, max: 1, minInclusive: true, maxInclusive: true };
  const both: AlsDateWindow = { ref: 'CHK_A', sourceRow: 2, spec: STUB, temporal: { kind: 'order', left: 'A', right: 'B', op: '<' } };
  const bothVerdict = compareAlsDateWindows([both], [{ id: 'U1', logic: 'GOOD' }], () => STUB, () => true, () => ({ kind: 'order', left: 'A', right: 'B', op: '<' }), () => true);
  assert.match(bothVerdict.blocked[0], /^UNVERIFIED ref=CHK_A row=2 kind=carrier_invalid spec=true temporal=true reason=false$/);
  const none: AlsDateWindow = { ref: 'CHK_A', sourceRow: 3 };
  const noneVerdict = compareAlsDateWindows([none], [{ id: 'U1', logic: 'GOOD' }], () => STUB, () => true);
  assert.match(noneVerdict.blocked[0], /^UNVERIFIED ref=CHK_A row=3 reason=SPEC_MISSING$/);
  const reasonOnly = compareAlsDateWindows([{ ref: 'CHK_A', sourceRow: 4, reason: 'VAR_MAP_MISSING:X' }], [{ id: 'U1', logic: 'GOOD' }], () => STUB, () => true);
  assert.match(reasonOnly.blocked[0], /^UNVERIFIED ref=CHK_A row=4 reason=VAR_MAP_MISSING:X$/);
  // B2：temporal 窗后显式收窄——spec 窗对照仍逐键 same，双载不再绕过日期对照（B1 已拒）。
  const specWindow: AlsDateWindow = { ref: 'CHK_A', sourceRow: 5, spec: STUB };
  const specMismatch = compareAlsDateWindows([specWindow], [{ id: 'U1', ref: 'CHK_A', logic: 'GOOD' }], () => STUB, () => false);
  assert.match(specMismatch.blocked[0], /^MISMATCH ref=CHK_A row=5 kind=direction_or_bounds rule=U1 /);
});

test('AC08 端到端：地址化 temporal 写回规则（.R 词形可过词法）须与窗口逐键一致；变量名 logic 拒', () => {
  const windows = orderDerive([r2action({ CheckOID: 'VS2_01', EventOID: 'V1', FormOID: 'EC', ItemOID: 'ECSTDAT', ActionType: 'OpenQuery' })]);
  const bound = windows[0].temporal!;
  const goodRule: AlsWindowWrittenRule = {
    id: 'VS2_01', ref: 'VS2_01', logic: formatTemporal(bound), targetField: 'V1.EC.ECSTDAT', visits: 'V1',
  };
  const ok = compareAlsDateWindows(windows, [goodRule], () => null, () => false, parseTemporal, sameTemporal);
  assert.deepEqual(ok, { ok: true, blocked: [] }, '地址化 logic 与地址化窗口逐键一致');
  const varLogic = compareAlsDateWindows(windows, [{ ...goodRule, logic: formatTemporal({ kind: 'order', left: 'Var1', right: 'Var2', op: '<' }) }], () => null, () => false, parseTemporal, sameTemporal);
  assert.match(varLogic.blocked[0], /^MISMATCH ref=VS2_01 row=2 kind=temporal_direction_or_bounds rule=VS2_01( kind_of=\w+)?$/, '变量名操作数与全地址窗口不一致即拒，不剥 RN 不猜映射');
});
