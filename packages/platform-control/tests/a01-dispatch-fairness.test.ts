import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { outboxBackoffMs } from '../src/scheduling/dispatch-outbox-settlement.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:a01-fairness', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:a01-fairness', kind: 'service' };

class CountingExecutor implements RunExecutor {
  readonly kind = 'counting';
  launches: string[] = [];
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    const launchId = input.launchId ?? `launch-${this.launches.length + 1}`;
    this.launches.push(launchId);
    return { launchId, fencingToken: input.fencingToken ?? this.launches.length };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

// service.ts keeps its outbox retry constants module-private (OUTBOX_RETRY_BASE_MS /
// OUTBOX_RETRY_MAX_MS); the W3 park reuses them through the shared outboxBackoffMs. Mirrored
// here so the exact-backoff assertion computes with the same shape instead of guessing.
const OUTBOX_RETRY_BASE_MS = 15 * 1000;
const OUTBOX_RETRY_MAX_MS = 10 * 60 * 1000;

// A01-FIX W3: a queued run whose own frozen bundle has no registered executor must park
// atomically — the claimed attempt is refunded, the reason is kept verbatim on the outbox
// row, next_attempt_at moves back so healthier queued messages go first, and the run is
// processed exactly once once the executor becomes available.
test('a missing bundle executor parks behind healthier messages, refunds the attempt and resumes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-a01-fairness-'));
  const executor = new CountingExecutor();
  // No default executor on purpose: dispatch resolves each app by its own frozen
  // app.plan.runtimeBundleDigest with no fallback, so "one missing, one healthy" requires
  // two registered releases carrying two DIFFERENT valid digests — one shared digest would
  // make the two runs resolve identically.
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  try {
    const healthyDraft = draft(); // factory contract: runtimeBundleDigest is the top-level plan field
    const healthyDigest = healthyDraft.runtimeBundleDigest;
    const blockedDigest = 'c'.repeat(64); // distinct, equally valid 64-hex bundle digest
    service.registerApp(healthyDraft, operator);
    const blockedDraft = { ...draft('listing-blocked'), runtimeBundleDigest: blockedDigest };
    service.registerApp(blockedDraft, operator);
    // Only the healthy bundle has an executor so far; the blocked plan misses and the W3
    // branch is what has to handle its run.
    service.registerExecutor(healthyDigest, executor);

    // First in line: the blocked plan's run is enqueued before the healthy one, and both
    // messages are due at the same explicit tick. The claim orders by next_attempt_at then
    // created_at, so the 2ms spacing keeps "earlier" a fact instead of a same-millisecond
    // tie.
    const blockedRun = service.createRun('listing-blocked', '1.0.0', {}, operator);
    await new Promise((resolve) => setTimeout(resolve, 2));
    const healthyRun = service.createRun('listing', '1.0.0', {}, operator);
    const firstTick = new Date(Date.now() + 60_000);

    const blocked = await service.dispatchOutbox(supervisor, { limit: 1, now: firstTick });
    assert.equal(blocked.claimed, 1);
    assert.equal(blocked.dispatched, 0);
    assert.equal(blocked.noExecutor, 1);
    const parked = service.outboxForRun(blockedRun.runId, operator);
    assert.equal(parked?.state, 'PENDING');
    assert.equal(parked?.attempts, 0, 'the claimed attempt is refunded');
    const reason = parked?.lastError ?? '';
    const missingDigest = /^EXECUTOR_UNAVAILABLE: bundle ([0-9a-f]{64})$/.exec(reason)?.[1] ?? '';
    assert.equal(
      missingDigest,
      blockedDigest,
      'the park reason keeps the blocked plan’s own resolved bundle digest verbatim',
    );
    assert.notEqual(missingDigest, healthyDigest, 'the two plans resolve different bundles — no shared digest');
    const parkBackoffMs = outboxBackoffMs(1, OUTBOX_RETRY_BASE_MS, OUTBOX_RETRY_MAX_MS);
    assert.equal(parkBackoffMs, OUTBOX_RETRY_BASE_MS, 'the first miss waits exactly one base step (claim counted attempts=1)');
    const parkDueAt = new Date(firstTick.getTime() + parkBackoffMs).toISOString();
    assert.equal(parked?.nextAttemptAt, parkDueAt, 'next_attempt_at moves back by exactly the first-miss backoff');

    // A tick strictly before the parked row is due again: the later, healthy message goes
    // first — the queue head does not block on its missing executor.
    const healthyTick = new Date(firstTick.getTime() + parkBackoffMs - 1000);
    const healthy = await service.dispatchOutbox(supervisor, { limit: 1, now: healthyTick });
    assert.equal(healthy.claimed, 1);
    assert.equal(healthy.dispatched, 1);
    assert.equal(healthy.noExecutor, 0);
    assert.equal(executor.launches.length, 1);
    assert.equal(service.outboxForRun(healthyRun.runId, operator)?.state, 'DONE');
    assert.notEqual(
      service.outboxForRun(blockedRun.runId, operator)?.messageId,
      service.outboxForRun(healthyRun.runId, operator)?.messageId,
      'each run keeps its own single dispatch message',
    );
    // The parked row is untouched: still parked at the same exact instant, attempt refunded.
    const stillParked = service.outboxForRun(blockedRun.runId, operator);
    assert.equal(stillParked?.state, 'PENDING');
    assert.equal(stillParked?.attempts, 0);
    assert.equal(stillParked?.nextAttemptAt, parkDueAt);

    // Recovery has not happened yet (executor unregistered, deferral not elapsed): the
    // parked run is not dispatched early even though it is the only queued message left.
    const tooEarly = await service.dispatchOutbox(supervisor, { limit: 1, now: healthyTick });
    assert.equal(tooEarly.claimed, 0);
    assert.equal(executor.launches.length, 1, 'the parked run is not dispatched before its executor exists and its deferral elapses');

    // Once the missing executor is registered and the deferral has elapsed, the parked run
    // is dispatched exactly once — no replay, no duplicate settlement.
    service.registerExecutor(blockedDigest, executor);
    const resumeAt = new Date(Date.parse(parkDueAt) + 1000);
    const resumed = await service.dispatchOutbox(supervisor, { limit: 1, now: resumeAt });
    assert.equal(resumed.claimed, 1);
    assert.equal(resumed.dispatched, 1);
    assert.equal(resumed.noExecutor, 0);
    assert.equal(executor.launches.length, 2, 'each queued run is dispatched exactly once');
    assert.equal(new Set(executor.launches).size, 2, 'launches stay distinct — no replay');
    const settled = service.outboxForRun(blockedRun.runId, operator);
    assert.equal(settled?.state, 'DONE');
    assert.equal(settled?.attempts, 1);
    const afterResume = await service.dispatchOutbox(supervisor, { limit: 1, now: new Date(resumeAt.getTime() + 1000) });
    assert.equal(afterResume.claimed, 0, 'the resumed run is not replayed');
    assert.equal(executor.launches.length, 2);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
