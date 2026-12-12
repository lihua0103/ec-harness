// AUT-01 决策策略变更留审计、AUT-09 全局停止时收口在途 Run：用真实临时库 + 合成执行器，
// 覆盖策略写入后的审计行与 details、QUEUED Run 收口为 UNKNOWN(reason=GLOBAL_STOP)、
// 已启动 Run 不被静默改终态，以及解除后新 Run 正常派发。夹具全部现场合成。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { PlatformStore } from '../src/store.js';
import type { PlatformPolicy, Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'dev:gap-operator', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:gap-supervisor', kind: 'service' };
const confirmer: Principal = { actorId: 'dev:gap-confirmer', kind: 'operator' };

/** 本文件只测审计与收口：操作者全量放行，服务主体拿到派发。 */
const gapPolicy: PlatformPolicy = {
  authorize(principal, action) {
    if (principal.kind === 'operator') return;
    if (action === 'run.create' || action === 'run.dispatch' || action === 'run.read') {
      return;
    }
    throw new Error(`unexpected service action ${action}`);
  },
};

/** 立即回绑定的执行器：onStarted 同步上报，让 Run 走到 RUNNING。 */
class StartedExecutor implements RunExecutor {
  readonly kind = 'started';
  launches: string[] = [];
  async dispatch(input: { launchId?: string; fencingToken?: number; onStarted?: () => void }): Promise<RunLaunch> {
    const launchId = input.launchId ?? `launch-gap-${this.launches.length + 1}`;
    this.launches.push(launchId);
    input.onStarted?.();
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
  executor: StartedExecutor;
}

const probe = (target: PlatformControlService) =>
  (target as unknown as { store: PlatformStore }).store;

const setup = async (t: import('node:test').TestContext): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-autonomy-gaps-'));
  const executor = new StartedExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor, gapPolicy, {
    requireArtifacts: false,
  });
  t.after(async () => {
    service.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, service, store: probe(service), executor };
};

const audits = (ctx: Ctx) => ctx.service.audit(0, 100, operator).items;

test('AUT-01 策略写入后留一条 DECISION_POLICY_PUT 审计，details 含 scope/scenarioId/version', async (t) => {
  const ctx = await setup(t);
  const record = ctx.service.putDecisionPolicy({
    scope: 'scenario',
    scenarioId: 'dvp.produce',
    version: 3,
    document: JSON.stringify({
      schema: 'dsh.decision-policy/1',
      version: 1,
      entries: [{ scenarioId: '*', roleId: '*', action: 'run.create', level: 'A2', rationale: '测试规则' }],
    }),
  }, operator);

  const rows = audits(ctx).filter((entry) => entry.action === 'DECISION_POLICY_PUT');
  assert.equal(rows.length, 1, '一次写入只落一条策略审计');
  assert.equal(rows[0]!.actor, operator.actorId);
  assert.equal(rows[0]!.target, record.policyId);
  const details = rows[0]!.details as Record<string, unknown>;
  assert.equal(details.scope, 'scenario');
  assert.equal(details.scenarioId, 'dvp.produce');
  assert.equal(details.version, 3);
  assert.equal(details.status, 'active');
});

test('AUT-09 触发停止：QUEUED Run 收口为 UNKNOWN 且 reason=GLOBAL_STOP，并留下收口审计', async (t) => {
  const ctx = await setup(t);
  ctx.service.registerApp(draft('gap-app'), operator);
  const run = ctx.service.createRun('gap-app', '1.0.0', { goal: '停止期间排队' }, operator);
  assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'QUEUED');

  ctx.service.triggerGlobalStop({ reason: '上游异常' }, operator);

  const settled = ctx.service.getRun(run.runId, operator);
  assert.equal(settled.snapshot.state, 'UNKNOWN', 'QUEUED Run 收口为已存在的 UNKNOWN 终态');
  assert.ok(settled.snapshot.reason?.includes('GLOBAL_STOP'), '收口原因码逐字含 GLOBAL_STOP');
  const row = audits(ctx).filter((entry) => entry.action === 'RUN_SETTLED_BY_GLOBAL_STOP');
  assert.equal(row.length, 1, '收口动作本身留审计');
  const details = row[0]!.details as Record<string, unknown>;
  assert.equal(details.reason, 'GLOBAL_STOP');
  assert.equal(details.previousState, 'QUEUED');
  assert.equal(details.state, 'UNKNOWN');
});

test('AUT-09 在途 Run 超过单轮上限：循环扫描直到扫空，501 个 QUEUED 全部收口', async (t) => {
  const ctx = await setup(t);
  ctx.service.registerApp(draft('gap-app'), operator);
  const total = 501;
  const runIds: string[] = [];
  for (let index = 0; index < total; index++) {
    runIds.push(ctx.service.createRun('gap-app', '1.0.0', { goal: `批量排队 ${index}` }, operator).runId);
  }

  ctx.service.triggerGlobalStop({ reason: '上游异常' }, operator);

  for (const runId of runIds) {
    assert.equal(ctx.service.getRun(runId, operator).snapshot.state, 'UNKNOWN', `${runId} 已收口`);
  }
  const rows = ctx.store.auditList(0, 2000).items
    .filter((entry) => entry.action === 'RUN_SETTLED_BY_GLOBAL_STOP');
  assert.equal(rows.length, total, '收口审计条数与 Run 数一致');
  assert.equal(
    ctx.store.auditList(0, 2000).items.filter((entry) => entry.action === 'GLOBAL_STOP_SETTLE_TRUNCATED').length,
    0,
    '扫空时不留截断审计',
  );
});

test('AUT-09 已启动的 Run 不被静默改终态：保持 RUNNING，只留停止请求审计', async (t) => {
  const ctx = await setup(t);
  ctx.service.registerApp(draft('gap-app'), operator);
  const run = ctx.service.createRun('gap-app', '1.0.0', { goal: '停止期间在跑' }, operator);
  const running = await ctx.service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  assert.equal(running.snapshot.state, 'RUNNING');

  ctx.service.triggerGlobalStop({ reason: '上游异常' }, operator);

  const after = ctx.service.getRun(run.runId, operator);
  assert.equal(after.snapshot.state, 'RUNNING', '已启动 Run 不被静默改终态');
  assert.equal(after.snapshot.reason, running.snapshot.reason, '不覆盖已有原因');
  assert.equal(audits(ctx).filter((entry) => entry.action === 'RUN_SETTLED_BY_GLOBAL_STOP').length, 0);
  const marked = audits(ctx).filter((entry) => entry.action === 'RUN_GLOBAL_STOP_MARKED');
  assert.equal(marked.length, 1, '只留一条停止请求审计');
  assert.equal((marked[0]!.details as Record<string, unknown>).state, 'RUNNING');
});

test('AUT-09 解除停止后新 Run 正常派发到 RUNNING', async (t) => {
  const ctx = await setup(t);
  ctx.service.registerApp(draft('gap-app'), operator);
  ctx.service.triggerGlobalStop({ reason: '上游异常' }, operator);
  ctx.service.releaseGlobalStop({ confirmationBy: confirmer.actorId }, operator);

  const run = ctx.service.createRun('gap-app', '1.0.0', { goal: '解除后派发' }, operator);
  const dispatched = await ctx.service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  assert.equal(dispatched.snapshot.state, 'RUNNING');
  assert.equal(ctx.executor.launches.length, 1, '解除后执行器被调用一次');
});
