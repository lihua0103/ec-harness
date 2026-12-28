/** L-D 批插件侧修复验收（ADR-0005 R-01 / 技术自检收口）：
 *  - dm_dvp_methods：runId 必填；固定集合只由服务端按 Run 还原（snapshotSource=run_binding），
 *    不再接受调用方自带快照；绑定缺失返回结构化 KNOWLEDGE_RUN_BINDING_UNAVAILABLE。
 *  - V2.1：插件装配不再向旧库导入种子；dm_dvp_methods 经统一知识库适配层读取发布快照。
 *  全部用合成夹具：无真实数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { apply } from '../src/index.js';

interface Tool {
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

/** 真实 KnowledgeService + 插件装配，捕获注册的工具直呼 execute。 */
function mountTools(service: KnowledgeService): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const context = {
    clinicalKnowledge: service,
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: { register: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); } },
  };
  apply(context as unknown as Context);
  return tools;
}

const withMountedService =
  (prefix: string, run: (service: KnowledgeService, tools: Map<string, Tool>) => void | Promise<void>) => async () => {
    const root = mkdtempSync(join(tmpdir(), prefix));
    const service = new KnowledgeService(join(root, 'knowledge.sqlite'));
    try {
      await run(service, mountTools(service));
    } finally {
      service.close();
      rmSync(root, { recursive: true, force: true });
    }
  };

const exec = { signal: new AbortController().signal };

test('dm_dvp_methods without runId fails parameter validation before touching the store', withMountedService('dvp-kt-norunid-', async (_service, tools) => {
  const methods = tools.get('dm_dvp_methods');
  assert.ok(methods, 'dm_dvp_methods is registered');
  await assert.rejects(
    methods.execute({ topic: 'template' }, exec),
    (error: unknown) => error instanceof Error && error.name === 'ToolArgsError',
    'required runId must be enforced by the parameter schema',
  );
}));

test('dm_dvp_methods with an unknown runId returns the structured binding receipt', withMountedService('dvp-kt-badrunid-', async (_service, tools) => {
  const methods = tools.get('dm_dvp_methods');
  assert.ok(methods);
  const receipt = (await methods.execute({ runId: 'no-such-run' }, exec)) as { ok: boolean; code: string; detail: string };
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
  assert.match(receipt.detail, /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
}));

test('dm_dvp_methods resolves the fixed set server-side per run and labels snapshotSource=run_binding', withMountedService('dvp-kt-runbinding-', async (service, tools) => {
  const methods = tools.get('dm_dvp_methods');
  assert.ok(methods);
  // M3/D04：插件固定快照消费改读统一知识库适配层——同一 Run 绑定冻结发布快照与授权。
  const runtime = service.sharedUnifiedRuntime({ orgId: 'default', region: 'default' });
  const ingested = runtime.ingestExperience({
    trigger: 'MANUAL', originPluginId: 'dm-dvp', knowledgeType: 'METHOD', scopeCategory: 'GENERAL',
    knowledgeId: 'dm-dvp.firewhen.dialect', topics: ['check-trigger-conditions'],
    applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'] },
    fiveElements: {
      conclusion: 'firewhen 方言按页区分编程页与人读页',
      reason: '两页读者不同',
      method: '编程页写 fire when 谓词，人读页写字段中文名逻辑',
      applicability: ['逻辑列按页书写时'],
      counterexample: ['不得把 fire when 写法写进人工审阅页'],
    },
    source: { type: 'REFERENCE', pointer: 'test:synthetic-firewhen', registeredBy: 'test' },
  });
  assert.equal(ingested.status, 'INGESTED');
  runtime.publishRelease();
  runtime.bindTask({ runId: 'run-e2e', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  const result = (await methods.execute({ runId: 'run-e2e', topic: 'firewhen' }, exec)) as {
    retrieval: string;
    snapshotSource: string;
    items: Array<{ knowledgeId: string }>;
  };
  assert.equal(result.retrieval, 'PINNED_SNAPSHOT');
  assert.equal(result.snapshotSource, 'run_binding', 'fixed set must be resolved by the server from the run binding');
  assert.ok(result.items.some((item) => item.knowledgeId === 'dm-dvp.firewhen.dialect'), 'bound ACTIVE entry is returned');
}));
