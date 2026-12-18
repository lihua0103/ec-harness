/** D14: Run creation freezes a D11 fixed binding and dispatch re-checks it. Missing bindings are
 *  refused (never silently unbounded), an app that declares no knowledge domain is recorded as an
 *  explicit not-applicable exception, and a failed re-validation never reaches a launch. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, runKnowledgeOf, type RunExecutor, type RunKnowledgeBinder } from '../src/service.js';
import { knowledgeServiceBinder, attachInProcessKnowledgeBinder } from '../src/bootstrap.js';
import { PlatformError } from '../src/registry.js';
import type { PlatformStore } from '../src/store.js';
import { KnowledgeService, type KnowledgePrincipal } from '@ec-clinical/platform-knowledge';
import { runScenarioOf } from '../src/scenarios/scenario-match.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:d14-knowledge', kind: 'operator' };
const serviceActor: Principal = { actorId: 'service:d14', kind: 'service' };
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;
/** 取服务内部的存储（命令发件箱断言用）；只为测试取证，不改变任何语义。 */
const storeOf = (service: PlatformControlService): PlatformStore =>
  (service as unknown as { store: PlatformStore }).store;

class NoopExecutor implements RunExecutor {
  readonly kind = 'noop';
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    return { launchId: input.launchId ?? 'launch-1', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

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

const binding = (overrides: Record<string, unknown> = {}) => ({
  bindId: 'bind-0001',
  bindDigest: 'a'.repeat(64),
  bindingEpoch: 7,
  snapshotDigest: 'b'.repeat(64),
  total: 0,
  issuedAt: new Date().toISOString(),
  validUntil: new Date(Date.now() + 900_000).toISOString(),
  pluginId: 'kn-p',
  projectId: 'SYN-001',
  scope: { pluginId: 'kn-p', projectId: 'SYN-001' },
  declaration: 'consumes' as const,
  ...overrides,
});

interface Ctx {
  root: string;
  service: PlatformControlService;
  knowledge: KnowledgeService;
  workId: string;
}

const setup = async (
  policy: 'service' | 'development-double' | 'unconfigured',
  options: { binder?: RunKnowledgeBinder; appId?: string } = {},
): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-d14-knowledge-'));
  const knowledge = new KnowledgeService(join(root, 'knowledge.sqlite'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor());
  service.setKnowledgeScope({ mode: 'local' });
  service.setKnowledgeBindingPolicy(policy);
  // 绑定命令经身份内核后才触碰绑定服务；夹具给出能通过内核的最小服务身份。
  service.setServiceIdentity({
    subjectService: 'control-plane',
    audience: 'knowledge-service',
    keyId: 'key-1',
    delegation: { subject: 'operator-1', kind: 'operator' },
  });
  if (options.binder) service.setKnowledgeBinder(options.binder);
  const appId = options.appId ?? 'kn-app';
  service.registerApp(knowledgeDraft(appId), operator);
  service.setDefaultRelease(appId, '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork({ projectId: 'SYN-001', appId, appVersion: '1.0.0', title: 'D14' }, operator);
  return { root, service, knowledge, workId: work.workId };
};

const teardown = async (ctx: Ctx) => {
  ctx.service.close();
  ctx.knowledge.close();
  await rm(ctx.root, { recursive: true, force: true });
};

test('D14: the D11 in-process binder freezes a fixed binding on the Run and dispatch re-checks it', async () => {
  const ctx = await setup('service');
  ctx.service.setKnowledgeScope({ mode: 'enterprise', orgId: 'acme', region: 'eu' });
  ctx.service.setKnowledgeBinder(knowledgeServiceBinder(ctx.knowledge));
  const enterprise: Principal = { actorId: 'user:d14', kind: 'operator', orgId: 'acme', region: 'eu' };
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, enterprise);
    assert.equal(run.snapshot.state, 'QUEUED', '创建即返回，绑定交给命令');
    const applied = await ctx.service.processRunCommands(serviceActor);
    assert.equal(applied.done, 1, '绑定命令一次写回');
    const bound = runKnowledgeOf(ctx.service.getRun(run.runId, operator));
    assert.ok(bound, 'knowledge-declaring app must freeze a binding');
    assert.match(bound.bindId!, /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/);
    assert.match(bound.bindDigest!, /^[a-f0-9]{64}$/);
    assert.equal(bound.bindingMode, 'service');
    assert.equal(bound.declaration, 'consumes');
    assert.equal(bound.bindingEpoch, 0 * 100_000 + 1, 'no release pointer: epoch is the binding sequence');
    assert.equal(bound.total, 0, 'an empty domain is still a valid EMPTY_PINNED binding');
    assert.match(bound.snapshotDigest, /^[a-f0-9]{64}$/);
    assert.equal(bound.orgId, 'acme');
    assert.equal(bound.region, 'eu');

    const current = ctx.service.getRun(run.runId, operator);
    const dispatched = await ctx.service.dispatchRun(run.runId, current.snapshot.revision, serviceActor);
    assert.equal(dispatched.snapshot.state, 'STARTING');
    const actions = ctx.service.audit(0, 100, operator).items.map((entry) => entry.action);
    assert.ok(actions.includes('RUN_KNOWLEDGE_BINDING_APPLIED'), 'binding facts are audited at write-back');
    assert.ok(actions.includes('RUN_KNOWLEDGE_BINDING_REVALIDATED'), 'dispatch re-check is audited');
  } finally {
    await teardown(ctx);
  }
});

test('D14: a service deployment without a synchronous binder keeps the Run queued and retries the command', async () => {
  const ctx = await setup('service');
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    assert.equal(run.snapshot.state, 'QUEUED', '创建即返回，不等同步绑定');
    assert.equal(run.knowledge, undefined, '绑定未写回前 Run 不带知识');
    assert.equal(ctx.service.runBindingPending(run.runId), true, '绑定命令仍未决');
    assert.equal(ctx.service.outboxForRun(run.runId, operator), null, '绑定写回前没有派发消息');
    const tick = await ctx.service.processRunCommands(serviceActor);
    assert.equal(tick.retried, 1, '没有绑定器：命令按服务不可用重试');
    assert.equal(tick.done, 0);
    const message = storeOf(ctx.service).runCommandList(run.runId)[0];
    assert.equal(message?.state, 'PENDING', '命令仍未决');
    assert.equal(message?.attempts, 1, '重试已花掉一次尝试预算');
    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'QUEUED', 'Run 仍为 QUEUED');
  } finally {
    await teardown(ctx);
  }
});

test('D14: an unconfigured deployment closes the knowledge run as RUN_KNOWLEDGE_BINDING_MISSING', async () => {
  const ctx = await setup('unconfigured');
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    assert.equal(run.snapshot.state, 'QUEUED', '创建成功，绑定交给命令');
    await ctx.service.processRunCommands(serviceActor);
    const failed = ctx.service.getRun(run.runId, operator);
    assert.equal(failed.snapshot.state, 'FAILED');
    assert.equal(failed.snapshot.reason, 'RUN_KNOWLEDGE_BINDING_MISSING');
    const actions = ctx.service.audit(0, 100, operator).items.map((entry) => entry.action);
    assert.ok(actions.includes('RUN_KNOWLEDGE_BINDING_FAILED_CLOSED'), '失败关闭留审计');
  } finally {
    await teardown(ctx);
  }
});

test('D14: an app declaring no knowledge domain is an explicit not-applicable exception', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-d14-not-applicable-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor());
  try {
    service.setKnowledgeBindingPolicy('unconfigured');
    service.registerApp(draft('plain'), operator);
    service.setDefaultRelease('plain', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork({ projectId: 'SYN-001', appId: 'plain', appVersion: '1.0.0', title: 't' }, operator);
    const run = service.createWorkRun(work.workId, {}, operator);
    assert.equal(run.knowledge, undefined);
    const audit = service.audit(0, 100, operator).items;
    assert.ok(audit.some((entry) => entry.action === 'RUN_KNOWLEDGE_NOT_APPLICABLE' && entry.target === run.runId));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D14: an expired binding fails the queued run closed as RUN_KNOWLEDGE_BINDING_EXPIRED', async () => {
  const ctx = await setup('service', {
    binder: { bind: () => binding({ validUntil: new Date(Date.now() - 1000).toISOString() }) },
  });
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    assert.equal(run.snapshot.state, 'QUEUED', '过期不再在创建期拒绝，交给命令');
    await ctx.service.processRunCommands(serviceActor);
    const failed = ctx.service.getRun(run.runId, operator);
    assert.equal(failed.snapshot.state, 'FAILED');
    assert.equal(failed.snapshot.reason, 'RUN_KNOWLEDGE_BINDING_EXPIRED');
    const actions = ctx.service.audit(0, 100, operator).items.map((entry) => entry.action);
    assert.ok(actions.includes('RUN_KNOWLEDGE_BINDING_FAILED_CLOSED'));
  } finally {
    await teardown(ctx);
  }
});

test('D14: a binding for another project fails the queued run closed as RUN_KNOWLEDGE_BINDING_INVALID', async () => {
  const ctx = await setup('service', {
    binder: { bind: () => binding({ projectId: 'OTHER-1' }) },
  });
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    assert.equal(run.snapshot.state, 'QUEUED', '作用域不一致不再在创建期拒绝，交给命令');
    await ctx.service.processRunCommands(serviceActor);
    const failed = ctx.service.getRun(run.runId, operator);
    assert.equal(failed.snapshot.state, 'FAILED');
    assert.equal(failed.snapshot.reason, 'RUN_KNOWLEDGE_BINDING_INVALID');
    const actions = ctx.service.audit(0, 100, operator).items.map((entry) => entry.action);
    assert.ok(actions.includes('RUN_KNOWLEDGE_BINDING_FAILED_CLOSED'));
  } finally {
    await teardown(ctx);
  }
});

test('D14: the bind command writes the binding back, then the deferred dispatch goes out', async () => {
  const ctx = await setup('service', {
    binder: { bind: () => binding(), revalidate: () => ({ valid: true }) },
  });
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    assert.equal(ctx.service.outboxForRun(run.runId, operator), null, '绑定写回前没有派发消息');
    const tick = await ctx.service.processRunCommands(serviceActor);
    assert.equal(tick.done, 1, '命令一次处理完成');
    const bound = runKnowledgeOf(ctx.service.getRun(run.runId, operator));
    assert.ok(bound?.bindId, '绑定已写回 Run');
    assert.equal(bound?.bindingMode, 'service');
    assert.equal(ctx.service.runBindingPending(run.runId), false, '命令已落定，绑定不再未决');
    assert.ok(ctx.service.outboxForRun(run.runId, operator), '写回后补入派发消息');
    const dispatched = await ctx.service.dispatchOutbox(serviceActor);
    assert.equal(dispatched.dispatched, 1);
    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'STARTING');
    const actions = ctx.service.audit(0, 100, operator).items.map((entry) => entry.action);
    assert.ok(actions.includes('RUN_KNOWLEDGE_BINDING_APPLIED'), '写回留审计');
  } finally {
    await teardown(ctx);
  }
});

test('D14: a failed pre-dispatch re-validation leaves the Run QUEUED with no launch attempt', async () => {
  const ctx = await setup('service', {
    binder: {
      bind: () => binding(),
      revalidate: () => ({ valid: false, reason: 'WITHDRAWN_ENTRIES', affected: [{ knowledgeId: 'kn-1', revision: 1 }] }),
    },
  });
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    const applied = await ctx.service.processRunCommands(serviceActor);
    assert.equal(applied.done, 1, '绑定命令先写回');
    const current = ctx.service.getRun(run.runId, operator);
    await assert.rejects(
      () => ctx.service.dispatchRun(run.runId, current.snapshot.revision, serviceActor),
      isPlatformError('RUN_KNOWLEDGE_BINDING_INVALID'),
    );
    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'QUEUED');
    assert.equal(ctx.service.attempts(run.runId, operator).length, 0, 'no launch attempt may exist');
  } finally {
    await teardown(ctx);
  }
});

test('D14: a run created without a binding cannot dispatch once the deployment requires one', async () => {
  const ctx = await setup('development-double');
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    assert.equal(run.knowledge, undefined, 'development double: no source, honestly unbounded');
    ctx.service.setKnowledgeBindingPolicy('service');
    await assert.rejects(
      () => ctx.service.dispatchRun(run.runId, run.snapshot.revision, serviceActor),
      isPlatformError('RUN_KNOWLEDGE_BINDING_MISSING'),
    );
    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'QUEUED');
    assert.equal(ctx.service.attempts(run.runId, operator).length, 0);
  } finally {
    await teardown(ctx);
  }
});

test('KT-0e: a same-process authoritative service assembles the synchronous binder in service mode', async () => {
  const ctx = await setup('unconfigured');
  ctx.service.setKnowledgeScope({ mode: 'enterprise', orgId: 'acme', region: 'eu' });
  const enterprise: Principal = { actorId: 'user:kt0e', kind: 'operator', orgId: 'acme', region: 'eu' };
  try {
    assert.equal(attachInProcessKnowledgeBinder(ctx.service, ctx.knowledge), true, '同进程权威服务必须装配同步绑定器');
    assert.equal(ctx.service.knowledgeBindingPolicyOf(), 'service');
    const run = ctx.service.createWorkRun(ctx.workId, {}, enterprise);
    assert.equal(run.snapshot.state, 'QUEUED', '创建即返回，绑定交给命令');
    const applied = await ctx.service.processRunCommands(serviceActor);
    assert.equal(applied.done, 1, '绑定命令一次写回');
    const bound = runKnowledgeOf(ctx.service.getRun(run.runId, operator));
    assert.ok(bound, '装配后知识应用真实绑定');
    assert.equal(bound.bindingMode, 'service');
    assert.match(bound.bindDigest!, /^[a-f0-9]{64}$/);
  } finally {
    await teardown(ctx);
  }
});

test('KT-0e: a remote service URL never fakes a synchronous binder — fail closed, no file fallback', async () => {
  // 远程 knowledgeServiceUrl 分支把政策设为 service；HTTP 是异步通道，装配不上就不许装。
  const ctx = await setup('service');
  try {
    assert.equal(
      attachInProcessKnowledgeBinder(ctx.service, ctx.knowledge, { remoteServiceConfigured: true }),
      false,
    );
    assert.equal(ctx.service.knowledgeBindingPolicyOf(), 'service');
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    assert.equal(run.snapshot.state, 'QUEUED', '创建成功，绑定交给命令，不回落文件口');
    assert.equal(ctx.service.runBindingPending(run.runId), true, '绑定命令仍未决');
    const tick = await ctx.service.processRunCommands(serviceActor);
    assert.equal(tick.retried, 1, '没有绑定器按服务不可用重试');
    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'QUEUED');
  } finally {
    await teardown(ctx);
  }
});

test('KT-0e: an explicit development-double choice is not overridden by the in-process assembler', async () => {
  const ctx = await setup('development-double');
  try {
    assert.equal(attachInProcessKnowledgeBinder(ctx.service, ctx.knowledge), false, '显式文件替身选择不被覆盖');
    assert.equal(ctx.service.knowledgeBindingPolicyOf(), 'development-double');
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    assert.equal(run.knowledge, undefined, 'development-double 无源时如实缺省，不假装已绑定');
  } finally {
    await teardown(ctx);
  }
});

// ── D14/D20：绑定请求与 Run 冻结共用同一权威场景 ─────────────────────────────
/** service 策略 + 生产绑定器（bootstrap 的 knowledgeServiceBinder）+ 企业范围：场景断言经
 *  权威侧 getBinding 读真实绑定 scope（Run 记录体的知识投影不含 scope，权威态才是绑定范围）。 */
const scenarioCtx = async (): Promise<Ctx> => {
  const ctx = await setup('service', { appId: 'ec.dvp' });
  ctx.service.setKnowledgeScope({ mode: 'enterprise', orgId: 'acme', region: 'eu' });
  ctx.service.setKnowledgeBinder(knowledgeServiceBinder(ctx.knowledge));
  return ctx;
};
const enterpriseOf = (id: string): Principal => ({
  actorId: `user:${id}`, kind: 'operator', orgId: 'acme', region: 'eu',
});
const failForRetry = (service: PlatformControlService, runId: string): void => {
  service.fail(runId, service.getRun(runId, operator).snapshot.revision, 'MANUAL', serviceActor);
};
const authorityScopeOf = (
  knowledge: KnowledgeService,
  principal: KnowledgePrincipal,
  bindId: string,
): { scenario?: string } => knowledge.getBinding(principal, { bindId }).scope;

test('D14/D20: a cross-app declaration cannot enqueue a knowledge command', async () => {
  const ctx = await setup('service');
  try {
    assert.throws(() => ctx.service.createWorkRun(ctx.workId, {}, operator, { scenario: 'dvp.produce' }),
      isPlatformError('SCENARIO_INVALID'));
    assert.equal((await ctx.service.processRunCommands(serviceActor)).done, 0);
    assert.equal(ctx.service.runsForWork(ctx.workId, 0, 10, operator).total, 0);
  } finally {
    await teardown(ctx);
  }
});

test('D14/D20: a declared scenario scopes the authoritative binding like the frozen Run fact', async () => {
  const ctx = await scenarioCtx();
  const enterprise = enterpriseOf('d14-declared');
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, enterprise, { scenario: 'dvp.produce' });
    assert.equal(run.snapshot.state, 'QUEUED', '创建即返回，绑定交给命令');
    const applied = await ctx.service.processRunCommands(serviceActor);
    assert.equal(applied.done, 1, '绑定命令一次写回');
    const frozen = runScenarioOf(ctx.service.getRun(run.runId, operator));
    assert.deepEqual(
      { id: frozen?.id, match: frozen?.match },
      { id: 'dvp.produce', match: 'declared' },
      'Run 冻结同一权威场景事实',
    );
    const bound = runKnowledgeOf(ctx.service.getRun(run.runId, operator));
    assert.ok(bound?.bindId, '知识应用真实绑定');
    assert.equal(
      authorityScopeOf(ctx.knowledge, enterprise, bound.bindId).scenario,
      'dvp.produce',
      '权威绑定按声明场景圈定范围',
    );
  } finally {
    await teardown(ctx);
  }
});

test('D14/D20: an undeclared scenario stays out of the binding scope (no invented default)', async () => {
  const ctx = await scenarioCtx();
  const enterprise = enterpriseOf('d14-undeclared');
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, enterprise);
    assert.equal((await ctx.service.processRunCommands(serviceActor)).done, 1);
    const bound = runKnowledgeOf(ctx.service.getRun(run.runId, operator));
    assert.ok(bound?.bindId);
    assert.equal(
      authorityScopeOf(ctx.knowledge, enterprise, bound.bindId).scenario,
      undefined,
      '未声明场景不进绑定范围',
    );
  } finally {
    await teardown(ctx);
  }
});

test('D14/D26: retry reads the original frozen scenario; a newly declared scenario must not reuse it', async () => {
  const ctx = await scenarioCtx();
  const enterprise = enterpriseOf('d14-retry');
  try {
    const first = ctx.service.createWorkRun(ctx.workId, {}, enterprise, { scenario: 'dvp.produce' });
    assert.equal((await ctx.service.processRunCommands(serviceActor)).done, 1);
    failForRetry(ctx.service, first.runId);
    // 未声明重试：绑定读原 Run 冻结的同一场景字段，冻结体原样沿用。
    const inherited = ctx.service.retryRun(first.runId, enterprise);
    assert.equal((await ctx.service.processRunCommands(serviceActor)).done, 1);
    const inheritedFact = runScenarioOf(ctx.service.getRun(inherited.runId, operator));
    assert.deepEqual(
      { id: inheritedFact?.id, match: inheritedFact?.match },
      { id: 'dvp.produce', match: 'declared' },
      '未声明重试保留原场景冻结',
    );
    const inheritedBound = runKnowledgeOf(ctx.service.getRun(inherited.runId, operator));
    assert.ok(inheritedBound?.bindId, '重试取得自己的绑定');
    const inheritedScope = authorityScopeOf(ctx.knowledge, enterprise, inheritedBound.bindId).scenario;
    assert.equal(inheritedScope, 'dvp.produce', '重试沿用原冻结场景绑定');
    assert.equal(inheritedFact?.id, inheritedScope, '冻结体与绑定取值一致');
    failForRetry(ctx.service, inherited.runId);
    // 调用方显式换场景：绑定到新范围，不拿旧绑定；冻结体同步换新。
    const switched = ctx.service.retryRun(first.runId, enterprise, { scenario: 'dvp.revise' });
    assert.equal((await ctx.service.processRunCommands(serviceActor)).done, 1);
    const switchedFact = runScenarioOf(ctx.service.getRun(switched.runId, operator));
    const switchedBound = runKnowledgeOf(ctx.service.getRun(switched.runId, operator));
    assert.ok(switchedBound?.bindId, '换场景重试仍取得绑定');
    const switchedScope = authorityScopeOf(ctx.knowledge, enterprise, switchedBound.bindId).scenario;
    assert.equal(switchedScope, 'dvp.revise', '新声明场景绑定到新范围');
    assert.deepEqual(
      { id: switchedFact?.id, match: switchedFact?.match },
      { id: 'dvp.revise', match: 'declared' },
      '显式换场景的冻结体换新且为声明匹配',
    );
    assert.equal(switchedFact?.id, switchedScope, '显式换场景时冻结体与绑定取值一致');
    assert.notEqual(switchedBound.bindId, inheritedBound.bindId, '不同场景不共用同一绑定');
  } finally {
    await teardown(ctx);
  }
});

test('D14/D20: two runs of one work with different declared scenarios never collide on one binding key', async () => {
  const ctx = await scenarioCtx();
  const enterprise = enterpriseOf('d14-cross');
  try {
    const first = ctx.service.createWorkRun(ctx.workId, {}, enterprise, { scenario: 'dvp.produce' });
    assert.equal((await ctx.service.processRunCommands(serviceActor)).done, 1);
    failForRetry(ctx.service, first.runId);
    const second = ctx.service.createWorkRun(ctx.workId, {}, enterprise, { scenario: 'dvp.revise' });
    await ctx.service.processRunCommands(serviceActor);
    const secondBound = runKnowledgeOf(ctx.service.getRun(second.runId, operator));
    assert.ok(secondBound?.bindId, '换场景的新 Run 仍取得自己的绑定（不因绑定幂等键撞车而失败关闭）');
    assert.equal(second.snapshot.state, 'QUEUED');
    assert.equal(
      authorityScopeOf(ctx.knowledge, enterprise, secondBound.bindId).scenario,
      'dvp.revise',
      '第二个 Run 按自己的场景绑定',
    );
  } finally {
    await teardown(ctx);
  }
});

test('D14/FR-004: an authorized OFF arm freezes no binding and queues no bind command', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-d14-off-arm-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor(), undefined, {
    experimentPolicy: { mode: 'required', trainingArmIds: ['arm-off'] },
    trainingArmLookup: (armId) =>
      armId === 'arm-off' ? { knowledgeMode: 'OFF' as const, state: 'PLANNED' } : undefined,
  });
  try {
    service.registerApp(knowledgeDraft(), operator);
    service.setDefaultRelease('kn-app', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 'off-arm' },
      operator,
    );
    const run = service.createWorkRun(work.workId, {}, operator, {
      knowledgeMode: 'OFF',
      trainingArmId: 'arm-off',
    });
    assert.equal(run.snapshot.state, 'QUEUED');
    assert.equal(storeOf(service).runCommandList(run.runId).length, 0, 'OFF 臂不入队绑定命令');
    const tick = await service.processRunCommands(serviceActor);
    assert.equal(tick.done + tick.retried + tick.dead, 0, '没有绑定命令可处理');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});