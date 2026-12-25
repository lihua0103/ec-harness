/** 三处控制面加固的验收测试：派发期过期绑定自动重绑、生成类 Run 完成前知识检索门禁、
 *  队形视图步骤 runId/lastReason 与手动重绑路由。全部合成夹具与临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  runKnowledgeOf,
  type RunExecutor,
  type RunKnowledgeBinder,
  type RunKnowledgeBindingRequest,
  type RunKnowledgeBindingResult,
  type RunOutcome,
} from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { PlatformStore, RunRecord } from '../src/store.js';
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { knowledgeBindingTtlSeconds } from '../src/bootstrap.js';
import { validateConfig } from '../src/config.js';
import {
  evaluateKnowledgeRetrievalGate,
  isKnowledgeRetrievalGateApplicable,
  knowledgeRetrievalSubjectOf,
} from '../src/knowledge-retrieval-gate.js';
import type { Principal } from '../src/policy.js';
import { draft, withDescriptor } from './helpers.js';

const operator: Principal = { actorId: 'session:hardening', kind: 'operator' };
const serviceActor: Principal = { actorId: 'service:hardening', kind: 'service' };
const probe = (service: PlatformControlService) => service as unknown as { store: PlatformStore };
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const knowledgeDraft = (id = 'kn-app', scenario?: string): ReturnType<typeof draft> => {
  const base = draft(id);
  return {
    ...base,
    requiredCapabilities: [{ capabilityId: 'kn', version: '1.0.0' }],
    providers: [{
      capabilityId: 'kn', version: '1.0.0', pluginId: 'plugin-kn', pluginVersion: '1.0.0',
      artifactDigest: 'd'.repeat(64), protocolVersion: '1', inputSchemaVersion: 'in-1',
      outputSchemaVersion: 'out-1', dependencies: [],
    }],
    descriptor: {
      ...base.descriptor,
      knowledgePluginId: 'kn-p',
      ...(scenario !== undefined ? { defaultScenario: scenario } : {}),
    },
  };
};

interface BinderCall { request: RunKnowledgeBindingRequest }

/** 可编程假绑定器：第 N 次调用按 ttlMs[N-1] 生成 validUntil；revalidate 只认未过期且未标记失效的绑定。 */
class FakeBinder implements RunKnowledgeBinder {
  readonly calls: BinderCall[] = [];
  private readonly validUntil = new Map<string, string>();
  private readonly expired = new Set<string>();
  constructor(private readonly ttlMs: readonly number[]) {}
  expire(bindId: string): void { this.expired.add(bindId); }
  bind(request: RunKnowledgeBindingRequest): RunKnowledgeBindingResult {
    this.calls.push({ request });
    const seq = this.calls.length;
    const ttl = this.ttlMs[seq - 1] ?? 900_000;
    const bindId = `bind-${seq}`;
    const until = new Date(Date.now() + ttl).toISOString();
    this.validUntil.set(bindId, until);
    return {
      bindId,
      bindDigest: 'a'.repeat(64),
      bindingEpoch: seq,
      snapshotDigest: 'b'.repeat(64),
      total: 0,
      issuedAt: new Date().toISOString(),
      validUntil: until,
      pluginId: request.pluginId,
      projectId: request.projectId,
      scope: {
        pluginId: request.pluginId,
        projectId: request.projectId,
        ...(request.scenario !== undefined ? { scenario: request.scenario } : {}),
      },
      declaration: 'consumes',
    };
  }
  revalidate(binding: { bindId: string; bindDigest: string }) {
    const until = this.validUntil.get(binding.bindId);
    if (this.expired.has(binding.bindId) || until === undefined || Date.parse(until) <= Date.now()) {
      return { valid: false, reason: 'EXPIRED' as const };
    }
    return { valid: true };
  }
}

const noopExecutor: RunExecutor = {
  kind: 'noop',
  async dispatch(input) {
    return { launchId: input.launchId ?? 'launch-1', fencingToken: input.fencingToken ?? 1 };
  },
  async cancel() { return true; },
};

/** 局部修改 Run JSON 体（测试取证用）：不改修订号，只改测试需要构造的字段。 */
const mutateRunBody = (service: PlatformControlService, runId: string, mutate: (record: RunRecord) => void): void => {
  const store = probe(service).store;
  store.transaction(() => {
    const row = store.db.prepare('SELECT body FROM runs WHERE run_id=?').get(runId) as { body?: unknown } | undefined;
    if (row === undefined) throw new Error(`run not found: ${runId}`);
    const record = JSON.parse(String(row.body)) as RunRecord;
    mutate(record);
    store.db.prepare('UPDATE runs SET body=? WHERE run_id=?').run(JSON.stringify(record), runId);
  });
};

const expireBinding = (service: PlatformControlService, runId: string): void => {
  mutateRunBody(service, runId, (record) => {
    (record.knowledge as { validUntil?: string }).validUntil = new Date(Date.now() - 60_000).toISOString();
  });
};

const attachFormationContext = (
  service: PlatformControlService,
  runId: string,
  formation: { formationId: string; planId: string; stepId: string; roleId: string; attempt: number },
): void => {
  mutateRunBody(service, runId, (record) => {
    const holder = record as unknown as { context?: Record<string, unknown> };
    holder.context = { ...(holder.context ?? {}), formation };
  });
};

/** 落一条队形与单一步骤，并把该步骤身份挂到 Run 上（门禁按队形步骤 kind 判定用）。 */
const attachFormationStep = (
  service: PlatformControlService,
  runId: string,
  kind: string,
): void => {
  const run = service.getRun(runId, operator);
  const store = probe(service).store;
  const now = new Date().toISOString();
  const formationId = `form-${runId}`;
  const stepId = 'step-gate';
  const roleId = 'clinical.dm-programmer';
  store.formationInsert(
    {
      formationId, workId: run.workId ?? '', runId: 'seed-run', scenarioId: 'dvp.produce',
      formationKind: 'pipeline', planRevision: 1, state: 'RUNNING', createdAt: now, updatedAt: now,
      planId: `plan-${runId}`, planVersion: 1, maxConcurrency: 2, degradable: '{}',
      degradations: '[]', resolutions: '[]', cancelRequested: 0,
    },
    [{
      formationId, stepId, roleId, kind, dependsOn: [], position: 0, state: 'PENDING',
      attempts: 0, updatedAt: now,
    }],
  );
  attachFormationContext(service, runId, {
    formationId, planId: `plan-${runId}`, stepId, roleId, attempt: 1,
  });
};

const waitForTerminal = async (service: PlatformControlService, runId: string): Promise<RunRecord> => {
  for (let attempt = 0; attempt < 300; attempt++) {
    const current = service.getRun(runId, operator);
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(current.snapshot.state)) return current;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('run did not reach a terminal state');
};

const succeededOutcome: RunOutcome = {
  status: 'succeeded',
  exitProven: true,
  cleanedUp: true,
  descendantsDone: true,
  consumedThrough: 1,
  finishReason: 'completed',
  finalResponse: 'done',
};

class OutcomeExecutor implements RunExecutor {
  readonly kind = 'outcome';
  constructor(private readonly outcome: RunOutcome) {}
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    return {
      launchId: input.launchId ?? 'launch-outcome',
      fencingToken: input.fencingToken ?? 1,
      outcome: Promise.resolve(this.outcome),
    };
  }
  async cancel(): Promise<boolean> { return true; }
}

interface KnowledgeCtx {
  root: string;
  service: PlatformControlService;
  binder: FakeBinder;
  workId: string;
}

const setupKnowledge = async (ttlMs: readonly number[]): Promise<KnowledgeCtx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-hardening-bind-'));
  const binder = new FakeBinder(ttlMs);
  const service = new PlatformControlService(join(root, 'control.sqlite'), noopExecutor, undefined, { requireArtifacts: false });
  service.setKnowledgeScope({ mode: 'local' });
  service.setKnowledgeBindingPolicy('service');
  service.setKnowledgeBinder(binder);
  service.setServiceIdentity({
    subjectService: 'control-plane',
    audience: 'knowledge-service',
    keyId: 'key-1',
    delegation: { subject: 'operator-1', kind: 'operator' },
  });
  service.registerApp(knowledgeDraft(), operator);
  service.setDefaultRelease('kn-app', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork({ projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: '绑定加固' }, operator);
  return { root, service, binder, workId: work.workId };
};

/** 建 Run 并跑一拍绑定命令把异步绑定写回（含派发 outbox），返回 runId。 */
const createBoundRun = async (ctx: KnowledgeCtx): Promise<string> => {
  const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
  const tick = await ctx.service.processRunCommands(serviceActor);
  assert.equal(tick.done, 1, '绑定命令应一次写回');
  assert.ok(runKnowledgeOf(ctx.service.getRun(run.runId, operator))?.bindId, '写回后应有 bindId');
  return run.runId;
};

const expireRunBinding = (ctx: KnowledgeCtx, runId: string): void => {
  expireBinding(ctx.service, runId);
  const bindId = runKnowledgeOf(ctx.service.getRun(runId, operator))?.bindId;
  if (bindId !== undefined) ctx.binder.expire(bindId);
};

const teardown = async (root: string, service: PlatformControlService): Promise<void> => {
  service.close();
  await rm(root, { recursive: true, force: true });
};

test('过期绑定在派发前自动重绑，使用索引幂等键并写回 Run 后通过复核', async () => {
  const ctx = await setupKnowledge([900_000, 900_000]);
  try {
    const runId = await createBoundRun(ctx);
    expireRunBinding(ctx, runId);
    const current = ctx.service.getRun(runId, operator);
    const dispatched = await ctx.service.dispatchRun(runId, current.snapshot.revision, serviceActor);
    assert.equal(dispatched.snapshot.state, 'STARTING');
    const refreshCall = ctx.binder.calls.find((call) => call.request.idempotencyKey === `bind:refresh:${runId}:1`);
    assert.ok(refreshCall, '刷新请求须使用 bind:refresh:<runId>:<派发尝试序号>');
    assert.equal(refreshCall.request.scope.orgId, undefined, '重绑请求作用域取原绑定');
    const knowledge = runKnowledgeOf(ctx.service.getRun(runId, operator));
    assert.equal(knowledge?.bindId, 'bind-2', '写回的是重绑后的新绑定');
    const actions = ctx.service.audit(0, 100, operator).items.map((entry) => entry.action);
    assert.ok(actions.includes('RUN_KNOWLEDGE_BINDING_REFRESHED'));
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('重绑失败仍按原逻辑抛 RUN_KNOWLEDGE_BINDING_EXPIRED，Run 留在 QUEUED 且无尝试', async () => {
  const ctx = await setupKnowledge([900_000, -60_000]);
  try {
    const runId = await createBoundRun(ctx);
    expireRunBinding(ctx, runId);
    const current = ctx.service.getRun(runId, operator);
    await assert.rejects(
      () => ctx.service.dispatchRun(runId, current.snapshot.revision, serviceActor),
      isPlatformError('RUN_KNOWLEDGE_BINDING_EXPIRED'),
    );
    assert.equal(ctx.service.getRun(runId, operator).snapshot.state, 'QUEUED');
    assert.equal(ctx.service.attempts(runId, operator).length, 0);
    assert.equal(ctx.binder.calls.length, 2, '绑定命令一次 + 重绑一次');
    assert.equal(ctx.binder.calls[1]?.request.idempotencyKey, `bind:refresh:${runId}:1`);
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('绑定 TTL 推算三种取值：缺 worker 配置 7200、短超时 7200、长超时按两倍加 1800', () => {
  assert.equal(knowledgeBindingTtlSeconds(undefined), 7200);
  assert.equal(knowledgeBindingTtlSeconds(60_000), 7200);
  assert.equal(knowledgeBindingTtlSeconds(3_600_000), 9000);
  assert.equal(knowledgeBindingTtlSeconds(2_700_001), 7202);
});

test('config knowledgeRetrievalGate 默认 observe、接受封闭枚举、拒绝其他值', () => {
  assert.equal(validateConfig({}).knowledgeRetrievalGate, 'observe');
  assert.equal(validateConfig({ knowledgeRetrievalGate: 'off' }).knowledgeRetrievalGate, 'off');
  assert.equal(validateConfig({ knowledgeRetrievalGate: 'enforce' }).knowledgeRetrievalGate, 'enforce');
  assert.throws(
    () => validateConfig({ knowledgeRetrievalGate: 'warn' }),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'PLATFORM_CONFIG_INVALID'
      && error.message === 'knowledgeRetrievalGate',
  );
});

test('config knowledgeCaptureGate 默认 off、接受封闭枚举、拒绝其他值', () => {
  assert.equal(validateConfig({}).knowledgeCaptureGate, 'off');
  assert.equal(validateConfig({ knowledgeCaptureGate: 'observe' }).knowledgeCaptureGate, 'observe');
  assert.equal(validateConfig({ knowledgeCaptureGate: 'enforce' }).knowledgeCaptureGate, 'enforce');
  assert.throws(
    () => validateConfig({ knowledgeCaptureGate: 'warn' }),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'PLATFORM_CONFIG_INVALID'
      && error.message === 'knowledgeCaptureGate',
  );
});

interface GateCtx {
  root: string;
  service: PlatformControlService;
  runId: string;
  terminal: RunRecord;
}

interface LearningCall {
  principal: unknown;
  context: unknown;
  runId: string;
  options: unknown;
}

const setupGateRun = async (options: {
  gate: 'off' | 'observe' | 'enforce';
  captureGate?: 'off' | 'observe' | 'enforce';
  appId: string;
  defaultScenario: string;
  scenario: string;
  retrievalCalls?: (runId: string) => Promise<readonly unknown[]>;
  learningCasesByRun?: (
    principal: unknown,
    context: unknown,
    runId: string,
    options?: unknown,
  ) => Promise<readonly unknown[]>;
  runKnowledge?: { pluginId: string; projectId?: string; orgId?: string; region?: string };
  beforeDispatch?: (service: PlatformControlService, runId: string) => void;
}): Promise<GateCtx & { retrievalRequests: string[]; learningRequests: string[]; learningCalls: LearningCall[] }> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-hardening-gate-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new OutcomeExecutor(succeededOutcome), undefined, {
    requireArtifacts: false,
    knowledgeRetrievalGate: options.gate,
    knowledgeCaptureGate: options.captureGate ?? 'off',
  });
  service.registerApp(withDescriptor(draft(options.appId), { defaultScenario: options.defaultScenario }), operator);
  service.setDefaultRelease(options.appId, '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork({ projectId: 'SYN-001', appId: options.appId, appVersion: '1.0.0', title: '门禁' }, operator);
  const run = service.createWorkRun(work.workId, {}, operator, { scenario: options.scenario });
  if (options.runKnowledge !== undefined) {
    const knowledge = options.runKnowledge;
    mutateRunBody(service, run.runId, (record) => {
      (record as { knowledge?: unknown }).knowledge = {
        snapshotDigest: 'c'.repeat(64),
        total: 0,
        pluginId: knowledge.pluginId,
        ...(knowledge.projectId !== undefined ? { projectId: knowledge.projectId } : {}),
        ...(knowledge.orgId !== undefined ? { orgId: knowledge.orgId } : {}),
        ...(knowledge.region !== undefined ? { region: knowledge.region } : {}),
        boundAt: new Date().toISOString(),
      };
    });
  }
  if (options.beforeDispatch) options.beforeDispatch(service, run.runId);
  const retrievalRequests: string[] = [];
  const learningRequests: string[] = [];
  const learningCalls: LearningCall[] = [];
  if (options.retrievalCalls || options.learningCasesByRun) {
    const access: Record<string, unknown> = {};
    if (options.retrievalCalls) {
      const calls = options.retrievalCalls;
      access.retrievalCalls = async (runId: string) => {
        retrievalRequests.push(runId);
        return calls(runId);
      };
    }
    if (options.learningCasesByRun) {
      const cases = options.learningCasesByRun;
      access.learningCasesByRun = async (
        principal: unknown,
        context: unknown,
        runId: string,
        queryOptions?: unknown,
      ) => {
        learningRequests.push(runId);
        learningCalls.push({ principal, context, runId, options: queryOptions });
        return cases(principal, context, runId, queryOptions);
      };
    }
    service.setKnowledgeAccess(access as unknown as KnowledgeAccess);
  }
  await service.dispatchRun(run.runId, run.snapshot.revision, serviceActor);
  const terminal = await waitForTerminal(service, run.runId);
  return { root, service, runId: run.runId, terminal, retrievalRequests, learningRequests, learningCalls };
};

test('enforce 无检索记录 → RUN_KNOWLEDGE_RETRIEVAL_MISSING 失败收口', async () => {
  const ctx = await setupGateRun({
    gate: 'enforce', appId: 'ec.dvp', defaultScenario: 'dvp.produce', scenario: 'dvp.produce',
    retrievalCalls: async () => [],
  });
  try {
    assert.equal(ctx.terminal.snapshot.state, 'FAILED');
    assert.match(ctx.terminal.snapshot.reason ?? '', /^RUN_KNOWLEDGE_RETRIEVAL_MISSING/);
    assert.deepEqual(ctx.retrievalRequests, [ctx.runId]);
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('enforce 有检索记录 → 通过完成', async () => {
  const ctx = await setupGateRun({
    gate: 'enforce', appId: 'ec.dvp', defaultScenario: 'dvp.produce', scenario: 'dvp.produce',
    retrievalCalls: async () => [{
      callId: 'call-1', runId: 'any', roleId: 'clinical.dm', query: 'q', hits: 1, loaded: 1,
      createdAt: new Date().toISOString(),
    }],
  });
  try {
    assert.equal(ctx.terminal.snapshot.state, 'SUCCEEDED');
    assert.equal(ctx.terminal.snapshot.reason, undefined);
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('observe 无检索记录 → 不失败且写一条 RUN_KNOWLEDGE_RETRIEVAL_GATE 审计', async () => {
  const ctx = await setupGateRun({
    gate: 'observe', appId: 'ec.dvp', defaultScenario: 'dvp.produce', scenario: 'dvp.produce',
    retrievalCalls: async () => [],
  });
  try {
    assert.equal(ctx.terminal.snapshot.state, 'SUCCEEDED');
    const entries = ctx.service.audit(0, 100, operator).items.filter((entry) => entry.action === 'RUN_KNOWLEDGE_RETRIEVAL_GATE');
    assert.equal(entries.length, 1);
    const details = entries[0]?.details as Record<string, unknown>;
    assert.deepEqual(details, {
      runId: ctx.runId, scenarioId: 'dvp.produce', roleId: null, calls: 0, outcome: 'missing',
    });
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('知识检索查询出错 → enforce 失败码 RUN_KNOWLEDGE_RETRIEVAL_UNVERIFIED', async () => {
  const ctx = await setupGateRun({
    gate: 'enforce', appId: 'ec.dvp', defaultScenario: 'dvp.produce', scenario: 'dvp.produce',
    retrievalCalls: async () => { throw new Error('knowledge unreachable'); },
  });
  try {
    assert.equal(ctx.terminal.snapshot.state, 'FAILED');
    assert.match(ctx.terminal.snapshot.reason ?? '', /^RUN_KNOWLEDGE_RETRIEVAL_UNVERIFIED/);
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('observe 下知识检索查询出错只记审计 outcome=unverified，不失败', async () => {
  const ctx = await setupGateRun({
    gate: 'observe', appId: 'ec.dvp', defaultScenario: 'dvp.produce', scenario: 'dvp.produce',
    retrievalCalls: async () => { throw new Error('knowledge unreachable'); },
  });
  try {
    assert.equal(ctx.terminal.snapshot.state, 'SUCCEEDED');
    const entry = ctx.service.audit(0, 100, operator).items.find((item) => item.action === 'RUN_KNOWLEDGE_RETRIEVAL_GATE');
    assert.ok(entry);
    const details = entry.details as Record<string, unknown>;
    assert.equal(details.outcome, 'unverified');
    assert.equal(details.calls, null);
    assert.equal(details.runId, ctx.runId);
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('非生成类场景跳过门禁：不调用知识服务、不阻断完成', async () => {
  const ctx = await setupGateRun({
    gate: 'enforce', appId: 'ec.listing', defaultScenario: 'listing.produce', scenario: 'listing.produce',
    retrievalCalls: async () => { throw new Error('must not be called'); },
  });
  try {
    assert.equal(ctx.terminal.snapshot.state, 'SUCCEEDED');
    assert.deepEqual(ctx.retrievalRequests, []);
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('qc 角色跳过门禁：clinical.qc 不检查检索记录即通过', async () => {
  const ctx = await setupGateRun({
    gate: 'enforce', appId: 'ec.dvp', defaultScenario: 'dvp.produce', scenario: 'dvp.produce',
    retrievalCalls: async () => { throw new Error('must not be called'); },
    beforeDispatch: (service, runId) => {
      attachFormationContext(service, runId, {
        formationId: 'form-qc', planId: 'plan-qc', stepId: 'step-qc', roleId: 'clinical.qc', attempt: 1,
      });
    },
  });
  try {
    assert.equal(ctx.terminal.snapshot.state, 'SUCCEEDED');
    assert.deepEqual(ctx.retrievalRequests, []);
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('门禁适用性纯判定：非生成场景、qc 角色与 declared-none 均不适用', () => {
  assert.equal(isKnowledgeRetrievalGateApplicable({ runId: 'r', scenarioId: null, roleId: null, knowledgeDeclaredNone: false }), false);
  assert.equal(isKnowledgeRetrievalGateApplicable({ runId: 'r', scenarioId: 'listing.produce', roleId: null, knowledgeDeclaredNone: false }), false);
  assert.equal(isKnowledgeRetrievalGateApplicable({ runId: 'r', scenarioId: 'dvp.revise', roleId: 'clinical.qc', knowledgeDeclaredNone: false }), false);
  assert.equal(isKnowledgeRetrievalGateApplicable({ runId: 'r', scenarioId: 'edc.build', roleId: null, knowledgeDeclaredNone: true }), false);
  assert.equal(isKnowledgeRetrievalGateApplicable({ runId: 'r', scenarioId: 'edc.build', roleId: 'clinical.dbd', knowledgeDeclaredNone: false }), true);
  assert.equal(isKnowledgeRetrievalGateApplicable({ runId: 'r', scenarioId: 'dvp.produce', roleId: 'clinical.dm-programmer', knowledgeDeclaredNone: false, stepKind: 'integration' }), false);
  assert.equal(isKnowledgeRetrievalGateApplicable({ runId: 'r', scenarioId: 'dvp.produce', roleId: 'clinical.dm-programmer', knowledgeDeclaredNone: false, stepKind: 'integrate' }), false);
  assert.equal(isKnowledgeRetrievalGateApplicable({ runId: 'r', scenarioId: 'dvp.produce', roleId: 'clinical.dm-programmer', knowledgeDeclaredNone: false, stepKind: 'lead' }), true);
  const verdict = evaluateKnowledgeRetrievalGate('enforce',
    { runId: 'r', scenarioId: 'dvp.produce', roleId: null, knowledgeDeclaredNone: false },
    { ok: false, error: 'boom' });
  assert.equal(verdict.failureCode, 'RUN_KNOWLEDGE_RETRIEVAL_UNVERIFIED');
  assert.equal(knowledgeRetrievalSubjectOf({
    runId: 'r',
    knowledge: { declaration: 'declared-none' },
    context: { scenario: { id: 'dvp.produce', formation: 'coauthor', match: 'declared' } },
  } as unknown as RunRecord).knowledgeDeclaredNone, true);
});

test('队形视图每个步骤带 runId 与 lastReason，无 Run 或无原因时为 null', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-hardening-view-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), noopExecutor, undefined, { requireArtifacts: false });
  try {
    service.registerApp(draft('listing'), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '队形视图' }, operator);
    const store = probe(service).store;
    const now = new Date().toISOString();
    store.formationInsert(
      {
        formationId: 'form-view', workId: work.workId, runId: 'seed-run', scenarioId: 'listing.produce',
        formationKind: 'pipeline', planRevision: 1, state: 'RUNNING', createdAt: now, updatedAt: now,
        planId: 'plan-view', planVersion: 1, maxConcurrency: 2, degradable: '{}',
        degradations: '[]', resolutions: '[]', cancelRequested: 0,
      },
      [
        { formationId: 'form-view', stepId: 'step-a', roleId: 'role-a', kind: 'lead', dependsOn: [], position: 0, state: 'PENDING', attempts: 0, updatedAt: now },
        { formationId: 'form-view', stepId: 'step-b', roleId: 'role-b', kind: 'review', dependsOn: [], position: 1, state: 'PENDING', attempts: 0, updatedAt: now },
      ],
    );
    const run = service.createWorkRun(work.workId, {}, operator);
    attachFormationContext(service, run.runId, {
      formationId: 'form-view', planId: 'plan-view', stepId: 'step-a', roleId: 'role-a', attempt: 1,
    });
    service.fail(run.runId, run.snapshot.revision, 'SYNTHETIC_STEP_FAILURE', serviceActor);
    const view = service.getWorkFormation(work.workId, operator);
    const stepA = view.steps.find((step) => step.stepId === 'step-a');
    const stepB = view.steps.find((step) => step.stepId === 'step-b');
    assert.equal(stepA?.runId, run.runId);
    assert.equal(stepA?.lastReason, 'SYNTHETIC_STEP_FAILURE');
    assert.equal(stepB?.runId, null);
    assert.equal(stepB?.lastReason, null);
  } finally {
    await teardown(root, service);
  }
});

test('POST /api/runs/:runId/rebind 强制重绑并恢复派发死信，返回 {ok, runId, state}', async () => {
  const ctx = await setupKnowledge([900_000, 900_000]);
  let api: RunningWorkbenchApi | undefined;
  try {
    const runId = await createBoundRun(ctx);
    const store = probe(ctx.service).store;
    const message = store.outboxForRun(runId);
    assert.ok(message, '绑定写回应落派发 outbox');
    store.transaction(() => {
      store.db.prepare('UPDATE outbox_messages SET attempts=3 WHERE message_id=?').run(message.messageId);
      store.outboxDeadLetter(message.messageId, 'RUN_KNOWLEDGE_BINDING_EXPIRED: synthetic');
    });
    assert.equal(store.outboxGet(message.messageId)?.state, 'DEAD');
    api = await startWorkbenchServer({ service: ctx.service, authenticate: () => serviceActor });
    const response = await fetch(`${api.url}/api/runs/${runId}/rebind`, { method: 'POST' });
    const body = await response.json() as { ok?: unknown; runId?: unknown; state?: unknown };
    assert.equal(response.status, 200);
    assert.deepEqual(body, { ok: true, runId, state: 'QUEUED' });
    const refreshCalls = ctx.binder.calls.filter((call) => call.request.idempotencyKey === `bind:refresh:${runId}:1`);
    assert.equal(refreshCalls.length, 1);
    assert.equal(runKnowledgeOf(ctx.service.getRun(runId, operator))?.bindId, 'bind-2');
    const recovered = store.outboxGet(message.messageId);
    assert.equal(recovered?.state, 'PENDING');
    assert.equal(recovered?.attempts, 0);
    // 同一派发尝试序号再次手动重绑：绑定仍有效（距过期超过 60 秒），幂等短路不再调用绑定器，路由不返回 ok。
    const again = await fetch(`${api.url}/api/runs/${runId}/rebind`, { method: 'POST' });
    assert.equal(again.status, 400);
    const againBody = await again.json() as { ok?: unknown; code?: unknown };
    assert.equal(againBody.ok, false);
    assert.equal(againBody.code, 'RUN_KNOWLEDGE_BINDING_INVALID');
    assert.equal(
      ctx.binder.calls.filter((call) => call.request.idempotencyKey === `bind:refresh:${runId}:1`).length,
      1,
    );
  } finally {
    if (api !== undefined) await api.close();
    await teardown(ctx.root, ctx.service);
  }
});

test('refreshKey 已写且绑定过期时再次派发重新调用绑定器并成功派发', async () => {
  const ctx = await setupKnowledge([900_000, 900_000, 900_000]);
  try {
    const runId = await createBoundRun(ctx);
    await ctx.service.rebindRunKnowledge(runId, serviceActor);
    assert.equal(runKnowledgeOf(ctx.service.getRun(runId, operator))?.bindId, 'bind-2');
    assert.equal(
      ctx.binder.calls.filter((call) => call.request.idempotencyKey === `bind:refresh:${runId}:1`).length,
      1,
    );
    expireRunBinding(ctx, runId);
    const current = ctx.service.getRun(runId, operator);
    const dispatched = await ctx.service.dispatchRun(runId, current.snapshot.revision, serviceActor);
    assert.equal(dispatched.snapshot.state, 'STARTING');
    const refreshCalls = ctx.binder.calls.filter((call) => call.request.idempotencyKey === `bind:refresh:${runId}:1`);
    assert.equal(refreshCalls.length, 2, 'refreshKey 已写但绑定过期，必须重新调用绑定器');
    const knowledge = runKnowledgeOf(ctx.service.getRun(runId, operator)) as
      | { bindId?: string; refreshKey?: string } | undefined;
    assert.equal(knowledge?.bindId, 'bind-3');
    assert.equal(knowledge?.refreshKey, `bind:refresh:${runId}:1`);
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('手动 rebind 在 refreshKey 已写且绑定过期时仍调用绑定器', async () => {
  const ctx = await setupKnowledge([900_000, 900_000, 900_000]);
  try {
    const runId = await createBoundRun(ctx);
    await ctx.service.rebindRunKnowledge(runId, serviceActor);
    expireRunBinding(ctx, runId);
    const result = await ctx.service.rebindRunKnowledge(runId, serviceActor);
    assert.equal(result.ok, true);
    const refreshCalls = ctx.binder.calls.filter((call) => call.request.idempotencyKey === `bind:refresh:${runId}:1`);
    assert.equal(refreshCalls.length, 2);
    assert.equal(runKnowledgeOf(ctx.service.getRun(runId, operator))?.bindId, 'bind-3');
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('enforce 下 integrate 步骤 Run 零检索不被判失败，lead 步骤同样情况判失败', async () => {
  const integrate = await setupGateRun({
    gate: 'enforce', appId: 'ec.dvp', defaultScenario: 'dvp.produce', scenario: 'dvp.produce',
    retrievalCalls: async () => [],
    beforeDispatch: (service, runId) => attachFormationStep(service, runId, 'integration'),
  });
  try {
    assert.equal(integrate.terminal.snapshot.state, 'SUCCEEDED');
    assert.deepEqual(integrate.retrievalRequests, []);
  } finally {
    await teardown(integrate.root, integrate.service);
  }
  const lead = await setupGateRun({
    gate: 'enforce', appId: 'ec.dvp', defaultScenario: 'dvp.produce', scenario: 'dvp.produce',
    retrievalCalls: async () => [],
    beforeDispatch: (service, runId) => attachFormationStep(service, runId, 'lead'),
  });
  try {
    assert.equal(lead.terminal.snapshot.state, 'FAILED');
    assert.match(lead.terminal.snapshot.reason ?? '', /^RUN_KNOWLEDGE_RETRIEVAL_MISSING/);
    assert.deepEqual(lead.retrievalRequests, [lead.runId]);
  } finally {
    await teardown(lead.root, lead.service);
  }
});

test('enforce 判失败写审计并在结果落库前收口：不调 runSetResult 与 recordArtifacts', async () => {
  let setResultCalls = 0;
  let artifactCalls = 0;
  const ctx = await setupGateRun({
    gate: 'enforce', appId: 'ec.dvp', defaultScenario: 'dvp.produce', scenario: 'dvp.produce',
    retrievalCalls: async () => [],
    beforeDispatch: (service) => {
      const store = probe(service).store;
      const originalSetResult = store.runSetResult.bind(store);
      store.runSetResult = ((...args: Parameters<PlatformStore['runSetResult']>) => {
        setResultCalls++;
        return originalSetResult(...args);
      }) as PlatformStore['runSetResult'];
      const holder = service as unknown as {
        recordArtifacts: (...args: unknown[]) => Promise<unknown[]>;
      };
      const originalRecordArtifacts = holder.recordArtifacts.bind(service);
      holder.recordArtifacts = async (...args: unknown[]) => {
        artifactCalls++;
        return originalRecordArtifacts(...args);
      };
    },
  });
  try {
    assert.equal(ctx.terminal.snapshot.state, 'FAILED');
    assert.match(ctx.terminal.snapshot.reason ?? '', /^RUN_KNOWLEDGE_RETRIEVAL_MISSING/);
    assert.equal(setResultCalls, 0);
    assert.equal(artifactCalls, 0);
    const entries = ctx.service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'RUN_KNOWLEDGE_RETRIEVAL_GATE');
    assert.equal(entries.length, 1);
    const details = entries[0]?.details as Record<string, unknown>;
    assert.equal(details.verdict, 'missing');
    assert.equal(details.failureCode, 'RUN_KNOWLEDGE_RETRIEVAL_MISSING');
    assert.equal(details.outcome, 'missing');
    assert.equal(details.calls, 0);
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

const distillKnowledge = { pluginId: 'kn-p', projectId: 'SYN-001', orgId: 'ORG', region: 'CN' };

test('学习类供稿 enforce 无沉淀回执 → RUN_KNOWLEDGE_CAPTURE_MISSING 失败收口', async () => {
  const ctx = await setupGateRun({
    gate: 'off', captureGate: 'enforce',
    appId: 'ec.dvp', defaultScenario: 'dvp.distill', scenario: 'dvp.distill',
    runKnowledge: distillKnowledge,
    learningCasesByRun: async () => [],
    beforeDispatch: (service, runId) => attachFormationStep(service, runId, 'contribution'),
  });
  try {
    assert.equal(ctx.terminal.snapshot.state, 'FAILED');
    assert.match(ctx.terminal.snapshot.reason ?? '', /^RUN_KNOWLEDGE_CAPTURE_MISSING:/);
    assert.deepEqual(ctx.learningRequests, [ctx.runId]);
    const entry = ctx.service.audit(0, 100, operator).items
      .find((item) => item.action === 'RUN_KNOWLEDGE_CAPTURE_GATE');
    assert.ok(entry);
    const details = entry.details as Record<string, unknown>;
    assert.equal(details.failureCode, 'RUN_KNOWLEDGE_CAPTURE_MISSING');
    assert.equal(details.outcome, 'missing');
    assert.equal(details.captures, 0);
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('学习类供稿 observe 无沉淀回执 → 不失败且写一条 RUN_KNOWLEDGE_CAPTURE_GATE 审计', async () => {
  const ctx = await setupGateRun({
    gate: 'off', captureGate: 'observe',
    appId: 'ec.dvp', defaultScenario: 'dvp.distill', scenario: 'dvp.distill',
    runKnowledge: distillKnowledge,
    learningCasesByRun: async () => [],
    beforeDispatch: (service, runId) => attachFormationStep(service, runId, 'contribution'),
  });
  try {
    assert.equal(ctx.terminal.snapshot.state, 'SUCCEEDED');
    const entries = ctx.service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'RUN_KNOWLEDGE_CAPTURE_GATE');
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0]?.details, {
      runId: ctx.runId, scenarioId: 'dvp.distill', roleId: 'clinical.dm-programmer', captures: 0, outcome: 'missing',
    });
    assert.deepEqual(ctx.learningCalls, [{
      principal: { actorId: 'service:platform-control', kind: 'service', orgId: 'ORG', region: 'CN' },
      context: { pluginId: 'kn-p', projectId: 'SYN-001', orgId: 'ORG', region: 'CN' },
      runId: ctx.runId,
      options: { status: 'PROPOSED' },
    }]);
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('学习类供稿 enforce 有沉淀回执 → 通过完成', async () => {
  const ctx = await setupGateRun({
    gate: 'off', captureGate: 'enforce',
    appId: 'ec.dvp', defaultScenario: 'dvp.distill', scenario: 'dvp.distill',
    runKnowledge: distillKnowledge,
    learningCasesByRun: async () => [{ caseId: 'case-1', status: 'PROPOSED' }],
    beforeDispatch: (service, runId) => attachFormationStep(service, runId, 'contribution'),
  });
  try {
    assert.equal(ctx.terminal.snapshot.state, 'SUCCEEDED');
    assert.equal(ctx.terminal.snapshot.reason, undefined);
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('学习个案回执查询出错 → enforce 失败码 RUN_KNOWLEDGE_CAPTURE_UNVERIFIED', async () => {
  const ctx = await setupGateRun({
    gate: 'off', captureGate: 'enforce',
    appId: 'ec.dvp', defaultScenario: 'dvp.distill', scenario: 'dvp.distill',
    runKnowledge: distillKnowledge,
    learningCasesByRun: async () => { throw new Error('knowledge unreachable'); },
    beforeDispatch: (service, runId) => attachFormationStep(service, runId, 'contribution'),
  });
  try {
    assert.equal(ctx.terminal.snapshot.state, 'FAILED');
    assert.match(ctx.terminal.snapshot.reason ?? '', /^RUN_KNOWLEDGE_CAPTURE_UNVERIFIED:/);
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});

test('学习类非供稿步骤跳过沉淀门禁：不调用知识服务、不阻断完成', async () => {
  const ctx = await setupGateRun({
    gate: 'off', captureGate: 'enforce',
    appId: 'ec.dvp', defaultScenario: 'dvp.distill', scenario: 'dvp.distill',
    runKnowledge: distillKnowledge,
    learningCasesByRun: async () => { throw new Error('must not be called'); },
    beforeDispatch: (service, runId) => attachFormationStep(service, runId, 'lead'),
  });
  try {
    assert.equal(ctx.terminal.snapshot.state, 'SUCCEEDED');
    assert.deepEqual(ctx.learningRequests, []);
  } finally {
    await teardown(ctx.root, ctx.service);
  }
});
