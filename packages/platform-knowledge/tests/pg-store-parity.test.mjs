// WP-A 服务面补齐的 PG 域合同测试：真实 PostgreSQL（隔离自建实例，统一建库入口 createFixtureDatabase 建 ecpknw_ 族临时库）。
// 对每个新转发/新实现方法至少一正例（写入→读回一致）与一边界（空值/缺行默认值对齐 SQLite 口），
// 事务用例含异常回滚。夹具全部为合成数据。真实 PG 配置由隔离包装器注入并由 deferred-drop.mjs 集中校验：
// 缺 EC_TEST_PG_RUN → 真实用例显式 skip（绝不探测/连接既有实例）；宣称了 run 但环境不完整 → 抛错。
// 运行（仓库根）：node scripts/lib/isolated-pg.cjs node --test packages/platform-knowledge/tests/pg-store-parity.test.mjs
import test from 'node:test';
import { isolatedPgTarget } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgKnowledgeStore } from '../src/pg/index.ts';
import { usageFactRecord, usageFactsFor } from '../src/pg/store/usage-facts.ts';
import { retrievalCallRecord, retrievalCallsFor } from '../src/pg/store/retrieval-calls.ts';
import { triageDecisionGet, triageDecisionUpsert } from '../src/pg/store/triage.ts';
import { regionRevocationState, regionWatermarkRecord } from '../src/pg/store/revocation-watermark.ts';
import { REGION_WATERMARK_UNTRUSTED, regionWatermarkVerdict } from '../src/revocation/watermark.ts';
import { applyProfileCorrection } from '../src/pg/store/profile-correction.ts';
import { listTaxonomyTerms, registerTaxonomyTerm, resolveTaxonomyTerm } from '../src/pg/store/taxonomy.ts';
import { recordChangeImpact } from '../src/pg/store/change-impact.ts';
import { createBusinessOwnerBindingStore } from '../src/pg/store/business-owners.ts';
import { buildRetrievalCall } from '../src/retrieval/retrieval-call-ledger.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 隔离实例标记：集中校验包装器注入的真实 PG 配置（绝不回落硬编码 PSQL 路径/缺省口令）。
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const SKIP_REASON = '只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const PG_MODULE = join(PACKAGE_ROOT, '..', 'platform-control', 'node_modules', 'pg');
// 统一建库入口建库（before 里判隔离 env 后调用）：库名 ecpknw_ 族随机，连接串由入口返回。
let DATABASE = null;
let CONNECTION = null;

function draft(knowledgeId, overrides = {}) {
  return {
    knowledgeId,
    scope: 'shared',
    kind: 'technical_method',
    title: `${knowledgeId} 标题`,
    problemSignal: '问题信号',
    cause: '原因',
    method: '方法',
    scenarios: ['场景A'],
    edc: ['EDC-A'],
    topics: ['主题A'],
    preconditions: [],
    notApplicable: [],
    counterexamples: [],
    sources: [],
    ...overrides,
  };
}

function fact(overrides = {}) {
  return {
    factId: 'fact-1',
    kind: 'CITED',
    runId: 'run-1',
    roleId: 'role-1',
    knowledge: { knowledgeId: 'knw-1', revision: 1 },
    observation: { observed: true, at: '2026-12-13T00:00:00.000Z', evidenceRef: 'ref-1' },
    ...overrides,
  };
}

let store;
let conn;

test.before(() => {
  if (!PG_READY) return;
  ({ database: DATABASE, url: CONNECTION } = createFixtureDatabase({ prefix: 'ecpknw_', schemaFiles: [SCHEMA] }));
  store = new PgKnowledgeStore({ connectionString: CONNECTION, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
  conn = (store).getConnection();
});

test.after(() => {
  store?.close();
});

test('usageFactRecord：入账幂等，读回观测状态一致', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  assert.equal(usageFactRecord(conn, fact({ factId: 'uf-1' })), true);
  assert.equal(usageFactRecord(conn, fact({ factId: 'uf-1' })), false, '同 fact_id 重复写返回 false');
  // 缺观测：落库为未观测，读回 { observed: false }，不把未知伪装成已观测。
  // （自然键 = run+kind+role+知识/工件修订：换 roleId 避开 uf-1 的自然键幂等。）
  usageFactRecord(conn, fact({ factId: 'uf-2', roleId: 'role-2', observation: { observed: false } }));
  const read = usageFactsFor(conn, 'run-1');
  assert.equal(read.length, 2, 'uf-1 与缺观测的 uf-2 都按 Run 读回');
  assert.deepEqual(read[0].knowledge, { knowledgeId: 'knw-1', revision: 1 });
  assert.deepEqual(read[0].observation, { observed: true, at: '2026-12-13T00:00:00.000Z', evidenceRef: 'ref-1' });
  assert.deepEqual(read.find((row) => row.factId === 'uf-2').observation, { observed: false });
  assert.throws(() => usageFactRecord(conn, fact({ factId: 'uf-3', kind: 'NOT_A_KIND' })), /USAGE_FACT_INVALID/);
  assert.throws(() => usageFactRecord(conn, fact({ factId: '  ' })), /USAGE_FACT_INVALID/);
});

test('learningBudgetGate：20% 上限 CAS 扣减与归还', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const gate = store.learningBudgetGate('scope-parity', 10);
  assert.deepEqual(gate.snapshot(), {
    scopeId: 'scope-parity', totalCases: 10, succeededCases: 0, capPct: 20, maxSucceededCases: 2, updatedAt: gate.snapshot().updatedAt,
  });
  assert.equal(gate.tryReserveSucceeded(), true);
  assert.equal(gate.tryReserveSucceeded(), true);
  assert.equal(gate.tryReserveSucceeded(), false, '超过 floor(total*20%) 拒绝');
  gate.releaseSucceeded();
  assert.equal(gate.snapshot().succeededCases, 1);
  const released = store.learningBudgetGate('scope-parity', 10);
  assert.equal(released.snapshot().succeededCases, 1, '缺省播种不覆盖已有行');
  assert.throws(() => store.learningBudgetGate('', 10), /LEARNING_BUDGET_INVALID/);
});

test('learningProposalInsert/Get：插入→读回一致，同幂等键重复写按主键冲突抛错', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const tenant = { orgId: 'org-proposal', region: 'cn-north' };
  const receipt = {
    orgId: 'org-proposal', region: 'cn-north', idempotencyKey: 'idem-1',
    caseId: 'case-proposal-1', knowledgeId: 'knw-proposal', revision: 3,
    contentDigest: 'digest-content-1', draftDigest: 'digest-draft-1',
  };
  assert.equal(store.learningProposalGet(tenant, 'idem-1'), undefined, '缺行默认：未登记幂等键返回 undefined');
  store.learningProposalInsert(receipt);
  assert.deepEqual(store.learningProposalGet(tenant, 'idem-1'), {
    caseId: 'case-proposal-1', knowledgeId: 'knw-proposal', revision: 3,
    contentDigest: 'digest-content-1', draftDigest: 'digest-draft-1',
  }, '读回与写入一致（revision 经 BIGINT 回读 Number 归一）');
  assert.throws(
    () => store.learningProposalInsert(receipt),
    /learning_proposals_pkey/,
    '同幂等键重复写按主键冲突抛错（对齐 SQLite PRIMARY KEY，不用最后写入覆盖）',
  );
});

test('learningProposal：幂等键按 (org,region) 隔离，缺省租户落空串兜底', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  // 同幂等键不同租户互不命中：org/region 参与主键，冲突只在同租户内发生。
  store.learningProposalInsert({
    orgId: 'org-other', region: 'cn-north', idempotencyKey: 'idem-1', caseId: 'case-proposal-2',
    knowledgeId: 'knw-other', revision: 1, contentDigest: 'digest-c2', draftDigest: 'digest-d2',
  });
  assert.deepEqual(store.learningProposalGet({ orgId: 'org-other', region: 'cn-north' }, 'idem-1'), {
    caseId: 'case-proposal-2', knowledgeId: 'knw-other', revision: 1,
    contentDigest: 'digest-c2', draftDigest: 'digest-d2',
  });
  assert.equal(store.learningProposalGet({ orgId: 'org-proposal', region: 'cn-north' }, 'idem-ghost'), undefined, '缺行默认：他租户键不串号');
  // 缺省 org/region 落空串（SQLite 口 ?? '' 同语义）。
  store.learningProposalInsert({
    idempotencyKey: 'idem-default', caseId: 'case-proposal-3',
    knowledgeId: 'knw-default', revision: 2, contentDigest: 'digest-c3', draftDigest: 'digest-d3',
  });
  assert.deepEqual(store.learningProposalGet({}, 'idem-default'), {
    caseId: 'case-proposal-3', knowledgeId: 'knw-default', revision: 2,
    contentDigest: 'digest-c3', draftDigest: 'digest-d3',
  }, '缺省租户与显式空串租户同义');
});

function learningCase(caseId, overrides = {}) {
  const now = '2026-12-13T00:00:00.000Z';
  return {
    caseId,
    orgId: 'org-list',
    region: 'cn-north',
    pluginId: 'plugin-list',
    sourceEvent: { eventId: `evt-${caseId}`, kind: 'run.failed', runId: `run-${caseId}` },
    hypothesisKey: `hyp-${caseId}`,
    status: 'PENDING',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('learningCasesList：scope 精确过滤、status 过滤、排序与 project_id 缺席只命中无项目个案', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  store.learningCaseInsert(learningCase('lc-1', { createdAt: '2026-12-13T00:00:05.000Z', updatedAt: '2026-12-13T00:00:05.000Z' }));
  store.learningCaseInsert(learningCase('lc-2', { projectId: 'proj-list', createdAt: '2026-12-13T00:00:04.000Z', updatedAt: '2026-12-13T00:00:04.000Z' }));
  store.learningCaseInsert(learningCase('lc-3', { status: 'NO_REUSABLE', createdAt: '2026-12-13T00:00:03.000Z', updatedAt: '2026-12-13T00:00:03.000Z' }));
  store.learningCaseInsert(learningCase('lc-4', { createdAt: '2026-12-13T00:00:03.000Z', updatedAt: '2026-12-13T00:00:03.000Z' }));
  // 干扰行：他 org 与他 plugin，不应进列表。
  store.learningCaseInsert(learningCase('lc-5', { orgId: 'org-other' }));
  store.learningCaseInsert(learningCase('lc-6', { pluginId: 'plugin-other' }));
  const tenant = { orgId: 'org-list', region: 'cn-north' };
  const listed = store.learningCasesList(tenant, 'plugin-list');
  assert.deepEqual(listed.map((row) => row.caseId), ['lc-1', 'lc-3', 'lc-4'],
    'scope 精确过滤（他 org/plugin 不入列）+ created_at DESC、同秒按 case_id ASC');
  assert.deepEqual(listed[0], {
    caseId: 'lc-1', orgId: 'org-list', region: 'cn-north', pluginId: 'plugin-list',
    sourceEvent: { eventId: 'evt-lc-1', kind: 'run.failed', runId: 'run-lc-1' },
    hypothesisKey: 'hyp-lc-1', status: 'PENDING', createdAt: '2026-12-13T00:00:05.000Z', updatedAt: '2026-12-13T00:00:05.000Z',
  }, '读回与写入一致（无项目个案不带 projectId 键）');
  assert.deepEqual(store.learningCasesList(tenant, 'plugin-list', { status: 'PENDING' }).map((row) => row.caseId),
    ['lc-1', 'lc-4'], 'status 过滤叠加在 scope 之上');
  // projectId 缺席 = 只匹配 project_id IS NULL，绝不是全项目通配（lc-2 有项目，缺省列表不见它）。
  assert.deepEqual(listed.map((row) => row.caseId), ['lc-1', 'lc-3', 'lc-4'], '上下文带 projectId 缺席只回无项目个案');
  assert.deepEqual(store.learningCasesList({ ...tenant, projectId: 'proj-list' }, 'plugin-list').map((row) => row.caseId),
    ['lc-2'], '显式 projectId 只命中该项目个案');
  assert.deepEqual(store.learningCasesList({ ...tenant, projectId: 'proj-ghost' }, 'plugin-list'), [], '缺行默认：未知项目返回空数组');
  // 边界：limit 钳制下限（0 → 1），缺省 50 全量回，上限分支（999 → 200）与 store.ts 同一公式保证。
  assert.deepEqual(store.learningCasesList(tenant, 'plugin-list', { limit: 0 }).map((row) => row.caseId), ['lc-1'], 'limit=0 钳到 1');
  assert.deepEqual(store.learningCasesList(tenant, 'plugin-list', { limit: 2 }).map((row) => row.caseId), ['lc-1', 'lc-3'], 'limit=2 截取前两行');
  assert.equal(store.learningCasesList(tenant, 'plugin-list').length, 3, '缺省 limit=50（行数不足 50 全量返回）');
  assert.equal(store.learningCasesList(tenant, 'plugin-list', { limit: 999 }).length, 3, 'limit=999 钳到 200，行数不足全量返回');
  assert.deepEqual(store.learningCasesList({ orgId: 'org-ghost', region: 'cn-north' }, 'plugin-list'), [], '缺行默认：未知租户返回空数组');
});

test('retrievalCallRecord/CallsFor：按 Run 读回命中与装入，call_id 幂等', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const call = buildRetrievalCall({
    callId: 'call-1',
    runId: 'run-call',
    roleId: 'role-1',
    snapshotDigest: 'snap-1',
    resultDigest: 'res-1',
    query: '访视',
    hits: [{ knowledgeId: 'knw-1', revision: 1 }],
    loaded: [{ knowledgeId: 'knw-1', revision: 1 }],
    at: '2026-12-13T00:00:00.000Z',
  });
  assert.equal(retrievalCallRecord(conn, call), true);
  assert.equal(retrievalCallRecord(conn, call), false, '同 call_id 重复写返回 false');
  const read = retrievalCallsFor(conn, 'run-call');
  assert.equal(read.length, 1);
  assert.equal(read[0].dictionaryVersion.length > 0, true);
  assert.deepEqual(read[0].hits, [{ knowledgeId: 'knw-1', revision: 1 }]);
  assert.deepEqual(read[0].loaded, [{ knowledgeId: 'knw-1', revision: 1 }]);
  assert.deepEqual(retrievalCallsFor(conn, 'run-unknown'), [], '缺行默认：未知 Run 返回空数组');
  assert.throws(() => retrievalCallsFor(conn, '  '), /RETRIEVAL_CALL_INVALID/);
});

test('triageDecisionUpsert/Get：UPSERT 覆盖决定、created_at 保留首写时刻', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  triageDecisionUpsert(conn, {
    caseId: 'case-1',
    category: 'business-judgment',
    decidedBy: { subject: 'user:ops', independent: true },
    planId: 'plan-1',
    reasons: ['证据A', '证据B'],
    deprojected: true,
    deduplicated: false,
    independentlyVerified: true,
    audiencePublished: false,
    at: '2026-12-13T01:00:00.000Z',
    createdAt: '2026-12-13T01:00:00.000Z',
  });
  triageDecisionUpsert(conn, {
    caseId: 'case-1',
    category: 'no-reuse',
    decidedBy: { subject: 'user:ops2', independent: false },
    planId: 'plan-2',
    reasons: ['证据C'],
    deprojected: false,
    deduplicated: true,
    independentlyVerified: false,
    audiencePublished: true,
    at: '2026-12-13T02:00:00.000Z',
    createdAt: '2026-12-13T02:00:00.000Z',
  });
  const read = triageDecisionGet(conn, 'case-1');
  assert.equal(read.category, 'no-reuse');
  assert.deepEqual(read.decidedBy, { subject: 'user:ops2', independent: false });
  assert.deepEqual(read.reasons, ['证据C']);
  assert.equal(read.createdAt, '2026-12-13T01:00:00.000Z', 'created_at 保留首次落库时刻');
  assert.equal(read.at, '2026-12-13T02:00:00.000Z');
  assert.equal(triageDecisionGet(conn, 'case-unknown'), undefined, '缺行默认：无记录返回 undefined');
});

test('regionWatermarkRecord/RevocationState：无台账放行、有台账水位只升不降', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  // 未登记外部水位：以本库台账为准（无台账 → OPEN）。
  const empty = regionRevocationState(conn, 'org-parity', 'cn-north');
  assert.deepEqual(empty, { revocations: 0, floor: 0, enrolled: false });
  assert.deepEqual(regionWatermarkVerdict(empty), { status: 'OPEN' });
  // 直插一条撤回墓碑（与 releaseWithdraw 同表同列），台账最大水位即 floor。
  conn.execute(
    "INSERT INTO knowledge_release_tombstones(tombstone_id,release_id,org_id,region,audience,knowledge_id,revision,watermark,recipients,in_flight_blocks,cache_invalidated,reason,code,created_at) " +
    "VALUES('tb-1','rel-1','org-parity','cn-north','aud','knw-1',1,7,'[]','{}',0,'测试撤回','OTHER','2026-12-13T00:00:00.000Z')",
  );
  const withTombstone = regionRevocationState(conn, 'org-parity', 'cn-north');
  assert.equal(withTombstone.revocations, 1);
  assert.equal(withTombstone.floor, 7);
  assert.equal(regionWatermarkVerdict(withTombstone).status, 'OPEN', '未登记外部水位 → 以台账为准放行');
  // 先登记低于台账最大修订的水位（7）：fail-closed STALE；回退写不命中（只升不降）。
  assert.deepEqual(regionWatermarkRecord(conn, 'org-parity', 'cn-north', 5, '2026-12-13T01:00:00.000Z'), { watermark: 5, raised: true });
  const stale = regionRevocationState(conn, 'org-parity', 'cn-north');
  assert.deepEqual(regionWatermarkVerdict(stale), { status: 'CLOSED', code: REGION_WATERMARK_UNTRUSTED, detail: 'STALE' }, '水位低于台账最大修订 → fail-closed');
  assert.deepEqual(regionWatermarkRecord(conn, 'org-parity', 'cn-north', 5, '2026-12-13T01:30:00.000Z'), { watermark: 5, raised: false }, '同水位重写不命中');
  assert.deepEqual(regionWatermarkRecord(conn, 'org-parity', 'cn-north', 9, '2026-12-13T02:00:00.000Z'), { watermark: 9, raised: true });
  assert.deepEqual(regionWatermarkVerdict(regionRevocationState(conn, 'org-parity', 'cn-north')), { status: 'OPEN' });
  assert.throws(() => regionWatermarkRecord(conn, 'org-parity', 'cn-north', -1, 'x'), /KNOWLEDGE_WATERMARK_INVALID/);
});

test('applyProfileCorrection：基线+更正→新修订+审计+学习信号，重放幂等', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  conn.execute(
    "INSERT INTO project_profiles(project_id,revision,document,input_digest,protocol_version,als_version,status,actor,created_at) " +
    "VALUES('proj-parity',1,'{\"edcFamily\":{\"value\":\"EDC-A\",\"confidence\":\"high\",\"evidence\":[]},\"studyType\":{\"value\":\"RCT\",\"confidence\":\"low\",\"evidence\":[]},\"phase\":{\"value\":null,\"confidence\":\"unknown\",\"evidence\":[]},\"design\":{\"value\":null,\"confidence\":\"unknown\",\"evidence\":[]},\"visitStructureSummary\":{\"value\":null,\"confidence\":\"unknown\",\"evidence\":[]},\"therapeuticArea\":{\"value\":null,\"confidence\":\"unknown\",\"evidence\":[]},\"deliveryLanguage\":{\"value\":null,\"confidence\":\"unknown\",\"evidence\":[]},\"protocolVersion\":{\"value\":\"v1\",\"confidence\":\"high\",\"evidence\":[]},\"alsVersion\":{\"value\":null,\"confidence\":\"unknown\",\"evidence\":[]},\"edcVersion\":{\"value\":null,\"confidence\":\"unknown\",\"evidence\":[]}}','dig-1','P1','A1','draft','user:seed','2026-12-13T00:00:00.000Z')",
  );
  const input = {
    projectId: 'proj-parity',
    baseRevision: 1,
    field: 'phase',
    value: 'III期',
    evidence: [{ kind: 'protocol', locator: 'p.10', digest: 'evid-1' }],
    actor: 'user:ops',
    reason: '方案页更正',
  };
  const first = applyProfileCorrection(conn, input);
  assert.equal(first.revision, 2);
  assert.ok(first.auditSequence > 0);
  assert.ok(first.learningCaseId.length > 0);
  const read = conn.query("SELECT document,status FROM project_profiles WHERE project_id='proj-parity' AND revision=2")[0];
  const document = JSON.parse(String(read.document));
  assert.deepEqual(document.phase, { value: 'III期', confidence: 'high', evidence: [{ kind: 'protocol', locator: 'p.10', digest: 'evid-1' }] });
  assert.equal(document.studyType.value, 'RCT', '未更正字段自基线继承');
  assert.equal(String(read.status), 'draft');
  const replay = applyProfileCorrection(conn, input);
  assert.deepEqual(replay, first, '同一更正请求重放返回既有修订与原留痕');
  assert.throws(() => applyProfileCorrection(conn, { ...input, projectId: 'proj-parity', baseRevision: 99 }), /基线修订不存在/);
  assert.throws(() => applyProfileCorrection(conn, { ...input, value: '' }), /更正值必须为非空/);
});

test('taxonomy：登记/列表/解析与别名冲突边界', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  registerTaxonomyTerm(conn, {
    taxonomyVersion: 'v1',
    namespace: 'shared',
    termId: 'term-1',
    dimension: 'edc',
    primaryLanguage: 'zh',
    names: { zh: '电子数据采集' },
    aliases: ['EDC系统'],
    owner: 'user:ops',
  }, 'user:ops');
  const views = listTaxonomyTerms(conn, { taxonomyVersion: 'v1' });
  assert.equal(views.length, 1);
  assert.deepEqual(views[0].names, { zh: '电子数据采集' });
  assert.deepEqual(views[0].aliases, ['EDC系统']);
  assert.equal(views[0].status, 'active');
  assert.deepEqual(listTaxonomyTerms(conn, { taxonomyVersion: 'v1', namespace: 'plugin:ghost' }), [], '缺行默认：未知命名空间返回空数组');
  assert.deepEqual(resolveTaxonomyTerm(conn, { taxonomyVersion: 'v1', alias: 'EDC系统' }), { status: 'resolved', termId: 'term-1' });
  assert.deepEqual(resolveTaxonomyTerm(conn, { taxonomyVersion: 'v1', alias: '不存在' }), { status: 'unknown' });
  assert.throws(() => registerTaxonomyTerm(conn, {
    taxonomyVersion: 'v1', namespace: 'shared', termId: 'term-2', dimension: 'edc',
    primaryLanguage: 'zh', names: { zh: 'EDC系统' }, aliases: [], owner: 'user:ops',
  }, 'user:ops'), /别名冲突/);
  assert.throws(() => registerTaxonomyTerm(conn, {
    taxonomyVersion: 'v1', namespace: 'shared', termId: 'term-1', dimension: 'edc',
    primaryLanguage: 'zh', names: { zh: '重复ID' }, aliases: [], owner: 'user:ops',
  }, 'user:ops'), /术语已登记/);
});

test('recordChangeImpact：CURRENT 发布命中记影响索引+重评请求，重复写幂等', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const record = store.insert(draft('knw-impact', { scope: 'plugin', pluginId: 'plugin-parity' }), 0);
  store.releaseInsert({
    releaseId: 'rel-parity-1',
    pluginId: 'plugin-parity',
    orgId: '',
    region: '',
    audience: 'plugin-users:all',
    entries: [{ knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest }],
    manifestDigest: 'md-1',
    approver: 'user:rel',
    createdAt: '2026-12-13T00:00:00.000Z',
  });
  const first = recordChangeImpact(conn, {
    knowledgeId: record.knowledgeId,
    revision: record.revision,
    changeKind: 'SUITE_VERSION_CHANGED',
    actor: 'system:writer',
  });
  assert.equal(first, true);
  const impact = conn.query(
    'SELECT org_id,region,status,affected_release_ids FROM knowledge_impact_index WHERE knowledge_id=? AND revision=?',
    [record.knowledgeId, record.revision],
  )[0];
  assert.equal(String(impact.status), 'PENDING_VALIDATION');
  assert.deepEqual(JSON.parse(String(impact.affected_release_ids)), ['rel-parity-1']);
  const request = conn.query(
    "SELECT request_id,plugin_id,state,reason_code FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=?",
    [record.knowledgeId, record.revision],
  )[0];
  assert.equal(String(request.state), 'OPEN');
  assert.equal(String(request.reason_code), 'OUTDATED');
  const event = conn.query(
    "SELECT COUNT(*) AS total FROM knowledge_events WHERE id=? AND operation='REVALIDATION_REQUESTED'",
    [record.knowledgeId],
  )[0];
  assert.equal(Number(event.total), 1);
  const again = recordChangeImpact(conn, {
    knowledgeId: record.knowledgeId,
    revision: record.revision,
    changeKind: 'SUITE_VERSION_CHANGED',
    actor: 'system:writer',
  });
  assert.equal(again, false, '影响索引幂等：同 (org,knowledge,revision,changeKind) 重复写返回 false');
  assert.equal(recordChangeImpact(conn, { knowledgeId: 'knw-ghost', revision: 1, changeKind: 'SUITE_VERSION_CHANGED', actor: 'system:writer' }), false, '缺行默认：未知记录返回 false');
});

test('businessOwners：bind 幂等覆盖、ownersFor 项目级与用途匹配、revoke', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const owners = createBusinessOwnerBindingStore(conn);
  const bound = owners.bind({ projectId: 'proj-owner', owner: 'user:owner-1', purpose: 'biz-purpose', orgId: 'org-1', region: 'cn-north', boundBy: 'user:ops' }, '2026-12-13T00:00:00.000Z');
  assert.equal(bound.boundAt, '2026-12-13T00:00:00.000Z');
  const rebound = owners.bind({ projectId: 'proj-owner', owner: 'user:owner-1', purpose: 'biz-purpose', orgId: 'org-1', region: 'cn-north', boundBy: 'user:ops2', validUntil: '2027-01-01' }, '2026-12-13T01:00:00.000Z');
  assert.equal(rebound.bindingId, bound.bindingId, '同组合重复登记同一 binding_id');
  assert.equal(rebound.boundBy, 'user:ops2');
  assert.equal(rebound.revokedAt, undefined, '重登记清除撤销标记');
  owners.bind({ projectId: 'proj-owner', owner: 'user:owner-2', boundBy: 'user:ops' }, '2026-12-13T00:00:00.000Z');
  // 用途匹配 = 用途行 + 项目级行（purpose='' 的负责人对任意用途生效，与 SQLite 口一致）。
  assert.deepEqual(owners.ownersFor('proj-owner', 'biz-purpose'), ['user:owner-1', 'user:owner-2']);
  assert.deepEqual([...owners.ownersFor('proj-owner')].sort(), ['user:owner-1', 'user:owner-2'], '无用途时含全部现行负责人');
  assert.equal(owners.ownersFor('proj-ghost'), undefined, '缺行默认：无绑定时返回 undefined');
  assert.equal(owners.revoke('proj-owner', 'user:owner-2', '', '2026-12-13T02:00:00.000Z'), true);
  assert.equal(owners.revoke('proj-owner', 'user:owner-2', '', '2026-12-13T02:00:00.000Z'), false, '已撤销再撤返回 false');
  const listed = owners.list({ projectId: 'proj-owner' });
  assert.equal(listed.length, 2);
  assert.equal(listed.find((row) => row.owner === 'user:owner-2').revokedAt, '2026-12-13T02:00:00.000Z');
  assert.deepEqual(owners.ownersFor('proj-owner', 'biz-purpose'), ['user:owner-1'], '撤销后的项目级负责人不再返回');
  assert.deepEqual(owners.list({ projectId: 'proj-owner', purpose: 'biz-purpose' }).map((row) => row.owner).sort(), ['user:owner-1', 'user:owner-2'], 'list 是登记清单：已撤销行仍列出（带 revokedAt）');
  assert.throws(() => owners.bind({ projectId: '', owner: 'x', boundBy: 'y' }, 'x'), /KNOWLEDGE_BUSINESS_OWNER_INVALID/);
});

test('store.transaction：提交、异常整体回滚、嵌套 savepoint 回滚不影响外层', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  store.transaction(() => store.insert(draft('knw-parity-commit'), 0));
  assert.equal(store.get('knw-parity-commit')?.revision, 1);
  assert.throws(() => store.transaction(() => {
    store.insert(draft('knw-parity-rollback'), 0);
    throw new Error('boom');
  }), /boom/);
  assert.equal(store.get('knw-parity-rollback'), undefined, '异常后事务内写入全部回滚');
  store.transaction(() => {
    store.insert(draft('knw-parity-outer'), 0);
    assert.throws(() => store.transaction(() => {
      store.insert(draft('knw-parity-inner'), 0);
      throw new Error('inner');
    }), /inner/);
    store.insert(draft('knw-parity-after'), 0);
  });
  assert.equal(store.get('knw-parity-inner'), undefined);
  assert.equal(store.get('knw-parity-after')?.revision, 1);
});

test('listStatesLean：状态去重精简行、cardMeta 切片', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  store.insert(draft('knw-lean-a'), 0);
  // listStatesLean 只做 body 内 cardMeta 切片（SQLite 口 json_extract 同语义）；cardMeta 形状
  // 归 safety.parseCardMeta 校验，此处直改 body 不经服务面，聚焦读路径。
  const body = JSON.parse(String(conn.query("SELECT body FROM knowledge_revisions WHERE id='knw-lean-a'")[0].body));
  conn.execute("UPDATE knowledge_revisions SET body=? WHERE id='knw-lean-a'", [JSON.stringify({ ...body, cardMeta: { slices: ['场景A'] } })]);
  const rows = store.listStatesLean(['CANDIDATE', 'CANDIDATE']);
  assert.ok(rows.length >= 1);
  const lean = rows.find((row) => row.knowledgeId === 'knw-lean-a');
  assert.deepEqual(lean.cardMeta, { slices: ['场景A'] });
  assert.equal(lean.state, 'CANDIDATE');
  assert.equal(lean.revision, 1);
  assert.deepEqual(store.listStatesLean([]), [], '缺行默认：空状态清单返回空数组');
});

test('path：返回不含凭据的连接标识', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  // 端口随运行配方派生，不再假设 5432：只断言本机回环地址 + 实际端口 + 本例统一入口生成的库名。
  assert.match(store.path, /^postgresql:\/\/127\.0\.0\.1:\d+\//);
  assert.equal(store.path.endsWith(`/${DATABASE}`), true, `path 应指向本例库 ${DATABASE}`);
  assert.equal(store.path.includes('123456'), false, '不得包含口令');
});
