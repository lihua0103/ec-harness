/** 运行命令接线用例：绑定命令的死信扫尾、队形泵对绑定未决步骤的推迟、命令幂等入队、调度拍
 *  顺序（pumpFormations → processRunCommands → failClosedDeadBinds → dispatchOutbox），以及
 *  bind-attempt 的错误映射与绑定命令端口的策略/项目作用域短路。测试只看 attempts 与状态，
 *  不真实等待退避时间。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunKnowledgeBinder } from '../src/service.js';
import type { PlatformStore } from '../src/store.js';
import { PlatformError } from '../src/registry.js';
import { RunScheduler } from '../src/scheduler.js';
import { runScenarioOf } from '../src/scenarios/scenario-match.js';
import { BIND_KNOWLEDGE_KIND, decodeBindCommand, encodeBindCommand } from '../src/run-command/bind-knowledge-handler.js';
import { digest } from '@ec-clinical/platform-knowledge/schema';
import { bindAttemptOf } from '../src/run-command/bind-attempt.js';
import type { Principal } from '../src/policy.js';
import { draft, withDescriptor } from './helpers.js';
import {
  createScenarioRegistry,
  type ScenarioRegistry,
} from '../src/scenarios/scenario-registry.js';
import { templateScenario } from '../src/scenarios/templates.v1.js';

const operator: Principal = { actorId: 'session:run-command-wiring', kind: 'operator' };
const serviceActor: Principal = { actorId: 'service:run-command-wiring', kind: 'service' };
const scheduler: Principal = { actorId: 'service:scheduler', kind: 'service' };

class NoopExecutor implements RunExecutor {
  readonly kind = 'noop';
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    return { launchId: input.launchId ?? 'launch-1', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

/** 取服务内部的存储（命令发件箱断言用）；只为测试取证，不改变任何语义。 */
const storeOf = (service: PlatformControlService): PlatformStore =>
  (service as unknown as { store: PlatformStore }).store;

const knowledgeDraft = (id = 'kn-app'): ReturnType<typeof draft> => {
  const base = draft(id);
  return {
    ...base,
    requiredCapabilities: [{ capabilityId: 'kn', version: '1.0.0' }],
    providers: [{
      capabilityId: 'kn',
      version: '1.0.0',
      pluginId: 'plugin-kn',
      pluginVersion: '1.0.0',
      artifactDigest: 'd'.repeat(64),
      protocolVersion: '1',
      inputSchemaVersion: 'in-1',
      outputSchemaVersion: 'out-1',
      dependencies: [],
    }],
    descriptor: { ...base.descriptor, knowledgePluginId: 'kn-p' },
  };
};

const scenarioRegistry = (): ScenarioRegistry => {
  const registry = createScenarioRegistry({ roleExists: (roleId) => roleId.startsWith('clinical.') });
  // 同步模板启动入口（startWorkFormation）配模板场景声明：内置 dvp.produce 已转自主规划，
  // 模板声明保留合著结构供队形泵/绑定推迟用例使用。
  const template = templateScenario('dvp.produce');
  if (template === undefined) throw new Error('templateScenario(dvp.produce) missing');
  registry.register(template, { purpose: 'evaluation' });
  return registry;
};

/** 能通过身份内核的最小服务身份（wiring 缺省补齐用途/时间窗/信任上游）。 */
const identity = {
  subjectService: 'control-plane',
  audience: 'knowledge-service',
  keyId: 'key-1',
  delegation: { subject: 'operator-1', kind: 'operator' as const },
};

interface BindCtx {
  root: string;
  service: PlatformControlService;
  workId: string;
}

/** service 策略 + 本方服务身份的绑定命令夹具；binder 可选注入（可抛错的行为由用例控制）。 */
const bindSetup = async (binder?: RunKnowledgeBinder, appId = 'kn-app'): Promise<BindCtx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-run-command-wiring-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor());
  service.setKnowledgeScope({ mode: 'local' });
  service.setKnowledgeBindingPolicy('service');
  service.setServiceIdentity(identity);
  if (binder) service.setKnowledgeBinder(binder);
  service.registerApp(knowledgeDraft(appId), operator);
  service.setDefaultRelease(appId, '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork(
    { projectId: 'SYN-001', appId, appVersion: '1.0.0', title: 'w' },
    operator,
  );
  return { root, service, workId: work.workId };
};

const teardown = async (ctx: BindCtx): Promise<void> => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

/** 用途：为一条 Run 手工入队绑定命令（死信扫尾与幂等用例的铺底）。
 *  参数：store 为控制面存储，runId/expectedRevision 标定目标 Run。
 *  返回：store.runCommandEnqueue 的落点（ENQUEUED 或 DUPLICATE）。 */
const enqueueBindFor = (store: PlatformStore, runId: string, expectedRevision: number): 'ENQUEUED' | 'DUPLICATE' => {
  const encoded = encodeBindCommand({
    schema: 'dsh.run-command/1',
    kind: BIND_KNOWLEDGE_KIND,
    runId,
    expectedRevision,
    // C-48：入队侧 tenantId 必填，生产按 principal.orgId ?? 'default' 落正文；夹具主体无 orgId。
    tenantId: operator.orgId ?? 'default',
    request: {
      idempotencyKey: `bind:${runId}`,
      appId: 'ec.dvp',
      appVersion: '1.0.0',
      releaseDigest: 'd'.repeat(64),
      pluginId: 'kn-p',
      projectId: 'SYN-001',
      scope: {},
      actorId: operator.actorId,
    },
  });
  return store.runCommandEnqueue({
    messageId: `bind-${runId}`,
    kind: BIND_KNOWLEDGE_KIND,
    runId,
    idempotencyKey: `bind:${runId}`,
    payloadVersion: encoded.payloadVersion,
    payloadDigest: encoded.payloadDigest,
    payload: encoded.payload,
    expectedRevision,
    // 旧无归属 bind 被 claim 围栏（RUN_COMMAND_UNOWNED_BIND_GUARD_SQL）就地冻结：手工入队与生产路径一致带租户。
    tenantId: 'default',
    createdAt: new Date().toISOString(),
  });
};

/** 用途：把某 Run 的绑定命令认领一次并按 maxAttempts=1 重试，直接送进死信。
 *  参数：store 为控制面存储，runId 为目标 Run。
 *  返回：无；断言认领与转死都成功。 */
const deadLetterBindFor = (store: PlatformStore, runId: string): void => {
  const now = new Date().toISOString();
  const claimed = store.runCommandClaim(`bind-${runId}`, 'worker-wiring', now, 60_000);
  assert.ok(claimed, '命令应可认领');
  assert.equal(store.runCommandRetry(claimed.messageId, claimed.claimEpoch, now, 'exhausted', 1), 'DEAD');
};

test('死信扫尾：绑定命令转死信后仍 QUEUED 的 Run 被关闭，非 QUEUED 的不动', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-run-command-wiring-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor());
  const store = storeOf(service);
  try {
    service.registerApp(draft('ec.dvp'), operator);
    service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-001', appId: 'ec.dvp', appVersion: '1.0.0', title: 'w' },
      operator,
    );
    const run = service.createWorkRun(work.workId, {}, operator);
    assert.equal(enqueueBindFor(store, run.runId, run.snapshot.revision), 'ENQUEUED');
    deadLetterBindFor(store, run.runId);
    await service.failClosedDeadBinds(serviceActor, 10);
    const failed = service.getRun(run.runId, operator);
    assert.equal(failed.snapshot.state, 'FAILED');
    assert.equal(failed.snapshot.reason, 'RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE');
    const actions = service.audit(0, 100, operator).items.map((entry) => entry.action);
    assert.ok(actions.includes('RUN_KNOWLEDGE_BINDING_DEAD_LETTERED'), '扫尾关闭留审计');

    // 已非 QUEUED 的 Run 扫尾不改写。
    const run2 = service.createWorkRun(work.workId, {}, operator);
    service.fail(run2.runId, run2.snapshot.revision, 'MANUAL', serviceActor);
    assert.equal(enqueueBindFor(store, run2.runId, run2.snapshot.revision), 'ENQUEUED');
    deadLetterBindFor(store, run2.runId);
    await service.failClosedDeadBinds(serviceActor, 10);
    const still = service.getRun(run2.runId, operator);
    assert.equal(still.snapshot.state, 'FAILED');
    assert.equal(still.snapshot.reason, 'MANUAL', '扫尾不改非 QUEUED 的 Run');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('队形泵：绑定未决的步骤 Run 推迟派发，只计数不派发', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-run-command-wiring-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor(), undefined, {
    scenarios: scenarioRegistry(),
    requireArtifacts: false,
  });
  try {
    service.setKnowledgeScope({ mode: 'local' });
    service.setKnowledgeBindingPolicy('service');
    service.setFormationEnabled(true);
    service.registerApp(withDescriptor(knowledgeDraft('ec.dvp'), { defaultScenario: 'dvp.produce' }), operator);
    service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-001', appId: 'ec.dvp', appVersion: '1.0.0', title: '队形推迟', goal: 'g' },
      operator,
    );
    service.startWorkFormation(work.workId, {}, operator);
    const pumped = await service.pumpFormations(scheduler);
    assert.equal(pumped.launched, 1, '主笔步骤已建 Run');
    assert.equal(pumped.deferred, 1, '绑定未决：推迟一条');
    assert.equal(pumped.dispatched, 0, '推迟的不派发');
    const created = service
      .audit(0, 100, operator)
      .items.filter((entry) => entry.action === 'FORMATION_STEP_RUN_CREATED');
    const runId = created[0]?.target ?? '';
    assert.match(runId, /^fs-[0-9a-f]{32}$/);
    assert.equal(service.runBindingPending(runId), true, '步骤 Run 的绑定命令仍未决');
    assert.equal(service.getRun(runId, operator).snapshot.state, 'QUEUED');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('同一 Run 重复入队不产生第二条绑定命令', async () => {
  const ctx = await bindSetup();
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    const store = storeOf(ctx.service);
    assert.equal(store.runCommandList(run.runId).length, 1, '创建只入队一条命令');
    // 幂等重发按首行原文重放：同键同文折算 DUPLICATE；异文会被意图判定抛 RUN_COMMAND_INTENT_CONFLICT。
    const first = store.runCommandList(run.runId)[0];
    assert.ok(first, '队首应有绑定命令');
    const replay = store.runCommandEnqueue({
      messageId: first.messageId,
      kind: first.kind,
      runId: first.runId,
      idempotencyKey: first.idempotencyKey,
      payloadVersion: first.payloadVersion,
      payloadDigest: first.payloadDigest,
      payload: first.payload,
      expectedRevision: first.expectedRevision,
      tenantId: first.tenantId,
      createdAt: first.createdAt,
    });
    assert.equal(replay, 'DUPLICATE', '幂等键命中不再插行');
    assert.equal(store.runCommandList(run.runId).length, 1);
  } finally {
    await teardown(ctx);
  }
});

test('调度顺序：tick 里先泵队形，再处理绑定命令，再扫尾死信，最后派发 outbox', async () => {
  const calls: string[] = [];
  const fake = {
    renewOpenLaunchLeases: () => {},
    reconcileExpiredLaunches: () => ({ reconciled: 0 }),
    pumpFormations: async () => {
      calls.push('pumpFormations');
      return { formations: 0, launched: 0, deferred: 0, dispatched: 0, failed: 0 };
    },
    processRunCommands: async () => {
      calls.push('processRunCommands');
      return { reclaimed: 0, claimed: 0, done: 0, retried: 0, dead: 0 };
    },
    failClosedDeadBinds: async () => {
      calls.push('failClosedDeadBinds');
      return 0;
    },
    dispatchOutbox: async () => {
      calls.push('dispatchOutbox');
      return { claimed: 0, dispatched: 0, retried: 0, dead: 0, skipped: 0, noExecutor: 0 };
    },
    replayKnowledgeUsage: async () => ({ claimed: 0, done: 0, retried: 0, dead: 0 }),
    drainKnowledgeCaptureOutbox: async () => ({ claimed: 0, done: 0, retried: 0, dead: 0 }),
    drainKnowledgeValidation: async () => ({ claimed: 0, done: 0, retried: 0, dead: 0 }),
  };
  const schedulerRunner = new RunScheduler(fake as unknown as PlatformControlService, 1000, scheduler);
  await schedulerRunner.tick();
  assert.deepEqual(calls, ['pumpFormations', 'processRunCommands', 'failClosedDeadBinds', 'dispatchOutbox']);
});

test('bind-attempt：服务不可达码与网络码折算 unavailable，其余透传或兜底 invalid', () => {
  assert.equal(bindAttemptOf(new PlatformError('KNOWLEDGE_SERVICE_UNAVAILABLE', 'x')).kind, 'unavailable');
  assert.equal(bindAttemptOf(new PlatformError('RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE', 'x')).kind, 'unavailable');
  const refused = Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' });
  assert.equal(bindAttemptOf(refused).kind, 'unavailable');
  const undici = Object.assign(new Error('undici failure'), { code: 'UND_ERR_SOCKET' });
  assert.equal(bindAttemptOf(undici).kind, 'unavailable');
  assert.deepEqual(bindAttemptOf(new PlatformError('RUN_KNOWLEDGE_BINDING_EXPIRED', 'x')), {
    kind: 'invalid',
    code: 'RUN_KNOWLEDGE_BINDING_EXPIRED',
  });
  assert.deepEqual(bindAttemptOf(new PlatformError('RUN_KNOWLEDGE_BINDING_RELEASE_MOVED', 'x')), {
    kind: 'invalid',
    code: 'RUN_KNOWLEDGE_BINDING_RELEASE_MOVED',
  });
  assert.deepEqual(bindAttemptOf(new Error('boom')), { kind: 'invalid', code: 'RUN_KNOWLEDGE_BINDING_INVALID' });
});

test('绑定命令端口：unconfigured 与缺项目作用域都折算 invalid MISSING', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-run-command-wiring-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor());
  try {
    const port = service as unknown as { bindKnowledgeAttempt(request: unknown): unknown };
    const request = {
      idempotencyKey: 'bind:probe',
      appId: 'kn-app',
      appVersion: '1.0.0',
      releaseDigest: 'd'.repeat(64),
      pluginId: 'kn-p',
      projectId: 'SYN-001',
      scope: {},
      actorId: operator.actorId,
    };
    service.setKnowledgeBindingPolicy('unconfigured');
    assert.deepEqual(port.bindKnowledgeAttempt(request), { kind: 'invalid', code: 'RUN_KNOWLEDGE_BINDING_MISSING' });
    service.setKnowledgeBindingPolicy('service');
    assert.deepEqual(port.bindKnowledgeAttempt({ ...request, projectId: '   ' }), {
      kind: 'invalid',
      code: 'RUN_KNOWLEDGE_BINDING_MISSING',
    });
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('绑定命令处理：没有绑定器时按服务不可用重试，不触碰 Run 终态', async () => {
  const ctx = await bindSetup();
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    const tick = await ctx.service.processRunCommands(serviceActor);
    assert.equal(tick.retried, 1, '绑定核心抛不可用：命令重试');
    const message = storeOf(ctx.service).runCommandList(run.runId)[0];
    assert.equal(message?.state, 'PENDING');
    assert.equal(message?.attempts, 1);
    assert.ok(message?.lastError?.includes('RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE'), 'lastError 记不可用码');
    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'QUEUED');
  } finally {
    await teardown(ctx);
  }
});

test('绑定命令处理：网络不可达重试，绑定拒绝码透传与未知错误兜底各自失败关闭', async () => {
  const behavior = { thrower: (): never => { throw new Error('unused'); } };
  const binder: RunKnowledgeBinder = { bind: () => behavior.thrower() };
  const ctx = await bindSetup(binder);
  // 同一 Work 同时只允许一个活动 Run：每种行为各建一个 Work。
  let workSeq = 0;
  const newWorkId = (): string =>
    ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: `队列-${workSeq++}` },
      operator,
    ).workId;
  try {
    // 不可达（socket 级网络码）：命令重试，Run 仍 QUEUED。
    behavior.thrower = () => {
      throw Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' });
    };
    const run1 = ctx.service.createWorkRun(ctx.workId, {}, operator);
    const tick = await ctx.service.processRunCommands(serviceActor, { limit: 5 });
    assert.equal(tick.retried, 1);
    assert.ok(storeOf(ctx.service).runCommandList(run1.runId)[0]?.lastError?.includes('ECONNREFUSED'));
    assert.equal(ctx.service.getRun(run1.runId, operator).snapshot.state, 'QUEUED');

    // 绑定拒绝码（RUN_KNOWLEDGE_BINDING_ 前缀）：透传进失败原因。
    behavior.thrower = () => { throw new PlatformError('RUN_KNOWLEDGE_BINDING_RELEASE_MOVED', 'moved'); };
    const run2 = ctx.service.createWorkRun(newWorkId(), {}, operator);
    await ctx.service.processRunCommands(serviceActor, { limit: 5 });
    assert.equal(ctx.service.getRun(run2.runId, operator).snapshot.reason, 'RUN_KNOWLEDGE_BINDING_RELEASE_MOVED');

    // 未知错误：兜底通用码；过期码同理透传。
    behavior.thrower = () => { throw new Error('boom'); };
    const run3 = ctx.service.createWorkRun(newWorkId(), {}, operator);
    await ctx.service.processRunCommands(serviceActor, { limit: 5 });
    assert.equal(ctx.service.getRun(run3.runId, operator).snapshot.reason, 'RUN_KNOWLEDGE_BINDING_INVALID');
    behavior.thrower = () => { throw new PlatformError('RUN_KNOWLEDGE_BINDING_EXPIRED', 'expired'); };
    const run4 = ctx.service.createWorkRun(newWorkId(), {}, operator);
    await ctx.service.processRunCommands(serviceActor, { limit: 5 });
    assert.equal(ctx.service.getRun(run4.runId, operator).snapshot.reason, 'RUN_KNOWLEDGE_BINDING_EXPIRED');
  } finally {
    await teardown(ctx);
  }
});

// ── D14/D20：绑定命令载荷与 Run 冻结共用同一权威场景 ─────────────────────────
/** 用途：解码某 Run 队首绑定命令的请求体（命令入口 = 异步绑定路径的真实字段来源）。
 *  参数：service 为控制面服务，runId 为目标 Run。
 *  返回：decodeBindCommand 解出的载荷（request 含幂等键与可选场景）。 */
const bindRequestOf = (service: PlatformControlService, runId: string) => {
  const message = storeOf(service).runCommandList(runId)[0];
  assert.ok(message, 'Run 应已入队绑定命令');
  return decodeBindCommand(message).request;
};

test('未声明场景的知识应用拒绝跨应用场景，不占用新建名额且不入队错误绑定', async () => {
  const ctx = await bindSetup();
  try {
    const count = () => ctx.service.listRuns(undefined, 0, 100, operator).total;
    const before = count();
    assert.throws(() => ctx.service.createWorkRun(ctx.workId, {}, operator, { scenario: 'dvp.produce' }),
      { code: 'SCENARIO_INVALID' });
    assert.equal(count(), before);
    assert.equal(ctx.service.inputBaselinesForWork(ctx.workId, 0, 10, operator).total, 0);
    const valid = ctx.service.createWorkRun(ctx.workId, {}, operator);
    assert.equal(bindRequestOf(ctx.service, valid.runId).scenario, undefined);
  } finally {
    await teardown(ctx);
  }
});

const runBindKey = (runId: string, key: string) => 'bind:run:' + digest({ runId, key });

test('绑定命令载荷：声明场景和 Run 身份共同决定幂等键，未声明不带场景字段', async () => {
  const ctx = await bindSetup(undefined, 'ec.dvp');
  try {
    const declared = ctx.service.createWorkRun(ctx.workId, {}, operator, { scenario: 'dvp.produce' });
    const declaredRequest = bindRequestOf(ctx.service, declared.runId);
    assert.equal(declaredRequest.scenario, 'dvp.produce', '命令入口携带权威场景');
    assert.equal(declaredRequest.idempotencyKey, runBindKey(declared.runId, `bind:work:${ctx.workId}:dvp.produce`), '幂等键按场景区分');
    // 未声明：请求不带 scenario 字段，幂等键仍按 Run 隔离。
    const undeclaredWorkId = ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'ec.dvp', appVersion: '1.0.0', title: '无场景' },
      operator,
    ).workId;
    const undeclared = ctx.service.createWorkRun(undeclaredWorkId, {}, operator);
    const undeclaredRequest = bindRequestOf(ctx.service, undeclared.runId);
    assert.equal(undeclaredRequest.scenario, undefined);
    assert.ok(!('scenario' in undeclaredRequest), '未声明不伪造默认场景字段');
    assert.equal(undeclaredRequest.idempotencyKey, runBindKey(undeclared.runId, `bind:work:${undeclaredWorkId}`), '幂等键不猜场景');
  } finally {
    await teardown(ctx);
  }
});

test('重试绑定命令：继承原冻结场景，显式新场景换键不拿旧绑定', async () => {
  const ctx = await bindSetup(undefined, 'ec.dvp');
  try {
    const first = ctx.service.createWorkRun(ctx.workId, {}, operator, { scenario: 'dvp.produce' });
    ctx.service.fail(first.runId, first.snapshot.revision, 'MANUAL', serviceActor);
    const inherited = ctx.service.retryRun(first.runId, operator);
    const inheritedRequest = bindRequestOf(ctx.service, inherited.runId);
    assert.equal(inheritedRequest.scenario, 'dvp.produce', '重试读原 Run 冻结的同一场景字段');
    assert.equal(inheritedRequest.idempotencyKey, runBindKey(inherited.runId, `bind:retry:${first.runId}:dvp.produce`));
    assert.deepEqual(
      { id: runScenarioOf(inherited)?.id, match: runScenarioOf(inherited)?.match },
      { id: 'dvp.produce', match: 'declared' },
      '冻结体沿用原场景，与绑定请求一致',
    );
    ctx.service.fail(inherited.runId, ctx.service.getRun(inherited.runId, operator).snapshot.revision, 'MANUAL', serviceActor);
    const switched = ctx.service.retryRun(first.runId, operator, { scenario: 'dvp.revise' });
    const switchedRequest = bindRequestOf(ctx.service, switched.runId);
    assert.equal(switchedRequest.scenario, 'dvp.revise', '显式新声明覆盖继承');
    assert.equal(switchedRequest.idempotencyKey, runBindKey(switched.runId, `bind:retry:${first.runId}:dvp.revise`), '新场景换新键');
    assert.equal(
      runScenarioOf(switched)?.id,
      switchedRequest.scenario,
      '显式换场景时冻结体与绑定请求取值一致',
    );
    assert.notEqual(switchedRequest.idempotencyKey, inheritedRequest.idempotencyKey, '不跨场景重用绑定键');
  } finally {
    await teardown(ctx);
  }
});
