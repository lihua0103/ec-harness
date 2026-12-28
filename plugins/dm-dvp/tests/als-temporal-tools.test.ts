/** A01-02 r10-I4IT：独立真实工具联测（§9 真实注册 tools.execute，非 Run 宿主显式 NOT_APPLICABLE）。
 *  绿链：D 盘合成 ALS 工作簿（日窗 ±1、变量与动作均无 RN）→ scan（原样保留）→ coverage_plan →
 *  preview → 非预览写簿 → 重开核对目标/方向；二次写按 WRITE_ONCE_VIOLATION 拒（不冒充 formalChain）。
 *  断链回归：scan temporalOffset:0 顶层 temporalDigest/entries/stats/nextOffset（单页完尽 null 终止）、
 *  plan expectedTemporalDigest 同源 → temporalSummary、源变同路径旧 digest 拒且零落盘、续页越界结构化拒。
 *  全部夹具人工合成，不含患者个人信息与真实业务数据；临时目录限 D 盘本轮前缀，finally 清理。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';
import { makeWorkbook } from './fixtures/make-xlsx.js';

// P-01：工具层 directory 白名单在本文件进程内启用，放行 D 盘专用测试根下本轮独立临时目录。
// 整盘 'D:/' 会被 isProtectedRoot 经 POSIX 根解析（/etc→<盘>:\etc）判为含保护目录而滤除，
// 白名单必须收窄到专用子目录；跨盘 resolve 口径另立，不在本单改实现。父目录幂等预建。
mkdirSync('D:/dm-dvp-test-roots', { recursive: true });
process.env.DM_WORKSPACE_ROOTS = ['D:/dm-dvp-test-roots', process.cwd()].join(delimiter);

type ToolLike = {
  name: string;
  execute: (args: Record<string, unknown>, exec: { signal: AbortSignal }) => Promise<unknown>;
};

/** §9 真实注册：只实现注册面，工具捕获后直呼 execute；非 Run 宿主显式 NOT_APPLICABLE（不伪造检索账）。 */
function pluginTools(): Map<string, ToolLike> {
  const tools = new Map<string, ToolLike>();
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
      retrievalContext: () => ({ status: 'NOT_APPLICABLE' as const }),
    },
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: {
      register: (tool: ToolLike) => {
        tools.set(tool.name, tool);
      },
    },
  };
  apply(ctx as unknown as Context);
  return tools;
}

const call = async (
  tool: ToolLike,
  args: Record<string, unknown>,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; error: unknown }> => {
  try {
    return { ok: true, value: (await tool.execute(args, { signal: new AbortController().signal })) as Record<string, unknown> };
  } catch (error) {
    return { ok: false, error };
  }
};

const withTempDir = (name: string, run: (dir: string) => void | Promise<void>) =>
  test(name, async () => {
    const dir = mkdtempSync(join('D:/dm-dvp-test-roots', 'dm-dvp-tools-'));
    try {
      await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

const xlsxCount = (dir: string): number =>
  readdirSync(dir).filter((entry) => entry.endsWith('.xlsx') && entry !== 'als.xlsx').length;

// ── 合成 ALS 迁移方言工作簿：1 条日窗检查（±1 天），CheckActions 无 RecordNo（变量与动作均无 RN）。 ──
const CHECKS_HEADER = ['OID', 'Name', 'EnableStatus', 'ExecuteWhenMigrating', 'Description', 'AnchorDataPoint', 'PreCondition'];
const VARIABLES_HEADER = ['CheckOID', 'VariableName', 'EventOID', 'FormOID', 'ItemGroupOID', 'ItemOID'];
const ACTIONS_HEADER = ['CheckOID', 'ActionType', 'EventOID', 'FormOID', 'ItemOID', 'RecordNo'];
const DAY_WINDOW = 'V2 > addDay(V1, 1) | V2 < addDay(V1, -1)';

const alsBuffer = (description: string): Buffer => makeWorkbook([
  { name: 'Checks', rows: [CHECKS_HEADER, ['CHK001', '窗', 'Enable', 'TRUE', description, 'A.B.C', DAY_WINDOW]] },
  { name: 'CheckVariables', rows: [
    VARIABLES_HEADER,
    ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1'],
    ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2'],
  ] },
  { name: 'Derivations', rows: [['OID', 'Name', 'Type', 'EnableStatus', 'ExecuteWhenMigrating', 'Description', 'AnchorDataPoint', 'ComputationalFormula']] },
  { name: 'CheckActions', rows: [ACTIONS_HEADER, ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '']] },
]);

// 期望 ALS 窗口（与 als-temporal-source 同一 derive 口径）：spec ±1 双含界，动作目标 E1.F1.I1（无 RN）。
const WINDOW_SPEC = { start: 'E1.F1.I1', end: 'E2.F2.I2', min: -1, max: 1, minInclusive: true, maxInclusive: true };
const WINDOW_LOGIC = 'fire when E1.F1.I1 is not missing and E2.F2.I2 is not missing'
  + ' and (DateDiffDays(E2.F2.I2, E1.F1.I1) < -1 or DateDiffDays(E2.F2.I2, E1.F1.I1) > 1)';

const manifestOf = (): Record<string, unknown> => ({
  schemaVersion: 1,
  kind: 'dvp-coverage-manifest',
  roundId: 'r10-I4IT',
  anchors: [
    { anchorId: 'EC-DW1', page: 'EditChecks', source: 'ALS', ref: 'CHK001', title: 'synthetic day window',
      pattern: { kind: 'DATE_WINDOW', ...WINDOW_SPEC } },
    { anchorId: 'MR-1', page: 'ManualReview', source: 'UNIVERSAL', ref: 'MR-1', title: 'synthetic listing' },
    { anchorId: 'DY-1', page: 'Dynamic', source: 'UNIVERSAL', ref: 'DY-1', title: 'synthetic dynamic' },
  ],
});

const documentOf = (coverage: unknown): string => JSON.stringify({
  template: { useRegistry: false },
  project: { studyCode: 'SYN-I4IT', dvpVersion: 'V1.0' },
  versionHistory: [{ version: 'V1.0', date: '2026-01-01', modifiedBy: 'DM', comments: 'Synthetic tool chain draft.' }],
  coverage,
  crossField: [{
    id: 'EC-1', changeMark: 'Add/V1.0', visits: 'E1', formName: 'Synthetic Form',
    targetField: WINDOW_SPEC.start, relatedFields: [WINDOW_SPEC.end], queryType: 'Range',
    discrepancyText: 'Synthetic day window check.', anchorRef: 'EC-DW1', logic: WINDOW_LOGIC,
  }],
  manualReview: [{
    id: 'LISTING-001', formName: 'Synthetic Form', relatedFields: ['Synthetic Form + All field'],
    reportDescription: 'Synthetic listing review.', discrepancyText: 'Synthetic listing discrepancy.',
    logic: 'Raw data', visits: 'E1', anchorRef: 'MR-1',
  }],
  dynamic: [{
    id: 'DY-1', formName: 'Synthetic Form', fieldName: WINDOW_SPEC.start, type: 'Derivation',
    discrepancyText: 'Synthetic dynamic message.', visits: 'E1', anchorRef: 'DY-1',
  }],
});

const editChecksText = async (dir: string): Promise<string> => {
  const read = pluginTools().get('dm_dvp_read_workbook');
  assert.ok(read, 'dm_dvp_read_workbook is registered');
  const inventory = await call(read, { directory: dir, workbookPath: 'draft.xlsx' });
  assert.ok(inventory.ok, '重开清单应成功');
  const sheets = (inventory.value.sheets ?? []) as Array<{ sheetId?: unknown; name?: unknown }>;
  const sheet = sheets.find((s) => String(s.name ?? '').trim().toLowerCase() === 'edit checks');
  assert.ok(sheet?.sheetId !== undefined, '应存在 Edit Checks 页');
  const table = await call(read, { directory: dir, workbookPath: 'draft.xlsx', sheetId: sheet.sheetId });
  assert.ok(table.ok, '重开整表应成功');
  return JSON.stringify(table.value);
};

withTempDir('原scan保留：无 offset 不掺时间摘要，且定位到合成 ALS 工作簿', (dir) => {
  writeFileSync(join(dir, 'als.xlsx'), alsBuffer('d'));
  const scan = pluginTools().get('dm_dvp_scan');
  assert.ok(scan, 'dm_dvp_scan is registered');
  const outcome = call(scan, { directory: dir });
  return outcome.then((result) => {
    assert.ok(result.ok, 'scan 应成功');
    assert.ok(!('temporalDigest' in result.value), '无 offset 的原 scan 不得掺 temporalDigest');
    const files = (result.value.files ?? []) as Array<{ path?: unknown; kind?: unknown }>;
    assert.ok(files.some((f) => f.path === 'als.xlsx' && f.kind === 'workbook'), '应列出 als.xlsx');
  });
});

withTempDir('真实工具链：scan→plan→preview→非预览写→重开核对目标/方向；二次写 WRITE_ONCE_VIOLATION', async (dir) => {
  writeFileSync(join(dir, 'als.xlsx'), alsBuffer('d'));
  const tools = pluginTools();
  const scan = tools.get('dm_dvp_scan');
  const plan = tools.get('dm_dvp_coverage_plan');
  const write = tools.get('dm_dvp_write_workbook');
  assert.ok(scan && plan && write, '三个工具均应注册');

  const scanned = await call(scan, { directory: dir });
  assert.ok(scanned.ok, 'scan 应成功');

  const planned = await call(plan, { directory: dir, anchorsJson: JSON.stringify(manifestOf()) });
  assert.ok(planned.ok, `plan 应通过真实覆盖门：${planned.ok ? '' : String(planned.error)}`);
  const expectation = planned.value.inputExpectation as { status?: unknown; activeChecks?: unknown; sources?: unknown };
  assert.equal(expectation.status, 'OK', 'ALS 输入期望应已建立');
  assert.equal(expectation.activeChecks, 1, 'active 检查=CHK001');
  const counts = planned.value.counts as Record<string, { anchors?: unknown } | undefined>;
  assert.equal(counts['EditChecks']?.anchors, 1, 'EditChecks 锚点计数=1');

  const preview = await call(write, { directory: dir, outputPath: 'draft.xlsx', documentJson: documentOf(manifestOf()), preview: true });
  assert.ok(preview.ok, `preview 应落盘前通过全部覆盖/窗口门：${preview.ok ? '' : String(preview.error)}`);
  assert.equal(preview.value.preview, true);
  assert.equal(xlsxCount(dir), 0, 'preview 零落盘');

  const formal = await call(write, { directory: dir, outputPath: 'draft.xlsx', documentJson: documentOf(manifestOf()) });
  assert.ok(formal.ok, `非预览写簿应成功：${formal.ok ? '' : String(formal.error)}`);
  assert.equal(typeof formal.value.sha256, 'string');
  assert.equal(xlsxCount(dir), 1, '正式写恰好一份落盘');

  const text = await editChecksText(dir);
  assert.ok(text.includes('DateDiffDays(E2.F2.I2, E1.F1.I1) < -1'), '重开应见下界方向 DateDiffDays(end,start) < -1');
  assert.ok(text.includes('DateDiffDays(E2.F2.I2, E1.F1.I1) > 1'), '重开应见上界方向 > 1');
  assert.ok(text.includes('E1.F1.I1'), '重开应见动作目标 E1.F1.I1');
  assert.ok(!text.includes('DateDiffDays(E1.F1.I1, E2.F2.I2)'), '方向不得反写');

  const second = await call(write, { directory: dir, outputPath: 'draft2.xlsx', documentJson: documentOf(manifestOf()) });
  assert.ok(second.ok, '二次写 call 不应外抛（拒绝须由 run 折成 envelope）');
  assert.ok(second.value.ok === false && second.value.code === 'WRITE_ONCE_VIOLATION', '同工作区二次写必须按 WRITE_ONCE_VIOLATION 结构化拒');
  assert.notEqual(second.value.code, 'WRITE_RESERVED', '不冒充 formalChain 的 WRITE_RESERVED');
  assert.equal(xlsxCount(dir), 1, '拒绝后不新增落盘');
});

withTempDir('断链①：scan temporalOffset:0 应返回顶层 temporalDigest/entries/stats 且单页完尽 nextOffset 为 null', async (dir) => {
  writeFileSync(join(dir, 'als.xlsx'), alsBuffer('d'));
  const scan = pluginTools().get('dm_dvp_scan');
  assert.ok(scan);
  const scanned = await call(scan, { directory: dir, temporalOffset: 0 });
  assert.ok(scanned.ok, '显式 temporalOffset:0 的 scan 应成功');
  assert.match(String(scanned.value.temporalDigest ?? ''), /^[0-9a-f]{64}$/, '顶层 temporalDigest 应为 sha256 十六进制');
  assert.ok(Array.isArray(scanned.value.entries), '应返回时间窗 entries');
  assert.equal((scanned.value.entries as unknown[]).length, 1, '单检查夹具时间窗 entries 恰 1 条');
  assert.ok(scanned.value.stats !== undefined, '应返回时间窗 stats');
  assert.equal(scanned.value.nextOffset, null, '单页完尽 nextOffset 应为 null 终止');
});

withTempDir('断链②：plan expectedTemporalDigest 同源应成功且附顶层 temporalSummary', async (dir) => {
  writeFileSync(join(dir, 'als.xlsx'), alsBuffer('d'));
  const tools = pluginTools();
  const scan = tools.get('dm_dvp_scan');
  const plan = tools.get('dm_dvp_coverage_plan');
  assert.ok(scan && plan, 'scan 与 plan 均应注册');
  const scanned = await call(scan, { directory: dir, temporalOffset: 0 });
  assert.ok(scanned.ok, '取同源摘要的显式分页 scan 应成功');
  const digest = String(scanned.value.temporalDigest ?? '');
  assert.match(digest, /^[0-9a-f]{64}$/, '顶层 temporalDigest 应为 sha256 十六进制');
  const planned = await call(plan, { directory: dir, anchorsJson: JSON.stringify(manifestOf()), expectedTemporalDigest: digest });
  assert.ok(planned.ok && planned.value.temporalSummary !== undefined, `plan 同源应成功且附顶层 temporalSummary：${planned.ok ? '' : String(planned.error)}`);
});

withTempDir('断链③：源变同路径旧 digest 写簿应拒且零落盘', async (dir) => {
  writeFileSync(join(dir, 'als.xlsx'), alsBuffer('d'));
  const tools = pluginTools();
  const scan = tools.get('dm_dvp_scan');
  const write = tools.get('dm_dvp_write_workbook');
  assert.ok(scan && write);
  const scanned = await call(scan, { directory: dir, temporalOffset: 0 });
  assert.ok(scanned.ok, '取源摘要的显式分页 scan 应成功');
  assert.match(String(scanned.value.temporalDigest ?? ''), /^[0-9a-f]{64}$/, '顶层 temporalDigest 应为 sha256 十六进制');
  const oldDigest = String(scanned.value.temporalDigest);
  // 源内容变化但窗口语义不变（仅描述列），同路径同文件名：旧 digest 必须被拒。
  writeFileSync(join(dir, 'als.xlsx'), alsBuffer('d2'));
  const outcome = await call(write, { directory: dir, outputPath: 'draft.xlsx', documentJson: documentOf(manifestOf()), expectedTemporalDigest: oldDigest });
  assert.ok(outcome.ok, '变源写簿 call 不应外抛（拒绝须由 run 折成 envelope）');
  assert.ok(outcome.value.ok === false && outcome.value.code === 'ALS_TEMPORAL_PAGE_DIGEST_MISMATCH', '同路径源变后携旧 expectedTemporalDigest 必须按 DIGEST_MISMATCH 结构化拒');
  assert.equal(xlsxCount(dir), 0, '拒绝后必须零落盘');
});

withTempDir('断链④：scan 续页越界 temporalOffset 应结构化报错', async (dir) => {
  writeFileSync(join(dir, 'als.xlsx'), alsBuffer('d'));
  const scan = pluginTools().get('dm_dvp_scan');
  assert.ok(scan);
  const outcome = await call(scan, { directory: dir, temporalOffset: 99 });
  assert.ok(outcome.ok, '越界续页 call 不应外抛（拒绝须由 run 折成 envelope）');
  assert.ok(outcome.value.ok === false && outcome.value.code === 'ALS_TEMPORAL_PAGE_OFFSET_RANGE', '越界续页必须按 OFFSET_RANGE 结构化拒，不得静默当首页');
});
