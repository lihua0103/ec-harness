/** (i) Run 知识绑定链路验收（机械可判）：
 *  1) per-run patch 的 target id 与 worker profile 中真实存在的 bundle 一致（ec-platform-knowledge），
 *     不再写死 ec-platform-control；显式配置成 profile 里不存在的 id → KNOWLEDGE_BINDING_TARGET_MISMATCH；
 *  2) 对话路径（worker-home 本地控制存储 miss）经同一权威解析器回退控制面文件命中，而非失败关闭；
 *  3) 占位 runId 在任何库都查不到 → 显式拒绝（KNOWLEDGE_RUN_BINDING_UNAVAILABLE）；
 *  4) 真实 run + 空库 → 正常返回空结果（EMPTY_PINNED 快照，records 为空）。
 *  全部合成夹具；不读取真实库/密钥/临床正文。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import Tools from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { PlatformControlService, type RunOutcome } from '../src/service.js';
import { DshProfileExecutor, type WorkerHarnessFactory } from '../src/worker.js';
import { knowledgeBindingArtifact, resolveRunBindingFile, KNOWLEDGE_BUNDLE_ID } from '../src/knowledge-binding.js';
import { validateConfig } from '../src/config.js';
import { PlatformError } from '../src/registry.js';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import type { RunRecord } from '../src/store.js';
import type { RunBindingResolution } from '@ec-clinical/platform-knowledge/binding';
import * as ControlBundle from '../src/cordis.ts';
import { draft } from './helpers.js';

const operator = { actorId: 'session:bind-accept', kind: 'operator' as const };

const syntheticKnowledge = (over: Record<string, unknown> = {}) => ({
  snapshotDigest: 'c'.repeat(64),
  total: 2,
  pluginId: 'dm-dvp',
  projectId: 'a5d2c33e-f7b8-4323-a7d9-a2a578f16113',
  boundAt: '2026-12-03T00:00:00.000Z',
  records: [
    { knowledgeId: 'k.one', revision: 1, contentDigest: 'a'.repeat(64) },
    { knowledgeId: 'k.two', revision: 3, contentDigest: 'b'.repeat(64) },
  ],
  ...over,
});

const knowledgeDraft = (): ReturnType<typeof draft> => {
  const base = draft('kn-app');
  return {
    ...base,
    requiredCapabilities: [{ capabilityId: 'kn', version: '1.0.0' }],
    providers: [{
      capabilityId: 'kn', version: '1.0.0', pluginId: 'plugin-kn', pluginVersion: '1.0.0',
      artifactDigest: 'd'.repeat(64), protocolVersion: '1', inputSchemaVersion: 'in-1',
      outputSchemaVersion: 'out-1', dependencies: [],
    }],
    descriptor: { ...base.descriptor, knowledgePluginId: 'kn-p' },
  };
};

test('验收1：per-run patch target = profile 中真实存在的知识 bundle（ec-platform-knowledge）', () => {
  const run = { runId: 'run-1', knowledge: syntheticKnowledge() } as unknown as Pick<RunRecord, 'runId' | 'knowledge'>;
  const artifact = knowledgeBindingArtifact(run, 'D:\\job\\knowledge-binding.json');
  assert.ok(artifact);
  assert.equal(KNOWLEDGE_BUNDLE_ID, 'ec-platform-knowledge');
  assert.ok(artifact.patchYaml.startsWith(`- id: ${KNOWLEDGE_BUNDLE_ID}\n`), 'patch 指向知识 bundle');
  assert.ok(!artifact.patchYaml.includes('ec-platform-control'), '不再写死指向 worker profile 不存在的 control bundle');
  // 显式配置成 profile 里不存在的 target → 可诊断错误，绝不产出空目标 patch。
  assert.throws(
    () => knowledgeBindingArtifact(run, 'x.json', 'ec-platform-control'),
    (error: unknown) => error instanceof PlatformError && error.code === 'KNOWLEDGE_BINDING_TARGET_MISMATCH',
  );
});

test('验收1b：validateConfig 接受 runBindingFile 并原样透传；已删除的 runBindingTargetId 按未知键拒绝', () => {
  const config = validateConfig({ runBindingFile: 'D:\\job\\kb.json' });
  assert.equal(config.runBindingFile, 'D:\\job\\kb.json');
  // REG-06：runBindingTargetId 是死配置（全仓无读取方），已删除；再出现必须显式拒绝，不能「配了没用」。
  assert.throws(
    () => validateConfig({ runBindingFile: 'D:\\job\\kb.json', runBindingTargetId: KNOWLEDGE_BUNDLE_ID }),
    (error: unknown) => error instanceof PlatformError && error.code === 'PLATFORM_CONFIG_INVALID',
  );
});

test('验收2：worker 本地控制存储 miss → 解析器回退控制面投递文件命中（非失败关闭）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bind-accept-fallback-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root; // worker-home：本地控制库为空，getRun 必 miss
  try {
    await mkdir(join(root, 'platform'), { recursive: true });
    // 控制面（dispatch）投递的绑定文件：只含标识与摘要。
    const bindingPath = join(root, 'delivered-binding.json');
    await writeFile(bindingPath, JSON.stringify({
      runId: 'run-worker-1',
      context: { pluginId: 'dm-dvp', projectId: 'P-1' },
      snapshotDigest: 'c'.repeat(64),
      records: [{ knowledgeId: 'k.one', revision: 1, contentDigest: 'a'.repeat(64) }],
    }));
    const ctx = new Context();
    // alpha.4 SystemPrompt 需要 sessionProjections 服务链，测试装配解析不到；本用例不依赖 prompt 内容。
    ctx.provide('systemPrompt', { tools: () => () => {} } satisfies Pick<Context['systemPrompt'], 'tools'>);
    await ctx.plugin(Tools);
    // alpha.4 工具查找经挂载的根注册表解析，与宿主一致装上原生注册表。
    ctx.tools.setRoot(new NativeToolRegistry());
    // 进程内知识服务替身：捕获控制面装配的解析器。
    let resolver: ((runId: string) => RunBindingResolution | undefined) | undefined;
    const knowledgeStub = {
      setRunSnapshotResolver(fn: (runId: string) => RunBindingResolution | undefined): void { resolver = fn; },
      setCrossRegionAdmission(): void {},
      close(): void {},
    };
    ctx.provide('clinicalKnowledge', knowledgeStub);
    const fiber = ctx.plugin(ControlBundle, { runBindingFile: bindingPath });
    await fiber;
    assert.ok(resolver, '控制面必须装配快照解析器');
    // 本地控制库 miss（worker-home），解析器回退投递文件命中。
    const resolved = resolver!('run-worker-1');
    assert.ok(resolved && 'snapshot' in resolved, '本地 miss 必须回退控制面文件，而非 undefined');
    assert.equal(resolved!.context.pluginId, 'dm-dvp');
    assert.equal(resolved!.snapshot.records.length, 1);
    await fiber.dispose();
    await ctx.fiber.dispose();
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('验收3：占位 runId（任何库都查不到、无投递文件）→ 显式拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bind-accept-placeholder-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  try {
    await mkdir(join(root, 'platform'), { recursive: true });
    const ctx = new Context();
    // alpha.4 SystemPrompt 需要 sessionProjections 服务链，测试装配解析不到；本用例不依赖 prompt 内容。
    ctx.provide('systemPrompt', { tools: () => () => {} } satisfies Pick<Context['systemPrompt'], 'tools'>);
    await ctx.plugin(Tools);
    // alpha.4 工具查找经挂载的根注册表解析，与宿主一致装上原生注册表。
    ctx.tools.setRoot(new NativeToolRegistry());
    let resolver: ((runId: string) => RunBindingResolution | undefined) | undefined;
    ctx.provide('clinicalKnowledge', {
      setRunSnapshotResolver(fn: (runId: string) => RunBindingResolution | undefined): void { resolver = fn; },
      setCrossRegionAdmission(): void {},
      close(): void {},
    });
    const fiber = ctx.plugin(ControlBundle, {}); // 无 runBindingFile
    await fiber;
    assert.ok(resolver);
    // 占位 id（如 shc-2020-fc-r1）：本地 miss + 无文件 → undefined（服务层据此报 UNAVAILABLE）。
    assert.equal(resolver!('shc-2020-fc-r1'), undefined, '占位 id 必须显式不可用，绝不静默造快照');
    await fiber.dispose();
    await ctx.fiber.dispose();
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('验收4：真实 run + 空库 → 解析器返回空快照（EMPTY_PINNED，records 为空）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bind-accept-empty-'));
  const previousHome = process.env.DSH_HOME;
  const previousDevDouble = process.env.DSH_DEVELOPMENT_DOUBLE;
  process.env.DSH_HOME = root;
  // ADR-R18：本地只读快照替身必须显式声明（DSH_DEVELOPMENT_DOUBLE=1），否则策略为 service、
  // 绑定按 COMMAND 意图异步入队，创建即返回的 Run 还没有 knowledge。本用例钉 development-double 口。
  process.env.DSH_DEVELOPMENT_DOUBLE = '1';
  try {
    await mkdir(join(root, 'platform'), { recursive: true });
    // 知识声明应用 + 空知识库（development-double 文件口）：Run 绑定 EMPTY_PINNED，records 为空。
    const knowledge = new KnowledgeService(join(root, 'knowledge.sqlite'));
    const ctx = new Context();
    // alpha.4 SystemPrompt 需要 sessionProjections 服务链，测试装配解析不到；本用例不依赖 prompt 内容。
    ctx.provide('systemPrompt', { tools: () => () => {} } satisfies Pick<Context['systemPrompt'], 'tools'>);
    await ctx.plugin(Tools);
    // alpha.4 工具查找经挂载的根注册表解析，与宿主一致装上原生注册表。
    ctx.tools.setRoot(new NativeToolRegistry());
    let resolver: ((runId: string) => RunBindingResolution | undefined) | undefined;
    ctx.provide('clinicalKnowledge', knowledge);
    // 控制面 bundle 自建 service 指向 DSH_HOME/platform/control.sqlite；显式配置空库文件口。
    const fiber = ctx.plugin(ControlBundle, { knowledgeStorePath: join(root, 'knowledge.sqlite') });
    await fiber;
    const control = ctx.platformControl;
    control.registerApp(knowledgeDraft(), operator);
    control.setDefaultRelease('kn-app', '1.0.0', { expectedRevision: null }, operator);
    const work = control.createWork({ projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 'empty' }, operator);
    const run = control.createWorkRun(work.workId, {}, operator);
    // 取控制面装配到真实 KnowledgeService 上的解析器。
    resolver = (knowledge as unknown as { runBindingResolver?: (runId: string) => RunBindingResolution | undefined }).runBindingResolver;
    assert.ok(resolver, '控制面必须装配快照解析器');
    const resolved = resolver!(run.runId);
    assert.ok(resolved && 'snapshot' in resolved, '真实 run 必须解析出快照');
    assert.equal(resolved!.snapshot.records.length, 0, '空库 → 空快照（不编造 records）');
    await fiber.dispose();
    await ctx.fiber.dispose();
    knowledge.close();
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    if (previousDevDouble === undefined) delete process.env.DSH_DEVELOPMENT_DOUBLE;
    else process.env.DSH_DEVELOPMENT_DOUBLE = previousDevDouble;
    void rm(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }).catch(() => undefined);
  }
});

test('验收2b：dispatch 投递集成——patch target 为知识 bundle，文件可被解析器还原', async (t) => {  const root = await mkdtemp(join(tmpdir(), 'bind-accept-dispatch-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const app = service.registerApp(draft(), operator);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  const runWithBinding = { ...run, knowledge: syntheticKnowledge({ declaration: undefined }) } as unknown as RunRecord;
  const dshHome = join(root, 'home');
  await mkdir(dshHome, { recursive: true });
  await mkdir(join(root, 'work'));
  const config = {
    profile: 'synthetic', dshHome, workspace: join(root, 'work'),
    runtimeBundleDigest: app.plan.runtimeBundleDigest, timeoutMs: 5000, killTimeoutMs: 2000, shutdownTimeoutMs: 25,
  };
  let capturedPatches: string[] | undefined;
  const factory: WorkerHarnessFactory = { async create(_config, _runId, _model, hooks) {
    capturedPatches = hooks?.patches;
    return {
      async run() { return { sessionId: 's', finalResponse: 'ok', finishReason: 'completed', events: [], notifications: [] }; },
      async close() {},
    };
  } };
  const executor = new DshProfileExecutor(config, factory);
  const launch = await executor.dispatch({ run: runWithBinding, plan: app.plan, launchId: 'accept-launch', fencingToken: 1 });
  const outcome = await launch.outcome as RunOutcome;
  assert.equal(outcome.exitProven, true);
  assert.ok(capturedPatches && capturedPatches.length === 1, 'harness 收到 per-run 绑定 patch');
  const patchText = await readFile(capturedPatches![0], 'utf8');
  assert.ok(patchText.startsWith(`- id: ${KNOWLEDGE_BUNDLE_ID}\n`), 'patch target = 知识 bundle');
  const bindingPath = /runBindingFile: ("(.+)")/.exec(patchText)?.[2];
  assert.ok(bindingPath, 'patch 带 runBindingFile 路径');
  const resolved = resolveRunBindingFile(bindingPath);
  assert.ok(resolved && 'snapshot' in resolved, '投递文件必须能被解析器还原');
  assert.equal(resolved!.snapshot.records.length, 2);
});

test('REG-05：开发旧快照按 runId 隔离，撤回或过期下一次读取立即拒绝', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'bind-cache-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  try {
    await mkdir(join(root, 'platform'), { recursive: true });
    const bindingPath = join(root, 'delivered-binding.json');
    const valid = () => JSON.stringify({
      runId: 'run-A',
      context: { pluginId: 'dm-dvp', projectId: 'P-1' },
      snapshotDigest: 'c'.repeat(64),
      records: [{ knowledgeId: 'k.one', revision: 1, contentDigest: 'a'.repeat(64) }],
    });
    await writeFile(bindingPath, valid());
    const ctx = new Context();
    // alpha.4 SystemPrompt 需要 sessionProjections 服务链，测试装配解析不到；本用例不依赖 prompt 内容。
    ctx.provide('systemPrompt', { tools: () => () => {} } satisfies Pick<Context['systemPrompt'], 'tools'>);
    await ctx.plugin(Tools);
    // alpha.4 工具查找经挂载的根注册表解析，与宿主一致装上原生注册表。
    ctx.tools.setRoot(new NativeToolRegistry());
    let resolver: ((runId: string) => RunBindingResolution | undefined) | undefined;
    ctx.provide('clinicalKnowledge', {
      setRunSnapshotResolver(fn: (runId: string) => RunBindingResolution | undefined): void { resolver = fn; },
      setCrossRegionAdmission(): void {},
      close(): void {},
    });
    const fiber = ctx.plugin(ControlBundle, { runBindingFile: bindingPath });
    await fiber;
    assert.ok(resolver);
    assert.ok(resolver!('run-A'), 'A 首次解析命中');
    // 文件改为过期后下一次调用即拒绝。
    await writeFile(bindingPath, JSON.stringify({
      runId: 'run-A',
      context: { pluginId: 'dm-dvp', projectId: 'P-1' },
      snapshotDigest: 'c'.repeat(64),
      records: [],
      expiresAt: '2000-01-01T00:00:00.000Z',
    }));
    assert.equal(resolver!('run-A'), undefined, '过期绑定必须立即拒绝');
    // 请求 B 不得使用 A 的文件。
    assert.equal(resolver!('run-B'), undefined, '不得绕过 runId 校验');
    // 推进时钟，仍然不得使用过期文件。
    const realNow = Date.now;
    const clock = Date as unknown as { now: () => number };
    clock.now = () => realNow() + 31_000;
    try {
      assert.equal(resolver!('run-A'), undefined, '延迟调用仍须拒绝过期绑定');
    } finally {
      clock.now = realNow;
    }
    await fiber.dispose();
    await ctx.fiber.dispose();
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});