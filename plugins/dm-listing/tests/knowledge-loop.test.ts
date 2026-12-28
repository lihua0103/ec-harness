// V2.1 统一知识闭环（插件侧）：验证套件用例可复现、随包目录主题一致、
// 插件装配不依赖部署 checker 且旧种子导入标记为 NOT_APPLICABLE、捕获工具写入统一库后可发布检索。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { listingMethodSuite, listingMethodSuites } from '../src/knowledge-validators.ts';
import {
  listingSeeds, LISTING_PLUGIN_ID, LISTING_SEED_VERSION, LISTING_SEED_TOPICS,
} from '../src/knowledge-seeds.ts';
import { apply, LISTING_UNIFIED_TOPICS } from '../src/index.ts';

interface Tool {
  name?: string;
  execute: (args: unknown, exec: unknown) => Promise<Record<string, any>>;
}

const manifest = JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8')) as {
  taxonomy: { topics: string[] };
  seeds: Array<{ knowledgeId: string; topics: string[] }>;
};

const mountTools = (service: KnowledgeService): Map<string, Tool> => {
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
};

const execOf = () => ({ signal: new AbortController().signal });

test('validator suite cases reproduce installed helpers: positive, negative, boundary', async () => {
  for (const testCase of listingMethodSuite.cases) {
    const actual = await listingMethodSuite.execute({} as never, testCase);
    assert.deepEqual(actual, testCase.expected, `case ${testCase.id} 不匹配`);
  }
});

test('manifest taxonomy topics and seed topics stay aligned with shipped constants', () => {
  const expectedTopics = [
    'manual', 'medical', 'row-logic', 'output-qc', 'intake',
    'als', 'sas', 'runtime', 'pk', 'pk-be', 'pk-sad-mad',
  ];
  assert.deepEqual([...LISTING_UNIFIED_TOPICS], expectedTopics);
  assert.deepEqual([...manifest.taxonomy.topics], expectedTopics);
  for (const seed of listingSeeds) {
    assert.deepEqual(seed.topics, [...(LISTING_SEED_TOPICS[seed.knowledgeId] ?? [])]);
    const declared = manifest.seeds.find((entry) => entry.knowledgeId === seed.knowledgeId);
    assert.ok(declared, `${seed.knowledgeId} 未登记进 manifest`);
    assert.deepEqual(declared!.topics, [...seed.topics]);
  }
  assert.equal(listingMethodSuites.length, 2);
});

test('plugin assembly mounts without a deployment checker and reports V2.1 seed state as NOT_APPLICABLE', async () => {
  const root = mkdtempSync(join(tmpdir(), 'listing-uk-assembly-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const tools = mountTools(service);
    assert.ok(tools.get('dm_listing_status'), '状态工具必须在装配后注册');
    assert.ok(tools.get('dm_listing_knowledge_capture'), '统一捕获工具必须注册');
    assert.ok(tools.get('dm_listing_list_tasks'), '普通工具不得因知识装配而缺失');
    assert.equal(tools.get('dm_listing_knowledge_validate'), undefined);
    assert.equal(tools.get('dm_listing_knowledge_events'), undefined);
    const status = await tools.get('dm_listing_status')!.execute({}, execOf());
    assert.deepEqual(status.seedState, { version: LISTING_SEED_VERSION, status: 'NOT_APPLICABLE' });
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('tool capture writes unified shared knowledge usable after publish + bind', async () => {
  const root = mkdtempSync(join(tmpdir(), 'listing-uk-loop-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const tools = mountTools(service);
    const capture = tools.get('dm_listing_knowledge_capture');
    const scenario = tools.get('dm_listing_scenario_methods');
    assert.ok(capture && scenario);
    const result = await capture.execute({
      schemaVersion: 1,
      idempotencyKey: '77777777-7777-4777-8777-777777777777',
      applicability: ['合成适用前提：统一捕获闭环'],
      method: '合成方法正文：先确认摄入结构件，再执行并保持交付顺序。',
      validationStrategy: '合成窄声明可在固定用例下复现',
      limitations: ['只覆盖合成用例，不替代当前结构件'],
      syntheticCases: [{ input: 'SYN-C.zip', expected: '候选依次为 SYN-C.zip、SYN-C' }],
      version: '1.0.0',
      projectId: 'P-LOOP-1',
      title: '摄入结构件核对判据',
      topics: ['intake', 'runtime'],
    }, execOf());
    assert.equal(result.status, 'DELIVERED', JSON.stringify(result));
    const runtime = service.sharedUnifiedRuntime({ orgId: 'default', region: 'default' });
    runtime.publishRelease();
    runtime.bindTask({
      runId: 'run-listing-loop',
      pluginId: LISTING_PLUGIN_ID,
      scenario: 'intake',
      authorizedProjectIds: ['P-LOOP-1'],
    });
    const page = await scenario.execute({ topic: 'intake', runId: 'run-listing-loop' }, execOf());
    assert.equal(page.adapter, 'unified');
    assert.equal(page.retrieval, 'PINNED_SNAPSHOT');
    assert.ok(page.items.some((item: Record<string, unknown>) =>
      item.knowledgeId === result.knowledgeId
      && item.revision === result.revision
      && item.contentDigest === result.contentDigest));
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
