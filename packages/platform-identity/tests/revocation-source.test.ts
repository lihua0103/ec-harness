/** Fail-closed revocation transport (prefetch + snapshot): only a fresh-enough snapshot answers;
 *  refresh failures keep the previous snapshot; no snapshot or a stale snapshot is
 *  IDENTITY_REVOCATION_UNREACHABLE, never an implicit "not revoked". */
import test from 'node:test';
import assert from 'node:assert/strict';
import { IdentityError } from '../src/index.ts';
import { createHttpRevocationSource, type RevocationFetch, type RevocationEntry } from '../src/revocation-source.ts';

const ENDPOINT = 'https://revoker.example.test/revocations';
const T0 = Date.parse('2026-12-13T10:00:00Z');
const INPUT = { issuer: 'https://idp.example.test', assertionId: 'assertion-0001', subject: 'employee-001', orgId: 'org-a' };
const code = (thrown: unknown): string => (thrown instanceof IdentityError ? thrown.code : 'NOT_IDENTITY_ERROR');

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });

const harness = () => {
  const urls: string[] = [];
  let clock = T0;
  let respond: () => Response = () => json(200, { revoked: [] as RevocationEntry[] });
  const fetch: RevocationFetch = async (url, init) => {
    urls.push(url);
    void init.signal;
    return respond();
  };
  const handle = createHttpRevocationSource({ url: ENDPOINT, fetch, now: () => clock });
  return { handle, urls, setRespond: (next: () => Response) => { respond = next; }, setClock: (ms: number) => { clock = ms; } };
};

test('revocation source: refresh snapshots the list; assertionId and subject/org hits revoke', async () => {
  const h = harness();
  h.setRespond(() => json(200, {
    revoked: [
      { issuer: INPUT.issuer, assertionId: 'assertion-0001', subject: 'employee-001', orgId: 'org-a' },
      { issuer: INPUT.issuer, subject: 'employee-002', orgId: 'org-a' },
    ],
  }));
  await h.handle.refresh();
  assert.equal(h.handle.source.isRevoked(INPUT), true);
  // An entry that carries an assertionId revokes only that exact assertion, not the subject.
  assert.equal(h.handle.source.isRevoked({ ...INPUT, assertionId: 'assertion-other' }), false);
  // An entry without an assertionId revokes the whole (issuer, subject, orgId) triple.
  assert.equal(h.handle.source.isRevoked({ ...INPUT, assertionId: 'assertion-9999', subject: 'employee-002' }), true);
  assert.equal(h.handle.source.isRevoked({ ...INPUT, assertionId: 'assertion-9999', subject: 'employee-003' }), false);
});

test('revocation source: no snapshot or a stale snapshot is unreachable, never "not revoked"', async () => {
  const h = harness();
  assert.throws(() => h.handle.source.isRevoked(INPUT), (error: unknown) => code(error) === 'IDENTITY_REVOCATION_UNREACHABLE');
  await h.handle.refresh();
  h.setClock(T0 + 15_000); // exactly maxStaleMs: still fresh enough to answer
  assert.equal(h.handle.source.isRevoked(INPUT), false);
  h.setClock(T0 + 15_001);
  assert.throws(() => h.handle.source.isRevoked(INPUT), (error: unknown) => code(error) === 'IDENTITY_REVOCATION_UNREACHABLE');
});

test('revocation source: a failed refresh keeps the previous snapshot untouched', async () => {
  const h = harness();
  h.setRespond(() => json(200, { revoked: [{ ...INPUT, subject: 'employee-001' }] }));
  await h.handle.refresh();
  assert.equal(h.handle.source.isRevoked(INPUT), true);

  h.setRespond(() => json(503, { revoked: [] }));
  await assert.rejects(() => h.handle.refresh(), (error: unknown) => code(error) === 'IDENTITY_REVOCATION_UNREACHABLE');
  assert.equal(h.handle.source.isRevoked(INPUT), true);

  h.setRespond(() => json(200, { revoked: 'yes' })); // 200 but an unusable body
  await assert.rejects(() => h.handle.refresh(), (error: unknown) => code(error) === 'IDENTITY_REVOCATION_UNREACHABLE');
  h.setRespond(() => { throw new Error('ECONNREFUSED'); }); // transport-level failure
  await assert.rejects(() => h.handle.refresh(), (error: unknown) => code(error) === 'IDENTITY_REVOCATION_UNREACHABLE');
  assert.equal(h.handle.source.isRevoked(INPUT), true);
});

test('revocation source: refresh GETs the endpoint; concurrent refreshes share one flight', async () => {
  const h = harness();
  const first = h.handle.refresh();
  const second = h.handle.refresh();
  assert.equal(first, second);
  await first;
  assert.deepEqual(h.urls, [ENDPOINT]);
  h.handle.start(20);
  await new Promise((resolve) => setTimeout(resolve, 80));
  h.handle.stop();
  const afterStart = h.urls.length;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(h.urls.length, afterStart);
  assert.ok(afterStart >= 2); // startup pull plus at least one periodic tick
});
