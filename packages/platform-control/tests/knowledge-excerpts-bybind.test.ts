/** 派发预取按绑定引用直读（方案 A）：摘要预取早于 worker 侧 Run↔知识关联登记，控制面凭派发时
 *  已核验的绑定引用（bindId/摘要素）经 readPinnedByBind 直读固定快照；错误码透出后降级审计记
 *  真实 reason 而非 KNOWLEDGE_EXCERPTS_UNAVAILABLE；访问面未实现 byBind 时回落 readPinned。
 *  全部合成夹具（无真实项目/患者数据）。 */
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
  type RunLaunch,
} from '../src/service.js';
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import type { Principal } from '../src/policy.js';
import type { RunRecord } from '../src/store.js';
import { draft, provider } from './helpers.js';

const digestOf = (char: string) => char.repeat(64);
const bound = (knowledgeId: string, revision: number, contentDigest: string) => ({ knowledgeId, revision, contentDigest });

const activeRecord = (over: Record<string, unknown> = {}) => ({
  knowledgeId: 'kn-1',
  revision: 1,
  contentDigest: digestOf('1'),
  state: 'ACTIVE',
  title: '通用经验',
  problemSignal: '信号',
  cause: '原因',
  method: '方法',
  scenarios: ['dvp.produce'],
  edc: ['rave'],
  topics: ['dvp'],
  preconditions: ['方案基线已确认'],
  notApplicable: ['非本访视表单'],
  claims: ['声明一'],
  ...over,
});

class CaptureExecutor implements RunExecutor {
  readonly kind = 'capture';
  readonly captured: RunRecord[] = [];
  async dispatch(input: { run: RunRecord; launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    this.captured.push(input.run);
    return { launchId: input.launchId ?? 'launch-capture', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const enterprise: Principal = { actorId: 'user:ex', kind: 'operator', orgId: 'acme', region: 'eu' };
const serviceActor: Principal = { actorId: 'service:ex', kind: 'service' };

const bindingOf = (over: Record<string, unknown> = {}) => ({
  bindId: 'bind-0001',
  bindDigest: digestOf('d'),
  bindingEpoch: 1,
  snapshotDigest: digestOf('e'),
  total: 4,
  issuedAt: new Date().toISOString(),
  validUntil: new Date(Date.now() + 900_000).toISOString(),
  pluginId: 'kn-p',
  projectId: 'SYN-001',
  scope: {
    pluginId: 'kn-p', projectId: 'SYN-001', orgId: 'acme', region: 'eu',
    scenario: 'dvp.produce', edc: 'rave',
  },
  declaration: 'consumes' as const,
  records: [
    bound('kn-1', 1, digestOf('1')),
    bound('kn-2', 2, digestOf('2')),
    bound('kn-3', 3, digestOf('3')),
    bound('kn-4', 4, digestOf('4')),
  ],
  ...over,
});

const knowledgeDraft = () => {
  const base = draft('ec.dvp');
  return {
    ...base,
    requiredCapabilities: [{ capabilityId: 'kn', version: '1.0.0' }],
    providers: [{
      ...provider('kn', '1.0.0'),
      pluginId: 'plugin-kn',
    }],
    descriptor: { ...base.descriptor, knowledgePluginId: 'kn-p' },
  };
};

/** 同 knowledge-excerpts rig，但访问面由用例给定（按绑定引用直读的假件）。 */
const rig = async (access: KnowledgeAccess, binding?: Record<string, unknown>) => {
  const root = await mkdtemp(join(tmpdir(), 'kn-excerpt-bybind-'));
  const executor = new CaptureExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor);
  service.setKnowledgeScope({ mode: 'enterprise', orgId: 'acme', region: 'eu' });
  service.setKnowledgeBindingPolicy('service');
  service.setServiceIdentity({
    subjectService: 'control-plane',
    audience: 'knowledge-service',
    keyId: 'key-1',
    delegation: { subject: 'operator-1', kind: 'operator' },
  });
  const binder: RunKnowledgeBinder = {
    bind: () => bindingOf(binding),
    revalidate: () => ({ valid: true }),
  };
  service.setKnowledgeBinder(binder);
  service.setKnowledgeAccess(access);
  const app = service.registerApp(knowledgeDraft(), enterprise);
  service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, enterprise);
  const work = service.createWork({ projectId: 'SYN-001', appId: 'ec.dvp', appVersion: '1.0.0', title: '摘要预取' }, enterprise);
  const run = service.createWorkRun(work.workId, { goal: '合成任务' }, enterprise, { scenario: 'dvp.produce' });
  await service.processRunCommands(serviceActor);
  return { root, service, executor, app, workId: work.workId, runId: run.runId };
};

const byBindItems = (offset = 0) => offset === 0
  ? {
      items: [
        activeRecord({
          knowledgeId: 'kn-1', revision: 1, contentDigest: digestOf('1'),
          title: '当前上下文匹配经验', edc: ['rave'], scenarios: ['dvp.produce'], projectId: 'SYN-001',
        }),
        activeRecord({ knowledgeId: 'kn-3', revision: 3, contentDigest: digestOf('3'), title: '其他 EDC/分期经验' }),
      ],
      nextOffset: null,
    }
  : { items: [], nextOffset: null };

test('t1 时序正例：派发预取按 bindId 直读固定快照完成注入（不触 readPinned，审计无 DEGRADED）', async () => {
  const byBindCalls: Array<Record<string, unknown>> = [];
  const readPinnedCalls: unknown[] = [];
  const access = {
    bound: false,
    // 普通函数 + this 标记：守护方法引用必须以 access 为接收者调用（裸调用丢 this 即失败）。
    readPinnedByBind: async function (this: { bound: boolean }, _principal: unknown, input: Record<string, unknown>) {
      this.bound = true;
      byBindCalls.push({ ...input });
      return byBindItems(Number(input.offset ?? 0));
    },
    readPinned: async (): Promise<never> => {
      readPinnedCalls.push({});
      throw new Error('KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED');
    },
  } as unknown as KnowledgeAccess;
  const ctx = await rig(access);
  try {
    const before = ctx.service.getRun(ctx.runId, enterprise);
    const dispatched = await ctx.service.dispatchRun(ctx.runId, before.snapshot.revision, serviceActor);
    assert.equal(dispatched.snapshot.state, 'STARTING');
    assert.equal(ctx.executor.captured.length, 1);
    const captured = ctx.executor.captured[0];
    const excerpts = captured.knowledge?.excerpts ?? [];
    assert.deepEqual(excerpts.map((item) => item.knowledgeId), ['kn-1', 'kn-3'], '绑定内 ACTIVE 条目完成注入');
    assert.equal(readPinnedCalls.length, 0, '绑定引用在场时不回落 readPinned');
    assert.equal(byBindCalls.length, 1, '按绑定引用分页一次读全');
    const call = byBindCalls[0];
    assert.equal(call.runId, ctx.runId);
    assert.equal(call.bindId, 'bind-0001');
    assert.equal(call.bindDigest, digestOf('d'), '派发时核验的 bindDigest 随读透传');
    assert.equal(call.bindingEpoch, 1);
    assert.equal(call.snapshotDigest, digestOf('e'), 'snapshotDigest 在场时随读透传');
    assert.equal(call.pluginId, 'kn-p');
    assert.deepEqual({ limit: call.limit, offset: call.offset }, { limit: 100, offset: 0 });
    assert.equal((access as unknown as { bound: boolean }).bound, true, 'readPinnedByBind 以 access 为接收者被调用（this 不丢）');
    const audit = ctx.service.audit(0, 100, enterprise).items;
    assert.ok(audit.some((entry) => entry.action === 'RUN_KNOWLEDGE_EXCERPTS_BOUND' && entry.target === ctx.runId));
    assert.equal(audit.some((entry) => entry.action === 'RUN_KNOWLEDGE_EXCERPTS_DEGRADED'), false, '无降级审计');
  } finally {
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('t2 错误码透出：byBind 真实码降级审计记 reason=KNOWLEDGE_BIND_STALE，不阻断派发', async () => {
  const access = {
    readPinnedByBind: async (): Promise<never> => {
      throw Object.assign(new Error('KNOWLEDGE_BIND_STALE'), { code: 'KNOWLEDGE_BIND_STALE' });
    },
  } as unknown as KnowledgeAccess;
  const ctx = await rig(access);
  try {
    const before = ctx.service.getRun(ctx.runId, enterprise);
    const dispatched = await ctx.service.dispatchRun(ctx.runId, before.snapshot.revision, serviceActor);
    assert.equal(dispatched.snapshot.state, 'STARTING', '预取失败不得阻断派发');
    assert.equal(ctx.executor.captured[0].knowledge?.excerpts, undefined, '失败降级为不带摘要');
    const audit = ctx.service.audit(0, 100, enterprise).items;
    const degraded = audit.find((entry) => entry.action === 'RUN_KNOWLEDGE_EXCERPTS_DEGRADED' && entry.target === ctx.runId);
    assert.ok(degraded);
    assert.deepEqual((degraded.details as { reason?: string }).reason, 'KNOWLEDGE_BIND_STALE', '降级原因记真实错误码');
  } finally {
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('回落：访问面未实现 readPinnedByBind（旧 lib）时按 readPinned 既有路径读取', async () => {
  const readPinnedCalls: Array<Record<string, unknown>> = [];
  const access = {
    readPinned: async (_principal: unknown, input: Record<string, unknown>) => {
      readPinnedCalls.push({ ...input });
      return byBindItems(Number(input.offset ?? 0));
    },
  } as unknown as KnowledgeAccess;
  const ctx = await rig(access);
  try {
    const before = ctx.service.getRun(ctx.runId, enterprise);
    const dispatched = await ctx.service.dispatchRun(ctx.runId, before.snapshot.revision, serviceActor);
    assert.equal(dispatched.snapshot.state, 'STARTING');
    assert.deepEqual((ctx.executor.captured[0].knowledge?.excerpts ?? []).map((item) => item.knowledgeId), ['kn-1', 'kn-3']);
    assert.equal(readPinnedCalls.length, 1, '回落 readPinned（按 runId 服务端解析）');
    const call = readPinnedCalls[0];
    assert.equal(call.runId, ctx.runId);
    assert.equal(Object.hasOwn(call, 'bindId'), false, '回落路径不带绑定引用字段');
  } finally {
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});
