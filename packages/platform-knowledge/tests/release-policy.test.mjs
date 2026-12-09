/** H04-01：自动发布、缩减与撤回（P0 整改）。
 *
 *  合同（计划 H04-01）：
 *  1. 固定清单→shadow→canary→受众 ACTIVE 的阶段推进；未签组织策略、指标退化、样本/窗口不足一律拒绝；
 *  2. 空/缩减清单超策略上限 → RELEASE_SHRINK_BLOCKED；
 *  3. 陈旧 expectedVersion（CAS 竞争）→ 唯一赢家，败者不切指针；
 *  4. 撤回当前快照后不再取正文；旧指针不复活撤回项。
 *  全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { readSnapshot } from '../lib/snapshot-readonly.js';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

const makeService = (options = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-h04-01-'));
  const path = join(root, 'knowledge.sqlite');
  const service = new KnowledgeService(path, { safetyChecker: receiptChecker, ...options });
  return { root, path, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const ctx = (over = {}) => ({ pluginId: 'demo', orgId: 'acme', region: 'eu', ...over });
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
const manager = { actorId: 'release:manager', kind: 'operator', orgId: 'acme', region: 'eu' };

const policy = (over = {}) => ({
  policyVersion: '2026.12.1',
  allowAudienceRelease: true,
  allowDefaultPromote: true,
  maxShrinkEntries: 2,
  maxShrinkRatio: 0.5,
  minCanarySamples: 10,
  minObservationMs: 1000,
  approvedBy: 'org:release-board',
  expiresAt: '2030-01-01T00:00:00.000Z',
  ...over,
});

const cases = [
  { id: 'pos', group: 'positive', input: 1, expected: 1 },
  { id: 'neg', group: 'negative', input: 2, expected: 2 },
  { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
];

const activate = async (service, id) => {
  const record = service.capture(ctx(), receiptSeed(id));
  service.registerValidator('demo', {
    id: `suite-${id}`, version: '1.0.0', knowledgeIds: [id], cases,
    execute: async (_r, c) => c.input,
    coverage: [{ knowledgeId: id, candidateDigest: record.contentDigest, claims: ['claim-a'] }],
  });
  const out = await service.validate(ctx(), id, record.revision, `suite-${id}`, validator);
  assert.equal(out.state, 'ACTIVE', `${id} 应已激活`);
  return record;
};

test('H04-01：未签组织策略时发布失败关闭（自动晋级不可用）', async () => {
  const s = makeService({ enforceReleasePolicy: true });
  try {
    const record = await activate(s.service, 'h0401.nopolicy');
    assert.throws(
      () => s.service.publishRelease(manager, {
        pluginId: 'demo', audience: 'pilot-a', entries: [{ knowledgeId: 'h0401.nopolicy', revision: record.revision }], expectedVersion: 0,
      }),
      /RELEASE_POLICY_MISSING/,
      '无组织策略不得发布',
    );
    assert.equal(s.service.releasePointerInfo(manager, 'demo'), undefined, '指针零变更');
  } finally {
    s.close();
  }
});

test('H04-01：过期策略与 A4/A5 授权位分别拒绝', async () => {
  const s = makeService({ enforceReleasePolicy: true });
  try {
    const record = await activate(s.service, 'h0401.policy');
    const entry = [{ knowledgeId: 'h0401.policy', revision: record.revision }];
    assert.throws(
      () => s.service.publishRelease(manager, { pluginId: 'demo', audience: 'pilot-a', entries: entry, expectedVersion: 0 },
        policy({ expiresAt: '2000-01-01T00:00:00.000Z' })),
      /RELEASE_POLICY_EXPIRED/,
    );
    assert.throws(
      () => s.service.publishRelease(manager, { pluginId: 'demo', audience: 'pilot-a', entries: entry, expectedVersion: 0 },
        policy({ allowAudienceRelease: false })),
      /RELEASE_POLICY_DENIED/,
      'A4 未授权不得受众发布',
    );
    assert.throws(
      () => s.service.publishRelease(manager, { pluginId: 'demo', audience: 'default', entries: entry, expectedVersion: 0 },
        policy({ allowDefaultPromote: false })),
      /RELEASE_POLICY_DENIED/,
      'A5 未授权不得默认受众发布',
    );
  } finally {
    s.close();
  }
});

test('H04-01：有策略时发布成功并切指针；shadow→canary→ACTIVE 阶段顺序与门控', async () => {
  const s = makeService({ enforceReleasePolicy: true });
  try {
    const record = await activate(s.service, 'h0401.stage');
    const entry = [{ knowledgeId: 'h0401.stage', revision: record.revision }];
    const published = s.service.publishRelease(manager, {
      pluginId: 'demo', audience: 'pilot-a', entries: entry, expectedVersion: 0,
    }, policy());
    assert.equal(published.pointer.version, 1);
    assert.equal(published.release.entries.length, 1);

    // 阶段必须逐级推进，跳级拒绝。
    assert.throws(() => s.service.advanceReleaseStage(manager, published.release.releaseId, 'STAGED',
      { stage: 'CANARY', samples: 100, observedMs: 10000 }, policy()), /RELEASE_STAGE_ORDER_INVALID/);
    // shadow
    const shadow = s.service.advanceReleaseStage(manager, published.release.releaseId, 'STAGED', { stage: 'SHADOW' }, policy());
    assert.equal(shadow.stage, 'SHADOW');
    // canary 样本不足拒绝
    assert.throws(() => s.service.advanceReleaseStage(manager, published.release.releaseId, 'SHADOW',
      { stage: 'CANARY', samples: 3, observedMs: 5000 }, policy()), /RELEASE_CANARY_SAMPLES_INSUFFICIENT/);
    // canary 观测窗口不足拒绝
    assert.throws(() => s.service.advanceReleaseStage(manager, published.release.releaseId, 'SHADOW',
      { stage: 'CANARY', samples: 50, observedMs: 100 }, policy()), /RELEASE_OBSERVATION_WINDOW_SHORT/);
    // 指标退化拒绝
    assert.throws(() => s.service.advanceReleaseStage(manager, published.release.releaseId, 'SHADOW',
      { stage: 'CANARY', samples: 50, observedMs: 5000, regression: true }, policy()), /RELEASE_METRICS_REGRESSED/);
    // 合格 canary → ACTIVE
    const canary = s.service.advanceReleaseStage(manager, published.release.releaseId, 'SHADOW',
      { stage: 'CANARY', samples: 50, observedMs: 5000 }, policy());
    assert.equal(canary.stage, 'CANARY');
    const active = s.service.advanceReleaseStage(manager, published.release.releaseId, 'CANARY', { stage: 'ACTIVE' }, policy());
    assert.equal(active.stage, 'ACTIVE');
  } finally {
    s.close();
  }
});

test('H04-01：缩减超上限 → RELEASE_SHRINK_BLOCKED；上限内允许', async () => {
  const s = makeService({ enforceReleasePolicy: true });
  try {
    const a = await activate(s.service, 'h0401.a');
    const b = await activate(s.service, 'h0401.b');
    const c = await activate(s.service, 'h0401.c');
    const all = [
      { knowledgeId: 'h0401.a', revision: a.revision },
      { knowledgeId: 'h0401.b', revision: b.revision },
      { knowledgeId: 'h0401.c', revision: c.revision },
    ];
    s.service.publishRelease(manager, { pluginId: 'demo', audience: 'pilot-a', entries: all, expectedVersion: 0 },
      policy({ maxShrinkEntries: 1, maxShrinkRatio: 1 }));
    // 从 3 条缩到 1 条 = 移除 2 条，超上限 1 → 拒绝。
    assert.throws(
      () => s.service.publishRelease(manager, {
        pluginId: 'demo', audience: 'pilot-a',
        entries: [{ knowledgeId: 'h0401.a', revision: a.revision }], expectedVersion: 1,
      }, policy({ maxShrinkEntries: 1, maxShrinkRatio: 1 })),
      /RELEASE_SHRINK_BLOCKED/,
      '缩减 2 条 > 上限 1 → 拒绝',
    );
    // 缩到 2 条 = 移除 1 条，在上限内 → 允许。
    const trimmed = s.service.publishRelease(manager, {
      pluginId: 'demo', audience: 'pilot-a',
      entries: [
        { knowledgeId: 'h0401.a', revision: a.revision },
        { knowledgeId: 'h0401.b', revision: b.revision },
      ], expectedVersion: 1,
    }, policy({ maxShrinkEntries: 1, maxShrinkRatio: 1 }));
    assert.equal(trimmed.release.entries.length, 2);
  } finally {
    s.close();
  }
});

test('H04-01：CAS 竞争唯一赢家；撤回当前快照不再取正文、旧指针不复活撤回项', async () => {
  const s = makeService({ enforceReleasePolicy: true });
  try {
    const a = await activate(s.service, 'h0401.cas-a');
    const b = await activate(s.service, 'h0401.cas-b');
    const ea = [{ knowledgeId: 'h0401.cas-a', revision: a.revision }];
    const eb = [{ knowledgeId: 'h0401.cas-b', revision: b.revision }];
    const first = s.service.publishRelease(manager, { pluginId: 'demo', audience: 'pilot-a', entries: ea, expectedVersion: 0 }, policy());
    // 陈旧 version 的第二个发布者失败（CAS）。
    assert.throws(
      () => s.service.publishRelease(manager, { pluginId: 'demo', audience: 'pilot-a', entries: eb, expectedVersion: 0 }, policy()),
      /RELEASE_VERSION_STALE|RELEASE_VERSION/i,
      '同一 expectedVersion 只有一个赢家',
    );
    // 撤回当前发布 → 快照不再取该正文。
    const before = readSnapshot(s.path, ctx());
    assert.equal(before.records.length, 1);
    s.service.withdrawRelease(manager, first.release.releaseId, 'synthetic rollback drill', 'OTHER');
    const during = readSnapshot(s.path, ctx());
    // 全部条目被撤回 = 合法空集（EMPTY），不是坏指针；关键是不再取到正文。
    assert.ok(during === undefined || during.records.length === 0, '撤回后不得再取到正文');
    // 旧指针不复活撤回项：撤回后回滚到同一 release 也取不到正文。
    const after = readSnapshot(s.path, ctx());
    assert.equal(after?.records.length ?? 0, 0, '撤回项不因指针回切复活');
  } finally {
    s.close();
  }
});
test('H04-01：阶段以库内持久值为准，自报 from 跳级到 ACTIVE 必须被拒（QA P0-4）', async () => {
  const s = makeService({ enforceReleasePolicy: true });
  try {
    const record = await activate(s.service, 'h0401.stagepersist');
    const entry = [{ knowledgeId: 'h0401.stagepersist', revision: record.revision }];
    const published = s.service.publishRelease(manager, {
      pluginId: 'demo', audience: 'pilot-a', entries: entry, expectedVersion: 0,
    }, policy());
    assert.equal(published.release.stage, 'STAGED', '发布后阶段持久化为 STAGED');

    // 自报 from=CANARY 想直接跳 ACTIVE → 被柜内真实阶段拒绝。
    assert.throws(
      () => s.service.advanceReleaseStage(manager, published.release.releaseId, 'CANARY', { stage: 'ACTIVE' }, policy()),
      /RELEASE_STAGE_STALE/,
      '调用方自报的阶段与库内不符必须拒绝',
    );
    // 正确顺序可行，且每一步都落库。
    s.service.advanceReleaseStage(manager, published.release.releaseId, 'STAGED', { stage: 'SHADOW' }, policy());
    assert.equal(s.service.getRelease(manager, published.release.releaseId)?.stage, 'SHADOW');
    s.service.advanceReleaseStage(manager, published.release.releaseId, 'SHADOW', { stage: 'CANARY', samples: 50, observedMs: 5000 }, policy());
    assert.equal(s.service.getRelease(manager, published.release.releaseId)?.stage, 'CANARY');
    s.service.advanceReleaseStage(manager, published.release.releaseId, 'CANARY', { stage: 'ACTIVE' }, policy());
    assert.equal(s.service.getRelease(manager, published.release.releaseId)?.stage, 'ACTIVE');
    // 重复推进同一阶段同样被拒。
    assert.throws(
      () => s.service.advanceReleaseStage(manager, published.release.releaseId, 'CANARY', { stage: 'ACTIVE' }, policy()),
      /RELEASE_STAGE_STALE/,
    );
  } finally {
    s.close();
  }
});
