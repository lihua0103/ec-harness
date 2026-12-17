/** WP-C 复盘引导跨层集成回归（bootstrap 装配面，独立于派发适配器单测）。
 *  程序顺序 = configureControlService → 注册应用 → 启动调度（本文件不启动调度器，故「入队」
 *  与「外部派发」可分离断言）。覆盖：默认关闭/预检失败（缺 runner / 缺 scopes / 缺派发环）
 *  编排器缺席且知识端桩零消耗；应用晚注册——注册前 poll 不取案（准入先于拉取），注册后
 *  poll 经真实 createRun 入队（Run QUEUED + outbox PENDING），全程不经任何外部派发（执行器
 *  零启动）；二次 poll 按 caseId 去重不双派；多实例——currentKnowledgeReviewJob(service) 按
 *  实例取 job，A/B 两种配置互不串台。外部知识端用精确桩（计数 + 按 scope 过滤的合成
 *  PENDING 个案），全程合成数据/临时 SQLite，不连外部、不跑真实 worker。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { configureControlService, currentKnowledgeReviewJob, startControlRuntime, type ControlRuntime } from '../src/bootstrap.js';
import { RunRepository } from '../src/runs.js';
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import type { Principal } from '../src/policy.js';
import { draft, provider } from './helpers.js';

const operator: Principal = { actorId: 'session:kn-review-bootstrap', kind: 'operator' };

/** 复盘专用应用合同夹具：plan capabilities 声明 ec-platform-knowledge 能力（通用应用不作复盘）。 */
const reviewDraft = (id = 'kn-review') => {
  const base = draft(id);
  return {
    ...base,
    requiredCapabilities: [{ capabilityId: 'ec-platform-knowledge', version: '1.0.0' }],
    providers: [{ ...provider('ec-platform-knowledge', '1.0.0'), pluginId: 'ec-platform-knowledge' }],
  };
};

/** 精确桩：只实现 bootstrap 复盘装配触碰的两个访问面方法；记录 PENDING 拉取次数并按
 *  context.orgId 过滤合成个案，使「领取/零消耗」「串台」可直接断言。 */
class StubKnowledgeAccess {
  pendingPulls = 0;
  constructor(private readonly cases: Array<{
    caseId: string; pluginId: string; orgId: string; region?: string; projectId?: string;
    status: string; sourceEvent: { eventId: string; kind: string; runId: string };
  }>) {}
  async learningCases(
    _principal: unknown,
    context: { orgId?: string },
    options: { status?: string; limit?: number },
  ) {
    if (options?.status === 'PENDING') this.pendingPulls += 1;
    return this.cases
      .filter((item) => (options?.status === undefined || item.status === options.status)
        && (context?.orgId === undefined || item.orgId === context.orgId))
      .slice(0, options?.limit ?? 10);
  }
  async learningCaseOpen(): Promise<never> {
    throw new Error('capture sink must not fire in this suite');
  }
}

/** 记录型执行器：只有平台调度拍（dispatchOutbox → dispatchRun）才会触碰；本文件不启动
 *  调度器，测试结束时 launches 必须为空——证明复盘入队不经任何外部派发。 */
class RecordingExecutor implements RunExecutor {
  readonly kind = 'recording';
  readonly launches: string[] = [];
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    this.launches.push(input.launchId ?? '');
    return {
      launchId: input.launchId ?? 'launch-recording',
      fencingToken: input.fencingToken ?? 1,
      process: { pid: process.pid, identity: 'test-instance', mode: 'in-process' },
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const caseRef = (caseId: string, orgId = 'org-a') => ({
  caseId,
  pluginId: 'dm-dvp',
  orgId,
  region: 'test',
  projectId: 'proj-1',
  status: 'PENDING',
  sourceEvent: { eventId: `ev-${caseId}`, kind: 'run.failed', runId: `run-src-${caseId}` },
});

/** 预检通过的部署配置（与 api-cli 同构：worker + scheduler 开启 + runner + 非空 scopes）。 */
const reviewConfig = (root: string, patch: Record<string, unknown> = {}) => ({
  worker: {
    profile: 'test/profile',
    dshHome: root,
    workspace: root,
    runtimeBundleDigest: 'b'.repeat(64),
    osDomainPolicy: 'development-double' as const,
  },
  scheduler: { enabled: true, intervalMs: 3_600_000 },
  knowledgeScope: { mode: 'enterprise' as const, orgId: 'org-a', region: 'test' },
  knowledgeReview: {
    enabled: true,
    scopes: [{ pluginId: 'dm-dvp', orgId: 'org-a', region: 'test', projectId: 'proj-1' }],
    runner: {
      appId: 'kn-review',
      appVersion: '1.0.0',
      principal: { actorId: 'service:knowledge-review', kind: 'operator', role: 'pilot' },
    },
    ...patch,
  },
});

/** 权威回灌回归的可控夹具：把 QUEUED 复盘 Run 沿既有 RunRepository 迁移推到 SUCCEEDED
 *  （dispatch→started→barrier→finish，exitProven 显式证明），全程真实状态机，不直改库。 */
const succeedRun = (service: PlatformControlService, runId: string): void => {
  const runs = new RunRepository(service.getStorePort());
  const dispatched = runs.apply(runId, { type: 'dispatch', launchId: `launch-${runId}`, fencingToken: 2 }, 1, 'test:harness');
  const started = runs.apply(runId, { type: 'started' }, dispatched.snapshot.revision, 'test:harness');
  const barriered = runs.apply(runId, {
    type: 'barrier',
    barrier: { inputsSettled: true, descendantsDone: true, artifactsRegistered: true, cleanedUp: true },
  }, started.snapshot.revision, 'test:harness');
  runs.apply(runId, { type: 'finish', exitProven: true }, barriered.snapshot.revision, 'test:harness');
};

test('未配置/预检失败：编排器缺席，知识端桩零消耗', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-review-bootstrap-off-'));
  const stub = new StubKnowledgeAccess([caseRef('case-off')]);
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  service.setKnowledgeAccess(stub as unknown as KnowledgeAccess);
  try {
    // 默认关闭（无 knowledgeReview 键）：编排器缺席，无日志无领取。
    configureControlService(service, {
      knowledgeScope: { mode: 'enterprise', orgId: 'org-a', region: 'test' },
    } as never);
    assert.equal(currentKnowledgeReviewJob(service), undefined, '默认关闭必须无编排器');
    // 显式开启但预检不过：缺 runner / 缺 scopes / 缺派发环（worker+scheduler），全部缺席。
    configureControlService(service, reviewConfig(root, { runner: undefined }) as never);
    assert.equal(currentKnowledgeReviewJob(service), undefined, '缺 runner 预检必须拒绝');
    configureControlService(service, reviewConfig(root, { scopes: [] }) as never);
    assert.equal(currentKnowledgeReviewJob(service), undefined, '缺 scopes 预检必须拒绝');
    const noLoop = reviewConfig(root) as Record<string, unknown>;
    delete noLoop.worker;
    delete noLoop.scheduler;
    configureControlService(service, noLoop as never);
    assert.equal(currentKnowledgeReviewJob(service), undefined, '缺派发环预检必须拒绝');
    // 编排器缺席的每个状态都绝不领取个案。
    assert.equal(stub.pendingPulls, 0, '关闭/预检失败状态不得消耗知识端个案');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('应用晚注册：注册前 poll 不取案；注册后 poll 真实入队一次，二次不双派，无外部派发', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-review-bootstrap-'));
  const stub = new StubKnowledgeAccess([caseRef('case-boot-1')]);
  const executor = new RecordingExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  service.setKnowledgeAccess(stub as unknown as KnowledgeAccess);
  service.registerExecutor('b'.repeat(64), executor);
  // 程序顺序：先 configure（复盘应用尚未登记），后注册应用。
  configureControlService(service, reviewConfig(root) as never);
  const job = currentKnowledgeReviewJob(service);
  assert.ok(job, '预检通过的配置必须构造编排器');
  try {
    const before = await job.poll();
    assert.deepEqual(before, { scanned: 0, dispatched: 0 }, '应用未登记时 poll 不得派发');
    assert.equal(stub.pendingPulls, 0, 'runner 准入先于拉取：未登记时连 PENDING 都不查');

    service.registerApp(reviewDraft(), operator);
    service.setDefaultRelease('kn-review', '1.0.0', { expectedRevision: null }, operator);

    const first = await job.poll();
    assert.deepEqual(first, { scanned: 1, dispatched: 1 });
    assert.equal(stub.pendingPulls, 1, '就绪后恰好拉取一次');
    const queued = service.getStorePort().runByIdempotencyKey('kn-review', 'kreview:case-boot-1:1');
    assert.ok(queued, '真实 createRun 已按幂等键落库');
    const run = service.getRun(queued.runId, operator);
    assert.equal(run.appId, 'kn-review');
    assert.equal(run.snapshot.state, 'QUEUED', '调度器未启动时 Run 停在 QUEUED');
    const input = run.input as { kind?: string; schemaVersion?: number; launchId?: string };
    assert.equal(input.kind, 'knowledge-review');
    assert.equal(input.schemaVersion, 1);
    assert.equal(input.launchId, 'kreview:case-boot-1:1');
    assert.equal(service.getStorePort().outboxForRun(queued.runId)?.state, 'PENDING', '派发意图已真实入 outbox');

    const second = await job.poll();
    assert.equal(second.dispatched, 0, '同 caseId 去重：二次 poll 不双派');
    assert.equal(service.getStorePort().runByIdempotencyKey('kn-review', 'kreview:case-boot-1:1')?.runId, queued.runId);
    assert.equal(stub.pendingPulls, 2, '轮询照常拉取，但去重不再派发');
    assert.equal(executor.launches.length, 0, '全程不经任何外部派发（执行器零启动）');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('双实例：getter 按实例取 job，A 开启、B 换 scope/关闭互不串台', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-review-bootstrap-dual-'));
  const stubA = new StubKnowledgeAccess([caseRef('case-a-1', 'org-a')]);
  const stubB = new StubKnowledgeAccess([caseRef('case-b-1', 'org-b')]);
  const serviceA = new PlatformControlService(join(root, 'control-a.sqlite'), null);
  const serviceB = new PlatformControlService(join(root, 'control-b.sqlite'), null);
  serviceA.setKnowledgeAccess(stubA as unknown as KnowledgeAccess);
  serviceB.setKnowledgeAccess(stubB as unknown as KnowledgeAccess);
  try {
    configureControlService(serviceA, reviewConfig(root) as never);
    const jobA = currentKnowledgeReviewJob(serviceA);
    assert.ok(jobA, 'A 开启必须装配编排器');
    // B：同形部署配置但换 scope（org-b）——getter(B) 是 B 自己的 job，不串 A。
    configureControlService(serviceB, reviewConfig(root, {
      scopes: [{ pluginId: 'dm-dvp', orgId: 'org-b', region: 'test', projectId: 'proj-2' }],
    }) as never);
    const jobB = currentKnowledgeReviewJob(serviceB);
    assert.ok(jobB, 'B 开启必须装配自己的编排器');
    assert.notEqual(jobB, jobA);
    assert.equal(currentKnowledgeReviewJob(serviceA), jobA, 'configure B 之后 getter(A) 仍是 A');

    serviceA.registerApp(reviewDraft(), operator);
    serviceA.setDefaultRelease('kn-review', '1.0.0', { expectedRevision: null }, operator);
    serviceB.registerApp(reviewDraft(), operator);
    serviceB.setDefaultRelease('kn-review', '1.0.0', { expectedRevision: null }, operator);
    const [pollA, pollB] = await Promise.all([jobA.poll(), jobB.poll()]);
    assert.equal(pollA.dispatched, 1);
    assert.equal(pollB.dispatched, 1);
    assert.equal(stubA.pendingPulls, 1);
    assert.equal(stubB.pendingPulls, 1);
    const runA = serviceA.getStorePort().runByIdempotencyKey('kn-review', 'kreview:case-a-1:1');
    const runB = serviceB.getStorePort().runByIdempotencyKey('kn-review', 'kreview:case-b-1:1');
    assert.ok(runA && runB, '两实例各自真实入队');
    assert.ok(serviceA.getStorePort().runByIdempotencyKey('kn-review', 'kreview:case-b-1:1') === undefined);
    assert.ok(serviceB.getStorePort().runByIdempotencyKey('kn-review', 'kreview:case-a-1:1') === undefined);

    // B 重新 configure 关闭：只重置 B 的装配态，A 不受影响且仍可 poll。
    configureControlService(serviceB, reviewConfig(root, { enabled: false }) as never);
    assert.equal(currentKnowledgeReviewJob(serviceB), undefined, 'B 关闭后编排器缺席');
    assert.equal(currentKnowledgeReviewJob(serviceA), jobA, 'B 关闭不影响 A 的装配态');
    const pollA2 = await jobA.poll();
    assert.equal(pollA2.dispatched, 0, 'A 已派过的 case 去重不重派');
    assert.equal(stubA.pendingPulls, 2);
    assert.equal(stubB.pendingPulls, 1, 'B 关闭后不再消耗 B 桩');
  } finally {
    serviceA.close();
    serviceB.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('启动重建：startControlRuntime 把在飞复盘 Run 的派发标记回灌 registry，重启后同 caseId 不再派发', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-review-bootstrap-restore-'));
  const stub = new StubKnowledgeAccess([caseRef('case-1')]);
  const executor = new RecordingExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  service.setKnowledgeAccess(stub as unknown as KnowledgeAccess);
  service.registerExecutor('b'.repeat(64), executor);
  let runtime: ControlRuntime | undefined;
  try {
    configureControlService(service, reviewConfig(root) as never);
    const job = currentKnowledgeReviewJob(service);
    assert.ok(job, '预检通过的配置必须构造编排器');
    service.registerApp(reviewDraft(), operator);
    service.setDefaultRelease('kn-review', '1.0.0', { expectedRevision: null }, operator);
    const first = await job.poll();
    assert.deepEqual(first, { scanned: 1, dispatched: 1 });
    const queued = service.getStorePort().runByIdempotencyKey('kn-review', 'kreview:case-1:1');
    assert.ok(queued, '真实 createRun 已按幂等键落库');
    assert.equal(queued.snapshot.state, 'QUEUED', '调度器未启动时 Run 停在 QUEUED');

    // 模拟控制面重启：重新 configure 重建装配态（内存 registry 清空，同一 SQLite 库不动），
    // 重启后的 job 对 case-1 一无所知，只能靠 startControlRuntime 回灌库内在飞派发标记。
    // （调度器 intervalMs=1h，本测试窗口内不会轮询；首拍允许经 RecordingExecutor 派发既有
    // QUEUED Run，不断言 executor.launches 为空。）
    configureControlService(service, reviewConfig(root) as never);
    const restarted = currentKnowledgeReviewJob(service);
    assert.ok(restarted && restarted !== job, '重启后装配态重建为新的编排器');
    runtime = startControlRuntime(service, reviewConfig(root) as never);
    assert.equal(restarted.stats().restored, 1, '在飞复盘 Run 的派发标记已回灌');
    const after = await restarted.poll();
    assert.equal(after.dispatched, 0, '同 caseId 重建后不再派发');
    const replayed = service.getStorePort().runByIdempotencyKey('kn-review', 'kreview:case-1:1');
    assert.ok(replayed, '幂等键仍存在');
    assert.equal(replayed.runId, queued.runId, '重启不重复创建复盘 Run');
    assert.equal(service.getStorePort().runList('kn-review', 0, 100).total, 1, '同幂等键仍只有一条 Run');
  } finally {
    runtime?.stop();
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('权威回灌后可 settle：重启回灌 watching，Run SUCCEEDED 且个案离开 PENDING → restore_completed，done 占去重键', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-review-bootstrap-settle-'));
  const executor = new RecordingExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  service.setKnowledgeAccess(new StubKnowledgeAccess([caseRef('case-1')]) as unknown as KnowledgeAccess);
  service.registerExecutor('b'.repeat(64), executor);
  let runtime: ControlRuntime | undefined;
  try {
    configureControlService(service, reviewConfig(root) as never);
    const job = currentKnowledgeReviewJob(service);
    assert.ok(job);
    service.registerApp(reviewDraft(), operator);
    service.setDefaultRelease('kn-review', '1.0.0', { expectedRevision: null }, operator);
    assert.deepEqual(await job.poll(), { scanned: 1, dispatched: 1 });
    const queued = service.getStorePort().runByIdempotencyKey('kn-review', 'kreview:case-1:1');
    assert.ok(queued);

    // 重启：知识端同案已处置（NO_REUSABLE），权威 Run 仍 QUEUED（未终态，回灌候选）。
    service.setKnowledgeAccess(
      new StubKnowledgeAccess([{ ...caseRef('case-1'), status: 'NO_REUSABLE' }]) as unknown as KnowledgeAccess,
    );
    configureControlService(service, reviewConfig(root) as never);
    const restarted = currentKnowledgeReviewJob(service);
    assert.ok(restarted && restarted !== job);
    runtime = startControlRuntime(service, reviewConfig(root) as never);
    assert.equal(restarted.stats().restored, 1);
    assert.equal(restarted.stats().restore_backlog, 1, '权威回查命中真实 Run：占位升级 watching 计积压');

    // 权威 Run 推到 SUCCEEDED，下一拍按权威终态 + 个案确认结算 done。
    succeedRun(service, queued.runId);
    const settled = await restarted.poll();
    assert.equal(settled.dispatched, 0, '结算拍不派发');
    assert.equal(restarted.stats().restore_completed, 1, 'SUCCEEDED + 个案确认 → done');
    assert.equal(restarted.stats().restore_backlog, 0, '结算后清积压');
    assert.equal(service.getStorePort().runList('kn-review', 0, 100).total, 1, 'settle 不建新 Run');
    assert.equal((await restarted.handleCaseOpened(caseRef('case-1'))).dispatched, 0, 'done 终态占去重键不重派');
    assert.equal(executor.launches.length, 0, '恢复路径全程不经外部派发');
  } finally {
    runtime?.stop();
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('权威回灌不误结算：Run SUCCEEDED 但个案仍 PENDING → restore_unconfirmed 落 failed，不重派不建新 Run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-review-bootstrap-unconfirmed-'));
  const executor = new RecordingExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  const stub = new StubKnowledgeAccess([caseRef('case-1')]);
  service.setKnowledgeAccess(stub as unknown as KnowledgeAccess);
  service.registerExecutor('b'.repeat(64), executor);
  let runtime: ControlRuntime | undefined;
  try {
    configureControlService(service, reviewConfig(root) as never);
    const job = currentKnowledgeReviewJob(service);
    assert.ok(job);
    service.registerApp(reviewDraft(), operator);
    service.setDefaultRelease('kn-review', '1.0.0', { expectedRevision: null }, operator);
    assert.deepEqual(await job.poll(), { scanned: 1, dispatched: 1 });
    const queued = service.getStorePort().runByIdempotencyKey('kn-review', 'kreview:case-1:1');
    assert.ok(queued);

    // 重启回灌（个案仍 PENDING），权威 Run 推到 SUCCEEDED。
    configureControlService(service, reviewConfig(root) as never);
    const restarted = currentKnowledgeReviewJob(service);
    assert.ok(restarted && restarted !== job);
    runtime = startControlRuntime(service, reviewConfig(root) as never);
    assert.equal(restarted.stats().restore_backlog, 1);
    succeedRun(service, queued.runId);

    const settled = await restarted.poll();
    assert.equal(settled.dispatched, 0);
    assert.equal(restarted.stats().restore_completed, undefined, '个案仍 PENDING 不宣称成功');
    assert.equal(restarted.stats().restore_unconfirmed, 1, '按未确认结算（落 failed 占位）');
    assert.equal(restarted.stats().restore_backlog, 0);
    assert.equal(service.getStorePort().runList('kn-review', 0, 100).total, 1, '未确认不重派、不建新 Run');
    assert.equal((await restarted.handleCaseOpened(caseRef('case-1'))).dispatched, 0, 'failed 占位仍防重派');
    assert.equal(executor.launches.length, 0, '恢复路径全程不经外部派发');
  } finally {
    runtime?.stop();
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
