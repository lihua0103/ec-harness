/** R10 接线：启动栅栏、恢复许可与回执判定接进启动与派发路径。三个挂点各一组用例——
 *  被超代的在途 Run 启动后落 UNKNOWN；旧代次回执只留对账证据、不应用结果；旧代次派发不被认领。
 *  夹具全为合成：临时库 + 假执行器，不读任何真实项目数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  type RunExecutor,
  type RunLaunch,
  type RunOutcome,
} from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import { startControlRuntime } from '../src/bootstrap.js';
import { advanceRecoveryEpoch } from '../src/recovery/recovery-epoch.js';
import {
  RECOVERY_EPOCH_SUPERSEDED,
  SUPERSEDED_RUN_AUDIT_ACTION,
} from '../src/recovery/startup-fence.js';
import type { PlatformStore } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const T0 = '2026-01-01T00:00:10.000Z';
const T1 = '2026-01-01T00:00:20.000Z';
const ACTOR = 'service:startup';
const operator: Principal = { actorId: 'session:fence-wiring', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:fence-wiring', kind: 'service' };

/** 私有 store 只读探针：审计与栅栏行都从既有读口取，不新写落库。 */
const storeOf = (service: PlatformControlService): PlatformStore =>
  (service as unknown as { store: PlatformStore }).store;

const auditActions = (service: PlatformControlService): string[] =>
  storeOf(service).auditList(0, 500).items.map((entry) => entry.action);

const auditEntry = (service: PlatformControlService, action: string) =>
  storeOf(service).auditList(0, 500).items.find((entry) => entry.action === action);

const waitFor = async (check: () => boolean, label: string): Promise<void> => {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
};

/** 派发后不自动回结果的执行器：由用例决定何时交回执。 */
class DeferredExecutor implements RunExecutor {
  readonly kind = 'deferred';
  launches: string[] = [];
  private deferred: { resolve: (outcome: RunOutcome) => void } | null = null;
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    this.launches.push(input.launchId ?? '');
    const outcome = new Promise<RunOutcome>((resolve) => {
      this.deferred = { resolve };
    });
    return { launchId: input.launchId ?? 'launch', fencingToken: input.fencingToken ?? 1, outcome };
  }
  settle(outcome: RunOutcome): void {
    this.deferred?.resolve(outcome);
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

/** 绝不允许被调用的执行器：认领被拒时一个进程都不该起。 */
class ForbiddenExecutor implements RunExecutor {
  readonly kind = 'must-not-run';
  launches = 0;
  async dispatch(): Promise<never> {
    this.launches++;
    throw new Error('a rejected claim must never reach the executor');
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

test('被超代 Run：启动装栅栏后落 UNKNOWN（RECOVERY_EPOCH_SUPERSEDED）并留审计', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-startup-fence-wiring-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new DeferredExecutor());
  try {
    const store = storeOf(service);
    // 旁车权威代次推进到 2；库内先装到 1，再让启动路径发现落后。
    advanceRecoveryEpoch(store.storePath, { reason: 'RESTORE', actor: ACTOR, at: T0 });
    advanceRecoveryEpoch(store.storePath, { reason: 'RESTORE', actor: ACTOR, at: T1 });
    store.recoveryFenceInstall({ authorityEpoch: 1, actor: ACTOR, now: T0 });
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', { goal: 'synthetic' }, operator);
    const dispatched = await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    assert.equal(dispatched.snapshot.state, 'STARTING');
    const runtime = startControlRuntime(service, { reconcileOnStartup: true });
    try {
      const record = service.getRun(run.runId, operator);
      assert.equal(record.snapshot.state, 'UNKNOWN', '被超代在途 Run 必须落 UNKNOWN');
      assert.equal(record.snapshot.reason, RECOVERY_EPOCH_SUPERSEDED);
      assert.equal(store.recoveryFenceRead()?.installedEpoch, 2, '栅栏装到权威代次');
      const superseded = auditEntry(service, SUPERSEDED_RUN_AUDIT_ACTION);
      assert.ok(superseded, '每个被记 UNKNOWN 的 Run 一条审计');
      assert.equal(superseded?.target, run.runId);
    } finally {
      runtime.stop();
    }
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('RECONCILE_ONLY：旧代次回执只留对账证据，不应用结果', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-receipt-fence-'));
  const executor = new DeferredExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor);
  try {
    const store = storeOf(service);
    store.recoveryFenceInstall({ authorityEpoch: 2, actor: ACTOR, now: T0 });
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', { goal: 'synthetic' }, operator);
    const dispatched = await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    assert.equal(dispatched.snapshot.state, 'STARTING');
    const launchId = dispatched.snapshot.launchId;
    assert.ok(launchId, 'dispatch 必须绑定 launch');
    // 合成一份旧代次回执：该 launch 行记的是第 1 代，而库内已装第 2 代。
    store.db
      .prepare('UPDATE launch_attempts SET recovery_epoch=1 WHERE launch_id=?')
      .run(launchId);
    executor.settle({
      status: 'succeeded',
      exitProven: true,
      cleanedUp: true,
      finishReason: 'completed',
      finalResponse: 'done',
    });
    await waitFor(() => auditActions(service).includes('RUN_OUTCOME_FENCE_HELD'), 'fence-held audit');
    const record = service.getRun(run.runId, operator);
    assert.equal(record.snapshot.state, 'STARTING', '旧代次回执不得把 Run 应用成终态');
    assert.equal(record.snapshot.reason, undefined);
    const held = auditEntry(service, 'RUN_OUTCOME_FENCE_HELD');
    assert.equal((held?.details as { verdict?: string }).verdict, 'RECONCILE_ONLY');
    assert.equal((held?.details as { itemEpoch?: number }).itemEpoch, 1);
    assert.ok(!auditActions(service).includes('RUN_FINISH'), '不应用结果即没有完成迁移');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('REJECT：旧代次派发不被认领，Run 保持 QUEUED 且不起进程', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-claim-fence-'));
  const executor = new ForbiddenExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor);
  try {
    const store = storeOf(service);
    store.recoveryFenceInstall({ authorityEpoch: 1, actor: ACTOR, now: T0 });
    service.registerApp(draft(), operator);
    // 派发消息在库内第 1 代签发；随后栅栏推进到 2，这条认领就成了旧代次。
    const run = service.createRun('listing', '1.0.0', { goal: 'synthetic' }, operator);
    store.recoveryFenceInstall({ authorityEpoch: 2, actor: ACTOR, now: T1 });
    await assert.rejects(
      () => service.dispatchRun(run.runId, run.snapshot.revision, supervisor),
      (error: unknown) => error instanceof PlatformError && error.code === 'RUN_DISPATCH_FENCE_REJECTED',
    );
    const record = service.getRun(run.runId, operator);
    assert.equal(record.snapshot.state, 'QUEUED', 'REJECT 时 Run 保持原状态');
    assert.equal(record.snapshot.launchId, undefined, '没有被绑定的 launch');
    assert.equal(executor.launches, 0, '执行器一次都没被调用');
    const attempts = store.db
      .prepare('SELECT COUNT(*) AS count FROM launch_attempts WHERE run_id=?')
      .get(run.runId) as { count: number };
    assert.equal(Number(attempts.count), 0, '不写 attempt');
    const claims = store.db
      .prepare('SELECT COUNT(*) AS count FROM dispatch_claims WHERE run_id=?')
      .get(run.runId) as { count: number };
    assert.equal(Number(claims.count), 0, '不占派发槽');
    const rejected = auditEntry(service, 'RUN_DISPATCH_FENCE_REJECTED');
    assert.equal((rejected?.details as { verdict?: string }).verdict, 'REJECT');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
