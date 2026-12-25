// 学习闭环：SafeSeed 导入 → CANDIDATE → 已安装验证器复现窄声明 → 事件读取。
// 批准只来自测试注入的固定合成目录 checker（公开 createApprovedAbstractionChecker），不用旧 KnowledgeDraft。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { createApprovedAbstractionChecker } from '@ec-clinical/platform-knowledge/safety';
import { dvpMethodSuite } from '../src/knowledge-validators.js';
import {
  dvpSeeds, dvpKnowledgeContribution, DVP_PLUGIN_ID, DVP_SEED_VERSION, DVP_SEED_TOPICS,
} from '../src/knowledge-seeds.js';
import { apply } from '../src/index.js';

const ctx = { pluginId: DVP_PLUGIN_ID };
const validator = { actorId: 'exec-1', kind: 'validator' as const };
/** 部署侧安装目录的测试替身：目录内容（abstraction + 独立编写的 topics）在请求之前固定，不由待测请求生成。 */
const installedCatalogueChecker = () => createApprovedAbstractionChecker(
  dvpSeeds.map((seed) => ({ abstraction: seed.abstraction, topics: seed.topics })),
);
const withService = (prefix: string, run: (service: KnowledgeService) => void | Promise<void>) => async () => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: installedCatalogueChecker() });
  try { await run(service); } finally { service.close(); rmSync(root, { recursive: true, force: true }); }
};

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

test('SafeSeed import succeeds with the installed checker; every seed stays CANDIDATE', withService('dvp-km-seeds-', (service) => {
  service.registerContribution(dvpKnowledgeContribution);
  service.registerValidator(DVP_PLUGIN_ID, dvpMethodSuite);
  const imported = service.importSeeds(DVP_PLUGIN_ID, DVP_SEED_VERSION, dvpSeeds);
  assert.equal(imported.conflicts.length, 0);
  assert.equal(imported.imported, dvpSeeds.length);
  assert.equal(dvpSeeds.length >= 5, true);
  for (const seed of dvpSeeds) {
    const record = service.get(ctx, seed.knowledgeId);
    assert.equal(record.state, 'CANDIDATE');
    assert.deepEqual(record.claims, [seed.abstraction.validationStrategy]);
  }
  // 套件覆盖摘要必须绑定真实导入记录，否则激活会被拒（失败关闭）。
  for (const knowledgeId of ['dm-dvp.changemark.format', 'dm-dvp.firewhen.dialect', 'dm-dvp.uat.boundaries']) {
    const coverage = dvpMethodSuite.coverage?.find((entry) => entry.knowledgeId === knowledgeId);
    assert.ok(coverage);
    assert.equal(coverage.candidateDigest, service.get(ctx, knowledgeId).contentDigest, `${knowledgeId} 摘要未绑定`);
  }
  // SafeSeed 的 topics 由插件目录独立编写并参与 checker 允许键；平台 safeDraft 会把它们写入记录分面。
  assert.ok(service.search(ctx, { states: ['CANDIDATE'], topics: ['template'] }).items.some(
    (item) => item.knowledgeId === 'dm-dvp.template.discipline',
  ), 'template 分面必须命中已导入的模板种子');
  assert.ok(service.search(ctx, { states: ['CANDIDATE'], query: 'template' }).items.some(
    (item) => item.knowledgeId === 'dm-dvp.template.discipline',
  ));
  for (const seed of dvpSeeds) {
    assert.deepEqual(seed.topics, [...(DVP_SEED_TOPICS[seed.knowledgeId] ?? [])]);
    assert.deepEqual(service.get(ctx, seed.knowledgeId).topics, [...seed.topics]);
  }
}));

test('wide template method stays CANDIDATE as tool regression; narrow fire-when claims activate', withService('dvp-km-activate-', async (service) => {
  service.registerValidator(DVP_PLUGIN_ID, dvpMethodSuite);
  service.importSeeds(DVP_PLUGIN_ID, DVP_SEED_VERSION, dvpSeeds);
  // template 的宽方法正文只由工具回归覆盖：固定用例通过也不能激活。
  const template = service.get(ctx, 'dm-dvp.template.discipline');
  const unavailable = dvpMethodSuite.coverage?.find((entry) => entry.knowledgeId === template.knowledgeId);
  assert.equal(unavailable, undefined, 'template 不应声明内容覆盖');
  const templateReceipt = await service.validate(ctx, 'dm-dvp.template.discipline', template.revision, 'dm-dvp.methods-suite', validator);
  assert.equal(templateReceipt.passed, true);
  assert.equal(templateReceipt.validationScope, 'TOOL_REGRESSION_ONLY');
  assert.equal(templateReceipt.state, 'CANDIDATE');
  // firewhen 的窄声明全部被套件覆盖 → 激活并可检索。
  const firewhen = service.get(ctx, 'dm-dvp.firewhen.dialect');
  const receipt = await service.validate(ctx, 'dm-dvp.firewhen.dialect', firewhen.revision, 'dm-dvp.methods-suite', validator);
  assert.equal(receipt.passed, true);
  assert.equal(receipt.validationScope, 'CONTENT_CLAIMS');
  assert.equal(receipt.state, 'ACTIVE');
  assert.equal(service.search(ctx, { states: ['ACTIVE'], query: 'firewhen' }).total, 1);
  const events = service.events(ctx, 'dm-dvp.template.discipline');
  assert.ok(events.items.some((e) => e.operation === 'VALIDATION_SCOPE_INSUFFICIENT'));
}));

test('change-mark and UAT narrow claims activate against the installed suite', withService('dvp-km-claims-', async (service) => {
  service.registerValidator(DVP_PLUGIN_ID, dvpMethodSuite);
  service.importSeeds(DVP_PLUGIN_ID, DVP_SEED_VERSION, dvpSeeds);
  for (const [id, claim] of [
    ['dm-dvp.changemark.format', dvpSeeds.find((seed) => seed.knowledgeId === 'dm-dvp.changemark.format')!.abstraction.validationStrategy],
    ['dm-dvp.uat.boundaries', dvpSeeds.find((seed) => seed.knowledgeId === 'dm-dvp.uat.boundaries')!.abstraction.validationStrategy],
  ] as const) {
    const record = service.get(ctx, id);
    assert.deepEqual(record.claims, [claim]);
    const receipt = await service.validate(ctx, id, record.revision, 'dm-dvp.methods-suite', validator);
    assert.equal(receipt.passed, true);
    assert.equal(receipt.validationScope, 'CONTENT_CLAIMS');
    assert.equal(receipt.state, 'ACTIVE');
    assert.deepEqual(receipt.claims.uncovered, []);
  }
  assert.equal(service.search(ctx, { states: ['ACTIVE'], query: 'change-mark' }).items.some(
    (record) => record.knowledgeId === 'dm-dvp.changemark.format',
  ), true);
}));

test('missing checker fails closed; partial catalogue rejects the whole batch; stale draft binding stays inactive', async () => {
  const bareRoot = mkdtempSync(join(tmpdir(), 'dvp-km-bare-'));
  const bare = new KnowledgeService(join(bareRoot, 'knowledge.sqlite'));
  try {
    assert.throws(() => bare.importSeeds(DVP_PLUGIN_ID, DVP_SEED_VERSION, dvpSeeds), /KNOWLEDGE_SAFETY_UNAVAILABLE/);
    assert.equal(bare.search(ctx, { states: ['CANDIDATE'] }).total, 0);
  } finally { bare.close(); rmSync(bareRoot, { recursive: true, force: true }); }
  const partialRoot = mkdtempSync(join(tmpdir(), 'dvp-km-partial-'));
  const partial = new KnowledgeService(join(partialRoot, 'knowledge.sqlite'), {
    safetyChecker: createApprovedAbstractionChecker([{ abstraction: dvpSeeds[0].abstraction, topics: dvpSeeds[0].topics }]),
  });
  try {
    assert.throws(() => partial.importSeeds(DVP_PLUGIN_ID, DVP_SEED_VERSION, dvpSeeds), /KNOWLEDGE_SAFETY_REJECTED/);
    assert.equal(partial.search(ctx, { states: ['CANDIDATE'] }).total, 0);
  } finally { partial.close(); rmSync(partialRoot, { recursive: true, force: true }); }
  // 未批准的内容改写（含旧 draft 结构）一律拒绝，不进入深度持久化。
  const root = mkdtempSync(join(tmpdir(), 'dvp-km-reject-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: installedCatalogueChecker() });
  try {
    assert.throws(() => service.capture(ctx, {
      knowledgeId: 'dm-dvp.changemark.format', scope: 'plugin', pluginId: DVP_PLUGIN_ID, kind: 'scenario_method',
      title: 'legacy', problemSignal: 'p', cause: 'c', method: 'm', scenarios: ['dvp'], edc: [], topics: ['change-mark'],
      preconditions: ['p'], notApplicable: ['n'], counterexamples: ['c'], sources: ['s'],
    }), /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/);
    assert.throws(() => service.capture(ctx, { knowledgeId: 'dm-dvp.unapproved', topics: [], cardMeta: null, abstraction: {
      applicability: ['合成未批准主题'], method: '合成未批准正文', validationStrategy: '合成未批准断言',
      limitations: ['仅合成'], syntheticCases: [{ input: 'a', expected: 'a' }], version: '1.0.0',
    } }), /KNOWLEDGE_SAFETY_REJECTED/);
  } finally { service.close(); rmSync(root, { recursive: true, force: true }); }
});

test('without a deployment checker plugin assembly still mounts and reports seedState degradation', async () => {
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
      const status = tools.find((tool) => tool.name === 'dm_dvp_status');
      assert.ok(status, '插件装配必须完成并注册状态工具');
      const payload = (await status!.execute({}, { signal: new AbortController().signal })) as unknown as Record<string, any>;
      assert.equal(payload.knowledge.seedState.error, 'KNOWLEDGE_SAFETY_UNAVAILABLE');
      assert.ok(tools.some((tool) => tool.name === 'dm_dvp_validate_rules'), '普通工具不得因种子降级而缺失');
    } finally { bare.close(); }
    tools.length = 0; cleanups.length = 0;
    const installed = new KnowledgeService(join(home, 'installed.sqlite'), { safetyChecker: installedCatalogueChecker() });
    try {
      apply(makeContext(installed as unknown as Record<string, unknown>) as never);
      const status = tools.find((tool) => tool.name === 'dm_dvp_status');
      const payload = (await status!.execute({}, { signal: new AbortController().signal })) as unknown as Record<string, any>;
      assert.equal(payload.knowledge.seedState.result.imported, dvpSeeds.length);
    } finally { installed.close(); }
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
