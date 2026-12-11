/** One persistent Work carries successive Runs, a resumed native Session resolves back to that
 *  same Work, and a failed Run is never redispatched by itself — only an explicit operator retry
 *  creates the next attempt. The facts are observed through the public service surface only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { InputCommit } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:work-run-test', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:work-run-test', kind: 'service' };
const digest = 'a'.repeat(64);
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

class CaptureExecutor implements RunExecutor {
  readonly kind = 'capture';
  inputs: InputCommit[] | undefined;
  async dispatch(input: { inputs?: InputCommit[]; launchId?: string; fencingToken?: number }) {
    this.inputs = input.inputs;
    return { launchId: input.launchId ?? 'launch-work-run-1', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-work-run-'));
  const executor = new CaptureExecutor();
  const path = join(root, 'control.sqlite');
  const service = new PlatformControlService(path, executor);
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  return { root, path, executor, service };
};

const createWork = (service: PlatformControlService, title: string) =>
  service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title }, operator);

test('one Work carries successive Runs, a resumed Session resolves to it, and only an explicit retry follows a failure', async () => {
  const { root, service } = await setup();
  try {
    const work = createWork(service, '多次尝试');
    const first = service.createWorkRun(work.workId, { goal: 'first' }, operator);
    assert.equal(first.workId, work.workId);
    assert.equal(first.snapshot.state, 'QUEUED');
    // A second Run cannot start while the first is still non-terminal.
    assert.throws(() => service.createWorkRun(work.workId, {}, operator), isPlatformError('WORK_ACTIVE_RUN_EXISTS'));

    // A native Session bound to the Work resolves back to it from both directions.
    const domain = service.registerDomain(
      { owner: `owner:${operator.actorId}`, kind: 'local', capabilities: [] },
      operator,
    );
    service.bindWorkSession(
      { workId: work.workId, domainId: domain.domainId, sessionId: 'session-first', releaseDigest: digest },
      operator,
    );
    assert.equal(service.workBinding(work.workId, operator)?.sessionId, 'session-first');
    assert.equal(service.bindingForSession(domain.domainId, 'session-first', operator)?.workId, work.workId);

    // Retry is refused while the Run is not a terminal failure.
    assert.throws(() => service.retryRun(first.runId, operator), isPlatformError('RUN_RETRY_NOT_TERMINAL_FAILURE'));

    const failed = service.fail(first.runId, first.snapshot.revision, 'synthetic failure', supervisor);
    assert.equal(failed.snapshot.state, 'FAILED');

    // Only the explicit retry creates the next attempt, still under the same Work.
    const retried = service.retryRun(first.runId, operator);
    assert.notEqual(retried.runId, first.runId);
    assert.equal(retried.workId, work.workId);
    assert.equal(retried.snapshot.state, 'QUEUED');
    assert.equal((retried.input as { retryOf?: string }).retryOf, first.runId);
    const runs = service.runsForWork(work.workId, 0, 20, operator);
    assert.equal(runs.total, 2);
    assert.equal(runs.items.every((run) => run.workId === work.workId), true);

    // Re-binding the same Work moves primary to the new Session and demotes the old one.
    service.bindWorkSession(
      { workId: work.workId, domainId: domain.domainId, sessionId: 'session-second', releaseDigest: digest },
      operator,
    );
    assert.equal(service.workBinding(work.workId, operator)?.sessionId, 'session-second');
    assert.equal(service.bindingForSession(domain.domainId, 'session-second', operator)?.workId, work.workId);
    const history = service.workBindingHistory(work.workId, operator);
    assert.equal(history.length, 2);
    assert.equal(history.find((binding) => binding.sessionId === 'session-first')?.relation, 'reopened');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a failed Run stays FAILED and no automatic scan redispatches it', async () => {
  const { root, service } = await setup();
  try {
    const work = createWork(service, '失败不自动重试');
    const run = service.createWorkRun(work.workId, { goal: 'only attempt' }, operator);
    const failed = service.fail(run.runId, run.snapshot.revision, 'synthetic failure', supervisor);
    assert.equal(failed.snapshot.state, 'FAILED');

    const before = service.runsForWork(work.workId, 0, 20, operator);
    assert.equal(before.total, 1);
    assert.equal(before.items[0].runId, run.runId);
    assert.equal(before.items[0].snapshot.state, 'FAILED');
    const attemptsBefore = service.attempts(run.runId, operator).length;

    // The scheduler scans only QUEUED Runs: a FAILED Run is not picked up and keeps its state.
    const dispatched = await service.dispatchQueued(10, supervisor);
    assert.equal(dispatched.length, 0);
    const after = service.runsForWork(work.workId, 0, 20, operator);
    assert.equal(after.total, 1);
    assert.equal(after.items[0].snapshot.state, 'FAILED');
    assert.equal(after.items[0].snapshot.revision, before.items[0].snapshot.revision);
    assert.equal(service.attempts(run.runId, operator).length, attemptsBefore);
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'FAILED');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
