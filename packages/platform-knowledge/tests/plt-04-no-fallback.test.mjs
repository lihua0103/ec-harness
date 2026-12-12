// PLT-04 直接合同：零命中如实为零并给结构化原因，绝不回落活库最新 N 条；
// 候选（CANDIDATE）不进缺省生产检索。全部为合成数据，不指向任何真实项目或规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, KnowledgeStore, digest } from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

// 与 retrieval.ts 的 ZeroMatchReason 四值一一对应。
const ZERO_MATCH_REASONS = ['SNAPSHOT_EMPTY', 'ALL_EXCLUDED', 'FILTERS_EXCLUDED_ALL', 'NO_RECORD_IN_SCOPE'];

const ctx = { pluginId: 'p', projectId: 'proj-plt04', orgId: 'org-plt04' };
const writeCtx = { pluginId: 'p', orgId: 'org-plt04' };

const withService = (action) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-plt04-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  try {
    return action(service);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
};

/** 经 store 置为 ACTIVE：缺省绑定检索只取非候选状态。 */
const activate = (service, record) => {
  const writer = new KnowledgeStore(service.storePath);
  try {
    writer.setState(record.knowledgeId, record.revision, 'ACTIVE', '测试激活');
  } finally {
    writer.close();
  }
  return record;
};

const refOf = (record) => ({
  knowledgeId: record.knowledgeId,
  revision: record.revision,
  contentDigest: record.contentDigest,
});

const manualSnapshot = (context, records) => {
  const body = { context, records };
  return { ...body, snapshotDigest: digest(body) };
};

/** 零命中页的公共断言：无回落字段、无条目、原因在四值内。 */
const assertZeroWithoutFallback = (page) => {
  assert.equal(Object.hasOwn(page, 'fallback'), false, '绑定检索页不携带回落开关');
  assert.equal(page.searchMode, 'PINNED_SNAPSHOT');
  assert.equal(page.matched, 0);
  assert.equal(page.items.length, 0, '零命中必须返回空集合');
  assert.ok(ZERO_MATCH_REASONS.includes(page.reason), `零命中原因必须结构化：${page.reason}`);
};

test('a pinned snapshot with no visible record returns zero and never falls back to the newest live N', () =>
  withService((service) => {
    // 活库里有 3 条 ACTIVE：若实现回落“全库最新 N 条”，这些记录会出现在结果里。
    const live = [1, 2, 3].map((n) => activate(service, service.capture(writeCtx, safeSeed(`plt04.live-${n}`))));
    assert.equal(live.length, 3);

    // 快照引用同一批 id，但摘要被篡改：全部条目按 TAMPERED 排除。
    const tampered = manualSnapshot(ctx, live.map((record) => ({ ...refOf(record), contentDigest: 'f'.repeat(64) })));
    const page = service.searchPinned(ctx, tampered, { limit: 100 });
    assertZeroWithoutFallback(page);
    assert.equal(page.reason, 'ALL_EXCLUDED');
    assert.equal(page.total, 0);
    assert.deepEqual(page.evidence.excluded.map((entry) => entry.reason), ['TAMPERED', 'TAMPERED', 'TAMPERED']);

    // 快照条目在活库不存在时同样零命中，不拿活库记录补位。
    const missing = manualSnapshot(ctx, [{ knowledgeId: 'plt04.absent', revision: 1, contentDigest: 'a'.repeat(64) }]);
    const absentPage = service.searchPinned(ctx, missing, { limit: 100 });
    assertZeroWithoutFallback(absentPage);
    assert.equal(absentPage.reason, 'ALL_EXCLUDED');
    assert.equal(absentPage.evidence.excluded[0].reason, 'UNAVAILABLE');
  }));

test('filters that exclude every visible record return FILTERS_EXCLUDED_ALL, not a fallback page', () =>
  withService((service) => {
    const record = activate(service, service.capture(writeCtx, safeSeed('plt04.filtered')));
    const snapshot = manualSnapshot(ctx, [refOf(record)]);
    const page = service.searchPinned(ctx, snapshot, { limit: 100, topics: ['no-such-topic'] });
    assertZeroWithoutFallback(page);
    assert.equal(page.reason, 'FILTERS_EXCLUDED_ALL');
    assert.equal(page.total, 0);
  }));

test('without states a CANDIDATE never appears in the default pinned search', () =>
  withService((service) => {
    const active = activate(service, service.capture(writeCtx, safeSeed('plt04.states-active')));
    const candidate = service.capture(writeCtx, safeSeed('plt04.states-candidate'));
    const snapshot = manualSnapshot(ctx, [refOf(active), refOf(candidate)]);

    const page = service.searchPinned(ctx, snapshot, { limit: 100 });
    assert.deepEqual(page.items.map((item) => item.knowledgeId), ['plt04.states-active']);
    assert.equal(page.items[0].state, 'ACTIVE');
    assert.equal(page.matched, 1);

    // 显式只取候选仍可用：证明候选确实在快照内，只是缺省不返回。
    const explicit = service.searchPinned(ctx, snapshot, { limit: 100, states: ['CANDIDATE'] });
    assert.deepEqual(explicit.items.map((item) => item.knowledgeId), ['plt04.states-candidate']);
  }));
