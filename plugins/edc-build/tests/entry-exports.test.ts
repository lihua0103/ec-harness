/** 入口导出与知识沉淀 context 合同：评分脚本所需四个函数从 src 入口导出；
 *  edc_build_knowledge_capture 的 roleId / scenario 仅在传入时进入平台安全捕获 context，既有参数校验不变。 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  apply,
  alsDiffRound,
  normalizeAlsWorkbook,
  designToSpreadsheetML,
  readAlsWorkbook,
} from '../src/index.ts';
import { setRoleReasoningValidatorForTests } from '../src/kernel/knowledge-capture.ts';

interface Tool {
  name: string;
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>;
}

const exec = { signal: new AbortController().signal };
const BASELINE_SHA = 'a'.repeat(64);

function setupPlugin(): { tools: Map<string, Tool>; captured: Array<{ context: Record<string, unknown>; input: Record<string, unknown> }> } {
  const tools = new Map<string, Tool>();
  const captured: Array<{ context: Record<string, unknown>; input: Record<string, unknown> }> = [];
  const knowledge = {
    registerAgentManifest: () => () => {},
    registerValidator: () => () => {},
    importSeeds: () => ({ accepted: 0 }),
    templateBySha: (input: { pluginId: string; sha256: string }) => ({
      template: input.pluginId === 'edc-build' && input.sha256 === BASELINE_SHA
        ? { version: 1, sha256: BASELINE_SHA, sourceProject: 'SYNTH' }
        : null,
    }),
    unifiedCaptureSafeAbstract: (context: Record<string, unknown>, input: Record<string, unknown>) => {
      captured.push({ context, input });
      return { status: 'DELIVERED', knowledgeId: 'k-1', revision: 1, contentDigest: 'd'.repeat(64), duplicate: false };
    },
  };
  const ctx = {
    tools: { register: (tool: Tool) => tools.set(tool.name, tool) },
    effect: () => {},
    clinicalKnowledge: knowledge,
  };
  apply(ctx as unknown as Parameters<typeof apply>[0]);
  return { tools, captured };
}

function captureWorkspace(t: TestContext): { dir: string; manifestPath: string } {
  const dir = mkdtempSync(join(process.cwd(), '.edc-entry-exports-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifestPath = join(dir, 'round-R1-diff.json');
  // P-26：itemsRef/itemsSha256 必填——夹具带真实逐条差异文件（行数=differingTotal，sha 一致）。
  const itemsBytes = Buffer.from(`${JSON.stringify({
    id: 'forms:VS:name', section: 'forms', key: 'VS', dimension: 'name',
    baseline: 'Vital Signs', generated: 'Vital Signs v2',
  })}\n`);
  writeFileSync(join(dir, 'round-R1-items.ndjson'), itemsBytes);
  writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: 1,
    kind: 'edc-build-round-diff',
    roundId: 'R1',
    runId: 'run-1',
    baseline: { sha256: BASELINE_SHA, format: 'spreadsheet-ml' },
    generated: { sha256: 'b'.repeat(64), format: 'spreadsheet-ml' },
    itemsRef: 'round-R1-items.ndjson',
    itemsSha256: createHash('sha256').update(itemsBytes).digest('hex'),
    sections: {
      folders: { baselineCount: 1, generatedCount: 1, matched: 1, differing: 0 },
      forms: { baselineCount: 1, generatedCount: 1, matched: 0, differing: 1 },
      fields: { baselineCount: 1, generatedCount: 1, matched: 1, differing: 0 },
      dictionaries: { baselineCount: 0, generatedCount: 0, matched: 0, differing: 0 },
      matrices: { baselineCount: 0, generatedCount: 0, matched: 0, differing: 0 },
    },
    differingTotal: 1,
    attribution: { t1: 0, t2: 1, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 },
  }));
  return { dir, manifestPath };
}

function captureArgs(dir: string): Record<string, unknown> {
  return {
    projectId: '11111111-1111-4111-8111-111111111112',
    directory: dir,
    diffManifestPath: 'round-R1-diff.json',
    schemaVersion: 1,
    idempotencyKey: '11111111-1111-4111-8111-111111111111',
    applicability: ['适用于合成表单字段的通用结构判据'],
    method: '当字段同时提供可见标签与辅助说明时，应将界面文案集中到提示列并保持标题列与帮助列空值，以便导入器只读取一处文案。',
    validationStrategy: '对合成表单字段应用规则后核对提示列与标题列的最终值',
    limitations: ['不适用于已有历史文案且要求保留迁移前原文的场景'],
    syntheticCases: [{ input: '合成字段 preText=提示', expected: '仅 preText 保留提示' }],
    version: '1.0.0',
    title: '合成字段文案只落 PreText 的通用判据',
    topics: ['database-design'],
  };
}

function usePassingValidator(t: TestContext): void {
  setRoleReasoningValidatorForTests(() => ({ ok: true, issues: [] }));
  t.after(() => setRoleReasoningValidatorForTests(undefined));
}

async function callCapture(tools: Map<string, Tool>, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = tools.get('edc_build_knowledge_capture');
  assert.ok(tool, 'edc_build_knowledge_capture is registered');
  return tool.execute(args, exec);
}

test('entry exports all four scoring functions as functions', () => {
  assert.equal(typeof alsDiffRound, 'function');
  assert.equal(typeof normalizeAlsWorkbook, 'function');
  assert.equal(typeof designToSpreadsheetML, 'function');
  assert.equal(typeof readAlsWorkbook, 'function');
});

test('knowledge capture omits roleId and scenario from context when not provided', async (t) => {
  usePassingValidator(t);
  const { tools, captured } = setupPlugin();
  const ws = captureWorkspace(t);
  const result = await callCapture(tools, captureArgs(ws.dir));
  assert.equal(result.ok, true);
  assert.equal(captured.length, 1);
  const context = captured[0]!.context;
  assert.equal('roleId' in context, false);
  assert.equal('scenario' in context, false);
  assert.deepEqual(context, { pluginId: 'edc-build', projectId: '11111111-1111-4111-8111-111111111112' });
});

test('knowledge capture passes roleId and scenario into context when provided', async (t) => {
  usePassingValidator(t);
  const { tools, captured } = setupPlugin();
  const ws = captureWorkspace(t);
  const result = await callCapture(tools, { ...captureArgs(ws.dir), roleId: 'role-edc-engineer', scenario: 'draft-compile' });
  assert.equal(result.ok, true);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.context.roleId, 'role-edc-engineer');
  assert.equal(captured[0]!.context.scenario, 'draft-compile');
});

test('existing knowledge capture parameter validation still rejects unknown keys and missing title', async (t) => {
  usePassingValidator(t);
  const { tools, captured } = setupPlugin();
  const ws = captureWorkspace(t);
  const unknownKey = await callCapture(tools, { ...captureArgs(ws.dir), unexpectedParam: 'x' });
  assert.equal(unknownKey.ok, false);
  assert.equal(unknownKey.code, 'KNOWLEDGE_SAFE_SHAPE_INVALID');
  const missingTitle = captureArgs(ws.dir);
  delete missingTitle.title;
  await assert.rejects(() => callCapture(tools, missingTitle), /missing required property "title"/);
  assert.equal(captured.length, 0);
});
