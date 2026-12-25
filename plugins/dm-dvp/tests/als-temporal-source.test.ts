/** A01-02 r10-I4L：时间窗源支持口径与同源摘要测试（主控裁决：生产缺表与空表都不能放过时间窗）。
 *  覆盖：deriveAlsInputExpectation 的 sourceSha256（与 sources 一一对齐、等于同一 buffer 的 sha256，
 *  不二读）、temporalSupport/actionsSheetPresent 显式口径（migration 恒 SUPPORTED + 是否有表；
 *  Rave=UNSUPPORTED，不冒称已核 0）、缺表固定 notice ALS_DIALECT_ACTIONS_SHEET_ABSENT、
 *  缺表传空矩阵后逐窗 ACTION_MISSING 未核（无伪窗）、空表（仅表头）同路径未核、无表头空表
 *  结构拒、源内容变化则 sha 变化、不可读一票拒。夹具全部人工合成，不含患者个人信息与真实业务数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deriveAlsInputExpectation } from '../src/inputs.js';
import { adaptAlsMigrationDialect, AlsDialectError, type AlsDialectSheet } from '../src/als-input-dialect.js';
import { makeWorkbook } from './fixtures/make-xlsx.js';

const CHECKS_HEADER = ['OID', 'Name', 'EnableStatus', 'ExecuteWhenMigrating', 'Description', 'AnchorDataPoint', 'PreCondition'];
const VARIABLES_HEADER = ['CheckOID', 'VariableName', 'EventOID', 'FormOID', 'ItemGroupOID', 'ItemOID'];
const DERIVATIONS_HEADER = ['OID', 'Name', 'Type', 'EnableStatus', 'ExecuteWhenMigrating', 'Description', 'AnchorDataPoint', 'ComputationalFormula'];
const ACTIONS_HEADER = ['CheckOID', 'ActionType', 'EventOID', 'FormOID', 'ItemOID', 'RecordNo'];
const DAY_WINDOW = 'V2 > addDay(V1, 1) | V2 < addDay(V1, -1)';
// 时间原式=守卫（单参不透明调用，参数集须与涉窗字段严格一致）+ compareDateTime 比较（DM 闭合文法）。
const TEMPORAL_ORDER = 'isNoqo2p0q(V1) & isNoqo2p0q(V2) & compareDateTime(V1, V2)==1';

const baseChecks = (extra: string[][] = []): string[][] => [
  CHECKS_HEADER,
  ['CHK001', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', DAY_WINDOW],
  ...extra,
];
const baseVariables = (): string[][] => [
  VARIABLES_HEADER,
  ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1'],
  ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2'],
];

const sha256Of = (buffer: Buffer): string => createHash('sha256').update(buffer).digest('hex');

const isDialectError = (code: string) => (error: unknown): boolean =>
  error instanceof AlsDialectError && error.code === code;

function withFiles(files: Record<string, Buffer | string>): string {
  const directory = mkdtempSync(join(tmpdir(), 'dm-dvp-als-temporal-source-'));
  for (const [name, content] of Object.entries(files)) {
    const target = join(directory, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return directory;
}

test('方言层：CheckActions 缺表 → actionsSheetPresent=false + 固定 notice，窗口逐条 ACTION_MISSING 未核（无伪窗）', () => {
  const outcome = adaptAlsMigrationDialect([
    { name: 'checks', rows: baseChecks() },
    { name: 'checkvariables', rows: baseVariables() },
    { name: 'derivations', rows: [DERIVATIONS_HEADER] },
  ]);
  assert.equal(outcome.actionsSheetPresent, false, '缺表标志显式 false');
  assert.ok(outcome.notices.includes('ALS_DIALECT_ACTIONS_SHEET_ABSENT'), '固定 notice 必须在');
  assert.equal(outcome.dateWindows.length, 1, '窗口计数不丢');
  const window = outcome.dateWindows[0]!;
  assert.equal(window.ref, 'CHK001');
  assert.equal(window.spec, undefined, '缺表不得放行日窗 spec');
  assert.equal(window.temporal, undefined, '缺表不得放行 temporal');
  assert.match(String(window.reason), /ACTION_MISSING/, '逐窗显式未核原因');
  const withSheet = adaptAlsMigrationDialect([
    { name: 'checks', rows: baseChecks() },
    { name: 'checkvariables', rows: baseVariables() },
    { name: 'derivations', rows: [DERIVATIONS_HEADER] },
    { name: 'checkactions', rows: [ACTIONS_HEADER, ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '']] },
  ]);
  assert.equal(withSheet.actionsSheetPresent, true, '有表显式 true');
  assert.ok(!withSheet.notices.includes('ALS_DIALECT_ACTIONS_SHEET_ABSENT'), '有表不得报缺表 notice');
});

test('方言层：时间原式在缺表时同样逐条未核，不产 temporal、不造伪窗', () => {
  const outcome = adaptAlsMigrationDialect([
    { name: 'checks', rows: [CHECKS_HEADER, ['CHK001', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', TEMPORAL_ORDER]] },
    { name: 'checkvariables', rows: baseVariables() },
    { name: 'derivations', rows: [DERIVATIONS_HEADER] },
  ]);
  assert.equal(outcome.actionsSheetPresent, false);
  assert.equal(outcome.dateWindows.length, 1);
  assert.equal(outcome.dateWindows[0]?.temporal, undefined, '缺表不得产 temporal spec');
  assert.equal(outcome.dateWindows[0]?.spec, undefined);
  assert.match(String(outcome.dateWindows[0]?.reason), /ACTION_MISSING/);
});

test('方言层：无表头空表（0 行 CheckActions）结构拒，不静默放行', () => {
  assert.throws(() => adaptAlsMigrationDialect([
    { name: 'checks', rows: baseChecks() },
    { name: 'checkvariables', rows: baseVariables() },
    { name: 'derivations', rows: [DERIVATIONS_HEADER] },
    { name: 'checkactions', rows: [] },
  ]), isDialectError('ALS_DIALECT_SHEET_EMPTY'));
});

test('derive：有表正例（两向均无RN）——actionsSheetPresent=true、temporalSupport=SUPPORTED、spec+动作目标放行、sha=同一 buffer 摘要', async () => {
  const buffer = makeWorkbook([
    { name: 'Checks', rows: baseChecks() },
    { name: 'CheckVariables', rows: baseVariables() },
    { name: 'Derivations', rows: [DERIVATIONS_HEADER] },
    { name: 'CheckActions', rows: [ACTIONS_HEADER, ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '']] },
  ]);
  const directory = withFiles({ 'als.xlsx': buffer });
  const expectation = await deriveAlsInputExpectation(directory);
  assert.ok(expectation);
  assert.equal(expectation.temporalSupport, 'SUPPORTED');
  assert.equal(expectation.actionsSheetPresent, true);
  assert.deepEqual(expectation.sources, ['als.xlsx']);
  assert.deepEqual(expectation.sourceSha256, [sha256Of(buffer)], 'sourceSha256 与写入的同一 buffer 一致');
  assert.equal(expectation.sourceSha256?.length, expectation.sources.length);
  assert.equal(expectation.dateWindows?.length, 1);
  assert.deepEqual(expectation.dateWindows?.[0]?.spec,
    { start: 'E1.F1.I1', end: 'E2.F2.I2', min: -1, max: 1, minInclusive: true, maxInclusive: true });
  assert.equal(expectation.dateWindows?.[0]?.actionTarget, 'E1.F1.I1', '变量与动作均无 RecordNo：地址无 RN 段，端点一致放行');
  rmSync(directory, { recursive: true, force: true });
});

test('derive：RN 同号正例（AC08）——变量与动作 RecordNo 同为 2，地址带 .R2 放行', async () => {
  const buffer = makeWorkbook([
    { name: 'Checks', rows: baseChecks() },
    { name: 'CheckVariables', rows: [
      [...VARIABLES_HEADER, 'RecordNo'],
      ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1', '2'],
      ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2', '2'],
    ] },
    { name: 'Derivations', rows: [DERIVATIONS_HEADER] },
    { name: 'CheckActions', rows: [ACTIONS_HEADER, ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '2']] },
  ]);
  const directory = withFiles({ 'als.xlsx': buffer });
  const expectation = await deriveAlsInputExpectation(directory);
  assert.ok(expectation);
  assert.equal(expectation.actionsSheetPresent, true);
  assert.equal(expectation.dateWindows?.length, 1);
  assert.deepEqual(expectation.dateWindows?.[0]?.spec,
    { start: 'E1.F1.I1.R2', end: 'E2.F2.I2.R2', min: -1, max: 1, minInclusive: true, maxInclusive: true },
    'RN 裁决：RecordNo 输入原始数字 2，地址输出第四段 R+记录号');
  assert.equal(expectation.dateWindows?.[0]?.actionTarget, 'E1.F1.I1.R2');
  rmSync(directory, { recursive: true, force: true });
});

test('derive：RN 两向错配与异号反例（AC08）——三者均逐窗未核，不得产 spec（无伪窗）', async () => {
  const book = (variableExtra: string[], variableRows: string[][], actionRow: string[]): Buffer => makeWorkbook([
    { name: 'Checks', rows: baseChecks() },
    { name: 'CheckVariables', rows: [[...VARIABLES_HEADER, ...variableExtra], ...variableRows] },
    { name: 'Derivations', rows: [DERIVATIONS_HEADER] },
    { name: 'CheckActions', rows: [ACTIONS_HEADER, actionRow] },
  ]);
  const cases: Array<[string, Buffer]> = [
    // 旧矛盾：变量无 RN、动作 RN=2。
    ['变量无RN+动作RN2', book([], baseVariables(), ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '2'])],
    // 反向：变量 RN=2、动作无号。
    ['变量RN2+动作无号', book(['RecordNo'], [['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1', '2'], ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2', '2']], ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', ''])],
    // 异号：变量 RN=1、动作 RN=2。
    ['变量RN1+动作RN2', book(['RecordNo'], [['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1', '1'], ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2', '1']], ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '2'])],
  ];
  for (const [label, buffer] of cases) {
    const directory = withFiles({ 'als.xlsx': buffer });
    const expectation = await deriveAlsInputExpectation(directory);
    assert.ok(expectation, label);
    assert.equal(expectation.actionsSheetPresent, true, label);
    assert.equal(expectation.dateWindows?.length, 1, `${label}：窗口计数不丢`);
    assert.equal(expectation.dateWindows?.[0]?.spec, undefined, `${label}：错配不得放行 spec（无伪窗）`);
    assert.equal(expectation.dateWindows?.[0]?.temporal, undefined, `${label}：错配不得放行 temporal`);
    assert.match(String(expectation.dateWindows?.[0]?.reason), /ACTION_TARGET_NOT_ENDPOINT/, `${label}：错位逐条未核`);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('derive：缺 CheckActions 表——SUPPORTED 但逐窗 ACTION_MISSING 未核、固定 notice、无伪窗', async () => {
  const buffer = makeWorkbook([
    { name: 'Checks', rows: baseChecks([
      ['CHK002', '时间', 'Enable', 'TRUE', 'd', 'A.B.C', TEMPORAL_ORDER],
    ]) },
    { name: 'CheckVariables', rows: [
      ...baseVariables(),
      ['CHK002', 'V1', 'E3', 'F3', 'G3', 'I3'],
      ['CHK002', 'V2', 'E4', 'F4', 'G4', 'I4'],
    ] },
    { name: 'Derivations', rows: [DERIVATIONS_HEADER] },
  ]);
  const directory = withFiles({ 'als.xlsx': buffer });
  const expectation = await deriveAlsInputExpectation(directory);
  assert.ok(expectation);
  assert.equal(expectation.actionsSheetPresent, false, '缺表显式 false');
  assert.equal(expectation.temporalSupport, 'SUPPORTED', 'migration 方言恒显式 SUPPORTED');
  assert.ok(expectation.notices.includes('ALS_DIALECT:als.xlsx:ALS_DIALECT_ACTIONS_SHEET_ABSENT'), '固定 notice 随回执带源路径');
  assert.deepEqual(expectation.sourceSha256, [sha256Of(buffer)]);
  assert.equal(expectation.dateWindows?.length, 2, '日窗与时间原式窗口计数均不丢');
  for (const window of expectation.dateWindows ?? []) {
    assert.equal(window.spec, undefined, '缺表不得放行任何窗口 spec（无伪窗）');
    assert.equal(window.temporal, undefined, '缺表不得放行 temporal');
    assert.match(String(window.reason), /ACTION_MISSING/, '逐窗显式未核');
  }
  rmSync(directory, { recursive: true, force: true });
});

test('derive：空表（仅表头）——有表标志 true，窗口逐条 ACTION_MISSING 未核（空表同样不放过）', async () => {
  const buffer = makeWorkbook([
    { name: 'Checks', rows: baseChecks() },
    { name: 'CheckVariables', rows: baseVariables() },
    { name: 'Derivations', rows: [DERIVATIONS_HEADER] },
    { name: 'CheckActions', rows: [ACTIONS_HEADER] },
  ]);
  const directory = withFiles({ 'als.xlsx': buffer });
  const expectation = await deriveAlsInputExpectation(directory);
  assert.ok(expectation);
  assert.equal(expectation.actionsSheetPresent, true, '仅表头算有表');
  assert.ok(!expectation.notices.some((notice) => notice.includes('ALS_DIALECT_ACTIONS_SHEET_ABSENT')));
  assert.equal(expectation.dateWindows?.length, 1);
  assert.equal(expectation.dateWindows?.[0]?.spec, undefined, '空表不得放行窗口');
  assert.match(String(expectation.dateWindows?.[0]?.reason), /ACTION_MISSING/);
  rmSync(directory, { recursive: true, force: true });
});

test('derive：源内容变化则 sha 变化，且各自等于自身 buffer 摘要', async () => {
  const one = makeWorkbook([
    { name: 'Checks', rows: baseChecks() },
    { name: 'CheckVariables', rows: baseVariables() },
    { name: 'Derivations', rows: [DERIVATIONS_HEADER] },
    { name: 'CheckActions', rows: [ACTIONS_HEADER, ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '2']] },
  ]);
  const two = makeWorkbook([
    { name: 'Checks', rows: baseChecks() },
    { name: 'CheckVariables', rows: baseVariables() },
    { name: 'Derivations', rows: [DERIVATIONS_HEADER] },
    { name: 'CheckActions', rows: [ACTIONS_HEADER, ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '3']] },
  ]);
  assert.notEqual(sha256Of(one), sha256Of(two), '构造上两簿内容必须不同');
  const dirOne = withFiles({ 'als.xlsx': one });
  const dirTwo = withFiles({ 'als.xlsx': two });
  const first = await deriveAlsInputExpectation(dirOne);
  const second = await deriveAlsInputExpectation(dirTwo);
  assert.ok(first && second);
  assert.deepEqual(first.sourceSha256, [sha256Of(one)]);
  assert.deepEqual(second.sourceSha256, [sha256Of(two)]);
  assert.notDeepEqual(first.sourceSha256, second.sourceSha256, '源变化 → 摘要变化');
  rmSync(dirOne, { recursive: true, force: true });
  rmSync(dirTwo, { recursive: true, force: true });
});

test('derive：Rave 簿——temporalSupport=UNSUPPORTED（不冒称已核 0），无 actionsSheetPresent，sha 同源', async () => {
  const buffer = makeWorkbook([
    { name: 'Forms', rows: [['OID', 'FormActive'], ['FRM1', 'true']] },
    { name: 'Fields', rows: [['FormOID', 'FieldOID', 'FieldActive'], ['FRM1', 'F.AE', 'true']] },
  ]);
  const directory = withFiles({ 'als.xlsx': buffer });
  const expectation = await deriveAlsInputExpectation(directory);
  assert.ok(expectation);
  assert.equal(expectation.temporalSupport, 'UNSUPPORTED', 'Rave 显式 UNSUPPORTED');
  assert.equal(expectation.actionsSheetPresent, undefined, 'Rave 无 CheckActions 口径');
  assert.equal(expectation.dialect, undefined);
  assert.equal(expectation.dateWindows, undefined);
  assert.deepEqual(expectation.sourceSha256, [sha256Of(buffer)]);
  rmSync(directory, { recursive: true, force: true });
});

test('derive：不可读源一票拒（ALS_EXPECTATION_READ_FAILED），不产任何期望', async () => {
  const directory = withFiles({ 'als.xlsx': Buffer.from('这不是合法 xlsx 的占位字节') });
  await assert.rejects(deriveAlsInputExpectation(directory), isDialectError('ALS_EXPECTATION_READ_FAILED'));
  rmSync(directory, { recursive: true, force: true });
});
