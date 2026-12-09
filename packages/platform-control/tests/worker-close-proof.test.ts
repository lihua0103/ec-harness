/** DVP-06：worker 关停退出证明（in-process 入口）。
 *
 *  缺陷根因（源码证据，2026-12-04）：`sdkHarnessFactory.close()` 在 `await harness.close()`
 *  **成功之后仍无条件抛** `WORKER_TREE_EXIT_UNPROVEN`，理由是「SDK 只观察到运行时进程、
 *  没有 OS 执行域证明」。理由成立，但实现成「close 永远失败」是错的：
 *   - in-process 入口共享控制面进程，本来就不可能有 OS 执行域；
 *   - 配置层 `worker.osDomainPolicy` 已强制生产必须 child-process + executionDomain，
 *     in-process 只允许 `development-double`（config.ts:259-292）；
 *   - 于是真实 run 的 `stop()` 恒为 false → exitProven=false → 恒判
 *     `WORKER_EXIT_UNPROVEN:WORKER_CLOSE_FAILED:UNPROVEN`，且「关闭超时」与「关闭失败」
 *     被合并成同一个不可诊断的码。
 *
 *  本测试锁五条合同：
 *   1) 成功路径：close resolve → exitProven=true，终态 SUCCEEDED、exitScope 如实；
 *   2) 超时：close 不结算 → WORKER_CLOSE_TIMEOUT，与失败可区分；
 *   3) 失败：close 拒绝 → WORKER_CLOSE_FAILED:<原因>；
 *   4) 服务面：未证明的关闭在审计里留可诊断事实，终态仍是 UNKNOWN（栅栏不放宽）；
 *   5) sdkCloseSettlement（SDK 工厂的 close 实现）不再「成功也抛」：成功时返回
 *      runtime-process scope，拒绝时原样上抛。
 *
 *  全部合成替身，不启动真实模型或 DSH profile。
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunOutcome } from '../src/service.js';
import { DshProfileExecutor, sdkCloseSettlement, type WorkerHarnessFactory } from '../src/worker.js';
import { draft } from './helpers.js';

const operator = { actorId: 'session:close-proof', kind: 'operator' as const };
const supervisor = { actorId: 'service:close-proof', kind: 'service' as const };
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 输入消费证据：完成屏障要求「实际派发的输入前缀被 worker 认领」，不是单纯 run() 返回。
 *  形状取自 worker.test.ts 的合成夹具（合成事件，不含真实提示词/数据）。 */
const consumedPromptEvents = (prompt: string) => [
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [
    { id: 'input-1', content: [{ type: 'text', text: prompt }] },
  ] } },
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
];

/** 一次性 fixture：控制面 + 应用登记 + 一个 QUEUED run + 合成 worker 配置。 */
async function fixture(t: TestContext, { shutdownTimeoutMs = 2000, osDomainPolicy }: { shutdownTimeoutMs?: number; osDomainPolicy?: 'required' | 'development-double' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'close-proof-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    requireArtifacts: false,
    ...(osDomainPolicy !== undefined ? { osDomainPolicy } : {}),
  });
  const dshHome = join(root, 'home');
  const workspace = join(root, 'work');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  t.after(async () => {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const app = service.registerApp(draft(), operator);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  const executorFor = (factory: WorkerHarnessFactory) => {
    const executor = new DshProfileExecutor({
      profile: 'synthetic', dshHome, workspace,
      runtimeBundleDigest: app.plan.runtimeBundleDigest,
      timeoutMs: 5000, killTimeoutMs: 2000, shutdownTimeoutMs,
    }, factory);
    service.setExecutor(executor);
    return executor;
  };
  return { service, app, run, executorFor };
}

const completedRun = { async run(prompt: string) {
  return { sessionId: 's', finalResponse: 'probe report', finishReason: 'completed' as const, events: consumedPromptEvents(prompt) };
} };

test('DVP-06 成功路径：close resolve → exitProven=true，终态 SUCCEEDED（旧实现恒 UNKNOWN 的回归）', async (t) => {
  const { service, run, executorFor } = await fixture(t);
  let closes = 0;
  executorFor({ async create() {
    return { ...completedRun, async close() { closes++; return { scope: 'runtime-process' as const }; } };
  } });
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  for (let i = 0; i < 200; i += 1) {
    const state = service.getRun(run.runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) break;
    await delay(20);
  }
  const settled = service.getRun(run.runId, operator).snapshot;
  // 关键回归：旧实现下 close() 成功之后仍抛 WORKER_TREE_EXIT_UNPROVEN，这里恒为 UNKNOWN。
  assert.equal(settled.state, 'SUCCEEDED', `期望 SUCCEEDED，实际 ${settled.state}:${settled.reason ?? ''}`);
  assert.equal(closes, 1, 'close 只调用一次');
  assert.equal(settled.barrier.cleanedUp, true);
  assert.equal(settled.barrier.descendantsDone, true);
  assert.equal(settled.barrier.inputsSettled, true);
});

test('DVP-06 成功路径：harness 报 domain scope 时 exitScope=domain（不冒称，也不降级）', async (t) => {
  const { service, app, run, executorFor } = await fixture(t);
  const executor = executorFor({ async create() {
    return { ...completedRun, async close() { return { scope: 'domain' as const }; } };
  } });
  const launch = await executor.dispatch({ run, plan: app.plan, launchId: 'domain-launch', fencingToken: 1 });
  const outcome = await launch.outcome!;
  assert.equal(outcome.exitProven, true);
  assert.equal(outcome.exitScope, 'domain');
  assert.equal(outcome.cleanedUp, true);
});

test('DVP-06 超时：close 不结算 → WORKER_CLOSE_TIMEOUT（与失败可区分），所有权扣留', async (t) => {
  const { service, app, run, executorFor } = await fixture(t, { shutdownTimeoutMs: 120 });
  const never = new Promise<void>(() => {});
  const executor = executorFor({ async create() {
    return { ...completedRun, close: () => never };
  } });
  const launch = await executor.dispatch({ run, plan: app.plan, launchId: 'timeout-launch', fencingToken: 1 });
  const outcome = await launch.outcome!;
  assert.equal(outcome.exitProven, false);
  assert.equal(outcome.cleanedUp, false);
  assert.match(String(outcome.closeError), /^WORKER_CLOSE_TIMEOUT:/, '超时必须报超时码，而非 CLOSE_FAILED');
  // 超时不释放所有权：未证明的关闭仍占用该 launch/run。
  await assert.rejects(executor.dispatch({ run, plan: app.plan, launchId: 'other', fencingToken: 2 }), /WORKER_PROCESS_TREE_RESIDUAL/);
  void service;
});

test('DVP-06 失败：close 拒绝 → WORKER_CLOSE_FAILED:<原因>（与超时可区分）', async (t) => {
  const { service, app, run, executorFor } = await fixture(t, { shutdownTimeoutMs: 2000 });
  const executor = executorFor({ async create() {
    return { ...completedRun, async close() { throw new Error('runtime did not exit within 3000ms after SIGKILL was accepted'); } };
  } });
  const launch = await executor.dispatch({ run, plan: app.plan, launchId: 'fail-launch', fencingToken: 1 });
  const outcome = await launch.outcome!;
  assert.equal(outcome.exitProven, false);
  assert.match(String(outcome.closeError), /^WORKER_CLOSE_FAILED:runtime did not exit/, '失败码必须带原始拒绝原因');
  assert.doesNotMatch(String(outcome.closeError), /TIMEOUT/, '失败不得伪装成超时');
  void service;
});

test('DVP-06 sdkCloseSettlement：成功返回 runtime-process scope（不再成功后仍抛）', async () => {
  let closed = 0;
  const settled = await sdkCloseSettlement({ async close() { closed++; } });
  assert.equal(settled.scope, 'runtime-process', '无 OS 域时如实报 runtime-process，不冒称 domain');
  assert.equal(closed, 1);
  // close 拒绝必须原样上抛，不被吞成「已证明」。
  await assert.rejects(
    () => sdkCloseSettlement({ async close() { throw new Error('runtime is not running'); } }),
    /runtime is not running/,
  );
});

test('DVP-06 服务面：关闭失败/超时都在审计里留可诊断事实，终态仍是 UNKNOWN', async (t) => {
  const { service, run, executorFor } = await fixture(t, { shutdownTimeoutMs: 80 });
  executorFor({ async create() {
    return { ...completedRun, async close() { throw new Error('descendants unsettled'); } };
  } });
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  // 等终态。
  for (let i = 0; i < 100; i += 1) {
    const state = service.getRun(run.runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) break;
    await delay(20);
  }
  const settled = service.getRun(run.runId, operator).snapshot;
  assert.equal(settled.state, 'UNKNOWN', '关闭未证明仍按栅栏判 UNKNOWN，不放宽');
  assert.match(String(settled.reason), /WORKER_EXIT_UNPROVEN:WORKER_CLOSE_FAILED:/);
  // 审计条目按 sequence DESC 分页；本次事件的 target 是 runId（见 observeOutcomeInternal）。
  const audit = service.audit(0, 100, operator).items
    .find((entry) => entry.action === 'RUN_WORKER_EXIT_UNPROVEN' && entry.target === run.runId);
  assert.ok(audit, '关闭未证明必须留下 RUN_WORKER_EXIT_UNPROVEN 审计事实');
  const details = audit.details as { closeError?: string };
  assert.match(String(details.closeError), /descendants unsettled/);
});

test('DVP-06 required 策略：exitScope=runtime-process（非 OS 域）→ UNKNOWN（EXIT_SCOPE_INSUFFICIENT）', async (t) => {
  const { service, run, executorFor } = await fixture(t, { shutdownTimeoutMs: 120, osDomainPolicy: 'required' });
  executorFor({ async create() {
    return { ...completedRun, async close() { return { scope: 'runtime-process' as const }; } };
  } });
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  for (let i = 0; i < 100; i += 1) {
    const state = service.getRun(run.runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) break;
    await delay(20);
  }
  const settled = service.getRun(run.runId, operator).snapshot;
  // 仅 runtime-process 证明在 required 策略下不足：区分于 WORKER_EXIT_UNPROVEN。
  assert.equal(settled.state, 'UNKNOWN', `期望 UNKNOWN，实际 ${settled.state}:${settled.reason ?? ''}`);
  assert.match(String(settled.reason), /^EXIT_SCOPE_INSUFFICIENT:/, '退出证明范围不足必须给出可诊断码');
  // 开发替身（development-double，缺省）下同行为应可通过（基线不破）。
});
