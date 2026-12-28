// V2.1 统一知识库集成：dm_listing_knowledge_capture 写入 shared/AUTO_INGEST 统一条目；
// 同幂等键幂等、未知主题整条拒绝；发布 + 任务绑定后经 dm_listing_*_methods 统一适配层命中。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { apply } from '../src/index.ts';

interface Tool {
  execute: (args: unknown, exec: unknown) => Promise<Record<string, any>>;
}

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

const execOf = () => ({ signal: new AbortController().signal });

const captureArgs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schemaVersion: 1,
  idempotencyKey: '11111111-1111-4111-8111-111111111111',
  applicability: ['合成适用前提：仅用于统一知识库沉淀测试'],
  method: '合成方法正文：先核对当前结构件，再按判据执行，不携带业务常量。',
  validationStrategy: '合成窄声明可在固定用例下复现',
  limitations: ['只适用于合成用例，不替代当前规格'],
  syntheticCases: [{ input: 'A,A,B', expected: 'true,true,false' }],
  version: '1.0.0',
  projectId: 'P-LISTING-1',
  title: 'Listing 合成方法判据',
  topics: ['manual'],
  ...overrides,
});

test('dm_listing_knowledge_capture writes a shared AUTO_INGEST entry into the unified library', async () => {
  const root = mkdtempSync(join(tmpdir(), 'listing-uk-capture-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const tools = mountTools(service);
    const capture = tools.get('dm_listing_knowledge_capture');
    assert.ok(capture);
    const result = await capture.execute(captureArgs(), execOf());
    assert.equal(result.status, 'DELIVERED', JSON.stringify(result));
    assert.equal(typeof result.knowledgeId, 'string');
    assert.equal(result.revision, 1);
    assert.equal(typeof result.contentDigest, 'string');
    assert.equal(result.duplicate, false);
    const runtime = service.sharedUnifiedRuntime({ orgId: 'default', region: 'default' });
    const entry = runtime.inspectEntry(result.knowledgeId);
    assert.ok(entry);
    assert.equal(entry.scope, 'shared');
    assert.equal(entry.originPluginId, 'dm-listing');
    assert.equal(entry.source.type, 'AUTO_INGEST');
    assert.deepEqual(entry.topics, ['manual-listing-methods']);
    assert.equal(entry.status, 'ACTIVE');
    // 同幂等键幂等重放：返回既有条目，不新增修订。
    const replay = await capture.execute(captureArgs(), execOf());
    assert.equal(replay.status, 'DELIVERED');
    assert.equal(replay.duplicate, true);
    assert.equal(replay.knowledgeId, result.knowledgeId);
    assert.equal(replay.revision, result.revision);
    // 其他租户不可见。
    const other = service.sharedUnifiedRuntime({ orgId: 'otherorg', region: 'default' });
    assert.equal(other.inspectEntry(result.knowledgeId), undefined);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('unknown topic rejects the whole capture without persistence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'listing-uk-unknown-topic-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const tools = mountTools(service);
    const capture = tools.get('dm_listing_knowledge_capture');
    assert.ok(capture);
    const runtime = service.sharedUnifiedRuntime({ orgId: 'default', region: 'default' });
    const before = runtime.activeEntryCount();
    const rejected = await capture.execute(captureArgs({
      idempotencyKey: '22222222-2222-4222-8222-222222222222',
      topics: ['manual', 'not-a-registered-topic'],
    }), execOf());
    assert.equal(rejected.status, 'NO_OUTPUT');
    assert.equal(rejected.code, 'KNOWLEDGE_SAFE_SHAPE_INVALID');
    assert.equal(runtime.activeEntryCount(), before, '拒绝必须整条不落库');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('publishRelease + bindTask makes captured knowledge retrievable via dm_listing_*_methods', async () => {
  const root = mkdtempSync(join(tmpdir(), 'listing-uk-retrieval-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const tools = mountTools(service);
    const capture = tools.get('dm_listing_knowledge_capture');
    const manual = tools.get('dm_listing_manual_methods');
    const scenario = tools.get('dm_listing_scenario_methods');
    assert.ok(capture && manual && scenario);
    const captured = await capture.execute(captureArgs(), execOf());
    assert.equal(captured.status, 'DELIVERED', JSON.stringify(captured));
    const runtime = service.sharedUnifiedRuntime({ orgId: 'default', region: 'default' });
    runtime.publishRelease();
    runtime.bindTask({
      runId: 'run-listing-pk',
      pluginId: 'dm-listing',
      scenario: 'manual',
      authorizedProjectIds: ['P-LISTING-1'],
    });
    const page = await scenario.execute({ topic: 'manual', runId: 'run-listing-pk' }, execOf());
    assert.equal(page.adapter, 'unified');
    assert.equal(page.retrieval, 'PINNED_SNAPSHOT');
    assert.equal(page.source, 'unified');
    assert.ok(page.items.some((item: Record<string, unknown>) =>
      item.knowledgeId === captured.knowledgeId
      && item.revision === captured.revision
      && item.contentDigest === captured.contentDigest));
    const manualPage = await manual.execute({
      headersJson: '["SUBJID","VISIT"]',
      runId: 'run-listing-pk',
    }, execOf());
    assert.equal(manualPage.adapter, 'unified');
    assert.ok(manualPage.items.some((item: Record<string, unknown>) =>
      item.knowledgeId === captured.knowledgeId));
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
