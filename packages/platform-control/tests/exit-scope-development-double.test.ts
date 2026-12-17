/** W6：开发替身在 required OS 域策略下的退出证明豁免。
 *
 *  根因（2026-12-16）：development-double 替身架构上只能报 runtime-process 退出证明
 *  （worker.ts「绝不冒称域证明」），required 部署下无豁免则替身 run 必落
 *  EXIT_SCOPE_INSUFFICIENT → UNKNOWN。沿用 child-worker.ts / artifact-verify.ts 的
 *  developmentDouble 豁免先例：装配点显式传入 setDevelopmentDouble(true) 时，服务面放行
 *  替身的 runtime-process 证明（服务侧留 warn 痕迹），走正常终态，不判 UNKNOWN。
 *
 *  全部合成替身，不启动真实模型或 DSH profile。
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { DshProfileExecutor, type WorkerHarnessFactory } from '../src/worker.js';
import { draft } from './helpers.js';

const operator = { actorId: 'session:exit-scope-double', kind: 'operator' as const };
const supervisor = { actorId: 'service:exit-scope-double', kind: 'service' as const };
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 输入消费证据：完成屏障要求「实际派发的输入前缀被 worker 认领」（形状取自 worker.test.ts
 *  的合成夹具，不含真实提示词/数据）。 */
const consumedPromptEvents = (prompt: string) => [
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [
    { id: 'input-1', content: [{ type: 'text', text: prompt }] },
  ] } },
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
];

const completedRun = { async run(prompt: string) {
  return { sessionId: 's', finalResponse: 'probe report', finishReason: 'completed' as const, events: consumedPromptEvents(prompt) };
} };

/** 一次性 fixture：required 策略 + 替身 harness（close 只报 runtime-process）+ 一个 QUEUED run。 */
async function fixture(t: TestContext, { developmentDouble }: { developmentDouble?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'exit-scope-double-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    requireArtifacts: false,
    osDomainPolicy: 'required',
  });
  if (developmentDouble) {
    service.setDevelopmentDouble(true);
  }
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
      timeoutMs: 5000, killTimeoutMs: 2000, shutdownTimeoutMs: 120,
    }, factory);
    service.setExecutor(executor);
    return executor;
  };
  return { service, app, run, executorFor };
}

const waitForTerminal = async (service: PlatformControlService, runId: string) => {
  for (let i = 0; i < 100; i += 1) {
    const state = service.getRun(runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) break;
    await delay(20);
  }
  return service.getRun(runId, operator).snapshot;
};

test('W6 豁免：developmentDouble=true + required + runtime-process scope → 正常终态，不落 UNKNOWN', async (t) => {
  const { service, run, executorFor } = await fixture(t, { developmentDouble: true });
  executorFor({ async create() {
    return { ...completedRun, async close() { return { scope: 'runtime-process' as const }; } };
  } });
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  const settled = await waitForTerminal(service, run.runId);
  // 替身豁免生效：runtime-process 证明被放行，run 走正常终态而非 EXIT_SCOPE_INSUFFICIENT。
  assert.equal(settled.state, 'SUCCEEDED', `期望 SUCCEEDED，实际 ${settled.state}:${settled.reason ?? ''}`);
  assert.doesNotMatch(String(settled.reason), /EXIT_SCOPE_INSUFFICIENT/);
});

test('W6 基线：developmentDouble=false（缺省）+ required + runtime-process scope → 仍 UNKNOWN（EXIT_SCOPE_INSUFFICIENT）', async (t) => {
  const { service, run, executorFor } = await fixture(t);
  executorFor({ async create() {
    return { ...completedRun, async close() { return { scope: 'runtime-process' as const }; } };
  } });
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  const settled = await waitForTerminal(service, run.runId);
  // 无豁免时栅栏不放宽：与 worker-close-proof 的 required 基线一致。
  assert.equal(settled.state, 'UNKNOWN', `期望 UNKNOWN，实际 ${settled.state}:${settled.reason ?? ''}`);
  assert.match(String(settled.reason), /^EXIT_SCOPE_INSUFFICIENT:/, '退出证明范围不足必须给出可诊断码');
});
