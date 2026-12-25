/** edc_build_attribute_round 验收：全量归因写出 attribution.json、漏/重/未知/理由过短拒绝、
 *  t2=0 不生成子差异集、T2 子差异集拆出并通过沉淀工具 manifest 校验、假 ctx 注册可调用。
 *  夹具全部为合成差异集，不读真实项目数据。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';
import { apply } from '../src/index.ts';
import { EdcBuildError } from '../src/errors.ts';
import { executeAttributeRoundTool } from '../src/kernel/attribution/index.ts';
import { validateDiffManifest } from '../src/kernel/knowledge-capture.ts';

interface Tool {
  name: string;
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>;
}
const exec = { signal: new AbortController().signal };

const BASELINE_SHA = 'a'.repeat(64);
const GENERATED_SHA = 'b'.repeat(64);
const ITEMS = [
  { id: 'forms:VS:DRAFT_FORM_NAME', section: 'forms', key: 'VS', dimension: 'DraftFormName' },
  { id: 'fields:VS.VSORRES:PRETEXT', section: 'fields', key: 'VS.VSORRES', dimension: 'PreText' },
  { id: 'fields:VS.VSORRES:HELPTEXT', section: 'fields', key: 'VS.VSORRES', dimension: 'HelpText' },
  { id: 'dictionaries:VS:ENTRY', section: 'dictionaries', key: 'VS', dimension: 'Entry' },
] as const;
const SECTIONS = {
  folders: { baselineCount: 2, generatedCount: 2, matched: 2, differing: 0 },
  forms: { baselineCount: 3, generatedCount: 3, matched: 2, differing: 1 },
  fields: { baselineCount: 5, generatedCount: 5, matched: 3, differing: 2 },
  dictionaries: { baselineCount: 2, generatedCount: 2, matched: 1, differing: 1 },
  matrices: { baselineCount: 1, generatedCount: 1, matched: 1, differing: 0 },
};
const REASON_T2 = '跨项目可复用的库设计模式知识，说明适用条件与判断依据';
const REASON_T3 = '项目特定内容由本项目方案与人工 ALS 约定决定';

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface Workspace {
  dir: string;
  roundId: string;
  runId: string;
  rawLines: string[];
}

function fixture(t: TestContext): Workspace {
  const dir = mkdtempSync(join(process.cwd(), '.edc-attr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const roundId = 'R1';
  const runId = 'run-attr-1';
  const rawLines = ITEMS.map((item) => JSON.stringify({
    ...item,
    baseline: { value: `baseline-${item.key}` },
    generated: { value: `generated-${item.key}` },
  }));
  const manifest = {
    schemaVersion: 1,
    kind: 'edc-build-round-diff',
    roundId,
    runId,
    baseline: { sha256: BASELINE_SHA, format: 'spreadsheetml' },
    generated: { sha256: GENERATED_SHA, format: 'spreadsheetml' },
    sections: SECTIONS,
    differingTotal: ITEMS.length,
    attribution: { t1: 0, t2: 0, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: ITEMS.length },
  };
  const template = {
    roundId,
    runId,
    differingTotal: ITEMS.length,
    items: ITEMS.map((item) => ({ ...item, class: 'unclassified', reason: '' })),
  };
  writeFileSync(join(dir, `round-${roundId}-diff.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(dir, `round-${roundId}-items.ndjson`), `${rawLines.join('\n')}\n`);
  writeFileSync(join(dir, `round-${roundId}-attribution.template.json`), `${JSON.stringify(template, null, 2)}\n`);
  return { dir, roundId, runId, rawLines };
}

function assignments(ws: Workspace, overrides: Record<string, string> = {}): Array<Record<string, string>> {
  return ITEMS.map((item) => ({
    id: item.id,
    class: overrides[item.id] ?? 't3',
    reason: overrides[item.id] === 'unclassified' ? '' : REASON_T3,
  }));
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof EdcBuildError && error.code === code);
}

function setupPlugin(): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const knowledge = {
    registerAgentManifest: () => () => {},
    registerValidator: () => () => {},
    importSeeds: () => ({ accepted: 0 }),
  };
  const ctx = {
    tools: { register: (tool: Tool) => tools.set(tool.name, tool) },
    effect: () => {},
    clinicalKnowledge: knowledge,
  };
  apply(ctx as unknown as Parameters<typeof apply>[0]);
  return tools;
}

test('合法全量归因写出 attribution.json，totals 合计等于差异总数', async (t) => {
  const ws = fixture(t);
  const result = await executeAttributeRoundTool({
    roundId: ws.roundId,
    runId: ws.runId,
    directory: ws.dir,
    attribution: assignments(ws),
  });
  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  assert.equal(result.t2DifferingTotal, 0);
  const totals = result.totals as Record<string, number>;
  assert.equal(Object.values(totals).reduce((sum, value) => sum + value, 0), ITEMS.length);
  assert.equal(totals.t3, ITEMS.length);
  assert.equal(result.files.t2ManifestPath, undefined);
  assert.equal(result.files.t2ItemsPath, undefined);
  const written = JSON.parse(readFileSync(result.files.attributionPath, 'utf8')) as {
    roundId: string; runId: string; items: Array<Record<string, string>>; totals: Record<string, number>;
  };
  assert.equal(written.roundId, ws.roundId);
  assert.equal(written.runId, ws.runId);
  assert.deepEqual(written.totals, totals);
  assert.equal(written.items.length, ITEMS.length);
  assert.deepEqual(Object.keys(written.items[0] ?? {}).sort(), ['class', 'dimension', 'id', 'key', 'reason', 'section']);
  assert.deepEqual(written.items[0], {
    id: ITEMS[0].id, section: ITEMS[0].section, key: ITEMS[0].key,
    dimension: ITEMS[0].dimension, class: 't3', reason: REASON_T3,
  });
});

test('漏一条归因被拒：DIFF_ATTRIBUTION_ITEM_MISSING', async (t) => {
  const ws = fixture(t);
  await expectCode(executeAttributeRoundTool({
    roundId: ws.roundId, runId: ws.runId, directory: ws.dir,
    attribution: assignments(ws).slice(1),
  }), 'DIFF_ATTRIBUTION_ITEM_MISSING');
});

test('重复 id 被拒：DIFF_ATTRIBUTION_ITEM_DUP', async (t) => {
  const ws = fixture(t);
  await expectCode(executeAttributeRoundTool({
    roundId: ws.roundId, runId: ws.runId, directory: ws.dir,
    attribution: [...assignments(ws), assignments(ws)[0]],
  }), 'DIFF_ATTRIBUTION_ITEM_DUP');
});

test('未知 id 被拒：DIFF_ATTRIBUTION_ITEM_UNKNOWN', async (t) => {
  const ws = fixture(t);
  await expectCode(executeAttributeRoundTool({
    roundId: ws.roundId, runId: ws.runId, directory: ws.dir,
    attribution: [...assignments(ws).slice(1), { id: 'forms:UNKNOWN', class: 't3', reason: REASON_T3 }],
  }), 'DIFF_ATTRIBUTION_ITEM_UNKNOWN');
});

test('非 unclassified 理由去空白少于 10 字符被拒：DIFF_ATTRIBUTION_REASON_REQUIRED', async (t) => {
  const ws = fixture(t);
  const short = assignments(ws);
  short[0] = { id: ITEMS[0].id, class: 't2', reason: '  太短  ' };
  await expectCode(executeAttributeRoundTool({
    roundId: ws.roundId, runId: ws.runId, directory: ws.dir, attribution: short,
  }), 'DIFF_ATTRIBUTION_REASON_REQUIRED');
});

test('t2 为 0 时不生成子差异集并在 notice 说明；unclassified 可空理由', async (t) => {
  const ws = fixture(t);
  const result = await executeAttributeRoundTool({
    roundId: ws.roundId, runId: ws.runId, directory: ws.dir,
    attribution: assignments(ws, Object.fromEntries(ITEMS.map((item) => [item.id, 'unclassified']))),
  });
  assert.equal(result.ok, true);
  assert.equal(result.t2DifferingTotal, 0);
  assert.equal((result.totals as Record<string, number>).unclassified, ITEMS.length);
  assert.match(result.notice, /未生成 T2 子差异集/);
  assert.equal(existsSync(join(ws.dir, `round-${ws.roundId}-diff.t2.json`)), false);
  assert.equal(existsSync(join(ws.dir, `round-${ws.roundId}-items.t2.ndjson`)), false);
});

test('有 t2 时拆出子差异集 manifest：分节计数重算、字段沿用父 manifest 并通过沉淀工具校验', async (t) => {
  const ws = fixture(t);
  const t2Ids: string[] = [ITEMS[0].id, ITEMS[1].id];
  const result = await executeAttributeRoundTool({
    roundId: ws.roundId, runId: ws.runId, directory: ws.dir,
    attribution: ITEMS.map((item) => ({
      id: item.id,
      class: t2Ids.includes(item.id) ? 't2' : 't3',
      reason: t2Ids.includes(item.id) ? REASON_T2 : REASON_T3,
    })),
  });
  assert.equal(result.ok, true);
  assert.equal(result.t2DifferingTotal, 2);
  assert.deepEqual(result.totals, { t1: 0, t2: 2, t3: 2, templateDrift: 0, pluginDefect: 0, unclassified: 0 });
  const files = result.files as { attributionPath: string; t2ManifestPath: string; t2ItemsPath: string };
  assert.ok(files.attributionPath && files.t2ManifestPath && files.t2ItemsPath);
  assert.ok(existsSync(files.t2ManifestPath));
  const manifest = JSON.parse(readFileSync(files.t2ManifestPath, 'utf8')) as {
    schemaVersion: number; kind: string; roundId: string; runId: string;
    baseline: unknown; generated: unknown; sections: Record<string, Record<string, number>>;
    differingTotal: number; attribution: Record<string, number>; itemsRef: string; itemsSha256: string;
  };
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.kind, 'edc-build-round-diff');
  assert.equal(manifest.roundId, ws.roundId);
  assert.equal(manifest.runId, ws.runId);
  assert.deepEqual(manifest.baseline, { sha256: BASELINE_SHA, format: 'spreadsheetml' });
  assert.deepEqual(manifest.generated, { sha256: GENERATED_SHA, format: 'spreadsheetml' });
  assert.deepEqual(manifest.sections, {
    folders: { baselineCount: 2, generatedCount: 2, matched: 2, differing: 0 },
    forms: { baselineCount: 3, generatedCount: 3, matched: 2, differing: 1 },
    fields: { baselineCount: 5, generatedCount: 5, matched: 3, differing: 1 },
    dictionaries: { baselineCount: 2, generatedCount: 2, matched: 1, differing: 0 },
    matrices: { baselineCount: 1, generatedCount: 1, matched: 1, differing: 0 },
  });
  assert.equal(manifest.differingTotal, 2);
  assert.deepEqual(manifest.attribution, { t1: 0, t2: 2, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 });
  assert.equal(manifest.itemsRef, `round-${ws.roundId}-items.t2.ndjson`);
  assert.equal(manifest.itemsSha256, sha256(readFileSync(files.t2ItemsPath)));
  await validateDiffManifest(ws.dir, `round-${ws.roundId}-diff.t2.json`, {
    templateBySha: async ({ sha256: declared }) => ({ template: { version: 1, sha256: declared } }),
  });
});

test('items.t2.ndjson 行数等于 t2DifferingTotal 且只保留 t2 原行', async (t) => {
  const ws = fixture(t);
  const t2Ids: string[] = [ITEMS[0].id, ITEMS[3].id];
  const result = await executeAttributeRoundTool({
    roundId: ws.roundId, runId: ws.runId, directory: ws.dir,
    attribution: ITEMS.map((item) => ({
      id: item.id,
      class: t2Ids.includes(item.id) ? 't2' : 't1',
      reason: t2Ids.includes(item.id) ? REASON_T2 : REASON_T3,
    })),
  });
  assert.equal(result.ok, true);
  const files = result.files as { t2ItemsPath: string };
  const text = readFileSync(files.t2ItemsPath, 'utf8');
  const lines = text.trim().split(/\r?\n/);
  assert.equal(lines.length, result.t2DifferingTotal);
  assert.equal(lines.length, 2);
  const expected = ws.rawLines.filter((line) => t2Ids.includes((JSON.parse(line) as { id: string }).id));
  assert.deepEqual(lines, expected);
  assert.equal(text, `${expected.join('\n')}\n`);
});

test('工具经假 ctx 注册为 edc_build_attribute_round 并可调用，错误经信封返回', async (t) => {
  const ws = fixture(t);
  const tools = setupPlugin();
  const tool = tools.get('edc_build_attribute_round');
  assert.ok(tool, 'edc_build_attribute_round 已注册');
  const ok = await tool.execute({
    roundId: ws.roundId, runId: ws.runId, directory: ws.dir, attribution: assignments(ws),
  }, exec);
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 'OK');
  assert.ok(existsSync(join(ws.dir, `round-${ws.roundId}-attribution.json`)));
  const rejected = await tool.execute({
    roundId: ws.roundId, runId: ws.runId, directory: ws.dir, attribution: assignments(ws).slice(1),
  }, exec);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'DIFF_ATTRIBUTION_ITEM_MISSING');
});

test('directory 指向工作目录之外被拒：INPUT_PATH_OUTSIDE_WORKSPACE，不产生写入', async (t) => {
  const ws = fixture(t);
  await expectCode(executeAttributeRoundTool({
    roundId: ws.roundId, runId: ws.runId, directory: '..',
    attribution: assignments(ws),
  }), 'INPUT_PATH_OUTSIDE_WORKSPACE');
  assert.equal(existsSync(join(ws.dir, `round-${ws.roundId}-attribution.json`)), false);
});

test('directory 在工作目录内但不存在保持 DIRECTORY_NOT_FOUND', async (t) => {
  const ws = fixture(t);
  await expectCode(executeAttributeRoundTool({
    roundId: ws.roundId, runId: ws.runId, directory: join(ws.dir, 'absent-sub'),
    attribution: assignments(ws),
  }), 'DIRECTORY_NOT_FOUND');
});

// P-26：itemsRef/itemsSha256 两键全省略曾经绕过逐条证据校验——现在必填，缺失即 DIFF_MANIFEST_INVALID。
test('manifest 缺 itemsRef/itemsSha256 直接拒绝（P-26）', async (t) => {
  const ws = fixture(t);
  const manifest = {
    schemaVersion: 1,
    kind: 'edc-build-round-diff',
    roundId: ws.roundId,
    runId: ws.runId,
    baseline: { sha256: BASELINE_SHA, format: 'spreadsheetml' },
    generated: { sha256: GENERATED_SHA, format: 'spreadsheetml' },
    sections: SECTIONS,
    differingTotal: ITEMS.length,
    // t2 归因（全 unclassified 会在 items 校验前先被 DIFF_T2_REQUIRED 拦下）。
    attribution: { t1: 0, t2: ITEMS.length, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 },
  };
  writeFileSync(join(ws.dir, 'no-items-diff.json'), JSON.stringify(manifest));
  await assert.rejects(
    validateDiffManifest(ws.dir, 'no-items-diff.json', {
      templateBySha: async ({ sha256: declared }) => ({ template: { version: 1, sha256: declared } }),
    }),
    (error: unknown) => error instanceof EdcBuildError && error.code === 'DIFF_MANIFEST_INVALID'
      && /itemsRef 与 itemsSha256 必填/.test(error.message),
  );
});
