/** A01-02 r9/r10-L：ALS 独立方言适配测试（迁移型导出，无 Fields sheet）。
 *  覆盖：完整表头特征识别（缺列/多列拒绝；CheckVariables 6 必需+9 具名可选）、Enable/Disable
 *  明确状态计数（80 开 20 关仅计 80）、非空主记录状态不明/缺 OID/主 OID 重复整簿结构拒、
 *  重复列名拒绝、OpenQuery 独立计数与窗口归属验证、deriveAlsDateWindows 接线、FEC 分母 NA 明示、
 *  deriveAlsInputExpectation 的方言/结构拒绝/同内容去重/坏源一票拒/显式路径无效拒/真无源 null/
 *  Rave 回归/混算拒绝。夹具全部人工合成，不含患者个人信息与真实业务数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deriveAlsInputExpectation } from '../src/inputs.js';
import { adaptAlsMigrationDialect, AlsDialectError, type AlsDialectSheet } from '../src/als-input-dialect.js';
import { makeWorkbook } from './fixtures/make-xlsx.js';

const CHECKS_HEADER = ['OID', 'Name', 'EnableStatus', 'ExecuteWhenMigrating', 'Description', 'AnchorDataPoint', 'PreCondition'];
const VARIABLES_HEADER = ['CheckOID', 'VariableName', 'EventOID', 'FormOID', 'ItemGroupOID', 'ItemOID'];
const DERIVATIONS_HEADER = ['OID', 'Name', 'Type', 'EnableStatus', 'ExecuteWhenMigrating', 'Description', 'AnchorDataPoint', 'ComputationalFormula'];
const ACTIONS_HEADER = ['CheckOID', 'ActionType', 'EventOID', 'FormOID', 'ItemOID', 'RecordNo', 'Scope', 'LogicalRecordPosition'];
const WINDOW_EXPRESSION = 'V2 > addDay(V1, 1) | V2 < addDay(V1, -1)';

const dialectSheets = (checksRows: string[][] = [], actionsRows: string[][] = [['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '2', '', '']]): AlsDialectSheet[] => [
  { name: 'checks', rows: [CHECKS_HEADER, ...checksRows] },
  { name: 'checkvariables', rows: [VARIABLES_HEADER, ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1'], ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2']] },
  { name: 'derivations', rows: [DERIVATIONS_HEADER] },
  { name: 'checkactions', rows: [ACTIONS_HEADER, ...actionsRows] },
];

const isDialectError = (code: string) => (error: unknown): boolean =>
  error instanceof AlsDialectError && error.code === code;

/** r10-I4L RN（AC08）RN 拆分夹具：CHK001/V1+V2 两行变量（recordno=RN 时按同号给出）。 */
const baseVariableRows = (): string[][] => [
  ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1'],
  ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2'],
];
const variableRowsWithRn = (rn: string): string[][] => [
  ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1', rn],
  ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2', rn],
];

function withFiles(files: Record<string, Buffer | string>): string {
  const directory = mkdtempSync(join(tmpdir(), 'dm-dvp-als-dialect-'));
  for (const [name, content] of Object.entries(files)) {
    const target = join(directory, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return directory;
}

test('方言适配：完整特征识别、Enable 计数、OID 去重、OpenQuery 独立计数与窗口归属验证', () => {
  const outcome = adaptAlsMigrationDialect(dialectSheets([
    ['CHK001', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', WINDOW_EXPRESSION],
    ['CHK002', '普通', 'Enable', 'TRUE', 'd', 'A.B.C', 'A == B'],
    ['CHK003', '停用', 'Disable', 'TRUE', 'd', 'A.B.C', 'X == Y'],
  // r10-S2/S3：动作须带真实唯一目标地址（Event.Form.Item[.RN]，Scope/LogicalRecordPosition 空才可核）。
  // r10-I4L RN（AC08）：CHK001 变量与动作均无 RecordNo（两向均无）→ 地址无 RN 段放行。
  ], [['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '', '', ''], ['CHK002', 'OpenQuery', 'E9', 'F9', 'I9', '1', '', ''], ['CHK003', 'CloseQuery']]));
  assert.equal(outcome.dialect, 'migration-checks-v1');
  assert.deepEqual(outcome.checkIds, ['CHK001', 'CHK002'], '仅 Enable 计数；Disable 不计');
  assert.deepEqual(outcome.derivationIds, []);
  assert.equal(outcome.activeChecks, 2);
  assert.equal(outcome.openQueryActions, 2, 'OpenQuery 按动作行独立计数，CloseQuery 不混入；同检查多动作被禁后 CHK001 只留一条');
  assert.deepEqual(outcome.openQueryCheckOids, ['CHK001', 'CHK002']);
  assert.deepEqual(outcome.windowsOutsideOpenQuery, [], '窗口 ref 均属 OpenQuery 动作');
  assert.equal(outcome.dateWindows.length, 1);
  const window = outcome.dateWindows[0]!;
  assert.equal(window.ref, 'CHK001');
  assert.deepEqual(window.spec, { start: 'E1.F1.I1', end: 'E2.F2.I2', min: -1, max: 1, minInclusive: true, maxInclusive: true });
  assert.equal(window.actionTarget, 'E1.F1.I1', '两向均无 RecordNo：动作目标地址无 RN 段，与窗端点一致（r10-I4L RN/AC08）');
  assert.equal(window.actionEvent, 'E1');
  assert.equal(window.actionRow, 2);
  assert.ok(outcome.notices.includes('ALS_DIALECT_OPENQUERY_ACTIONS:2'));
  assert.ok(outcome.notices.includes('ALS_DIALECT_WINDOWS:items=1;specs=1'));
  assert.ok(outcome.notices.some((notice) => notice.startsWith('ALS_FEC_NA:')), 'FEC 无同源口径必须明示 NA');
});

test('r10-L：非空主记录 EnableStatus 无法识别（未知值或空）→ 整簿结构拒，不猜默认值', () => {
  assert.throws(() => adaptAlsMigrationDialect(dialectSheets([
    ['CHK010', '待定', 'Pending', 'TRUE', 'd', 'A.B.C', 'A == B'],
  ])), isDialectError('ALS_DIALECT_STATUS_INVALID'), '未知状态整簿拒');
  assert.throws(() => adaptAlsMigrationDialect(dialectSheets([
    ['CHK011', '空状态', '', 'TRUE', 'd', 'A.B.C', 'A == B'],
  ])), isDialectError('ALS_DIALECT_STATUS_INVALID'), '空状态整簿拒');
});

test('r10-L：主 OID 缺失或同表重复 → 整簿结构拒（不再 notice 后跳过）', () => {
  assert.throws(() => adaptAlsMigrationDialect(dialectSheets([
    ['CHK020', 'a', 'Enable', 'TRUE', 'd', 'A.B.C', 'A == B'],
    ['chk020', 'b', 'Enable', 'TRUE', 'd', 'A.B.C', 'A == B'],
  ])), isDialectError('ALS_DIALECT_OID_DUPLICATE'), '大小写不敏感重复主 OID 拒');
  assert.throws(() => adaptAlsMigrationDialect(dialectSheets([
    ['', 'c', 'Enable', 'TRUE', 'd', 'A.B.C', 'A == B'],
  ])), isDialectError('ALS_DIALECT_OID_MISSING'), '非空主记录缺 OID 拒');
  assert.throws(() => adaptAlsMigrationDialect(dialectSheets([
    ['CHK021', 'a', 'Enable', 'TRUE', 'd', 'A.B.C', 'A == B'],
    ['chk021', 'b', 'Disable', 'TRUE', 'd', 'A.B.C', 'A == B'],
  ])), isDialectError('ALS_DIALECT_OID_DUPLICATE'), 'r10-L2：跨状态（Enable+Disable）重复主 OID 同样拒');
  assert.throws(() => adaptAlsMigrationDialect(dialectSheets([
    ['CHK022', 'a', 'Enable', 'TRUE', 'd', 'A.B.C', 'A == B'],
    ['', 'b', 'Disable', 'TRUE', 'd', 'A.B.C', 'A == B'],
  ])), isDialectError('ALS_DIALECT_OID_MISSING'), 'r10-L2：Disable 行缺 OID 同样拒');
});

test('r10-L：80 Enable + 20 Disable 合法仅计 80；空行/全 Disable 合法真零', () => {
  const rows8020 = Array.from({ length: 100 }, (_, i) =>
    [`CHK${String(i).padStart(3, '0')}`, 'r', i < 80 ? 'Enable' : 'Disable', 'TRUE', 'd', 'A.B.C', 'A == B']);
  const outcome = adaptAlsMigrationDialect(dialectSheets(rows8020));
  assert.equal(outcome.activeChecks, 80, '仅 Enable 计数');
  const rowsAllDisabled = Array.from({ length: 5 }, (_, i) =>
    [`CHK${i}`, 'r', 'Disable', 'TRUE', 'd', 'A.B.C', 'A == B']);
  const zero = adaptAlsMigrationDialect(dialectSheets(rowsAllDisabled));
  assert.deepEqual(zero.checkIds, [], '全 Disable 是合法真零，不拒不编造');
  const empty = adaptAlsMigrationDialect(dialectSheets());
  assert.deepEqual(empty.checkIds, [], '仅表头/空行合法真零');
});

test('窗口 ref 不属 OpenQuery 动作（含仅有 CloseQuery）必须列 outside，不混同非窗口动作', () => {
  const outcome = adaptAlsMigrationDialect(dialectSheets([
    ['CHK030', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', WINDOW_EXPRESSION],
  ], [['CHK030', 'CloseQuery']]));
  assert.equal(outcome.openQueryActions, 0);
  assert.deepEqual(outcome.windowsOutsideOpenQuery, ['CHK030']);
  assert.ok(outcome.notices.includes('ALS_DIALECT_WINDOW_NOT_OPENQUERY:CHK030'));
});

test('结构拒绝：表头缺列/多列、必需 sheet 缺失、sheet 名重复，均抛 AlsDialectError 而非 null', () => {
  assert.throws(() => adaptAlsMigrationDialect([
    { name: 'checks', rows: [CHECKS_HEADER.filter((name) => name !== 'AnchorDataPoint')] },
    { name: 'checkvariables', rows: [VARIABLES_HEADER] },
  ]), isDialectError('ALS_DIALECT_UNRECOGNIZED'), '缺列拒绝');
  assert.throws(() => adaptAlsMigrationDialect([
    { name: 'checks', rows: [[...CHECKS_HEADER, 'ExtraCol']] },
    { name: 'checkvariables', rows: [VARIABLES_HEADER] },
  ]), isDialectError('ALS_DIALECT_UNRECOGNIZED'), '多列拒绝');
  assert.throws(() => adaptAlsMigrationDialect([
    { name: 'checks', rows: [CHECKS_HEADER] },
  ]), isDialectError('ALS_DIALECT_SHEET_MISSING'), 'checkvariables 缺失拒绝');
  assert.throws(() => adaptAlsMigrationDialect([
    { name: 'checks', rows: [CHECKS_HEADER] },
    { name: 'checks', rows: [CHECKS_HEADER] },
    { name: 'checkvariables', rows: [VARIABLES_HEADER] },
  ]), isDialectError('ALS_DIALECT_AMBIGUOUS_SHEET'), 'sheet 名重复拒绝');
});

test('r10-L：CheckVariables 6 必需 + 9 具名可选——15 列全给通过，未知列/缺必需列/重复列拒并报列名', () => {
  const wideVariables = [...VARIABLES_HEADER, 'RecordNo', 'PageNo', 'EventNo', 'GetValueType', 'LogicalRecordPosition', 'Scope', 'SortBy', 'ModifyWithoutActive', 'IsInactivedCalculate'];
  const wide = adaptAlsMigrationDialect([
    { name: 'checks', rows: [CHECKS_HEADER, ['CHK001', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', WINDOW_EXPRESSION]] },
    { name: 'checkvariables', rows: [wideVariables,
      ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1', '1', 'P1', 'E1', 'T', 'LRP', 'S', '1', 'FALSE', 'FALSE'],
      ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2', '2', 'P1', 'E2', 'T', 'LRP', 'S', '2', 'FALSE', 'FALSE']] },
    { name: 'derivations', rows: [DERIVATIONS_HEADER] },
    { name: 'checkactions', rows: [ACTIONS_HEADER] },
  ]);
  assert.equal(wide.activeChecks, 1, '15 列真实形态通过');
  assert.throws(() => adaptAlsMigrationDialect([
    { name: 'checks', rows: [CHECKS_HEADER] },
    { name: 'checkvariables', rows: [[...VARIABLES_HEADER, 'TotallyUnknown']] },
  ]), isDialectError('ALS_DIALECT_UNRECOGNIZED'), '未知列拒绝');
  assert.throws(() => adaptAlsMigrationDialect([
    { name: 'checks', rows: [CHECKS_HEADER] },
    { name: 'checkvariables', rows: [VARIABLES_HEADER.filter((name) => name !== 'ItemOID')] },
  ]), isDialectError('ALS_DIALECT_UNRECOGNIZED'), '缺必需列拒绝');
  assert.throws(() => adaptAlsMigrationDialect([
    { name: 'checks', rows: [CHECKS_HEADER] },
    { name: 'checkvariables', rows: [['CheckOID', 'VariableName', 'EventOID', 'FormOID', 'ItemGroupOID', 'CheckOID']] },
  ]), isDialectError('ALS_DIALECT_DUPLICATE_COLUMN'), '重复列拒绝并报列名');
  assert.throws(() => adaptAlsMigrationDialect([
    { name: 'checks', rows: [['OID', 'OID', 'Name', 'EnableStatus', 'ExecuteWhenMigrating', 'Description', 'AnchorDataPoint', 'PreCondition']] },
    { name: 'checkvariables', rows: [VARIABLES_HEADER] },
  ]), isDialectError('ALS_DIALECT_DUPLICATE_COLUMN'), '其他 sheet 重复列同样拒绝（不放宽）');
  try {
    adaptAlsMigrationDialect([
      { name: 'checks', rows: [CHECKS_HEADER] },
      { name: 'checkvariables', rows: [['CheckOID', 'VariableName', 'EventOID', 'FormOID', 'ItemGroupOID', 'CheckOID']] },
    ]);
    assert.fail('重复列必须结构拒绝');
  } catch (caught) {
    assert.ok(caught instanceof AlsDialectError, '重复列抛 AlsDialectError');
    assert.ok(caught.message.toLowerCase().includes('checkoid'), '回执报重复列名');
  }
});

test('deriveAlsInputExpectation：方言簿产出 dialect/dateWindows/OpenQuery 计数与 FEC NA notice', async () => {
  const buffer = makeWorkbook([
    { name: 'Checks', rows: [CHECKS_HEADER, ['CHK001', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', WINDOW_EXPRESSION]] },
    { name: 'CheckVariables', rows: [VARIABLES_HEADER, ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1'], ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2']] },
    { name: 'Derivations', rows: [DERIVATIONS_HEADER, ['DRV001', 'd1', 'T', 'Enable', 'TRUE', 'd', 'A.B.C', 'f(x)']] },
    { name: 'CheckActions', rows: [ACTIONS_HEADER, ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '2', '', '']] },
  ]);
  const directory = withFiles({ 'als.xlsx': buffer });
  const expectation = await deriveAlsInputExpectation(directory);
  assert.ok(expectation);
  assert.deepEqual(expectation.sources, ['als.xlsx']);
  assert.equal(expectation.dialect, 'migration-checks-v1');
  assert.equal(expectation.activeFields, 0, '方言无 Fields sheet');
  assert.equal(expectation.activeChecks, 1);
  assert.equal(expectation.activeDerivations, 1);
  assert.deepEqual(expectation.checkIds, ['CHK001']);
  assert.deepEqual(expectation.derivationIds, ['DRV001']);
  assert.equal(expectation.openQueryActions, 1);
  assert.deepEqual(expectation.windowsOutsideOpenQuery, []);
  assert.equal(expectation.dateWindows?.length, 1);
  assert.equal(expectation.dateWindows?.[0]?.ref, 'CHK001');
  assert.ok(expectation.notices.some((notice) => notice.includes('ALS_FEC_NA:')), 'FEC 分母 NA 随回执显式上报');
  assert.ok(expectation.notices.some((notice) => notice.startsWith('ALS_DIALECT:als.xlsx:ALS_DIALECT_OPENQUERY_ACTIONS:1')));
  rmSync(directory, { recursive: true, force: true });
});

test('deriveAlsInputExpectation：无 Fields 且无方言特征的 ALS 簿结构拒绝，不返回 null', async () => {
  const directory = withFiles({ 'als.xlsx': makeWorkbook([{ name: 'Cover', rows: [['X']] }]) });
  await assert.rejects(deriveAlsInputExpectation(directory), isDialectError('ALS_DIALECT_UNRECOGNIZED'));
  rmSync(directory, { recursive: true, force: true });
});

test('deriveAlsInputExpectation：同内容重复簿去重只计一次并显式 notice', async () => {
  const buffer = makeWorkbook([
    { name: 'Checks', rows: [CHECKS_HEADER, ['CHK001', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', WINDOW_EXPRESSION]] },
    { name: 'CheckVariables', rows: [VARIABLES_HEADER, ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1'], ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2']] },
  ]);
  const directory = withFiles({ 'als.xlsx': buffer, 'backup/als.xlsx': buffer });
  const expectation = await deriveAlsInputExpectation(directory);
  assert.ok(expectation);
  assert.deepEqual(expectation.sources, ['als.xlsx'], '同内容（sha256 相同）只计首个');
  assert.equal(expectation.activeChecks, 1, '不因重复簿双计');
  assert.ok(expectation.notices.includes('ALS_DUPLICATE_CONTENT_SKIPPED:backup/als.xlsx:same_as=als.xlsx'));
  rmSync(directory, { recursive: true, force: true });
});

test('deriveAlsInputExpectation：多个不同内容方言簿不混算（结构拒绝）', async () => {
  const one = makeWorkbook([
    { name: 'Checks', rows: [CHECKS_HEADER, ['CHK001', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', WINDOW_EXPRESSION]] },
    { name: 'CheckVariables', rows: [VARIABLES_HEADER, ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1'], ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2']] },
  ]);
  const other = makeWorkbook([
    { name: 'Checks', rows: [CHECKS_HEADER, ['CHK009', '另簿', 'Enable', 'TRUE', 'd', 'A.B.C', 'A == B']] },
    { name: 'CheckVariables', rows: [VARIABLES_HEADER] },
  ]);
  const directory = withFiles({ 'als.xlsx': one, 'backup/als.xlsx': other });
  await assert.rejects(deriveAlsInputExpectation(directory), isDialectError('ALS_DIALECT_MULTIPLE_SOURCES'));
  rmSync(directory, { recursive: true, force: true });
});

test('deriveAlsInputExpectation：Rave 簿与方言簿混算被结构拒绝', async () => {
  const rave = makeWorkbook([{ name: 'Fields', rows: [['FormOID', 'FieldOID', 'FieldActive'], ['F1', 'A', 'true']] }]);
  const dialect = makeWorkbook([
    { name: 'Checks', rows: [CHECKS_HEADER, ['CHK001', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', WINDOW_EXPRESSION]] },
    { name: 'CheckVariables', rows: [VARIABLES_HEADER, ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1'], ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2']] },
  ]);
  const directory = withFiles({ 'als-rave.xlsx': rave, 'als-migration.xlsx': dialect });
  await assert.rejects(deriveAlsInputExpectation(directory), isDialectError('ALS_DIALECT_MIXED_DIALECTS'));
  rmSync(directory, { recursive: true, force: true });
});

test('回归：原合法 Rave 簿（有 Fields）行为保持，不产方言字段', async () => {
  const directory = withFiles({
    'als.xlsx': makeWorkbook([
      { name: 'Forms', rows: [['OID', 'FormActive'], ['FRM1', 'true']] },
      { name: 'Fields', rows: [['FormOID', 'FieldOID', 'FieldActive'], ['FRM1', 'F.AE', 'true']] },
      { name: 'Checks', rows: [['CheckName', 'CheckActive'], ['CHK_RAVE', 'true']] },
      { name: 'Derivations', rows: [['DerivationName', 'Active'], ['DRV_RAVE', 'true']] },
    ]),
  });
  const expectation = await deriveAlsInputExpectation(directory);
  assert.ok(expectation);
  assert.equal(expectation.activeForms, 1);
  assert.equal(expectation.activeFields, 1);
  assert.deepEqual(expectation.fieldIds, ['FRM1.F.AE']);
  assert.deepEqual(expectation.checkIds, ['CHK_RAVE']);
  assert.deepEqual(expectation.derivationIds, ['DRV_RAVE']);
  assert.equal(expectation.dialect, undefined);
  assert.equal(expectation.dateWindows, undefined);
  rmSync(directory, { recursive: true, force: true });
});

test('r10-L：坏簿一票拒——好簿+坏簿（多簿一坏）也整批结构拒绝，不静默跳过', async () => {
  const good = makeWorkbook([
    { name: 'Checks', rows: [CHECKS_HEADER, ['CHK001', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', WINDOW_EXPRESSION]] },
    { name: 'CheckVariables', rows: [VARIABLES_HEADER, ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1']] },
  ]);
  const directory = withFiles({ 'als-good.xlsx': good, 'als-bad.xlsx': Buffer.from('这不是合法 xlsx 的占位字节') });
  await assert.rejects(deriveAlsInputExpectation(directory), isDialectError('ALS_EXPECTATION_READ_FAILED'));
  rmSync(directory, { recursive: true, force: true });
});

test('r10-L：显式 alsPath 无效（越界/不存在）结构拒绝，不再静默丢弃', async () => {
  const directory = withFiles({});
  await assert.rejects(
    deriveAlsInputExpectation(directory, { alsPath: '../outside.xlsx' }),
    isDialectError('ALS_EXPECTATION_PATH_INVALID'),
  );
  rmSync(directory, { recursive: true, force: true });
});

test('r10-L：真无源返回 null（调用链必须显式 UNAVAILABLE 留痕，不得静默成功）', async () => {
  const directory = withFiles({});
  assert.equal(await deriveAlsInputExpectation(directory), null, '目录内无任何 ALS 源才允许 null');
  rmSync(directory, { recursive: true, force: true });
});

test('r10-L2：可用候选超过两簿上限在处理前显式结构拒并报候选数，不静默截断第三簿', async () => {
  const one = makeWorkbook([
    { name: 'Checks', rows: [CHECKS_HEADER, ['CHK001', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', WINDOW_EXPRESSION]] },
    { name: 'CheckVariables', rows: [VARIABLES_HEADER] },
  ]);
  const three = makeWorkbook([
    { name: 'Checks', rows: [CHECKS_HEADER, ['CHK003', '另簿', 'Enable', 'TRUE', 'd', 'A.B.C', 'A == B']] },
    { name: 'CheckVariables', rows: [VARIABLES_HEADER] },
  ]);
  // 反例构造：前两份同内容（旧逻辑 slice(0,2) 会去重后静默成功），第三份不同内容（旧逻辑被静默不读）。
  const directory = withFiles({ 'als-a.xlsx': one, 'backup/als-b.xlsx': one, 'als-c.xlsx': three });
  await assert.rejects(
    deriveAlsInputExpectation(directory),
    (error: unknown): boolean => error instanceof AlsDialectError && error.code === 'ALS_EXPECTATION_SOURCE_LIMIT' && error.message.includes('3'),
    '第三簿不可静默不读，须报候选数',
  );
  rmSync(directory, { recursive: true, force: true });
});

test('r10-L4/S3：旧 2 列 CheckActions——缺动作地址仅相关时间检查逐条未核，计数不丢，非窗不入窗', () => {
  const outcome = adaptAlsMigrationDialect([
    { name: 'checks', rows: [CHECKS_HEADER, ['CHK001', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', WINDOW_EXPRESSION]] },
    { name: 'checkvariables', rows: [VARIABLES_HEADER, ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1'], ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2']] },
    { name: 'derivations', rows: [DERIVATIONS_HEADER] },
    { name: 'checkactions', rows: [['CheckOID', 'ActionType'], ['CHK001', 'OpenQuery']] },
  ]);
  assert.equal(outcome.dateWindows.length, 1, '计数不丢：以未核 reason 形态保留');
  assert.equal(outcome.dateWindows[0]?.ref, 'CHK001');
  assert.equal(outcome.dateWindows[0]?.spec, undefined, '动作地址未核不得放行窗口');
  assert.match(String(outcome.dateWindows[0]?.reason ?? ''), /ACTION_TARGET_UNRESOLVED/, '缺地址 → 仅相关时间检查逐条未核');
  const nonWindow = adaptAlsMigrationDialect([
    { name: 'checks', rows: [CHECKS_HEADER, ['CHK002', '普通', 'Enable', 'TRUE', 'd', 'A.B.C', 'A == B']] },
    { name: 'checkvariables', rows: [VARIABLES_HEADER, ['CHK002', 'V1', 'E1', 'F1', 'G1', 'I1']] },
    { name: 'derivations', rows: [DERIVATIONS_HEADER] },
    { name: 'checkactions', rows: [ACTIONS_HEADER, ['CHK002', 'OpenQuery', 'E1', 'F1', 'I1', '2', '', '']] },
  ]);
  assert.deepEqual(nonWindow.dateWindows, [], '非窗表达式不因动作存在而误入窗');
});

test('r10-L4/S3：同检查多条 OpenQuery 动作 → ACTION_AMBIGUOUS 逐条未核，不冒充单动作', () => {
  const outcome = adaptAlsMigrationDialect([
    { name: 'checks', rows: [CHECKS_HEADER, ['CHK001', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', WINDOW_EXPRESSION]] },
    { name: 'checkvariables', rows: [VARIABLES_HEADER, ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1'], ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2']] },
    { name: 'derivations', rows: [DERIVATIONS_HEADER] },
    { name: 'checkactions', rows: [ACTIONS_HEADER,
      ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '2', '', ''],
      ['CHK001', 'OpenQuery', 'E2', 'F2', 'I2', '3', '', '']] },
  ]);
  assert.equal(outcome.dateWindows.length, 1, '计数不丢');
  assert.equal(outcome.dateWindows[0]?.spec, undefined, '动作歧义不得冒充单动作放行窗口');
  assert.match(String(outcome.dateWindows[0]?.reason ?? ''), /ACTION_AMBIGUOUS:openquery=2/, '多动作显式歧义拒');
});

test('r10-I4L RN（AC08）：变量与动作 RecordNo 同有同号或均无才放行——两向错配与异号三者逐窗未核，同号带 .R2 放行', () => {
  const rnOutcome = (variableHeader: readonly string[], variableRows: string[][], actionRow: string[]) =>
    adaptAlsMigrationDialect([
      { name: 'checks', rows: [CHECKS_HEADER, ['CHK001', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', WINDOW_EXPRESSION]] },
      { name: 'checkvariables', rows: [variableHeader, ...variableRows] },
      { name: 'derivations', rows: [DERIVATIONS_HEADER] },
      { name: 'checkactions', rows: [ACTIONS_HEADER, actionRow] },
    ]);
  // 旧矛盾（保留为反例）：变量无 RN、动作 RN=2 → 未核，不得产 spec。
  const stale = rnOutcome(VARIABLES_HEADER, baseVariableRows(), ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '2', '', '']);
  assert.equal(stale.dateWindows.length, 1, '错配窗口计数不丢');
  assert.equal(stale.dateWindows[0]?.spec, undefined, '变量无RN+动作RN2 不得放行 spec');
  assert.match(String(stale.dateWindows[0]?.reason ?? ''), /ACTION_TARGET_NOT_ENDPOINT:E1\.F1\.I1\.R2/, '旧矛盾逐窗未核并报动作地址');
  // 反向：变量 RN=2、动作无号 → 未核。
  const reversed = rnOutcome([...VARIABLES_HEADER, 'RecordNo'], variableRowsWithRn('2'), ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '', '', '']);
  assert.equal(reversed.dateWindows[0]?.spec, undefined, '变量RN2+动作无号 不得放行 spec');
  assert.match(String(reversed.dateWindows[0]?.reason ?? ''), /ACTION_TARGET_NOT_ENDPOINT:E1\.F1\.I1(?!\.R)/, '反向错位逐窗未核');
  // 异号：变量 RN=1、动作 RN=2 → 未核。
  const mismatched = rnOutcome([...VARIABLES_HEADER, 'RecordNo'], variableRowsWithRn('1'), ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '2', '', '']);
  assert.equal(mismatched.dateWindows[0]?.spec, undefined, '异号不得放行 spec');
  assert.match(String(mismatched.dateWindows[0]?.reason ?? ''), /ACTION_TARGET_NOT_ENDPOINT:E1\.F1\.I1\.R2/, '异号逐窗未核');
  // 同号正例：变量 RN=2、动作 RN=2 → 地址带 .R2 放行（不静默加列掩盖错误：本用例本就是合法同号）。
  const matched = rnOutcome([...VARIABLES_HEADER, 'RecordNo'], variableRowsWithRn('2'), ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '2', '', '']);
  assert.deepEqual(matched.dateWindows[0]?.spec, { start: 'E1.F1.I1.R2', end: 'E2.F2.I2.R2', min: -1, max: 1, minInclusive: true, maxInclusive: true }, '同号放行且地址带 .R2');
  assert.equal(matched.dateWindows[0]?.actionTarget, 'E1.F1.I1.R2');
});
