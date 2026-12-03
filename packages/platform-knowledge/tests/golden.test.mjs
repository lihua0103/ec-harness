// KA15：知识包内独立黄金集（L01 边界之后）。不再读取任何插件的构建产物 lib 或 manifest：
// 目录/检查器/用例全部在本文件手写固定，只经 KnowledgeService 的受限种子入口写入，
// 验证 importSeeds → 检索召回 / facet / no-hit 诚实 / 跨插件隔离，以及 legacy 插件种子形状被拒绝。
//
// 明确限制：本文件只证明“知识服务 + 固定合成目录”的检索语义（包内黄金集）；
// 各业务插件自己声明的 goldenSet（plugins/*/knowledge/manifest.json）仍由各插件的
// 构建后校验负责（scripts/verify-knowledge-golden.mjs / 插件 verify），此处不导入、不代替。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, createApprovedAbstractionChecker } from '../src/index.ts';

/** 固定的合成抽象：每条由人手工编写，绝不从待测输入派生；检查器只批准这些条目。 */
const abstraction = (over) => Object.freeze({
  applicability: Object.freeze(['Synthetic golden records only']),
  method: over.method,
  validationStrategy: over.claim,
  limitations: Object.freeze(['Not a real clinical rule']),
  syntheticCases: Object.freeze([Object.freeze({ input: over.input, expected: over.input })]),
  version: over.version ?? '1.0.0',
});

const ALPHA_MAP = abstraction({
  method: 'Map synthetic EDC fields onto the synthetic schema map',
  claim: 'claim alphamap schema',
  input: 'alpha-row',
});
const BETA_LIST = abstraction({
  method: 'Check synthetic listing rows against the synthetic schema list',
  claim: 'claim betalist rows',
  input: 'beta-row',
});
const GAMMA_REPORT = abstraction({
  method: 'Render the synthetic report table for golden checks',
  claim: 'claim gammarep table',
  input: 'gamma-row',
});

/** 审定的安装目录：抽象 + 它的 facet topics 一起构成允许列表键（精确列表，不是脱敏检测器）。 */
const CATALOGUE = Object.freeze([
  Object.freeze({ abstraction: ALPHA_MAP, topics: Object.freeze(['schema.mapping']) }),
  Object.freeze({ abstraction: BETA_LIST, topics: Object.freeze(['listing.check']) }),
  Object.freeze({ abstraction: GAMMA_REPORT, topics: Object.freeze(['report.render']) }),
]);
const checker = createApprovedAbstractionChecker(CATALOGUE);

/** 固定合成种子：只按名字挑选目录条目，调用方拿不到目录本体。
 *  KT-1 起种子必须显式声明 cardMeta：这里一律 null（非场景判定卡）。 */
const seed = (knowledgeId, entry, topics) => ({
  knowledgeId,
  topics: [...topics],
  cardMeta: null,
  abstraction: structuredClone(entry),
});
const ALPHA = () => seed('golden.map.schema', ALPHA_MAP, ['schema.mapping']);
const BETA = () => seed('golden.map.listing', BETA_LIST, ['listing.check']);
const GAMMA = () => seed('golden.report.render', GAMMA_REPORT, ['report.render']);

const A = { pluginId: 'golden-a' };
const B = { pluginId: 'golden-b' };
const CANDIDATE = ['CANDIDATE'];
const ids = (result) => result.items.map((item) => item.knowledgeId).sort();

test('KA15 golden：受限种子导入后按 query/facet 召回，no-hit 诚实，跨插件隔离', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-golden-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: checker });
  try {
    // 两个插件各自导入固定合成种子（CANDIDATE，未激活——检索必须如实按状态过滤）。
    const importedA = service.importSeeds('golden-a', '1', [ALPHA(), BETA()]);
    assert.equal(importedA.imported, 2);
    assert.deepEqual(importedA.conflicts, []);
    assert.equal(service.importSeeds('golden-b', '1', [GAMMA()]).imported, 1);
    assert.equal(service.search(A, { states: CANDIDATE, limit: 100 }).total, 2);
    assert.equal(service.search(B, { states: CANDIDATE, limit: 100 }).total, 1);

    // query 召回：每个 probe 只命中它自己的条目。
    assert.deepEqual(ids(service.search(A, { query: 'alphamap', states: CANDIDATE })), ['golden.map.schema']);
    assert.deepEqual(ids(service.search(A, { query: 'betalist', states: CANDIDATE })), ['golden.map.listing']);
    assert.deepEqual(ids(service.search(B, { query: 'gammarep', states: CANDIDATE })), ['golden.report.render']);

    // facet 召回：审定 topics 进入记录并参与检索；未审定 facet 不得“近似命中”。
    assert.deepEqual(ids(service.search(A, { topics: ['schema.mapping'], states: CANDIDATE })), ['golden.map.schema']);
    assert.deepEqual(ids(service.search(A, { topics: ['listing.check'], states: CANDIDATE })), ['golden.map.listing']);
    assert.equal(service.search(A, { topics: ['schema.unknown'], states: CANDIDATE }).total, 0);

    // noHitHonesty：不存在的词必须返回 0，绝不回落到“最新 N 条”。
    assert.equal(service.search(A, { query: 'zzzz-no-such-golden-term', states: CANDIDATE }).total, 0);
    // 状态诚实：种子尚未激活，默认 ACTIVE 检索不得把它们当作可用知识。
    assert.equal(service.search(A, { query: 'alphamap' }).total, 0);

    // crossScopeLeak：另一个插件看不到本插件私有知识（query 与 facet 两个维度）。
    assert.equal(service.search(B, { query: 'alphamap', states: CANDIDATE }).total, 0);
    assert.equal(service.search(A, { query: 'gammarep', states: CANDIDATE }).total, 0);
    assert.equal(service.search(B, { topics: ['schema.mapping'], states: CANDIDATE }).total, 0);

    // 幂等重放：同版本同种子不重复导入，也不改写固定集合。
    assert.equal(service.importSeeds('golden-a', '1', [ALPHA(), BETA()]).imported, 0);
    assert.equal(service.search(A, { states: CANDIDATE, limit: 100 }).total, 2);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KA15 golden：legacy 插件种子形状与未审定目录条目一律失败关闭、不落库', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-golden-reject-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: checker });
  try {
    assert.equal(service.importSeeds('golden-a', '1', [ALPHA()]).imported, 1);

    // 旧插件种子（title/problemSignal/method/… 自由正文）不再是可写形状。
    const legacySeed = {
      knowledgeId: 'golden.legacy', scope: 'plugin', pluginId: 'golden-a', kind: 'technical_method',
      title: 'Legacy plugin seed', problemSignal: 'synthetic', cause: 'synthetic', method: 'synthetic',
      scenarios: [], edc: [], topics: ['schema.mapping'], preconditions: ['p'], notApplicable: ['n'],
      counterexamples: ['c'], sources: ['plugin-lib'], claims: ['legacy claim'],
    };
    assert.throws(() => service.importSeeds('golden-a', '2', [legacySeed]), /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/);
    assert.throws(() => service.capture(A, legacySeed), /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/);
    // 在合法种子上夹带 legacy 字段同样被拒（形状必须精确）。
    assert.throws(
      () => service.importSeeds('golden-a', '2', [{ ...ALPHA(), sources: ['plugin-lib'] }]),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );

    // 未审定抽象 / 未审定 topics：解析通过、检查器按目录键拒绝（不是恒 ALLOW）。
    const unapproved = structuredClone(ALPHA_MAP);
    unapproved.method = 'Unapproved method never installed';
    assert.throws(
      () => service.importSeeds('golden-a', '2', [{ ...ALPHA(), knowledgeId: 'golden.unapproved', abstraction: unapproved }]),
      /KNOWLEDGE_SAFETY_REJECTED/,
    );
    assert.throws(
      () => service.importSeeds('golden-a', '2', [{ ...ALPHA(), knowledgeId: 'golden.refiled', topics: ['schema.mapping', 'listing.check'] }]),
      /KNOWLEDGE_SAFETY_REJECTED/,
      'topics 是允许列表键的一部分，调用方不能换 facet',
    );

    // 失败关闭：被拒批次没有留下任何一行（只有先前合法的一条）。
    assert.equal(service.search(A, { states: CANDIDATE, limit: 100 }).total, 1);
    assert.equal(service.search(A, { query: 'Unapproved', states: CANDIDATE }).total, 0);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});