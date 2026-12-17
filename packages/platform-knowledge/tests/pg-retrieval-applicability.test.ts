// 服务层检索合同回归（KNW-23/KNW-01）：连真实 PostgreSQL（统一建库入口 createFixtureDatabase 建 ecpknw_ 族临时库），
// 经 KnowledgeService（注入 PgKnowledgeStore，构造函数 WP-A：已装配存储实例直接注入）到 PG 真实分页。
// 合同：EDC 适用过滤必须在分页前完成——声明异族卡片不挤占页名额；total 保持原始候选数（现合同语义），
// 跨页用返回的 nextOffset 游标继续；同条件走查不重不漏；租户/项目隔离。
// 夹具全部为合成数据。运行：node scripts/run-tests.mjs tests/pg-retrieval-applicability.test.ts
import test from 'node:test';
import { isolatedPgTarget } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgKnowledgeStore } from '../src/pg/index.ts';
import { KnowledgeService } from '../src/service.ts';
import { canonical } from '../src/schema.ts';
import { PROFILE_FIELD_KEYS } from '../src/profile/project-profile.ts';
import type { PgKnowledgeConn } from '../src/pg/store/connection.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 隔离实例标记：集中校验包装器注入的真实 PG 配置（绝不回落硬编码 PSQL 路径/缺省口令）。
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const SKIP_REASON = '只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const PG_MODULE = join(PACKAGE_ROOT, '..', 'platform-control', 'node_modules', 'pg');
// 统一建库入口建库（before 里判隔离 env 后调用）：库名 ecpknw_ 族随机，连接串/记账由入口返回。
let DATABASE: string;
let CONNECTION: string;

const PLUGIN = 'p';
const CTX_A = { pluginId: PLUGIN, projectId: 'PROJ-A', orgId: 'org-a' };

// 卡片元数据样例沿用 knw-01-30-wiring.test.ts（appliesTo.edcFamilies 声明优先）。
const card = (edcFamilies: string[]) => ({
  scenarioFamily: 'rule-design' as const,
  appliesTo: { pageSet: ['EC'], edcFamilies },
  evidenceSlots: [{ slot: 'rule-source', sourcePriority: ['protocol'], requiredWhen: 'always' }],
  triage: [{ page: 'EC', rule: 'rule-1' }],
  conflictsWith: [],
});

type DraftOverrides = { title?: string; edcFamilies?: string[]; orgId?: string; scope?: 'plugin' | 'project'; projectId?: string };

const draft = (id: string, overrides: DraftOverrides = {}) => ({
  knowledgeId: id,
  scope: overrides.scope ?? ('plugin' as const),
  pluginId: PLUGIN,
  kind: 'technical_method' as const,
  title: overrides.title ?? `${id} report method`,
  problemSignal: '信号',
  cause: '原因',
  method: '方法文本',
  scenarios: [] as string[],
  edc: ['EDC-A'],
  topics: ['row-logic'],
  preconditions: [] as string[],
  notApplicable: [] as string[],
  counterexamples: [] as string[],
  sources: [] as string[],
  cardMeta: card(overrides.edcFamilies ?? ['edc-a']),
  ...(overrides.orgId ? { orgId: overrides.orgId } : {}),
  ...(overrides.projectId ? { projectId: overrides.projectId } : {}),
});

// 同关键词 'report' 的候选序（按正文长度升序）恰好为：异族 → A → B → C。
// 异族标题最短，保证它是候选第 1 条（验证首条为异族时不挤占名额）。
// appliesTo.edcFamilies 是小写 token（parseCardMeta 收紧），归一后与档案族 'EDC-A' 同键比对；
// 声明与旧式 edc 标签不一致按 EDC_DECLARATION_CONFLICT 失败关闭，故可用卡声明与旧值一致。
const SEEDS: Array<[string, DraftOverrides]> = [
  ['knw-mismatch', { title: 'report x', edcFamilies: ['edc-b'] }],
  ['knw-usable-a', { title: 'report aa', edcFamilies: ['edc-a'] }],
  ['knw-usable-b', { title: 'report aaa', edcFamilies: ['edc-a'] }],
  ['knw-usable-c', { title: 'report aaaa', edcFamilies: ['edc-a'] }],
  ['knw-orphan', { title: 'orphan y', edcFamilies: ['edc-b'] }],
  ['knw-org-b', { title: 'report tenant bb', orgId: 'org-b' }],
  ['knw-proj-b', { title: 'report other proj', scope: 'project', projectId: 'PROJ-B' }],
];

let store: PgKnowledgeStore;
let service: KnowledgeService;

test.before(() => {
  if (!PG_READY) return;
  ({ database: DATABASE, url: CONNECTION } = createFixtureDatabase({ prefix: 'ecpknw_', schemaFiles: [SCHEMA] }));
  store = new PgKnowledgeStore({ connectionString: CONNECTION, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
  // PG 侧档案登记写入面缺失（src/pg 只有 applyProfileCorrection，需要基线修订），
  // 夹具按 knowledge-schema.sql 的 project_profiles 列直接种一条 confirmed 修订，仅作测试基线。
  const conn = (store as unknown as { conn: PgKnowledgeConn }).conn;
  const evidence = [{ kind: 'protocol', locator: 'synthetic://protocol-v1', digest: 'a'.repeat(64) }];
  const field = (value: string | null, confidence: 'high' | 'unknown') => ({
    value,
    confidence,
    evidence: confidence === 'high' ? evidence : [],
  });
  const document = canonical(Object.fromEntries(PROFILE_FIELD_KEYS.map((key) => [key, key === 'edcFamily' ? field('EDC-A', 'high') : field(null, 'unknown')])));
  conn.execute(
    'INSERT INTO project_profiles(project_id,revision,document,input_digest,protocol_version,als_version,status,actor,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    ['PROJ-A', 1, document, 'fixture-profile-digest-1', 'synthetic-protocol-v1', 'synthetic-als-v1', 'confirmed', 'fixture', '2026-12-13T00:00:00.000Z'],
  );
  for (const [id, overrides] of SEEDS) {
    store.insert(draft(id, overrides), 0);
    store.setState(id, 1, 'ACTIVE', '测试激活');
  }
  service = new KnowledgeService(store as unknown as ConstructorParameters<typeof KnowledgeService>[0]);
});

test.after(() => {
  service?.close();
  store?.close();
  // 运行期零 DROP：库名已由统一建库入口记账进延迟删库清单。
});

const ids = (result: { items: Array<{ knowledgeId: string }> }) => result.items.map((item) => item.knowledgeId);
const excludes = (result: { excludedReasons?: Array<{ knowledgeId: string }> }, id: string) =>
  (result.excludedReasons ?? []).some((entry) => entry.knowledgeId === id);

/** 按 nextOffset 游标走完全部分页（不重算偏移），返回逐页与合并 id 序列。 */
function walkAll(context: typeof CTX_A, query: string, limit: number) {
  const pages: Array<ReturnType<KnowledgeService['search']>> = [];
  const seenIds: string[] = [];
  let offset = 0;
  for (let guard = 0; guard < 10; guard += 1) {
    const page = service.search(context, { query, offset, limit });
    pages.push(page);
    seenIds.push(...ids(page));
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  }
  return { pages, seenIds };
}

test('FTS 页长1：首条异族不挤占名额，total 保持原始候选数，跨页 nextOffset 不重不漏', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const page1 = service.search(CTX_A, { query: 'report', offset: 0, limit: 1 });
  assert.equal(page1.searchMode, 'FTS5_TRIGRAM');
  // 原始候选 4 条（异族 + A/B/C，租户/项目外记录不在内）——total 按现合同保持候选数，不折算命中数。
  assert.equal(page1.total, 4);
  assert.equal(page1.items.length, 1);
  assert.equal(ids(page1)[0], 'knw-usable-a', '候选第1条为声明异族，第1页应返回后续有效卡');
  assert.ok(excludes(page1, 'knw-mismatch'), '异族卡以排除原因如实披露');
  const page2 = service.search(CTX_A, { query: 'report', offset: page1.nextOffset ?? 0, limit: 1 });
  assert.equal(ids(page2)[0], 'knw-usable-b');
  const page3 = service.search(CTX_A, { query: 'report', offset: page2.nextOffset ?? 0, limit: 1 });
  assert.equal(ids(page3)[0], 'knw-usable-c');
  assert.equal(page3.nextOffset, null, '候选游标取尽后 nextOffset 为 null');
  const beyond = service.search(CTX_A, { query: 'report', offset: 4, limit: 1 });
  assert.equal(beyond.items.length, 0, '越界偏移返回空页');
  assert.equal(beyond.nextOffset, null);
});

test('FTS 页长2：候选[异族,A,B,C] 第1页为 A 和 B，下一页为 C', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const page1 = service.search(CTX_A, { query: 'report', offset: 0, limit: 2 });
  assert.equal(page1.total, 4);
  assert.deepEqual(ids(page1), ['knw-usable-a', 'knw-usable-b']);
  const page2 = service.search(CTX_A, { query: 'report', offset: page1.nextOffset ?? 0, limit: 2 });
  assert.deepEqual(ids(page2), ['knw-usable-c']);
  assert.equal(page2.nextOffset, null);
});

test('FTS 全量走查（页长1）：三次取页并集恰为可用集，无重复无遗漏无越界条目', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const { seenIds } = walkAll(CTX_A, 'report', 1);
  assert.deepEqual(seenIds, ['knw-usable-a', 'knw-usable-b', 'knw-usable-c']);
});

test('FTS 关键词只命中异族：全排除返回空页并如实给原因', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const result = service.search(CTX_A, { query: 'orphan', limit: 5 });
  assert.deepEqual(ids(result), []);
  assert.equal(result.total, 1);
  assert.ok(excludes(result, 'knw-orphan'));
  assert.equal(result.reason, 'FILTERS_EXCLUDED_ALL');
});

test('空查询（作用域子串路径）：声明过滤在分页前完成，可用集完整且排除有因', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const result = service.search(CTX_A, {});
  assert.equal(result.searchMode, 'SCOPED_UNICODE_SUBSTRING');
  assert.deepEqual(ids(result), ['knw-usable-a', 'knw-usable-b', 'knw-usable-c']);
  assert.equal(result.total, 3);
  assert.equal(result.nextOffset, null);
  assert.ok(excludes(result, 'knw-mismatch'));
  assert.ok(excludes(result, 'knw-orphan'));
});

test('租户隔离：org-b 记录只对 org-b 可见，org-a 原始候选数不含它', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const orgB = service.search({ pluginId: PLUGIN, projectId: 'PROJ-A', orgId: 'org-b' }, { query: 'report', limit: 10 });
  assert.ok(ids(orgB).includes('knw-org-b'), 'org-b 上下文可见本租户记录');
  assert.deepEqual(ids(orgB), ['knw-usable-a', 'knw-usable-b', 'knw-usable-c', 'knw-org-b']);
  const { seenIds } = walkAll(CTX_A, 'report', 1);
  assert.ok(!seenIds.includes('knw-org-b'), 'org-a 任何页都不得出现 org-b 记录');
});

test('项目隔离：project 作用域记录只在归属项目可见，档案按项目各自解析', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const { seenIds } = walkAll(CTX_A, 'report', 1);
  assert.ok(!seenIds.includes('knw-proj-b'), 'PROJ-A 任何页都不得出现 PROJ-B 记录');
  // PROJ-B 无档案 → 不做 EDC 收窄：异族声明不排除，project 作用域记录可见。
  const projB = service.search({ pluginId: PLUGIN, projectId: 'PROJ-B', orgId: 'org-a' }, { query: 'report', limit: 10 });
  assert.ok(ids(projB).includes('knw-proj-b'));
});
