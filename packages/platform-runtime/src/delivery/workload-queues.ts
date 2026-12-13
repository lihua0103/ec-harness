/** 按工作负载类别分队列（ENT-03）：交互与批处理各自独立容量池、独立排队，互不占位；
 *  同类别内按租户轮转派发，单租户在途数受上限约束；输出各类别与各租户的 p95 等待、
 *  饿死率与资源占用。纯函数、确定性、不改入参。 */

/** 工作负载类别：交互（人等在等）与批处理（吞吐优先）分开排队，容量互不挪用。 */
export type WorkloadClass = 'interactive' | 'batch';

/** 排队条目：serviceMs 为占用并发槽的时长，cost 为派发时扣减的 token 预算，enqueuedAt 为入队时刻。 */
export interface WorkloadItem {
  id: string;
  tenantId: string;
  workload: WorkloadClass;
  enqueuedAt: number;
  serviceMs: number;
  cost: number;
}

/** 单类别容量输入：并发槽、窗口内 token 预算、单租户同时在途上限。 */
export interface WorkloadClassCapacity {
  concurrencySlots: number;
  tokenBudget: number;
  maxInflightPerTenant: number;
}

/** 调度策略：两类的容量输入、各自的饿死判定阈值与模拟窗口。 */
export interface WorkloadPolicy {
  classes: Record<WorkloadClass, WorkloadClassCapacity>;
  /** 等待超过该毫秒数即计为饿死（含窗口结束时仍未派发的条目）。 */
  starvationMs: Record<WorkloadClass, number>;
  /** 模拟窗口：只在 [0, horizonMs] 内派发，窗口外不臆造容量。 */
  horizonMs: number;
}

/** 已派发条目：startAt 为实际开始时刻，waitMs 为从入队到开始的等待。 */
export interface DispatchedWorkloadItem {
  id: string;
  tenantId: string;
  workload: WorkloadClass;
  startAt: number;
  waitMs: number;
}

/** 未派发条目及原因：窗口结束、类别容量、租户在途上限、token 预算耗尽。 */
export type WorkloadPendingReason = 'HORIZON' | 'CLASS_CAPACITY' | 'TENANT_CAPACITY' | 'TOKEN_BUDGET';

export interface PendingWorkloadItem {
  id: string;
  tenantId: string;
  workload: WorkloadClass;
  reason: WorkloadPendingReason;
}

/** 类别指标：p95/max 等待、饿死率、资源占用（无样本时如实为 null，不补零）。 */
export interface WorkloadClassMetrics {
  workload: WorkloadClass;
  dispatched: number;
  pending: number;
  p95WaitMs: number | null;
  maxWaitMs: number | null;
  starvationRate: number | null;
  utilization: number | null;
}

/** 租户指标：跨类别汇总，p95 与饿死率同样无样本时为 null。 */
export interface WorkloadTenantMetrics {
  tenantId: string;
  dispatched: number;
  pending: number;
  p95WaitMs: number | null;
  starvationRate: number | null;
}

/** 调度结论：dispatched 按开始时刻与 id 排序；pending 按入队时刻与 id 排序。 */
export interface WorkloadScheduleResult {
  dispatched: DispatchedWorkloadItem[];
  pending: PendingWorkloadItem[];
  metrics: {
    classes: WorkloadClassMetrics[];
    perTenant: WorkloadTenantMetrics[];
  };
}

/** 工作量队列域错误：携带稳定错误码，message 为人读补充。 */
export class WorkloadQueueError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

const CLASS_ORDER: readonly WorkloadClass[] = ['interactive', 'batch'];

const fail = (detail: string): never => {
  throw new WorkloadQueueError('WORKLOAD_QUEUE_INPUT_INVALID', detail);
};

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isNonNegativeNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const isWorkloadClass = (value: unknown): value is WorkloadClass =>
  value === 'interactive' || value === 'batch';

/** 校验策略与条目：类别齐备、容量字段合法、条目字段非负有限；任一不合法抛 WORKLOAD_QUEUE_INPUT_INVALID。 */
const assertInputValid = (items: readonly WorkloadItem[], policy: WorkloadPolicy): void => {
  for (const workload of CLASS_ORDER) {
    const capacity = policy.classes?.[workload];
    if (capacity === undefined) fail(`缺少类别容量: ${workload}`);
    if (!isNonNegativeInteger(capacity.concurrencySlots)) {
      fail(`类别 ${workload} 并发槽非法: ${String(capacity.concurrencySlots)}`);
    }
    if (!isNonNegativeNumber(capacity.tokenBudget)) {
      fail(`类别 ${workload} token 预算非法: ${String(capacity.tokenBudget)}`);
    }
    if (!isNonNegativeInteger(capacity.maxInflightPerTenant)) {
      fail(`类别 ${workload} 单租户在途上限非法: ${String(capacity.maxInflightPerTenant)}`);
    }
    const starvationMs = policy.starvationMs?.[workload];
    if (!isNonNegativeNumber(starvationMs)) fail(`类别 ${workload} 饿死阈值非法: ${String(starvationMs)}`);
  }
  if (!isNonNegativeNumber(policy.horizonMs)) fail(`模拟窗口非法: ${String(policy.horizonMs)}`);
  for (const item of items) {
    if (!isWorkloadClass(item.workload)) fail(`条目 ${item.id} 工作负载类别非法: ${String(item.workload)}`);
    if (!isNonNegativeNumber(item.enqueuedAt)) fail(`条目 ${item.id} enqueuedAt 非法: ${String(item.enqueuedAt)}`);
    if (!isNonNegativeNumber(item.serviceMs)) fail(`条目 ${item.id} serviceMs 非法: ${String(item.serviceMs)}`);
    if (!isNonNegativeNumber(item.cost)) fail(`条目 ${item.id} cost 非法: ${String(item.cost)}`);
  }
};

/** FIFO 比较：先按入队时刻，再按 id，保证同样输入得同样顺序。 */
const compareItems = (a: WorkloadItem, b: WorkloadItem): number => {
  if (a.enqueuedAt !== b.enqueuedAt) return a.enqueuedAt - b.enqueuedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/** 最近秩分位：p95 取升序第 ceil(0.95n) 个；无样本返回 null（不补零）。 */
const percentile = (values: readonly number[], p: number): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1];
};

/** 单类别模拟的内部状态。 */
interface ClassState {
  queues: Map<string, WorkloadItem[]>;
  inflight: Map<string, number>;
  lastServed: Map<string, number>;
  running: Array<{ endAt: number; tenantId: string }>;
  tokens: number;
  servedSeq: number;
  busyMs: number;
  dispatched: DispatchedWorkloadItem[];
}

/** 选出下一个可派发租户：租户队头可容纳（token 够）且未达在途上限；
 *  按上次服务序号升序、再按 tenantId 升序，保证轮转与确定性。 */
const pickTenant = (state: ClassState, capacity: WorkloadClassCapacity): string | null => {
  let best: string | null = null;
  let bestSeq = Number.POSITIVE_INFINITY;
  for (const [tenantId, queue] of state.queues) {
    const head = queue[0];
    if (head === undefined) continue;
    if ((state.inflight.get(tenantId) ?? 0) >= capacity.maxInflightPerTenant) continue;
    if (state.tokens < head.cost) continue;
    const seq = state.lastServed.get(tenantId) ?? -1;
    if (seq < bestSeq || (seq === bestSeq && (best === null || tenantId < best))) {
      best = tenantId;
      bestSeq = seq;
    }
  }
  return best;
};

/** 单类别的离散事件模拟：只在窗口内派发，返回该类别已派发、未派发与占用。 */
function simulateClass(
  workload: WorkloadClass,
  items: readonly WorkloadItem[],
  capacity: WorkloadClassCapacity,
  policy: WorkloadPolicy,
): { dispatched: DispatchedWorkloadItem[]; pending: PendingWorkloadItem[]; utilization: number | null } {
  const horizon = policy.horizonMs;
  const undelivered = [...items].sort(compareItems);
  const state: ClassState = {
    queues: new Map(),
    inflight: new Map(),
    lastServed: new Map(),
    running: [],
    tokens: capacity.tokenBudget,
    servedSeq: 0,
    busyMs: 0,
    dispatched: [],
  };
  let nextIndex = 0;
  let time = 0;

  /** 把已到入队时刻的条目放进所属租户队列。 */
  const enqueueDue = (): void => {
    while (nextIndex < undelivered.length && undelivered[nextIndex].enqueuedAt <= time) {
      const item = undelivered[nextIndex];
      nextIndex += 1;
      const queue = state.queues.get(item.tenantId);
      if (queue === undefined) state.queues.set(item.tenantId, [item]);
      else queue.push(item);
    }
  };

  /** 结束所有在 time 时刻已完成的运行，释放并发槽与在途名额。 */
  const retire = (): void => {
    if (state.running.length === 0) return;
    const active: Array<{ endAt: number; tenantId: string }> = [];
    for (const run of state.running) {
      if (run.endAt > time) {
        active.push(run);
        continue;
      }
      state.inflight.set(run.tenantId, Math.max(0, (state.inflight.get(run.tenantId) ?? 1) - 1));
    }
    state.running = active;
  };

  for (;;) {
    enqueueDue();
    retire();
    for (;;) {
      if (state.running.length >= capacity.concurrencySlots) break;
      const tenantId = pickTenant(state, capacity);
      if (tenantId === null) break;
      const queue = state.queues.get(tenantId);
      const item = queue?.shift();
      if (queue === undefined || item === undefined) break;
      const startAt = time;
      const waitMs = startAt - item.enqueuedAt;
      state.tokens -= item.cost;
      state.inflight.set(tenantId, (state.inflight.get(tenantId) ?? 0) + 1);
      state.servedSeq += 1;
      state.lastServed.set(tenantId, state.servedSeq);
      state.running.push({ endAt: startAt + item.serviceMs, tenantId });
      state.busyMs += Math.min(item.serviceMs, Math.max(0, horizon - startAt));
      state.dispatched.push({ id: item.id, tenantId, workload, startAt, waitMs });
      retire();
    }
    const nextDue = nextIndex < undelivered.length ? undelivered[nextIndex].enqueuedAt : Number.POSITIVE_INFINITY;
    const nextEnd = state.running.length > 0
      ? state.running.reduce((min, run) => Math.min(min, run.endAt), Number.POSITIVE_INFINITY)
      : Number.POSITIVE_INFINITY;
    const nextTime = Math.min(nextDue, nextEnd);
    if (!Number.isFinite(nextTime) || nextTime > horizon || nextTime <= time) break;
    time = nextTime;
  }

  const pending: PendingWorkloadItem[] = [];
  const remaining = [...state.queues.values()].flatMap((queue) => queue);
  for (const item of [...remaining, ...undelivered.slice(nextIndex)].sort(compareItems)) {
    let reason: WorkloadPendingReason;
    if (item.enqueuedAt > horizon) reason = 'HORIZON';
    else if (state.tokens < item.cost) reason = 'TOKEN_BUDGET';
    else if ((state.inflight.get(item.tenantId) ?? 0) >= capacity.maxInflightPerTenant) reason = 'TENANT_CAPACITY';
    else reason = 'CLASS_CAPACITY';
    pending.push({ id: item.id, tenantId: item.tenantId, workload, reason });
  }

  state.dispatched.sort((a, b) => (a.startAt !== b.startAt ? a.startAt - b.startAt : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const utilization = horizon > 0 && capacity.concurrencySlots > 0
    ? Math.min(1, state.busyMs / (capacity.concurrencySlots * horizon))
    : null;
  return { dispatched: state.dispatched, pending, utilization };
}

/** 饿死率：等待超阈值或窗口结束仍未派发的条目数 / 全部条目数；无条目时为 null。 */
const starvationRate = (
  dispatched: readonly DispatchedWorkloadItem[],
  pending: readonly PendingWorkloadItem[],
  thresholdMs: number,
): number | null => {
  const total = dispatched.length + pending.length;
  if (total === 0) return null;
  const starved = dispatched.filter((item) => item.waitMs > thresholdMs).length + pending.length;
  return starved / total;
};

/** 工作负载分队列调度：交互与批处理各自独立模拟，互不占用对方容量；
 *  同类别内按租户轮转、单租户在途上限与 token 预算共同约束派发。
 *  同样输入必得同样输出；输入不合法抛 WorkloadQueueError（WORKLOAD_QUEUE_INPUT_INVALID）。 */
export function scheduleWorkloads(
  items: readonly WorkloadItem[],
  policy: WorkloadPolicy,
): WorkloadScheduleResult {
  assertInputValid(items, policy);
  const dispatched: DispatchedWorkloadItem[] = [];
  const pending: PendingWorkloadItem[] = [];
  const classes: WorkloadClassMetrics[] = [];
  for (const workload of CLASS_ORDER) {
    const classItems = items.filter((item) => item.workload === workload);
    const result = simulateClass(workload, classItems, policy.classes[workload], policy);
    dispatched.push(...result.dispatched);
    pending.push(...result.pending);
    const waits = result.dispatched.map((item) => item.waitMs);
    classes.push({
      workload,
      dispatched: result.dispatched.length,
      pending: result.pending.length,
      p95WaitMs: percentile(waits, 95),
      maxWaitMs: waits.length > 0 ? Math.max(...waits) : null,
      starvationRate: starvationRate(result.dispatched, result.pending, policy.starvationMs[workload]),
      utilization: result.utilization,
    });
  }

  const tenantIds = [...new Set(items.map((item) => item.tenantId))].sort();
  const perTenant: WorkloadTenantMetrics[] = tenantIds.map((tenantId) => {
    const tenantDispatched = dispatched.filter((item) => item.tenantId === tenantId);
    const tenantPending = pending.filter((item) => item.tenantId === tenantId);
    const total = tenantDispatched.length + tenantPending.length;
    // 每条按自身类别的饿死阈值判定，未派发条目一律计入饿死（没有得到服务）。
    const starved = tenantDispatched.filter((item) => item.waitMs > policy.starvationMs[item.workload]).length
      + tenantPending.length;
    return {
      tenantId,
      dispatched: tenantDispatched.length,
      pending: tenantPending.length,
      p95WaitMs: percentile(tenantDispatched.map((item) => item.waitMs), 95),
      starvationRate: total === 0 ? null : starved / total,
    };
  });

  return { dispatched, pending, metrics: { classes, perTenant } };
}
