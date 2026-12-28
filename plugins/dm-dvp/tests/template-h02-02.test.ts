/** H02-02 模板资产与双库归并：dm-dvp 侧模板消费与导出校验。
 *
 * 三条验收：
 * 1. 模板消费显式失败、不静默用默认版：模板缺失/坏摘要/未知归属时结构化报错（TEMPLATE_UNRESOLVED 等），不静默回退无母本骨架。
 * 2. 导出校验：按模板版本、归属、长度、内容 digest、授权及固定引用校验，核对每个 pin 能读回相同字节；坏摘要/空模板/依赖缺失隔离并报错。
 * 3. 公共库不含模板表/BLOB 断言：dm-dvp 消费的模板来自受控资产库/制品服务引用（templateLatest 按 pluginId 索引），不在公共知识库按 dm-dvp ID 分支。
 *
 * 全部使用合成 xlsx 字节夹具，不读真实项目模板、不读真实临床正文。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

// P-01/CR-01：工具层 directory 白名单在本文件进程内启用，放行测试 tmpdir 工作区与进程 cwd。
process.env.DM_WORKSPACE_ROOTS = [process.cwd(), tmpdir()].join(delimiter);
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';
import { DVP_PLUGIN_ID } from '../src/knowledge-seeds.js';
import { makeWorkbook } from './fixtures/make-xlsx.js';

interface Tool {
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

/** 工具 execute 的成功回执（WriteResult）与失败回执（{ok:false,code,detail}）的并集视图。 */
interface ExecResult {
  ok?: boolean;
  code?: string;
  detail?: string;
  outputPath?: string;
  template?: { templatePath: string; sha256: string; receipts: unknown[] };
  registry?: { sha256: string };
}

/** 只实现 apply 用到的注册面；直接取出 dm_dvp_write_workbook 并直呼 execute。 */
function pluginTools(knowledgeOverride: Record<string, unknown> = {}): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
      retrievalContext: () => ({ status: 'NOT_APPLICABLE' as const }),
      ...knowledgeOverride,
    },
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: {
      register: (tool: Tool & { name: string }) => {
        tools.set(tool.name, tool);
      },
    },
  };
  apply(ctx as unknown as Context);
  return tools;
}

/** 取出写簿工具；缺失即测试环境错误（显式抛出，便于 TS 收窄）。 */
function writeTool(knowledgeOverride: Record<string, unknown> = {}): Tool {
  const write = pluginTools(knowledgeOverride).get('dm_dvp_write_workbook');
  if (!write) throw new Error('dm_dvp_write_workbook 未注册');
  return write;
}

/** 合成最小母本：单页 Edit Checks，表头 + 一行旧数据（模拟受控资产库母本字节，非真实项目）。 */
function buildMother(): Buffer {
  return makeWorkbook([{ name: 'Edit Checks', rows: [['Unique ID (provided by DBD)', 'Logic'], ['MOTHER-OLD', 'fire when old']] }]);
}

function docWithTemplate(template: Record<string, unknown>): string {
  return JSON.stringify({
    crossField: [{ id: 'EC-1', formName: 'AE', targetField: 'AE.F0', queryType: 'Missing', discrepancyText: '缺失，请核查', logic: 'AE.F0 is missing' }],
    template,
  });
}

async function runWrite(
  write: Tool,
  dir: string,
  documentJson: string,
  outputPath = 'out.xlsx',
): Promise<ExecResult> {
  return (await write.execute(
    { directory: dir, outputPath, documentJson, overwrite: true },
    { signal: new AbortController().signal },
  )) as ExecResult;
}

function registryOf(over: Record<string, unknown> = {}): Record<string, unknown> {
  const mother = buildMother();
  const base: Record<string, unknown> = {
    assetBase64: Buffer.from(mother).toString('base64'),
    version: 1,
    sha256: createHash('sha256').update(mother).digest('hex'),
    sourceProject: 'SYN-001',
    pinnedVersion: null,
  };
  return { ...base, ...over };
}

// ── 要求 1：模板消费显式失败，不静默回退默认版 ──

test('H02-02.1 知识通道无 templateLatest 且未显式模板 → TEMPLATE_UNRESOLVED，不写默认版文件', async () => {
  const write = writeTool(); // clinicalKnowledge 无 templateLatest
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-h02-02-'));
  try {
    writeFileSync(join(dir, 'mother.xlsx'), buildMother());
    // 无 template.templatePath、无 template.useRegistry=false，且知识通道不提供 templateLatest。
    const result = await runWrite(write, dir, docWithTemplate({}));
    assert.equal(result.ok, false, '必须返回结构化失败而非静默写盘');
    assert.equal(result.code, 'TEMPLATE_UNRESOLVED', '模板未解析须结构化报错');
    assert.equal(existsSync(join(dir, 'out.xlsx')), false, '不得静默产出默认版/无母本骨架文件');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H02-02.1b 知识通道无 templateLatest 但显式 useRegistry=false 恢复骨架路径，不拒绝', async () => {
  const write = writeTool();
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-h02-02-'));
  try {
    const doc = JSON.stringify({ template: { useRegistry: false }, crossField: [] });
    const result = await runWrite(write, dir, doc);
    assert.ok(result.outputPath, '显式关闭注册表应走骨架路径并写盘');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R13 禁骨架兜底（工具层）：注册表能解析到母本时 useRegistry=false → TEMPLATE_REGISTRY_REQUIRED', async () => {
  const write = writeTool({ templateLatest: () => registryOf() });
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-r13-tool-'));
  try {
    const doc = JSON.stringify({ template: { useRegistry: false }, crossField: [] });
    const result = await runWrite(write, dir, doc);
    assert.equal(result.ok, false, '母本可用时不得退回无母本骨架');
    assert.equal(result.code, 'TEMPLATE_REGISTRY_REQUIRED', '结构化拒绝码');
    assert.match(String(result.detail), /母本移植|不得退回无母本骨架/, '诊断说明必须走母本移植，不提供绕过路径');
    assert.equal(existsSync(join(dir, 'out.xlsx')), false, '零产物');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H02-02.1c 显式 templatePath 走母本移植并写盘（不抛 TEMPLATE_UNRESOLVED）', async () => {
  const write = writeTool();
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-h02-02-'));
  try {
    writeFileSync(join(dir, 'mother.xlsx'), buildMother());
    const doc = docWithTemplate({
      templatePath: 'mother.xlsx',
      templateMapping: [{ templateSheet: 'Edit Checks', generatedSheet: 'Edit Checks', headerRows: 1 }],
    });
    const result = await runWrite(write, dir, doc);
    assert.ok(result.outputPath, '显式模板路径应移植并写盘');
    const bytes = readFileSync(join(dir, 'out.xlsx'));
    assert.ok(bytes.length > 0, '产出非空字节');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 要求 2：导出校验（版本、归属、长度、内容 digest、固定引用、坏摘要/空模板隔离、pin 读回相同字节）──

test('H02-02.2 坏内容摘要（sha256 与读回字节不一致）→ TEMPLATE_DIGEST_MISMATCH，隔离拒写盘', async () => {
  const mother = buildMother();
  const assetBase64 = Buffer.from(mother).toString('base64');
  const write = writeTool({
    templateLatest: () => registryOf({ assetBase64, sha256: '0'.repeat(64) }),
  });
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-h02-02-'));
  try {
    const result = await runWrite(write, dir, docWithTemplate({})); // 走注册表通道
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TEMPLATE_DIGEST_MISMATCH', '坏摘要须结构化报错');
    assert.match(String(result.detail), /读回/, '诊断包含读回字节');
    assert.equal(existsSync(join(dir, 'out.xlsx')), false, '坏摘要隔离：零产物');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H02-02.2b 空模板资产 → TEMPLATE_ASSET_EMPTY', async () => {
  const write = writeTool({
    templateLatest: () => registryOf({ assetBase64: '', sha256: createHash('sha256').update(Buffer.alloc(0)).digest('hex') }),
  });
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-h02-02-'));
  try {
    const result = await runWrite(write, dir, docWithTemplate({}));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TEMPLATE_ASSET_EMPTY');
    assert.equal(existsSync(join(dir, 'out.xlsx')), false, '空模板隔离：零产物');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H02-02.2c 资产过长 → TEMPLATE_ASSET_TOO_LARGE', async () => {
  const write = writeTool({
    templateLatest: () => registryOf({ assetBase64: 'A'.repeat(42_000_001) }),
  });
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-h02-02-'));
  try {
    const result = await runWrite(write, dir, docWithTemplate({}));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TEMPLATE_ASSET_TOO_LARGE');
    assert.equal(existsSync(join(dir, 'out.xlsx')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H02-02.2d 版本非法 → TEMPLATE_VERSION_INVALID', async () => {
  const write = writeTool({
    templateLatest: () => registryOf({ version: 0 }),
  });
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-h02-02-'));
  try {
    const result = await runWrite(write, dir, docWithTemplate({}));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TEMPLATE_VERSION_INVALID');
    assert.equal(existsSync(join(dir, 'out.xlsx')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H02-02.2e 归属未知（sourceProject 缺失）→ TEMPLATE_UNRESOLVED，拒绝消费无归属模板', async () => {
  const write = writeTool({
    templateLatest: () => registryOf({ sourceProject: undefined }),
  });
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-h02-02-'));
  try {
    const result = await runWrite(write, dir, docWithTemplate({}));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TEMPLATE_UNRESOLVED');
    assert.match(String(result.detail), /归属/, '诊断点名归属未知');
    assert.equal(existsSync(join(dir, 'out.xlsx')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H02-02.2f 固定引用失配（pinnedVersion 与解析版本不一致）→ TEMPLATE_PIN_MISMATCH', async () => {
  const mother = buildMother();
  const assetBase64 = Buffer.from(mother).toString('base64');
  const sha256 = createHash('sha256').update(mother).digest('hex');
  const write = writeTool({
    templateLatest: () => registryOf({ assetBase64, version: 1, sha256, pinnedVersion: 9 }),
  });
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-h02-02-'));
  try {
    const result = await runWrite(write, dir, docWithTemplate({}));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TEMPLATE_PIN_MISMATCH');
    assert.equal(existsSync(join(dir, 'out.xlsx')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H02-02.2g pin 读回相同字节：registry sha256 与缓存/最终文件字节一致，写盘成功', async () => {
  const mother = buildMother();
  const assetBytes = Buffer.from(mother);
  const assetBase64 = assetBytes.toString('base64');
  const sha256 = createHash('sha256').update(assetBytes).digest('hex');
  const write = writeTool({
    templateLatest: () => registryOf({ assetBase64, version: 1, sha256, pinnedVersion: null }),
  });
    const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-h02-02-'));
    try {
      const result = await runWrite(write, dir, docWithTemplate({
        templateMapping: [{ templateSheet: 'Edit Checks', generatedSheet: 'Edit Checks', headerRows: 1 }],
      })); // 走注册表通道（受控资产库引用）
      assert.ok(result.outputPath, '受控资产库模板可正常导出并写盘');
    assert.ok(result.template, 'template 回执存在');
    assert.equal(result.template!.sha256, sha256, '最终文件 sha256 与 registry 声明一致（pin 读回相同字节）');
    assert.ok(result.registry, 'registry 回执存在');
    assert.equal(result.registry!.sha256, sha256, 'registry 回执摘要与声明一致');
    assert.equal(result.template!.templatePath, `registry:v1:${sha256}`, '模板回执指向内存注册表资产，不落盘');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 要求 3：公共库不含模板表/BLOB 断言 ──
// dm-dvp 消费的模板来自受控资产库/制品服务引用（templateLatest 按 pluginId 索引），
// 不在公共知识库按 dm-dvp ID 分支取模板。

test('H02-02.3 仅提供受控资产库 templateLatest（按 pluginId 索引）时可正常消费模板，命中 DVP pluginId', async () => {
  const mother = buildMother();
  const assetBase64 = Buffer.from(mother).toString('base64');
  const sha256 = createHash('sha256').update(mother).digest('hex');
  let receivedPluginId: string | undefined;
  const write = writeTool({
    // 受控资产库/制品服务引用：仅按 pluginId 索引模板，不提供 public get/search 等公共库按 ID 分支。
    templateLatest: (ctx: { pluginId: string }) => {
      receivedPluginId = ctx.pluginId;
      assert.equal(ctx.pluginId, DVP_PLUGIN_ID, '模板注册表按 DVP pluginId 索引（受控资产库）');
      return { assetBase64, version: 1, sha256, sourceProject: 'SYN-001', pinnedVersion: null };
    },
  });
    const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-h02-02-'));
    try {
      const result = await runWrite(write, dir, docWithTemplate({
        templateMapping: [{ templateSheet: 'Edit Checks', generatedSheet: 'Edit Checks', headerRows: 1 }],
      }));
      assert.ok(result.outputPath, '受控资产库引用可正常消费模板并写盘');
    assert.equal(receivedPluginId, DVP_PLUGIN_ID, '消费路径落在受控资产库 templateLatest({pluginId})');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H02-02.3b 仅有公共知识库 get（无 templateLatest）时拒绝，不从公共知识库按 dm-dvp ID 分支取模板', async () => {
  const write = writeTool({
    // 模拟公共知识库：提供按 ID 的 get，但不提供模板注册表 templateLatest（受控资产库通道缺失）。
    get: () => undefined,
    searchPinnedForRun: () => [],
    templateList: () => [],
  });
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-h02-02-'));
  try {
    const result = await runWrite(write, dir, docWithTemplate({}));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TEMPLATE_UNRESOLVED', '公共知识库 get 不是模板来源，须拒绝而非回退默认版');
    assert.equal(existsSync(join(dir, 'out.xlsx')), false, '不得因公共库有条目而静默写默认版');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});