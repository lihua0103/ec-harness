/** D21 (lane I): synthetic short-lived-credential expiry slice — GOV-03 "credential expiry" variant.
 *
 *  ENGINEERING_VERIFIED only: the credential source is a test double with a stand-in clock; no real
 *  STS/model-gateway token is issued or read. What is proved here is the worker entrance's dispatch
 *  gate: an already-expired lease is refused before any child process exists, and the TTL check is
 *  the discriminator (the same lease shape passes the expiry gate when the clock has not advanced,
 *  and only then reaches the env-allowlist gate). The Run stays QUEUED for a legitimate retry; the
 *  launch attempt is recorded FAILED; no workspace marker is written because no worker ran.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { ChildProcessWorkerExecutor } from '../src/child-worker.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import type { WorkerConfig } from '../src/worker.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'user:emp.beta.01', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:d21-supervisor', kind: 'service' };
const TTL_MS = 60_000;
const CREDENTIAL_ENV = 'D21_RUN_TOKEN';
/** Marker the fake runner writes on its first line; its absence proves no child was spawned. */
const SPAWN_MARKER = 'spawned.txt';

const RUNNER = `import { writeFile } from 'node:fs/promises';
await writeFile('${SPAWN_MARKER}', 'spawned');
process.exit(0);
`;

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

interface Ctx {
  root: string;
  workspace: string;
  service: PlatformControlService;
  /** Stand-in clock: the issue time fed to the credential source. Advancing it by the TTL models
   *  a lease that was minted one TTL ago. */
  clock: { now: number };
  allowlist: string[];
}

const setup = async (allowlist: string[], issuedAt: number): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'd21-credential-'));
  const workspace = join(root, 'work');
  const dshHome = join(root, 'worker-home');
  await mkdir(workspace, { recursive: true });
  await mkdir(dshHome, { recursive: true });
  const runnerPath = join(root, 'runner.mjs');
  await writeFile(runnerPath, RUNNER);
  const clock = { now: issuedAt };
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  service.setExecutor(
    new ChildProcessWorkerExecutor({
      profile: 'synthetic',
      dshHome,
      workspace,
      runtimeBundleDigest: 'b'.repeat(64),
      runnerPath,
      mode: 'child-process',
      envAllowlist: allowlist,
      developmentDouble: true,
      timeoutMs: 5000,
      // Same lease body in every case: only the stand-in clock differs.
      credentialSource: {
        resolve: () => ({ values: { [CREDENTIAL_ENV]: 'synthetic-run-token' }, expiresAt: clock.now + TTL_MS }),
      },
    } as WorkerConfig),
  );
  service.registerApp(draft(), operator);
  return { root, workspace, service, clock, allowlist };
};

const dispatch = async (ctx: Ctx, issuedAt: number): Promise<{ runId: string; code: string; launchId: string | undefined }> => {
  const run = ctx.service.createRun('listing', '1.0.0', { goal: 'credential expiry slice' }, operator);
  // Pre-create the run workspace so a spawned child would find a valid cwd and could write its
  // marker — otherwise a missing directory would make "no marker" prove nothing about spawning.
  await mkdir(join(ctx.workspace, run.runId), { recursive: true });
  ctx.clock.now = issuedAt;
  const code = await rejectionCode(ctx.service.dispatchRun(run.runId, run.snapshot.revision, supervisor));
  const attempts = ctx.service.attempts(run.runId, operator);
  return { runId: run.runId, code, launchId: attempts[0]?.launchId };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
};

test('D21-CRED-01: a lease whose TTL has elapsed is refused before spawn and settles as a diagnostic failure', async () => {
  const now = Date.now();
  const ctx = await setup([CREDENTIAL_ENV], now - TTL_MS);
  const timeline: string[] = [];
  try {
    const { runId, code } = await dispatch(ctx, now - TTL_MS);
    timeline.push('lease resolved from clock (issued one TTL ago)');
    timeline.push(`dispatch → ${code}`);
    const run = ctx.service.getRun(runId, operator);
    const attempts = ctx.service.attempts(runId, operator);
    timeline.push(`run → ${run.snapshot.state}; attempt → ${attempts[0].state}`);
    const marker = await markerExists(join(ctx.workspace, runId, SPAWN_MARKER));

    assert.equal(code, 'WORKER_CREDENTIAL_EXPIRED');
    // Provable pre-spawn refusal: diagnostic terminal failure, never an automatic retry.
    assert.equal(run.snapshot.state, 'FAILED');
    assert.match(run.snapshot.reason ?? '', /WORKER_LAUNCH_NOT_STARTED:WORKER_CREDENTIAL_EXPIRED/);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].state, 'FAILED');
    assert.equal(marker, false, 'no child process may exist for an expired credential');

    expectTimeline('credential-expired', timeline, [
      'lease resolved from clock (issued one TTL ago)',
      'dispatch → WORKER_CREDENTIAL_EXPIRED',
      'run → FAILED; attempt → FAILED',
    ]);
  } finally {
    await teardown(ctx);
  }
});

test('D21-CRED-02: TTL check is the discriminator — the same lease shape passes it inside the TTL and is refused by the allowlist gate', async () => {
  const now = Date.now();
  const ctx = await setup(['PATH'], now); // the lease names an env var this deployment never allowlisted
  const timeline: string[] = [];
  try {
    const { runId, code } = await dispatch(ctx, now);
    timeline.push('lease resolved from clock (issued now, inside TTL)');
    timeline.push(`dispatch → ${code}`);
    const attempts = ctx.service.attempts(runId, operator);
    timeline.push(`run → ${ctx.service.getRun(runId, operator).snapshot.state}; attempt → ${attempts[0].state}`);
    const marker = await markerExists(join(ctx.workspace, runId, SPAWN_MARKER));

    // Same lease body, same non-allowlisted name: reaching the allowlist gate proves the expiry
    // check passed, so the earlier case's refusal was the TTL and not a blanket credential denial.
    assert.equal(code, 'WORKER_CREDENTIAL_NOT_ALLOWLISTED');
    const refused = ctx.service.getRun(runId, operator).snapshot;
    assert.equal(refused.state, 'FAILED');
    assert.match(refused.reason ?? '', /WORKER_LAUNCH_NOT_STARTED:WORKER_CREDENTIAL_NOT_ALLOWLISTED/);
    assert.equal(attempts[0].state, 'FAILED');
    assert.equal(marker, false);

    expectTimeline('credential-inside-ttl', timeline, [
      'lease resolved from clock (issued now, inside TTL)',
      'dispatch → WORKER_CREDENTIAL_NOT_ALLOWLISTED',
      'run → FAILED; attempt → FAILED',
    ]);
  } finally {
    await teardown(ctx);
  }
});

test('D21-CRED-03: with an identical non-allowlisted lease, only clock advance decides the code (EXPIRED outranks the allowlist)', async () => {
  const now = Date.now();
  const ctx = await setup(['PATH'], now - TTL_MS);
  const timeline: string[] = [];
  try {
    const { runId, code } = await dispatch(ctx, now - TTL_MS);
    timeline.push('lease resolved from clock (issued one TTL ago)');
    timeline.push(`dispatch → ${code}`);
    const marker = await markerExists(join(ctx.workspace, runId, SPAWN_MARKER));
    assert.equal(code, 'WORKER_CREDENTIAL_EXPIRED');
    // EXPIRED outranks the allowlist gate; the refusal still proves nothing started.
    assert.equal(ctx.service.getRun(runId, operator).snapshot.state, 'FAILED');
    assert.match(
      ctx.service.getRun(runId, operator).snapshot.reason ?? '',
      /WORKER_LAUNCH_NOT_STARTED:WORKER_CREDENTIAL_EXPIRED/,
    );
    assert.equal(marker, false);

    expectTimeline('credential-expiry-precedence', timeline, [
      'lease resolved from clock (issued one TTL ago)',
      'dispatch → WORKER_CREDENTIAL_EXPIRED',
    ]);
  } finally {
    await teardown(ctx);
  }
});

/** True when the fake runner wrote its marker (i.e. a child process really existed). */
const markerExists = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};