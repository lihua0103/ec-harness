/** A01-02 r10-I4P 同源回执分页与校验测试：84 条合成分页全序、续页摘要守卫、错型/越界/变源/
 *  缺席/矛盾/未知支持态/超长条目结构化拒绝、缺必要 SHA 不冒充已核、白名单与不泄路径。
 *  r10-I4P 返工（QA T1-T3/架构复核）：仅认 inputs 顶层 sourceSha256?: string[]（与 sources 同序，
 *  非空、长度一致、每项小写 64hex），拒对象项兜底；T1 用合成簿真实 derive 直入 page 证明链路。
 *  纪律：夹具全部合成（假 OID/字段名/合成 SHA），不含真实项目数据与路径。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  temporalSummary, temporalPage, TEMPORAL_PAGE_REASONS,
  ALS_TEMPORAL_PAGE_SIZE_MAX, ALS_TEMPORAL_PAGE_JSON_UTF8_LIMIT,
} from '../src/als-temporal-page.js';
import { deriveAlsInputExpectation } from '../src/inputs.js';
import { DvpError } from '../src/parse.js';
import type { AlsDateWindow } from '../src/als-date-window.js';
import type { AlsInputExpectation } from '../src/inputs.js';
import { makeWorkbook } from './fixtures/make-xlsx.js';

const shaOf = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const asWindow = (value: Record<string, unknown>): AlsDateWindow => value as unknown as AlsDateWindow;
const asExpectation = (value: Record<string, unknown>): AlsInputExpectation => value as unknown as AlsInputExpectation;
const rejects = (fn: () => unknown, reason: string, message?: string) =>
  assert.throws(fn, (error: unknown) => error instanceof DvpError && error.code === reason, message);

const SPEC = { start: 'V1.VSDAT', end: 'SV.VISDAT', min: 21, max: 35, minInclusive: true, maxInclusive: true };
const CLOCK = { kind: 'clockRange' as const, field: 'Draw Time', min: 720, max: 1440, minInclusive: false, maxInclusive: false };

const makeWindows = (seed = ''): AlsDateWindow[] =>
  Array.from({ length: 84 }, (_, i) =>
    asWindow({
      ref: `CK_SYN_${seed}${String(i).padStart(3, '0')}`,
      sourceRow: i + 2,
      ...(i % 3 === 0 ? { spec: SPEC } : i % 3 === 1 ? { temporal: CLOCK } : { reason: 'EXTRA_CONDITION:synthetic-guard' }),
      rawExpression: `secret-expr-${i}`,
      sourcePath: `synthetic/leak-${i}.xlsx`,
    }));

const makeExpectation = (overrides: Record<string, unknown> = {}): AlsInputExpectation =>
  asExpectation({
    sources: ['synthetic/als-checks.xlsx'],
    sourceSha256: [shaOf('syn-source-1')],
    activeForms: 2, activeFields: 6, activeChecks: 84, activeDerivations: 1,
    fieldIds: [], checkIds: [], derivationIds: [], notices: [],
    dialect: 'migration-checks-v1', openQueryActions: 84, windowsOutsideOpenQuery: [],
    temporalSupport: 'SUPPORTED', actionsSheetPresent: true,
    dateWindows: makeWindows(),
    modelNote: 'topsecret-note',
    ...overrides,
  });

// ── r10-I4P 返工：真实 derive 直入 page/summary（不经 stub），先红后绿 ──────────────────────

const CHECKS_HEADER = ['OID', 'Name', 'EnableStatus', 'ExecuteWhenMigrating', 'Description', 'AnchorDataPoint', 'PreCondition'];
const VARIABLES_HEADER = ['CheckOID', 'VariableName', 'EventOID', 'FormOID', 'ItemGroupOID', 'ItemOID'];
const ACTIONS_HEADER = ['CheckOID', 'ActionType', 'EventOID', 'FormOID', 'ItemOID', 'RecordNo'];

function withFiles(files: Record<string, Buffer>): string {
  const directory = mkdtempSync(join(tmpdir(), 'dm-dvp-als-temporal-page-'));
  for (const [name, content] of Object.entries(files)) {
    const target = join(directory, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return directory;
}

const syntheticWorkbook = (dayExpr: string): Buffer => makeWorkbook([
  { name: 'Checks', rows: [CHECKS_HEADER, ['CHK001', '窗', 'Enable', 'TRUE', 'd', 'A.B.C', dayExpr]] },
  { name: 'CheckVariables', rows: [VARIABLES_HEADER, ['CHK001', 'V1', 'E1', 'F1', 'G1', 'I1'], ['CHK001', 'V2', 'E2', 'F2', 'G2', 'I2']] },
  { name: 'Derivations', rows: [['OID', 'Name', 'Type', 'EnableStatus', 'ExecuteWhenMigrating', 'Description', 'AnchorDataPoint', 'ComputationalFormula']] },
  { name: 'CheckActions', rows: [ACTIONS_HEADER, ['CHK001', 'OpenQuery', 'E1', 'F1', 'I1', '1']] },
]);

test('T1 真实derive→page：顶层 sourceSha256 绑定非空 digest，稳定且续页可对账（r10-I4P 断链回归）', async () => {
  const buffer = syntheticWorkbook('V2 > addDay(V1, 1) | V2 < addDay(V1, -1)');
  const directory = withFiles({ 'als.xlsx': buffer });
  try {
    const expectation = await deriveAlsInputExpectation(directory);
    assert.ok(expectation);
    assert.deepEqual(expectation.sources, ['als.xlsx']);
    assert.deepEqual(expectation.sourceSha256, [shaOf(buffer)], '顶层 sourceSha256=同一 buffer 摘要');
    const summary = temporalSummary(expectation);
    assert.equal(summary.status, 'SUPPORTED');
    assert.match(summary.temporalDigest ?? '', /^[0-9a-f]{64}$/, '真实源必须产出非空 digest（原缺陷：逐项找 sha256 恒 null）');
    assert.equal(summary.temporalDigestReason, null);
    assert.deepEqual(temporalSummary(expectation).temporalDigest, summary.temporalDigest, '同源摘要稳定');
    const page = temporalPage(expectation, 0);
    assert.deepEqual(page.temporalDigest, summary.temporalDigest, 'page 与 summary 同源绑定');
    assert.equal(page.entries.length, 1);
    const continued = temporalPage(expectation, page.entries.length, summary.temporalDigest as string);
    assert.deepEqual([continued.entries.length, continued.nextOffset], [0, null], '续页凭同源摘要对账通过');
    const whole = JSON.stringify([summary, page]);
    assert.equal(whole.includes('als.xlsx'), false, '不泄源路径');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('T3 真实derive：源字节变更重新 derive 后旧 digest 拒（DIGEST_MISMATCH）', async () => {
  const dirOne = withFiles({ 'als.xlsx': syntheticWorkbook('V2 > addDay(V1, 1) | V2 < addDay(V1, -1)') });
  const dirTwo = withFiles({ 'als.xlsx': syntheticWorkbook('V2 > addDay(V1, 2) | V2 < addDay(V1, -2)') });
  try {
    const first = await deriveAlsInputExpectation(dirOne);
    const second = await deriveAlsInputExpectation(dirTwo);
    assert.ok(first && second);
    const oldDigest = temporalSummary(first).temporalDigest as string;
    assert.notEqual(temporalSummary(second).temporalDigest, oldDigest, '源字节变 → digest 变');
    rejects(() => temporalPage(second, 1, oldDigest), TEMPORAL_PAGE_REASONS.DIGEST_MISMATCH);
  } finally {
    rmSync(dirOne, { recursive: true, force: true });
    rmSync(dirTwo, { recursive: true, force: true });
  }
});

test('T2 顶层 sourceSha256 不合规一律不冒充已核：缺失/错型/空数组/长度不等/空项/大写；对象项兜底拒', () => {
  const base = { sources: ['a.xlsx', 'b.xlsx'], temporalSupport: 'SUPPORTED', dateWindows: makeWindows() } as Record<string, unknown>;
  const cases: Array<[string, unknown]> = [
    ['字段缺失', undefined],
    ['错型非数组', [shaOf('a'), shaOf('b')].join(',')],
    ['空数组', []],
    ['长度不等', [shaOf('a')]],
    ['含空项', [shaOf('a'), '']],
    ['含大写', [shaOf('a'), shaOf('b').toUpperCase()]],
  ];
  for (const [label, sourceSha256] of cases) {
    const summary = temporalSummary(asExpectation({ ...base, sourceSha256 }));
    assert.equal(summary.temporalDigest, null, `${label} → 不产 digest`);
    assert.equal(summary.temporalDigestReason, 'SOURCES_MISSING_SHA256', `${label} → reason 可区分`);
    assert.equal(summary.status, 'SUPPORTED', `${label} → 统计仍为真计数不静默`);
    rejects(() => temporalPage(asExpectation({ ...base, sourceSha256 }), 1, shaOf('claimed')),
      TEMPORAL_PAGE_REASONS.DIGEST_UNVERIFIABLE, `${label} → 带摘要请求不可对账即拒`);
  }
  const objectShape = temporalSummary(asExpectation({
    sources: [{ path: 'a.xlsx', sha256: shaOf('a') }],
    sourceSha256: undefined,
  }));
  assert.equal(objectShape.temporalDigest, null, '对象项兜底拒：不逐项找 sha256');
  const valid = temporalSummary(asExpectation({ ...base, sourceSha256: [shaOf('a'), shaOf('b')] }));
  assert.match(valid.temporalDigest ?? '', /^[0-9a-f]{64}$/, '合规顶层字符串数组 → 正常绑定');
  assert.deepEqual(valid.sourceSha256, [shaOf('a'), shaOf('b')], '固定序=同序');
});

// ── 既有覆盖：合成分页/守卫/白名单 ─────────────────────────────────────────────────────────

test('摘要：84 条真计数、无 entries 键、源 SHA 列表不泄路径、固定 notice、摘要稳定', () => {
  const expectation = makeExpectation();
  const summary = temporalSummary(expectation);
  assert.equal(summary.status, 'SUPPORTED');
  assert.equal('entries' in summary, false, 'summary 无 entries');
  assert.equal(summary.temporalSupport, 'SUPPORTED');
  assert.equal(summary.actionsSheetPresent, true);
  assert.deepEqual(summary.sourceSha256, [shaOf('syn-source-1')]);
  assert.equal(summary.stats?.total, 84);
  assert.deepEqual(
    [summary.stats?.dateWindows, summary.stats?.temporal, summary.stats?.unverified],
    [28, 28, 28],
  );
  assert.match(summary.notice, /不表示写簿放行、写簿使用或任何临床验证结论/);
  assert.match(summary.temporalDigest ?? '', /^[0-9a-f]{64}$/);
  const whole = JSON.stringify(summary);
  assert.equal(whole.includes('synthetic'), false, '不泄源路径');
  assert.equal(whole.includes('topsecret-note'), false, '期望未知键不进输出');
  assert.equal(whole.includes('secret-expr'), false, '窗口杂键不进 summary');
  assert.deepEqual(temporalSummary(expectation).temporalDigest, summary.temporalDigest, '同一期望摘要稳定');
  assert.deepEqual(temporalPage(expectation).temporalDigest, summary.temporalDigest);
});

test('变源必须拒的基础：窗口内容/源顺序/支持态/动作表状态任一变化摘要即变', () => {
  const base = temporalSummary(makeExpectation()).temporalDigest;
  const changedWindow = makeExpectation({ dateWindows: makeWindows('X') });
  assert.notEqual(temporalSummary(changedWindow).temporalDigest, base, '窗口内容变 → 摘要变');
  const shaA = shaOf('syn-source-a');
  const shaB = shaOf('syn-source-b');
  const ordered = makeExpectation({ sources: ['a.xlsx', 'b.xlsx'], sourceSha256: [shaA, shaB] });
  const swapped = makeExpectation({ sources: ['a.xlsx', 'b.xlsx'], sourceSha256: [shaB, shaA] });
  assert.deepEqual(temporalSummary(ordered).sourceSha256, [shaA, shaB], '固定序=给定序');
  assert.notEqual(temporalSummary(swapped).temporalDigest, temporalSummary(ordered).temporalDigest, '源顺序变 → 摘要变');
  assert.notEqual(
    temporalSummary(makeExpectation({ actionsSheetPresent: false })).temporalDigest, base, '动作表状态变 → 摘要变');
  assert.notEqual(
    temporalSummary(makeExpectation({ temporalSupport: 'UNSUPPORTED' })).temporalDigest, base, '支持态变 → 摘要变');
});

test('84 条分页全序无漏：≤10 条/页、整页 JSON ≤8KiB、nextOffset null 终止、9 页收齐', () => {
  const expectation = makeExpectation();
  const digest = temporalSummary(expectation).temporalDigest as string;
  const collected: string[] = [];
  let offset: number | null = 0;
  let pages = 0;
  while (offset !== null) {
    const page = temporalPage(expectation, offset, digest);
    assert.equal(page.offset, offset);
    assert.ok(page.entries.length > 0 && page.entries.length <= ALS_TEMPORAL_PAGE_SIZE_MAX);
    assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= ALS_TEMPORAL_PAGE_JSON_UTF8_LIMIT, '整页 ≤8KiB');
    assert.deepEqual(page.stats?.total, 84, '每页带全量 stats');
    collected.push(...page.entries.map((entry) => entry.ref));
    offset = page.nextOffset;
    pages += 1;
  }
  assert.equal(pages, 9, '84 = 8×10+4 → 9 页');
  assert.equal(collected.length, 84);
  assert.deepEqual(collected, collected.map((_, i) => `CK_SYN_${String(i).padStart(3, '0')}`), '按序无漏无重');
  const emptyTail = temporalPage(expectation, 84, digest);
  assert.deepEqual([emptyTail.entries.length, emptyTail.returned, emptyTail.nextOffset], [0, 0, null]);
});

test('续页守卫：缺摘要/错型/非法格式/变源（错源）分别结构化拒绝，首页带错摘要同样拒', () => {
  const expectation = makeExpectation();
  const digest = temporalSummary(expectation).temporalDigest as string;
  rejects(() => temporalPage(expectation, 10), TEMPORAL_PAGE_REASONS.DIGEST_REQUIRED);
  rejects(() => temporalPage(expectation, 10, 'not-a-hash'), TEMPORAL_PAGE_REASONS.DIGEST_TYPE);
  rejects(() => temporalPage(expectation, 10, 42), TEMPORAL_PAGE_REASONS.DIGEST_TYPE);
  rejects(() => temporalPage(expectation, 10, shaOf('wrong-source')), TEMPORAL_PAGE_REASONS.DIGEST_MISMATCH);
  rejects(() => temporalPage(expectation, 0, shaOf('wrong-source')), TEMPORAL_PAGE_REASONS.DIGEST_MISMATCH, '首页带错摘要也拒');
  rejects(() => temporalPage(expectation, 0, 'zzz'), TEMPORAL_PAGE_REASONS.DIGEST_TYPE);
  rejects(() => temporalPage(expectation, 10, digest.toUpperCase()), TEMPORAL_PAGE_REASONS.DIGEST_TYPE, '大写不合法');
  const page = temporalPage(expectation, 10, digest);
  assert.equal(page.offset, 10);
  assert.equal(page.entries[0]?.ref, 'CK_SYN_010');
});

test('offset 错型/越界结构化拒绝；越界不回显用户值', () => {
  const expectation = makeExpectation();
  rejects(() => temporalPage(expectation, '0'), TEMPORAL_PAGE_REASONS.OFFSET_TYPE);
  rejects(() => temporalPage(expectation, 1.5), TEMPORAL_PAGE_REASONS.OFFSET_TYPE);
  rejects(() => temporalPage(expectation, Number.NaN), TEMPORAL_PAGE_REASONS.OFFSET_TYPE);
  rejects(() => temporalPage(expectation, -1), TEMPORAL_PAGE_REASONS.OFFSET_RANGE);
  rejects(() => temporalPage(expectation, 85), TEMPORAL_PAGE_REASONS.OFFSET_RANGE);
  try {
    temporalPage(expectation, 85);
    assert.fail('应拒绝');
  } catch (error) {
    assert.equal(String((error as Error).message).includes('85'), false, '报错不回显用户值');
  }
});

test('缺席：null/畸形期望标 COVERAGE_INPUT_EXPECTATION_UNAVAILABLE，不造零；带摘要请求无法对账即拒', () => {
  for (const absent of [null, undefined, 'oops', {}, asExpectation({ sources: [] }), asExpectation({ sources: 'x' })]) {
    const summary = temporalSummary(absent as AlsInputExpectation | null);
    assert.equal(summary.status, 'COVERAGE_INPUT_EXPECTATION_UNAVAILABLE');
    assert.equal(summary.stats, null, '不造零');
    assert.equal('entries' in summary, false);
    assert.deepEqual(summary.sourceSha256, []);
    assert.equal(summary.temporalDigest, null);
    const page = temporalPage(absent as AlsInputExpectation | null, 0);
    assert.deepEqual([page.entries.length, page.nextOffset, page.stats], [0, null, null]);
  }
  rejects(() => temporalSummary(null, shaOf('claimed')), TEMPORAL_PAGE_REASONS.DIGEST_UNVERIFIABLE);
  rejects(() => temporalPage(makeExpectation({ sourceSha256: undefined }), 10, shaOf('claimed')),
    TEMPORAL_PAGE_REASONS.DIGEST_UNVERIFIABLE, '缺必要 SHA 时续页摘要不可对账');
  rejects(() => temporalPage(null, 3), TEMPORAL_PAGE_REASONS.OFFSET_RANGE, '无源时非零偏移越界');
});

test('非支持态：UNSUPPORTED/缺席/未知值均不产 stats（不造零）；仍可绑定摘要并正常对账', () => {
  for (const temporalSupport of ['UNSUPPORTED', undefined, 'MAYBE']) {
    const expectation = makeExpectation({ temporalSupport });
    const summary = temporalSummary(expectation);
    assert.equal(summary.status, 'UNSUPPORTED');
    assert.equal(summary.stats, null, '不造零');
    assert.deepEqual(summary.sourceSha256, [shaOf('syn-source-1')], '源 SHA 照常列出');
    assert.match(summary.temporalDigest ?? '', /^[0-9a-f]{64}$/, '支持态+动作表状态+空投影仍被绑定');
    assert.equal(temporalSummary(expectation, summary.temporalDigest ?? '').status, 'UNSUPPORTED', '同源摘要对账通过');
    assert.equal(summary.actionsSheetPresent, true);
  }
  const noActions = temporalSummary(makeExpectation({ temporalSupport: 'UNSUPPORTED', actionsSheetPresent: undefined }));
  assert.equal(noActions.actionsSheetPresent, null, '缺席归一为 null');
});

test('矛盾 fail-closed：SUPPORTED 但 dateWindows 非数组 → 结构化拒绝', () => {
  rejects(() => temporalSummary(makeExpectation({ dateWindows: 'oops' })), TEMPORAL_PAGE_REASONS.CONTRADICTION);
  rejects(() => temporalPage(makeExpectation({ dateWindows: 42 }), 0), TEMPORAL_PAGE_REASONS.CONTRADICTION);
});

test('超长单条显式拒绝：前页按条收缩续页不断链，独超限页 ENTRY_TOO_LARGE', () => {
  const windows = makeWindows();
  windows[3] = asWindow({ ref: 'CK_SYN_GIANT', sourceRow: 5, spec: { ...SPEC, start: 'A'.repeat(12000) } });
  const expectation = makeExpectation({ dateWindows: windows });
  const digest = temporalSummary(expectation).temporalDigest as string;
  const first = temporalPage(expectation, 0, digest);
  assert.deepEqual(first.entries.map((entry) => entry.ref), ['CK_SYN_000', 'CK_SYN_001', 'CK_SYN_002'], '收缩跳过超长条');
  assert.equal(first.nextOffset, 3, '收缩后 nextOffset 仍严格续链');
  rejects(() => temporalPage(expectation, 3, digest), TEMPORAL_PAGE_REASONS.ENTRY_TOO_LARGE);
});

test('分页白名单：条目仅回执白名单键，期望/窗口杂键与路径全程不泄', () => {
  const expectation = makeExpectation();
  const digest = temporalSummary(expectation).temporalDigest as string;
  const page = temporalPage(expectation, 0, digest);
  const allowed = new Set(['ref', 'sourceRow', 'category', 'spec', 'temporal', 'actionRow', 'actionTarget', 'actionEvent', 'recordNumber', 'reason']);
  for (const entry of page.entries) {
    for (const key of Object.keys(entry)) assert.ok(allowed.has(key), `白名单外键 ${key}`);
  }
  const whole = JSON.stringify(page);
  assert.equal(whole.includes('rawExpression'), false);
  assert.equal(whole.includes('sourcePath'), false);
  assert.equal(whole.includes('synthetic'), false);
  assert.equal(whole.includes('modelNote'), false);
});
