/** Shared control-plane bootstrap (WP4): one assembly/startup sequence for both entry points.
 *  api-cli.ts (HTTP workbench server) and cordis.ts (DSH bundle) must agree on executor
 *  registration, knowledge snapshot wiring, startup reconciliation and scheduler assembly —
 *  the run lifecycle contract does not allow the two entries to drift on dispatch or
 *  reconciliation semantics.
 *
 *  Ordering guarantee: startup reconciliation completes before the scheduler is started, so a
 *  run orphaned by a previous control process is closed out (UNKNOWN evidence) before any new
 *  dispatch can race the crash reconciliation. [运行合同](../../docs/PLATFORM-RUN-LIFECYCLE-CONTRACT.md)
 */
import {
  PgKnowledgeStore,
  readActivePreferenceRefs as readActivePreferenceRefsPg,
  readReleasePointer as readReleasePointerPg,
  readSnapshot as readSnapshotPg,
  resolveKnowledgeStoreTarget,
} from '@ec-clinical/platform-knowledge/pg';
import type { PgKnowledgeConn } from '@ec-clinical/platform-knowledge/pg';
import { HttpKnowledgeAccess, type HttpKnowledgeAccessOptions } from '@ec-clinical/platform-knowledge/access';
import type { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import type { KnowledgePrincipal } from '@ec-clinical/platform-knowledge/identity-scope';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_DECISION_SWITCHES, resolveControlHome, resolveControlPgUrl, resolveStorePath, validateConfig, type Config } from './config.js';
import { PlatformError } from './registry.js';
import { currentCorrelation, logger } from './observability.js';
import { regionReplicaAdmit } from './enterprise/region-topology.js';
import { PgConnection } from './pg/pg-connection.js';
import { requireDeploymentOrgId } from './pg/control-session.js';
import { PgPlatformStore, pgWriterLeaseEnabled } from './pg/pg-platform-store.js';
import { createPgWriteLedger } from './integration/pg-write-ledger.js';
import { createOutboundThrottle } from './integration/outbound-throttle.js';
import { ChildProcessWorkerExecutor, staticEnvCredentialSource } from './child-worker.js';
import { DshProfileExecutor } from './worker.js';
import { RunScheduler } from './scheduler.js';
import { createRoutingSource } from './autonomy/routing-source.js';
import { createSpotCheckService } from './autonomy/spot-check-service.js';
import { buildBind, scopeToContext, type KnowledgeBind } from '@ec-clinical/platform-knowledge/binding';
import { verifySnapshotDigest } from '@ec-clinical/platform-knowledge/snapshot-readonly';
import { digest } from '@ec-clinical/platform-knowledge/schema';
import type { RunKnowledgeBinder, RunKnowledgeBindingResult, RunKnowledgeBindingRequest, PlatformControlService, PlatformStoreLike } from './service.js';
import { RunRepository } from './runs.js';
import type { StartupFenceRun } from './recovery/startup-fence.js';
import { reconcileSupersededAfterRestore } from './recovery/superseded-reconcile.js';
import { resetResumableRun } from './recovery/run-resume.js';
import { seedFaultCatalog } from './fault/fault-catalog.js';
import { PlatformStore, type AppRecord, type PlatformStorePort, type RunRecord } from './store.js';
import type { KnowledgeTenantScope } from './policy.js';
import { createKnowledgeReviewJob, reviewLaunchIdsOf, type KnowledgeReviewJob, type ReviewCaseContextFile, type ReviewCaseRef, type ReviewRestoredRun } from './learning/review-job.js';
import { createKnowledgeReviewDispatch, ensureReviewRunnerAdmission } from './learning/review-dispatch.js';
import { toLearningCaseSourceEvent } from './learning/case-source-event.js';
import { planFromScenario } from './scenarios/plan-from-scenario.js';
import { createBuiltinScenarioRegistry } from './scenarios/scenario-registry.js';
import { KNOWLEDGE_REVIEW_PLAN_ID, KNOWLEDGE_REVIEW_SCENARIO_ID } from './scenarios/knowledge-review.js';
import type { OrchestrationPlan } from '@ec-clinical/platform-runtime';
import type { KnowledgeContext } from '@ec-clinical/platform-knowledge/schema';

/** 控制存储装配（M5）：控制 PG URL 存在时构造 PgPlatformStore 并注入 service；未配置时
 *  SQLite 已删除：所有模式缺 PG 连接一律拒绝启动，不允许静默回落。 */
export interface ControlStoreWiring {
  store?: PlatformStoreLike;
  /** 封印产物根；与既有默认 `join(dirname(storePath),'artifacts')` 同口径。 */
  artifactRoot: string;
}

export function openControlStore(
  config: Config,
  options: { deploymentConfigured?: boolean; env?: NodeJS.ProcessEnv } = {},
): ControlStoreWiring {
  const env = options.env ?? process.env;
  const artifactRoot = join(dirname(resolveStorePath(config)), 'artifacts');
  const url = resolveControlPgUrl(config, env);
  if (url === undefined) {
    throw new PlatformError(
      'CONTROL_STORE_PG_REQUIRED',
      '必须配置控制存储 PG 连接（config.controlPgUrl 或 EC_CLINICAL_PG_URL）；SQLite 回落已删除。',
    );
  }
  // 正式进程独占固定机构的受限连接。只读取受信部署，绝不通过请求、目录快照或首条业务记录认领。
  const production = process.env.NODE_ENV === 'production' || env.NODE_ENV === 'production';
  const deploymentOrgId = production
    ? requireDeploymentOrgId(config.knowledgeScope?.mode === 'enterprise' ? config.knowledgeScope.orgId : undefined)
    : undefined;
  // PLT-02/NFR-03：部署路径默认开启写者租约（显式 false / 环境变量 off 才关闭）。
  return {
    // 沿用门面派生数据库名和显式映射。正式环境不连管理库、不建库、不申请建表权限。
    store: new PlatformStore(resolveStorePath(config), {
      // 已解析校验的控制 PG URL 作为显式基址传入：连接与 PG 门禁同一来源，不再依赖环境缺省。
      baseUrl: url,
      deploymentOrgId,
      writerLease: pgWriterLeaseEnabled(),
    }) as unknown as PlatformStoreLike,
    artifactRoot,
  };
}

/** KA11 PG 版 Run 绑定：连接取自 PgKnowledgeStore.getConnection()（只读）。
 *  SQLite 文件口（bindKnowledgeSnapshot + knowledge/snapshot-readonly）已随知识库 SQLite 面删除。
 *  tenant 传受信租户 scope；PG 版 readActivePreferenceRefs 的参数顺序是 (conn, tenant, owner, pluginId)。 */
export function bindKnowledgeSnapshotPg(
  conn: PgKnowledgeConn,
  app: AppRecord,
  projectId: string,
  scope: KnowledgeTenantScope,
  options: { actorId?: string } = {},
): RunRecord['knowledge'] {
  const pluginId = app.draft.descriptor.knowledgePluginId;
  if (!pluginId) return undefined;
  const tenant = { orgId: scope.orgId, region: scope.region };
  const snapshot = readSnapshotPg(conn, { pluginId, projectId, ...scope });
  if (!snapshot) return undefined;
  return knowledgeBindingOf(
    pluginId,
    projectId,
    scope,
    snapshot,
    readReleasePointerPg(conn, pluginId, tenant),
    options.actorId !== undefined ? readActivePreferenceRefsPg(conn, tenant, options.actorId, pluginId) : [],
  );
}

/** 文件口与 PG 口共用的 Run.knowledge 形状：字段只有一处定义，避免两个快照源漂移。 */
function knowledgeBindingOf(
  pluginId: string,
  projectId: string,
  scope: KnowledgeTenantScope,
  snapshot: {
    snapshotDigest: string;
    total: number;
    records: ReadonlyArray<{ knowledgeId: string; revision: number; contentDigest: string }>;
  },
  pointer: { releaseId: string; version: number; manifestDigest: string } | undefined,
  preferences: Array<{ key: string; pluginKey: string; revision: number }>,
): RunRecord['knowledge'] {
  return {
    snapshotDigest: snapshot.snapshotDigest,
    total: snapshot.total,
    pluginId,
    projectId,
    ...scope,
    boundAt: new Date().toISOString(),
    // 实际修订集合（M1-02）：Run 可据此重放固定知识，而不只是一个完整性摘要。
    records: snapshot.records.map((record) => ({
      knowledgeId: record.knowledgeId,
      revision: record.revision,
      contentDigest: record.contentDigest,
    })),
    ...(pointer ? { release: { releaseId: pointer.releaseId, version: pointer.version, manifestDigest: pointer.manifestDigest } } : {}),
    ...(preferences.length ? { preferences } : {}),
  };
}

const principalOf = (request: { actorId: string; scope: KnowledgeTenantScope }): KnowledgePrincipal => ({
  actorId: request.actorId,
  ...(request.scope.orgId !== undefined ? { orgId: request.scope.orgId } : {}),
  ...(request.scope.region !== undefined ? { region: request.scope.region } : {}),
});

const bindingInput = (request: RunKnowledgeBindingRequest) => ({
  pluginId: request.pluginId, projectId: request.projectId,
  ...(request.scenario !== undefined ? { scenario: request.scenario } : {}),
  appId: request.appId, appVersion: request.appVersion,
  releaseDigest: request.releaseDigest, idempotencyKey: request.idempotencyKey,
});

/** 同进程和 HTTP 命令共用回执校验与投影，禁止在请求与回执之间补猜场景。 */
function bindingResult(bind: KnowledgeBind): RunKnowledgeBindingResult {
  if (bind.snapshot.total !== bind.snapshot.records.length || !verifySnapshotDigest(bind.snapshot)
      || digest(scopeToContext(bind.scope)) !== digest(bind.snapshot.context)
      || buildBind({ ...bind, declaration: bind.policy.declaration }).bindDigest !== bind.bindDigest) {
    throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', '绑定或快照内容不符');
  }
  return {
    bindId: bind.bindId,
    bindDigest: bind.bindDigest,
    bindingEpoch: bind.bindingEpoch,
    snapshotDigest: bind.snapshot.snapshotDigest,
    total: bind.snapshot.total,
    issuedAt: bind.issuedAt,
    validUntil: bind.validUntil,
    pluginId: bind.scope.pluginId,
    projectId: bind.scope.projectId,
    appId: bind.app.appId,
    appVersion: bind.app.appVersion,
    releaseDigest: bind.app.releaseDigest,
    scope: { ...bind.scope },
    records: bind.snapshot.records.map((record) => ({
      knowledgeId: record.knowledgeId,
      revision: record.revision,
      contentDigest: record.contentDigest,
    })),
    excluded: bind.excluded.map((item) => ({
      knowledgeId: item.knowledgeId,
      revision: item.revision,
      reason: item.reason,
    })),
    declaration: bind.policy.declaration,
    ...(bind.release !== undefined
      ? {
          release: {
            releaseId: bind.release.releaseId,
            version: bind.release.version,
            manifestDigest: bind.release.manifestDigest,
          },
          audience: bind.release.audience,
        }
      : {}),
  };
}

/** 同进程知识权威服务端口，由绑定命令在写回事务外调用。 */
export function knowledgeServiceBinder(knowledge: KnowledgeService): RunKnowledgeBinder {
  return {
    bind(request) {
      return bindingResult(knowledge.bindKnowledge(principalOf(request), bindingInput(request)));
    },
    revalidate(binding, request) {
      return knowledge.revalidateBinding(principalOf(request), {
        bindId: binding.bindId,
        bindDigest: binding.bindDigest,
        need: 'digest-only',
      });
    },
  };
}

/** 远程服务由命令异步访问，显式开发替身仅用于隔离回放，二者均不再装配同进程绑定。 */
export function attachInProcessKnowledgeBinder(
  service: PlatformControlService,
  knowledge: KnowledgeService | undefined,
  options: { remoteServiceConfigured?: boolean } = {},
): boolean {
  if (!knowledge || options.remoteServiceConfigured) return false;
  if (service.knowledgeBindingPolicyOf() === 'development-double') return false;
  service.setKnowledgeBinder(knowledgeServiceBinder(knowledge));
  service.setKnowledgeBindingPolicy('service');
  return true;
}

/** I18-02：同进程部署注入跨区准入端口——知识读取绑定区域的跨区消费按 region 表的
 *  region_replica_grant 判定，只有 ACTIVE 授予放行。远程 `knowledgeServiceUrl` 是跨进程通道，
 *  本进程拿不到权威 region 表，故显式远程时不装配（不注入即保持知识侧默认放行语义）。
 *  连接缺省取控制存储端口 `db`（PG 与 SQLite 均以同一 PgConnection 形状承载第 9 级表）。 */
export function attachInProcessCrossRegionAdmission(
  service: PlatformControlService,
  knowledge: KnowledgeService | undefined,
  options: { sourceRegion: string; conn?: PgConnection; remoteServiceConfigured?: boolean },
): boolean {
  if (!knowledge || options.remoteServiceConfigured) return false;
  // 测试替身可能只实现绑定解析器，缺该端口时跳过装配而非抛错。
  if (typeof knowledge.setCrossRegionAdmission !== 'function') return false;
  const conn = options.conn ?? (service.getStorePort().db as unknown as PgConnection);
  const sourceRegion = options.sourceRegion;
  knowledge.setCrossRegionAdmission((input) => {
    if (input.region === undefined || input.region === sourceRegion) return { admitted: true };
    return regionReplicaAdmit(conn, sourceRegion, input.region, 'KNOWLEDGE');
  });
  return true;
}

/** KNW-25：同进程知识服务的跨区屏障端口装配。控制面当前没有跨区条目/决定域台账来源，
 *  默认端口返回 undefined（不改变知识侧既有消费行为）；部署可在此替换为真实端口。
 *  远程 `knowledgeServiceUrl` 时本进程拿不到权威台账，不装配。装配失败不阻断启动。 */
export function attachInProcessCrossRegionBarrier(
  knowledge: KnowledgeService | undefined,
  options: { remoteServiceConfigured?: boolean } = {},
): boolean {
  if (!knowledge || options.remoteServiceConfigured) return false;
  if (typeof knowledge.setCrossRegionBarrier !== 'function') return false;
  try {
    knowledge.setCrossRegionBarrier(() => undefined);
    return true;
  } catch {
    // 屏障端口装配失败不阻断控制面启动；知识消费按未注入语义继续。
    return false;
  }
}

/** 知识库 PG 连接解析：显式配置优先，其次环境变量（与知识服务同一候选名）。
 *  契约（2026-12-13 裁定）：KNOWLEDGE_PG_URL 是基础集群 URL，不是知识库本身——知识库是按
 *  「知识库存储路径 → 库名」规则派生的门面库（见 resolveKnowledgeFacadeUrl）。 */
export function resolveKnowledgePgUrl(config: Config): string | undefined {
  return config.knowledgePgUrl ?? process.env.KNOWLEDGE_PG_URL ?? process.env.EC_CLINICAL_PG_URL;
}

// ── 知识门面库寻址：目标解析直接走知识包公开 ./pg 的 resolveKnowledgeStoreTarget——
// 同一存储路径在控制面与知识服务两侧解析出同一稳定库名（ecpknw_<sha256 前 24>，不含 PID，
// 跨进程/重启同库）；显式 KNOWLEDGE_PG_DB_MAP 映射只读消费，control 不再单边镜像派生规则。
// 快照源与知识服务读同一权威库（唯一口径）。

/** 知识库存储路径：显式 knowledgeStorePath（绝对或 DSH_HOME 相对）优先，缺省用
 *  DSH_HOME/platform/knowledge.sqlite 规范路径（与知识服务构造方的缺省路径一致）。 */
function resolveKnowledgeStorePathForFacade(config: Config): string {
  const home = resolveControlHome();
  if (config.knowledgeStorePath !== undefined) return resolve(home, config.knowledgeStorePath);
  return join(home, 'platform', 'knowledge.sqlite');
}

/** 基础 URL + 知识库存储路径 → 门面库连接串。目标（库名+连接串）由知识包 resolveKnowledgeStoreTarget
 *  公开解析（显式 baseUrl 以 KNOWLEDGE_PG_URL 最高优先级传入，连接串与知识包对同一 base 的
 *  解析完全一致；映射目标库名非法时原样抛稳定码）。control 只解析不建库：门面库由 KnowledgeService
 *  （platform-knowledge store.ts 构造时的 ensurePgKnowledgeDatabase）建库灌 schema。
 *  库尚不存在（control 先于知识服务的部署形态）时返回 undefined，快照源如实不装配——
 *  此时连接只会以「库不存在」报错，不如缺席并留一条 info 日志。 */
export function resolveKnowledgeFacadeUrl(config: Config, baseUrl: string): string | undefined {
  const storePath = resolveKnowledgeStorePathForFacade(config);
  const target = resolveKnowledgeStoreTarget(storePath, { ...process.env, KNOWLEDGE_PG_URL: baseUrl });
  const admin = new PgConnection(withDatabaseName(baseUrl, 'postgres'));
  try {
    const present = admin.prepare('SELECT 1 AS one FROM pg_database WHERE datname = ?').get(target.database);
    if (present === undefined) {
      logger.info('knowledge_snapshot.source_absent', { database: target.database, storePath });
      return undefined;
    }
  } finally {
    admin.close();
  }
  return target.connectionString;
}

/** 把连接串的库段替换为指定库（bootstrap 内只在基础 URL 与派生门面库名之间改写）。 */
function withDatabaseName(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
}

/** 已装配的 PG 知识 store（模块级引用，供进程收尾/测试释放同步桥；service 无知识源 close 钩子）。 */
const knowledgePgStores: PgKnowledgeStore[] = [];

/** WP-C：学习个案自动复盘编排器（部署显式开启且预检通过才构造）。configureControlService 装配，
 *  startControlRuntime 把 poll 挂进调度拍。按 service 实例关联（WeakMap）：重复 configure 只
 *  重置本实例的装配态，不串扰其他实例；无参读取仅供旧测试兼容，运行时一律按实例查询。 */
const knowledgeReviewJobs = new WeakMap<PlatformControlService, KnowledgeReviewJob>();
/** 复盘编排器装配时对应的 runner 应用 id（与 job 同生命周期）：启动重建按它分页扫复盘 Run。 */
const knowledgeReviewRunnerApps = new WeakMap<PlatformControlService, string>();
let lastKnowledgeReviewJob: KnowledgeReviewJob | undefined;

/** 已装配复盘编排器的只读引用（诊断与回归测试用）：传 service 按实例查询（运行时口径）；
 *  无参返回最近一次 configure 的装配态（旧测试兼容）。默认关闭、显式开启但预检未过时均为
 *  undefined——「开启但未配好」与「默认关闭」经预检日志区分，编排器缺席时两态都不领取个案。 */
export function currentKnowledgeReviewJob(service?: PlatformControlService): KnowledgeReviewJob | undefined {
  return service === undefined ? lastKnowledgeReviewJob : knowledgeReviewJobs.get(service);
}

/** 已装配复盘编排器 runner 应用 id 的只读引用（启动重建按它取复盘 Run 的 appId 分页）：
 *  口径同 currentKnowledgeReviewJob（按实例查询），无实例/未装配返回 undefined。 */
export function currentKnowledgeReviewRunnerApp(service: PlatformControlService): string | undefined {
  return knowledgeReviewRunnerApps.get(service);
}

/** 启动重建候选收集：按 appId 分页扫 runList（updated_at DESC），逐页经 reviewLaunchIdsOf
 *  过滤出在飞复盘 Run 的派发标记并去重。终止条件防 total 变化导致的死循环（offset 单调前进，
 *  空页即停）。 */
export function collectReviewLaunchIds(store: PlatformStoreLike, appId: string, pageSize = 200): string[] {
  const launchIds = new Set<string>();
  let offset = 0;
  for (;;) {
    const page = store.runList(appId, offset, pageSize);
    for (const launchId of reviewLaunchIdsOf(page.items)) launchIds.add(launchId);
    if (page.items.length === 0 || offset + pageSize >= page.total) break;
    offset += pageSize;
  }
  return [...launchIds];
}

/** 启动重建的权威回查（restoredRun 端口实现）：按派发标记经幂等键查权威 Run，只在确认该
 *  Run 是本编排派出的 knowledge-review Run（封闭输入合同，字段口径同 review-dispatch 的
 *  幂等复用核实与 validateDispatchRequest 校验）且 case 输入能完整解析为 ReviewCaseRef 时
 *  返回真实 runId/caseRef——编排器据此把占位升级为 watching，poll 按权威终态结算。其余
 *  （查无 Run / kind 或 schemaVersion 或 launchId 不符 / case 字段残缺）一律 undefined，
 *  编排器维持 failed 占位（只防重派），绝不猜输入结构。 */
export function reviewRestoredRunOf(store: PlatformStoreLike, appId: string, launchId: string): ReviewRestoredRun | undefined {
  const run = store.runByIdempotencyKey(appId, launchId);
  if (run === undefined) return undefined;
  const input = run.input as { kind?: unknown; schemaVersion?: unknown; launchId?: unknown; case?: unknown } | undefined;
  if (input?.kind !== 'knowledge-review' || input.schemaVersion !== 1 || input.launchId !== launchId) return undefined;
  const file = input.case as ReviewCaseContextFile | undefined;
  if (file?.schemaVersion !== 1) return undefined;
  for (const key of ['caseId', 'pluginId', 'orgId'] as const) {
    if (typeof file[key] !== 'string' || !file[key].trim()) return undefined;
  }
  if ((file.region !== undefined && typeof file.region !== 'string')
    || (file.projectId !== undefined && typeof file.projectId !== 'string')) {
    return undefined;
  }
  const source = file.sourceEvent;
  if (source !== undefined
    && (typeof source.eventId !== 'string' || typeof source.kind !== 'string' || typeof source.runId !== 'string')) {
    return undefined;
  }
  return {
    runId: run.runId,
    caseRef: {
      caseId: file.caseId,
      pluginId: file.pluginId,
      orgId: file.orgId,
      ...(file.region !== undefined ? { region: file.region } : {}),
      ...(file.projectId !== undefined ? { projectId: file.projectId } : {}),
      ...(source !== undefined
        ? { sourceEvent: { eventId: source.eventId, kind: source.kind, runId: source.runId } }
        : {}),
    },
  };
}

/** WP-C：复盘运行装配计划（按登记的 knowledge-review 场景经 planFromScenario 生成）。与编排器
 *  同生命周期（configure 重建），供部署核对复盘应用的队形口径与回归测试断言。 */
const knowledgeReviewPlans = new WeakMap<PlatformControlService, OrchestrationPlan>();
let lastKnowledgeReviewPlan: OrchestrationPlan | undefined;

/** 已装配复盘运行装配计划的只读引用：口径同 currentKnowledgeReviewJob（按实例查询）。 */
export function currentKnowledgeReviewPlan(service?: PlatformControlService): OrchestrationPlan | undefined {
  return service === undefined ? lastKnowledgeReviewPlan : knowledgeReviewPlans.get(service);
}

/** WP-C 派发护栏（fail-closed）：本实例的编排器装配态缺席（默认关闭、重新 configure 关闭、
 *  或预检未过——runner/scopes/派发环/场景登记缺一）时，任何复盘派发意图一律按显式错误码拒绝，
 *  绝不绕过装配直连运行通道；编排器侧按重试→死信处置。 */
export function ensureKnowledgeReviewDispatchAdmission(service?: PlatformControlService): void {
  if (currentKnowledgeReviewJob(service) === undefined) {
    throw new PlatformError('KNOWLEDGE_REVIEW_RUNNER_UNCONFIGURED', 'knowledge-review 编排器未装配（disabled 或预检未过/场景未登记）');
  }
}

/** WP-C：复盘运行的真实装配——登记的 knowledge-review 场景经 planFromScenario 生成规范计划。
 *  场景未登记或资产畸形 → undefined（预检按 scenario_unregistered fail-closed，编排器缺席）。 */
const knowledgeReviewPlanAsset = (): OrchestrationPlan | undefined => {
  try {
    const registry = createBuiltinScenarioRegistry();
    if (!registry.has(KNOWLEDGE_REVIEW_SCENARIO_ID)) return undefined;
    return planFromScenario({ scenario: registry.get(KNOWLEDGE_REVIEW_SCENARIO_ID), planId: KNOWLEDGE_REVIEW_PLAN_ID, version: 1 });
  } catch {
    return undefined;
  }
};

/** 释放 configureControlService 装配的 PG 知识连接（幂等，可重复调用）。 */
export function closeKnowledgeSnapshotSources(): void {
  for (const store of knowledgePgStores.splice(0)) store.close();
}

/** ENT-05：服务内部创建 Run 入队时在连接器台账里的稳定标识。QUEUED 只表示到达控制面
 *  outbox，永远不推断外部业务写入成功。 */
const RUN_QUEUE_CONNECTOR_ID = 'connector.control-run-dispatch';
const RUN_QUEUE_TARGET = 'control:run-outbox';

/** Register the deployment-scoped executor, tenant scope and knowledge snapshot source on a
 *  freshly constructed service. Both entry points call this instead of duplicating the wiring. */
export function configureControlService(
  service: PlatformControlService, config: Config,
  installed: Pick<HttpKnowledgeAccessOptions, 'reviewDelegation'> = {},
): void {
  // Validate before mutating the service, including callers that bypass deployment/Cordis parsing.
  config = validateConfig(config);
  // PG 地址只标识存储位置。仅非生产的显式开发替身可选择本地快照。
  const developmentSnapshot = !config.knowledgeServiceUrl && process.env.NODE_ENV !== 'production'
    && process.env.DSH_DEVELOPMENT_DOUBLE === '1';
  const knowledgePgUrl = resolveKnowledgePgUrl(config);
  // 队形执行（首批、显式入口、默认关闭）：开关只随部署配置装配一次。
  service.setFormationEnabled(config.formation?.enabled === true);
  // WP-03 决策开关：部署级取值只装配一次；未配置时沿用缺省（七个全 off，关闭语义）。
  service.setDecisionSwitches(config.decisionSwitches ?? DEFAULT_DECISION_SWITCHES);
  if (config.worker) {
    // Persist exit evidence in launch_attempts so it survives control-process restarts.
    const evidence = {
      record: (launchId: string, proven: boolean) => service.recordExitEvidence(launchId, proven),
      read: (launchId: string) => service.readExitEvidence(launchId),
    };
    // C3：把声明的本地短时凭据租约装配成派发时的 credentialSource（值只在白名单内进入子进程）。
    const workerConfig = config.worker.credentialLease
      ? {
          ...config.worker,
          credentialSource: staticEnvCredentialSource({
            envVar: config.worker.credentialLease.envVar,
            ttlMs: config.worker.credentialLease.ttlMs,
          }),
        }
      : config.worker;
    // W6：开发替身豁免只随 run-live 注入的 DSH_DEVELOPMENT_DOUBLE='1'（与 --development-double
    // 同语义）在此装配点生效；validateConfig 不收 deployment 数据的 developmentDouble，故不改
    // 校验面，只装配进 child-process 执行器（env 全量继承、artifact 路径豁免）。
    const developmentDouble = workerConfig.mode === 'child-process' && process.env.DSH_DEVELOPMENT_DOUBLE === '1';
    const launchConfig = developmentDouble ? { ...workerConfig, developmentDouble: true } : workerConfig;
    // W6：同一豁免装配进控制面——替身只能报 runtime-process 退出证明（绝不冒称域证明），
    // required 策略下不豁免则 run 必落 EXIT_SCOPE_INSUFFICIENT；服务侧留 warn 痕迹不静默。
    service.setDevelopmentDouble(developmentDouble);
    service.setExecutor(
      launchConfig.mode === 'child-process'
        ? new ChildProcessWorkerExecutor(launchConfig, evidence)
        : new DshProfileExecutor(launchConfig, undefined, evidence),
    );
  }
  service.setKnowledgeScope(config.knowledgeScope);
  // L1/L2/L3：配置 knowledgeServiceUrl 时控制面经认证 HTTP 访问同一权威服务实例（§3）；
  // 未配置且运行在 DSH bundle 同进程时，由 cordis 装配注入 InProcessKnowledgeAccess。
  if (config.knowledgeServiceUrl) {
    // DSH-006/007：员工通道与服务间路由分凭据。配置了专用凭据后，服务路由（绑定/发布写/回执）
    // 只用对应凭据且不携带主体转发头；未配置时回落通道 token（D05 §4 显式开发态）。
    const remote = new HttpKnowledgeAccess(config.knowledgeServiceUrl, {
      // 审核签发器只交给权威服务，学习投递专用地址不持有此能力。
      reviewDelegation: installed.reviewDelegation,
      ...(config.knowledgeServiceToken !== undefined ? { token: config.knowledgeServiceToken } : {}),
      ...(config.knowledgeServiceRouteToken !== undefined ? { serviceToken: config.knowledgeServiceRouteToken } : {}),
      ...(config.knowledgeServiceValidatorToken !== undefined ? { validatorToken: config.knowledgeServiceValidatorToken } : {}),
      correlationId: () => currentCorrelation()?.correlationId,
    });
    service.setKnowledgeAccess(remote);
    service.setKnowledgeBinder(null);
    service.setKnowledgeCommandBinder(async request => {
      if (process.env.NODE_ENV === 'production' && !config.knowledgeServiceRouteToken) {
        throw new PlatformError('RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE', '未配置绑定服务凭据');
      }
      return bindingResult(await remote.bindKnowledge(principalOf(request), bindingInput(request)));
    });
    service.setKnowledgeBindingPolicy('service');
  } else {
    service.setKnowledgeCommandBinder(null);
    service.setKnowledgeBindingPolicy(developmentSnapshot && knowledgePgUrl ? 'development-double'
      : knowledgePgUrl ? 'service' : 'unconfigured');
  }
  // 缺身份时命令保留为待重试，不准从本地快照补写。
  service.setServiceIdentity(config.serviceIdentity);
  // ADR-0005 D2/T04：学习个案投递面（分进程部署）。只装配投递访问面，不改变 Run 知识绑定
  // 策略——绑定仍由上面 knowledgeServiceUrl/knowledgeStorePath 分支裁决。capture sink 在无
  // 进程内 knowledge bundle 的部署经此访问面把个案开到权威服务（KA11：控制面仍不直接写库）。
  if (!config.knowledgeServiceUrl && config.knowledgeCaptureServiceUrl) {
    service.setKnowledgeAccess(
      new HttpKnowledgeAccess(config.knowledgeCaptureServiceUrl, {
        ...(config.knowledgeServiceToken !== undefined ? { token: config.knowledgeServiceToken } : {}),
        ...(config.knowledgeServiceRouteToken !== undefined
          ? { serviceToken: config.knowledgeServiceRouteToken }
          : {}),
        correlationId: () => currentCorrelation()?.correlationId,
      }),
    );
  }
  // api-cli 独立进程入口没有 cordis bundle，不会跑 cordis apply 里的 sink 装配——这里按已装配
  // 的访问面装配投递 sink（学习个案 → 权威服务 /learning/cases/open，幂等开案）。DSH bundle 入口
  // 随后在 cordis apply 用三级 sink（进程内优先）覆盖本装配。没有访问面时不装配：泵如实返回
  // 零投递，绝不静默吞事件。
  const captureAccess = service.getKnowledgeAccess();
  // WP-C：学习个案自动复盘（默认关闭，部署配置显式开启）。编排器只做轮询/去重/重试退避/
  // 死信/组织预算/递归护栏，派发经注入端口。派发适配器 fail-closed：复盘 worker profile 的
  // plan 是部署资产（经 service.dispatch 派发需要复盘 app），未装配 runner 前派发按重试→
  // 死信处置并留日志，绝不静默丢弃个案。轮询 scope 来自部署配置 scopes（learningCases 按
  // 插件过滤）；个案开启事件另经下面的 sink 实时喂入，两路共用同一去重 registry。
  const reviewConfig = config.knowledgeReview;
  knowledgeReviewJobs.delete(service);
  knowledgeReviewRunnerApps.delete(service);
  lastKnowledgeReviewJob = undefined;
  knowledgeReviewPlans.delete(service);
  lastKnowledgeReviewPlan = undefined;
  if (reviewConfig?.enabled === true && captureAccess) {
    // 预检（fail-closed，不领取个案）：runner 配置与非空 scopes 是开启的硬前提；受管派发依赖
    // 调度拍的 outbox 泵（dispatchOutbox → dispatchRun），worker/调度未装配时同样拒绝；复盘
    // 运行的真实装配依赖登记的 knowledge-review 场景（装配计划经 planFromScenario 生成）。
    // 预检失败只记显式错误并保持编排器缺席——与「默认关闭」（无日志、不领取）可区分。
    const runner = reviewConfig.runner;
    const scopeCount = (reviewConfig.scopes ?? []).length;
    const dispatchLoopReady = config.worker !== undefined && config.scheduler?.enabled !== false;
    const reviewPlan = knowledgeReviewPlanAsset();
    const preflightFailure = runner === undefined
      ? 'runner_missing'
      : scopeCount === 0
        ? 'scopes_missing'
        : reviewPlan === undefined
          ? 'scenario_unregistered'
          : dispatchLoopReady
            ? undefined
            : 'dispatch_loop_missing';
    if (preflightFailure !== undefined || runner === undefined || reviewPlan === undefined) {
      logger.error('knowledge_review.preflight_failed', { reason: preflightFailure ?? 'runner_missing' });
    } else {
      const reviewPrincipal: KnowledgePrincipal = { actorId: 'service:platform-control', kind: 'service' };
      const reviewScopes: KnowledgeContext[] = (reviewConfig.scopes ?? []).map((scope) => ({
        pluginId: scope.pluginId,
        ...(scope.projectId !== undefined ? { projectId: scope.projectId } : {}),
        ...(scope.orgId !== undefined ? { orgId: scope.orgId } : {}),
        ...(scope.region !== undefined ? { region: scope.region } : {}),
      }));
      const reviewRunner = runner;
      const runnerAdmission = {
        appId: reviewRunner.appId,
        appVersion: reviewRunner.appVersion,
        principal: reviewRunner.principal,
      };
      // 个案终态查询（知识端）：SUCCEEDED 后还须查到个案已离开 PENDING 才承认完成；
      // 查询不到确切状态一律按未完成结算（派发回执不替代知识事实）。
      // 同一权威 getter 同时接给派发适配器与编排器（重建结算同口径），不另建请求。
      const reviewCaseStatus = async (caseId: string, caseRef: ReviewCaseRef) => {
        const context: KnowledgeContext = {
          pluginId: caseRef.pluginId,
          ...(caseRef.projectId !== undefined ? { projectId: caseRef.projectId } : {}),
          ...(caseRef.orgId !== undefined ? { orgId: caseRef.orgId } : {}),
          ...(caseRef.region !== undefined ? { region: caseRef.region } : {}),
        };
        // 精确取案：知识端 learningCases 支持 caseId 过滤（旧类型兼容，局部变量传入）；
        // 返回仍按 caseId 复核，作用域固定在个案自身的租户/项目上下文。
        const lookup = { caseId, limit: 1 };
        const records = await captureAccess!.learningCases(reviewPrincipal, context, lookup);
        return records.find((record) => record.caseId === caseId)?.status;
      };
      const reviewDispatch = createKnowledgeReviewDispatch(service, {
        appId: reviewRunner.appId,
        appVersion: reviewRunner.appVersion,
        principal: reviewRunner.principal,
        caseStatus: reviewCaseStatus,
      });
      const reviewJob = createKnowledgeReviewJob({
      access: {
        async pendingCases(limit) {
          // 拉取前 runner 准入（与派发前复查同一实现）：未登记/非 ACTIVE/非专用复盘应用时
          // 上抛，编排器按 poll_failed 如实记录，本拍不取案不占重试——应用注册完成后自愈。
          ensureReviewRunnerAdmission(service, runnerAdmission);
          const refs: ReviewCaseRef[] = [];
          for (const scope of reviewScopes) {
            const cases = await captureAccess.learningCases(reviewPrincipal, scope, { status: 'PENDING', limit });
            for (const record of cases) {
              refs.push({
                caseId: record.caseId,
                pluginId: record.pluginId,
                orgId: record.orgId,
                ...(record.region !== undefined ? { region: record.region } : {}),
                ...(record.projectId !== undefined ? { projectId: record.projectId } : {}),
                sourceEvent: {
                  eventId: record.sourceEvent.eventId,
                  kind: record.sourceEvent.kind,
                  runId: record.sourceEvent.runId,
                },
              });
            }
          }
          return refs.slice(0, limit);
        },
      },
      dispatchRun: async (request) => {
        // 派发护栏（fail-closed）：本实例装配态被重新 configure 重置（关闭/预检未过）后，
        // 在途派发意图一律拒绝，编排器按重试→死信处置，绝不绕过装配继续建 Run。
        ensureKnowledgeReviewDispatchAdmission(service);
        return reviewDispatch(request);
      },
      // 启动重建的权威接线：回查按派发标记经幂等键取真实 Run（占位升级 watching），状态经
      // 权威 store runGet 只读读取（缺席/读不到一律保守等待）。接线缺席时重建永远停在
      // failed 占位——恢复 Run 无从 settle/重试，这是本接线要消除的缺口。
      restoredRun: (launchId) => reviewRestoredRunOf(service.getStorePort(), reviewRunner.appId, launchId),
      runState: (runId) => service.getStorePort().runGet(runId)?.snapshot.state,
      // 重建占位结算的知识端个案终态：与派发适配器同一权威 getter（见上）——缺席/查询失败/
      // PENDING 一律按未确认结算，接线补齐后 SUCCEEDED + 个案已处置才能 restore_completed。
      caseStatus: reviewCaseStatus,
      config: {
        enabled: true,
        ...(reviewConfig.maxAttemptsPerCase !== undefined ? { maxAttemptsPerCase: reviewConfig.maxAttemptsPerCase } : {}),
        ...(reviewConfig.maxConcurrentPerOrg !== undefined ? { maxConcurrentPerOrg: reviewConfig.maxConcurrentPerOrg } : {}),
        ...(reviewConfig.retryBaseMs !== undefined ? { retryBaseMs: reviewConfig.retryBaseMs } : {}),
        ...(reviewConfig.pollLimit !== undefined ? { pollLimit: reviewConfig.pollLimit } : {}),
        ...(reviewConfig.contextDirectory !== undefined ? { contextDirectory: reviewConfig.contextDirectory } : {}),
      },
    });
    knowledgeReviewJobs.set(service, reviewJob);
    knowledgeReviewRunnerApps.set(service, reviewRunner.appId);
    knowledgeReviewPlans.set(service, reviewPlan);
    lastKnowledgeReviewJob = reviewJob;
    lastKnowledgeReviewPlan = reviewPlan;
    logger.info('knowledge_review.enabled', {
      runner: `${reviewRunner.appId}@${reviewRunner.appVersion}`,
      principal: reviewRunner.principal.actorId,
      scopes: reviewScopes.length,
      plan: reviewPlan.planId,
    });
    }
  }
  if (captureAccess) {
    service.setKnowledgeCaptureSink(({ event, context }) => {
      return captureAccess.learningCaseOpen(
        {
          actorId: 'service:platform-control', kind: 'service',
          ...(context.orgId !== undefined ? { orgId: context.orgId } : {}),
          ...(context.region !== undefined ? { region: context.region } : {}),
          ...(event.semantics?.clinical ? { pluginIds: [context.pluginId] } : {}),
        },
        context,
        {
          sourceEvent: toLearningCaseSourceEvent(event),
          hypothesisKey: 'PENDING_ANALYSIS',
        },
      ).then((opened) => {
        // WP-C：个案开启成功即喂自动复盘（未开启时编排器缺席，如实跳过）。
        const review = knowledgeReviewJobs.get(service);
        if (review !== undefined) {
          const record = opened.case;
          void review.handleCaseOpened({
            caseId: record.caseId,
            pluginId: record.pluginId,
            orgId: record.orgId,
            ...(record.region !== undefined ? { region: record.region } : {}),
            ...(record.projectId !== undefined ? { projectId: record.projectId } : {}),
            sourceEvent: {
              eventId: record.sourceEvent.eventId,
              kind: record.sourceEvent.kind,
              runId: record.sourceEvent.runId,
            },
          });
        }
        return { outcome: 'PENDING_ANALYSIS' as const, caseId: opened.case.caseId, duplicate: opened.duplicate };
      });
    });
  }
  // 生产和远程模式不直连 PG。非生产测试可在构造后显式选替身，直到首次读取才开连接。
  service.setKnowledgeSnapshotSource(null);
  if (!config.knowledgeServiceUrl && process.env.NODE_ENV !== 'production' && knowledgePgUrl) {
    let store: PgKnowledgeStore | undefined;
    service.setKnowledgeSnapshotSource((app, projectId, scope, options) => {
      if (service.knowledgeBindingPolicyOf() !== 'development-double') return undefined;
      if (!store) {
        const facadeUrl = resolveKnowledgeFacadeUrl(config, knowledgePgUrl);
        if (!facadeUrl) throw new PlatformError('RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE');
        store = new PgKnowledgeStore({ connectionString: facadeUrl });
        knowledgePgStores.push(store);
      }
      return bindKnowledgeSnapshotPg(store.getConnection(), app, projectId, scope, options);
    });
  }
  // WP-13：决定包路由来源。两个过渡目录文件都未配置时路由为空，内核按 NO_QUALIFIED_ROUTE
  // 如实拒绝开包；文件读不到或不合 schema 时由加载器原样抛出（部署错误不静默降级）。
  service.setDecisionRouting(createRoutingSource({
    ...(config.postDirectory !== undefined ? { postDirectoryFile: config.postDirectory.file } : {}),
    ...(config.projectDirectory !== undefined ? { projectDirectoryFile: config.projectDirectory.file } : {}),
  }).routingOf);
  // ENT-05：控制存储为 PG 时把服务内部创建的 Run 入队记进连接器台账（QUEUED）；SQLite 分支
  // 不装配，保持 RunRepository 的默认 no-op。
  const store = service.getStorePort();
  if (store instanceof PgPlatformStore) {
    const ledger = createPgWriteLedger(store.db, undefined, createOutboundThrottle());
    service.setRunQueuedHook((record) => {
      ledger.recordQueued(record.runId, RUN_QUEUE_CONNECTOR_ID, RUN_QUEUE_TARGET);
    });
  }
  // FAL-01：启动时把异常处置目录编目进控制库（幂等）。编目失败不阻断启动，但必须留日志——
  // 目录缺失会被查询当成「合同缺失」，不能静默。SQLite 已删除，控制库一律按 PG 方言走
  // INSERT ... ON CONFLICT DO NOTHING。
  try {
    seedFaultCatalog(store.db, undefined, 'pg');
  } catch (error) {
    console.error('[fault-catalog] startup seed failed (non-blocking):', error);
  }
}

/** STG-05 排空/暂停的结局：paused 恒为 true（本函数先停调度器）；drained 是本次排空期间离开在途
 *  集合的 Run 数；markedUnknown 是超时后经既有 UNKNOWN 处置落终态的 Run 数。 */
export interface DrainReport {
  paused: true;
  drained: number;
  markedUnknown: number;
}

/** 排空节奏：timeoutMs 是在途 Run 自然到终态的最长等待；超时后交既有 UNKNOWN 处置。 */
export interface DrainOptions {
  timeoutMs?: number;
  pollMs?: number;
}

/** 排空端口：在途判定与 UNKNOWN 处置都由调用方接控制面既有能力，本函数只做编排。 */
export interface DrainPorts {
  /** 读当前在途 Run（与启动栅栏同一判定：state 为 STARTING/RUNNING）。 */
  inFlightRuns(): StartupFenceRun[];
  /** 超时后的既有 UNKNOWN 处置（service.reconcileOrphans），返回值只作观测，不参与计数。 */
  reconcileOrphans(): number;
  /** 先停调度器，停止新派发。 */
  stopScheduler(): void;
  now?(): number;
  sleep?(ms: number): Promise<void>;
}

/** 写切换前排空：先停调度器，再轮询在途 Run 直到全到终态或超时；超时后调用既有 UNKNOWN 处置，
 *  不新造原因码。返回 paused/drained/markedUnknown 三项事实。 */
export async function drainAndPause(ports: DrainPorts, options: DrainOptions = {}): Promise<DrainReport> {
  ports.stopScheduler();
  const timeoutMs = options.timeoutMs ?? 30_000;
  const pollMs = options.pollMs ?? 250;
  const now = ports.now ?? (() => Date.now());
  const sleep = ports.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const initial = ports.inFlightRuns().length;
  const deadline = now() + timeoutMs;
  let remaining = initial;
  while (remaining > 0 && now() < deadline) {
    await sleep(pollMs);
    remaining = ports.inFlightRuns().length;
  }
  let markedUnknown = 0;
  if (remaining > 0) {
    const before = remaining;
    ports.reconcileOrphans();
    remaining = ports.inFlightRuns().length;
    markedUnknown = before - remaining;
  }
  return { paused: true, drained: initial - remaining, markedUnknown };
}

export interface ControlRuntime {
  /** True when a platform-owned scheduler was assembled (worker configured and enabled). */
  readonly schedulerStarted: boolean;
  /** Stop the scheduler; safe to call when none was started. */
  stop(): void;
  /** STG-05：停调度器并排空在途 Run（超时交既有 UNKNOWN 处置）。 */
  drainAndPause(options?: DrainOptions): Promise<DrainReport>;
  /** STG-05：重新启动调度器；未装配调度器时 no-op。 */
  resume(): void;
}

/** 当前进程装配的控制运行时：HTTP 运维面（排空/恢复）从这里取调度器与在途处置端口。
 *  未装配（只读进程或测试直接构造 service）时为 undefined，管理路由如实回部署缺口。 */
let activeControlRuntime: ControlRuntime | undefined;
export const currentControlRuntime = (): ControlRuntime | undefined => activeControlRuntime;

/** 在途 Run 的读取口径（与启动栅栏同一判定）；启动对账与写切换排空共用。 */
const inFlightRunsOf = (runs: RunRepository): StartupFenceRun[] => {
  const inFlight: StartupFenceRun[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = runs.list(undefined, offset, 100);
    for (const run of page.items) {
      if (run.snapshot.state !== 'STARTING' && run.snapshot.state !== 'RUNNING') continue;
      inFlight.push({ runId: run.runId, state: run.snapshot.state, revision: run.snapshot.revision });
    }
    if (page.items.length < 100) return inFlight;
  }
};

/** STG-11：启动续跑的结果——已复位为 QUEUED、因活动 Run 或位点已变而跳过、单条失败三类 Run。 */
export interface ResumeRequeueReport {
  requeued: string[];
  skipped: string[];
  failed: string[];
}

/** 续跑复位的审计动作（取代原先只入队的 RUN_RESUME_ENQUEUED）：RUNNING → QUEUED 的新 attempt 复位。 */
const RUN_RESUMED_AS_NEW_ATTEMPT = 'RUN_RESUMED_AS_NEW_ATTEMPT';

/** 因 RUN-01（同一 Work 只一个活动 Run）跳过复位的审计动作。 */
const RUN_RESUME_SKIPPED_ACTIVE_RUN = 'RUN_RESUME_SKIPPED_ACTIVE_RUN';

/** STG-11 启动续跑：把重启后仍 RUNNING 且租约失效的 Run 在同一事务内复位为 QUEUED（新 attempt：
 *  revision/fencingToken 各 +1，输入、dispatchedThrough 与完成栅栏保留），并让派发消息可用。
 *  幂等：复位后状态不再是 RUNNING，重复启动的扫描不会再选中它；同一 Work 另有活动 Run 时跳过并
 *  审计（RUN-01）。扫描或单条失败只记日志，不阻断启动。 */
export function requeueResumableRuns(
  service: PlatformControlService,
  now: string,
  limit = 50,
): ResumeRequeueReport {
  const report: ResumeRequeueReport = { requeued: [], skipped: [], failed: [] };
  const store = service.getStorePort();
  let positions;
  try {
    positions = service.resumableRuns(now, limit);
  } catch (error) {
    console.error('[control] startup resume scan failed (continuing):', error);
    return report;
  }
  for (const position of positions) {
    try {
      const outcome = store.transaction((): 'RESET' | 'SKIPPED' | 'STALE' => {
        const reset = resetResumableRun(store.db, position, now);
        if (reset.outcome === 'ACTIVE_RUN_EXISTS') {
          store.audit('service:startup', RUN_RESUME_SKIPPED_ACTIVE_RUN, position.runId, {
            activeRunId: reset.activeRunId,
            state: position.state,
            dispatchedThrough: position.dispatchedThrough,
          });
          return 'SKIPPED';
        }
        if (reset.outcome === 'STALE') return 'STALE';
        const existing = store.outboxForRun(position.runId);
        if (existing === undefined) store.outboxEnqueue(position.runId, now);
        else if (existing.state !== 'PENDING') store.outboxRelease(existing.messageId, RUN_RESUMED_AS_NEW_ATTEMPT);
        store.audit('service:startup', RUN_RESUMED_AS_NEW_ATTEMPT, position.runId, {
          from: position.state,
          to: 'QUEUED',
          dispatchedThrough: position.dispatchedThrough,
          revision: position.revision + 1,
        });
        return 'RESET';
      });
      if (outcome === 'RESET') report.requeued.push(position.runId);
      else report.skipped.push(position.runId);
    } catch (error) {
      report.failed.push(position.runId);
      console.error(`[control] startup resume requeue failed for ${position.runId} (continuing):`, error);
    }
  }
  return report;
}

/** Shared startup sequence: reconcile-then-schedule under the fixed service principals so both
 *  entries leave identical audit provenance. Scheduler-disabled configurations start zero
 *  dispatch loops. */
export function startControlRuntime(service: PlatformControlService, config: Config): ControlRuntime {
  if (config.reconcileOnStartup) {
    // R10：恢复栅栏先于孤儿对账。SQLite 旁车 `recovery-epoch` 文件已随 SQLite 删除：一律改读库内
    // recovery_fence 已装代次，把 recovery_epoch 落后的在途行作废、受影响的 Run 记 UNKNOWN
    // （幂等，不改 installed_epoch）。库里没有栅栏行时保留既有告警，不静默当作「已最新」。
    // 扫描失败只记日志继续，不让进程崩在启动路径上。
    // 端口全部用既有 store 能力实现：读在途、走 RunRepository 的既有迁移、审计走 store.audit。
    const store = service.getStorePort();
    const runs = new RunRepository(store);
    try {
      const reconciled = reconcileSupersededAfterRestore({
        db: store.db,
        ports: {
          inFlightRuns: (): StartupFenceRun[] => inFlightRunsOf(runs),
          markRunUnknown: (input) => {
            try {
              runs.apply(input.runId, { type: 'unknown', reason: input.reason }, input.expectedRevision, input.actor);
              return true;
            } catch {
              // 修订过期/状态已变：拒绝迁移，由内核记入 runsSkipped，不抛。
              return false;
            }
          },
          audit: (actor, action, target, details) => store.audit(actor, action, target, details),
        },
        actor: 'service:startup',
        now: new Date().toISOString(),
      });
      if (reconciled.skipped) {
        console.warn(
          '[control] startup fence skipped: control store has no sidecar recovery-epoch (AUTHORITY_EPOCH_UNAVAILABLE_PG)',
        );
      } else {
        console.info(
          `[control] startup superseded reconcile: installed=${String(reconciled.installedEpoch)} reconciled=${String(reconciled.reconciled)} skipped=${String(reconciled.runsSkipped.length)}`,
        );
      }
    } catch (error) {
      console.error('[control] startup superseded reconcile failed (continuing):', error);
    }
    service.reconcileOrphans({ actorId: 'service:startup', kind: 'service' });
  }
  // WP-C 启动重建：对账已按库内事实结算之后（reconcileOnStartup 分支），把本编排派出、仍未
  // 到终态的复盘 Run 的派发标记回灌去重 registry——重启后同一 caseId 不再重复 admit / 重复
  // 结局追踪。装配态缺席（默认关闭/预检未过）如实跳过；收集或回灌失败只记日志，不阻断启动。
  const knowledgeReviewRestoreJob = currentKnowledgeReviewJob(service);
  const knowledgeReviewRestoreApp = currentKnowledgeReviewRunnerApp(service);
  if (knowledgeReviewRestoreJob !== undefined && knowledgeReviewRestoreApp !== undefined) {
    try {
      const launchIds = collectReviewLaunchIds(service.getStorePort(), knowledgeReviewRestoreApp);
      knowledgeReviewRestoreJob.restoreLaunches(launchIds);
      if (launchIds.length > 0) {
        console.info(`[control] knowledge review restore: launches=${String(launchIds.length)}`);
      }
    } catch (error) {
      console.error('[control] knowledge review restore failed (continuing):', error);
    }
  }
  let scheduler: RunScheduler | undefined;
  if (config.worker && config.scheduler?.enabled !== false) {
    // STG-11：对账之后仍 RUNNING 且租约失效的 Run 重新入队（幂等、写审计、失败不阻断启动）；
    // 排在调度器启动前，首拍就能认领这些派发意图。
    const resumed = requeueResumableRuns(service, new Date().toISOString());
    if (resumed.requeued.length > 0 || resumed.failed.length > 0) {
      console.info(
        `[control] startup resume requeue: requeued=${String(resumed.requeued.length)} skipped=${String(resumed.skipped.length)} failed=${String(resumed.failed.length)}`,
      );
    }
    // 抽检采样：只有部署配置了抽检策略才构造服务并注入调度拍；未配置时调度器不采样，
    // 与未接线前的行为一致。样本与控制面同库，操作审计走 store 的同一写口。
    const spotCheckPolicy = config.spotCheck;
    const store = spotCheckPolicy === undefined ? undefined : service.getStorePort();
    const spotCheck = store === undefined || spotCheckPolicy === undefined
      ? undefined
      : createSpotCheckService({
          db: store.db,
          policyOf: () => spotCheckPolicy,
          now: () => new Date().toISOString(),
          audit: (actor, action, target, details) => store.audit(actor, action, target, details),
        });
    const knowledgeReviewJob = currentKnowledgeReviewJob(service);
    scheduler = new RunScheduler(
      service,
      config.scheduler?.intervalMs ?? 5000,
      { actorId: 'service:scheduler', kind: 'service' },
      {
        ...(spotCheck === undefined ? {} : { spotCheck }),
        // WP-C：学习个案自动复盘泵（部署显式开启时 configureControlService 已构造编排器）。
        ...(knowledgeReviewJob === undefined ? {} : { knowledgeReview: { poll: () => knowledgeReviewJob.poll() } }),
      },
    );
    scheduler.start();
  }
  const stopScheduler = () => scheduler?.stop();
  const runtimeRuns = new RunRepository(service.getStorePort());
  const runtime: ControlRuntime = {
    schedulerStarted: scheduler !== undefined,
    stop: () => {
      stopScheduler();
      if (activeControlRuntime === runtime) activeControlRuntime = undefined;
    },
    drainAndPause: (options) => drainAndPause({
      inFlightRuns: () => inFlightRunsOf(runtimeRuns),
      // 复用启动对账的既有 UNKNOWN 处置（HOST_RESTARTED_RECONCILIATION_REQUIRED），不新造原因码。
      reconcileOrphans: () => service.reconcileOrphans({ actorId: 'service:cutover', kind: 'service' }).failed,
      stopScheduler,
    }, options),
    resume: () => scheduler?.start(),
  };
  activeControlRuntime = runtime;
  return runtime;
}
