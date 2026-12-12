/** 租户公平调度与背压（ENT-03）：撤回先占其独立预留槽，critical 与必需复核再占各自预留槽，
 *  其余按租户批准权重与资源成本加权公平分发；同租户按截止时间与队列驻留时长排序，避免小任务饥饿；
 *  超出租户配额标 OVER_QUOTA，容量不足给背压。纯函数、确定性，不改入参。 */
import { RECALL_CHANNEL_RESERVE } from './recall-channel.js';

/** 工作负载类别：紧急撤回、紧急控制、交互、验证复核、批量摄取、学习，可分别排队。 */
export type QueueItemClass = 'recall' | 'critical' | 'interactive' | 'verification' | 'ingest' | 'learning';

/** 队列条目：cost 为该条目消耗的 token 预算量；deadline 缺省表示无截止时间。 */
export interface QueueItem {
  id: string;
  tenantId: string;
  class: QueueItemClass;
  cost: number;
  deadline?: number;
  enqueuedAt: number;
}

/** 容量池：并发槽、token 预算、工具槽、存储槽；消耗规则见 scheduleFair 契约。 */
export interface QueueCapacity {
  concurrencySlots: number;
  tokenBudget: number;
  toolSlots: number;
  storageSlots: number;
}

/** 队列快照：待派发条目与当前容量池。 */
export interface QueueSnapshot {
  items: readonly QueueItem[];
  capacity: QueueCapacity;
}

/** 租户配额：weight 为批准权重（正数），quota 为本轮最多派发条目数（非负整数）。 */
export interface TenantFairQuota {
  weight: number;
  quota: number;
}

/** 公平策略：各租户权重与配额，加 critical 与必需复核各自的预留槽；
 *  reserveRecallSlot 缺省开：撤回待办先占独立预留位，头部租户突发与降额时仍能通过。 */
export interface FairPolicy {
  tenants: ReadonlyMap<string, TenantFairQuota>;
  reserved: { critical: number; verification: number };
  reserveRecallSlot?: boolean;
}

/** 派发延迟原因：OVER_QUOTA 超出租户配额；NO_CAPACITY 该条目超出剩余容量；BACKPRESSURE 容量耗尽仍未排上。 */
export type DeferralReason = 'OVER_QUOTA' | 'NO_CAPACITY' | 'BACKPRESSURE';

/** 调度结论：admitted 顺序即派发顺序；backpressure 为真表示出现过容量背压；
 *  perTenant 按 tenantId 升序列出各租户的派发数、未派发条目数（queued，即本租户全部延迟条目）
 *  与已派发成本占比（share）。 */
export interface ScheduleResult {
  admitted: string[];
  deferred: Array<{ id: string; reason: DeferralReason }>;
  backpressure: boolean;
  perTenant: Array<{ tenantId: string; admitted: number; queued: number; share: number }>;
}

/** 公平调度域错误：携带稳定错误码，message 为人读补充。 */
export class FairQueueError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

const fail = (detail: string): never => {
  throw new FairQueueError('FAIR_QUEUE_POLICY_INVALID', detail);
};

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isNonNegativeNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** 校验策略与快照：租户权重必须为正有限数、配额与预留槽为非负整数、容量四项为非负数、
 *  条目 cost 与 enqueuedAt 为非负有限数；任一不合法抛 FAIR_QUEUE_POLICY_INVALID。 */
const assertPolicyValid = (snapshot: QueueSnapshot, policy: FairPolicy): void => {
  for (const [tenantId, quota] of policy.tenants) {
    if (typeof quota.weight !== 'number' || !Number.isFinite(quota.weight) || quota.weight <= 0) {
      fail(`租户 ${tenantId} 权重必须为正数: ${String(quota.weight)}`);
    }
    if (!isNonNegativeInteger(quota.quota)) fail(`租户 ${tenantId} 配额非法: ${String(quota.quota)}`);
  }
  if (!isNonNegativeInteger(policy.reserved.critical)) fail(`critical 预留非法: ${String(policy.reserved.critical)}`);
  if (!isNonNegativeInteger(policy.reserved.verification)) fail(`verification 预留非法: ${String(policy.reserved.verification)}`);
  if (policy.reserveRecallSlot !== undefined && typeof policy.reserveRecallSlot !== 'boolean') {
    fail(`reserveRecallSlot 非法: ${String(policy.reserveRecallSlot)}`);
  }
  const capacity = snapshot.capacity;
  const capacityFields: Array<[string, number]> = [
    ['concurrencySlots', capacity.concurrencySlots],
    ['tokenBudget', capacity.tokenBudget],
    ['toolSlots', capacity.toolSlots],
    ['storageSlots', capacity.storageSlots],
  ];
  for (const [field, value] of capacityFields) {
    if (!isNonNegativeNumber(value)) fail(`容量 ${field} 非法: ${String(value)}`);
  }
  for (const item of snapshot.items) {
    if (!isNonNegativeNumber(item.cost)) fail(`条目 ${item.id} cost 非法: ${String(item.cost)}`);
    if (typeof item.enqueuedAt !== 'number' || !Number.isFinite(item.enqueuedAt)) {
      fail(`条目 ${item.id} enqueuedAt 非法: ${String(item.enqueuedAt)}`);
    }
  }
};

/** 同租户内排序：先按截止时间（缺省视为无穷大排最后），再按入队时刻，最后按 id，保证确定性。 */
const compareItems = (a: QueueItem, b: QueueItem): number => {
  const deadlineA = a.deadline ?? Number.POSITIVE_INFINITY;
  const deadlineB = b.deadline ?? Number.POSITIVE_INFINITY;
  if (deadlineA !== deadlineB) return deadlineA - deadlineB;
  if (a.enqueuedAt !== b.enqueuedAt) return a.enqueuedAt - b.enqueuedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/** 按租户分组并逐租户排序：返回 Map（键为 tenantId，值为 compareItems 升序队列）；不改入参。 */
const groupByTenant = (items: readonly QueueItem[]): Map<string, QueueItem[]> => {
  const queues = new Map<string, QueueItem[]>();
  for (const item of items) {
    const queue = queues.get(item.tenantId);
    if (queue === undefined) queues.set(item.tenantId, [item]);
    else queue.push(item);
  }
  for (const queue of queues.values()) queue.sort(compareItems);
  return queues;
};

/** 调度过程内部状态：剩余容量、各租户已耗成本与已派发数、派发与延迟结果。 */
interface ScheduleState {
  remainingCapacity: QueueCapacity;
  spentCost: Map<string, number>;
  admittedCount: Map<string, number>;
  admitted: string[];
  deferred: Array<{ id: string; reason: DeferralReason }>;
}

/** 派发单条目：并发槽占 1、扣 cost 个 token；verification 与 learning 各占 1 工具槽，ingest 占 1 存储槽。
 *  剩余容量足够则扣减并计入结果，返回 true；任一容量不足则不动状态，返回 false。 */
const admitItem = (item: QueueItem, state: ScheduleState): boolean => {
  const toolSlots = item.class === 'verification' || item.class === 'learning' ? 1 : 0;
  const storageSlots = item.class === 'ingest' ? 1 : 0;
  if (state.remainingCapacity.concurrencySlots < 1) return false;
  if (state.remainingCapacity.tokenBudget < item.cost) return false;
  if (state.remainingCapacity.toolSlots < toolSlots) return false;
  if (state.remainingCapacity.storageSlots < storageSlots) return false;
  state.remainingCapacity.concurrencySlots -= 1;
  state.remainingCapacity.tokenBudget -= item.cost;
  state.remainingCapacity.toolSlots -= toolSlots;
  state.remainingCapacity.storageSlots -= storageSlots;
  state.admitted.push(item.id);
  state.spentCost.set(item.tenantId, (state.spentCost.get(item.tenantId) ?? 0) + item.cost);
  state.admittedCount.set(item.tenantId, (state.admittedCount.get(item.tenantId) ?? 0) + 1);
  return true;
};

/** 预留阶段：取全体同类条目（按 compareItems 排序）中最前的至多 `slots` 条尝试派发，
 *  预留槽内不受租户配额限制（保留安全/撤回等关键调用能力）；派上的从所属租户队列移除，
 *  派不上的留在队列里参与后续公平分发。 */
const admitReserved = (
  queues: Map<string, QueueItem[]>,
  itemClass: QueueItemClass,
  slots: number,
  state: ScheduleState,
): void => {
  const candidates = [...queues.values()]
    .flatMap((queue) => queue.filter((item) => item.class === itemClass))
    .sort(compareItems);
  let used = 0;
  for (const item of candidates) {
    if (used >= slots) break;
    if (!admitItem(item, state)) continue;
    const queue = queues.get(item.tenantId);
    const index = queue?.findIndex((candidate) => candidate.id === item.id) ?? -1;
    if (queue !== undefined && index >= 0) queue.splice(index, 1);
    used += 1;
  }
};

/** 加权公平选择下一租户：在仍有条目的租户中取 weight/(已耗成本+队头成本) 最大者，
 *  无成本条目视为无穷大优先；并列时先比权重大者，再比 tenantId 字典序，保证确定性。 */
const pickNextTenant = (queues: Map<string, QueueItem[]>, policy: FairPolicy, state: ScheduleState): string | null => {
  let best: string | null = null;
  let bestKey = -1;
  let bestWeight = -1;
  for (const [tenantId, queue] of queues) {
    const head = queue[0];
    if (head === undefined) continue;
    const quota = policy.tenants.get(tenantId);
    const weight = quota === undefined ? 0 : quota.weight;
    const denominator = (state.spentCost.get(tenantId) ?? 0) + head.cost;
    const key = denominator <= 0 ? Number.POSITIVE_INFINITY : weight / denominator;
    if (key > bestKey || (key === bestKey && (weight > bestWeight || (weight === bestWeight && (best === null || tenantId < best))))) {
      best = tenantId;
      bestKey = key;
      bestWeight = weight;
    }
  }
  return best;
};

/** 公平分发主循环：逐次选出下一租户——超配额则该租户剩余条目全部标 OVER_QUOTA；
 *  队头容量不足且并发槽已耗尽则全部租户剩余条目标 OVER_QUOTA/BACKPRESSURE 并收尾；
 *  队头容量不足但容量未尽则该条目标 NO_CAPACITY 换下一候选，保证小任务不被大任务堵死。 */
const runFairDistribution = (
  queues: Map<string, QueueItem[]>,
  policy: FairPolicy,
  state: ScheduleState,
): void => {
  for (;;) {
    const tenantId = pickNextTenant(queues, policy, state);
    if (tenantId === null) return;
    const queue = queues.get(tenantId);
    const head = queue?.[0];
    if (queue === undefined || head === undefined) return;
    const quota = policy.tenants.get(tenantId);
    const quotaLimit = quota === undefined ? 0 : quota.quota;
    if ((state.admittedCount.get(tenantId) ?? 0) >= quotaLimit) {
      for (const item of queue.splice(0)) state.deferred.push({ id: item.id, reason: 'OVER_QUOTA' });
      continue;
    }
    if (admitItem(head, state)) {
      queue.shift();
      continue;
    }
    if (state.remainingCapacity.concurrencySlots <= 0) {
      for (const [remainingTenantId, remainingQueue] of queues) {
        const remainingQuota = policy.tenants.get(remainingTenantId);
        const remainingLimit = remainingQuota === undefined ? 0 : remainingQuota.quota;
        const overQuota = (state.admittedCount.get(remainingTenantId) ?? 0) >= remainingLimit;
        for (const item of remainingQueue.splice(0)) {
          state.deferred.push({ id: item.id, reason: overQuota ? 'OVER_QUOTA' : 'BACKPRESSURE' });
        }
      }
      return;
    }
    queue.shift();
    state.deferred.push({ id: head.id, reason: 'NO_CAPACITY' });
  }
};

/** 公平调度：输入队列快照与策略，输出 ScheduleResult；同样输入必得同样输出。
 *  顺序：recall 待办先占其独立预留（reserveRecallSlot 缺省开；无撤回待办不占位）
 *  → critical 占其预留 → verification 占其预留 → 其余条目按租户权重与资源成本加权公平分发。
 *  容量消耗：每条占 1 并发槽、扣 cost 个 token；verification/learning 各占 1 工具槽；ingest 占 1 存储槽。
 *  策略里没有的租户按权重 0、配额 0 处理（条目标 OVER_QUOTA）；
 *  输入不合法（权重非正、容量为负等）抛 FairQueueError 码 FAIR_QUEUE_POLICY_INVALID。 */
export function scheduleFair(snapshot: QueueSnapshot, policy: FairPolicy): ScheduleResult {
  assertPolicyValid(snapshot, policy);
  const queues = groupByTenant(snapshot.items);
  const state: ScheduleState = {
    remainingCapacity: { ...snapshot.capacity },
    spentCost: new Map(),
    admittedCount: new Map(),
    admitted: [],
    deferred: [],
  };
  // 撤回优先：有撤回待办且预留开启时先占独立预留位；无撤回待办不占位，普通调度不受影响。
  const recallPending = snapshot.items.some((item) => item.class === 'recall');
  if (policy.reserveRecallSlot !== false && recallPending) {
    admitReserved(queues, 'recall', RECALL_CHANNEL_RESERVE, state);
  }
  admitReserved(queues, 'critical', policy.reserved.critical, state);
  admitReserved(queues, 'verification', policy.reserved.verification, state);
  runFairDistribution(queues, policy, state);
  const totalAdmittedCost = [...state.spentCost.values()].reduce((sum, cost) => sum + cost, 0);
  const tenantIds = [...queues.keys()].sort();
  const tenantOfItem = new Map(snapshot.items.map((entry) => [entry.id, entry.tenantId]));
  const perTenant = tenantIds.map((tenantId) => {
    const admitted = state.admittedCount.get(tenantId) ?? 0;
    const cost = state.spentCost.get(tenantId) ?? 0;
    return {
      tenantId,
      admitted,
      queued: state.deferred.filter((entry) => tenantOfItem.get(entry.id) === tenantId).length,
      share: totalAdmittedCost > 0 ? cost / totalAdmittedCost : 0,
    };
  });
  return {
    admitted: state.admitted,
    deferred: state.deferred,
    backpressure: state.deferred.some((entry) => entry.reason === 'BACKPRESSURE'),
    perTenant,
  };
}
