import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FairPolicy, FairQueueError, QueueCapacity, QueueItem, QueueSnapshot, TenantFairQuota, scheduleFair,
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

test('critical 先占其预留槽，优先于更早排队的交互条目', () => {
  const snapshot: QueueSnapshot = {
    items: [
      item('i-1', 't-a', { enqueuedAt: 0 }),
      item('c-1', 't-b', { class: 'critical', enqueuedAt: 5 }),
    ],
    capacity: capacity({ concurrencySlots: 1 }),
  };
  const result = scheduleFair(
    snapshot,
    policy({ 't-a': { weight: 10, quota: 10 }, 't-b': { weight: 1, quota: 10 } }, { critical: 1, verification: 0 }),
  );
  assert.deepEqual([...result.admitted], ['c-1']);
  assert.deepEqual([...result.deferred], [{ id: 'i-1', reason: 'BACKPRESSURE' }]);
  assert.equal(result.backpressure, true);
});

test('超配租户受限标 OVER_QUOTA，低负载租户在其服务等级内获服务', () => {
  const snapshot: QueueSnapshot = {
    items: [
      item('b-1', 't-big', { enqueuedAt: 0 }),
      item('s-1', 't-small', { enqueuedAt: 1 }),
      item('b-2', 't-big', { enqueuedAt: 2 }),
      item('b-3', 't-big', { enqueuedAt: 3 }),
    ],
    capacity: capacity({ concurrencySlots: 10, tokenBudget: 100 }),
  };
  const result = scheduleFair(
    snapshot,
    policy({ 't-big': { weight: 10, quota: 1 }, 't-small': { weight: 1, quota: 10 } }),
  );
  assert.deepEqual([...result.admitted], ['b-1', 's-1']);
  assert.deepEqual([...result.deferred], [
    { id: 'b-2', reason: 'OVER_QUOTA' },
    { id: 'b-3', reason: 'OVER_QUOTA' },
  ]);
  assert.equal(result.backpressure, false);
  assert.deepEqual([...result.perTenant], [
    { tenantId: 't-big', admitted: 1, queued: 2, share: 0.5 },
    { tenantId: 't-small', admitted: 1, queued: 0, share: 0.5 },
  ]);
});

test('同租户先到的小任务不被后到的大任务饿死', () => {
  const snapshot: QueueSnapshot = {
    items: [
      item('late-big', 't-one', { cost: 5, enqueuedAt: 1 }),
      item('early-small', 't-one', { cost: 2, enqueuedAt: 0 }),
    ],
    capacity: capacity({ concurrencySlots: 4, tokenBudget: 7 }),
  };
  const result = scheduleFair(snapshot, policy({ 't-one': { weight: 1, quota: 10 } }));
  assert.deepEqual([...result.admitted], ['early-small', 'late-big']);
  assert.deepEqual([...result.deferred], []);
  assert.equal(result.backpressure, false);
});

test('有截止时间的条目排在无截止时间的同租户条目之前', () => {
  const snapshot: QueueSnapshot = {
    items: [
      item('no-deadline', 't-d', { enqueuedAt: 0 }),
      item('urgent', 't-d', { enqueuedAt: 9, deadline: 5 }),
    ],
    capacity: capacity(),
  };
  const result = scheduleFair(snapshot, policy({ 't-d': { weight: 1, quota: 10 } }));
  assert.deepEqual([...result.admitted], ['urgent', 'no-deadline']);
});

test('并发槽耗尽时剩余条目标 BACKPRESSURE', () => {
  const snapshot: QueueSnapshot = {
    items: [item('a-1', 't-a'), item('a-2', 't-a')],
    capacity: capacity({ concurrencySlots: 1 }),
  };
  const result = scheduleFair(snapshot, policy({ 't-a': { weight: 1, quota: 10 } }));
  assert.deepEqual([...result.admitted], ['a-1']);
  assert.deepEqual([...result.deferred], [{ id: 'a-2', reason: 'BACKPRESSURE' }]);
  assert.equal(result.backpressure, true);
});

test('token 预算不足但并发未尽：该条目标 NO_CAPACITY 不触发背压', () => {
  const snapshot: QueueSnapshot = {
    items: [item('a-1', 't-a', { cost: 1 }), item('a-2', 't-a', { cost: 1 })],
    capacity: capacity({ concurrencySlots: 4, tokenBudget: 1 }),
  };
  const result = scheduleFair(snapshot, policy({ 't-a': { weight: 1, quota: 10 } }));
  assert.deepEqual([...result.admitted], ['a-1']);
  assert.deepEqual([...result.deferred], [{ id: 'a-2', reason: 'NO_CAPACITY' }]);
  assert.equal(result.backpressure, false);
});

test('同样输入两次输出完全相同，且不改入参', () => {
  const snapshot: QueueSnapshot = {
    items: [
      item('i-1', 't-a', { enqueuedAt: 0 }),
      item('c-1', 't-b', { class: 'verification', enqueuedAt: 1 }),
      item('i-2', 't-a', { enqueuedAt: 2 }),
      item('i-3', 't-b', { enqueuedAt: 3 }),
    ],
    capacity: capacity({ concurrencySlots: 3, tokenBudget: 10 }),
  };
  const fairPolicy = policy(
    { 't-a': { weight: 2, quota: 5 }, 't-b': { weight: 1, quota: 5 } },
    { critical: 0, verification: 1 },
  );
  const itemsSnapshot = JSON.stringify(snapshot.items);
  const first = scheduleFair(snapshot, fairPolicy);
  const second = scheduleFair(snapshot, fairPolicy);
  assert.deepEqual(first, second);
  assert.deepEqual([...first.admitted], ['c-1', 'i-1', 'i-2']);
  assert.equal(JSON.stringify(snapshot.items), itemsSnapshot);
});

test('预留槽内的 critical 不受租户配额限制', () => {
  const snapshot: QueueSnapshot = {
    items: [
      item('i-1', 't-a', { enqueuedAt: 0 }),
      item('c-1', 't-a', { class: 'critical', enqueuedAt: 1 }),
    ],
    capacity: capacity({ concurrencySlots: 2 }),
  };
  const result = scheduleFair(
    snapshot,
    policy({ 't-a': { weight: 1, quota: 0 } }, { critical: 1, verification: 0 }),
  );
  assert.deepEqual([...result.admitted], ['c-1']);
  assert.deepEqual([...result.deferred], [{ id: 'i-1', reason: 'OVER_QUOTA' }]);
});

test('权重非正抛 FAIR_QUEUE_POLICY_INVALID，容量为负同样抛', () => {
  const snapshot: QueueSnapshot = { items: [item('a-1', 't-a')], capacity: capacity() };
  assert.throws(
    () => scheduleFair(snapshot, policy({ 't-a': { weight: 0, quota: 5 } })),
    (error: unknown) => error instanceof FairQueueError && error.code === 'FAIR_QUEUE_POLICY_INVALID',
  );
  assert.throws(
    () => scheduleFair(snapshot, policy({ 't-a': { weight: 1, quota: 5 } }, { critical: -1, verification: 0 })),
    (error: unknown) => error instanceof FairQueueError && error.code === 'FAIR_QUEUE_POLICY_INVALID',
  );
  assert.throws(
    () => scheduleFair({ items: snapshot.items, capacity: capacity({ concurrencySlots: -1 }) }, policy({ 't-a': { weight: 1, quota: 5 } })),
    (error: unknown) => error instanceof FairQueueError && error.code === 'FAIR_QUEUE_POLICY_INVALID',
  );
});

test('策略里没有的租户按配额 0 处理，条目标 OVER_QUOTA', () => {
  const snapshot: QueueSnapshot = {
    items: [item('x-1', 't-unknown')],
    capacity: capacity(),
  };
  const result = scheduleFair(snapshot, policy({ 't-a': { weight: 1, quota: 10 } }));
  assert.deepEqual([...result.admitted], []);
  assert.deepEqual([...result.deferred], [{ id: 'x-1', reason: 'OVER_QUOTA' }]);
  assert.deepEqual([...result.perTenant], [
    { tenantId: 't-unknown', admitted: 0, queued: 1, share: 0 },
  ]);
});
