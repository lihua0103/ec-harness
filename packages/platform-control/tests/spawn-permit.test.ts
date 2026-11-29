// B02 跨重启 spawn permit：持久许可/消费/撤销/对账证据，证明“从未启动”与“可能已启动”的区分，
// 并且任何结论都不触发自动重派。全部使用合成 app 与合成执行器。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { WorkerNotStartedError } from '../src/registry.js';
import { draft } from './helpers.js';
import type { PlatformStore } from '../src/store.js';
import type { RunRepository } from '../src/runs.js';

const probe = (s: PlatformControlService) => s as unknown as { store: PlatformStore; runs: RunRepository };
const operator = { actorId: 'session:spawn', kind: 'operator' as const };
const supervisor = { actorId: 'service:spawn', kind: 'service' as const };
const code = (wanted: string) => (error: any) => error.code === wanted;

async function fixture(t: any, executor: RunExecutor | null = null) {
  const root = await mkdtemp(join(tmpdir(), 'spawn-permit-'));
  const path = join(root, 'control.sqlite');
  const service = new PlatformControlService(path, executor, undefined, { requireArtifacts: false });
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true }); });
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  return { service, path };
}

/** Simulate the crash window: dispatch transaction committed (intent + attempt + GRANTED permit),
 *  but the dispatcher never reached the executor. No process exists by construction. */
function crashAfterGrant(service: PlatformControlService, runId: string) {
  const { store, runs } = probe(service);
  const run = runs.get(runId);
  const launchId = `worker-${runId}-manual`;
  const fencingToken = run.snapshot.fencingToken + 1;
  store.transaction(() => {
    runs.apply(runId, { type: 'dispatch', launchId, fencingToken }, run.snapshot.revision, 'test:crash');
    store.attemptInsert({
      launchId, runId, fencingToken, state: 'STARTING', startedAt: new Date().toISOString(),
      leaseOwner: 'test:crash', leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    store.spawnPermitGrant({ permitId: launchId, runId, launchId, fencingToken, grantedAt: new Date().toISOString() });
  });
  return launchId;
}

test('spawn permit is granted with the launch intent and consumed before executor entry', async t => {
  let observed: string | undefined;
  let service!: PlatformControlService;
  const executor: RunExecutor = {
    kind: 'synthetic',
    async dispatch(input) {
      observed = probe(service).store.spawnPermit(input.launchId!)?.state;
      return { launchId: input.launchId!, fencingToken: input.fencingToken! };
    },
    async cancel() { return true; },
  };
  ({ service } = await fixture(t, executor));
  const run = service.createRun('listing', '1.0.0', {}, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  assert.equal(observed, 'CONSUMED', 'executor 只能看到已消费的许可');
  const permit = service.spawnPermitStatus(run.runId, operator);
  assert.equal(permit?.state, 'CONSUMED');
  assert.ok(permit?.consumedAt);
});

test('a revoked, unconsumed permit prevents the spawn entirely', async t => {
  let calls = 0;
  let service!: PlatformControlService;
  const executor: RunExecutor = {
    kind: 'synthetic',
    async dispatch(input) { calls++; return { launchId: input.launchId!, fencingToken: input.fencingToken! }; },
    async cancel() { return true; },
  };
  ({ service } = await fixture(t, executor));
  const store = probe(service).store;
  const consume = store.spawnPermitConsume.bind(store);
  // Test double: revoke between the dispatch transaction and the consume CAS.
  store.spawnPermitConsume = (launchId: string, at: string) => {
    store.spawnPermitRevoke(launchId, at, 'SYNTHETIC_PRE_CONSUME_REVOKE');
    return consume(launchId, at);
  };
  const run = service.createRun('listing', '1.0.0', {}, operator);
  await assert.rejects(service.dispatchRun(run.runId, run.snapshot.revision, supervisor), code('RUN_SPAWN_PERMIT_REVOKED'));
  assert.equal(calls, 0, '许可未消费时绝不能调用执行器');
  const latest = probe(service).runs.get(run.runId);
  assert.equal(latest.snapshot.state, 'FAILED');
  const permit = service.spawnPermitStatus(run.runId, operator);
  assert.equal(permit?.state, 'REVOKED');
  assert.equal(probe(service).store.attempts(run.runId)[0].state, 'FAILED');
  assert.ok(probe(service).store.auditList(0, 100).items.some((e) => e.action === 'RUN_SPAWN_PERMIT_NOT_CONSUMED'));
});

test('cancelling a run with an unconsumed permit settles CANCELLED with proof, not a fake kill', async t => {
  const { service } = await fixture(t);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  crashAfterGrant(service, run.runId);
  const latest = probe(service).runs.get(run.runId);
  const cancelled = await service.cancelRun(run.runId, latest.snapshot.revision, operator);
  assert.equal(cancelled.cancelSettled, true);
  assert.equal(cancelled.record.snapshot.state, 'CANCELLED');
  assert.equal(service.spawnPermitStatus(run.runId, operator)?.state, 'REVOKED');
  assert.ok(probe(service).store.auditList(0, 100).items.some((e) => e.action === 'RUN_SPAWN_PERMIT_REVOKED_BY_CANCEL'));
});

test('restart reconciliation with a GRANTED permit proves nothing ever spawned', async t => {
  const { service } = await fixture(t);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  crashAfterGrant(service, run.runId);
  const result = service.reconcileOrphans(supervisor);
  assert.equal(result.failed, 1);
  const latest = probe(service).runs.get(run.runId);
  assert.equal(latest.snapshot.state, 'FAILED', '从未消费许可 → 明确未启动，不是 UNKNOWN');
  assert.equal(service.spawnPermitStatus(run.runId, operator)?.state, 'EXPIRED');
  assert.equal(probe(service).store.attempts(run.runId)[0].state, 'FAILED');
  const audit = probe(service).store.auditList(0, 100).items.find((e) => e.action === 'RUN_SPAWN_NEVER_CONSUMED');
  const details = audit?.details as { outcome?: string; autoRestart?: boolean } | undefined;
  assert.equal(details?.outcome, 'FAILED');
  assert.equal(details?.autoRestart, false);
});

test('a CONSUMED permit with a lost dispatch response stays UNKNOWN and cannot be redispatched', async t => {
  let calls = 0;
  const { service } = await fixture(t, {
    kind: 'lost',
    async dispatch() { calls++; throw new Error('response lost after spawn request'); },
    async cancel() { return false; },
  });
  const run = service.createRun('listing', '1.0.0', {}, operator);
  await assert.rejects(service.dispatchRun(run.runId, run.snapshot.revision, supervisor));
  const latest = probe(service).runs.get(run.runId);
  assert.equal(latest.snapshot.state, 'UNKNOWN');
  assert.equal(service.spawnPermitStatus(run.runId, operator)?.state, 'CONSUMED');
  await assert.rejects(service.dispatchRun(run.runId, latest.snapshot.revision, supervisor));
  assert.equal(calls, 1, '不自动重派');
});

test('a proven not-started refusal leaves an ABORTED permit, not uncertainty', async t => {
  const { service } = await fixture(t, {
    kind: 'refuse',
    async dispatch() { throw new WorkerNotStartedError('SYNTHETIC_REFUSED', 'synthetic pre-spawn refusal'); },
    async cancel() { return true; },
  });
  const run = service.createRun('listing', '1.0.0', {}, operator);
  await assert.rejects(service.dispatchRun(run.runId, run.snapshot.revision, supervisor), code('SYNTHETIC_REFUSED'));
  const latest = probe(service).runs.get(run.runId);
  assert.equal(latest.snapshot.state, 'FAILED');
  assert.equal(service.spawnPermitStatus(run.runId, operator)?.state, 'ABORTED');
  assert.equal(probe(service).store.attempts(run.runId)[0].state, 'FAILED');
});

test('expired lease with a GRANTED permit reconciles as not started, not UNKNOWN', async t => {
  const { service } = await fixture(t);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  const launchId = crashAfterGrant(service, run.runId);
  probe(service).store.attemptUpdate(launchId, 'STARTING', 'synthetic');
  // Force the lease into the past: the supervisor is gone, but the permit proves no spawn.
  probe(service).store.attemptSetLease(launchId, 'test:expired', new Date(Date.now() - 1000).toISOString());
  const result = service.reconcileExpiredLaunches(supervisor);
  assert.equal(result.reconciled, 1);
  assert.equal(probe(service).runs.get(run.runId).snapshot.state, 'FAILED');
  assert.equal(service.spawnPermitStatus(run.runId, operator)?.state, 'EXPIRED');
});