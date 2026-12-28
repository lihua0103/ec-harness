/** WP2/WP4 regression: trusted knowledge tenant scope at Run creation, and the shared
 *  bootstrap that keeps the HTTP and Cordis entries identical on assembly, reconcile and
 *  scheduler semantics. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { captureSyntheticSeed } from './synthetic-seed.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import { configureControlService, startControlRuntime } from '../src/bootstrap.js';
import { digest } from '@ec-clinical/platform-knowledge/schema';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import { createApprovedAbstractionChecker, type SafeSeed } from '@ec-clinical/platform-knowledge/safety';
import type { Config } from '../src/config.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';
import { requireIsolatedPg } from './isolated-pg-config.js';

const validatorPrincipal = { actorId: 'exec:bootstrap-suite', kind: 'validator' as const };
const operator = (orgId?: string, region?: string): Principal => ({
  actorId: 'session:bootstrap',
  kind: 'operator',
  ...(orgId !== undefined ? { orgId } : {}),
  ...(region !== undefined ? { region } : {}),
});
const serviceActor: Principal = { actorId: 'service:bootstrap', kind: 'service' };

const safeSeed = (id: string): SafeSeed => ({
  knowledgeId: id,
  topics: ['row-logic'],
  cardMeta: null,
  abstraction: {
    applicability: ['Bootstrap tenant-scope synthetic fixture'],
    method: 'Mark each synthetic duplicate member by an explicit key without filtering other rows.',
    validationStrategy: 'narrow claim',
    limitations: ['Synthetic only; no project or clinical claim.'],
    syntheticCases: [{ input: 'A,A,B', expected: 'true,true,false' }],
    version: '1.0.0',
  },
});

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

// PG 契约（2026-12-13）：知识门面库由 KnowledgeService(路径派生) 建库灌 schema，基础集群解析与
// platform-knowledge pg/bootstrap.ts 一致；控制面快照源按同一集群 URL + 同一派生规则命中同一库。
// 基址只认隔离守卫校验过的本轮实例（缺本轮标志或不一致在模块加载时直接抛错，绝无共享回退）。
const knowledgePgUrl = requireIsolatedPg().url;

/** A synthetic draft that declares a knowledge domain, so Run creation must demand a scope. */
function knowledgeDraft(id = 'kn-app'): ReturnType<typeof draft> {
  const base = draft(id);
  return { ...base, descriptor: { ...base.descriptor, knowledgePluginId: 'kn-p' } };
}

class IdleExecutor implements RunExecutor {
  readonly kind = 'idle';
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    return {
      launchId: input.launchId ?? 'launch-idle',
      fencingToken: input.fencingToken ?? 1,
      process: { pid: process.pid, identity: 'test-instance', mode: 'in-process' },
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

interface Ctx {
  root: string;
  knowledgePath: string;
  service: PlatformControlService;
  knowledge: KnowledgeService;
}

/** One knowledge store with one ACTIVE record per org (same plugin/project), and a control
 *  service whose knowledge wiring comes exclusively from the shared bootstrap. */
const setup = async (config: Config = {}, executor?: RunExecutor): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-bootstrap-'));
  const knowledgePath = join(root, 'platform', 'knowledge.sqlite');
  const knowledge = new KnowledgeService(knowledgePath, {
    safetyChecker: createApprovedAbstractionChecker([{
      abstraction: safeSeed('synthetic').abstraction,
      topics: safeSeed('synthetic').topics,
    }]),
  });
  const activate = async (id: string, orgId: string, region: string) => {
    const context = { pluginId: 'kn-p', orgId, region };
    const captured = captureSyntheticSeed(knowledge, context, safeSeed(id));
    // SafeSeed capture always derives at least the validationStrategy claim; the record type
    // keeps it optional for historical rows, so narrow here instead of spreading `undefined`.
    assert.ok(captured.claims?.length, 'capture must expose the abstraction claim');
    knowledge.registerValidator('kn-p', {
      id: `suite-${orgId}`, version: '1', knowledgeIds: [id],
      coverage: [{ knowledgeId: id, candidateDigest: captured.contentDigest, claims: [...captured.claims] }],
      cases: [
        { id: 'pos', group: 'positive', input: 1, expected: 1 },
        { id: 'neg', group: 'negative', input: 2, expected: 2 },
        { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
      ],
      execute: async (_r, c) => c.input,
    });
    const receipt = await knowledge.validate(context, id, captured.revision, `suite-${orgId}`, validatorPrincipal);
    assert.equal(receipt.state, 'ACTIVE');
  };
  await activate('acme.method', 'acme', 'eu');
  await activate('other.method', 'other', 'eu');
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor ?? null);
  // The fixture store is always the wired knowledge store; binding only reads knowledge-declaring apps.
  configureControlService(service, { ...config, knowledgeStorePath: knowledgePath, knowledgePgUrl });
  if (!config.knowledgeServiceUrl) service.setKnowledgeBindingPolicy('development-double');
  service.registerApp(knowledgeDraft(), operator());
  service.setDefaultRelease('kn-app', '1.0.0', { expectedRevision: null }, operator());
  return { root, knowledgePath, service, knowledge };
};

const teardown = async (ctx: Ctx) => {
  ctx.service.close();
  ctx.knowledge.close();
  await rm(ctx.root, { recursive: true, force: true });
};

test('hybrid assembly: HTTP + PG still waits for the authoritative command', async () => {
  const ctx = await setup({ knowledgeServiceUrl: 'http://127.0.0.1:4310' });
  try {
    const work = ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 't' },
      operator(),
    );
    const run = ctx.service.createWorkRun(work.workId, {}, operator());
    assert.equal(ctx.service.knowledgeBindingPolicyOf(), 'service');
    assert.equal(run.knowledge, undefined);
    assert.equal(ctx.service.runBindingPending(run.runId), true);
    assert.equal((await ctx.service.processRunCommands(serviceActor)).retried, 1, '缺服务身份保留待办，不读 PG 替代');
  } finally {
    await teardown(ctx);
  }
});

test('service-only assembly defers run binding to the command queue (D14 async)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-bootstrap-'));
  const knowledgePath = join(root, 'platform', 'knowledge.sqlite');
  const knowledge = new KnowledgeService(knowledgePath, {});
  const service = new PlatformControlService(join(root, 'control.sqlite'), new IdleExecutor());
  try {
    // service-only 部署形态 = 部署未声明知识 PG 基座；测试环境常驻的 KNOWLEDGE_PG_URL/
    // EC_CLINICAL_PG_URL 在本用例内摘除，configure 完即恢复。
    const previousKnowledgeUrl = process.env.KNOWLEDGE_PG_URL;
    const previousClinicalUrl = process.env.EC_CLINICAL_PG_URL;
    delete process.env.KNOWLEDGE_PG_URL;
    delete process.env.EC_CLINICAL_PG_URL;
    configureControlService(service, { knowledgeServiceUrl: 'http://127.0.0.1:4310' });
    if (previousKnowledgeUrl !== undefined) process.env.KNOWLEDGE_PG_URL = previousKnowledgeUrl;
    if (previousClinicalUrl !== undefined) process.env.EC_CLINICAL_PG_URL = previousClinicalUrl;
    service.registerApp(knowledgeDraft(), operator());
    service.setDefaultRelease('kn-app', '1.0.0', { expectedRevision: null }, operator());
    const work = service.createWork(
      { projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 't' },
      operator(),
    );
    const run = service.createWorkRun(work.workId, {}, operator());
    assert.equal(run.snapshot.state, 'QUEUED', '创建成功，绑定交给命令');
    assert.equal(run.knowledge, undefined, '绑定未写回前 Run 不带知识');
    assert.equal(service.runBindingPending(run.runId), true, '绑定命令仍未决');
    const tick = await service.processRunCommands(serviceActor);
    assert.equal(tick.retried, 1, '没有服务身份：命令按服务不可用重试，不触碰绑定服务');
    assert.equal(service.getRun(run.runId, operator()).snapshot.state, 'QUEUED');
  } finally {
    service.close();
    knowledge.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('enterprise scope missing at run creation fails diagnosably instead of binding cross-tenant records', async () => {  const ctx = await setup({ knowledgeScope: { mode: 'enterprise' } });
  try {
    const work = ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 't' },
      operator(),
    );
    assert.throws(
      () => ctx.service.createWorkRun(work.workId, {}, operator()),
      isPlatformError('KNOWLEDGE_SCOPE_UNAVAILABLE'),
    );
  } finally {
    await teardown(ctx);
  }
});

test('a principal claiming another org than the deployment ceiling is refused as escalation', async () => {
  const ctx = await setup({ knowledgeScope: { mode: 'enterprise', orgId: 'acme', region: 'eu' } });
  try {
    const work = ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 't' },
      operator(),
    );
    assert.throws(
      () => ctx.service.createWorkRun(work.workId, {}, operator('other')),
      isPlatformError('KNOWLEDGE_SCOPE_ESCALATION'),
    );
  } finally {
    await teardown(ctx);
  }
});

test('a trusted enterprise scope binds only its org/region records into the Run snapshot', async () => {
  const ctx = await setup({ knowledgeScope: { mode: 'enterprise', orgId: 'acme', region: 'eu' } });
  try {
    const work = ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 't' },
      operator(),
    );
    const run = ctx.service.createWorkRun(work.workId, {}, operator());
    const bound = run.knowledge;
    assert.ok(bound, 'knowledge-declaring app must bind a snapshot');
    assert.equal(bound.orgId, 'acme');
    assert.equal(bound.region, 'eu');
    assert.equal(bound.total, 1, 'the other org record must be filtered out of the binding');
    assert.deepEqual(bound.records?.map((r) => r.knowledgeId), ['acme.method']);
    // 文件版快照只读口已随知识库 SQLite 快照面删除：按同一公式对绑定携带的修订集合复算摘要。
    assert.equal(
      bound.snapshotDigest,
      digest({ context: { pluginId: 'kn-p', projectId: 'SYN-001', orgId: 'acme', region: 'eu' }, records: bound.records ?? [] }),
      'binding digest must be recomputable from the store',
    );
  } finally {
    await teardown(ctx);
  }
});

test('local mode keeps the explicit standalone binding without tenant claims', async () => {
  const ctx = await setup();
  try {
    const work = ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 't' },
      operator('acme'),
    );
    const run = ctx.service.createWorkRun(work.workId, {}, operator('acme'));
    const bound = run.knowledge;
    assert.ok(bound);
    assert.equal(bound.orgId, undefined, 'local mode must not guess a tenant');
    assert.equal(bound.region, undefined);
    assert.equal(bound.total, 2, 'standalone mode sees the whole local store');
  } finally {
    await teardown(ctx);
  }
});

test('an app without a knowledge domain never demands the enterprise scope', async () => {
  const ctx = await setup({ knowledgeScope: { mode: 'enterprise' } });
  try {
    ctx.service.registerApp(draft('plain-app'), operator());
    ctx.service.setDefaultRelease('plain-app', '1.0.0', { expectedRevision: null }, operator());
    const work = ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'plain-app', appVersion: '1.0.0', title: 't' },
      operator(),
    );
    const run = ctx.service.createWorkRun(work.workId, {}, operator());
    assert.equal(run.knowledge, undefined);
  } finally {
    await teardown(ctx);
  }
});

test('an enterprise deployment still binds its org to a no-knowledge-domain run without demanding a scope', async () => {
  const ctx = await setup({ knowledgeScope: { mode: 'enterprise', orgId: 'acme' } });
  try {
    ctx.service.registerApp(draft('plain-app'), operator());
    ctx.service.setDefaultRelease('plain-app', '1.0.0', { expectedRevision: null }, operator());
    const work = ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'plain-app', appVersion: '1.0.0', title: 't' },
      operator('acme'),
    );
    const run = ctx.service.createWorkRun(work.workId, {}, operator('acme'));
    assert.equal(run.knowledge, undefined);
  } finally {
    await teardown(ctx);
  }
});

test('a no-knowledge-domain run is refused as escalation when the principal claims another org than the deployment', async () => {
  const ctx = await setup({ knowledgeScope: { mode: 'enterprise', orgId: 'acme' } });
  try {
    ctx.service.registerApp(draft('plain-app'), operator());
    ctx.service.setDefaultRelease('plain-app', '1.0.0', { expectedRevision: null }, operator());
    const work = ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'plain-app', appVersion: '1.0.0', title: 't' },
      operator(),
    );
    assert.throws(
      () => ctx.service.createWorkRun(work.workId, {}, operator('other')),
      isPlatformError('KNOWLEDGE_SCOPE_ESCALATION'),
    );
  } finally {
    await teardown(ctx);
  }
});

test('startup reconciliation completes without a scheduler, and a worker-less runtime starts zero loops', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-bootstrap-reconcile-'));
  const path = join(root, 'control.sqlite');
  try {
    let runId = '';
    {
      const service = new PlatformControlService(path, new IdleExecutor());
      service.registerApp(draft('plain2'), operator());
      const run = service.createRun('plain2', '1.0.0', {}, operator());
      await service.dispatchRun(run.runId, run.snapshot.revision, serviceActor);
      runId = run.runId;
      service.close();
    }
    const reopened = new PlatformControlService(path);
    try {
      const runtime = startControlRuntime(reopened, { reconcileOnStartup: true });
      try {
        assert.equal(runtime.schedulerStarted, false, 'worker-less config must start zero dispatch loops');
        assert.equal(reopened.getRun(runId, operator()).snapshot.state, 'UNKNOWN');
      } finally {
        runtime.stop();
      }
    } finally {
      reopened.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a worker-configured runtime assembles its scheduler and stops it idempotently', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-bootstrap-sched-'));
  try {
    const config = {
      worker: {
        profile: 'test/profile',
        dshHome: root,
        workspace: root,
        runtimeBundleDigest: 'b'.repeat(64),
        osDomainPolicy: 'development-double' as const,
      },
      scheduler: { enabled: true, intervalMs: 3_600_000 },
    };
    const service = new PlatformControlService(join(root, 'control.sqlite'), null);
    try {
      const runtime = startControlRuntime(service, config);
      try {
        assert.equal(runtime.schedulerStarted, true);
      } finally {
        runtime.stop();
        runtime.stop();
      }
    } finally {
      service.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
