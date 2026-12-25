/** 死信记录与受控人工重放、outbox 幂等去重与续派（EL-06）。
 *
 *  死信纪律：记录只落 PENDING_REPLAY/REPLAYED/DISMISSED 三态，绝不自动无限重试、绝不自动重放；
 *  只有带非空人工批准人（approvedBy）的显式 replayDeadLetter 调用才能把 PENDING_REPLAY 转成
 *  REPLAYED，未批准一律抛 DEAD_LETTER_APPROVAL_REQUIRED。
 *
 *  outbox 去重：派发前按 eventId 幂等键查询是否已派/已记账；重复只记录 OUTBOX_DUPLICATE_SUPPRESSED
 *  并返回 suppressed=true，不重复生成 run 或通知；续派只补未 DELIVERED 且未进死信的事件。
 *  同步派发：必须先同步占用同键防重入，回调成功后才记账；同步回调抛错时释放占用且不记账、保留重试；
 *  回调返回 thenable 时立即记 ASYNC_UNKNOWN 阻止重投、脱敏留痕异步拒绝；副作用后落账冲突保留占位不释放；
 *  无原子占位端口的外部持久存储拒绝执行回调（仅记账无回调合同保留）。
 *
 *  PG 对应表 scheduler_dead_letters / scheduler_outbox_dedup 见 pg/migrations/el-06-scheduler.sql；
 *  本模块提供内存实现与纯判定，不接生产存储，不新增自动整理或自动学习触发。
 */
import { PlatformError } from '../registry.js';

/** 死信状态（封闭枚举）。 */
export const DEAD_LETTER_STATUSES = ['PENDING_REPLAY', 'REPLAYED', 'DISMISSED'] as const;
export type DeadLetterStatus = (typeof DEAD_LETTER_STATUSES)[number];

/** 一条死信记录：首次/末次失败时间与原因码随重放批准留痕。 */
export interface DeadLetterRecord {
  readonly jobId: string;
  readonly attempts: number;
  readonly reasonCode: string;
  readonly firstFailedAt: string;
  readonly lastFailedAt: string;
  readonly status: DeadLetterStatus;
  readonly approvedBy: string | null;
  readonly replayedAt: string | null;
}

export interface DeadLetterInput {
  readonly jobId: string;
  readonly attempts: number;
  readonly reasonCode: string;
  /** 本次失败时刻（ISO）；缺省取注入时钟当前时刻。 */
  readonly failedAt?: string;
}

export interface ReplayDeadLetterInput {
  readonly jobId: string;
  readonly approvedBy?: string;
  /** 人工批准时刻（ISO）；缺省取注入时钟当前时刻。 */
  readonly at?: string;
}

export interface DeadLetterLedgerOptions {
  /** 可注入时钟（毫秒）；缺省 Date.now。 */
  now?: () => number;
}

const requireText = (value: unknown, code: string, field: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PlatformError(code, field);
  }
  return value.trim();
};

const isoOf = (value: string | undefined, fallback: string, code: string): string => {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new PlatformError(code, `time=${String(value)}`);
  }
  return value;
};

/** 死信内存账本：每个 jobId 一条死信记录；重放必须人工批准。 */
export class DeadLetterLedger {
  private readonly now: () => number;
  private readonly records = new Map<string, DeadLetterRecord>();

  constructor(options: DeadLetterLedgerOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  /** 记录（或更新）一条死信：首次失败时间保留，末次失败时间/次数/原因码取最新；
   *  新的死信记录重新置 PENDING_REPLAY 并清空旧批准信息，仍需重新人工批准才可重放。 */
  recordDeadLetter(input: DeadLetterInput): DeadLetterRecord {
    const jobId = requireText(input.jobId, 'DEAD_LETTER_INPUT_INVALID', 'jobId');
    const reasonCode = requireText(input.reasonCode, 'DEAD_LETTER_INPUT_INVALID', 'reasonCode');
    if (!Number.isSafeInteger(input.attempts) || input.attempts < 1) {
      throw new PlatformError('DEAD_LETTER_INPUT_INVALID', `attempts=${String(input.attempts)}`);
    }
    const nowIso = new Date(this.now()).toISOString();
    const lastFailedAt = isoOf(input.failedAt, nowIso, 'DEAD_LETTER_INPUT_INVALID');
    const existing = this.records.get(jobId);
    const record: DeadLetterRecord = {
      jobId,
      attempts: input.attempts,
      reasonCode,
      firstFailedAt: existing?.firstFailedAt ?? lastFailedAt,
      lastFailedAt,
      status: 'PENDING_REPLAY',
      approvedBy: null,
      replayedAt: null,
    };
    this.records.set(jobId, Object.freeze(record));
    return { ...record };
  }

  /** 列死信（只读拷贝，按首次失败时间、jobId 排序）；可按状态或 jobId 过滤。 */
  listDeadLetters(filter: { status?: DeadLetterStatus; jobId?: string } = {}): DeadLetterRecord[] {
    return [...this.records.values()]
      .filter((record) => (filter.status === undefined || record.status === filter.status)
        && (filter.jobId === undefined || record.jobId === filter.jobId))
      .sort((left, right) => Date.parse(left.firstFailedAt) - Date.parse(right.firstFailedAt)
        || (left.jobId < right.jobId ? -1 : left.jobId > right.jobId ? 1 : 0))
      .map((record) => ({ ...record }));
  }

  /** 读取单条死信；不存在返 undefined。 */
  getDeadLetter(jobId: string): DeadLetterRecord | undefined {
    const record = this.records.get(jobId);
    return record === undefined ? undefined : { ...record };
  }

  /** 受控人工重放：approvedBy 非空才允许；只允许 PENDING_REPLAY → REPLAYED。 */
  replayDeadLetter(jobId: string, input: { approvedBy?: string; at?: string } = {}): DeadLetterRecord {
    const id = requireText(jobId, 'DEAD_LETTER_INPUT_INVALID', 'jobId');
    const approvedBy = typeof input.approvedBy === 'string' && input.approvedBy.trim() !== ''
      ? input.approvedBy.trim()
      : undefined;
    if (approvedBy === undefined) {
      throw new PlatformError('DEAD_LETTER_APPROVAL_REQUIRED', id);
    }
    const existing = this.records.get(id);
    if (existing === undefined) throw new PlatformError('DEAD_LETTER_NOT_FOUND', id);
    if (existing.status !== 'PENDING_REPLAY') {
      throw new PlatformError('DEAD_LETTER_STATE_INVALID', `${id}:${existing.status}`);
    }
    const nowIso = new Date(this.now()).toISOString();
    const replayedAt = isoOf(input.at, nowIso, 'DEAD_LETTER_INPUT_INVALID');
    const record: DeadLetterRecord = {
      ...existing,
      status: 'REPLAYED',
      approvedBy,
      replayedAt,
    };
    this.records.set(id, Object.freeze(record));
    return { ...record };
  }
}

/** 函数式入口：在指定账本记录死信。 */
export function recordDeadLetter(ledger: DeadLetterLedger, input: DeadLetterInput): DeadLetterRecord {
  return ledger.recordDeadLetter(input);
}

/** 函数式入口：列死信。 */
export function listDeadLetters(
  ledger: DeadLetterLedger,
  filter: { status?: DeadLetterStatus; jobId?: string } = {},
): DeadLetterRecord[] {
  return ledger.listDeadLetters(filter);
}

/** 函数式入口：受控人工重放死信（无批准抛 DEAD_LETTER_APPROVAL_REQUIRED）。 */
export function replayDeadLetter(ledger: DeadLetterLedger, input: ReplayDeadLetterInput): DeadLetterRecord {
  return ledger.replayDeadLetter(input.jobId, {
    ...(input.approvedBy === undefined ? {} : { approvedBy: input.approvedBy }),
    ...(input.at === undefined ? {} : { at: input.at }),
  });
}

// ── outbox 幂等去重与续派 ──────────────────────────────────────────────────

/** outbox 事件状态：续派只补未 DELIVERED 且非 DEAD_LETTER 的事件。 */
export type OutboxEventState = 'PENDING' | 'DELIVERED' | 'DEAD_LETTER';

/** outbox 事件（派发输入/存储形态）：eventId 即幂等键。 */
export interface OutboxEvent {
  readonly eventId: string;
  readonly eventType?: string;
  readonly aggregateId?: string;
  readonly state?: OutboxEventState;
  readonly payload?: unknown;
  readonly createdAt?: string;
  readonly deliveredAt?: string;
}

/** 去重账的派发状态：ACCOUNTED=仅记账未派；DISPATCHED=同步派发成功；
 *  ASYNC_UNKNOWN=回调已调用但返回异步结果未明（不可重投、不得假成功或补标）。 */
export type OutboxDedupDispatchState = 'ACCOUNTED' | 'DISPATCHED' | 'ASYNC_UNKNOWN';

/** outbox 去重账一行：eventId 唯一，记录已派/已记账与抑制计数。 */
export interface OutboxDedupEntry {
  readonly eventId: string;
  readonly eventType: string;
  readonly aggregateId?: string;
  readonly recordedAt: string;
  readonly suppressionCount: number;
  readonly lastSuppressedAt: string | null;
  /** 派发状态；旧记录/无此字段的外部存储按 ACCOUNTED（未派纯记账）处理，不得据此补标 DELIVERED。 */
  readonly dispatchState?: OutboxDedupDispatchState;
}

/** 重复抑制记录：只为 OUTBOX_DUPLICATE_SUPPRESSED 留痕，不触发 run 或通知。 */
export interface OutboxSuppressionRecord {
  readonly eventId: string;
  readonly code: 'OUTBOX_DUPLICATE_SUPPRESSED';
  readonly recordedAt: string;
}

/** 异步派发拒绝的白名单错误分类（封闭枚举，不含错误原文/消息）。 */
export const OUTBOX_ASYNC_REJECTION_CLASSES = [
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'EvalError',
  'URIError',
  'AggregateError',
  'AbortError',
  'TimeoutError',
  'PlatformError',
  'UNKNOWN',
] as const;
export type OutboxAsyncRejectionClass = (typeof OUTBOX_ASYNC_REJECTION_CLASSES)[number];

/** 异步派发拒绝的脱敏审计记录：只含 eventId、时间与白名单错误分类，绝不存拒绝原文。 */
export interface OutboxAsyncRejectionRecord {
  readonly eventId: string;
  readonly code: 'OUTBOX_DISPATCH_ASYNC_REJECTED';
  readonly recordedAt: string;
  readonly errorClass: OutboxAsyncRejectionClass;
}

/** outbox 存储端口：去重账 + 续派查询 + 投递确认；生产实现可映射到 scheduler_outbox_dedup
 *  与 delivery_outbox 两张表，测试用 InMemoryOutboxDedupStore。 */
export interface OutboxDedupStore {
  /** 按 eventId 查去重账（是否已派/已记账）；不存在返 undefined。 */
  outboxDedupFind(eventId: string): OutboxDedupEntry | undefined;
  /** 以 eventId 唯一键抢占插入去重账；已存在返回 false（并发第二次派发被抑制）。 */
  outboxDedupInsert(entry: OutboxDedupEntry): boolean;
  /** 可选同步原子占位端口：同步占用 eventId 执行权（已记账或已占用返 false），防同键重入；
   *  与 outboxDedupReleaseHold 成对实现。无此能力的外部持久存储不能直接执行 dispatch 回调
   *  （suppressDuplicateDispatch 显式拒绝），仅记账无回调合同仍可沿用 find/insert。 */
  outboxDedupTryHold?(eventId: string): boolean;
  /** 释放未提交的同步占位（同步回调异常时释放；副作用已发生后的落账冲突保留占位不释放）。 */
  outboxDedupReleaseHold?(eventId: string): void;
  /** 记录一次重复抑制（OUTBOX_DUPLICATE_SUPPRESSED）；实现可同时累加抑制计数。 */
  outboxSuppressionRecord?(record: OutboxSuppressionRecord): void;
  /** 可选：记录一次异步派发拒绝的脱敏审计（eventId、时间、白名单 errorClass，无原文）。
   *  旧存储未实现或写入失败时不静默：同步错误详情标 AUDIT_UNAVAILABLE，并以
   *  OUTBOX_ASYNC_REJECTION_AUDIT_DEGRADED 可见脱敏告警降级。 */
  outboxAsyncRejectionRecord?(record: OutboxAsyncRejectionRecord): void;
  /** 按 eventId 查 outbox 事件行；不存在返 undefined。 */
  outboxEventFind?(eventId: string): OutboxEvent | undefined;
  /** 列出全部 outbox 事件行，供续派筛选未 DELIVERED 事件。 */
  outboxEventList?(): readonly OutboxEvent[];
  /** 标记事件已 DELIVERED（迟到/重复确认幂等）。 */
  outboxMarkDelivered?(eventId: string, at: string): void;
  /** 可注入时钟（ISO）；缺省系统时间。 */
  now?(): string;
}

/** 一次派发判定结果：suppressed=true 表示重复被抑制。 */
export interface DuplicateDispatchResult<T = unknown> {
  readonly eventId: string;
  readonly suppressed: boolean;
  readonly dispatched: boolean;
  readonly code?: 'OUTBOX_DUPLICATE_SUPPRESSED';
  readonly result?: T;
}

const suppressionOutcome = (
  outboxStore: OutboxDedupStore,
  eventId: string,
  at: string,
): DuplicateDispatchResult<never> => {
  const suppression: OutboxSuppressionRecord = { eventId, code: 'OUTBOX_DUPLICATE_SUPPRESSED', recordedAt: at };
  outboxStore.outboxSuppressionRecord?.(suppression);
  return { eventId, suppressed: true, dispatched: false, code: 'OUTBOX_DUPLICATE_SUPPRESSED' };
};

const isThenable = (value: unknown): boolean =>
  value !== null
  && (typeof value === 'object' || typeof value === 'function')
  && typeof (value as { then?: unknown }).then === 'function';

const isAsyncFunction = (value: unknown): boolean =>
  typeof value === 'function'
  && (Object.prototype.toString.call(value) === '[object AsyncFunction]'
    || (value as { constructor?: { name?: string } }).constructor?.name === 'AsyncFunction');

/** 拒绝原因归入白名单分类：只读 name，不读 message/原文；不在白名单一律 UNKNOWN。 */
export const classifyOutboxAsyncRejection = (reason: unknown): OutboxAsyncRejectionClass => {
  const name = reason !== null && (typeof reason === 'object' || typeof reason === 'function')
    ? (reason as { name?: unknown }).name
    : undefined;
  return typeof name === 'string' && (OUTBOX_ASYNC_REJECTION_CLASSES as readonly string[]).includes(name)
    ? (name as OutboxAsyncRejectionClass)
    : 'UNKNOWN';
};

/** 异步拒绝脱敏留痕：优先写可选审计端口；端口缺失/写入失败/时钟异常时走可见脱敏降级，
 *  绝不存拒绝原文，也绝不因留痕失败再抛出未处理拒绝。 */
const recordAsyncRejection = (outboxStore: OutboxDedupStore, eventId: string, reason: unknown): void => {
  let errorClass: OutboxAsyncRejectionClass = 'UNKNOWN';
  try {
    errorClass = classifyOutboxAsyncRejection(reason);
    const record: OutboxAsyncRejectionRecord = {
      eventId,
      code: 'OUTBOX_DISPATCH_ASYNC_REJECTED',
      recordedAt: outboxStore.now?.() ?? new Date().toISOString(),
      errorClass,
    };
    const write = outboxStore.outboxAsyncRejectionRecord;
    if (typeof write === 'function') {
      write.call(outboxStore, record);
      return;
    }
  } catch {
    // 端口写入或时钟失败：落入下方可见脱敏降级，不吞掉拒绝事实。
  }
  try {
    process.emitWarning(
      `outbox async rejection audit degraded persisted=false eventId=${eventId} errorClass=${errorClass}`,
      { code: 'OUTBOX_ASYNC_REJECTION_AUDIT_DEGRADED' },
    );
  } catch {
    // 降级告警通道自身异常不再外抛，避免产生未处理拒绝。
  }
};

const redispatchFailureCodeOf = (error: unknown): string =>
  error instanceof PlatformError ? error.code : classifyOutboxAsyncRejection(error);

/** 续派组合异常单条：可按 phase/eventId/code 逐项追溯，error 保留原始错误对象（原文不进摘要串）。 */
export interface RedispatchFailureItem {
  readonly eventId: string;
  readonly phase: 'mark-delivered' | 'dispatch';
  readonly code: string;
  readonly error: unknown;
}

/** 续派聚合异常：前序补标失败与后续派发异常同时发生时逐项上报；单错不包装、保持原语义。 */
export class OutboxRedispatchFailure extends PlatformError {
  readonly failures: readonly RedispatchFailureItem[];

  constructor(failures: readonly RedispatchFailureItem[]) {
    const frozen = failures.map((item) => Object.freeze({ ...item }));
    super(
      'OUTBOX_REDISPATCH_FAILED',
      frozen.map((item) => `${item.phase}:${item.eventId}:${item.code}`).join(','),
    );
    this.failures = Object.freeze(frozen);
  }
}

/** 幂等派发判定：首次对 eventId 同步占用并执行 dispatch，成功后才写去重账；重复则只记
 *  OUTBOX_DUPLICATE_SUPPRESSED 并返回 suppressed=true，绝不再次调用 dispatch。
 *  已知 async 函数在调用前拒绝；仅同步回调自身抛错时释放占用且不记账、失败可重试；回调正常返回后
 *  立刻默认保留占位，只有明确落账成功才解除（then getter/makeEntry/insert 抛错或返回 false 均保留，
 *  不放重派副作用）；回调返回 thenable 时先挂异步拒绝脱敏审计再落账、立即记 ASYNC_UNKNOWN 阻止重投并拒绝；
 *  无同步原子占位端口的外部持久存储拒绝执行回调（OUTBOX_ATOMIC_HOLD_REQUIRED）；
 *  无 dispatch 时保持仅记账（ACCOUNTED）的既有合同。 */
export function suppressDuplicateDispatch<T = unknown>(
  outboxStore: OutboxDedupStore,
  event: OutboxEvent,
  dispatch?: (event: OutboxEvent) => T,
): DuplicateDispatchResult<T> {
  const eventId = typeof event?.eventId === 'string' ? event.eventId.trim() : '';
  if (eventId === '') throw new PlatformError('OUTBOX_EVENT_INVALID', 'eventId');
  const at = outboxStore.now?.() ?? new Date().toISOString();
  const existing = outboxStore.outboxDedupFind(eventId);
  const delivered = outboxStore.outboxEventFind?.(eventId)?.state === 'DELIVERED';
  if (existing !== undefined || delivered) {
    return suppressionOutcome(outboxStore, eventId, at);
  }
  if (dispatch !== undefined && isAsyncFunction(dispatch)) {
    throw new PlatformError('OUTBOX_DISPATCH_ASYNC_UNSUPPORTED', eventId);
  }
  const makeEntry = (dispatchState: OutboxDedupDispatchState): OutboxDedupEntry => ({
    eventId,
    eventType: event.eventType ?? '',
    ...(event.aggregateId === undefined ? {} : { aggregateId: event.aggregateId }),
    recordedAt: at,
    suppressionCount: 0,
    lastSuppressedAt: null,
    dispatchState,
  });
  const tryHold = outboxStore.outboxDedupTryHold;
  const releaseHold = outboxStore.outboxDedupReleaseHold;
  if (typeof tryHold !== 'function' || typeof releaseHold !== 'function') {
    // 无同步原子占位能力：仅记账无回调的既有合同保留；执行回调会失去失败重试与重入保护，明确拒绝。
    if (dispatch !== undefined) {
      throw new PlatformError('OUTBOX_ATOMIC_HOLD_REQUIRED', eventId);
    }
    if (!outboxStore.outboxDedupInsert(makeEntry('ACCOUNTED'))) {
      return suppressionOutcome(outboxStore, eventId, at);
    }
    return { eventId, suppressed: false, dispatched: false };
  }
  if (!tryHold.call(outboxStore, eventId)) {
    return suppressionOutcome(outboxStore, eventId, at);
  }
  let retainHold = false;
  try {
    if (dispatch === undefined) {
      if (!outboxStore.outboxDedupInsert(makeEntry('ACCOUNTED'))) {
        return suppressionOutcome(outboxStore, eventId, at);
      }
      return { eventId, suppressed: false, dispatched: false };
    }
    const result = dispatch(event);
    // 回调已正常返回：副作用可能已发生，先默认保留占位；仅明确落账成功才解除，同步回调自身抛错仍可重试。
    retainHold = true;
    if (isThenable(result)) {
      // 回调已调用且结果未明：先挂异步拒绝脱敏审计（不吞拒因），再落账，立即记不可重投状态，不假成功。
      const auditAvailable = typeof outboxStore.outboxAsyncRejectionRecord === 'function';
      void Promise.resolve(result).then(undefined, (reason: unknown) => {
        recordAsyncRejection(outboxStore, eventId, reason);
      });
      if (!outboxStore.outboxDedupInsert(makeEntry('ASYNC_UNKNOWN'))) {
        throw new PlatformError('OUTBOX_DEDUP_COMMIT_CONFLICT', eventId);
      }
      retainHold = false;
      throw new PlatformError(
        'OUTBOX_DISPATCH_ASYNC_UNSUPPORTED',
        auditAvailable ? eventId : `${eventId}:AUDIT_UNAVAILABLE`,
      );
    }
    if (!outboxStore.outboxDedupInsert(makeEntry('DISPATCHED'))) {
      throw new PlatformError('OUTBOX_DEDUP_COMMIT_CONFLICT', eventId);
    }
    retainHold = false;
    return { eventId, suppressed: false, dispatched: true, ...(result === undefined ? {} : { result }) };
  } finally {
    if (!retainHold) releaseHold.call(outboxStore, eventId);
  }
}

/** 续派候选：未 DELIVERED 且非 DEAD_LETTER（死信需人工批准重放，不得自动续派）。 */
export function undeliveredOutboxEvents(outboxStore: OutboxDedupStore): OutboxEvent[] {
  const events = outboxStore.outboxEventList?.() ?? [];
  return events
    .filter((event) => event.state !== 'DELIVERED' && event.state !== 'DEAD_LETTER')
    .map((event) => ({ ...event }));
}

/** 续派未 DELIVERED 事件：逐条走幂等判定，成功派发且记账后才标记 DELIVERED；重复/已记账只抑制。
 *  已有 DISPATCHED 去重账但上次补标失败的事件下轮仅重试幂等 outboxMarkDelivered，绝不再次
 *  dispatch；未派纯记账（ACCOUNTED/缺省）与在途占位不得补标。补标失败按事件隔离并继续处理
 *  后续事件，循环结束后统一上报（不静默吞错）；仅 dispatch 异常时原样向上抛出，若同时存在
 *  前序补标失败则聚合为 OUTBOX_REDISPATCH_FAILED 逐项上报（单错保持原语义）。 */
export function redispatchUndelivered<T = unknown>(
  outboxStore: OutboxDedupStore,
  dispatch: (event: OutboxEvent) => T,
): { considered: number; dispatched: number; suppressed: number; outcomes: DuplicateDispatchResult<T>[] } {
  const candidates = undeliveredOutboxEvents(outboxStore);
  const outcomes: DuplicateDispatchResult<T>[] = [];
  const markFailures: { eventId: string; error: unknown }[] = [];
  let dispatched = 0;
  let suppressed = 0;
  for (const event of candidates) {
    const existing = outboxStore.outboxDedupFind(event.eventId);
    let outcome: DuplicateDispatchResult<T>;
    try {
      outcome = suppressDuplicateDispatch(outboxStore, event, dispatch);
    } catch (error) {
      if (markFailures.length === 0) throw error;
      // 前序补标失败与本次派发异常并存：聚合逐项上报，两条链路都可追溯。
      throw new OutboxRedispatchFailure([
        ...markFailures.map((item) => ({
          eventId: item.eventId,
          phase: 'mark-delivered' as const,
          code: redispatchFailureCodeOf(item.error),
          error: item.error,
        })),
        {
          eventId: event.eventId,
          phase: 'dispatch' as const,
          code: redispatchFailureCodeOf(error),
          error,
        },
      ]);
    }
    const needsMark = outcome.dispatched
      || (outcome.suppressed && existing?.dispatchState === 'DISPATCHED');
    if (needsMark) {
      const markDelivered = outboxStore.outboxMarkDelivered;
      if (typeof markDelivered !== 'function') {
        markFailures.push({
          eventId: event.eventId,
          error: new PlatformError('OUTBOX_MARK_DELIVERED_UNAVAILABLE', event.eventId),
        });
      } else {
        try {
          const at = outboxStore.now?.() ?? new Date().toISOString();
          markDelivered.call(outboxStore, event.eventId, at);
        } catch (error) {
          markFailures.push({ eventId: event.eventId, error });
        }
      }
    }
    if (outcome.suppressed) suppressed += 1;
    else if (outcome.dispatched) dispatched += 1;
    outcomes.push(outcome);
  }
  if (markFailures.length === 1) {
    const failure = markFailures[0];
    if (failure !== undefined) throw failure.error;
  }
  if (markFailures.length > 1) {
    throw new PlatformError(
      'OUTBOX_MARK_DELIVERED_FAILED',
      markFailures.map((item) => item.eventId).join(','),
    );
  }
  return { considered: candidates.length, dispatched, suppressed, outcomes };
}

/** 内存 outbox 去重存储：可注入时钟与预置 outbox 事件，供测试与接线自测。 */
export class InMemoryOutboxDedupStore implements OutboxDedupStore {
  private readonly clock: () => number;
  private readonly dedups = new Map<string, OutboxDedupEntry>();
  private readonly events = new Map<string, OutboxEvent>();
  private readonly suppressionLog: OutboxSuppressionRecord[] = [];
  private readonly inFlight = new Set<string>();
  private readonly pendingSuppressions = new Map<string, { count: number; lastSuppressedAt: string }>();

  constructor(options: { now?: () => number } = {}) {
    this.clock = options.now ?? Date.now;
  }

  now(): string {
    return new Date(this.clock()).toISOString();
  }

  outboxDedupFind(eventId: string): OutboxDedupEntry | undefined {
    const entry = this.dedups.get(eventId);
    return entry === undefined ? undefined : { ...entry };
  }

  outboxDedupTryHold(eventId: string): boolean {
    if (this.dedups.has(eventId) || this.inFlight.has(eventId)) return false;
    this.inFlight.add(eventId);
    return true;
  }

  outboxDedupReleaseHold(eventId: string): void {
    // 只释放占位；pendingSuppressions 保留，外层失败时的独立抑制记录在重试记账后可解释、不丢计数。
    this.inFlight.delete(eventId);
  }

  outboxDedupInsert(entry: OutboxDedupEntry): boolean {
    if (this.dedups.has(entry.eventId)) return false;
    const pending = this.pendingSuppressions.get(entry.eventId);
    this.dedups.set(entry.eventId, pending === undefined
      ? { ...entry }
      : {
        ...entry,
        suppressionCount: entry.suppressionCount + pending.count,
        lastSuppressedAt: pending.lastSuppressedAt,
      });
    this.pendingSuppressions.delete(entry.eventId);
    return true;
  }

  private readonly asyncRejectionLog: OutboxAsyncRejectionRecord[] = [];

  outboxAsyncRejectionRecord(record: OutboxAsyncRejectionRecord): void {
    this.asyncRejectionLog.push({ ...record });
  }

  /** 已记录的异步派发拒绝脱敏审计（仅 eventId/时间/白名单分类，无原文）。 */
  asyncRejectionRecords(): OutboxAsyncRejectionRecord[] {
    return this.asyncRejectionLog.map((item) => ({ ...item }));
  }

  outboxSuppressionRecord(record: OutboxSuppressionRecord): void {
    this.suppressionLog.push({ ...record });
    const entry = this.dedups.get(record.eventId);
    if (entry !== undefined) {
      this.dedups.set(record.eventId, {
        ...entry,
        suppressionCount: entry.suppressionCount + 1,
        lastSuppressedAt: record.recordedAt,
      });
      return;
    }
    if (this.inFlight.has(record.eventId)) {
      const pending = this.pendingSuppressions.get(record.eventId);
      this.pendingSuppressions.set(record.eventId, {
        count: (pending?.count ?? 0) + 1,
        lastSuppressedAt: record.recordedAt,
      });
    }
  }

  outboxEventFind(eventId: string): OutboxEvent | undefined {
    const event = this.events.get(eventId);
    return event === undefined ? undefined : { ...event };
  }

  outboxEventList(): readonly OutboxEvent[] {
    return [...this.events.values()].map((event) => ({ ...event }));
  }

  /** 预置一条 outbox 事件行（测试/对账用）。 */
  seedOutboxEvent(event: OutboxEvent): void {
    this.events.set(event.eventId, { ...event });
  }

  /** 标记事件 DELIVERED；不存在或已 DELIVERED 时幂等返回 false。 */
  outboxMarkDelivered(eventId: string, at: string): void {
    const event = this.events.get(eventId);
    if (event === undefined || event.state === 'DELIVERED') return;
    this.events.set(eventId, { ...event, state: 'DELIVERED', deliveredAt: at });
  }

  /** 已记录的重复抑制明细（按记录顺序）。 */
  suppressions(): OutboxSuppressionRecord[] {
    return this.suppressionLog.map((item) => ({ ...item }));
  }
}
