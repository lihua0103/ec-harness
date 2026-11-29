/** DP07: a run has exactly one dispatch slot. Two dispatchers that both observed QUEUED cannot
 *  both spawn; an ambiguous dispatch failure never releases a run for automatic retry. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';
import type { PlatformStore } from '../src/store.js';

const operator: Principal = { actorId: 'session:dispatch-idempotency', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:dispatch-idempotency', kind: 'service' };

class SlowExecutor implements RunExecutor {
  readonly kind = 'slow';
  launches: string[] = [];
  failures = 0;
  constructor(private readonly failTimes = 0, private readonly delayMs = 50) {}
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    if (this.failures < this.failTimes) {
      this.failures++;
      throw new PlatformError('WORKER_TEMPORARY');
    }
    const launchId = input.launchId ?? `launch-${this.launches.length + 1}`;
    this.launches.push(launchId);
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    return { launchId, fencingToken: input.fencingToken ?? this.launches.length };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const setup = async (executor: SlowExecutor) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-dispatch-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor, undefined, { requireArtifacts: false });
  service.registerApp(draft(), operator);
  return { root, service };
};

const rejectionCode = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return 'FULFILLED';
  } catch (error) {
    return error instanceof PlatformError ? error.code : error instanceof Error ? error.message : 'UNKNOWN';
  }
};

test('DP07: concurrent dispatchers with the same revision spawn exactly one worker', async () => {
  const executor = new SlowExecutor();
  const { root, service } = await setup(executor);
  try {
    const run = service.createRun('listing', '1.0.0', {}, operator);
    const outcomes = await Promise.all([
      rejectionCode(service.dispatchRun(run.runId, run.snapshot.revision, supervisor)),
      rejectionCode(service.dispatchRun(run.runId, run.snapshot.revision, supervisor)),
    ]);
    assert.equal(outcomes.filter((code) => code === 'FULFILLED').length, 1);
    assert.deepEqual(outcomes.filter((code) => code !== 'FULFILLED'), ['RUN_DISPATCH_IN_PROGRESS']);
    assert.equal(executor.launches.length, 1, 'the losing dispatcher must not spawn');
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'STARTING');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('DP07: a bound run cannot be dispatched again even with its current revision', async () => {
  const executor = new SlowExecutor(0, 0);
  const { root, service } = await setup(executor);
  try {
    const run = service.createRun('listing', '1.0.0', {}, operator);
    const bound = await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    assert.equal(await rejectionCode(service.dispatchRun(run.runId, bound.snapshot.revision, supervisor)), 'RUN_DISPATCH_STATE_INVALID');
    assert.equal(executor.launches.length, 1);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('DP07/B02: ambiguous dispatch becomes UNKNOWN without redispatch or new durable work', async () => {
  const executor = new SlowExecutor(1, 0);
  const { root, service } = await setup(executor);
  try {
    const run = service.createRun('listing', '1.0.0', {}, operator);
    assert.equal(await rejectionCode(service.dispatchRun(run.runId, run.snapshot.revision, supervisor)), 'WORKER_TEMPORARY');
    const unknown = service.getRun(run.runId, operator);
    assert.equal(unknown.snapshot.state, 'UNKNOWN');
    const store = (service as unknown as { store: PlatformStore }).store;
    const attempts = store.attempts(run.runId);
    const outbox = store.outboxForRun(run.runId);
    const counts = store.outboxCounts();
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].state, 'UNKNOWN');
    assert.equal(await rejectionCode(service.dispatchRun(run.runId, unknown.snapshot.revision, supervisor)), 'RUN_DISPATCH_STATE_INVALID');
    await service.dispatchOutbox(supervisor);
    assert.equal(executor.failures, 1);
    assert.equal(executor.launches.length, 0, 'no second executor entry after ambiguous failure');
    assert.deepEqual(store.attempts(run.runId), attempts);
    assert.deepEqual(store.outboxForRun(run.runId), outbox);
    assert.deepEqual(store.outboxCounts(), counts);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});