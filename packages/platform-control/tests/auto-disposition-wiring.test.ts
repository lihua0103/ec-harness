// 自动处置留痕接线：控制面在「系统自行决定」的处置点（全局停止挡下派发、派发死信、重启对账）
// 追加一条 AUTO_DISPOSITION 自治审计，且不改变处置判定本身。夹具全部现场合成。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { PlatformStore } from '../src/store.js';
import type { PlatformPolicy, Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'dev:disposition-operator', kind: 'operator' };
const service: Principal = { actorId: 'service:disposition-worker', kind: 'service' };
const confirmer: Principal = { actorId: 'dev:disposition-confirmer', kind: 'operator' };

/** 本文件只测留痕接线：操作者全量放行，服务主体拿到建 Run 与派发。 */
const wiringPolicy: PlatformPolicy = {
  authorize(principal, action) {
    if (principal.kind === 'operator') return;
    if (action === 'run.create' || action === 'run.dispatch') return;
    throw new Error(`unexpected service action ${action}`);
  },
};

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
  path: string;
  service: PlatformControlService;
  store: PlatformStore;
}

const probe = (target: PlatformControlService) =>
  (target as unknown as { store: PlatformStore }).store;

const directory = [
  { postId: 'post', holders: [operator.actorId], transitional: false },
  { postId: 'project-owner', holders: ['dev:po'], transitional: false },
  { postId: 'platform-owner', holders: ['dev:plat'], transitional: false },
];
const projectMembers = [operator.actorId, 'dev:po', 'dev:plat'];

const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-auto-disposition-'));
  const path = join(root, 'control.sqlite');
  const target = new PlatformControlService(path, new IdleExecutor(), wiringPolicy, {
    requireArtifacts: false,
  });
  target.setDecisionRouting(() => ({ directory, projectMembers, now: new Date().toISOString() }));
  return { root, path, service: target, store: probe(target) };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

/** 库内 AUTO_DISPOSITION 审计行。 */
const dispositionRows = (ctx: Ctx) => ctx.store.autonomyAuditList({ eventType: 'AUTO_DISPOSITION', limit: 100 });

test('全局停止挡下派发：处置判定不变，并追加一条 AUTO_DISPOSITION 记录', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('disposition-app'), operator);
    ctx.service.triggerGlobalStop({ reason: '上游异常' }, operator);
    // AUT-09 在途收口后语义变更：停止触发时已 QUEUED 的 Run 会被收口为 UNKNOWN，
    // 故先停再建 Run，验证的仍是「停止期间派发被挡下并留痕」这一原意图。
    const run = ctx.service.createRun('disposition-app', '1.0.0', { goal: '停止期间派发' }, operator);

    const record = await ctx.service.dispatchRun(run.runId, run.snapshot.revision, service);
    assert.equal(record.snapshot.state, 'QUEUED', '处置判定不变：Run 留在队列');
    assert.equal(ctx.store.outboxForRun(run.runId)?.state, 'DEAD', '处置判定不变：消息仍记 DEAD');

    const rows = dispositionRows(ctx);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.action, 'RUN_DISPATCH_BLOCKED_BY_GLOBAL_STOP');
    assert.equal(rows[0]!.outcome, 'BLOCKED');
    assert.equal(rows[0]!.actor, service.actorId);
    assert.equal(rows[0]!.eventType, 'AUTO_DISPOSITION');

    // 解除后回到 PENDING，仍只有那一条记录（解除本身不是自动处置）。
    const released = ctx.service.releaseGlobalStop({ confirmationBy: confirmer.actorId }, operator);
    assert.equal(released.rearmed, 1);
    assert.equal(dispositionRows(ctx).length, 1);
  } finally {
    await teardown(ctx);
  }
});

test('派发死信：追加一条 AUTO_DISPOSITION 记录，码与死信动作一致', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('disposition-app'), operator);
    ctx.service.createRun('disposition-app', '1.0.0', { goal: '永久失败派发' }, operator);
    // 撤销发布使派发命中永久错误码 APP_RELEASE_NOT_ACTIVE → 直接进死信。
    ctx.service.revokeApp('disposition-app', '1.0.0', '测试撤销', operator);

    const result = await ctx.service.dispatchOutbox(service, { limit: 10 });
    assert.equal(result.dead, 1, '处置判定不变：仍记死信');
    const rows = dispositionRows(ctx);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.action, 'RUN_DISPATCH_DEAD_LETTERED');
    assert.equal(rows[0]!.outcome, 'FAILED');
  } finally {
    await teardown(ctx);
  }
});

test('正常派发不产生自动处置记录', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('disposition-app'), operator);
    ctx.service.createRun('disposition-app', '1.0.0', { goal: '正常派发' }, operator);
    const result = await ctx.service.dispatchOutbox(service, { limit: 10 });
    assert.equal(result.dispatched, 1);
    assert.equal(dispositionRows(ctx).length, 0);
  } finally {
    await teardown(ctx);
  }
});

test('重启对账置 UNKNOWN：追加一条 AUTO_DISPOSITION 记录', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('disposition-app'), operator);
    const run = ctx.service.createRun('disposition-app', '1.0.0', { goal: '重启对账' }, operator);
    await ctx.service.dispatchRun(run.runId, run.snapshot.revision, service);
    ctx.service.close();

    const reopened = new PlatformControlService(ctx.path, null, wiringPolicy, { requireArtifacts: false });
    ctx.service = reopened;
    const result = reopened.reconcileOrphans(operator);
    assert.equal(result.failed, 1, '处置判定不变：仍按对账失败计数');
    assert.equal(reopened.getRun(run.runId, operator).snapshot.state, 'UNKNOWN');
    const rows = probe(reopened).autonomyAuditList({ eventType: 'AUTO_DISPOSITION', limit: 100 })
      .filter((row) => row.action === 'RUN_ORPHAN_RECONCILED');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.outcome, 'APPLIED');
  } finally {
    await teardown(ctx);
  }
});

test('处置记录失败不影响处置本身：只落一条操作审计', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('disposition-app'), operator);
    ctx.service.triggerGlobalStop({ reason: '上游异常' }, operator);
    // AUT-09 在途收口后语义变更：停止触发时已 QUEUED 的 Run 会被收口为 UNKNOWN，
    // 故先停再建 Run，验证的仍是「处置记录失败不影响处置本身」这一原意图。
    const run = ctx.service.createRun('disposition-app', '1.0.0', { goal: '记录失败' }, operator);
    ctx.store.db.prepare('DROP TABLE autonomy_audit_events').run();

    const record = await ctx.service.dispatchRun(run.runId, run.snapshot.revision, service);
    assert.equal(record.snapshot.state, 'QUEUED', '处置判定不变');
    const audits = ctx.service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'AUTO_DISPOSITION_RECORD_FAILED');
    assert.equal(audits.length, 1);
    assert.equal((audits[0]!.details as Record<string, unknown>).code, 'RUN_DISPATCH_BLOCKED_BY_GLOBAL_STOP');
  } finally {
    await teardown(ctx);
  }
});
