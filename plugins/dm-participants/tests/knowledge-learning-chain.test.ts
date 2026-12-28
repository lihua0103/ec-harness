// dm-participants 统一知识链业务 E2E（合成数据）：统一知识库写入（ingestExperience / unifiedCaptureSafeAbstract）
// → 发布 → Run 绑定 → 插件装配 → pt_viz_methods 按 Run 固定快照检索命中；未绑定 runId 结构化失败。
// 不依赖旧学习个案 API（learningCaseOpen / captureSafeAbstract / validate 等）；全部夹具为合成数据，不指向任何真实项目。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { apply } from '../src/index.js';
import { PT_PLUGIN_ID } from '../src/knowledge-seeds.js';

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
  applicability: ['合成 E2E：设计稿配对与配置验收场景'],
  method: '合成方法：按图表语义逐图配对并核对验收证据',
  validationStrategy: '合成 E2E 验证声明：配对验收按语义逐图核对',
  limitations: ['仅合成夹具；不指向任何真实项目或数据'],
  syntheticCases: [{ input: '合成输入 A', expected: '合成输出 A' }],
  version: '1.0.0',
};

test('统一链 E2E：写入→发布→Run 绑定→pt_viz_methods 固定快照命中；未绑定 runId 结构化失败', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pt-uk-e2e-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const runtime = service.sharedUnifiedRuntime({ orgId: 'default', region: 'default' });
    const ingested = runtime.ingestExperience({
      trigger: 'HUMAN_BETTER_PRACTICE',
      originPluginId: PT_PLUGIN_ID,
      knowledgeType: 'METHOD',
      scopeCategory: 'GENERAL',
      knowledgeId: 'dm-participants.e2e.pairing',
      topics: ['pairing'],
      applicability: { scenarioFamilies: ['any'] },
      fiveElements: {
        conclusion: '合成 E2E：配对验收按图表语义逐图核对',
        reason: '合成原因：语义配对先于位置配对',
        method: '合成方法：按图表语义逐图配对并核对验收证据',
        applicability: ['合成适用条件：设计稿为自包含图表块'],
        counterexample: ['合成反例：未配对成功的图不得视为通过'],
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
      title: '合成 E2E 参与者配对方法',
      topics: ['pairing'],
    };
    const captured = service.unifiedCaptureSafeAbstract({ pluginId: PT_PLUGIN_ID, projectId: 'P-E2E' }, captureInput);
    assert.equal(captured.status, 'DELIVERED');
    if (captured.status !== 'DELIVERED') throw new Error('UNREACHABLE');
    assert.equal(captured.duplicate, false, '首次提交非重复');
    const replay = service.unifiedCaptureSafeAbstract(
      { pluginId: PT_PLUGIN_ID, projectId: 'P-E2E' },
      structuredClone(captureInput),
    );
    assert.equal(replay.status, 'DELIVERED');
    if (replay.status !== 'DELIVERED') throw new Error('UNREACHABLE');
    assert.equal(replay.duplicate, true, '同一幂等键重复提交幂等返回');
    assert.equal(replay.knowledgeId, captured.knowledgeId, '重复提交返回同一知识 ID');

    runtime.publishRelease();
    runtime.bindTask({
      runId: 'run-pt-e2e',
      pluginId: PT_PLUGIN_ID,
      scenario: 'participants.produce',
      authorizedProjectIds: ['P-E2E'],
    });

    const tools = mountTools(service);
    const methods = tools.get('pt_viz_methods');
    assert.ok(methods, '插件装配必须注册 pt_viz_methods');
    const result = await methods.execute(
      { topic: 'pairing', runId: 'run-pt-e2e' },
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
      { topic: 'pairing', runId: 'run-pt-unbound' },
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

test('pt_viz_knowledge_capture 新 schema：title/topics 必填并透传，未知主题整条拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pt-uk-capture-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const tools = mountTools(service);
    assert.equal(tools.get('pt_viz_knowledge_events'), undefined, '旧库 events 工具已删除');
    assert.equal(tools.get('pt_viz_knowledge_validate'), undefined, '旧库 validate 工具已删除');
    const capture = tools.get('pt_viz_knowledge_capture');
    assert.ok(capture, '插件装配必须注册 pt_viz_knowledge_capture');
    for (const key of ['title', 'topics', 'projectId']) {
      assert.ok(capture.parameters.required.includes(key), `${key} must be required`);
    }
    assert.equal(capture.parameters.properties.sourceCaseId, undefined, 'sourceCaseId 参数已删除');
    const arg = {
      projectId: 'P-E2E',
      schemaVersion: 1,
      idempotencyKey: '33333333-3333-4333-8333-333333333333',
      applicability: ['合成适用条件'],
      method: '合成方法：按图表语义逐图配对',
      validationStrategy: '合成验证声明',
      limitations: ['合成边界'],
      syntheticCases: [{ input: '合成输入', expected: '合成预期' }],
      version: '1.0.0',
      title: '合成捕获标题',
      topics: ['pairing'],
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
