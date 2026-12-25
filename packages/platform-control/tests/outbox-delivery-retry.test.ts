/** EL-06 outbox 续派与重试栅栏测试（EL06Hd/r3）：
 *  同步 dispatch 先占位防重入、成功才记账；已知 async 调用前拒，普通回调返回 thenable 记
 *  ASYNC_UNKNOWN 并吸收异步拒绝阻止重投；续派仅重试幂等补标且故障隔离上报；无占位端口外部存储拒绝回调。
 *  全部使用合成标识与可注入时钟。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  InMemoryOutboxDedupStore,
  OutboxRedispatchFailure,
  classifyOutboxAsyncRejection,
  redispatchUndelivered,
  suppressDuplicateDispatch,
  type DuplicateDispatchResult,
  type OutboxAsyncRejectionRecord,
  type OutboxDedupEntry,
  type OutboxDedupStore,
  type OutboxEvent,
  type OutboxSuppressionRecord,
} from '../src/scheduling/dead-letter.js';

const isPlatformError = (code: string) => (error: unknown): boolean =>
  error instanceof PlatformError && error.code === code;

const T0 = Date.parse('2026-12-22T00:00:00.000Z');

test('同步 dispatch 抛错：释放占位不记账，同键可重试且不产生抑制记录', () => {
  let now = T0;
  const store = new InMemoryOutboxDedupStore({ now: () => now });
  const event: OutboxEvent = { eventId: 'evt-retry-1', eventType: 'delivery.receipt.issued', state: 'PENDING' };
  const calls: string[] = [];
  assert.throws(
    () => suppressDuplicateDispatch(store, event, () => {
      calls.push('attempt-1');
      throw new Error('dispatch failed');
    }),
    /dispatch failed/,
  );
  assert.equal(store.outboxDedupFind('evt-retry-1'), undefined);
  assert.equal(store.suppressions().length, 0);
  assert.deepEqual(calls, ['attempt-1']);

  now += 1_000;
  const retried = suppressDuplicateDispatch(store, event, (target) => {
    calls.push(`attempt-2:${target.eventId}`);
    return 'ok';
  });
  assert.equal(retried.suppressed, false);
  assert.equal(retried.dispatched, true);
  assert.equal(retried.result, 'ok');
  assert.deepEqual(calls, ['attempt-1', 'attempt-2:evt-retry-1']);
  const dedup = store.outboxDedupFind('evt-retry-1');
  assert.equal(dedup?.recordedAt, new Date(T0 + 1_000).toISOString());
  assert.equal(dedup?.suppressionCount, 0);
});

test('嵌套重入同键：回调内再次派发同键被抑制并留痕，外层正常提交', () => {
  let now = T0;
  const store = new InMemoryOutboxDedupStore({ now: () => now });
  const event: OutboxEvent = { eventId: 'evt-reenter-1', eventType: 'delivery.receipt.issued', state: 'PENDING' };
  const calls: string[] = [];
  let innerOutcome: DuplicateDispatchResult<string> | undefined;
  const outer = suppressDuplicateDispatch(store, event, (target) => {
    calls.push('outer');
    now += 1_000;
    innerOutcome = suppressDuplicateDispatch(store, target, () => {
      calls.push('inner');
      return 'inner-result';
    });
    return 'outer-result';
  });
  assert.equal(outer.dispatched, true);
  assert.equal(outer.result, 'outer-result');
  assert.equal(innerOutcome?.suppressed, true);
  assert.equal(innerOutcome?.dispatched, false);
  assert.equal(innerOutcome?.code, 'OUTBOX_DUPLICATE_SUPPRESSED');
  assert.deepEqual(calls, ['outer']);
  const suppressions = store.suppressions();
  assert.equal(suppressions.length, 1);
  assert.equal(suppressions[0]?.eventId, 'evt-reenter-1');
  assert.equal(suppressions[0]?.code, 'OUTBOX_DUPLICATE_SUPPRESSED');
  assert.equal(suppressions[0]?.recordedAt, new Date(T0 + 1_000).toISOString());
  const dedup = store.outboxDedupFind('evt-reenter-1');
  assert.equal(dedup?.suppressionCount, 1);
  assert.equal(dedup?.lastSuppressedAt, new Date(T0 + 1_000).toISOString());
});

test('外层失败重入：独立抑制记录保留，重试成功记账计数与日志一致', () => {
  let now = T0;
  const store = new InMemoryOutboxDedupStore({ now: () => now });
  const event: OutboxEvent = { eventId: 'evt-outer-fail', eventType: 'delivery.receipt.issued', state: 'PENDING' };
  assert.throws(
    () => suppressDuplicateDispatch(store, event, (target) => {
      now += 500;
      const inner = suppressDuplicateDispatch(store, target, () => 'inner');
      assert.equal(inner.suppressed, true);
      throw new Error('outer failed');
    }),
    /outer failed/,
  );
  assert.equal(store.outboxDedupFind('evt-outer-fail'), undefined);
  const failedLog = store.suppressions();
  assert.equal(failedLog.length, 1);
  assert.equal(failedLog[0]?.eventId, 'evt-outer-fail');

  now += 500;
  const retried = suppressDuplicateDispatch(store, event, () => 'retry-ok');
  assert.equal(retried.dispatched, true);
  assert.equal(retried.result, 'retry-ok');
  const dedup = store.outboxDedupFind('evt-outer-fail');
  assert.equal(dedup?.dispatchState, 'DISPATCHED');
  assert.equal(dedup?.suppressionCount, 1, '历史独立抑制记录不丢失');
  assert.equal(dedup?.lastSuppressedAt, failedLog[0]?.recordedAt);
});

test('嵌套不同键：内层独立占位并提交，外层不受影响且占位全部释放', () => {
  const store = new InMemoryOutboxDedupStore({ now: () => T0 });
  const outerEvent: OutboxEvent = { eventId: 'evt-nest-outer', state: 'PENDING' };
  const innerEvent: OutboxEvent = { eventId: 'evt-nest-inner', state: 'PENDING' };
  const calls: string[] = [];
  const outer = suppressDuplicateDispatch(store, outerEvent, () => {
    calls.push('outer:start');
    const inner = suppressDuplicateDispatch(store, innerEvent, (target) => {
      calls.push(`inner:${target.eventId}`);
      return 'inner-ok';
    });
    assert.equal(inner.dispatched, true);
    assert.equal(inner.result, 'inner-ok');
    calls.push('outer:end');
    return 'outer-ok';
  });
  assert.equal(outer.dispatched, true);
  assert.equal(outer.result, 'outer-ok');
  assert.deepEqual(calls, ['outer:start', 'inner:evt-nest-inner', 'outer:end']);
  assert.equal(store.outboxDedupFind('evt-nest-outer')?.eventId, 'evt-nest-outer');
  assert.equal(store.outboxDedupFind('evt-nest-inner')?.eventId, 'evt-nest-inner');
  assert.equal(store.suppressions().length, 0);

  // 两键均已提交，占位已释放：重复派发全部被抑制，不再执行回调。
  const duplicateOuter = suppressDuplicateDispatch(store, outerEvent, () => 'never');
  const duplicateInner = suppressDuplicateDispatch(store, innerEvent, () => 'never');
  assert.equal(duplicateOuter.suppressed, true);
  assert.equal(duplicateInner.suppressed, true);
  assert.equal(store.suppressions().length, 2);
});

test('仅记账无回调既有合同与已投递/已记账抑制留痕', () => {
  let now = T0;
  const store = new InMemoryOutboxDedupStore({ now: () => now });
  const event: OutboxEvent = { eventId: 'evt-accounted-1', state: 'PENDING' };
  const recordOnly = suppressDuplicateDispatch(store, event);
  assert.equal(recordOnly.suppressed, false);
  assert.equal(recordOnly.dispatched, false);
  assert.equal(store.outboxDedupFind('evt-accounted-1')?.eventId, 'evt-accounted-1');
  assert.equal(store.outboxDedupFind('evt-accounted-1')?.suppressionCount, 0);

  now += 2_000;
  const calls: string[] = [];
  const duplicate = suppressDuplicateDispatch(store, event, (target) => {
    calls.push(target.eventId);
  });
  assert.equal(duplicate.suppressed, true);
  assert.equal(duplicate.dispatched, false);
  assert.equal(duplicate.code, 'OUTBOX_DUPLICATE_SUPPRESSED');
  assert.equal(calls.length, 0);
  const accounted = store.outboxDedupFind('evt-accounted-1');
  assert.equal(accounted?.suppressionCount, 1);
  assert.equal(accounted?.lastSuppressedAt, new Date(T0 + 2_000).toISOString());

  store.seedOutboxEvent({ eventId: 'evt-delivered-1', state: 'DELIVERED' });
  const delivered = suppressDuplicateDispatch(store, { eventId: 'evt-delivered-1', state: 'PENDING' }, (target) => {
    calls.push(target.eventId);
  });
  assert.equal(delivered.suppressed, true);
  assert.equal(delivered.dispatched, false);
  assert.equal(delivered.code, 'OUTBOX_DUPLICATE_SUPPRESSED');
  assert.deepEqual(calls, []);
  const suppressions = store.suppressions();
  assert.equal(suppressions.length, 2);
  assert.equal(suppressions[0]?.eventId, 'evt-accounted-1');
  assert.equal(suppressions[1]?.eventId, 'evt-delivered-1');
  assert.equal(suppressions.every((item) => item.code === 'OUTBOX_DUPLICATE_SUPPRESSED'), true);
  assert.equal(store.outboxDedupFind('evt-delivered-1'), undefined);
});

test('续派 mark 失败：错误不静默，下轮仅重试幂等补标收敛且绝不重复 dispatch', () => {
  let failMark = true;
  class FailingMarkStore extends InMemoryOutboxDedupStore {
    override outboxMarkDelivered(eventId: string, at: string): void {
      if (failMark) {
        failMark = false;
        throw new PlatformError('OUTBOX_MARK_DELIVERED_FAILED', eventId);
      }
      super.outboxMarkDelivered(eventId, at);
    }
  }
  const store = new FailingMarkStore({ now: () => T0 });
  store.seedOutboxEvent({ eventId: 'evt-redispatch-1', eventType: 'delivery.receipt.issued', state: 'PENDING' });
  const calls: string[] = [];
  assert.throws(
    () => redispatchUndelivered(store, (target) => {
      calls.push(target.eventId);
      return 'side-effect';
    }),
    isPlatformError('OUTBOX_MARK_DELIVERED_FAILED'),
  );
  assert.deepEqual(calls, ['evt-redispatch-1']);
  assert.equal(store.outboxDedupFind('evt-redispatch-1')?.dispatchState, 'DISPATCHED');
  assert.equal(store.outboxEventFind('evt-redispatch-1')?.state, 'PENDING');

  const retried = redispatchUndelivered(store, (target) => {
    calls.push(target.eventId);
    return 'repeated';
  });
  assert.equal(retried.considered, 1);
  assert.equal(retried.dispatched, 0);
  assert.equal(retried.suppressed, 1);
  assert.equal(retried.outcomes[0]?.code, 'OUTBOX_DUPLICATE_SUPPRESSED');
  assert.deepEqual(calls, ['evt-redispatch-1'], 'mark 失败后不得重复执行已成功副作用');
  assert.equal(store.outboxEventFind('evt-redispatch-1')?.state, 'DELIVERED');
  assert.equal(store.suppressions().length, 1);
  assert.equal(store.suppressions()[0]?.eventId, 'evt-redispatch-1');
});

test('续派补标失败按事件隔离：后续事件继续完成，结束后统一上报', () => {
  class FailOneMarkStore extends InMemoryOutboxDedupStore {
    private failOnce = true;

    constructor(private readonly failId: string, options: { now?: () => number } = {}) {
      super(options);
    }

    override outboxMarkDelivered(eventId: string, at: string): void {
      if (eventId === this.failId && this.failOnce) {
        this.failOnce = false;
        throw new PlatformError('OUTBOX_MARK_DELIVERED_FAILED', eventId);
      }
      super.outboxMarkDelivered(eventId, at);
    }
  }
  const store = new FailOneMarkStore('evt-iso-a', { now: () => T0 });
  store.seedOutboxEvent({ eventId: 'evt-iso-a', state: 'PENDING' });
  store.seedOutboxEvent({ eventId: 'evt-iso-b', state: 'PENDING' });
  const calls: string[] = [];
  assert.throws(
    () => redispatchUndelivered(store, (target) => {
      calls.push(target.eventId);
      return target.eventId;
    }),
    isPlatformError('OUTBOX_MARK_DELIVERED_FAILED'),
  );
  assert.deepEqual(calls, ['evt-iso-a', 'evt-iso-b']);
  assert.equal(store.outboxEventFind('evt-iso-a')?.state, 'PENDING');
  assert.equal(store.outboxEventFind('evt-iso-b')?.state, 'DELIVERED');
  assert.equal(store.outboxDedupFind('evt-iso-a')?.dispatchState, 'DISPATCHED');
  assert.equal(store.outboxDedupFind('evt-iso-b')?.dispatchState, 'DISPATCHED');

  // 下轮只补标仍 PENDING 的 evt-iso-a，绝不重新 dispatch 任一事件。
  const healed = redispatchUndelivered(store, (target) => {
    calls.push(target.eventId);
    return target.eventId;
  });
  assert.equal(healed.considered, 1);
  assert.equal(healed.dispatched, 0);
  assert.equal(healed.suppressed, 1);
  assert.deepEqual(calls, ['evt-iso-a', 'evt-iso-b']);
  assert.equal(store.outboxEventFind('evt-iso-a')?.state, 'DELIVERED');
});

test('续派不误补标：未派纯记账与在途占位均保持 PENDING', () => {
  const store = new InMemoryOutboxDedupStore({ now: () => T0 });
  const accounted: OutboxEvent = { eventId: 'evt-accounted-pending', state: 'PENDING' };
  store.seedOutboxEvent(accounted);
  suppressDuplicateDispatch(store, accounted); // 仅记账，无回调
  const calls: string[] = [];
  const fromAccounted = redispatchUndelivered(store, (target) => {
    calls.push(target.eventId);
    return 'never';
  });
  assert.equal(fromAccounted.considered, 1);
  assert.equal(fromAccounted.dispatched, 0);
  assert.equal(fromAccounted.suppressed, 1);
  assert.equal(calls.length, 0);
  assert.equal(store.outboxEventFind('evt-accounted-pending')?.state, 'PENDING');
  assert.equal(store.outboxDedupFind('evt-accounted-pending')?.dispatchState, 'ACCOUNTED');

  const store2 = new InMemoryOutboxDedupStore({ now: () => T0 });
  const inflight: OutboxEvent = { eventId: 'evt-inflight-pending', state: 'PENDING' };
  store2.seedOutboxEvent(inflight);
  let inner: { considered: number; dispatched: number; suppressed: number } | undefined;
  const outer = suppressDuplicateDispatch(store2, inflight, () => {
    inner = redispatchUndelivered(store2, (target) => {
      calls.push(target.eventId);
      return 'never';
    });
    return 'outer-ok';
  });
  assert.equal(outer.dispatched, true);
  assert.equal(inner?.considered, 1);
  assert.equal(inner?.dispatched, 0);
  assert.equal(inner?.suppressed, 1);
  assert.equal(calls.length, 0);
  assert.equal(store2.outboxEventFind('evt-inflight-pending')?.state, 'PENDING');
});

test('续派 dispatch 抛错：不吞错且释放占位，重试成功并标记 DELIVERED', () => {
  const store = new InMemoryOutboxDedupStore({ now: () => T0 });
  store.seedOutboxEvent({ eventId: 'evt-redispatch-2', state: 'PENDING' });
  let attempts = 0;
  assert.throws(
    () => redispatchUndelivered(store, (target) => {
      attempts += 1;
      if (attempts === 1) throw new Error('first dispatch failed');
      return target.eventId;
    }),
    /first dispatch failed/,
  );
  assert.equal(store.outboxDedupFind('evt-redispatch-2'), undefined);
  assert.equal(store.outboxEventFind('evt-redispatch-2')?.state, 'PENDING');

  const second = redispatchUndelivered(store, (target) => {
    attempts += 1;
    return target.eventId;
  });
  assert.equal(second.dispatched, 1);
  assert.equal(second.suppressed, 0);
  assert.equal(second.outcomes[0]?.result, 'evt-redispatch-2');
  assert.equal(store.outboxEventFind('evt-redispatch-2')?.state, 'DELIVERED');
  assert.equal(attempts, 2);
});

test('已知 async 函数调用前拒绝：不执行回调、无未处理拒绝，可同步重试', async () => {
  const store = new InMemoryOutboxDedupStore({ now: () => T0 });
  const event: OutboxEvent = { eventId: 'evt-async-fn', state: 'PENDING' };
  let called = 0;
  const rejectingAsync = async (target: OutboxEvent): Promise<string> => {
    called += 1;
    throw new Error(`should not run:${target.eventId}`);
  };
  assert.throws(
    () => suppressDuplicateDispatch(store, event, rejectingAsync),
    isPlatformError('OUTBOX_DISPATCH_ASYNC_UNSUPPORTED'),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(called, 0);
  assert.equal(store.outboxDedupFind('evt-async-fn'), undefined);
  assert.equal(store.suppressions().length, 0);

  const retried = suppressDuplicateDispatch(store, event, () => 'sync-ok');
  assert.equal(retried.dispatched, true);
  assert.equal(retried.result, 'sync-ok');
  assert.equal(store.outboxDedupFind('evt-async-fn')?.dispatchState, 'DISPATCHED');
});

test('普通回调返回 Promise/thenable：吸收拒绝、记 ASYNC_UNKNOWN 阻止重投且不假成功', async () => {
  const store = new InMemoryOutboxDedupStore({ now: () => T0 });
  const event: OutboxEvent = { eventId: 'evt-async-1', state: 'PENDING' };
  const neverSettled = new Promise<string>(() => {});
  assert.throws(
    () => suppressDuplicateDispatch(store, event, () => neverSettled),
    isPlatformError('OUTBOX_DISPATCH_ASYNC_UNSUPPORTED'),
  );
  assert.equal(store.outboxDedupFind('evt-async-1')?.dispatchState, 'ASYNC_UNKNOWN');
  assert.equal(store.suppressions().length, 0);

  const calls: string[] = [];
  const second = suppressDuplicateDispatch(store, event, (target) => {
    calls.push(target.eventId);
    return 'never';
  });
  assert.equal(second.suppressed, true);
  assert.equal(second.dispatched, false);
  assert.equal(second.code, 'OUTBOX_DUPLICATE_SUPPRESSED');
  assert.equal(calls.length, 0);
  assert.equal(store.outboxDedupFind('evt-async-1')?.dispatchState, 'ASYNC_UNKNOWN');
  assert.equal(store.suppressions().length, 1);

  // 普通回调返回 Promise.reject：异步拒绝被吸收，不产生未处理拒绝；仍只记 ASYNC_UNKNOWN。
  const rejectingEvent: OutboxEvent = { eventId: 'evt-async-reject', state: 'PENDING' };
  let rejectCalls = 0;
  assert.throws(
    () => suppressDuplicateDispatch(store, rejectingEvent, () => {
      rejectCalls += 1;
      return Promise.reject(new Error('async reject'));
    }),
    isPlatformError('OUTBOX_DISPATCH_ASYNC_UNSUPPORTED'),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rejectCalls, 1);
  assert.equal(store.outboxDedupFind('evt-async-reject')?.dispatchState, 'ASYNC_UNKNOWN');

  const thenableEvent: OutboxEvent = { eventId: 'evt-async-thenable', state: 'PENDING' };
  const thenable = { then: () => undefined };
  assert.throws(
    () => suppressDuplicateDispatch(store, thenableEvent, () => thenable),
    isPlatformError('OUTBOX_DISPATCH_ASYNC_UNSUPPORTED'),
  );
  assert.equal(store.outboxDedupFind('evt-async-thenable')?.dispatchState, 'ASYNC_UNKNOWN');
});

test('续派异步 dispatch：拒绝且不标记 DELIVERED、不留去重账', () => {
  const store = new InMemoryOutboxDedupStore({ now: () => T0 });
  store.seedOutboxEvent({ eventId: 'evt-async-2', state: 'PENDING' });
  assert.throws(
    () => redispatchUndelivered(store, async () => 'async-result'),
    isPlatformError('OUTBOX_DISPATCH_ASYNC_UNSUPPORTED'),
  );
  assert.equal(store.outboxDedupFind('evt-async-2'), undefined);
  assert.equal(store.outboxEventFind('evt-async-2')?.state, 'PENDING');
  assert.equal(store.suppressions().length, 0);
});

test('无原子占位端口的外部持久存储：拒绝执行回调，仅记账/已记账抑制与补标收敛保留', () => {
  const dedups = new Map<string, OutboxDedupEntry>();
  const events = new Map<string, OutboxEvent>();
  const suppressionLog: OutboxSuppressionRecord[] = [];
  const marked: string[] = [];
  const persistentStore: OutboxDedupStore = {
    outboxDedupFind: (eventId) => dedups.get(eventId),
    outboxDedupInsert: (entry) => {
      if (dedups.has(entry.eventId)) return false;
      dedups.set(entry.eventId, entry);
      return true;
    },
    outboxSuppressionRecord: (record) => {
      suppressionLog.push(record);
    },
    outboxEventFind: (eventId) => events.get(eventId),
    outboxEventList: () => [...events.values()],
    outboxMarkDelivered: (eventId, at) => {
      marked.push(eventId);
      const existing = events.get(eventId);
      if (existing !== undefined) events.set(eventId, { ...existing, state: 'DELIVERED', deliveredAt: at });
    },
  };
  const event: OutboxEvent = { eventId: 'evt-persistent-1', eventType: 'delivery.receipt.issued', state: 'PENDING' };
  const calls: string[] = [];
  assert.throws(
    () => suppressDuplicateDispatch(persistentStore, event, (target) => {
      calls.push(target.eventId);
      return 'never';
    }),
    isPlatformError('OUTBOX_ATOMIC_HOLD_REQUIRED'),
  );
  assert.equal(calls.length, 0);
  assert.equal(dedups.size, 0);
  assert.equal(suppressionLog.length, 0);

  // 仅记账无回调的既有合同仍可在无占位端口的存储上使用。
  const recordOnly = suppressDuplicateDispatch(persistentStore, event);
  assert.equal(recordOnly.suppressed, false);
  assert.equal(recordOnly.dispatched, false);
  assert.equal(dedups.get('evt-persistent-1')?.eventId, 'evt-persistent-1');
  assert.equal(dedups.get('evt-persistent-1')?.dispatchState, 'ACCOUNTED');

  // 已记账后重复派发只抑制并留痕，不要求占位能力。
  const duplicate = suppressDuplicateDispatch(persistentStore, event, (target) => {
    calls.push(target.eventId);
    return 'never';
  });
  assert.equal(duplicate.suppressed, true);
  assert.equal(duplicate.dispatched, false);
  assert.equal(duplicate.code, 'OUTBOX_DUPLICATE_SUPPRESSED');
  assert.equal(calls.length, 0);
  assert.equal(suppressionLog.length, 1);
  assert.equal(suppressionLog[0]?.eventId, 'evt-persistent-1');

  // 无占位端口的持久存储：未派纯记账不得补标；已有 DISPATCHED 记录（他端成功记账后续派）仅补标收敛。
  const accountedEntry: OutboxDedupEntry = {
    eventId: 'evt-persistent-accounted',
    eventType: '',
    recordedAt: new Date(T0).toISOString(),
    suppressionCount: 0,
    lastSuppressedAt: null,
    dispatchState: 'ACCOUNTED',
  };
  const dispatchedEntry: OutboxDedupEntry = {
    ...accountedEntry,
    eventId: 'evt-persistent-dispatched',
    dispatchState: 'DISPATCHED',
  };
  dedups.set(accountedEntry.eventId, accountedEntry);
  dedups.set(dispatchedEntry.eventId, dispatchedEntry);
  events.set(accountedEntry.eventId, { eventId: accountedEntry.eventId, state: 'PENDING' });
  events.set(dispatchedEntry.eventId, { eventId: dispatchedEntry.eventId, state: 'PENDING' });
  const resumed = redispatchUndelivered(persistentStore, (target) => {
    calls.push(target.eventId);
    return 'never';
  });
  assert.equal(resumed.considered, 2);
  assert.equal(resumed.dispatched, 0);
  assert.equal(resumed.suppressed, 2);
  assert.equal(calls.length, 0);
  assert.deepEqual(marked, ['evt-persistent-dispatched']);
  assert.equal(events.get(accountedEntry.eventId)?.state, 'PENDING');
  assert.equal(events.get(dispatchedEntry.eventId)?.state, 'DELIVERED');
});

test('异步拒绝留痕：eventId/时间/白名单错误分类入审计，不存原文，拒绝被吸收且阻止重投', async () => {
  let now = T0;
  const store = new InMemoryOutboxDedupStore({ now: () => now });
  const event: OutboxEvent = { eventId: 'evt-async-audit-1', state: 'PENDING' };
  assert.throws(
    () => suppressDuplicateDispatch(store, event, () => {
      now += 3_000;
      return Promise.reject(new TypeError('sensitive raw payload'));
    }),
    isPlatformError('OUTBOX_DISPATCH_ASYNC_UNSUPPORTED'),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.outboxDedupFind('evt-async-audit-1')?.dispatchState, 'ASYNC_UNKNOWN');
  const audits = store.asyncRejectionRecords();
  assert.equal(audits.length, 1);
  const audit = audits[0] as OutboxAsyncRejectionRecord;
  assert.equal(audit.eventId, 'evt-async-audit-1');
  assert.equal(audit.code, 'OUTBOX_DISPATCH_ASYNC_REJECTED');
  assert.equal(audit.errorClass, 'TypeError');
  assert.equal(audit.recordedAt, new Date(T0 + 3_000).toISOString());
  assert.equal(JSON.stringify(audit).includes('sensitive raw payload'), false, '审计不得存拒绝原文');

  // 非白名单 name/字符串拒绝一律归 UNKNOWN 且不落原文；已兑现 thenable 不产生拒绝审计。
  const weird = new Error('leaked-message');
  weird.name = 'VendorCustomError';
  assert.throws(
    () => suppressDuplicateDispatch(store, { eventId: 'evt-async-audit-2', state: 'PENDING' }, () => Promise.reject(weird)),
    isPlatformError('OUTBOX_DISPATCH_ASYNC_UNSUPPORTED'),
  );
  assert.throws(
    () => suppressDuplicateDispatch(store, { eventId: 'evt-async-audit-3', state: 'PENDING' }, () => Promise.resolve('late-ok')),
    isPlatformError('OUTBOX_DISPATCH_ASYNC_UNSUPPORTED'),
  );
  await new Promise((resolve) => setImmediate(resolve));
  const after = store.asyncRejectionRecords();
  assert.equal(after.length, 2);
  assert.equal(after[1]?.eventId, 'evt-async-audit-2');
  assert.equal(after[1]?.errorClass, 'UNKNOWN');
  assert.equal(JSON.stringify(after).includes('leaked-message'), false);
  assert.equal(classifyOutboxAsyncRejection('raw text reason'), 'UNKNOWN');
  assert.equal(classifyOutboxAsyncRejection(new RangeError('range')), 'RangeError');
  assert.equal(classifyOutboxAsyncRejection(null), 'UNKNOWN');
});

test('异步拒绝留痕降级：旧 store 无审计端口或写入失败均给可见脱敏告警，不吞拒绝不崩溃', async () => {
  const warnings: { code?: string; message: string }[] = [];
  const onWarning = (warning: Error & { code?: string }): void => {
    warnings.push({ code: warning.code, message: warning.message });
  };
  process.on('warning', onWarning);
  try {
    const dedups = new Map<string, OutboxDedupEntry>();
    const inFlight = new Set<string>();
    const legacyStore: OutboxDedupStore = {
      outboxDedupFind: (eventId) => dedups.get(eventId),
      outboxDedupInsert: (entry) => {
        if (dedups.has(entry.eventId)) return false;
        dedups.set(entry.eventId, entry);
        return true;
      },
      outboxDedupTryHold: (eventId) => {
        if (dedups.has(eventId) || inFlight.has(eventId)) return false;
        inFlight.add(eventId);
        return true;
      },
      outboxDedupReleaseHold: (eventId) => {
        inFlight.delete(eventId);
      },
      now: () => new Date(T0).toISOString(),
    };
    let caught: unknown;
    try {
      suppressDuplicateDispatch(legacyStore, { eventId: 'evt-legacy-async', state: 'PENDING' }, () =>
        Promise.reject(new TypeError('legacy-raw-secret')));
    } catch (error) {
      caught = error;
    }
    assert.equal(isPlatformError('OUTBOX_DISPATCH_ASYNC_UNSUPPORTED')(caught), true);
    assert.equal(dedups.get('evt-legacy-async')?.dispatchState, 'ASYNC_UNKNOWN');
    assert.equal(inFlight.size, 0);

    class FailingAuditStore extends InMemoryOutboxDedupStore {
      override outboxAsyncRejectionRecord(): void {
        throw new PlatformError('OUTBOX_ASYNC_AUDIT_WRITE_FAILED', 'evt-audit-write-fail');
      }
    }
    const failingStore = new FailingAuditStore({ now: () => T0 });
    let secondCaught: unknown;
    try {
      suppressDuplicateDispatch(failingStore, { eventId: 'evt-audit-write-fail', state: 'PENDING' }, () =>
        Promise.reject(new RangeError('write-fail-raw-secret')));
    } catch (error) {
      secondCaught = error;
    }
    assert.equal(isPlatformError('OUTBOX_DISPATCH_ASYNC_UNSUPPORTED')(secondCaught), true);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const degraded = warnings.filter((item) => item.code === 'OUTBOX_ASYNC_REJECTION_AUDIT_DEGRADED');
    assert.equal(degraded.length, 2);
    assert.equal(degraded[0]?.message.includes('evt-legacy-async'), true);
    assert.equal(degraded[0]?.message.includes('TypeError'), true);
    assert.equal(degraded[0]?.message.includes('legacy-raw-secret'), false);
    assert.equal(degraded[1]?.message.includes('evt-audit-write-fail'), true);
    assert.equal(degraded[1]?.message.includes('RangeError'), true);
    assert.equal(degraded[1]?.message.includes('write-fail-raw-secret'), false);
    assert.equal(failingStore.asyncRejectionRecords().length, 0);
  } finally {
    process.off('warning', onWarning);
  }
});

test('续派组合异常：前序补标失败 + 后续派发异常聚合逐项可追溯，单错保持原语义', () => {
  class SingleFailMarkStore extends InMemoryOutboxDedupStore {
    override outboxMarkDelivered(eventId: string, at: string): void {
      if (eventId === 'evt-combo-a') {
        throw new PlatformError('OUTBOX_MARK_DELIVERED_FAILED', eventId);
      }
      super.outboxMarkDelivered(eventId, at);
    }
  }
  class DispatchBoom extends Error {}

  const store = new SingleFailMarkStore({ now: () => T0 });
  store.seedOutboxEvent({ eventId: 'evt-combo-a', state: 'PENDING' });
  store.seedOutboxEvent({ eventId: 'evt-combo-b', state: 'PENDING' });
  let caught: unknown;
  try {
    redispatchUndelivered(store, (target) => {
      if (target.eventId === 'evt-combo-b') throw new DispatchBoom('second dispatch failed');
      return 'ok';
    });
  } catch (error) {
    caught = error;
  }
  assert.equal(caught instanceof OutboxRedispatchFailure, true);
  assert.equal(isPlatformError('OUTBOX_REDISPATCH_FAILED')(caught), true);
  const failure = caught as OutboxRedispatchFailure;
  assert.deepEqual(
    failure.failures.map((item) => `${item.phase}:${item.eventId}:${item.code}`),
    ['mark-delivered:evt-combo-a:OUTBOX_MARK_DELIVERED_FAILED', 'dispatch:evt-combo-b:Error'],
  );
  assert.equal(failure.failures[1]?.error instanceof DispatchBoom, true);
  assert.equal(store.outboxEventFind('evt-combo-a')?.state, 'PENDING');
  assert.equal(store.outboxDedupFind('evt-combo-a')?.dispatchState, 'DISPATCHED');
  assert.equal(store.outboxDedupFind('evt-combo-b'), undefined);

  // 仅派发异常：原样向上抛出，不包装成聚合异常。
  const store2 = new InMemoryOutboxDedupStore({ now: () => T0 });
  store2.seedOutboxEvent({ eventId: 'evt-combo-single', state: 'PENDING' });
  const boom = new DispatchBoom('single dispatch failed');
  let single: unknown;
  try {
    redispatchUndelivered(store2, () => {
      throw boom;
    });
  } catch (error) {
    single = error;
  }
  assert.equal(single, boom);

  // 仅单条补标失败：仍抛原始错误对象（既有语义）。
  const store3 = new SingleFailMarkStore({ now: () => T0 });
  store3.seedOutboxEvent({ eventId: 'evt-combo-a', state: 'PENDING' });
  let markError: unknown;
  try {
    redispatchUndelivered(store3, () => 'ok');
  } catch (error) {
    markError = error;
  }
  assert.equal(isPlatformError('OUTBOX_MARK_DELIVERED_FAILED')(markError), true);

  // 前序补标失败 + 后续普通回调返回 thenable：同样聚合，ASYNC_UNKNOWN 已落账阻止重投。
  const store4 = new SingleFailMarkStore({ now: () => T0 });
  store4.seedOutboxEvent({ eventId: 'evt-combo-a', state: 'PENDING' });
  store4.seedOutboxEvent({ eventId: 'evt-combo-async', state: 'PENDING' });
  let comboAsync: unknown;
  try {
    redispatchUndelivered(store4, (target) => (target.eventId === 'evt-combo-async' ? Promise.resolve('late') : 'ok'));
  } catch (error) {
    comboAsync = error;
  }
  assert.equal(comboAsync instanceof OutboxRedispatchFailure, true);
  assert.deepEqual(
    (comboAsync as OutboxRedispatchFailure).failures.map((item) => `${item.phase}:${item.eventId}:${item.code}`),
    ['mark-delivered:evt-combo-a:OUTBOX_MARK_DELIVERED_FAILED', 'dispatch:evt-combo-async:OUTBOX_DISPATCH_ASYNC_UNSUPPORTED'],
  );
  assert.equal(store4.outboxDedupFind('evt-combo-async')?.dispatchState, 'ASYNC_UNKNOWN');
});

test('副作用后落账冲突保留占位：不释放未记账占位，后续不得重派同一副作用', () => {
  class ConflictStore extends InMemoryOutboxDedupStore {
    private readonly conflictIds = new Set<string>(['evt-conflict-sync', 'evt-conflict-async']);

    override outboxDedupInsert(entry: OutboxDedupEntry): boolean {
      if (this.conflictIds.delete(entry.eventId)) return false;
      return super.outboxDedupInsert(entry);
    }
  }
  const store = new ConflictStore({ now: () => T0 });
  const syncEvent: OutboxEvent = { eventId: 'evt-conflict-sync', state: 'PENDING' };
  const calls: string[] = [];
  let caught: unknown;
  try {
    suppressDuplicateDispatch(store, syncEvent, (target) => {
      calls.push(target.eventId);
      return 'side-effect';
    });
  } catch (error) {
    caught = error;
  }
  assert.equal(isPlatformError('OUTBOX_DEDUP_COMMIT_CONFLICT')(caught), true);
  assert.deepEqual(calls, ['evt-conflict-sync']);
  assert.equal(store.outboxDedupFind('evt-conflict-sync'), undefined);
  const retried = suppressDuplicateDispatch(store, syncEvent, (target) => {
    calls.push(target.eventId);
    return 'again';
  });
  assert.equal(retried.suppressed, true);
  assert.equal(retried.dispatched, false);
  assert.deepEqual(calls, ['evt-conflict-sync'], '落账冲突后占位未释放，不得重派已发生的副作用');

  // thenable 分支落账冲突同样保留占位。
  const asyncEvent: OutboxEvent = { eventId: 'evt-conflict-async', state: 'PENDING' };
  let asyncCaught: unknown;
  try {
    suppressDuplicateDispatch(store, asyncEvent, () => {
      calls.push('evt-conflict-async-called');
      return Promise.resolve('late');
    });
  } catch (error) {
    asyncCaught = error;
  }
  assert.equal(isPlatformError('OUTBOX_DEDUP_COMMIT_CONFLICT')(asyncCaught), true);
  const asyncRetried = suppressDuplicateDispatch(store, asyncEvent, () => {
    calls.push('evt-conflict-async-again');
    return 'never';
  });
  assert.equal(asyncRetried.suppressed, true);
  assert.deepEqual(calls, ['evt-conflict-sync', 'evt-conflict-async-called']);
});

test('副作用后落账抛错保留占位：sync insert 抛错原样上抛，重入续派仅一次且后续不重派', () => {
  class ThrowingInsertStore extends InMemoryOutboxDedupStore {
    private failNext = true;

    override outboxDedupInsert(entry: OutboxDedupEntry): boolean {
      if (this.failNext) {
        this.failNext = false;
        throw new Error(`insert boom:${entry.eventId}`);
      }
      return super.outboxDedupInsert(entry);
    }
  }
  const store = new ThrowingInsertStore({ now: () => T0 });
  store.seedOutboxEvent({ eventId: 'evt-insert-throw', state: 'PENDING' });
  const calls: string[] = [];
  let innerConsidered: number | undefined;
  let caught: unknown;
  try {
    redispatchUndelivered(store, (target) => {
      calls.push(target.eventId);
      const inner = redispatchUndelivered(store, (innerTarget) => {
        calls.push(`inner:${innerTarget.eventId}`);
        return 'never';
      });
      innerConsidered = inner.considered;
      return 'side-effect';
    });
  } catch (error) {
    caught = error;
  }
  assert.equal(caught instanceof Error, true);
  assert.equal((caught as Error).message.includes('insert boom:evt-insert-throw'), true);
  assert.equal(isPlatformError('OUTBOX_DEDUP_COMMIT_CONFLICT')(caught), false);
  assert.equal(innerConsidered, 1);
  assert.deepEqual(calls, ['evt-insert-throw'], '重入续派在占位期内被抑制，仅一次回调');
  assert.equal(store.outboxDedupFind('evt-insert-throw'), undefined);
  assert.equal(store.outboxEventFind('evt-insert-throw')?.state, 'PENDING');

  // 占位未释放：后续派发仍被抑制，不得重派已发生的副作用。
  const retried = suppressDuplicateDispatch(store, { eventId: 'evt-insert-throw', state: 'PENDING' }, (target) => {
    calls.push(target.eventId);
    return 'again';
  });
  assert.equal(retried.suppressed, true);
  assert.equal(retried.dispatched, false);
  assert.deepEqual(calls, ['evt-insert-throw']);
});

test('thenable 落账抛错：先挂拒绝审计再落账，insert 抛错原样上抛且占位保留不重投', async () => {
  class ThrowAllInsertStore extends InMemoryOutboxDedupStore {
    override outboxDedupInsert(entry: OutboxDedupEntry): boolean {
      throw new Error(`insert boom:${entry.eventId}`);
    }
  }
  const store = new ThrowAllInsertStore({ now: () => T0 });
  const calls: string[] = [];
  let caught: unknown;
  try {
    suppressDuplicateDispatch(store, { eventId: 'evt-thenable-throw', state: 'PENDING' }, () => {
      calls.push('evt-thenable-throw');
      return Promise.reject(new TypeError('thenable raw secret'));
    });
  } catch (error) {
    caught = error;
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(caught instanceof Error, true);
  assert.equal((caught as Error).message.includes('insert boom:evt-thenable-throw'), true);
  assert.equal(isPlatformError('OUTBOX_DISPATCH_ASYNC_UNSUPPORTED')(caught), false);
  const audits = store.asyncRejectionRecords();
  assert.equal(audits.length, 1, 'insert 抛错前已挂审计，拒绝事实不丢');
  assert.equal(audits[0]?.eventId, 'evt-thenable-throw');
  assert.equal(audits[0]?.errorClass, 'TypeError');
  assert.equal(JSON.stringify(audits).includes('thenable raw secret'), false);
  assert.equal(store.outboxDedupFind('evt-thenable-throw'), undefined);

  const retried = suppressDuplicateDispatch(store, { eventId: 'evt-thenable-throw', state: 'PENDING' }, (target) => {
    calls.push(target.eventId);
    return 'again';
  });
  assert.equal(retried.suppressed, true);
  assert.deepEqual(calls, ['evt-thenable-throw'], '落账抛错后占位保留，不得重投异步副作用');
});

test('then getter 抛错：副作用后探测异常保留占位，不释放也不重投', () => {
  const store = new InMemoryOutboxDedupStore({ now: () => T0 });
  const calls: string[] = [];
  const hostileThenable: Record<string, unknown> = {};
  Object.defineProperty(hostileThenable, 'then', {
    get(): never {
      throw new Error('then getter boom');
    },
  });
  let caught: unknown;
  try {
    suppressDuplicateDispatch(store, { eventId: 'evt-getter-throw', state: 'PENDING' }, () => {
      calls.push('evt-getter-throw');
      return hostileThenable as unknown as string;
    });
  } catch (error) {
    caught = error;
  }
  assert.equal(caught instanceof Error, true);
  assert.equal((caught as Error).message.includes('then getter boom'), true);
  assert.equal(store.outboxDedupFind('evt-getter-throw'), undefined);
  const retried = suppressDuplicateDispatch(store, { eventId: 'evt-getter-throw', state: 'PENDING' }, (target) => {
    calls.push(target.eventId);
    return 'again';
  });
  assert.equal(retried.suppressed, true);
  assert.equal(retried.dispatched, false);
  assert.deepEqual(calls, ['evt-getter-throw'], 'then getter 抛错后占位保留，不重投副作用');
});
