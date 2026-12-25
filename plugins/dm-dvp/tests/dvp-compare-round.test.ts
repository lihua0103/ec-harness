/** DVP 统一对照引擎单测：别名归一、配对修正、指标口径、Other 行键对齐、
 *  manifest/capture/rules/归因模板不变量、完整 Excel、工具边界拒绝与 rc 委托形状。
 *  夹具全部合成（tests/fixtures/compare/），不读真实项目数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';
import {
  compareRound, readWorkbookGrids, buildFieldDictionary, extractRules, comparePage,
  visitAlias, pageAlias, fieldKeyAlias, pairRules, alignOtherSheet,
  codingStatsForPage,
} from '../src/compare/index.ts';
import type { ExtractedRule, SheetGrid } from '../src/compare/types.ts';

const TEST_DIR = fileURLToPath(new URL('./', import.meta.url));
const PLUGIN_DIR = fileURLToPath(new URL('../', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const FIXTURES = join(TEST_DIR, 'fixtures', 'compare');
const BASELINE = join(FIXTURES, 'baseline.xlsx');
const GENERATED = join(FIXTURES, 'generated.xlsx');

interface Tool {
  name: string;
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

interface ToolEnvelope {
  ok: boolean;
  code?: string;
  detail?: string;
  metrics?: Record<string, unknown>;
  files?: Record<string, string>;
  notice?: string;
}

const exec = { signal: new AbortController().signal };

function pluginTools(): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
    },
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: { register: (tool: Tool) => { tools.set(tool.name, tool); } },
  };
  apply(ctx as unknown as Context);
  return tools;
}

function withTempDir<T>(prefix: string, action: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return action(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

test('visitAlias normalizes visit aliases and V1 vs Visit 1 matches in manifest', () => {
  assert.equal(visitAlias('C1'), 'V1');
  assert.equal(visitAlias('Visit 1'), 'V1');
  assert.equal(visitAlias('VISIT1'), 'V1');
  assert.equal(visitAlias('Ｖ１'), 'V1');
  assert.equal(visitAlias('C1D8'), 'V1:D8');
  assert.equal(visitAlias('V1D8'), 'V1:D8');
  assert.equal(visitAlias('筛选期'), 'SCR');
  assert.equal(visitAlias('SCREEN'), 'SCR');
  assert.equal(visitAlias('SCREENING'), 'SCR');
  assert.equal(visitAlias('基线期'), 'BASELINE');
  assert.equal(visitAlias('随机化'), 'RANDOM');
  assert.equal(visitAlias('不计划访视'), 'UNSCHED');
  assert.equal(visitAlias('UNSCHEDULED'), 'UNSCHED');
  assert.equal(visitAlias(' V 2 - '), 'V2');
  withTempDir('dvp-compare-visit-', (outDir) => {
    const result = compareRound({ baselinePath: BASELINE, generatedPath: GENERATED, roundId: 'R1', runId: 'run1', outDir });
    const ec = result.manifest.pages.find((page) => page.page === 'EditChecks');
    assert.ok(ec);
    assert.equal(ec.matched, 3, 'V1/Visit 1、筛选期/SCREENING、C1D8/V1D8 三行经访视别名归一后命中');
    assert.equal(ec.baselineRows, 4);
    assert.equal(ec.generatedRows, 4);
    assert.equal(ec.differing, 2);
  });
});

test('pageAlias normalizes Chinese and English page names and spacing/case variants', () => {
  assert.equal(pageAlias('Edit Checks'), 'EditChecks');
  assert.equal(pageAlias('EditChecks'), 'EditChecks');
  assert.equal(pageAlias('编辑检查'), 'EditChecks');
  assert.equal(pageAlias('Field Edit Checks'), 'FieldEditChecks');
  assert.equal(pageAlias('FieldEditChecks'), 'FieldEditChecks');
  assert.equal(pageAlias('Edit Checks(Field Level)'), 'FieldEditChecks');
  assert.equal(pageAlias('Edit Checks Rave'), 'FieldEditChecks');
  assert.equal(pageAlias('字段级核查'), 'FieldEditChecks');
  assert.equal(pageAlias('Item'), 'FieldEditChecks');
  assert.equal(pageAlias('Manual Review'), 'ManualReview');
  assert.equal(pageAlias('ManualReview'), 'ManualReview');
  assert.equal(pageAlias('人工审阅'), 'ManualReview');
  assert.equal(pageAlias('Dynamic'), 'Dynamic');
  assert.equal(pageAlias('动态检查'), 'Dynamic');
  assert.equal(pageAlias('Visit Applicability'), 'Visit Applicability');
  assert.equal(pageAlias('访视适用性'), 'Visit Applicability');
  assert.equal(pageAlias('Cover'), null);
  assert.equal(pageAlias('Sheet3'), 'Other:Sheet3');
});

test('fieldKeyAlias ignores FormOID/FieldOID separators and case', () => {
  assert.equal(fieldKeyAlias('AE', 'AE_STARTAT'), fieldKeyAlias('ae', 'ae-startat'));
  assert.equal(fieldKeyAlias('AE', 'AE_STARTAT'), 'ae.aestartat');
  assert.notEqual(fieldKeyAlias('AE', 'AE_STARTAT'), fieldKeyAlias('AE', 'AE_ENDAT'));
  // 规则目标中的 FormOID.FieldOID 分隔符差异仍命中同一规则。
  const headers = ['Unique ID', 'Form Name', 'Query Targeted Field', 'Logic'];
  const baseRules = extractRules([headers, ['EC-1', 'AE', 'AE.AE_STARTAT', 'x = 1']] as SheetGrid, 'EditChecks').rules;
  const genRules = extractRules([headers, ['EC-1', 'ae', 'ae.ae-startat', 'x = 1']] as SheetGrid, 'EditChecks').rules;
  assert.equal(comparePage('EditChecks', baseRules, genRules).matched, 1);
});

test('codingConsistency counts one-sided empty cells as mismatch and skips only both-empty cells', () => {
  const headers = ['Unique ID', 'Query Type', 'Visit(s) Applied To', 'Logic', 'Control Type', 'Data Format'];
  const baseGrid: SheetGrid = [headers, ['EC-1', 'Date', 'V1', 'x = 1', '', '']];
  const genGrid: SheetGrid = [headers, ['EC-1', 'Date', '', 'x = 1', '', '']];
  const baseRules: ExtractedRule[] = extractRules(baseGrid, 'EditChecks').rules;
  const genRules: ExtractedRule[] = extractRules(genGrid, 'EditChecks').rules;
  const { pairs } = pairRules(baseRules, genRules, 'EditChecks');
  assert.equal(pairs.length, 1, '同 key 配对成功');
  const stats = codingStatsForPage(baseGrid, genGrid, headers, headers, baseRules, genRules, pairs, 0, 0);
  // Unique ID 相等(1) + Query Type 相等(1) + Visit 一侧为空一侧 V1(不一致 1)；Logic 自由文本排除；
  // Control Type / Data Format 两侧都空跳过。
  assert.equal(stats.cmpCells, 3);
  assert.equal(stats.equalCells, 2);
});

test('Other page aligns rows by key when a row is inserted in the middle', () => {
  const base: SheetGrid = [['状态', '条件'], ['A', '1'], ['B', '2'], ['C', '3']];
  const gen: SheetGrid = [['状态', '条件'], ['A', '1'], ['X', '9'], ['B', '2'], ['C', '3']];
  const result = alignOtherSheet(base, gen);
  assert.equal(result.baseRows, 3, '去表头后的数据行');
  assert.equal(result.genRows, 4);
  assert.equal(result.matched, 3);
  assert.equal(result.genOnlyRows, 1);
  assert.equal(result.differing, 1);
  assert.equal(result.union, 4);
  const bRow = result.fullRows.find((row) => String(row[3]).includes('"B"') && String(row[4]).includes('"B"'));
  assert.ok(bRow, '插入行后的 B 行仍按行键配对');
  assert.equal(bRow[0], '精确匹配');
  assert.equal(bRow[1], 3);
  assert.equal(bRow[2], 4);
  withTempDir('dvp-compare-other-', (outDir) => {
    const round = compareRound({ baselinePath: BASELINE, generatedPath: GENERATED, roundId: 'R2', runId: 'run2', outDir });
    const other = round.metrics.others.find((item) => item.key === 'Other:Subject Status');
    assert.ok(other);
    assert.equal(other.baseRows, 2);
    assert.equal(other.genRows, 3);
    assert.equal(other.matched, 2);
    assert.equal(other.genOnlyRows, 1);
  });
});

test('entity pairing does not cross rule types and unpaired rules are ambiguous in baseOnly/genOnly', () => {
  const headers = ['Unique ID', 'Form Name', 'Query Targeted Field', 'Query Type', 'Logic'];
  const baseRules = extractRules([headers, ['B1', 'AE', 'AE.AE_STARTAT', 'Date', 'x = 1']] as SheetGrid, 'EditChecks').rules;
  const genRules = extractRules([headers, ['G1', 'AE', 'AE.AE_STARTAT', 'Custom', 'x = 1']] as SheetGrid, 'EditChecks').rules;
  const paired = pairRules(baseRules, genRules, 'EditChecks');
  assert.equal(paired.pairs.length, 0, 'Query Type 不同不得经 entityKey 配对');
  assert.equal(paired.baseOnly.length, 1);
  assert.equal(paired.genOnly.length, 1);
  assert.equal(paired.baseOnly[0]?.ambiguous, true);
  assert.equal(paired.genOnly[0]?.ambiguous, true);
  const cmp = comparePage('EditChecks', baseRules, genRules);
  assert.equal(cmp.matched, 0);
  assert.equal(cmp.detail.dimensions.TYPE_MISMATCH, 2);
});

test('manifest satisfies all diff evidence invariants and emits attribution template', () => {
  withTempDir('dvp-compare-manifest-', (outDir) => {
    const result = compareRound({ baselinePath: BASELINE, generatedPath: GENERATED, roundId: 'R3', runId: 'run3', outDir });
    const manifest = JSON.parse(readFileSync(result.files.manifestPath, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(manifest).sort(), [
      'attribution', 'baseline', 'generated', 'kind', 'pages', 'roundId', 'rulesRef', 'rulesSha256', 'runId', 'schemaVersion',
    ].sort());
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.kind, 'dvp-round-diff');
    assert.equal(manifest.roundId, 'R3');
    assert.equal(manifest.runId, 'run3');
    const pages = manifest.pages as Array<Record<string, unknown>>;
    assert.equal(pages.length, 4);
    for (const page of pages) {
      assert.ok(['EditChecks', 'FieldEditChecks', 'ManualReview', 'Dynamic'].includes(String(page.page)));
      for (const key of ['page', 'baselineRows', 'generatedRows', 'matched', 'differing']) assert.ok(key in page, `pages 核心五键含 ${key}`);
      for (const key of ['baselineRows', 'generatedRows', 'matched', 'differing']) {
        assert.equal(typeof page[key], 'number');
        assert.ok(Number.isInteger(page[key]) && (page[key] as number) >= 0);
      }
      for (const key of ['coverage', 'structuralCoverageRate', 'observedDifferences']) assert.ok(key in page);
    }
    const differingTotal = pages.reduce((sum, page) => sum + (page.differing as number), 0);
    assert.equal(differingTotal, 2);
    const attribution = manifest.attribution as Record<string, number>;
    assert.deepEqual(Object.keys(attribution).sort(), ['pluginDefect', 't1', 't2', 't3', 'templateDrift', 'unclassified'].sort());
    assert.equal(Object.values(attribution).reduce((sum, value) => sum + value, 0), differingTotal);
    assert.equal(attribution.unclassified, differingTotal);
    const rulesRef = String(manifest.rulesRef);
    assert.ok(existsSync(rulesRef), 'rulesRef 指向落盘 NDJSON');
    const rulesBytes = readFileSync(rulesRef);
    assert.equal(manifest.rulesSha256, sha256(rulesBytes));
    const lines = rulesBytes.toString('utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line) as {
      page: string; matched: number; coverage: unknown; baselineMissing: Array<{ row: number; keyHash: string; dimension: string }>;
      extra: Array<{ row: number; keyHash: string; dimension: string }>; dimensions: Record<string, number>;
    });
    assert.equal(lines.length, 4);
    for (const line of lines) {
      const page = pages.find((item) => item.page === line.page);
      assert.ok(page, `rules 行页 ${line.page} 在 manifest pages 中`);
      assert.equal(line.baselineMissing.length + line.extra.length, page.differing);
      assert.equal(line.matched, page.matched);
    }
    const capture = JSON.parse(readFileSync(result.files.capturePath, 'utf8')) as { pages: Array<Record<string, unknown>>; kind: string };
    assert.equal(capture.kind, 'dvp-round-diff');
    assert.equal(capture.pages.length, 4);
    for (const page of capture.pages) {
      assert.deepEqual(Object.keys(page).sort(), ['baselineRows', 'differing', 'generatedRows', 'matched', 'page']);
    }
    const template = JSON.parse(readFileSync(result.files.attributionTemplatePath, 'utf8')) as {
      roundId: string; runId: string; differingTotal: number;
      items: Array<{ id: string; page: string; row: number; keyHash: string; dimension: string; class: string; reason: string }>;
    };
    assert.equal(template.roundId, 'R3');
    assert.equal(template.runId, 'run3');
    assert.equal(template.differingTotal, differingTotal);
    assert.equal(template.items.length, differingTotal);
    assert.equal(new Set(template.items.map((item) => item.id)).size, template.items.length);
    for (const item of template.items) {
      assert.equal(item.class, 'unclassified');
      assert.equal(item.reason, '');
      assert.ok(item.id.includes(item.page) && item.id.includes(item.keyHash) && item.id.includes(item.dimension));
    }
  });
});

test('Excel output contains complete comparison sheets and six overall metrics', () => {
  withTempDir('dvp-compare-excel-', (outDir) => {
    const result = compareRound({ baselinePath: BASELINE, generatedPath: GENERATED, roundId: 'R4', runId: 'run4', outDir });
    assert.ok(existsSync(result.files.excelPath));
    const grids = readWorkbookGrids(readFileSync(result.files.excelPath));
    for (const name of [
      '汇总', '分页汇总', '整体统计', '表头对照',
      '全量_FieldEditChecks', '差异明细_FieldEditChecks',
      '全量_EditChecks', '差异明细_EditChecks',
      '全量_ManualReview', '差异明细_ManualReview',
      '全量_Dynamic', '差异明细_Dynamic',
      '全量_Other_Subject Status', '差异明细_Other_Subject Status',
      '原始表清单',
    ]) assert.ok(grids.has(name), `Excel sheet 缺少 ${name}`);
    const overall = grids.get('整体统计') ?? [];
    const metricNames = new Set(overall.map((row) => String(row[0] ?? '')));
    for (const name of ['页规划覆盖率', '规则规模比', '类型分布相似度', '设计覆盖率', '规则有效率', '编码字段一致率', '整体比例']) {
      assert.ok(metricNames.has(name), `整体统计缺少指标 ${name}`);
    }
    const summary = grids.get('汇总') ?? [];
    assert.ok(summary.some((row) => row[0] === '结论' && row[1] === result.metrics.verdict));
  });
});

test('dm_dvp_compare_round rejects nonexistent files and out-of-workspace paths with COMPARE_ codes', async () => {
  const tools = pluginTools();
  const tool = tools.get('dm_dvp_compare_round');
  assert.ok(tool, 'dm_dvp_compare_round 已注册');
  const parent = mkdtempSync(join(process.cwd(), '.compare-tool-test-'));
  try {
    const outDir = join(parent, 'nested', 'out');
    const missingBaseline = await tool.execute({
      roundId: 'R5', runId: 'run5', baselinePath: join(FIXTURES, 'missing.xlsx'), generatedPath: GENERATED, outDir,
    }, exec) as ToolEnvelope;
    assert.equal(missingBaseline.ok, false);
    assert.match(missingBaseline.code ?? '', /^COMPARE_/);
    assert.equal(missingBaseline.code, 'COMPARE_FILE_NOT_FOUND');

    const missingGenerated = await tool.execute({
      roundId: 'R5', runId: 'run5', baselinePath: BASELINE, generatedPath: join(FIXTURES, 'missing-gen.xlsx'), outDir,
    }, exec) as ToolEnvelope;
    assert.equal(missingGenerated.ok, false);
    assert.match(missingGenerated.code ?? '', /^COMPARE_/);

    const outsideGenerated = await tool.execute({
      roundId: 'R5', runId: 'run5', baselinePath: BASELINE, generatedPath: join(tmpdir(), 'outside-gen.xlsx'), outDir,
    }, exec) as ToolEnvelope;
    assert.equal(outsideGenerated.ok, false);
    assert.equal(outsideGenerated.code, 'COMPARE_PATH_OUTSIDE_WORKSPACE');

    const outsideOutDir = await tool.execute({
      roundId: 'R5', runId: 'run5', baselinePath: BASELINE, generatedPath: GENERATED, outDir: join(tmpdir(), 'outside-out-dir'),
    }, exec) as ToolEnvelope;
    assert.equal(outsideOutDir.ok, false);
    assert.equal(outsideOutDir.code, 'COMPARE_PATH_OUTSIDE_WORKSPACE');
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('dm_dvp_compare_round creates outDir and returns metrics, files and notice', async () => {
  const tools = pluginTools();
  const tool = tools.get('dm_dvp_compare_round');
  assert.ok(tool);
  const parent = mkdtempSync(join(process.cwd(), '.compare-tool-ok-'));
  try {
    const outDir = join(parent, 'nested', 'out');
    const result = await tool.execute({
      roundId: 'R6', runId: 'run6', baselinePath: BASELINE, generatedPath: GENERATED, outDir,
    }, exec) as ToolEnvelope;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.code, 'OK');
    assert.ok(result.metrics && typeof result.metrics.matchRate === 'number');
    assert.ok(result.files);
    for (const key of ['manifestPath', 'capturePath', 'rulesPath', 'attributionTemplatePath', 'excelPath']) {
      const file = result.files[key];
      assert.ok(typeof file === 'string' && existsSync(file), `files.${key} 落盘`);
    }
    assert.match(result.notice ?? '', /unclassified/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('rc CLI delegates to compareRound and keeps manifest shape, output names and ledger append', () => {
  const script = join(REPO_ROOT, 'scripts', 'dvp-round-comparison.mjs');
  withTempDir('dvp-compare-rc-', (outDir) => {
    const args = [
      script, '--baseline', BASELINE, '--generated', GENERATED,
      '--round-id', 'R9', '--run-id', 'run9', '--out', outDir, '--target', '0',
    ];
    for (let i = 0; i < 2; i++) {
      const spawned = spawnSync(process.execPath, args, { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000, windowsHide: true });
      assert.equal(spawned.status, 0, spawned.stderr || spawned.stdout);
    }
    const manifestPath = join(outDir, 'round-R9-diff.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    assert.equal(manifest.kind, 'dvp-round-diff');
    assert.equal(manifest.schemaVersion, 1);
    assert.deepEqual(Object.keys(manifest).sort(), [
      'attribution', 'baseline', 'generated', 'kind', 'pages', 'roundId', 'rulesRef', 'rulesSha256', 'runId', 'schemaVersion',
    ].sort());
    const pages = manifest.pages as Array<Record<string, unknown>>;
    assert.equal(pages.length, 4);
    for (const page of pages) {
      for (const key of ['page', 'baselineRows', 'generatedRows', 'matched', 'differing']) assert.ok(key in page);
    }
    const capture = JSON.parse(readFileSync(join(outDir, 'round-R9-capture.json'), 'utf8')) as { pages: Array<Record<string, unknown>> };
    for (const page of capture.pages) {
      assert.deepEqual(Object.keys(page).sort(), ['baselineRows', 'differing', 'generatedRows', 'matched', 'page']);
    }
    assert.ok(existsSync(join(outDir, 'round-R9-rules.ndjson')));
    assert.ok(existsSync(join(outDir, 'round-R9-attribution.template.json')));
    assert.ok(existsSync(join(outDir, 'round-R9-full-diff.xlsx')));
    const ledger = readWorkbookGrids(readFileSync(join(outDir, 'DVP-训练比对台账.xlsx')));
    assert.equal(ledger.get('轮次记录')?.length, 3, '两次运行追加为 表头+2 行');
    assert.equal(ledger.get('分页明细')?.length, 9, '两次运行 × 4 页 + 表头');
    const logLines = readFileSync(join(outDir, 'training-record.log'), 'utf8').trim().split(/\r?\n/);
    assert.equal(logLines.length, 2);
  });
});

test('compareRound metrics expose six overall indicators and field-level stats', () => {
  withTempDir('dvp-compare-metrics-', (outDir) => {
    const result = compareRound({ baselinePath: BASELINE, generatedPath: GENERATED, roundId: 'R7', runId: 'run7', outDir });
    const m = result.metrics;
    assert.equal(m.pagePlanCoverage, 1);
    assert.equal(m.ruleScaleRatio, 1);
    assert.equal(typeof m.typeDistSimilarity, 'number');
    assert.equal(m.designCoverage, 7 / 8);
    assert.ok(typeof m.ruleValidRate === 'number');
    assert.ok(typeof m.codingConsistency === 'number');
    assert.ok(typeof m.overallRatio === 'number');
    assert.ok(m.fieldLevel);
    assert.equal(m.totals.baseline, 8);
    assert.equal(m.totals.generated, 8);
    assert.equal(m.totals.matched, 7);
    assert.equal(m.pages.find((page) => page.page === 'EditChecks')?.differing, 2);
  });
});

// 保持夹具目录可被测试发现（不使用真实项目数据）。
test('fixtures directory exists under tests/fixtures/compare', () => {
  assert.ok(existsSync(PLUGIN_DIR));
  assert.ok(existsSync(BASELINE) && existsSync(GENERATED));
  const dict = buildFieldDictionary(readWorkbookGrids(readFileSync(BASELINE)));
  assert.ok(dict.byLabel.size > 0);
});

test('ambiguous 规则两侧统一排除：不进 entity 层配对，也不计 COVERAGE_EXTRA', () => {
  const rule = (over: Partial<ExtractedRule>): ExtractedRule => ({
    row: 1, id: 'X', key: 'ae.aestartat', ambiguous: false, visit: '', required: '',
    textPresent: true, entityKey: 'ae.aestartat', logicKey: null, page: 'EditChecks', ruleType: 'FieldEditChecks', ...over,
  });
  // 输入侧已判 ambiguous 的规则此前只在 exact/key 两层被排除，entity 层仍可能配对——现在三层同口径。
  const paired = pairRules([rule({ id: 'B1' })], [rule({ id: 'G1', ambiguous: true })], 'EditChecks');
  assert.equal(paired.pairs.length, 0, 'ambiguous 不得经 entity 层配对');
  assert.equal(paired.baseOnly.length, 1);
  // comparePage：ambiguous 生成侧规则与 generatedKeys 同口径，不计 extra。
  const cmp = comparePage('EditChecks', [rule({ id: 'B1' })], [rule({ id: 'G1', ambiguous: true })]);
  assert.equal(cmp.matched, 0);
  assert.equal(cmp.generatedOnly, 0, 'ambiguous 生成侧规则不计 COVERAGE_EXTRA');
  assert.equal(cmp.coverage.generated, 0);
});
