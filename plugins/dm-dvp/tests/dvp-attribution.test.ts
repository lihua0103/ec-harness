/** 逐条归因工具 dm_dvp_attribute_round 验收：模板补值（side/pairId/text）、全量归因不变量、
 *  重复/漏项/未知/拆对/理由过短拒绝、T2 子差异集与 t2=0 不生成子集。
 *  夹具全部为合成工作簿，不读真实项目数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';
import { compareRound, writeMinimalXlsx } from '../src/compare/index.ts';

interface Tool { execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }
const exec = { signal: new AbortController().signal };

const HEADERS = ['Unique ID', 'Form Name', 'Query Targeted Field', 'Query Type', 'Visit(s) Applied To', 'Logic', 'Discrepancy Text'];
const LONG_TEXT = '基线独有规则的超长说明文本'.repeat(40);

function buildWorkbooks(): { baseline: Buffer; generated: Buffer } {
  const baseline = writeMinimalXlsx([{
    name: 'Edit Checks',
    rows: [
      HEADERS,
      ['EC-1', 'AE', 'AE.FIELD_A', 'Date', 'V1', 'A > B', 'paired baseline text'],
      ['EC-2', 'AE', 'AE.FIELD_B', 'Custom', 'V1', 'X = 1', LONG_TEXT],
      ['EC-3', 'VS', 'VS.FIELD_C', 'Date', 'V1', 'Y > 0', 'matched row'],
    ],
  }, { name: 'Manual Review', rows: [['Unique ID', 'Form Name', 'Query Targeted Field'], ['MR-1', 'AE', 'AE.FIELD_A']] }]);
  const generated = writeMinimalXlsx([{
    name: 'Edit Checks',
    rows: [
      HEADERS,
      ['EC-9', 'VS', 'VS.FIELD_D', 'Date', 'V1', 'Z = 9', 'generated only text'],
      ['EC-1', 'AE', 'AE.FIELD_A', 'Date', 'V1', 'A > C', 'paired generated text'],
      ['EC-3', 'VS', 'VS.FIELD_C', 'Date', 'V1', 'Y > 0', 'matched row'],
    ],
  }, { name: 'Manual Review', rows: [['Unique ID', 'Form Name', 'Query Targeted Field'], ['MR-1', 'AE', 'AE.FIELD_A']] }]);
  return { baseline, generated };
}

interface AttributionItem {
  id: string; pairId: string; page: string; row: number; keyHash: string; dimension: string;
  side: string; class: string; reason: string; text: string | null;
}

interface Workspace {
  dir: string;
  roundId: string;
  runId: string;
  template: { roundId: string; runId: string; differingTotal: number; items: AttributionItem[] };
  cleanup: () => void;
}

function compareWorkspace(): Workspace {
  const dir = mkdtempSync(join(process.cwd(), '.dvp-attr-'));
  const { baseline, generated } = buildWorkbooks();
  const baselinePath = join(dir, 'baseline.xlsx');
  const generatedPath = join(dir, 'generated.xlsx');
  writeFileSync(baselinePath, baseline);
  writeFileSync(generatedPath, generated);
  const roundId = 'R1';
  const runId = 'run-attr-1';
  const outDir = join(dir, 'out');
  compareRound({ baselinePath, generatedPath, roundId, runId, outDir });
  const template = JSON.parse(readFileSync(join(outDir, `round-${roundId}-attribution.template.json`), 'utf8')) as Workspace['template'];
  return { dir: outDir, roundId, runId, template, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function attributeTool(): Tool {
  const tools = new Map<string, Tool>();
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
    },
    effect: () => {}, inject: () => {}, skills: { register: () => {} },
    tools: { register: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); } },
  };
  apply(ctx as unknown as Context);
  const tool = tools.get('dm_dvp_attribute_round');
  assert.ok(tool, 'dm_dvp_attribute_round 已注册');
  return tool;
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const pairedItems = (template: Workspace['template']): [AttributionItem, AttributionItem] => {
  const counts = new Map<string, number>();
  for (const item of template.items) counts.set(item.pairId, (counts.get(item.pairId) ?? 0) + 1);
  const paired = template.items.filter((item) => counts.get(item.pairId) === 2);
  assert.equal(paired.length, 2, '应有一对同 keyHash 的两侧差异共享 pairId');
  assert.deepEqual(paired.map((item) => item.side).sort(), ['baseline', 'generated']);
  return paired as [AttributionItem, AttributionItem];
};

test('归因模板每条 item 带 side、pairId、text，长文本截断 400 字，同差异两侧共享 pairId', () => {
  const ws = compareWorkspace();
  try {
    assert.equal(ws.template.differingTotal, 4);
    assert.equal(ws.template.items.length, 4);
    for (const item of ws.template.items) {
      assert.ok(item.side === 'baseline' || item.side === 'generated');
      assert.ok(item.pairId.includes(item.page) && item.pairId.includes(item.keyHash) && item.pairId.includes(String(item.row)));
      assert.equal(typeof item.text, 'string');
      assert.ok((item.text ?? '').length <= 400);
    }
    const [left, right] = pairedItems(ws.template);
    assert.equal(left.pairId, right.pairId, '同一条键同内容异差异的两侧取同一个 pairId');
    assert.notEqual(left.row, right.row, '夹具中两侧行号不同，仍按 keyHash 配对');
    assert.match(left.text ?? '', /paired baseline text/);
    assert.match(right.text ?? '', /paired generated text/);
    const longItem = ws.template.items.find((item) => item.row === 3 && item.side === 'baseline');
    assert.ok(longItem);
    assert.equal((longItem.text ?? '').length, 400, 'text 截断 400 字');
  } finally { ws.cleanup(); }
});

test('全量合法归因写出 attribution.json，totals 合计等于差异总数；t2=0 不生成子差异集', async () => {
  const ws = compareWorkspace();
  try {
    const tool = attributeTool();
    const ids = ws.template.items.map((item) => item.id);
    const result = await tool.execute({
      roundId: ws.roundId, runId: ws.runId, directory: ws.dir,
      attribution: [{ ids, class: 't3', reason: '项目特定内容直接由本项目方案与 ALS 决定' }],
    }, exec);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.code, 'OK');
    assert.equal(result.t2DifferingTotal, 0);
    const totals = result.totals as Record<string, number>;
    assert.equal(Object.values(totals).reduce((sum, value) => sum + value, 0), ws.template.differingTotal);
    assert.equal(totals.t3, 4);
    const files = result.files as Record<string, string | undefined>;
    assert.ok(files.attributionPath && existsSync(files.attributionPath));
    assert.equal(files.t2ManifestPath, undefined);
    assert.equal(files.t2RulesPath, undefined);
    assert.equal(existsSync(join(ws.dir, `round-${ws.roundId}-diff.t2.json`)), false);
    assert.match(String(result.notice), /未生成 T2 子差异集/);
    const written = JSON.parse(readFileSync(files.attributionPath as string, 'utf8')) as {
      roundId: string; runId: string; items: AttributionItem[]; totals: Record<string, number>;
    };
    assert.equal(written.roundId, ws.roundId);
    assert.equal(written.runId, ws.runId);
    assert.equal(written.items.length, 4);
    assert.deepEqual(Object.keys(written.items[0] ?? {}).sort(), [
      'class', 'dimension', 'id', 'keyHash', 'page', 'pairId', 'reason', 'row', 'side', 'text',
    ]);
  } finally { ws.cleanup(); }
});

test('漏一条、重复一条、未知 id、理由过短、同一 pair 拆两类各被拒', async () => {
  const ws = compareWorkspace();
  try {
    const tool = attributeTool();
    const ids = ws.template.items.map((item) => item.id);
    const [left, right] = pairedItems(ws.template);
    const base = { roundId: ws.roundId, runId: ws.runId, directory: ws.dir };
    const reason = '可迁移的模式知识，说明适用条件与判断依据';

    const missing = await tool.execute({ ...base, attribution: [{ ids: ids.slice(1), class: 't3', reason }] }, exec);
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'DIFF_ATTRIBUTION_ITEM_MISSING');

    const dup = await tool.execute({ ...base, attribution: [{ ids: [...ids, ids[0]], class: 't3', reason }] }, exec);
    assert.equal(dup.ok, false);
    assert.equal(dup.code, 'DIFF_ATTRIBUTION_ITEM_DUP');

    const unknown = await tool.execute({
      ...base,
      attribution: [{ ids: [...ids.slice(1), 'EditChecks:unknown:COVERAGE_MISSING:999'], class: 't3', reason }],
    }, exec);
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, 'DIFF_ATTRIBUTION_ITEM_UNKNOWN');

    const shortReason = await tool.execute({ ...base, attribution: [{ ids, class: 't3', reason: '太短' }] }, exec);
    assert.equal(shortReason.ok, false);
    assert.equal(shortReason.code, 'DIFF_ATTRIBUTION_REASON_REQUIRED');

    const rest = ids.filter((id) => id !== left.id && id !== right.id);
    const split = await tool.execute({
      ...base,
      attribution: [
        { ids: [left.id], class: 't2', reason },
        { ids: [right.id, ...rest], class: 't3', reason },
      ],
    }, exec);
    assert.equal(split.ok, false);
    assert.equal(split.code, 'DIFF_ATTRIBUTION_PAIR_SPLIT');
  } finally { ws.cleanup(); }
});

interface GroupSummary {
  index: number;
  class: string;
  matched: number;
  samples: Array<{ pairId: string; text: string }>;
}

test('groups 按选择器展开覆盖全部差异，返回各组命中数与截断样本，并产出 t2 子差异集', async () => {
  const ws = compareWorkspace();
  try {
    const tool = attributeTool();
    const reasonT2 = '跨项目通用的规则模式：校验区间与提示语随规则类型统一生成，与具体项目字段无关';
    const reasonT3 = '本项目特有的字段与文案约定，其余项目不通用';
    const result = await tool.execute({
      roundId: ws.roundId, runId: ws.runId, directory: ws.dir,
      groups: [
        { selector: { page: 'EditChecks', textIncludes: ['paired'] }, class: 't2', reason: reasonT2 },
        { selector: { page: 'EditChecks' }, class: 't3', reason: reasonT3 },
      ],
    }, exec);
    assert.equal(result.ok, true, JSON.stringify(result));
    const totals = result.totals as Record<string, number>;
    assert.equal(totals.t2, 2);
    assert.equal(totals.t3, 2);
    assert.equal(result.unclassified, 0);
    const groups = result.groups as GroupSummary[];
    assert.equal(groups.length, 2);
    assert.equal(groups[0]?.matched, 2);
    assert.equal(groups[0]?.samples.length, 2);
    assert.equal(groups[0]?.samples[0]?.pairId, groups[0]?.samples[1]?.pairId);
    assert.equal(groups[1]?.matched, 2);
    assert.equal(groups[1]?.samples.length, 2);
    for (const group of groups) {
      for (const sample of group.samples) {
        assert.equal(typeof sample.pairId, 'string');
        assert.ok(sample.text.length <= 80, '样本规则文本截断 80 字');
      }
    }
    assert.ok(groups[1]?.samples.some((sample) => sample.text.length === 80), '超长文本样本截断到 80 字');
    assert.equal(result.t2DifferingTotal, 2);
    const files = result.files as { attributionPath: string; t2ManifestPath: string; t2RulesPath: string };
    assert.ok(existsSync(files.t2ManifestPath) && existsSync(files.t2RulesPath));
    const written = JSON.parse(readFileSync(files.attributionPath, 'utf8')) as { items: AttributionItem[] };
    assert.equal(written.items.filter((item) => item.class === 't2').length, 2);
    assert.ok(written.items.every((item) => item.reason.trim().length > 0));
  } finally { ws.cleanup(); }
});

test('groups 未命中的条目记为 unclassified 并计入总数，不进入 t2 子差异集', async () => {
  const ws = compareWorkspace();
  try {
    const tool = attributeTool();
    const reasonT2 = '跨项目通用的规则模式：校验区间与提示语随规则类型统一生成，与具体项目字段无关';
    const result = await tool.execute({
      roundId: ws.roundId, runId: ws.runId, directory: ws.dir,
      groups: [{ selector: { page: 'EditChecks', textIncludes: ['paired'] }, class: 't2', reason: reasonT2 }],
    }, exec);
    assert.equal(result.ok, true, JSON.stringify(result));
    const totals = result.totals as Record<string, number>;
    assert.equal(totals.t2, 2);
    assert.equal(totals.unclassified, 2);
    assert.equal(result.unclassified, 2);
    assert.equal(Object.values(totals).reduce((sum, value) => sum + value, 0), ws.template.differingTotal);
    assert.equal(result.t2DifferingTotal, 2);
    const files = result.files as { attributionPath: string };
    const written = JSON.parse(readFileSync(files.attributionPath, 'utf8')) as { items: AttributionItem[] };
    const unclassified = written.items.filter((item) => item.class === 'unclassified');
    assert.equal(unclassified.length, 2);
    assert.ok(unclassified.every((item) => item.reason === '未归因'));
  } finally { ws.cleanup(); }
});

test('groups 空组报 ATTRIBUTION_GROUP_EMPTY（带组序号），t2 理由过短报 ATTRIBUTION_REASON_SHORT', async () => {
  const ws = compareWorkspace();
  try {
    const tool = attributeTool();
    const base = { roundId: ws.roundId, runId: ws.runId, directory: ws.dir };
    const empty = await tool.execute({
      ...base,
      groups: [
        { selector: { page: 'EditChecks', textIncludes: ['paired'] }, class: 't3', reason: '项目特定内容直接由本项目方案与 ALS 决定' },
        { selector: { page: 'NoSuchPage' }, class: 't3', reason: '项目特定内容直接由本项目方案与 ALS 决定' },
      ],
    }, exec);
    assert.equal(empty.ok, false);
    assert.equal(empty.code, 'ATTRIBUTION_GROUP_EMPTY');
    assert.match(JSON.stringify(empty), /groups\[1\]/);

    const shortReason = await tool.execute({
      ...base,
      groups: [{ selector: { page: 'EditChecks', textIncludes: ['paired'] }, class: 't2', reason: '太短' }],
    }, exec);
    assert.equal(shortReason.ok, false);
    assert.equal(shortReason.code, 'ATTRIBUTION_REASON_SHORT');
  } finally { ws.cleanup(); }
});

test('groups 用 textIncludes 全包含与 textExcludes 全不包含细分规则文本', async () => {
  const ws = compareWorkspace();
  try {
    const tool = attributeTool();
    const reasonT3 = '本项目特有的字段与文案约定，其余项目不通用';
    const reasonT1 = '统一规则由项目方案与 ALS 直接决定，不需要额外分叉';
    const result = await tool.execute({
      roundId: ws.roundId, runId: ws.runId, directory: ws.dir,
      groups: [
        { selector: { page: 'EditChecks', textIncludes: ['paired'], textExcludes: ['generated'] }, class: 't3', reason: reasonT3 },
        { selector: { page: 'EditChecks', textIncludes: ['paired', 'generated'], textExcludes: ['baseline'] }, class: 't3', reason: reasonT3 },
        { selector: { page: 'EditChecks' }, class: 't1', reason: reasonT1 },
      ],
    }, exec);
    assert.equal(result.ok, true, JSON.stringify(result));
    const totals = result.totals as Record<string, number>;
    assert.equal(totals.t3, 2);
    assert.equal(totals.t1, 2);
    const groups = result.groups as GroupSummary[];
    assert.deepEqual(groups.map((group) => group.matched), [1, 1, 2]);
  } finally { ws.cleanup(); }
});

test('groups 与旧 attribution 并存时旧归因优先，groups 只处理其余条目', async () => {
  const ws = compareWorkspace();
  try {
    const tool = attributeTool();
    const [left, right] = pairedItems(ws.template);
    const reasonT1 = '统一规则由项目方案与 ALS 直接决定，不需要额外分叉';
    const reasonT3 = '本项目特有的字段与文案约定，其余项目不通用';
    const result = await tool.execute({
      roundId: ws.roundId, runId: ws.runId, directory: ws.dir,
      attribution: [{ ids: [left.id, right.id], class: 't1', reason: reasonT1 }],
      groups: [{ selector: { side: 'generated' }, class: 't3', reason: reasonT3 }],
    }, exec);
    assert.equal(result.ok, true, JSON.stringify(result));
    const totals = result.totals as Record<string, number>;
    assert.equal(totals.t1, 2);
    assert.equal(totals.t3, 1);
    assert.equal(totals.unclassified, 1);
    const groups = result.groups as GroupSummary[];
    assert.equal(groups.length, 1);
    assert.equal(groups[0]?.matched, 1);
    const written = JSON.parse(readFileSync((result.files as { attributionPath: string }).attributionPath, 'utf8')) as { items: AttributionItem[] };
    for (const id of [left.id, right.id]) {
      const item = written.items.find((entry) => entry.id === id);
      assert.equal(item?.class, 't1', '旧 attribution 的条目优先于 groups');
    }
  } finally { ws.cleanup(); }
});

test('T2 子差异集过滤规则明细、重算分页计数，并通过 validateDiffEvidence 全部不变量', async () => {
  const ws = compareWorkspace();
  try {
    const tool = attributeTool();
    const [left, right] = pairedItems(ws.template);
    const t2Ids = [left.id, right.id];
    const rest = ws.template.items.filter((item) => !t2Ids.includes(item.id)).map((item) => item.id);
    const reasonT2 = '跨项目可复用的模式知识，说明适用条件与判断依据';
    const reasonT3 = '项目特定内容直接由本项目方案与 ALS 决定';
    const result = await tool.execute({
      roundId: ws.roundId, runId: ws.runId, directory: ws.dir,
      attribution: [
        { ids: t2Ids, class: 't2', reason: reasonT2 },
        { ids: rest, class: 't3', reason: reasonT3 },
      ],
    }, exec);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.t2DifferingTotal, 2);
    const totals = result.totals as Record<string, number>;
    assert.equal(totals.t2, 2);
    assert.equal(totals.t3, 2);
    const files = result.files as { attributionPath: string; t2ManifestPath: string; t2RulesPath: string };
    assert.ok(existsSync(files.t2ManifestPath) && existsSync(files.t2RulesPath));
    const manifest = JSON.parse(readFileSync(files.t2ManifestPath, 'utf8')) as {
      schemaVersion: number; kind: string; roundId: string; runId: string;
      baseline: unknown; generated: unknown; attribution: Record<string, number>;
      pages: Array<Record<string, unknown>>; rulesRef: string; rulesSha256: string;
    };
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.kind, 'dvp-round-diff');
    assert.equal(manifest.roundId, ws.roundId);
    assert.equal(manifest.runId, ws.runId);
    assert.deepEqual(manifest.attribution, { t1: 0, t2: 2, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 });
    assert.equal(manifest.pages.length, 4);
    assert.deepEqual(manifest.pages.map((page) => page.page).sort(), ['Dynamic', 'EditChecks', 'FieldEditChecks', 'ManualReview']);
    const differing = manifest.pages.reduce((sum, page) => sum + (page.differing as number), 0);
    assert.equal(differing, 2);
    const edit = manifest.pages.find((page) => page.page === 'EditChecks');
    assert.ok(edit);
    assert.equal((edit.baselineMissing as unknown[]).length, 1);
    assert.equal((edit.extra as unknown[]).length, 1);
    assert.equal(edit.differing, 2);
    assert.equal(edit.matched, 1);
    assert.match(manifest.rulesRef, /round-R1-rules\.t2\.ndjson$/);
    assert.equal(manifest.rulesSha256, sha256(readFileSync(files.t2RulesPath)));
    const lines = readFileSync(files.t2RulesPath, 'utf8').trim().split(/\r?\n/)
      .map((line) => JSON.parse(line) as { page: string; baselineMissing: unknown[]; extra: unknown[]; dimensions: Record<string, number> });
    assert.equal(lines.length, 4);
    const editLine = lines.find((line) => line.page === 'EditChecks');
    assert.ok(editLine);
    assert.equal(editLine.baselineMissing.length, 1);
    assert.equal(editLine.extra.length, 1);
    assert.equal(Object.values(editLine.dimensions).reduce((sum, value) => sum + value, 0), 2);
    for (const line of lines) {
      const page = manifest.pages.find((entry) => entry.page === line.page);
      assert.ok(page);
      assert.equal(line.baselineMissing.length + line.extra.length, page.differing);
    }
  } finally { ws.cleanup(); }
});
