/** 同步桥慢调用可观测：只记 op/耗时/超时/成败，不记录 SQL 文本、参数或连接串。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncBridge, type SlowBridgeCall } from '../src/pg/pg-sync-bridge.js';

const WORKER_URL = new URL('../src/pg/pg-connection-worker.mjs', import.meta.url);

test('慢调用日志只记录 op 与耗时等元信息，不泄露 SQL 文本或参数', () => {
  const calls: SlowBridgeCall[] = [];
  const bridge = new SyncBridge(WORKER_URL, { slowThresholdMs: 0, onSlowCall: (info) => calls.push(info) });
  try {
    assert.throws(() => bridge.call('query', {
      sql: 'SELECT secret_column FROM secret_table',
      params: ['secret-param'],
    }, 5000));
  } finally {
    bridge.close();
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'query');
  assert.equal(calls[0].ok, false);
  assert.equal(calls[0].timeoutMs, 5000);
  assert.equal(calls[0].timeoutClass, 'oltp');
  assert.equal(calls[0].attempt, 1);
  assert.equal(calls[0].retried, false);
  assert.equal(calls[0].rebuilt, false);
  assert.equal(typeof calls[0].elapsedMs, 'number');
  assert.deepEqual(Object.keys(calls[0]).sort(),
    ['attempt', 'elapsedMs', 'ok', 'op', 'rebuilt', 'retried', 'timeoutClass', 'timeoutMs']);
  const serialized = JSON.stringify(calls[0]);
  assert.equal(serialized.includes('secret_column'), false);
  assert.equal(serialized.includes('secret-param'), false);
});

test('慢调用日志记录 timeoutClass/attempt/retried/rebuilt 指标，且不泄露 SQL 或参数', () => {
  const calls: SlowBridgeCall[] = [];
  const bridge = new SyncBridge(WORKER_URL, { slowThresholdMs: 0, onSlowCall: (info) => calls.push(info) });
  try {
    assert.throws(() => bridge.call('query', {
      sql: 'SELECT secret_column FROM secret_table',
      params: ['secret-param'],
    }, 5000, { timeoutClass: 'long', attempt: 2, retried: true, rebuilt: true }));
  } finally {
    bridge.close();
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].timeoutClass, 'long');
  assert.equal(calls[0].attempt, 2);
  assert.equal(calls[0].retried, true);
  assert.equal(calls[0].rebuilt, true);
  assert.equal(calls[0].timeoutMs, 5000);
  const serialized = JSON.stringify(calls[0]);
  assert.equal(serialized.includes('secret_column'), false);
  assert.equal(serialized.includes('secret-param'), false);
  assert.equal(serialized.includes('postgresql://'), false);
});

test('未超过阈值的调用不写慢调用日志', () => {
  const calls: SlowBridgeCall[] = [];
  const bridge = new SyncBridge(WORKER_URL, { slowThresholdMs: 60_000, onSlowCall: (info) => calls.push(info) });
  try {
    assert.throws(() => bridge.call('query', { sql: 'SELECT 1', params: [] }, 5000));
  } finally {
    bridge.close();
  }
  assert.equal(calls.length, 0);
});
