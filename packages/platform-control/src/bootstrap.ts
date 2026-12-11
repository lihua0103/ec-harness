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
import { resolve } from 'node:path';
import { readActivePreferenceRefs, readReleasePointer, readSnapshot } from '@ec-clinical/platform-knowledge/snapshot-readonly';
import { HttpKnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import type { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import type { KnowledgePrincipal } from '@ec-clinical/platform-knowledge/identity-scope';
import { resolveControlHome, resolveKnowledgeStorePath, validateConfig, type Config } from './config.js';
import { ChildProcessWorkerExecutor, staticEnvCredentialSource } from './child-worker.js';
import { DshProfileExecutor } from './worker.js';
import { RunScheduler } from './scheduler.js';
import { createRoutingSource } from './autonomy/routing-source.js';
import { createSpotCheckService } from './autonomy/spot-check-service.js';
import type { RunKnowledgeBinder, PlatformControlService } from './service.js';
import { RunRepository } from './runs.js';
import { ensureStartupFence, type StartupFenceRun } from './recovery/startup-fence.js';
import type { AppRecord, PlatformStore, RunRecord } from './store.js';
import type { KnowledgeTenantScope } from './policy.js';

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
  const pointer = readReleasePointer(knowledgeStorePath, pluginId, scope);
  const preferences =
    options.actorId !== undefined ? readActivePreferenceRefs(knowledgeStorePath, scope, options.actorId, pluginId) : [];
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

/** Register the deployment-scoped executor, tenant scope and knowledge snapshot source on a
 *  freshly constructed service. Both entry points call this instead of duplicating the wiring. */
export function configureControlService(service: PlatformControlService, config: Config): void {
  // Validate before mutating the service, including callers that bypass deployment/Cordis parsing.
  config = validateConfig(config);
  // 队形执行（首批、显式入口、默认关闭）：开关只随部署配置装配一次。
  service.setFormationEnabled(config.formation?.enabled === true);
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
      }),
    );
    // 混合装配（常驻权威服务 + 本地只读库路径）：交互面（偏好/话题/发布/审核代理）走认证 HTTP，
    // Run 创建绑定保持文件口——快照源读同一权威库的只读快照（bindKnowledgeSnapshot），同步事务
    // 语义不受 HTTP 异步面限制，且 KA11（控制面只读）不变。仅声明服务 URL 而无本地库路径时
    // 保持 service 策略失败关闭（HTTP 无法满足同步绑定，D14），绝不静默退回文件口。
    if (config.knowledgeStorePath !== undefined) {
      service.setKnowledgeBindingPolicy('development-double');
    } else {
      // D14：服务模式禁止回落到文件口。异步 HTTP 访问面不能满足同步创建点的绑定，所以部署必须
      // 注入同步绑定器（knowledgeServiceBinder / InProcessKnowledgeAccess 同进程装配）；否则知识
      // 应用在创建时以 RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE 明确拒绝。
      service.setKnowledgeBindingPolicy('service');
    }
  } else if (config.knowledgeStorePath !== undefined) {
    // 显式声明知识库路径 = 显式选择本地只读文件口（开发替身），Run 绑定会记录 bindingMode=file。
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
  // KA11：默认路径 = DSH_HOME/platform/knowledge.sqlite，与知识 bundle 一致；控制面只读知识库，
  // 知识库唯一写者仍是 KnowledgeService。
  const knowledgeStorePath =
    resolveKnowledgeStorePath(config) ?? resolve(resolveControlHome(), 'platform', 'knowledge.sqlite');
  service.setKnowledgeSnapshotSource((app, projectId, scope, options) =>
    bindKnowledgeSnapshot(knowledgeStorePath, app, projectId, scope, options),
  );
  // WP-13：决定包路由来源。两个过渡目录文件都未配置时路由为空，内核按 NO_QUALIFIED_ROUTE
  // 如实拒绝开包；文件读不到或不合 schema 时由加载器原样抛出（部署错误不静默降级）。
  service.setDecisionRouting(createRoutingSource({
    ...(config.postDirectory !== undefined ? { postDirectoryFile: config.postDirectory.file } : {}),
    ...(config.projectDirectory !== undefined ? { projectDirectoryFile: config.projectDirectory.file } : {}),
  }).routingOf);
}

export interface ControlRuntime {
  /** True when a platform-owned scheduler was assembled (worker configured and enabled). */
  readonly schedulerStarted: boolean;
  /** Stop the scheduler; safe to call when none was started. */
  stop(): void;
}

/** Shared startup sequence: reconcile-then-schedule under the fixed service principals so both
 *  entries leave identical audit provenance. Scheduler-disabled configurations start zero
 *  dispatch loops. */
export function startControlRuntime(service: PlatformControlService, config: Config): ControlRuntime {
  if (config.reconcileOnStartup) {
    // R10：恢复栅栏先于孤儿对账。库内已装代次落后于旁车权威代次时先装一次栅栏，把被超代的
    // 在途 Run 记成 UNKNOWN（RECOVERY_EPOCH_SUPERSEDED），再让 reconcileOrphans 处置余下的。
    // 端口全部用既有 store 能力实现：读在途、走 RunRepository 的既有迁移、审计走 store.audit。
    const store = (service as unknown as { store: PlatformStore }).store;
    const runs = new RunRepository(store);
    ensureStartupFence(
      store.db,
      {
        inFlightRuns: (): StartupFenceRun[] => {
          const inFlight: StartupFenceRun[] = [];
          for (let offset = 0; ; offset += 100) {
            const page = runs.list(undefined, offset, 100);
            for (const run of page.items) {
              if (run.snapshot.state !== 'STARTING' && run.snapshot.state !== 'RUNNING') continue;
              inFlight.push({ runId: run.runId, state: run.snapshot.state, revision: run.snapshot.revision });
            }
            if (page.items.length < 100) return inFlight;
          }
        },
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
        storePath: store.storePath,
        actor: 'service:startup',
        now: new Date().toISOString(),
        reason: 'STARTUP_FENCE',
      },
    );
    service.reconcileOrphans({ actorId: 'service:startup', kind: 'service' });
  }
  if (config.worker && config.scheduler?.enabled !== false) {
    // 抽检采样：只有部署配置了抽检策略才构造服务并注入调度拍；未配置时调度器不采样，
    // 与未接线前的行为一致。样本与控制面同库，操作审计走 store 的同一写口。
    const spotCheckPolicy = config.spotCheck;
    const store = spotCheckPolicy === undefined
      ? undefined
      : (service as unknown as { store: PlatformStore }).store;
    const spotCheck = store === undefined || spotCheckPolicy === undefined
      ? undefined
      : createSpotCheckService({
          db: store.db,
          policyOf: () => spotCheckPolicy,
          now: () => new Date().toISOString(),
          audit: (actor, action, target, details) => store.audit(actor, action, target, details),
        });
    const scheduler = new RunScheduler(
      service,
      config.scheduler?.intervalMs ?? 5000,
      { actorId: 'service:scheduler', kind: 'service' },
      spotCheck === undefined ? {} : { spotCheck },
    );
    const stopScheduler = scheduler.start();
    return { schedulerStarted: true, stop: stopScheduler };
  }
  return { schedulerStarted: false, stop: () => {} };
}
