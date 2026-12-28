// V2.1 统一知识链（插件级）：统一库直接录入 + dm_listing_knowledge_capture 捕获 →
// 发布 + 任务绑定 → dm_listing_*_methods 统一适配层检索命中；
// 同幂等键幂等、未知主题整条拒绝、旧 sourceCaseId 形状拒绝、未绑定 Run 失败关闭、跨租户不可见。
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
  idempotencyKey: '33333333-3333-4333-8333-333333333333',
  applicability: ['合成适用前提：统一链测试'],
  method: '合成方法正文：按当前规格逐列核对输出并记录不适用边界。',
  validationStrategy: '合成窄声明可由固定合成用例复现',
  limitations: ['只适用于合成用例，不替代当前规格'],
  syntheticCases: [{ input: 'A,A,B', expected: '留存三行且仅标记前两行' }],
  version: '1.0.0',
  projectId: 'P-CHAIN-1',
  title: '统一链合成方法判据',
  topics: ['manual'],
  ...overrides,
});

test('unified chain: direct ingest + tool capture publish and bind into the run snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'listing-uk-chain-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const tools = mountTools(service);
    const capture = tools.get('dm_listing_knowledge_capture');
    const scenario = tools.get('dm_listing_scenario_methods');
    const manual = tools.get('dm_listing_manual_methods');
    assert.ok(capture && scenario && manual);
    const runtime = service.sharedUnifiedRuntime({ orgId: 'default', region: 'default' });
    const expert = runtime.ingestExperience({
      trigger: 'HUMAN_BETTER_PRACTICE',
      originPluginId: 'dm-listing',
      knowledgeType: 'METHOD',
      scopeCategory: 'GENERAL',
      knowledgeId: 'dm-listing.chain.manual',
      topics: ['manual'],
      applicability: { scenarioFamilies: ['manual'] },
      fiveElements: {
        conclusion: 'Manual Listing 行筛选逻辑按当前需求逐条追溯',
        reason: '行条件与输出列分别解释',
        method: '按当前规格解释范围、行逻辑与输出列，不照抄旧项目列名',
        applicability: ['Manual/Medical 批次交付时'],
        counterexample: ['不得照搬旧项目 Subject/Visit 列'],
      },
      source: { type: 'HUMAN_EXPERT', pointer: 'review:chain-listing', registeredBy: 'reviewer-chain' },
    });
    assert.equal(expert.status, 'INGESTED');
    assert.ok(expert.entry);
    const captured = await capture.execute(captureArgs(), execOf());
    assert.equal(captured.status, 'DELIVERED', JSON.stringify(captured));
    assert.equal(captured.revision, 1);
    assert.equal(captured.duplicate, false);
    // 同幂等键同内容重放：返回原条目，不新增修订。
    const replay = await capture.execute(captureArgs(), execOf());
    assert.equal(replay.status, 'DELIVERED');
    assert.equal(replay.duplicate, true);
    assert.equal(replay.knowledgeId, captured.knowledgeId);
    assert.equal(replay.contentDigest, captured.contentDigest);
    // 发布与任务绑定。
    const published = runtime.publishRelease();
    assert(published.version >= 1);
    runtime.bindTask({
      runId: 'run-listing-chain',
      pluginId: 'dm-listing',
      scenario: 'manual',
      authorizedProjectIds: ['P-CHAIN-1'],
    });
    const scenarioPage = await scenario.execute({ topic: 'manual', runId: 'run-listing-chain' }, execOf());
    assert.equal(scenarioPage.adapter, 'unified');
    assert.equal(scenarioPage.retrieval, 'PINNED_SNAPSHOT');
    for (const ref of [expert.entry, { knowledgeId: captured.knowledgeId, revision: captured.revision, contentDigest: captured.contentDigest }]) {
      assert.ok(scenarioPage.items.some((item: Record<string, unknown>) =>
        item.knowledgeId === ref.knowledgeId
        && item.revision === ref.revision
        && item.contentDigest === ref.contentDigest), `检索必须命中 ${ref.knowledgeId}`);
    }
    const manualPage = await manual.execute({ headersJson: '["SUBJID","VISIT"]', runId: 'run-listing-chain' }, execOf());
    assert.equal(manualPage.adapter, 'unified');
    assert.equal(manualPage.retrieval, 'PINNED_SNAPSHOT');
    assert.ok(manualPage.items.some((item: Record<string, unknown>) =>
      item.knowledgeId === captured.knowledgeId));
    // 跨租户不可见。
    const otherTenant = service.sharedUnifiedRuntime({ orgId: 'otherorg', region: 'eu' });
    assert.equal(otherTenant.inspectEntry(captured.knowledgeId), undefined);
    assert.equal(otherTenant.taskBinding('run-listing-chain'), undefined);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('capture shape guards reject legacy sourceCaseId and invalid title/topics', async () => {
  const root = mkdtempSync(join(tmpdir(), 'listing-uk-guard-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const tools = mountTools(service);
    const capture = tools.get('dm_listing_knowledge_capture');
    assert.ok(capture);
    const legacy = await capture.execute({ ...captureArgs(), sourceCaseId: 'case-legacy-1' }, execOf());
    assert.equal(legacy.ok, false);
    assert.equal(legacy.code, 'KNOWLEDGE_SAFE_SHAPE_INVALID');
    const noTitle = await capture.execute(captureArgs({
      idempotencyKey: '44444444-4444-4444-8444-444444444444', title: '   ',
    }), execOf());
    assert.equal(noTitle.ok, false);
    assert.equal(noTitle.code, 'KNOWLEDGE_SAFE_SHAPE_INVALID');
    const emptyTopics = await capture.execute(captureArgs({
      idempotencyKey: '55555555-5555-4555-8555-555555555555', topics: [],
    }), execOf());
    assert.equal(emptyTopics.ok, false);
    assert.equal(emptyTopics.code, 'KNOWLEDGE_SAFE_SHAPE_INVALID');
    const longTitle = await capture.execute(captureArgs({
      idempotencyKey: '66666666-6666-4666-8666-666666666666', title: '长'.repeat(201),
    }), execOf());
    assert.equal(longTitle.ok, false);
    assert.equal(longTitle.code, 'KNOWLEDGE_SAFE_SHAPE_INVALID');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('unbound run fails closed instead of falling back to the live unified library', async () => {
  const root = mkdtempSync(join(tmpdir(), 'listing-uk-unbound-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const tools = mountTools(service);
    const capture = tools.get('dm_listing_knowledge_capture');
    const scenario = tools.get('dm_listing_scenario_methods');
    assert.ok(capture && scenario);
    const captured = await capture.execute(captureArgs(), execOf());
    assert.equal(captured.status, 'DELIVERED', JSON.stringify(captured));
    const runtime = service.sharedUnifiedRuntime({ orgId: 'default', region: 'default' });
    runtime.publishRelease();
    const refused = await scenario.execute({ topic: 'manual', runId: 'run-not-bound' }, execOf());
    assert.equal(refused.retrieval, 'PINNED_SNAPSHOT');
    assert.equal(refused.ok, false);
    assert.match(String(refused.code), /^KNOWLEDGE_[A-Z_]+$/);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
