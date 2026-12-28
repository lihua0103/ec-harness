// 控制面主链第二段接线：决策门因缺人工批准被拒 → 幂等开 A1 决定包并等待；批准写回放行依据后
// 停靠的派发自动恢复；拒绝 / 到期取消排队中的 Run；全局停止与抽检挂起挡下派发。全部合成数据与
// 临时目录，路由来源由本文件自己注入（不依赖 bootstrap）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { PlatformStore } from '../src/store.js';
import { AuthorizationError, type PlatformPolicy, type Principal } from '../src/policy.js';
import { packageIdOfError, RUN_DECISION_PENDING } from '../src/autonomy/decision-wait.js';
import { draft, withDescriptor } from './helpers.js';
import {
  createScenarioRegistry,
  type ScenarioRegistry,
} from '../src/scenarios/scenario-registry.js';
import { templateScenario } from '../src/scenarios/templates.v1.js';

const operator: Principal = { actorId: 'dev:gate-operator', kind: 'operator' };
const service: Principal = { actorId: 'service:gate-worker', kind: 'service' };
const confirmer: Principal = { actorId: 'dev:gate-confirmer', kind: 'operator' };

/** 本文件只关心接线，不测授权矩阵：服务主体拿到建 Run、派发与决定包动作，操作者全量放行。 */
const wiringPolicy: PlatformPolicy = {
  authorize(principal, action) {
    if (principal.kind === 'operator') return;
    const allowed = [
      'run.create',
      'run.dispatch',
      'run.read',
      'work.read',
      'decision.open',
      'decision.decide',
      'decision.withdraw',
    ];
    if (allowed.includes(action)) return;
    throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', action);
  },
};

/** 岗位目录三级齐全：第 0 级岗位与升级链都有合格处理人（服务主体同时是项目成员）。 */
const directory = [
  { postId: 'post', holders: [service.actorId, operator.actorId], transitional: false },
  { postId: 'project-owner', holders: ['dev:po'], transitional: false },
  { postId: 'platform-owner', holders: ['dev:plat'], transitional: false },
];
const projectMembers = [service.actorId, operator.actorId, 'dev:po', 'dev:plat'];

/** 立即回绑定的执行器：派发成功即让 Run 离开 QUEUED。 */
class IdleExecutor implements RunExecutor {
  readonly kind = 'idle';
  launches: string[] = [];
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    const launchId = input.launchId ?? `launch-idle-${this.launches.length + 1}`;
    this.launches.push(launchId);
    return { launchId, fencingToken: input.fencingToken ?? this.launches.length };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

interface Ctx {
  root: string;
  service: PlatformControlService;
  store: PlatformStore;
  executor: IdleExecutor;
}

const probe = (target: PlatformControlService) =>
  (target as unknown as { store: PlatformStore }).store;

const setup = async (options: { scenarios?: ScenarioRegistry } = {}): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-decision-wait-'));
  const executor = new IdleExecutor();
  const target = new PlatformControlService(join(root, 'control.sqlite'), executor, wiringPolicy, {
    requireArtifacts: false,
    ...(options.scenarios === undefined ? {} : { scenarios: options.scenarios }),
  });
  target.setDecisionRouting(() => ({ directory, projectMembers, now: new Date().toISOString() }));
  return { root, service: target, store: probe(target), executor };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

const codeOf = (error: unknown): string =>
  error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';

/** 该 Run 的未决决定包（PENDING / ESCALATED）。 */
const openPackages = (ctx: Ctx, runId: string) => ctx.store
  .decisionPackageListByRun(runId)
  .filter((record) => record.status === 'PENDING' || record.status === 'ESCALATED');

const auditItems = (ctx: Ctx) => ctx.service.audit(0, 100, operator).items;

test('创建门被拒：Run 建成且为 QUEUED，并存在该 Run 的未决决定包', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('wait-app'), operator);
    const run = ctx.service.createRun('wait-app', '1.0.0', { goal: '服务主体直建' }, service);
    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'QUEUED');
    const open = openPackages(ctx, run.runId);
    assert.equal(open.length, 1, '创建门被拒应开一个未决包');
    assert.equal(open[0]!.level, 0);
    // 被拒事实仍留在 decision_audit（缓冲行在事务内补写）。
    const rows = ctx.store.db
      .prepare("SELECT rejected FROM decision_audit WHERE run_id=? AND action='run.create'")
      .all(run.runId) as Array<{ rejected: number }>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.rejected, 1);
  } finally {
    await teardown(ctx);
  }
});

test('有未决包时 dispatchRun 抛 RUN_DECISION_PENDING，dispatchOutbox 把消息挂起不动 attempts', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('wait-app'), operator);
    const run = ctx.service.createRun('wait-app', '1.0.0', { goal: '待裁决' }, service);
    const before = ctx.store.outboxForRun(run.runId);
    assert.ok(before !== undefined);

    let thrown: unknown;
    try {
      await ctx.service.dispatchRun(run.runId, run.snapshot.revision, service);
    } catch (error) {
      thrown = error;
    }
    assert.equal(codeOf(thrown), RUN_DECISION_PENDING);
    assert.equal(packageIdOfError(thrown), openPackages(ctx, run.runId)[0]!.packageId);

    const result = await ctx.service.dispatchOutbox(service, { limit: 10 });
    assert.equal(result.dead, 0);
    const after = ctx.store.outboxForRun(run.runId);
    assert.ok(after !== undefined);
    assert.equal(after.state, 'PENDING');
    assert.equal(after.attempts, before.attempts, '挂起不消耗重试预算');
    assert.ok(Date.parse(after.nextAttemptAt) > Date.parse(before.nextAttemptAt), '下次尝试时间后移');
    assert.equal(after.lastError, RUN_DECISION_PENDING);
    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'QUEUED');
  } finally {
    await teardown(ctx);
  }
});

test('批准未决包：写 run.create 放行依据，再跑 dispatchOutbox 派发成功', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('wait-app'), operator);
    const run = ctx.service.createRun('wait-app', '1.0.0', { goal: '批准后派发' }, service);
    const pkg = openPackages(ctx, run.runId)[0]!;
    ctx.service.decideDecisionPackage(pkg.packageId, { outcome: 'approve', note: '同意执行' }, service);

    const rows = ctx.store.db
      .prepare("SELECT * FROM decision_audit WHERE run_id=? AND action='run.create' AND rejected=0")
      .all(run.runId) as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1, '批准写一条放行依据');
    assert.equal(rows[0]!.correlation_id, pkg.packageId);
    assert.equal(rows[0]!.autonomy_level, 'A1');
    const basis = JSON.parse(String(rows[0]!.basis)) as string[];
    assert.ok(basis.includes('HUMAN_APPROVED'));
    assert.ok(basis.includes(`DECISION_PACKAGE:${pkg.packageId}`));

    const result = await ctx.service.dispatchOutbox(service, { limit: 10 });
    assert.equal(result.dispatched, 1);
    assert.equal(result.dead, 0);
    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'STARTING');
    assert.equal(ctx.executor.launches.length, 1);
  } finally {
    await teardown(ctx);
  }
});

test('拒绝未决包：Run 变 CANCELLED，原因 DECISION_PACKAGE_REJECTED', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('wait-app'), operator);
    const run = ctx.service.createRun('wait-app', '1.0.0', { goal: '拒绝后取消' }, service);
    const pkg = openPackages(ctx, run.runId)[0]!;
    ctx.service.decideDecisionPackage(pkg.packageId, { outcome: 'reject', note: '不同意' }, service);

    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'CANCELLED');
    const cancelAudit = auditItems(ctx).filter((entry) => entry.action === 'DECISION_PACKAGE_REJECTED_RUN_CANCELLED');
    assert.equal(cancelAudit.length, 1);
    const details = cancelAudit[0]!.details as Record<string, unknown>;
    assert.equal(details.reason, 'DECISION_PACKAGE_REJECTED');
    assert.equal(cancelAudit[0]!.target, run.runId);
  } finally {
    await teardown(ctx);
  }
});

test('等待策略 onExpiry=reject 的包到期：Run 取消，原因 DECISION_EXPIRED', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('wait-app'), operator);
    const run = ctx.service.createRun('wait-app', '1.0.0', { goal: '到期取消' }, operator);
    ctx.service.openDecisionPackage({
      packageId: 'pkg-expiry-reject',
      subject: '是否放量',
      scenarioId: 'default',
      evidence: [{ ref: 'artifact:abc123', label: '口径说明' }],
      options: [{ id: 'approve', summary: '放量' }, { id: 'reject', summary: '不放量' }],
      recommendation: 'approve',
      counterEvidence: [{ ref: `run:${run.runId}/decision-gate/reason`, label: '等待超时' }],
      validUntil: new Date(Date.now() + 1000).toISOString(),
      waitPolicy: { levelTimeoutSeconds: [3600, 3600, 3600], onExpiry: 'reject' },
      routing: { postId: 'post' },
      runId: run.runId,
    }, operator);

    // 到期候选只取一轮开始前就没动过的行（staleBefore = now 前一秒），故等到过期后再推进。
    await new Promise((resolve) => setTimeout(resolve, 1300));
    const advanced = ctx.service.advanceDecisionExpiry(service);
    assert.equal(advanced.expired, 1);
    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'CANCELLED');
    const expiredAudit = auditItems(ctx).filter((entry) => entry.action === 'DECISION_EXPIRED_RUN_CANCELLED');
    assert.equal(expiredAudit.length, 1);
    assert.equal((expiredAudit[0]!.details as Record<string, unknown>).reason, 'DECISION_EXPIRED');
  } finally {
    await teardown(ctx);
  }
});

test('创建门与派发门先后被拒：该 Run 的未决包只有一个', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('wait-app'), operator);
    const run = ctx.service.createRun('wait-app', '1.0.0', { goal: '两次被拒' }, service);
    const first = openPackages(ctx, run.runId)[0]!;
    // 撤掉第一个包，让派发门自己再拒一次。
    ctx.service.withdrawDecisionPackage(first.packageId, {}, service);
    assert.equal(openPackages(ctx, run.runId).length, 0);

    let thrown: unknown;
    try {
      await ctx.service.dispatchRun(run.runId, run.snapshot.revision, service);
    } catch (error) {
      thrown = error;
    }
    assert.equal(codeOf(thrown), RUN_DECISION_PENDING);
    const open = openPackages(ctx, run.runId);
    assert.equal(open.length, 1, '两次被拒后仍只有一个未决包');
    assert.equal(packageIdOfError(thrown), open[0]!.packageId);
  } finally {
    await teardown(ctx);
  }
});

test('全局停止激活：dispatchOutbox 不认领，直接 dispatchRun 记 DEAD，解除后回到 PENDING', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('wait-app'), operator);
    // AUT-09 在途收口后语义变更：停止触发时已 QUEUED 的 Run 会被收口为 UNKNOWN（消息随终态清理），
    // 故先停再建 Run，验证的仍是「停止期间不认领、直接派发记 DEAD、解除后回到 PENDING」这一原意图。
    ctx.service.triggerGlobalStop({ reason: '上游异常' }, operator);
    const run = ctx.service.createRun('wait-app', '1.0.0', { goal: '停止期间' }, operator);

    const claimed = await ctx.service.dispatchOutbox(service, { limit: 10 });
    assert.equal(claimed.claimed, 0, '停止激活期间不认领');

    const record = await ctx.service.dispatchRun(run.runId, run.snapshot.revision, service);
    assert.equal(record.snapshot.state, 'QUEUED', 'Run 留在队列');
    const dead = ctx.store.outboxForRun(run.runId);
    assert.ok(dead !== undefined);
    assert.equal(dead.state, 'DEAD');
    assert.equal(dead.lastError, 'GLOBAL_STOP_DISPATCH_BLOCKED');
    const audits = auditItems(ctx).filter((entry) => entry.action === 'RUN_DISPATCH_DEAD_LETTERED');
    assert.equal(audits.length, 1);
    assert.equal((audits[0]!.details as Record<string, unknown>).code, 'GLOBAL_STOP_DISPATCH_BLOCKED');

    const released = ctx.service.releaseGlobalStop({ confirmationBy: confirmer.actorId }, operator);
    assert.equal(released.rearmed, 1);
    const rearmed = ctx.store.outboxForRun(run.runId);
    assert.ok(rearmed !== undefined);
    assert.equal(rearmed.state, 'PENDING');
  } finally {
    await teardown(ctx);
  }
});

test('全局停止激活：pumpFormations 不派新步', async () => {
  const registry = createScenarioRegistry({ roleExists: () => true });
  // 同步模板启动入口（startWorkFormation）配模板场景声明（templates.v1）：内置场景已转自主规划；
  // 本用例只验证全局停止期间模板队形不派新步。
  const template = templateScenario('dvp.produce');
  assert.ok(template !== undefined, 'templateScenario(dvp.produce) missing');
  registry.register(template, { purpose: 'evaluation' });
  const ctx = await setup({ scenarios: registry });
  try {
    ctx.service.registerApp(withDescriptor(draft('ec.dvp'), { defaultScenario: 'dvp.produce' }), operator);
    ctx.service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
    const work = ctx.service.createWork({
      projectId: 'SYN-001', appId: 'ec.dvp', appVersion: '1.0.0', title: '停止期间队形',
    }, operator);
    ctx.service.setFormationEnabled(true);
    ctx.service.startWorkFormation(work.workId, {}, operator);
    ctx.service.triggerGlobalStop({ reason: '上游异常' }, operator);

    const pumped = await ctx.service.pumpFormations(service);
    assert.deepEqual(pumped, { formations: 0, launched: 0, deferred: 0, dispatched: 0, failed: 0 });
    const snapshot = ctx.store.formationLatestByWork(work.workId);
    assert.ok(snapshot !== undefined);
    assert.ok(snapshot.steps.every((step) => step.activeRunId === undefined), '没有步骤拿到 Run');
    assert.equal(ctx.executor.launches.length, 0);
  } finally {
    await teardown(ctx);
  }
});
