// PRJ-03/06 回归：EDC 收窄接入检索路径（活库 + 固定快照），低置信按未知口径走显式通配并标注；
// 检索路径无项目相似度接口（PROJECT_SIMILARITY_FORBIDDEN）。全部用临时目录合成库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { KnowledgeStore } from '../lib/store.js';
import { assertNoProjectSimilarity, resolveNarrowingContext } from '../lib/applicability/profile-guard.js';
import { parseProjectProfile } from '../lib/profile/index.js';

const PLUGIN = 'pk-profile';
const ctx = { pluginId: PLUGIN, projectId: 'proj-a' };
const field = (value, confidence) => ({ value, confidence, evidence: [] });
const highRaveProfile = parseProjectProfile({
  edcFamily: field('Rave', 'high'), edcVersion: field('v2.1', 'high'), studyType: field('interventional', 'unknown'),
  phase: field('III', 'unknown'), design: field('parallel', 'unknown'), visitStructureSummary: field('v', 'unknown'),
  therapeuticArea: field('onc', 'unknown'), deliveryLanguage: field('zh-CN', 'unknown'),
  protocolVersion: field('v3.0', 'high'), alsVersion: field('v1.2', 'high'),
});
const lowRaveProfile = parseProjectProfile({ ...highRaveProfile, edcFamily: field('Rave', 'low') });

function draft(id, edc) {
  return {
    knowledgeId: id, scope: 'plugin', pluginId: PLUGIN, kind: 'technical_method',
    title: `${id} 方法`, problemSignal: '信号', cause: '原因', method: '方法文本',
    scenarios: [], edc, topics: ['row-logic'],
    preconditions: [], notApplicable: [], counterexamples: [], sources: [],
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

test('PRJ-06: 收窄口径解析——档案置信度优先，无档案回退上下文 edc', () => {
  assert.deepEqual(resolveNarrowingContext(highRaveProfile, ctx), { edcFamily: 'Rave' });
  assert.deepEqual(resolveNarrowingContext(lowRaveProfile, ctx), { edcFamily: null }, '低置信按项目族未知');
  assert.deepEqual(resolveNarrowingContext(null, { ...ctx, edc: 'rave' }), { edcFamily: 'rave' }, '旧口径回退');
  assert.equal(resolveNarrowingContext(null, ctx), null, '无档案无上下文 EDC 不收窄');
});

test('PRJ-06: 活库检索走 EDC 适用判定并逐条披露排除原因', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-search-'));
  const service = await setup(join(root, 'knowledge.sqlite'));
  try {
    const neutral = service.search(ctx, { states: ['ACTIVE'] });
    assert.deepEqual(ids(neutral), ['r-rave', 'r-zelta']);
    assert.deepEqual(neutral.excludedReasons, [], '无档案且上下文无 EDC 不收窄');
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

test('PRJ-03: 低置信档案走未知口径——Run 完成并带标注，不阻断', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-lowconf-'));
  const service = await setup(join(root, 'knowledge.sqlite'));
  try {
    const result = service.search(ctx, { states: ['ACTIVE'], profile: lowRaveProfile });
    assert.deepEqual(ids(result), [], '项目族未知只放行显式通配：旧式族标签不放行');
    assert.deepEqual(excludedPairs(result), [
      'r-rave:PROJECT_EDC_UNKNOWN_NON_WILDCARD',
      'r-zelta:PROJECT_EDC_UNKNOWN_NON_WILDCARD',
    ]);
    assert.equal(result.reason, 'FILTERS_EXCLUDED_ALL');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-03/06: 固定快照检索同口径收窄，排除原因进 excludedReasons', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-pinned-'));
  const service = await setup(join(root, 'knowledge.sqlite'));
  try {
    const snapshot = service.snapshot(ctx, 'run-pin');
    assert.equal(snapshot.records.length, 2);
    const byProfile = service.searchPinned(ctx, snapshot, { profile: highRaveProfile });
    assert.deepEqual(ids(byProfile), ['r-rave']);
    assert.deepEqual(excludedPairs(byProfile), ['r-zelta:EDC_NOT_APPLICABLE']);
    const byLow = service.searchPinned(ctx, snapshot, { profile: lowRaveProfile });
    assert.deepEqual(ids(byLow), []);
    assert.equal(byLow.excludedReasons.length, 2, '低置信档案的 Run 如实完成并逐条标注');
    const byNeutral = service.searchPinned(ctx, snapshot);
    assert.deepEqual(ids(byNeutral), ['r-rave', 'r-zelta']);
    assert.deepEqual(byNeutral.excludedReasons, []);
    assert.throws(() => service.searchPinned(ctx, snapshot, { projectCluster: 'c1' }), /PROJECT_SIMILARITY_FORBIDDEN/);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
