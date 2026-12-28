/** R2 发布撤回与交付一致性：权威撤回成功（或 RELEASE_ALREADY_WITHDRAWN 幂等）后本地
 *  撤回水位必须可靠落库（内联退避重试 + 待对账兜底 + reconcile 补记），撤回后交付被阻断。
 *  夹具沿用 FAL-10 的替身惯例：临时目录 SQLite + 进程内知识权威；store 经 BASE-02 注入点
 *  包一层按需失败的代理，用来制造 releaseWithdrawalUpsert 失败而不连真库。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { captureSyntheticSeed } from './synthetic-seed.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type PlatformStoreLike } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import { configureControlService } from '../src/bootstrap.js';
import { PlatformStore } from '../src/store.js';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import { InProcessKnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { createApprovedAbstractionChecker, type SafeSeed } from '@ec-clinical/platform-knowledge/safety';
import type { Principal } from '../src/policy.js';
import type { DeliveryPackageRecord } from '../src/store.js';
import { draft } from './helpers.js';
import { reviewDirectory, reviewExecutor, reviewedManifest } from './clinical-review-fixture.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const operator: Principal = { actorId: 'user:r2wd', kind: 'operator', role: 'admin', orgId: 'acme', region: 'eu' };

/** 声明知识域的合成应用（与 learning binding 测试同一夹具形状）。 */
function knowledgeDraft(id = 'kn-app'): ReturnType<typeof draft> {
  const base = draft(id);
  return { ...base, descriptor: { ...base.descriptor, knowledgePluginId: 'kn-p' } };
}

const safeSeed = (id: string): SafeSeed => ({
  knowledgeId: id,
  topics: ['row-logic'],
  cardMeta: null,
  abstraction: {
    applicability: ['R2 withdrawal consistency synthetic fixture'],
    method: 'Mark each synthetic duplicate member by an explicit key without filtering other rows.',
    validationStrategy: 'narrow claim',
    limitations: ['Synthetic only; not a clinical claim.'],
    syntheticCases: [{ input: 'A,A,B', expected: 'true,true,false' }],
    version: '1.0.0',
  },
});

const activate = (knowledge: KnowledgeService, id: string) => {
  const context = { pluginId: 'kn-p', orgId: 'acme', region: 'eu' };
  const captured = captureSyntheticSeed(knowledge, context, safeSeed(id));
  assert.ok(captured.claims?.length, 'capture must expose the abstraction claim');
  knowledge.registerValidator('kn-p', {
    id: `suite-${id}`, version: '1', knowledgeIds: [id],
    coverage: [{ knowledgeId: id, candidateDigest: captured.contentDigest, claims: [...captured.claims] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  return knowledge.validate(context, id, captured.revision, `suite-${id}`, { actorId: 'exec:r2wd', kind: 'validator' as const });
};

interface Ctx {
  root: string;
  service: PlatformControlService;
  knowledge: KnowledgeService;
  store: PlatformStore;
  /** 让 releaseWithdrawalUpsert 再失败 N 次；0 时一直放行。 */
  failUpsert: { remaining: number };
  releaseId: string;
  workId: string;
  runId: string;
  manifest: DeliveryPackageRecord['manifest'];
}

/** BASE-02 注入点：除 releaseWithdrawalUpsert 可按需失败外全部转发真 SQLite store。 */
function flakyStore(inner: PlatformStore, failUpsert: { remaining: number }): PlatformStoreLike {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'releaseWithdrawalUpsert') {
        return (...args: Parameters<PlatformStore['releaseWithdrawalUpsert']>) => {
          if (failUpsert.remaining > 0) {
            failUpsert.remaining -= 1;
            throw new Error('SIMULATED_WITHDRAWAL_UPSERT_FAILURE');
          }
          return target.releaseWithdrawalUpsert(...args);
        };
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
}

const packageRecord = (packageId: string, ctx: Pick<Ctx, 'workId' | 'runId' | 'manifest'>): DeliveryPackageRecord => ({
  packageId,
  workId: ctx.workId,
  runId: ctx.runId,
  appId: 'kn-app',
  state: 'SEALED',
  manifest: {
    ...ctx.manifest,
  } as DeliveryPackageRecord['manifest'],
  packageDigest: 'd'.repeat(64),
  recipients: ['team-a'],
  sealedBy: operator.actorId,
  revision: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

/** 发布一个新 release（推进指针），返回 releaseId；不创建 Run。 */
const publishRelease = (ctx: { knowledge: KnowledgeService; revision: number }): string => {
  const active = ctx.knowledge.get(
    { pluginId: 'kn-p', projectId: 'SYN-001', orgId: 'acme', region: 'eu' },
    'acme.method',
  );
  const published = ctx.knowledge.publishRelease(operator, {
    pluginId: 'kn-p', audience: 'org:acme',
    entries: [{ knowledgeId: 'acme.method', revision: active.revision }], expectedVersion: ctx.revision,
  });
  return published.release.releaseId;
};

const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-r2wd-'));
  const knowledgePath = join(root, 'platform', 'knowledge.sqlite');
  const knowledge = new KnowledgeService(knowledgePath, {
    safetyChecker: createApprovedAbstractionChecker([{
      abstraction: safeSeed('acme.method').abstraction,
      topics: safeSeed('acme.method').topics,
    }]),
  });
  await activate(knowledge, 'acme.method');
  const store = new PlatformStore(join(root, 'control.sqlite'));
  const failUpsert = { remaining: 0 };
  const { policy, reviewer } = reviewDirectory(operator, 'SYN-001');
  const service = new PlatformControlService(join(root, 'unused.sqlite'), reviewExecutor(root), policy, {
    requireArtifacts: false,
    store: flakyStore(store, failUpsert),
  });
  configureControlService(service, { knowledgeStorePath: knowledgePath, knowledgeScope: { mode: 'enterprise', orgId: 'acme', region: 'eu' } });
  service.setPolicy(policy);
  service.setKnowledgeBindingPolicy('development-double');
  service.setKnowledgeAccess(new InProcessKnowledgeAccess(knowledge));
  service.registerApp(knowledgeDraft(), operator);
  service.setDefaultRelease('kn-app', '1.0.0', { expectedRevision: null }, operator);
  const releaseId = publishRelease({ knowledge, revision: 0 });
  const work = service.createWork(
    { projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 'R2 撤回一致性工作' },
    operator,
  );
  const run = service.createWorkRun(work.workId, { goal: '绑定撤回发布的 Run' }, operator);
  assert.equal(run.knowledge?.release?.releaseId, releaseId);
  const manifest = await reviewedManifest(service, run, operator, reviewer);
  return { root, service, knowledge, store, failUpsert, releaseId, manifest, workId: work.workId, runId: run.runId };
};

const teardown = async (ctx: Ctx) => {
  ctx.service.close();
  ctx.knowledge.close();
  await rm(ctx.root, { recursive: true, force: true });
};

const auditHasPendingWatermark = (ctx: Ctx, releaseId: string): boolean => {
  const page = ctx.service.audit(0, 100, operator);
  return page.items.some((entry) =>
    entry.action === 'RELEASE_WITHDRAWAL_WATERMARK_PENDING' && entry.target === releaseId,
  );
};

test('R2①：权威撤回成功但首次水位落库失败→内联重试成功且对外返回成功', async () => {
  const ctx = await setup();
  try {
    ctx.failUpsert.remaining = 1;
    const result = await ctx.service.knowledgeReleaseWithdraw(operator, ctx.releaseId, '关键结论退化');
    assert.equal(result.releaseId, ctx.releaseId, '撤回对外返回成功（权威事实优先）');
    const watermark = ctx.service.getStorePort().releaseWithdrawalGet(operator.orgId, operator.region, ctx.releaseId);
    assert.ok(watermark, '重试后水位必须落库');
    assert.equal(watermark?.reason, '关键结论退化');
    assert.equal(ctx.failUpsert.remaining, 0, '只消耗一次失败预算');
  } finally {
    await teardown(ctx);
  }
});

test('R2②：RELEASE_ALREADY_WITHDRAWN 幂等补记本地水位且对外成功', async () => {
  const ctx = await setup();
  try {
    await ctx.service.knowledgeReleaseWithdraw(operator, ctx.releaseId, '首次撤回');
    // 重复撤回：权威抛 RELEASE_ALREADY_WITHDRAWN，控制面按「已撤回」幂等补记，不向调用方传播。
    const result = await ctx.service.knowledgeReleaseWithdraw(operator, ctx.releaseId, '重复撤回');
    assert.equal(result.releaseId, ctx.releaseId);
    const watermark = ctx.service.getStorePort().releaseWithdrawalGet(operator.orgId, operator.region, ctx.releaseId);
    assert.ok(watermark, '幂等补记后水位必须存在');
    assert.equal(watermark?.reason, '重复撤回', '覆盖时刻与原因，不产生第二行');
  } finally {
    await teardown(ctx);
  }
});

test('R2③：本地缺水位+权威已撤回→reconcile 经 access 只读对账补记', async () => {
  const ctx = await setup();
  try {
    // 权威侧直接撤回（绕过控制面 → 本地永远不会有水位），模拟「权威已撤回、本地缺水位」。
    ctx.knowledge.withdrawRelease(operator, ctx.releaseId, '绕过控制面的撤回');
    assert.equal(ctx.service.getStorePort().releaseWithdrawalGet(operator.orgId, operator.region, ctx.releaseId), undefined);
    const report = await ctx.service.reconcileReleaseWithdrawals(operator, { plugins: ['kn-p'] });
    assert.ok(report.backfilled >= 1, '权威 WITHDRAWN 清单中缺水位的必须补记');
    assert.ok(ctx.service.getStorePort().releaseWithdrawalGet(operator.orgId, operator.region, ctx.releaseId), '补记后水位必须存在');
    // 幂等：重复对账不再新增 backfill（水位已在，跳过）。
    const again = await ctx.service.reconcileReleaseWithdrawals(operator, { plugins: ['kn-p'] });
    assert.equal(again.backfilled, 0);
  } finally {
    await teardown(ctx);
  }
});

test('R2④：reconcile 补记水位后，绑定该发布的 SEALED 交付包送出被阻断', async () => {
  const ctx = await setup();
  try {
    const pkg = packageRecord('pkg-r2wd', ctx);
    ctx.service.getStorePort().packageInsert(pkg);
    // 撤回前放行。
    assert.equal(
      ctx.service.deliverDeliveryPackage(pkg.packageId, '撤回前送出', 1, operator).state,
      'DELIVERED',
    );
    // 第二个 SEALED 包 + 权威侧直接撤回（本地缺水位）→ reconcile 补记。
    const sealed = packageRecord('pkg-r2wd-2', ctx);
    ctx.service.getStorePort().packageInsert(sealed);
    ctx.knowledge.withdrawRelease(operator, ctx.releaseId, '补记后阻断');
    await assert.rejects(ctx.service.deliverVerifiedPackage(sealed.packageId, undefined, 1, operator),
      isPlatformError('DELIVERY_RELEASE_WITHDRAWN'));
    assert.throws(() => ctx.service.deliverDeliveryPackage(sealed.packageId, undefined, 1, operator),
      isPlatformError('DELIVERY_RELEASE_WITHDRAWN'));
    await ctx.service.reconcileReleaseWithdrawals(operator, { plugins: ['kn-p'] });
    assert.throws(
      () => ctx.service.deliverDeliveryPackage(sealed.packageId, '补记后送出', 1, operator),
      isPlatformError('DELIVERY_RELEASE_WITHDRAWN'),
    );
    assert.equal(ctx.service.getDeliveryPackage(sealed.packageId, operator).state, 'SEALED');
  } finally {
    await teardown(ctx);
  }
});

test('R2⑤：水位重试 3 次全败→对外仍成功、审计留痕，重启后新实例同库 reconcile 仍补记', async () => {
  const ctx = await setup();
  try {
    ctx.failUpsert.remaining = 999;
    const result = await ctx.service.knowledgeReleaseWithdraw(operator, ctx.releaseId, '落库全败');
    assert.equal(result.releaseId, ctx.releaseId, '权威已撤回的事实不因本地落库失败谎报失败');
    assert.equal(
      ctx.service.getStorePort().releaseWithdrawalGet(operator.orgId, operator.region, ctx.releaseId),
      undefined,
      '全败时无水位',
    );
    assert.ok(auditHasPendingWatermark(ctx, ctx.releaseId), '审计必须留痕 RELEASE_WITHDRAWAL_WATERMARK_PENDING');
    const pending = packageRecord('pkg-waiting-for-reconciliation', ctx);
    ctx.store.packageInsert(pending);
    assert.throws(() => ctx.service.deliverDeliveryPackage(pending.packageId, undefined, 1, operator),
      isPlatformError('DELIVERY_RELEASE_WITHDRAWN'));
    assert.equal(ctx.store.packageGet(pending.packageId)?.state, 'SEALED');
    // 重启：关旧实例，同一存储路径重开新服务（新 store、同一库）。内存态随进程消失，
    // 持久候选只来自审计 pending 行——重启后 reconcile 必须仍能补记。
    ctx.service.close();
    ctx.knowledge.close();
    const reopened = new PlatformStore(join(ctx.root, 'control.sqlite'));
    const service = new PlatformControlService(join(ctx.root, 'unused.sqlite'), null, undefined, {
      requireArtifacts: false,
      store: reopened,
    });
    try {
      assert.throws(() => service.deliverDeliveryPackage(pending.packageId, undefined, 1, operator),
        isPlatformError('DELIVERY_RELEASE_WITHDRAWN'));
      assert.equal(reopened.packageGet(pending.packageId)?.state, 'SEALED');
      const report = await service.reconcileReleaseWithdrawals(operator);
      assert.equal(report.reconciled, 1, '重启后新实例凭审计 pending 行补记');
      assert.equal(report.backfilled, 0);
      assert.equal(report.pending, 0);
      const watermark = reopened.releaseWithdrawalGet(operator.orgId, operator.region, ctx.releaseId);
      assert.ok(watermark, '重启后补记的水位必须存在');
    assert.equal(watermark?.reason, '落库全败');
    // 幂等重放：重复 reconcile 不再新增补记。
      const again = await service.reconcileReleaseWithdrawals(operator);
      assert.equal(again.reconciled, 0);
      assert.equal(again.pending, 0);
    } finally {
      service.close();
    }
  } finally {
    await teardown(ctx);
  }
});

test('R2⑥：跨 org 同 releaseId 水位互不串扰，撤回只阻断同租户的交付', async () => {
  const ctx = await setup();
  try {
    const port = ctx.service.getStorePort();
    // 他租户（other/us）先落同 releaseId 的水位：acme 的交付不受影响。
    port.releaseWithdrawalUpsert('other', 'us', ctx.releaseId, '2026-01-02T00:00:00.000Z', '他租户撤回');
    const pkg = packageRecord('pkg-r2org', ctx);
    port.packageInsert(pkg);
    assert.equal(
      ctx.service.deliverDeliveryPackage(pkg.packageId, '他租户撤回不阻断 acme', 1, operator).state,
      'DELIVERED',
      '同 releaseId 的他租户水位不得阻断 acme 的交付',
    );
    // acme/eu 撤回同一 releaseId：两行并存，各自 reason 按租户范围精确可读。
    await ctx.service.knowledgeReleaseWithdraw(operator, ctx.releaseId, 'acme 撤回');
    assert.equal(port.releaseWithdrawalGet('acme', 'eu', ctx.releaseId)?.reason, 'acme 撤回');
    assert.equal(port.releaseWithdrawalGet('other', 'us', ctx.releaseId)?.reason, '他租户撤回');
    assert.deepEqual(
      port.releaseWithdrawalListByOrg('acme').map((row) => [row.releaseId, row.region]),
      [[ctx.releaseId, 'eu']],
    );
    assert.deepEqual(
      port.releaseWithdrawalListByOrg('other').map((row) => [row.releaseId, row.region]),
      [[ctx.releaseId, 'us']],
    );
    // acme 的第二个 SEALED 包被阻断（撤回先于交付）。
    const sealed = packageRecord('pkg-r2org-2', ctx);
    port.packageInsert(sealed);
    assert.throws(
      () => ctx.service.deliverDeliveryPackage(sealed.packageId, '同租户撤回后送出', 1, operator),
      isPlatformError('DELIVERY_RELEASE_WITHDRAWN'),
    );
    assert.equal(ctx.service.getDeliveryPackage(sealed.packageId, operator).state, 'SEALED');
  } finally {
    await teardown(ctx);
  }
});

test('R2⑦：撤回先于交付阻断送出；撤回后于交付不回滚已交付历史', async () => {
  const ctx = await setup();
  try {
    // 发布第二个 release（指针推进到 version 2），新 Work 的新 Run 绑到它：先撤回 → 交付被阻断。
    const release2 = publishRelease({ knowledge: ctx.knowledge, revision: 1 });
    const work2 = ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 'R2 第二发布工作' },
      operator,
    );
    const run2 = ctx.service.createWorkRun(work2.workId, { goal: '绑定第二个发布的 Run' }, operator);
    assert.equal(run2.knowledge?.release?.releaseId, release2);
    const manifest = await reviewedManifest(ctx.service, run2, operator, { ...operator, actorId: 'user:synthetic-independent-qc', role: 'qc' });
    const blocked = packageRecord('pkg-r2-blocked', { workId: work2.workId, runId: run2.runId, manifest });
    ctx.service.getStorePort().packageInsert(blocked);
    // release1 先交付后撤回：已交付包保持 DELIVERED（历史事实不被撤回改写）。
    const delivered = packageRecord('pkg-r2-delivered', ctx);
    ctx.service.getStorePort().packageInsert(delivered);
    assert.equal(
      ctx.service.deliverDeliveryPackage(delivered.packageId, '撤回前送出', 1, operator).state,
      'DELIVERED',
    );
    await ctx.service.knowledgeReleaseWithdraw(operator, release2, '先撤回后交付');
    // PG 事务桥异步化后 deliver 以 rejected Promise 表达拒绝，同步 assert.throws 会漏接：
    // 用 async 函数包一层，同步抛错与 rejected Promise 都归到 rejects 断言（同 R2④ 写法）。
    await assert.rejects(
      async () => ctx.service.deliverDeliveryPackage(blocked.packageId, '撤回后送出', 1, operator),
      isPlatformError('DELIVERY_RELEASE_WITHDRAWN'),
      '撤回先于交付时 deliver 必须被阻断',
    );
    assert.equal(ctx.service.getDeliveryPackage(blocked.packageId, operator).state, 'SEALED');
    await ctx.service.knowledgeReleaseWithdraw(operator, ctx.releaseId, '后撤回');
    assert.equal(
      ctx.service.getDeliveryPackage(delivered.packageId, operator).state,
      'DELIVERED',
      '撤回晚于交付不回滚已交付历史',
    );
  } finally {
    await teardown(ctx);
  }
});
