// EL12LIVE1 自检：实时召回统一失效闸——FTS/子串/向量/融合均不得返回撤回、替代、冲突等失效项，
// 显式 states 不能绕过；按受信同域精确核对（缺省空域 ''）、存储错误 fail-closed；历史读取不改。
// 真 KnowledgeService + 合成内存底层；不连 PG、不读真实库、不发外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { KnowledgeService } from '../src/service.ts';
import type { KnowledgeContext } from '../src/schema.ts';

type StorePort = ConstructorParameters<typeof KnowledgeService>[0];
type ServiceOptions = NonNullable<ConstructorParameters<typeof KnowledgeService>[1]>;
type SearchOptionsArg = NonNullable<Parameters<KnowledgeService['search']>[1]>;

const context: KnowledgeContext = { orgId: 'org-a', region: 'region-a', pluginId: 'dm-dvp' };
const otherContext: KnowledgeContext = { orgId: 'org-b', region: 'region-b', pluginId: 'dm-dvp' };
const emptyContext = { pluginId: 'dm-dvp' } as KnowledgeContext;
const shaOf = (text: string): string => createHash('sha256').update(text).digest('hex');

const recordOf = (knowledgeId: string, revision: number, state: string, title: string, overrides: Record<string, unknown> = {}) => ({
  knowledgeId,
  revision,
  state,
  contentDigest: shaOf(`${knowledgeId}:${revision}:${state}:${title}`),
  pluginId: context.pluginId,
  orgId: context.orgId,
  region: context.region,
  title,
  problemSignal: title,
  cause: title,
  method: title,
  kind: 'METHOD',
  scope: 'ORG',
  scenarios: [] as string[],
  edc: [] as string[],
  topics: [] as string[],
  preconditions: [] as string[],
  notApplicable: [] as string[],
  sources: [] as unknown[],
  sourceRefs: [] as unknown[],
  sourceEvidence: [] as unknown[],
  citations: [] as unknown[],
  evidence: [] as unknown[],
  createdAt: '2026-12-22T00:00:00.000Z',
  ...overrides,
});

type Tenant = { orgId?: string; region?: string };
type Row = { tenant: Tenant; record: ReturnType<typeof recordOf> };
type Withdrawal = { tenant: Tenant; id: string; revision: number };
type EmbeddingRow = { knowledgeId: string; revision: number; orgId: string; region: string; vector: number[] };

/** 真实 SQL 口径：未提供字段不筛（通配）；提供时 COALESCE(col,'')=?，真实空域为 ''。 */
const matchesFilter = (rowValue: string | undefined, filter: string | undefined): boolean =>
  filter === undefined || (rowValue ?? '') === filter;
const domainMatches = (tenant: Tenant, filter: { orgId?: string; region?: string } | undefined): boolean =>
  (tenant.orgId ?? '') === (filter?.orgId ?? '') && (tenant.region ?? '') === (filter?.region ?? '');

/** 注入内存底层：严格复现真实 get（字段 undefined=通配、''=空域）与 releaseWithdrawal（对象内缺省取 ''）。 */
const makeStore = (options: {
  rows: Row[];
  withdrawals?: Withdrawal[];
  ftsEnabled?: boolean;
  ftsRows?: Row[];
  embeddings?: EmbeddingRow[];
}) => {
  const calls = {
    get: [] as Array<{ id: string; revision: number | undefined; tenant: Tenant | undefined }>,
    releaseWithdrawal: [] as Array<{ id: string; revision: number; tenant: Tenant | undefined }>,
    scoped: [] as unknown[],
    ftsPage: [] as unknown[],
    loadChunkEmbeddings: [] as unknown[],
    usageFact: [] as unknown[],
    retrievalCall: [] as unknown[],
    changeImpact: [] as Array<{ knowledgeId: string; revision: number; changeKind: string; actor: string }>,
  };
  const matches = (item: { tenant: Tenant }, tenant: Tenant | undefined): boolean =>
    matchesFilter(item.tenant.orgId, tenant?.orgId) && matchesFilter(item.tenant.region, tenant?.region);
  // KNW-26 影响索引合同：幂等键 knowledge+revision+kind 去重，重复发现返回 false 不再落行（严格复现真实语义）。
  const seenImpacts = new Set<string>();
  const store = {
    ftsEnabled: options.ftsEnabled === true,
    get(id: string, revision?: number, tenant?: Tenant) {
      calls.get.push({ id, revision, tenant });
      if (revision === undefined) {
        const candidates = options.rows.filter((item) => item.record.knowledgeId === id && matches(item, tenant));
        if (!candidates.length) return undefined;
        const rev = Math.max(...candidates.map((item) => item.record.revision));
        return candidates.find((item) => item.record.revision === rev)?.record;
      }
      return options.rows.find((item) => item.record.knowledgeId === id && item.record.revision === revision && matches(item, tenant))?.record;
    },
    releaseWithdrawal(id: string, revision: number, tenant?: Tenant) {
      calls.releaseWithdrawal.push({ id, revision, tenant });
      const orgFilter = tenant === undefined ? undefined : (tenant.orgId ?? '');
      const regionFilter = tenant === undefined ? undefined : (tenant.region ?? '');
      const hit = (options.withdrawals ?? []).some((item) =>
        item.id === id && item.revision === revision
        && matchesFilter(item.tenant.orgId, orgFilter)
        && matchesFilter(item.tenant.region, regionFilter));
      return hit ? { releaseId: 'rel-1', reason: 'WITHDRAWN', code: 'SAFETY' } : undefined;
    },
    scoped(pluginId: string, _projectId: string | undefined, filter: { orgId?: string; region?: string }) {
      calls.scoped.push({ pluginId, filter });
      return options.rows
        .filter((item) => item.record.pluginId === pluginId && domainMatches(item.tenant, filter))
        .map((item) => item.record);
    },
    ftsPage(
      match: string,
      states: string[],
      pluginId: string,
      _projectId: string | undefined,
      _facets: unknown,
      pageOffset: number,
      pageLimit: number,
      filter: { orgId?: string; region?: string },
    ) {
      calls.ftsPage.push({ match, states: [...states], pageOffset, pageLimit, filter });
      const terms = match.split(/\s+/).map((term) => term.replace(/"/g, '')).filter(Boolean);
      const candidates = (options.ftsRows ?? options.rows)
        .filter((item) =>
          item.record.pluginId === pluginId
          && states.includes(item.record.state)
          && domainMatches(item.tenant, filter)
          && terms.every((term) => JSON.stringify(item.record).toLowerCase().includes(term)))
        .map((item) => item.record)
        .sort((a, b) => a.knowledgeId.localeCompare(b.knowledgeId) || a.revision - b.revision);
      return { items: candidates.slice(pageOffset, pageOffset + pageLimit), total: candidates.length };
    },
    loadChunkEmbeddings(filter: { orgId: string; region: string; modelId: string; modelVersion: string; candidateCap: number }) {
      calls.loadChunkEmbeddings.push(filter);
      return (options.embeddings ?? [])
        .filter((row) => row.orgId === filter.orgId && row.region === filter.region)
        .map((row) => ({ ...row, vector: [...row.vector] }));
    },
    recordsForEmbeddingRefs(
      ranked: Array<{ knowledgeId: string; revision: number }>,
      args: { states: string[]; pluginId: string; projectId?: string; orgId?: string; region?: string },
    ) {
      const out: Array<ReturnType<typeof recordOf>> = [];
      for (const ref of ranked) {
        const row = options.rows.find((item) =>
          item.record.knowledgeId === ref.knowledgeId
          && item.record.revision === ref.revision
          && item.record.pluginId === args.pluginId
          && args.states.includes(item.record.state)
          && domainMatches(item.tenant, { orgId: args.orgId, region: args.region }));
        if (row) out.push(row.record);
      }
      return out;
    },
    optionalSnapshot: () => undefined,
    saveSnapshot: () => undefined,
    profileForRetrieval: () => null,
    revalidationOpenTargets: () => new Set<string>(),
    releasePointer: () => undefined,
    releaseGet: () => undefined,
    recordChangeImpact(entry: { knowledgeId: string; revision: number; changeKind: string; actor: string }) {
      const key = `${entry.knowledgeId}@${entry.revision}:${entry.changeKind}`;
      if (seenImpacts.has(key)) return false;
      seenImpacts.add(key);
      calls.changeImpact.push({ ...entry });
      return true;
    },
    usageFactRecord: (fact: unknown) => {
      calls.usageFact.push(fact);
      return true;
    },
    usageFactsFor: () => [],
    retrievalCallRecord: (call: unknown) => {
      calls.retrievalCall.push(call);
      return true;
    },
    retrievalCallsFor: () => [],
    transaction<T>(action: () => T): T {
      return action();
    },
  };
  return { store, calls };
};

const serviceOf = (store: object, options?: ServiceOptions): KnowledgeService =>
  new KnowledgeService(store as unknown as StorePort, options);

const hybridOptions = (): ServiceOptions => ({
  hybridSearch: {
    config: {
      hybridSearch: { enabled: true },
      embedding: { endpoint: 'http://127.0.0.1:9/e', model: 'm', version: 'v', dim: 2 },
    },
    env: { KNOWLEDGE_HYBRID_SEARCH_ENABLED: 'true' },
    evalBaseline: {
      gate: { pass: true },
      metrics: { recallAtK: 1, mrr: 1, ndcgAtK: 1, safetyPassRate: 1, groundednessRate: 1, conflictExposureRate: 0 },
    },
  },
} as unknown as ServiceOptions);

type SearchResultLike = {
  items: Array<{ knowledgeId: string; revision: number; title: string; state: string }>;
  total: number;
  nextOffset: number | null;
  searchMode?: string;
  excludedReasons?: Array<{ knowledgeId: string; revision: number; reason: string }>;
};
const searchOf = (service: KnowledgeService, ctx: KnowledgeContext, options: SearchOptionsArg = {}): SearchResultLike =>
  service.search(ctx, options) as unknown as SearchResultLike;
const keysOf = (result: SearchResultLike): string[] => result.items.map((item) => `${item.knowledgeId}@${item.revision}`);
const exclusionsOf = (result: SearchResultLike): string[] =>
  (result.excludedReasons ?? []).map((entry) => `${entry.knowledgeId}@${entry.revision}:${entry.reason}`);

test('EL12LIVE1 FTS：默认/显式 states 均剔除撤回、替代、冲突、旧修订且不泄正文，保留有效项', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-ok', 1, 'ACTIVE', 'alpha safe ok') },
    { tenant: context, record: recordOf('knw-withdrawn', 1, 'ACTIVE', 'alpha withdrawn secret') },
    { tenant: context, record: recordOf('knw-revoked', 1, 'REVOKED', 'alpha revoked secret') },
    { tenant: context, record: recordOf('knw-superseded', 1, 'SUPERSEDED', 'alpha superseded secret') },
    { tenant: context, record: recordOf('knw-superseded', 2, 'ACTIVE', 'alpha current ok') },
    { tenant: context, record: recordOf('knw-conflict', 1, 'CONFLICT', 'alpha conflict secret') },
    { tenant: context, record: recordOf('knw-replaced', 1, 'ACTIVE', 'alpha old active secret') },
    { tenant: context, record: recordOf('knw-replaced', 2, 'ACTIVE', 'alpha replaced ok') },
  ];
  const { store } = makeStore({
    rows,
    ftsEnabled: true,
    withdrawals: [{ tenant: context, id: 'knw-withdrawn', revision: 1 }],
  });
  const service = serviceOf(store);

  const byDefault = searchOf(service, context, { query: 'alpha' });
  assert.deepEqual(keysOf(byDefault), ['knw-ok@1', 'knw-replaced@2', 'knw-superseded@2']);
  assert.ok(!byDefault.items.some((item) => item.title.includes('secret')));
  assert.ok(exclusionsOf(byDefault).includes('knw-withdrawn@1:WITHDRAWN'));
  assert.ok(exclusionsOf(byDefault).includes('knw-replaced@1:SUPERSEDED'));

  const explicit = searchOf(service, context, {
    query: 'alpha',
    states: ['ACTIVE', 'CANDIDATE', 'CONFLICT', 'SUPERSEDED', 'REVOKED'],
  });
  assert.deepEqual(keysOf(explicit), ['knw-ok@1', 'knw-replaced@2', 'knw-superseded@2']);
  const reasons = exclusionsOf(explicit);
  for (const expected of [
    'knw-withdrawn@1:WITHDRAWN',
    'knw-revoked@1:REVOKED',
    'knw-superseded@1:SUPERSEDED',
    'knw-conflict@1:CONFLICT',
    'knw-replaced@1:SUPERSEDED',
  ]) assert.ok(reasons.includes(expected), `expected ${expected} in ${JSON.stringify(reasons)}`);
});

test('EL12LIVE1 子串：显式 states 不得绕闸，失效项记排除原因，有效项排序/分页/总数不变', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-0', 1, 'ACTIVE', 'withdrawn zero') },
    { tenant: context, record: recordOf('knw-a', 1, 'ACTIVE', 'alpha page a') },
    { tenant: context, record: recordOf('knw-b', 1, 'ACTIVE', 'alpha page b') },
    { tenant: context, record: recordOf('knw-c', 1, 'ACTIVE', 'alpha page c') },
    { tenant: context, record: recordOf('knw-r', 1, 'REVOKED', 'alpha revoked') },
    { tenant: context, record: recordOf('knw-s', 1, 'SUPERSEDED', 'alpha superseded') },
    { tenant: context, record: recordOf('knw-x', 1, 'CONFLICT', 'alpha conflict') },
  ];
  const { store } = makeStore({
    rows,
    ftsEnabled: false,
    withdrawals: [{ tenant: context, id: 'knw-0', revision: 1 }],
  });
  const service = serviceOf(store);
  const allStates: SearchOptionsArg = { states: ['ACTIVE', 'CANDIDATE', 'CONFLICT', 'SUPERSEDED', 'REVOKED'] };

  const first = searchOf(service, context, { ...allStates, limit: 1, offset: 0 });
  assert.deepEqual(keysOf(first), ['knw-a@1']);
  assert.equal(first.total, 3);
  assert.equal(first.nextOffset, 1);
  const reasons = exclusionsOf(first);
  for (const expected of ['knw-0@1:WITHDRAWN', 'knw-r@1:REVOKED', 'knw-s@1:SUPERSEDED', 'knw-x@1:CONFLICT']) {
    assert.ok(reasons.includes(expected), `expected ${expected} in ${JSON.stringify(reasons)}`);
  }
  const second = searchOf(service, context, { ...allStates, limit: 1, offset: 1 });
  assert.deepEqual(keysOf(second), ['knw-b@1']);
  assert.equal(second.total, 3);
  assert.equal(second.nextOffset, 2);
  const third = searchOf(service, context, { ...allStates, limit: 1, offset: 2 });
  assert.deepEqual(keysOf(third), ['knw-c@1']);
  assert.equal(third.nextOffset, null);
  const beyond = searchOf(service, context, { ...allStates, limit: 1, offset: 3 });
  assert.deepEqual(keysOf(beyond), []);
  assert.equal(beyond.total, 3);
});

test('EL12LIVE1 同键跨区：撤回台账按精确 org/region 独立判定，不全局误伤', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-cross', 1, 'ACTIVE', 'alpha local body') },
    { tenant: otherContext, record: recordOf('knw-cross', 1, 'ACTIVE', 'alpha remote body', { orgId: 'org-b', region: 'region-b' }) },
  ];
  const { store } = makeStore({
    rows,
    ftsEnabled: false,
    withdrawals: [{ tenant: otherContext, id: 'knw-cross', revision: 1 }],
  });
  const service = serviceOf(store);
  const local = searchOf(service, context, { states: ['ACTIVE'] });
  assert.deepEqual(keysOf(local), ['knw-cross@1']);
  assert.equal(local.items[0].title, 'alpha local body');

  const remote = searchOf(service, otherContext, { states: ['ACTIVE'] });
  assert.deepEqual(keysOf(remote), []);
  assert.ok(exclusionsOf(remote).includes('knw-cross@1:WITHDRAWN'));
});

test('EL12LIVE1 缺省空域：按空串精确同域判定（非通配），latest 亦同域', () => {
  const emptyRow = { tenant: { orgId: '', region: '' }, record: recordOf('knw-empty', 1, 'ACTIVE', 'alpha empty domain', { orgId: '', region: '' }) };
  const emptyWithdrawn = { tenant: { orgId: '', region: '' }, record: recordOf('knw-empty-wd', 1, 'ACTIVE', 'alpha empty withdrawn', { orgId: '', region: '' }) };
  const otherWithdrawal: Withdrawal = { tenant: otherContext, id: 'knw-empty-wd', revision: 1 };
  const { store } = makeStore({
    rows: [emptyRow, emptyWithdrawn],
    ftsEnabled: false,
    withdrawals: [otherWithdrawal],
  });
  const service = serviceOf(store);
  const kept = searchOf(service, emptyContext, { states: ['ACTIVE'] });
  assert.deepEqual(keysOf(kept), ['knw-empty@1', 'knw-empty-wd@1']);

  const { store: store2 } = makeStore({
    rows: [emptyRow, emptyWithdrawn],
    ftsEnabled: false,
    withdrawals: [
      otherWithdrawal,
      { tenant: { orgId: '', region: '' }, id: 'knw-empty-wd', revision: 1 },
    ],
  });
  const filtered = searchOf(serviceOf(store2), emptyContext, { states: ['ACTIVE'] });
  assert.deepEqual(keysOf(filtered), ['knw-empty@1']);
  assert.ok(exclusionsOf(filtered).includes('knw-empty-wd@1:WITHDRAWN'));

  const { store: store3 } = makeStore({
    rows: [
      { tenant: context, record: recordOf('knw-latest', 1, 'ACTIVE', 'alpha local latest') },
      { tenant: otherContext, record: recordOf('knw-latest', 1, 'ACTIVE', 'alpha remote old', { orgId: 'org-b', region: 'region-b' }) },
      { tenant: otherContext, record: recordOf('knw-latest', 2, 'ACTIVE', 'alpha remote new', { orgId: 'org-b', region: 'region-b' }) },
    ],
    ftsEnabled: false,
  });
  assert.deepEqual(keysOf(searchOf(serviceOf(store3), context, { states: ['ACTIVE'] })), ['knw-latest@1']);
});

test('EL12LIVE1 向量与融合：撤回/取消/替代项不返回、不泄正文、不改有效项', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-lex', 1, 'ACTIVE', 'alpha lexical ok') },
    { tenant: context, record: recordOf('knw-vec-withdrawn', 1, 'ACTIVE', 'alpha vector withdrawn secret') },
    { tenant: context, record: recordOf('knw-vec-ok', 1, 'ACTIVE', 'alpha vector ok') },
    { tenant: context, record: recordOf('knw-vec-revoked', 1, 'REVOKED', 'alpha vector revoked secret') },
  ];
  const embeddings: EmbeddingRow[] = [
    { knowledgeId: 'knw-vec-withdrawn', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.99, 0.01] },
    { knowledgeId: 'knw-vec-ok', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.95, 0.05] },
    { knowledgeId: 'knw-vec-revoked', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.9, 0.1] },
  ];
  const { store, calls } = makeStore({
    rows,
    ftsEnabled: true,
    ftsRows: [rows[0]],
    embeddings,
    withdrawals: [{ tenant: context, id: 'knw-vec-withdrawn', revision: 1 }],
  });
  const service = serviceOf(store, hybridOptions());
  assert.ok(service.retrievalCapability().includes('VECTOR_APP_COSINE'));
  const result = searchOf(service, context, {
    query: 'alpha',
    queryEmbedding: [1, 0],
    states: ['ACTIVE', 'REVOKED', 'SUPERSEDED', 'CONFLICT'],
  });
  assert.ok(calls.loadChunkEmbeddings.length > 0);
  assert.ok(result.searchMode === 'HYBRID_RRF_APP_COSINE');
  assert.ok(keysOf(result).includes('knw-lex@1'), `keys=${JSON.stringify(keysOf(result))}`);
  assert.ok(keysOf(result).includes('knw-vec-ok@1'));
  assert.ok(!keysOf(result).includes('knw-vec-withdrawn@1'));
  assert.ok(!keysOf(result).includes('knw-vec-revoked@1'));
  assert.ok(!result.items.some((item) => item.title.includes('secret')));
  const reasons = exclusionsOf(result);
  assert.ok(reasons.includes('knw-vec-withdrawn@1:WITHDRAWN'));
  assert.ok(reasons.includes('knw-vec-revoked@1:REVOKED'));
});

test('EL12LIVE1 错误不吞：撤回台账/存储异常在 FTS、子串与向量路径均 fail-closed 抛出', () => {
  const row: Row = { tenant: context, record: recordOf('knw-err', 1, 'ACTIVE', 'alpha error path') };
  for (const ftsEnabled of [true, false]) {
    const { store } = makeStore({ rows: [row], ftsEnabled });
    store.releaseWithdrawal = () => {
      throw new Error('LEDGER_DOWN');
    };
    const service = serviceOf(store);
    assert.throws(() => service.search(context, ftsEnabled ? { query: 'alpha' } : {}), /LEDGER_DOWN/);
  }
  const { store: vectorStore } = makeStore({
    rows: [row],
    ftsEnabled: true,
    ftsRows: [],
    embeddings: [{ knowledgeId: 'knw-err', revision: 1, orgId: 'org-a', region: 'region-a', vector: [1, 0] }],
  });
  vectorStore.releaseWithdrawal = () => {
    throw new Error('LEDGER_DOWN');
  };
  const vectorService = serviceOf(vectorStore, hybridOptions());
  assert.throws(() => vectorService.search(context, { query: 'alpha', queryEmbedding: [1, 0] }), /LEDGER_DOWN/);
});

test('EL12LIVE1 历史读取不改：service.get 仍按授权读回修订（撤回闸只作用于实时召回消费）', () => {
  const row: Row = { tenant: context, record: recordOf('knw-history', 1, 'ACTIVE', 'alpha history body') };
  const { store } = makeStore({
    rows: [row],
    ftsEnabled: true,
    withdrawals: [{ tenant: context, id: 'knw-history', revision: 1 }],
  });
  const service = serviceOf(store);
  assert.equal(searchOf(service, context, { query: 'alpha' }).items.length, 0);
  assert.equal(service.get(context, 'knw-history', 1).title, 'alpha history body');
});

test('EL12LIVE2A 子串：精确域+场景/主题/词面命中之后再报告失效，未命中/越域不泄 ID', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-hit-wd', 1, 'ACTIVE', 'alpha withdrawn hit') },
    { tenant: context, record: recordOf('knw-nomatch-wd', 1, 'ACTIVE', 'beta unrelated secret') },
    { tenant: context, record: recordOf('knw-scope-wd', 1, 'ACTIVE', 'alpha other scenario', { scenarios: ['other'] }) },
    { tenant: context, record: recordOf('knw-hit-ok', 1, 'ACTIVE', 'alpha ok') },
    { tenant: otherContext, record: recordOf('knw-cross-wd', 1, 'ACTIVE', 'alpha other tenant', { orgId: 'org-b', region: 'region-b' }) },
  ];
  const { store } = makeStore({
    rows,
    ftsEnabled: false,
    withdrawals: [
      { tenant: context, id: 'knw-hit-wd', revision: 1 },
      { tenant: context, id: 'knw-nomatch-wd', revision: 1 },
      { tenant: context, id: 'knw-scope-wd', revision: 1 },
      { tenant: otherContext, id: 'knw-cross-wd', revision: 1 },
    ],
  });
  const service = serviceOf(store);
  const plain = searchOf(service, context, { query: 'alpha' });
  assert.deepEqual(keysOf(plain), ['knw-hit-ok@1']);
  assert.ok(exclusionsOf(plain).includes('knw-hit-wd@1:WITHDRAWN'));
  assert.ok(!exclusionsOf(plain).some((entry) => entry.startsWith('knw-nomatch-wd@')));
  assert.ok(!exclusionsOf(plain).some((entry) => entry.startsWith('knw-cross-wd@')));
  const scoped = searchOf(service, { ...context, scenario: 'clin' }, { query: 'alpha' });
  assert.deepEqual(keysOf(scoped), ['knw-hit-ok@1']);
  assert.ok(!exclusionsOf(scoped).some((entry) => entry.startsWith('knw-scope-wd@')));
  assert.ok(exclusionsOf(scoped).includes('knw-hit-wd@1:WITHDRAWN'));
});

test('EL12LIVE2A 子串：缺省空域传精确空串（通配假库反例：未传域不再跨租户）', () => {
  const emptyRecord = recordOf('knw-empty', 1, 'ACTIVE', 'alpha empty', { orgId: '', region: '' });
  const otherRecord = recordOf('knw-other', 1, 'ACTIVE', 'alpha other', { orgId: 'org-b', region: 'region-b' });
  const { store, calls } = makeStore({
    rows: [
      { tenant: { orgId: '', region: '' }, record: emptyRecord },
      { tenant: otherContext, record: otherRecord },
    ],
    ftsEnabled: false,
  });
  // 真实 PG scoped 口径：字段未传=不筛（通配）；传 ''=COALESCE(org_id,'')='' 精确空域。
  store.scoped = (pluginId: string, _projectId: string | undefined, filter: { orgId?: string; region?: string }) => {
    calls.scoped.push({ pluginId, filter });
    return [emptyRecord, otherRecord].filter((record) =>
      record.pluginId === pluginId
      && (filter?.orgId === undefined || (record.orgId ?? '') === filter.orgId)
      && (filter?.region === undefined || (record.region ?? '') === filter.region));
  };
  const result = searchOf(serviceOf(store), emptyContext, { query: 'alpha' });
  assert.deepEqual(keysOf(result), ['knw-empty@1']);
  assert.deepEqual(calls.scoped[0].filter, { orgId: '', region: '' });
});

test('EL12LIVE2A 向量：场景/主题未命中先剔除，不再以失效原因泄露 ID', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-lex', 1, 'ACTIVE', 'alpha lexical ok') },
    { tenant: context, record: recordOf('knw-vec-scope', 1, 'ACTIVE', 'alpha vec other scenario', { scenarios: ['other'] }) },
    { tenant: context, record: recordOf('knw-vec-ok', 1, 'ACTIVE', 'alpha vec ok', { scenarios: ['clin'] }) },
  ];
  const embeddings: EmbeddingRow[] = [
    { knowledgeId: 'knw-vec-scope', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.99, 0.01] },
    { knowledgeId: 'knw-vec-ok', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.9, 0.1] },
  ];
  const { store } = makeStore({
    rows,
    ftsEnabled: true,
    ftsRows: [rows[0]],
    embeddings,
    withdrawals: [{ tenant: context, id: 'knw-vec-scope', revision: 1 }],
  });
  const service = serviceOf(store, hybridOptions());
  const result = searchOf(service, { ...context, scenario: 'clin' }, {
    query: 'alpha',
    queryEmbedding: [1, 0],
    states: ['ACTIVE', 'REVOKED', 'SUPERSEDED', 'CONFLICT'],
  });
  assert.ok(keysOf(result).includes('knw-vec-ok@1'));
  assert.ok(!exclusionsOf(result).some((entry) => entry.startsWith('knw-vec-scope@')));
});

test('EL12LIVE2B3A 融合分页：L1-5 词面+向量 L3/V2/V3，limit2 翻页 total 恒 7 不重不漏', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-l1', 1, 'ACTIVE', 'alpha page one') },
    { tenant: context, record: recordOf('knw-l2', 1, 'ACTIVE', 'alpha page two') },
    { tenant: context, record: recordOf('knw-l3', 1, 'ACTIVE', 'alpha page three') },
    { tenant: context, record: recordOf('knw-l4', 1, 'ACTIVE', 'alpha page four') },
    { tenant: context, record: recordOf('knw-l5', 1, 'ACTIVE', 'alpha page five') },
    { tenant: context, record: recordOf('knw-v2', 1, 'ACTIVE', 'alpha vector two') },
    { tenant: context, record: recordOf('knw-v3', 1, 'ACTIVE', 'alpha vector three') },
  ];
  const embeddings: EmbeddingRow[] = [
    { knowledgeId: 'knw-l3', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.9, 0.1] },
    { knowledgeId: 'knw-v2', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.8, 0.2] },
    { knowledgeId: 'knw-v3', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.7, 0.3] },
  ];
  const { store } = makeStore({ rows, ftsEnabled: true, ftsRows: rows.slice(0, 5), embeddings });
  const service = serviceOf(store, hybridOptions());
  const seen = new Set<string>();
  for (const offset of [0, 2, 4, 6]) {
    const page = searchOf(service, context, { query: 'alpha', queryEmbedding: [1, 0], limit: 2, offset });
    assert.equal(page.total, 7, `offset=${offset} total`);
    assert.equal(page.nextOffset, offset + 2 < 7 ? offset + 2 : null, `offset=${offset} nextOffset`);
    assert.ok(keysOf(page).length <= 2);
    for (const key of keysOf(page)) {
      assert.ok(!seen.has(key), `duplicate ${key}`);
      seen.add(key);
    }
  }
  assert.equal(seen.size, 7);
  for (const id of ['knw-l1', 'knw-l2', 'knw-l3', 'knw-l4', 'knw-l5', 'knw-v2', 'knw-v3']) {
    assert.ok([...seen].some((key) => key.startsWith(`${id}@`)), `missing ${id}`);
  }
});

test('EL12LIVE2B3A 纯向量：词面池空时向量独有条目成页，total=向量数', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-v1', 1, 'ACTIVE', 'alpha vector one') },
    { tenant: context, record: recordOf('knw-v2', 1, 'ACTIVE', 'alpha vector two') },
  ];
  const embeddings: EmbeddingRow[] = [
    { knowledgeId: 'knw-v1', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.95, 0.05] },
    { knowledgeId: 'knw-v2', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.9, 0.1] },
  ];
  const { store } = makeStore({ rows, ftsEnabled: true, ftsRows: [], embeddings });
  const service = serviceOf(store, hybridOptions());
  const page = searchOf(service, context, { query: 'alpha', queryEmbedding: [1, 0], limit: 2, offset: 0 });
  assert.equal(page.total, 2);
  assert.deepEqual(keysOf(page).sort(), ['knw-v1@1', 'knw-v2@1']);
  assert.equal(page.nextOffset, null);
});

test('EL12LIVE2B3A 出口撤回：限次整页重取校正 total 成功，重取后页不含失效项', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-a-flip', 1, 'ACTIVE', 'alpha flip item') },
    { tenant: context, record: recordOf('knw-l1', 1, 'ACTIVE', 'alpha page one') },
    { tenant: context, record: recordOf('knw-l2', 1, 'ACTIVE', 'alpha page two') },
    { tenant: context, record: recordOf('knw-l3', 1, 'ACTIVE', 'alpha page three') },
    { tenant: context, record: recordOf('knw-l4', 1, 'ACTIVE', 'alpha page four') },
    { tenant: context, record: recordOf('knw-v1', 1, 'ACTIVE', 'alpha vector one') },
  ];
  const embeddings: EmbeddingRow[] = [
    { knowledgeId: 'knw-v1', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.95, 0.05] },
  ];
  const { store, calls } = makeStore({ rows, ftsEnabled: true, ftsRows: rows.slice(0, 5), embeddings });
  const innerRelease = store.releaseWithdrawal.bind(store);
  // 台账在第 3 次及以上核对 knw-a-flip 时返回撤回（模拟取窗与出口之间发生的并发撤回，此后持久）。
  let flipGateCalls = 0;
  store.releaseWithdrawal = (id: string, revision: number, tenant?: Tenant) => {
    if (id === 'knw-a-flip') {
      flipGateCalls += 1;
      if (flipGateCalls >= 3) return { releaseId: 'rel-1', reason: 'WITHDRAWN', code: 'SAFETY' };
    }
    return innerRelease(id, revision, tenant);
  };
  const service = serviceOf(store, hybridOptions());
  const page = searchOf(service, context, { query: 'alpha', queryEmbedding: [1, 0], limit: 2, offset: 0 });
  assert.ok(flipGateCalls >= 3, `flipGateCalls=${flipGateCalls}`);
  assert.ok(calls.ftsPage.length >= 3, `ftsPage calls=${calls.ftsPage.length}`);
  assert.equal(page.total, 5);
  assert.deepEqual(keysOf(page), ['knw-l1@1', 'knw-v1@1']);
  assert.ok(!keysOf(page).some((key) => key.startsWith('knw-a-flip@')));
  // 成功含限次整页重取：召回不等于使用，不虚记 usage。
  assert.equal(calls.usageFact.length, 0);
});

test('EL12LIVE2B3A 出口撤回：历次整页重取均见失效项时耗尽拒绝（fail-closed 抛错）', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-a-flip', 1, 'ACTIVE', 'alpha flip item') },
    { tenant: context, record: recordOf('knw-l1', 1, 'ACTIVE', 'alpha page one') },
    { tenant: context, record: recordOf('knw-l2', 1, 'ACTIVE', 'alpha page two') },
    { tenant: context, record: recordOf('knw-v1', 1, 'ACTIVE', 'alpha vector one') },
  ];
  const embeddings: EmbeddingRow[] = [
    { knowledgeId: 'knw-v1', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.95, 0.05] },
  ];
  const { store, calls } = makeStore({ rows, ftsEnabled: true, ftsRows: rows.slice(0, 3), embeddings });
  const innerRelease = store.releaseWithdrawal.bind(store);
  // 台账只在出口核对（奇数次且 >=3）报撤回、扫描核对放行：每次整页重取都复现失效，直至限次耗尽。
  let flipGateCalls = 0;
  store.releaseWithdrawal = (id: string, revision: number, tenant?: Tenant) => {
    if (id === 'knw-a-flip') {
      flipGateCalls += 1;
      if (flipGateCalls >= 3 && flipGateCalls % 2 === 1) return { releaseId: 'rel-1', reason: 'WITHDRAWN', code: 'SAFETY' };
    }
    return innerRelease(id, revision, tenant);
  };
  const service = serviceOf(store, hybridOptions());
  assert.throws(
    () => searchOf(service, context, { query: 'alpha', queryEmbedding: [1, 0], limit: 2, offset: 0 }),
    /KNOWLEDGE_FUSION_EXIT_REVOKED/,
  );
  assert.ok(calls.usageFact.length === 0, '耗尽拒绝不得记 usage');
});

// ===== EL12LIVE2B3AR（CR01/CR03 返工）+ EL12LIVE2B3AR2（移除闸前直读死分支，统一闸后探针重排）：融合降级与披露合同 =====

type FusionLiveFtsPort = (
  match: string,
  states: string[],
  pluginId: string,
  projectId: string | undefined,
  facets: unknown,
  offset: number,
  limit: number,
  tenant: { orgId?: string; region?: string },
  probes?: ReadonlyArray<{ id: string; revision: number }>,
) => {
  items: ReturnType<typeof recordOf>[];
  total: number;
  refs: Array<{ id: string; revision: number; digest: string; state: string }>;
  excluded: Array<{ knowledgeId: string; revision: number; reason: string }>;
  excludedTruncated: boolean;
  rankData?: {
    probeRanks: Array<{ id: string; revision: number; rank: number | null }>;
    windowRefs: Array<{ id: string; revision: number; digest: string; state: string }>;
  };
};

/** 模拟 §9 liveFtsPage 真实合同：valid 为同域+状态+词面命中后每 id 取最新修订的闸后全序（按 id 升序）；
 *  带 probes 才回 rankData，probe 名次按精确 (id,revision) 命中 valid（跨版=null），
 *  邻窗切片 [max(0,offset-K), min(total,offset+limit))。 */
const makeLiveFtsPort = (
  lexical: ReturnType<typeof recordOf>[],
  options: { withRankData?: boolean } = {},
): FusionLiveFtsPort => {
  return (match, states, _pluginId, _projectId, _facets, offset, limit, filter, probes) => {
    const terms = match.split(/\s+/).map((term) => term.replace(/"/g, '')).filter(Boolean);
    const newest = new Map<string, ReturnType<typeof recordOf>>();
    for (const record of lexical) {
      if (!states.includes(record.state)) continue;
      if (!terms.every((term) => JSON.stringify(record).toLowerCase().includes(term))) continue;
      if (!matchesFilter(record.orgId, filter?.orgId) || !matchesFilter(record.region, filter?.region)) continue;
      const current = newest.get(record.knowledgeId);
      if (current === undefined || record.revision > current.revision) newest.set(record.knowledgeId, record);
    }
    const valid = [...newest.values()].sort((a, b) => a.knowledgeId.localeCompare(b.knowledgeId));
    const refs = valid.map((r) => ({ id: r.knowledgeId, revision: r.revision, digest: r.contentDigest, state: r.state }));
    const start = Math.max(0, offset - (probes?.length ?? 0));
    const end = Math.min(valid.length, offset + limit);
    return {
      items: valid.slice(offset, offset + limit),
      total: valid.length,
      refs: refs.slice(offset, offset + limit),
      excluded: [],
      excludedTruncated: false,
      ...(options.withRankData !== false && probes !== undefined && probes.length > 0
        ? {
            rankData: {
              probeRanks: probes.map((probe) => {
                const index = valid.findIndex((r) => r.knowledgeId === probe.id && r.revision === probe.revision);
                return { id: probe.id, revision: probe.revision, rank: index >= 0 ? index : null };
              }),
              windowRefs: refs.slice(start, end),
            },
          }
        : {}),
    };
  };
};

test('EL12LIVE2B3AR §9：liveFtsPage 带 probes 闸后重排（不依赖闸前 rankData），不回退全量重扫，成功不虚记 usage', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-l1', 1, 'ACTIVE', 'alpha page one') },
    { tenant: context, record: recordOf('knw-l2', 1, 'ACTIVE', 'alpha page two') },
    { tenant: context, record: recordOf('knw-v1', 1, 'ACTIVE', 'alpha vector one') },
  ];
  const embeddings: EmbeddingRow[] = [
    { knowledgeId: 'knw-l2', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.9, 0.1] },
    { knowledgeId: 'knw-v1', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.8, 0.2] },
  ];
  const { store, calls } = makeStore({ rows, ftsEnabled: true, ftsRows: rows.slice(0, 2), embeddings });
  const portCalls: Array<ReadonlyArray<{ id: string; revision: number }> | undefined> = [];
  const port = makeLiveFtsPort(rows.slice(0, 2).map((r) => r.record));
  (store as { liveFtsPage?: FusionLiveFtsPort }).liveFtsPage = (...args: Parameters<FusionLiveFtsPort>) => {
    portCalls.push(args[8]);
    return port(...args);
  };
  const service = serviceOf(store, hybridOptions());
  const result = searchOf(service, context, { query: 'alpha', queryEmbedding: [1, 0], limit: 2 });
  assert.ok(result.searchMode === 'HYBRID_RRF_APP_COSINE', `searchMode=${result.searchMode}`);
  assert.equal(result.total, 3);
  assert.ok(keysOf(result).includes('knw-l2@1'), `keys=${JSON.stringify(keysOf(result))}`);
  assert.ok(calls.ftsPage.length === 0, `不得回退 ftsPage 全量重扫：${calls.ftsPage.length}`);
  assert.ok(portCalls.length >= 2, `端口调用=${portCalls.length}`);
  const lastProbes = portCalls[portCalls.length - 1];
  assert.ok(lastProbes !== undefined, '重排名读取必须带 probes');
  assert.deepEqual(lastProbes.map((probe) => probe.id).sort(), ['knw-l2', 'knw-v1']);
  // 无权利到期项的成功检索不虚记 usage（按实际结果）。
  assert.equal(calls.usageFact.length, 0);
});

test('EL12LIVE2B3AR CR02：端口不回 rankData（旧 store 合同）→ 闸后探针重排有效，融合不降级不抛', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-l1', 1, 'ACTIVE', 'alpha page one') },
    { tenant: context, record: recordOf('knw-v1', 1, 'ACTIVE', 'alpha vector one') },
  ];
  const embeddings: EmbeddingRow[] = [
    { knowledgeId: 'knw-v1', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.9, 0.1] },
  ];
  const { store, calls } = makeStore({ rows, ftsEnabled: true, ftsRows: rows.slice(0, 1), embeddings });
  const portCalls: Array<ReadonlyArray<{ id: string; revision: number }> | undefined> = [];
  const port = makeLiveFtsPort(rows.slice(0, 1).map((r) => r.record), { withRankData: false });
  (store as { liveFtsPage?: FusionLiveFtsPort }).liveFtsPage = (...args: Parameters<FusionLiveFtsPort>) => {
    portCalls.push(args[8]);
    return port(...args);
  };
  const service = serviceOf(store, hybridOptions());
  const result = searchOf(service, context, { query: 'alpha', queryEmbedding: [1, 0], limit: 2 });
  assert.ok(result.searchMode === 'HYBRID_RRF_APP_COSINE', `searchMode=${result.searchMode}`);
  assert.equal(result.total, 2);
  assert.ok(keysOf(result).includes('knw-v1@1'), `keys=${JSON.stringify(keysOf(result))}`);
  assert.ok(calls.ftsPage.length === 0, `重排必须经端口而非 ftsPage：${calls.ftsPage.length}`);
  const lastProbes = portCalls[portCalls.length - 1];
  assert.ok(lastProbes !== undefined, '闸后重排仍向端口传 probes');
  assert.deepEqual(lastProbes.map((probe) => probe.id), ['knw-v1']);
  assert.equal(calls.usageFact.length, 0);
});

test('EL12LIVE2B3AR：旧修订向量高分不遮新修订——旧版被闸排除不入页、新修订仍可达、不泄旧正文', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-x', 1, 'ACTIVE', 'alpha zebra old secret') },
    { tenant: context, record: recordOf('knw-x', 2, 'ACTIVE', 'alpha new body') },
    { tenant: context, record: recordOf('knw-l1', 1, 'ACTIVE', 'alpha lexical one') },
  ];
  const embeddings: EmbeddingRow[] = [
    { knowledgeId: 'knw-x', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.99, 0.01] },
    { knowledgeId: 'knw-x', revision: 2, orgId: 'org-a', region: 'region-a', vector: [0.9, 0.1] },
  ];
  const { store, calls } = makeStore({ rows, ftsEnabled: true, ftsRows: rows, embeddings });
  (store as { liveFtsPage?: FusionLiveFtsPort }).liveFtsPage = makeLiveFtsPort(rows.map((r) => r.record));
  const service = serviceOf(store, hybridOptions());
  const result = searchOf(service, context, { query: 'alpha', queryEmbedding: [1, 0] });
  const keys = keysOf(result);
  assert.ok(keys.includes('knw-x@2'), `keys=${JSON.stringify(keys)}`);
  assert.ok(!keys.some((key) => key.startsWith('knw-x@1')), `旧修订不得入页：${JSON.stringify(keys)}`);
  assert.ok(!result.items.some((item) => item.title.includes('secret')));
  const reasons = exclusionsOf(result);
  assert.ok(reasons.includes('knw-x@1:SUPERSEDED'), `reasons=${JSON.stringify(reasons)}`);
  assert.equal(calls.usageFact.length, 0);
});

test('EL12LIVE2B3AR2：无 profile/无收窄仍过滤到期无权高排名向量项并闸后重排，RIGHTS_EXPIRED 幂等恰一次，不虚记 usage', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-exp', 1, 'ACTIVE', 'alpha expired authority', { authority: { expiresAt: '2020-01-01' } }) },
    { tenant: context, record: recordOf('knw-ok', 1, 'ACTIVE', 'alpha ok item') },
    { tenant: context, record: recordOf('knw-l1', 1, 'ACTIVE', 'alpha lexical one') },
  ];
  const embeddings: EmbeddingRow[] = [
    { knowledgeId: 'knw-exp', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.99, 0.01] },
    { knowledgeId: 'knw-ok', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.9, 0.1] },
  ];
  const { store, calls } = makeStore({ rows, ftsEnabled: true, ftsRows: rows, embeddings });
  (store as { liveFtsPage?: FusionLiveFtsPort }).liveFtsPage = makeLiveFtsPort(rows.map((r) => r.record));
  const service = serviceOf(store, hybridOptions());
  const result = searchOf(service, context, { query: 'alpha', queryEmbedding: [1, 0] });
  assert.ok(!keysOf(result).includes('knw-exp@1'), `keys=${JSON.stringify(keysOf(result))}`);
  const reasons = exclusionsOf(result);
  assert.ok(reasons.includes('knw-exp@1:AUTHORITY_EXPIRED'), `reasons=${JSON.stringify(reasons)}`);
  assert.ok(keysOf(result).includes('knw-ok@1'), `keys=${JSON.stringify(keysOf(result))}`);
  // 真实到期经影响索引 recordChangeImpact：幂等键 knowledge+revision+kind，两次检索只落一条 RIGHTS_EXPIRED。
  const impacts = () => calls.changeImpact.filter((entry) => entry.changeKind === 'RIGHTS_EXPIRED');
  searchOf(service, context, { query: 'alpha', queryEmbedding: [1, 0] });
  assert.equal(impacts().length, 1, `impacts=${JSON.stringify(calls.changeImpact)}`);
  assert.deepEqual(impacts()[0], { knowledgeId: 'knw-exp', revision: 1, changeKind: 'RIGHTS_EXPIRED', actor: 'system:authority-evaluation' });
  // 召回/排除不等于使用：不虚写 usage。
  assert.equal(calls.usageFact.length, 0);
});

test('EL12LIVE2B3AR(CR01)：探针重排命中已知 cap→降级经闸词法安全页（真 total、收窄量 null、degraded 披露）', () => {
  const rows: Row[] = Array.from({ length: 510 }, (_, i) => ({
    tenant: context,
    record: recordOf(`knw-f${String(i).padStart(4, '0')}`, 1, 'ACTIVE', `alpha pool item ${i}`),
  }));
  rows.push({ tenant: context, record: recordOf('knw-fvec', 1, 'ACTIVE', 'alpha vector pool item') });
  const embeddings: EmbeddingRow[] = [
    { knowledgeId: 'knw-fvec', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.9, 0.1] },
  ];
  const { store, calls } = makeStore({ rows, ftsEnabled: true, ftsRows: rows, embeddings });
  const service = serviceOf(store, hybridOptions());
  const result = searchOf(service, context, { query: 'alpha', queryEmbedding: [1, 0], roleId: 'role-card', limit: 20 }) as SearchResultLike & {
    degraded?: Array<{ channel: string; reason: string }>;
    narrowedTotal?: number | null;
    matched?: number | null;
  };
  assert.equal(result.searchMode, 'FTS5_TRIGRAM');
  assert.ok(
    (result.degraded ?? []).some((entry) => entry.channel === 'fusion' && entry.reason === 'FUSION_SCAN_TRUNCATED'),
    `degraded=${JSON.stringify(result.degraded)}`,
  );
  assert.equal(result.total, 511);
  assert.equal(result.narrowedTotal, null);
  assert.equal(result.matched, null);
  assert.equal(result.items.length, 20);
  assert.ok(result.items.every((item) => item.state === 'ACTIVE'));
  assert.ok(!keysOf(result).includes('knw-fvec@1'));
  assert.equal(calls.usageFact.length, 0);
});

test('EL12LIVE2B3AR(CR03)：向量候选全部被排除（visible=0）时排除披露不丢、无撤回正文', () => {
  const rows: Row[] = [
    { tenant: context, record: recordOf('knw-lex', 1, 'ACTIVE', 'alpha lexical ok') },
    { tenant: context, record: recordOf('knw-vec-wd', 1, 'ACTIVE', 'alpha vec withdrawn secret') },
    { tenant: context, record: recordOf('knw-vec-rev', 1, 'REVOKED', 'alpha vec revoked secret') },
  ];
  const embeddings: EmbeddingRow[] = [
    { knowledgeId: 'knw-vec-wd', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.99, 0.01] },
    { knowledgeId: 'knw-vec-rev', revision: 1, orgId: 'org-a', region: 'region-a', vector: [0.9, 0.1] },
  ];
  const { store, calls } = makeStore({
    rows,
    ftsEnabled: true,
    ftsRows: [rows[0]],
    embeddings,
    withdrawals: [{ tenant: context, id: 'knw-vec-wd', revision: 1 }],
  });
  const service = serviceOf(store, hybridOptions());
  const result = searchOf(service, context, { query: 'alpha', queryEmbedding: [1, 0], states: ['ACTIVE', 'REVOKED'] });
  assert.equal(result.searchMode, 'FTS5_TRIGRAM');
  assert.deepEqual(keysOf(result), ['knw-lex@1']);
  assert.ok(!result.items.some((item) => item.title.includes('secret')));
  const reasons = exclusionsOf(result);
  assert.ok(reasons.includes('knw-vec-wd@1:WITHDRAWN'), `reasons=${JSON.stringify(reasons)}`);
  assert.ok(reasons.includes('knw-vec-rev@1:REVOKED'), `reasons=${JSON.stringify(reasons)}`);
  assert.equal(calls.usageFact.length, 0);
});
