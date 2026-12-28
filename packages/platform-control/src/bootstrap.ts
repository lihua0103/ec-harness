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
import { pathToFileURL } from 'node:url';
import {
  createAutonomousLearningLoopRunner,
  type AutonomousLearningLoopConfig,
  type LearningLoopScorerPort,
  type LearningLoopWorkPort,
} from './learning/autonomous-learning-loop.js';
import { createLoopActivator } from './learning/autonomous-loop-activator.js';
import { DEFAULT_DECISION_SWITCHES, resolveControlHome, resolveControlPgUrl, resolveStorePath, validateConfig, type Config } from './config.js';
import { PlatformError } from './registry.js';
import { currentCorrelation, logger } from './observability.js';
import { regionReplicaAdmit } from './enterprise/region-topology.js';
import { PgConnection } from './pg/pg-connection.js';
import { resolveSchedulerProgressWiring, type SchedulerProgressWiring } from './scheduling/progress-wiring.js';
import type { ReconcileRedispatchResult } from './scheduling/progress-resume.js';
import { wireRoleEvaluationGateService } from './training/role-evaluation-wiring.js';
import {
  registerRoleEvaluationGateRuntime,
  type PairedClusterBootstrapPort,
} from './training/role-evaluation-gate.js';
import {
  createRoleEvaluationPreregistrations,
  roleEvaluationPreregistrationGetById,
} from './training/role-evaluation-preregistration.js';
import { requireDeploymentOrgId } from './pg/control-session.js';
import { PgPlatformStore, pgWriterLeaseEnabled } from './pg/pg-platform-store.js';
import { createPgWriteLedger } from './integration/pg-write-ledger.js';
import { createOutboundThrottle } from './integration/outbound-throttle.js';
import { ChildProcessWorkerExecutor, staticEnvCredentialSource } from './child-worker.js';
import { spotCheckHoldFindActive } from './autonomy/spot-check-store.js';
import {
  classifyReconcileError,
  isKnownLaunchJob,
  resolveRecoveryAction,
  scopeMatches,
  toReconcileResult,
  type RecoveryRunView,
} from './scheduling/progress-reconciliation.js';
import type { SchedulerScope } from './pg/store/scheduler-progress.js';
import { DshProfileExecutor, type WorkerPracticeBrief } from './worker.js';
import { RunScheduler } from './scheduler.js';
import { createAuditIntegrityPump, type AuditIntegrityPump } from './autonomy/audit-integrity-pump.js';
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

/** 控制存储装配（M5）：控制 PG URL 存在时构造 PgPlatformStore 并注入 service；未配置时
 *  SQLite 已删除：所有模式缺 PG 连接一律拒绝启动，不允许静默回落。 */

/** 生产判定同义口径（原 openControlStore 内判定抽出复用）：显式 env 与进程环境任一为 production 即生产。
 *  双入口注入派步核卡共用本判定（CR02：实际链两调用方均未传 env，双源坍缩同值，无行为变化）。 */
export function isProductionProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return process.env.NODE_ENV === 'production' || env.NODE_ENV === 'production';
}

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
  const production = isProductionProcess(env);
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

/** 知识绑定有效期（秒）：按 worker 超时推算 max(7200, ceil(timeoutMs/1000)*2 + 1800)，
 *  取不到 worker 配置（或超时值不可用）时回落 7200，避免长 Run 在完成/重试前过期。 */
export const knowledgeBindingTtlSeconds = (workerTimeoutMs?: number): number => {
  if (typeof workerTimeoutMs !== 'number' || !Number.isFinite(workerTimeoutMs)) return 7200;
  return Math.max(7200, Math.ceil(workerTimeoutMs / 1000) * 2 + 1800);
};

const bindingInput = (request: RunKnowledgeBindingRequest, workerTimeoutMs?: number) => ({
  pluginId: request.pluginId, projectId: request.projectId,
  ...(request.scenario !== undefined ? { scenario: request.scenario } : {}),
  appId: request.appId, appVersion: request.appVersion,
  releaseDigest: request.releaseDigest, idempotencyKey: request.idempotencyKey,
  // 长 run（队形 lead 约 26 分钟量级）默认 900s 绑定有效期会在完成/重试前过期（RUN_KNOWLEDGE_BINDING_EXPIRED）。
  requestedTtlSeconds: knowledgeBindingTtlSeconds(workerTimeoutMs),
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

/** 释放 configureControlService 装配的 PG 知识连接（幂等，可重复调用）。 */
export function closeKnowledgeSnapshotSources(): void {
  for (const store of knowledgePgStores.splice(0)) store.close();
}

/** ENT-05：服务内部创建 Run 入队时在连接器台账里的稳定标识。QUEUED 只表示到达控制面
 *  outbox，永远不推断外部业务写入成功。 */
const RUN_QUEUE_CONNECTOR_ID = 'connector.control-run-dispatch';
const RUN_QUEUE_TARGET = 'control:run-outbox';

/** EL-06 M4：部署级真实租户/项目（来自显式部署环境，不得用固定全局项目覆盖不同 run）。
 *  两项都给出才构成部署 scope；缺省时 V2 关闭不受影响，V2 开启由解析处显式阻断并报所缺接口。 */
function schedulerProgressDeploymentScope(): { tenantId: string; projectId: string } | undefined {
  const tenantId = (process.env.SCHEDULER_PROGRESS_TENANT_ID ?? '').trim();
  const projectId = (process.env.SCHEDULER_PROGRESS_PROJECT_ID ?? '').trim();
  return tenantId !== '' && projectId !== '' ? { tenantId, projectId } : undefined;
}

/** EL-06 M4：按真实控制存储 PG 连接 + 部署 scope 解析生产注入件。
 *  开关关闭（默认）返回 undefined（不产生任何新写）；开启时缺真实 PG 连接/scope 显式抛错。 */
function resolveBootstrapProgressWiring(service: PlatformControlService): SchedulerProgressWiring | undefined {
  const scope = schedulerProgressDeploymentScope();
  return resolveSchedulerProgressWiring(process.env, {
    conn: service.getStorePort().db as unknown as PgConnection,
    ...(scope !== undefined ? { scope } : {}),
  });
}

// W5D：W5C 生产执行运行时工厂（由组合根在此注入；src/training 路由层不静态依赖它）。
import { createProductionEvaluationExecution } from './training/role-evaluation-execution-runtime.js';

/** W5D：同一组合根缓存的真实存储端口（configureControlService 从 service 取得）与生产执行运行时；
 *  CR04：缓存按 store+db+now 三元组隔离，避免仅按 db 命中而串用不同 service/now 的执行运行时；
 *  api-cli 先 attach 注册的运行时单例保持完整，HTTP 链路经同一注册表取用。 */
type RoleEvaluationProductionStore = NonNullable<ReturnType<PlatformControlService['getStorePort']>>;
type RoleEvaluationProductionExecution = NonNullable<
  Parameters<typeof registerRoleEvaluationGateRuntime>[0]['execution']
>;
let roleEvaluationProductionStore: ReturnType<PlatformControlService['getStorePort']> | undefined;
let roleEvaluationExecutionCache: {
  readonly store: RoleEvaluationProductionStore;
  readonly db: PgConnection;
  readonly now: () => string;
  readonly value: RoleEvaluationProductionExecution;
} | undefined;

/** 按 store+db+now 取同一份生产执行运行时；任一不同即新建并替换缓存，不串用旧实例。 */
function productionEvaluationExecutionOf(
  store: RoleEvaluationProductionStore,
  db: PgConnection,
  now: () => string,
): RoleEvaluationProductionExecution {
  const cached = roleEvaluationExecutionCache;
  if (cached !== undefined && cached.store === store && cached.db === db && cached.now === now) {
    return cached.value;
  }
  const value = createProductionEvaluationExecution({ store, db, now });
  roleEvaluationExecutionCache = { store, db, now, value };
  return value;
}

/** EL-16 评测闸运行时（REV-DSH CR01）：把库连接、时钟与注入的项目簇配对 bootstrap 统计实现
 *  装成评测闸端口、预登记留档读口与登记端口，注册为进程内唯一运行时；http.ts 挂接层构造的
 *  评测服务经注册表取用。重复挂接按最后一次为准；开关关闭不挂载，行为与现状等价。
 *  W5D：组合根已缓存真实存储端口时，按同一 db/now 创建生产执行运行时（W5C），把五口注入评测闸
 *  并把 execute 注册进同一运行时单例；存储端口缺失时仅挂闸、执行路由显式拒绝（fail-closed）。 */
export function attachRoleEvaluationGateRuntime(deps: {
  db: PgConnection;
  now(): string;
  bootstrap: PairedClusterBootstrapPort;
}): void {
  const store = roleEvaluationProductionStore;
  const execution = store === undefined
    ? undefined
    : productionEvaluationExecutionOf(store, deps.db, deps.now);
  const wiring = wireRoleEvaluationGateService({
    db: deps.db,
    now: deps.now,
    bootstrap: deps.bootstrap,
    ...(execution === undefined ? {} : { execution }),
  });
  registerRoleEvaluationGateRuntime({
    gate: wiring.gate,
    preregistrationGet: (preregistrationId) => roleEvaluationPreregistrationGetById(deps.db, preregistrationId),
    preregistrations: createRoleEvaluationPreregistrations({ db: deps.db, now: deps.now }),
    ...(execution === undefined ? {} : { execution }),
  });
}

/** Register the deployment-scoped executor, tenant scope and knowledge snapshot source on a
 *  freshly constructed service. Both entry points call this instead of duplicating the wiring. */
export function configureControlService(
  service: PlatformControlService, config: Config,
): void {
  // Validate before mutating the service, including callers that bypass deployment/Cordis parsing.
  config = validateConfig(config);
  // DEC1C3RB3C：Run 授权受控装配（真实 PG 首绑一次、幂等不替换；非 PG 旧路）——须在服务接收业务前完成。
  service.configureRunAuthorizationWiring();
  // W5D：缓存同一 service 的真实存储端口，供评测闸挂接时创建生产执行运行时（store 传 service.getStorePort()）。
  roleEvaluationProductionStore = service.getStorePort();
  // PG 地址只标识存储位置。仅非生产的显式开发替身可选择本地快照。
  const developmentSnapshot = !config.knowledgeServiceUrl && process.env.NODE_ENV !== 'production'
    && process.env.DSH_DEVELOPMENT_DOUBLE === '1';
  const knowledgePgUrl = resolveKnowledgePgUrl(config);
  // 队形执行（首批、显式入口、默认关闭）：开关只随部署配置装配一次。
  service.setFormationEnabled(config.formation?.enabled === true);
  // WP-03 决策开关：部署级取值只装配一次；未配置时沿用缺省（七个全 off，关闭语义）。
  service.setDecisionSwitches(config.decisionSwitches ?? DEFAULT_DECISION_SWITCHES);
  // EL-06 M4：生产注入（真实控制存储 PG 连接 + 部署真实 scope）；开关关闭返回 undefined。
  const schedulerProgressWiring = resolveBootstrapProgressWiring(service);
  // L1/L2/L3：配置 knowledgeServiceUrl 时控制面经认证 HTTP 访问同一权威服务实例（§3）。
  const remoteKnowledge = config.knowledgeServiceUrl
    ? new HttpKnowledgeAccess(config.knowledgeServiceUrl, {
      ...(config.knowledgeServiceToken !== undefined ? { token: config.knowledgeServiceToken } : {}),
      ...(config.knowledgeServiceRouteToken !== undefined ? { serviceToken: config.knowledgeServiceRouteToken } : {}),
      ...(config.knowledgeServiceValidatorToken !== undefined ? { validatorToken: config.knowledgeServiceValidatorToken } : {}),
      correlationId: () => currentCorrelation()?.correlationId,
    })
    : undefined;
  // M5：按生效岗位从统一知识库取实践简报注入 Worker 提示段（失败降级为不注入）。
  const practiceBriefFor = remoteKnowledge
    ? async (roleIds: string[]) => {
        const briefs: Record<string, WorkerPracticeBrief> = {};
        for (const roleId of roleIds) {
          try {
            const brief = await remoteKnowledge.unifiedPracticeBrief?.({ roleId, limit: 8 });
            if (brief) briefs[roleId] = brief as unknown as WorkerPracticeBrief;
          } catch { /* 简报缺失/不可用不阻断派发 */ }
        }
        return briefs;
      }
    : undefined;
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
    // C-29：开发替身豁免只属开发语义——生产环境检测到 DSH_DEVELOPMENT_DOUBLE 直接拒绝启动
    // （requiredPaths 与退出证明的豁免一旦在生产生效，工件校验与 OS 执行域同时失守）；
    // 非 production 才允许生效，与 developmentSnapshot 的 NODE_ENV 守卫同口径。
    if (process.env.NODE_ENV === 'production' && process.env.DSH_DEVELOPMENT_DOUBLE === '1') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'DSH_DEVELOPMENT_DOUBLE 在生产环境禁止启用（拒绝启动）');
    }
    const developmentDouble = workerConfig.mode === 'child-process'
      && process.env.NODE_ENV !== 'production'
      && process.env.DSH_DEVELOPMENT_DOUBLE === '1';
    const launchConfig = {
      ...(developmentDouble ? { ...workerConfig, developmentDouble: true } : workerConfig),
      ...(schedulerProgressWiring !== undefined ? { schedulerProgress: schedulerProgressWiring.bridge } : {}),
    };
    // W6：同一豁免装配进控制面——替身只能报 runtime-process 退出证明（绝不冒称域证明），
    // required 策略下不豁免则 run 必落 EXIT_SCOPE_INSUFFICIENT；服务侧留 warn 痕迹不静默。
    service.setDevelopmentDouble(developmentDouble);
    service.setExecutor(
      launchConfig.mode === 'child-process'
        ? new ChildProcessWorkerExecutor(launchConfig, evidence, practiceBriefFor ? { practiceBriefFor } : {})
        : new DshProfileExecutor(launchConfig, undefined, evidence, practiceBriefFor ? { practiceBriefFor } : {}),
    );
  }
  service.setKnowledgeScope(config.knowledgeScope);
  // L1/L2/L3：配置 knowledgeServiceUrl 时控制面经认证 HTTP 访问同一权威服务实例（§3）；
  // 未配置且运行在 DSH bundle 同进程时，由 cordis 装配注入 InProcessKnowledgeAccess。
  if (remoteKnowledge) {
    // DSH-006/007：员工通道与服务间路由分凭据。配置了专用凭据后，服务路由（绑定/发布写/回执）
    // 只用对应凭据且不携带主体转发头；未配置时回落通道 token（D05 §4 显式开发态）。
    const remote = remoteKnowledge;
    service.setKnowledgeAccess(remote);
    service.setKnowledgeBinder(null);
    service.setKnowledgeCommandBinder(async request => {
      if (process.env.NODE_ENV === 'production' && !config.knowledgeServiceRouteToken) {
        throw new PlatformError('RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE', '未配置绑定服务凭据');
      }
      return bindingResult(await remote.bindKnowledge(principalOf(request), bindingInput(request, config.worker?.timeoutMs)));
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

/** EL-06 M7：恢复队列的真实派发对账（区分 run/launch、核实 scope 归属与受控状态后才接管）：
 *  - 耐久映射：先按 runId 直查；否则按持久幂等键/launchId 在 runList 分页中找到真实 Run
 *    （review/curation 的 job 标识是 launchId，不能拿 launchId 直接 runGet）；
 *  - scope：Run 的可信 tenant/project（knowledge.orgId + workspace.projectId）必须等于作业 scope，
 *    不等只 PARK（非本 scope 不接管、不派发、不落死信）；
 *  - 全局停/抽查保留/待决/UNKNOWN/活动 Run 一律 PARK（不计次、不误派、不擅结算）；
 *  - SUCCEEDED 才按真实 artifacts 贡献数结算（0 即 DEGRADED），FAILED/CANCELLED 记 FAILED；
 *  - QUEUED 才按真实 scope 派发一次；永久错误直接死信、瞬态错误有界退避（见 progress-reconciliation）。 */
function findRecoveredRun(storePort: PlatformStoreLike, jobId: string): RecoveryRunView | undefined {
  const direct = storePort.runGet(jobId) as RecoveryRunView | undefined;
  if (direct !== undefined) return direct;
  let offset = 0;
  const pageSize = 200;
  for (;;) {
    const page = storePort.runList(undefined, offset, pageSize);
    for (const item of page.items) {
      const run = item as unknown as RecoveryRunView;
      const launchId = (run.input as { launchId?: unknown } | undefined)?.launchId;
      if (run.idempotencyKey === jobId || (typeof launchId === 'string' && launchId === jobId)
        || run.snapshot.launchId === jobId) {
        return run;
      }
    }
    if (page.items.length === 0 || offset + pageSize >= page.total) break;
    offset += pageSize;
  }
  return undefined;
}

async function reconcileRecoveredRunForRedispatch(
  service: PlatformControlService,
  scope: SchedulerScope,
  jobId: string,
  nowIso: string = new Date().toISOString(),
): Promise<ReconcileRedispatchResult> {
  const principal = { actorId: 'service:scheduler', kind: 'service' } as const;
  const storePort = service.getStorePort();
  try {
    let run = findRecoveredRun(storePort, jobId);
    const gs = storePort.globalStopGet() as { active?: boolean; state?: { active?: boolean } } | undefined;
    const globalStopActive = gs?.active === true || gs?.state?.active === true;
    let spotCheckHold = false;
    let pendingDecision = false;
    if (run !== undefined) {
      try {
        spotCheckHold = spotCheckHoldFindActive((storePort as unknown as { db: never }).db, 'RUN', run.runId).length > 0;
      } catch {
        spotCheckHold = false;
      }
      // M8b（CR12）：真实待决决定包（PENDING/ESCALATED）与 service.pendingPackageOf 同源，遇待决只 PARK。
      try {
        pendingDecision = service.pendingDecisionPackageOf(run.runId) !== null;
      } catch {
        pendingDecision = false;
      }
    }
    if (run !== undefined && run.snapshot.state === 'RUNNING' && !globalStopActive && !spotCheckHold) {
      // 仅同 scope 且确认为孤儿的 RUNNING 才走既有 requeue 复位，再按 QUEUED 派发一次。
      const orphaned = service.resumableRuns(nowIso, 500).some((position) => position.runId === run!.runId);
      if (orphaned && scopeMatches(run, scope, isKnownLaunchJob(jobId))) {
        requeueResumableRuns(service, nowIso);
        run = findRecoveredRun(storePort, jobId) ?? run;
      }
    }
    const action = resolveRecoveryAction({
      jobId, scope,
      ...(run !== undefined ? { run } : {}),
      globalStopActive, spotCheckHold, pendingDecision,
      ...(run !== undefined && run.snapshot.state === 'RUNNING' ? { runActive: true } : {}),
    });
    if (action.kind !== 'DISPATCH') return toReconcileResult(action);
    const runId = action.runId;
    // M8b（CR10/CR12）：返回分阶段派发闭包——消费端先 CAS 归还恢复认领再由本闭包真实派发；
    // 派发时点再查待决/状态/scope（竞态出现待决即抛 RUN_DECISION_PENDING，由消费端回退 PARK）。
    return {
      kind: 'DISPATCH_READY',
      runId,
      dispatch: async () => {
        const latest = storePort.runGet(runId);
        if (latest === undefined) throw new PlatformError('RUN_NOT_FOUND', runId);
        const view = latest as unknown as RecoveryRunView;
        if (!scopeMatches(view, scope, isKnownLaunchJob(jobId))) throw new PlatformError('RECOVERY_SCOPE_MISMATCH', `${runId}:${scope.tenantId}/${scope.projectId}`);
        if (service.pendingDecisionPackageOf(runId) !== null) {
          throw new PlatformError('RUN_DECISION_PENDING', runId);
        }
        // M9：非 QUEUED（已被接管/已终态/状态变化）不再静默当成功，抛显式码由消费端回退 PARK。
        if (view.snapshot.state !== 'QUEUED') {
          throw new PlatformError('RECOVERY_DISPATCH_STATE_CHANGED', `${runId}:${view.snapshot.state}`);
        }
        const dispatchedRecord = await service.dispatchRun(runId, latest.snapshot.revision, principal);
        const after = storePort.runGet(runId) ?? dispatchedRecord;
        if (after !== undefined && (after as unknown as RecoveryRunView).snapshot.state === 'QUEUED') {
          // 派发被受控门挡下（如全局停/授权门）未推进：不计成功。
          throw new PlatformError('RECOVERY_DISPATCH_NOT_ADVANCED', `${runId}:QUEUED`);
        }
      },
    };
  } catch (error) {
    return classifyReconcileError(error);
  }
}

/** Shared startup sequence: reconcile-then-schedule under the fixed service principals so both
 *  entries leave identical audit provenance. Scheduler-disabled configurations start zero
 *  dispatch loops. */
export function startControlRuntime(service: PlatformControlService, config: Config): ControlRuntime {
  // EL-06 M4：调度拍恢复/进度账生产注入（开关关闭返回 undefined，旧路径不变）。
  const schedulerProgressWiring = resolveBootstrapProgressWiring(service);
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
  const runtimeRuns = new RunRepository(service.getStorePort());
  let scheduler: RunScheduler | undefined;
  let auditIntegrityPump: AuditIntegrityPump | undefined;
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
    const storePort = service.getStorePort();
    const store = spotCheckPolicy === undefined ? undefined : storePort;
    // OPS-02：审计链完整性只读 worker 泵（自开连接、不在请求线程重算全表），调度拍增量推进。
    try {
      const controlDb = storePort.db;
      auditIntegrityPump = createAuditIntegrityPump({
        connectionString: controlDb.connectionUrl,
        ...(controlDb.boundDeploymentOrgId === undefined
          ? {}
          : { deploymentOrgId: controlDb.boundDeploymentOrgId }),
      });
    } catch (error) {
      logger.warn('control.audit_integrity_pump_unavailable', {
        error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
      });
    }
    const spotCheck = store === undefined || spotCheckPolicy === undefined
      ? undefined
      : createSpotCheckService({
          db: store.db,
          policyOf: () => spotCheckPolicy,
          now: () => new Date().toISOString(),
          audit: (actor, action, target, details) => store.audit(actor, action, target, details),
        });
    // 平台级自主编排学习闭环：按部署配置 autonomousLearningLoops 构造运行器，由调度拍自动推进。
    const autonomousLearningLoopConfigs = config.autonomousLearningLoops ?? [];
    let autonomousLearningLoop: { tick(): Promise<{ loops: number; advanced: number; errors: number }> } | undefined;
    if (autonomousLearningLoopConfigs.length > 0) {
      const loopOperatorPrincipal = (cfg: AutonomousLearningLoopConfig) =>
        cfg.principal === undefined
          ? { actorId: 'operator:local-workbench', kind: 'operator' as const }
          : { actorId: cfg.principal.actorId, kind: cfg.principal.kind };
      const viewOf = (view: ReturnType<PlatformControlService['getWorkFormation']>) => ({
        ...(view.formationId === undefined ? {} : { formationId: view.formationId }),
        steps: view.steps.map((step) => ({ stepId: step.stepId, roleId: step.roleId, state: step.state, runId: step.runId })),
      });
      const workPort: LearningLoopWorkPort = {
        async createWork(draft, idempotencyKey, cfg) {
          const work = service.createWork(draft, loopOperatorPrincipal(cfg), idempotencyKey);
          return { workId: work.workId };
        },
        async startFormation(workId, scenarioId, cfg) {
          const view = await service.startWorkFormationResolved(workId, { scenarioId }, loopOperatorPrincipal(cfg));
          return viewOf(view);
        },
        async getFormation(workId, cfg) {
          try {
            return viewOf(service.getWorkFormation(workId, loopOperatorPrincipal(cfg)));
          } catch (error) {
            if (error instanceof PlatformError && error.code === 'FORMATION_NOT_FOUND') return undefined;
            throw error;
          }
        },
      };
      const scorerCache = new Map<string, LearningLoopScorerPort>();
      const scorerFor = (cfg: AutonomousLearningLoopConfig): LearningLoopScorerPort | undefined => {
        if (!cfg.scorerModule) return undefined;
        const resolvedPath = resolve(cfg.scorerModule);
        const cached = scorerCache.get(resolvedPath);
        if (cached) return cached;
        // 动态加载部署配置的评分模块（接口：导出 default 或 scoreRound 函数）；同步 require 不支持 ESM，使用异步缓存。
        const holder: { port?: LearningLoopScorerPort; error?: unknown } = {};
        const load = import(pathToFileURL(resolvedPath).href).then((mod) => {
          const fn = mod.default ?? mod.scoreRound;
          if (typeof fn !== 'function') throw new PlatformError('LEARNING_LOOP_SCORER_INVALID', resolvedPath);
          holder.port = { score: (input) => Promise.resolve(fn(input)) };
          scorerCache.set(resolvedPath, holder.port);
        }).catch((error) => { holder.error = error; });
        // 首次调用返回等待加载完成的端口；后续命中缓存。
        return { score: async (input) => { await load; if (holder.port) return holder.port.score(input); throw holder.error ?? new PlatformError('LEARNING_LOOP_SCORER_INVALID', resolvedPath); } };
      };
      const activatorFor = (cfg: AutonomousLearningLoopConfig) => {
        if (cfg.activator === undefined) return undefined;
        return createLoopActivator({
          knowledgeBaseUrl: cfg.activator.knowledgeBaseUrl ?? config.knowledgeCaptureServiceUrl ?? config.knowledgeServiceUrl ?? 'http://127.0.0.1:3098',
        });
      };
      const loopAudit = (actorId: string, action: string, target: string, details: Record<string, unknown>) => {
        service.getStorePort().audit(actorId, action, target, details);
      };
      const runner = createAutonomousLearningLoopRunner({
        db: service.getStorePort().db,
        loops: autonomousLearningLoopConfigs,
        principal: { actorId: 'service:scheduler' },
        work: workPort,
        scorerFor,
        activatorFor,
        reviewJudgmentOf: (runId) => service.clinicalRoleJudgments(runId, { actorId: 'operator:local-workbench', kind: 'operator' }),
        audit: loopAudit,
      });
      autonomousLearningLoop = { tick: () => runner.tick() };
    }
    scheduler = new RunScheduler(
      service,
      config.scheduler?.intervalMs ?? 5000,
      { actorId: 'service:scheduler', kind: 'service' },
      {
        ...(spotCheck === undefined ? {} : { spotCheck }),
        ...(autonomousLearningLoop === undefined ? {} : { autonomousLearningLoop }),
        ...(typeof service.getKnowledgeAccess()?.unifiedMaintenance !== 'function' ? {} : {
          knowledgeMaintenance: {
            intervalMs: 300_000,
            run: () => service.runUnifiedKnowledgeMaintenance(
              { actorId: 'service:scheduler', kind: 'service', role: 'admin' },
              { executeDeprojectize: true, limit: 10 },
            ),
          },
        }),
        ...(auditIntegrityPump === undefined ? {} : { auditIntegrity: auditIntegrityPump }),
        ...(schedulerProgressWiring === undefined ? {} : {
          schedulerProgress: schedulerProgressWiring.bridge,
          // EL-06 M5：已回收待恢复队列的真实消费（真实 store + 真实 Run 对账派发）。
          progressRecovery: {
            store: schedulerProgressWiring.store,
            reconcileAndRedispatch: ({ scope, jobId }: { scope: SchedulerScope; jobId: string }) =>
              reconcileRecoveredRunForRedispatch(service, scope, jobId),
          },
        }),
      },
    );
    scheduler.start();
  }
  const stopScheduler = () => {
    scheduler?.stop();
    auditIntegrityPump?.suspend();
  };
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
