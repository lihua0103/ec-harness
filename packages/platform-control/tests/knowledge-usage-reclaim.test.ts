/** KT-0b：知识 usage outbox 的过期认领回收。
 *
 *  缺陷（架构文档 §9-D4）：`knowledgeUsageClaim` 只认领 `PENDING`，调度器在投递中途崩溃/被 kill 会留下
 *  `CLAIMED` 且租约已过的消息——此后永远不再被投递，usage 静默丢失，且 `knowledgeUsageCounts` 里那条
 *  长期滞留的 CLAIMED 被当成"正在投递"。
 *
 *  合同：回收与认领同一 `BEGIN IMMEDIATE` 事务内完成（先回收后认领）；回收把过期 CLAIMED 还原为
 *  PENDING（清 claimed_by/claim_expires_at），`attempts` 不因回收递增（回收不是失败），`payload` 字节不变，
 *  DONE/DEAD 终态不受影响；未过期的 CLAIMED 不被回收（租约有效即视为在投递）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PlatformStore } from '../src/store.js';

const TTL = 60_000;
const iso = (base: number, deltaMs: number) => new Date(base + deltaMs).toISOString();

const withStore = (fn: (store: PlatformStore, root: string) => void) => {
  const root = mkdtempSync(join(tmpdir(), 'kuo-reclaim-'));
  const store = new PlatformStore(join(root, 'control.sqlite'));
  try {
    fn(store, root);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
};

test('KT-0b 过期 CLAIMED 在一次认领 tick 内回到 PENDING 并被再次投递（attempts 不增、payload 不变）', () => {
  withStore((store) => {
    const base = Date.parse('2026-12-03T10:00:00.000Z');
    const at = iso(base, 0);
    const payload = { runId: 'run-1', usages: [{ knowledgeId: 'acme.method', revision: 2, outcome: 'SUCCEEDED' }] };
    store.knowledgeUsageEnqueue({ messageId: 'ku-1', runId: 'run-1', payload, at });
    const originalBytes = JSON.stringify(payload);

    const first = store.knowledgeUsageClaim(at, 32, TTL);
    assert.equal(first.length, 1);
    assert.equal(first[0].payload, originalBytes, '入队 payload 逐字节保留');
    assert.equal(first[0].attempts, 0);
    // 模拟调度器在这里崩溃：不 complete、不 retry、不 dead-letter。
    assert.deepEqual(store.knowledgeUsageCounts(), { CLAIMED: 1 });

    // 租约未过期：同一时刻第二次认领不得抢走正在投递的消息。
    assert.equal(store.knowledgeUsageClaim(iso(base, TTL - 1_000), 32, TTL).length, 0);
    assert.deepEqual(store.knowledgeUsageCounts(), { CLAIMED: 1 }, '未过期 CLAIMED 不被回收');

    // 租约过期：同一次 claim 先回收再认领，消息被重新投递；新认领换新 token（C-17）。
    const again = store.knowledgeUsageClaim(iso(base, TTL), 32, TTL);
    assert.equal(again.length, 1, '过期 CLAIMED 被回收后立即被重新认领');
    assert.equal(again[0].messageId, 'ku-1');
    assert.equal(again[0].payload, originalBytes, '回收不改变 payload 字节');
    assert.equal(again[0].attempts, 0, '回收不递增 attempts（回收不是失败）');
    assert.notEqual(again[0].claimToken, first[0].claimToken, '重认领分配新 claim token');

    store.knowledgeUsageComplete('ku-1', again[0].claimToken, iso(base, TTL + 1_000));
    assert.deepEqual(store.knowledgeUsageCounts(), { DONE: 1 });
    // 终态不再被回收。
    assert.equal(store.knowledgeUsageClaim(iso(base, TTL * 10), 32, TTL).length, 0);
    assert.deepEqual(store.knowledgeUsageCounts(), { DONE: 1 });
  });
});

test('KT-0b 回收计数可观测：只动过期 CLAIMED，不动 PENDING/DONE/DEAD', () => {
  withStore((store) => {
    const base = Date.parse('2026-12-03T11:00:00.000Z');
    const at = iso(base, 0);
    store.knowledgeUsageEnqueue({ messageId: 'ku-done', runId: 'run-done', payload: { runId: 'run-done', usages: [] }, at });
    store.knowledgeUsageEnqueue({ messageId: 'ku-dead', runId: 'run-dead', payload: { runId: 'run-dead', usages: [] }, at });
    store.knowledgeUsageEnqueue({ messageId: 'ku-stale', runId: 'run-stale', payload: { runId: 'run-stale', usages: [] }, at });
    store.knowledgeUsageEnqueue({ messageId: 'ku-live', runId: 'run-live', payload: { runId: 'run-live', usages: [] }, at });
    store.knowledgeUsageEnqueue({ messageId: 'ku-pending', runId: 'run-pending', payload: { runId: 'run-pending', usages: [] }, at });

    const claimed = store.knowledgeUsageClaim(at, 32, TTL);
    assert.equal(claimed.length, 5);
    const tokenOf = (messageId: string): string => claimed.find((row) => row.messageId === messageId)!.claimToken;
    store.knowledgeUsageComplete('ku-done', tokenOf('ku-done'), at);
    store.knowledgeUsageDeadLetter('ku-dead', tokenOf('ku-dead'), 'SYNTHETIC_PERMANENT_FAILURE', at);
    // ku-stale / ku-live 保持 CLAIMED（前者将过期，后者租约仍有效）；ku-pending 手工还原成 PENDING。
    store.knowledgeUsageRetry('ku-pending', tokenOf('ku-pending'), 'SYNTHETIC_TRANSIENT', iso(base, TTL * 5), at);

    const reclaimed = store.knowledgeUsageReclaimStale(iso(base, 30_000));
    assert.equal(reclaimed, 0, '租约都未过期时回收 0 条');
    assert.deepEqual(store.knowledgeUsageCounts(), { DONE: 1, DEAD: 1, CLAIMED: 2, PENDING: 1 });

    assert.equal(store.knowledgeUsageReclaimStale(iso(base, TTL + 1)), 2, '两条过期 CLAIMED 都被回收');
    assert.deepEqual(store.knowledgeUsageCounts(), { DONE: 1, DEAD: 1, PENDING: 3 }, 'DONE/DEAD 终态不受回收影响');
  });
});

test('KT-0b 声称从未认领过的 CLAIMED（无租约时间）不被回收，交给人工对账', () => {
  withStore((store, root) => {
    const at = '2026-12-03T12:00:00.000Z';
    store.knowledgeUsageEnqueue({ messageId: 'ku-x', runId: 'run-x', payload: { runId: 'run-x', usages: [] }, at });
    // 脏数据：state=CLAIMED 但无租约（历史版本写入或人工修表），回收查询按 `claim_expires_at IS NOT NULL` 排除。
    (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } }).db
      .prepare("UPDATE knowledge_usage_outbox SET state='CLAIMED', claimed_by='ghost', claim_expires_at=NULL WHERE message_id='ku-x'")
      .run();
    assert.equal(store.knowledgeUsageReclaimStale('2030-01-01T00:00:00.000Z'), 0);
    assert.deepEqual(store.knowledgeUsageCounts(), { CLAIMED: 1 });
    void root;
  });
});
