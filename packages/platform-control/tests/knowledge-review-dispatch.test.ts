/** WP-C：学习个案自动复盘受管派发回归。真实 PlatformControlService + configureControlService
 *  + 真实知识服务（合成个案）：验收未配置不领取、默认关闭、预检区分、受管派发（createRun+
 *  平台 outbox 派发，不双派）、幂等复用按结构化查询核实、失败/无结论不宣称完成、专用复盘
 *  应用合同（plan 必须声明 ec-platform-knowledge 能力）。递归/预算/重试护栏见
 *  knowledge-review-job.test.ts（编排器合同）。全部合成夹具，不触部署与外发。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { configureControlService, currentKnowledgeReviewJob } from '../src/bootstrap.js';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import { InProcessKnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import type { KnowledgePrincipal } from '@ec-clinical/platform-knowledge/identity-scope';
import type { KnowledgeContext } from '@ec-clinical/platform-knowledge/schema';
import { createKnowledgeReviewDispatch, ensureReviewRunnerAdmission } from '../src/learning/review-dispatch.js';
import { reviewCaseArtifact, type ReviewCaseRef, type ReviewDispatchRequest } from '../src/learning/review-job.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft, provider } from './helpers.js';

const operator: Principal = { actorId: 'session:kn-review', kind: 'operator' };
const serviceActor: Principal = { actorId: 'service:test-dispatch', kind: 'service' };
const pilotPrincipal: Principal = { actorId: 'service:knowledge-review', kind: 'operator', role: 'pilot' };
const knPrincipal: KnowledgePrincipal = { actorId: 'service:platform-control', kind: 'service' };
const caseContext: KnowledgeContext = { pluginId: 'dm-dvp', orgId: 'org-a', region: 'test', projectId: 'proj-1' };

/** 复盘专用应用合同夹具：plan capabilities 声明 ec-platform-knowledge 能力。 */
const reviewDraft = (id = 'kn-review') => {
  const base = draft(id);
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
const openCase = async (knowledge: KnowledgeService, eventId: string): Promise<string> => {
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

const reviewConfig = (root: string, patch: Record<string, unknown> = {}): Record<string, unknown> => ({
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

const setup = async (configFactory?: (root: string) => unknown): Promise<Env> => {
  const root = await mkdtemp(join(tmpdir(), 'kn-review-dispatch-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  const executor = new InstantExecutor();
  service.registerExecutor('b'.repeat(64), executor);
  const knowledge = new KnowledgeService(join(root, 'knowledge.sqlite'));
  service.setKnowledgeAccess(new InProcessKnowledgeAccess(knowledge));
  const record = service.registerApp(reviewDraft(), operator);
  assert.equal(record.state, 'ACTIVE');
  service.setDefaultRelease('kn-review', '1.0.0', { expectedRevision: null }, operator);
  if (configFactory !== undefined) configureControlService(service, configFactory(root) as never);
  return { root, service, knowledge, executor };
};

const teardown = async (env: Env): Promise<void> => {
  env.service.close();
  env.knowledge.close();
  await rm(env.root, { recursive: true, force: true });
};

const adapterOf = (env: Env, knowledge: KnowledgeService, options: Record<string, unknown> = {}) =>
  createKnowledgeReviewDispatch(env.service, {
    appId: 'kn-review',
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

const requestOf = (caseId: string, attempt = 1): ReviewDispatchRequest => {
  const entry = openedCases.get(caseId);
  const actualCaseId = entry?.caseId ?? caseId;
  const ref: ReviewCaseRef = {
    caseId: actualCaseId,
    pluginId: 'dm-dvp',
    orgId: 'org-a',
    region: 'test',
    projectId: 'proj-1',
    sourceEvent: entry?.sourceEvent ?? { eventId: `ev-${actualCaseId}`, kind: 'run.failed', runId: `run-src-ev-${actualCaseId}` },
  };
  const { file, patchYaml } = reviewCaseArtifact(ref, '2026-12-13T00:00:00.000Z');
  return { launchId: `kreview:${actualCaseId}:${attempt}`, case: ref, patchYaml, contextPath: '', contextFile: file };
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

test('受管派发：createRun 建受管 Run、平台 outbox 派发收口、个案已处置才承认完成；同 launchId 幂等复用', async () => {
  const env = await setup();
  try {
    const caseId = await openCase(env.knowledge, 'ev-ok');
    const adapter = adapterOf(env, env.knowledge);
    const handle = await adapter(requestOf(caseId));
    assert.ok(handle.runId, 'adapter must return the managed runId');
    const run = env.service.getRun(handle.runId as string, operator);
    assert.equal(run.appId, 'kn-review');
    assert.equal(run.snapshot.state, 'QUEUED', 'dispatch belongs to the platform, run stays queued until the scheduler claims it');
    const input = run.input as { kind?: string; schemaVersion?: number; launchId?: string; case?: unknown };
    assert.equal(input.kind, 'knowledge-review');
    assert.equal(input.schemaVersion, 1);
    assert.equal(input.launchId, `kreview:${caseId}:1`);
    assert.deepEqual(input.case, requestOf(caseId).contextFile, 'run input carries only the closed versioned contextFile');
    await settleRun(env, handle.runId as string);
    env.knowledge.learningCaseDispose(caseContext, caseId, 'NO_REUSABLE');
    assert.deepEqual(await handle.outcome, { ok: true });
    // 幂等：同 launchId 再派发 → 结构化查询核实原输入后复用同一 Run，不建第二个 Run。
    const again = await adapter(requestOf(caseId));
    assert.equal(again.runId, handle.runId);
    assert.deepEqual(await again.outcome, { ok: true });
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

test('专用复盘应用合同：未登记版本按既有错误码拒绝；通用应用（无知识能力）显式拒绝', async () => {
  const env = await setup();
  try {
    const missing = createKnowledgeReviewDispatch(env.service, {
      appId: 'no-such-app', appVersion: '1.0.0', principal: pilotPrincipal,
    });
    await assert.rejects(() => missing(requestOf('ev-missing')), (error: unknown) =>
      error instanceof PlatformError && error.code === 'APP_NOT_FOUND');

    env.service.registerApp(draft('plain-listing'), operator);
    env.service.setDefaultRelease('plain-listing', '1.0.0', { expectedRevision: null }, operator);
    assert.throws(() => ensureReviewRunnerAdmission(env.service, {
      appId: 'plain-listing', appVersion: '1.0.0', principal: pilotPrincipal,
    }), (error: unknown) => error instanceof PlatformError && error.code === 'KNOWLEDGE_REVIEW_RUNNER_INVALID');
    const plain = createKnowledgeReviewDispatch(env.service, {
      appId: 'plain-listing', appVersion: '1.0.0', principal: pilotPrincipal,
    });
    await assert.rejects(() => plain(requestOf('ev-plain')), (error: unknown) =>
      error instanceof PlatformError && error.code === 'KNOWLEDGE_REVIEW_RUNNER_INVALID');
  } finally {
    await teardown(env);
  }
});

test('bootstrap 装配：预检通过构造编排器，poll 经受管派发建 Run；重复 configure 按实例重置', async () => {
  const env = await setup((root) => reviewConfig(root));
  try {
    const job = currentKnowledgeReviewJob(env.service);
    assert.ok(job, 'preflight-passed configuration must assemble the review job');
    const caseId = await openCase(env.knowledge, 'ev-wired');
    const polled = await job.poll();
    assert.ok(polled.dispatched >= 1, 'poll must dispatch the pending case via the managed adapter');
    const runs = env.service.listRuns('kn-review', 0, 10, operator);
    const reviewRuns = runs.items.filter((run) => run.appId === 'kn-review');
    assert.equal(reviewRuns.length, 1);
    const run = env.service.getRun(reviewRuns[0].runId, operator);
    assert.equal((run.input as { kind?: string }).kind, 'knowledge-review');

    // 重复 configure（关闭）：只重置本实例装配态，sink/调度拍按实例取用不再领取。
    configureControlService(env.service, reviewConfig(env.root, { enabled: false }) as never);
    assert.equal(currentKnowledgeReviewJob(env.service), undefined, 'reconfigure must reset this instance only');
  } finally {
    await teardown(env);
  }
});

test('预检可区分：无 runner / 默认关闭 / 缺 scopes / 缺派发环 —— 编排器均缺席，不领取个案', async () => {
  const baseRoot = await mkdtemp(join(tmpdir(), 'kn-review-preflight-'));
  const make = async (patch: Record<string, unknown>, knowledgeReview?: Record<string, unknown>) => {
    const service = new PlatformControlService(join(baseRoot, `control-${Math.random().toString(16).slice(2)}.sqlite`), null);
    const knowledge = new KnowledgeService(join(baseRoot, `knowledge-${Math.random().toString(16).slice(2)}.sqlite`));
    service.setKnowledgeAccess(new InProcessKnowledgeAccess(knowledge));
    service.registerApp(reviewDraft(), operator);
    service.setDefaultRelease('kn-review', '1.0.0', { expectedRevision: null }, operator);
    if (knowledgeReview !== undefined) {
      const config = { ...reviewConfig(baseRoot), knowledgeReview, ...patch };
      configureControlService(service, config as never);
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
    assert.equal(currentKnowledgeReviewJob(missingRunner.service), undefined, 'enabled without runner must refuse before claiming');
    await close(missingRunner);

    const defaultOff = await make({});
    assert.equal(currentKnowledgeReviewJob(defaultOff.service), undefined, 'default-off must stay silent and jobless');
    await close(defaultOff);

    const missingScopes = await make({}, reviewConfig(baseRoot, { scopes: [] }).knowledgeReview as Record<string, unknown>);
    assert.equal(currentKnowledgeReviewJob(missingScopes.service), undefined, 'enabled without scopes must refuse before claiming');
    await close(missingScopes);

    const missingDispatchLoop = await make({ worker: undefined, scheduler: undefined }, reviewConfig(baseRoot).knowledgeReview as Record<string, unknown>);
    assert.equal(currentKnowledgeReviewJob(missingDispatchLoop.service), undefined, 'enabled without a dispatch loop must refuse');
    await close(missingDispatchLoop);
  } finally {
    await rm(baseRoot, { recursive: true, force: true });
  }
});

test('M12（CR05）：受信记录缺端口/查无/错域/错 sourceEvent 拒绝且创建零写入（不建 Work/Run）', async () => {
  const env = await setup();
  try {
    const caseId = await openCase(env.knowledge, 'ev-reject');
    const rejections: Array<[string, Parameters<typeof adapterOf>[2]]> = [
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
    assert.equal(env.service.listRuns('kn-review', 0, 10, operator).items.length, 0, '拒绝时零 Run');
    assert.equal(env.service.getStorePort().workQuery({ appId: 'kn-review' }, null, 10).items.length, 0, '拒绝时零 Work');
    // 合法受信记录：建 Work/Run 一次，Run 顶层持久内部绑定摘要可核对；同 launchId 重放复用。
    const adapter = adapterOf(env, env.knowledge);
    const first = await adapter(requestOf(caseId));
    const record = env.service.getRun(first.runId as string, operator);
    assert.ok((record as unknown as { internalTrustedCaseBinding?: { bindingDigest?: string } }).internalTrustedCaseBinding?.bindingDigest?.length === 64,
      '真实 Run 顶层携带受信绑定摘要');
    const again = await adapter(requestOf(caseId));
    assert.equal(again.runId, first.runId);
    assert.equal(env.service.listRuns('kn-review', 0, 10, operator).items.length, 1);
  } finally {
    await teardown(env);
  }
});
