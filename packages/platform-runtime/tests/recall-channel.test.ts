import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FairPolicy, FairQueueError, QueueCapacity, QueueItem, QueueSnapshot, TenantFairQuota,
  RECALL_CHANNEL_RESERVE, RecallChannel, createRecallChannel, scheduleFair,
} from '../src/delivery/index.js';

const item = (id: string, tenantId: string, overrides: Partial<QueueItem> = {}): QueueItem => ({
  id,
  tenantId,
  class: 'interactive',
  cost: 1,
  enqueuedAt: 0,
  ...overrides,
});

const policy = (tenants: Record<string, TenantFairQuota>, reserved = { critical: 0, verification: 0 }): FairPolicy => ({
  tenants: new Map(Object.entries(tenants)),
  reserved,
});

const capacity = (overrides: Partial<QueueCapacity> = {}): QueueCapacity => ({
  concurrencySlots: 10,
  tokenBudget: 1000,
  toolSlots: 10,
  storageSlots: 10,
  ...overrides,
});

test('头部租户突发占满队列时撤回仍入队，并在派发顺序上先于普通任务', () => {
  const headBurst = Array.from({ length: 6 }, (_, index) =>
    item(`head-${index}`, 't-head', { enqueuedAt: index }),
  );
  const channel = createRecallChannel();
  assert.equal(RECALL_CHANNEL_RESERVE, 1);
  assert.equal(channel.reserve, RECALL_CHANNEL_RESERVE);

  // 队列已被头部租户占满：撤回入队不受普通容量/配额限制。
  assert.equal(channel.enqueueRecall({ id: 'recall-1', tenantId: 't-recall', enqueuedAt: 99 }), true);
  assert.equal(channel.pending(), 1);

  const snapshot: QueueSnapshot = {
    items: [...headBurst, ...channel.toQueueItems()],
    capacity: capacity({ concurrencySlots: 1 }),
  };
  const result = scheduleFair(
    snapshot,
    policy({ 't-head': { weight: 10, quota: 10 }, 't-recall': { weight: 1, quota: 1 } }),
  );
  assert.deepEqual([...result.admitted], ['recall-1']);
  assert.deepEqual([...result.deferred], headBurst.map((entry) => ({ id: entry.id, reason: 'BACKPRESSURE' })));
  assert.equal(result.backpressure, true);
});

test('降额（并发上限=1）时撤回优先于普通任务', () => {
  const snapshot: QueueSnapshot = {
    items: [
      item('normal-1', 't-a', { enqueuedAt: 0 }),
      item('recall-1', 't-a', { class: 'recall', enqueuedAt: 5 }),
    ],
    capacity: capacity({ concurrencySlots: 1 }),
  };
  const result = scheduleFair(snapshot, policy({ 't-a': { weight: 1, quota: 10 } }));
  assert.deepEqual([...result.admitted], ['recall-1']);
  assert.deepEqual([...result.deferred], [{ id: 'normal-1', reason: 'BACKPRESSURE' }]);
});

test('连续 3 轮突发下撤回不被普通任务饿死', () => {
  const channel = createRecallChannel();
  const dispatched: string[] = [];
  let clock = 0;
  for (let round = 1; round <= 3; round += 1) {
    const burst = [
      item(`head-${round}-a`, 't-head', { enqueuedAt: clock }),
      item(`head-${round}-b`, 't-head', { enqueuedAt: clock + 1 }),
    ];
    clock += 2;
    channel.enqueueRecall({ id: `recall-${round}`, tenantId: 't-small', enqueuedAt: clock });
    clock += 1;

    const snapshot: QueueSnapshot = {
      items: [...burst, ...channel.toQueueItems()],
      capacity: capacity({ concurrencySlots: 2 }),
    };
    const result = scheduleFair(
      snapshot,
      policy({ 't-head': { weight: 10, quota: 10 }, 't-small': { weight: 1, quota: 1 } }),
    );
    // 每轮撤回都排在派发首位，普通任务在同一轮仍拿到剩余槽位，两边都不被饿死。
    assert.deepEqual([...result.admitted], [`recall-${round}`, `head-${round}-a`]);
    const next = channel.dequeueRecall();
    assert.equal(next?.id, `recall-${round}`);
    dispatched.push(next?.id ?? '');
  }
  assert.deepEqual(dispatched, ['recall-1', 'recall-2', 'recall-3']);
  assert.equal(channel.pending(), 0);
});

test('没有撤回待办时预留槽不改变普通公平性：开关两种策略结果一致', () => {
  const snapshot: QueueSnapshot = {
    items: [
      item('big-1', 't-big', { enqueuedAt: 0 }),
      item('big-2', 't-big', { enqueuedAt: 1 }),
      item('small-1', 't-small', { enqueuedAt: 2 }),
      item('small-2', 't-small', { enqueuedAt: 3 }),
      item('mid-1', 't-mid', { enqueuedAt: 4 }),
    ],
    capacity: capacity({ concurrencySlots: 3, tokenBudget: 100 }),
  };
  const tenants = {
    't-big': { weight: 6, quota: 10 },
    't-small': { weight: 1, quota: 10 },
    't-mid': { weight: 3, quota: 10 },
  };
  const reserved = { critical: 1, verification: 1 };
  const withReserve = scheduleFair(snapshot, policy(tenants, reserved));
  const withoutReserve = scheduleFair(snapshot, { ...policy(tenants, reserved), reserveRecallSlot: false });
  assert.deepEqual(withReserve, withoutReserve);
  assert.deepEqual([...withReserve.admitted], ['big-1', 'big-2', 'mid-1']);
});

test('关闭 reserveRecallSlot 后撤回按普通条目排队，不插队', () => {
  const snapshot: QueueSnapshot = {
    items: [
      item('normal-1', 't-a', { enqueuedAt: 0 }),
      item('recall-1', 't-a', { class: 'recall', enqueuedAt: 5 }),
    ],
    capacity: capacity({ concurrencySlots: 1 }),
  };
  const result = scheduleFair(snapshot, { ...policy({ 't-a': { weight: 1, quota: 10 } }), reserveRecallSlot: false });
  assert.deepEqual([...result.admitted], ['normal-1']);
  assert.deepEqual([...result.deferred], [{ id: 'recall-1', reason: 'BACKPRESSURE' }]);
});

test('reserveRecallSlot 非布尔值抛 FAIR_QUEUE_POLICY_INVALID', () => {
  const snapshot: QueueSnapshot = { items: [item('a-1', 't-a')], capacity: capacity() };
  assert.throws(
    () => scheduleFair(snapshot, { ...policy({ 't-a': { weight: 1, quota: 10 } }), reserveRecallSlot: 'yes' as unknown as boolean }),
    (error: unknown) => error instanceof FairQueueError && error.code === 'FAIR_QUEUE_POLICY_INVALID',
  );
});

test('撤回通道经 delivery 入口导出：降额时入队即转成召回条目并优先派发', () => {
  // 接线侧注入的就是这个通道实例（createRecallChannel 从 delivery/index 导出）。
  const channel: RecallChannel = createRecallChannel();
  assert.equal(channel.enqueueRecall({ id: 'recall-wired', tenantId: 't-recall', enqueuedAt: 7 }), true);
  assert.equal(channel.pending(), 1);
  assert.deepEqual(channel.toQueueItems(), [
    { id: 'recall-wired', tenantId: 't-recall', class: 'recall', cost: 1, enqueuedAt: 7 },
  ]);

  // 降额（并发上限=1）且同租户已有普通任务：撤回仍排在派发首位。
  const snapshot: QueueSnapshot = {
    items: [item('normal-1', 't-recall', { enqueuedAt: 0 }), ...channel.toQueueItems()],
    capacity: capacity({ concurrencySlots: 1 }),
  };
  const result = scheduleFair(snapshot, policy({ 't-recall': { weight: 1, quota: 10 } }));
  assert.deepEqual([...result.admitted], ['recall-wired']);
  assert.deepEqual([...result.deferred], [{ id: 'normal-1', reason: 'BACKPRESSURE' }]);
  assert.equal(channel.dequeueRecall()?.id, 'recall-wired');
  assert.equal(channel.pending(), 0);
});
