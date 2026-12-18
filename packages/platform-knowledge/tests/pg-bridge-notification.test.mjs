// Real worker and MessagePort, synthetic pg driver. No database/network and no latency threshold.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgWorkerBridge } from '../lib/pg/index.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-notification-'));
  const file = join(root, 'synthetic-client.cjs');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(file, `
    const {workerData} = require('node:worker_threads');
    const signal = new Int32Array(workerData.shared);
    exports.Client = class {
      async connect() {}
      async query(sql, params) {
        if (sql === 'fail') throw Object.assign(new Error('test'), {code: '22012'});
        if (sql === 'exit') process.exit(0);
        if (sql === 'hang') return new Promise(() => {});
        return {rows: [{echo:params[0], priorReplies:Atomics.load(signal, 0)}], rowCount:1, command:'SELECT'};
      }
    };
  `);
  const bridge = new PgWorkerBridge(file, 'synthetic');
  t.after(() => bridge.close());
  return bridge;
}

test('each worker posts a distinct reply signal for successful and failed requests', t => {
  const a = fixture(t);
  const b = fixture(t);
  // The worker sees the counter after the preceding post, even when the client read before notify.
  const query = (client, n) => client.call('query', { sql: 'echo', params: [n] }).rows;
  for (let n = 1; n <= 16; n++) {
    assert.deepEqual(query(a, n), [{echo:n, priorReplies:n}]);
    assert.throws(() => b.call('query', {sql:'fail'}), { code:'22012' });
    assert.deepEqual(query(b, -n), [{echo:-n, priorReplies:2*n}]);
  }
});

test('worker exit during synchronous call reports death, not a timeout', t => {
  const bridge = fixture(t);
  assert.throws(() => bridge.call('query', {sql:'exit'}, 5000), { code:'PG_BRIDGE_DEAD' });
  assert.throws(() => bridge.call('query', {sql:'echo'}), { code:'PG_BRIDGE_DEAD' });
});

test('an unresponsive worker still times out and cannot service a later call', t => {
  const bridge = fixture(t);
  assert.throws(() => bridge.call('query', {sql:'hang'}, 100), { code:'PG_BRIDGE_TIMEOUT' });
  assert.throws(() => bridge.call('query', {sql:'echo'}), { code:'PG_BRIDGE_DEAD' });
});
