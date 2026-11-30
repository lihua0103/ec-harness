// M2-02：事件到候选。投影按 (eventId, contributor, projectionVersion) 幂等；无证据如实记录结局；
// 候选失败只记台账，不产生“已验证”或业务状态变化。
// L01 边界之后：captureFromProjection 写入口一律 KNOWLEDGE_SAFE_ABSTRACT_REQUIRED 且无副作用；
// 历史投影台账由 KnowledgeStore 直接构造合成行，验证读侧结局/认领/指标语义保持不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { safeChecker } from './fixtures/safe-catalogue.mjs';
import { withLegacyStore, seedLegacyProjection } from './fixtures/legacy-store.mjs';

const ctx = { pluginId: 'p', projectId: 'proj-a' };
const draft = (method = 'm') => ({
  knowledgeId: 'projection.method', scope: 'project', pluginId: 'p', projectId: 'proj-a', kind: 'scenario_method',
  title: '投影方法', problemSignal: 'p', cause: 'c', method,
  scenarios: [], edc: [], topics: ['projection'], preconditions: ['p'], notApplicable: ['n'],
  counterexamples: ['c'], sources: ['s'],
});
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
/** 存量投影台账行（边界之前已存在的形态）：直接写临时库，不经过已关闭的写入口。 */
const seed = (path, over = {}) =>
  withLegacyStore(path, (store) =>
    seedLegacyProjection(store, {
      pluginId: 'p',
      contributor: 'platform-control',
      projectionVersion: '1',
      ...over,
    }),
  );

test('the same trusted event delivered twice yields one candidate and one projection record', () => {
  const { root, path, service, close } = makeService();
  try {
    // 写入口关闭：两次投递都被拒，没有候选、没有台账（不会产生半个投影）。
    assert.throws(
      () => service.captureFromProjection(ctx, { event: event(), draft: draft() }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    assert.throws(
      () => service.captureFromProjection(ctx, { event: event(), draft: draft() }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    assert.throws(() => service.get(ctx, 'projection.method'), /KNOWLEDGE_NOT_FOUND/);
    assert.equal(service.listProjections(ctx).length, 0);
    assert.equal(service.projectionMetrics(ctx).delivered, 0);

    // 历史台账：同一 (eventId, contributor, projectionVersion) 只有一个键。
    const first = seed(path, {
      projectionKey: 'legacy-run-1',
      eventId: 'run-1',
      outcome: 'CANDIDATE',
      knowledgeId: 'projection.method',
      detail: { runId: 'run-1', revision: 1 },
    });
    assert.equal(first.outcome, 'CANDIDATE');
    const listed = service.listProjections(ctx);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].projectionKey, first.projectionKey);
    assert.equal(listed[0].knowledgeId, 'projection.method');
    // 重复投递同一事件不得产生第二个台账行（主键/唯一索引兜底）。
    withLegacyStore(path, (store) =>
      assert.throws(() => store.recordProjection(first), /UNIQUE|PRIMARY|constraint/i),
    );
    assert.equal(service.listProjections(ctx).length, 1, '重复投递不得产生新台账行');
    assert.equal(service.projectionMetrics(ctx).delivered, 1);
  } finally {
    close();
  }
});

test('events without reusable evidence record an explicit outcome, and conflicts never pretend to be candidates', () => {
  const { root, path, service, close } = makeService();
  try {
    // 写入口关闭：即使上下文不完整也在写边界处拒绝（原 EVENT_CONTEXT_REQUIRED 不再可达）。
    assert.throws(
      () => service.captureFromProjection({ pluginId: 'p' }, { event: event({ eventId: 'run-4' }), draft: draft() }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    assert.equal(service.listProjections(ctx).length, 0);

    // 历史台账：无证据的投递如实记录显式结局（不猜测、不伪造候选）。
    seed(path, { projectionKey: 'legacy-run-2', eventId: 'run-2', outcome: 'NO_REUSABLE_CONCLUSION', detail: { reason: 'NO_DRAFT_SUPPLIED' } });
    seed(path, { projectionKey: 'legacy-run-3', eventId: 'run-3', outcome: 'PENDING_ANALYSIS', detail: { reason: 'NO_DRAFT_SUPPLIED' } });
    seed(path, {
      projectionKey: 'legacy-run-5', eventId: 'run-5', projectionVersion: '2',
      outcome: 'CONFLICT', detail: { runId: 'run-5', reason: 'KNOWLEDGE_REVISION_STALE' },
    });
    const byEvent = new Map(service.listProjections(ctx).map((item) => [item.eventId, item]));
    assert.equal(byEvent.get('run-2').outcome, 'NO_REUSABLE_CONCLUSION');
    assert.equal(byEvent.get('run-3').outcome, 'PENDING_ANALYSIS');
    // 冲突是显式结局，不是候选，也不覆盖已有候选。
    assert.equal(byEvent.get('run-5').outcome, 'CONFLICT');
    assert.match(byEvent.get('run-5').detail.reason, /KNOWLEDGE_REVISION_STALE/);
    assert.throws(() => service.get(ctx, 'projection.method'), /KNOWLEDGE_NOT_FOUND/);
    assert.equal(service.projectionMetrics(ctx).candidate, 0, 'CONFLICT 不计为候选产出');
  } finally {
    close();
  }
});

test('R5 认领与指标：outbox 投递不等于学习完成，认领/产出如实统计', () => {
  const { root, path, service, close } = makeService();
  try {
    // 写入口关闭：三条投递都不落台账。
    for (const eventId of ['run-a', 'run-b', 'run-c']) {
      assert.throws(
        () => service.captureFromProjection(ctx, { event: event({ eventId }), disposition: 'PENDING_ANALYSIS' }),
        /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
      );
    }
    assert.equal(service.projectionMetrics(ctx).delivered, 0);

    // 历史台账：一条待分析、一条明确不产出、一条产出候选（存量行）。
    seed(path, { projectionKey: 'legacy-run-a', eventId: 'run-a', outcome: 'PENDING_ANALYSIS', detail: { runId: 'run-a' } });
    seed(path, { projectionKey: 'legacy-run-b', eventId: 'run-b', outcome: 'NO_REUSABLE_CONCLUSION', detail: { runId: 'run-b' } });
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
    const analyst = { actorId: 'user:analyst', orgId: 'acme', region: 'eu' };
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
