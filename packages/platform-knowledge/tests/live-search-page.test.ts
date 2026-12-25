// EL12LIVE2A 自检：§9 实时召回专用 live 分页端口（PG 下推）。
// 覆盖：精确同域（缺省空串，非通配）、失效语义与排除上界、有效 total/深页/空页、SQL 参数与单次查询、
// service 走 live 端口（无逐行 N+1）、旧无专用口保持原路径。纯内存假连接/假 store，不连 PG、不发外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import { liveFtsPage, LIVE_FTS_EXCLUSION_CAP } from '../src/pg/store/live-search.ts';
import { ftsPage } from '../src/pg/store/search.ts';
import { collectNarrowedPage } from '../src/applicability/profile-narrowing.ts';
import { KnowledgeService } from '../src/service.ts';
import { digest, normalizeDraft } from '../src/schema.ts';
import type { KnowledgeContext, KnowledgeRecord } from '../src/schema.ts';

type QueryCall = { sql: string; args: unknown[] };
const connOf = (responder: (args: unknown[]) => Array<Record<string, unknown>>) => {
  const calls: QueryCall[] = [];
  const conn = {
    query(sql: string, args: unknown[] = []) {
      calls.push({ sql, args: [...args] });
      return responder(args);
    },
    execute() {
      throw new Error('LIVE_SEARCH_READ_ONLY');
    },
  };
  return { conn: conn as unknown as Parameters<typeof liveFtsPage>[0], calls };
};

const bodyRowOf = (knowledgeId: string, revision: number, state: string, title: string) => {
  const normalized = normalizeDraft({
    knowledgeId,
    revision,
    state,
    pluginId: 'dm-dvp',
    orgId: 'org-a',
    region: 'region-a',
    title,
    problemSignal: title,
    cause: title,
    method: title,
    kind: 'technical_method',
    scope: 'plugin',
    scenarios: [],
    edc: [],
    topics: [],
    preconditions: [],
    notApplicable: [],
    counterexamples: [],
    sources: [],
    sourceRefs: [],
    sourceEvidence: [],
    citations: [],
    evidence: [],
    createdAt: '2026-12-22T00:00:00.000Z',
  } as never);
  const contentDigest = digest(normalized);
  return {
    normalized,
    contentDigest,
    row: {
      kind: 'page',
      id: knowledgeId,
      revision,
      digest: contentDigest,
      state,
      created_at: (normalized as { createdAt: string }).createdAt,
      body: JSON.stringify(normalized),
      scope: normalized.scope,
      plugin_id: normalized.pluginId ?? null,
      project_id: normalized.projectId ?? null,
      org_id: normalized.orgId ?? null,
      region: normalized.region ?? null,
    },
  };
};

test('EL12LIVE2A §9 SQL 参数：精确同域空串下推、页窗与排除上界，单次查询', () => {
  const { conn, calls } = connOf(() => [{ kind: 'meta', total: 7 }]);
  const result = liveFtsPage(
    conn,
    '"alpha"',
    ['ACTIVE'],
    'dm-dvp',
    undefined,
    { topics: ['t1'] },
    30,
    10,
    { orgId: '', region: '' },
  );
  assert.equal(result.total, 7);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.refs, []);
  assert.equal(calls.length, 1);
  const { sql, args } = calls[0];
  assert.deepEqual(args, [
    '%alpha%', 'ACTIVE', 'dm-dvp', 'dm-dvp', '', '', '', 't1', '', '', '', '', 10, 30, LIVE_FTS_EXCLUSION_CAP + 1,
  ]);
  assert.ok(sql.includes("AND COALESCE(r.org_id,'')=? AND COALESCE(r.region,'')=?"), 'matched 精确同域');
  assert.ok(sql.includes("WHERE COALESCE(k2.org_id,'')=? AND COALESCE(k2.region,'')=?"), 'latest 精确同域');
  assert.ok(sql.includes('w.org_id=? AND w.region=?'), '撤回台账精确等值');
  assert.ok(sql.includes('LIMIT ? OFFSET ?'), '页窗在 SQL 内');
  assert.ok(!/LIMIT \d/.test(sql), '不硬编码页窗');
  assert.ok(sql.includes('COUNT(*) AS total FROM valid'), '有效 total 同快照');
});

test('EL12LIVE2A §9 页解码与空页：只解当前页，超尾页仍返回有效 total', () => {
  const first = bodyRowOf('knw-page', 2, 'ACTIVE', 'alpha page');
  const second = bodyRowOf('knw-page2', 1, 'CANDIDATE', 'alpha page 2');
  const { conn } = connOf(() => [
    { kind: 'meta', total: 5 },
    { kind: 'excluded', id: 'knw-wd', revision: 1, live_exclusion: 'WITHDRAWN' },
    first.row,
    second.row,
  ]);
  const result = liveFtsPage(conn, '"alpha"', ['ACTIVE', 'CANDIDATE'], 'dm-dvp', 'prj-a', {}, 4, 2, { orgId: 'org-a', region: 'region-a' });
  assert.equal(result.total, 5);
  assert.equal(result.excludedTruncated, false);
  assert.deepEqual(result.excluded, [{ knowledgeId: 'knw-wd', revision: 1, reason: 'WITHDRAWN' }]);
  assert.deepEqual(result.items.map((item) => `${item.knowledgeId}@${item.revision}`), ['knw-page@2', 'knw-page2@1']);
  assert.deepEqual(result.refs.map((ref) => `${ref.id}@${ref.revision}`), ['knw-page@2', 'knw-page2@1']);
  const empty = connOf(() => [{ kind: 'meta', total: 5 }]);
  const beyond = liveFtsPage(empty.conn, '"alpha"', ['ACTIVE'], 'dm-dvp', undefined, {}, 99, 10, { orgId: 'org-a', region: 'region-a' });
  assert.deepEqual(beyond.items, []);
  assert.equal(beyond.total, 5);
});

test('EL12LIVE2A §9 排除上界：同域命中失效项有界，超出如实标注', () => {
  const rows: Array<Record<string, unknown>> = [{ kind: 'meta', total: 0 }];
  for (let i = 0; i <= LIVE_FTS_EXCLUSION_CAP; i += 1) {
    rows.push({ kind: 'excluded', id: `knw-${i}`, revision: 1, live_exclusion: i % 2 === 0 ? 'REVOKED' : 'WITHDRAWN' });
  }
  const { conn } = connOf(() => rows);
  const result = liveFtsPage(conn, '"alpha"', ['ACTIVE'], 'dm-dvp', undefined, {}, 0, 5, { orgId: 'org-a', region: 'region-a' });
  assert.equal(result.excluded.length, LIVE_FTS_EXCLUSION_CAP);
  assert.equal(result.excludedTruncated, true);
  assert.equal(result.excluded[0].knowledgeId, 'knw-0');
});

const storeOf = () => ({
  ftsEnabled: true,
  get() {
    throw new Error('LIVE_N1_GET_FORBIDDEN');
  },
  releaseWithdrawal() {
    throw new Error('LIVE_N1_WITHDRAWAL_FORBIDDEN');
  },
  scoped() {
    return [];
  },
  profileForRetrieval: () => null,
  revalidationOpenTargets: () => new Set<string>(),
  optionalSnapshot: () => undefined,
  saveSnapshot: () => undefined,
  releasePointer: () => undefined,
  releaseGet: () => undefined,
  usageFactRecord: () => true,
  usageFactsFor: () => [],
  retrievalCallRecord: () => true,
  retrievalCallsFor: () => [],
  transaction<T>(action: () => T): T {
    return action();
  },
});

test('EL12LIVE2A service：FTS 走 live 端口，精确空域传入、无逐行 N+1、排除有界透出', () => {
  const liveCalls: Array<Record<string, unknown>> = [];
  const store = {
    ...storeOf(),
    liveFtsPage(
      match: string,
      states: string[],
      pluginId: string,
      projectId: string | undefined,
      facets: unknown,
      offset: number,
      limit: number,
      tenant: { orgId: string; region: string },
    ) {
      liveCalls.push({ match, states: [...states], pluginId, projectId, facets, offset, limit, tenant: { ...tenant } });
      return {
        items: [],
        total: 3,
        refs: [],
        excluded: [{ knowledgeId: 'knw-wd', revision: 1, reason: 'WITHDRAWN' }],
        excludedTruncated: true,
      };
    },
  };
  const service = new KnowledgeService(store as unknown as ConstructorParameters<typeof KnowledgeService>[0]);
  const emptyContext = { pluginId: 'dm-dvp' } as KnowledgeContext;
  const result = service.search(emptyContext, { query: 'alpha', offset: 5, limit: 10 }) as unknown as {
    items: unknown[];
    total: number;
    nextOffset: number | null;
    excludedReasons?: Array<{ knowledgeId: string; revision: number; reason: string }>;
    excludedTruncated?: boolean;
  };
  assert.equal(liveCalls.length, 1);
  assert.deepEqual(liveCalls[0], {
    match: '"alpha"',
    states: ['ACTIVE'],
    pluginId: 'dm-dvp',
    projectId: undefined,
    facets: {},
    offset: 5,
    limit: 10,
    tenant: { orgId: '', region: '' },
  });
  assert.deepEqual(result.items, []);
  assert.equal(result.total, 3);
  assert.equal(result.nextOffset, null);
  assert.deepEqual(result.excludedReasons, [{ knowledgeId: 'knw-wd', revision: 1, reason: 'WITHDRAWN' }]);
  assert.equal(result.excludedTruncated, true);
});

// ===== EL12LIVE2B2：rank 数据口（探针批查）自检 =====

test('EL12LIVE2B2 liveFtsPage probes：单 SQL 快照批查 K 交集绝对名次与邻窗，超尾安全、不跨版借分', () => {
  const { conn, calls } = connOf(() => [
    { kind: 'meta', total: 5 },
    { kind: 'window', id: 'k-b', revision: 2, digest: 'db', state: 'ACTIVE', abs_rank: 3 },
    { kind: 'window', id: 'k-a', revision: 1, digest: 'da', state: 'ACTIVE', abs_rank: 2 },
    { kind: 'probe', id: 'k-a', revision: 1, abs_rank: 2 },
    { kind: 'probe', id: 'k-c', revision: 1, abs_rank: null },
    { kind: 'probe', id: 'k-old', revision: 1, abs_rank: null },
  ]);
  const result = liveFtsPage(
    conn,
    '"alpha"',
    ['ACTIVE'],
    'dm-dvp',
    undefined,
    {},
    2,
    3,
    { orgId: '', region: '' },
    [
      { id: 'k-a', revision: 1 },
      { id: 'k-c', revision: 1 },
      { id: 'k-old', revision: 1 },
    ],
  );
  assert.equal(calls.length, 1, '同一单 SQL 快照');
  const { sql, args } = calls[0];
  assert.ok(sql.includes('ROW_NUMBER() OVER'), 'ranked 对 valid 全序编号');
  assert.ok(sql.includes('VALUES (?, CAST(? AS bigint))'), '探针批查 VALUES');
  assert.ok(sql.includes('LEFT JOIN ranked rk ON rk.id=p.id AND rk.revision=p.revision'), '精确 id+revision 求交');
  // K=3：窗口起点 max(0,2-3)=0，上界 offset+limit=5（total=5 天然夹住）；探针对按入参序。
  assert.deepEqual(args.slice(-8), [0, 5, 'k-a', 1, 'k-c', 1, 'k-old', 1]);
  assert.deepEqual(result.rankData?.windowRefs, [
    { id: 'k-a', revision: 1, digest: 'da', state: 'ACTIVE' },
    { id: 'k-b', revision: 2, digest: 'db', state: 'ACTIVE' },
  ]);
  // abs_rank 1 基 → rank 0 基（与 fusion-page 同基数）；不在池内（含跨版）为 null。
  assert.deepEqual(result.rankData?.probeRanks, [
    { id: 'k-a', revision: 1, rank: 1 },
    { id: 'k-c', revision: 1, rank: null },
    { id: 'k-old', revision: 1, rank: null },
  ]);
  assert.equal(result.total, 5);
});

test('EL12LIVE2B2 liveFtsPage probes：重复 id 拒绝（KNOWLEDGE_PROBE_DUP_ID）', () => {
  const { conn } = connOf(() => [{ kind: 'meta', total: 1 }]);
  assert.throws(
    () =>
      liveFtsPage(conn, '"alpha"', ['ACTIVE'], 'dm-dvp', undefined, {}, 0, 2, { orgId: '', region: '' }, [
        { id: 'k-a', revision: 1 },
        { id: 'k-a', revision: 2 },
      ]),
    /KNOWLEDGE_PROBE_DUP_ID/,
  );
});

test('EL12LIVE2B2 ftsPage 旧回落同法：refs 全序名次即下标，邻窗夹取，旧版/缺席为 null', () => {
  const refRows = [
    { id: 'k0', revision: 1, digest: 'd0', state: 'ACTIVE', org_id: 'org-a', region: 'region-a' },
    { id: 'k1', revision: 2, digest: 'd1', state: 'ACTIVE', org_id: 'org-a', region: 'region-a' },
    { id: 'k2', revision: 3, digest: 'd2', state: 'ACTIVE', org_id: 'org-a', region: 'region-a' },
    { id: 'k3', revision: 1, digest: 'd3', state: 'ACTIVE', org_id: 'org-a', region: 'region-a' },
  ];
  let queryIndex = 0;
  const { conn, calls } = connOf(() => {
    queryIndex += 1;
    return queryIndex === 1 ? refRows : [];
  });
  const result = ftsPage(conn, '"alpha"', ['ACTIVE'], 'dm-dvp', undefined, {}, 2, 3, { orgId: 'org-a', region: 'region-a' }, [
    { id: 'k1', revision: 2 },
    { id: 'kX', revision: 1 },
    { id: 'k0', revision: 9 },
  ]);
  assert.deepEqual(result.rankData?.probeRanks, [
    { id: 'k1', revision: 2, rank: 1 },
    { id: 'kX', revision: 1, rank: null },
    { id: 'k0', revision: 9, rank: null },
  ]);
  // K=3，offset=2：窗口 [0, min(4,5)) 兼容超尾。
  assert.deepEqual(result.rankData?.windowRefs, [
    { id: 'k0', revision: 1, digest: 'd0', state: 'ACTIVE' },
    { id: 'k1', revision: 2, digest: 'd1', state: 'ACTIVE' },
    { id: 'k2', revision: 3, digest: 'd2', state: 'ACTIVE' },
    { id: 'k3', revision: 1, digest: 'd3', state: 'ACTIVE' },
  ]);
  assert.equal(result.total, 4);
  assert.ok(calls.length >= 1);
  assert.throws(
    () => ftsPage(conn, '"alpha"', ['ACTIVE'], 'dm-dvp', undefined, {}, 0, 2, { orgId: 'org-a', region: 'region-a' }, [{ id: 'k0', revision: 1 }, { id: 'k0', revision: 2 }]),
    /KNOWLEDGE_PROBE_DUP_ID/,
  );
});

const probeCandidateOf = (id: string, revision: number, roles?: string[]): KnowledgeRecord =>
  ({ knowledgeId: id, revision, topics: [], scenarios: [], ...(roles ? { roles } : {}) } as unknown as KnowledgeRecord);

test('EL12LIVE2B2 collectNarrowedPage probes：收窄后名次、排除不占名次、旧版 null、耗尽不截断', () => {
  const pool = [
    probeCandidateOf('n0', 1, ['r1']),
    probeCandidateOf('n1', 1, ['r2']),
    probeCandidateOf('n2', 2, ['r1']),
    probeCandidateOf('n3', 1),
    probeCandidateOf('n4', 3, ['r1']),
  ];
  const probeRefs = [
    { id: 'n0', revision: 1, digest: 'd0', state: 'ACTIVE' },
    { id: 'n1', revision: 1, digest: 'd1', state: 'ACTIVE' },
    { id: 'n2', revision: 2, digest: 'd2', state: 'ACTIVE' },
    { id: 'n3', revision: 1, digest: 'd3', state: 'ACTIVE' },
    { id: 'n4', revision: 3, digest: 'd4', state: 'ACTIVE' },
  ];
  const fetchPage = (offset: number, limit: number) => ({
    items: pool.slice(offset, offset + limit),
    total: pool.length,
    refs: probeRefs.slice(offset, offset + limit),
  });
  const page = collectNarrowedPage(fetchPage, null, 0, 2, 10, undefined, undefined, { roleId: 'r1' }, [
    { id: 'n2', revision: 2 },
    { id: 'n3', revision: 1 },
    { id: 'n4', revision: 9 },
    { id: 'nX', revision: 1 },
  ]);
  // n1 因 ROLE_NOT_APPLICABLE 排除不占名次：kept 序 = n0(0), n2(1), n3(2), n4(3)。
  assert.deepEqual(page.probeRanks, [
    { id: 'n2', revision: 2, rank: 1 },
    { id: 'n3', revision: 1, rank: 2 },
    { id: 'n4', revision: 9, rank: null },
    { id: 'nX', revision: 1, rank: null },
  ]);
  assert.deepEqual(page.items.map((item) => `${item.knowledgeId}@${item.revision}`), ['n0@1', 'n2@2', 'n3@1', 'n4@3']);
  assert.equal(page.truncated, false, '探针模式扫描至耗尽不截断');
  assert.equal(page.nextOffset, 5);
});

test('EL12LIVE2B2 collectNarrowedPage probes：自 0 全扫描（offset 前命中可采）、页上限如实截断、重复 id 拒绝', () => {
  const pool = [
    probeCandidateOf('g0', 1),
    probeCandidateOf('g1', 1),
    probeCandidateOf('g2', 1),
    probeCandidateOf('g3', 1),
    probeCandidateOf('g4', 1),
  ];
  const probeRefs = pool.map((_, index) => ({ id: `g${index}`, revision: 1, digest: `d${index}`, state: 'ACTIVE' }));
  const fetchPage = (offset: number, limit: number) => ({
    items: pool.slice(offset, offset + limit),
    total: pool.length,
    refs: probeRefs.slice(offset, offset + limit),
  });
  const before = collectNarrowedPage(fetchPage, null, 3, 2, 10, undefined, undefined, undefined, [{ id: 'g0', revision: 1 }]);
  assert.deepEqual(before.probeRanks, [{ id: 'g0', revision: 1, rank: 0 }], 'offset=3 仍自 0 全扫描');
  assert.equal(before.items.length, 5);
  const capped = collectNarrowedPage(
    (probeOffset: number, probeLimit: number) => ({
      items: [probeCandidateOf(`h${probeOffset}`, 1)],
      total: 40,
      refs: [{ id: `h${probeOffset}`, revision: 1, digest: 'd', state: 'ACTIVE' }],
    }),
    null,
    0,
    2,
    10,
    undefined,
    undefined,
    undefined,
    [{ id: 'h0', revision: 1 }, { id: 'h39', revision: 1 }],
  );
  assert.deepEqual(capped.probeRanks, [
    { id: 'h0', revision: 1, rank: 0 },
    { id: 'h39', revision: 1, rank: null },
  ]);
  assert.equal(capped.truncated, true, 'maxPages 上限未耗尽如实截断');
  assert.throws(
    () => collectNarrowedPage(fetchPage, null, 0, 2, 10, undefined, undefined, undefined, [{ id: 'g0', revision: 1 }, { id: 'g0', revision: 2 }]),
    /KNOWLEDGE_PROBE_DUP_ID/,
  );
});

// ===== EL12LIVE2B2R：CR01 SQL 叶归属结构核 + CR02 空查询探针合同 =====

test('EL12LIVE2B2R CR01 liveFtsPage probes：整 SQL 每个 UNION 叶归属/投影/FROM 顺序/占位数一致', () => {
  const { conn, calls } = connOf(() => [
    { kind: 'meta', total: 1 },
    { kind: 'window', id: 'k-a', revision: 1, digest: 'da', state: 'ACTIVE', abs_rank: 1 },
    { kind: 'probe', id: 'k-a', revision: 1, abs_rank: 1 },
    { kind: 'probe', id: 'k-z', revision: 1, abs_rank: null },
  ]);
  liveFtsPage(conn, '"alpha"', ['ACTIVE'], 'dm-dvp', undefined, {}, 1, 2, { orgId: '', region: '' }, [
    { id: 'k-a', revision: 1 },
    { id: 'k-z', revision: 1 },
  ]);
  const { sql, args } = calls[0];
  // 叶级结构：按 UNION ALL 切片，每叶投影 kind 与自身 FROM/JOIN 必须同叶（CR01 回归：探针支曾拼进
  // excluded 投影与 FROM 之间，致 excluded 叶丢 FROM、probe 叶尾巴挂上 FROM excluded e）。
  const leaves = sql.split('UNION ALL').map((leaf) => leaf.trim());
  assert.equal(leaves.length, 5, `应为 meta/excluded/window/probe/page 五叶，实得 ${leaves.length}`);
  const leafWith = (needle: string) => leaves.find((leaf) => leaf.includes(needle));
  const excludedLeaf = leafWith("SELECT 'excluded'");
  assert.ok(excludedLeaf !== undefined && excludedLeaf.includes('FROM excluded e'), 'excluded 叶自带 FROM excluded e');
  const windowLeaf = leafWith("SELECT 'window'");
  assert.ok(windowLeaf !== undefined && /FROM \(/.test(windowLeaf) && windowLeaf.includes('FROM ranked'), 'window 叶自带 ranked 邻窗子查询');
  const probeLeaf = leafWith("SELECT 'probe'");
  assert.ok(
    probeLeaf !== undefined && probeLeaf.includes('FROM (VALUES') && probeLeaf.includes('LEFT JOIN ranked rk ON rk.id=p.id AND rk.revision=p.revision'),
    'probe 叶自带 VALUES 批查与精确 id+revision JOIN',
  );
  const pageLeaf = leafWith("SELECT 'page'");
  assert.ok(pageLeaf !== undefined && pageLeaf.includes('FROM page p'), 'page 叶自带 FROM page p');
  // 叶序：excluded 投影 < excluded FROM < window < probe < page。
  const at = (needle: string) => sql.indexOf(needle);
  assert.ok(at("SELECT 'excluded'") < at('FROM excluded e'), 'excluded 投影在其 FROM 前');
  assert.ok(at('FROM excluded e') < at("SELECT 'window'"), 'window 叶在 excluded FROM 之后');
  assert.ok(at("SELECT 'window'") < at("SELECT 'probe'"), 'probe 叶在 window 之后');
  assert.ok(at("SELECT 'probe'") < at("SELECT 'page'"), 'page 叶最后');
  // 占位符与实参一一对应（列数/占位结构核，非仅 includes 子串）。
  assert.equal((sql.match(/\?/g) ?? []).length, args.length, '占位符数=实参数');
  assert.deepEqual(args.slice(-6), [0, 3, 'k-a', 1, 'k-z', 1], '窗口起止与探针对按序在尾部');
});

test('EL12LIVE2B2R CR02 liveFtsPage 空查询：无/空探针兼容、多探针全 null+空邻窗、重复 id 拒绝', () => {
  const { conn } = connOf(() => []);
  const none = liveFtsPage(conn, '   ', ['ACTIVE'], 'dm-dvp', undefined, {}, 0, 5, { orgId: '', region: '' });
  assert.equal(none.rankData, undefined, '未传探针旧口形状不变');
  assert.equal(none.total, 0);
  const emptyList = liveFtsPage(conn, '', ['ACTIVE'], 'dm-dvp', undefined, {}, 0, 5, { orgId: '', region: '' }, []);
  assert.equal(emptyList.rankData, undefined, '空数组等同未传');
  const multi = liveFtsPage(conn, '', ['ACTIVE'], 'dm-dvp', undefined, {}, 3, 5, { orgId: '', region: '' }, [
    { id: 'k-a', revision: 1 },
    { id: 'k-b', revision: 2 },
  ]);
  assert.deepEqual(multi.rankData, {
    probeRanks: [
      { id: 'k-a', revision: 1, rank: null },
      { id: 'k-b', revision: 2, rank: null },
    ],
    windowRefs: [],
  });
  assert.deepEqual(multi.items, []);
  assert.equal(multi.total, 0);
  assert.throws(
    () => liveFtsPage(conn, '', ['ACTIVE'], 'dm-dvp', undefined, {}, 0, 5, { orgId: '', region: '' }, [{ id: 'k-a', revision: 1 }, { id: 'k-a', revision: 2 }]),
    /KNOWLEDGE_PROBE_DUP_ID/,
    '空 terms 也校验重复 id',
  );
});

test('EL12LIVE2B2R CR02 ftsPage 空查询：无/空探针兼容、多探针全 null+空邻窗、重复 id 拒绝', () => {
  const { conn, calls } = connOf(() => []);
  const none = ftsPage(conn, '   ', ['ACTIVE'], 'dm-dvp', undefined, {}, 0, 5, { orgId: 'org-a', region: 'region-a' });
  assert.equal(none.rankData, undefined, '未传探针旧口形状不变');
  const emptyList = ftsPage(conn, '', ['ACTIVE'], 'dm-dvp', undefined, {}, 0, 5, { orgId: 'org-a', region: 'region-a' }, []);
  assert.equal(emptyList.rankData, undefined, '空数组等同未传');
  const multi = ftsPage(conn, '', ['ACTIVE'], 'dm-dvp', undefined, {}, 3, 5, { orgId: 'org-a', region: 'region-a' }, [
    { id: 'k-a', revision: 1 },
    { id: 'k-b', revision: 2 },
  ]);
  assert.deepEqual(multi.rankData, {
    probeRanks: [
      { id: 'k-a', revision: 1, rank: null },
      { id: 'k-b', revision: 2, rank: null },
    ],
    windowRefs: [],
  });
  assert.equal(multi.total, 0);
  assert.equal(calls.length, 0, '空查询不发 SQL');
  assert.throws(
    () => ftsPage(conn, '', ['ACTIVE'], 'dm-dvp', undefined, {}, 0, 5, { orgId: 'org-a', region: 'region-a' }, [{ id: 'k-a', revision: 1 }, { id: 'k-a', revision: 2 }]),
    /KNOWLEDGE_PROBE_DUP_ID/,
    '空 terms 也校验重复 id',
  );
});
