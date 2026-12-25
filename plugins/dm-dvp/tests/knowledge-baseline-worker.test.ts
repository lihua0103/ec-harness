/** 真实 worker 装配集成：platform-knowledge cordis 装配出的插件知识对象 + dm-dvp 插件基线校验。
 *  - 人工基线模板登记在 run 绑定租户 (dm-dvp, default, default) → capture 基线校验通过；
 *  - 只登记到别的租户 → DIFF_BASELINE_NOT_DELIVERED；
 *  - 知识对象没有 templateBySha → DIFF_BASELINE_UNVERIFIABLE。
 *  全部合成数据与临时存储，不使用 mock 知识对象。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { apply as applyKnowledge } from '@ec-clinical/platform-knowledge/cordis';
import { digest } from '@ec-clinical/platform-knowledge/schema';
import { apply as applyPlugin, DVP_PLUGIN_ID } from '../src/index.ts';
import { setRoleReasoningValidatorForTests } from '../src/knowledge-reasoning-bridge.js';

const RUN = 'run-worker-baseline';
const PROJECT = 'P-1';
// 真实 worker 装配使用 PG 权威库：仅在隔离 PG 运行器内执行，普通直接运行显式跳过，绝不连共享 PG。
const PG_SKIP_REASON = process.env.EC_TEST_PG_RUN ? false : '隔离 PG 运行器未启用（EC_TEST_PG_RUN 缺失）：worker 基线集成显式跳过';
const BASELINE_BYTES = Buffer.from('synthetic delivered DVP baseline workbook for worker test');
const BASELINE_SHA = createHash('sha256').update(BASELINE_BYTES).digest('hex');
const exec = { signal: new AbortController().signal };
const VALID_CAPTURE = {
  schemaVersion: 1,
  idempotencyKey: '33333333-3333-4333-8333-333333333333',
  applicability: ['适用于存在访视集合与字段属性映射的通用场景'],
  method: '若目标字段在源规则中配置为必填且存在缺失值或未来日期判定，则应先核对 ALS 字段属性、表单归属与访视适用范围，再按统一模板列位映射生成检查行，避免因列位错配造成重复规则或漏检。',
  validationStrategy: 'dm-dvp.firewhen.dialect',
  limitations: ['不适用于无模板列位映射的临时表结构'],
  syntheticCases: [{ input: 'a > b', expected: 'fire when a > b' }],
  version: '1.0.0',
  title: '字段级必填与未来日期列位映射',
  topics: ['field-level-column-mapping'],
};

interface Tool { execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }
interface Fixture {
  tools: Map<string, Tool>;
  service: any;
  cleanup: () => void;
}

const workerContext = (over: Record<string, unknown> = {}) => ({
  pluginId: DVP_PLUGIN_ID,
  projectId: PROJECT,
  ...over,
});

function workerFixture(t: { after: (fn: () => void) => void }, options: { hideTemplateBySha?: boolean } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'dvp-baseline-worker-'));
  const previousHome = process.env.DSH_HOME;
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.DSH_HOME = root;
  process.env.NODE_ENV = 'test';
  const bindingPath = join(root, 'knowledge-binding.json');
  const context = workerContext();
  const records: unknown[] = [];
  writeFileSync(bindingPath, JSON.stringify({
    runId: RUN,
    context,
    snapshotDigest: digest({ context, records }),
    records,
    expiresAt: '2099-01-01T00:00:00.000Z',
  }));
  const provided = new Map<string, unknown>([['clinicalKnowledgeSafetyChecker', () => 'ALLOW']]);
  const disposers: Array<() => void> = [];
  const knowledgeCtx = {
    get: (name: string) => provided.get(name),
    provide: (name: string, value: unknown) => provided.set(name, value),
    effect: (fn: () => (() => void) | void) => {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    tools: { register: () => {} },
  };
  applyKnowledge(knowledgeCtx as unknown as Context, {
    storePath: join(root, 'knowledge.sqlite'),
    runBindingFile: bindingPath,
    reviewTools: false,
    scopes: [{ pluginId: DVP_PLUGIN_ID, orgId: 'default', region: 'default', projectIds: [PROJECT] }],
  });
  const service = provided.get('clinicalKnowledge');
  assert.ok(service, '真实 worker 装配必须提供 clinicalKnowledge');
  const exposed = options.hideTemplateBySha === true
    ? new Proxy(service as object, {
      get(target, property) {
        if (property === 'templateBySha') return undefined;
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    })
    : service;
  const tools = new Map<string, Tool>();
  const pluginCtx = {
    clinicalKnowledge: exposed,
    get: (name: string) => (name === 'clinicalKnowledge' ? exposed : undefined),
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: { register: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); } },
  };
  applyPlugin(pluginCtx as unknown as Context);
  const cleanup = () => {
    for (const dispose of disposers.reverse()) {
      try { dispose(); } catch { /* 关闭失败不掩盖断言 */ }
    }
    try { (service as { close?: () => void }).close?.(); } catch { /* 已关闭时忽略 */ }
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  t.after(cleanup);
  return { tools, service, cleanup };
}

function captureWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-baseline-ws-'));
  mkdirSync(join(dir, 'diff'), { recursive: true });
  const generatedBytes = Buffer.from('synthetic generated workbook for baseline worker test');
  writeFileSync(join(dir, 'diff', 'generated.bin'), generatedBytes);
  writeFileSync(join(dir, 'diff', 'baseline.xlsx'), 'synthetic baseline placeholder');
  writeFileSync(join(dir, 'diff', 'round-diff.json'), JSON.stringify({
    schemaVersion: 1,
    kind: 'dvp-round-diff',
    roundId: 'R-worker',
    runId: RUN,
    baseline: { path: 'diff/baseline.xlsx', sha256: BASELINE_SHA },
    generated: {
      path: 'diff/generated.bin',
      sha256: createHash('sha256').update(generatedBytes).digest('hex'),
    },
    pages: [{ page: 'EditChecks', baselineRows: 10, generatedRows: 10, matched: 8, differing: 2 }],
    attribution: { t1: 0, t2: 2, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 },
  }));
  return { dir, relPath: 'diff/round-diff.json', cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const registerBaseline = (service: any, orgId: string, region: string) => {
  service.templateRegister(
    { actorId: 'operator:local-workbench', kind: 'operator', orgId, region },
    {
      pluginId: DVP_PLUGIN_ID,
      assetBase64: BASELINE_BYTES.toString('base64'),
      sha256: BASELINE_SHA,
      sourceProject: 'SYN-001',
    },
  );
};

const openPendingCase = (service: any): string => {
  const opened = service.learningCaseOpen(
    { pluginId: DVP_PLUGIN_ID, projectId: PROJECT },
    {
      sourceEvent: {
        eventId: 'evt-worker-baseline',
        contributor: 'platform-control',
        projectionVersion: '1',
        kind: 'run.failed',
        runId: RUN,
      },
      hypothesisKey: 'PENDING_ANALYSIS',
    },
  );
  return opened.case.caseId as string;
};

test('worker 装配下基线模板登记在 (dm-dvp, default, default) 时 capture 基线校验通过', { skip: PG_SKIP_REASON }, async (t) => {
  setRoleReasoningValidatorForTests(() => ({ ok: true, issues: [] }));
  const fixture = workerFixture(t);
  const workspace = captureWorkspace();
  t.after(() => { setRoleReasoningValidatorForTests(undefined); workspace.cleanup(); });
  registerBaseline(fixture.service, 'default', 'default');
  const caseId = openPendingCase(fixture.service);
  const capture = fixture.tools.get('dm_dvp_knowledge_capture');
  assert.ok(capture, 'capture 工具必须注册（非 consume 模式）');
  const result = await capture.execute({
    ...VALID_CAPTURE,
    sourceCaseId: caseId,
    projectId: PROJECT,
    directory: workspace.dir,
    diffManifestPath: workspace.relPath,
  }, exec);
  assert.notEqual(result.ok, false, JSON.stringify(result));
  assert.equal(result.status, 'DELIVERED', JSON.stringify(result));
});

test('worker 装配下模板只登记在别的租户时 capture 报 DIFF_BASELINE_NOT_DELIVERED', { skip: PG_SKIP_REASON }, async (t) => {
  setRoleReasoningValidatorForTests(() => ({ ok: true, issues: [] }));
  const fixture = workerFixture(t);
  const workspace = captureWorkspace();
  t.after(() => { setRoleReasoningValidatorForTests(undefined); workspace.cleanup(); });
  registerBaseline(fixture.service, 'other-org', 'other-region');
  const capture = fixture.tools.get('dm_dvp_knowledge_capture');
  assert.ok(capture);
  const result = await capture.execute({
    ...VALID_CAPTURE,
    sourceCaseId: 'case-not-needed',
    projectId: PROJECT,
    directory: workspace.dir,
    diffManifestPath: workspace.relPath,
  }, exec);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, 'DIFF_BASELINE_NOT_DELIVERED');
});

test('worker 装配出的知识对象没有 templateBySha 时 capture 报 DIFF_BASELINE_UNVERIFIABLE', { skip: PG_SKIP_REASON }, async (t) => {
  setRoleReasoningValidatorForTests(() => ({ ok: true, issues: [] }));
  const fixture = workerFixture(t, { hideTemplateBySha: true });
  const workspace = captureWorkspace();
  t.after(() => { setRoleReasoningValidatorForTests(undefined); workspace.cleanup(); });
  const capture = fixture.tools.get('dm_dvp_knowledge_capture');
  assert.ok(capture);
  const result = await capture.execute({
    ...VALID_CAPTURE,
    sourceCaseId: 'case-not-needed',
    projectId: PROJECT,
    directory: workspace.dir,
    diffManifestPath: workspace.relPath,
  }, exec);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, 'DIFF_BASELINE_UNVERIFIABLE');
});
