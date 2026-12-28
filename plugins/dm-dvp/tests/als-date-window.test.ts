/** A01-02 r9：ALS 有向日期窗独立抽取 + 实写规则对照单测（全部合成夹具，不含业务数据）。
 *  覆盖：显式方言三类（直接比较 / compareDateTime / 镜像锚 Var2）、恰次日等值窗、闭区间端点、
 *  一元守卫结构剥离（不硬编码脱敏名）、表头大小写与 sourceRow、Enable 过滤、映射缺失/歧义/不全、
 *  额外条件、未知语法（!=/单字段/无 addDay 直接比较）、结构缺列与重复 OID 阻断、
 *  对照四类（UNVERIFIED/MISSING/AMBIGUOUS/MISMATCH）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveAlsDateWindows, compareAlsDateWindows, type AlsDateWindow, type AlsWindowWrittenRule } from '../src/als-date-window.ts';
import type { DateWindowSpec } from '../src/date-window.ts';
import { formatTemporal, parseTemporal, sameTemporal } from '../src/time-window.ts';
import type { TemporalSpec } from '../src/time-window.ts';

const CHECKS_HEADER = ['OID', 'Name', 'EnableStatus', 'ExecuteWhenMigrating', 'Description', 'AnchorDataPoint', 'PreCondition'];
const VARIABLES_HEADER = ['CheckOID', 'VariableName', 'EventOID', 'FormOID', 'ItemGroupOID', 'ItemOID'];
const VARIABLES_HEADER_R2 = ['CheckOID', 'VariableName', 'EventOID', 'FormOID', 'ItemGroupOID', 'ItemOID', 'RecordNo', 'PageNo', 'EventNo', 'GetValueType', 'LogicalRecordPosition', 'Scope', 'SortBy', 'ModifyWithoutActive', 'IsInactivedCalculate'];
const ACTIONS_HEADER = ['CheckOID', 'EventOID', 'FormOID', 'ItemGroupOID', 'ItemOID', 'RecordNo', 'PageNo', 'EventNo', 'LogicalRecordPosition', 'Scope', 'SortBy', 'FollowVariableName', 'ActionType', 'ActionString', 'ActionOptions', 'ActionDynamicOption'];

const row = (header: readonly string[], over: Record<string, string>): string[] => header.map((name) => over[name] ?? '');

const GUARDS = 'isNoqo2p0q(Var2 ) & isNoqo2p0q(Var1 ) & ';
const VARS_STD = [
  row(VARIABLES_HEADER, { CheckOID: 'CHK_A', VariableName: 'Var1', EventOID: 'V1', FormOID: 'VS11', ItemGroupOID: 'VS11_1', ItemOID: 'VSDAT' }),
  row(VARIABLES_HEADER, { CheckOID: 'CHK_A', VariableName: 'Var2', EventOID: 'V2', FormOID: 'SV', ItemGroupOID: 'SV', ItemOID: 'VISDAT' }),
];
const WINDOW_21_35: DateWindowSpec = { start: 'V1.VS11.VSDAT', end: 'V2.SV.VISDAT', min: 21, max: 35, minInclusive: true, maxInclusive: true };

const singleCheck = (precondition: string, variables: readonly (readonly string[])[] = VARS_STD): AlsDateWindow[] =>
  deriveAlsDateWindows(
    [CHECKS_HEADER, row(CHECKS_HEADER, { OID: 'CHK_A', Name: 'N', EnableStatus: 'Enable', PreCondition: precondition })],
    [VARIABLES_HEADER, ...variables],
  );

test('直接比较方言：合法闭区间 [21,35]，守卫结构剥离，Var→EventOID.FormOID.ItemOID 保留', () => {
  const windows = singleCheck(`${GUARDS}(Var2 > addDay(Var1,35) | Var2 < addDay(Var1,21))`);
  assert.deepEqual(windows, [{ ref: 'CHK_A', sourceRow: 2, spec: WINDOW_21_35 }]);
});

test('compareDateTime 方言与直接比较同窗（跨方言一致性）：==1 ⇔ A<B、==-1 ⇔ A>B', () => {
  const windows = singleCheck(`${GUARDS}(compareDateTime(addDay(Var1,35) ,Var2 )==1 | compareDateTime(addDay(Var1,21) ,Var2 )==-1)`);
  assert.deepEqual(windows, [{ ref: 'CHK_A', sourceRow: 2, spec: WINDOW_21_35 }]);
});

test('镜像锚 Var2（操作数互换+符号反转）：start=Var2 身份、方向随锚翻转', () => {
  const windows = singleCheck('(compareDateTime(addDay(Var2,13), Var1)==1 | compareDateTime(addDay(Var2,3), Var1)==-1)');
  assert.deepEqual(windows, [{
    ref: 'CHK_A', sourceRow: 2,
    spec: { start: 'V2.SV.VISDAT', end: 'V1.VS11.VSDAT', min: 3, max: 13, minInclusive: true, maxInclusive: true },
  }]);
});

test('恰次日 1/1 等值窗：min===max 闭区间，单独可辨', () => {
  const windows = singleCheck(`${GUARDS}(Var2 > addDay(Var1,1) | Var2 < addDay(Var1,1))`);
  assert.deepEqual(windows, [{
    ref: 'CHK_A', sourceRow: 2,
    spec: { start: 'V1.VS11.VSDAT', end: 'V2.SV.VISDAT', min: 1, max: 1, minInclusive: true, maxInclusive: true },
  }]);
});

test('表头不区分大小写；sourceRow 含表头行计数（数据行 44 → sourceRow 44）；空行不占名但占行号', () => {
  const header = ['oid', 'name', 'enablestatus', 'executewhenmigrating', 'description', 'anchordatapoint', 'precondition'];
  const checks: unknown[][] = [header];
  for (let i = 0; i < 42; i++) checks.push(CHECKS_HEADER.map(() => ''));
  checks.push(['CHK_A', 'N', 'Enable', '', '', '', GUARDS + '(Var2 > addDay(Var1,35) | Var2 < addDay(Var1,21))']);
  const windows = deriveAlsDateWindows(checks, [VARIABLES_HEADER, ...VARS_STD]);
  assert.equal(windows.length, 1);
  assert.equal(windows[0].sourceRow, 44);
  assert.deepEqual(windows[0].spec, WINDOW_21_35);
});

test('Enable 过滤与空 PreCondition：非 Enable 行、无表达式行不产窗口项', () => {
  const windows = deriveAlsDateWindows(
    [
      CHECKS_HEADER,
      row(CHECKS_HEADER, { OID: 'CHK_OFF', EnableStatus: 'Disable', PreCondition: '(Var2 > addDay(Var1,35) | Var2 < addDay(Var1,21))' }),
      row(CHECKS_HEADER, { OID: 'CHK_BLANK', EnableStatus: 'Enable', PreCondition: '' }),
    ],
    [VARIABLES_HEADER, ...VARS_STD],
  );
  assert.deepEqual(windows, []);
});

test('不含日期方言函数的表达式不是窗口候选（不产项、不误报）', () => {
  assert.deepEqual(singleCheck('isNoqo2p0q(Var2 ) & (Var2 > Var1)'), []);
});

test('未知语法阻断：!= 不可解析为窗口', () => {
  const windows = singleCheck(`${GUARDS}(Var2 != addDay(Var1,35) | Var2 < addDay(Var1,21))`);
  assert.equal(windows.length, 1);
  assert.equal(windows[0].spec, undefined);
  assert.match(windows[0].reason ?? '', /^UNRECOGNIZED_WINDOW_SYNTAX:/);
});

test('单字段（同变量自比）阻断', () => {
  const windows = singleCheck(`${GUARDS}(Var1 > addDay(Var1,35) | Var1 < addDay(Var1,21))`);
  assert.match(windows[0].reason ?? '', /^SINGLE_FIELD:/);
});

test('额外条件（非一元守卫的多参调用）保留未核原因；单守卫不阻断窗口本身', () => {
  const windows = singleCheck(`isNoqo2p0q(Var1 ) & (Var2 > addDay(Var1,35) | Var2 < addDay(Var1,21)) & CheckText(Var1 ,Var2 )`);
  assert.match(windows[0].reason ?? '', /^EXTRA_CONDITION:.*CheckText/);
});

test('变量映射缺失/歧义/不全逐条未核（按 CheckOID+VariableName）', () => {
  const missing = singleCheck(`${GUARDS}(Var2 > addDay(Var9,35) | Var2 < addDay(Var9,21))`);
  assert.match(missing[0].reason ?? '', /^VAR_MAP_MISSING:Var9$/);
  const ambiguousVars = [
    ...VARS_STD,
    row(VARIABLES_HEADER, { CheckOID: 'CHK_A', VariableName: 'Var1', EventOID: 'V1', FormOID: 'VS11', ItemGroupOID: 'X', ItemOID: 'OTHER' }),
  ];
  const ambiguous = singleCheck(`${GUARDS}(Var2 > addDay(Var1,35) | Var2 < addDay(Var1,21))`, ambiguousVars);
  assert.match(ambiguous[0].reason ?? '', /^VAR_MAP_AMBIGUOUS:Var1$/);
  const incompleteVars = [row(VARIABLES_HEADER, { CheckOID: 'CHK_A', VariableName: 'Var1', EventOID: 'V1', FormOID: 'VS11' }), VARS_STD[1]];
  const incomplete = singleCheck(`${GUARDS}(Var2 > addDay(Var1,35) | Var2 < addDay(Var1,21))`, incompleteVars);
  assert.match(incomplete[0].reason ?? '', /^VAR_MAP_INCOMPLETE:Var1$/);
});

test('重复 OID：第二行 DUPLICATE_CHECK_OID 阻断，首行仍出窗口', () => {
  const precondition = `${GUARDS}(Var2 > addDay(Var1,35) | Var2 < addDay(Var1,21))`;
  const windows = deriveAlsDateWindows(
    [
      CHECKS_HEADER,
      row(CHECKS_HEADER, { OID: 'CHK_A', EnableStatus: 'Enable', PreCondition: precondition }),
      row(CHECKS_HEADER, { OID: 'CHK_A', EnableStatus: 'Enable', PreCondition: precondition }),
    ],
    [VARIABLES_HEADER, ...VARS_STD],
  );
  assert.equal(windows.length, 2);
  assert.equal(windows[0].spec !== undefined, true);
  assert.match(windows[1].reason ?? '', /^DUPLICATE_CHECK_OID:first_row=2$/);
});

test('结构缺列阻断：Checks 缺 PreCondition / CheckVariables 缺 ItemOID 均产 reason 项不静默', () => {
  const noPre = deriveAlsDateWindows([CHECKS_HEADER.slice(0, 6)], [VARIABLES_HEADER, ...VARS_STD]);
  assert.match(noPre[0].reason ?? '', /^CHECKS_COLUMN_MISSING:precondition$/);
  const noItem = deriveAlsDateWindows(
    [CHECKS_HEADER, row(CHECKS_HEADER, { OID: 'CHK_A', EnableStatus: 'Enable', PreCondition: GUARDS + '(Var2 > addDay(Var1,35) | Var2 < addDay(Var1,21))' })],
    [VARIABLES_HEADER.slice(0, 5)],
  );
  assert.match(noItem[0].reason ?? '', /^VARIABLES_COLUMN_MISSING:itemoid$/);
});

const STUB_SPEC: DateWindowSpec = { start: 'A', end: 'B', min: 0, max: 7, minInclusive: true, maxInclusive: true };
const parseOk = (logic: string): DateWindowSpec | null => (logic === 'GOOD' ? STUB_SPEC : null);
const sameOk = (a: DateWindowSpec, b: DateWindowSpec): boolean => JSON.stringify(a) === JSON.stringify(b);

test('对照：命中即 ok；ref 缺省回退规则 id', () => {
  const windows: AlsDateWindow[] = [{ ref: 'CHK_A', sourceRow: 2, spec: STUB_SPEC }];
  const written: AlsWindowWrittenRule[] = [{ id: 'CHK_A', logic: 'GOOD' }];
  assert.deepEqual(compareAlsDateWindows(windows, written, parseOk, sameOk), { ok: true, blocked: [] });
});

test('对照四类结构化阻断：UNVERIFIED / MISSING / AMBIGUOUS / MISMATCH（含行证）', () => {
  const base = (windows: AlsDateWindow[], written: AlsWindowWrittenRule[]) =>
    compareAlsDateWindows(windows, written, parseOk, sameOk);
  const unverified = base([{ ref: 'CHK_A', sourceRow: 44, reason: 'VAR_MAP_MISSING:Var9' }], [{ id: 'CHK_A', logic: 'GOOD' }]);
  assert.equal(unverified.ok, false);
  assert.match(unverified.blocked[0], /^UNVERIFIED ref=CHK_A row=44 reason=VAR_MAP_MISSING:Var9$/);
  const missing = base([{ ref: 'CHK_A', sourceRow: 2, spec: STUB_SPEC }], [{ id: 'OTHER', logic: 'GOOD' }]);
  assert.match(missing.blocked[0], /^MISSING ref=CHK_A row=2 /);
  const ambiguous = base(
    [{ ref: 'CHK_A', sourceRow: 2, spec: STUB_SPEC }],
    [{ id: 'U-1', ref: 'CHK_A', logic: 'GOOD' }, { id: 'U-2', ref: 'CHK_A', logic: 'GOOD' }],
  );
  assert.match(ambiguous.blocked[0], /^AMBIGUOUS ref=CHK_A row=2 rules=U-1,U-2$/);
  const noLogic = base([{ ref: 'CHK_A', sourceRow: 2, spec: STUB_SPEC }], [{ id: 'U-1', ref: 'CHK_A' }]);
  assert.match(noLogic.blocked[0], /^MISMATCH ref=CHK_A row=2 kind=no_logic rule=U-1$/);
  const notParseable = base([{ ref: 'CHK_A', sourceRow: 2, spec: STUB_SPEC }], [{ id: 'U-1', ref: 'CHK_A', logic: 'A != B' }]);
  assert.match(notParseable.blocked[0], /^MISMATCH ref=CHK_A row=2 kind=not_parseable_as_window rule=U-1 /);
  const wrong = base([{ ref: 'CHK_A', sourceRow: 2, spec: { ...STUB_SPEC, min: 21 } }], [{ id: 'U-1', ref: 'CHK_A', logic: 'GOOD' }]);
  assert.match(wrong.blocked[0], /^MISMATCH ref=CHK_A row=2 kind=direction_or_bounds rule=U-1 expected=/);
});

// ---- r10-S2：actions 模式（时间语义 + 动作目标/记录号 + temporal 对照）----

const r2vars = (over: Record<string, string>): string[] => VARIABLES_HEADER_R2.map((name) => over[name] ?? '');
const r2action = (over: Record<string, string>): string[] => ACTIONS_HEADER.map((name) => over[name] ?? '');
const R2_VARS = [
  r2vars({ CheckOID: 'VS2_01', VariableName: 'Var1', EventOID: 'V1', FormOID: 'EC', ItemOID: 'ECSTDAT', GetValueType: 'StandardValue' }),
  r2vars({ CheckOID: 'VS2_01', VariableName: 'Var2', EventOID: 'V2', FormOID: 'VS2', ItemOID: 'VSTIM', RecordNo: '1', GetValueType: 'StandardValue' }),
  r2vars({ CheckOID: 'VS2_02', VariableName: 'Var1', EventOID: 'V1', FormOID: 'EC', ItemOID: 'ECENDAT', GetValueType: 'StandardValue' }),
  r2vars({ CheckOID: 'VS2_02', VariableName: 'Var2', FormOID: 'VS2', ItemOID: 'VSTIM', RecordNo: '2', GetValueType: 'StandardValue' }),
];
const GUARD1 = 'isNoqo2p0q(Var1 ) & ';
const orderPre = (a: string, b: string): string => `${GUARD1}isNoqo2p0q(${b} ) & compareDateTime(${a} ,${b} )==1`;

test('actions 模式：order 窗产 temporal+动作地址；动作目标须属窗端点（端点地址 Event.Form.Item）', () => {
  const windows = deriveAlsDateWindows(
    [CHECKS_HEADER, row(CHECKS_HEADER, { OID: 'VS2_01', EnableStatus: 'Enable', PreCondition: orderPre('Var1', 'Var2') })],
    [VARIABLES_HEADER_R2, ...R2_VARS],
    [ACTIONS_HEADER, r2action({ CheckOID: 'VS2_01', EventOID: 'V1', FormOID: 'EC', ItemOID: 'ECSTDAT', ActionType: 'OpenQuery' })],
  );
  assert.deepEqual(windows, [{
    ref: 'VS2_01', sourceRow: 2,
    temporal: { kind: 'order', left: 'V1.EC.ECSTDAT', right: 'V2.VS2.VSTIM.R1', op: '<' },
    actionTarget: 'V1.EC.ECSTDAT', actionEvent: 'V1', actionRow: 2,
  }]);
});

test('actions 模式：空事件带记录号 → UNSPECIFIED.Form.Item.RN；目标不属端点/缺动作/多动作全拒', () => {
  const derive = (actions: string[][]): AlsDateWindow[] => deriveAlsDateWindows(
    [CHECKS_HEADER, row(CHECKS_HEADER, { OID: 'VS2_02', EnableStatus: 'Enable', PreCondition: orderPre('Var1', 'Var2') })],
    [VARIABLES_HEADER_R2, ...R2_VARS],
    [ACTIONS_HEADER, ...actions],
  );
  const ok = derive([r2action({ CheckOID: 'VS2_02', FormOID: 'VS2', ItemOID: 'VSTIM', RecordNo: '2', ActionType: 'OpenQuery' })]);
  assert.equal(ok[0].actionTarget, 'UNSPECIFIED.VS2.VSTIM.R2');
  assert.equal(ok[0].actionEvent, '');
  assert.equal(ok[0].actionRow, 2);
  assert.deepEqual(ok[0].temporal, { kind: 'order', left: 'V1.EC.ECENDAT', right: 'UNSPECIFIED.VS2.VSTIM.R2', op: '<' });
  const wrongTarget = derive([r2action({ CheckOID: 'VS2_02', FormOID: 'OTHER', ItemOID: 'X', ActionType: 'OpenQuery' })]);
  assert.match(wrongTarget[0].reason ?? '', /^ACTION_TARGET_NOT_ENDPOINT:OTHER\.X$/);
  const missing = derive([]);
  assert.match(missing[0].reason ?? '', /^ACTION_MISSING:/);
  const ambiguous = derive([
    r2action({ CheckOID: 'VS2_02', FormOID: 'VS2', ItemOID: 'VSTIM', RecordNo: '2', ActionType: 'OpenQuery' }),
    r2action({ CheckOID: 'VS2_02', FormOID: 'VS2', ItemOID: 'VSTIM', RecordNo: '3', ActionType: 'OpenQuery' }),
  ]);
  assert.match(ambiguous[0].reason ?? '', /^ACTION_AMBIGUOUS:openquery=2$/);
});

test('actions 模式：动作无地址逐行 ACTION_TARGET_UNRESOLVED 不建全局伪行；非时间检查不产窗口项', () => {
  const windows = deriveAlsDateWindows(
    [
      CHECKS_HEADER,
      row(CHECKS_HEADER, { OID: 'VS2_01', EnableStatus: 'Enable', PreCondition: orderPre('Var1', 'Var2') }),
      row(CHECKS_HEADER, { OID: 'CHK_P', EnableStatus: 'Enable', PreCondition: 'A == B' }),
    ],
    [VARIABLES_HEADER_R2, ...R2_VARS.slice(0, 2)],
    [ACTIONS_HEADER, r2action({ CheckOID: 'VS2_01', ActionType: 'OpenQuery' })],
  );
  assert.equal(windows.length, 1, '非时间检查不产项，动作异常不建全局伪行');
  assert.match(windows[0].reason ?? '', /^ACTION_TARGET_UNRESOLVED:FORM_ITEM_MISSING$/);
  assert.equal(windows[0].ref, 'VS2_01');
});

test('actions 模式：旧日窗路径保留并附动作地址；未识别时间式 fail-closed；变量映射缺列阻断', () => {
  const dayWindows = deriveAlsDateWindows(
    [CHECKS_HEADER, row(CHECKS_HEADER, { OID: 'CHK_A', EnableStatus: 'Enable', PreCondition: GUARDS + '(Var2 > addDay(Var1,35) | Var2 < addDay(Var1,21))' })],
    [VARIABLES_HEADER_R2, ...R2_VARS.slice(0, 2).map((v) => v.map((x, i) => (i === 0 ? 'CHK_A' : x)))],
    [ACTIONS_HEADER, r2action({ CheckOID: 'CHK_A', EventOID: 'V1', FormOID: 'EC', ItemOID: 'ECSTDAT', ActionType: 'OpenQuery' })],
  );
  assert.equal(dayWindows[0].spec !== undefined, true);
  // r10-RN v2（QA R3）：三参日窗身份走地址岗统一解析——Var2 带 RecordNo=1 → 端点保留 .R1 词形。
  assert.deepEqual(dayWindows[0].spec, {
    start: 'V1.EC.ECSTDAT', end: 'V2.VS2.VSTIM.R1', min: 21, max: 35, minInclusive: true, maxInclusive: true,
  });
  assert.equal(dayWindows[0].actionTarget, 'V1.EC.ECSTDAT');
  assert.equal(dayWindows[0].temporal, undefined);
  const legacy = singleCheck(`${GUARDS}compareDateTime(Var1 ,Var2 )==1`);
  // 两参旧路径：r9 方言文法不认无 addDay 的裸比较，落 EXTRA_CONDITION（r9 既有 fail-closed 行为不变）。
  assert.match(legacy[0].reason ?? '', /^EXTRA_CONDITION:/);
  // 产品QA 口径：6 必需列名（不按列数切片）即可解析时间变量；缺必需列名才全局拦。
  const sixHeader = ['CheckOID', 'VariableName', 'EventOID', 'FormOID', 'ItemGroupOID', 'ItemOID'];
  const stripTo = (header: string[]): (v: string[]) => string[] =>
    (v) => header.map((name) => v[VARIABLES_HEADER_R2.indexOf(name)] ?? '');
  const sixVars = deriveAlsDateWindows(
    [CHECKS_HEADER, row(CHECKS_HEADER, { OID: 'VS2_01', EnableStatus: 'Enable', PreCondition: orderPre('Var1', 'Var2') })],
    [sixHeader, ...R2_VARS.slice(0, 2).map(stripTo(sixHeader))],
    [ACTIONS_HEADER, r2action({ CheckOID: 'VS2_01', EventOID: 'V1', FormOID: 'EC', ItemOID: 'ECSTDAT', ActionType: 'OpenQuery' })],
  );
  assert.equal(sixVars[0].temporal !== undefined, true);
  assert.equal(sixVars[0].actionTarget, 'V1.EC.ECSTDAT');
  const fourHeader = ['CheckOID', 'VariableName', 'FormOID', 'ItemOID'];
  const missingRequired = deriveAlsDateWindows(
    [CHECKS_HEADER, row(CHECKS_HEADER, { OID: 'VS2_01', EnableStatus: 'Enable', PreCondition: orderPre('Var1', 'Var2') })],
    [fourHeader, ...R2_VARS.slice(0, 2).map(stripTo(fourHeader))],
    [ACTIONS_HEADER, r2action({ CheckOID: 'VS2_01', FormOID: 'EC', ItemOID: 'ECSTDAT', ActionType: 'OpenQuery' })],
  );
  assert.match(missingRequired[0].reason ?? '', /^VARIABLES_COLUMN_MISSING:/);
});

const temporalOk = parseTemporal;
const temporalSame = sameTemporal;
const ORDER_SPEC: TemporalSpec = { kind: 'order', left: 'Var1', right: 'Var2', op: '<' };

test('对照：temporal 命中 ok；比较器缺位 COMPARATOR_MISSING 不放行；方向/目标/访视不符逐类拒', () => {
  const temporalWindow: AlsDateWindow = {
    ref: 'VS2_01', sourceRow: 2, temporal: ORDER_SPEC,
    actionTarget: 'V1.EC.ECSTDAT', actionEvent: 'V1', actionRow: 2,
  };
  const goodRule: AlsWindowWrittenRule = {
    id: 'VS2_01', logic: formatTemporal(ORDER_SPEC), targetField: 'V1.EC.ECSTDAT', visits: 'V1',
  };
  const ok = compareAlsDateWindows([temporalWindow], [goodRule], parseOk, sameOk, temporalOk, temporalSame);
  assert.deepEqual(ok, { ok: true, blocked: [] });
  const noComparator = compareAlsDateWindows([temporalWindow], [goodRule], parseOk, sameOk);
  assert.match(noComparator.blocked[0], /^COMPARATOR_MISSING ref=VS2_01 row=2 /);
  const wrongTemporal = compareAlsDateWindows(
    [temporalWindow],
    [{ ...goodRule, logic: formatTemporal({ ...ORDER_SPEC, op: '>' }) }],
    parseOk, sameOk, temporalOk, temporalSame);
  assert.match(wrongTemporal.blocked[0], /^MISMATCH ref=VS2_01 row=2 kind=temporal_direction_or_bounds rule=VS2_01 /);
  const wrongTarget = compareAlsDateWindows(
    [temporalWindow], [{ ...goodRule, targetField: 'OTHER.X' }], parseOk, sameOk, temporalOk, temporalSame);
  assert.match(wrongTarget.blocked[0], /^MISMATCH ref=VS2_01 row=2 kind=target_field rule=VS2_01$/);
  const noTarget = compareAlsDateWindows(
    [temporalWindow], [{ ...goodRule, targetField: undefined }], parseOk, sameOk, temporalOk, temporalSame);
  assert.match(noTarget.blocked[0], /^MISMATCH ref=VS2_01 row=2 kind=no_target_field rule=VS2_01$/);
  const visitsAll = compareAlsDateWindows(
    [temporalWindow], [{ ...goodRule, visits: 'All' }], parseOk, sameOk, temporalOk, temporalSame);
  assert.match(visitsAll.blocked[0], /^MISMATCH ref=VS2_01 row=2 kind=visits_all rule=VS2_01$/);
  const visitsWrongUn = compareAlsDateWindows(
    [temporalWindow], [{ ...goodRule, visits: 'V9' }], parseOk, sameOk, temporalOk, temporalSame);
  assert.match(visitsWrongUn.blocked[0], /^MISMATCH ref=VS2_01 row=2 kind=visits_un rule=VS2_01$/);
  const unspecified = compareAlsDateWindows(
    [{ ...temporalWindow, actionEvent: '' }], [{ ...goodRule, visits: 'V1' }], parseOk, sameOk, temporalOk, temporalSame);
  assert.match(unspecified.blocked[0], /^MISMATCH ref=VS2_01 row=2 kind=visits_unspecified rule=VS2_01$/);
});
