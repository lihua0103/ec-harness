// dm-viz 统一知识链业务 E2E（合成数据）：统一知识库写入（ingestExperience / unifiedCaptureSafeAbstract）
// → 发布 → Run 绑定 → 插件装配 → dm_viz_methods 按 Run 固定快照检索命中；未绑定 runId 结构化失败。
// 不依赖旧学习个案 API（learningCaseOpen / captureSafeAbstract / validate 等）；全部夹具为合成数据，不指向任何真实项目。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { apply } from '../src/index.js';
import { VIZ_PLUGIN_ID } from '../src/knowledge-seeds.js';

interface Tool {
  name: string;
  parameters: { properties: Record<string, unknown>; required: string[] };
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

function mountTools(service: KnowledgeService): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const context = {
    clinicalKnowledge: service,
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: { register: (tool: Tool) => { tools.set(tool.name, tool); } },
  };
  apply(context as unknown as Context);
  return tools;
}

const CAPTURE_ABSTRACTION = {
  applicability: ['合成 E2E：图表选型与配置交付场景'],
  method: '合成方法：按数据形状与表达意图从图型目录确定性选型',
  validationStrategy: '合成 E2E 验证声明：选型不把类别列当作数值轴',
  limitations: ['仅合成夹具；不指向任何真实项目或数据'],
  syntheticCases: [{ input: '合成输入 A', expected: '合成输出 A' }],
  version: '1.0.0',
};

test('统一链 E2E：写入→发布→Run 绑定→dm_viz_methods 固定快照命中；未绑定 runId 结构化失败', async () => {
  const root = mkdtempSync(join(tmpdir(), 'viz-uk-e2e-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const runtime = service.sharedUnifiedRuntime({ orgId: 'default', region: 'default' });
    const ingested = runtime.ingestExperience({
      trigger: 'HUMAN_BETTER_PRACTICE',
      originPluginId: VIZ_PLUGIN_ID,
      knowledgeType: 'METHOD',
      scopeCategory: 'GENERAL',
      knowledgeId: 'dm-viz.e2e.selection',
      topics: ['selection'],
      applicability: { scenarioFamilies: ['any'] },
      fiveElements: {
        conclusion: '合成 E2E：图表选型按意图映射图型',
        reason: '合成原因：列类型已知时选型才确定',
        method: '合成方法：按数据形状与表达意图从图型目录确定性选型',
        applicability: ['合成适用条件：数值列与类别列已确认'],
        counterexample: ['合成反例：把类别列当作数值轴'],
      },
      source: { type: 'HUMAN_EXPERT', pointer: 'review:e2e', registeredBy: 'reviewer-1' },
    });
    assert.equal(ingested.status, 'INGESTED');
    const stored = ingested.entry;
    assert.ok(stored, 'INGESTED 必带条目');

    const captureInput = {
      schemaVersion: 1 as const,
      idempotencyKey: '22222222-2222-4222-8222-222222222222',
      abstraction: structuredClone(CAPTURE_ABSTRACTION),
      title: '合成 E2E 图表选型方法',
      topics: ['selection'],
    };
    const captured = service.unifiedCaptureSafeAbstract({ pluginId: VIZ_PLUGIN_ID, projectId: 'P-E2E' }, captureInput);
    assert.equal(captured.status, 'DELIVERED');
    if (captured.status !== 'DELIVERED') throw new Error('UNREACHABLE');
    assert.equal(captured.duplicate, false, '首次提交非重复');
    const replay = service.unifiedCaptureSafeAbstract(
      { pluginId: VIZ_PLUGIN_ID, projectId: 'P-E2E' },
      structuredClone(captureInput),
    );
    assert.equal(replay.status, 'DELIVERED');
    if (replay.status !== 'DELIVERED') throw new Error('UNREACHABLE');
    assert.equal(replay.duplicate, true, '同一幂等键重复提交幂等返回');
    assert.equal(replay.knowledgeId, captured.knowledgeId, '重复提交返回同一知识 ID');

    runtime.publishRelease();
    runtime.bindTask({
      runId: 'run-viz-e2e',
      pluginId: VIZ_PLUGIN_ID,
      scenario: 'viz.produce',
      authorizedProjectIds: ['P-E2E'],
    });

    const tools = mountTools(service);
    const methods = tools.get('dm_viz_methods');
    assert.ok(methods, '插件装配必须注册 dm_viz_methods');
    const result = await methods.execute(
      { topic: 'selection', runId: 'run-viz-e2e' },
      { signal: new AbortController().signal },
    ) as Record<string, any>;
    assert.equal(result.retrieval, 'PINNED_SNAPSHOT');
    assert.equal(result.adapter, 'unified', '方法工具读统一知识库适配层');
    assert.ok(
      result.items.some((item: any) => item.knowledgeId === stored.knowledgeId
        && item.revision === stored.revision && item.contentDigest === stored.contentDigest),
      '返回结果含刚写入的 knowledgeId',
    );

    const unbound = await methods.execute(
      { topic: 'selection', runId: 'run-viz-unbound' },
      { signal: new AbortController().signal },
    ) as Record<string, any>;
    assert.equal(unbound.ok, false);
    assert.equal(unbound.retrieval, 'PINNED_SNAPSHOT');
    assert.equal(unbound.code, 'KNOWLEDGE_RUN_BINDING_UNAVAILABLE', '未绑定 runId 结构化失败，不回落活库');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('dm_viz_knowledge_capture 新 schema：title/topics 必填并透传，未知主题整条拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'viz-uk-capture-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const tools = mountTools(service);
    assert.equal(tools.get('dm_viz_knowledge_events'), undefined, '旧库 events 工具已删除');
    assert.equal(tools.get('dm_viz_knowledge_validate'), undefined, '旧库 validate 工具已删除');
    const capture = tools.get('dm_viz_knowledge_capture');
    assert.ok(capture, '插件装配必须注册 dm_viz_knowledge_capture');
    for (const key of ['title', 'topics', 'projectId']) {
      assert.ok(capture.parameters.required.includes(key), `${key} must be required`);
    }
    assert.equal(capture.parameters.properties.sourceCaseId, undefined, 'sourceCaseId 参数已删除');
    const arg = {
      projectId: 'P-E2E',
      schemaVersion: 1,
      idempotencyKey: '33333333-3333-4333-8333-333333333333',
      applicability: ['合成适用条件'],
      method: '合成方法：按数据形状与表达意图选型',
      validationStrategy: '合成验证声明',
      limitations: ['合成边界'],
      syntheticCases: [{ input: '合成输入', expected: '合成预期' }],
      version: '1.0.0',
      title: '合成捕获标题',
      topics: ['selection'],
    };
    const delivered = await capture.execute(arg, { signal: new AbortController().signal }) as Record<string, any>;
    assert.equal(delivered.status, 'DELIVERED');
    assert.match(String(delivered.knowledgeId), /^uk-/);
    const duplicate = await capture.execute(arg, { signal: new AbortController().signal }) as Record<string, any>;
    assert.equal(duplicate.status, 'DELIVERED');
    assert.equal(duplicate.duplicate, true, '同一幂等键重复提交幂等返回');
    const unknownTopic = await capture.execute(
      { ...arg, idempotencyKey: '44444444-4444-4444-8444-444444444444', topics: ['no-such-topic'] },
      { signal: new AbortController().signal },
    ) as Record<string, any>;
    assert.equal(unknownTopic.status, 'NO_OUTPUT', '未知主题整条拒绝');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
