/** EL-06 死信与 outbox 去重测试：死信只有受控人工批准才可重放，未批准拒绝、时间流逝不会自动
 *  重放；同一 outbox 事件重放两次只产生一次副作用，第二次记 OUTBOX_DUPLICATE_SUPPRESSED；
 *  续派只补未 DELIVERED 且非死信的事件。全部使用合成标识与可注入时钟。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  DeadLetterLedger,
  InMemoryOutboxDedupStore,
  listDeadLetters,
  recordDeadLetter,
  redispatchUndelivered,
  replayDeadLetter,
  suppressDuplicateDispatch,
  undeliveredOutboxEvents,
  type OutboxEvent,
} from '../src/scheduling/dead-letter.js';

const isPlatformError = (code: string) => (error: unknown): boolean =>
  error instanceof PlatformError && error.code === code;

const T0 = Date.parse('2026-12-22T00:00:00.000Z');

test('死信记录：字段齐全，首次失败时间保留，重复记录更新末次失败与次数', () => {
  let now = T0;
  const ledger = new DeadLetterLedger({ now: () => now });
  const first = recordDeadLetter(ledger, {
    jobId: 'job-dl-1',
    attempts: 3,
    reasonCode: 'MAX_ATTEMPTS_EXCEEDED',
  });
  assert.equal(first.jobId, 'job-dl-1');
  assert.equal(first.attempts, 3);
  assert.equal(first.reasonCode, 'MAX_ATTEMPTS_EXCEEDED');
  assert.equal(first.firstFailedAt, new Date(T0).toISOString());
  assert.equal(first.lastFailedAt, new Date(T0).toISOString());
  assert.equal(first.status, 'PENDING_REPLAY');
  assert.equal(first.approvedBy, null);
  assert.equal(first.replayedAt, null);

  now += 60_000;
  const updated = ledger.recordDeadLetter({
    jobId: 'job-dl-1',
    attempts: 4,
    reasonCode: 'WORKER_TIMEOUT',
  });
  assert.equal(updated.firstFailedAt, new Date(T0).toISOString());
  assert.equal(updated.lastFailedAt, new Date(T0 + 60_000).toISOString());
  assert.equal(updated.attempts, 4);
  assert.equal(updated.reasonCode, 'WORKER_TIMEOUT');
  assert.equal(updated.status, 'PENDING_REPLAY');
  assert.equal(listDeadLetters(ledger).length, 1);
  assert.equal(listDeadLetters(ledger, { status: 'PENDING_REPLAY' }).length, 1);
  assert.equal(listDeadLetters(ledger, { status: 'REPLAYED' }).length, 0);
});

test('死信未批准不得重放：缺 approvedBy 或空串抛 DEAD_LETTER_APPROVAL_REQUIRED，状态保持 PENDING_REPLAY', () => {
  let now = T0;
  const ledger = new DeadLetterLedger({ now: () => now });
  recordDeadLetter(ledger, { jobId: 'job-dl-2', attempts: 2, reasonCode: 'RETRY_EXHAUSTED' });

  assert.throws(
    () => replayDeadLetter(ledger, { jobId: 'job-dl-2' }),
    isPlatformError('DEAD_LETTER_APPROVAL_REQUIRED'),
  );
  assert.throws(
    () => replayDeadLetter(ledger, { jobId: 'job-dl-2', approvedBy: '   ' }),
    isPlatformError('DEAD_LETTER_APPROVAL_REQUIRED'),
  );
  assert.equal(ledger.getDeadLetter('job-dl-2')?.status, 'PENDING_REPLAY');

  // 时间流逝不会自动重放死信：没有任何自动重放路径。
  now += 24 * 60 * 60 * 1000;
  const listed = listDeadLetters(ledger, { status: 'PENDING_REPLAY' });
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.jobId, 'job-dl-2');
  assert.equal(listed[0]?.replayedAt, null);
});

test('死信受控人工批准后只允许 PENDING_REPLAY → REPLAYED 一次，重复重放被拒', () => {
  let now = T0;
  const ledger = new DeadLetterLedger({ now: () => now });
  recordDeadLetter(ledger, { jobId: 'job-dl-3', attempts: 3, reasonCode: 'RETRY_EXHAUSTED' });

  now += 5_000;
  const replayed = replayDeadLetter(ledger, { jobId: 'job-dl-3', approvedBy: '  clinical-dm-lead  ' });
  assert.equal(replayed.status, 'REPLAYED');
  assert.equal(replayed.approvedBy, 'clinical-dm-lead');
  assert.equal(replayed.replayedAt, new Date(T0 + 5_000).toISOString());

  // 已重放的死信不得再次重放（避免重复副作用）。
  assert.throws(
    () => ledger.replayDeadLetter('job-dl-3', { approvedBy: 'clinical-dm-lead' }),
    isPlatformError('DEAD_LETTER_STATE_INVALID'),
  );
  // 未登记的死信。
  assert.throws(
    () => ledger.replayDeadLetter('job-dl-unknown', { approvedBy: 'clinical-dm-lead' }),
    isPlatformError('DEAD_LETTER_NOT_FOUND'),
  );
  // 重放后再产生新死信需重新人工批准。
  const again = ledger.recordDeadLetter({ jobId: 'job-dl-3', attempts: 1, reasonCode: 'RETRY_EXHAUSTED' });
  assert.equal(again.status, 'PENDING_REPLAY');
  assert.equal(again.approvedBy, null);
  assert.equal(again.firstFailedAt, new Date(T0).toISOString());
});

test('outbox 同一事件重放两次只产生一次副作用，第二次记 OUTBOX_DUPLICATE_SUPPRESSED', () => {
  let now = T0;
  const store = new InMemoryOutboxDedupStore({ now: () => now });
  const event: OutboxEvent = {
    eventId: 'evt-dedup-1',
    eventType: 'delivery.receipt.issued',
    aggregateId: 'run-1',
    state: 'PENDING',
  };
  const sideEffects: string[] = [];
  const dispatch = (target: OutboxEvent): string => {
    sideEffects.push(`dispatch:${target.eventId}`);
    return 'run-created';
  };

  const first = suppressDuplicateDispatch(store, event, dispatch);
  assert.equal(first.suppressed, false);
  assert.equal(first.dispatched, true);
  assert.equal(first.result, 'run-created');
  assert.equal(sideEffects.length, 1);

  now += 10_000;
  const second = suppressDuplicateDispatch(store, event, dispatch);
  assert.equal(second.suppressed, true);
  assert.equal(second.dispatched, false);
  assert.equal(second.code, 'OUTBOX_DUPLICATE_SUPPRESSED');
  assert.equal(sideEffects.length, 1, '重复派发不得再生成 run 或通知');

  const suppressions = store.suppressions();
  assert.equal(suppressions.length, 1);
  assert.equal(suppressions[0]?.eventId, 'evt-dedup-1');
  assert.equal(suppressions[0]?.code, 'OUTBOX_DUPLICATE_SUPPRESSED');
  const dedup = store.outboxDedupFind('evt-dedup-1');
  assert.equal(dedup?.suppressionCount, 1);
  assert.equal(dedup?.lastSuppressedAt, new Date(T0 + 10_000).toISOString());

  assert.throws(
    () => suppressDuplicateDispatch(store, { eventId: '  ' }),
    isPlatformError('OUTBOX_EVENT_INVALID'),
  );
});

test('续派只补未 DELIVERED 且非死信事件，已投递事件不被再次派发', () => {
  let now = T0;
  const store = new InMemoryOutboxDedupStore({ now: () => now });
  store.seedOutboxEvent({
    eventId: 'evt-delivered',
    eventType: 'delivery.receipt.issued',
    aggregateId: 'run-1',
    state: 'DELIVERED',
    deliveredAt: new Date(T0 - 1_000).toISOString(),
  });
  store.seedOutboxEvent({
    eventId: 'evt-pending',
    eventType: 'delivery.receipt.issued',
    aggregateId: 'run-2',
    state: 'PENDING',
  });
  store.seedOutboxEvent({
    eventId: 'evt-dead',
    eventType: 'delivery.receipt.issued',
    aggregateId: 'run-3',
    state: 'DEAD_LETTER',
  });

  const candidates = undeliveredOutboxEvents(store).map((event) => event.eventId);
  assert.deepEqual(candidates, ['evt-pending']);

  const dispatched: string[] = [];
  const result = redispatchUndelivered(store, (event) => {
    dispatched.push(event.eventId);
    return event.eventId;
  });
  assert.equal(result.considered, 1);
  assert.equal(result.dispatched, 1);
  assert.equal(result.suppressed, 0);
  assert.deepEqual(dispatched, ['evt-pending']);

  // 成功续派后事件标 DELIVERED；再次续派没有候选，不重复派发。
  assert.equal(store.outboxEventFind('evt-pending')?.state, 'DELIVERED');
  assert.equal(store.outboxEventFind('evt-delivered')?.deliveredAt, new Date(T0 - 1_000).toISOString());
  assert.equal(store.outboxEventFind('evt-dead')?.state, 'DEAD_LETTER');

  now += 1_000;
  const second = redispatchUndelivered(store, (event) => {
    dispatched.push(event.eventId);
  });
  assert.equal(second.considered, 0);
  assert.equal(second.dispatched, 0);
  assert.deepEqual(dispatched, ['evt-pending']);

  // 已记账但未 DELIVERED 的事件续派时只抑制，不重复副作用。
  const store2 = new InMemoryOutboxDedupStore({ now: () => now });
  store2.seedOutboxEvent({ eventId: 'evt-accounted', state: 'PENDING' });
  suppressDuplicateDispatch(store2, { eventId: 'evt-accounted', state: 'PENDING' });
  const calls: string[] = [];
  const suppressed = redispatchUndelivered(store2, (event) => {
    calls.push(event.eventId);
  });
  assert.equal(suppressed.considered, 1);
  assert.equal(suppressed.dispatched, 0);
  assert.equal(suppressed.suppressed, 1);
  assert.equal(suppressed.outcomes[0]?.code, 'OUTBOX_DUPLICATE_SUPPRESSED');
  assert.deepEqual(calls, []);
});
