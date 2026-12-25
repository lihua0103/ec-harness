/** DSH Cordis bundle for the platform control plane. It exposes registry/run tools only; model JSON
 *  cannot dispatch a worker or self-report completion. */
import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type ToolExecution } from '@deepseek-ai/dsh-tools';
import { join } from 'node:path';
import { PlatformControlService, type ControlStatus } from './service.js';
import { PlatformError } from './registry.js';
import { stripInternalRunFields } from './runs.js';
import { toLearningCaseSourceEvent } from './learning/case-source-event.js';
import { AuthorizationError, LocalOperatorPolicy, type Principal } from './policy.js';
import { devPrincipal } from './dev-accounts.js';
import { RunError } from '@ec-clinical/platform-runtime';
import { resolveStorePath, validateConfig, type Config } from './config.js';
import { configureControlService, openControlStore, startControlRuntime, attachInProcessKnowledgeBinder, attachInProcessCrossRegionAdmission, attachInProcessCrossRegionBarrier } from './bootstrap.js';
import { resolveRunKnowledge, resolveRunBindingFile } from './knowledge-binding.js';
import { TrainingLedger } from './training.js';
import { createTrainingWiring, type TrainingWiring } from './wiring/training-wiring.js';
import { publicCatalog } from './models.js';
import { InProcessKnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { delegateConfiguredFeedbackInboxDelivery } from './learning/correction-outbox-deliver.js';
import type { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import type { RunBindingResolution } from '@ec-clinical/platform-knowledge/binding';
import type { AppState, AppReleaseDraft, WorkState } from './store.js';

export type { Config } from './config.js';

export const name = 'ec-platform-control';
export const inject = ['tools'];
declare module '@deepseek-ai/cordis' {
  interface Context {
    platformControl: PlatformControlService;
    /** 训练控制面接线：训练台账配置时提供，供启动 HTTP 的宿主原样交给工作台服务；
     *  未配置时不提供（训练路径按部署缺口回 503）。 */
    platformTraining?: TrainingWiring;
  }
}

const string = { type: 'string' as const };
const output = {
  schema: { type: 'string' as const },
  render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
};
const parseJson = (value: string, max: number, code: string): unknown => {
  if (value.length > max) throw new PlatformError(code, `>${max}`);
  try {
    return JSON.parse(value);
  } catch {
    throw new PlatformError(code, 'JSON 无效');
  }
};
// 该工具入口目前只能解析会话 ID，不能验证企业断言。正式环境在初始化和调用两处拒绝开发替身。
const assertDevelopmentTools = (): void => {
  if (process.env.NODE_ENV === 'production') throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED');
};
const operator = (exec?: ToolExecution): Principal => {
  assertDevelopmentTools();
  const id = exec?.agent?.session?.header?.id;
  if (id === undefined || id === null) throw new PlatformError('LIVE_AGENT_REQUIRED');
  // 开发阶段默认 admin 角色账号；PLATFORM_DEV_ACCOUNT 可切到 publisher/reviewer/qa/qc/pilot 验证职责分离。
  return { ...devPrincipal(process.env.PLATFORM_DEV_ACCOUNT), actorId: `session:${String(id)}` };
};
/** Tool projections never re-expose raw run input/context or internal keys (incl. nested);
 *  keep only the server-frozen structured roundId. Workers read full records via the service. */
export const publicRun = <T extends {
  input?: unknown;
  context?: unknown;
  anchor?: { sessionId?: string } | null;
  result?: { sessionId?: string } | null;
}>(record: T): Record<string, unknown> => {
  const { input: _input, context, ...rest } = record as T & Record<string, unknown>;
  const anchor = record.anchor ?? null;
  const contextObject = context !== null && typeof context === 'object' && !Array.isArray(context)
    ? context as { roundId?: unknown } : undefined;
  const roundId = typeof contextObject?.roundId === 'string' ? contextObject.roundId : null;
  return {
    ...stripInternalRunFields(rest),
    anchor,
    sessionId: anchor?.sessionId ?? record.result?.sessionId ?? null,
    roundId,
  };
};

type RunLookupRequest = {
  actorId?: unknown; kind?: unknown; orgId?: unknown; region?: unknown; projectId?: unknown;
  /** G14：请求声明的临床岗位及版本，只用于与授权事实比对，绝不作为事实来源。 */
  role?: unknown; roleVersion?: unknown;
};
const runLookupText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;
/** 租户归一（与 PK tenantValueOf 同口径）：空缺按 'default' 参与域覆盖核对。 */
const runLookupTenant = (value: string | undefined): string => value ?? 'default';

/** G14（CR01/CR04）：服务端独立持久 Run 执行授权事实（唯一来源，不取自请求体）。
 *  role/roleVersion 是已认证临床岗位与版本，与操作员权限角色（principal.role/PlatformRole）不混同。 */
export interface RunAuthorizationFacts {
  runId: string;
  actorId: string;
  projectId: string;
  kind: 'operator';
  role: string;
  roleVersion?: string;
  orgId?: string;
  region?: string;
  evidenceRef: string;
}
/** G14/G16：授权端口使用的窄身份（仅已认证主体与域）。不携带平台权限角色
 *  （Principal.role/PlatformRole），也不携带临床岗位——两者分离，端口只按该身份查
 *  已持久化的独立 Run 执行授权证据。 */
export interface RunAuthorizationIdentity {
  readonly actorId: string;
  readonly kind: 'operator';
  readonly orgId?: string;
  readonly region?: string;
}
/** G14：受信授权事实端口（控制面按已认证身份与持久授权/岗位证据派生）。
 *  端口缺失即拒绝，不存在配置、环境变量或开发文件开关可替代。 */
export interface RunAuthorizationPort {
  runAuthorizationOf(runId: string, identity: RunAuthorizationIdentity): RunAuthorizationFacts | undefined;
}
/** RunBindingResolution 上的运行授权事实扩展（不改 PK binding 契约，不靠强转掩盖）。 */
export type AuthorizedRunBindingResolution = RunBindingResolution & { authorizedFor?: RunAuthorizationFacts };

/** G14：授权事实形状与覆盖校验——必须覆盖同一运行/同一认证主体/域（org/region）/项目/
 *  临床岗位（可核对版本）且有持久证据引用；任一缺口或不符返回 undefined（失败关闭）。 */
function trustedRunAuthorizationFactsOf(
  value: unknown,
  runId: string,
  identity: RunAuthorizationIdentity,
  requested: { role?: string; roleVersion?: string; projectId?: string },
): RunAuthorizationFacts | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const facts = value as Record<string, unknown>;
  if (runLookupText(facts.runId) !== runId) return undefined;
  if (runLookupText(facts.actorId) !== identity.actorId) return undefined;
  if (facts.kind !== identity.kind) return undefined;
  const role = runLookupText(facts.role);
  if (role === undefined) return undefined;
  const roleVersion = facts.roleVersion === undefined ? undefined : runLookupText(facts.roleVersion);
  if (facts.roleVersion !== undefined && roleVersion === undefined) return undefined;
  const projectId = runLookupText(facts.projectId);
  if (projectId === undefined) return undefined;
  const evidenceRef = runLookupText(facts.evidenceRef);
  if (evidenceRef === undefined) return undefined;
  const orgId = facts.orgId === undefined ? undefined : runLookupText(facts.orgId);
  const region = facts.region === undefined ? undefined : runLookupText(facts.region);
  if (facts.orgId !== undefined && orgId === undefined) return undefined;
  if (facts.region !== undefined && region === undefined) return undefined;
  // 域必须由事实覆盖：事实缺维度与请求主体都按 'default' 归一后逐维核对。
  if (runLookupTenant(orgId) !== runLookupTenant(runLookupText(identity.orgId))) return undefined;
  if (runLookupTenant(region) !== runLookupTenant(runLookupText(identity.region))) return undefined;
  if (requested.role !== undefined && requested.role !== role) return undefined;
  if (requested.roleVersion !== undefined && requested.roleVersion !== roleVersion) return undefined;
  if (requested.projectId !== undefined && requested.projectId !== projectId) return undefined;
  return {
    runId, actorId: identity.actorId, projectId, kind: 'operator', role,
    ...(roleVersion !== undefined ? { roleVersion } : {}),
    ...(orgId !== undefined ? { orgId } : {}),
    ...(region !== undefined ? { region } : {}),
    evidenceRef,
  };
}

export function controlRunResolver(
  service: Pick<PlatformControlService, 'getRun' | 'resolveRunKnowledgeBinding'> & Partial<RunAuthorizationPort>,
  developmentFile?: string,
) {
  const production = process.env.NODE_ENV === 'production';
  // G14：授权事实只认服务端注入的持久授权端口；未注入一律拒绝（含开发态与激活链路），无配置后门。
  const runAuthorizationOf = typeof service.runAuthorizationOf === 'function'
    ? service.runAuthorizationOf.bind(service)
    : undefined;
  // G16：生产态请求路径缺授权一律显式拒绝（AuthorizationError）；开发态保持 fail-closed 不授予。
  const denyRequest = (): undefined => {
    if (production) throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED');
    return undefined;
  };
  // 同进程和装配控制面的 Worker 每次查当前 Run 登记。文件只能给开发态的旧快照补充本地缺失。
  return (runId: string, request?: RunLookupRequest): AuthorizedRunBindingResolution | undefined => {
    // G14/G16（CR01/CR04）：学习/激活请求的 actorId/orgId/region/role 只用于定位认证主体与核对，
    // 绝不回填为 authorizedFor：必须有独立持久 Run 授权事实覆盖同一人/域/项目/运行/临床岗位与
    // 版本，且控制面 getRun 仍对该 principal 做真实范围授权。无可信端口或事实任一不符：生产态
    // 显式拒（AuthorizationError），开发态不授予（undefined）；未提供 request 的普通 Run 解析
    // 路径不受影响。非 operator 的服务委派无受信依据一律拒绝，绝不借他人 Run 岗位。
    if (request !== undefined) {
      const actorId = runLookupText(request.actorId);
      const orgId = runLookupText(request.orgId);
      const region = runLookupText(request.region);
      const requestedProject = runLookupText(request.projectId);
      const requestedRole = runLookupText(request.role);
      const requestedRoleVersion = runLookupText(request.roleVersion);
      if (request.kind !== 'operator' || actorId === undefined) return denyRequest();
      if (requestedRoleVersion !== undefined && requestedRole === undefined) return denyRequest();
      // 窄身份：只含已认证主体与域，不伪造 Principal（不写 PlatformRole），也不含临床岗位。
      const identity: RunAuthorizationIdentity = {
        actorId, kind: 'operator',
        ...(orgId !== undefined ? { orgId } : {}),
        ...(region !== undefined ? { region } : {}),
      };
      if (runAuthorizationOf === undefined) return denyRequest();
      let facts: RunAuthorizationFacts | undefined;
      try {
        facts = runAuthorizationOf(runId, identity);
      } catch {
        return denyRequest();
      }
      const authorizedFor = trustedRunAuthorizationFactsOf(facts, runId, identity, {
        ...(requestedRole !== undefined ? { role: requestedRole } : {}),
        ...(requestedRoleVersion !== undefined ? { roleVersion: requestedRoleVersion } : {}),
        ...(requestedProject !== undefined ? { projectId: requestedProject } : {}),
      });
      if (authorizedFor === undefined) return denyRequest();
      // getRun 只接收由该身份显式构造的 Principal：role 不设（平台权限角色与临床岗位分离，
      // 临床岗位只来自授权事实 authorizedFor.role，绝不回填或授予）。
      const principal: Principal = { ...identity };
      let authorized;
      try {
        authorized = service.getRun(runId, principal);
      } catch {
        return denyRequest();
      }
      if (authorized.runId !== runId || !authorized.knowledge) return denyRequest();
      const resolved = resolveRunKnowledge(authorized, id => service.resolveRunKnowledgeBinding(id));
      if (!resolved) return denyRequest();
      if (production && !('bindId' in resolved)) return denyRequest();
      const projectId = runLookupText(resolved.context.projectId)
        ?? runLookupText(authorized.knowledge.projectId);
      if (projectId === undefined || projectId !== authorizedFor.projectId) return denyRequest();
      const authorizedResolution: AuthorizedRunBindingResolution = {
        ...resolved,
        context: { ...resolved.context, projectId },
        authorizedFor,
      };
      return authorizedResolution;
    }
    let record;
    try {
      record = service.getRun(runId, { actorId: 'service:knowledge-binding', kind: 'service' });
    } catch (error) {
      if (production || !(error instanceof PlatformError) || error.code !== 'RUN_NOT_FOUND' || !developmentFile)
        return undefined;
      const file = resolveRunBindingFile(developmentFile, undefined, runId);
      return file && !('bindId' in file) ? file : undefined;
    }
    if (record.runId !== runId || !record.knowledge) return undefined;
    const resolved = resolveRunKnowledge(record, id => service.resolveRunKnowledgeBinding(id));
    return production && resolved && !('bindId' in resolved) ? undefined : resolved;
  };
}

export function apply(ctx: Context, config: Config = {}): void {
  assertDevelopmentTools();
  const validated = validateConfig(config);
  // H01-04：训练 OFF 臂先验授权装配。trainingLedgerPath 配置时装配 arm 只读查询；
  // 缺省不装配查询，服务层仅按 experimentPolicy 允许清单校验（未配置则 required 语义拒绝任何 OFF）。
  // 台账实例只建一次：既供 arm 只读查询，也交给训练接线（同一实例，不另建第二个）。
  let trainingLedger: TrainingLedger | undefined;
  let trainingArmLookup: ((armId: string) => { knowledgeMode: 'OFF' | 'ON'; state: string } | undefined) | undefined;
  if (validated.trainingLedgerPath) {
    const ledgerPath = resolveStorePath(validated);
    const sep = Math.max(ledgerPath.lastIndexOf('/'), ledgerPath.lastIndexOf('\\'));
    const ledgerDir = sep > 0 ? ledgerPath.slice(0, sep) : '.';
    trainingLedger = new TrainingLedger(join(ledgerDir, validated.trainingLedgerPath));
    const ledger = trainingLedger;
    trainingArmLookup = (armId: string) => {
      const arm = ledger.armGet(armId);
      return arm ? { knowledgeMode: arm.knowledgeMode, state: arm.state } : undefined;
    };
  }
  // M5：控制存储装配。控制 PG URL 存在时用 PgPlatformStore；NODE_ENV=production 缺 URL 时
  // 在此直接抛错拒绝启动（bundle 装配失败），只有 dev/test 允许回落 SQLite。
  const controlStore = openControlStore(validated);
  const policy = new LocalOperatorPolicy(validated.allowedApps ? { allowedApps: validated.allowedApps } : {});
  const service = new PlatformControlService(
    resolveStorePath(validated),
    null,
    policy,
    {
      requireArtifacts: validated.requireArtifacts,
      requireReleaseApproval: validated.requireReleaseApproval,
      requireModelHealth: validated.requireModelHealth,
      requireModelApproval: validated.requireModelApproval,
      // REL-01：应用登记必须声明 requiredRoles；部署入口默认开启，显式 off 才兼容旧描述符。
      requireAppRequiredRoles: process.env.EC_CLINICAL_REQUIRE_APP_REQUIRED_ROLES !== 'off',
      ...(controlStore.store !== undefined ? { store: controlStore.store } : {}),
      artifactRoot: controlStore.artifactRoot,
      // ENT-04：部署级资产准入（region/allowedProviders）；缺省不启用，既有部署行为不变。
      ...(validated.assetAdmission !== undefined ? { assetAdmission: validated.assetAdmission } : {}),
      ...(validated.quotas !== undefined ? { quotas: validated.quotas } : {}),
      ...(validated.maxConcurrentRuns !== undefined ? { maxConcurrentRuns: validated.maxConcurrentRuns } : {}),
      // H01-04：训练 OFF 臂先验授权表（部署级）；缺省时服务层按 required 语义拒绝任何显式 OFF。
      ...(validated.experimentPolicy !== undefined ? { experimentPolicy: validated.experimentPolicy } : {}),
      ...(trainingArmLookup !== undefined ? { trainingArmLookup } : {}),
      ...(validated.worker?.osDomainPolicy !== undefined
        ? { osDomainPolicy: validated.worker.osDomainPolicy }
        : {}),
      // DLV-02：部署级放行档位入参（环境/数据类别/监管/租户上限/签署规则）进入批准发布准入。
      ...(validated.releaseTier !== undefined ? { releaseTier: validated.releaseTier } : {}),
      // REL-02：开发合成部署按 ADR-0010 已批准默认受众范围，批准成功即自动置默认指针（A2）；
      // 真实项目/受监管部署不给自动置指针，保持 A1 人工设置。
      ...(validated.releaseTier !== undefined
        && validated.releaseTier.environment === 'development'
        && validated.releaseTier.dataClass === 'synthetic'
        ? { releasePointerPolicy: { autoPromote: true, approvedScopes: ['default'] } }
        : {}),
    },
  );
  // WP4: shared assembly — executor, knowledge scope and read-only snapshot source are wired by
  // the same bootstrap the HTTP entry uses, so the two entries cannot drift.
  configureControlService(service, validated);
  // L1/L2/L3：知识服务与控制面同进程（DSH bundle）时注入进程内访问面；
  // 分进程部署时由 bootstrap 按 config.knowledgeServiceUrl 注入 HTTP 访问面。
  // 生产插件口是只读裁剪对象，不能将其作为完整中心服务注入绑定器或写入口。
  const provider = ctx.get('clinicalKnowledge') as KnowledgeService | undefined;
  const clinicalKnowledge = typeof provider?.setRunSnapshotResolver === 'function' ? provider : undefined;
  if (clinicalKnowledge && !validated.knowledgeServiceUrl) {
    // L6：同进程优先但不得遮蔽已配置的受信 HTTP 投递面（configureControlService 按
    // knowledgeCaptureServiceUrl 装配的 HttpKnowledgeAccess）：仅按接口委派其 feedbackInboxDeliver；
    // 未配置任何 HTTP 访问面时不附加投递能力，outbox 如实保留 pending（不构造服务身份/不读凭据映射）。
    const configuredAccess = service.getKnowledgeAccess();
    service.setKnowledgeAccess(
      delegateConfiguredFeedbackInboxDelivery(new InProcessKnowledgeAccess(clinicalKnowledge), configuredAccess),
    );
  }
  // KT-0e：同进程权威服务必须装配**同步**绑定器（bindingMode='service'）；远程 URL 是异步通道，
  // 装配不上就保持 RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE 失败关闭，绝不退回文件口。
  attachInProcessKnowledgeBinder(service, clinicalKnowledge, {
    remoteServiceConfigured: Boolean(validated.knowledgeServiceUrl),
  });
  // I18-02：同进程部署注入跨区准入（region_replica_grant ACTIVE 才放行）；远程 URL 不装配。
  attachInProcessCrossRegionAdmission(service, clinicalKnowledge, {
    sourceRegion:
      (validated.knowledgeScope?.mode === 'enterprise' ? validated.knowledgeScope.region : undefined) ??
      validated.assetAdmission?.region ??
      process.env.EC_CLINICAL_REGION ??
      'default',
    remoteServiceConfigured: Boolean(validated.knowledgeServiceUrl),
  });
  // KNW-25：同进程部署接上跨区屏障端口（默认端口不改现有消费行为）；失败不阻断启动。
  attachInProcessCrossRegionBarrier(clinicalKnowledge, {
    remoteServiceConfigured: Boolean(validated.knowledgeServiceUrl),
  });
  const resolveBinding = controlRunResolver(service, validated.runBindingFile);
  if (clinicalKnowledge) clinicalKnowledge.setRunSnapshotResolver(resolveBinding);
  // 同进程知识服务在未配置 runBindingFile 的 profile（如 web）也要按 Run 查控制面登记；
  // 通过 ctx 端口交给知识插件装配的 resolver 闭包，不依赖插件装配先后或文件口。
  ctx.provide('clinicalKnowledgeRunResolver', resolveBinding);
  // ADR-0005 D2：把学习个案事件（只有标识与摘要）投影为知识服务的“待分析”结局——不是候选，
  // 也不改写 Run 状态。知识智能体随后按同一 eventId 的个案提炼候选（captureSafeAbstract + sourceCaseId）；
  // 重复投递由知识服务按 (eventId, contributor, projectionVersion) 去重。
  // T04：控制面已把事件持久入队（knowledge_capture_outbox），本 sink 在泵投递时执行；
  // 返回 outcome 让泵区分交付成功 / RETRY_REQUIRED / 已记录的显式冲突结局。
  // 投递分三级：DSH bundle 同进程（clinicalKnowledge）走 captureFromProjection（带投影台账）；
  // 分进程部署走装配好的 knowledgeAccess（HttpKnowledgeAccess）经 /learning/cases/open 开案
  // （个案开案自带 (tenant, pluginId, eventId, hypothesisKey) 幂等）；两者都缺 = 部署缺口，
  // 必须显式失败让泵按退避重试→死信→审计留痕，绝不静默吞事件（否则消息会被标 DONE 而个案永远不开）。
  service.setKnowledgeCaptureSink(({ event, context }) => {
    const knowledge = ctx.get('clinicalKnowledge') as
      | {
          captureFromProjection: (
            context: { pluginId: string; projectId?: string; orgId?: string; region?: string },
            input: unknown,
          ) => { outcome?: string } | void;
        }
      | undefined;
    // 知识事件合同只认 run.failed / program.revised / qc.completed / business.clarified；
    // 学习个案现产出 6 类信号（另含 run.unknown / decision.approved / revision.manual_edited /
    // review.commented）：run.unknown 仍投影为 run.failed（同一去重键与处置），其余 5 类原样透传，
    // 不折叠；复核决定仍投影为 qc.completed，program.revised / business.clarified 由既有入口产生。
    const sourceEvent = toLearningCaseSourceEvent(event);
    if (typeof knowledge?.captureFromProjection === 'function') {
      return knowledge.captureFromProjection(context, {
        event: sourceEvent,
        disposition: 'PENDING_ANALYSIS',
      });
    }
    const access = service.getKnowledgeAccess();
    if (!access) throw new PlatformError('KNOWLEDGE_CAPTURE_SINK_UNAVAILABLE',
      '未装配知识服务（同进程 clinicalKnowledge 或 knowledgeCaptureServiceUrl 均缺失），学习个案无法投递');
    return access.learningCaseOpen(
      {
        actorId: 'service:platform-control', kind: 'service',
        ...(context.orgId !== undefined ? { orgId: context.orgId } : {}),
        ...(context.region !== undefined ? { region: context.region } : {}),
        ...(event.semantics?.clinical ? { pluginIds: [context.pluginId] } : {}),
      },
      context,
      { sourceEvent, hypothesisKey: 'PENDING_ANALYSIS' },
    ).then((opened) => ({ outcome: 'PENDING_ANALYSIS', caseId: opened.case.caseId, duplicate: opened.duplicate }));
  });
  ctx.provide('platformControl', service);
  // TRN-02：台账装配时把训练接线交出去（与 arm 查询同一实例）；未装配就不提供，
  // 启动 HTTP 的宿主按「缺省即 503」处理，训练路径不会静默 404。
  if (trainingLedger !== undefined) {
    const ledger = trainingLedger;
    ctx.provide('platformTraining', createTrainingWiring({
      ledger,
      authorize: (principal: Principal, action, resource) => policy.authorize(principal, action, resource),
    }));
  }
  ctx.effect(() => () => service.close());
  // WP4: identical reconcile-before-schedule ordering as the HTTP entry.
  const runtime = startControlRuntime(service, validated);
  ctx.effect(() => () => runtime.stop());
  const run = async (action: () => unknown | Promise<unknown>): Promise<string> => {
    try {
      return JSON.stringify(await action());
    } catch (error) {
      if (error instanceof PlatformError || error instanceof AuthorizationError || error instanceof RunError) {
        return JSON.stringify({ ok: false, code: error.code, detail: error.message });
      }
      return JSON.stringify({
        ok: false,
        code: 'PLATFORM_OPERATION_FAILED',
        notice: '未知错误正文未直接返回；请查看运行日志。',
      });
    }
  };
  ctx.tools.register(
    defineTool({
      name: 'platform_control_status',
      description:
        '平台控制面状态：已登记应用、运行计数、执行器类型与审计条数。执行器未配置时只能创建/取消排队运行，不能派发 Worker。',
      parameters: {},
      output,
      async execute(_args, exec) {
        return run(() => {
          operator(exec);
          return service.status();
        });
      },
    }),
  );
  // D26：outbox 对账与候选冻结清单（只读；重放/派发不开放给工具面）。
  ctx.tools.register(
    defineTool({
      name: 'platform_outbox_reconcile',
      description:
        '对账两套持久 outbox：列出派发滞留/退避/认领过期/死信（每个 Run 最新一条消息）、知识捕获状态计数、幂等键重复组与去重的知识重投事实。只读，不重放；窗口与读不到的字段在 verdict.limits 中如实标注。',
      parameters: { limit: { type: 'number', description: '扫描 Run 数上限（1..2000，缺省 500）。' } },
      output,
      async execute(args, exec) {
        return run(() => service.outboxReconciliation(operator(exec), {
          ...(args.limit !== undefined ? { limit: Math.min(Math.max(Math.trunc(args.limit), 1), 2_000) } : {}),
        }));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_candidate_freeze_manifest',
      description:
        '生成候选冻结输入清单：ACTIVE 发布与执行计划、默认发布指针、发布审批、模型目录、知识发布指针的版本与摘要，构成可复算的 manifestDigest。不含凭据、运行输入或正文。供 D30/D32 冻结 RC 使用。',
      parameters: {},
      output,
      async execute(_args, exec) {
        return run(() => service.candidateFreezeManifest(operator(exec)));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_workbench_snapshot',
      description: '工作台快照：应用发布摘要、最近运行与平台状态。用于前端展示，不返回运行输入正文。',
      parameters: {},
      output,
      async execute(_args, exec) {
        return run(() => {
          const principal = operator(exec);
          const apps = service.listApps(undefined, principal).map((app) => ({
            appId: app.appId,
            appVersion: app.appVersion,
            state: app.state,
            descriptor: app.draft.descriptor,
            planDigest: app.plan.planDigest,
            releaseDigest: app.releaseDigest,
            createdAt: app.createdAt,
          }));
          const runs = service.listRuns(undefined, 0, 50, principal);
          const works = service.listWorks(undefined, 0, 50, principal);
          return {
            apps,
            works: { total: works.total, items: works.items },
            runs: { total: runs.total, items: runs.items.map(publicRun) },
            models: {
              catalog: publicCatalog(service.modelCatalog(principal)),
              preference: service.modelPreference(principal),
            },
            status: service.status(),
          };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_app_register',
      description:
        '登记一个已批准的应用发布（数据-only）：descriptor、requiredCapabilities、providers、runtimeBundleDigest。平台解析确定性执行计划并保存摘要；不加载或执行应用代码。同版本内容不同即冲突。',
      parameters: { releaseJson: { ...string, required: true, description: 'AppReleaseDraft JSON；≤200KB。' } },
      output,
      async execute(args, exec) {
        return run(() => {
          const principal = operator(exec);
          const draft = parseJson(args.releaseJson, 200_000, 'APP_RELEASE_TOO_LARGE') as AppReleaseDraft;
          return service.registerApp(draft, principal);
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_app_list',
      description: '列出应用发布（默认全部；state 可筛 ACTIVE/REVOKED）。',
      parameters: { state: { ...string, enum: ['ACTIVE', 'REVOKED'] } },
      output,
      async execute(args, exec) {
        return run(() => {
          const principal = operator(exec);
          return { items: service.listApps(args.state as AppState | undefined, principal) };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_app_get',
      description: '读取一个明确版本的应用发布及其确定性执行计划；不按 latest 隐式选择。',
      parameters: { appId: { ...string, required: true }, appVersion: { ...string, required: true } },
      output,
      async execute(args, exec) {
        return run(() => service.getApp(args.appId, args.appVersion, operator(exec)));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_app_revoke',
      description: '撤下应用发布：新运行不能再创建，既有运行不回溯改写。',
      parameters: {
        appId: { ...string, required: true },
        appVersion: { ...string, required: true },
        reason: { ...string, required: true },
      },
      output,
      async execute(args, exec) {
        return run(() => service.revokeApp(args.appId, args.appVersion, args.reason, operator(exec)));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_app_approve',
      description:
        '为已登记发布的精确 releaseDigest 记录部署审批（审批人取自已验证主体，证据引用、可选回滚目标与到期时间）。摘要不一致即拒绝；审批人与登记人相同即拒绝（职责分离）。',
      parameters: {
        appId: { ...string, required: true },
        appVersion: { ...string, required: true },
        releaseDigest: { ...string, required: true },
        evidence: string,
        rollbackTarget: string,
        expiresAt: string,
      },
      output,
      async execute(args, exec) {
        return run(() =>
          service.approveRelease(
            {
              appId: args.appId,
              appVersion: args.appVersion,
              releaseDigest: args.releaseDigest,
              ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
              ...(args.rollbackTarget !== undefined ? { rollbackTarget: args.rollbackTarget } : {}),
              ...(args.expiresAt !== undefined ? { expiresAt: args.expiresAt } : {}),
            },
            operator(exec),
          ),
        );
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_app_approval',
      description: '读取应用版本的部署审批（状态、摘要、审批人、回滚目标、到期）；无审批返回 null。',
      parameters: { appId: { ...string, required: true }, appVersion: { ...string, required: true } },
      output,
      async execute(args, exec) {
        return run(() => service.releaseApproval(args.appId, args.appVersion, operator(exec)));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_model_catalog_register',
      description:
        '登记/替换部署审定的模型目录快照（metadata-only）：目录 ID、批准 RuntimeBundle 摘要、默认选择与模型项。不接收密钥、任意 baseURL 或性能排名；同一内容幂等，变更留审计。',
      parameters: { catalogJson: { ...string, required: true, description: 'ModelCatalogDraft JSON；≤200KB。' } },
      output,
      async execute(args, exec) {
        return run(() => {
          const principal = operator(exec);
          const draft = parseJson(args.catalogJson, 200_000, 'MODEL_CATALOG_TOO_LARGE');
          return service.registerModelCatalog(draft, principal);
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_model_catalog',
      description:
        '读取当前模型目录（含可用性/停用原因、能力元数据与来源验证标记）与调用者偏好；不返回凭据或密钥。目录为空时返回 null。',
      parameters: {},
      output,
      async execute(_args, exec) {
        return run(() => {
          const principal = operator(exec);
          return {
            catalog: publicCatalog(service.modelCatalog(principal)),
            preference: service.modelPreference(principal),
          };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_model_preference_set',
      description:
        '保存调用者默认模型偏好（目录内可用的 selectionId）。偏好只影响后续新运行；运行快照不会被改写，也不授予任何业务或数据权限。',
      parameters: { selectionId: { ...string, required: true } },
      output,
      async execute(args, exec) {
        return run(() => service.setModelPreference(args.selectionId, operator(exec)));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_model_health_record',
      description:
        '记录部署探测到的模型路由健康事实（healthy/degraded/unavailable/unknown）。平台不自行探测提供方；未探测即 unknown，绝不猜测为健康。',
      parameters: {
        selectionId: { ...string, required: true },
        state: { ...string, required: true, enum: ['healthy', 'degraded', 'unavailable', 'unknown'] },
        reason: string,
      },
      output,
      async execute(args, exec) {
        return run(() =>
          service.recordModelHealth(
            {
              selectionId: args.selectionId,
              state: args.state as 'healthy' | 'degraded' | 'unavailable' | 'unknown',
              ...(args.reason !== undefined ? { reason: args.reason } : {}),
            },
            operator(exec),
          ),
        );
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_model_health',
      description: '读取已记录的模型健康事实；没有记录不代表健康。',
      parameters: {},
      output,
      async execute(_args, exec) {
        return run(() => ({ items: service.modelHealth(operator(exec)) }));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_run_outbox',
      description: '读取一次运行的持久派发消息（状态、尝试次数、下次重试、最近错误）；未入队返回 null。',
      parameters: { runId: { ...string, required: true } },
      output,
      async execute(args, exec) {
        return run(() => service.outboxForRun(args.runId, operator(exec)));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_run_review_request',
      description:
        '对一次 SUCCEEDED 运行的封存成果发起业务复核（每运行最多一个未结请求；无已封存工件不可发起）。请求时服务端从已封存工件构造不可变清单并固定摘要；技术成功不代表业务批准；复核记录不改变运行状态。',
      parameters: { runId: { ...string, required: true }, note: string },
      output,
      async execute(args, exec) {
        return run(() => service.requestReview(args.runId, operator(exec), args.note));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_run_review_decision',
      description:
        '对未结复核做出 APPROVED/REJECTED 决定（CAS 绑定 revision 与请求冻结的目标清单摘要 expectedManifestDigest；驳回必须写明原因）。决定不可改写。',
      parameters: {
        reviewId: { ...string, required: true },
        decision: { ...string, required: true, enum: ['APPROVED', 'REJECTED'] },
        expectedRevision: { type: 'number', required: true },
        expectedManifestDigest: string,
        note: string,
      },
      output,
      async execute(args, exec) {
        return run(() =>
          service.recordReviewDecision(
            args.reviewId,
            args.decision as 'APPROVED' | 'REJECTED',
            args.note,
            args.expectedRevision,
            args.expectedManifestDigest,
            operator(exec),
          ),
        );
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_run_reviews',
      description: '读取一次运行的业务复核记录（请求、决定、复核人与备注）。',
      parameters: { runId: { ...string, required: true } },
      output,
      async execute(args, exec) {
        return run(() => ({ items: service.reviewsForRun(args.runId, operator(exec)) }));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_app_rollback',
      description:
        '普通回退：把应用默认发布指向往回切到 toVersion（须 ACTIVE，启用审批时须已批准）。只改变新 Work 的路由，不撤销 fromVersion、不改历史；安全撤权走 platform_app_revoke。',
      parameters: {
        appId: { ...string, required: true },
        fromVersion: { ...string, required: true },
        toVersion: { ...string, required: true },
        reason: { ...string, required: true },
      },
      output,
      async execute(args, exec) {
        return run(() =>
          service.rollbackRelease(args.appId, args.fromVersion, args.toVersion, args.reason, operator(exec)),
        );
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_work_create',
      description:
        '创建一项员工工作（Work）：项目、ACTIVE 应用版本与标题。Run 是这项工作下的执行尝试；同一 Work 同时最多一个非终态 Run。',
      parameters: {
        projectId: { ...string, required: true },
        appId: { ...string, required: true },
        appVersion: { ...string, required: true },
        title: { ...string, required: true, description: '≤200 字符。' },
      },
      output,
      async execute(args, exec) {
        return run(() =>
          service.createWork(
            { projectId: args.projectId, appId: args.appId, appVersion: args.appVersion, title: args.title },
            operator(exec),
          ),
        );
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_work_list',
      description: '列出工作（可按 ACTIVE/ARCHIVED 筛选），最近更新在前。',
      parameters: { state: { ...string, enum: ['ACTIVE', 'ARCHIVED'] }, offset: { type: 'number' }, limit: { type: 'number' } },
      output,
      async execute(args, exec) {
        return run(() =>
          service.listWorks(
            args.state as WorkState | undefined,
            args.offset ?? 0,
            Math.min(args.limit ?? 20, 100),
            operator(exec),
          ),
        );
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_work_get',
      description: '读取一项工作的归属、应用版本与状态。',
      parameters: { workId: { ...string, required: true } },
      output,
      async execute(args, exec) {
        return run(() => service.getWork(args.workId, operator(exec)));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_work_archive',
      description: '归档工作：之后不能在该 Work 下创建新 Run；历史 Run 与输入不回写。',
      parameters: { workId: { ...string, required: true } },
      output,
      async execute(args, exec) {
        return run(() => service.archiveWork(args.workId, operator(exec)));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_work_runs',
      description: '列出一项工作下的执行尝试，最新创建在前。',
      parameters: { workId: { ...string, required: true }, offset: { type: 'number' }, limit: { type: 'number' } },
      output,
      async execute(args, exec) {
        return run(() => {
          const page = service.runsForWork(
            args.workId,
            args.offset ?? 0,
            Math.min(args.limit ?? 20, 100),
            operator(exec),
          );
          return { total: page.total, items: page.items.map(publicRun) };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_work_run_create',
      description:
        '在 ACTIVE Work 下创建一次执行尝试：冻结应用版本、输入与模型路由快照；同 Work 已有非终态 Run 时拒绝。创建不等于执行。',
      parameters: {
        workId: { ...string, required: true },
        inputJson: { ...string, required: true, description: '运行输入 JSON；≤1MB。' },
        modelSelectionId: { ...string, description: '平台模型目录中的 selectionId。' },
        modelOptionsJson: { ...string, description: '可选模型参数 JSON。' },
        scenario: { ...string, description: 'D20 场景标签（部署元数据，1..80 位字母数字/._:-）；缺省 default。' },
        riskLevel: { ...string, description: 'D20 风险等级标签；缺省 standard。' },
        idempotencyKey: { ...string, description: 'D20 幂等键（同一 app 内唯一）；同一键重复提交按既有 Run 拒绝。' },
        inputArtifacts: {
          type: 'array',
          items: { type: 'string' },
          description: 'KT-2：本次输入实际包含的工件类型标签（如 als_form_visit_matrix / visit_activation_config / protocol_schedule_table）。用于匹配适用场景及知识排序，不授予权限。多个场景命中时需明确指定场景，缺省表示未声明。',
        },
      },
      output,
      async execute(args, exec) {
        return run(() => {
          const principal = operator(exec);
          const input = parseJson(args.inputJson, 1024 * 1024, 'RUN_INPUT_TOO_LARGE');
          const modelOptions = args.modelOptionsJson
            ? parseJson(args.modelOptionsJson, 20_000, 'MODEL_OPTIONS_INVALID')
            : undefined;
          return publicRun(
            service.createWorkRun(args.workId, input, principal, {
              ...(args.modelSelectionId !== undefined ? { modelSelectionId: args.modelSelectionId } : {}),
              ...(modelOptions !== undefined ? { modelOptions } : {}),
              ...(args.scenario !== undefined ? { scenario: args.scenario } : {}),
              ...(args.riskLevel !== undefined ? { riskLevel: args.riskLevel } : {}),
              ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
              ...(args.inputArtifacts !== undefined ? { inputArtifacts: args.inputArtifacts as string[] } : {}),
              source: 'chat',
            }),
          );
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_run_create',
      description:
        '为 ACTIVE 应用版本创建一个 QUEUED 运行，冻结 releaseDigest/planDigest、输入摘要与模型路由快照。可选 modelSelectionId（目录内可用项）；缺省时使用保存的偏好，再无则用部署默认。未知/停用模型明确失败，不会静默改用其他模型。创建不等于执行。',
      parameters: {
        appId: { ...string, required: true },
        appVersion: { ...string, required: true },
        inputJson: { ...string, required: true, description: '运行输入 JSON；≤1MB。' },
        modelSelectionId: { ...string, description: '平台模型目录中的 selectionId；不接受 provider/model 字符串路由。' },
        modelOptionsJson: { ...string, description: '可选模型参数 JSON（如 reasoningEffort/maxTokens）；须在目录项允许范围内。' },
        scenario: { ...string, description: 'D20 场景标签；缺省 default。直接创建无项目作用域。' },
        riskLevel: { ...string, description: 'D20 风险等级标签；缺省 standard。' },
        idempotencyKey: { ...string, description: 'D20 幂等键（同一 app 内唯一）。' },
      },
      output,
      async execute(args, exec) {
        return run(() => {
          const principal = operator(exec);
          const input = parseJson(args.inputJson, 1024 * 1024, 'RUN_INPUT_TOO_LARGE');
          const modelOptions = args.modelOptionsJson
            ? parseJson(args.modelOptionsJson, 20_000, 'MODEL_OPTIONS_INVALID')
            : undefined;
          return publicRun(
            service.createRun(args.appId, args.appVersion, input, principal, {
              ...(args.modelSelectionId !== undefined ? { modelSelectionId: args.modelSelectionId } : {}),
              ...(modelOptions !== undefined ? { modelOptions } : {}),
              ...(args.scenario !== undefined ? { scenario: args.scenario } : {}),
              ...(args.riskLevel !== undefined ? { riskLevel: args.riskLevel } : {}),
              ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
            }),
          );
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_run_retry',
      description:
        '从 FAILED/CANCELLED 运行创建新的 QUEUED 运行；不复用旧 Run、旧会话或残留输出。应用发布必须仍为 ACTIVE。重试是新 Run，按 D20 语义重新判定场景准入并可带幂等键。',
      parameters: {
        runId: { ...string, required: true },
        scenario: { ...string, description: 'D20 场景标签。缺省重验原显式声明，推断场景按冻结工件重判。' },
        riskLevel: { ...string, description: 'D20 风险等级标签；缺省 standard。' },
        idempotencyKey: { ...string, description: 'D20 幂等键；同一键重复重试按既有 Run 拒绝。' },
      },
      output,
      async execute(args, exec) {
        return run(() => publicRun(service.retryRun(args.runId, operator(exec), {
          ...(args.scenario !== undefined ? { scenario: args.scenario } : {}),
          ...(args.riskLevel !== undefined ? { riskLevel: args.riskLevel } : {}),
          ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
        })));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_run_get',
      description: '读取运行的当前状态、revision、launchId、fencingToken、完成屏障与输入摘要。',
      parameters: { runId: { ...string, required: true } },
      output,
      async execute(args, exec) {
        return run(() => publicRun(service.getRun(args.runId, operator(exec))));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_run_list',
      description: '列出运行（可按 appId 过滤），最新更新在前。',
      parameters: { appId: string, offset: { type: 'number' }, limit: { type: 'number' } },
      output,
      async execute(args, exec) {
        return run(() => {
          const page = service.listRuns(args.appId, args.offset ?? 0, Math.min(args.limit ?? 20, 100), operator(exec));
          return { total: page.total, items: page.items.map(publicRun) };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_run_cancel',
      description:
        '请求取消运行：QUEUED 立即 CANCELLED；已派发则持久 cancelRequested，只有监督器确认进程停止后才 CANCELLED。不能凭本工具把运行标成成功或已完成。',
      parameters: { runId: { ...string, required: true }, expectedRevision: { type: 'number', required: true } },
      output,
      async execute(args, exec) {
        return run(async () => {
          const result = await service.cancelRun(args.runId, args.expectedRevision, operator(exec));
          return { record: publicRun(result.record), cancelSettled: result.cancelSettled };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_run_artifacts',
      description: '读取运行已登记的产物清单（名称、SHA-256、字节数、媒体类型）；不返回本地路径或文件正文。',
      parameters: { runId: { ...string, required: true } },
      output,
      async execute(args, exec) {
        return run(() => service.artifacts(args.runId, operator(exec)));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_run_append_input',
      description:
        '向非终态运行追加一条输入提交；保存为 PENDING 并记录摘要/序号。是否被 Worker 消费由后续监督事实决定，不能由本工具标记 CONSUMED。',
      parameters: {
        runId: { ...string, required: true },
        inputJson: { ...string, required: true, description: '输入 JSON；≤1MB。' },
      },
      output,
      async execute(args, exec) {
        return run(() => {
          const input = parseJson(args.inputJson, 1024 * 1024, 'RUN_INPUT_TOO_LARGE');
          return service.appendInput(args.runId, input, operator(exec));
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_run_inputs',
      description: '按提交顺序读取运行输入提交（序号、摘要、状态、正文）；默认第一页。',
      parameters: { runId: { ...string, required: true }, offset: { type: 'number' }, limit: { type: 'number' } },
      output,
      async execute(args, exec) {
        return run(() => service.inputs(args.runId, args.offset ?? 0, Math.min(args.limit ?? 20, 100), operator(exec)));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_run_attempts',
      description:
        '读取运行的 launch 尝试记录（launchId、fencing token、开始/结束、状态、诊断）。重启对账会把未结尝试标为 UNKNOWN。',
      parameters: { runId: { ...string, required: true } },
      output,
      async execute(args, exec) {
        return run(() => service.attempts(args.runId, operator(exec)));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_run_events',
      description: '读取运行的状态变更事件（含 actor、revision、事件正文），最新在前。',
      parameters: { runId: { ...string, required: true }, offset: { type: 'number' }, limit: { type: 'number' } },
      output,
      async execute(args, exec) {
        return run(() =>
          service.runEvents(args.runId, args.offset ?? 0, Math.min(args.limit ?? 50, 100), operator(exec)),
        );
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_audit_events',
      description: '读取平台审计事件（应用登记/撤销、运行创建/取消等），最新在前。',
      parameters: { offset: { type: 'number' }, limit: { type: 'number' } },
      output,
      async execute(args, exec) {
        return run(() => service.audit(args.offset ?? 0, Math.min(args.limit ?? 50, 100), operator(exec)));
      },
    }),
  );
}
export type { ControlStatus };
