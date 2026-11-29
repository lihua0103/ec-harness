/** D21 (lane I): synthetic missing-exit-evidence slice — GOV-03 "cannot prove exit" variant.
 *
 *  ENGINEERING_VERIFIED only: the executor double reports an outcome WITHOUT exit proof
 *  (`exitProven:false`), the shape a real child-process supervisor returns when it cannot observe
 *  the process tree ending. What is proved: the Run stays UNKNOWN (never FAILED/CANCELLED, never a
 *  fabricated success), the launch attempt is closed UNKNOWN with the unproven reason, an operator
 *  cannot cancel it into "cancelled", reconciliation only accepts genuinely UNKNOWN runs, and a
 *  reconciled UNKNOWN keeps UNKNOWN as its historical fact.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch, type RunOutcome } from '../src/service.js';
import { PlatformStore } from '../src/store.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'user:emp.gamma.01', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:d21-supervisor', kind: 'service' };

const errorCode = (error: unknown): string =>
  error instanceof PlatformError ? error.code : error instanceof Error ? `ERROR:${error.message}` : 'UNKNOWN';

const settle = async (work: () => unknown): Promise<string> => {
  try {
    await work();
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

/** Double that can report an unproven exit, or stay in flight (for the non-UNKNOWN cases). */
class ScriptedExecutor implements RunExecutor {
  readonly kind = 'd21-scripted';
  mode: 'unproven-exit' | 'hang' = 'unproven-exit';
  readonly launches: string[] = [];
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    const launchId = input.launchId ?? `launch-${this.launches.length + 1}`;
    this.launches.push(launchId);
    const base = { launchId, fencingToken: input.fencingToken ?? this.launches.length };
    if (this.mode === 'hang') return base;
    return {
      ...base,
      outcome: Promise.resolve<RunOutcome>({
        status: 'failed',
        error: 'WORKER_EXIT_UNPROVEN',
        exitProven: false,
        cleanedUp: false,
      }),
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const waitForTerminal = async (service: PlatformControlService, runId: string): Promise<string> => {
  for (let attempt = 0; attempt < 400; attempt++) {
    const state = service.getRun(runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return service.getRun(runId, operator).snapshot.state;
};

test('D21-EXIT-01: missing exit proof keeps UNKNOWN, refuses cancel into CANCELLED, and reconciliation rejects non-UNKNOWN runs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'd21-exit-'));
  const path = join(root, 'control.sqlite');
  const timeline: string[] = [];
  const executor = new ScriptedExecutor();
  const service = new PlatformControlService(path, executor, undefined, { requireArtifacts: false });
  const probe = new PlatformStore(path);
  try {
    service.registerApp(draft(), operator);

    const run = service.createRun('listing', '1.0.0', { goal: 'unproven exit' }, operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    timeline.push('dispatch → outcome without exit proof');
    const state = await waitForTerminal(service, run.runId);
    const attempts = service.attempts(run.runId, operator);
    timeline.push(`run → ${state}; attempt → ${attempts[0].state}`);

    const record = service.getRun(run.runId, operator);
    assert.equal(state, 'UNKNOWN');
    assert.match(record.snapshot.reason ?? '', /WORKER_EXIT_UNPROVEN/);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].state, 'UNKNOWN');
    assert.ok(attempts[0].endedAt);

    // An operator cannot turn "we cannot prove it ended" into "we cancelled it".
    const cancelCode = await settle(() =>
      service.cancelRun(run.runId, service.getRun(run.runId, operator).snapshot.revision, operator),
    );
    timeline.push(`cancel(UNKNOWN) → ${cancelCode}`);
    assert.equal(cancelCode, 'RUN_TERMINAL');
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'UNKNOWN');
    assert.equal(probe.runGet(run.runId)!.snapshot.cancelRequested, false, 'no cancel intent may be recorded for an UNKNOWN run');

    // The operator reconciliation API refuses anything that is not UNKNOWN.
    const queued = service.createRun('listing', '1.0.0', { goal: 'queued' }, operator);
    const queuedCode = await settle(() => service.reconcileUnknown(queued.runId, operator));
    timeline.push(`reconcile(QUEUED) → ${queuedCode}`);
    assert.equal(queuedCode, 'RUN_NOT_UNKNOWN');
    assert.equal(service.getRun(queued.runId, operator).snapshot.state, 'QUEUED');

    executor.mode = 'hang';
    const running = service.createRun('listing', '1.0.0', { goal: 'in flight' }, operator);
    const launched = await service.dispatchRun(running.runId, running.snapshot.revision, supervisor);
    assert.ok(launched.snapshot.launchId);
    const runningCode = await settle(() => service.reconcileUnknown(running.runId, operator));
    timeline.push(`reconcile(STARTING) → ${runningCode}`);
    assert.equal(runningCode, 'RUN_NOT_UNKNOWN');
    assert.equal(service.getRun(running.runId, operator).snapshot.state, 'STARTING');

    // Reconciling a genuine UNKNOWN keeps the historical fact; only the workspace reservation ends.
    const reconciled = service.reconcileUnknown(run.runId, operator);
    timeline.push(`reconcile(UNKNOWN) → state stays ${reconciled.snapshot.state}`);
    assert.equal(reconciled.snapshot.state, 'UNKNOWN');
    assert.ok(probe.runGet(run.runId)!.reconciledAt, 'operator reconciliation is a durable timestamp');
    const audit = service.audit(0, 100, operator).items.find((entry) => entry.action === 'RUN_UNKNOWN_RECONCILED');
    assert.ok(audit, 'reconciliation is audited');
    assert.equal(audit.target, run.runId);

    expectTimeline('exit-evidence-missing', timeline, [
      'dispatch → outcome without exit proof',
      'run → UNKNOWN; attempt → UNKNOWN',
      'cancel(UNKNOWN) → RUN_TERMINAL',
      'reconcile(QUEUED) → RUN_NOT_UNKNOWN',
      'reconcile(STARTING) → RUN_NOT_UNKNOWN',
      'reconcile(UNKNOWN) → state stays UNKNOWN',
    ]);
  } finally {
    probe.close();
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});