/** 写簿 / 写应写清单前的知识检索门禁（A01-01 r8 返工：显式宿主上下文契约）：
 *  结论只来自宿主 retrievalContext()——NOT_APPLICABLE 只能宿主明示；未知宿主（裸 service/旧
 *  宿主）、能力读取抛错（双抛）、上下文形状未知一律 UNVERIFIED，绝不推断非 Run；
 *  BOUND 下：错 id MISMATCH、坏绑定（空 runId）UNVERIFIED、非 Run 宿主自报 id UNBOUND、
 *  0 条 REQUIRED（含五主题提示）、≥1 条仅检索通过（PASSED 回执）；账读取失败/形状未知
 *  UNVERIFIED；受管 off 不跳；preview 同样拦截；coverage_plan 同口径；成功回执透传 retrievalGate。
 *  全部用合成桩与临时目录，不读真实项目数据；真实 facade 正例在 platform-knowledge 侧测试。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

// P-01/CR-01：工具层 directory 白名单在本文件进程内启用，放行测试 tmpdir 工作区与进程 cwd。
process.env.DM_WORKSPACE_ROOTS = [process.cwd(), tmpdir()].join(delimiter);
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';
import {
  KNOWLEDGE_RETRIEVAL_REQUIRED,
  KNOWLEDGE_RETRIEVAL_UNVERIFIED,
  KNOWLEDGE_RUN_ID_MISMATCH,
  KNOWLEDGE_RUN_ID_UNBOUND,
  REQUIRED_RETRIEVAL_TOPICS,
} from '../src/retrieval-gate.js';

interface Tool {
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

interface GateReceipt {
  status: string;
  runId?: string;
  calls?: number;
}

interface GateEnvelope {
  ok?: boolean;
  code?: string;
  detail?: string;
  preview?: boolean;
  retrievalGate?: GateReceipt;
}

const exec = { signal: new AbortController().signal };
const PREVIEW_DOC = JSON.stringify({ template: { useRegistry: false }, project: { studyCode: 'SYNTH' } });

/** 宿主知识桩：register* 为装配所需空实现；retrievalContext/retrievalCalls 按用例注入。 */
function knowledgeStub(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    registerContribution: () => () => {},
    registerValidator: () => () => {},
    registerAgentManifest: () => {},
    importSeeds: () => ({}),
    ...extra,
  };
}

/** 装配闭包同款 BOUND 上下文（身份=绑定 runId，账只按该 id 读）。 */
function boundCtx(runId: string, retrievalCalls?: unknown): () => unknown {
  return () => ({
    status: 'BOUND',
    runId,
    ...(retrievalCalls !== undefined ? { retrievalCalls } : {}),
  });
}

const seenOf = (push: string[]) =>
  (runId: string) => { push.push(runId); return [{ callId: `call-${runId}` }]; };

function pluginTools(knowledge: Record<string, unknown>): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const ctx = {
    clinicalKnowledge: knowledgeStub(knowledge),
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

const writeTool = (knowledge: Record<string, unknown>) => pluginTools(knowledge).get('dm_dvp_write_workbook');
const coverageTool = (knowledge: Record<string, unknown>) => pluginTools(knowledge).get('dm_dvp_coverage_plan');

function writeArgs(directory: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { directory, outputPath: 'out.xlsx', documentJson: PREVIEW_DOC, preview: true, ...extra };
}

function coverageArgs(directory: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const manifest = JSON.stringify({
    schemaVersion: 1,
    kind: 'dvp-coverage-manifest',
    anchors: [{ anchorId: 'ANC-001', page: 'EditChecks', source: 'ALS', ref: 'ALS-001', title: '合成锚点' }],
  });
  return { directory, anchorsJson: manifest, ...extra };
}

function withTempDir(run: (directory: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dm-dvp-retrieval-gate-'));
    try { await run(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
  };
}

test('宿主明示 NOT_APPLICABLE 且无自报 id：明示回执放行，不读账', withTempDir(async (directory) => {
  let calls = 0;
  const write = writeTool(knowledgeStub({
    retrievalContext: () => ({ status: 'NOT_APPLICABLE' }),
    retrievalCalls: () => { calls += 1; return []; },
  }));
  assert.ok(write);
  const result = await write.execute(writeArgs(directory), exec) as GateEnvelope;
  assert.equal(result.preview, true);
  assert.equal(result.retrievalGate?.status, 'NOT_APPLICABLE');
  assert.equal(calls, 0, '非 Run 不读账');
}));

test('宿主明示非 Run 但携带自报 id：UNBOUND 冒认拒绝', withTempDir(async (directory) => {
  const write = writeTool(knowledgeStub({ retrievalContext: () => ({ status: 'NOT_APPLICABLE' }) }));
  assert.ok(write);
  const result = await write.execute(writeArgs(directory, { runId: 'run-impersonated' }), exec) as GateEnvelope;
  assert.equal(result.ok, false);
  assert.equal(result.code, KNOWLEDGE_RUN_ID_UNBOUND);
}));

test('未知宿主（裸 service，无 retrievalContext）：拒绝而非 NA（无 id）', withTempDir(async (directory) => {
  const write = writeTool(knowledgeStub());
  assert.ok(write);
  const result = await write.execute(writeArgs(directory), exec) as GateEnvelope;
  assert.equal(result.ok, false);
  assert.equal(result.code, KNOWLEDGE_RETRIEVAL_UNVERIFIED);
  assert.match(result.detail ?? '', /未声明 retrievalContext/);
}));

test('未知宿主 + 自报 id 同样拒绝（不得当非 Run/UNBOUND 之外的放行）', withTempDir(async (directory) => {
  const write = writeTool(knowledgeStub());
  assert.ok(write);
  const result = await write.execute(writeArgs(directory, { runId: 'run-bare' }), exec) as GateEnvelope;
  assert.equal(result.ok, false);
  assert.equal(result.code, KNOWLEDGE_RETRIEVAL_UNVERIFIED);
}));

test('双抛（retrievalContext 读取抛错）不得变 NOT_APPLICABLE（无 id）', withTempDir(async (directory) => {
  const write = writeTool(knowledgeStub({
    retrievalContext: () => { throw new Error('HOST_CTX_DOWN'); },
  }));
  assert.ok(write);
  const result = await write.execute(writeArgs(directory), exec) as GateEnvelope;
  assert.equal(result.ok, false);
  assert.equal(result.code, KNOWLEDGE_RETRIEVAL_UNVERIFIED);
  assert.match(result.detail ?? '', /HOST_CTX_DOWN/);
  assert.notEqual(result.retrievalGate?.status, 'NOT_APPLICABLE');
}));

test('retrievalContext 属性访问本身抛错（未声明 Proxy 语义）也按未知宿主拒绝', withTempDir(async (directory) => {
  const knowledge = knowledgeStub();
  Object.defineProperty(knowledge, 'retrievalContext', {
    get() { throw new Error('SIMULATED_CORDIS_PROXY_UNDECLARED'); },
    configurable: true,
  });
  const write = writeTool(knowledge);
  assert.ok(write);
  const result = await write.execute(writeArgs(directory), exec) as GateEnvelope;
  assert.equal(result.ok, false);
  assert.equal(result.code, KNOWLEDGE_RETRIEVAL_UNVERIFIED);
  assert.notEqual(result.retrievalGate?.status, 'NOT_APPLICABLE');
}));

test('上下文形状未知（status 非法）按 UNVERIFIED 拒绝', withTempDir(async (directory) => {
  const write = writeTool(knowledgeStub({ retrievalContext: () => ({ status: 'SOMETHING_ELSE' }) }));
  assert.ok(write);
  const result = await write.execute(writeArgs(directory), exec) as GateEnvelope;
  assert.equal(result.ok, false);
  assert.equal(result.code, KNOWLEDGE_RETRIEVAL_UNVERIFIED);
  assert.match(result.detail ?? '', /形状未知/);
}));

test('BOUND 但绑定缺失（空 runId）：无 id 时 UNVERIFIED，带自报 id 时 UNBOUND', withTempDir(async (directory) => {
  const write = writeTool(knowledgeStub({ retrievalContext: boundCtx('') }));
  assert.ok(write);
  const broken = await write.execute(writeArgs(directory), exec) as GateEnvelope;
  assert.equal(broken.ok, false);
  assert.equal(broken.code, KNOWLEDGE_RETRIEVAL_UNVERIFIED);
  assert.match(broken.detail ?? '', /绑定缺失或已失效/);
  const forged = await write.execute(writeArgs(directory, { runId: 'run-forged' }), exec) as GateEnvelope;
  assert.equal(forged.code, KNOWLEDGE_RUN_ID_UNBOUND);
}));

test('受管 0 条：REQUIRED 且账只按绑定 id 读、detail 含五主题', withTempDir(async (directory) => {
  const seen: string[] = [];
  const write = writeTool(knowledgeStub({
    retrievalContext: boundCtx('run-empty', (runId: string) => { seen.push(runId); return []; }),
  }));
  assert.ok(write);
  const result = await write.execute(writeArgs(directory, { runId: 'run-empty' }), exec) as GateEnvelope;
  assert.equal(result.ok, false);
  assert.equal(result.code, KNOWLEDGE_RETRIEVAL_REQUIRED);
  assert.deepEqual(seen, ['run-empty'], '参数 id 不得入账');
  for (const topic of REQUIRED_RETRIEVAL_TOPICS) {
    assert.ok(result.detail?.includes(topic), `detail 缺少主题 ${topic}`);
  }
}));

test('受管 ≥1 条（异步数组）：放行并透传 PASSED 回执', withTempDir(async (directory) => {
  const write = writeTool(knowledgeStub({
    retrievalContext: boundCtx('run-ok', async (runId: string) => [{ callId: 'call-1', runId }]),
  }));
  assert.ok(write);
  const result = await write.execute(writeArgs(directory, { runId: 'run-ok' }), exec) as GateEnvelope;
  assert.equal(result.preview, true);
  assert.equal(result.code, undefined);
  assert.deepEqual(result.retrievalGate, { status: 'PASSED', runId: 'run-ok', calls: 1 });
}));

test('参数 id 与绑定不一致：MISMATCH 且不读账', withTempDir(async (directory) => {
  const seen: string[] = [];
  const write = writeTool(knowledgeStub({
    retrievalContext: boundCtx('run-bound', seenOf(seen)),
  }));
  assert.ok(write);
  const result = await write.execute(writeArgs(directory, { runId: 'run-arg' }), exec) as GateEnvelope;
  assert.equal(result.ok, false);
  assert.equal(result.code, KNOWLEDGE_RUN_ID_MISMATCH);
  assert.deepEqual(seen, [], '不一致 id 不得触发任何账查询');
}));

test('参数 id 与绑定一致：仅比对，账按绑定 id 读并 PASSED', withTempDir(async (directory) => {
  const seen: string[] = [];
  const write = writeTool(knowledgeStub({
    retrievalContext: boundCtx('run-bound', seenOf(seen)),
  }));
  assert.ok(write);
  const result = await write.execute(writeArgs(directory, { runId: 'run-bound' }), exec) as GateEnvelope;
  assert.equal(result.preview, true);
  assert.deepEqual(seen, ['run-bound']);
  assert.equal(result.retrievalGate?.status, 'PASSED');
}));

test('BOUND 上下文不带 retrievalCalls 时回落知识对象同名方法（账仍按绑定 id）', withTempDir(async (directory) => {
  const seen: string[] = [];
  const write = writeTool(knowledgeStub({
    retrievalContext: boundCtx('run-fallback'),
    retrievalCalls: (runId: string) => { seen.push(runId); return [{ callId: 'call-knowledge' }]; },
  }));
  assert.ok(write);
  const result = await write.execute(writeArgs(directory), exec) as GateEnvelope;
  assert.equal(result.preview, true);
  assert.deepEqual(seen, ['run-fallback']);
  assert.equal(result.retrievalGate?.status, 'PASSED');
}));

test('BOUND 上下文与知识对象都没有 retrievalCalls：UNVERIFIED', withTempDir(async (directory) => {
  const write = writeTool(knowledgeStub({ retrievalContext: boundCtx('run-no-method') }));
  assert.ok(write);
  const result = await write.execute(writeArgs(directory), exec) as GateEnvelope;
  assert.equal(result.ok, false);
  assert.equal(result.code, KNOWLEDGE_RETRIEVAL_UNVERIFIED);
}));

test('账读取抛错：UNVERIFIED 且保留原始诊断', withTempDir(async (directory) => {
  const write = writeTool(knowledgeStub({
    retrievalContext: boundCtx('run-error', () => { throw new Error('KNOWLEDGE_SERVICE_DOWN'); }),
  }));
  assert.ok(write);
  const result = await write.execute(writeArgs(directory), exec) as GateEnvelope;
  assert.equal(result.ok, false);
  assert.equal(result.code, KNOWLEDGE_RETRIEVAL_UNVERIFIED);
  assert.match(result.detail ?? '', /KNOWLEDGE_SERVICE_DOWN/);
}));

test('账读取返回未知形状：UNVERIFIED（不静默放行）', withTempDir(async (directory) => {
  const write = writeTool(knowledgeStub({
    retrievalContext: boundCtx('run-shape', () => 'not-a-list'),
  }));
  assert.ok(write);
  const result = await write.execute(writeArgs(directory), exec) as GateEnvelope;
  assert.equal(result.ok, false);
  assert.equal(result.code, KNOWLEDGE_RETRIEVAL_UNVERIFIED);
  assert.match(result.detail ?? '', /形状无效/);
}));

test('受管 Run 内 DSH_DVP_RETRIEVAL_GATE=off 不得跳过（0 条仍 REQUIRED）', withTempDir(async (directory) => {
  const previous = process.env.DSH_DVP_RETRIEVAL_GATE;
  process.env.DSH_DVP_RETRIEVAL_GATE = 'off';
  try {
    const write = writeTool(knowledgeStub({
      retrievalContext: boundCtx('run-managed-off', () => []),
    }));
    assert.ok(write);
    const result = await write.execute(writeArgs(directory), exec) as GateEnvelope;
    assert.equal(result.ok, false);
    assert.equal(result.code, KNOWLEDGE_RETRIEVAL_REQUIRED, '受管 Run 不受 off 影响');
  } finally {
    if (previous === undefined) delete process.env.DSH_DVP_RETRIEVAL_GATE;
    else process.env.DSH_DVP_RETRIEVAL_GATE = previous;
  }
}));

test('preview 模式同样被门禁拦截，不返回预审结果', withTempDir(async (directory) => {
  const write = writeTool(knowledgeStub({
    retrievalContext: boundCtx('run-preview', () => []),
  }));
  assert.ok(write);
  const result = await write.execute(writeArgs(directory, { runId: 'run-preview' }), exec) as GateEnvelope;
  assert.equal(result.ok, false);
  assert.equal(result.code, KNOWLEDGE_RETRIEVAL_REQUIRED);
  assert.equal(result.preview, undefined);
}));

test('dm_dvp_coverage_plan：受管 0 条 REQUIRED', withTempDir(async (directory) => {
  const coverage = coverageTool(knowledgeStub({
    retrievalContext: boundCtx('run-coverage', () => []),
  }));
  assert.ok(coverage);
  const result = await coverage.execute(coverageArgs(directory, { runId: 'run-coverage' }), exec) as GateEnvelope;
  assert.equal(result.ok, false);
  assert.equal(result.code, KNOWLEDGE_RETRIEVAL_REQUIRED);
}));

test('dm_dvp_coverage_plan：宿主明示非 Run 成功回执透传 NOT_APPLICABLE', withTempDir(async (directory) => {
  const coverage = coverageTool(knowledgeStub({ retrievalContext: () => ({ status: 'NOT_APPLICABLE' }) }));
  assert.ok(coverage);
  const result = await coverage.execute(coverageArgs(directory), exec) as GateEnvelope;
  assert.equal(result.ok, true);
  assert.equal(result.retrievalGate?.status, 'NOT_APPLICABLE');
}));

test('dm_dvp_coverage_plan：非 Run 宿主携带自报 id 按 UNBOUND 拒绝', withTempDir(async (directory) => {
  const coverage = coverageTool(knowledgeStub({ retrievalContext: () => ({ status: 'NOT_APPLICABLE' }) }));
  assert.ok(coverage);
  const result = await coverage.execute(coverageArgs(directory, { runId: 'run-impersonated' }), exec) as GateEnvelope;
  assert.equal(result.ok, false);
  assert.equal(result.code, KNOWLEDGE_RUN_ID_UNBOUND);
}));
