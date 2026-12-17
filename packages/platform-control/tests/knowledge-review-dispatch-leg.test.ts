/** WP-C：复盘运行生产派发腿回归——per-run reviewTools patch 随单投递 + 装配护栏。
 *  用例1/2 镜像 run-binding-delivery 的 stub factory：复盘 Run（Run 记录体的封闭输入形状）的
 *  harnessPatches 含 knowledge-review patch（reviewTools=true），非复盘 Run 不含；patch 契约串
 *  与 review-job.reviewCaseArtifact 的产出逐字一致（白名单同源）。用例3：bootstrap 装配按登记
 *  的 knowledge-review 场景经 planFromScenario 产出规范计划（过 runtime parseOrchestrationPlan）。
 *  用例4：fail-closed——装配态缺席（disabled/场景未登记）时 KNOWLEDGE_REVIEW_RUNNER_UNCONFIGURED，
 *  在途派发意图按重试处置。全部合成夹具，不触部署与外发。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseOrchestrationPlan } from '@ec-clinical/platform-runtime';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import { InProcessKnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { PlatformControlService, type RunOutcome } from '../src/service.js';
import {
  configureControlService,
  currentKnowledgeReviewJob,
  currentKnowledgeReviewPlan,
  ensureKnowledgeReviewDispatchAdmission,
} from '../src/bootstrap.js';
import { DshProfileExecutor, type WorkerHarnessFactory } from '../src/worker.js';
import {
  isKnowledgeReviewRun,
  KNOWLEDGE_REVIEW_PATCH_FILE,
  KNOWLEDGE_REVIEW_PATCH_YAML,
  KNOWLEDGE_REVIEW_SCENARIO_ID,
} from '../src/scenarios/knowledge-review.js';
import { createBuiltinScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import { reviewCaseArtifact, type ReviewCaseRef } from '../src/learning/review-job.js';
import { PlatformError } from '../src/registry.js';
import type { RunRecord } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { draft, provider } from './helpers.js';

const operator: Principal = { actorId: 'session:kn-leg', kind: 'operator' };
const caseContext = { pluginId: 'dm-dvp', orgId: 'org-a', region: 'test', projectId: 'proj-1' };

/** 复盘派发腿的封闭输入形状（受管适配器冻结进 Run 记录体的同一形状）。 */
const reviewInput = (launchId = 'kreview:case-leg:1'): Record<string, unknown> => ({
  kind: 'knowledge-review',
  schemaVersion: 1,
  launchId,
  case: {
    schemaVersion: 1,
    caseId: launchId.split(':')[1],
    pluginId: 'dm-dvp',
    orgId: 'org-a',
    generatedAt: '2026-12-13T00:00:00.000Z',
  },
});

test('运行标记：封闭输入形状（kind + kreview: 前缀）才识别为复盘 Run，其余一律 false', () => {
  const run = { input: reviewInput() };
  assert.equal(isKnowledgeReviewRun(run), true);
  // 缺 launchId / 前缀不符 / kind 不符 / 非对象输入 → 一律不是复盘 Run。
  assert.equal(isKnowledgeReviewRun({ input: { kind: 'knowledge-review', case: {} } }), false);
  assert.equal(isKnowledgeReviewRun({ input: { kind: 'knowledge-review', launchId: 'worker-run-1-uuid' } }), false);
  assert.equal(isKnowledgeReviewRun({ input: { kind: 'something-else', launchId: 'kreview:c:1' } }), false);
  assert.equal(isKnowledgeReviewRun({ input: 'knowledge-review' }), false);
  assert.equal(isKnowledgeReviewRun({}), false);
  assert.equal(isKnowledgeReviewRun(null), false);
});

test('复盘 Run：harnessPatches 含 review patch（reviewTools=true，与 reviewCaseArtifact 逐字一致）；绑定 patch 同投', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kn-review-leg-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  {
    const app = service.registerApp(draft(), operator);
    const base = service.createRun('listing', '1.0.0', {}, operator);
    const dshHome = join(root, 'home');
    await mkdir(dshHome, { recursive: true });
    await mkdir(join(root, 'work'));
    const config = {
      profile: 'synthetic', dshHome, workspace: join(root, 'work'),
      runtimeBundleDigest: app.plan.runtimeBundleDigest, timeoutMs: 5000, killTimeoutMs: 2000, shutdownTimeoutMs: 25,
    };
    // 复盘 Run（无知识绑定）：只投 review patch。
    const captured: { patches?: string[] } = {};
    const factory: WorkerHarnessFactory = { async create(_config, _runId, _model, hooks) {
      captured.patches = hooks?.patches === undefined ? undefined : [...hooks.patches];
      return {
        async run() { return { sessionId: 's', finalResponse: 'ok', finishReason: 'completed', events: [], notifications: [] }; },
        async close() {},
      };
    } };
    const executor = new DshProfileExecutor(config, factory);
    const reviewRun = { ...base, input: reviewInput() } as unknown as RunRecord;
    const launch = await executor.dispatch({ run: reviewRun, plan: app.plan, launchId: 'kreview-launch', fencingToken: 1 });
    const outcome = await launch.outcome as RunOutcome;
    assert.equal(outcome.exitProven, true);
    const plainPatches = captured.patches ?? [];
    assert.equal(plainPatches.length, 1, '无绑定知识时只投 review patch');
    assert.ok(plainPatches[0].endsWith(KNOWLEDGE_REVIEW_PATCH_FILE), `patch 文件名按同款命名：${plainPatches[0]}`);
    const patchText = await readFile(plainPatches[0], 'utf8');
    assert.equal(patchText, KNOWLEDGE_REVIEW_PATCH_YAML, '契约串逐字一致');
    assert.ok(patchText.includes('reviewTools: true'), 'patch 带 reviewTools=true');
    // 与不可触碰的 review-job 生产端逐字对齐（白名单同源）。
    const ref: ReviewCaseRef = { caseId: 'case-leg', pluginId: 'dm-dvp', orgId: 'org-a' };
    assert.equal(KNOWLEDGE_REVIEW_PATCH_YAML, reviewCaseArtifact(ref, '2026-12-13T00:00:00.000Z').patchYaml);

    // 复盘 Run + 知识绑定：两份 patch 同投（绑定在前，复盘在后）。
    const boundReviewRun = {
      ...base,
      input: reviewInput('kreview:case-leg-2:1'),
      knowledge: {
        snapshotDigest: 'c'.repeat(64), total: 1, pluginId: 'dm-dvp', projectId: 'proj-1',
        boundAt: '2026-12-13T00:00:00.000Z',
        records: [{ knowledgeId: 'k.one', revision: 1, contentDigest: 'a'.repeat(64) }],
      },
    } as unknown as RunRecord;
    const boundLaunch = await executor.dispatch({ run: boundReviewRun, plan: app.plan, launchId: 'kreview-launch-2', fencingToken: 1 });
    await boundLaunch.outcome as RunOutcome;
    const boundPatches = captured.patches ?? [];
    // 绑定 patch 与 review patch 同指 ec-platform-knowledge bundle：派发前经合并器按 id 深合并成
    // 单文件同投（worker.ts 合并护栏，防同 id 整块替换冲掉配置）。交付语义不变：两键必须同时在。
    assert.equal(boundPatches.length, 1, '同 id 的绑定与复盘 patch 合成单文件同投');
    const boundPatchText = await readFile(boundPatches[0], 'utf8');
    assert.ok(boundPatchText.includes('runBindingFile'), '知识绑定文件路径随单投递');
    assert.ok(boundPatchText.includes('reviewTools: true'), '复盘工具开关随单投递');
  }
});

test('非复盘 Run：harnessPatches 不含 review patch（绑定照旧、无复盘文件落盘）', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kn-review-leg-plain-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  {
    const app = service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    const dshHome = join(root, 'home');
    await mkdir(dshHome, { recursive: true });
    await mkdir(join(root, 'work'));
    const config = {
      profile: 'synthetic', dshHome, workspace: join(root, 'work'),
      runtimeBundleDigest: app.plan.runtimeBundleDigest, timeoutMs: 5000, killTimeoutMs: 2000, shutdownTimeoutMs: 25,
    };
    const captured: { patches?: string[] } = {};
    const factory: WorkerHarnessFactory = { async create(_config, _runId, _model, hooks) {
      captured.patches = hooks?.patches === undefined ? undefined : [...hooks.patches];
      return {
        async run() { return { sessionId: 's', finalResponse: 'ok', finishReason: 'completed', events: [], notifications: [] }; },
        async close() {},
      };
    } };
    const executor = new DshProfileExecutor(config, factory);
    const launch = await executor.dispatch({ run, plan: app.plan, launchId: 'plain-launch', fencingToken: 1 });
    await launch.outcome as RunOutcome;
    const plain = captured.patches ?? [];
    assert.equal(plain.length, 0, '普通 Run 不投任何 per-run patch');
    // 同 kind 但缺受管 launchId 前缀（操作员手工建 Run 的输入）→ 不投递。
    const kindOnlyRun = { ...run, input: { kind: 'knowledge-review', case: {} } } as unknown as RunRecord;
    const kindOnlyLaunch = await executor.dispatch({ run: kindOnlyRun, plan: app.plan, launchId: 'kind-only-launch', fencingToken: 1 });
    await kindOnlyLaunch.outcome as RunOutcome;
    const kindOnly = captured.patches ?? [];
    assert.equal(kindOnly.length, 0, '缺 kreview: 前缀的输入绝不放行 review patch');
  }
});

/** 复盘专用应用合同夹具：plan capabilities 声明 ec-platform-knowledge 能力（镜像
 *  knowledge-review-dispatch.test.ts 的既有口径）。 */
const reviewDraft = () => {
  const base = draft('kn-review');
  return {
    ...base,
    requiredCapabilities: [{ capabilityId: 'ec-platform-knowledge', version: '1.0.0' }],
    providers: [{ ...provider('ec-platform-knowledge', '1.0.0'), pluginId: 'ec-platform-knowledge' }],
  };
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

interface Env { root: string; service: PlatformControlService; knowledge: KnowledgeService }

const setup = async (configFactory?: (root: string) => unknown): Promise<Env> => {
  const root = await mkdtemp(join(tmpdir(), 'kn-review-leg-asm-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  const knowledge = new KnowledgeService(join(root, 'knowledge.sqlite'));
  service.setKnowledgeAccess(new InProcessKnowledgeAccess(knowledge));
  service.registerApp(reviewDraft(), operator);
  service.setDefaultRelease('kn-review', '1.0.0', { expectedRevision: null }, operator);
  if (configFactory !== undefined) configureControlService(service, configFactory(root) as never);
  return { root, service, knowledge };
};

const teardown = async (env: Env): Promise<void> => {
  env.service.close();
  env.knowledge.close();
  await rm(env.root, { recursive: true, force: true });
};

test('装配计划：登记的 knowledge-review 场景经 planFromScenario 产出，过 runtime parseOrchestrationPlan', async (t) => {
  const env = await setup((root) => reviewConfig(root));
  try {
    // 场景已登记（内置默认注册表口径，bootstrap 预检同源）。
    assert.ok(createBuiltinScenarioRegistry().has(KNOWLEDGE_REVIEW_SCENARIO_ID), 'knowledge-review 场景必须已登记');
    const plan = currentKnowledgeReviewPlan(env.service);
    assert.ok(plan, '预检通过时装配必须产出复盘计划');
    assert.equal(plan.scenarioId, KNOWLEDGE_REVIEW_SCENARIO_ID);
    assert.equal(plan.planId, 'plan-knowledge-review');
    // 产出的计划必须能过 runtime 的封闭合同（plan-from-scenario 的产出约束）。
    const parsed = parseOrchestrationPlan(plan);
    assert.equal(parsed.planId, plan.planId);
    assert.ok(parsed.steps.length >= 1);
    assert.ok(currentKnowledgeReviewJob(env.service), '编排器与装配计划同生命周期');
    // 未装配（默认关闭）时计划缺席。
    configureControlService(env.service, reviewConfig(env.root, { enabled: false }) as never);
    assert.equal(currentKnowledgeReviewPlan(env.service), undefined, '重新 configure 关闭后装配态重置');
  } finally {
    await teardown(env);
  }
});

test('fail-closed：装配态缺席（disabled/场景未登记）→ KNOWLEDGE_REVIEW_RUNNER_UNCONFIGURED；在途派发按重试处置', async (t) => {
  const env = await setup((root) => reviewConfig(root));
  try {
    const caseId = env.knowledge.learningCaseOpen(caseContext, {
      sourceEvent: { eventId: 'ev-guard', contributor: 'tester', projectionVersion: '1', kind: 'run.failed', runId: 'run-src-guard' },
      hypothesisKey: 'PENDING_ANALYSIS',
    }).case.caseId;
    const job = currentKnowledgeReviewJob(env.service);
    assert.ok(job);
    ensureKnowledgeReviewDispatchAdmission(env.service); // 装配完整：不抛。
    // 重新 configure 关闭 → 装配态重置 → 护栏按显式错误码拒绝（disabled 臂）。
    configureControlService(env.service, reviewConfig(env.root, { enabled: false }) as never);
    assert.throws(() => ensureKnowledgeReviewDispatchAdmission(env.service), (error: unknown) =>
      error instanceof PlatformError && error.code === 'KNOWLEDGE_REVIEW_RUNNER_UNCONFIGURED');
    // 旧编排器在途的派发意图经护栏拒绝 → 按重试处置（不双派、不静默）。
    const polled = await job.poll();
    assert.equal(polled.scanned, 1, '个案被拉取');
    assert.equal(polled.dispatched, 0, '派发被护栏拒绝，不宣称已派发');
    assert.equal(job.stats().retry_scheduled, 1, '派发被护栏拒绝后按重试处置');
    assert.ok(env.service.listRuns('kn-review', 0, 10, operator).items.length === 0, '护栏拒绝时绝不建 Run');
  } finally {
    await teardown(env);
  }
});
