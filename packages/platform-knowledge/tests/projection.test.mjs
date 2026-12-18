// M2-02 / ADR-0005 D2：事件到学习个案（个案只有标识与摘要，个案永远不是知识）。
// 投影按 (eventId, contributor, projectionVersion) 幂等：重复投递返回原结局、不重复打开个案；
// draft 路径保持关闭（候选只能经 captureSafeAbstract + sourceCaseId）；
// 无证据投递显式记录结局；历史投影台账由 KnowledgeStore 直接构造合成行，读侧结局/认领/指标语义不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, digest } from '../lib/index.js';
import { safeChecker } from './fixtures/safe-catalogue.mjs';
import { withLegacyStore, seedLegacyProjection } from './fixtures/legacy-store.mjs';

const ctx = { pluginId: 'p', projectId: 'proj-a' };
const event = (overrides = {}) => ({
  eventId: 'run-1', contributor: 'platform-control', projectionVersion: '1',
  kind: 'run.failed', runId: 'run-1', ...overrides,
});
const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-projection-'));
  const path = join(root, 'knowledge.sqlite');
  const service = new KnowledgeService(path, { safetyChecker: safeChecker });
  return {
    root,
    path,
    service,
    close: () => {
      service.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};
/** 存量投影台账行（边界之前已存在的形态）：直接写临时库，不经过服务写入口。 */
const seed = (path, over = {}) =>
  withLegacyStore(path, (store) =>
    seedLegacyProjection(store, {
      pluginId: 'p',
      contributor: 'platform-control',
      projectionVersion: '1',
      ...over,
      // 仅模拟有独立归属证据、由受管存储显式绑定过的存量行。未绑定行另测。
      detail: { ...over.detail, projectionScopeV1: digest(['projection-scope-v1', '', '', 'p', 'proj-a']) },
    }),
  );

test('the same trusted event delivered twice yields one case and one projection record', () => {
  const { root, path, service, close } = makeService();
  try {
    const first = service.captureFromProjection(ctx, { event: event(), disposition: 'PENDING_ANALYSIS' });
    assert.equal(first.outcome, 'PENDING_ANALYSIS');
    assert.equal(first.duplicate, false);
    const second = service.captureFromProjection(ctx, { event: event(), disposition: 'PENDING_ANALYSIS' });
    assert.equal(second.projectionKey, first.projectionKey, '同一事件同键幂等');
    assert.equal(second.outcome, 'PENDING_ANALYSIS');
    assert.equal(second.duplicate, true, '重复投递返回原结局');
    // PENDING_ANALYSIS 同拍打开恰好一个学习个案；重复投递不重复开案。
    assert.equal(service.learningCases(ctx).length, 1);
    assert.equal(service.learningCases(ctx)[0].status, 'PENDING');
    assert.equal(service.learningCases(ctx)[0].sourceEvent.eventId, 'run-1');
    assert.equal(service.listProjections(ctx).length, 1);
    assert.equal(service.projectionMetrics(ctx).delivered, 1);
    assert.equal(service.projectionMetrics(ctx).pendingAnalysis, 1);
    // 个案不是知识：不进修订表、不进索引。
    assert.throws(() => service.get(ctx, 'projection.method'), /KNOWLEDGE_NOT_FOUND/);
    assert.equal(service.search(ctx).total, 0);

    // 历史台账：同一 (eventId, contributor, projectionVersion) 只有一个键。
    const legacy = seed(path, {
      projectionKey: 'legacy-run-2',
      eventId: 'run-2',
      outcome: 'CANDIDATE',
      knowledgeId: 'projection.method',
      detail: { runId: 'run-2', revision: 1 },
    });
    assert.equal(legacy.outcome, 'CANDIDATE');
    withLegacyStore(path, (store) =>
      assert.throws(() => store.recordProjection(legacy), (error) => error.code === '23505'),
    );
    assert.equal(service.listProjections(ctx).length, 2, '重复投递不得产生新台账行');
  } finally {
    close();
  }
});

test('events without reusable evidence record an explicit outcome; draft/context gates stay closed', () => {
  const { root, path, service, close } = makeService();
  try {
    // draft 路径保持关闭：候选不能从投影投递进入。
    assert.throws(
      () => service.captureFromProjection(ctx, { event: event({ eventId: 'run-draft' }), draft: { anything: true } }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    // 上下文不完整（缺 projectId）：显式拒绝，不猜测。
    assert.throws(
      () => service.captureFromProjection({ pluginId: 'p' }, { event: event({ eventId: 'run-4' }) }),
      /KNOWLEDGE_EVENT_CONTEXT_REQUIRED/,
    );
    assert.equal(service.listProjections(ctx).length, 0);
    assert.equal(service.learningCases(ctx).length, 0);

    // 全局学习开关停用：投递失败关闭（租户键缺失回落全局开关）。
    service.setLearningEnabled({ actorId: 'user:op', kind: 'operator' }, false);
    assert.throws(
      () => service.captureFromProjection(ctx, { event: event({ eventId: 'run-off' }), disposition: 'PENDING_ANALYSIS' }),
      /LEARNING_DISABLED/,
    );
    service.setLearningEnabled({ actorId: 'user:op', kind: 'operator' }, true);

    // 无证据的投递如实记录显式结局（不猜测、不伪造候选）。
    const none = service.captureFromProjection(ctx, { event: event({ eventId: 'run-2' }) });
    assert.equal(none.outcome, 'NO_REUSABLE_CONCLUSION');
    assert.equal(none.duplicate, false);
    assert.equal(service.learningCases(ctx).length, 0, '无 PENDING_ANALYSIS 处置不开案');
    // 冲突是显式结局（历史行），不是候选，也不覆盖已有记录。
    seed(path, {
      projectionKey: 'legacy-run-5', eventId: 'run-5', projectionVersion: '2',
      outcome: 'CONFLICT', detail: { runId: 'run-5', reason: 'KNOWLEDGE_REVISION_STALE' },
    });
    const byEvent = new Map(service.listProjections(ctx).map((item) => [item.eventId, item]));
    assert.equal(byEvent.get('run-2').outcome, 'NO_REUSABLE_CONCLUSION');
    assert.equal(byEvent.get('run-5').outcome, 'CONFLICT');
    assert.match(byEvent.get('run-5').detail.reason, /KNOWLEDGE_REVISION_STALE/);
    assert.equal(service.projectionMetrics(ctx).candidate, 0, 'CONFLICT 不计为候选产出');
  } finally {
    close();
  }
});

test('R5 认领与指标：outbox 投递不等于学习完成，认领/产出如实统计', () => {
  const { root, path, service, close } = makeService();
  try {
    // 真实投递：一条待分析、一条明确不产出；候选产出（run-c）是存量历史行。
    service.captureFromProjection(ctx, { event: event({ eventId: 'run-a' }), disposition: 'PENDING_ANALYSIS' });
    service.captureFromProjection(ctx, { event: event({ eventId: 'run-b' }) });
    seed(path, {
      projectionKey: 'legacy-run-c', eventId: 'run-c', outcome: 'CANDIDATE',
      knowledgeId: 'projection.method', detail: { runId: 'run-c', revision: 1 },
    });

    const before = service.projectionMetrics(ctx);
    assert.equal(before.delivered, 3);
    assert.equal(before.pendingAnalysis, 1, '一条待分析');
    assert.equal(before.claimed, 0);
    assert.equal(before.candidate, 1);
    assert.equal(before.noReusable, 1);

    // 分析主体认领待分析条目；claimant 取自已认证 principal，不接受请求体
    const pending = service.listProjections(ctx, { outcome: 'PENDING_ANALYSIS' })[0];
    const analyst = { actorId: 'user:analyst' };
    const claimed = service.claimProjection(ctx, pending.projectionKey, analyst);
    assert.equal(claimed?.claimant, 'user:analyst');
    assert.ok(claimed?.claimedAt);

    const after = service.projectionMetrics(ctx);
    assert.equal(after.pendingAnalysis, 0, '认领后不再待分析');
    assert.equal(after.claimed, 1);
    assert.equal(after.delivered, 3, '投递数不变——delivered 不等于完成');
    // 认领幂等：重复认领不覆盖原认领人。
    const again = service.claimProjection(ctx, pending.projectionKey, { actorId: 'user:other' });
    assert.equal(again?.claimant, 'user:analyst');
    assert.equal(service.projectionMetrics(ctx).claimed, 1);
  } finally {
    close();
  }
});
