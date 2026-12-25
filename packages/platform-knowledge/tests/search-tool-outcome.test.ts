/** EL-08 R2：检索总量分类与 search_run 同口径（withOutcome）接线测试。
 *  不调用 apply、不接 PG、不写临时文件：直接测共享纯分类器与纯页包装。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyRetrievalOutcome,
  withOutcome,
  RETRIEVAL_AUTH_DENIED,
  RETRIEVAL_ERROR,
  RETRIEVAL_NO_HIT,
  type RetrievalOutcome,
} from '../src/retrieval/outcome-codes.ts';
import { searchRunPage } from '../src/cordis.ts';

const item = (knowledgeId: string, revision = 1) => ({ knowledgeId, revision });
const page = (items: readonly unknown[], extra: Record<string, unknown> = {}) => ({
  items,
  evidence: { returned: items.length, excluded: [] as string[] },
  cards: items.map((it) => ({
    knowledgeId: (it as { knowledgeId: string }).knowledgeId,
    revision: (it as { revision: number }).revision,
    isCard: false,
    scenarioFamily: null,
  })),
  ...extra,
});

/** 窄化到 RETRIEVAL_ERROR 并断言既有错误字段。 */
function expectRetrievalError(out: RetrievalOutcome, reason: string): void {
  if (out.metric !== 'RETRIEVAL_ERROR') throw new Error(`expected RETRIEVAL_ERROR, got ${out.metric}`);
  assert.equal(out.code, RETRIEVAL_ERROR);
  assert.equal(out.alert, true);
  assert.equal(out.countedAsNoHit, false);
  assert.equal(out.hitCount, null);
  assert.equal(out.hits, null);
  assert.equal(out.reason, reason);
}

test('真实页包装：翻空页（items=[] 且 total>0）按总量判命中，不误判零命中', () => {
  const input = page([], { total: 12, ranking: 'topics-only' });
  const out = withOutcome(input);
  assert.equal(out.outcomeCode, null);
  assert.equal(out.countedAsNoHit, false);
  assert.equal(out.hitCount, 12);
  assert.deepEqual(out.items, []);
  assert.deepEqual(out.evidence, input.evidence);
  assert.equal(out.ranking, 'topics-only');
  const classified = classifyRetrievalOutcome({ hits: [], total: 12 });
  assert.equal(classified.metric, 'HIT');
  assert.equal(classified.code, null);
  assert.equal(classified.hitCount, 12);
  assert.equal(classified.countedAsNoHit, false);
  assert.deepEqual(classified.hits, []); // 实际 hits 为空，不造假
});

test('部分页：页内条目少于匹配总数时 hitCount 取 total，原字段/cards/evidence 保留', () => {
  const input = page([item('K-1'), item('K-2', 3)], { total: 10, evidence: { returned: 2, excluded: ['K-9'] } });
  const out = withOutcome(input);
  assert.equal(out.outcomeCode, null);
  assert.equal(out.countedAsNoHit, false);
  assert.equal(out.hitCount, 10);
  assert.equal(out.items.length, 2);
  assert.deepEqual(out.evidence, { returned: 2, excluded: ['K-9'] });
  assert.equal(out.cards.length, 2);
});

test('总零：total=0 且无命中为 KNOWLEDGE_NO_HIT，原页字段保留', () => {
  const input = page([], { total: 0, reason: 'NO_MATCH' });
  const out = withOutcome(input);
  assert.equal(out.outcomeCode, RETRIEVAL_NO_HIT);
  assert.equal(out.countedAsNoHit, true);
  assert.equal(out.hitCount, 0);
  assert.equal(out.reason, 'NO_MATCH');
  assert.deepEqual(out.cards, []);
  const classified = classifyRetrievalOutcome({ hits: [], total: 0 });
  assert.equal(classified.metric, 'NO_HIT');
  assert.equal(classified.code, RETRIEVAL_NO_HIT);
  assert.equal(classified.hitCount, 0);
});

test('正常过滤保留原因：过滤后页空但 total>0 不记为正常零命中，原因/排除字段原样保留', () => {
  const input = page([], {
    total: 4,
    reason: 'ROLE_NARROWED',
    evidence: { returned: 0, excluded: ['K-7', 'K-8'] },
  });
  const out = withOutcome(input);
  assert.equal(out.outcomeCode, null);
  assert.equal(out.countedAsNoHit, false);
  assert.equal(out.hitCount, 4);
  assert.equal(out.reason, 'ROLE_NARROWED');
  assert.deepEqual(out.evidence, { returned: 0, excluded: ['K-7', 'K-8'] });
});

test('降级：缺 total 时按 hits 旧口径（空为 NO_HIT，非空为 HIT 且 hitCount=items.length）', () => {
  const empty = withOutcome(page([]));
  assert.equal(empty.outcomeCode, RETRIEVAL_NO_HIT);
  assert.equal(empty.countedAsNoHit, true);
  assert.equal(empty.hitCount, 0);
  const some = withOutcome(page([item('K-1'), item('K-2')]));
  assert.equal(some.outcomeCode, null);
  assert.equal(some.countedAsNoHit, false);
  assert.equal(some.hitCount, 2);
});

test('旧调用：不带 total 的分类器与旧 withOutcome 结果不变', () => {
  const hit = classifyRetrievalOutcome({ hits: [item('K-1')] });
  assert.equal(hit.metric, 'HIT');
  assert.equal(hit.code, null);
  assert.equal(hit.hitCount, 1);
  assert.equal(hit.countedAsNoHit, false);
  const none = classifyRetrievalOutcome({ hits: [] });
  assert.equal(none.metric, 'NO_HIT');
  assert.equal(none.code, RETRIEVAL_NO_HIT);
  const explicitUndefined = classifyRetrievalOutcome({ hits: [item('K-1')], total: undefined });
  assert.equal(explicitUndefined.metric, 'HIT');
  assert.equal(explicitUndefined.hitCount, 1);
});

test('畸形：显式非法 total 与矛盾 total 走既有错误，不伪装零命中', () => {
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', null]) {
    const out = classifyRetrievalOutcome({ hits: [], total: bad });
    assert.equal(out.metric, 'RETRIEVAL_ERROR', `total=${String(bad)}`);
    expectRetrievalError(out, 'RETRIEVAL_TOTAL_INVALID');
  }
  const contradict = classifyRetrievalOutcome({ hits: [item('K-1'), item('K-2')], total: 1 });
  expectRetrievalError(contradict, 'RETRIEVAL_TOTAL_CONTRADICTS_HITS');
  const missingHits = classifyRetrievalOutcome({ total: 0 });
  expectRetrievalError(missingHits, 'RETRIEVAL_HITS_MISSING');
});

test('拒绝与错误优先：authorized=false / error 先于 total 判定，且不泄露命中数', () => {
  const denied = classifyRetrievalOutcome({ hits: [], total: 0, authorized: false });
  assert.equal(denied.metric, 'AUTH_DENIED');
  assert.equal(denied.code, RETRIEVAL_AUTH_DENIED);
  assert.equal(denied.countedAsNoHit, false);
  assert.equal(denied.hitCount, null);
  assert.equal(denied.hits, null);
  const deniedBeatsEverything = classifyRetrievalOutcome({
    hits: [item('K-1')],
    total: -1,
    error: new Error('x'),
    authorized: false,
  });
  assert.equal(deniedBeatsEverything.metric, 'AUTH_DENIED');
  const erred = classifyRetrievalOutcome({ hits: [], total: 0, error: new Error('KNOWLEDGE_RETRIEVAL_ERROR') });
  expectRetrievalError(erred, 'KNOWLEDGE_RETRIEVAL_ERROR');
  const exceeded = classifyRetrievalOutcome({ hits: [], total: Number.MAX_SAFE_INTEGER + 1 });
  expectRetrievalError(exceeded, 'RETRIEVAL_TOTAL_INVALID');
});

test('search_run 真实包装：空页正总量不误判零命中，保留 evidence/ranking', () => {
  const out = searchRunPage({
    items: [],
    total: 5,
    evidence: { returned: 0, excluded: ['K-3'] },
    ranking: 'topics-only',
    missingSlots: [],
    conflicts: [],
  });
  assert.equal(out.outcomeCode, null);
  assert.equal(out.countedAsNoHit, false);
  assert.equal(out.hitCount, 5);
  assert.deepEqual(out.items, []);
  assert.deepEqual(out.cards, []);
  assert.deepEqual(out.evidence, { returned: 0, excluded: ['K-3'] });
  assert.equal(out.ranking, 'topics-only');
});

test('search_run 真实包装：真空页（total=0）为 KNOWLEDGE_NO_HIT 且证据保留', () => {
  const out = searchRunPage({ items: [], total: 0, evidence: { returned: 0, excluded: [] } });
  assert.equal(out.outcomeCode, RETRIEVAL_NO_HIT);
  assert.equal(out.countedAsNoHit, true);
  assert.equal(out.hitCount, 0);
  assert.deepEqual(out.cards, []);
  assert.deepEqual(out.evidence, { returned: 0, excluded: [] });
});

test('search_run 真实包装：带卡命中逐条标注卡、保留 items/evidence，hitCount 取 total', () => {
  const out = searchRunPage({
    items: [
      { knowledgeId: 'K-1', revision: 2, cardMeta: { scenarioFamily: 'dm' } },
      { knowledgeId: 'K-2', revision: 1 },
    ],
    total: 7,
    evidence: { returned: 2, excluded: ['K-8'] },
  });
  assert.equal(out.outcomeCode, null);
  assert.equal(out.countedAsNoHit, false);
  assert.equal(out.hitCount, 7);
  assert.equal(out.items.length, 2);
  assert.deepEqual(out.cards, [
    { knowledgeId: 'K-1', revision: 2, isCard: true, scenarioFamily: 'dm' },
    { knowledgeId: 'K-2', revision: 1, isCard: false, scenarioFamily: null },
  ]);
  assert.deepEqual(out.evidence, { returned: 2, excluded: ['K-8'] });
});

test('EL-08F4 narrowedTotal：合法值优先于原始 total 作为 hitCount，total 原样保留', () => {
  const out = withOutcome(page([item('K-1'), item('K-2')], { total: 10, narrowedTotal: 3 }));
  assert.equal(out.outcomeCode, null);
  assert.equal(out.countedAsNoHit, false);
  assert.equal(out.hitCount, 3);
  assert.equal(out.total, 10);
});

test('EL-08F4 narrowedTotal=null：未知不计零命中、不伪命中', () => {
  const out = withOutcome(page([], { total: 10, narrowedTotal: null }));
  assert.equal(out.outcomeCode, null);
  assert.equal(out.countedAsNoHit, false);
  assert.equal(out.hitCount, null);
});

test('EL-08F4 narrowedTotal=0 且原始 total>0：全排除真 0，不记 KNOWLEDGE_NO_HIT', () => {
  const out = withOutcome(page([], { total: 4, narrowedTotal: 0 }));
  assert.equal(out.outcomeCode, null);
  assert.equal(out.countedAsNoHit, false);
  assert.equal(out.hitCount, 0);
});

test('EL-08F4 narrowedTotal 非法/矛盾走既有错误，原始 total 错误优先，不伪装命中或零命中', () => {
  const cases: Array<[readonly unknown[], number, unknown]> = [
    [[item('K-1'), item('K-2')], 10, 1],
    [[item('K-1')], 5, 6],
    [[item('K-1')], 5, -1],
    [[item('K-1')], 5, 1.5],
    [[item('K-1')], 5, '2'],
  ];
  for (const [items, total, narrowedTotal] of cases) {
    const out = withOutcome(page(items, { total, narrowedTotal }));
    assert.equal(out.outcomeCode, RETRIEVAL_ERROR, `narrowedTotal=${String(narrowedTotal)}`);
    assert.equal(out.countedAsNoHit, false);
    assert.equal(out.hitCount, null);
    assert.deepEqual(out.items, items);
  }
  const rawInvalid = withOutcome(page([], { total: -1, narrowedTotal: 0 }));
  assert.equal(rawInvalid.outcomeCode, RETRIEVAL_ERROR);
  assert.equal(rawInvalid.hitCount, null);
  const rawContradict = withOutcome(page([item('K-1'), item('K-2')], { total: 1, narrowedTotal: 2 }));
  assert.equal(rawContradict.outcomeCode, RETRIEVAL_ERROR);
  assert.equal(rawContradict.hitCount, null);
});

// ===== EL-08F5M：matched 与最终 narrowedTotal 同源；同池降级、后页未知、null/0/错误组合 =====

type SearchResultView = {
  items: readonly unknown[];
  matched?: unknown;
  narrowedTotal?: unknown;
  total?: unknown;
  searchMode?: unknown;
  degraded?: unknown[];
};

const FTS_CTX = { pluginId: 'p', projectId: 'j', orgId: 'o', region: 'r' };
const ftsRecords: readonly Record<string, unknown>[] = [
  { knowledgeId: 'r1', revision: 1, contentDigest: 'd1', state: 'ACTIVE', roles: ['clinician'] },
  { knowledgeId: 'r2', revision: 1, contentDigest: 'd2', state: 'ACTIVE', roles: ['nurse'] },
  { knowledgeId: 'r3', revision: 2, contentDigest: 'd3', state: 'ACTIVE' },
];

/** 最小 fake 宿主：走真实 KnowledgeService.prototype.search 的 FTS / 混合路径。 */
function ftsHost(items: readonly Record<string, unknown>[], total: number, hybrid?: Record<string, unknown>): unknown {
  const refs = items.map((r) => ({ id: r.knowledgeId, revision: r.revision, digest: r.contentDigest, state: r.state }));
  const store = new Proxy(
    { ftsEnabled: true, ftsPage: () => ({ items, total, refs }) },
    { get(t, p) { if (p in t) return (t as unknown as Record<string | symbol, unknown>)[p]; return () => undefined; } },
  );
  const host: Record<string, unknown> = {
    contributions: new Map(),
    store,
    recordRightsExpiredImpact() {},
    withRevalidationFlags: (x: unknown) => x,
    withSourceRedaction: (x: unknown) => x,
    withApplicabilityUnknownFlags: (x: unknown) => x,
    withCurrencyUnknownFlags: (x: unknown) => x,
    hybridPgvectorAvailable: () => false,
  };
  if (hybrid !== undefined) host.hybrid = hybrid;
  return host;
}

async function serviceSearch(self: unknown, options: Record<string, unknown>): Promise<SearchResultView> {
  const { KnowledgeService } = await import('../src/service.ts');
  const target = Object.assign(Object.create(KnowledgeService.prototype) as object, self);
  return (KnowledgeService.prototype.search as unknown as (this: unknown, c: unknown, o: unknown) => SearchResultView)
    .call(target, FTS_CTX, options);
}

test('EL-08F5M service 纯FTS：未收窄 matched=total，收窄 matched=narrowedTotal，后页 matched 与 narrowedTotal 同为 null', async () => {
  const plain = await serviceSearch(ftsHost(ftsRecords, 3), { query: 'abcd' });
  assert.equal(plain.total, 3);
  assert.equal(plain.narrowedTotal, 3);
  assert.equal(plain.matched, 3);
  const narrowed = await serviceSearch(ftsHost(ftsRecords, 3), { query: 'abcd', roleId: 'clinician' });
  assert.equal(narrowed.total, 3);
  assert.equal(narrowed.narrowedTotal, 2);
  assert.equal(narrowed.matched, narrowed.narrowedTotal);
  const later = await serviceSearch(ftsHost(ftsRecords, 3), { query: 'abcd', roleId: 'clinician', offset: 1 });
  assert.equal(later.narrowedTotal, null);
  assert.equal(later.matched, null);
  const laterOutcome = withOutcome(later);
  assert.equal(laterOutcome.outcomeCode, null);
  assert.equal(laterOutcome.countedAsNoHit, false);
  assert.equal(laterOutcome.hitCount, null);
});

test('EL-08F5M service 纯FTS 真零：matched=0=narrowedTotal=total，仍计 KNOWLEDGE_NO_HIT', async () => {
  const zero = await serviceSearch(ftsHost([], 0), { query: 'abcd' });
  assert.equal(zero.total, 0);
  assert.equal(zero.narrowedTotal, 0);
  assert.equal(zero.matched, 0);
  const out = withOutcome(zero);
  assert.equal(out.outcomeCode, RETRIEVAL_NO_HIT);
  assert.equal(out.countedAsNoHit, true);
  assert.equal(out.hitCount, 0);
});

test('EL-08F5M service 同池降级：向量降级回退词法时 matched=narrowedTotal，total/分页不变', async () => {
  const hybrid = {
    embedding: { embed: async () => ({ status: 'OK', vectors: [] }) },
    embeddingModel: { modelId: 'm1', dim: 2, version: 'v1' },
    degraded: [],
    rrfK: 60,
    candidateCap: 10,
  };
  const fallback = await serviceSearch(ftsHost(ftsRecords, 3, hybrid), { query: 'abcd', roleId: 'clinician' });
  assert.equal(fallback.searchMode, 'FTS5_TRIGRAM');
  assert.equal(fallback.total, 3);
  assert.equal(fallback.narrowedTotal, 2);
  assert.equal(fallback.matched, 2);
  assert.deepEqual(fallback.degraded, [{ channel: 'vector', reason: 'QUERY_EMBEDDING_REQUIRED_SYNC' }]);
  const plainFallback = await serviceSearch(ftsHost([], 0, { degraded: [] }), { query: 'abcd' });
  assert.equal(plainFallback.searchMode, 'FTS5_TRIGRAM');
  assert.equal(plainFallback.total, 0);
  assert.equal(plainFallback.narrowedTotal, 0);
  assert.equal(plainFallback.matched, 0);
});

test('EL-08F5M 显式 null+total0：不计 NO_HIT，不计零、不伪命中', () => {
  const out = withOutcome(page([], { total: 0, narrowedTotal: null }));
  assert.equal(out.outcomeCode, null);
  assert.equal(out.countedAsNoHit, false);
  assert.equal(out.hitCount, null);
});

test('EL-08F5M 真实无收窄零（narrowedTotal=0 且 total=0）仍计 KNOWLEDGE_NO_HIT', () => {
  const out = withOutcome(page([], { total: 0, narrowedTotal: 0 }));
  assert.equal(out.outcomeCode, RETRIEVAL_NO_HIT);
  assert.equal(out.countedAsNoHit, true);
  assert.equal(out.hitCount, 0);
});

test('EL-08F5M 原始错误优先且非法 narrowed 不掩盖：非法 total 不被 null/0/非法 narrowed 改写，total0 不掩盖非法 narrowed', () => {
  for (const narrowedTotal of [null, 0, 2]) {
    const out = withOutcome(page([], { total: -1, narrowedTotal }));
    assert.equal(out.outcomeCode, RETRIEVAL_ERROR, `total=-1 narrowedTotal=${String(narrowedTotal)}`);
    assert.equal(out.countedAsNoHit, false);
    assert.equal(out.hitCount, null);
  }
  for (const bad of [-1, 1.5, '2', 2]) {
    const out = withOutcome(page([], { total: 0, narrowedTotal: bad }));
    assert.equal(out.outcomeCode, RETRIEVAL_ERROR, `narrowedTotal=${String(bad)}`);
    assert.equal(out.countedAsNoHit, false);
    assert.equal(out.hitCount, null);
  }
});
