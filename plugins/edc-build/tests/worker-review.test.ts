/** Synthetic per-run delivery. Only the final guarded service read is stubbed. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkerKnowledgeReader } from '@ec-clinical/platform-knowledge/cordis';
import { digest } from '@ec-clinical/platform-knowledge/schema';
import { reviewMethods } from '../src/review-methods.ts';

const pluginId = 'edc-build';
const context = { pluginId, projectId: 'p1', orgId: 'org', region: 'region' };
const scopes = [{ pluginId, projectIds: ['p1'], orgId: 'org', region: 'region' }];
const ref = { knowledgeId: 'build.rave', contentDigest: 'a'.repeat(64), revision: 1 };
const delivery = { runId: 'job1', context, records: [ref], snapshotDigest: digest({ context, records: [ref] }) };
const record = {
  ...ref, state: 'ACTIVE', pluginId, scope: 'plugin', topics: ['edc-build'],
  method: 'Inspect draft', preconditions: ['initial'], notApplicable: ['final'],
  cardMeta: { appliesTo: { edcFamilies: ['rave'] } }, sources: ['source-hidden'],
};
const result = {
  bind: { snapshotDigest: delivery.snapshotDigest }, items: [record], missingSlots: [], conflicts: [],
};

function fixture(t: TestContext, source: unknown = delivery, response: unknown = result, declared = scopes) {
  const home = mkdtempSync(join(tmpdir(), 'edc-reader-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, 'binding.json');
  const write = (value: unknown) => writeFileSync(path, JSON.stringify(value));
  write(source);
  let calls = 0;
  const reader = createWorkerKnowledgeReader(path, {
    readPinned(bound, input, options) {
      calls++;
      assert.deepEqual(bound, context);
      assert.deepEqual(input, { runId: 'job1', pluginId });
      assert.deepEqual(options?.states, ['ACTIVE']);
      if (response instanceof Error) throw response;
      return response as never;
    },
  }, declared);
  return { write, get: () => reader, calls: () => calls };
}

test('worker only sees the pinned revision and disclosure-safe method fields', (t) => {
  const f = fixture(t);
  for (const task of ['compile', 'reconcile', 'benchmark'] as const) {
    const response = reviewMethods(f.get, task, 'rave');
    assert.equal(response.status, 'PINNED');
    assert.deepEqual(response.items, [{ ...ref, method: record.method, preconditions: ['initial'], notApplicable: ['final'] }]);
    assert.doesNotMatch(JSON.stringify(response), /job1|source-hidden|p1|snapshotDigest/);
  }
  assert.equal(reviewMethods(f.get, 'compile', 'other').status, 'NO_MATCH');
  f.write({ ...delivery, runId: 'job2' });
  assert.equal(reviewMethods(f.get, 'compile', 'rave').status, 'UNAVAILABLE');
  assert.equal(f.calls(), 4);
});

test('no reader, missing scope, wrong project, malformed or expired delivery never reach service', (t) => {
  const expected = { status: 'UNAVAILABLE', fallback: 'NONE', items: [] };
  assert.deepEqual(reviewMethods(() => undefined, 'compile', 'rave'), expected);
  for (const f of [
    fixture(t, delivery, result, []),
    fixture(t, { ...delivery, context: { ...context, projectId: 'p2' } }),
    fixture(t, { ...delivery, context: { ...context, pluginId: 'other' } }),
    fixture(t, { ...delivery, expiresAt: '2000-01-01T00:00:00Z' }),
    fixture(t, { ...delivery, records: null }),
  ]) {
    assert.deepEqual(reviewMethods(f.get, 'compile', 'rave'), expected);
    assert.equal(f.calls(), 0);
  }
});

test('retrieval errors or stale binding return no diagnostic contents or live fallback', (t) => {
  for (const response of [new Error('private'), { ...result, bind: { snapshotDigest: 'stale' } }]) {
    const f = fixture(t, delivery, response);
    assert.deepEqual(reviewMethods(f.get, 'compile', 'rave'), { status: 'UNAVAILABLE', fallback: 'NONE', items: [] });
    assert.equal(f.calls(), 1);
  }
});

test('conflicts, missing slots, pending, revoked, unpinned or wrong-family records are withheld', (t) => {
  for (const change of [
    { conflicts: [{ knowledgeId: 'other', with: ref.knowledgeId }] },
    { conflicts: [{ knowledgeId: ref.knowledgeId, with: 'other' }] },
    { missingSlots: [ref] }, { items: [] },
    ...[{ state: 'CANDIDATE' }, { state: 'REVOKED' }, { scope: 'project', projectId: 'p2' },
      { revision: 2 }, { contentDigest: 'f'.repeat(64) }, { cardMeta: undefined },
      { pluginId: 'dm-dvp' }, { method: 'x'.repeat(4100) }].map((extra) => ({ items: [{ ...record, ...extra }] })),
  ]) {
    const f = fixture(t, delivery, { ...result, ...change });
    const r = reviewMethods(f.get, 'reconcile', 'rave');
    assert.equal(r.status, 'NO_MATCH');
    assert.deepEqual(r.items, []);
  }
});
