import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { ChildProcessWorkerExecutor, type ChildWorkerConfig } from '../src/child-worker.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:child', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:child', kind: 'service' };

const RUNNER = `import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const job = JSON.parse(await readFile(process.argv[2], 'utf8'));
const mode = process.env.FAKE_CHILD_MODE ?? 'success';
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const result = (extra = {}) => ({ type: 'result', result: { sessionId: 's1', finalResponse: 'done', finishReason: 'completed', events: [], ...extra } });
if (mode === 'role-judgments') {
  const judgments = { protocol: 'clinical-role-judgment/1', roles: [{ id: 'clinical.dm', version: '1.0.0', verdict: 'concern', claims: [] }] };
  emit(result({ finalResponse: 'Done.\\n\`\`\`json\\n' + JSON.stringify(judgments) + '\\n\`\`\`', events: [
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ id: 'i1', content: [{ type: 'text', text: job.prompt }] }] } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
  ] }));
  process.exit(0);
} else if (mode === 'hang') {
  createInterface({ input: process.stdin }).on('line', (line) => {
    try { if (JSON.parse(line).type === 'cancel') process.exit(0); } catch {}
  });
  setInterval(() => {}, 1000);
} else if (mode === 'question') {
  emit({ type: 'question', request: { requestId: 'q1', sessionId: 's1', questions: [{ id: 'x', question: 'which dataset?' }] } });
  createInterface({ input: process.stdin }).once('line', async (line) => {
    const message = JSON.parse(line);
    await writeFile(join(job.workspace, 'out.txt'), 'answered');
    await writeFile(join(job.workspace, 'platform-result.json'), JSON.stringify({ status: 'succeeded', summary: 'answered:' + JSON.stringify(message.result), artifacts: [{ name: 'out.txt', path: 'out.txt' }] }));
    emit(result({ events: [
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ id: 'i1', content: [{ type: 'text', text: job.prompt }] }] } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    ] }));
    process.exit(0);
  });
} else {
  await writeFile(join(job.workspace, 'out.txt'), 'hello');
  await writeFile(join(job.workspace, 'platform-result.json'), JSON.stringify({ status: 'succeeded', summary: 'done', artifacts: [{ name: 'out.txt', path: 'out.txt', mediaType: 'text/plain' }] }));
  emit({ type: 'notification', notification: { method: 'session.event', params: { sessionId: 's1', event: { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'hello' }] } } } } } });
  emit(result({ events: [
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ id: 'i1', content: [{ type: 'text', text: job.prompt }] }] } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
  ] }));
  process.exit(0);
}
`;

const waitForTerminal = async (service: PlatformControlService, runId: string): Promise<string> => {
  for (let attempt = 0; attempt < 400; attempt++) {
    const state = service.getRun(runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('run did not reach a terminal state');
};

// Synthetic no-descendant runner ONLY. This injection proves the exit-evidence contract for the
// fixtures below; it is NOT OS isolation. Real Job-Object supervision is covered by
// execution-domain.test.ts. Tests that omit it keep the fail-closed UNKNOWN assertion.
const syntheticProof: NonNullable<ChildWorkerConfig['verifyTreeStopped']> = async ({ launchId }) => ({ launchId, stopped: true });

const setup = async (mode: string, requireArtifacts = true) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-child-'));
  const workspace = join(root, 'work');
  const dshHome = join(root, 'worker-home');
  await mkdir(workspace, { recursive: true });
  await mkdir(dshHome, { recursive: true });
  const runnerPath = join(root, 'runner.mjs');
  await writeFile(runnerPath, RUNNER);
  process.env.FAKE_CHILD_MODE = mode;
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts });
  service.setExecutor(new ChildProcessWorkerExecutor({
    profile: 'worker',
    dshHome,
    workspace,
    runtimeBundleDigest: 'b'.repeat(64),
    runnerPath,
    // Synthetic harness: no installed business artifact exists for this fixture, so the
    // development-double marker is explicit. Managed deployments cannot set it (DP03).
    developmentDouble: true,
    timeoutMs: 20_000,
    killTimeoutMs: 3000,
    verifyTreeStopped: syntheticProof,
  }, {
    record: (launchId, proven) => service.recordExitEvidence(launchId, proven),
    read: (launchId) => service.readExitEvidence(launchId),
  }));
  service.registerApp(draft(), operator);
  return { root, service };
};

test('the child executor runs a real process, seals artifacts and records the process identity', async () => {
  const { root, service } = await setup('success');
  try {
    const run = service.createRun('listing', '1.0.0', {}, operator);
    const dispatched = await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    assert.equal(await waitForTerminal(service, run.runId), 'SUCCEEDED', service.getRun(run.runId, operator).snapshot.reason ?? '');
    const artifacts = service.artifacts(run.runId, operator);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].name, 'out.txt');
    assert.ok(artifacts[0].sealedAt);
    const attempts = service.attempts(run.runId, operator);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].processMode, 'child-process');
    assert.ok((attempts[0].pid ?? 0) > 0);
    assert.equal(attempts[0].state, 'SUCCEEDED');
    // Live notifications inside the child were projected, not duplicated by the final result.
    const activities = service.getRun(run.runId, operator).activities ?? [];
    assert.ok(activities.some((activity) => activity.text === 'hello'));
    assert.equal(service.readExitEvidence(dispatched.snapshot.launchId!), true);
  } finally {
    delete process.env.FAKE_CHILD_MODE;
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a manifestless child response extracts role judgments from its finalResponse', async () => {
  const { root, service } = await setup('role-judgments', false);
  try {
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    assert.equal(await waitForTerminal(service, run.runId), 'SUCCEEDED', service.getRun(run.runId, operator).snapshot.reason ?? '');
    const stored = service.clinicalRoleJudgments(run.runId, operator) as { protocol?: string; roles?: Array<{ id?: string; verdict?: string }> };
    assert.equal(stored.protocol, 'clinical-role-judgment/1');
    assert.equal(stored.roles?.[0]?.id, 'clinical.dm');
    assert.equal(stored.roles?.[0]?.verdict, 'concern');
  } finally {
    delete process.env.FAKE_CHILD_MODE;
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a child question round-trips through the platform inbox and back over stdio', async () => {
  const { root, service } = await setup('question');
  try {
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    let pending: ReturnType<typeof service.pendingInteractions> = [];
    for (let attempt = 0; attempt < 300; attempt++) {
      pending = service.pendingInteractions(operator).filter((item) => item.runId === run.runId);
      if (pending.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(pending.length, 1);
    const interaction = service.interactions(run.runId, operator).find((item) => item.state === 'PENDING');
    assert.ok(interaction);
    service.answerInteraction(interaction.interactionId, {
      answers: [{ id: 'x', selected: [], custom: 'DAPA-CKD' }],
    }, operator);
    assert.equal(await waitForTerminal(service, run.runId), 'SUCCEEDED');
    const result = service.getRun(run.runId, operator).result;
    assert.match(result?.finalResponse ?? '', /DAPA-CKD/);
  } finally {
    delete process.env.FAKE_CHILD_MODE;
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('cancel terminates the child process tree and only then settles as CANCELLED', async () => {
  const { root, service } = await setup('hang');
  try {
    const run = service.createRun('listing', '1.0.0', {}, operator);
    const dispatched = await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    const current = service.getRun(run.runId, operator);
    const cancelled = await service.cancelRun(run.runId, current.snapshot.revision, operator);
    assert.equal(cancelled.cancelSettled, true);
    assert.equal(await waitForTerminal(service, run.runId), 'CANCELLED');
    const attempts = service.attempts(run.runId, operator);
    assert.equal(attempts.at(-1)?.state, 'CANCELLED');
    assert.equal(service.readExitEvidence(dispatched.snapshot.launchId!), true);
  } finally {
    delete process.env.FAKE_CHILD_MODE;
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a missing runner fails the launch instead of reporting success', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-child-missing-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    service.setExecutor(new ChildProcessWorkerExecutor({
      profile: 'worker',
      dshHome: root,
      workspace: root,
      runtimeBundleDigest: 'b'.repeat(64),
      runnerPath: join(root, 'does-not-exist.mjs'),
      killTimeoutMs: 1000,
      developmentDouble: true,
    }, {
      record: (launchId, proven) => service.recordExitEvidence(launchId, proven),
      read: (launchId) => service.readExitEvidence(launchId),
    }));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await assert.rejects(
      service.dispatchRun(run.runId, run.snapshot.revision, supervisor),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_RUNNER_MISSING',
    );
    // A runner that does not exist is a provable pre-spawn refusal: the launch settles as a
    // diagnostic terminal failure (never a silent retry) instead of UNKNOWN.
    const settled = service.getRun(run.runId, operator).snapshot;
    assert.equal(settled.state, 'FAILED');
    assert.match(settled.reason ?? '', /WORKER_LAUNCH_NOT_STARTED:WORKER_RUNNER_MISSING/);
    assert.equal(service.attempts(run.runId, operator)[0].state, 'FAILED');
    assert.equal(await service.dispatchRun(run.runId, settled.revision, supervisor).then(() => true, () => false), false);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a child launch without OS domain supervision or injected proof stays UNKNOWN', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-child-unproven-'));
  const workspace = join(root, 'work');
  const dshHome = join(root, 'worker-home');
  await mkdir(workspace, { recursive: true });
  await mkdir(dshHome, { recursive: true });
  const runnerPath = join(root, 'runner.mjs');
  await writeFile(runnerPath, RUNNER);
  process.env.FAKE_CHILD_MODE = 'success';
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    service.setExecutor(new ChildProcessWorkerExecutor({
      profile: 'worker', dshHome, workspace, runtimeBundleDigest: 'b'.repeat(64),
      runnerPath, developmentDouble: true, timeoutMs: 20_000, killTimeoutMs: 3000,
    }));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    assert.equal(await waitForTerminal(service, run.runId), 'UNKNOWN');
    assert.match(service.getRun(run.runId, operator).snapshot.reason ?? '', /WORKER_CLEANUP_UNPROVEN/);
    assert.equal(service.attempts(run.runId, operator)[0].state, 'UNKNOWN');
    // The work itself did run; only the teardown proof is missing.
    assert.equal(await readFile(join(workspace, run.runId, 'out.txt'), 'utf8'), 'hello');
  } finally {
    delete process.env.FAKE_CHILD_MODE;
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the managed child entrance refuses a plan without an installed-artifact declaration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-child-paths-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    service.setExecutor(new ChildProcessWorkerExecutor({
      profile: 'worker', dshHome: root, workspace: root, runtimeBundleDigest: 'b'.repeat(64),
      runnerPath: join(root, 'runner.mjs'), killTimeoutMs: 1000,
    }));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', { goal: 'input' }, operator);
    await assert.rejects(
      service.dispatchRun(run.runId, run.snapshot.revision, supervisor),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_ARTIFACT_PATHS_MISSING',
    );
    const attempts = service.attempts(run.runId, operator);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].state, 'FAILED');
    // Provably not started: diagnostic terminal failure, and the input was never consumed.
    const settled = service.getRun(run.runId, operator).snapshot;
    assert.equal(settled.state, 'FAILED');
    assert.match(settled.reason ?? '', /WORKER_LAUNCH_NOT_STARTED:WORKER_ARTIFACT_PATHS_MISSING/);
    assert.equal(service.inputs(run.runId, 0, 20, operator).items[0].state, 'PENDING');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a partial artifact declaration cannot verify only the plugins it lists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-child-partial-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    service.setExecutor(new ChildProcessWorkerExecutor({
      profile: 'worker', dshHome: root, workspace: root, runtimeBundleDigest: 'b'.repeat(64),
      runnerPath: join(root, 'runner.mjs'), killTimeoutMs: 1000,
      pluginArtifactPaths: { 'plugin-unrelated': root },
    }));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await assert.rejects(
      service.dispatchRun(run.runId, run.snapshot.revision, supervisor),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_ARTIFACT_PATH_UNDECLARED',
    );
    assert.equal(service.attempts(run.runId, operator)[0].state, 'FAILED');
    assert.match(
      service.getRun(run.runId, operator).snapshot.reason ?? '',
      /WORKER_LAUNCH_NOT_STARTED:WORKER_ARTIFACT_PATH_UNDECLARED/,
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});