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
import { readActivePreferenceRefs, readReleasePointer, readSnapshot } from '@ec-clinical/platform-knowledge/snapshot-readonly';
import {
  PgKnowledgeStore,
  readActivePreferenceRefs as readActivePreferenceRefsPg,
  readReleasePointer as readReleasePointerPg,
  readSnapshot as readSnapshotPg,
} from '@ec-clinical/platform-knowledge/pg';
import type { PgKnowledgeConn } from '@ec-clinical/platform-knowledge/pg';
import { HttpKnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import type { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import type { KnowledgePrincipal } from '@ec-clinical/platform-knowledge/identity-scope';
import { dirname, join } from 'node:path';
import { DEFAULT_DECISION_SWITCHES, resolveControlPgUrl, resolveKnowledgeStorePath, resolveStorePath, validateConfig, type Config } from './config.js';
import { PlatformError } from './registry.js';
import { currentCorrelation } from './observability.js';
import { claimKnowledgeStoreOwnership } from './knowledge-ownership.js';
import { regionReplicaAdmit } from './enterprise/region-topology.js';
import type { PgConnection } from './pg/pg-connection.js';
import { PgPlatformStore, pgWriterLeaseEnabled } from './pg/pg-platform-store.js';
import { createPgWriteLedger } from './integration/pg-write-ledger.js';
import { createOutboundThrottle } from './integration/outbound-throttle.js';
import { ChildProcessWorkerExecutor, staticEnvCredentialSource } from './child-worker.js';
import { DshProfileExecutor } from './worker.js';
import { RunScheduler } from './scheduler.js';
import { createRoutingSource } from './autonomy/routing-source.js';
import { createSpotCheckService } from './autonomy/spot-check-service.js';
import type { RunKnowledgeBinder, PlatformControlService, PlatformStoreLike } from './service.js';
import { RunRepository } from './runs.js';
import { ensureStartupFence, type StartupFenceRun } from './recovery/startup-fence.js';
import { reconcileSupersededAfterRestore } from './recovery/superseded-reconcile.js';
import { resetResumableRun } from './recovery/run-resume.js';
import { seedFaultCatalog } from './fault/fault-catalog.js';
import type { AppRecord, PlatformStorePort, RunRecord } from './store.js';
import type { KnowledgeTenantScope } from './policy.js';

/** 控制存储装配（M5）：控制 PG URL 存在时构造 PgPlatformStore 并注入 service；未配置时
 *  dev/test 保持 SQLite（返回 undefined，由 service 按 storePath 新建）。生产部署或显式
 *  deployment 装配缺 PG 连接直接拒绝启动，不允许静默回落 SQLite。 */
export interface ControlStoreWiring {
  store?: PlatformStoreLike;
  /** 封印产物根；与 SQLite 默认 `join(dirname(storePath),'artifacts')` 同口径。 */
  artifactRoot: string;
}

export function openControlStore(
  config: Config,
  options: { deploymentConfigured?: boolean; env?: NodeJS.ProcessEnv } = {},
): ControlStoreWiring {
  const env = options.env ?? process.env;
  const artifactRoot = join(dirname(resolveStorePath(config)), 'artifacts');
  const url = resolveControlPgUrl(config, env);
  if (url !== undefined) {
    // PG 侧尚未实现服务的全部公共面，按接缝类型注入（见 pg-store-injection 合同测试）。
    // PLT-02/NFR-03：部署路径默认开启写者租约（显式 false / 环境变量 off 才关闭）。
    return {
      store: new PgPlatformStore({ connectionString: url, writerLease: pgWriterLeaseEnabled() }) as unknown as PlatformStoreLike,
      artifactRoot,
    };
  }
  if (options.deploymentConfigured || env.NODE_ENV === 'production') {
    throw new PlatformError(
      'CONTROL_STORE_PG_REQUIRED',
      '生产/部署装配必须配置控制存储 PG 连接（config.controlPgUrl 或 EC_CLINICAL_PG_URL）；不允许回落 SQLite。',
    );
  }
  return { artifactRoot };
}

/** KA11/WP2 shared Run knowledge binding: a read-only snapshot of the app's knowledge domain
 *  taken under the trusted tenant scope, with the same digest formula as KnowledgeService.snapshot.
 *  v6 发布感知（L3）：readSnapshot 在发布指针存在时取发布清单条目——新 Run 绑定新版，旧 Run 不漂移。
 *  LearningBinding（开发设计 §4）：附加发布指针引用与本人 ACTIVE 偏好的受限引用（只有键与修订，
 *  永不携带偏好正文）；服务不可用/库缺失时如实缺省，控制面从不伪造绑定、从不写知识库。 */
export function bindKnowledgeSnapshot(
  knowledgeStorePath: string,
  app: AppRecord,
  projectId: string,
  scope: KnowledgeTenantScope,
  options: { actorId?: string } = {},
): RunRecord['knowledge'] {
  const pluginId = app.draft.descriptor.knowledgePluginId;
  if (!pluginId) return undefined;
  const snapshot = readSnapshot(knowledgeStorePath, { pluginId, projectId, ...scope });
  if (!snapshot) return undefined;
  return knowledgeBindingOf(
    pluginId,
    projectId,
    scope,
    snapshot,
    readReleasePointer(knowledgeStorePath, pluginId, scope),
    options.actorId !== undefined ? readActivePreferenceRefs(knowledgeStorePath, scope, options.actorId, pluginId) : [],
  );
}

/** KA11 PG 版 Run 绑定：连接取自 PgKnowledgeStore.getConnection()（只读），语义与文件口逐条对齐。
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

/** D14: adapt the D11 in-process binding service to the control plane's synchronous creation-time
 *  binder. Exported so an in-process deployment entrance wires it in one line; the HTTP access
 *  plane cannot satisfy this seam (no synchronous network), and the control plane refuses rather
 *  than falling back to the local file source. */
export function knowledgeServiceBinder(knowledge: KnowledgeService): RunKnowledgeBinder {
  const principalOf = (request: { actorId: string; scope: { orgId?: string; region?: string } }): KnowledgePrincipal => ({
    actorId: request.actorId,
    ...(request.scope.orgId !== undefined ? { orgId: request.scope.orgId } : {}),
    ...(request.scope.region !== undefined ? { region: request.scope.region } : {}),
  });
  return {
    bind(request) {
      const bind = knowledge.bindKnowledge(principalOf(request), {
        pluginId: request.pluginId,
        projectId: request.projectId,
        ...(request.scenario !== undefined ? { scenario: request.scenario } : {}),
        appId: request.appId,
        appVersion: request.appVersion,
        releaseDigest: request.releaseDigest,
        idempotencyKey: request.idempotencyKey,
      });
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

/** KT-0e：同进程权威知识服务 → **同步**绑定器装配（Run 绑定 bindingMode='service'）。
 *  远程 `knowledgeServiceUrl` 是异步 HTTP 通道，不能满足 Run 创建点的同步绑定：显式配置远程时
 *  不装配（保持 `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE` 失败关闭），且绝不退回文件口
 *  （文件替身只由显式 `knowledgeStorePath` 的 development-double 选择）。部署已显式选择
 *  development-double 时不覆盖其选择。返回 true 表示本次完成装配。 */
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

/** 知识库 PG 连接解析：显式配置优先，其次环境变量（与知识服务同一候选名）。 */
export function resolveKnowledgePgUrl(config: Config): string | undefined {
  return config.knowledgePgUrl ?? process.env.KNOWLEDGE_PG_URL ?? process.env.EC_CLINICAL_PG_URL;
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

/** Register the deployment-scoped executor, tenant scope and knowledge snapshot source on a
 *  freshly constructed service. Both entry points call this instead of duplicating the wiring. */
export function configureControlService(service: PlatformControlService, config: Config): void {
  // Validate before mutating the service, including callers that bypass deployment/Cordis parsing.
  config = validateConfig(config);
  // KA11：配置了知识库 PG 连接即走 PG 版只读快照源（生产）；否则保留 SQLite 文件口（dev-only 替身）。
  const knowledgePgUrl = resolveKnowledgePgUrl(config);
  // STG-10：开发环境的知识库权威副本归属收口。同一 SQLite 知识库被另一个仍存活的进程持有时
  // 拒绝启动（KNOWLEDGE_STORE_OWNERSHIP_CONFLICT），绝不并行写。归属用库旁 sidecar，不写知识库。
  if (config.knowledgeStorePath !== undefined && knowledgePgUrl === undefined) {
    claimKnowledgeStoreOwnership({
      storePath: config.knowledgeStorePath,
      owner: `local|${process.pid}|control`,
      now: new Date().toISOString(),
    });
  }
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
    service.setExecutor(
      workerConfig.mode === 'child-process'
        ? new ChildProcessWorkerExecutor(workerConfig, evidence)
        : new DshProfileExecutor(workerConfig, undefined, evidence),
    );
  }
  service.setKnowledgeScope(config.knowledgeScope);
  // L1/L2/L3：配置 knowledgeServiceUrl 时控制面经认证 HTTP 访问同一权威服务实例（§3）；
  // 未配置且运行在 DSH bundle 同进程时，由 cordis 装配注入 InProcessKnowledgeAccess。
  if (config.knowledgeServiceUrl) {
    // DSH-006/007：员工通道与服务间路由分凭据。配置了专用凭据后，服务路由（绑定/发布写/回执）
    // 只用对应凭据且不携带主体转发头；未配置时回落通道 token（D05 §4 显式开发态）。
    service.setKnowledgeAccess(
      new HttpKnowledgeAccess(config.knowledgeServiceUrl, {
        ...(config.knowledgeServiceToken !== undefined ? { token: config.knowledgeServiceToken } : {}),
        ...(config.knowledgeServiceRouteToken !== undefined ? { serviceToken: config.knowledgeServiceRouteToken } : {}),
        ...(config.knowledgeServiceValidatorToken !== undefined
          ? { validatorToken: config.knowledgeServiceValidatorToken }
          : {}),
        // SM-05 / OPS-01：按当前请求的追踪 ID 出站，知识服务在同一 ID 下记账。
        correlationId: () => currentCorrelation()?.correlationId,
      }),
    );
    // 混合装配（常驻权威服务 + 本地只读快照源）：交互面（偏好/话题/发布/审核代理）走认证 HTTP，
    // Run 创建绑定保持只读快照源——文件口/PG 连接读同一权威库（bindKnowledgeSnapshot[Pg]），同步事务
    // 语义不受 HTTP 异步面限制，且 KA11（控制面只读）不变。仅声明服务 URL 而无本地库路径/PG 连接时
    // 保持 service 策略失败关闭（HTTP 无法满足同步绑定，D14），绝不静默退回文件口。
    if (config.knowledgeStorePath !== undefined || knowledgePgUrl !== undefined) {
      service.setKnowledgeBindingPolicy('development-double');
    } else {
      // D14：服务模式禁止回落到文件口。异步 HTTP 访问面不能满足同步创建点的绑定，所以部署必须
      // 注入同步绑定器（knowledgeServiceBinder / InProcessKnowledgeAccess 同进程装配）；否则知识
      // 应用在创建时以 RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE 明确拒绝。
      service.setKnowledgeBindingPolicy('service');
    }
  } else if (config.knowledgeStorePath !== undefined || knowledgePgUrl !== undefined) {
    // 显式声明知识库路径/PG 连接 = 显式选择只读快照源，Run 绑定会记录 bindingMode=file。
    service.setKnowledgeBindingPolicy('development-double');
  } else {
    // 既无服务也无显式文件口：知识应用拒绝创建，不静默无绑定（D14）。
    service.setKnowledgeBindingPolicy('unconfigured');
  }
  // 绑定命令的本方服务身份：service 策略下 run.bind-knowledge 命令经身份内核校验后才触碰绑定
  // 服务；未配置（或 delegation 缺失）时命令按服务不可用重试，不触碰绑定服务。
  if (config.serviceIdentity) service.setServiceIdentity(config.serviceIdentity);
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
  if (captureAccess) {
    service.setKnowledgeCaptureSink(({ event, context }) => {
      const knowledgeKind = event.kind === 'run.unknown' ? 'run.failed' : event.kind;
      return captureAccess.learningCaseOpen(
        { actorId: 'service:platform-control', kind: 'service' },
        context,
        {
          sourceEvent: {
            eventId: event.eventId,
            contributor: event.contributor,
            projectionVersion: event.projectionVersion,
            kind: knowledgeKind,
            runId: event.runId,
            ...(event.inputDigest !== undefined ? { inputDigest: event.inputDigest } : {}),
          },
          hypothesisKey: 'PENDING_ANALYSIS',
        },
      ).then((opened) => ({ outcome: 'PENDING_ANALYSIS', caseId: opened.case.caseId, duplicate: opened.duplicate }));
    });
  }
  // KA11：知识快照源按配置装配。配了 PG 连接走 PG 版只读快照（与知识服务同一权威库，生产口径）；
  // 只配 knowledgeStorePath 时走 SQLite 只读文件口——dev-only 替身，生产必须配 PG。两者都不配时
  // 不装配源，由绑定策略（同进程 service / HTTP）或 unconfigured 失败关闭裁决，避免隐式读取
  // 一个可能不存在或非权威的库。
  if (knowledgePgUrl !== undefined) {
    const store = new PgKnowledgeStore({ connectionString: knowledgePgUrl });
    knowledgePgStores.push(store);
    service.setKnowledgeSnapshotSource((app, projectId, scope, options) =>
      bindKnowledgeSnapshotPg(store.getConnection(), app, projectId, scope, options),
    );
  } else {
    const knowledgeStorePath = resolveKnowledgeStorePath(config);
    if (knowledgeStorePath !== undefined) {
      service.setKnowledgeSnapshotSource((app, projectId, scope, options) =>
        bindKnowledgeSnapshot(knowledgeStorePath, app, projectId, scope, options),
      );
    }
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
  // 目录缺失会被查询当成「合同缺失」，不能静默。SQLite 走 INSERT OR IGNORE；PG 没有 storePath
  // 旁车，改按方言走 INSERT ... ON CONFLICT DO NOTHING，两种存储行为一致。
  const faultDialect = store instanceof PgPlatformStore ? 'pg' : 'sqlite';
  if (faultDialect === 'pg' || storePathOf(store) !== '') {
    try {
      seedFaultCatalog(store.db, undefined, faultDialect);
    } catch (error) {
      console.error('[fault-catalog] startup seed failed (non-blocking):', error);
    }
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

/** 启动栅栏的旁车定位：SQLite 版 store 带 storePath；PG 版没有旁车（读不到权威代次 → NONE）。 */
const storePathOf = (store: PlatformStorePort): string =>
  'storePath' in store && typeof store.storePath === 'string' ? store.storePath : '';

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
    // R10：恢复栅栏先于孤儿对账。库内已装代次落后于旁车权威代次时先装一次栅栏，把被超代的
    // 在途 Run 记成 UNKNOWN（RECOVERY_EPOCH_SUPERSEDED），再让 reconcileOrphans 处置余下的。
    // 端口全部用既有 store 能力实现：读在途、走 RunRepository 的既有迁移、审计走 store.audit。
    const store = service.getStorePort();
    const runs = new RunRepository(store);
    const storePath = storePathOf(store);
    if (storePath === '') {
      // PG 控制存储没有 SQLite 旁车 `recovery-epoch` 文件，旁车启动栅栏在 PG 下不适用：改读库内
      // recovery_fence 已装代次，把 recovery_epoch 落后的在途行作废、受影响的 Run 记 UNKNOWN
      // （幂等，不改 installed_epoch）。库里没有栅栏行时保留既有告警，不静默当作「已最新」。
      // 扫描失败只记日志继续，不让进程崩在启动路径上。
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
            '[control] startup fence skipped: PG control store has no sidecar recovery-epoch (AUTHORITY_EPOCH_UNAVAILABLE_PG)',
          );
        } else {
          console.info(
            `[control] startup superseded reconcile: installed=${String(reconciled.installedEpoch)} reconciled=${String(reconciled.reconciled)} skipped=${String(reconciled.runsSkipped.length)}`,
          );
        }
      } catch (error) {
        console.error('[control] startup superseded reconcile failed (continuing):', error);
      }
    } else {
      ensureStartupFence(
        store.db,
        {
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
        {
          storePath,
          actor: 'service:startup',
          now: new Date().toISOString(),
          reason: 'STARTUP_FENCE',
        },
      );
    }
    service.reconcileOrphans({ actorId: 'service:startup', kind: 'service' });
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
    scheduler = new RunScheduler(
      service,
      config.scheduler?.intervalMs ?? 5000,
      { actorId: 'service:scheduler', kind: 'service' },
      spotCheck === undefined ? {} : { spotCheck },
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
