/** D21 (lane I): synthetic resource-conflict slice — one dispatch slot per Run (DP07).
 *
 *  ENGINEERING_VERIFIED only: in-memory doubles, no real worker, no service started. What is
 *  proved: two dispatchers that both saw the same QUEUED run cannot both spawn — the loser is
 *  refused by the persisted dispatch claim (`RUN_DISPATCH_IN_PROGRESS`), not by a timing accident;
 *  the claim is per run, survives a different launch id, is released only by its owner, and an
 *  expired claim can be taken again so a crashed dispatcher cannot strand the run forever.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { PlatformStore } from '../src/store.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'user:emp.delta.01', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:d21-supervisor', kind: 'service' };

const errorCode = (error: unknown): string =>
  error instanceof PlatformError ? error.code : error instanceof Error ? `ERROR:${error.message}` : 'UNKNOWN';

const rejectionCode = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return 'FULFILLED';
  } catch (error) {
    return errorCode(error);
  }
};

const expectTimeline = (name: string, actual: string[], expected: string[]): void => {
  assert.deepEqual(
    actual,
    expected,
    `D21 ${name} timeline mismatch\n  expected: ${JSON.stringify(expected, null, 2)}\n  actual:   ${JSON.stringify(actual, null, 2)}`,
  );
  console.log(`[D21 ${name}] ${actual.length} events in order: ${actual.join(' | ')}`);
};

/** Dispatch takes long enough that the second dispatcher reaches the claim while the first holds it. */
class SlowExecutor implements RunExecutor {
  readonly kind = 'd21-slow';
  readonly launches: string[] = [];
  constructor(private readonly delayMs = 50) {}
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    const launchId = input.launchId ?? `launch-${this.launches.length + 1}`;
    this.launches.push(launchId);
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    return { launchId, fencingToken: input.fencingToken ?? this.launches.length };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

test('D21-CONFLICT-01: concurrent dispatch of one run spawns once; the loser is refused by the dispatch claim', async () => {
  const root = await mkdtemp(join(tmpdir(), 'd21-conflict-'));
  const path = join(root, 'control.sqlite');
  const timeline: string[] = [];
  const executor = new SlowExecutor();
  const service = new PlatformControlService(path, executor, undefined, { requireArtifacts: false });
  const probe = new PlatformStore(path);
  try {
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', { goal: 'conflict slice' }, operator);
    timeline.push('run QUEUED; two dispatchers observe it');

    const outcomes = await Promise.all([
      rejectionCode(service.dispatchRun(run.runId, run.snapshot.revision, supervisor)),
      rejectionCode(service.dispatchRun(run.runId, run.snapshot.revision, supervisor)),
    ]);
    timeline.push(`dispatch outcomes → ${outcomes.slice().sort().join(', ')}`);

    assert.equal(outcomes.filter((code) => code === 'FULFILLED').length, 1);
    assert.deepEqual(outcomes.filter((code) => code !== 'FULFILLED'), ['RUN_DISPATCH_IN_PROGRESS']);
    assert.equal(executor.launches.length, 1, 'the losing dispatcher never spawns');
    assert.equal(service.attempts(run.runId, operator).length, 1, 'only the winner writes a launch attempt');
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'STARTING');

    // Store-level claim semantics: the refusal is the persisted claim, not a coincidence of timing.
    const second = service.createRun('listing', '1.0.0', { goal: 'claim semantics' }, operator);
    const t0 = Date.parse('2026-11-26T00:00:00.000Z');
    const at = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();
    assert.equal(probe.dispatchClaimAcquire(second.runId, 'launch-owner', 1, at(0), 60_000), true);
    timeline.push('claim acquired by launch-owner');
    assert.equal(probe.dispatchClaimAcquire(second.runId, 'launch-intruder', 2, at(0), 60_000), false);
    timeline.push('second claim for the same run refused');
    // Release is owner-scoped: another launch id cannot free the slot.
    probe.dispatchClaimRelease(second.runId, 'launch-intruder');
    assert.equal(probe.dispatchClaimAcquire(second.runId, 'launch-intruder', 2, at(0), 60_000), false);
    timeline.push('release by a non-owner leaves the claim held');
    probe.dispatchClaimRelease(second.runId, 'launch-owner');
    assert.equal(probe.dispatchClaimAcquire(second.runId, 'launch-next', 3, at(0), 60_000), true);
    timeline.push('owner release frees the slot');
    // A claim past its TTL is reclaimable so a crashed dispatcher cannot strand the run forever.
    probe.dispatchClaimRelease(second.runId, 'launch-next');
    assert.equal(probe.dispatchClaimAcquire(second.runId, 'launch-expiry', 4, at(0), 1_000), true);
    timeline.push('short-lived claim acquired');
    assert.equal(probe.dispatchClaimAcquire(second.runId, 'launch-early', 5, at(500), 1_000), false);
    timeline.push('claim still held before its TTL');
    assert.equal(probe.dispatchClaimAcquire(second.runId, 'launch-reclaim', 6, at(2_000), 1_000), true);
    timeline.push('expired claim can be taken again');

    expectTimeline('resource-conflict', timeline, [
      'run QUEUED; two dispatchers observe it',
      'dispatch outcomes → FULFILLED, RUN_DISPATCH_IN_PROGRESS',
      'claim acquired by launch-owner',
      'second claim for the same run refused',
      'release by a non-owner leaves the claim held',
      'owner release frees the slot',
      'short-lived claim acquired',
      'claim still held before its TTL',
      'expired claim can be taken again',
    ]);
  } finally {
    probe.close();
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});