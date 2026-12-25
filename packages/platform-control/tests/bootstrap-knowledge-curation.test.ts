/** 系统 AI 知识库经验自动沉淀（knowledge.curate）bootstrap 装配面回归（镜像
 *  bootstrap-knowledge-review.test.ts）：默认关闭/预检失败/应用晚注册/真实 createRun 入队/
 *  去重/双实例/启动重建/权威回灌结算/handleCaseOpened/装配计划。全程合成数据与临时 SQLite。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseOrchestrationPlan } from '@ec-clinical/platform-runtime';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import {
  configureControlService,
  currentKnowledgeCurationJob,
  currentKnowledgeCurationPlan,
  startControlRuntime,
  type ControlRuntime,
} from '../src/bootstrap.js';
import { RunRepository } from '../src/runs.js';
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import type { Principal } from '../src/policy.js';
import { draft, provider } from './helpers.js';

const operator: Principal = { actorId: 'session:kn-curation-bootstrap', kind: 'operator' };
const CURATION_APP = 'ec.platform.knowledge-curation';

const curationDraft = (id = CURATION_APP) => {
  const base = draft(id);
  return {
    ...base,
    requiredCapabilities: [{ capabilityId: 'ec-platform-knowledge', version: '1.0.0' }],
    providers: [{ ...provider('ec-platform-knowledge', '1.0.0'), pluginId: 'ec-platform-knowledge' }],
  };
};

class StubKnowledgeAccess {
  pendingPulls = 0;
  constructor(private readonly cases: Array<{
    caseId: string; pluginId: string; orgId: string; region?: string; projectId?: string;
    status: string; sourceEvent: { eventId: string; kind: string; runId: string };
  }>) {}
  async learningCases(
    _principal: unknown,
    context: { orgId?: string },
    options: { status?: string; limit?: number; caseId?: string },
  ) {
    if (options?.status === 'PENDING') this.pendingPulls += 1;
    return this.cases
      .filter((item) => (options?.status === undefined || item.status === options.status)
        && (options?.caseId === undefined || item.caseId === options.caseId)
        && (context?.orgId === undefined || item.orgId === context.orgId))
      .slice(0, options?.limit ?? 10);
  }
  async learningCaseOpen(): Promise<never> {
    throw new Error('capture sink must not fire in this suite');
  }
}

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

const curationConfig = (root: string, patch: Record<string, unknown> = {}) => ({
  worker: {
    profile: 'test/profile',
    dshHome: root,
    workspace: root,
    runtimeBundleDigest: 'b'.repeat(64),
    osDomainPolicy: 'development-double' as const,
  },
  scheduler: { enabled: true, intervalMs: 3_600_000 },
  knowledgeScope: { mode: 'enterprise' as const, orgId: 'org-a', region: 'test' },
  knowledgeCuration: {
    enabled: true,
    scopes: [{ pluginId: 'dm-dvp', orgId: 'org-a', region: 'test', projectId: 'proj-1' }],
    runner: {
      appId: CURATION_APP,
      appVersion: '1.0.0',
      // Work 级派发要求 work.create：policy 的 pilot 缺该动作（见 knowledge-curation-dispatch.test.ts
      // 同款裁定），生产 deployment.json 的 curation runner 也是 employee，夹具同步。
      principal: { actorId: 'service:knowledge-curation', kind: 'operator', role: 'employee' },
    },
    ...patch,
  },
});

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

test('未配置/预检失败：curation 编排器缺席，知识端桩零消耗', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-curation-bootstrap-off-'));
  const stub = new StubKnowledgeAccess([caseRef('case-off')]);
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  service.setKnowledgeAccess(stub as unknown as KnowledgeAccess);
  try {
    configureControlService(service, {
      knowledgeScope: { mode: 'enterprise', orgId: 'org-a', region: 'test' },
    } as never);
    assert.equal(currentKnowledgeCurationJob(service), undefined, '默认关闭必须无编排器');
    configureControlService(service, curationConfig(root, { runner: undefined }) as never);
    assert.equal(currentKnowledgeCurationJob(service), undefined, '缺 runner 预检必须拒绝');
    configureControlService(service, curationConfig(root, { scopes: [] }) as never);
    assert.equal(currentKnowledgeCurationJob(service), undefined, '缺 scopes 预检必须拒绝');
    const noLoop = curationConfig(root) as Record<string, unknown>;
    delete noLoop.worker;
    delete noLoop.scheduler;
    configureControlService(service, noLoop as never);
    assert.equal(currentKnowledgeCurationJob(service), undefined, '缺派发环预检必须拒绝');
    assert.equal(stub.pendingPulls, 0, '关闭/预检失败状态不得消耗知识端个案');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('应用晚注册：注册前 poll 不取案；注册后 poll 真实入队一次（含场景与角色选择），二次不双派', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-curation-bootstrap-'));
  const stub = new StubKnowledgeAccess([caseRef('case-boot-1')]);
  const executor = new RecordingExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  service.setKnowledgeAccess(stub as unknown as KnowledgeAccess);
  service.registerExecutor('b'.repeat(64), executor);
  try {
    configureControlService(service, curationConfig(root) as never);
    const job = currentKnowledgeCurationJob(service);
    assert.ok(job, '预检通过的配置必须构造编排器');
    const before = await job.poll();
    assert.deepEqual(before, { scanned: 0, dispatched: 0 }, '应用未登记时 poll 不得派发');
    assert.equal(stub.pendingPulls, 0, 'runner 准入先于拉取：未登记时连 PENDING 都不查');

    service.registerApp(curationDraft(), operator);
    service.setDefaultRelease(CURATION_APP, '1.0.0', { expectedRevision: null }, operator);

    const first = await job.poll();
    assert.deepEqual(first, { scanned: 1, dispatched: 1 });
    assert.equal(stub.pendingPulls, 1, '就绪后恰好拉取一次');
    const queued = service.getStorePort().runByIdempotencyKey(CURATION_APP, 'kcurate:case-boot-1:1');
    assert.ok(queued, '真实 createRun 已按幂等键落库');
    const run = service.getRun(queued.runId, operator);
    assert.equal(run.appId, CURATION_APP);
    assert.equal(run.snapshot.state, 'QUEUED', '调度器未启动时 Run 停在 QUEUED');
    const input = run.input as {
      kind?: string; schemaVersion?: number; launchId?: string; clinicalRoleSelection?: unknown;
    };
    assert.equal(input.kind, 'knowledge-curation');
    assert.equal(input.schemaVersion, 1);
    assert.equal(input.launchId, 'kcurate:case-boot-1:1');
    assert.deepEqual(input.clinicalRoleSelection, { roles: [{ id: 'platform.knowledge-engineer', version: '2.0.0' }] });
    assert.equal((run as unknown as { scenario?: { id?: string } }).scenario?.id, 'knowledge.curate');
    assert.equal(service.getStorePort().outboxForRun(queued.runId)?.state, 'PENDING', '派发意图已真实入 outbox');

    const second = await job.poll();
    assert.equal(second.dispatched, 0, '同 caseId 去重：二次 poll 不双派');
    assert.equal(service.getStorePort().runByIdempotencyKey(CURATION_APP, 'kcurate:case-boot-1:1')?.runId, queued.runId);
    assert.equal(stub.pendingPulls, 2, '轮询照常拉取，但去重不再派发');
    assert.equal(executor.launches.length, 0, '全程不经任何外部派发（执行器零启动）');

    // handleCaseOpened 入口：新个案直接投递给同一编排器，重复打开去重。
    const opened = await job.handleCaseOpened({ ...caseRef('case-boot-2'), status: undefined } as never);
    assert.deepEqual(opened, { dispatched: 1 });
    const repeat = await job.handleCaseOpened({ ...caseRef('case-boot-2') } as never);
    assert.deepEqual(repeat, { dispatched: 0 }, '同 caseId 重复打开零派发');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('双实例：getter 按实例取 curation job，A 开启、B 关闭互不串台', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-curation-bootstrap-dual-'));
  const stubA = new StubKnowledgeAccess([caseRef('case-a-1', 'org-a')]);
  const stubB = new StubKnowledgeAccess([caseRef('case-b-1', 'org-b')]);
  const serviceA = new PlatformControlService(join(root, 'control-a.sqlite'), null);
  const serviceB = new PlatformControlService(join(root, 'control-b.sqlite'), null);
  serviceA.setKnowledgeAccess(stubA as unknown as KnowledgeAccess);
  serviceB.setKnowledgeAccess(stubB as unknown as KnowledgeAccess);
  try {
    configureControlService(serviceA, curationConfig(root) as never);
    const jobA = currentKnowledgeCurationJob(serviceA);
    assert.ok(jobA, 'A 开启必须装配编排器');
    configureControlService(serviceB, curationConfig(root, { enabled: false }) as never);
    assert.equal(currentKnowledgeCurationJob(serviceB), undefined, 'B 关闭不装配');
    assert.equal(currentKnowledgeCurationJob(serviceA), jobA, 'configure B 之后 getter(A) 仍是 A');

    serviceA.registerApp(curationDraft(), operator);
    serviceA.setDefaultRelease(CURATION_APP, '1.0.0', { expectedRevision: null }, operator);
    const pollA = await jobA.poll();
    assert.equal(pollA.dispatched, 1);
    assert.equal(stubA.pendingPulls, 1);
    assert.equal(stubB.pendingPulls, 0, 'B 关闭后不消耗 B 桩');
    assert.ok(serviceA.getStorePort().runByIdempotencyKey(CURATION_APP, 'kcurate:case-a-1:1'));
  } finally {
    serviceA.close();
    serviceB.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('装配计划：登记的 knowledge.curate 场景经 planFromScenario 产出并过 runtime parseOrchestrationPlan', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-curation-plan-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  service.setKnowledgeAccess(new StubKnowledgeAccess([]) as unknown as KnowledgeAccess);
  try {
    configureControlService(service, curationConfig(root) as never);
    const plan = currentKnowledgeCurationPlan(service);
    assert.ok(plan, '预检通过时装配必须产出 curation 计划');
    assert.equal(plan.scenarioId, 'knowledge.curate');
    assert.equal(plan.planId, 'plan-knowledge-curation');
    const parsed = parseOrchestrationPlan(plan);
    assert.equal(parsed.planId, plan.planId);
    assert.ok(parsed.steps.length >= 1);
    assert.equal(parsed.steps[0].roleId, 'platform.knowledge-engineer');
    configureControlService(service, curationConfig(root, { enabled: false }) as never);
    assert.equal(currentKnowledgeCurationPlan(service), undefined, '重新 configure 关闭后装配态重置');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('启动重建：startControlRuntime 回灌在飞 curation Run 的派发标记，重启后同 caseId 不再派发', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-curation-bootstrap-restore-'));
  const stub = new StubKnowledgeAccess([caseRef('case-1')]);
  const executor = new RecordingExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  service.setKnowledgeAccess(stub as unknown as KnowledgeAccess);
  service.registerExecutor('b'.repeat(64), executor);
  let runtime: ControlRuntime | undefined;
  try {
    configureControlService(service, curationConfig(root) as never);
    const job = currentKnowledgeCurationJob(service);
    assert.ok(job);
    service.registerApp(curationDraft(), operator);
    service.setDefaultRelease(CURATION_APP, '1.0.0', { expectedRevision: null }, operator);
    assert.deepEqual(await job.poll(), { scanned: 1, dispatched: 1 });
    const queued = service.getStorePort().runByIdempotencyKey(CURATION_APP, 'kcurate:case-1:1');
    assert.ok(queued);

    configureControlService(service, curationConfig(root) as never);
    const restarted = currentKnowledgeCurationJob(service);
    assert.ok(restarted && restarted !== job, '重启后装配态重建为新的编排器');
    runtime = startControlRuntime(service, curationConfig(root) as never);
    assert.equal(restarted.stats().restored, 1, '在飞 curation Run 的派发标记已回灌');
    const after = await restarted.poll();
    assert.equal(after.dispatched, 0, '同 caseId 重建后不再派发');
    const replayed = service.getStorePort().runByIdempotencyKey(CURATION_APP, 'kcurate:case-1:1');
    assert.ok(replayed);
    assert.equal(replayed.runId, queued.runId, '重启不重复创建 curation Run');
    assert.equal(service.getStorePort().runList(CURATION_APP, 0, 100).total, 1, '同幂等键仍只有一条 Run');
  } finally {
    runtime?.stop();
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('权威回灌后可 settle：Run SUCCEEDED 且个案离开 PENDING → restore_completed，done 占去重键', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-curation-bootstrap-settle-'));
  const executor = new RecordingExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  service.setKnowledgeAccess(new StubKnowledgeAccess([caseRef('case-1')]) as unknown as KnowledgeAccess);
  service.registerExecutor('b'.repeat(64), executor);
  let runtime: ControlRuntime | undefined;
  try {
    configureControlService(service, curationConfig(root) as never);
    const job = currentKnowledgeCurationJob(service);
    assert.ok(job);
    service.registerApp(curationDraft(), operator);
    service.setDefaultRelease(CURATION_APP, '1.0.0', { expectedRevision: null }, operator);
    assert.deepEqual(await job.poll(), { scanned: 1, dispatched: 1 });
    const queued = service.getStorePort().runByIdempotencyKey(CURATION_APP, 'kcurate:case-1:1');
    assert.ok(queued);

    service.setKnowledgeAccess(
      new StubKnowledgeAccess([{ ...caseRef('case-1'), status: 'PROPOSED' }]) as unknown as KnowledgeAccess,
    );
    configureControlService(service, curationConfig(root) as never);
    const restarted = currentKnowledgeCurationJob(service);
    assert.ok(restarted && restarted !== job);
    runtime = startControlRuntime(service, curationConfig(root) as never);
    assert.equal(restarted.stats().restored, 1);
    assert.equal(restarted.stats().restore_backlog, 1, '权威回查命中真实 Run：占位升级 watching 计积压');

    succeedRun(service, queued.runId);
    const settled = await restarted.poll();
    assert.equal(settled.dispatched, 0, '结算拍不派发');
    assert.equal(restarted.stats().restore_completed, 1, 'SUCCEEDED + 个案离开 PENDING → done');
    assert.equal(restarted.stats().restore_backlog, 0, '结算后清积压');
    assert.equal(service.getStorePort().runList(CURATION_APP, 0, 100).total, 1, 'settle 不建新 Run');
    assert.equal((await restarted.handleCaseOpened(caseRef('case-1') as never)).dispatched, 0, 'done 终态占去重键不重派');
    assert.equal(executor.launches.length, 0, '恢复路径全程不经外部派发');
  } finally {
    runtime?.stop();
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
