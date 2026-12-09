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
    // 这个合成子进程不理会 cancel、永不退出：用例验证的只是「晚到的取消」这一证据合同。
    // 预算放大到不受机器负载影响（REG-08 实证：原 2s 杀树预算在满载下连 taskkill 都起不来，
    // 失败的是时序假设而不是被测语义）；退出证明的有无仍只由 verifyTreeStopped 决定。
    const { config, input } = await fixture(t, `setInterval(()=>{},1000);`);
    const executor = new ChildProcessWorkerExecutor({
      ...config,
      killTimeoutMs: 10_000,
      timeoutMs: 60_000,
      ...(proven ? { verifyTreeStopped: syntheticProof } : {}),
    });
    try {
      const launch = await executor.dispatch(input);
      // outcome 的退出等待在 dispatch 返回之前就已登记（见 child-worker.ts 的 outcome 竞争），
      // 所以此刻到达的取消必然是「晚到」——不需要固定睡眠去赌子进程状态。
      assert.equal(await executor.cancel(launch.launchId), proven);
      const marker = Symbol('pending');
      const outcome = await observeWithin<RunOutcome | typeof marker>(launch.outcome!, 15_000, marker);
      assert.notEqual(outcome, marker, 'cancel must not leave outcome waiting forever');
      if (typeof outcome !== 'symbol') {
        assert.equal(outcome.cleanedUp, proven);
        if (proven) assert.equal(outcome.status, 'cancelled');
      }
    } finally {
      // 确定性收尾：对句柄直接终止，不依赖会超时的 taskkill。孤儿持有 stdio 管道会让本文件
      // 进程永不退出，把整个套件挂到门禁硬超时（REG-08 的挂死机理）。
      await executor.close();
    }
  });
}

test('B02 executor.close() 兜底终止不退出的子进程（REG-08：孤儿会让宿主进程永不退出）', async (t) => {
  const { config, input } = await fixture(t, `setInterval(()=>{},1000);`);
  const executor = new ChildProcessWorkerExecutor({ ...config, killTimeoutMs: 10_000, timeoutMs: 60_000 });
  const launch = await executor.dispatch(input);
  const pid = launch.process?.pid;
  assert.ok(pid, '子进程必须已启动');
  await executor.close();
  const marker = Symbol('pending');
  const outcome = await observeWithin<RunOutcome | typeof marker>(launch.outcome!, 15_000, marker);
  assert.notEqual(outcome, marker, '收尾后 outcome 必须落定');
  // 收尾不是停树证明：进程退出被观察到，但没有域证明就不算清理完成。
  assert.equal((outcome as RunOutcome).cleanedUp, false);
  assert.throws(() => process.kill(pid!, 0), '子进程必须已被终止（不得残留孤儿）');
});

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

test('h 完成回合 + close 即刻拒绝：业务事实保留（succeeded+回复），退出标注 unproven', async (t) => {
  const { config, input } = await fixture(t);
  let closes = 0;
  const executor = new DshProfileExecutor(config, { async create() { return {
    async run() { return { sessionId: 's', finalResponse: 'probe report', finishReason: 'completed' }; },
    async close() { closes++; throw new Error('pwsh descendants unsettled'); },
  }; } });
  const result = await (await executor.dispatch(input)).outcome!;
  // (h)：回合已完成——不再把整个 outcome 换成 WORKER_CLOSE_FAILED:UNPROVEN。
  assert.equal(result.status, 'succeeded');
  assert.equal(result.finalResponse, 'probe report');
  assert.equal(result.finishReason, 'completed');
  // 栅栏语义不变：退出未证明 → exitProven/cleanedUp false（barrier 仍如实判 UNKNOWN）。
  assert.equal(result.exitProven, false);
  assert.equal(result.cleanedUp, false);
  // (DVP-06) close 拒绝 = 「关闭失败」，不是「关闭超时」：可诊断码带原始拒绝原因，
  // 且不再是过去那个无信息的 ':UNPROVEN' 尾巴。
  assert.match(String((result as { closeError?: string }).closeError), /^WORKER_CLOSE_FAILED:pwsh descendants unsettled$/);
  assert.ok(closes >= 1);
  // 所有权仍被扣留：未证明的关闭不能释放 launch（与超时场景同一合同）。
  await assert.rejects(executor.dispatch({ ...input, launchId: 'other' }), /WORKER_PROCESS_TREE_RESIDUAL/);
});
