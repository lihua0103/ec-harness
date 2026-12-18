import test from 'node:test';
import assert from 'node:assert/strict';
import { createDirectorySyncGuard, fetchDirectorySnapshot, type DirectorySnapshot } from '../src/identity/directory-membership.js';

const snapshot = (at: number): DirectorySnapshot => ({
  source: 'directory', capturedAt: new Date(at).toISOString(), projects: [],
});

test('IDN-03 directory deadline covers a stalled body after successful HTTP headers and permits recovery', async () => {
  let aborted = false;
  const fetchImpl: typeof fetch = async (_url, init) => {
    init!.signal!.addEventListener('abort', () => { aborted = true; });
    // This stream does not implement cancellation. The caller still has to release its sync lock.
    return new Response(new ReadableStream());
  };
  await assert.rejects(fetchDirectorySnapshot('https://example.invalid', { fetchImpl, timeoutMs: 25 }),
    { code: 'DIRECTORY_FETCH_FAILED' });
  assert.equal(aborted, true);
  const body = snapshot(Date.now());
  assert.deepEqual(await fetchDirectorySnapshot('https://example.invalid', {
    fetchImpl: async () => Response.json(body),
  }), body);
  await assert.rejects(fetchDirectorySnapshot('https://example.invalid', {
    fetchImpl: async () => new Response('{'),
  }), { code: 'DIRECTORY_SNAPSHOT_INVALID' });
});

test('IDN-03 directory freshness expires without a timer tick and replay cannot renew the grant', () => {
  let now = 100000;
  const guard = createDirectorySyncGuard(1000, () => now);
  const first = snapshot(now);
  let writes = 0;
  const apply = () => { writes++; };
  assert.equal(guard.current(), false);
  guard.sync(first, apply);
  assert.equal(guard.current(), true);
  now += 5999;
  guard.sync(first, apply);
  assert.equal(guard.current(), true);
  now++;
  assert.equal(guard.current(), false);
  assert.throws(() => guard.sync(first, apply), { code: 'DIRECTORY_SNAPSHOT_INVALID' });
  assert.equal(writes, 2);
  guard.sync(snapshot(now), apply);
  assert.equal(guard.current(), true);
});

test('IDN-03 directory failure, time reversal, future dates and source changes fail closed until a valid sync', () => {
  const now = 100000;
  const guard = createDirectorySyncGuard(5000, () => now);
  let writes = 0;
  const apply = () => { writes++; };
  guard.sync(snapshot(now - 1), apply);
  guard.invalidate();
  assert.equal(guard.current(), false);
  for (const bad of [snapshot(now - 2), snapshot(now + 1), { ...snapshot(now), source: 'other' }]) {
    assert.throws(() => guard.sync(bad, apply), { code: 'DIRECTORY_SNAPSHOT_INVALID' });
    assert.equal(guard.current(), false);
  }
  assert.equal(writes, 1);
  guard.sync(snapshot(now), apply);
  assert.equal(guard.current(), true);
  assert.throws(() => guard.sync(snapshot(now), () => { throw new Error('rollback'); }), /rollback/);
  assert.equal(guard.current(), false);
  guard.sync(snapshot(now), apply);
  assert.equal(guard.current(), true);
});

test('IDN-03 production scheduler must recheck an explicit current grant for the Work creator', async () => {
  const { PlatformControlService } = await import('../src/service.js');
  const prior = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const recheck = (PlatformControlService.prototype as unknown as {
      recheckDispatchAuthorization(record: unknown, principal: unknown): void;
    }).recheckDispatchAuthorization;
    const scheduler = { kind: 'service', actorId: 'service:scheduler' };
    const grant = { subjectId: 'user:owner', projectId: 'p', kind: 'granted', effectiveAt: 1 };
    const run = (events?: typeof grant[]) => recheck.call({
      works: { get: () => ({ createdBy: grant.subjectId, projectId: grant.projectId }) },
      membershipChannel: events && { events: () => events },
      store: { audit() {} },
    }, { workId: 'w', runId: 'r' }, scheduler);
    assert.throws(() => run(), { code: 'ACCESS_REVOKED' });
    assert.throws(() => run([]), { code: 'ACCESS_REVOKED' });
    assert.throws(() => run([{ ...grant, subjectId: scheduler.actorId }]), { code: 'ACCESS_REVOKED' });
    assert.throws(() => run([{ ...grant, projectId: 'elsewhere' }]), { code: 'ACCESS_REVOKED' });
    assert.throws(() => run([{ ...grant, effectiveAt: Date.now() + 60000 }]), { code: 'ACCESS_REVOKED' });
    const revoked = { ...grant, kind: 'revoked', effectiveAt: 2 };
    assert.doesNotThrow(() => run([grant]));
    assert.throws(() => run([grant, revoked]), { code: 'ACCESS_REVOKED' });
    assert.throws(() => run([revoked, { ...grant, effectiveAt: 2 }]), { code: 'ACCESS_REVOKED' });
    assert.doesNotThrow(() => run([revoked, { ...grant, effectiveAt: 3 }]));
  } finally {
    if (prior === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prior;
  }
});
