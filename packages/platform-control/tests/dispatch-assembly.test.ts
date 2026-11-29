/** D14: dispatch assembles the worker profile from the plan closure, records the closure digest as
 *  launch evidence, selects a closure-registered executor, refuses mismatched catalogs before any
 *  claim, and rechecks current project/data authorization right before launch. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  type RunExecutor,
  type WorkerAssemblyCatalog,
} from '../src/service.js';
import { resolveWorkerAssembly, type InstalledProvider } from '../src/assembly.js';
import { PlatformError } from '../src/registry.js';
import { AuthorizationError, type Principal } from '../src/policy.js';
import type { AppRecord } from '../src/store.js';
import { draft } from './helpers.js';

/** The registered app's own plan type — the same ExecutionPlan the registry froze. */
type ExecutionPlan = AppRecord['plan'];

const operator: Principal = { actorId: 'session:d14-dispatch', kind: 'operator' };
const serviceActor: Principal = { actorId: 'service:d14-dispatch', kind: 'service' };
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const baseBundles = ['@dsh/base', '@dsh/sdk-app'];

const installedFor = (plan: ExecutionPlan): InstalledProvider[] =>
  plan.capabilities.map((capability) => ({
    pluginId: capability.pluginId,
    pluginVersion: capability.pluginVersion,
    artifactDigest: capability.artifactDigest,
    packageName: `@ec/${capability.capabilityId}`,
    bundles: [`@ec/${capability.capabilityId}`],
  }));

class RecordingExecutor implements RunExecutor {
  readonly kind = 'closure-recording';
  launches: string[] = [];
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    this.launches.push(input.launchId ?? '');
    return { launchId: input.launchId ?? 'launch', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

class ForbiddenExecutor implements RunExecutor {
  readonly kind = 'must-not-run';
  async dispatch(): Promise<never> {
    throw new Error('the constructor executor must never launch when the closure names another');
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

interface Ctx {
  root: string;
  service: PlatformControlService;
  plan: ExecutionPlan;
  workId: string;
}

const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-d14-assembly-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new ForbiddenExecutor());
  const record = service.registerApp(draft('listing'), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 'D14' }, operator);
  return { root, service, plan: record.plan, workId: work.workId };
};

const closureDigestOf = (plan: ExecutionPlan, catalog: WorkerAssemblyCatalog): string =>
  resolveWorkerAssembly({ plan, installed: catalog.installed, baseBundles: catalog.baseBundles }).closureDigest;

test('D14: dispatch selects the executor registered for the closure and records the assembly as launch evidence', async () => {
  const ctx = await setup();
  const recording = new RecordingExecutor();
  const catalog: WorkerAssemblyCatalog = { installed: installedFor(ctx.plan), baseBundles };
  const closureDigest = closureDigestOf(ctx.plan, catalog);
  ctx.service.setWorkerAssemblyCatalog(() => catalog);
  ctx.service.registerExecutor(closureDigest, recording);
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    const dispatched = await ctx.service.dispatchRun(run.runId, run.snapshot.revision, serviceActor);
    assert.equal(dispatched.snapshot.state, 'STARTING');
    assert.equal(recording.launches.length, 1, 'the closure executor launched, not the constructor executor');

    const attempts = ctx.service.attempts(run.runId, operator);
    assert.equal(attempts.length, 1);
    assert.ok(attempts[0].detail?.startsWith('WORKER_ASSEMBLY '), 'launch evidence is bound to the attempt');
    const evidence = JSON.parse(attempts[0].detail!.slice('WORKER_ASSEMBLY '.length)) as {
      closureDigest: string;
      executorDigest: string;
      bundles: string[];
    };
    assert.equal(evidence.closureDigest, closureDigest);
    assert.equal(evidence.executorDigest, closureDigest);
    assert.deepEqual(evidence.bundles, ['@dsh/base', '@dsh/sdk-app', '@ec/listing']);

    const audit = ctx.service.audit(0, 100, operator).items.find((entry) => entry.action === 'RUN_WORKER_ASSEMBLED');
    assert.ok(audit, 'assembly facts are durable in the audit ledger');
    assert.equal(audit.target, run.runId);
  } finally {
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('D14: upgrading an unrelated installed plugin does not move the ownership release or closure digest', async () => {
  const ctx = await setup();
  const recording = new RecordingExecutor();
  const before: WorkerAssemblyCatalog = { installed: installedFor(ctx.plan), baseBundles };
  const closureDigest = closureDigestOf(ctx.plan, before);
  ctx.service.registerExecutor(closureDigest, recording);
  try {
    const first = ctx.service.createWorkRun(ctx.workId, {}, operator);
    ctx.service.setWorkerAssemblyCatalog(() => before);
    await ctx.service.dispatchRun(first.runId, first.snapshot.revision, serviceActor);
    const firstEvidence = JSON.parse(
      ctx.service.attempts(first.runId, operator)[0].detail!.slice('WORKER_ASSEMBLY '.length),
    ) as { closureDigest: string };

    const upgraded: WorkerAssemblyCatalog = {
      installed: [...installedFor(ctx.plan), {
        pluginId: 'plugin-unrelated',
        pluginVersion: '9.9.9',
        artifactDigest: 'f'.repeat(64),
        packageName: '@ec/unrelated',
        bundles: ['@ec/unrelated'],
      }],
      baseBundles,
    };
    ctx.service.setWorkerAssemblyCatalog(() => upgraded);
    const secondWork = ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 'D14-2' },
      operator,
    );
    const second = ctx.service.createWorkRun(secondWork.workId, {}, operator);
    await ctx.service.dispatchRun(second.runId, second.snapshot.revision, serviceActor);
    const secondEvidence = JSON.parse(
      ctx.service.attempts(second.runId, operator)[0].detail!.slice('WORKER_ASSEMBLY '.length),
    ) as { closureDigest: string; bundles: string[] };

    assert.equal(secondEvidence.closureDigest, firstEvidence.closureDigest, 'unrelated upgrades never move the closure');
    assert.ok(!secondEvidence.bundles.includes('@ec/unrelated'));
    assert.equal(ctx.service.getRun(second.runId, operator).releaseDigest, ctx.service.getRun(first.runId, operator).releaseDigest);
  } finally {
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('D14: an artifact mismatch or a missing provider refuses dispatch before any claim', async () => {
  const ctx = await setup();
  try {
    const mismatched: WorkerAssemblyCatalog = {
      installed: [{
        pluginId: 'plugin-listing',
        pluginVersion: '1.0.0',
        artifactDigest: 'c'.repeat(64),
        packageName: '@ec/listing',
        bundles: ['@ec/listing'],
      }],
      baseBundles,
    };
    ctx.service.setWorkerAssemblyCatalog(() => mismatched);
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    await assert.rejects(
      () => ctx.service.dispatchRun(run.runId, run.snapshot.revision, serviceActor),
      isPlatformError('ASSEMBLY_ARTIFACT_MISMATCH'),
    );
    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'QUEUED');
    assert.equal(ctx.service.attempts(run.runId, operator).length, 0);

    ctx.service.setWorkerAssemblyCatalog(() => ({ installed: [], baseBundles }));
    await assert.rejects(
      () => ctx.service.dispatchRun(run.runId, run.snapshot.revision, serviceActor),
      isPlatformError('ASSEMBLY_PROVIDER_MISSING'),
    );
    assert.equal(ctx.service.attempts(run.runId, operator).length, 0);
  } finally {
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('D14: a current-authorization recheck failure refuses dispatch and leaves the Run QUEUED', async () => {
  const ctx = await setup();
  const recording = new RecordingExecutor();
  const catalog: WorkerAssemblyCatalog = { installed: installedFor(ctx.plan), baseBundles };
  ctx.service.setWorkerAssemblyCatalog(() => catalog);
  ctx.service.registerExecutor(closureDigestOf(ctx.plan, catalog), recording);
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    ctx.service.setDispatchAuthorizationRecheck((_principal, context) => {
      if (context.projectId === 'SYN-001') {
        throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', context.projectId);
      }
    });
    await assert.rejects(
      () => ctx.service.dispatchRun(run.runId, run.snapshot.revision, serviceActor),
      (error: unknown) => error instanceof AuthorizationError,
    );
    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'QUEUED');
    assert.equal(ctx.service.attempts(run.runId, operator).length, 0);
    assert.equal(recording.launches.length, 0);
    const denied = ctx.service.audit(0, 100, operator).items
      .find((entry) => entry.action === 'RUN_DISPATCH_AUTHORIZATION_DENIED');
    assert.ok(denied, 'the refusal is audited with the run as its target');
    assert.equal(denied.target, run.runId);

    // The recheck is additive: the same run dispatches once the directory says the member is current.
    ctx.service.setDispatchAuthorizationRecheck(null);
    const dispatched = await ctx.service.dispatchRun(run.runId, run.snapshot.revision, serviceActor);
    assert.equal(dispatched.snapshot.state, 'STARTING');
    assert.equal(recording.launches.length, 1);
  } finally {
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});