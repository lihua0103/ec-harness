/** 工具合同（规范 §6.1/§6.2）：取消（AbortError / ASK_ABORTED）经宿主 pipeline 成为工具失败，
 *  已知领域错误保持 {ok:false, code, detail} 结构化回执，未知错误原样上抛保留真实诊断；
 *  工作簿读取在 Workbook.open 之后可被 signal 打断。ctx 桩只提供注册面，夹具全部合成。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';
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
 *  knowledgeOverride 可注入 clinicalKnowledge 桩的方法行为（如 searchPinnedForRun 抛特定错误）。 */
function pluginTools(knowledgeOverride: Record<string, unknown> = {}): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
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
  const tools = new Map<string, Tool>();
  const child = {
    effect: () => {},
    platformControl: {
      recordReadReceipt: (input: Record<string, unknown>) => {
        receipts.push(input);
        return { recorded: true, duplicate: false };
      },
    },
  };
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
    },
    effect: () => {},
    // 可选的平台控制面：服务在场时立即回调（cordis ctx.inject 语义）。
    inject: (_deps: unknown, callback: (scoped: unknown) => void) => {
      callback(child);
    },
    skills: { register: () => {} },
    tools: { register: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); } },
  };
  apply(ctx as unknown as Context);
  const read = tools.get('dm_dvp_read_workbook');
  assert.ok(read);
  const directory = withWorkbook();
  try {
    const args = { directory, workbookPath: 'template.xlsx', sheetId: 'sheet-2' };
    const withoutRun = await read.execute(args, { signal: new AbortController().signal });
    const withRun = (await read.execute({ ...args, runId: 'run-1' }, { signal: new AbortController().signal })) as Record<string, unknown>;
    assert.equal(JSON.stringify(withRun), JSON.stringify(withoutRun), '留证不得改变返回内容');
    assert.equal(receipts.length, 1, '只有给出 runId 的那次读取上报');
    assert.equal(receipts[0].runId, 'run-1');
    assert.equal(receipts[0].tool, 'dm_dvp_read_workbook');
    assert.equal(receipts[0].logicalName, 'template.xlsx');
    assert.equal(receipts[0].contentDigest, withRun.sha256);
    assert.equal(typeof receipts[0].at, 'string');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
