// 学习闭环：SafeSeed 目录/清单核验、已安装验证器复现窄声明；V2.1 插件装配不再向旧库导入种子。
// 批准只来自测试注入的固定合成目录 checker（公开 createApprovedAbstractionChecker），不用旧 KnowledgeDraft。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { dvpMethodSuite } from '../src/knowledge-validators.js';
import {
  dvpSeeds, dvpKnowledgeContribution, DVP_PLUGIN_ID, DVP_SEED_TOPICS,
} from '../src/knowledge-seeds.js';
import { apply } from '../src/index.js';

const ctx = { pluginId: DVP_PLUGIN_ID };

test('validator suite cases reproduce installed helpers: positive, negative, boundary', async () => {
  for (const testCase of dvpMethodSuite.cases) {
    const actual = await dvpMethodSuite.execute({} as never, testCase);
    assert.deepEqual(actual, testCase.expected, `case ${testCase.id} mismatch`);
  }
});

test('manifest seed declarations reconcile with SafeSeed source and topic mapping', () => {
  const manifest = JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8')) as {
    taxonomy: { topics: string[] };
    seeds: Array<{ knowledgeId: string; topics: string[]; claims?: number }>;
  };
  assert.deepEqual(
    manifest.seeds.map((seed) => seed.knowledgeId).sort(),
    dvpSeeds.map((seed) => seed.knowledgeId).sort(),
  );
  const topics = new Set(manifest.taxonomy.topics);
  for (const seed of dvpSeeds) {
    const entry = manifest.seeds.find((declaredSeed) => declaredSeed.knowledgeId === seed.knowledgeId);
    assert.ok(entry, `${seed.knowledgeId} 未登记进 manifest`);
    assert.deepEqual(entry.topics, [...(DVP_SEED_TOPICS[seed.knowledgeId] ?? [])], `${seed.knowledgeId} 主题映射失谐`);
    // SafeSeed 只有一条 validationStrategy 声明；manifest claims 计数只能是 0（无验证器）或 1。
    assert.ok((entry.claims ?? 0) <= 1, `${seed.knowledgeId} claims 计数超出单条 validationStrategy`);
    for (const topic of entry.topics) assert.ok(topics.has(topic), `${seed.knowledgeId} 主题 ${topic} 未在 taxonomy 声明`);
  }
});

test('clinical standards seeds cover naming, datetime/CT and coding/visits with sources and confirmation notes', () => {
  const manifest = JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8')) as {
    taxonomy: { topics: string[] };
    seeds: Array<{ knowledgeId: string; topics: string[] }>;
  };
  assert.ok(manifest.taxonomy.topics.includes('standards'), 'taxonomy.topics 必须含 standards');
  const urls = [
    'https://www.cdisc.org/standards/foundational/sdtmig/sdtm-v3-3/html',
    'https://evs.nci.nih.gov/ftp1/CDISC/SDTM/SDTM%20Terminology.txt',
  ];
  const expected = [
    { knowledgeId: 'dm-dvp.standards.sdtm-naming', topics: ['standards', 'template'], phrases: ['2 位域代码前缀', '--TERM', '--TRT', '--TESTCD', '8 字符', 'docs/DVP-TEMPLATE-SCHEMA.md:41'] },
    { knowledgeId: 'dm-dvp.standards.iso8601-ct', topics: ['standards', 'writer', 'template'], phrases: ['ISO 8601', '部分', '可缺精度', 'NOT DONE', 'INTERSEX', 'UCUM'] },
    { knowledgeId: 'dm-dvp.standards.coding-and-visits', topics: ['standards', 'protocol', 'template'], phrases: ['VISITNUM', 'VISIT', 'AETERM', 'AEMODIFY', 'AEDECOD', 'MedDRA', 'AEBODSYS', 'CMDECOD', 'CMCLAS'] },
  ];
  assert.equal(dvpSeeds.filter((seed) => seed.knowledgeId.startsWith('dm-dvp.standards.')).length, expected.length);
  for (const item of expected) {
    const seed = dvpSeeds.find((entry) => entry.knowledgeId === item.knowledgeId);
    assert.ok(seed, `缺少标准种子 ${item.knowledgeId}`);
    assert.deepEqual([...seed.topics], item.topics);
    const manifestEntry = manifest.seeds.find((entry) => entry.knowledgeId === item.knowledgeId);
    assert.ok(manifestEntry, `manifest 缺少标准种子 ${item.knowledgeId}`);
    assert.deepEqual(manifestEntry.topics, item.topics);
    for (const phrase of item.phrases) assert.ok(seed.abstraction.method.includes(phrase), `${item.knowledgeId} 缺少 ${phrase}`);
    for (const url of urls) assert.ok(seed.abstraction.method.includes(url), `${item.knowledgeId} 缺少来源 ${url}`);
    assert.ok(seed.abstraction.limitations.some((line) => line.includes('待临床专家确认')), `${item.knowledgeId} limitations 缺少「待临床专家确认」`);
  }
  const allText = dvpSeeds.map((seed) => JSON.stringify(seed.abstraction)).join('\n');
  for (const stale of ['--TEST 是其长名', 'VISITDY', '计划访视的取值必须与 TV 定义一致', 'TV 定义一致']) {
    assert.equal(allText.includes(stale), false, `标准种子不得保留未核实陈述：${stale}`);
  }
  assert.ok(allText.includes('变量名最长 8 字符，来自 SAS V5 传输文件规则'), '已核实的 SAS V5 长度规则保留');
});

test('contribution registration validates and unregisters', () => {
  const root = mkdtempSync(join(tmpdir(), 'dvp-km-contrib-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'));
  try {
    const unregister = service.registerContribution(dvpKnowledgeContribution);
    assert.throws(() => service.registerContribution(dvpKnowledgeContribution), /ALREADY_REGISTERED/);
    unregister();
    service.registerContribution(dvpKnowledgeContribution);
  } finally { service.close(); rmSync(root, { recursive: true, force: true }); }
});

test('without a deployment checker plugin assembly still mounts and reports seedState NOT_APPLICABLE', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dvp-km-home-'));
  const previousHome = process.env.DSH_HOME;
  const tools: Array<{ name: string; execute: (args: unknown, exec: unknown) => Promise<string> }> = [];
  const cleanups: Array<() => unknown> = [];
  const makeContext = (knowledge: Record<string, unknown>) => ({
    clinicalKnowledge: knowledge,
    effect: (fn: () => unknown) => { const value = fn(); if (typeof value === 'function') cleanups.push(value as () => unknown); },
    inject: () => {},
    skills: { register: () => () => {} },
    tools: { register: (tool: { name: string; execute: (args: unknown, exec: unknown) => Promise<string> }) => { tools.push(tool); } },
  });
  try {
    process.env.DSH_HOME = home;
    const bare = new KnowledgeService(join(home, 'bare.sqlite'));
    try {
      apply(makeContext(bare as unknown as Record<string, unknown>) as never);
      const names = tools.map((tool) => tool.name);
      assert.ok(names.includes('dm_dvp_validate_rules'), '普通工具不得因种子降级而缺失');
      assert.ok(names.includes('dm_dvp_knowledge_capture'), '沉淀工具必须注册');
      assert.ok(names.includes('dm_dvp_methods'), '方法检索工具必须注册');
      assert.equal(names.includes('dm_dvp_learning_case'), false, '旧学习个案工具已删除');
      assert.equal(names.includes('dm_dvp_knowledge_validate'), false, '旧验证工具已删除');
      const status = tools.find((tool) => tool.name === 'dm_dvp_status');
      assert.ok(status, '插件装配必须完成并注册状态工具');
      const payload = (await status!.execute({}, { signal: new AbortController().signal })) as unknown as Record<string, any>;
      assert.equal(payload.knowledge.seedState.status, 'NOT_APPLICABLE');
    } finally { bare.close(); }
  } finally {
    for (const cleanup of cleanups) cleanup();
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('deployment catalogue approves exactly the installed seeds (drift requires re-review)', async () => {
  // 批准目录是部署侧数据（仓库根 knowledge-catalogue.json），平台包只提供判定机制；本用例读真实目录文件。
  const { createCatalogueChecker } = await import('@ec-clinical/platform-knowledge/catalogue');
  const catalogue = JSON.parse(
    readFileSync(new URL('../../../knowledge-catalogue.json', import.meta.url), 'utf8'),
  ) as { entries: Array<{ knowledgeId: string; digest: string; topics: string[] }> };
  const approved = catalogue.entries.filter((entry) => entry.knowledgeId.startsWith('dm-dvp.'));
  const checker = createCatalogueChecker(approved);
  // 目录必须逐条覆盖当前随包发布的种子：改正文必须同步改摘要并重新评审，否则导入被拒（失败关闭）。
  for (const seed of dvpSeeds) {
    assert.equal(
      checker(seed.abstraction, seed.topics), 'ALLOW',
      `seed ${seed.knowledgeId} is not in the reviewed deployment catalogue`,
    );
  }
  assert.deepEqual(
    approved.map((entry) => entry.knowledgeId).sort(),
    dvpSeeds.map((seed) => seed.knowledgeId).sort(),
  );
  const first = dvpSeeds[0];
  const tampered = { ...first.abstraction, method: `${first.abstraction.method}（未评审改动）` };
  assert.equal(checker(tampered, first.topics), 'REJECT');
  assert.equal(checker(first.abstraction, ['template']), 'REJECT');
});
