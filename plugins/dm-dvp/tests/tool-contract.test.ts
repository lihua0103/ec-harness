/** 工具合同（规范 §6.1/§6.2）：取消（AbortError / ASK_ABORTED）经宿主 pipeline 成为工具失败，
 *  已知领域错误保持 {ok:false, code, detail} 结构化回执，未知错误原样上抛保留真实诊断；
 *  工作簿读取在 Workbook.open 之后可被 signal 打断。ctx 桩只提供注册面，夹具全部合成。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';
// P-01：工具层 directory 白名单在本文件进程内启用，放行本测试用的 tmpdir 工作区。
process.env.DM_WORKSPACE_ROOTS = realpathSync(tmpdir());

// P-01：read 系工具拒绝白名单外的 directory（不触达文件内容）。
test('read tools reject a directory outside DM_WORKSPACE_ROOTS with DIRECTORY_NOT_ALLOWED', async (t) => {
  const read = pluginTools().get('dm_dvp_read_workbook');
  assert.ok(read, 'dm_dvp_read_workbook is registered');
  const previous = process.env.DM_WORKSPACE_ROOTS;
  t.after(() => { process.env.DM_WORKSPACE_ROOTS = previous; });
  // 白名单收窄到单一目录：白名单外的既有目录必须被拒。
  const allowed = realpathSync(mkdtempSync(join(tmpdir(), 'dm-dvp-gate-in-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'dm-dvp-gate-out-')));
  t.after(() => { rmSync(allowed, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  process.env.DM_WORKSPACE_ROOTS = allowed;
  const outcomeOf = (directory: string): Promise<{ ok?: boolean; code?: string }> =>
    read.execute({ directory, workbookPath: 'template.xlsx' }, { signal: new AbortController().signal }).then(
      (value) => value as { ok?: boolean; code?: string },
      (error) => ({ ok: false, code: (error as { code?: string }).code }),
    );
  const denied = await outcomeOf(outside);
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'DIRECTORY_NOT_ALLOWED');
  // 白名单内但不存在的路径仍按原目录/文件语义拒绝（fail-closed 不变）。
  const missing = await outcomeOf(join(allowed, 'missing'));
  assert.equal(missing.code, 'DIRECTORY_NOT_FOUND');
  // 白名单内的真实目录放行（读不存在的簿得到文件级错误，而非目录级拒绝）。
  const admitted = await outcomeOf(allowed);
  assert.equal(admitted.code, 'WORKBOOK_NOT_FOUND');
});

// CR-01：写/覆盖类工具入口（write_workbook / coverage_plan / knowledge_capture）与读工具同口径，
// 拒绝白名单外 directory，且 DIRECTORY_NOT_ALLOWED 不得被目录/文件级错误掩盖。
test('write/coverage/knowledge tools reject a directory outside DM_WORKSPACE_ROOTS with DIRECTORY_NOT_ALLOWED', async (t) => {
  const previous = process.env.DM_WORKSPACE_ROOTS;
  t.after(() => { process.env.DM_WORKSPACE_ROOTS = previous; });
  const allowed = realpathSync(mkdtempSync(join(tmpdir(), 'dm-dvp-gate-w-in-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'dm-dvp-gate-w-out-')));
  t.after(() => { rmSync(allowed, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  process.env.DM_WORKSPACE_ROOTS = allowed;
  const exec = { signal: new AbortController().signal };
  const codeOf = async (tool: string, args: Record<string, unknown>): Promise<string> => {
    const registered = pluginTools().get(tool);
    assert.ok(registered, `${tool} is registered`);
    return await registered.execute(args, exec).then(
      (value) => {
        const envelope = value as { ok?: boolean; code?: string };
        return envelope && envelope.ok === false && envelope.code ? envelope.code : 'OK';
      },
      (error) => String((error as { code?: string }).code ?? 'THROWN'),
    );
  };
  assert.equal(await codeOf('dm_dvp_write_workbook', {
    directory: outside, outputPath: 'out.xlsx', documentJson: JSON.stringify({ template: { useRegistry: false } }),
  }), 'DIRECTORY_NOT_ALLOWED');
  assert.equal(await codeOf('dm_dvp_coverage_plan', {
    directory: outside,
    anchorsJson: JSON.stringify({ schemaVersion: 1, kind: 'dvp-coverage-manifest', anchors: [] }),
  }), 'DIRECTORY_NOT_ALLOWED');
  assert.equal(await codeOf('dm_dvp_knowledge_capture', {
    directory: outside,
    projectId: '00000000-0000-4000-8000-000000000000',
    diffManifestPath: 'diff.json',
    schemaVersion: 1,
    idempotencyKey: '00000000-0000-4000-8000-000000000001',
    applicability: ['合成前提'],
    method: '合成方法正文',
    validationStrategy: '合成验证声明',
    limitations: ['合成不适用边界'],
    syntheticCases: [{ input: '合成输入', expected: '合成期望' }],
    version: '1.0.0',
    title: '合成沉淀标题',
    topics: ['合成主题'],
  }), 'DIRECTORY_NOT_ALLOWED');
});

// r10-I1（产品/QA/主控确认）：门禁顺序不动——未知宿主（无声明）与异常声明都先于业务结构校验被
// KNOWLEDGE_RETRIEVAL_UNVERIFIED 拒绝；对齐已修 write-formal-chain 夹具的 bareHost 语义。
// 门禁先行意味着拒绝发生在任何文件系统访问之前：directory 用静态不存在路径，不建临时资源。
test('write/coverage tools on a bare host (no retrievalContext declaration) are refused UNVERIFIED before business checks', async () => {
  const exec = { signal: new AbortController().signal };
  const codeOf = async (tool: string, args: Record<string, unknown>): Promise<string> => {
    const registered = pluginTools({}, true).get(tool);
    assert.ok(registered, `${tool} is registered`);
    return await registered.execute(args, exec).then(
      (value) => {
        const envelope = value as { ok?: boolean; code?: string };
        return envelope && envelope.ok === false && envelope.code ? envelope.code : 'OK';
      },
      (error) => String((error as { code?: string }).code ?? 'THROWN'),
    );
  };
  const ghostDir = join('D:/', 'dm-dvp-r10i1-nonexistent', 'bare');
  assert.equal(await codeOf('dm_dvp_write_workbook', {
    directory: ghostDir, outputPath: 'out.xlsx', documentJson: JSON.stringify({ template: { useRegistry: false } }),
  }), 'KNOWLEDGE_RETRIEVAL_UNVERIFIED');
  assert.equal(await codeOf('dm_dvp_coverage_plan', {
    directory: ghostDir,
    manifestPath: 'plan.json',
    anchorsJson: '{"schemaVersion":1,"kind":"dvp-coverage-manifest","anchors":[]}',
  }), 'KNOWLEDGE_RETRIEVAL_UNVERIFIED');
});

test('write tools with a throwing retrievalContext declaration are refused UNVERIFIED, not treated as non-Run', async () => {
  const write = pluginTools({}, false, true).get('dm_dvp_write_workbook');
  assert.ok(write, 'dm_dvp_write_workbook is registered');
  const receipt = (await write.execute(
    {
      directory: join('D:/', 'dm-dvp-r10i1-nonexistent', 'bad'),
      outputPath: 'out.xlsx',
      documentJson: JSON.stringify({ template: { useRegistry: false } }),
    },
    { signal: new AbortController().signal },
  )) as { ok?: boolean; code?: string };
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_RETRIEVAL_UNVERIFIED');
});

// CR-02 回归：未注入 DM_WORKSPACE_ROOTS 时安全默认放行当前工作区根（process.cwd()），
// 默认根内目录可用；默认根之外的目录（如用户主目录）仍拒，fail-closed 不放宽。
test('unset DM_WORKSPACE_ROOTS defaults to the current workspace root and still refuses directories outside it', async (t) => {
  const previous = process.env.DM_WORKSPACE_ROOTS;
  t.after(() => { process.env.DM_WORKSPACE_ROOTS = previous; });
  delete process.env.DM_WORKSPACE_ROOTS;
  const read = pluginTools().get('dm_dvp_read_workbook');
  assert.ok(read, 'dm_dvp_read_workbook is registered');
  const exec = { signal: new AbortController().signal };
  const codeOf = async (directory: string): Promise<string> =>
    await read.execute({ directory, workbookPath: 'template.xlsx' }, exec).then(
      (value) => {
        const envelope = value as { ok?: boolean; code?: string };
        return envelope && envelope.ok === false && envelope.code ? envelope.code : 'OK';
      },
      (error) => String((error as { code?: string }).code ?? 'THROWN'),
    );
  // cwd 之内新建的目录落在默认根内：目录级放行（缺工作簿得文件级错误，而非目录级拒绝）。
  const insideCwd = mkdtempSync(join(process.cwd(), 'dm-dvp-default-root-'));
  t.after(() => rmSync(insideCwd, { recursive: true, force: true }));
  assert.equal(await codeOf(realpathSync(insideCwd)), 'WORKBOOK_NOT_FOUND');
  // 用户主目录不在默认根（cwd）内：仍拒绝。
  assert.equal(await codeOf(realpathSync(homedir())), 'DIRECTORY_NOT_ALLOWED');
});

// P-07：检查与写盘之间的 await 窗口内只允许一次并发写簿。
test('concurrent dm_dvp_write_workbook calls on one workspace admit exactly one write', async () => {
  const write = pluginTools().get('dm_dvp_write_workbook');
  assert.ok(write);
  const exec = { signal: new AbortController().signal };
  const documentJson = JSON.stringify({ template: { useRegistry: false }, project: { studyCode: 'SYNTH' } });
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-write-race-'));
  try {
    const [a, b] = await Promise.allSettled([
      write.execute({ directory: dir, outputPath: 'race-a.xlsx', documentJson }, exec),
      write.execute({ directory: dir, outputPath: 'race-b.xlsx', documentJson }, exec),
    ]);
    // 工具层把 DvpError 转成 {ok:false, code} 结构化回执；成功回执不带 ok 字段。
    const codes = [a, b].map((entry) => {
      if (entry.status === 'rejected') return String((entry.reason as { code?: string }).code);
      const value = entry.value as { ok?: boolean; code?: string };
      return value && value.ok === false && value.code ? String(value.code) : 'OK';
    });
    assert.deepEqual(codes.sort(), ['OK', 'WRITE_ONCE_VIOLATION'],
      'the second concurrent call must be refused as WRITE_ONCE_VIOLATION');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
import { parseDvpWorkbook } from '../src/parse.js';
import { readInputWorkbook } from '../src/inputs.js';
import { makeWorkbook } from './fixtures/make-xlsx.js';

const SHEETS = [
  { name: 'Cover', rows: [['COVER_CANARY']] },
  { name: 'Edit Checks', rows: [['Unique ID', 'Logic'], ['EC-1', 'fire when A > B']] },
];

function withWorkbook(): string {
  const directory = mkdtempSync(join(tmpdir(), 'dm-dvp-tool-contract-'));
  writeFileSync(join(directory, 'template.xlsx'), makeWorkbook(SHEETS));
  return directory;
}

interface Tool {
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

/** 只实现 apply 用到的注册面；工具逐个捕获后用自造 exec 桩直呼 execute。
 *  knowledgeOverride 可注入 clinicalKnowledge 桩的方法行为（如 searchPinnedForRun 抛特定错误）。
 *  r10-I1（产品/QA/主控确认，对齐已修 write-formal-chain 夹具）：有意测试非 Run 的用例按真实语义
 *  显式声明宿主上下文 NOT_APPLICABLE（不伪造检索账）；bareHost:true 撤除声明、badContext:true 让
 *  retrievalContext 读取抛错——用于验证未知宿主/异常声明被门禁 UNVERIFIED 先于业务拦截。 */
function pluginTools(knowledgeOverride: Record<string, unknown> = {}, bareHost = false, badContext = false): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const retrievalContext = bareHost
    ? undefined
    : badContext
      ? () => { throw new Error('合成 retrievalContext 读取失败'); }
      : () => ({ status: 'NOT_APPLICABLE' as const });
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
      ...(retrievalContext ? { retrievalContext } : {}),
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

const isAbort = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError';

test('an already-aborted exec signal makes a read tool reject with AbortError at the entry', async () => {
  const read = pluginTools().get('dm_dvp_read_workbook');
  assert.ok(read, 'dm_dvp_read_workbook is registered');
  const directory = withWorkbook();
  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      read.execute({ directory, workbookPath: 'template.xlsx', sheetId: 'sheet-2' }, { signal: controller.signal }),
      isAbort,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('cancellation after Workbook.open surfaces as an AbortError failure, not a {ok:false} envelope', async () => {
  const read = pluginTools().get('dm_dvp_read_workbook');
  assert.ok(read);
  const directory = withWorkbook();
  try {
    const controller = new AbortController();
    // execute 的入口检查在首个 await 前同步跑完，这里在 Workbook.open 期间 abort（确定性时序）。
    const pending = read.execute({ directory, workbookPath: 'template.xlsx' }, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(isAbort(error), `expected AbortError, got ${String(error)}`);
      assert.match((error as Error).message, /DVP_OPERATION_CANCELLED/);
      return true;
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('known domain errors keep the structured {ok:false, code, detail} envelope', async () => {
  const read = pluginTools().get('dm_dvp_read_workbook');
  assert.ok(read);
  // 窗口校验先于文件系统访问：目录不必存在也会得到 WINDOW_INVALID。
  const result = (await read.execute(
    { directory: 'D:\\nowhere', workbookPath: 'template.xlsx', sheetId: 'sheet-2', startRow: 0, endRow: 3 },
    { signal: new AbortController().signal },
  )) as { ok: boolean; code: string; detail: string };
  assert.equal(result.ok, false);
  assert.equal(result.code, 'WINDOW_INVALID');
  assert.match(result.detail, /startRow/);
});

test('dm_dvp_methods has no snapshotJson parameter; service-binding errors return structured receipts', async () => {
  // 固定集合只按 runId 由服务端还原（ADR-0005 R-01），不再接受调用方自带快照。
  const methods = pluginTools().get('dm_dvp_methods');
  assert.ok(methods);
  const parameters = (methods as unknown as { parameters: { properties: Record<string, unknown>; required: string[] } }).parameters;
  assert.ok(parameters, 'defineTool exposes the JSON Schema parameters');
  assert.equal('snapshotJson' in parameters.properties, false, 'snapshotJson must be gone from the parameter schema');
  assert.ok('runId' in parameters.properties, 'runId must be a parameter');
  assert.deepEqual(parameters.required, ['runId'], 'runId is the only required parameter');
  // 服务语义错误（KNOWLEDGE_ 前缀）包装成 {ok:false, code, detail} 结构化回执。
  const bound = pluginTools({
    searchPinnedForRun: () => { throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE'); },
  }).get('dm_dvp_methods');
  const receipt = (await bound!.execute({ runId: 'run-1' }, { signal: new AbortController().signal })) as { ok: boolean; code: string; detail: string };
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
  assert.match(receipt.detail, /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
});

test('R6 contract: one successful write per workspace; a second write is refused even with overwrite, and a failed write does not consume the quota', async () => {
  const write = pluginTools().get('dm_dvp_write_workbook');
  assert.ok(write);
  const exec = { signal: new AbortController().signal };
  const documentJson = JSON.stringify({ template: { useRegistry: false }, project: { studyCode: 'SYNTH' } });
  const firstDir = mkdtempSync(join(tmpdir(), 'dm-dvp-write-once-'));
  const secondDir = mkdtempSync(join(tmpdir(), 'dm-dvp-write-once-retry-'));
  try {
    const preview = await write.execute(
      { directory: firstDir, outputPath: 'once.xlsx', documentJson, preview: true }, exec,
    ) as { preview?: boolean; sha256: string };
    assert.equal(preview.preview, true);
    const stale = await write.execute(
      { directory: firstDir, outputPath: 'once.xlsx', documentJson, expectedSha256: '0'.repeat(64) }, exec,
    ) as { code?: string };
    assert.equal(stale.code, 'DVP_PREVIEW_MISMATCH');
    const first = (await write.execute(
      { directory: firstDir, outputPath: 'once.xlsx', documentJson, expectedSha256: preview.sha256 },
      exec,
    )) as { ok?: boolean; outputPath?: string; sha256: string };
    assert.notEqual(first.ok, false, JSON.stringify(first));
    assert.equal(first.sha256, preview.sha256);

    const second = (await write.execute(
      { directory: firstDir, outputPath: 'twice.xlsx', documentJson, overwrite: true },
      exec,
    )) as { ok: boolean; code: string; detail: string };
    assert.equal(second.ok, false);
    assert.equal(second.code, 'WRITE_ONCE_VIOLATION');
    assert.match(second.detail, /一次写、写后不改/);

    await assert.rejects(
      () => write.execute({ directory: secondDir, outputPath: 'bad.xlsx', documentJson: '{' }, exec),
      /INVALID_DOCUMENT_JSON/,
    );
    const retry = (await write.execute(
      { directory: secondDir, outputPath: 'good.xlsx', documentJson },
      exec,
    )) as { ok?: boolean; outputPath?: string };
    assert.notEqual(retry.ok, false, 'a failed write must not consume the one-write quota');
  } finally {
    rmSync(firstDir, { recursive: true, force: true });
    rmSync(secondDir, { recursive: true, force: true });
  }
});

test('REG-06: a blank runId is refused in-execute and never reaches the knowledge service', async () => {
  // 参数层 required 只拦「缺参」；框架校验之外的直接调用（空白串）由执行期守卫拒绝。
  let touched = 0;
  const tools = pluginTools({ searchPinnedForRun: () => { touched += 1; throw new Error('MUST_NOT_BE_CALLED'); } });
  for (const [name, args] of [
    ['dm_dvp_methods', { topic: 'template' }],
    ['dm_dvp_reconcile', { claimsJson: '{"rules":[]}' }],
  ] as const) {
    const tool = tools.get(name);
    assert.ok(tool, `${name} is registered`);
    for (const runId of ['', '   ']) {
      const receipt = (await tool!.execute({ ...args, runId }, { signal: new AbortController().signal })) as { ok: boolean; code: string; detail: string };
      assert.equal(receipt.ok, false, `${name} must refuse a blank runId`);
      assert.equal(receipt.code, 'KNOWLEDGE_RUN_ID_REQUIRED');
      assert.match(receipt.detail, /runId/);
    }
    const parameters = (tool as unknown as { parameters: { properties: Record<string, unknown>; required: string[] } }).parameters;
    assert.ok(parameters.required.includes('runId'), `${name}.runId must be required`);
  }
  assert.equal(touched, 0, 'the knowledge service must not be called without a usable runId');
});

test('unknown errors propagate verbatim with their original identity instead of a bare code', async () => {
  const methods = pluginTools({
    searchPinnedForRun: () => { throw new SyntaxError('unexpected token'); },
  }).get('dm_dvp_methods');
  assert.ok(methods);
  await assert.rejects(
    methods.execute({ runId: 'run-1' }, { signal: new AbortController().signal }),
    (error: unknown) => error instanceof SyntaxError,
    'the original SyntaxError must reach the host pipeline unwrapped',
  );
});

test('readInputWorkbook rejects when the signal is already aborted after Workbook.open', async () => {
  const directory = withWorkbook();
  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      readInputWorkbook(directory, 'template.xlsx', 'sheet-2', undefined, controller.signal),
      isAbort,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('parseDvpWorkbook honours an aborted signal after Workbook.open', async () => {
  const directory = withWorkbook();
  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(parseDvpWorkbook(directory, 'template.xlsx', {}, controller.signal), isAbort);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('KT-0h: 给出 runId 时读取留证上报，返回内容与不传 runId 逐字节一致（零判定）', async () => {
  const receipts: Array<Record<string, unknown>> = [];
  const bareReads: string[] = [];
  const tools = new Map<string, Tool>();
  // r10-I3（产品/QA 裁决）：platformControl 只经 scoped.get 解析——根 ctx 无 get、无服务；
  // scoped 上裸属性读投毒，证明源不走裸读、不走根 ctx。
  const platformControl = {
    recordReadReceipt: (input: Record<string, unknown>) => {
      receipts.push(input);
      return { recorded: true, duplicate: false };
    },
  };
  const child: Record<string, unknown> = {
    effect: () => {},
    get: (name: string) => (name === 'platformControl' ? platformControl : undefined),
  };
  Object.defineProperty(child, 'platformControl', {
    configurable: true,
    get() { bareReads.push('scoped.platformControl'); throw new Error('BARE_READ_FORBIDDEN:scoped.platformControl'); },
  });
  const ctx: Record<string, unknown> = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
    },
    effect: () => {},
    // 可选的平台控制面：注入依赖在 scoped fiber（cordis ctx.inject 语义），scoped.get 可用。
    inject: (_deps: unknown, callback: (scoped: unknown) => void) => {
      callback(child);
    },
    skills: { register: () => {} },
    tools: { register: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); } },
  };
  Object.defineProperty(ctx, 'platformControl', {
    configurable: true,
    get() { bareReads.push('root.platformControl'); throw new Error('BARE_READ_FORBIDDEN:root.platformControl'); },
  });
  apply(ctx as unknown as Context);
  const read = tools.get('dm_dvp_read_workbook');
  assert.ok(read);
  const directory = withWorkbook();
  try {
    const args = { directory, workbookPath: 'template.xlsx', sheetId: 'sheet-2' };
    const withoutRun = await read.execute(args, { signal: new AbortController().signal });
    const withRun = (await read.execute({ ...args, runId: 'run-1' }, { signal: new AbortController().signal })) as Record<string, unknown>;
    assert.deepEqual(bareReads, [], 'platformControl 只允许 scoped.get，不得裸属性读');
    assert.equal(JSON.stringify(withRun), JSON.stringify(withoutRun), '留证不得改变返回内容');
    assert.equal(receipts.length, 1, '只有给出 runId 的那次读取上报');
    assert.equal(receipts[0]!.runId, 'run-1');
    assert.equal(receipts[0]!.tool, 'dm_dvp_read_workbook');
    assert.equal(receipts[0]!.logicalName, 'template.xlsx');
    assert.equal(receipts[0]!.contentDigest, withRun.sha256);
    assert.equal(typeof receipts[0]!.at, 'string');
    assert.equal(withRun.readReceipt, undefined, '留证成功时回执不添提示字段');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// r10-I3（产品/QA 裁决）：留证通道缺席是显式 UNAVAILABLE（非核心门禁，不改变读取结果、不伪造已留证）。
test('KT-0h-b: 留证通道不可用时带 runId 读取显式标 readReceipt=UNAVAILABLE，不带 runId 不添字段', async () => {
  const read = pluginTools().get('dm_dvp_read_workbook');
  assert.ok(read);
  const directory = withWorkbook();
  try {
    const args = { directory, workbookPath: 'template.xlsx', sheetId: 'sheet-2' };
    const withoutRun = await read.execute(args, { signal: new AbortController().signal }) as Record<string, unknown>;
    const withRun = await read.execute({ ...args, runId: 'run-1' }, { signal: new AbortController().signal }) as Record<string, unknown>;
    assert.equal(withRun.readReceipt, 'UNAVAILABLE', '通道缺席时显式提示，不伪造已留证');
    assert.equal(withoutRun.readReceipt, undefined, '未请求留证不添字段');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
