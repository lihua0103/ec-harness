/** RUN-01/RUN-06 验收测试：把需求原文的「已实现」变成可复现证据。
 *  RUN-01：旧 Work/未启用队形的 Work 每 Work 一个活动 Run；队形 Work 按（Work、队形身份、步骤）
 *  一个活动 attempt；全部步骤终态才收束。RUN-06：UNKNOWN 不自动恢复为新进程；重启装栅栏把被
 *  超代在途 Run 记 UNKNOWN/RECOVERY_EPOCH_SUPERSEDED；UNKNOWN 按证据解除，缺证据被拒。
 *  夹具沿用既有测试风格：临时 sqlite + 内存假端口，不新建 PG 库。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FormationError, type Formation } from '@ec-clinical/platform-runtime';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { PlatformStore } from '../src/store.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';
import { ChildProcessWorkerExecutor } from '../src/child-worker.js';
import { advanceRecoveryEpoch } from '../src/recovery/recovery-epoch.js';
import { installRecoveryFence } from '../src/recovery/epoch-fence.js';
import { applyLevel7Schema } from '../src/recovery/recovery-fence-schema.js';
import { RECOVERY_EPOCH_SUPERSEDED, ensureStartupFence } from '../src/recovery/startup-fence.js';
import {
  isFormationComplete, resolveStepUnknown, type FormationExecutorPorts,
} from '../src/formation-executor/formation-executor.js';
import type { FormationSnapshot } from '../src/formation-store.js';
import type { FormationStepAttemptRecord } from '../src/formation-attempt-store.js';

const operator: Principal = { actorId: 'session:run-01-06', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:run-01-06', kind: 'service' };
const AT = '2026-12-11T00:00:00.000Z';
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

class NoopExecutor implements RunExecutor {
  readonly kind = 'noop';
  async dispatch(input: { inputs?: unknown[]; launchId?: string; fencingToken?: number }) {
    return { launchId: input.launchId ?? 'launch-1', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const setupService = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-run-01-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor());
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  return { root, service };
};

const teardownService = async (ctx: { root: string; service: PlatformControlService }) => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

// ── RUN-01-a：同一 Work 已有活动 Run 时第二次 enqueue 被拒 ──────────────────────────────────
test('RUN-01-a：同一 Work 已有活动 Run 时第二次创建被 WORK_ACTIVE_RUN_EXISTS 拒绝', async () => {
  const ctx = await setupService();
  try {
    const work = ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '准入互斥' },
      operator,
    );
    const first = ctx.service.createWorkRun(work.workId, { goal: 'first' }, operator);
    assert.equal(first.workId, work.workId);
    assert.equal(first.snapshot.state, 'QUEUED');
    assert.throws(
      () => ctx.service.createWorkRun(work.workId, { goal: 'second' }, operator),
      isPlatformError('WORK_ACTIVE_RUN_EXISTS'),
    );
  } finally {
    await teardownService(ctx);
  }
});

// ── RUN-01-b：队形 Work 下同一 (work, formation, step) 只有一个活动 Run ────────────────────
const planDocument = {
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan-run-01',
  version: 1,
  // 场景必须登记在册（selectScenario 对未登记声明失败关闭）：用内置 listing.produce。
  scenarioId: 'listing.produce',
  predicateRegistryRevision: 'pred-1',
  steps: [
    {
      stepId: 'step-a', roleId: 'role-a', dependsOn: [], inputs: [], outputs: [],
      alternativeTools: [], evidenceRefs: [], doneWhen: { predicateIds: ['pred-1'] },
      budget: { tokens: 1000, durationMs: 60_000 }, started: false,
    },
    {
      stepId: 'step-b', roleId: 'role-b', dependsOn: [], inputs: [], outputs: [],
      alternativeTools: [], evidenceRefs: [], doneWhen: { predicateIds: ['pred-1'] },
      budget: { tokens: 1000, durationMs: 60_000 }, started: false,
    },
  ],
  budget: { maxSteps: 4, maxTokens: 8000, maxDurationMs: 600_000, maxRetries: 1, maxConcurrency: 2 },
};

const setupFormationWork = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-run-01-formation-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor());
  service.registerApp(draft('ec.listing'), operator);
  service.setDefaultRelease('ec.listing', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork(
    { projectId: 'SYN-001', appId: 'ec.listing', appVersion: '1.0.0', title: '队形准入' },
    operator,
  );
  const store = (service as unknown as { store: PlatformStore }).store;
  store.orchestrationPlanInsert({
    workId: work.workId,
    planId: 'plan-run-01',
    version: 1,
    parentVersion: null,
    scenarioId: 'listing.produce',
    triggerObservationRef: null,
    changeReason: null,
    status: 'ACTIVE',
    digest: 'c'.repeat(64),
    document: JSON.stringify(planDocument),
    createdAt: AT,
  });
  store.formationInsert(
    {
      formationId: 'form-run-01', workId: work.workId, runId: 'seed-run', scenarioId: 'listing.produce',
      formationKind: 'pipeline', planRevision: 1, state: 'RUNNING', createdAt: AT, updatedAt: AT,
      planId: 'plan-run-01', planVersion: 1, maxConcurrency: 2, degradable: '{}',
      degradations: '[]', resolutions: '[]', cancelRequested: 0,
    },
    [
      { formationId: 'form-run-01', stepId: 'step-a', roleId: 'role-a', kind: 'work', dependsOn: [], position: 0, state: 'PENDING', attempts: 0, updatedAt: AT },
      { formationId: 'form-run-01', stepId: 'step-b', roleId: 'role-b', kind: 'work', dependsOn: [], position: 1, state: 'PENDING', attempts: 0, updatedAt: AT },
    ],
  );
  return { root, service, workId: work.workId };
};

test('RUN-01-b：队形同一 (work, formation, step) 第二个活动 Run 被唯一索引拒绝，不同步骤可并行', async () => {
  const ctx = await setupFormationWork();
  const request = (stepId: string, roleId: string, attempt: number) => ({
    formationId: 'form-run-01',
    workId: ctx.workId,
    planId: 'plan-run-01',
    stepId,
    roleId,
    attempt,
  });
  const options = { initiator: operator, goal: '合成队形工作' };
  try {
    ctx.service.createFormationStepRun(request('step-a', 'role-a', 1), options);
    // 不同步骤在同一 Work 上并行：不被 per-step 准入拒绝。
    const stepB = ctx.service.createFormationStepRun(request('step-b', 'role-b', 1), options);
    assert.equal(ctx.service.getRun(stepB, operator).snapshot.state, 'QUEUED');
    // 同一步骤的第二个活动 attempt 撞 runs_one_active_per_formation_step。
    assert.throws(
      () => ctx.service.createFormationStepRun(request('step-a', 'role-a', 2), options),
      (error: unknown) => error instanceof Error && /runs_one_active_per_formation_step|UNIQUE/.test(error.message),
    );
  } finally {
    await teardownService(ctx);
  }
});

// ── RUN-01-c：全部 step 到终态时 isFormationComplete 为真 ───────────────────────────────────
const formationWith = (states: ReadonlyArray<Formation['steps'][number]['state']>): Formation => ({
  scenarioId: 'scenario.complete',
  planId: 'plan.complete',
  planVersion: 1,
  maxConcurrency: 2,
  degradable: {},
  steps: states.map((state, index) => ({
    stepId: `step-${index}`,
    roleId: `role-${index}`,
    kind: 'lead' as const,
    dependsOn: [],
    state,
    attempts: 1,
  })),
  degradations: [],
  resolutions: [],
  cancelRequested: false,
});

test('RUN-01-c：全部 step 终态时 isFormationComplete 为真，存在未终态步骤时为假', () => {
  assert.equal(isFormationComplete(formationWith(['DONE', 'DONE'])), true);
  assert.equal(isFormationComplete(formationWith(['DONE', 'FAILED', 'CANCELLED', 'SKIPPED', 'DEGRADED'])), true);
  for (const state of ['PENDING', 'RUNNING', 'UNKNOWN'] as const) {
    assert.equal(isFormationComplete(formationWith(['DONE', state])), false, `${state} 未收束`);
  }
});

// ── RUN-06-a：UNKNOWN 不被自动恢复为新进程（残留探测拒绝新 launch） ────────────────────────
const MARKER_RUNNER = `import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PgConnection } from '../src/pg/pg-connection.js';
await writeFile(join(dirname(fileURLToPath(import.meta.url)), 'spawned.marker'), 'spawned');
`;

const waitForTerminal = async (service: PlatformControlService, runId: string): Promise<string> => {
  for (let attempt = 0; attempt < 400; attempt++) {
    const state = service.getRun(runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('run did not reach a terminal state');
};

test('RUN-06-a：检测到残留进程树时拒绝新 launch 并记 UNKNOWN，不自动重启', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-run-06-residual-'));
  const workspace = join(root, 'work');
  const dshHome = join(root, 'worker-home');
  await mkdir(workspace, { recursive: true });
  await mkdir(dshHome, { recursive: true });
  const runnerPath = join(root, 'runner.mjs');
  await writeFile(runnerPath, MARKER_RUNNER);
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    service.setExecutor(new ChildProcessWorkerExecutor({
      profile: 'worker',
      dshHome,
      workspace,
      runtimeBundleDigest: 'b'.repeat(64),
      runnerPath,
      developmentDouble: true,
      timeoutMs: 20_000,
      killTimeoutMs: 3000,
      residualProbe: async () => ({ active: true, launchId: 'leftover-launch', pids: [4242] }),
    }, {
      record: (launchId, proven) => service.recordExitEvidence(launchId, proven),
      read: (launchId) => service.readExitEvidence(launchId),
    }));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    assert.equal(await waitForTerminal(service, run.runId), 'UNKNOWN');
    assert.match(service.getRun(run.runId, operator).snapshot.reason ?? '', /WORKER_PROCESS_TREE_RESIDUAL/);
    assert.equal(service.attempts(run.runId, operator)[0].state, 'UNKNOWN');
    assert.equal(existsSync(join(root, 'spawned.marker')), false, '残留未清时不得启动新进程');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ── RUN-06-b：启动栅栏在 epoch 过期时把在途 Run 记 UNKNOWN/RECOVERY_EPOCH_SUPERSEDED ───────
const freshFenceDb = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-run-06-fence-'));
  const storePath = join(dir, 'control.sqlite');
  const store = new PlatformStore(storePath);
  const db = store.db;
  applyLevel7Schema(db);
  return { dir, db, store, storePath };
};

test('RUN-06-b：旁车 epoch 超前时装栅栏，在途 Run 记 UNKNOWN 且原因为 RECOVERY_EPOCH_SUPERSEDED', () => {
  const { dir, db, store, storePath } = freshFenceDb();
  try {
    installRecoveryFence(db, { authorityEpoch: 1, actor: supervisor.actorId, now: AT });
    advanceRecoveryEpoch(storePath, { reason: 'RESTORE', actor: supervisor.actorId, at: AT });
    advanceRecoveryEpoch(storePath, { reason: 'RESTORE', actor: supervisor.actorId, at: AT });
    const calls: Array<{ runId: string; reason: string }> = [];
    const report = ensureStartupFence(db, {
      inFlightRuns: () => [{ runId: 'run-in-flight', state: 'RUNNING', revision: 9 }],
      markRunUnknown: (input) => {
        calls.push({ runId: input.runId, reason: input.reason });
        return true;
      },
      audit: () => {},
    }, { storePath, actor: supervisor.actorId, now: AT });
    assert.equal(report.kind, 'RECOVERY');
    assert.equal(report.toEpoch, 2);
    assert.deepEqual(report.runsMarkedUnknown, ['run-in-flight']);
    assert.deepEqual(calls, [{ runId: 'run-in-flight', reason: RECOVERY_EPOCH_SUPERSEDED }]);
  } finally {
    
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── RUN-06-c：UNKNOWN 按证据解除，缺 evidenceRef 被拒 ─────────────────────────────────────
const RUN_UNKNOWN_ID = 'form-run-06:draft:1';

const unknownFormationSnapshot = (): FormationSnapshot => ({
  formation: {
    formationId: 'form-run-06', workId: 'work-run-06', runId: 'seed-run', scenarioId: 'scenario.unknown',
    formationKind: 'single-direct', planRevision: 1, state: 'RUNNING', createdAt: AT, updatedAt: AT,
    planId: 'plan-run-06', planVersion: 1, maxConcurrency: 1, degradable: '{}',
    degradations: '[]', resolutions: '[]', cancelRequested: 0,
  },
  steps: [{
    formationId: 'form-run-06', stepId: 'draft', roleId: 'role.lead', kind: 'lead', dependsOn: [],
    position: 0, state: 'UNKNOWN', attempts: 1, activeRunId: RUN_UNKNOWN_ID, updatedAt: AT,
  }],
});

const unknownAttempt = (): FormationStepAttemptRecord => ({
  formationId: 'form-run-06', stepId: 'draft', attempt: 1, runId: RUN_UNKNOWN_ID,
  outcome: 'UNKNOWN', claimedAt: AT, settledAt: AT,
});

const stubPorts = (overrides: Partial<FormationExecutorPorts>): FormationExecutorPorts => ({
  formationInsert: () => {},
  formationGet: () => undefined,
  formationStepUpdate: () => true,
  formationHandoffAppend: () => {},
  formationAttemptInsert: () => {},
  formationAttemptSettle: () => true,
  formationAttemptByRun: () => undefined,
  scenarioOf: () => undefined,
  createStepRun: () => '',
  dispatchStepRun: async () => {},
  runResultOf: () => undefined,
  now: () => AT,
  ...overrides,
});

test('RUN-06-c：UNKNOWN 解除缺 evidenceRef 抛 RESOLUTION_EVIDENCE_REQUIRED，带证据则 RESOLVED', () => {
  const patches: string[] = [];
  const ports = stubPorts({
    formationGet: () => unknownFormationSnapshot(),
    formationAttemptByRun: (runId) => (runId === RUN_UNKNOWN_ID ? unknownAttempt() : undefined),
    formationStepUpdate: (_formationId, stepId) => {
      patches.push(stepId);
      return true;
    },
  });
  assert.throws(
    () => resolveStepUnknown(ports, { runId: RUN_UNKNOWN_ID, disposition: 'DONE', evidenceRef: '' }),
    (error: unknown) => error instanceof FormationError && error.code === 'RESOLUTION_EVIDENCE_REQUIRED',
  );
  assert.deepEqual(patches, [], '缺证据不得落任何步骤补丁');
  assert.equal(
    resolveStepUnknown(ports, { runId: RUN_UNKNOWN_ID, disposition: 'DONE', evidenceRef: 'evidence.reconcile', outputRevision: 11 }),
    'RESOLVED',
  );
  assert.deepEqual(patches, ['draft']);
});
