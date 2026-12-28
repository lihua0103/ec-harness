/** IDN-03 在途撤权用例：企业项目成员被撤权后，在途队形立即停止编排并封存（队形置 STOPPED、
 *  未派发步骤与 QUEUED 步骤 Run 取消、在跑步骤做完当前步）；派发遇撤权归还步骤认领槽；交付
 *  封包按「最新队形 STOPPED 且其发起人未重新授权、或发起人已撤权」拦截，重新授权后放行且
 *  队形不恢复；未注入成员通道时 pump 与封包行为与现状一致。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunOutcome } from '../src/service.js';
import { PlatformStore, type WorkRecord } from '../src/store.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import {
  InMemoryMembershipChannel, isMembershipActive, PersistentMembershipChannel, TenantChannelStore,
} from '../src/identity/tenant-channel.js';
import { dispatchStepRuns, type FormationExecutorPorts } from '../src/formation-executor/formation-executor.js';
import type { FormationRecord, FormationStepRecord } from '../src/formation-store.js';
import type { FormationStepAttemptRecord } from '../src/formation-attempt-store.js';
import {
  createScenarioRegistry, type ScenarioRegistry,
} from '../src/scenarios/scenario-registry.js';
import { templateScenario } from '../src/scenarios/templates.v1.js';
import { draft, withDescriptor } from './helpers.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

const operator: Principal = { actorId: 'session:idn-03', kind: 'operator' };
const formationOwner: Principal = { actorId: 'session:formation-owner', kind: 'operator' };
const scheduler: Principal = { actorId: 'service:scheduler', kind: 'service' };
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const KNOWN_ROLES = [
  'clinical.dm-programmer', 'clinical.dm', 'clinical.dm-lead', 'clinical.dbd',
  'clinical.stats', 'clinical.medical', 'clinical.qc', 'clinical.pm',
];
const roleExists = (roleId: string) => KNOWN_ROLES.includes(roleId);

const scenarioRegistry = (): ScenarioRegistry => {
  const registry = createScenarioRegistry({ roleExists });
  // 同步模板启动入口（startWorkFormation）配模板场景声明：内置 dvp.produce 已转自主规划，
  // 模板声明保留合著结构（lead/contribute/integrate/review），本组用例按模板步骤 id 断言。
  const template = templateScenario('dvp.produce');
  if (template === undefined) throw new Error('templateScenario(dvp.produce) missing');
  registry.register(template, { purpose: 'evaluation' });
  return registry;
};

/** 成员事件：撤权与重新授予都取稍晚于基准的生效时刻，判定读数（Date.now）不晚于它。 */
const publishMembership = (
  channel: InMemoryMembershipChannel,
  kind: 'granted' | 'revoked',
  subjectId: string,
  effectiveAt: number,
): void => {
  channel.publish({
    eventId: `${kind}-${subjectId}-${effectiveAt}`,
    kind,
    projectId: 'SYN-001',
    subjectId,
    effectiveAt,
    source: 'idn-03-test',
  });
};
const revoke = (channel: InMemoryMembershipChannel, subjectId: string): void =>
  publishMembership(channel, 'revoked', subjectId, Date.now() - 2_000);
const regrant = (channel: InMemoryMembershipChannel, subjectId: string): void =>
  publishMembership(channel, 'granted', subjectId, Date.now() - 1_000);

/** 可控结局执行器：dispatch 记下在途 launch，结局由测试显式放行，供终态结算路径使用。 */
class ControlledExecutor implements RunExecutor {
  readonly kind = 'controlled';
  private readonly pending = new Map<string, (outcome: RunOutcome) => void>();
  async dispatch(input: { launchId?: string }) {
    const launchId = input.launchId ?? `launch-${this.pending.size}`;
    return {
      launchId,
      fencingToken: 1,
      outcome: new Promise<RunOutcome>((resolve) => {
        this.pending.set(launchId, resolve);
      }),
    };
  }
  succeedAll(): void {
    for (const resolve of this.pending.values()) {
      resolve({
        status: 'succeeded', exitProven: true, cleanedUp: true, finishReason: 'completed',
        descendantsDone: true, consumedThrough: 1, artifacts: [],
      } as RunOutcome);
    }
    this.pending.clear();
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

/** 固定成功结局执行器（封包夹具）：产出一份真实工件文件供封包冻结。 */
class OutcomeExecutor implements RunExecutor {
  readonly kind = 'outcome';
  constructor(private readonly outcome: RunOutcome) {}
  async dispatch(input: { launchId?: string }) {
    return { launchId: input.launchId ?? 'launch-idn-03', fencingToken: 1, outcome: Promise.resolve(this.outcome) };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

interface Ctx {
  root: string;
  service: PlatformControlService;
  store: PlatformStore;
  executor: ControlledExecutor;
  workId: string;
}

const probe = (service: PlatformControlService) =>
  (service as unknown as { store: PlatformStore }).store;

/** 队形夹具：ec.dvp + 默认场景（主笔 lead + 5 条供稿），开关打开，可注入成员通道。 */
const setupFormation = async (options: { channel?: InMemoryMembershipChannel } = {}): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-idn-03-'));
  const executor = new ControlledExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor, undefined, {
    scenarios: scenarioRegistry(),
    requireArtifacts: false,
  });
  service.registerApp(withDescriptor(draft('ec.dvp'), { defaultScenario: 'dvp.produce' }), operator);
  service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork(
    { projectId: 'SYN-001', appId: 'ec.dvp', appVersion: '1.0.0', title: 'IDN-03 在途撤权', goal: '合成队形工作的总目标' },
    operator,
  );
  if (options.channel !== undefined) service.setMembershipChannel(options.channel);
  service.setFormationEnabled(true);
  return { root, service, store: probe(service), executor, workId: work.workId };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

/** 轮询等待异步结算落库；超时按断言失败处理。 */
const waitFor = async (predicate: () => boolean, what: string): Promise<void> => {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), `等待超时：${what}`);
};

const auditItems = (ctx: Ctx) => ctx.service.audit(0, 100, operator).items;

test('isMembershipActive：通道未注入视为在册；撤权生效判已撤；更晚重新授予恢复在册', (t) => {
  const input = (now: number) => ({ projectId: 'SYN-001', subjectId: 'session:idn-03', now });
  assert.equal(isMembershipActive(undefined, input(1_000)), true, '通道未注入即无门禁');
  const channel = new InMemoryMembershipChannel();
  assert.equal(isMembershipActive(channel, input(1_000)), true, '无事件即在册');
  channel.publish({ eventId: 'g1', kind: 'granted', projectId: 'SYN-001', subjectId: 'session:idn-03', effectiveAt: 500, source: 'dir' });
  channel.publish({ eventId: 'r1', kind: 'revoked', projectId: 'SYN-001', subjectId: 'session:idn-03', effectiveAt: 900, source: 'dir' });
  assert.equal(isMembershipActive(channel, input(1_000)), false, '撤权生效即已撤权');
  assert.equal(isMembershipActive(channel, input(800)), true, '生效时刻之前仍在册');
  channel.publish({ eventId: 'g2', kind: 'granted', projectId: 'SYN-001', subjectId: 'session:idn-03', effectiveAt: 1_100, source: 'dir' });
  assert.equal(isMembershipActive(channel, input(1_200)), true, '更晚的重新授予恢复在册');
  // 持久通道：事件经 TenantChannelStore 落库后由 PersistentMembershipChannel 回读判定。
  const persistent = new PersistentMembershipChannel(new TenantChannelStore(openFixtureDb(t)));
  persistent.append({
    eventId: 'r2', kind: 'revoked', projectId: 'SYN-001', subjectId: 'session:idn-03', effectiveAt: 900, source: 'dir',
  });
  assert.equal(isMembershipActive(persistent, input(1_000)), false, '落库历史（重启可回读）仍判已撤权');
});

test('泵遇撤权：第一步 DONE 后发起人撤权，剩余步骤 CANCELLED、队形 STOPPED、审计留痕、无新派发', async (t) => {
  const channel = new InMemoryMembershipChannel();
  const ctx = await setupFormation({ channel });
  try {
    ctx.service.startWorkFormation(ctx.workId, {}, operator);
    const first = await ctx.service.pumpFormations(scheduler);
    assert.equal(first.dispatched, 1, '主笔步骤应已派发');
    ctx.executor.succeedAll();
    await waitFor(() =>
      ctx.store.formationLatestByWork(ctx.workId)?.steps.find((step) => step.stepId === 'lead')?.state === 'DONE',
    '主笔步骤应在终态结算后变为 DONE');
    revoke(channel, operator.actorId);
    const second = await ctx.service.pumpFormations(scheduler);
    assert.equal(second.launched, 0);
    assert.equal(second.dispatched, 0);
    assert.equal(second.failed, 0);
    const snapshot = ctx.store.formationLatestByWork(ctx.workId);
    assert.ok(snapshot !== undefined);
    assert.equal(snapshot.formation.state, 'STOPPED', '队形应被封存为 STOPPED');
    assert.equal(snapshot.steps.find((step) => step.stepId === 'lead')?.state, 'DONE', '已完成的步骤保持 DONE');
    assert.ok(
      snapshot.steps.every((step) => step.state === 'DONE' || step.state === 'CANCELLED'),
      '未派发步骤应全部 CANCELLED',
    );
    const stopped = auditItems(ctx).filter((entry) => entry.action === 'FORMATION_STOPPED_ACCESS_REVOKED');
    assert.equal(stopped.length, 1);
    const details = stopped[0]?.details as Record<string, unknown>;
    assert.equal(details.workId, ctx.workId);
    assert.equal(details.initiatedBy, operator.actorId);
    // 再泵：封存队形不再参与编排，重新授权也不自动恢复。
    const third = await ctx.service.pumpFormations(scheduler);
    assert.equal(third.formations, 0);
  } finally {
    await teardown(ctx);
  }
});

test('QUEUED 步骤 Run 遇撤权：Run 取消、认领槽释放、步骤 CANCELLED、队形 STOPPED', async (t) => {
  const channel = new InMemoryMembershipChannel();
  const ctx = await setupFormation({ channel });
  try {
    // 数据授权复核恒拒（非撤权错误）：派发失败、Run 留 QUEUED，构造「已认领未派发」的在途形态。
    ctx.service.setDispatchAuthorizationRecheck(() => {
      throw new PlatformError('DATA_AUTHORIZATION_DENIED', 'synthetic');
    });
    ctx.service.startWorkFormation(ctx.workId, {}, operator);
    const first = await ctx.service.pumpFormations(scheduler);
    assert.equal(first.failed, 1, '派发应被数据授权复核拒绝');
    const runId = auditItems(ctx).find((entry) => entry.action === 'FORMATION_STEP_RUN_CREATED')?.target ?? '';
    assert.match(runId, /^fs-/);
    assert.equal(ctx.service.getRun(runId, operator).snapshot.state, 'QUEUED');
    revoke(channel, operator.actorId);
    const second = await ctx.service.pumpFormations(scheduler);
    assert.equal(second.launched, 0);
    assert.equal(second.dispatched, 0);
    assert.equal(ctx.service.getRun(runId, operator).snapshot.state, 'CANCELLED', 'QUEUED 步骤 Run 应被取消');
    const snapshot = ctx.store.formationLatestByWork(ctx.workId);
    assert.ok(snapshot !== undefined);
    assert.equal(snapshot.formation.state, 'STOPPED');
    const lead = snapshot.steps.find((step) => step.stepId === 'lead');
    assert.equal(lead?.state, 'CANCELLED');
    assert.equal(lead?.activeRunId, undefined, '认领槽应已释放（active_run_id 清空）');
    assert.ok(snapshot.steps.every((step) => step.state === 'CANCELLED'));
  } finally {
    await teardown(ctx);
  }
});

test('dispatchStepRuns 撤权路径：归还步骤槽（可再次认领）且不外抛；其他错误维持现状不归还', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-idn-03-executor-'));
  const store = new PlatformStore(join(root, 'executor.sqlite'));
  try {
    const at = '2026-01-01T00:00:00.000Z';
    const formation: FormationRecord = {
      formationId: 'form-idn-03', workId: 'w-idn-03', runId: 'form-idn-03', scenarioId: 'scenario.executor',
      formationKind: 'coauthor', planRevision: 1, state: 'ACTIVE', planId: 'plan-idn-03', planVersion: 1,
      maxConcurrency: 2, degradable: '{}', degradations: '[]', resolutions: '[]', cancelRequested: 0,
      initiatedBy: operator.actorId, initiatorKind: 'operator', createdAt: at, updatedAt: at,
    };
    const step: FormationStepRecord = {
      formationId: 'form-idn-03', stepId: 'draft', roleId: 'role.lead', kind: 'draft', dependsOn: [],
      position: 0, state: 'PENDING', attempts: 0, updatedAt: at,
    };
    store.formationInsert(formation, [step]);
    assert.equal(store.formationStepClaim('form-idn-03', 'draft', 'run-1'), true);
    const attempt: FormationStepAttemptRecord = {
      formationId: 'form-idn-03', stepId: 'draft', attempt: 1, runId: 'run-1',
      outcome: null, claimedAt: at, settledAt: null,
    };
    store.formationAttemptInsert(attempt);
    const ports: FormationExecutorPorts = {
      formationInsert: () => {},
      formationGet: (formationId) => store.formationGet(formationId),
      formationStepUpdate: (formationId, stepId, patch) => store.formationStepUpdate(formationId, stepId, patch),
      formationHandoffAppend: () => {},
      formationAttemptInsert: () => {},
      formationAttemptSettle: () => false,
      formationAttemptByRun: (runId) => store.formationAttemptByRun(runId),
      scenarioOf: () => undefined,
      createStepRun: () => 'run-unused',
      dispatchStepRun: async () => {
        throw new PlatformError('ACCESS_REVOKED', 'run-1');
      },
      runResultOf: () => undefined,
      now: () => at,
      formationStepRelease: (formationId, stepId, runId) => store.formationStepRelease(formationId, stepId, runId),
    };
    const result = await dispatchStepRuns(ports, ['run-1']);
    assert.deepEqual(result, { dispatched: 0, failed: 1 }, '撤权按失败计数，不外抛');
    const released = store.formationGet('form-idn-03')?.steps[0];
    assert.equal(released?.activeRunId, undefined, '撤权派发失败应归还认领槽（active_run_id 清空）');
    assert.equal(store.formationStepClaim('form-idn-03', 'draft', 'run-2'), true, '槽位释放后步骤可再次认领');
    // 对照：非撤权错误维持现状，不归还槽位。
    assert.equal(store.formationStepRelease('form-idn-03', 'draft', 'run-2'), true);
    assert.equal(store.formationStepClaim('form-idn-03', 'draft', 'run-3'), true);
    const portsOtherError: FormationExecutorPorts = {
      ...ports,
      dispatchStepRun: async () => {
        throw new PlatformError('DATA_AUTHORIZATION_DENIED', 'run-3');
      },
    };
    await dispatchStepRuns(portsOtherError, ['run-3']);
    assert.equal(
      store.formationGet('form-idn-03')?.steps[0]?.activeRunId, 'run-3',
      '非撤权错误不归还认领槽',
    );
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

/** 封包夹具：一份带真实工件的成功 Run，另按状态直接落一行队形（封包拦截只看最新队形行）。 */
const setupSeal = async (options: { formationState?: string; initiatedBy?: string } = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-idn-03-seal-'));
  const filesDir = join(root, 'worker-out');
  await mkdir(filesDir, { recursive: true });
  const content = '# idn-03 deliverable';
  const sourcePath = join(filesDir, 'report.md');
  await writeFile(sourcePath, content);
  const outcome: RunOutcome = {
    status: 'succeeded', exitProven: true, cleanedUp: true, finishReason: 'completed',
    descendantsDone: true, consumedThrough: 1,
    artifacts: [{
      name: 'report.md',
      digest: createHash('sha256').update(content).digest('hex'),
      bytes: Buffer.byteLength(content),
      sourcePath,
    }],
  } as RunOutcome;
  const service = new PlatformControlService(join(root, 'control.sqlite'), new OutcomeExecutor(outcome), undefined, {});
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const work: WorkRecord = service.createWork(
    { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 'IDN-03 封包' },
    operator,
  );
  const run = service.createWorkRun(work.workId, { goal: '产出交付物' }, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, scheduler);
  await waitFor(() => ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(
    service.getRun(run.runId, operator).snapshot.state,
  ), 'Run 应到终态');
  const at = '2026-01-01T00:00:00.000Z';
  const store = probe(service);
  store.formationInsert({
    formationId: 'form-seal', workId: work.workId, runId: 'form-seal', scenarioId: 'scenario.seal',
    formationKind: 'coauthor', planRevision: 1, state: options.formationState ?? 'ACTIVE',
    planId: 'plan-seal', planVersion: 1, maxConcurrency: 2, degradable: '{}', degradations: '[]',
    resolutions: '[]', cancelRequested: 0,
    initiatedBy: options.initiatedBy ?? operator.actorId, initiatorKind: 'operator',
    createdAt: at, updatedAt: at,
  }, []);
  return { root, service, store, work, run };
};

const teardownSeal = async (ctx: Awaited<ReturnType<typeof setupSeal>>): Promise<void> => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

test('封包回归：未注入成员通道时，有队形的 Work 封包行为与现状一致', async (t) => {
  const ctx = await setupSeal();
  try {
    const pkg = ctx.service.sealDeliveryPackage(ctx.work.workId, { runId: ctx.run.runId }, operator);
    assert.equal(pkg.state, 'SEALED');
  } finally {
    await teardownSeal(ctx);
  }
});

test('封包拦截：最新队形 STOPPED 且其发起人已撤权 → ACCESS_REVOKED', async (t) => {
  const channel = new InMemoryMembershipChannel();
  const ctx = await setupSeal({ formationState: 'STOPPED', initiatedBy: formationOwner.actorId });
  try {
    ctx.service.setMembershipChannel(channel);
    // 只撤队形发起人；Work 创建人（封包主体）未撤权——证明 STOPPED 拦截独立于创建人判定。
    revoke(channel, formationOwner.actorId);
    assert.throws(
      () => ctx.service.sealDeliveryPackage(ctx.work.workId, { runId: ctx.run.runId }, operator),
      isPlatformError('ACCESS_REVOKED'),
    );
  } finally {
    await teardownSeal(ctx);
  }
});

test('封包拦截：Work 创建人已撤权而队形未封存 → ACCESS_REVOKED', async (t) => {
  const channel = new InMemoryMembershipChannel();
  const ctx = await setupSeal({ formationState: 'ACTIVE' });
  try {
    ctx.service.setMembershipChannel(channel);
    revoke(channel, operator.actorId);
    assert.throws(
      () => ctx.service.sealDeliveryPackage(ctx.work.workId, { runId: ctx.run.runId }, operator),
      isPlatformError('ACCESS_REVOKED'),
    );
  } finally {
    await teardownSeal(ctx);
  }
});

test('封包放行：撤权后重新授予，封包成功且队形保持 STOPPED 不恢复', async (t) => {
  const channel = new InMemoryMembershipChannel();
  const ctx = await setupSeal({ formationState: 'STOPPED', initiatedBy: formationOwner.actorId });
  try {
    ctx.service.setMembershipChannel(channel);
    revoke(channel, operator.actorId);
    assert.throws(
      () => ctx.service.sealDeliveryPackage(ctx.work.workId, { runId: ctx.run.runId }, operator),
      isPlatformError('ACCESS_REVOKED'),
    );
    regrant(channel, operator.actorId);
    const pkg = ctx.service.sealDeliveryPackage(ctx.work.workId, { runId: ctx.run.runId }, operator);
    assert.equal(pkg.state, 'SEALED', '重新授权后封包放行');
    assert.equal(
      ctx.store.formationLatestByWork(ctx.work.workId)?.formation.state, 'STOPPED',
      '封包放行不恢复队形',
    );
  } finally {
    await teardownSeal(ctx);
  }
});

test('回归：未注入成员通道，泵照常派发、队形不封存', async (t) => {
  const ctx = await setupFormation();
  try {
    ctx.service.startWorkFormation(ctx.workId, {}, operator);
    const first = await ctx.service.pumpFormations(scheduler);
    assert.deepEqual(first, { formations: 1, launched: 1, deferred: 0, dispatched: 1, failed: 0 });
    const snapshot = ctx.store.formationLatestByWork(ctx.workId);
    assert.ok(snapshot !== undefined);
    assert.equal(snapshot.formation.state, 'ACTIVE');
    assert.equal(
      auditItems(ctx).filter((entry) => entry.action === 'FORMATION_STOPPED_ACCESS_REVOKED').length, 0,
      '未注入通道不得触发停编排',
    );
  } finally {
    await teardown(ctx);
  }
});
