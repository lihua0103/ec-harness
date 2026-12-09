// dm-viz 知识沉淀回归：SafeSeed 导入、主题可检索、manifest 与代码注册面一致。纯函数级断言。
// 批准只来自测试注入的固定合成目录 checker（公开 createApprovedAbstractionChecker），不用旧 KnowledgeDraft。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { createApprovedAbstractionChecker } from '@ec-clinical/platform-knowledge/safety';
import {
  vizSeeds,
  vizKnowledgeContribution,
  VIZ_PLUGIN_ID,
  VIZ_SEED_VERSION,
  VIZ_TOPICS,
  VIZ_SEED_TOPICS,
} from '../src/knowledge-seeds.js';
import { apply } from '../src/index.js';

const ctx = { pluginId: VIZ_PLUGIN_ID };
interface ManifestSeed { knowledgeId: string; topics: string[] }
interface ManifestEntry { tool: string; topics?: string[]; reason?: string }
interface Manifest { pluginId: string; taxonomy: { topics: string[] }; seeds: ManifestSeed[]; capabilities: ManifestEntry[]; noMethodKnowledge: ManifestEntry[] }
const manifest = JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8')) as Manifest;
/** 部署侧安装目录的测试替身：目录内容（abstraction + 独立编写的 topics）在请求之前固定，不由待测请求生成。 */
const installedCatalogueChecker = () => createApprovedAbstractionChecker(
  vizSeeds.map((seed) => ({ abstraction: seed.abstraction, topics: seed.topics })),
);
const withService = (prefix: string, run: (service: KnowledgeService) => void | Promise<void>) => async () => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: installedCatalogueChecker() });
  try { await run(service); } finally { service.close(); rmSync(root, { recursive: true, force: true }); }
};

test('viz seeds import as CANDIDATE with the installed checker and every topic resolves by keyword', withService('viz-km-', (service) => {
  service.registerContribution(vizKnowledgeContribution);
  const imported = service.importSeeds(VIZ_PLUGIN_ID, VIZ_SEED_VERSION, vizSeeds);
  assert.equal(imported.conflicts.length, 0);
  assert.equal(imported.imported, vizSeeds.length);
  for (const seed of vizSeeds) {
    const record = service.get(ctx, seed.knowledgeId);
    assert.equal(record.state, 'CANDIDATE');
    assert.deepEqual(record.claims, [seed.abstraction.validationStrategy]);
  }
  // SafeSeed 的 topics 由插件目录独立编写并参与 checker 允许键；平台 safeDraft 会把它们写入记录分面。
  for (const topic of VIZ_TOPICS) {
    const result = service.search(ctx, { states: ['CANDIDATE'], topics: [topic], limit: 100 });
    assert(result.items.length >= 1, `topic ${topic} 没有可解析的方法知识`);
    const text = service.search(ctx, { states: ['CANDIDATE'], query: topic, limit: 100 });
    assert(text.items.length >= 1, `topic ${topic} 关键词检索无结果`);
  }
  for (const seed of vizSeeds) {
    assert.deepEqual(seed.topics, [...(VIZ_SEED_TOPICS[seed.knowledgeId] ?? [])]);
    assert.deepEqual(service.get(ctx, seed.knowledgeId).topics, [...seed.topics]);
  }
  // 全文检索可命中方法正文（FTS5 trigram 路径）
  const hit = service.search(ctx, { states: ['CANDIDATE'], query: '确定性管线' });
  assert.equal(hit.total, 1);
  assert.equal(hit.items[0].knowledgeId, 'dm-viz.design.pipeline');
  // 跨插件隔离：其他插件检索不到 viz 私有知识
  assert.equal(service.search({ pluginId: 'other-plugin' }, { states: ['CANDIDATE'], query: '确定性管线' }).total, 0);
}));

test('manifest matches the registered seeds, topics and every registered business tool', () => {
  assert.equal(manifest.pluginId, VIZ_PLUGIN_ID);
  assert.deepEqual(manifest.seeds.map((entry) => entry.knowledgeId).sort(), vizSeeds.map((seed) => seed.knowledgeId).sort());
  // 代码内主题映射与 manifest 逐项一致，并覆盖 taxonomy 的每个主题。
  const seedTopics = new Set<string>();
  for (const seed of vizSeeds) {
    const declared = manifest.seeds.find((entry) => entry.knowledgeId === seed.knowledgeId);
    assert.ok(declared, `${seed.knowledgeId} 未登记进 manifest`);
    assert.deepEqual(declared.topics, [...(VIZ_SEED_TOPICS[seed.knowledgeId] ?? [])]);
    for (const topic of declared.topics) seedTopics.add(topic);
  }
  for (const topic of manifest.taxonomy.topics) assert.ok(seedTopics.has(topic), `taxonomy topic ${topic} 无种子支撑`);
  // 源码注册的工具必须全部被 manifest 覆盖（capabilities 或 noMethodKnowledge）
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const registeredTools = [...source.matchAll(/name:\s*'([a-z0-9_]+)'/g)].map((m) => m[1]);
  const mapped = new Set([
    ...manifest.capabilities.map((c) => c.tool),
    ...manifest.noMethodKnowledge.map((c) => c.tool),
  ]);
  const metaTool = (name: string) => /_knowledge_(capture|validate|events|search|get|status)$/.test(name);
  for (const tool of new Set(registeredTools)) {
    if (metaTool(tool)) continue;
    assert.ok(mapped.has(tool), `工具 ${tool} 未在 manifest capabilities/noMethodKnowledge 中声明`);
  }
});

test('missing checker fails closed before persistence; partial catalogue rejects the whole batch', () => {
  const bareRoot = mkdtempSync(join(tmpdir(), 'viz-km-bare-'));
  const bare = new KnowledgeService(join(bareRoot, 'knowledge.sqlite'));
  try {
    assert.throws(() => bare.importSeeds(VIZ_PLUGIN_ID, VIZ_SEED_VERSION, vizSeeds), /KNOWLEDGE_SAFETY_UNAVAILABLE/);
    assert.equal(bare.search(ctx, { states: ['CANDIDATE'] }).total, 0);
  } finally { bare.close(); rmSync(bareRoot, { recursive: true, force: true }); }
  const partialRoot = mkdtempSync(join(tmpdir(), 'viz-km-partial-'));
  const partial = new KnowledgeService(join(partialRoot, 'knowledge.sqlite'), {
    safetyChecker: createApprovedAbstractionChecker([{ abstraction: vizSeeds[0].abstraction, topics: vizSeeds[0].topics }]),
  });
  try {
    assert.throws(() => partial.importSeeds(VIZ_PLUGIN_ID, VIZ_SEED_VERSION, vizSeeds), /KNOWLEDGE_SAFETY_REJECTED/);
    assert.equal(partial.search(ctx, { states: ['CANDIDATE'] }).total, 0);
  } finally { partial.close(); rmSync(partialRoot, { recursive: true, force: true }); }
});

test('legacy draft capture and unapproved abstraction stay rejected', withService('viz-km-reject-', (service) => {
  assert.throws(() => service.capture(ctx, {
    knowledgeId: 'dm-viz.legacy', scope: 'plugin', pluginId: VIZ_PLUGIN_ID, kind: 'scenario_method',
    title: 'legacy', problemSignal: 'p', cause: 'c', method: 'm', scenarios: ['viz'], edc: [], topics: ['selection'],
    preconditions: ['p'], notApplicable: ['n'], counterexamples: ['c'], sources: ['s'],
  }), /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/);
  assert.throws(() => service.capture(ctx, { knowledgeId: 'dm-viz.unapproved', topics: [], cardMeta: null, abstraction: {
    applicability: ['合成未批准主题'], method: '合成未批准正文', validationStrategy: '合成未批准断言',
    limitations: ['仅合成'], syntheticCases: [{ input: 'a', expected: 'a' }], version: '1.0.0',
  } }), /KNOWLEDGE_SAFETY_REJECTED/);
}));

test('without a deployment checker plugin assembly still mounts and reports seedImport degradation', async () => {
  const tools: Array<{ name: string; execute: (args: unknown, exec: unknown) => Promise<string> }> = [];
  const cleanups: Array<() => unknown> = [];
  const makeContext = (knowledge: Record<string, unknown>) => ({
    clinicalKnowledge: knowledge,
    effect: (fn: () => unknown) => { const value = fn(); if (typeof value === 'function') cleanups.push(value as () => unknown); },
    skills: { register: () => () => {} },
    tools: { register: (tool: { name: string; execute: (args: unknown, exec: unknown) => Promise<string> }) => { tools.push(tool); } },
  });
  const search = () => ({ items: [], total: 0 });
  try {
    // 无 checker 的真实服务：importSeeds 失败关闭，方法工具仍可调用并如实回报 seedImport。
    const bareRoot = mkdtempSync(join(tmpdir(), 'viz-km-host-'));
    const bare = new KnowledgeService(join(bareRoot, 'knowledge.sqlite'));
    try {
      apply(makeContext(bare as unknown as Record<string, unknown>) as never);
      const methods = tools.find((tool) => tool.name === 'dm_viz_methods');
      assert.ok(methods, '插件装配必须完成并注册方法工具');
      const payload = (await methods!.execute({ topic: 'selection', runId: '   ' }, {})) as unknown as Record<string, any>;
      assert.equal(payload.seedImport.error, 'KNOWLEDGE_SAFETY_UNAVAILABLE');
      // H02-05/REG-06：受管消费必须 runId——省略即结构化拒绝（retrieval=NONE），不回落活库。
      assert.equal(payload.retrieval, 'NONE');
      assert.equal(payload.code, 'KNOWLEDGE_RUN_ID_REQUIRED');
      const parameters = (methods as unknown as { parameters: { properties: Record<string, unknown>; required: string[] } }).parameters;
      assert.ok(parameters.required.includes('runId'), 'dm_viz_methods.runId must be required');
      // 给出 runId 才会接入 Run 固定快照；未知 Run 失败关闭（结构化 KNOWLEDGE_* 码），且不回落活库。
      const pinnedFail = (await methods!.execute({ topic: 'selection', runId: 'run-missing' }, {})) as unknown as Record<string, any>;
      assert.equal(pinnedFail.ok, false);
      assert.match(String(pinnedFail.code), /^KNOWLEDGE_/);
      assert.equal(pinnedFail.retrieval, 'PINNED_SNAPSHOT', '失败也不得回落为 LIVE');
      assert.ok(tools.some((tool) => tool.name === 'dm_viz_build'), '普通工具不得因种子降级而缺失');
    } finally { bare.close(); rmSync(bareRoot, { recursive: true, force: true }); }
    // 安装 checker：同一装配路径成功导入。
    tools.length = 0; cleanups.length = 0;
    const installedRoot = mkdtempSync(join(tmpdir(), 'viz-km-host-ok-'));
    const installed = new KnowledgeService(join(installedRoot, 'knowledge.sqlite'), { safetyChecker: installedCatalogueChecker() });
    try {
      apply(makeContext({
        registerContribution: installed.registerContribution.bind(installed),
        registerAgentManifest: installed.registerAgentManifest.bind(installed),
        importSeeds: installed.importSeeds.bind(installed),
        search,
      }) as never);
      const methods = tools.find((tool) => tool.name === 'dm_viz_methods');
      const payload = (await methods!.execute({ topic: 'selection', runId: '   ' }, {})) as unknown as Record<string, any>;
      assert.equal(payload.seedImport.result.imported, vizSeeds.length);
    } finally { installed.close(); rmSync(installedRoot, { recursive: true, force: true }); }
  } finally { for (const cleanup of cleanups) cleanup(); }
});
