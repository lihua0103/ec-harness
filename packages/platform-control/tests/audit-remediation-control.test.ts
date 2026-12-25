import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { draft } from './helpers.js';
import type { PlatformStore } from '../src/store.js';
import type { RunRepository } from '../src/runs.js';
import { resolveWorkerAssembly } from '../src/assembly.js';
// Test-only observation of persisted state after authorization has intentionally been denied.
const probe = (s: PlatformControlService) => s as unknown as { store: PlatformStore; runs: RunRepository };

const operator = { actorId: 'session:audit', kind: 'operator' as const };
const supervisor = { actorId: 'service:audit', kind: 'service' as const };
async function fixture(t: any, executor: RunExecutor | null = null, approval = false) {
  const root = await mkdtemp(join(tmpdir(), 'audit-control-'));
  const path = join(root, 'control.sqlite');
  const service = new PlatformControlService(path, executor, undefined, { requireArtifacts: false, requireModelApproval: approval });
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true }); });
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  return { service, path };
}
const code = (wanted: string) => (error: any) => error.code === wanted;

test('B01 cancel and retry authorize server-owned project before terminal checks or effects', async t => {
  const { service } = await fixture(t);
  const work = service.createWork({ projectId: 'SYN-A', appId: 'listing', appVersion: '1.0.0', title: 'synthetic' }, operator);
  const run = service.createWorkRun(work.workId, {}, operator);
  const before = probe(service).store.runCounts();
  service.setPolicy({ authorize(_p, _a, resource) { if (resource?.projectId === 'SYN-A') throw Object.assign(new Error('denied'), { code: 'DENIED' }); } });
  await assert.rejects(service.cancelRun(run.runId, run.snapshot.revision, operator), code('DENIED'));
  assert.throws(() => service.retryRun(run.runId, operator), code('DENIED'));
  assert.deepEqual(probe(service).store.runCounts(), before);
  assert.equal(probe(service).store.attempts(run.runId).length, 0);
  assert.deepEqual(probe(service).runs.get(run.runId).snapshot, run.snapshot);
});

test('B02 launch intent is bound before executor entry and synchronous started is retained', async t => {
  let service: PlatformControlService;
  const executor: RunExecutor = { kind: 'synthetic', async dispatch(input) {
    const persisted = probe(service).runs.get(input.run.runId);
    assert.equal(persisted.snapshot.state, 'STARTING');
    assert.equal(persisted.snapshot.launchId, input.launchId);
    assert.equal(probe(service).store.attempts(input.run.runId).length, 1);
    input.onStarted?.();
    return { launchId: input.launchId!, fencingToken: input.fencingToken! };
  }, async cancel() { return false; } };
  ({ service } = await fixture(t, executor));
  const run = service.createRun('listing', '1.0.0', {}, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  assert.equal(probe(service).runs.get(run.runId).snapshot.state, 'RUNNING');
});

test('B02 lost dispatch response becomes UNKNOWN and cannot be automatically redispatched', async t => {
  let calls = 0;
  const { service } = await fixture(t, { kind: 'lost', async dispatch() { calls++; throw new Error('response lost'); }, async cancel() { return false; } });
  const run = service.createRun('listing', '1.0.0', {}, operator);
  await assert.rejects(service.dispatchRun(run.runId, run.snapshot.revision, supervisor));
  const latest = probe(service).runs.get(run.runId);
  assert.equal(latest.snapshot.state, 'UNKNOWN');
  assert.equal(probe(service).store.attempts(run.runId)[0].state, 'UNKNOWN');
  await assert.rejects(service.dispatchRun(run.runId, latest.snapshot.revision, supervisor));
  assert.equal(calls, 1);
});

test('B02 cancel during pending startup is not falsely settled', async t => {
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { service } = await fixture(t, { kind: 'pending', async dispatch(input) { entered(); await gate; return { launchId: input.launchId!, fencingToken: input.fencingToken! }; }, async cancel() { return false; } });
  const run = service.createRun('listing', '1.0.0', {}, operator);
  const pending = service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  await started;
  try {
    const latest = probe(service).runs.get(run.runId);
    const cancelled = await service.cancelRun(run.runId, latest.snapshot.revision, operator);
    assert.equal(cancelled.cancelSettled, false);
    assert.notEqual(cancelled.record.snapshot.state, 'CANCELLED');
    assert.equal(cancelled.record.snapshot.cancelRequested, true);
  } finally { release(); await pending.catch(() => {}); }
});

test('B04 retry and queued dispatch recheck revoked original model approval', async t => {
  let calls = 0;
  const { service } = await fixture(t, { kind: 'model', async dispatch(input) { calls++; return { launchId: input.launchId!, fencingToken: input.fencingToken! }; }, async cancel() { return true; } }, true);
  service.registerModelCatalog({ catalogId: 'synthetic', runtimeBundleDigest: 'b'.repeat(64), defaultSelectionId: 'model.flash', entries: [{ selectionId: 'model.flash', provider: 'deepseek-official', model: 'deepseek-flash', displayName: 'Flash', adapter: 'dsh-llm-deepseek', enabled: true, verification: 'provider-declared', parameters: {} }] }, operator);
  service.approveModel({ selectionId: 'model.flash' }, operator);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  await service.cancelRun(run.runId, run.snapshot.revision, operator);
  const queued = service.createRun('listing', '1.0.0', {}, operator);
  service.revokeModelApproval('model.flash', 'synthetic revocation', operator);
  const before = probe(service).store.runCounts();
  assert.throws(() => service.retryRun(run.runId, operator), code('MODEL_APPROVAL_REQUIRED'));
  await assert.rejects(service.dispatchRun(queued.runId, queued.snapshot.revision, supervisor), code('MODEL_APPROVAL_REQUIRED'));
  assert.deepEqual(probe(service).store.runCounts(), before);
  assert.equal(probe(service).store.attempts(queued.runId).length, 0);
  assert.equal(calls, 0);
});

test('ADR-0005 D2 learning cases carry identifiers only; unshaped payloads never persist', async t => {
  const { service } = await fixture(t, { kind: 'sensitive-outcome', async dispatch(i) {
    // Synthetic already-cleaned failure: this fixture proves a fully torn-down launch domain so the
    // run may reach a diagnostic terminal state; the audit assertion below stays about learning content.
    return { launchId: i.launchId!, fencingToken: i.fencingToken!, outcome: Promise.resolve({ status: 'failed' as const, error: 'SYNTHETIC_SENSITIVE_MARKER', exitProven: true, cleanedUp: true }) };
  }, async cancel() { return false; } });
  let deliveries = 0;
  // The capture channel is open again (ADR-0005 L-A): the sink accepts events and reports an outcome.
  service.setKnowledgeCaptureSink(() => { deliveries++; return { outcome: 'PENDING_ANALYSIS' }; });
  const run = service.createRun('listing', '1.0.0', {}, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(service.getRun(run.runId, operator).snapshot.state, 'FAILED');
  // A run without a bound knowledge plugin opens no case: nothing is delivered or queued.
  const drained = await service.drainKnowledgeCaptureOutbox();
  assert.deepEqual(drained, { claimed: 0, done: 0, retried: 0, dead: 0 });
  assert.equal(deliveries, 0);
  // The error message of the failed run (SYNTHETIC_SENSITIVE_MARKER) never reaches the experience side.
  // C-34: outbox status reads are a metrics.read observation; read them with an authorized principal.
  assert.deepEqual(service.knowledgeCaptureOutboxStatus(operator), {});
  // L01-A #5: an unshaped payload is refused before persistence — at the service and at the store boundary.
  assert.throws(
    () => probe(service).store.knowledgeOutboxEnqueue('learning-case', 'synthetic', { text: 'SYNTHETIC_SENSITIVE_MARKER' }, new Date().toISOString()),
    code('KNOWLEDGE_CASE_PAYLOAD_INVALID'),
  );
  assert.throws(
    () => probe(service).store.knowledgeOutboxEnqueue('learning-case', 'synthetic', { eventId: 'e', contributor: 'platform-control', projectionVersion: 'l01-case/1', kind: 'run.failed', runId: 'r', pluginId: 'p', note: 'SYNTHETIC_SENSITIVE_MARKER' }, new Date().toISOString()),
    code('KNOWLEDGE_CASE_PAYLOAD_INVALID'),
  );
  assert.deepEqual(service.knowledgeCaptureOutboxStatus(operator), {});
  // Replay stays an operator reconciliation action: a service principal is still not allowed to run it.
  assert.throws(() => service.replayKnowledgeCaptureDeadLetters(supervisor), code('PLATFORM_AUTHORIZATION_DENIED'));
  assert.deepEqual(service.replayKnowledgeCaptureDeadLetters(operator), { replayed: 0 });
});

for (const viaOutbox of [false, true]) test(`B03 closure ownership survives restart, outbox=${viaOutbox}`, async t => {
  let rightCancels = 0, wrongCancels = 0;
  const fallback: RunExecutor = { kind: 'fallback', async dispatch() { throw new Error('wrong dispatch'); }, async cancel() { wrongCancels++; return true; } };
  const actual: RunExecutor = { kind: 'closure', async dispatch(i) { return { launchId: i.launchId!, fencingToken: i.fencingToken! }; }, async cancel() { rightCancels++; return true; } };
  const { service, path } = await fixture(t, viaOutbox ? null : fallback);
  const app = service.registerApp(draft('other'), operator);
  const catalog = { installed: app.plan.capabilities.map(c => ({ pluginId: c.pluginId, pluginVersion: c.pluginVersion, artifactDigest: c.artifactDigest, packageName: '@synthetic/listing', bundles: ['@synthetic/listing'] })), baseBundles: ['@dsh/base', '@dsh/sdk-app'] };
  const digest = resolveWorkerAssembly({ plan: app.plan, ...catalog }).closureDigest;
  service.setWorkerAssemblyCatalog(() => catalog);
  service.registerExecutor(digest, actual);
  const run = service.createRun('other', '1.0.0', {}, operator);
  if (viaOutbox) assert.equal((await service.dispatchOutbox(supervisor)).dispatched, 1);
  else await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  service.close();
  const reopened = new PlatformControlService(path, fallback);
  try {
    reopened.registerExecutor(digest, actual);
    const current = reopened.getRun(run.runId, operator);
    const result = await reopened.cancelRun(run.runId, current.snapshot.revision, operator);
    assert.equal(result.cancelSettled, true);
    assert.equal(rightCancels, 1);
    assert.equal(wrongCancels, 0);
  } finally { reopened.close(); }
});

test('B02 executor.cancel that never resolves times out without falsely settling', async t => {
  const root = await mkdtemp(join(tmpdir(), 'audit-control-'));
  const path = join(root, 'control.sqlite');
  const hanging: RunExecutor = { kind: 'hang', async dispatch(i) { return { launchId: i.launchId!, fencingToken: i.fencingToken! }; }, async cancel() { return new Promise<boolean>(() => {}); } };
  const service = new PlatformControlService(path, hanging, undefined, { requireArtifacts: false, cancelTimeoutMs: 50 });
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true }); });
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  const current = service.getRun(run.runId, operator);
  const started = Date.now();
  const result = await service.cancelRun(run.runId, current.snapshot.revision, operator);
  const elapsed = Date.now() - started;
  assert.equal(result.cancelSettled, false);
  assert.notEqual(result.record.snapshot.state, 'CANCELLED');
  assert.ok(elapsed < 2000, `cancel should return promptly, took ${elapsed}ms`);
  const audits = probe(service).store.auditRowsAfter(0, 1000).map((r: any) => r.action);
  assert.ok(audits.includes('RUN_CANCEL_TIMEOUT'), `expected RUN_CANCEL_TIMEOUT, got ${audits.join(',')}`);
});

test('B03 default executor identity is per-instance; a same-kind restart does not inherit ownership', async t => {
  const first: RunExecutor = { kind: 'defaultish', async dispatch(i) { return { launchId: i.launchId!, fencingToken: i.fencingToken! }; }, async cancel() { return true; } };
  const { service, path } = await fixture(t, first);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  const current = service.getRun(run.runId, operator);
  service.close();
  // Restart with a NEW same-kind default executor: it must NOT claim the old launch.
  const second: RunExecutor = { kind: 'defaultish', async dispatch() { throw new Error('wrong dispatch'); }, async cancel() { throw new Error('wrong cancel'); } };
  const reopened = new PlatformControlService(path, second);
  try {
    const result = await reopened.cancelRun(run.runId, current.snapshot.revision, operator);
    assert.equal(result.cancelSettled, false);
    const audits = probe(reopened).store.auditRowsAfter(0, 1000).map((r: any) => r.action);
    assert.ok(audits.includes('RUN_CANCEL_OWNER_UNAVAILABLE'), `expected OWNER_UNAVAILABLE, got ${audits.join(',')}`);
  } finally { reopened.close(); }
});

test('B03 attempt without executorKey does not fall back to the default executor', async t => {
  const executor: RunExecutor = { kind: 'legacy', async dispatch(i) { return { launchId: i.launchId!, fencingToken: i.fencingToken! }; }, async cancel() { return true; } };
  const { service } = await fixture(t, executor);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  const attempt = probe(service).store.attempts(run.runId)[0];
  assert.ok(attempt.executorKey, 'new launches must persist executorKey');
  // Simulate a legacy attempt row with no executorKey directly in the store.
  (probe(service).store as any).db.prepare('UPDATE launch_attempts SET executor_key=NULL WHERE launch_id=?').run(attempt.launchId);
  const current = service.getRun(run.runId, operator);
  const result = await service.cancelRun(run.runId, current.snapshot.revision, operator);
  assert.equal(result.cancelSettled, false);
});
