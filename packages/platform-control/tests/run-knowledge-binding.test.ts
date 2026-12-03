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
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:d14-knowledge', kind: 'operator' };
const serviceActor: Principal = { actorId: 'service:d14', kind: 'service' };
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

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
  options: { binder?: RunKnowledgeBinder } = {},
): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-d14-knowledge-'));
  const knowledge = new KnowledgeService(join(root, 'knowledge.sqlite'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor());
  service.setKnowledgeScope({ mode: 'local' });
  service.setKnowledgeBindingPolicy(policy);
  if (options.binder) service.setKnowledgeBinder(options.binder);
  service.registerApp(knowledgeDraft(), operator);
  service.setDefaultRelease('kn-app', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork({ projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 'D14' }, operator);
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
    const bound = runKnowledgeOf(run);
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

    const dispatched = await ctx.service.dispatchRun(run.runId, run.snapshot.revision, serviceActor);
    assert.equal(dispatched.snapshot.state, 'STARTING');
    const actions = ctx.service.audit(0, 100, operator).items.map((entry) => entry.action);
    assert.ok(actions.includes('RUN_KNOWLEDGE_BOUND'), 'binding facts are audited at creation');
    assert.ok(actions.includes('RUN_KNOWLEDGE_BINDING_REVALIDATED'), 'dispatch re-check is audited');
  } finally {
    await teardown(ctx);
  }
});

test('D14: a service deployment without a synchronous binder refuses knowledge apps (no file fallback)', async () => {
  const ctx = await setup('service');
  try {
    assert.throws(
      () => ctx.service.createWorkRun(ctx.workId, {}, operator),
      isPlatformError('RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE'),
    );
  } finally {
    await teardown(ctx);
  }
});

test('D14: an unconfigured deployment refuses knowledge apps with RUN_KNOWLEDGE_BINDING_MISSING', async () => {
  const ctx = await setup('unconfigured');
  try {
    assert.throws(
      () => ctx.service.createWorkRun(ctx.workId, {}, operator),
      isPlatformError('RUN_KNOWLEDGE_BINDING_MISSING'),
    );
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

test('D14: an expired binding is refused at creation', async () => {
  const ctx = await setup('service', {
    binder: { bind: () => binding({ validUntil: new Date(Date.now() - 1000).toISOString() }) },
  });
  try {
    assert.throws(
      () => ctx.service.createWorkRun(ctx.workId, {}, operator),
      isPlatformError('RUN_KNOWLEDGE_BINDING_EXPIRED'),
    );
  } finally {
    await teardown(ctx);
  }
});

test('D14: a binding for another project is refused instead of being attached', async () => {
  const ctx = await setup('service', {
    binder: { bind: () => binding({ projectId: 'OTHER-1' }) },
  });
  try {
    assert.throws(
      () => ctx.service.createWorkRun(ctx.workId, {}, operator),
      isPlatformError('RUN_KNOWLEDGE_BINDING_INVALID'),
    );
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
    await assert.rejects(
      () => ctx.service.dispatchRun(run.runId, run.snapshot.revision, serviceActor),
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
    const bound = runKnowledgeOf(run);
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
    assert.throws(
      () => ctx.service.createWorkRun(ctx.workId, {}, operator),
      isPlatformError('RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE'),
    );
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