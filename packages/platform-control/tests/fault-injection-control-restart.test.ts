/** D21 (lane I): synthetic control-plane restart slice — GOV-03 / ISO restart reconciliation.
 *
 *  ENGINEERING_VERIFIED only: one SQLite control store is closed and reopened in the same test to
 *  model a supervisor process restart; no target host, service or real worker is involved. What is
 *  proved: startup reconciliation turns every open attempt/run left by the previous process into
 *  UNKNOWN (never SUCCEEDED/FAILED/CANCELLED), the reason names the restart, and nothing is
 *  automatically re-sent — a new dispatch turn sees no QUEUED run and no new attempt row exists.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { PlatformStore } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'user:emp.alpha.01', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:d21-supervisor', kind: 'service' };
const STARTUP: Principal = { actorId: 'service:startup', kind: 'service' };

const expectTimeline = (name: string, actual: string[], expected: string[]): void => {
  assert.deepEqual(
    actual,
    expected,
    `D21 ${name} timeline mismatch\n  expected: ${JSON.stringify(expected, null, 2)}\n  actual:   ${JSON.stringify(actual, null, 2)}`,
  );
  console.log(`[D21 ${name}] ${actual.length} events in order: ${actual.join(' | ')}`);
};

/** First-process double: binds a launch and never settles (the process dies first). */
class HangingExecutor implements RunExecutor {
  readonly kind = 'd21-first-process';
  readonly launches: string[] = [];
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    const launchId = input.launchId ?? `launch-${this.launches.length + 1}`;
    this.launches.push(launchId);
    return { launchId, fencingToken: input.fencingToken ?? this.launches.length };
  }
  async cancel(): Promise<boolean> {
    return false;
  }
}

/** Second-process double: would record any automatic re-send; it must stay empty. */
class RecordingExecutor implements RunExecutor {
  readonly kind = 'd21-second-process';
  readonly launches: string[] = [];
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    const launchId = input.launchId ?? `launch-${this.launches.length + 1}`;
    this.launches.push(launchId);
    return { launchId, fencingToken: input.fencingToken ?? this.launches.length };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

test('D21-RESTART-01: restart reconciliation moves open attempts/runs to UNKNOWN and never re-sends', async () => {
  const root = await mkdtemp(join(tmpdir(), 'd21-restart-'));
  const path = join(root, 'control.sqlite');
  const timeline: string[] = [];
  const first = new HangingExecutor();
  const service1 = new PlatformControlService(path, first, undefined, { requireArtifacts: false });
  const probe = new PlatformStore(path);
  try {
    service1.registerApp(draft(), operator);
    const run = service1.createRun('listing', '1.0.0', { goal: 'restart slice' }, operator);
    const dispatched = await service1.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    timeline.push('process #1: dispatch → STARTING; attempt STARTING');
    assert.equal(probe.runGet(run.runId)!.snapshot.state, 'STARTING');
    assert.equal(probe.attemptGet(dispatched.snapshot.launchId!)!.state, 'STARTING');

    service1.close();
    timeline.push('process #1: stopped (worker outcome never observed)');

    // A second control process opens the same store; startup reconciliation is the deployment's
    // first action (bootstrap: reconcileOnStartup → reconcileOrphans with a service principal).
    const second = new RecordingExecutor();
    const service2 = new PlatformControlService(path, second, undefined, { requireArtifacts: false });
    try {
      timeline.push('process #2: started');
      const reconciled = service2.reconcileOrphans(STARTUP);
      timeline.push(`process #2: reconcileOrphans → failed=${reconciled.failed}`);

      const runAfter = service2.getRun(run.runId, operator);
      const attempts = service2.attempts(run.runId, operator);
      timeline.push(`run → ${runAfter.snapshot.state}; attempt → ${attempts[0].state}`);

      const redispatched = await service2.dispatchQueued(10, supervisor);
      timeline.push(`process #2: dispatchQueued → ${redispatched.length} dispatched; launches=${second.launches.length}`);

      assert.equal(reconciled.failed, 1);
      assert.equal(runAfter.snapshot.state, 'UNKNOWN', 'an unproven in-flight run is UNKNOWN, never SUCCEEDED or FAILED');
      assert.equal(runAfter.snapshot.reason, 'HOST_RESTARTED_RECONCILIATION_REQUIRED');
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].state, 'UNKNOWN');
      assert.equal(attempts[0].detail, 'HOST_RESTARTED_RECONCILIATION_REQUIRED');
      assert.ok(attempts[0].endedAt, 'the open attempt is closed with an end time');
      // Nothing is re-sent automatically: no QUEUED run exists, no new attempt, no executor launch.
      assert.deepEqual(redispatched, []);
      assert.equal(second.launches.length, 0);
      assert.equal(service2.attempts(run.runId, operator).length, 1);

      expectTimeline('control-restart', timeline, [
        'process #1: dispatch → STARTING; attempt STARTING',
        'process #1: stopped (worker outcome never observed)',
        'process #2: started',
        'process #2: reconcileOrphans → failed=1',
        'run → UNKNOWN; attempt → UNKNOWN',
        'process #2: dispatchQueued → 0 dispatched; launches=0',
      ]);
    } finally {
      service2.close();
    }
  } finally {
    probe.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});