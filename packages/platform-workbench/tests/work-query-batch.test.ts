import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchApi as Api } from '../src/api.js';

// The server-side Works query is the one read that pages the whole catalogue, so the delivery
// batch has to survive into the request URL — an empty batch means "no narrowing", not "batch=''".

const fakeFetch = (handler: (url: string, init?: unknown) => { status: number; body: unknown }) =>
  (async (url: string, init?: unknown) => {
    const { status, body } = handler(url, init);
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
  }) as never;

const capturingApi = (seen: string[]): Api => new Api('', fakeFetch((url) => {
  seen.push(url);
  return { status: 200, body: { items: [], nextCursor: null } };
}));

test('the works query carries the chosen batch alongside the other filters', async () => {
  const seen: string[] = [];
  const api = capturingApi(seen);
  await api.queryWorks({ projectId: 'p1', appId: 'listing', batch: 'b-1', state: 'ACTIVE', q: 'contract' });
  assert.equal(seen.length, 1);
  const query = new URLSearchParams(seen[0].slice(seen[0].indexOf('?') + 1));
  assert.equal(query.get('batch'), 'b-1');
  assert.equal(query.get('projectId'), 'p1');
  assert.equal(query.get('appId'), 'listing');
  assert.equal(query.get('state'), 'ACTIVE');
  assert.equal(query.get('q'), 'contract');
  assert.match(seen[0], /^\/api\/works\/query\?/);
});

test('an omitted or empty batch leaves the batch parameter out of the URL', async () => {
  const seen: string[] = [];
  const api = capturingApi(seen);
  await api.queryWorks({ projectId: 'p1' });
  await api.queryWorks({ projectId: 'p1', batch: '' });
  assert.equal(seen.length, 2);
  for (const url of seen) {
    const query = new URLSearchParams(url.slice(url.indexOf('?') + 1));
    assert.equal(query.has('batch'), false);
    assert.equal(query.get('projectId'), 'p1');
  }
});
