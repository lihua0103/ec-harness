/** 批次 3 FAL-12：网关错误按退避真重派。
 *  - 内核：运行中（STARTING/RUNNING）才可复位 QUEUED（新 attempt 语义），失败/取消口径不混用；
 *  - 控制面：网关错误 → Run 复位 QUEUED + 派发消息延后到期 + 审计；次数用完才 FAILED(MODEL_GATEWAY_UNAVAILABLE)。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunError, transition, type RunSnapshot } from '@ec-clinical/platform-runtime';
import { PlatformControlService, type RunExecutor, type RunLaunch, type RunOutcome } from '../src/service.js';
import type { PlatformStore } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:fal12', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:fal12', kind: 'service' };
const probe = (service: PlatformControlService) => service as unknown as { store: PlatformStore };

const runningSnapshot = (patch: Partial<RunSnapshot> = {}): RunSnapshot => ({
  runId: 'run-fal12',
  state: 'RUNNING',
  revision: 3,
  cancelRequested: false,
  launchId: 'launch-1',
  fencingToken: 2,
  barrier: { inputsSettled: true, descendantsDone: false, artifactsRegistered: false, cleanedUp: false },
  ...patch,
});

const codeOf = (action: () => unknown): string => {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof RunError);
    return error.code;
  }
  throw new Error('expected RunError');
};

test('FAL-12：运行中网关重派复位为 QUEUED，保留代次并清掉旧 launch', () => {
  const next = transition(runningSnapshot(), {
    type: 'retry',
    reason: 'MODEL_GATEWAY_RETRY:GATEWAY_5XX:gateway responded 503 (attempt 1)',
  });
  assert.equal(next.state, 'QUEUED');
  assert.equal(next.revision, 4);
  assert.equal(next.fencingToken, 2, '代次不在这里抬，留给下一次派发');
  assert.equal('launchId' in next, false, 'QUEUED 不携带旧 launch');
  assert.deepEqual(next.barrier, {
    inputsSettled: false,
    descendantsDone: false,
    artifactsRegistered: false,
    cleanedUp: false,
  });
  assert.equal(next.cancelRequested, false);
});

test('FAL-12：已失败/未知或已取消的 Run 不走网关重派', () => {
  assert.equal(codeOf(() => transition(runningSnapshot({ state: 'FAILED' }), { type: 'retry', reason: 'X' })), 'RUN_TERMINAL');
  assert.equal(
    codeOf(() => transition(runningSnapshot({ state: 'QUEUED', launchId: undefined }), { type: 'retry', reason: 'X' })),
    'RUN_RETRY_STATE_INVALID',
  );
  assert.equal(
    codeOf(() => transition(runningSnapshot({ cancelRequested: true }), { type: 'retry', reason: 'X' })),
    'RUN_CANCEL_PENDING',
  );
  assert.equal(codeOf(() => transition(runningSnapshot(), { type: 'retry', reason: '  ' })), 'RUN_RETRY_REASON_REQUIRED');
});

class GatewayFailingExecutor implements RunExecutor {
  readonly kind = 'b3-fal12-gateway';
  attempts = 0;
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    this.attempts += 1;
    const outcome: RunOutcome = {
      status: 'failed',
      error: 'WORKER_FINISH_ERROR:kind=error;code=server_error;status=503',
      exitProven: true,
      cleanedUp: true,
    };
    return {
      launchId: input.launchId ?? 'launch-fal12',
      fencingToken: input.fencingToken ?? 1,
      outcome: Promise.resolve(outcome),
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const waitForState = async (service: PlatformControlService, runId: string, state: string): Promise<void> => {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (service.getRun(runId, operator).snapshot.state === state) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`run did not reach ${state}`);
};

class ManifestFailingExecutor implements RunExecutor {
  readonly kind = 'b3-fal12-manifest';
  attempts = 0;
  constructor(private readonly error: string) {}
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    this.attempts += 1;
    return {
      launchId: input.launchId ?? 'launch-fal12-manifest',
      fencingToken: input.fencingToken ?? 1,
      outcome: Promise.resolve({ status: 'failed', error: this.error, exitProven: true, cleanedUp: true }),
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

test('FAL-12：网关失败先按退避排重派，次数用完才落 Failed(MODEL_GATEWAY_UNAVAILABLE)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b3-fal12-'));
  const executor = new GatewayFailingExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor, undefined, {
    requireArtifacts: false,
  });
  try {
    service.registerApp(draft('ec.fal12'), operator);
    service.setDefaultRelease('ec.fal12', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-FAL12', appId: 'ec.fal12', appVersion: '1.0.0', title: '网关重试' },
      operator,
    );
    const run = service.createWorkRun(work.workId, { goal: '网关重试' }, operator);

    // 第一次失败：排重派（QUEUED + 派发消息延后到期），不是终态。
    const first = service.getRun(run.runId, operator);
    await service.dispatchRun(run.runId, first.snapshot.revision, supervisor);
    await waitForState(service, run.runId, 'QUEUED');
    assert.equal(probe(service).store.runRetryCount(run.runId), 1);
    const parked = probe(service).store.outboxForRun(run.runId);
    assert.ok(parked !== undefined);
    assert.equal(parked!.state, 'PENDING');
    assert.ok(Date.parse(parked!.nextAttemptAt) > Date.now() - 1_000, '派发消息按退避到期再可认领');

    // 第二次失败：仍在预算内。
    const second = service.getRun(run.runId, operator);
    await service.dispatchRun(run.runId, second.snapshot.revision, supervisor);
    await waitForState(service, run.runId, 'QUEUED');
    assert.equal(probe(service).store.runRetryCount(run.runId), 2);

    // 第三次失败：预算用完，落 FAILED 并给出可重试的网关不可用码。
    const third = service.getRun(run.runId, operator);
    await service.dispatchRun(run.runId, third.snapshot.revision, supervisor);
    await waitForState(service, run.runId, 'FAILED');
    const failed = service.getRun(run.runId, operator);
    assert.equal(failed.snapshot.reason, 'MODEL_GATEWAY_UNAVAILABLE');
    assert.equal(probe(service).store.runRetryCount(run.runId), 2, '失败收口不再追加重派事件');
    assert.equal(executor.attempts, 3);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('FAL-12：worker manifest 失败（summary 含 unavailable/503）直接 FAILED，不触发 MODEL_GATEWAY_RETRY', async () => {
  const summary = 'KNOWLEDGE_RUN_BINDING_UNAVAILABLE: knowledge service unavailable (503)';
  // 覆盖带前缀的 manifest 失败，以及历史/其它执行器可能裸传的 summary 文本。
  for (const error of [`WORKER_MANIFEST_FAILED:${summary}`, summary]) {
    const root = await mkdtemp(join(tmpdir(), 'b3-fal12-manifest-'));
    const executor = new ManifestFailingExecutor(error);
    const service = new PlatformControlService(join(root, 'control.sqlite'), executor, undefined, {
      requireArtifacts: false,
    });
    try {
      service.registerApp(draft('ec.fal12'), operator);
      service.setDefaultRelease('ec.fal12', '1.0.0', { expectedRevision: null }, operator);
      const work = service.createWork(
        { projectId: 'SYN-FAL12', appId: 'ec.fal12', appVersion: '1.0.0', title: 'manifest 失败' },
        operator,
      );
      const run = service.createWorkRun(work.workId, { goal: 'manifest 失败' }, operator);
      const current = service.getRun(run.runId, operator);
      await service.dispatchRun(run.runId, current.snapshot.revision, supervisor);
      await waitForState(service, run.runId, 'FAILED');
      const failed = service.getRun(run.runId, operator);
      assert.match(failed.snapshot.reason ?? '', /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
      assert.match(failed.snapshot.reason ?? '', /503/);
      assert.equal(probe(service).store.runRetryCount(run.runId), 0, 'manifest 失败不排网关重试');
      assert.equal(executor.attempts, 1, '直接失败，不重复派发');
    } finally {
      service.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});
