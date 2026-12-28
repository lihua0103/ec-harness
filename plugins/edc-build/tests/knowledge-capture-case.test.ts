/** 统一知识库沉淀链路：提交即写入统一库（shared、AUTO_INGEST），返回 DELIVERED 回执；
 *  岗位优先取运行绑定、不再新开学习个案、旧个案参数被拒、cordis 根上下文不触发 inject 报错。夹具全部合成。 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';
import { EdcBuildError } from '../src/errors.ts';
import {
  executeKnowledgeCaptureTool,
  setRoleReasoningValidatorForTests,
  type CaptureKnowledge,
} from '../src/kernel/knowledge-capture.ts';

interface Tool {
  name: string;
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>;
}

const exec = { signal: new AbortController().signal };
const PROJECT_ID = '11111111-1111-4111-8111-111111111112';
const BASELINE_SHA = 'a'.repeat(64);
const RUN_MANIFEST = 'run-lead-1';

function passValidator(t: TestContext): void {
  setRoleReasoningValidatorForTests(() => ({ ok: true, issues: [] }));
  t.after(() => setRoleReasoningValidatorForTests(undefined));
}

function captureArgs(directory: string, diffManifestPath: string): Record<string, unknown> {
  return {
    projectId: PROJECT_ID,
    directory,
    diffManifestPath,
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

function writeManifest(t: TestContext, runId: string): { dir: string; relPath: string } {
  const dir = mkdtempSync(join(process.cwd(), '.edc-capture-case-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // P-26：itemsRef/itemsSha256 必填——夹具带真实逐条差异文件（行数=differingTotal，sha 一致）。
  const itemsBytes = Buffer.from(`${JSON.stringify({
    id: 'forms:VS:name', section: 'forms', key: 'VS', dimension: 'name',
    baseline: 'Vital Signs', generated: 'Vital Signs v2',
  })}\n`);
  writeFileSync(join(dir, 'round-R1-items.ndjson'), itemsBytes);
  const manifest = {
    schemaVersion: 1,
    kind: 'edc-build-round-diff',
    roundId: 'R1',
    runId,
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
  };
  const relPath = 'round-R1-diff.json';
  writeFileSync(join(dir, relPath), JSON.stringify(manifest));
  return { dir, relPath };
}

interface CaptureRecord {
  context: Record<string, unknown>;
  input: Record<string, unknown>;
  runId: unknown;
}

function captureKnowledge(captured: CaptureRecord[]): CaptureKnowledge {
  return {
    templateBySha: (input) => ({
      template: input.pluginId === 'edc-build' && input.sha256 === BASELINE_SHA
        ? { version: 1, sha256: BASELINE_SHA, sourceProject: 'SYNTH' }
        : null,
    }),
    unifiedCaptureSafeAbstract: (context, input, _proposedBy, expectedSourceRunId) => {
      captured.push({ context: context as Record<string, unknown>, input: input as unknown as Record<string, unknown>, runId: expectedSourceRunId });
      return { status: 'DELIVERED', knowledgeId: 'k-1', revision: 1, contentDigest: 'd'.repeat(64), duplicate: false };
    },
  };
}

test('成功沉淀返回 DELIVERED 回执，context 带插件/项目/读取器岗位，入参 roleId 不覆盖读取器', async (t) => {
  passValidator(t);
  const ws = writeManifest(t, RUN_MANIFEST);
  const captured: CaptureRecord[] = [];
  const runtime = { runId: 'run-c1', roleId: 'clinical.dbd', roleVersion: '1.0.0' };
  const result = await executeKnowledgeCaptureTool(
    { ...captureArgs(ws.dir, ws.relPath), roleId: 'clinical.stats' },
    captureKnowledge(captured),
    runtime,
  );
  assert.equal(result.ok, true);
  assert.equal(result.status, 'DELIVERED');
  assert.equal(result.knowledgeId, 'k-1');
  assert.equal(result.revision, 1);
  assert.equal(result.contentDigest, 'd'.repeat(64));
  assert.equal(result.duplicate, false);
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0]!.context, {
    pluginId: 'edc-build',
    projectId: PROJECT_ID,
    roleId: 'clinical.dbd',
    roleVersion: '1.0.0',
  });
  assert.equal(captured[0]!.runId, RUN_MANIFEST);
  assert.equal('sourceCaseId' in captured[0]!.input, false);
  assert.equal(captured[0]!.input.title, '合成字段文案只落 PreText 的通用判据');
  assert.deepEqual(captured[0]!.input.topics, ['database-design']);
});

test('不再新开学习个案：无 learningCaseOpen 也可成功沉淀', async (t) => {
  passValidator(t);
  const ws = writeManifest(t, RUN_MANIFEST);
  const captured: CaptureRecord[] = [];
  const result = await executeKnowledgeCaptureTool(
    captureArgs(ws.dir, ws.relPath),
    captureKnowledge(captured),
    { runId: 'run-c1' },
  );
  assert.equal(result.ok, true);
  assert.equal(result.status, 'DELIVERED');
  assert.equal(result.knowledgeId, 'k-1');
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.runId, RUN_MANIFEST);
  assert.deepEqual(captured[0]!.context, { pluginId: 'edc-build', projectId: PROJECT_ID });
});

test('旧个案参数 sourceCaseId 已从契约移除，提交即整条拒绝', async (t) => {
  passValidator(t);
  const ws = writeManifest(t, RUN_MANIFEST);
  const captured: CaptureRecord[] = [];
  await assert.rejects(
    executeKnowledgeCaptureTool(
      { ...captureArgs(ws.dir, ws.relPath), sourceCaseId: 'case-1' },
      captureKnowledge(captured),
      { runId: 'run-c1' },
    ),
    (error: unknown) => error instanceof EdcBuildError && error.code === 'KNOWLEDGE_SAFE_SHAPE_INVALID',
  );
  assert.equal(captured.length, 0);
});

const ROOT_ALLOWED = new Set(['clinicalKnowledge', 'get', 'tools', 'skills', 'userQuestions', 'effect']);

test('cordis 根上下文下 capture 工具取读取器岗位并调用 unifiedCaptureSafeAbstract，不抛 inject 错', async (t) => {
  passValidator(t);
  const ws = writeManifest(t, RUN_MANIFEST);
  const tools = new Map<string, Tool>();
  const captured: CaptureRecord[] = [];
  const worker = {
    runId: 'run-c1',
    roleId: 'clinical.dbd',
    roleVersion: '1.0.0',
  };
  const knowledge = {
    registerAgentManifest: () => () => {},
    registerValidator: () => () => {},
    importSeeds: () => ({ accepted: 0 }),
    templateBySha: (input: { pluginId: string; sha256: string }) => ({
      template: input.pluginId === 'edc-build' && input.sha256 === BASELINE_SHA
        ? { version: 1, sha256: BASELINE_SHA, sourceProject: 'SYNTH' }
        : null,
    }),
    unifiedCaptureSafeAbstract: (context: unknown, input: unknown, _proposedBy: unknown, runId: unknown) => {
      captured.push({ context: context as Record<string, unknown>, input: input as unknown as Record<string, unknown>, runId });
      return { status: 'DELIVERED', knowledgeId: 'k-cordis', revision: 2, contentDigest: 'e'.repeat(64), duplicate: false };
    },
  };
  const target = {
    clinicalKnowledge: knowledge,
    get: (name: string) => (name === 'clinicalWorkerKnowledge' ? worker : undefined),
    effect: () => {},
    skills: { register: () => {} },
    userQuestions: {},
    tools: { register: (tool: Tool) => { tools.set(tool.name, tool); } },
  };
  const ctx = new Proxy(target, {
    get(object, property, receiver) {
      if (typeof property === 'string' && ROOT_ALLOWED.has(property)) return Reflect.get(object, property, receiver);
      throw new Error(`cannot get property "${String(property)}" without inject`);
    },
  });
  apply(ctx as unknown as Context);
  const tool = tools.get('edc_build_knowledge_capture');
  assert.ok(tool, 'edc_build_knowledge_capture 已注册');
  const result = await tool.execute(captureArgs(ws.dir, ws.relPath), exec);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'DELIVERED');
  assert.equal(result.knowledgeId, 'k-cordis');
  assert.equal(result.revision, 2);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.context.pluginId, 'edc-build');
  assert.equal(captured[0]!.context.projectId, PROJECT_ID);
  assert.equal(captured[0]!.context.roleId, 'clinical.dbd');
  assert.equal(captured[0]!.context.roleVersion, '1.0.0');
  assert.equal(captured[0]!.runId, RUN_MANIFEST);
  assert.equal('sourceCaseId' in captured[0]!.input, false);
});

// ---------- runId 缺省 ----------

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function makeSpreadsheetMl(sheets: Array<{ name: string; rows: string[][] }>): Buffer {
  const cell = (value: string): string => (value === ''
    ? '<Cell/>'
    : `<Cell><Data ss:Type="String">${escapeXml(value)}</Data></Cell>`);
  const worksheets = sheets
    .map((sheet) => `<Worksheet ss:Name="${escapeXml(sheet.name)}"><Table>${sheet.rows
      .map((row) => `<Row>${row.map(cell).join('')}</Row>`)
      .join('')}</Table></Worksheet>`)
    .join('');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">${worksheets}</Workbook>`;
  return Buffer.from(xml, 'utf8');
}

function designSheets(formName = 'Vital Signs'): Array<{ name: string; rows: string[][] }> {
  return [
    { name: 'Folders', rows: [['OID', 'Ordinal', 'FolderName'], ['SUBJ', '1', 'Subject'], ['SCR', '2', 'Screening'], ['C1D1', '3', 'Cycle 1 Day 1']] },
    { name: 'Forms', rows: [['OID', 'Ordinal', 'DraftFormName', 'DraftFormActive', 'LogDirection'], ['VS', '1', formName, 'TRUE', ''], ['LB10', '2', 'Lab 10', 'FALSE', 'Landscape']] },
    {
      name: 'Fields',
      rows: [
        ['FormOID', 'FieldOID', 'Ordinal', 'DraftFieldName', 'DraftFieldActive', 'VariableOID', 'DataFormat', 'DataDictionaryName', 'UnitDictionaryName', 'FixedUnit', 'ControlType', 'PreText', 'SASLabel', 'IsRequired'],
        ['VS', 'VSORRES', '1', 'Result', 'TRUE', 'VSORRES', '$4', 'VS', '', 'mg', 'Text', 'Result', 'Result Label', 'TRUE'],
        ['LB10', 'LBORRES', '2', 'Lab Result', 'FALSE', 'LBORRES', '$10', '', '', '', 'Text', 'Lab Result', 'Lab Label', 'FALSE'],
      ],
    },
    { name: 'DataDictionaries', rows: [['DataDictionaryName', 'OID'], ['VS', 'VS']] },
    { name: 'DataDictionaryEntries', rows: [['DataDictionaryName', 'CodedData', 'Ordinal', 'UserDataString', 'Specify'], ['VS', '1', '1', 'Yes', 'FALSE'], ['VS', '2', '2', 'No', 'FALSE']] },
    { name: 'Matrix1#ALLCRF', rows: [['Matrix: ALL_CRF', 'SUBJ', 'SCR', 'C1D1'], ['VS', 'X', '', 'X'], ['LB10', '', 'X', '']] },
  ];
}

function setupPlugin(worker?: Record<string, unknown>): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const knowledge = {
    registerAgentManifest: () => () => {},
    registerValidator: () => () => {},
    importSeeds: () => ({ accepted: 0 }),
    templateBySha: () => ({ template: null }),
  };
  const ctx = {
    tools: { register: (tool: Tool) => tools.set(tool.name, tool) },
    effect: () => {},
    clinicalKnowledge: knowledge,
    ...(worker !== undefined ? { get: (name: string) => (name === 'clinicalWorkerKnowledge' ? worker : undefined) } : {}),
  };
  apply(ctx as unknown as Parameters<typeof apply>[0]);
  return tools;
}

function writeAttributionFixture(t: TestContext, runId: string): string {
  const dir = mkdtempSync(join(process.cwd(), '.edc-case-attr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const item = { id: 'forms:VS:name', section: 'forms', key: 'VS', dimension: 'name' };
  writeFileSync(join(dir, 'round-R1-diff.json'), JSON.stringify({
    schemaVersion: 1,
    kind: 'edc-build-round-diff',
    roundId: 'R1',
    runId,
    baseline: { sha256: BASELINE_SHA, format: 'spreadsheetml' },
    generated: { sha256: 'b'.repeat(64), format: 'spreadsheetml' },
    sections: {
      folders: { baselineCount: 1, generatedCount: 1, matched: 1, differing: 0 },
      forms: { baselineCount: 1, generatedCount: 1, matched: 0, differing: 1 },
      fields: { baselineCount: 0, generatedCount: 0, matched: 0, differing: 0 },
      dictionaries: { baselineCount: 0, generatedCount: 0, matched: 0, differing: 0 },
      matrices: { baselineCount: 0, generatedCount: 0, matched: 0, differing: 0 },
    },
    differingTotal: 1,
    attribution: { t1: 0, t2: 0, t3: 1, templateDrift: 0, pluginDefect: 0, unclassified: 0 },
  }));
  writeFileSync(join(dir, 'round-R1-attribution.template.json'), JSON.stringify({
    roundId: 'R1', runId, differingTotal: 1, items: [{ ...item, class: 'unclassified', reason: '' }],
  }));
  writeFileSync(join(dir, 'round-R1-items.ndjson'), `${JSON.stringify({ ...item, baseline: 'Vital Signs', generated: 'Vital Signs v2' })}\n`);
  return dir;
}

test('edc_build_als_diff 不给 runId 时取读取器真实 runId；两者都没有时报原错', async (t) => {
  const outDir = mkdtempSync(join(process.cwd(), '.edc-case-diff-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const baseline = makeSpreadsheetMl(designSheets()).toString('base64');
  const generated = makeSpreadsheetMl(designSheets('Vital Signs v2')).toString('base64');
  const tools = setupPlugin({ runId: 'run-reader-1', roleId: 'clinical.dbd' });
  const tool = tools.get('edc_build_als_diff');
  assert.ok(tool);
  const result = await tool.execute({ roundId: 'R1', baseline, generated, outDir }, exec);
  assert.equal(result.ok, true, JSON.stringify(result));
  const files = result.files as Record<string, string>;
  const manifest = JSON.parse(readFileSync(files.manifestPath, 'utf8')) as { runId: string };
  assert.equal(manifest.runId, 'run-reader-1');
  const explicit = await tool.execute({ roundId: 'R2', runId: 'run-explicit', baseline, generated, outDir: join(outDir, 'explicit') }, exec);
  assert.equal(explicit.ok, true, JSON.stringify(explicit));
  const explicitFiles = explicit.files as Record<string, string>;
  const explicitManifest = JSON.parse(readFileSync(explicitFiles.manifestPath, 'utf8')) as { runId: string };
  assert.equal(explicitManifest.runId, 'run-explicit');
  const noReader = setupPlugin().get('edc_build_als_diff');
  assert.ok(noReader);
  const rejected = await noReader.execute({ roundId: 'R1', baseline, generated, outDir }, exec);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'ALS_DIFF_INPUT_INVALID');
  assert.match(String(rejected.detail), /runId 必填且必须是非空字符串/);
});

test('edc_build_attribute_round 不给 runId 时取读取器真实 runId；两者都没有时报原错', async (t) => {
  const dir = writeAttributionFixture(t, 'run-attr-reader');
  const tools = setupPlugin({ runId: 'run-attr-reader', roleId: 'clinical.dbd' });
  const tool = tools.get('edc_build_attribute_round');
  assert.ok(tool);
  const result = await tool.execute({
    roundId: 'R1',
    directory: dir,
    attribution: [{ id: 'forms:VS:name', class: 't3', reason: '项目特定内容由本项目方案与人工 ALS 约定决定' }],
  }, exec);
  assert.equal(result.ok, true, JSON.stringify(result));
  const files = result.files as { attributionPath: string };
  assert.ok(existsSync(files.attributionPath));
  const written = JSON.parse(readFileSync(files.attributionPath, 'utf8')) as { runId: string };
  assert.equal(written.runId, 'run-attr-reader');
  const noReader = setupPlugin().get('edc_build_attribute_round');
  assert.ok(noReader);
  const rejected = await noReader.execute({
    roundId: 'R1',
    directory: dir,
    attribution: [{ id: 'forms:VS:name', class: 't3', reason: '项目特定内容由本项目方案与人工 ALS 约定决定' }],
  }, exec);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'DIFF_ATTRIBUTION_INPUT_INVALID');
  assert.match(String(rejected.detail), /runId 必填且必须是非空字符串/);
});

test('capture 工具 directory 越出工作目录被拒：INPUT_PATH_OUTSIDE_WORKSPACE', async (t) => {
  passValidator(t);
  await assert.rejects(
    executeKnowledgeCaptureTool({ directory: '..' }, captureKnowledge([])),
    (error: unknown) => error instanceof EdcBuildError && error.code === 'INPUT_PATH_OUTSIDE_WORKSPACE',
  );
});
