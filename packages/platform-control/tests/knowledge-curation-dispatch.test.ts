/** 系统 AI 知识库经验自动沉淀（knowledge.curate）受管派发回归。真实 PlatformControlService +
 *  configureControlService + 真实知识服务（合成个案）：验收未配置不领取、默认关闭、预检区分、
 *  受管派发（createRun 场景 knowledge.curate + 冻结 clinicalRoleSelection + 平台 outbox 派发，不双派）、
 *  幂等复用按结构化查询核实、失败/个案仍 PENDING 不宣称完成、专用 curation 应用合同、
 *  knowledgeReview 与 knowledgeCuration 不可同时启用。全部合成夹具。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  type RunExecutor,
  type RunKnowledgeBindingRequest,
  type RunKnowledgeBindingResult,
  type RunLaunch,
} from '../src/service.js';
import { configureControlService, currentKnowledgeCurationJob, currentKnowledgeReviewJob } from '../src/bootstrap.js';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import { InProcessKnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import type { KnowledgePrincipal } from '@ec-clinical/platform-knowledge/identity-scope';
import type { KnowledgeContext } from '@ec-clinical/platform-knowledge/schema';
import { createKnowledgeCurationDispatch, ensureCurationRunnerAdmission } from '../src/learning/knowledge-curation-dispatch.js';
import {
  curationCaseArtifact,
  type CurationCaseRef,
  type CurationDispatchRequest,
} from '../src/learning/knowledge-curation-job.js';
import { KNOWLEDGE_CURATION_ROLE_SELECTION, KNOWLEDGE_CURATION_SCENARIO_ID, isKnowledgeCurationRun } from '../src/scenarios/knowledge-curation.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft, provider, type TestDraft } from './helpers.js';

const operator: Principal = { actorId: 'session:kn-curation', kind: 'operator' };
const serviceActor: Principal = { actorId: 'service:test-curation-dispatch', kind: 'service' };
// Work 级派发要求 work.create：curation runner 主体夹具用 employee（policy 的 pilot 缺 work.create，
// 生产配置同步改角色属部署裁定，见回报交回）。
const pilotPrincipal: Principal = { actorId: 'service:knowledge-curation', kind: 'operator', role: 'employee' };
const knPrincipal: KnowledgePrincipal = { actorId: 'service:platform-control', kind: 'service' };
const caseContext: KnowledgeContext = { pluginId: 'dm-dvp', orgId: 'org-a', region: 'test', projectId: 'proj-1' };
const CURATION_APP = 'ec.platform.knowledge-curation';

/** curation 专用应用合同夹具：plan capabilities 声明 ec-platform-knowledge 能力。 */
const curationDraft = (id = CURATION_APP, version = '1.0.0') => {
  const base = draft(id, version);
  return {
    ...base,
    requiredCapabilities: [{ capabilityId: 'ec-platform-knowledge', version: '1.0.0' }],
    providers: [{ ...provider('ec-platform-knowledge', '1.0.0'), pluginId: 'ec-platform-knowledge' }],
  };
};

class InstantExecutor implements RunExecutor {
  readonly kind = 'instant';
  readonly launches: string[] = [];
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    this.launches.push(input.launchId ?? '');
    return {
      launchId: input.launchId ?? 'launch-instant',
      fencingToken: input.fencingToken ?? 1,
      process: { pid: process.pid, identity: 'test-instance', mode: 'in-process' },
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

interface Env {
  root: string;
  service: PlatformControlService;
  knowledge: KnowledgeService;
  executor: InstantExecutor;
}

const openedCases = new Map<string, { caseId: string; sourceEvent: { eventId: string; kind: string; runId: string } }>();
const openCase = (knowledge: KnowledgeService, eventId: string): string => {
  const opened = knowledge.learningCaseOpen(caseContext, {
    sourceEvent: { eventId, contributor: 'tester', projectionVersion: '1', kind: 'run.failed', runId: `run-src-${eventId}` },
    hypothesisKey: 'PENDING_ANALYSIS',
  });
  const entry = { caseId: opened.case.caseId, sourceEvent: { eventId, kind: 'run.failed', runId: `run-src-${eventId}` } };
  openedCases.set(eventId, entry);
  openedCases.set(entry.caseId, entry);
  return entry.caseId;
};

/** M12（CR05）：真实受信个案端口——只从真实知识服务按个案作用域取记录（不伪造 fields）。 */
const trustedCasesOf = (knowledge: KnowledgeService) => async (ref: { caseId: string }) => {
  const lookup = { caseId: ref.caseId, limit: 5 };
  const records = await knowledge.learningCases(caseContext, lookup);
  return records.find((record) => record.caseId === ref.caseId) as unknown as {
    caseId: string; pluginId: string; orgId: string; projectId?: string; region?: string;
    sourceEvent: { eventId: string; kind: string; runId: string };
  } | undefined;
};

const curationConfig = (root: string, patch: Record<string, unknown> = {}): Record<string, unknown> => ({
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
      principal: { actorId: 'service:knowledge-curation', kind: 'operator', role: 'employee' },
    },
    ...patch,
  },
});

const setup = async (
  configFactory?: (root: string) => unknown,
  draftPatch?: (draft: TestDraft) => TestDraft,
): Promise<Env> => {
  const root = await mkdtemp(join(tmpdir(), 'kn-curation-dispatch-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  const executor = new InstantExecutor();
  service.registerExecutor('b'.repeat(64), executor);
  const knowledge = new KnowledgeService(join(root, 'knowledge.sqlite'));
  service.setKnowledgeAccess(new InProcessKnowledgeAccess(knowledge));
  const record = service.registerApp(draftPatch ? draftPatch(curationDraft()) : curationDraft(), operator);
  assert.equal(record.state, 'ACTIVE');
  service.setDefaultRelease(CURATION_APP, '1.0.0', { expectedRevision: null }, operator);
  if (configFactory !== undefined) configureControlService(service, configFactory(root) as never);
  return { root, service, knowledge, executor };
};

const teardown = async (env: Env): Promise<void> => {
  env.service.close();
  env.knowledge.close();
  await rm(env.root, { recursive: true, force: true });
};

const adapterOf = (env: Env, knowledge: KnowledgeService, options: Record<string, unknown> = {}) =>
  createKnowledgeCurationDispatch(env.service, {
    appId: CURATION_APP,
    appVersion: '1.0.0',
    principal: pilotPrincipal,
    pollIntervalMs: 1,
    outcomeTimeoutMs: 5_000,
    delay: () => new Promise((resolve) => setImmediate(resolve)),
    caseStatus: async (caseId) => {
      const lookup = { caseId, limit: 1 };
      const records = await knowledge.learningCases(caseContext, lookup);
      return records.find((record) => record.caseId === caseId)?.status;
    },
    trustedCases: trustedCasesOf(knowledge),
    ...options,
  });

const requestOf = (caseId: string, attempt = 1): CurationDispatchRequest => {
  const entry = openedCases.get(caseId);
  const actualCaseId = entry?.caseId ?? caseId;
  const ref: CurationCaseRef = {
    caseId: actualCaseId,
    pluginId: 'dm-dvp',
    orgId: 'org-a',
    region: 'test',
    projectId: 'proj-1',
    sourceEvent: entry?.sourceEvent ?? { eventId: `ev-${actualCaseId}`, kind: 'run.failed', runId: `run-src-ev-${actualCaseId}` },
  };
  const { file, patchYaml } = curationCaseArtifact(ref, '2026-12-21T00:00:00.000Z');
  return { launchId: `kcurate:${actualCaseId}:${attempt}`, case: ref, patchYaml, contextPath: '', contextFile: file };
};

const settleRun = async (env: Env, runId: string, fail = false): Promise<void> => {
  await env.service.dispatchOutbox(serviceActor);
  let record = env.service.getRun(runId, operator);
  assert.equal(record.snapshot.state, 'STARTING', `dispatch outbox must start the run, got ${record.snapshot.state}`);
  record = env.service.started(runId, record.snapshot.revision, serviceActor);
  if (fail) {
    record = env.service.fail(runId, record.snapshot.revision, 'synthetic', serviceActor);
  } else {
    record = env.service.setBarrier(
      runId,
      { inputsSettled: true, descendantsDone: true, artifactsRegistered: true, cleanedUp: true },
      record.snapshot.revision,
      serviceActor,
    );
    record = env.service.finish(runId, record.snapshot.revision, serviceActor, true);
  }
  assert.equal(record.snapshot.state, fail ? 'FAILED' : 'SUCCEEDED');
};

test('受管派发：createRun 场景 knowledge.curate + 冻结角色选择；个案离开 PENDING 才承认完成；同 launchId 幂等复用', async () => {
  const env = await setup();
  try {
    const caseId = await openCase(env.knowledge, 'ev-ok');
    const adapter = adapterOf(env, env.knowledge);
    const handle = await adapter(requestOf(caseId));
    assert.ok(handle.runId, 'adapter must return the managed runId');
    const run = env.service.getRun(handle.runId as string, operator);
    assert.equal(run.appId, CURATION_APP);
    assert.equal(run.snapshot.state, 'QUEUED', 'dispatch belongs to the platform, run stays queued until scheduler claims it');
    const input = run.input as {
      kind?: string; schemaVersion?: number; launchId?: string; case?: unknown; clinicalRoleSelection?: unknown;
    };
    assert.equal(input.kind, 'knowledge-curation');
    assert.equal(input.schemaVersion, 1);
    assert.equal(input.launchId, `kcurate:${caseId}:1`);
    assert.deepEqual(input.case, requestOf(caseId).contextFile, 'run input carries only the closed versioned contextFile');
    assert.deepEqual(input.clinicalRoleSelection, KNOWLEDGE_CURATION_ROLE_SELECTION, '冻结 platform.knowledge-engineer@2.0.0 选择');
    assert.deepEqual(input.clinicalRoleSelection, { roles: [{ id: 'platform.knowledge-engineer', version: '2.0.0' }] });
    assert.equal((run as unknown as { scenario?: { id?: string } }).scenario?.id, KNOWLEDGE_CURATION_SCENARIO_ID);
    await settleRun(env, handle.runId as string);
    env.knowledge.learningCaseDispose(caseContext, caseId, 'NO_REUSABLE');
    assert.deepEqual(await handle.outcome, { ok: true });
    // 幂等：同 launchId 再派发 → 结构化查询核实原输入后复用同一 Run，不建第二个 Run。
    const again = await adapter(requestOf(caseId));
    assert.equal(again.runId, handle.runId);
    assert.deepEqual(await again.outcome, { ok: true });
    assert.equal(env.service.listRuns(CURATION_APP, 0, 10, operator).items.length, 1);
  } finally {
    await teardown(env);
  }
});

test('失败不宣称完成：Run FAILED → ok=false；SUCCEEDED 但个案仍 PENDING → ok=false', async () => {
  const env = await setup();
  try {
    const failedCase = await openCase(env.knowledge, 'ev-fail');
    const adapter = adapterOf(env, env.knowledge);
    const failed = await adapter(requestOf(failedCase));
    await settleRun(env, failed.runId as string, true);
    assert.deepEqual(await failed.outcome, { ok: false });

    const pendingCase = await openCase(env.knowledge, 'ev-pending');
    const unconfirmed = await adapter(requestOf(pendingCase));
    await settleRun(env, unconfirmed.runId as string);
    assert.deepEqual(await unconfirmed.outcome, { ok: false }, 'dispatch receipt must not stand in for the case disposition');
  } finally {
    await teardown(env);
  }
});

test('专用 curation 应用合同：未登记版本按既有错误码拒绝；通用应用（无知识能力）显式拒绝', async () => {
  const env = await setup();
  try {
    const missing = createKnowledgeCurationDispatch(env.service, {
      appId: 'no-such-app', appVersion: '1.0.0', principal: pilotPrincipal,
    });
    await assert.rejects(() => missing(requestOf('ev-missing')), (error: unknown) =>
      error instanceof PlatformError && error.code === 'APP_NOT_FOUND');

    env.service.registerApp(draft('plain-listing'), operator);
    env.service.setDefaultRelease('plain-listing', '1.0.0', { expectedRevision: null }, operator);
    assert.throws(() => ensureCurationRunnerAdmission(env.service, {
      appId: 'plain-listing', appVersion: '1.0.0', principal: pilotPrincipal,
    }), (error: unknown) => error instanceof PlatformError && error.code === 'KNOWLEDGE_CURATION_RUNNER_INVALID');
    const plain = createKnowledgeCurationDispatch(env.service, {
      appId: 'plain-listing', appVersion: '1.0.0', principal: pilotPrincipal,
    });
    await assert.rejects(() => plain(requestOf('ev-plain')), (error: unknown) =>
      error instanceof PlatformError && error.code === 'KNOWLEDGE_CURATION_RUNNER_INVALID');
  } finally {
    await teardown(env);
  }
});

test('bootstrap 装配：knowledgeCuration 构造编排器、poll 经受管派发建 Run；knowledgeReview 不启动', async () => {
  const env = await setup((root) => curationConfig(root));
  try {
    const job = currentKnowledgeCurationJob(env.service);
    assert.ok(job, 'preflight-passed configuration must assemble the curation job');
    assert.equal(currentKnowledgeReviewJob(env.service), undefined, 'curation 启用时旧 review 任务不得启动');
    const caseId = await openCase(env.knowledge, 'ev-wired');
    const polled = await job.poll();
    assert.ok(polled.dispatched >= 1, 'poll must dispatch the pending case via the managed adapter');
    const runs = env.service.listRuns(CURATION_APP, 0, 10, operator);
    assert.equal(runs.items.length, 1);
    const run = env.service.getRun(runs.items[0].runId, operator);
    const input = run.input as { kind?: string; clinicalRoleSelection?: unknown };
    assert.equal(input.kind, 'knowledge-curation');
    assert.deepEqual(input.clinicalRoleSelection, KNOWLEDGE_CURATION_ROLE_SELECTION);
    assert.ok(caseId.length > 0);

    configureControlService(env.service, curationConfig(env.root, { enabled: false }) as never);
    assert.equal(currentKnowledgeCurationJob(env.service), undefined, 'reconfigure must reset this instance only');
  } finally {
    await teardown(env);
  }
});

test('Work 级派发：每案一个 Work 且 Run 挂在 Work 上；service 策略下绑定命令被调并冻结绑定；reviewTools 输入形状不变', async () => {
  const env = await setup((root) => curationConfig(root), (draft) => ({ ...draft, descriptor: { ...draft.descriptor, knowledgePluginId: 'ec-platform-knowledge' } }));
  try {
    env.service.setKnowledgeBindingPolicy('service');
    env.service.setKnowledgeBinder(null);
    const bindRequests: RunKnowledgeBindingRequest[] = [];
    env.service.setKnowledgeCommandBinder(async (request) => {
      bindRequests.push(request);
      return {
        bindId: 'bind-kcurate-1',
        bindDigest: 'a'.repeat(64),
        bindingEpoch: 1,
        snapshotDigest: 'b'.repeat(64),
        total: 0,
        issuedAt: '2026-01-01T00:00:00.000Z',
        validUntil: '2027-01-01T00:00:00.000Z',
        pluginId: request.pluginId,
        projectId: request.projectId,
        scope: {
          orgId: request.scope.orgId, region: request.scope.region,
          ...(request.scenario !== undefined ? { scenario: request.scenario } : {}),
        },
      } satisfies RunKnowledgeBindingResult;
    });
    env.service.setServiceIdentity({
      subjectService: 'control-plane', audience: 'knowledge-service', keyId: 'key-1',
      delegation: { subject: 'knowledge-curation', kind: 'operator' },
    });
    const caseId = await openCase(env.knowledge, 'ev-work-path');
    const job = currentKnowledgeCurationJob(env.service);
    assert.ok(job, 'preflight-passed configuration must assemble the curation job');
    const polled = await job.poll();
    assert.ok(polled.dispatched >= 1, 'poll must dispatch via the Work-level channel');
    const runs = env.service.listRuns(CURATION_APP, 0, 10, operator);
    assert.equal(runs.items.length, 1);
    const run = env.service.getRun(runs.items[0].runId, operator);
    const work = env.service.getWork(run.workId as string, operator);
    assert.equal(work.projectId, 'proj-1', 'the Work carries the case project as the authoritative scope');
    assert.equal(work.appId, CURATION_APP);
    assert.equal(work.title, `kcurate:${caseId}@1.0.0`, 'Work 标题带 runner 版本段（每案每版本一个 Work）');
    assert.equal(run.snapshot.state, 'QUEUED', 'COMMAND intent: run is created QUEUED before binding write-back');
    assert.equal(bindRequests.length, 0, 'binding is deferred, not bound at creation time');
    assert.equal(isKnowledgeCurationRun(run), true, 'input shape still feeds the reviewTools patch selection');
    await env.service.processRunCommands(serviceActor);
    assert.equal(bindRequests.length, 1, 'the deferred bind command must invoke the configured binder');
    assert.equal(bindRequests[0].projectId, 'proj-1');
    assert.equal(bindRequests[0].pluginId, 'ec-platform-knowledge');
    const bound = env.service.getRun(run.runId, operator);
    assert.equal(bound.snapshot.state, 'QUEUED', 'a bound run must stay QUEUED pending platform dispatch');
    const knowledge = bound.knowledge as unknown as { bindId?: string } | undefined;
    assert.equal(knowledge?.bindId, 'bind-kcurate-1', 'the run freezes the applied binding');
  } finally {
    await teardown(env);
  }
});

test('Work 级派发反例：声明知识的应用直接 createRun 被 RUN_KNOWLEDGE_BINDING_MISSING 拒绝（fail-closed）', async () => {
  const env = await setup(undefined, (draft) => ({ ...draft, descriptor: { ...draft.descriptor, knowledgePluginId: 'ec-platform-knowledge' } }));
  try {
    env.service.setKnowledgeBindingPolicy('service');
    env.service.setKnowledgeBinder(null);
    assert.throws(
      () => env.service.createRun(CURATION_APP, '1.0.0', { kind: 'knowledge-curation', schemaVersion: 1 }, operator, {}),
      (error: unknown) => error instanceof PlatformError && error.code === 'RUN_KNOWLEDGE_BINDING_MISSING',
    );
  } finally {
    await teardown(env);
  }
});

test('重试语义：同 Work 已有 FAILED 旧尝试 → 新建尝试 Run；已有 RUNNING 旧尝试 → 不新建、等待其结局', async () => {
  const env = await setup();
  try {
    const caseId = openCase(env.knowledge, 'ev-retry-semantics');
    const dispatch = createKnowledgeCurationDispatch(env.service, {
      appId: CURATION_APP,
      appVersion: '1.0.0',
      principal: pilotPrincipal,
      pollIntervalMs: 1,
      outcomeTimeoutMs: 5_000,
      delay: () => new Promise((resolve) => setImmediate(resolve)),
      trustedCases: trustedCasesOf(env.knowledge),
    });
    const first = await dispatch(requestOf(caseId, 1));
    await settleRun(env, first.runId as string, true);
    const firstRun = env.service.getRun(first.runId as string, operator);
    assert.equal(firstRun.snapshot.state, 'FAILED');
    const workId = firstRun.workId as string;
    // 终态旧尝试不占单活动 Run 准入：同案 attempt 2 在同一 Work 上新建 Run（attempt 键递增）。
    const second = await dispatch(requestOf(caseId, 2));
    assert.notEqual(second.runId, first.runId, 'a terminal prior attempt must not block a new attempt run');
    const secondRun = env.service.getRun(second.runId as string, operator);
    assert.equal(secondRun.workId, workId, 'all attempts of one case share one Work');
    assert.equal(secondRun.snapshot.state, 'QUEUED');
    assert.equal(env.service.listRuns(CURATION_APP, 0, 10, operator).items.length, 2);
    // 非终态旧尝试（RUNNING）在活动集合里：不新建，直接等待该 Run 的结局。
    await env.service.dispatchOutbox(serviceActor);
    const started = env.service.getRun(secondRun.runId, operator);
    env.service.started(secondRun.runId, started.snapshot.revision, serviceActor);
    const waited = await dispatch(requestOf(caseId, 3));
    assert.equal(waited.runId, secondRun.runId, 'a running prior attempt is awaited, not re-created');
    assert.equal(env.service.listRuns(CURATION_APP, 0, 10, operator).items.length, 2, 'no extra run while one is active');
  } finally {
    await teardown(env);
  }
});

test('重试语义：默认版本指针移动 → 按版本隔离新建新版本 Work，新尝试 Run 用新版本（不复用旧 Work）', async () => {
  const env = await setup();
  try {
    const caseId = openCase(env.knowledge, 'ev-release-move');
    const first = await createKnowledgeCurationDispatch(env.service, {
      appId: CURATION_APP, appVersion: '1.0.0', principal: pilotPrincipal,
      pollIntervalMs: 1, outcomeTimeoutMs: 5_000,
      delay: () => new Promise((resolve) => setImmediate(resolve)),
      trustedCases: trustedCasesOf(env.knowledge),
    })(requestOf(caseId, 1));
    await settleRun(env, first.runId as string, true);
    const oldWorkId = env.service.getRun(first.runId as string, operator).workId as string;
    // 指针移到 1.0.1：下一拍 draft 的 appVersion 变化。Work 按 runner 版本隔离——createWorkRun
    // 按 Work.appVersion 解析 plan/artifact，复用旧 Work 会把新 runner 拖回旧 artifact（实证缺陷）。
    const registered = env.service.registerApp(curationDraft(CURATION_APP, '1.0.1'), operator);
    assert.equal(registered.state, 'ACTIVE');
    const pointer = env.service.defaultRelease(CURATION_APP, operator);
    assert.ok(pointer, 'pointer should exist after first dispatch');
    env.service.setDefaultRelease(CURATION_APP, '1.0.1', { expectedRevision: pointer.revision }, operator);
    const second = await createKnowledgeCurationDispatch(env.service, {
      appId: CURATION_APP, appVersion: '1.0.1', principal: pilotPrincipal,
      pollIntervalMs: 1, outcomeTimeoutMs: 5_000,
      delay: () => new Promise((resolve) => setImmediate(resolve)),
      trustedCases: trustedCasesOf(env.knowledge),
    })(requestOf(caseId, 2));
    const secondRun = env.service.getRun(second.runId as string, operator);
    assert.notEqual(secondRun.workId, oldWorkId, '跨版本不复用旧 Work');
    assert.equal(env.service.getWork(secondRun.workId as string, operator).appVersion, '1.0.1', '新 Work 钉新版本');
    assert.equal(secondRun.appVersion, '1.0.1', '新尝试 Run 用新版本 plan');
    assert.equal(env.service.getWork(oldWorkId, operator).appVersion, '1.0.0', '旧 Work 保留作历史');
    assert.notEqual(secondRun.runId, first.runId);
  } finally {
    await teardown(env);
  }
});

test('同 case 连续多次失败重试只产生一个 Work（每 attempt 复用同一 Work，不新增）', async () => {
  const env = await setup();
  try {
    const caseId = openCase(env.knowledge, 'ev-one-work');
    const dispatch = createKnowledgeCurationDispatch(env.service, {
      appId: CURATION_APP,
      appVersion: '1.0.0',
      principal: pilotPrincipal,
      pollIntervalMs: 1,
      outcomeTimeoutMs: 5_000,
      delay: () => new Promise((resolve) => setImmediate(resolve)),
      trustedCases: trustedCasesOf(env.knowledge),
    });
    const first = await dispatch(requestOf(caseId, 1));
    await settleRun(env, first.runId as string, true);
    const second = await dispatch(requestOf(caseId, 2));
    await settleRun(env, second.runId as string, true);
    const third = await dispatch(requestOf(caseId, 3));
    await settleRun(env, third.runId as string, true);
    const works = env.service.getStorePort().workQuery({ appId: CURATION_APP, q: `kcurate:${caseId}` }, null, 20);
    assert.equal(works.items.length, 1, '三次派发尝试后仍只有一个 Work');
    const workIds = new Set(
      [first, second, third].map((handle) => env.service.getRun(handle.runId as string, operator).workId),
    );
    assert.equal(workIds.size, 1, '全部 attempt 挂在同一 Work 上');
    assert.equal(env.service.listRuns(CURATION_APP, 0, 10, operator).items.length, 3);
  } finally {
    await teardown(env);
  }
});

test('重启撞键：旧版本 Run 占用同 launchId 幂等键 → 跨版本复用既有 Run 结算，不重抛冲突', async () => {
  const env = await setup();
  try {
    const caseId = openCase(env.knowledge, 'ev-cross-release');
    const first = await createKnowledgeCurationDispatch(env.service, {
      appId: CURATION_APP, appVersion: '1.0.0', principal: pilotPrincipal,
      pollIntervalMs: 1, outcomeTimeoutMs: 5_000,
      delay: () => new Promise((resolve) => setImmediate(resolve)),
      trustedCases: trustedCasesOf(env.knowledge),
    })(requestOf(caseId, 1));
    await settleRun(env, first.runId as string, true);
    const oldWorkId = env.service.getRun(first.runId as string, operator).workId as string;
    // 模拟升级：默认指针移到 1.0.1，新进程配置 appVersion=1.0.1，重启后 attempt 归零重发 :1。
    env.service.registerApp(curationDraft(CURATION_APP, '1.0.1'), operator);
    const pointer = env.service.defaultRelease(CURATION_APP, operator);
    assert.ok(pointer);
    env.service.setDefaultRelease(CURATION_APP, '1.0.1', { expectedRevision: pointer.revision }, operator);
    const again = await createKnowledgeCurationDispatch(env.service, {
      appId: CURATION_APP, appVersion: '1.0.1', principal: pilotPrincipal,
      pollIntervalMs: 1, outcomeTimeoutMs: 5_000,
      delay: () => new Promise((resolve) => setImmediate(resolve)),
      trustedCases: trustedCasesOf(env.knowledge),
    })(requestOf(caseId, 1));
    assert.equal(again.runId, first.runId, '同一 launchId 的旧版本 FAILED Run 被复用结算，不建第二个 Run');
    assert.deepEqual(await again.outcome, { ok: false }, '复用 Run 的真实终态 FAILED 如实结算');
    assert.equal(env.service.listRuns(CURATION_APP, 0, 10, operator).items.length, 1);
    // Work 按版本隔离：ensureCurationWork 为 1.0.1 新建 Work（不复用钉住 1.0.0 的旧 Work），
    // 随后撞旧 launchId 幂等键 → 复用旧版本 Run 结算（workId 漂移 warn 留痕，不因新 Work 拒旧 run）。
    const works = env.service.getStorePort().workQuery({ appId: CURATION_APP, q: `kcurate:${caseId}` }, null, 20);
    assert.equal(works.items.length, 2, '旧版本 Work 保留 + 新版本 Work 已建');
    assert.ok(works.items.some((work) => work.workId === oldWorkId && work.appVersion === '1.0.0'), '旧 Work 保留');
    assert.ok(
      works.items.some((work) => work.title === `kcurate:${caseId}@1.0.1` && work.appVersion === '1.0.1'),
      '新版本 Work 已按新 title 建立',
    );
  } finally {
    await teardown(env);
  }
});

test('跨 release Work 隔离：Work 钉 1.0.0 → 新 runner 1.0.1 新建 Work，新 Run 用新版本；同版本仍复用', async () => {
  const env = await setup();
  try {
    const caseId = openCase(env.knowledge, 'ev-work-isolation');
    const first = await createKnowledgeCurationDispatch(env.service, {
      appId: CURATION_APP, appVersion: '1.0.0', principal: pilotPrincipal,
      pollIntervalMs: 1, outcomeTimeoutMs: 5_000,
      delay: () => new Promise((resolve) => setImmediate(resolve)),
      trustedCases: trustedCasesOf(env.knowledge),
    })(requestOf(caseId, 1));
    await settleRun(env, first.runId as string, true);
    const oldWorkId = env.service.getRun(first.runId as string, operator).workId as string;
    const oldWork = env.service.getWork(oldWorkId, operator);
    assert.equal(oldWork.appVersion, '1.0.0');
    assert.equal(oldWork.title, `kcurate:${caseId}@1.0.0`);
    // 升级 1.0.0 → 1.0.1：ensureCurationWork 按版本隔离必须新建 1.0.1 Work（不复用钉住 1.0.0 的
    // 旧 Work——createWorkRun 按 Work.appVersion 解析 plan，复用会让新 runner 跑旧 artifact）。
    env.service.registerApp(curationDraft(CURATION_APP, '1.0.1'), operator);
    const pointer = env.service.defaultRelease(CURATION_APP, operator);
    assert.ok(pointer);
    env.service.setDefaultRelease(CURATION_APP, '1.0.1', { expectedRevision: pointer.revision }, operator);
    const next = await createKnowledgeCurationDispatch(env.service, {
      appId: CURATION_APP, appVersion: '1.0.1', principal: pilotPrincipal,
      pollIntervalMs: 1, outcomeTimeoutMs: 5_000,
      delay: () => new Promise((resolve) => setImmediate(resolve)),
      trustedCases: trustedCasesOf(env.knowledge),
    })(requestOf(caseId, 5));
    const newRun = env.service.getRun(next.runId as string, operator);
    assert.notEqual(newRun.workId, oldWorkId, '跨版本不复用旧 Work');
    const newWork = env.service.getWork(newRun.workId as string, operator);
    assert.equal(newWork.appVersion, '1.0.1', '新 Work 钉新 runner 版本');
    assert.equal(newWork.title, `kcurate:${caseId}@1.0.1`, '标题带版本段，新旧并存可区分');
    assert.equal(newRun.appVersion, '1.0.1', '新 Run 用新版本 plan/摘要（不再拖回 0.1.x 旧 artifact）');
    // 旧 Work 保留作历史（连同其 Runs），新旧并存。
    const oldWorkAfter = env.service.getWork(oldWorkId, operator);
    assert.equal(oldWorkAfter.appVersion, '1.0.0');
    const works = env.service.getStorePort().workQuery({ appId: CURATION_APP, q: `kcurate:${caseId}` }, null, 20);
    assert.equal(works.items.length, 2, '同案两个版本各一个 Work');
    // 同版本重复派发仍复用同一 Work（不得重复建）。
    const again = await createKnowledgeCurationDispatch(env.service, {
      appId: CURATION_APP, appVersion: '1.0.1', principal: pilotPrincipal,
      pollIntervalMs: 1, outcomeTimeoutMs: 5_000,
      delay: () => new Promise((resolve) => setImmediate(resolve)),
      trustedCases: trustedCasesOf(env.knowledge),
    })(requestOf(caseId, 6));
    assert.equal(env.service.getRun(again.runId as string, operator).workId, newRun.workId, '同版本复用同 Work');
    assert.equal(
      env.service.getStorePort().workQuery({ appId: CURATION_APP, q: `kcurate:${caseId}@1.0.1` }, null, 20).items.length,
      1,
      '1.0.1 仍只有一个 Work',
    );
  } finally {
    await teardown(env);
  }
});

test('重启撞键：SUCCEEDED 但个案仍 PENDING → 同 launchId 不复用（拒绝），attempt+1 新键重派', async () => {
  const env = await setup();
  try {
    const caseId = await openCase(env.knowledge, 'ev-succ-pending');
    const dispatch = createKnowledgeCurationDispatch(env.service, {
      appId: CURATION_APP, appVersion: '1.0.0', principal: pilotPrincipal,
      pollIntervalMs: 1, outcomeTimeoutMs: 5_000,
      delay: () => new Promise((resolve) => setImmediate(resolve)),
      trustedCases: trustedCasesOf(env.knowledge),
      caseStatus: async (cid) => {
        const records = await env.knowledge.learningCases(caseContext, { caseId: cid, limit: 1 });
        return records.find((record) => record.caseId === cid)?.status;
      },
    });
    const first = await dispatch(requestOf(caseId, 1));
    await settleRun(env, first.runId as string);
    // 个案保持 PENDING：同 launchId 重派不得复用 SUCCEEDED Run（复用只会结算 ok=false 并滞留）。
    await assert.rejects(() => dispatch(requestOf(caseId, 1)), (error: unknown) =>
      error instanceof PlatformError && error.code === 'RUN_IDEMPOTENCY_CONFLICT');
    assert.equal(env.service.listRuns(CURATION_APP, 0, 10, operator).items.length, 1);
    const second = await dispatch(requestOf(caseId, 2));
    assert.notEqual(second.runId, first.runId, 'attempt+1 新键真正重派');
    assert.equal(env.service.listRuns(CURATION_APP, 0, 10, operator).items.length, 2);
  } finally {
    await teardown(env);
  }
});

test('标题回查：历史重复行堆积挤占窗口仍翻页命中最早的本案 Work（不重复开）', async () => {
  const env = await setup();
  try {
    const caseId = openCase(env.knowledge, 'ev-sub');
    const dispatchOptions = {
      appId: CURATION_APP, appVersion: '1.0.0', principal: pilotPrincipal,
      pollIntervalMs: 1, outcomeTimeoutMs: 5_000,
      delay: () => new Promise<void>((resolve) => setImmediate(resolve)),
      trustedCases: trustedCasesOf(env.knowledge),
    };
    const first = await createKnowledgeCurationDispatch(env.service, { ...dispatchOptions })(requestOf(caseId, 1));
    await settleRun(env, first.runId as string, true);
    const firstWorkId = env.service.getRun(first.runId as string, operator).workId as string;
    // 60 条同 title 重复行（模拟历史重复堆积；无幂等键直接建），插入时间晚于本案 Work →
    // 按 updated_at 倒序挤占首页窗口（50/页），复用必须翻页扫到尽并取 createdAt 最早的那行。
    for (let i = 0; i < 60; i += 1) {
      env.service.createWork(
        { projectId: 'proj-1', appId: CURATION_APP, appVersion: '1.0.0', title: `kcurate:${caseId}@1.0.0` },
        pilotPrincipal,
      );
    }
    const second = await createKnowledgeCurationDispatch(env.service, { ...dispatchOptions })(requestOf(caseId, 2));
    assert.equal(env.service.getRun(second.runId as string, operator).workId, firstWorkId, '翻页后仍复用最早的本案 Work');
    const works = env.service.getStorePort()
      .workQuery({ appId: CURATION_APP, projectId: 'proj-1', q: `kcurate:${caseId}@1.0.0` }, null, 100);
    assert.equal(works.items.length, 61, '本案同版本 Work 总数不增（60 条堆积 + 1 条真身）');
  } finally {
    await teardown(env);
  }
});

test('Run 与解析 Work 归属漂移 → 复用既有 Run 结算（warn 留痕），不困冲突循环', async () => {
  const env = await setup();
  try {
    const caseId = openCase(env.knowledge, 'ev-drift');
    const workA = env.service.createWork(
      { projectId: 'proj-1', appId: CURATION_APP, appVersion: '1.0.0', title: `kcurate:${caseId}` }, pilotPrincipal);
    const workB = env.service.createWork(
      { projectId: 'proj-1', appId: CURATION_APP, appVersion: '1.0.0', title: `kcurate:${caseId}` }, pilotPrincipal);
    assert.notEqual(workA.workId, workB.workId);
    // 绕过 adapter 直接在较新的 Work B 上种同 launchId 幂等键 Run；标题回查取 createdAt 最早的
    // Work A → createWorkRun(A) 撞键 → 复用分支发现 runWorkId(B) ≠ resolvedWorkId(A)。
    const req = requestOf(caseId, 1);
    const { resolveTrustedCaseBinding } = await import('../src/learning/trusted-case-binding.js');
    const binding = await resolveTrustedCaseBinding(req.case, trustedCasesOf(env.knowledge), req.launchId);
    const planted = env.service.createWorkRun(workB.workId, {
      kind: 'knowledge-curation',
      schemaVersion: 1,
      launchId: req.launchId,
      case: req.contextFile,
      clinicalRoleSelection: KNOWLEDGE_CURATION_ROLE_SELECTION,
    }, pilotPrincipal, { scenario: KNOWLEDGE_CURATION_SCENARIO_ID, idempotencyKey: req.launchId, trustedCaseBinding: binding });
    const handle = await createKnowledgeCurationDispatch(env.service, {
      appId: CURATION_APP, appVersion: '1.0.0', principal: pilotPrincipal,
      pollIntervalMs: 1, outcomeTimeoutMs: 5_000,
      delay: () => new Promise((resolve) => setImmediate(resolve)),
      trustedCases: trustedCasesOf(env.knowledge),
    })(req);
    assert.equal(handle.runId, planted.runId, '漂移时复用既有 Run 并留痕');
    assert.equal(env.service.listRuns(CURATION_APP, 0, 10, operator).items.length, 1);
  } finally {
    await teardown(env);
  }
});

test('互斥：knowledgeReview 与 knowledgeCuration 同时 enabled 被配置校验拒绝', async () => {
  const env = await setup();
  try {
    assert.throws(
      () => configureControlService(env.service, {
        knowledgeReview: { enabled: true },
        knowledgeCuration: { enabled: true },
      } as never),
      (error: unknown) => error instanceof PlatformError && error.code === 'PLATFORM_CONFIG_INVALID',
    );
  } finally {
    await teardown(env);
  }
});

test('预检可区分：无 runner / 默认关闭 / 缺 scopes / 缺派发环 —— curation 编排器均缺席，不领取个案', async () => {
  const baseRoot = await mkdtemp(join(tmpdir(), 'kn-curation-preflight-'));
  const make = async (patch: Record<string, unknown>, knowledgeCuration?: Record<string, unknown>) => {
    const service = new PlatformControlService(join(baseRoot, `control-${Math.random().toString(16).slice(2)}.sqlite`), null);
    const knowledge = new KnowledgeService(join(baseRoot, `knowledge-${Math.random().toString(16).slice(2)}.sqlite`));
    service.setKnowledgeAccess(new InProcessKnowledgeAccess(knowledge));
    service.registerApp(curationDraft(), operator);
    service.setDefaultRelease(CURATION_APP, '1.0.0', { expectedRevision: null }, operator);
    if (knowledgeCuration !== undefined) {
      configureControlService(service, { ...curationConfig(baseRoot), knowledgeCuration, ...patch } as never);
    }
    return { service, knowledge };
  };
  const close = async (pair: { service: PlatformControlService; knowledge: KnowledgeService }) => {
    pair.service.close();
    pair.knowledge.close();
  };
  try {
    const missingRunner = await make({}, {
      enabled: true,
      scopes: [{ pluginId: 'dm-dvp' }],
    });
    assert.equal(currentKnowledgeCurationJob(missingRunner.service), undefined, 'enabled without runner must refuse before claiming');
    await close(missingRunner);

    const defaultOff = await make({});
    assert.equal(currentKnowledgeCurationJob(defaultOff.service), undefined, 'default-off must stay silent and jobless');
    await close(defaultOff);

    const missingScopes = await make({}, (curationConfig(baseRoot, { scopes: [] }) as Record<string, unknown>).knowledgeCuration as Record<string, unknown>);
    assert.equal(currentKnowledgeCurationJob(missingScopes.service), undefined, 'enabled without scopes must refuse before claiming');
    await close(missingScopes);

    const missingDispatchLoop = await make({ worker: undefined, scheduler: undefined }, (curationConfig(baseRoot) as Record<string, unknown>).knowledgeCuration as Record<string, unknown>);
    assert.equal(currentKnowledgeCurationJob(missingDispatchLoop.service), undefined, 'enabled without a dispatch loop must refuse');
    await close(missingDispatchLoop);
  } finally {
    await rm(baseRoot, { recursive: true, force: true });
  }
});

test('M12（CR05）：受信记录缺端口/查无/错域/错 sourceEvent 拒绝且创建零写入（不建 Work/Run）', async () => {
  const env = await setup();
  try {
    const caseId = openCase(env.knowledge, 'ev-reject');
    const rejections: Array<[string, Record<string, unknown>]> = [
      ['TRUSTED_CASE_PORT_MISSING', { trustedCases: undefined }],
      ['TRUSTED_CASE_NOT_FOUND', { trustedCases: async () => undefined }],
      ['TRUSTED_CASE_SCOPE_MISMATCH', { trustedCases: async (ref: { caseId: string }) => ({ ...(await trustedCasesOf(env.knowledge)(ref)), orgId: 'org-b' }) }],
      ['TRUSTED_CASE_SCOPE_MISMATCH', { trustedCases: async (ref: { caseId: string }) => ({ ...(await trustedCasesOf(env.knowledge)(ref)), sourceEvent: { eventId: 'ev-x', kind: 'run.failed', runId: 'run-src-ev-x' } }) }],
    ];
    for (const [code, options] of rejections) {
      const adapter = adapterOf(env, env.knowledge, options);
      await assert.rejects(() => adapter(requestOf(caseId)), (error: unknown) =>
        error instanceof PlatformError && error.code === code, code);
    }
    assert.equal(env.service.listRuns(CURATION_APP, 0, 10, operator).items.length, 0, '拒绝时零 Run');
    assert.equal(env.service.getStorePort().workQuery({ appId: CURATION_APP }, null, 10).items.length, 0, '拒绝时零 Work');
    // 合法受信记录：建 Work/Run 一次，Run 顶层持久内部绑定摘要可核对；同 launchId 重放复用。
    const adapter = adapterOf(env, env.knowledge);
    const first = await adapter(requestOf(caseId));
    const record = env.service.getRun(first.runId as string, operator);
    assert.ok((record as unknown as { internalTrustedCaseBinding?: { bindingDigest?: string } }).internalTrustedCaseBinding?.bindingDigest?.length === 64,
      '真实 Run 顶层携带受信绑定摘要');
    const again = await adapter(requestOf(caseId));
    assert.equal(again.runId, first.runId);
    assert.equal(env.service.listRuns(CURATION_APP, 0, 10, operator).items.length, 1);
  } finally {
    await teardown(env);
  }
});
