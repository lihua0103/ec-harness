// PRJ-03/06/ARCH-07 回归：EDC 收窄接入检索路径（活库 + 固定快照），三态/披露式适用性：
// 已知命中保留、已知不适用排除、未知保留为候选并带 EDC_UNKNOWN 披露；优先级 高置信档案 > 显式
// context.edc > 未知标注（低置信档案不覆盖显式 context.edc）；检索路径无项目相似度接口。
// 全部用临时目录合成库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { KnowledgeStore } from '../lib/store.js';
import { assertNoProjectSimilarity, resolveNarrowing, resolveNarrowingContext } from '../lib/applicability/profile-guard.js';
import { parseProjectProfile } from '../lib/profile/index.js';
import { registerProfileExtraction } from '../src/profile/index.ts';
import { confirmProjectProfile } from '../src/pg/store/profile-confirm.ts';

const PLUGIN = 'pk-profile';
const ctx = { pluginId: PLUGIN, projectId: 'proj-a' };
const hex = (ch) => ch.repeat(64);
const field = (value, confidence) => ({ value, confidence, evidence: [] });
const highRaveProfile = parseProjectProfile({
  edcFamily: field('Rave', 'high'), edcVersion: field('v2.1', 'high'), studyType: field('interventional', 'unknown'),
  phase: field('III', 'unknown'), design: field('parallel', 'unknown'), visitStructureSummary: field('v', 'unknown'),
  therapeuticArea: field('onc', 'unknown'), deliveryLanguage: field('zh-CN', 'unknown'),
  protocolVersion: field('v3.0', 'high'), alsVersion: field('v1.2', 'high'),
});
const lowRaveProfile = parseProjectProfile({ ...highRaveProfile, edcFamily: field('Rave', 'low') });

function draft(id, edc, extra = {}) {
  return {
    knowledgeId: id, scope: 'plugin', pluginId: PLUGIN, kind: 'technical_method',
    title: `${id} 方法`, problemSignal: '信号', cause: '原因', method: '方法文本',
    scenarios: [], edc, topics: ['row-logic'],
    preconditions: [], notApplicable: [], counterexamples: [], sources: [],
    ...extra,
  };
}

/** 两条只差 EDC 族的候选：r-rave（Rave）、r-zelta（Zelta），直接写入存储并置 ACTIVE。 */
async function setup(path) {
  const service = new KnowledgeService(path);
  const writer = new KnowledgeStore(service.storePath);
  try {
    writer.insert(draft('r-rave', ['Rave']), 0);
    writer.insert(draft('r-zelta', ['zelta']), 0);
    writer.setState('r-rave', 1, 'ACTIVE', '测试激活');
    writer.setState('r-zelta', 1, 'ACTIVE', '测试激活');
  } finally {
    writer.close();
  }
  return service;
}

const ids = (result) => result.items.map((item) => item.knowledgeId).sort();
const excludedPairs = (result) => result.excludedReasons.map((e) => `${e.knowledgeId}:${e.reason}`).sort();

test('PRJ-06: 检索选项出现项目相似度键一律拒绝', () => {
  assert.throws(() => assertNoProjectSimilarity({ similarProject: ['proj-b'] }), /PROJECT_SIMILARITY_FORBIDDEN/);
  assert.throws(() => assertNoProjectSimilarity({ projectCluster: 'c1' }), /PROJECT_SIMILARITY_FORBIDDEN/);
  assert.throws(() => assertNoProjectSimilarity({ projectSimilarity: true }), /PROJECT_SIMILARITY_FORBIDDEN/);
  assert.doesNotThrow(() => assertNoProjectSimilarity({ query: 'x', topics: ['t'], profile: lowRaveProfile }));
});

test('PRJ-06/ARCH-07: 收窄口径解析——高置信档案 > 显式 context.edc > 未知标注；低置信不覆盖显式 edc', () => {
  assert.deepEqual(resolveNarrowingContext(highRaveProfile, ctx), { edcFamily: 'Rave' });
  assert.deepEqual(
    resolveNarrowingContext(highRaveProfile, { ...ctx, edc: 'zelta' }),
    { edcFamily: 'Rave' },
    '高置信档案优先于显式 context.edc',
  );
  assert.deepEqual(resolveNarrowingContext(lowRaveProfile, ctx), { edcFamily: null }, '低置信不参与收窄，按未知标注');
  assert.deepEqual(
    resolveNarrowingContext(lowRaveProfile, { ...ctx, edc: 'zelta' }),
    { edcFamily: 'zelta' },
    '低置信档案不覆盖显式 context.edc',
  );
  assert.deepEqual(resolveNarrowingContext(null, { ...ctx, edc: 'rave' }), { edcFamily: 'rave' }, '无档案回退显式上下文 edc');
  assert.equal(resolveNarrowingContext(null, ctx), null, '无档案无上下文 EDC 不收窄');
  const resolved = resolveNarrowing(lowRaveProfile, { ...ctx, edc: 'zelta' }, { revision: 2, status: 'draft', pendingRevision: 3 });
  assert.equal(resolved.narrowing.edcFamily, 'zelta');
  assert.deepEqual(resolved.provenance, {
    source: 'context',
    profileConfidence: 'low',
    profileIgnored: true,
    profileBasis: { revision: 2, status: 'draft', pendingRevision: 3 },
  }, '披露依据含来源、置信度与库内档案 stale/draft basis');
});

test('PRJ-06: 活库检索走 EDC 适用判定并逐条披露排除原因（已知异族排除不变）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-search-'));
  const service = await setup(join(root, 'knowledge.sqlite'));
  try {
    const neutral = service.search(ctx, { states: ['ACTIVE'] });
    assert.deepEqual(ids(neutral), ['r-rave', 'r-zelta']);
    assert.deepEqual(neutral.excludedReasons, [], '无档案且上下文无 EDC 不收窄');
    assert.equal(neutral.applicabilityUnknown, undefined, '不收窄时不产未知披露');
    const byContext = service.search({ ...ctx, edc: 'rave' }, { states: ['ACTIVE'] });
    assert.deepEqual(ids(byContext), ['r-rave']);
    assert.deepEqual(excludedPairs(byContext), ['r-zelta:EDC_NOT_APPLICABLE'], '专属其他族排除并记原因');
    const byProfile = service.search(ctx, { states: ['ACTIVE'], profile: highRaveProfile });
    assert.deepEqual(ids(byProfile), ['r-rave']);
    assert.deepEqual(excludedPairs(byProfile), ['r-zelta:EDC_NOT_APPLICABLE']);
    assert.throws(() => service.search(ctx, { states: ['ACTIVE'], similarProject: ['proj-b'] }), /PROJECT_SIMILARITY_FORBIDDEN/);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-03/ARCH-07: 低置信档案按未知保留候选并披露 EDC_UNKNOWN，不阻断处理', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-lowconf-'));
  const service = await setup(join(root, 'knowledge.sqlite'));
  try {
    const result = service.search(ctx, { states: ['ACTIVE'], profile: lowRaveProfile });
    assert.deepEqual(ids(result), ['r-rave', 'r-zelta'], '项目族未知保留为候选（不因未知停止处理）');
    assert.deepEqual(result.excludedReasons, [], '未知候选不进 excludedReasons');
    assert.equal(result.reason, undefined, '不因未知报 FILTERS_EXCLUDED_ALL');
    assert.ok(result.items.every((item) => item.applicabilityUnknown === true), '条目如实打标');
    assert.deepEqual(
      result.applicabilityUnknown.map((e) => `${e.knowledgeId}:${e.revision}:${e.reason}`),
      ['r-rave:1:EDC_UNKNOWN', 'r-zelta:1:EDC_UNKNOWN'],
      'agent 视角最小披露：id/revision/reason',
    );
    assert.equal(result.applicabilityUnknown[0].narrowing, undefined, 'agent 视角不带收窄依据');
    const detail = service.search(ctx, { states: ['ACTIVE'], profile: lowRaveProfile, viewerKind: 'operator' });
    assert.deepEqual(
      detail.applicabilityUnknown.map((e) => `${e.knowledgeId}:${e.unknownSide}:${e.narrowing.source}:${e.narrowing.profileConfidence}:${e.narrowing.profileIgnored}`),
      ['r-rave:project:unknown:low:true', 'r-zelta:project:unknown:low:true'],
      'operator 可见未知侧与来源/置信度（可审计可确认）',
    );
    // FTS 路径同口径保留并披露
    const queried = service.search(ctx, { states: ['ACTIVE'], profile: lowRaveProfile, query: '方法文本' });
    assert.deepEqual(ids(queried), ['r-rave', 'r-zelta']);
    assert.deepEqual(queried.excludedReasons, []);
    assert.equal(queried.applicabilityUnknown.length, 2);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ARCH-07: 低置信档案不覆盖显式 context.edc；高置信档案优先于显式 context.edc', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-priority-'));
  const service = await setup(join(root, 'knowledge.sqlite'));
  try {
    const lowWithContext = service.search({ ...ctx, edc: 'zelta' }, { states: ['ACTIVE'], profile: lowRaveProfile });
    assert.deepEqual(ids(lowWithContext), ['r-zelta'], '低置信档案不覆盖显式 context.edc');
    assert.deepEqual(excludedPairs(lowWithContext), ['r-rave:EDC_NOT_APPLICABLE'], '相对显式族已知异族仍排除');
    assert.equal(lowWithContext.applicabilityUnknown, undefined);
    const highWins = service.search({ ...ctx, edc: 'zelta' }, { states: ['ACTIVE'], profile: highRaveProfile });
    assert.deepEqual(ids(highWins), ['r-rave'], '高置信档案族优先于显式 context.edc');
    assert.deepEqual(excludedPairs(highWins), ['r-zelta:EDC_NOT_APPLICABLE']);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-03/06: 固定快照检索同口径三态收窄，未知披露不进 excludedReasons', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-pinned-'));
  const service = await setup(join(root, 'knowledge.sqlite'));
  try {
    const snapshot = service.snapshot(ctx, 'run-pin');
    assert.equal(snapshot.records.length, 2);
    const byProfile = service.searchPinned(ctx, snapshot, { profile: highRaveProfile });
    assert.deepEqual(ids(byProfile), ['r-rave']);
    assert.deepEqual(excludedPairs(byProfile), ['r-zelta:EDC_NOT_APPLICABLE']);
    const byLow = service.searchPinned(ctx, snapshot, { profile: lowRaveProfile });
    assert.deepEqual(ids(byLow), ['r-rave', 'r-zelta'], '低置信档案的 Run 保留候选并如实披露');
    assert.deepEqual(byLow.excludedReasons, []);
    assert.deepEqual(byLow.applicabilityUnknown.map((e) => e.reason), ['EDC_UNKNOWN', 'EDC_UNKNOWN']);
    assert.ok(byLow.items.every((item) => item.applicabilityUnknown === true));
    const byLowWithContext = service.searchPinned({ ...ctx, edc: 'zelta' }, snapshot, { profile: lowRaveProfile });
    assert.deepEqual(ids(byLowWithContext), ['r-zelta'], '固定快照同样低置信不覆盖显式 context.edc');
    assert.deepEqual(excludedPairs(byLowWithContext), ['r-rave:EDC_NOT_APPLICABLE']);
    const byNeutral = service.searchPinned(ctx, snapshot);
    assert.deepEqual(ids(byNeutral), ['r-rave', 'r-zelta']);
    assert.deepEqual(byNeutral.excludedReasons, []);
    assert.equal(byNeutral.applicabilityUnknown, undefined);
    assert.throws(() => service.searchPinned(ctx, snapshot, { projectCluster: 'c1' }), /PROJECT_SIMILARITY_FORBIDDEN/);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ARCH-07: 跨项目隔离——库内档案按项目收窄，项目档案/记录/未知标注不相互泄漏', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-isolation-'));
  const service = await setup(join(root, 'knowledge.sqlite'));
  try {
    const conn = service.store.getConnection();
    const registerProject = (projectId, edc, confidence, seed) => {
      const document = parseProjectProfile({
        edcFamily: field(edc, confidence), edcVersion: field(null, 'unknown'), studyType: field(null, 'unknown'),
        phase: field(null, 'unknown'), design: field(null, 'unknown'), visitStructureSummary: field(null, 'unknown'),
        therapeuticArea: field(null, 'unknown'), deliveryLanguage: field(null, 'unknown'),
        protocolVersion: field('v1', 'high'), alsVersion: field('v1', 'high'),
      });
      const { revision } = registerProfileExtraction(conn, {
        projectId, inputDigest: hex(seed), protocolVersion: 'v1', alsVersion: 'v1', document, actor: 'extractor-1',
      });
      confirmProjectProfile(conn, { projectId, revision, actor: 'qa-1', reason: '合成档案确认' });
    };
    registerProject('proj-a', 'Rave', 'high', 'a');
    registerProject('proj-b', 'zelta', 'high', 'b');
    registerProject('proj-c-low', 'Rave', 'low', 'c');
    const writer = new KnowledgeStore(service.storePath);
    try {
      writer.insert(draft('r-proj-a', ['Rave'], { scope: 'project', projectId: 'proj-a' }), 0);
      writer.setState('r-proj-a', 1, 'ACTIVE', '测试激活');
    } finally {
      writer.close();
    }

    const a = service.search({ pluginId: PLUGIN, projectId: 'proj-a' }, { states: ['ACTIVE'] });
    assert.deepEqual(ids(a), ['r-proj-a', 'r-rave'], '项目 A 按自身高置信档案收窄且只见本项目 project 记录');
    assert.deepEqual(a.profileBasis, { revision: 1, status: 'confirmed' });
    assert.equal(a.applicabilityUnknown, undefined);
    const b = service.search({ pluginId: PLUGIN, projectId: 'proj-b' }, { states: ['ACTIVE'] });
    assert.deepEqual(ids(b), ['r-zelta'], '项目 B 按自身档案收窄，不受 A 档案/记录影响');
    assert.deepEqual(excludedPairs(b), ['r-rave:EDC_NOT_APPLICABLE']);
    assert.deepEqual(b.profileBasis, { revision: 1, status: 'confirmed' });
    const c = service.search({ pluginId: PLUGIN, projectId: 'proj-c-low' }, { states: ['ACTIVE'], viewerKind: 'operator' });
    assert.deepEqual(ids(c), ['r-rave', 'r-zelta'], '低置信项目保留候选并披露，不影响其他项目');
    assert.deepEqual(c.applicabilityUnknown.map((e) => e.reason), ['EDC_UNKNOWN', 'EDC_UNKNOWN']);
    assert.deepEqual(c.applicabilityUnknown[0].narrowing.profileBasis, { revision: 1, status: 'confirmed' });
    assert.equal(c.applicabilityUnknown[0].narrowing.profileConfidence, 'low');
    const d = service.search({ pluginId: PLUGIN, projectId: 'proj-no-profile' }, { states: ['ACTIVE'] });
    assert.deepEqual(ids(d), ['r-rave', 'r-zelta'], '无档案项目不继承其他项目档案；无 EDC 上下文不收窄');
    assert.equal(d.applicabilityUnknown, undefined);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
