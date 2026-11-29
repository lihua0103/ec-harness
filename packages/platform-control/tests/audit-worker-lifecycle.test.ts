import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunOutcome } from '../src/service.js';
import { ChildProcessWorkerExecutor, type ChildWorkerConfig } from '../src/child-worker.js';
import { DshProfileExecutor, observeWithin, type WorkerHarnessFactory } from '../src/worker.js';
import { draft } from './helpers.js';

const operator = { actorId: 'session:audit-worker', kind: 'operator' as const };
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};
async function fixture(t: TestContext, runner = '') {
  const root = await mkdtemp(join(tmpdir(), 'audit-worker-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const app = service.registerApp(draft(), operator);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  const runnerPath = join(root, 'runner.mjs');
  await writeFile(runnerPath, runner);
  await mkdir(join(root, 'home'));
  await mkdir(join(root, 'work'));
  const config: ChildWorkerConfig = {
    profile: 'synthetic', dshHome: join(root, 'home'), workspace: join(root, 'work'),
    runtimeBundleDigest: app.plan.runtimeBundleDigest, runnerPath, developmentDouble: true,
    timeoutMs: 5000, killTimeoutMs: 2000, shutdownTimeoutMs: 25,
  };
  return { config, input: { run, plan: app.plan, launchId: 'audit-launch', fencingToken: 1 } };
}
const success = `process.stdout.write(JSON.stringify({type:'result',result:{sessionId:'s',finalResponse:'done',finishReason:'completed',events:[]}})+'\\n');`;
// Synthetic no-descendant runner ONLY. This injection tests the evidence contract, NOT OS isolation.
const syntheticProof: NonNullable<ChildWorkerConfig['verifyTreeStopped']> = async ({ launchId }) => ({ launchId, stopped: true });

for (const [label, runner, status] of [['success', success, 'succeeded'], ['failure', 'process.exit(7)', 'failed']] as const) {
  test(`B02 child ${label}: real process close without domain evidence is unclean`, async (t) => {
    const { config, input } = await fixture(t, runner);
    const executor = new ChildProcessWorkerExecutor(config);
    const launch = await executor.dispatch(input);
    const outcome = await launch.outcome!;
    assert.equal(outcome.exitProven, true);
    assert.equal(outcome.cleanedUp, false);
    assert.equal(await executor.cancel(launch.launchId), false);
    await assert.rejects(executor.dispatch({ ...input, launchId: 'another' }), /WORKER_PROCESS_TREE_RESIDUAL/);
    await assert.rejects(executor.dispatch(input), /WORKER_LAUNCH_DUPLICATE/);
  });
  test(`B02 child ${label}: explicit synthetic domain evidence permits ${status}`, async (t) => {
    const { config, input } = await fixture(t, runner);
    const executor = new ChildProcessWorkerExecutor({ ...config, verifyTreeStopped: syntheticProof });
    const outcome = await (await executor.dispatch(input)).outcome!;
    assert.equal(outcome.status, status);
    assert.equal(outcome.exitProven, true);
    assert.equal(outcome.cleanedUp, true);
  });
}

for (const proven of [false, true]) {
  test(`B02 child late cancellation observes stop branch (domain proof=${proven})`, async (t) => {
    const { config, input } = await fixture(t, `setInterval(()=>{},1000);`);
    const executor = new ChildProcessWorkerExecutor({ ...config, ...(proven ? { verifyTreeStopped: syntheticProof } : {}) });
    const launch = await executor.dispatch(input);
    await delay(30); // outcome has already entered its exit wait before cancellation arrives
    assert.equal(await executor.cancel(launch.launchId), proven);
    const marker = Symbol('pending');
    const outcome = await observeWithin<RunOutcome | typeof marker>(launch.outcome!, 5000, marker);
    assert.notEqual(outcome, marker, 'cancel must not leave outcome waiting forever');
    if (typeof outcome !== 'symbol') {
      assert.equal(outcome.cleanedUp, proven);
      if (proven) assert.equal(outcome.status, 'cancelled');
    }
  });
}

test('B02 child reserves duplicate launch and run before asynchronous credentials', async (t) => {
  const { config, input } = await fixture(t, success);
  const entered = deferred<void>();
  const gate = deferred<void>();
  const executor = new ChildProcessWorkerExecutor({ ...config, credentialSource: { async resolve() {
    entered.resolve(); await gate.promise; return { values: {} };
  } } });
  const pending = executor.dispatch(input);
  await entered.promise;
  await assert.rejects(executor.dispatch(input), /WORKER_LAUNCH_DUPLICATE/);
  await assert.rejects(executor.dispatch({ ...input, launchId: 'other' }), /WORKER_PROCESS_TREE_RESIDUAL/);
  assert.equal(await executor.cancel(input.launchId), false);
  gate.resolve();
  const launch = await pending;
  assert.equal(launch.process, undefined, 'revoked permit must not spawn');
  assert.equal((await launch.outcome!).status, 'cancelled');
  assert.equal(await executor.cancel(input.launchId), true);
});

for (const verifyTreeStopped of [
  async () => ({ launchId: 'wrong', stopped: true }),
  async () => { throw new Error('supervisor unavailable'); },
  () => new Promise<{ launchId: string; stopped: boolean }>(() => {}),
]) {
  test('B02 child invalid/rejected/timed-out domain evidence retains residual ownership', async (t) => {
    const { config, input } = await fixture(t, success);
    const executor = new ChildProcessWorkerExecutor({ ...config, killTimeoutMs: 150, verifyTreeStopped });
    const result = await (await executor.dispatch(input)).outcome!;
    assert.equal(result.cleanedUp, false);
    assert.equal(await executor.cancel(input.launchId), false);
    await assert.rejects(executor.dispatch({ ...input, launchId: 'other' }), /WORKER_PROCESS_TREE_RESIDUAL/);
  });
}

test('B02 in-process reserves during factory creation and cancels before business run', async (t) => {
  const { config, input } = await fixture(t);
  const entered = deferred<void>();
  const gate = deferred<void>();
  let runs = 0;
  let closes = 0;
  const factory: WorkerHarnessFactory = { async create() {
    entered.resolve(); await gate.promise;
    return { async run() { runs++; return { sessionId: 's', finalResponse: '', finishReason: 'completed' }; }, async close() { closes++; } };
  } };
  const executor = new DshProfileExecutor(config, factory);
  const pending = executor.dispatch(input);
  await entered.promise;
  await assert.rejects(executor.dispatch(input), /WORKER_LAUNCH_DUPLICATE/);
  assert.equal(await executor.cancel(input.launchId), false);
  gate.resolve();
  const result = await (await pending).outcome!;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.cleanedUp, true);
  assert.equal(runs, 0);
  assert.equal(closes, 1);
});

test('B02 in-process close timeout retains ownership until actual late settlement', async (t) => {
  const { config, input } = await fixture(t);
  const gate = deferred<void>();
  const executor = new DshProfileExecutor(config, { async create() { return {
    run: () => new Promise(() => {}), close: () => gate.promise,
  }; } });
  const launch = await executor.dispatch(input);
  assert.equal(await executor.cancel(launch.launchId), false);
  const result = await launch.outcome!;
  assert.equal(result.exitProven, false);
  assert.equal(result.cleanedUp, false);
  await assert.rejects(executor.dispatch({ ...input, launchId: 'other' }), /WORKER_PROCESS_TREE_RESIDUAL/);
  gate.resolve();
  await delay(10);
  assert.equal(await executor.cancel(launch.launchId), true);
  await assert.rejects(executor.dispatch(input), /WORKER_LAUNCH_DUPLICATE/);
});
