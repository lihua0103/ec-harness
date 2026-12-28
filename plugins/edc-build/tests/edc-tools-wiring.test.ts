/** 新接线工具合同：edc_build_als_diff / from_design / als_normalize / knowledge_capture 与独立复核工具面守卫。
 *  用假 ctx.tools.register 收集工具定义并直调 execute；全部合成夹具，不触真实业务数据。 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { apply } from '../src/index.ts';
import { parseSpreadsheetML } from '../src/edc/rave/xls.ts';
import { readAlsWorkbook } from '../src/model/als-workbook.ts';
import {
  setRoleReasoningValidatorForTests,
  type RoleReasoningIssueLike,
  type RoleReasoningValidator,
} from '../src/kernel/knowledge-capture.ts';

interface Tool {
  name: string;
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>;
}

const exec = { signal: new AbortController().signal };

function setupPlugin(knowledgeOverrides: Record<string, unknown> = {}): { tools: Map<string, Tool>; captured: unknown[] } {
  const tools = new Map<string, Tool>();
  const captured: unknown[] = [];
  const knowledge = {
    registerAgentManifest: () => () => {},
    registerValidator: () => () => {},
    importSeeds: () => ({ accepted: 0 }),
    templateBySha: (input: { pluginId: string; sha256: string }) => ({
      template: input.pluginId === 'edc-build' && input.sha256 === BASELINE_SHA
        ? { version: 1, sha256: BASELINE_SHA, sourceProject: 'SYNTH' }
        : null,
    }),
    unifiedCaptureSafeAbstract: (context: unknown, input: unknown, proposedBy: unknown, runId: unknown) => {
      captured.push({ context, input, proposedBy, runId });
      return { status: 'DELIVERED', knowledgeId: 'k-1', revision: 1, contentDigest: 'd'.repeat(64), duplicate: false };
    },
    ...knowledgeOverrides,
  };
  const ctx = {
    tools: { register: (tool: Tool) => tools.set(tool.name, tool) },
    effect: () => {},
    clinicalKnowledge: knowledge,
  };
  apply(ctx as unknown as Parameters<typeof apply>[0]);
  return { tools, captured };
}

function callTool(tools: Map<string, Tool>, name: string, args: unknown): Promise<Record<string, unknown>> {
  const tool = tools.get(name);
  assert.ok(tool, `${name} is registered`);
  return tool.execute(args, exec);
}

function workspace(t: TestContext): string {
  const dir = mkdtempSync(join(process.cwd(), '.edc-tools-wiring-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------- SpreadsheetML / 设计夹具 ----------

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

function designInput(): Record<string, unknown> {
  return {
    project: 'DEMO',
    edcFamily: 'rave',
    draftVersion: '0.1',
    date: '2026-12-19',
    folders: [
      { oid: 'SUBJ', name: 'Subject', ordinal: 1, eventType: null },
      { oid: 'SCR', name: 'Screening', ordinal: 2, eventType: null },
    ],
    forms: [
      { oid: 'VS', name: 'Vital Signs', folderOids: ['SUBJ'], active: true, isLog: false, ordinal: 1 },
      { oid: 'LB10', name: 'Lab 10', folderOids: ['SCR'], active: true, isLog: false, ordinal: 2 },
    ],
    fields: [
      {
        formOid: 'VS', oid: 'VSORRES', ordinal: 1, label: 'Result', dataFormat: '$4', controlType: 'Text',
        required: true, active: true, dictionary: null, unitDictionary: null, variable: 'VSORRES', sasLabel: 'Result Label',
      },
      {
        formOid: 'LB10', oid: 'LBORRES', ordinal: 1, label: 'Lab Result', dataFormat: '$10', controlType: 'Text',
        required: true, active: true, dictionary: null, unitDictionary: null, variable: 'LBORRES', sasLabel: 'Lab Result Label',
      },
    ],
    dictionaries: [],
  };
}

// ---------- 工具注册与 ALS 对照 ----------

test('edc-build registers the five new tools alongside the original three', () => {
  const { tools } = setupPlugin();
  assert.deepEqual([...tools.keys()], [
    'edc_build_als_evidence_verify',
    'edc_build_compile', 'edc_build_reconcile', 'edc_build_benchmark',
    'edc_build_als_diff', 'edc_build_from_design', 'edc_build_als_normalize',
    'edc_build_attribute_round', 'edc_build_als_dictionary_rebind', 'edc_build_knowledge_capture',
  ]);
});

test('edc_build_als_diff accepts workspace file paths and writes manifest and Excel', async (t) => {
  const { tools } = setupPlugin();
  const ws = workspace(t);
  const baselinePath = join(ws, 'baseline.xml');
  const generatedPath = join(ws, 'generated.xml');
  writeFileSync(baselinePath, makeSpreadsheetMl(designSheets()));
  writeFileSync(generatedPath, makeSpreadsheetMl(designSheets('Vital Signs v2')));
  const outDir = join(ws, 'out-path');
  const result = await callTool(tools, 'edc_build_als_diff', {
    roundId: 'R1', runId: 'run-1', baseline: relative(process.cwd(), baselinePath),
    generated: relative(process.cwd(), generatedPath), outDir,
  });
  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  const files = result.files as Record<string, string>;
  assert.ok(existsSync(files.manifestPath));
  assert.ok(existsSync(files.excelPath));
  const manifest = JSON.parse(readFileSync(files.manifestPath, 'utf8')) as Record<string, unknown>;
  assert.equal(manifest.kind, 'edc-build-round-diff');
  assert.ok((manifest.differingTotal as number) >= 1);
  assert.ok(typeof result.metrics === 'object' && result.metrics !== null);
  assert.match(String(result.notice), /对照完成/);
});

test('edc_build_als_diff accepts base64 inputs and writes manifest and Excel', async (t) => {
  const { tools } = setupPlugin();
  const ws = workspace(t);
  const outDir = join(ws, 'out-base64');
  const result = await callTool(tools, 'edc_build_als_diff', {
    roundId: 'R2', runId: 'run-2',
    baseline: makeSpreadsheetMl(designSheets()).toString('base64'),
    generated: makeSpreadsheetMl(designSheets('Vital Signs v2')).toString('base64'),
    outDir,
  });
  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  const files = result.files as Record<string, string>;
  assert.ok(existsSync(files.manifestPath));
  assert.ok(existsSync(files.excelPath));
  assert.ok(existsSync(files.itemsPath));
  assert.ok(existsSync(files.attributionTemplatePath));
});

test('edc_build_als_diff rejects workspace-escaping and missing input paths', async () => {
  const { tools } = setupPlugin();
  const valid = makeSpreadsheetMl(designSheets()).toString('base64');
  const outDir = join(process.cwd(), '.edc-tools-wiring-never-created');
  const outside = await callTool(tools, 'edc_build_als_diff', {
    roundId: 'R1', runId: 'run-1', baseline: '../outside.xml', generated: valid, outDir,
  });
  assert.equal(outside.ok, false);
  assert.equal(outside.code, 'INPUT_PATH_OUTSIDE_WORKSPACE');
  const missing = await callTool(tools, 'edc_build_als_diff', {
    roundId: 'R1', runId: 'run-1', baseline: 'tests/fixtures/absent-edc-tools.xml', generated: valid, outDir,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'INPUT_FILE_NOT_FOUND');
});

// ---------- 设计编译 / 规范化 ----------

test('edc_build_from_design returns a SpreadsheetML draft parseable by parseSpreadsheetML', async () => {
  const { tools } = setupPlugin();
  const result = await callTool(tools, 'edc_build_from_design', { design: designInput() });
  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  assert.equal(result.draftName, 'DEV_DEMO_V0.1_19Dec2026');
  assert.equal(result.filePath, undefined);
  const bytes = Buffer.from(String(result.alsBase64), 'base64');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), result.sha256);
  const grid = parseSpreadsheetML(bytes);
  assert.equal(grid.Forms.length - 1, 2);
  assert.equal(grid.Fields.length - 1, 2);
  assert.ok(grid.Forms.some((row) => row.includes('LB10')));
});

test('edc_build_from_design writes the draft under outDir/edc-build when outDir is given', async (t) => {
  const { tools } = setupPlugin();
  const ws = workspace(t);
  const result = await callTool(tools, 'edc_build_from_design', { design: designInput(), outDir: ws });
  assert.equal(result.ok, true);
  const expectedPath = join(resolve(ws), 'edc-build', `${String(result.draftName)}.xml`);
  assert.equal(result.filePath, expectedPath);
  assert.ok(existsSync(expectedPath));
  assert.deepEqual(readFileSync(expectedPath), Buffer.from(String(result.alsBase64), 'base64'));
});

test('edc_build_als_normalize round-trips a SpreadsheetML fixture with the same form/field counts', async () => {
  const { tools } = setupPlugin();
  const source = makeSpreadsheetMl(designSheets());
  const sourceDesign = await readAlsWorkbook(source);
  const result = await callTool(tools, 'edc_build_als_normalize', { workbook: source.toString('base64') });
  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  const bytes = Buffer.from(String(result.alsBase64), 'base64');
  const grid = parseSpreadsheetML(bytes);
  assert.equal(grid.Forms.length, parseSpreadsheetML(source).Forms.length);
  assert.equal(grid.Fields.length, parseSpreadsheetML(source).Fields.length);
  const normalized = await readAlsWorkbook(bytes);
  assert.equal(normalized.forms.length, sourceDesign.forms.length);
  assert.equal(normalized.fields.length, sourceDesign.fields.length);
});

test('output outDir outside workspace is rejected and creates no directory', async (t) => {
  const { tools } = setupPlugin();
  const outsideDir = resolve(process.cwd(), '..', `.edc-tools-wiring-outside-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
  assert.equal(existsSync(outsideDir), false);
  const als = makeSpreadsheetMl(designSheets()).toString('base64');
  const attempts: Array<[string, Record<string, unknown>]> = [
    ['edc_build_als_diff', { roundId: 'R1', runId: 'run-1', baseline: als, generated: als, outDir: outsideDir }],
    ['edc_build_from_design', { design: designInput(), outDir: outsideDir }],
    ['edc_build_als_normalize', { workbook: als, outDir: outsideDir }],
  ];
  for (const [name, args] of attempts) {
    const result = await callTool(tools, name, args);
    assert.equal(result.ok, false, name);
    assert.equal(result.code, 'OUTPUT_OUTSIDE_WORKSPACE', name);
    assert.equal(existsSync(outsideDir), false, `${name} 不应创建越界目录`);
  }
});

test('workspace output directory named ..out is accepted by all three tools', async (t) => {
  const { tools } = setupPlugin();
  const dotOutDir = resolve(process.cwd(), '..out');
  t.after(() => rmSync(dotOutDir, { recursive: true, force: true }));
  const als = makeSpreadsheetMl(designSheets()).toString('base64');
  const diff = await callTool(tools, 'edc_build_als_diff', {
    roundId: 'R1', runId: 'run-1', baseline: als, generated: als, outDir: dotOutDir,
  });
  assert.equal(diff.ok, true);
  assert.ok(existsSync(join(dotOutDir, 'round-R1-diff.json')));
  const design = await callTool(tools, 'edc_build_from_design', { design: designInput(), outDir: dotOutDir });
  assert.equal(design.ok, true);
  assert.ok(existsSync(join(dotOutDir, 'edc-build', `${String(design.draftName)}.xml`)));
  const normalize = await callTool(tools, 'edc_build_als_normalize', { workbook: als, outDir: dotOutDir });
  assert.equal(normalize.ok, true);
  assert.ok(existsSync(join(dotOutDir, 'edc-build', `${String(normalize.draftName)}.xml`)));
});

// ---------- 知识沉淀 ----------

const BASELINE_SHA = 'a'.repeat(64);
const GENERATED_SHA = 'b'.repeat(64);
const REFERENCE_TEXT = '表单字段文案应当只写入界面提示列并保持标题列与帮助列始终为空以避免重复展示';
const VALID_METHOD = '在初始草稿编译阶段，若字段同时提供可见标签与辅助说明，应遵循统一处理原则：将界面文案集中到提示列并保持标题列与帮助列空值，以便导入器只读取一处文案；'
  + '当遇到历史迁移字段时仍按同一判据处理，避免审核阶段出现多处重复提示，确保结构评审可复现。';
const VALID_CAPTURE_ARGS = {
  projectId: '11111111-1111-4111-8111-111111111112',
  schemaVersion: 1,
  idempotencyKey: '11111111-1111-4111-8111-111111111111',
  applicability: ['适用于 Rave 初版草稿的表单字段结构设计', '字段来自合成矩阵且不含真实项目数据'],
  method: VALID_METHOD,
  validationStrategy: '对合成表单字段应用规则后核对 PreText、HeaderText 与 HelpText 三列的最终值',
  limitations: ['不适用于已有历史 HeaderText 且要求保留迁移前原文的场景'],
  syntheticCases: [{ input: '合成字段 preText=提示，headerText=标题', expected: '仅 preText 保留提示，headerText 与 helpText 置空' }],
  version: '1.0.0',
  title: 'Rave 草稿字段文案只落 PreText 的通用判据',
  topics: ['database-design'],
};

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'edc-build-round-diff',
    roundId: 'R1',
    runId: 'run-1',
    baseline: { sha256: BASELINE_SHA, format: 'spreadsheet-ml' },
    generated: { sha256: GENERATED_SHA, format: 'spreadsheet-ml' },
    sections: {
      folders: { baselineCount: 1, generatedCount: 1, matched: 1, differing: 0 },
      forms: { baselineCount: 1, generatedCount: 1, matched: 1, differing: 1 },
      fields: { baselineCount: 1, generatedCount: 1, matched: 1, differing: 0 },
      dictionaries: { baselineCount: 0, generatedCount: 0, matched: 0, differing: 0 },
      matrices: { baselineCount: 0, generatedCount: 0, matched: 0, differing: 0 },
    },
    differingTotal: 1,
    attribution: { t1: 0, t2: 1, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 },
    ...overrides,
  };
}

function captureWorkspace(t: TestContext, manifest: Record<string, unknown>, items?: unknown[]): { dir: string; manifestPath: string } {
  const dir = workspace(t);
  const merged: Record<string, unknown> = { ...manifest };
  if (items !== undefined) {
    const itemsPath = join(dir, 'round-R1-items.ndjson');
    writeFileSync(itemsPath, `${items.map((item) => JSON.stringify(item)).join('\n')}\n`);
    merged.itemsRef = basename(itemsPath);
    merged.itemsSha256 = createHash('sha256').update(readFileSync(itemsPath)).digest('hex');
  }
  const manifestPath = join(dir, 'round-R1-diff.json');
  writeFileSync(manifestPath, JSON.stringify(merged));
  return { dir, manifestPath };
}

const localStubValidator: RoleReasoningValidator = (input, options) => {
  const issues: RoleReasoningIssueLike[] = [];
  if (input.applicability.filter((entry) => entry.trim()).length === 0) {
    issues.push({ code: 'KNOWLEDGE_REASONING_SHAPE_INVALID', field: 'applicability', detail: 'applicability 至少需要 1 条非空适用前提' });
  }
  if (input.limitations.filter((entry) => entry.trim()).length === 0) {
    issues.push({ code: 'KNOWLEDGE_REASONING_SHAPE_INVALID', field: 'limitations', detail: 'limitations 至少需要 1 条非空不适用边界' });
  }
  if (input.method.replace(/\s+/g, '').length < 80) {
    issues.push({ code: 'KNOWLEDGE_REASONING_SHAPE_INVALID', field: 'method', detail: 'method 去空白后需不少于 80 个字符' });
  }
  if (input.validationStrategy.replace(/\s+/g, '').length < 20) {
    issues.push({ code: 'KNOWLEDGE_REASONING_SHAPE_INVALID', field: 'validationStrategy', detail: 'validationStrategy 去空白后需不少于 20 个字符' });
  }
  if (!/[若如果当时应须必须则因以便避免除外除非否则]|\b(?:if|when|should|must|then|because|unless|otherwise)\b/i.test(input.method)) {
    issues.push({ code: 'KNOWLEDGE_REASONING_NO_DECISION', field: 'method', detail: 'method 缺少条件或因果线索词' });
  }
  const raw = [input.applicability.join('\n'), input.method, input.validationStrategy, input.limitations.join('\n')].join('\n');
  const normalize = (text: string): string => text.replace(/[\s\p{P}]+/gu, '').toLowerCase();
  const experience = normalize(raw);
  const refs = (options?.referenceTexts ?? []).map(normalize).filter((ref) => ref.length > 0);
  if (refs.some((ref) => ref.length >= 30 && experience.includes(ref))
    || refs.filter((ref) => ref.length >= 12 && experience.includes(ref)).length >= 3) {
    issues.push({ code: 'KNOWLEDGE_REASONING_VERBATIM', field: 'text', detail: '经验文本照抄了参考原文片段' });
  }
  if (/[A-Z0-9]+\.[A-Z0-9_]+/g.test(raw)) {
    issues.push({ code: 'KNOWLEDGE_REASONING_PROJECT_IDENTIFIER', field: 'text', detail: '经验文本出现点号路径标识' });
  }
  return { ok: issues.length === 0, issues };
};

async function ensureValidator(t: TestContext): Promise<void> {
  const platform = await import('@ec-clinical/platform-knowledge') as unknown as { validateRoleReasoning?: unknown };
  if (typeof platform.validateRoleReasoning !== 'function') {
    setRoleReasoningValidatorForTests(localStubValidator);
    t.after(() => setRoleReasoningValidatorForTests(undefined));
  }
}

test('edc_build_knowledge_capture rejects a baseline that is not a registered edc-build template', async (t) => {
  await ensureValidator(t);
  const { tools, captured } = setupPlugin();
  const ws = captureWorkspace(t, baseManifest({ baseline: { sha256: 'c'.repeat(64), format: 'spreadsheet-ml' } }));
  const result = await callTool(tools, 'edc_build_knowledge_capture', {
    ...VALID_CAPTURE_ARGS, directory: ws.dir, diffManifestPath: basename(ws.manifestPath),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DIFF_BASELINE_NOT_DELIVERED');
  assert.equal(captured.length, 0);
});

test('edc_build_knowledge_capture rejects attribution where t2 is not the differing total', async (t) => {
  await ensureValidator(t);
  const { tools, captured } = setupPlugin();
  const ws = captureWorkspace(t, baseManifest({
    attribution: { t1: 0, t2: 0, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 1 },
  }));
  const result = await callTool(tools, 'edc_build_knowledge_capture', {
    ...VALID_CAPTURE_ARGS, directory: ws.dir, diffManifestPath: basename(ws.manifestPath),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DIFF_T2_REQUIRED');
  assert.equal(captured.length, 0);
});

test('edc_build_knowledge_capture refuses zero-diff manifests', async (t) => {
  await ensureValidator(t);
  const { tools, captured } = setupPlugin();
  const zeroSections = {
    folders: { baselineCount: 1, generatedCount: 1, matched: 1, differing: 0 },
    forms: { baselineCount: 1, generatedCount: 1, matched: 1, differing: 0 },
    fields: { baselineCount: 1, generatedCount: 1, matched: 1, differing: 0 },
    dictionaries: { baselineCount: 0, generatedCount: 0, matched: 0, differing: 0 },
    matrices: { baselineCount: 0, generatedCount: 0, matched: 0, differing: 0 },
  };
  const ws = captureWorkspace(t, baseManifest({
    sections: zeroSections,
    differingTotal: 0,
    attribution: { t1: 0, t2: 0, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 },
  }));
  const result = await callTool(tools, 'edc_build_knowledge_capture', {
    ...VALID_CAPTURE_ARGS, directory: ws.dir, diffManifestPath: basename(ws.manifestPath),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CAPTURE_EMPTY_DIFF_REFUSED');
  assert.equal(captured.length, 0);
});

test('edc_build_knowledge_capture rejects copycat experience through role-reasoning validation', async (t) => {
  await ensureValidator(t);
  const { tools, captured } = setupPlugin();
  const ws = captureWorkspace(
    t,
    baseManifest(),
    [{ id: 'forms:VS:name:0', section: 'forms', key: 'VS', dimension: 'name', baseline: REFERENCE_TEXT, generated: '新名称' }],
  );
  const method = `在初始草稿编译阶段，若字段同时提供可见标签与辅助说明，应遵循统一处理原则：${REFERENCE_TEXT}；`
    + '当遇到历史迁移字段时仍按同一判据处理，避免审核阶段出现多处重复提示，确保结构评审可复现。';
  const result = await callTool(tools, 'edc_build_knowledge_capture', {
    ...VALID_CAPTURE_ARGS, method, directory: ws.dir, diffManifestPath: basename(ws.manifestPath),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'KNOWLEDGE_REASONING_VERBATIM');
  assert.equal(captured.length, 0);
});

test('edc_build_knowledge_capture submits one safe capture for valid T2 evidence and returns the receipt', async (t) => {
  await ensureValidator(t);
  const { tools, captured } = setupPlugin();
  const ws = captureWorkspace(
    t,
    baseManifest(),
    [{ id: 'forms:VS:name:0', section: 'forms', key: 'VS', dimension: 'name', baseline: 'Vital Signs', generated: 'Vital Signs v2' }],
  );
  const result = await callTool(tools, 'edc_build_knowledge_capture', {
    ...VALID_CAPTURE_ARGS, directory: ws.dir, diffManifestPath: basename(ws.manifestPath),
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'DELIVERED');
  assert.equal(result.knowledgeId, 'k-1');
  assert.equal(result.revision, 1);
  assert.equal(captured.length, 1);
  const record = captured[0] as { context: Record<string, unknown>; input: Record<string, unknown>; runId: unknown };
  assert.deepEqual(record.context, { pluginId: 'edc-build', projectId: VALID_CAPTURE_ARGS.projectId });
  assert.equal('sourceCaseId' in record.input, false);
  assert.equal(record.input.title, VALID_CAPTURE_ARGS.title);
  assert.deepEqual(record.input.topics, VALID_CAPTURE_ARGS.topics);
  assert.equal(record.runId, 'run-1');
  const evidence = result.diffEvidence as { roundId: string; differingTotal: number; attribution: Record<string, number> };
  assert.equal(evidence.roundId, 'R1');
  assert.equal(evidence.differingTotal, 1);
  assert.equal(evidence.attribution.t2, 1);
});

// ---------- 独立复核工具面守卫 ----------

test('peer-review-run lists edc_build_knowledge_capture as an activation tool and rejects a tool face containing it', async () => {
  const moduleUrl = new URL('../../../packages/platform-control/src/review/peer-review-run.ts', import.meta.url).href;
  const peerReview = await import(moduleUrl) as unknown as {
    KNOWLEDGE_ACTIVATION_TOOLS: readonly string[];
    PEER_REVIEW_TOOL_FACE: readonly string[];
    createPeerReviewRunSpec: (input: {
      workId: string; sourceRunId: string; reviewerRoleId: string; writingRoleIds: string[]; visibleInputs: string[];
    }) => { toolFace: readonly string[] };
  };
  assert.ok(peerReview.KNOWLEDGE_ACTIVATION_TOOLS.includes('edc_build_knowledge_capture'));
  assert.equal(peerReview.PEER_REVIEW_TOOL_FACE.includes('edc_build_knowledge_capture'), false);
  const baseInput = {
    workId: 'work-1', sourceRunId: 'run-source', reviewerRoleId: 'role-qc',
    writingRoleIds: ['role-lead'], visibleInputs: [],
  };
  const spec = peerReview.createPeerReviewRunSpec(baseInput);
  assert.equal(spec.toolFace.includes('edc_build_knowledge_capture'), false);
  const face = peerReview.PEER_REVIEW_TOOL_FACE as unknown as string[];
  face.push('edc_build_knowledge_capture');
  try {
    assert.throws(
      () => peerReview.createPeerReviewRunSpec(baseInput),
      (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'PEER_REVIEW_TOOL_FACE_INVALID',
    );
  } finally {
    face.pop();
  }
});
