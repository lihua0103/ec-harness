/** A01-02 r10-S2：ALS 变量级地址解析单测（合成夹具；主控决议键法/保留字/记录号/语义列 fail-closed）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveAlsAddressSegments,
  buildAlsVariableAddressIndex,
  buildAlsOpenQueryActionIndex,
  type AlsAddressResolution,
} from '../src/als-temporal-address.ts';
import { formatTemporal, parseTemporal, sameTemporal } from '../src/time-window.ts';

/** 判别收窄助手：只取 unresolved 的 reason；ok 时返回 `ok:<address>`，相等断言必然失败而非误报。 */
const reasonOf = (resolution: AlsAddressResolution): string =>
  resolution.status === 'unresolved' ? resolution.reason : `ok:${resolution.address}`;

const VARIABLES_HEADER = ['CheckOID', 'VariableName', 'EventOID', 'FormOID', 'ItemGroupOID', 'ItemOID', 'RecordNo', 'PageNo', 'EventNo', 'GetValueType', 'LogicalRecordPosition', 'Scope', 'SortBy', 'ModifyWithoutActive', 'IsInactivedCalculate'];
const ACTIONS_HEADER = ['CheckOID', 'EventOID', 'FormOID', 'ItemGroupOID', 'ItemOID', 'RecordNo', 'PageNo', 'EventNo', 'LogicalRecordPosition', 'Scope', 'SortBy', 'FollowVariableName', 'ActionType', 'ActionString', 'ActionOptions', 'ActionDynamicOption'];
const cv = (over: Record<string, string>): string[] => VARIABLES_HEADER.map((name) => over[name] ?? '');
const ca = (over: Record<string, string>): string[] => ACTIONS_HEADER.map((name) => over[name] ?? '');

test('段规则：未指定/指定事件 × 记录号四态地址（记录段 .R 编码，源仍数字）', () => {
  assert.deepEqual(resolveAlsAddressSegments('', 'VS2', 'VSTIM', ''), { status: 'ok', address: 'VS2.VSTIM', event: '' });
  assert.deepEqual(resolveAlsAddressSegments('', 'VS2', 'VSTIM', '2'), { status: 'ok', address: 'UNSPECIFIED.VS2.VSTIM.R2', event: '', recordNo: 2 });
  assert.deepEqual(resolveAlsAddressSegments('V1', 'F', 'I', ''), { status: 'ok', address: 'V1.F.I', event: 'V1' });
  assert.deepEqual(resolveAlsAddressSegments('V1', 'F', 'I', '3'), { status: 'ok', address: 'V1.F.I.R3', event: 'V1', recordNo: 3 });
});

test('段规则拒绝：Form/Item 缺失、非法标识符、坏记录号、保留字 UNSPECIFIED（忽略大小写）', () => {
  assert.equal(reasonOf(resolveAlsAddressSegments('', '', 'I', '')), 'FORM_ITEM_MISSING');
  assert.equal(reasonOf(resolveAlsAddressSegments('', 'F', '', '1')), 'FORM_ITEM_MISSING');
  assert.equal(reasonOf(resolveAlsAddressSegments('9E', 'F', 'I', '')), 'IDENTIFIER_INVALID:event=9E');
  assert.equal(reasonOf(resolveAlsAddressSegments('', 'F 1', 'I', '')), 'IDENTIFIER_INVALID:form=F 1');
  assert.equal(reasonOf(resolveAlsAddressSegments('', 'F', 'I', '0')), 'RECORDNO_INVALID:0');
  assert.equal(reasonOf(resolveAlsAddressSegments('', 'F', 'I', 'x')), 'RECORDNO_INVALID:x');
  assert.equal(reasonOf(resolveAlsAddressSegments('', 'F', 'I', '99999999999999999999')), 'RECORDNO_INVALID:99999999999999999999', '超安全整数拒');
  assert.equal(reasonOf(resolveAlsAddressSegments('UNSPECIFIED', 'F', 'I', '')), 'RESERVED_EVENT:UNSPECIFIED');
  assert.equal(reasonOf(resolveAlsAddressSegments('unspecified', 'F', 'I', '')), 'RESERVED_EVENT:unspecified');
});

test('记录段编码：原始 R2 词形拒；源数字落笔 .R 编码且作谓词操作数 .2 断词拒、.R2 可解析、.R1 不混', () => {
  assert.equal(reasonOf(resolveAlsAddressSegments('', 'VS2', 'VSTIM', 'R2')), 'RECORDNO_INVALID:R2', '源单元格不接纳 R 前缀编码词形');
  const r2 = resolveAlsAddressSegments('', 'VS2', 'VSTIM', '2');
  const r1 = resolveAlsAddressSegments('EV1', 'VS2', 'VSTIM', '1');
  assert.ok(r2.status === 'ok' && r2.address === 'UNSPECIFIED.VS2.VSTIM.R2' && r2.recordNo === 2, '源数字 2 → 地址 .R2、recordNo 仍 2');
  assert.ok(r1.status === 'ok' && r1.address === 'EV1.VS2.VSTIM.R1' && r1.recordNo === 1, '源数字 1 → 地址 .R1，与 R2 不混');
  const dottedDigit = parseTemporal(formatTemporal({ kind: 'order', left: 'UNSPECIFIED.VS2.VSTIM.2', right: 'VSTIM_02', op: '<' }));
  assert.equal(dottedDigit, null, '数字段 .2 被 firewhen 词法断词（TRAILING_TOKENS），不得作为谓词操作数');
  const r2Spec = { kind: 'order' as const, left: 'UNSPECIFIED.VS2.VSTIM.R2', right: 'VSTIM_02', op: '<' as const };
  const parsed = parseTemporal(formatTemporal(r2Spec));
  assert.ok(parsed !== null && sameTemporal(parsed, r2Spec), '.R2 编码地址可作谓词操作数并 round-trip 相等');
});

test('段数不变式：空/带 Event 带记录均四段，记录段恒第 4 段且 R 前缀正整数', () => {
  for (const [event, recordNo] of [['', '2'], ['EV1', '1']] as const) {
    const resolution = resolveAlsAddressSegments(event, 'VS2', 'VSTIM', recordNo);
    assert.ok(resolution.status === 'ok', `event=${event || "''"} 应解析成功`);
    if (resolution.status !== 'ok') continue;
    const segments = resolution.address.split('.');
    assert.equal(segments.length, 4, `event=${event || "''"} 恒四段`);
    assert.match(segments[3] ?? '', /^R[1-9][0-9]*$/, `event=${event || "''"} 第 4 段为 R 编码记录段`);
  }
});

test('变量索引：StandardValue 通过；非 StandardValue/Scope/LRP 仅相关变量 lookup 拒', () => {
  const index = buildAlsVariableAddressIndex([
    VARIABLES_HEADER,
    cv({ CheckOID: 'C1', VariableName: 'Var1', FormOID: 'F', ItemOID: 'I', GetValueType: 'StandardValue' }),
    cv({ CheckOID: 'C1', VariableName: 'Var2', FormOID: 'F', ItemOID: 'I2', GetValueType: 'Other' }),
    cv({ CheckOID: 'C1', VariableName: 'Var3', EventOID: 'E', FormOID: 'F', ItemOID: 'I3', GetValueType: 'StandardValue', Scope: 'X' }),
    cv({ CheckOID: 'C1', VariableName: 'Var4', FormOID: 'F', ItemOID: 'I4', GetValueType: 'StandardValue', LogicalRecordPosition: 'Y' }),
  ]);
  assert.deepEqual(index.issues, []);
  const ok = index.lookup('C1', 'Var1');
  assert.equal(ok.status, 'ok');
  assert.equal(ok.status === 'ok' && ok.address, 'F.I');
  assert.match(reasonOf(index.lookup('C1', 'Var2')), /^VALUE_TYPE_UNVERIFIED:Other$/);
  assert.match(reasonOf(index.lookup('C1', 'Var3')), /^SCOPE_UNVERIFIED:X$/);
  assert.match(reasonOf(index.lookup('C1', 'Var4')), /^LRP_UNVERIFIED:Y$/);
  assert.match(reasonOf(index.lookup('C1', 'Var9')), /^VAR_MAP_MISSING:Var9@C1$/);
});

test('变量索引：同键异记录拒；缺列结构阻断', () => {
  const dup = buildAlsVariableAddressIndex([
    VARIABLES_HEADER,
    cv({ CheckOID: 'C1', VariableName: 'Var1', FormOID: 'F', ItemOID: 'I', RecordNo: '1', GetValueType: 'StandardValue' }),
    cv({ CheckOID: 'C1', VariableName: 'var1', FormOID: 'F', ItemOID: 'I', RecordNo: '2', GetValueType: 'StandardValue' }),
  ]);
  assert.equal(dup.issues.length, 1);
  assert.match(dup.issues[0] ?? '', /^DUPLICATE_VARIABLE_ADDRESS:c1\|var1 rows=2,3$/);
  const noCol = buildAlsVariableAddressIndex([['CheckOID', 'VariableName']]);
  assert.match(noCol.issues[0] ?? '', /^VARIABLES_COLUMN_MISSING:/);
  assert.match(reasonOf(noCol.lookup('C', 'V')), /^VARIABLES_COLUMN_MISSING:/);
});

test('真实 6 必需列名即可解析；可选列缺位不校验对应语义、不全局拦', () => {
  const SIX = ['CheckOID', 'VariableName', 'EventOID', 'FormOID', 'ItemGroupOID', 'ItemOID'];
  const row6 = (over: Record<string, string>): string[] => SIX.map((name) => over[name] ?? '');
  const index = buildAlsVariableAddressIndex([
    SIX,
    row6({ CheckOID: 'C1', VariableName: 'Var1', EventOID: 'E1', FormOID: 'F1', ItemGroupOID: 'G1', ItemOID: 'I1' }),
    row6({ CheckOID: 'C1', VariableName: 'Var2', FormOID: 'F2', ItemGroupOID: 'G2', ItemOID: 'I2' }),
  ]);
  assert.deepEqual(index.issues, []);
  const addrOf = (checkOid: string, variable: string): string => {
    const resolution = index.lookup(checkOid, variable);
    return resolution.status === 'ok' ? resolution.address : `unresolved:${resolution.reason}`;
  };
  assert.equal(addrOf('C1', 'Var1'), 'E1.F1.I1');
  assert.equal(addrOf('C1', 'Var2'), 'F2.I2');
});

test('动作索引：仅 CheckOID+ActionType 两列可索引；地址列缺位逐条 unresolved 不全局拦', () => {
  const index = buildAlsOpenQueryActionIndex([
    ['CheckOID', 'ActionType'],
    ['C1', 'OpenQuery'],
    ['C2', 'SetItemVisible'],
  ]);
  assert.deepEqual(index.issues, []);
  const entry = index.byCheck.get('c1')?.[0];
  assert.equal(entry?.sourceRow, 2);
  assert.equal(entry?.address.status === 'unresolved' ? entry.address.reason : '', 'FORM_ITEM_MISSING');
  assert.equal(index.byCheck.has('c2'), false, '非 OpenQuery 不入索引');
});

test('动作索引：仅 OpenQuery 入索引；目标地址含 UNSPECIFIED 记录号段；缺列阻断', () => {
  const index = buildAlsOpenQueryActionIndex([
    ACTIONS_HEADER,
    ca({ CheckOID: 'C1', FormOID: 'VS2', ItemOID: 'VSTIM', RecordNo: '2', ActionType: 'OpenQuery', ActionString: 'q1' }),
    ca({ CheckOID: 'C1', FormOID: 'F9', ItemOID: 'X', ActionType: 'SetItemVisible' }),
    ca({ CheckOID: 'C2', EventOID: 'E2', FormOID: 'F', ItemOID: 'I', ActionType: 'OpenQuery' }),
  ]);
  assert.deepEqual(index.issues, []);
  assert.equal(index.byCheck.get('c1')?.length, 1);
  const entry = index.byCheck.get('c1')?.[0];
  assert.equal(entry?.sourceRow, 2);
  assert.equal(entry?.event, '');
  assert.equal(entry?.address.status === 'ok' && entry.address.address, 'UNSPECIFIED.VS2.VSTIM.R2');
  const c2 = index.byCheck.get('c2')?.[0];
  assert.equal(c2?.address.status === 'ok' && c2.address.address, 'E2.F.I');
  const noCol = buildAlsOpenQueryActionIndex([['CheckOID']]);
  assert.match(noCol.issues[0] ?? '', /^ACTIONS_COLUMN_MISSING:/);
});
