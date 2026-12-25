/** A01-02 r10-W：write 公共链 ALS 日期/时间窗对照写级集成测试（全合成夹具，无真实业务数据）。
 *  preview 与正式链同口径拒绝 COVERAGE_ALS_WINDOW_BLOCKED：时间窗方向错、源窗口缺实写（MISSING）、
 *  无 pattern 逻辑（no_logic）、日期窗退化 !=、时间窗写成日期窗、记录号错换（targetField≠actionTarget）、
 *  visits 扩 All / 错 UN / 未指定事件标 UN；正确例 preview 与正式链均落盘；正式链拒绝零落盘（门禁先于写盘）。
 *  临时资源限 D 盘本轮目录（mkdir 于 D:/ 下，finally 清理）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { delimiter, join } from 'node:path';

process.env.DM_WORKSPACE_ROOTS = ['D:/', process.cwd()].join(delimiter);
import { DvpError } from '../src/parse.js';
import { writeDvpWorkbook, type FormalChainOptions } from '../src/write.js';
import type { AlsDateWindow } from '../src/als-date-window.js';
import type { InputCoverageExpectation } from '../src/coverage.js';

const withTempDir = (run: (dir: string) => void | Promise<void>) => async () => {
  const dir = mkdtempSync(join('D:/', 'dm-dvp-wat-'));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const isDvpError = (code: string, token?: string) => (error: unknown) => {
  if (!(error instanceof DvpError) || error.code !== code) return false;
  return token === undefined || String(error.message).includes(token);
};

const formalOf = (overrides: Partial<FormalChainOptions> = {}): FormalChainOptions => ({
  revision: 1,
  attemptId: 'attempt-1',
  fenceToken: 'fence-1',
  ...overrides,
});

const orderRule = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'EC-R01', changeMark: 'Add/V2.0', visits: 'UN',
  formName: 'Adverse Event', targetField: 'AE.AE.AEEND',
  relatedFields: ['AE Start Date'], queryType: 'Date',
  discrepancyText: 'End date precedes start date.',
  // 规范时间形状（含双非空守卫）：coverage.pageRulesFromSections 只随行携带可解析为规范形状的 logic。
  logic: 'fire when AE End Date is not missing and AE Start Date is not missing and AE End Date < AE Start Date',
  ...overrides,
});

const orderWindow = (overrides: Partial<AlsDateWindow> = {}): AlsDateWindow => ({
  ref: 'EC-R01', sourceRow: 2,
  temporal: { kind: 'order', left: 'AE End Date', right: 'AE Start Date', op: '<' },
  actionTarget: 'AE.AE.AEEND', actionEvent: 'UN', actionRow: 3,
  ...overrides,
});

const doc = (crossField: Record<string, unknown>[]) => JSON.stringify({
  template: { useRegistry: false },
  project: { studyCode: 'SYN-001', dvpVersion: 'V2.0' },
  crossField,
  fieldLevel: [{
    changeMark: { action: 'Add', version: 'V2.0' },
    formOid: 'AE', formName: 'Adverse Event', fieldOid: 'AEEND', preText: 'End Date',
    controlType: 'DateTime', dataFormat: 'dd MMM yyyy',
    isLog: false, isRequired: true, queryFutureDate: true, queryNonConformance: false,
  }],
  versionHistory: [{ version: 'V2.0', date: '2026-11-10', modifiedBy: 'DM', comments: 'Synthetic draft.' }],
});

const expectationOf = (dateWindows: AlsDateWindow[]): InputCoverageExpectation =>
  ({ activeFields: 0, activeChecks: 0, activeDerivations: 0, dateWindows }) as InputCoverageExpectation;

const xlsxCount = (dir: string): number =>
  readdirSync(dir, { recursive: true }).filter((entry) => String(entry).endsWith('.xlsx')).length;

/** 双路（preview/正式链）同一输入都必须以 COVERAGE_ALS_WINDOW_BLOCKED 拒绝且含结构化 token，全程零落盘。 */
const rejectBothWays = (windows: AlsDateWindow[], crossField: Record<string, unknown>[], token: string) =>
  withTempDir((dir) => {
    const document = doc(crossField);
    const expectation = expectationOf(windows);
    assert.throws(
      () => writeDvpWorkbook(dir, 'preview.xlsx', document, { inputExpectation: expectation }),
      isDvpError('COVERAGE_ALS_WINDOW_BLOCKED', token),
    );
    assert.throws(
      () => writeDvpWorkbook(dir, 'formal.xlsx', document, { inputExpectation: expectation, formalChain: formalOf() }),
      isDvpError('COVERAGE_ALS_WINDOW_BLOCKED', token),
    );
    assert.equal(xlsxCount(dir), 0, '拒绝后必须零落盘');
  });

test('双路同拒：时间窗方向错（temporal_direction_or_bounds）', rejectBothWays(
  [orderWindow()],
  [orderRule({ logic: 'fire when AE End Date is not missing and AE Start Date is not missing and AE End Date > AE Start Date' })],
  'kind=temporal_direction_or_bounds',
));

test('双路同拒：源窗口无对应实写规则（MISSING）', rejectBothWays(
  [orderWindow({ ref: 'EC-R99' })],
  [orderRule()],
  'MISSING ref=EC-R99',
));

test('双路同拒：无 pattern 逻辑（no_logic）', rejectBothWays(
  [orderWindow()],
  [orderRule({ logic: undefined })],
  'kind=no_logic',
));

test('双路同拒：日期窗退化为 !=（公共链剥离为 no_logic，fail-closed 同拒）', rejectBothWays(
  [{ ref: 'EC-R01', sourceRow: 2, spec: { start: 'V1.VSDAT', end: 'V2.VSDAT', min: 1, max: 1, minInclusive: true, maxInclusive: true } }],
  [orderRule({ logic: 'fire when V2.VSDAT != V1.VSDAT' })],
  'kind=no_logic',
));

test('双路同拒：时间窗写成日期窗（not_parseable_as_temporal）', rejectBothWays(
  [{
    ref: 'EC-R01', sourceRow: 2,
    temporal: { kind: 'clockRange', field: 'VS.VS.VSTIM', min: 480, max: 720, minInclusive: true, maxInclusive: true },
    actionTarget: 'VS.VS.VSTIM', actionEvent: 'UN', actionRow: 3,
  }],
  [orderRule({
    targetField: 'VS.VS.VSTIM',
    relatedFields: ['V1.VSDAT', 'V2.VSDAT'],
    logic: 'fire when V1.VSDAT is not missing and V2.VSDAT is not missing and (DateDiffDays(V2.VSDAT, V1.VSDAT) < 1 or DateDiffDays(V2.VSDAT, V1.VSDAT) > 3)',
  })],
  'kind=not_parseable_as_temporal',
));

test('双路同拒：记录号错换 targetField≠actionTarget（kind=target_field）', rejectBothWays(
  [orderWindow({ actionTarget: 'AE.AE.AEEND.R2' })],
  [orderRule({ targetField: 'AE.AE.AEEND.R1' })],
  'kind=target_field',
));

test('双路同拒：visits 擅自扩 All（kind=visits_all）', rejectBothWays(
  [orderWindow()],
  [orderRule({ visits: 'All' })],
  'kind=visits_all',
));

test('双路同拒：动作未指定事件却标 UN（kind=visits_unspecified）', rejectBothWays(
  [orderWindow({ actionEvent: '' })],
  [orderRule()],
  'kind=visits_unspecified',
));

test('双路同拒：visits 错标他事件（kind=visits_un）', rejectBothWays(
  [orderWindow({ actionEvent: 'V2' })],
  [orderRule({ visits: 'V1' })],
  'kind=visits_un',
));

test('正确例：preview 与正式链均落盘', withTempDir((dir) => {
  const document = doc([orderRule()]);
  const expectation = expectationOf([orderWindow()]);
  writeDvpWorkbook(dir, 'preview.xlsx', document, { inputExpectation: expectation });
  assert.ok(existsSyncMust(dir, 'preview.xlsx'));
  writeDvpWorkbook(dir, 'formal.xlsx', document, { inputExpectation: expectation, formalChain: formalOf() });
  assert.ok(existsSyncMust(dir, 'formal.xlsx'));
}));

function existsSyncMust(dir: string, name: string): boolean {
  return readdirSync(dir).includes(name);
}
