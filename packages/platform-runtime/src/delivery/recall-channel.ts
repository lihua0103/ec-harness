/** 撤回专用通道（WP-20 出口）：头部租户突发与网关降额时仍保留撤回通道。
 *  撤回占 1 个独立预留并发位（RECALL_CHANNEL_RESERVE），与 critical / verification 的预留分开、
 *  不与其他租户共享；入队不受普通队列容量、租户配额与降额限制，派发先于任何普通任务。
 *  纯内存、确定性：不读时钟、不改入参。 */
import type { QueueItem } from './fair-queue.js';

/** 撤回预留槽：独立 1 个并发位，只给撤回，不与其他租户共享。 */
export const RECALL_CHANNEL_RESERVE = 1;

/** 撤回请求：id、发起租户与入队时刻；cost 缺省 1，deadline 可选。 */
export interface RecallRequest {
  id: string;
  tenantId: string;
  enqueuedAt: number;
  cost?: number;
  deadline?: number;
}

/** 撤回通道：撤回请求入队、优先出队，并可转成公平队列条目交给 scheduleFair 的预留阶段。 */
export interface RecallChannel {
  /** 预留并发位数（= RECALL_CHANNEL_RESERVE）。 */
  readonly reserve: number;
  /** 入队撤回请求：队列已满或网关降额也照收，恒返回 true（撤回不参与普通容量判定）。 */
  enqueueRecall(request: RecallRequest): boolean;
  /** 撤回优先出队：按入队顺序先进先出，确定性；无待办返回 undefined。 */
  dequeueRecall(): RecallRequest | undefined;
  /** 待处理撤回数。 */
  pending(): number;
  /** 转成公平队列条目（class 固定 recall），派发顺序由 scheduleFair 的预留阶段保证。 */
  toQueueItems(): QueueItem[];
}

/** 创建撤回通道：只存撤回请求，不设普通队列容量上限——容量与配额判定留给调用方；
 *  降额时撤回仍走预留位，不会被普通任务挤掉。 */
export function createRecallChannel(): RecallChannel {
  const pending: RecallRequest[] = [];
  const toQueueItem = (request: RecallRequest): QueueItem => ({
    id: request.id,
    tenantId: request.tenantId,
    class: 'recall',
    cost: request.cost ?? 1,
    ...(request.deadline === undefined ? {} : { deadline: request.deadline }),
    enqueuedAt: request.enqueuedAt,
  });
  return {
    reserve: RECALL_CHANNEL_RESERVE,
    enqueueRecall(request) {
      // 撤回请求不受队列满/降额影响：始终收下，由独立预留位保证最终派发。
      pending.push({ ...request });
      return true;
    },
    dequeueRecall() {
      return pending.shift();
    },
    pending: () => pending.length,
    toQueueItems: () => pending.map(toQueueItem),
  };
}
