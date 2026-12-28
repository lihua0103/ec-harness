// 固定快照语义补召回（2026-12-27）：混合检索装配后，Run 固定快照检索在词面未全含时按已存向量近邻补召回；
// 未装配 / 低于相似度下限 / 不在快照内 → 不补；可用性、篡改、撤回、适用性等其余闸门照旧逐条生效。
// 真实 PG 存储（隔离实例，由 run-tests.mjs 保证），全部合成数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const ctx = { pluginId: 'p', projectId: 'proj-a', orgId: 'org-a' };
const writeCtx = { pluginId: 'p', orgId: 'org-a' };
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
const suiteFor = (knowledgeId, candidateDigest, claims) => ({
  id: 'sem-suite',
  version: '1.0.0',
  knowledgeIds: [knowledgeId],
  cases: [
    { id: 'pos', group: 'positive', input: 1, expected: 1 },
    { id: 'neg', group: 'negative', input: 2, expected: 2 },
    { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
  ],
  execute: async (_record, testCase) => testCase.input,
  coverage: [{ knowledgeId, candidateDigest, claims }],
});
const activate = async (service, id, name) => {
  const record = service.capture(writeCtx, safeSeed(id, name), 0);
  const dispose = service.registerValidator('p', suiteFor(id, record.contentDigest, [...record.claims]));
  try {
    const receipt = await service.validate(ctx, id, record.revision, 'sem-suite', validator);
    assert.equal(receipt.state, 'ACTIVE');
  } finally {
    dispose();
  }
  return record;
};

const passingBaseline = {
  baselineId: 'knowledge-recall-20261227',
  golden: { sha256: 'b40b03e8c212' },
  metrics: { recallAtK: 0.9, mrr: 0.85, ndcgAtK: 0.82, safetyPassRate: 1, groundednessRate: 1, conflictExposureRate: 0.2 },
  gate: { pass: true, violations: [] },
};
const stubEmbedding = (vectorFor) => ({
  kind: 'embedding',
  identity: { modelId: 'bge-m3', dim: 4, version: 'v1' },
  async embed(texts) {
    return { status: 'OK', identity: this.identity, vectors: texts.map(vectorFor), failedIndexes: [] };
  },
});
const assembly = (vectorFor, over = {}) => ({
  config: {
    hybridSearch: { enabled: true },
    embedding: { endpoint: 'http://127.0.0.1:9/v1', model: 'bge-m3', dim: 4, version: 'v1' },
  },
  env: {},
  evalBaseline: passingBaseline,
  embeddingProvider: stubEmbedding(vectorFor),
  pgvectorAvailable: false,
  ...over,
});
// 查询向量与 backupMethod 记录向量余弦 0.6，与 generic 记录正交（余弦 0）。
const QUERY = 'query-marker 完全不同的说法';
const vectorFor = (text) => {
  if (text.includes(QUERY)) return [0, 0.6, 0.8, 0];
  if (text.includes('VACUUM')) return [0, 1, 0, 0];
  return [1, 0, 0, 0];
};

const withService = async (options, run) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-pinned-semantic-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker, ...options });
  try {
    return await run(service);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
};

test('未装配混合检索：searchPinnedSmart 与 searchPinned 逐字段一致（词面零命中仍是零）', () =>
  withService({}, async (service) => {
    await activate(service, 'sem.lex', 'generic');
    await activate(service, 'sem.target', 'backupMethod');
    const snapshot = service.snapshot(ctx, 'run-plain');
    const options = { query: QUERY };
    const plain = service.searchPinned(ctx, snapshot, options);
    assert.equal(plain.total, 0, '词面未全含 → 零命中');
    assert.deepEqual(await service.searchPinnedSmart(ctx, snapshot, options), plain);
    assert.equal('semanticMatched' in plain, false, '无语义命中时不出现披露字段');
  }));

test('装配后：词面零命中时按快照内向量近邻补召回，并逐条披露 semanticMatched；词法命中条目保持不变', () =>
  withService({ hybridSearch: assembly(vectorFor) }, async (service) => {
    const lex = await activate(service, 'sem.lex', 'generic');
    // 先取一份只含 lex 的快照：之后激活并写入向量的 target 不在其中，语义补召回也不得越过快照边界。
    const early = service.snapshot(ctx, 'run-early');
    const target = await activate(service, 'sem.target', 'backupMethod');
    for (const record of [lex, target]) {
      const outcome = await service.embedKnowledgeRevision({ knowledgeId: record.knowledgeId, revision: record.revision, tenant: { orgId: 'org-a' } });
      assert.ok(outcome.written >= 1, `记录 ${record.knowledgeId} 的向量必须写入：${JSON.stringify(outcome)}`);
    }
    const snapshot = service.snapshot(ctx, 'run-sem');
    // 词法路径不变：零命中仍零（同步口不带查询向量）。
    assert.equal(service.searchPinned(ctx, snapshot, { query: QUERY }).total, 0);
    const semantic = await service.searchPinnedSmart(ctx, snapshot, { query: QUERY });
    assert.deepEqual(semantic.items.map((item) => item.knowledgeId), ['sem.target'], '只补召回语义相近的那条，正交记录不进结果');
    assert.deepEqual(semantic.semanticMatched, [`sem.target@${target.revision}`]);
    // 词法命中的查询：结果与纯词法完全一致，语义不改动既有排序。
    const lexicalQuery = { query: 'synthetic' };
    assert.deepEqual(
      (await service.searchPinnedSmart(ctx, snapshot, lexicalQuery)).items.map((item) => item.knowledgeId),
      service.searchPinned(ctx, snapshot, lexicalQuery).items.map((item) => item.knowledgeId),
    );
    // 不在快照内的向量不参与：只含 lex 的早期快照补不回 target。
    assert.equal((await service.searchPinnedSmart(ctx, early, { query: QUERY })).total, 0);
  }));

test('相似度下限可配：同一向量在 0.9 下限下不再补召回；非法下限 fail-closed', () =>
  withService({ hybridSearch: assembly(vectorFor, { semanticMinScore: 0.9 }) }, async (service) => {
    const target = await activate(service, 'sem.target', 'backupMethod');
    await service.embedKnowledgeRevision({ knowledgeId: target.knowledgeId, revision: target.revision, tenant: { orgId: 'org-a' } });
    const snapshot = service.snapshot(ctx, 'run-threshold');
    assert.equal((await service.searchPinnedSmart(ctx, snapshot, { query: QUERY })).total, 0, '余弦 0.6 < 下限 0.9 → 不补');
    assert.throws(
      () => new KnowledgeService(service.store, { hybridSearch: assembly(vectorFor, { semanticMinScore: 1.5 }) }),
      /KNOWLEDGE_CONFIG_INVALID:semanticMinScore/,
    );
  }));
