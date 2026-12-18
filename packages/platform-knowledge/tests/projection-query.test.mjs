// M2-02 智能体侧读取：投影台账按插件过滤、可按结局筛选、条数有上限；不跨插件泄漏。
// L01 边界之后：captureFromProjection 写入口关闭；历史投影台账由 KnowledgeStore 直接构造合成行，
// 读侧过滤/筛选/上限/跨插件隔离语义保持不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, digest } from '../lib/index.js';
import { safeChecker } from './fixtures/safe-catalogue.mjs';
import { withLegacyStore, seedLegacyProjection } from './fixtures/legacy-store.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-projection-query-'));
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
      contributor: 'platform-control',
      projectionVersion: '1',
      ...over,
      // 仅模拟有独立归属证据、由受管存储显式绑定过的存量行。未绑定行另测。
      detail: { ...over.detail, projectionScopeV1: digest(['projection-scope-v1', '', '', 'p', 'proj-a']) },
    }),
  );

test('listProjections is per plugin, filterable by outcome and never leaks another plugin', () => {
  const { root, path, service, close } = makeService();
  try {
    const a = { pluginId: 'p', projectId: 'proj-a' };
    const b = { pluginId: 'q', projectId: 'proj-b' };
    // 投递通道恢复：真实投递 run-1（待分析）+ run-9（另一插件）；同事件重复投递幂等。
    const first = service.captureFromProjection(a, {
      event: { eventId: 'run-1', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-1' },
      disposition: 'PENDING_ANALYSIS',
    });
    assert.equal(first.duplicate, false);
    const replay = service.captureFromProjection(a, {
      event: { eventId: 'run-1', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-1' },
      disposition: 'PENDING_ANALYSIS',
    });
    assert.equal(replay.duplicate, true);
    service.captureFromProjection(b, {
      event: { eventId: 'run-9', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-9' },
      disposition: 'PENDING_ANALYSIS',
    });
    assert.equal(service.listProjections(a).filter((item) => item.eventId === 'run-9').length, 0);

    // 历史台账：插件 p 的候选（run-1 待分析来自上面的真实投递）；q 的事件由真实投递产生，不再重播。
    seed(path, {
      pluginId: 'p', projectionKey: 'legacy-run-2', eventId: 'run-2', outcome: 'CANDIDATE',
      knowledgeId: 'projection.method',
    });

    const all = service.listProjections(a);
    assert.equal(all.length, 2, '只返回本插件的投影');
    assert.ok(all.every((item) => item.pluginId === 'p'));
    assert.ok(!all.some((item) => item.eventId === 'run-9'), '不得读到其他插件的事故');

    const pending = service.listProjections(a, { outcome: 'PENDING_ANALYSIS' });
    assert.deepEqual(pending.map((item) => item.eventId), ['run-1']);

    const candidates = service.listProjections(a, { outcome: 'CANDIDATE' });
    assert.deepEqual(candidates.map((item) => item.eventId), ['run-2']);

    assert.equal(service.listProjections(a, { limit: 1 }).length, 1, 'limit 生效');
    assert.equal(service.listProjections(a, { limit: 9999 }).length, 2, '超上限被夹紧而不是报错');
  } finally {
    close();
  }
});
