/** FAL-10：知识发布撤回的影响面从「只列 Run」扩到「Run + 交付包 + 接收者」，撤回落一条水位；
 *  交付出口（包送出）遇到命中撤回水位的包必须拒绝。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { captureSyntheticSeed } from './synthetic-seed.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import { configureControlService } from '../src/bootstrap.js';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import { InProcessKnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { createApprovedAbstractionChecker, type SafeSeed } from '@ec-clinical/platform-knowledge/safety';
import type { Config } from '../src/config.js';
import { AuthorizationError, type Principal } from '../src/policy.js';
import type { DeliveryPackageRecord } from '../src/store.js';
import { draft } from './helpers.js';
import { reviewDirectory, reviewExecutor, reviewedManifest } from './clinical-review-fixture.js';

const validatorPrincipal = { actorId: 'exec:fal-10', kind: 'validator' as const };
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const operator: Principal = { actorId: 'user:fal10', kind: 'operator', role: 'admin', orgId: 'acme', region: 'eu' };

/** 知识库基础集群 URL：解析顺序镜像 platform-knowledge pg/bootstrap（KNOWLEDGE_PG_URL >
 *  DATABASE_URL > 包内测试缺省 localhost:5432/postgres/123456），保证下面的显式 knowledgePgUrl
 *  与同进程 KnowledgeService(知识库存储路径) 落在同一集群——快照源与知识服务同一权威门面库
 *  （ecpknw_<sha256(绝对路径)前8>_<pid>，KnowledgeService 构造时已建库灌 schema 并记入
 *  KNOWLEDGE_PG_DB_MAP，configureControlService 按同一路径派生命中同一库）。 */
const KNOWLEDGE_PG_BASE_URL = process.env.KNOWLEDGE_PG_URL
  ?? process.env.DATABASE_URL
  ?? 'postgresql://postgres:123456@127.0.0.1:5432/postgres';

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
    applicability: ['FAL-10 withdrawal impact synthetic fixture'],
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
  return knowledge.validate(context, id, captured.revision, `suite-${id}`, validatorPrincipal);
};

interface Ctx {
  root: string;
  service: PlatformControlService;
  knowledge: KnowledgeService;
  releaseId: string;
  workId: string;
  runId: string;
  manifest: DeliveryPackageRecord['manifest'];
}

/** 一条 SEALED 交付包：直接落库（本用例只关心撤回后的影响面与出口判定，不重演封存流程）。 */
const packageRecord = (
  packageId: string,
  ctx: Pick<Ctx, 'workId' | 'runId' | 'manifest'>,
  recipients?: string[],
  manifestRecipient?: string,
): DeliveryPackageRecord => ({
  packageId,
  workId: ctx.workId,
  runId: ctx.runId,
  appId: 'kn-app',
  state: 'SEALED',
  manifest: {
    ...ctx.manifest,
    ...(manifestRecipient === undefined ? {} : { deliveredTo: manifestRecipient }),
  } as DeliveryPackageRecord['manifest'],
  packageDigest: 'd'.repeat(64),
  ...(recipients === undefined ? {} : { recipients }),
  sealedBy: operator.actorId,
  revision: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const setup = async (config: Config = {}): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-fal10-'));
  const knowledgePath = join(root, 'platform', 'knowledge.sqlite');
  const knowledge = new KnowledgeService(knowledgePath, {
    safetyChecker: createApprovedAbstractionChecker([{
      abstraction: safeSeed('acme.method').abstraction,
      topics: safeSeed('acme.method').topics,
    }]),
  });
  await activate(knowledge, 'acme.method');
  const { policy, reviewer } = reviewDirectory(operator, 'SYN-001');
  const service = new PlatformControlService(join(root, 'control.sqlite'), reviewExecutor(root), policy, { requireArtifacts: false });
  // 仅此撤回索引夹具显式读取本地快照。正式装配一律通过权威绑定命令。
  configureControlService(service, {
    ...config,
    knowledgeStorePath: knowledgePath,
    knowledgePgUrl: KNOWLEDGE_PG_BASE_URL,
  });
  service.setPolicy(policy);
  service.setKnowledgeBindingPolicy('development-double');
  service.setKnowledgeAccess(new InProcessKnowledgeAccess(knowledge));
  service.registerApp(knowledgeDraft(), operator);
  service.setDefaultRelease('kn-app', '1.0.0', { expectedRevision: null }, operator);

  const active = knowledge.get(
    { pluginId: 'kn-p', projectId: 'SYN-001', orgId: 'acme', region: 'eu' },
    'acme.method',
  );
  const published = knowledge.publishRelease(operator, {
    pluginId: 'kn-p', audience: 'org:acme',
    entries: [{ knowledgeId: 'acme.method', revision: active.revision }], expectedVersion: 0,
  });
  const work = service.createWork(
    { projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 'FAL-10 工作' },
    operator,
  );
  const run = service.createWorkRun(work.workId, { goal: '绑定撤回发布的 Run' }, operator);
  assert.equal(run.knowledge?.release?.releaseId, published.release.releaseId);
  const manifest = await reviewedManifest(service, run, operator, reviewer);
  return {
    root,
    manifest,
    service,
    knowledge,
    releaseId: published.release.releaseId,
    workId: work.workId,
    runId: run.runId,
  };
};

const teardown = async (ctx: Ctx) => {
  ctx.service.close();
  ctx.knowledge.close();
  await rm(ctx.root, { recursive: true, force: true });
};

test('FAL-10：撤回前包可送出，撤回后影响面同时返回 Run、交付包与接收者，并落撤回水位', async () => {
  const ctx = await setup({ knowledgeScope: { mode: 'enterprise', orgId: 'acme', region: 'eu' } });
  try {
    const delivered = packageRecord('pkg-delivered', ctx, ['team-a']);
    const sealed = packageRecord('pkg-sealed', ctx, undefined, 'team-a');
    ctx.service.getStorePort().packageInsert(delivered);
    ctx.service.getStorePort().packageInsert(sealed);
    // 撤回前：交付出口放行。
    const first = ctx.service.deliverDeliveryPackage(delivered.packageId, '首发项目组', 1, operator);
    assert.equal(first.state, 'DELIVERED');

    await ctx.service.knowledgeReleaseWithdraw(operator, ctx.releaseId, '关键结论退化');
    assert.ok(
      ctx.service.getStorePort().releaseWithdrawalGet(operator.orgId, operator.region, ctx.releaseId),
      '撤回必须落一条撤回水位',
    );

    const impact = ctx.service.knowledgeReleaseImpact(operator, ctx.releaseId);
    assert.deepEqual(impact.runs, [ctx.runId]);
    const byId = new Map(impact.deliveryPackages.map((entry) => [entry.packageId, entry]));
    assert.equal(byId.get('pkg-delivered')?.state, 'DELIVERED');
    assert.deepEqual(byId.get('pkg-delivered')?.recipients, ['team-a'], '记录级接收者优先');
    assert.deepEqual(byId.get('pkg-sealed')?.recipients, ['team-a'], '清单旧口径 deliveredTo 兜底');
    assert.deepEqual(impact.recipients, ['team-a'], '接收者清单去重后按字典序');

    // 撤回后：命中的交付包送出被拒，包状态不变。
    assert.throws(
      () => ctx.service.deliverDeliveryPackage(sealed.packageId, '撤回后送出', 1, operator),
      isPlatformError('DELIVERY_RELEASE_WITHDRAWN'),
    );
    assert.equal(ctx.service.getDeliveryPackage(sealed.packageId, operator).state, 'SEALED');
  } finally {
    await teardown(ctx);
  }
});

test('FAL-10：未撤回的发布影响面为空，交付出口不受撤回水位影响', async () => {
  const ctx = await setup({ knowledgeScope: { mode: 'enterprise', orgId: 'acme', region: 'eu' } });
  try {
    const pkg = packageRecord('pkg-live', ctx, ['team-live']);
    ctx.service.getStorePort().packageInsert(pkg);
    const impact = ctx.service.knowledgeReleaseImpact(operator, 'release:unknown');
    assert.deepEqual(impact, { runs: [], deliveryPackages: [], recipients: [] });
    assert.equal(ctx.service.deliverDeliveryPackage(pkg.packageId, '正常送出', 1, operator).state, 'DELIVERED');
  } finally {
    await teardown(ctx);
  }
});

// C-26：发布影响面按主体范围过滤，范围外的事实一律不外发。fail-closed 有两道闸，任一生效即满足：
// ① 部署策略入口拒绝（本夹具的 EnterpriseClinicalPolicy 对 orgId 不同的主体直接
//    PLATFORM_AUTHORIZATION_DENIED，见 enterprise-clinical-policy.ts 的 operator() 校验）；
// ② 策略放行但服务层按 visibleProjectIds 过滤后为空（C-26 修复的服务层过滤，覆盖不设范围的
//    策略如 LocalOperatorPolicy——knowledge.release.read 在 roleReadBase 对多角色开放）。
test('C-26：发布影响面按主体范围过滤——跨租户被策略拒绝，目录外成员被服务层过滤为空', async () => {
  const ctx = await setup({ knowledgeScope: { mode: 'enterprise', orgId: 'acme', region: 'eu' } });
  try {
    ctx.service.getStorePort().packageInsert(packageRecord('pkg-c26', ctx, ['team-a']));
    await ctx.service.knowledgeReleaseWithdraw(operator, ctx.releaseId, '关键结论退化');
    const insider = ctx.service.knowledgeReleaseImpact(operator, ctx.releaseId);
    assert.deepEqual(insider.runs, [ctx.runId], '同租户在册主体照常看到影响面');
    // ② 同租户但不在 SYN-001 目录内的成员：策略放行（org/role 合法、authorize 不带资源），
    //    visibleProjects 为空集，服务层把绑定 Run 与交付包过滤为空影响面。
    const outsiderMember: Principal = { actorId: 'user:outside-project', kind: 'operator', role: 'admin', orgId: 'acme', region: 'eu' };
    const impact = ctx.service.knowledgeReleaseImpact(outsiderMember, ctx.releaseId);
    assert.deepEqual(impact, { runs: [], deliveryPackages: [], recipients: [] }, '目录外成员不得看到绑定 Run 与交付包');
    // ① 跨租户主体：策略入口先拒绝（同样是 fail-closed，不是弱化）。策略抛的是 AuthorizationError。
    const outsiderOrg: Principal = { actorId: 'user:other-org', kind: 'operator', role: 'admin', orgId: 'other-org', region: 'eu' };
    assert.throws(
      () => ctx.service.knowledgeReleaseImpact(outsiderOrg, ctx.releaseId),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED',
      '跨租户主体被部署策略入口拒绝',
    );
  } finally {
    await teardown(ctx);
  }
});
