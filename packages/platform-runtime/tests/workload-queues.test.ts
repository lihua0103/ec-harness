import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WorkloadClassCapacity,
  WorkloadItem,
  WorkloadPolicy,
  WorkloadQueueError,
  scheduleWorkloads,
} from '../src/delivery/index.js';

const item = (id: string, tenantId: string, overrides: Partial<WorkloadItem> = {}): WorkloadItem => ({
  id,
  tenantId,
  workload: 'interactive',
  enqueuedAt: 0,
  serviceMs: 10,
  cost: 1,
  ...overrides,
});

const classCapacity = (overrides: Partial<WorkloadClassCapacity> = {}): WorkloadClassCapacity => ({
  concurrencySlots: 2,
  tokenBudget: 1000,
  maxInflightPerTenant: 2,
  ...overrides,
});

const policy = (overrides: Partial<WorkloadPolicy> = {}): WorkloadPolicy => ({
  classes: { interactive: classCapacity(), batch: classCapacity() },
  starvationMs: { interactive: 1000, batch: 1000 },
  horizonMs: 60_000,
  ...overrides,
});

test('交互与批处理各自排队：批处理满载不占用交互容量', () => {
  const items = [
    ...Array.from({ length: 4 }, (_, i) => item(`b-${i}`, 't-a', { workload: 'batch', serviceMs: 50 })),
    item('i-1', 't-a', { enqueuedAt: 1, serviceMs: 5 }),
  ];
  const result = scheduleWorkloads(items, policy({
    classes: {
      interactive: classCapacity({ concurrencySlots: 1 }),
      batch: classCapacity({ concurrencySlots: 1 }),
    },
    horizonMs: 10,
  }));
  const interactive = result.metrics.classes.find((entry) => entry.workload === 'interactive');
  assert.equal(interactive?.dispatched, 1);
  assert.deepEqual(result.dispatched.filter((entry) => entry.workload === 'batch').map((entry) => entry.id), ['b-0']);
  assert.equal(result.dispatched.find((entry) => entry.id === 'i-1')?.waitMs, 0);
  assert.deepEqual(result.pending.filter((entry) => entry.workload === 'batch').map((entry) => entry.id), ['b-1', 'b-2', 'b-3']);
});

test('同类别内按租户轮转，不让大租户一次占满并发槽', () => {
  const items = [
    item('a-1', 't-a', { serviceMs: 10 }),
    item('a-2', 't-a', { serviceMs: 10 }),
    item('a-3', 't-a', { serviceMs: 10 }),
    item('b-1', 't-b', { serviceMs: 10 }),
    item('b-2', 't-b', { serviceMs: 10 }),
  ];
  const result = scheduleWorkloads(items, policy({
    classes: { interactive: classCapacity({ concurrencySlots: 1, maxInflightPerTenant: 1 }), batch: classCapacity() },
    horizonMs: 100,
  }));
  assert.deepEqual(result.dispatched.map((entry) => entry.id), ['a-1', 'b-1', 'a-2', 'b-2', 'a-3']);
  assert.deepEqual(result.pending, []);
});

test('单租户在途上限让同租户后续条目等待前一条完成', () => {
  const items = [item('a-1', 't-a', { serviceMs: 10 }), item('a-2', 't-a', { serviceMs: 10 })];
  const result = scheduleWorkloads(items, policy({
    classes: {
      interactive: classCapacity({ concurrencySlots: 4, maxInflightPerTenant: 1 }),
      batch: classCapacity(),
    },
    horizonMs: 100,
  }));
  assert.deepEqual(result.dispatched.map((entry) => ({ id: entry.id, startAt: entry.startAt, waitMs: entry.waitMs })), [
    { id: 'a-1', startAt: 0, waitMs: 0 },
    { id: 'a-2', startAt: 10, waitMs: 10 },
  ]);
  const metrics = result.metrics.classes.find((entry) => entry.workload === 'interactive');
  assert.equal(metrics?.p95WaitMs, 10);
  assert.equal(metrics?.maxWaitMs, 10);
  // 两个 10ms 任务串行共占 20ms，总容量 4 槽 × 100ms → 0.05。
  assert.equal(metrics?.utilization, 0.05);
});

test('p95 等待按最近秩计算，饿死率按阈值与未派发计数', () => {
  const items = Array.from({ length: 10 }, (_, i) => item(`i-${i}`, 't-a', { enqueuedAt: 0, serviceMs: 1 }));
  const result = scheduleWorkloads(items, policy({
    classes: {
      interactive: classCapacity({ concurrencySlots: 1, maxInflightPerTenant: 1 }),
      batch: classCapacity(),
    },
    starvationMs: { interactive: 4, batch: 1000 },
    horizonMs: 100,
  }));
  const metrics = result.metrics.classes.find((entry) => entry.workload === 'interactive');
  // 10 条逐条串行，等待分别为 0,1,...,9；p95 取第 10 个 = 9。
  assert.equal(metrics?.p95WaitMs, 9);
  assert.equal(metrics?.maxWaitMs, 9);
  // 等待 > 4 的有 5 条（5..9），共 10 条 → 0.5。
  assert.equal(metrics?.starvationRate, 0.5);
});

test('token 预算耗尽后停止派发，未派发条目标 TOKEN_BUDGET', () => {
  const items = [item('i-1', 't-a', { cost: 6 }), item('i-2', 't-a', { cost: 6 })];
  const result = scheduleWorkloads(items, policy({
    classes: {
      interactive: classCapacity({ concurrencySlots: 2, tokenBudget: 10 }),
      batch: classCapacity(),
    },
    horizonMs: 100,
  }));
  assert.deepEqual(result.dispatched.map((entry) => entry.id), ['i-1']);
  assert.deepEqual(result.pending, [
    { id: 'i-2', tenantId: 't-a', workload: 'interactive', reason: 'TOKEN_BUDGET' },
  ]);
  const metrics = result.metrics.classes.find((entry) => entry.workload === 'interactive');
  assert.equal(metrics?.starvationRate, 0.5);
});

test('窗口结束即停止派发，未派发条目标注真实阻塞原因', () => {
  const items = [item('i-1', 't-a', { serviceMs: 100 }), item('i-2', 't-a', { serviceMs: 100 })];
  const result = scheduleWorkloads(items, policy({
    classes: {
      interactive: classCapacity({ concurrencySlots: 1, maxInflightPerTenant: 1 }),
      batch: classCapacity(),
    },
    horizonMs: 50,
  }));
  assert.deepEqual(result.dispatched.map((entry) => entry.id), ['i-1']);
  // 窗口结束时 i-1 仍占着该租户唯一在途名额，i-2 的阻塞原因是租户在途上限。
  assert.deepEqual(result.pending, [
    { id: 'i-2', tenantId: 't-a', workload: 'interactive', reason: 'TENANT_CAPACITY' },
  ]);
  const metrics = result.metrics.classes.find((entry) => entry.workload === 'interactive');
  // 唯一并发槽在窗口内被 i-1 占满 50ms → 占用 1。
  assert.equal(metrics?.utilization, 1);
});

test('分租户指标按租户汇总，无样本时为 null 不补零', () => {
  const items = [
    item('a-1', 't-a', { serviceMs: 5 }),
    item('b-1', 't-b', { serviceMs: 5, enqueuedAt: 20 }),
  ];
  const result = scheduleWorkloads(items, policy({
    classes: {
      interactive: classCapacity({ concurrencySlots: 1, maxInflightPerTenant: 1 }),
      batch: classCapacity(),
    },
    horizonMs: 30,
  }));
  assert.deepEqual(result.metrics.perTenant, [
    { tenantId: 't-a', dispatched: 1, pending: 0, p95WaitMs: 0, starvationRate: 0 },
    { tenantId: 't-b', dispatched: 1, pending: 0, p95WaitMs: 0, starvationRate: 0 },
  ]);
  const empty = scheduleWorkloads([], policy());
  assert.deepEqual(empty.metrics.classes.map((entry) => ({ workload: entry.workload, p95: entry.p95WaitMs, rate: entry.starvationRate })), [
    { workload: 'interactive', p95: null, rate: null },
    { workload: 'batch', p95: null, rate: null },
  ]);
  assert.deepEqual(empty.metrics.perTenant, []);
});

test('同样输入两次输出完全相同，且不改入参', () => {
  const items = [
    item('a-1', 't-a', { enqueuedAt: 0 }),
    item('b-1', 't-b', { workload: 'batch', enqueuedAt: 1 }),
    item('a-2', 't-a', { enqueuedAt: 2, serviceMs: 30 }),
    item('c-1', 't-c', { workload: 'batch', enqueuedAt: 3, serviceMs: 40 }),
  ];
  const schedulePolicy = policy({
    classes: {
      interactive: classCapacity({ concurrencySlots: 1, maxInflightPerTenant: 1 }),
      batch: classCapacity({ concurrencySlots: 1, tokenBudget: 2, maxInflightPerTenant: 1 }),
    },
    horizonMs: 100,
  });
  const frozen = JSON.stringify(items);
  const first = scheduleWorkloads(items, schedulePolicy);
  const second = scheduleWorkloads(items, schedulePolicy);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(items), frozen);
});

test('非法容量或条目抛 WORKLOAD_QUEUE_INPUT_INVALID', () => {
  const invalidCases: Array<() => unknown> = [
    () => scheduleWorkloads([item('i-1', 't-a')], policy({ horizonMs: -1 })),
    () => scheduleWorkloads([item('i-1', 't-a')], policy({
      classes: { interactive: classCapacity({ concurrencySlots: -1 }), batch: classCapacity() },
    })),
    () => scheduleWorkloads([item('i-1', 't-a')], policy({
      classes: { interactive: classCapacity(), batch: classCapacity({ maxInflightPerTenant: 1.5 }) },
    })),
    () => scheduleWorkloads([item('i-1', 't-a', { serviceMs: -5 })], policy()),
    () => scheduleWorkloads([item('i-1', 't-a', { workload: 'realtime' as never })], policy()),
  ];
  for (const run of invalidCases) {
    assert.throws(
      run,
      (error: unknown) => error instanceof WorkloadQueueError && error.code === 'WORKLOAD_QUEUE_INPUT_INVALID',
    );
  }
});
