import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { ChildProcessWorkerExecutor, type ChildWorkerConfig } from '../src/child-worker.js';
import {
  buildJobSupervisor,
  defaultJobSupervisorPath,
  DOMAIN_CONTROL_FILE,
  readDomainEvidence,
  WindowsJobSupervisor,
} from '../src/execution-domain.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

/** D15/R2 — real Windows execution-domain supervision.
 *
 *  These tests drive the native Job-Object supervisor (CreateProcess suspended → assign → resume →
 *  ActiveProcesses accounting) and the child executor that binds it. They are skipped on other
 *  platforms because the helper is a Windows component; the fail-closed behaviour on a platform
 *  without the helper is covered by the "missing helper" case below. */

const operator: Principal = { actorId: 'session:domain', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:domain', kind: 'service' };
const windows = process.platform === 'win32';

const waitForTerminal = async (service: PlatformControlService, runId: string): Promise<string> => {
  for (let attempt = 0; attempt < 600; attempt++) {
    const state = service.getRun(runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return service.getRun(runId, operator).snapshot.state;
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('the native job supervisor reports the OS domain accounting for a real process tree', { skip: windows ? false : 'windows-only' }, async () => {
  const helper = await buildJobSupervisor();
  assert.ok(existsSync(helper), 'the helper binary must exist after a reproducible build');
  const root = await mkdtemp(join(tmpdir(), 'domain-supervisor-'));
  try {
    // The target spawns a lingering grandchild: the job must stay alive until it is gone.
    const marker = join(root, 'grandchild-exited');
    const target = join(root, 'target.mjs');
    await writeFile(target, `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setTimeout(() => { require("node:fs").writeFileSync(process.argv[1], "done"); process.exit(0); }, 1200)', ${JSON.stringify(marker)}], { stdio: 'ignore', detached: true });
child.unref();
writeFileSync(${JSON.stringify(join(root, 'grandchild.pid'))}, String(child.pid));
process.stdout.write(JSON.stringify({ type: 'ready', pid: process.pid }) + '\\n');
setTimeout(() => process.exit(0), 100);
`);
    const supervisorProcess = new WindowsJobSupervisor({ kind: 'windows-job', helperPath: helper });
    const launch = await supervisorProcess.launch(
      process.execPath,
      [target],
      { cwd: root, env: { ...process.env }, controlDir: root },
    );
    assert.ok(launch.pid > 0);
    assert.ok(launch.supervisorPid > 0);
    assert.notEqual(launch.pid, launch.supervisorPid, 'the worker target is not the supervisor itself');
    // The target writes its descendant PID as soon as it runs; the start receipt can precede that.
    let grandchildPid = 0;
    for (let attempt = 0; attempt < 300 && !grandchildPid; attempt++) {
      grandchildPid = Number(await readFile(join(root, 'grandchild.pid'), 'utf8').catch(() => '0')) || 0;
      if (!grandchildPid) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(grandchildPid > 0);
    // The domain is still alive: the grandchild has not finished yet.
    assert.equal(existsSync(marker), false);
    // Termination request: the OS tears the complete job down and the accounting proves it.
    launch.terminate();
    const proof = await launch.proof();
    assert.equal(proof.drained, true, JSON.stringify(proof));
    assert.equal(proof.activeProcesses, 0);
    assert.equal(proof.supervisorExit, 0);
    assert.equal(alive(grandchildPid), false, 'the job termination must take the descendants with it');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the supervisor starts its target when the control path exceeds MAX_PATH', { skip: windows ? false : 'windows-only' }, async () => {
  const helper = await buildJobSupervisor();
  const root = await mkdtemp(join(tmpdir(), 'domain-longpath-'));
  // run-home/<runId>/platform-jobs/<launchId> on a real deployment is ~290 chars. A legacy
  // FileStream cannot open that control file, so the helper used to exit 65 without a receipt and
  // the launch surfaced as an anonymous UNKNOWN (field D-002).
  const deep = join(root, 'x'.repeat(200));
  const controlPath = join(deep, DOMAIN_CONTROL_FILE);
  assert.ok(controlPath.length > 260, `fixture must exceed MAX_PATH (got ${controlPath.length})`);
  try {
    await mkdir(deep, { recursive: true });
    const supervisorProcess = new WindowsJobSupervisor({ kind: 'windows-job', helperPath: helper });
    const launch = await supervisorProcess.launch(
      process.execPath,
      ['-e', 'process.exit(0)'],
      { cwd: root, env: { ...process.env }, controlDir: deep },
    );
    assert.ok(launch.pid > 0, 'the target must have started despite the long control path');
    const proof = await launch.proof();
    assert.equal(proof.drained, true, JSON.stringify(proof));
    assert.equal(proof.supervisorExit, 0);
    const evidence = await readDomainEvidence(controlPath);
    assert.equal(evidence.started?.pid, launch.pid, 'the started receipt must be readable at the long path');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the child executor settles only after the OS proves the whole domain stopped', { skip: windows ? false : 'windows-only' }, async () => {
  const helper = await buildJobSupervisor();
  const root = await mkdtemp(join(tmpdir(), 'domain-child-'));
  const workspace = join(root, 'work');
  const dshHome = join(root, 'home');
  await mkdir(workspace, { recursive: true });
  await mkdir(dshHome, { recursive: true });
  const grandchildMarker = join(root, 'grandchild-exited');
  const runnerPath = join(root, 'runner.mjs');
  await writeFile(runnerPath, `
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const job = JSON.parse(await readFile(process.argv[2], 'utf8'));
const child = spawn(process.execPath, ['-e', 'setTimeout(() => { require("node:fs").writeFileSync(process.argv[1], "done"); process.exit(0); }, 1200)', ${JSON.stringify(grandchildMarker)}], { stdio: 'ignore', detached: true });
child.unref();
await writeFile(join(job.workspace, 'out.txt'), 'hello');
await writeFile(join(job.workspace, 'platform-result.json'), JSON.stringify({ status: 'succeeded', summary: 'domain supervised', artifacts: [{ name: 'out.txt', path: 'out.txt' }] }));
process.stdout.write(JSON.stringify({ type: 'result', result: { sessionId: 's1', finalResponse: 'done', finishReason: 'completed', events: [
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ id: 'i1', content: [{ type: 'text', text: job.prompt }] }] } },
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
] } }) + '\\n');
process.exit(0);
`);
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    const config: ChildWorkerConfig = {
      profile: 'worker', dshHome, workspace, runtimeBundleDigest: 'b'.repeat(64),
      runnerPath, developmentDouble: true, timeoutMs: 20_000, killTimeoutMs: 5000,
      executionDomain: { kind: 'windows-job', helperPath: helper },
    };
    service.setExecutor(new ChildProcessWorkerExecutor(config, {
      record: (launchId, proven) => service.recordExitEvidence(launchId, proven),
      read: (launchId) => service.readExitEvidence(launchId),
    }));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    const dispatched = await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    assert.equal(await waitForTerminal(service, run.runId), 'SUCCEEDED', service.getRun(run.runId, operator).snapshot.reason ?? '');
    // The run settled only after the lingering descendant was gone: the domain proof waited.
    assert.equal(existsSync(grandchildMarker), true, 'the job must stay alive until every descendant exited');
    assert.equal(service.readExitEvidence(dispatched.snapshot.launchId!), true);
    const attempts = service.attempts(run.runId, operator);
    assert.equal(attempts[0].state, 'SUCCEEDED');
    assert.ok((attempts[0].pid ?? 0) > 0);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a declared execution domain without a helper refuses the launch before anything starts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'domain-missing-'));
  const workspace = join(root, 'work');
  const dshHome = join(root, 'home');
  await mkdir(workspace, { recursive: true });
  await mkdir(dshHome, { recursive: true });
  const runnerPath = join(root, 'runner.mjs');
  await writeFile(runnerPath, 'process.exit(0);\n');
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  try {
    const config: ChildWorkerConfig = {
      profile: 'worker', dshHome, workspace, runtimeBundleDigest: 'b'.repeat(64),
      runnerPath, developmentDouble: true, timeoutMs: 5000,
      executionDomain: { kind: 'windows-job', helperPath: join(root, 'absent-helper.exe') },
    };
    service.setExecutor(new ChildProcessWorkerExecutor(config));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await assert.rejects(
      service.dispatchRun(run.runId, run.snapshot.revision, supervisor),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_DOMAIN_SUPERVISOR_MISSING',
    );
    const settled = service.getRun(run.runId, operator).snapshot;
    assert.equal(settled.state, 'FAILED');
    assert.match(settled.reason ?? '', /WORKER_LAUNCH_NOT_STARTED:WORKER_DOMAIN_SUPERVISOR_MISSING/);
    assert.equal(service.attempts(run.runId, operator)[0].state, 'FAILED');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the packaged helper path is the reproducible build output', () => {
  assert.match(defaultJobSupervisorPath(), /scripts[\\/]bin[\\/]platform-job-supervisor\.exe$/);
});
