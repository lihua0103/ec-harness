import test from 'node:test';
import assert from 'node:assert/strict';
import { createRefreshScheduler } from '../src/refresh-scheduler.mjs';

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const flush = () => new Promise((resolve) => setImmediate(resolve));
const idle = (lastSeq) => ({ inFlight: false, queued: false, lastSeq, queuedSeq: null });

test('concurrent requests merge into one fetch in flight plus one queued slot', async () => {
  const gate = deferred();
  const order = [];
  const scheduler = createRefreshScheduler({
    fetcher: async () => { order.push('fetch'); return gate.promise; },
    onApply: ({ seq, payload }) => order.push(['apply', seq, payload]),
    onStale: ({ seq }) => order.push(['stale', seq]),
    onError: () => {},
  });
  scheduler.request();
  scheduler.request();
  scheduler.request();
  assert.deepEqual(scheduler.snapshot(), { inFlight: true, queued: true, lastSeq: 3, queuedSeq: 3 });
  assert.deepEqual(order, ['fetch']);
  gate.resolve({ v: 1 });
  await flush();
  assert.deepEqual(order, ['fetch', ['stale', 1], 'fetch', ['apply', 3, { v: 1 }]]);
  assert.deepEqual(scheduler.snapshot(), idle(3));
});

test('a slow older response arriving late is rejected as stale', async () => {
  const gates = [deferred(), deferred()];
  let calls = 0;
  const applied = [];
  const stale = [];
  const scheduler = createRefreshScheduler({
    fetcher: async () => gates[calls++]?.promise,
    onApply: ({ seq, payload }) => applied.push({ seq, payload }),
    onStale: ({ seq }) => stale.push(seq),
    onError: () => {},
  });
  scheduler.request();
  scheduler.request();
  gates[0].resolve({ v: 'old' });
  await flush();
  assert.deepEqual(applied, []);
  assert.deepEqual(stale, [1]);
  gates[1].resolve({ v: 'new' });
  await flush();
  assert.deepEqual(applied, [{ seq: 2, payload: { v: 'new' } }]);
  assert.deepEqual(stale, [1]);
});

test('the newest response is applied once with its seq and payload', async () => {
  const gate = deferred();
  const applied = [];
  const scheduler = createRefreshScheduler({
    fetcher: () => gate.promise,
    onApply: ({ seq, payload }) => applied.push({ seq, payload }),
    onStale: () => assert.fail('fresh response must not be reported stale'),
    onError: () => {},
  });
  scheduler.request();
  gate.resolve({ runs: ['r1'] });
  await flush();
  assert.deepEqual(applied, [{ seq: 1, payload: { runs: ['r1'] } }]);
  assert.deepEqual(scheduler.snapshot(), idle(1));
});

test('refresh delivery never touches a dirty draft', async () => {
  const gates = [deferred(), deferred()];
  let calls = 0;
  const store = { runs: null, staleSeq: 0 };
  const draft = { text: '未保存的草稿内容', revision: 7, dirty: true };
  const scheduler = createRefreshScheduler({
    fetcher: async () => gates[calls++]?.promise,
    onApply: ({ payload }) => { store.runs = payload.runs; },
    onStale: ({ seq }) => { store.staleSeq = seq; },
    onError: () => {},
  });
  scheduler.request();
  scheduler.request();
  gates[0].resolve({ runs: ['old'] });
  await flush();
  assert.equal(store.staleSeq, 1);
  assert.equal(store.runs, null);
  assert.deepEqual(draft, { text: '未保存的草稿内容', revision: 7, dirty: true });
  gates[1].resolve({ runs: ['new'] });
  await flush();
  assert.deepEqual(store.runs, ['new']);
  assert.deepEqual(draft, { text: '未保存的草稿内容', revision: 7, dirty: true });
});

test('a request made while busy is re-dispatched after busy ends and succeeds', async () => {
  const gates = [deferred(), deferred()];
  let calls = 0;
  const applied = [];
  const scheduler = createRefreshScheduler({
    fetcher: async () => gates[calls++]?.promise,
    onApply: ({ seq, payload }) => applied.push({ seq, payload }),
    onStale: () => {},
    onError: () => {},
  });
  scheduler.request();
  scheduler.request();
  assert.deepEqual(scheduler.snapshot(), { inFlight: true, queued: true, lastSeq: 2, queuedSeq: 2 });
  gates[0].resolve({ v: 'old' });
  await flush();
  assert.deepEqual(scheduler.snapshot(), { inFlight: true, queued: false, lastSeq: 2, queuedSeq: null });
  gates[1].resolve({ v: 'fresh' });
  await flush();
  assert.deepEqual(applied, [{ seq: 2, payload: { v: 'fresh' } }]);
  assert.deepEqual(scheduler.snapshot(), idle(2));
});

test('a rejected fetch reaches onError and the queue still completes', async () => {
  const applied = [];
  const errors = [];
  let calls = 0;
  const scheduler = createRefreshScheduler({
    fetcher: async () => { calls += 1; if (calls === 1) throw new Error('NETWORK_UNAVAILABLE'); return { ok: true }; },
    onApply: ({ seq, payload }) => applied.push({ seq, payload }),
    onStale: () => {},
    onError: ({ seq, error }) => errors.push({ seq, name: error.name, message: error.message }),
  });
  scheduler.request();
  scheduler.request();
  await flush();
  assert.deepEqual(errors, [{ seq: 1, name: 'Error', message: 'NETWORK_UNAVAILABLE' }]);
  assert.deepEqual(applied, [{ seq: 2, payload: { ok: true } }]);
  assert.deepEqual(scheduler.snapshot(), idle(2));
});
