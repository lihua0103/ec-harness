/** profile-extract 对照测试：全部夹具人工合成；覆盖中英标签/ALS 单元格抽取、未知保留、
 *  冲突双证据不泄明文、不完整来源降置信、sha/定位 fail-closed 与来源纯净性。
 *  平台 validateProfileFields 通过隔离子进程对照（不形成插件→包源码静态导入）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  extractProfileCandidates,
  PROFILE_EXTRACT_FIELD_KEYS,
  type ProfileExtractionInput,
} from '../src/profile-extract.js';
import { DvpError } from '../src/parse.js';
import type { ExtractStats, ProtocolResult } from '../src/protocol.js';
import type { InputSheetRead } from '../src/inputs.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(packageRoot, '..', '..');
const tsxCli = path.join(packageRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const profileModuleUrl = pathToFileURL(
  path.join(repoRoot, 'packages', 'platform-control', 'src', 'project', 'profile.ts'),
).href;

interface PlatformValidation {
  readonly ok: boolean;
  readonly keys?: readonly string[];
  readonly output?: unknown;
  readonly error?: string;
}

function validateOnPlatform(fields: unknown): PlatformValidation {
  const script = [
    `import(${JSON.stringify(profileModuleUrl)}).then((m) => {`,
    `  let raw = '';`,
    `  process.stdin.setEncoding('utf8');`,
    `  process.stdin.on('data', (chunk) => { raw += chunk; });`,
    `  process.stdin.on('end', () => {`,
    `    try {`,
    `      const out = m.validateProfileFields(JSON.parse(raw));`,
    `      console.log(JSON.stringify({ ok: true, keys: [...m.PROFILE_FIELD_KEYS], output: out }));`,
    `    } catch (error) {`,
    `      console.log(JSON.stringify({ ok: false, error: String(error && error.message || error) }));`,
    `    }`,
    `  });`,
    `}).catch((error) => { console.log(JSON.stringify({ ok: false, error: String(error && error.message || error) })); process.exit(1); });`,
  ].join('\n');
  const result = spawnSync(process.execPath, [tsxCli, '-e', script], {
    cwd: packageRoot,
    input: JSON.stringify(fields),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `platform validation child failed: ${result.stderr}`);
  const lastLine = result.stdout.trim().split(/\r?\n/).pop() ?? '';
  return JSON.parse(lastLine) as PlatformValidation;
}

function baseStats(overrides: Partial<ExtractStats> = {}): ExtractStats {
  return {
    pages: 1, extractedPages: 1, textChars: 100,
    fontsWithoutToUnicode: [], inflateFailures: 0, unmappedGlyphs: 0, truncatedPages: 0,
    objectStreams: 0, objectStreamObjects: 0, objectStreamFailures: 0,
    declaredPages: 1, pagesWithoutContent: 0, pagesWithMissingContent: 0,
    ...overrides,
  };
}

function protocolResult(overrides: Partial<ProtocolResult> = {}): ProtocolResult {
  const { stats, ...rest } = overrides;
  const pages = rest.pages ?? [{ page: 1, chars: 100, text: '' }];
  return {
    file: 'protocol.pdf',
    sha256: SHA_A,
    pages,
    skippedPages: 0,
    stats: baseStats({ pages: pages.length, declaredPages: pages.length, ...stats }),
    diagnostics: [],
    notices: [],
    ...rest,
  };
}

type AlsCell = InputSheetRead['cells'][number];

function cell(ref: string, value: string, extra: Partial<AlsCell> = {}): AlsCell {
  return { ref, value, type: 'string', ...extra };
}

function sheetRead(overrides: Partial<InputSheetRead> = {}): InputSheetRead {
  return {
    kind: 'sheet',
    workbookPath: 'C:/synthetic/als.xlsx',
    sha256: SHA_B,
    sheet: { sheetId: 'sheet-1', name: 'Cover', visibility: 'visible' },
    window: null,
    cells: [],
    mergedRanges: [],
    hiddenRows: [],
    hiddenColumns: [],
    rowCount: 1,
    warnings: [],
    ...overrides,
  };
}

function throwsCode(fn: () => unknown, code: string): void {
  try {
    fn();
    assert.fail(`expected DvpError ${code}`);
  } catch (error) {
    assert.ok(error instanceof DvpError && error.code === code, `expected ${code}, got: ${String(error)}`);
  }
}

function alsEvidence(locator: string): { kind: 'als'; locator: string; digest: string } {
  return { kind: 'als', locator, digest: SHA_B };
}

test('positive: 中英标签+ALS 单元格抽取带定位与摘要元数据，草稿候选并通过平台校验', () => {
  const protocol = protocolResult({
    pages: [
      {
        page: 1,
        chars: 200,
        text: [
          'EDC System: Oracle Clinical',
          'Study Type: Interventional',
          'Phase: Phase II',
          'Study Design: Parallel Group',
          'Protocol Version: 2.0',
        ].join('\n'),
      },
      {
        page: 2,
        chars: 80,
        text: 'Therapeutic Area: Oncology\nDelivery Language: Chinese\n访视结构：筛选期、治疗期、随访期',
      },
    ],
  });
  const als = sheetRead({
    cells: [
      cell('A1', 'EDC Version'), cell('B1', '2023.1'),
      cell('A2', 'ALS 版本'), cell('B2', '1.4'),
      cell('A3', 'EDC 族'), cell('B3', 'Oracle Clinical'),
      // 公式单元格 value 为空：不拿公式文本充当值
      cell('A4', 'EDC Version'), cell('B4', '', { formula: { text: '"9.9"', attributes: {} } }),
      cell('A5', 'Study Design'), cell('B5', 'Parallel Group'),
    ],
  });
  const result = extractProfileCandidates({ protocols: [protocol], alsSheets: [als] });
  assert.equal(result.status, 'draft');
  assert.deepEqual(result.conflicts, []);
  const fields = result.fields;

  assert.equal(fields.edcFamily.value, 'Oracle Clinical');
  assert.deepEqual(fields.edcFamily.evidence, [
    { kind: 'protocol', locator: 'page:1', digest: SHA_A },
    { kind: 'als', locator: 'Cover!B3', digest: SHA_B },
  ]);
  assert.equal(fields.edcVersion.value, '2023.1');
  assert.deepEqual(fields.edcVersion.evidence, [{ kind: 'als', locator: 'Cover!B1', digest: SHA_B }]);
  assert.equal(fields.studyType.value, 'Interventional');
  assert.equal(fields.phase.value, 'Phase II');
  assert.equal(fields.design.value, 'Parallel Group');
  assert.deepEqual(fields.design.evidence, [
    { kind: 'protocol', locator: 'page:1', digest: SHA_A },
    { kind: 'als', locator: 'Cover!B5', digest: SHA_B },
  ]);
  assert.equal(fields.visitStructureSummary.value, '筛选期、治疗期、随访期');
  assert.equal(fields.therapeuticArea.value, 'Oncology');
  assert.equal(fields.deliveryLanguage.value, 'Chinese');
  assert.equal(fields.protocolVersion.value, '2.0');
  assert.equal(fields.alsVersion.value, '1.4');
  for (const key of PROFILE_EXTRACT_FIELD_KEYS) {
    assert.equal(fields[key].needsConfirmation, false, `${key} should be confirmed when high confidence`);
    assert.equal(fields[key].confidence, 0.9, `${key} confidence`);
  }
  assert.ok(result.notices.some((notice) => notice.startsWith('CANDIDATE_ONLY')));
  assert.ok(result.notices.some((notice) => notice.startsWith('DRAFT_ONLY')));
  assert.ok(result.notices.some((notice) => notice.startsWith('DIGEST_CANDIDATE_METADATA')));

  const platform = validateOnPlatform(result.fields);
  assert.equal(platform.ok, true, platform.error);
  assert.deepEqual(platform.keys, [...PROFILE_EXTRACT_FIELD_KEYS]);
  assert.deepEqual(platform.output, result.fields);
});

test('unknown 保留 null、不默认 Rave、不接收调用方自报属性', () => {
  const empty = extractProfileCandidates({});
  assert.equal(empty.status, 'draft');
  assert.deepEqual(empty.conflicts, []);
  for (const key of PROFILE_EXTRACT_FIELD_KEYS) {
    assert.deepEqual(empty.fields[key], { value: null, confidence: 0, needsConfirmation: true, evidence: [] });
  }
  assert.equal(empty.fields.edcFamily.value, null, 'must not default to Rave or any EDC family');
  const platformEmpty = validateOnPlatform(empty.fields);
  assert.equal(platformEmpty.ok, true, platformEmpty.error);
  assert.deepEqual(platformEmpty.output, empty.fields);

  const spoofed = extractProfileCandidates({
    fields: { edcFamily: { value: 'Medidata Rave', confidence: 1, needsConfirmation: false, evidence: [] } },
  } as unknown as ProfileExtractionInput);
  for (const key of PROFILE_EXTRACT_FIELD_KEYS) {
    assert.equal(spoofed.fields[key].value, null, `${key} must ignore caller-supplied attributes`);
  }
  assert.ok(!JSON.stringify(spoofed).includes('Rave'));
});

test('冲突不择一：value=null、保留双定位+摘要、待确认、不泄明文', () => {
  const protocol = protocolResult({
    pages: [
      { page: 1, chars: 30, text: 'EDC System: Oracle Clinical' },
      { page: 2, chars: 30, text: 'EDC System: Medidata Rave' },
    ],
  });
  const result = extractProfileCandidates({ protocols: [protocol] });
  const field = result.fields.edcFamily;
  assert.equal(field.value, null);
  assert.equal(field.needsConfirmation, true);
  assert.ok(field.confidence < 0.8);
  assert.deepEqual(field.evidence, [
    { kind: 'protocol', locator: 'page:1', digest: SHA_A },
    { kind: 'protocol', locator: 'page:2', digest: SHA_A },
  ]);
  assert.deepEqual(result.conflicts, ['edcFamily']);
  assert.ok(result.notices.some((notice) => notice.startsWith('PROFILE_CONFLICT:edcFamily')));
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes('Oracle') && !serialized.includes('Rave'), 'conflict plaintext must not leak');

  const platform = validateOnPlatform(result.fields);
  assert.equal(platform.ok, true, platform.error);
  assert.deepEqual(platform.output, result.fields);
});

test('不完整来源不当作完整：截断/无文本/字形缺失/行窗口/隐藏内容均降置信或跳过', () => {
  const truncated = protocolResult({
    stats: baseStats({ truncatedPages: 1 }),
    pages: [{ page: 1, chars: 20, text: 'Phase: Phase I' }],
  });
  const truncatedResult = extractProfileCandidates({ protocols: [truncated] });
  assert.equal(truncatedResult.fields.phase.value, 'Phase I');
  assert.equal(truncatedResult.fields.phase.confidence, 0.5);
  assert.equal(truncatedResult.fields.phase.needsConfirmation, true);
  assert.ok(truncatedResult.notices.some((notice) => notice.startsWith('PROTOCOL_INCOMPLETE_TEXT')));

  const noText = protocolResult({
    pages: [
      { page: 1, chars: 0, text: '' },
      { page: 2, chars: 0, text: '   ' },
    ],
  });
  const noTextResult = extractProfileCandidates({ protocols: [noText] });
  assert.equal(noTextResult.fields.phase.value, null);
  assert.ok(noTextResult.notices.some((notice) => notice.startsWith('PROTOCOL_NO_TEXT_LAYER')));

  const mangled = protocolResult({
    pages: [{ page: 1, chars: 20, text: 'Phase: Phase \uFFFDII' }],
  });
  assert.equal(extractProfileCandidates({ protocols: [mangled] }).fields.phase.value, null);

  const windowed = sheetRead({
    window: { startRow: 1, endRow: 20 },
    cells: [cell('A1', 'EDC Version'), cell('B1', '2023.1')],
  });
  const windowedResult = extractProfileCandidates({ alsSheets: [windowed] });
  assert.equal(windowedResult.fields.edcVersion.value, '2023.1');
  assert.equal(windowedResult.fields.edcVersion.confidence, 0.5);
  assert.equal(windowedResult.fields.edcVersion.needsConfirmation, true);
  assert.ok(windowedResult.notices.some((notice) => notice.startsWith('ALS_SHEET_INCOMPLETE')));

  const hiddenSheet = sheetRead({
    sheet: { sheetId: 'sheet-2', name: 'Hidden', visibility: 'hidden' },
    cells: [cell('A1', 'EDC Version'), cell('B1', '2023.1')],
  });
  const hiddenSheetResult = extractProfileCandidates({ alsSheets: [hiddenSheet] });
  assert.equal(hiddenSheetResult.fields.edcVersion.value, null);
  assert.ok(hiddenSheetResult.notices.some((notice) => notice.startsWith('ALS_HIDDEN_SHEET_SKIPPED')));

  const hiddenCells = sheetRead({
    hiddenColumns: [{ min: 2, max: 2 }],
    cells: [cell('A1', 'EDC Version'), cell('B1', '2023.1')],
  });
  assert.equal(extractProfileCandidates({ alsSheets: [hiddenCells] }).fields.edcVersion.value, null);

  const hiddenRow = sheetRead({
    hiddenRows: [1],
    cells: [cell('A1', 'EDC Version'), cell('B1', '2023.1')],
  });
  assert.equal(extractProfileCandidates({ alsSheets: [hiddenRow] }).fields.edcVersion.value, null);

  const strict = extractProfileCandidates({
    protocols: [protocolResult({ pages: [{ page: 1, chars: 20, text: 'Phase: Phase I' }] })],
    threshold: 0.95,
  });
  assert.equal(strict.fields.phase.needsConfirmation, true, 'confidence below custom threshold must need confirmation');
});

test('fail-closed：缺/非法 sha、缺定位、inventory、非法单元格 ref、非法阈值均结构拒绝', () => {
  throwsCode(() => extractProfileCandidates({
    protocols: [protocolResult({ sha256: 'not-a-digest' })],
  }), 'PROFILE_SOURCE_DIGEST_INVALID');
  throwsCode(() => extractProfileCandidates({
    protocols: [protocolResult({ sha256: '' })],
  }), 'PROFILE_SOURCE_DIGEST_INVALID');
  throwsCode(() => extractProfileCandidates({
    alsSheets: [sheetRead({ sha256: 'B'.repeat(64) })],
  }), 'PROFILE_SOURCE_DIGEST_INVALID');
  throwsCode(() => extractProfileCandidates({
    protocols: [protocolResult({ pages: [{ page: 0, chars: 10, text: 'Phase: Phase I' }] })],
  }), 'PROFILE_SOURCE_LOCATOR_INVALID');
  throwsCode(() => extractProfileCandidates({
    alsSheets: [sheetRead({ kind: 'inventory' } as unknown as InputSheetRead)],
  }), 'PROFILE_SOURCE_KIND_INVALID');
  throwsCode(() => extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [cell('ZZ', 'EDC Version')] })],
  }), 'PROFILE_SOURCE_LOCATOR_INVALID');
  throwsCode(() => extractProfileCandidates({ threshold: 1.5 }), 'PROFILE_EXTRACT_THRESHOLD_INVALID');
});

test('CR01 完整不完整信号：declaredPages/解压/对象流/缺字形/诊断/告警均降置信待确认，基线 notices 不误伤', () => {
  const page = [{ page: 1, chars: 20, text: 'Phase: Phase I' }];
  const cases: Array<{ name: string; protocol: ProtocolResult; reason: string }> = [
    { name: 'declaredPages', protocol: protocolResult({ pages: page, stats: baseStats({ declaredPages: 3 }) }), reason: 'declaredPages' },
    { name: 'inflateFailures', protocol: protocolResult({ pages: page, stats: baseStats({ inflateFailures: 1 }) }), reason: 'inflateFailures' },
    { name: 'objectStreamFailures', protocol: protocolResult({ pages: page, stats: baseStats({ objectStreamFailures: 1 }) }), reason: 'objectStreamFailures' },
    { name: 'unmappedGlyphs', protocol: protocolResult({ pages: page, stats: baseStats({ unmappedGlyphs: 2 }) }), reason: 'unmappedGlyphs' },
    { name: 'diagnostics', protocol: protocolResult({ pages: page, diagnostics: ['PAGE_TREE_FALLBACK:按对象顺序'] }), reason: 'diagnostics' },
    { name: 'notices', protocol: protocolResult({ pages: page, notices: ['PAGE_COVERAGE_INCOMPLETE：页数不一致'] }), reason: 'notices' },
    { name: 'pagesWindowOrMissing', protocol: protocolResult({ pages: page, stats: baseStats({ pages: 2, declaredPages: 2 }) }), reason: 'pagesWindowOrMissing' },
  ];
  for (const item of cases) {
    const result = extractProfileCandidates({ protocols: [item.protocol] });
    assert.equal(result.fields.phase.value, 'Phase I', item.name);
    assert.equal(result.fields.phase.confidence, 0.5, `${item.name} must degrade confidence`);
    assert.equal(result.fields.phase.needsConfirmation, true, `${item.name} must need confirmation`);
    const incompleteNotice = result.notices.find((notice) => notice.startsWith('PROTOCOL_INCOMPLETE_TEXT'));
    assert.ok(incompleteNotice, `${item.name} must emit PROTOCOL_INCOMPLETE_TEXT`);
    assert.ok(incompleteNotice.includes(item.reason), `${item.name} reason ${item.reason} missing in ${incompleteNotice}`);
  }

  const baselineOnly = protocolResult({
    pages: page,
    notices: ['TEXT_LAYER_ONLY：仅返回文本层', 'CANDIDATE：抽取文本仅供 DM 分析参考'],
  });
  const clean = extractProfileCandidates({ protocols: [baselineOnly] });
  assert.equal(clean.fields.phase.value, 'Phase I');
  assert.equal(clean.fields.phase.confidence, 0.9, 'baseline notices must not degrade confidence');
  assert.equal(clean.fields.phase.needsConfirmation, false);
  assert.ok(!clean.notices.some((notice) => notice.startsWith('PROTOCOL_INCOMPLETE_TEXT')));

  const badStats: Array<{ name: string; protocol: ProtocolResult; code: string }> = [
    { name: 'stats null', protocol: { ...protocolResult({ pages: page }), stats: null as unknown as ExtractStats }, code: 'PROFILE_SOURCE_STATS_INVALID' },
    { name: 'inflateFailures negative', protocol: protocolResult({ pages: page, stats: baseStats({ inflateFailures: -1 }) }), code: 'PROFILE_SOURCE_STATS_INVALID' },
    { name: 'unmappedGlyphs string', protocol: protocolResult({ pages: page, stats: baseStats({ unmappedGlyphs: 'x' as unknown as number }) }), code: 'PROFILE_SOURCE_STATS_INVALID' },
    { name: 'declaredPages string', protocol: protocolResult({ pages: page, stats: baseStats({ declaredPages: 'x' as unknown as number }) }), code: 'PROFILE_SOURCE_STATS_INVALID' },
    { name: 'diagnostics string', protocol: { ...protocolResult({ pages: page }), diagnostics: 'x' as unknown as string[] }, code: 'PROFILE_SOURCE_INCOMPLETE_INVALID' },
    { name: 'notices missing', protocol: { ...protocolResult({ pages: page }), notices: undefined as unknown as string[] }, code: 'PROFILE_SOURCE_INCOMPLETE_INVALID' },
    { name: 'skippedPages negative', protocol: protocolResult({ pages: page, skippedPages: -1 }), code: 'PROFILE_SOURCE_STATS_INVALID' },
    { name: 'skippedPages string', protocol: protocolResult({ pages: page, skippedPages: 'x' as unknown as number }), code: 'PROFILE_SOURCE_STATS_INVALID' },
    { name: 'fontsWithoutToUnicode string', protocol: protocolResult({ pages: page, stats: baseStats({ fontsWithoutToUnicode: 'x' as unknown as string[] }) }), code: 'PROFILE_SOURCE_STATS_INVALID' },
    { name: 'pagesWithoutContent negative', protocol: protocolResult({ pages: page, stats: baseStats({ pagesWithoutContent: -1 }) }), code: 'PROFILE_SOURCE_STATS_INVALID' },
  ];
  for (const item of badStats) {
    throwsCode(() => extractProfileCandidates({ protocols: [item.protocol] }), item.code);
  }
});

test('CR02 标签边界：首个非空右邻/下邻是标签或内联标签即停，不跨标签误取', () => {
  const crossed = sheetRead({
    cells: [cell('A1', 'EDC Version'), cell('B1', 'Phase'), cell('C1', 'Phase II')],
  });
  const crossedResult = extractProfileCandidates({ alsSheets: [crossed] });
  assert.equal(crossedResult.fields.edcVersion.value, null, 'must not take value across the Phase label');
  assert.equal(crossedResult.fields.phase.value, 'Phase II');

  const inlineNeighbor = sheetRead({
    cells: [cell('A1', 'EDC Version'), cell('B1', 'Phase: Phase II')],
  });
  const inlineResult = extractProfileCandidates({ alsSheets: [inlineNeighbor] });
  assert.equal(inlineResult.fields.edcVersion.value, null, 'inline label cell is still a label boundary');
  assert.equal(inlineResult.fields.phase.value, 'Phase II');

  const belowLabel = sheetRead({
    cells: [cell('A1', 'EDC Version'), cell('A2', 'Phase'), cell('A3', 'Phase II')],
  });
  const belowResult = extractProfileCandidates({ alsSheets: [belowLabel] });
  assert.equal(belowResult.fields.edcVersion.value, null, 'below label boundary must stop');
  assert.equal(belowResult.fields.phase.value, 'Phase II');

  const adjacent = sheetRead({
    cells: [cell('A1', 'EDC Version'), cell('B1', '2023.1')],
  });
  assert.equal(extractProfileCandidates({ alsSheets: [adjacent] }).fields.edcVersion.value, '2023.1');
});

test('CR03 去尾冒号后再 trim：EDC Version : / 全角冒号仍作左邻标签', () => {
  const asciiColon = sheetRead({
    cells: [cell('A1', 'EDC Version :'), cell('B1', '2023.1')],
  });
  assert.equal(extractProfileCandidates({ alsSheets: [asciiColon] }).fields.edcVersion.value, '2023.1');

  const fullWidthColon = sheetRead({
    cells: [cell('A1', 'EDC Version：'), cell('B1', '2024.2')],
  });
  assert.equal(extractProfileCandidates({ alsSheets: [fullWidthColon] }).fields.edcVersion.value, '2024.2');

  const trailingColonBoundary = sheetRead({
    cells: [cell('A1', 'EDC Version :'), cell('B1', 'Phase'), cell('C1', 'Phase II')],
  });
  const boundaryResult = extractProfileCandidates({ alsSheets: [trailingColonBoundary] });
  assert.equal(boundaryResult.fields.edcVersion.value, null);
  assert.equal(boundaryResult.fields.phase.value, 'Phase II');

  const protocolTrailing = protocolResult({
    pages: [{ page: 1, chars: 30, text: 'EDC Version : 2023.1' }],
  });
  assert.equal(extractProfileCandidates({ protocols: [protocolTrailing] }).fields.edcVersion.value, '2023.1');
});

test('CR04 摘要仅为候选元数据：格式合法即保留元数据并声明未验真，格式非法仍拒绝', () => {
  const protocol = protocolResult({
    pages: [{ page: 1, chars: 20, text: 'Phase: Phase I' }],
  });
  const result = extractProfileCandidates({ protocols: [protocol] });
  assert.deepEqual(result.fields.phase.evidence, [{ kind: 'protocol', locator: 'page:1', digest: SHA_A }]);
  assert.ok(result.notices.some((notice) => notice.startsWith('DIGEST_CANDIDATE_METADATA')));
  throwsCode(() => extractProfileCandidates({
    protocols: [protocolResult({ sha256: 'A'.repeat(64), pages: [{ page: 1, chars: 20, text: 'Phase: Phase I' }] })],
  }), 'PROFILE_SOURCE_DIGEST_INVALID');
});

test('CR05 不完整信号补齐：skippedPages/fontsWithoutUnicode/pagesWithoutContent/pagesWithMissingContent 均降置信待确认', () => {
  const page = [{ page: 1, chars: 20, text: 'Phase: Phase I' }];
  const cases: Array<{ name: string; protocol: ProtocolResult; reason: string }> = [
    { name: 'skippedPages', protocol: protocolResult({ pages: page, skippedPages: 2 }), reason: 'skippedPages' },
    { name: 'fontsWithoutUnicode', protocol: protocolResult({ pages: page, stats: baseStats({ fontsWithoutToUnicode: ['F1'] }) }), reason: 'fontsWithoutToUnicode' },
    { name: 'pagesWithoutContent', protocol: protocolResult({ pages: page, stats: baseStats({ pagesWithoutContent: 1 }) }), reason: 'pagesWithoutContent' },
    { name: 'pagesWithMissingContent', protocol: protocolResult({ pages: page, stats: baseStats({ pagesWithMissingContent: 1 }) }), reason: 'pagesWithMissingContent' },
  ];
  for (const item of cases) {
    const result = extractProfileCandidates({ protocols: [item.protocol] });
    assert.equal(result.fields.phase.value, 'Phase I', item.name);
    assert.equal(result.fields.phase.confidence, 0.5, `${item.name} must degrade confidence`);
    assert.equal(result.fields.phase.needsConfirmation, true, `${item.name} must need confirmation`);
    const incompleteNotice = result.notices.find((notice) => notice.startsWith('PROTOCOL_INCOMPLETE_TEXT'));
    assert.ok(incompleteNotice, `${item.name} must emit PROTOCOL_INCOMPLETE_TEXT`);
    assert.ok(incompleteNotice.includes(item.reason), `${item.name} reason ${item.reason} missing in ${incompleteNotice}`);
  }
});

test('CR06 ALS 形状严格校验：warnings/hiddenRows/hiddenColumns/window 畸形受控拒绝，不静默当空', () => {
  const cells = [cell('A1', 'EDC Version'), cell('B1', '2023.1')];
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ cells, warnings: undefined as unknown as string[] })] }), 'PROFILE_SOURCE_INCOMPLETE_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ cells, warnings: 'x' as unknown as string[] })] }), 'PROFILE_SOURCE_INCOMPLETE_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ cells, warnings: {} as unknown as string[] })] }), 'PROFILE_SOURCE_INCOMPLETE_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ cells, warnings: ['ok', 1] as unknown as string[] })] }), 'PROFILE_SOURCE_INCOMPLETE_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ cells, hiddenRows: 1 as unknown as number[] })] }), 'PROFILE_SOURCE_LOCATOR_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ cells, hiddenRows: [-1] })] }), 'PROFILE_SOURCE_LOCATOR_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ cells, hiddenRows: ['1'] as unknown as number[] })] }), 'PROFILE_SOURCE_LOCATOR_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ cells, hiddenColumns: {} as unknown as Array<{ min: number; max: number }> })] }), 'PROFILE_SOURCE_LOCATOR_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ cells, hiddenColumns: [{ min: 2 }] as unknown as Array<{ min: number; max: number }> })] }), 'PROFILE_SOURCE_LOCATOR_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ cells, hiddenColumns: [{ min: 3, max: 2 }] })] }), 'PROFILE_SOURCE_LOCATOR_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ cells, window: undefined as unknown as null })] }), 'PROFILE_SOURCE_INCOMPLETE_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ cells, window: { startRow: 2, endRow: 1 } })] }), 'PROFILE_SOURCE_INCOMPLETE_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ cells, window: { startRow: 0, endRow: 1 } })] }), 'PROFILE_SOURCE_INCOMPLETE_INVALID');

  // 隐藏 sheet：形状校验先于可见性判断，合法仍 NO_THROW 跳过，畸形必抛既有码。
  const hiddenSheet = { sheetId: 'sheet-2', name: 'Hidden', visibility: 'hidden' };
  const hiddenValid = extractProfileCandidates({
    alsSheets: [sheetRead({ sheet: hiddenSheet, cells: [cell('A1', 'EDC Version'), cell('B1', '2023.1')] })],
  });
  assert.equal(hiddenValid.fields.edcVersion.value, null);
  assert.ok(hiddenValid.notices.some((notice) => notice.startsWith('ALS_HIDDEN_SHEET_SKIPPED')));
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ sheet: hiddenSheet, cells, warnings: 'x' as unknown as string[] })] }), 'PROFILE_SOURCE_INCOMPLETE_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ sheet: hiddenSheet, cells, hiddenRows: 1 as unknown as number[] })] }), 'PROFILE_SOURCE_LOCATOR_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ sheet: hiddenSheet, cells, hiddenColumns: {} as unknown as Array<{ min: number; max: number }> })] }), 'PROFILE_SOURCE_LOCATOR_INVALID');
  throwsCode(() => extractProfileCandidates({ alsSheets: [sheetRead({ sheet: hiddenSheet, cells, window: undefined as unknown as null })] }), 'PROFILE_SOURCE_INCOMPLETE_INVALID');
});

test('ARCH-01 未知表头邻接不误抽：未证实入 pending 不写 value，孤立合法值仍已证实', () => {
  const shaEvidence = (locator: string) => ({ kind: 'als' as const, locator, digest: SHA_B });

  // (a) 右邻右侧同行还有非空单元格：未知表头/说明文本不当值。
  const followed = extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [cell('A1', 'EDC Version'), cell('B1', '未知表头'), cell('C1', '2023.1')] })],
  });
  assert.deepEqual(followed.fields.edcVersion, {
    value: null, confidence: 0, needsConfirmation: true, evidence: [shaEvidence('Cover!B1')],
  });
  assert.deepEqual(followed.pending, [
    { key: 'edcVersion', reason: 'ALS_NEIGHBOR_FOLLOWED_BY_CELL', evidence: [shaEvidence('Cover!B1')] },
  ]);
  assert.deepEqual(followed.conflicts, []);
  assert.ok(followed.notices.includes('PROFILE_PENDING:edcVersion:ALS_NEIGHBOR_FOLLOWED_BY_CELL'));
  const serialized = JSON.stringify(followed);
  assert.ok(!serialized.includes('未知表头') && !serialized.includes('2023.1'), 'pending must not leak plaintext');
  const platform = validateOnPlatform(followed.fields);
  assert.equal(platform.ok, true, platform.error);
  assert.deepEqual(platform.output, followed.fields);

  // (c) 右邻与下邻同时存在且不同：多个候选，不择一。
  const multiple = extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [cell('A1', 'EDC Version'), cell('B1', '未知表头'), cell('C1', ''), cell('A2', '2023.1')] })],
  });
  assert.equal(multiple.fields.edcVersion.value, null);
  assert.deepEqual(multiple.pending, [
    { key: 'edcVersion', reason: 'ALS_MULTIPLE_CANDIDATES', evidence: [shaEvidence('Cover!B1'), shaEvidence('Cover!A2')] },
  ]);
  assert.ok(multiple.notices.includes('PROFILE_PENDING:edcVersion:ALS_MULTIPLE_CANDIDATES'));

  // 标签/值/下邻不同：同样 pending(c)。
  const stacked = extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [cell('A1', 'EDC Version'), cell('B1', '2023.1'), cell('A2', '2024.2')] })],
  });
  assert.equal(stacked.fields.edcVersion.value, null);
  assert.deepEqual(stacked.pending, [
    { key: 'edcVersion', reason: 'ALS_MULTIPLE_CANDIDATES', evidence: [shaEvidence('Cover!B1'), shaEvidence('Cover!A2')] },
  ]);

  // (d) 右邻本身是标签：保留 null 行为并记录 pending；同行后一个标签的值仍已证实。
  const crossed = extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [cell('A1', 'EDC Version'), cell('B1', 'Phase'), cell('C1', 'Phase II')] })],
  });
  assert.equal(crossed.fields.edcVersion.value, null);
  assert.deepEqual(crossed.pending, [
    { key: 'edcVersion', reason: 'ALS_NEIGHBOR_IS_LABEL', evidence: [shaEvidence('Cover!B1')] },
  ]);
  assert.equal(crossed.fields.phase.value, 'Phase II');
  assert.equal(crossed.fields.phase.confidence, 0.9);
  assert.equal(crossed.fields.phase.needsConfirmation, false);

  // (b) 右邻右侧同行还有已知标签：按行头处理，不把中间列当值。
  const rowHeader = extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [cell('A1', 'EDC Version'), cell('B1', '2023.1'), cell('C1', 'Phase'), cell('D1', 'Phase II')] })],
  });
  assert.equal(rowHeader.fields.edcVersion.value, null);
  assert.deepEqual(rowHeader.pending, [
    { key: 'edcVersion', reason: 'ALS_NEIGHBOR_ROW_HEADER', evidence: [shaEvidence('Cover!B1')] },
  ]);
  assert.equal(rowHeader.fields.phase.value, 'Phase II');

  // (b) 下邻所在行是混合行（含其他标签）：下邻不直接当值。
  const belowRowHeader = extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [cell('A1', 'EDC Version'), cell('A2', '2023.1'), cell('B2', 'Phase'), cell('C2', 'Phase II')] })],
  });
  assert.equal(belowRowHeader.fields.edcVersion.value, null);
  assert.deepEqual(belowRowHeader.pending, [
    { key: 'edcVersion', reason: 'ALS_NEIGHBOR_ROW_HEADER', evidence: [shaEvidence('Cover!A2')] },
  ]);
  assert.equal(belowRowHeader.fields.phase.value, 'Phase II');

  // 孤立单个右邻：结构上与合法值不可区分，仍判已证实（不误伤合法值）。
  const isolated = extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [cell('A1', 'EDC Version'), cell('B1', '2023.1')] })],
  });
  assert.deepEqual(isolated.fields.edcVersion, {
    value: '2023.1', confidence: 0.9, needsConfirmation: false, evidence: [shaEvidence('Cover!B1')],
  });
  assert.deepEqual(isolated.pending, []);

  // 已证实与未证实并存：value 只取已证实、未证实入 pending，不制造 conflicts。
  const coexist = extractProfileCandidates({
    protocols: [protocolResult({ pages: [{ page: 1, chars: 20, text: 'Phase: Phase I' }] })],
    alsSheets: [sheetRead({ cells: [cell('A1', 'Phase'), cell('B1', '未知表头'), cell('C1', 'Phase II')] })],
  });
  assert.equal(coexist.fields.phase.value, 'Phase I');
  assert.equal(coexist.fields.phase.confidence, 0.9);
  assert.equal(coexist.fields.phase.needsConfirmation, false);
  assert.deepEqual(coexist.conflicts, []);
  assert.deepEqual(coexist.pending, [
    { key: 'phase', reason: 'ALS_NEIGHBOR_FOLLOWED_BY_CELL', evidence: [shaEvidence('Cover!B1')] },
  ]);
  assert.ok(coexist.notices.includes('PROFILE_PENDING:phase:ALS_NEIGHBOR_FOLLOWED_BY_CELL'));
});

test('CR08 大输入：200k 行同键不抛 RangeError 且 confidence=0.9', () => {
  const cells: AlsCell[] = [];
  for (let row = 1; row <= 200_000; row++) {
    cells.push(cell(`A${row}`, 'EDC Version'));
    cells.push(cell(`B${row}`, '2023.1'));
  }
  const result = extractProfileCandidates({ alsSheets: [sheetRead({ cells, rowCount: 200_000 })] });
  assert.equal(result.fields.edcVersion.value, '2023.1');
  assert.equal(result.fields.edcVersion.confidence, 0.9);
  assert.equal(result.fields.edcVersion.needsConfirmation, false);
  assert.equal(result.fields.edcVersion.evidence.length, 200_000);
  assert.deepEqual(result.pending, []);
});

test('QA-02 下邻行头只看候选右侧：左侧/起源标签不计行头，右侧其他标签仍 pending', () => {
  const leftLabels = extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [cell('C1', 'EDC Version'), cell('C2', '2023.1'), cell('A2', 'Phase'), cell('B2', 'Phase II')] })],
  });
  assert.deepEqual(leftLabels.fields.edcVersion, {
    value: '2023.1', confidence: 0.9, needsConfirmation: false, evidence: [alsEvidence('Cover!C2')],
  });
  assert.ok(!leftLabels.pending.some((entry) => entry.key === 'edcVersion'), 'left/origin labels must not trigger ROW_HEADER');

  const rightLabels = extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [cell('A1', 'EDC Version'), cell('A2', '2023.1'), cell('B2', 'Phase'), cell('C2', 'Phase II')] })],
  });
  assert.equal(rightLabels.fields.edcVersion.value, null);
  assert.deepEqual(rightLabels.pending, [
    { key: 'edcVersion', reason: 'ALS_NEIGHBOR_ROW_HEADER', evidence: [alsEvidence('Cover!A2')] },
  ]);
});

test('QA-03 B 仅取同列紧邻下一行：空行间隔不向下扫描、不记 pending', () => {
  const gap = extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [cell('A1', 'EDC Version'), cell('A3', '2023.1')] })],
  });
  assert.equal(gap.fields.edcVersion.value, null);
  assert.deepEqual(gap.fields.edcVersion.evidence, []);
  assert.deepEqual(gap.pending, []);
});

test('QA-04 邻接跨隐藏行/列不判已证实：ALS_NEIGHBOR_CROSSES_HIDDEN 入 pending', () => {
  const hiddenColumn = extractProfileCandidates({
    alsSheets: [sheetRead({
      hiddenColumns: [{ min: 2, max: 2 }],
      cells: [cell('A1', 'EDC Version'), cell('B1', 'HIDDEN_VAL'), cell('C1', '2023.1')],
    })],
  });
  assert.deepEqual(hiddenColumn.fields.edcVersion, {
    value: null, confidence: 0, needsConfirmation: true, evidence: [alsEvidence('Cover!C1')],
  });
  assert.deepEqual(hiddenColumn.pending, [
    { key: 'edcVersion', reason: 'ALS_NEIGHBOR_CROSSES_HIDDEN', evidence: [alsEvidence('Cover!C1')] },
  ]);
  assert.ok(hiddenColumn.notices.includes('PROFILE_PENDING:edcVersion:ALS_NEIGHBOR_CROSSES_HIDDEN'));
  const serialized = JSON.stringify(hiddenColumn);
  assert.ok(!serialized.includes('HIDDEN_VAL') && !serialized.includes('2023.1'), 'hidden crossing must not leak plaintext');

  const hiddenRowOnBelowPath = extractProfileCandidates({
    alsSheets: [sheetRead({
      hiddenRows: [2],
      cells: [cell('A1', 'EDC Version'), cell('B1', '2023.1'), cell('A2', 'HIDDEN_VAL')],
    })],
  });
  assert.deepEqual(hiddenRowOnBelowPath.fields.edcVersion, {
    value: null, confidence: 0, needsConfirmation: true, evidence: [alsEvidence('Cover!B1')],
  });
  assert.deepEqual(hiddenRowOnBelowPath.pending, [
    { key: 'edcVersion', reason: 'ALS_NEIGHBOR_CROSSES_HIDDEN', evidence: [alsEvidence('Cover!B1')] },
  ]);

  const hiddenRowBelow = extractProfileCandidates({
    alsSheets: [sheetRead({
      hiddenRows: [2],
      cells: [cell('A1', 'EDC Version'), cell('A2', '2023.1')],
    })],
  });
  assert.equal(hiddenRowBelow.fields.edcVersion.value, null);
  assert.deepEqual(hiddenRowBelow.pending, [
    { key: 'edcVersion', reason: 'ALS_NEIGHBOR_CROSSES_HIDDEN', evidence: [alsEvidence('Cover!A2')] },
  ]);
});

test('QA-05 补断言：warnings 降置信、R/B 同值已证实、多 reason 归并去重与 notice 数、evidence 精确、pending+conflict 并存', () => {
  // 有效非空 warnings → 降置信 0.5 / 待确认。
  const warned = extractProfileCandidates({
    alsSheets: [sheetRead({ warnings: ['CELL_TRUNCATED'], cells: [cell('A1', 'EDC Version'), cell('B1', '2023.1')] })],
  });
  assert.equal(warned.fields.edcVersion.value, '2023.1');
  assert.equal(warned.fields.edcVersion.confidence, 0.5);
  assert.equal(warned.fields.edcVersion.needsConfirmation, true);
  assert.ok(warned.notices.some((notice) => notice.startsWith('ALS_SHEET_INCOMPLETE')));
  assert.deepEqual(warned.pending, []);

  // R/B 规范化值相同 → 已证实。
  const sameNorm = extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [cell('A1', 'EDC Version'), cell('B1', '2023.1'), cell('A2', ' 2023.1 ')] })],
  });
  assert.deepEqual(sameNorm.fields.edcVersion, {
    value: '2023.1', confidence: 0.9, needsConfirmation: false, evidence: [alsEvidence('Cover!B1')],
  });
  assert.deepEqual(sameNorm.pending, []);

  // 同键多 reason 归并去重与 notice 数。
  const multiReason = extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [
      cell('A1', 'EDC Version'), cell('B1', '未知表头'), cell('C1', '2023.1'),
      cell('A3', 'EDC Version'), cell('B3', '2023.1'), cell('A4', '2024.2'),
      cell('A5', 'EDC Version'), cell('B5', '未知表头'), cell('C5', '2023.1'),
    ] })],
  });
  assert.deepEqual(multiReason.fields.edcVersion, {
    value: null, confidence: 0, needsConfirmation: true,
    evidence: [alsEvidence('Cover!B1'), alsEvidence('Cover!B3'), alsEvidence('Cover!A4'), alsEvidence('Cover!B5')],
  });
  assert.deepEqual(multiReason.pending, [
    { key: 'edcVersion', reason: 'ALS_NEIGHBOR_FOLLOWED_BY_CELL', evidence: [alsEvidence('Cover!B1'), alsEvidence('Cover!B5')] },
    { key: 'edcVersion', reason: 'ALS_MULTIPLE_CANDIDATES', evidence: [alsEvidence('Cover!B3'), alsEvidence('Cover!A4')] },
  ]);
  assert.equal(multiReason.notices.filter((notice) => notice === 'PROFILE_PENDING:edcVersion:ALS_NEIGHBOR_FOLLOWED_BY_CELL').length, 1);
  assert.equal(multiReason.notices.filter((notice) => notice === 'PROFILE_PENDING:edcVersion:ALS_MULTIPLE_CANDIDATES').length, 1);
  assert.equal(multiReason.notices.filter((notice) => notice.startsWith('PROFILE_PENDING:edcVersion:')).length, 2);

  // multiple / rowHeader 的 field.evidence 精确断言。
  const multiple = extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [cell('A1', 'EDC Version'), cell('B1', '2023.1'), cell('A2', '2024.2')] })],
  });
  assert.deepEqual(multiple.fields.edcVersion, {
    value: null, confidence: 0, needsConfirmation: true,
    evidence: [alsEvidence('Cover!B1'), alsEvidence('Cover!A2')],
  });
  assert.deepEqual(multiple.pending, [
    { key: 'edcVersion', reason: 'ALS_MULTIPLE_CANDIDATES', evidence: [alsEvidence('Cover!B1'), alsEvidence('Cover!A2')] },
  ]);

  const rowHeader = extractProfileCandidates({
    alsSheets: [sheetRead({ cells: [cell('A1', 'EDC Version'), cell('B1', '2023.1'), cell('C1', 'Phase'), cell('D1', 'Phase II')] })],
  });
  assert.deepEqual(rowHeader.fields.edcVersion, {
    value: null, confidence: 0, needsConfirmation: true, evidence: [alsEvidence('Cover!B1')],
  });
  assert.deepEqual(rowHeader.pending, [
    { key: 'edcVersion', reason: 'ALS_NEIGHBOR_ROW_HEADER', evidence: [alsEvidence('Cover!B1')] },
  ]);

  // pending + conflict 并存：冲突保留双协议证据，未证实候选入 pending，互不制造额外冲突。
  const conflictAndPending = extractProfileCandidates({
    protocols: [protocolResult({ pages: [
      { page: 1, chars: 20, text: 'Phase: Phase I' },
      { page: 2, chars: 20, text: 'Phase: Phase II' },
    ] })],
    alsSheets: [sheetRead({ cells: [cell('A1', 'Phase'), cell('B1', '未知表头'), cell('C1', 'Phase III')] })],
  });
  assert.deepEqual(conflictAndPending.conflicts, ['phase']);
  assert.deepEqual(conflictAndPending.fields.phase, {
    value: null, confidence: 0.4, needsConfirmation: true,
    evidence: [
      { kind: 'protocol', locator: 'page:1', digest: SHA_A },
      { kind: 'protocol', locator: 'page:2', digest: SHA_A },
    ],
  });
  assert.deepEqual(conflictAndPending.pending, [
    { key: 'phase', reason: 'ALS_NEIGHBOR_FOLLOWED_BY_CELL', evidence: [alsEvidence('Cover!B1')] },
  ]);
  assert.ok(conflictAndPending.notices.includes('PROFILE_CONFLICT:phase:多来源取值冲突，保留全部定位与摘要，不择一、不判定'));
  assert.ok(conflictAndPending.notices.includes('PROFILE_PENDING:phase:ALS_NEIGHBOR_FOLLOWED_BY_CELL'));
});

test('来源纯净性：不引文件系统/子进程/跨包静态导入，不注册工具', () => {
  const source = readFileSync(path.join(packageRoot, 'src', 'profile-extract.ts'), 'utf8');
  for (const forbidden of ['node:fs', 'node:path', 'node:child_process', 'platform-knowledge', 'platform-control', 'defineTool', 'readFileSync']) {
    assert.ok(!source.includes(forbidden), `profile-extract.ts must not reference ${forbidden}`);
  }
});
