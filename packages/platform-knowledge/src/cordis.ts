/** Platform adapter: installed once as its own Cordis bundle, independent of any business plugin.
 *  M1-01：工具参数只能收窄查询；插件身份/租户/区域/允许项目来自部署装配方声明的可信范围，
 *  未声明范围的插件调用一律失败关闭（KNOWLEDGE_SCOPE_UNAVAILABLE），不回落到模型自报身份。 */
import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseKnowledgeManifest } from './manifest.js';
import { attachUnifiedKnowledgeHooks } from './unified/hooks.js';
import { createKnowledgeAuthorityStore } from './authority-store.js';
import { KnowledgeService, type SearchOptions } from './service.js';
import type { SafetyChecker } from './safety.js';
import { deriveContext, KnowledgeScopeBoundary, validateScopeDeclaration, type KnowledgeScopeDeclaration } from './scope.js';
import { verifySnapshotDigest, type KnowledgeSnapshot } from './snapshot-readonly.js';
import { digest, type KnowledgeContext, type KnowledgeDraft } from './schema.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import { createKnowledgeServiceServer, credentialAuthenticator, installedHttpSecurity, type KnowledgeHttpSecurity } from './http.js';
import { withSourceDisclosure } from './retrieval.js';
import { resolveTrustedRole, TRUSTED_ROLE_MISMATCH, TrustedRoleError } from './retrieval/trusted-role.js';
import { learningRoleResolverOfRegistry, learningRunAuthorizationOfRegistry, type LearningRoleRequest } from './retrieval/learning-role-resolver.js';
import { withOutcome } from './retrieval/outcome-codes.js';
import { translationFreshness } from './i18n/translation-freshness.js';
import { CONSUME_MODE, PinnedKnowledgeConsumer, validateConsumeConfig, type KnowledgeConsumeConfig } from './consume.js';
import { FileAuditAnchorSink } from './audit-anchor-file.js';
import { readRunBindingRunId, resolveRunBindingFile } from './run-binding-file.js';
import type { RunBindingResolution, RunBindingRole } from './binding.js';
import type { NextRoundAuthorityLookup } from './feedback/next-round-authority.js';
import { validateReleasePolicyShape } from './release.js';
import type { Server } from 'node:http';
import { openClinicalConsumer, type ClinicalConsumer, type PinnedCitationAuthority } from './consume-plugin.js';
import { resolveHybridSearchConfig, type HybridSearchConfigInput, type EmbeddingEndpointConfigInput, type RerankEndpointConfigInput } from './embedding/index.js';
export { createPinnedCitationAuthority, type RegisteredRunGrant } from './consume-plugin.js';
export const name = 'ec-platform-knowledge';
export const inject = ['tools'];
/** D29 legacy 收口：模型/员工工具面的固定主体。工具调用方永远不是独立验证执行域，
 *  因此 platform_knowledge_validate 只能得到 KNOWLEDGE_ACTIVATION_NOT_ALLOWED；
 *  激活只来自 D23 V-01/V-02 回执链路（独立验证执行域、一次性权限、CAS）。
 *  固定字面量而不是配置项：不给模型面留"装配成 validator 就能自激活"的旋钮。 */
const MODEL_SURFACE_PRINCIPAL: KnowledgePrincipal = Object.freeze({
  actorId: 'tool:platform_knowledge_validate',
  kind: 'agent',
});
// ToolExecution 没有经企业验证的主体和项目委托。只给业务插件装配与固定消费能力，
// 原始服务和个案读写仅在受控 HTTP 边界内使用。开发宿主继续使用其原有完整服务。
type PluginTemplateByShaInput = { pluginId: string; sha256: string; includeAsset?: boolean };
type PluginTemplateLatestInput = { pluginId: string; orgId?: string; region?: string };
/** A01-01 r8 裁决：宿主按实际 bindingPath 显式声明给插件的检索上下文（只读）。
 *  NOT_APPLICABLE 只能由宿主装配闭包给出（无 bindingPath，cordis 装配处统一构造）；
 *  有绑定则走与 clinicalWorkerKnowledge 相同的权威绑定 reader，读取异常一律拒绝——
 *  插件门禁不得以「reader 读不到」自行推断非 Run。 */
export type KnowledgeRetrievalContext =
  | { status: 'NOT_APPLICABLE' }
  | { status: 'BOUND'; runId: string; retrievalCalls: (runId: string) => unknown };

interface PluginTemplateMethods {
  templateBySha(input: PluginTemplateByShaInput): { template: ReturnType<KnowledgeService['templateBySha']> };
  templateLatest(input: PluginTemplateLatestInput): ReturnType<KnowledgeService['templateLatest']>;
}
type PluginKnowledge = Pick<KnowledgeService,
  'registerContribution' | 'registerAgentManifest' | 'registerValidator' | 'importSeeds' |
  'validatorIds' | 'search' | 'searchPinnedForRun' | 'unifiedPluginSearch' | 'unifiedCaptureSafeAbstract' | 'events' | 'get' | 'validate' |
  'recordFeedback'> &
  PluginTemplateMethods & { retrievalContext?: () => KnowledgeRetrievalContext };

/** 从 Run 绑定文件取模板查询租户；orgId/region 缺失时对齐本地登记默认租户 'default'
 *  （学习轮驱动以 x-dsh-org/x-dsh-region=default 登记模板，本地知识存储缺省租户同值）。 */
function bindingTemplateTenant(bindingPath: string | undefined): { orgId: string; region: string } | undefined {
  if (!bindingPath) return undefined;
  const normalize = (value: { orgId?: unknown; region?: unknown }) => ({
    orgId: typeof value.orgId === 'string' && value.orgId.trim() ? value.orgId : 'default',
    region: typeof value.region === 'string' && value.region.trim() ? value.region : 'default',
  });
  const resolved = resolveRunBindingFile(bindingPath);
  if (resolved) return normalize(resolved.context);
  // 缺 region 的绑定文件会被严格解析器整份拒绝，但租户仍按 context 对齐本地登记默认值。
  try {
    const raw = JSON.parse(readFileSync(bindingPath, 'utf8')) as { context?: Record<string, unknown> };
    if (!raw?.context || typeof raw.context !== 'object' || Array.isArray(raw.context)) return undefined;
    return normalize(raw.context);
  } catch {
    return undefined;
  }
}

/** Run 绑定解析投影的租户归一：绑定文件缺 orgId/region 时按 bindingTemplateTenant 同一规则补默认租户；
 *  只返回独立投影（快照上下文同步归一并按归一后的上下文重算摘要），不改磁盘绑定文件与解析器原始结果。 */
function withBindingTenantProjection(
  resolved: RunBindingResolution | undefined,
  bindingPath: string | undefined,
): RunBindingResolution | undefined {
  if (!resolved || !bindingPath) return resolved;
  const tenant = bindingTemplateTenant(bindingPath);
  if (tenant === undefined) return resolved;
  const nextContext: KnowledgeContext = {
    ...resolved.context,
    ...(resolved.context.orgId === undefined ? { orgId: tenant.orgId } : {}),
    ...(resolved.context.region === undefined ? { region: tenant.region } : {}),
  };
  if (nextContext.orgId === resolved.context.orgId && nextContext.region === resolved.context.region) return resolved;
  if ('snapshot' in resolved) {
    const snapshot: KnowledgeSnapshot = {
      ...resolved.snapshot,
      context: nextContext,
      snapshotDigest: digest({ context: nextContext, records: resolved.snapshot.records }),
    };
    return { ...resolved, context: nextContext, snapshot };
  }
  return { ...resolved, context: nextContext };
}

/** 投递的 service 绑定文件本地校验：身份字段齐全、快照摘要与 records 重算一致（有效期已由解析器校验）。
 *  仅 trustDeliveredServiceBinding 开启时使用；只做本地完整性核对，不伪造中心登记。 */
function isLocallyValidServiceBinding(resolved: RunBindingResolution | undefined): boolean {
  if (!resolved || !('bindId' in resolved) || !('snapshot' in resolved)) return false;
  const identity = resolved as { bindId?: unknown; bindDigest?: unknown; bindingEpoch?: unknown; snapshotDigest?: unknown };
  if (typeof identity.bindId !== 'string' || !identity.bindId) return false;
  if (typeof identity.bindDigest !== 'string' || !identity.bindDigest) return false;
  if (typeof identity.bindingEpoch !== 'number' || !Number.isSafeInteger(identity.bindingEpoch) || identity.bindingEpoch < 0)
    return false;
  if (identity.snapshotDigest !== resolved.snapshot.snapshotDigest) return false;
  return verifySnapshotDigest(resolved.snapshot);
}

/** 非生产 worker 无本地中心绑定登记：去掉身份字段，按已校验快照投影交给服务读取。 */
function snapshotOnlyProjection(resolved: RunBindingResolution): RunBindingResolution {
  const projected = { ...(resolved as unknown as Record<string, unknown>) };
  delete projected.bindId;
  delete projected.bindDigest;
  delete projected.bindingEpoch;
  return projected as unknown as RunBindingResolution;
}

type RunBindingRoleInput = { sourceEvent?: { semantics?: { clinical?: Record<string, unknown> } } };

/** 绑定岗位形状校验：roleId 必须是非空字符串；roleVersion 缺省或非空字符串。 */
function normalizeBindingRole(value: unknown): RunBindingRole | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { roleId, roleVersion } = value as { roleId?: unknown; roleVersion?: unknown };
  if (typeof roleId !== 'string' || !roleId.trim()) return undefined;
  if (roleVersion !== undefined && (typeof roleVersion !== 'string' || !roleVersion.trim())) return undefined;
  return roleVersion !== undefined ? { roleId, roleVersion } : { roleId };
}

/** 从 Run 绑定文件取岗位绑定；严格解析器未给出 role 时回退读原始 JSON 顶层 role（形状合法才用）。 */
function bindingRunRole(bindingPath: string | undefined, requireService: boolean): RunBindingRole | undefined {
  if (!bindingPath) return undefined;
  const resolved = resolveRunBindingFile(bindingPath, undefined, undefined, requireService) as
    (RunBindingResolution & { role?: unknown }) | undefined;
  const fromBinding = normalizeBindingRole(resolved?.role);
  if (fromBinding) return fromBinding;
  try {
    const raw = JSON.parse(readFileSync(bindingPath, 'utf8')) as { role?: unknown };
    return normalizeBindingRole(raw?.role);
  } catch {
    return undefined;
  }
}

/** 绑定文件缺省原样返回；否则补齐本次 Run 的租户与项目范围、岗位，请求值与绑定不符即拒绝。 */
function withRunBinding(
  request: KnowledgeContext,
  bindingPath: string | undefined,
  requireService: boolean,
): KnowledgeContext {
  if (!bindingPath) return request;
  const tenant = bindingTemplateTenant(bindingPath);
  if (tenant !== undefined) {
    for (const key of ['orgId', 'region'] as const) {
      if (request[key] !== undefined && request[key] !== tenant[key]) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    }
  }
  const resolved = resolveRunBindingFile(bindingPath, undefined, undefined, requireService);
  const bound = resolved?.context;
  if (bound !== undefined) {
    for (const key of ['pluginId', 'projectId', 'scenario'] as const) {
      if (request[key] !== undefined && request[key] !== bound[key]) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    }
  }
  const role = bindingRunRole(bindingPath, requireService);
  if (role !== undefined) {
    if (request.roleId !== undefined && request.roleId !== role.roleId)
      throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    if (request.roleVersion !== undefined && role.roleVersion !== undefined && request.roleVersion !== role.roleVersion)
      throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
  }
  const next: KnowledgeContext = { ...request };
  if (tenant !== undefined) {
    next.orgId = tenant.orgId;
    next.region = tenant.region;
  }
  if (bound !== undefined) {
    if (request.pluginId === undefined && bound.pluginId !== undefined) next.pluginId = bound.pluginId;
    if (request.projectId === undefined && bound.projectId !== undefined) next.projectId = bound.projectId;
    if (request.scenario === undefined && bound.scenario !== undefined) next.scenario = bound.scenario;
  }
  if (role !== undefined) {
    next.roleId = role.roleId;
    if (role.roleVersion !== undefined) next.roleVersion = role.roleVersion;
    else delete next.roleVersion;
  }
  return next;
}

/** 学习个案输入已有临床语义对象时，按绑定岗位覆盖 roleId/roleVersion（其余字段原样）。 */
function stampRunRole<T extends RunBindingRoleInput>(input: T, role: RunBindingRole | undefined): T {
  if (role === undefined) return input;
  const sourceEvent = input?.sourceEvent;
  const semantics = sourceEvent?.semantics;
  const clinical = semantics?.clinical;
  if (!clinical || typeof clinical !== 'object' || Array.isArray(clinical)) return input;
  const { roleVersion: _inputRoleVersion, ...clinicalRest } = clinical;
  return {
    ...input,
    sourceEvent: {
      ...sourceEvent,
      semantics: {
        ...semantics,
        clinical: {
          ...clinicalRest,
          roleId: role.roleId,
          ...(role.roleVersion !== undefined ? { roleVersion: role.roleVersion } : {}),
        },
      },
    },
  } as T;
}

/** 插件面对的单参模板查询：主体固定为 service，租户绑定本次 Run 授权快照。 */
function pluginTemplateMethods(service: KnowledgeService, bindingPath?: string): PluginTemplateMethods {
  const tenantOf = () => bindingTemplateTenant(bindingPath);
  return {
    templateBySha(input) {
      const tenant = tenantOf();
      const principal: KnowledgePrincipal = {
        actorId: 'service:platform-control',
        kind: 'service',
        ...(tenant !== undefined ? { orgId: tenant.orgId, region: tenant.region } : {}),
      };
      return { template: service.templateBySha(principal, input) };
    },
    templateLatest(input) {
      const tenant = tenantOf();
      return service.templateLatest(tenant !== undefined
        ? { ...input, orgId: tenant.orgId, region: tenant.region }
        : input);
    },
  };
}

/** Phase 0 反馈账生产写入面（与 dm-dvp feedback-writer 的鸭子通道同形）：插件以
 *  (context, principal, input) 三参调用。租户与项目范围由 Run 绑定盖章/校验——插件自报
 *  orgId/region 或越权项目一律 KNOWLEDGE_SCOPE_ESCALATION；主体固定为 service 种类，
 *  actorId 取经绑定校验的插件身份（不信任调用方自报 actorId，防止冒名留痕）。 */
function pluginFeedbackMethod(service: KnowledgeService, bindingPath: string | undefined, requireService: boolean) {
  return (
    context: { pluginId: string; projectId?: string; orgId?: string; region?: string },
    _principal: { actorId?: string; kind?: string },
    input: Parameters<KnowledgeService['recordFeedback']>[2],
  ): ReturnType<KnowledgeService['recordFeedback']> => {
    // 插件上下文没有租户维度（与 dm-dvp feedback-writer 合同一致）：自报 orgId/region 直接拒绝，
    // 不代为剥除——避免把越权身份静默洗白成合法请求。
    if (context.orgId !== undefined || context.region !== undefined) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    const stamped = withRunBinding(
      {
        pluginId: context.pluginId,
        ...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
      },
      bindingPath,
      requireService,
    );
    return service.recordFeedback(stamped, { actorId: `plugin:${stamped.pluginId}`, kind: 'service' }, input);
  };
}

/** 非生产插件面：保留 KnowledgeService 全部能力，只把模板查询替换为绑定 Run 租户的单参形状。 */
/** A01-01 r8 导出供宿主适配与测试：非生产插件面（检索调用账按绑定隐藏，见 get 陷阱）；
 *  retrievalContext 由装配闭包注入（bindingPath 为空明示 NOT_APPLICABLE），未注入即裸面
 *  （属性缺席 → 插件门禁按未知宿主拒绝，绝不代推非 Run）。 */
export function pluginKnowledgeFacade(service: KnowledgeService, bindingPath?: string,
  retrievalContext?: () => KnowledgeRetrievalContext): KnowledgeService {
  const templates = pluginTemplateMethods(service, bindingPath);
  return new Proxy(service, {
    get(target, property) {
      // A01-01 r8：插件面不开放任意 run 的检索调用账查询——服务账只经绑定读取器
      // （clinicalWorkerKnowledge / consume reader）或控制面通道按绑定 id 读取，
      // 隐藏该属性使门禁无法借插件面绕过绑定（不静默放行任意 id）。
      if (property === 'retrievalCalls') return undefined;
      // A01-01 r8 裁决：显式宿主检索上下文（只读；未注入参数时保持缺席=未知宿主，不代推非 Run）。
      if (property === 'retrievalContext' && retrievalContext) return retrievalContext;
      if (property === 'templateBySha') return templates.templateBySha;
      if (property === 'templateLatest') return templates.templateLatest;
      if (property === 'unifiedCaptureSafeAbstract' && typeof target.unifiedCaptureSafeAbstract === 'function') {
        return (
          request: Parameters<KnowledgeService['unifiedCaptureSafeAbstract']>[0],
          input: Parameters<KnowledgeService['unifiedCaptureSafeAbstract']>[1],
          proposedBy?: string,
          expectedSourceRunId?: string,
        ) => target.unifiedCaptureSafeAbstract(
          withRunBinding(request, bindingPath, false), input, proposedBy, expectedSourceRunId,
        );
      }
      // Phase 0 反馈账：非生产插件面同样只透传盖章后的反馈写入，主体/租户口径与生产面一致。
      if (property === 'recordFeedback' && typeof target.recordFeedback === 'function') {
        return pluginFeedbackMethod(target, bindingPath, false);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as KnowledgeService;
}

export function productionPluginKnowledge(service: KnowledgeService, bindingPath?: string,
  retrievalContext?: () => KnowledgeRetrievalContext): PluginKnowledge {
  const forbidden = (): never => { throw new Error('LEARNING_PROJECT_FORBIDDEN'); };
  const templates = pluginTemplateMethods(service, bindingPath);
  return Object.freeze({
    registerContribution: service.registerContribution.bind(service),
    registerAgentManifest: service.registerAgentManifest.bind(service),
    registerValidator: service.registerValidator.bind(service),
    importSeeds: service.importSeeds.bind(service),
    templateBySha: templates.templateBySha,
    templateLatest: templates.templateLatest,
    validatorIds: service.validatorIds.bind(service),
    searchPinnedForRun: service.searchPinnedForRun.bind(service),
    unifiedPluginSearch: service.unifiedPluginSearch.bind(service),
    // Phase 0 反馈账：生产裁剪面只放行反馈写入这一条写通道（租户/主体由绑定盖章，见 pluginFeedbackMethod）。
    recordFeedback: pluginFeedbackMethod(service, bindingPath, false),
    // A01-01 r8 裁决：生产裁剪面同样按装配闭包显式暴露只读检索上下文（未注入=缺席=未知宿主）。
    ...(retrievalContext ? { retrievalContext } : {}),
unifiedCaptureSafeAbstract: forbidden, events: forbidden, get: forbidden, search: forbidden, validate: forbidden,
  });
}
declare module '@deepseek-ai/cordis' {
  interface Context {
    clinicalKnowledge: KnowledgeService | PluginKnowledge | ClinicalConsumer;
    clinicalPinnedCitationAuthority: PinnedCitationAuthority;
    /** 由企业受信适配器在安装此 bundle 之前提供，不能写进模型或部署 JSON。 */
    clinicalKnowledgeHttpSecurity: KnowledgeHttpSecurity;
    /** Optional worker-only port. Tool parameters may check but never select the binding. */
    clinicalWorkerKnowledge: ReturnType<typeof createWorkerKnowledgeReader>;
    /** 由控制面或受信宿主按 Run 核对当前有效登记，只通过代码装配。 */
    clinicalKnowledgeRunResolver: (runId: string) => RunBindingResolution | undefined;
    /** Installed code only; absence disables experience writes, not ordinary task tools. */
    clinicalKnowledgeSafetyChecker: SafetyChecker;
    /** Approved catalogue topic union; installed code only. */
    clinicalKnowledgeTopicVocabulary: ReadonlySet<string>;
    /** DE-08：下一轮验证回执独立服务端只读查证端口；仅受信宿主安装代码注入，不能写进模型或部署 JSON。 */
    clinicalKnowledgeNextRoundAuthority: NextRoundAuthorityLookup;
  }
}
type WorkerKnowledgeService = Pick<KnowledgeService, 'readPinned'> &
  Partial<Pick<KnowledgeService, 'retrievalCalls' | 'recordFeedback' | 'unifiedPluginSearch'>>;
type WorkerRetrievalCallRow = ReturnType<KnowledgeService['retrievalCalls']>[number] & { createdAt?: string };
interface WorkerRetrievalCallView {
  callId: string;
  runId: string;
  roleId: string;
  query: string;
  hits: Array<{ knowledgeId: string; revision: number }>;
  loaded: Array<{ knowledgeId: string; revision: number }>;
  createdAt: string;
}
/** 只暴露检索调用摘要（与 HTTP /retrieval/calls 同形），不返回 filters/摘要等账细节。 */
const toWorkerRetrievalCall = (row: WorkerRetrievalCallRow): WorkerRetrievalCallView => ({
  callId: row.callId,
  runId: row.runId,
  roleId: row.roleId,
  query: row.query ?? '',
  hits: row.hits.map(({ knowledgeId, revision }) => ({ knowledgeId, revision })),
  loaded: row.loaded.map(({ knowledgeId, revision }) => ({ knowledgeId, revision })),
  createdAt: row.createdAt ?? row.at,
});
/** 走进程内服务通道读检索调用账；服务错误文本不外泄，失败关闭为 KNOWLEDGE_ 错误而非空数组。 */
async function readWorkerRetrievalCalls(
  service: WorkerKnowledgeService, runId: string,
): Promise<WorkerRetrievalCallView[]> {
  const readCalls = service.retrievalCalls;
  if (typeof readCalls !== 'function') throw new Error('KNOWLEDGE_RETRIEVAL_CALLS_UNAVAILABLE');
  try {
    const rows = await readCalls.call(service, runId);
    if (!Array.isArray(rows)) throw new Error('KNOWLEDGE_RETRIEVAL_CALLS_UNAVAILABLE');
    return rows.map(toWorkerRetrievalCall);
  } catch {
    throw new Error('KNOWLEDGE_RETRIEVAL_CALLS_UNAVAILABLE');
  }
}
/**
 * The deployment chooses one binding per worker. Keep the file fixed for its lifetime,
 * revalidate expiry for each call and use the guarded readPinned path even for legacy
 * embedded snapshots. A missing scope or changed job never falls back to a live search.
 */
export function createWorkerKnowledgeReader(
  path: string,
  service: WorkerKnowledgeService,
  scopes: readonly KnowledgeScopeDeclaration[],
  options: { trustDeliveredServiceBinding?: boolean } = {},
) {
  const requireCenter = process.env.NODE_ENV === 'production';
  const trustServiceProjection = options.trustDeliveredServiceBinding === true && !requireCenter;
  const initial = (() => {
    try { return readFileSync(path, 'utf8'); } catch { return undefined; }
  })();
  const boundRunId = readRunBindingRunId(path) ?? '';
  const guardedRead = (request: KnowledgeContext, expectedRun: string | undefined, options: SearchOptions) => {
    if (!initial || readFileSync(path, 'utf8') !== initial) return undefined;
    const raw = JSON.parse(initial) as { runId?: string; context?: KnowledgeContext };
    const runId = raw?.runId;
    if (typeof runId !== 'string' || !runId.trim() || (expectedRun !== undefined && runId !== expectedRun))
      return undefined;
    const binding = resolveRunBindingFile(path, runId, undefined, requireCenter);
    if (!binding || !('snapshot' in binding) || !binding.context.projectId || !verifySnapshotDigest(binding.snapshot))
      return undefined;
    const { pluginId } = request;
    // Composed deployment + job grants can only narrow the allowed project set.
    const grants = scopes.filter((scope) => scope.pluginId === pluginId);
    const [declared] = grants;
    if (!declared || binding.context.pluginId !== pluginId) return undefined;
    for (const grant of grants) {
      if (grant.orgId !== binding.context.orgId || grant.region !== binding.context.region) return undefined;
      try { deriveContext(grant, binding.context); } catch { return undefined; }
    }
    for (const key of ['pluginId', 'projectId', 'orgId', 'region', 'scenario', 'edc', 'locale'] as const) {
      if (raw.context?.[key] !== binding.context[key] ||
          (request[key] !== undefined && request[key] !== binding.context[key])) return undefined;
    }
    const context = deriveContext(declared, binding.context);
    const found = service.readPinned(context, { runId, pluginId }, options);
    if ('bindId' in binding && (found.bind.bindId !== binding.bindId || found.bind.bindDigest !== binding.bindDigest ||
        found.bind.bindingEpoch !== binding.bindingEpoch)) {
      // 可信投递开关（非生产）：service 绑定按快照投影读取，服务框架无 bindId；文件身份已由解析器校验。
      if (!(trustServiceProjection && found.bind.bindId === null)) return undefined;
    }
    if (found.bind.snapshotDigest !== binding.snapshot.snapshotDigest || readFileSync(path, 'utf8') !== initial ||
        !resolveRunBindingFile(path, runId, undefined, requireCenter)) return undefined;
    return { found, binding, context };
  };
  return {
    /** 绑定文件顶层 runId；缺失/损坏/空值返回空字符串，插件据此判断是否在 Run 内。 */
    get runId(): string {
      return boundRunId;
    },
    /** 绑定文件的岗位维度；缺失或形状非法返回 undefined。 */
    get roleId(): string | undefined {
      return bindingRunRole(path, requireCenter)?.roleId;
    },
    get roleVersion(): string | undefined {
      return bindingRunRole(path, requireCenter)?.roleVersion;
    },
    /** Only the fixed job may supply missing identity fields. Never return internal bind metadata. */
    searchPinnedForRun(request: KnowledgeContext, runId: string, options: SearchOptions = {}) {
      try {
        const checked = runId && guardedRead(request, runId, {
          states: ['ACTIVE'], topics: options.topics, scenarioFamilies: options.scenarioFamilies,
          // 统一知识库设计 6.3：任何分支都不得丢弃或改写请求中的主题与查询意图。
          ...(options.query !== undefined ? { query: options.query } : {}),
          // 语义检索：调用方预先向量化得到的查询向量原样透传（固定快照内按向量近邻补召回）。
          ...(options.queryEmbedding !== undefined ? { queryEmbedding: options.queryEmbedding } : {}),
          ...(options.roleId !== undefined ? { roleId: options.roleId } : {}),
          ...(options.scope !== undefined ? { scope: options.scope } : {}),
          ...(options.budget !== undefined ? { budget: options.budget } : {}),
          offset: options.offset, limit: options.limit,
        });
        if (checked) {
          const { bind: _bind, ...result } = checked.found;
          if (result.items.every((item) => item.state === 'ACTIVE' && checked.binding.snapshot.records.some((ref) =>
            ref.knowledgeId === item.knowledgeId && ref.revision === item.revision && ref.contentDigest === item.contentDigest)))
            return result;
        }
      } catch { /* The job file, service error text and other tenants are private. */ }
      throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
    },
    /** KNW-23：非固定消费模式下按 Run 读回检索调用账（只读）；只允许读取自身绑定的 runId。 */
    async retrievalCalls(runId: string) {
      if (!boundRunId || runId !== boundRunId) throw new Error('KNOWLEDGE_RETRIEVAL_CALLS_FORBIDDEN');
      return readWorkerRetrievalCalls(service, runId);
    },
    /** Phase 0 反馈账生产写入（worker 面）：插件回执按绑定文件盖章租户/项目后落服务反馈账。
     *  文件变更、绑定失效、插件越权一律失败关闭（KNOWLEDGE_RUN_BINDING_UNAVAILABLE /
     *  KNOWLEDGE_SCOPE_ESCALATION）；主体固定 service 种类、actorId 取绑定校验后的插件身份。 */
    recordFeedback(
      context: { pluginId: string; projectId?: string },
      _principal: { actorId?: string; kind?: string },
      input: Parameters<KnowledgeService['recordFeedback']>[2],
    ): ReturnType<KnowledgeService['recordFeedback']> {
      if (!initial || readFileSync(path, 'utf8') !== initial) throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
      const raw = JSON.parse(initial) as { runId?: unknown };
      if (typeof raw?.runId !== 'string' || !raw.runId.trim()) throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
      if (!resolveRunBindingFile(path, undefined, undefined, requireCenter)) {
        throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
      }
      const writeFeedback = service.recordFeedback;
      if (typeof writeFeedback !== 'function') throw new Error('KNOWLEDGE_FEEDBACK_CHANNEL_UNAVAILABLE');
      const stamped = withRunBinding(
        {
          pluginId: context.pluginId,
          ...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
        },
        path,
        requireCenter,
      );
      return writeFeedback.call(service, stamped, { actorId: `plugin:${stamped.pluginId}`, kind: 'service' }, input);
    },
    /** M3/D04：插件统一知识适配——固定绑定文件校验（摘要/作用域/上下文一致）后，
     *  经服务端统一知识库按同一 Run 绑定检索；不经旧库 readPinned，不回落活库。 */
    unifiedPluginSearch(request: KnowledgeContext, expectedRun: string, options: SearchOptions = {}) {
      if (!initial || readFileSync(path, 'utf8') !== initial) throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
      const raw = JSON.parse(initial) as { runId?: string; context?: KnowledgeContext };
      const runId = raw?.runId;
      if (typeof runId !== 'string' || !runId.trim() || runId !== expectedRun) throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
      const binding = resolveRunBindingFile(path, runId, undefined, requireCenter);
      if (!binding || !('snapshot' in binding) || !binding.context.projectId || !verifySnapshotDigest(binding.snapshot)) {
        throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
      }
      const { pluginId } = request;
      const grants = scopes.filter((scope) => scope.pluginId === pluginId);
      const [declared] = grants;
      if (!declared || binding.context.pluginId !== pluginId) throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
      for (const grant of grants) {
        if (grant.orgId !== binding.context.orgId || grant.region !== binding.context.region) {
          throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
        }
        try { deriveContext(grant, binding.context); } catch { throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE'); }
      }
      for (const key of ['pluginId', 'projectId', 'orgId', 'region', 'scenario', 'edc', 'locale'] as const) {
        if (raw.context?.[key] !== binding.context[key] ||
            (request[key] !== undefined && request[key] !== binding.context[key])) {
          throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
        }
      }
      const context = deriveContext(declared, binding.context);
      const search = service.unifiedPluginSearch;
      if (typeof search !== 'function') throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
      const result = search.call(service, context, runId, {
        ...(options.topics !== undefined ? { topics: options.topics } : {}),
        ...(options.scenarioFamilies !== undefined ? { scenarioFamilies: options.scenarioFamilies } : {}),
        ...(options.query !== undefined ? { query: options.query } : {}),
        ...(options.states !== undefined ? { states: options.states } : {}),
        ...(options.offset !== undefined ? { offset: options.offset } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
      });
      if (!initial || readFileSync(path, 'utf8') !== initial) throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
      return result;
    },
    read(pluginId: string, topics: string[]) {
      const checked = guardedRead({ pluginId }, undefined, { states: ['ACTIVE'], topics, limit: 32 });
      if (!checked) return undefined;
      const { found, binding, context } = checked;
      const blocked = new Set(found.missingSlots.map((s) => s.knowledgeId));
      for (const pair of found.conflicts) {
        blocked.add(pair.knowledgeId);
        blocked.add(pair.with);
      }
      return found.items.filter((item) =>
        item.state === 'ACTIVE' && !blocked.has(item.knowledgeId)
        && (item.pluginId === undefined || item.pluginId === pluginId)
        && (item.scope === 'shared' || item.scope === 'plugin'
          || (item.scope === 'project' && item.projectId === context.projectId))
        && binding.snapshot.records.some((ref) => ref.knowledgeId === item.knowledgeId
          && ref.revision === item.revision && ref.contentDigest === item.contentDigest)
      ).map(({ knowledgeId, revision, contentDigest, method, preconditions, notApplicable, cardMeta }) => ({
        knowledgeId, revision, contentDigest, method, preconditions, notApplicable,
        edcFamilies: cardMeta?.appliesTo.edcFamilies ?? [],
      }));
    },
  };
}

export function isClinicalConsumer(
  knowledge: Context['clinicalKnowledge'], pluginId: string,
): knowledge is ClinicalConsumer {
  if (!knowledge || !('mode' in knowledge) || knowledge.mode !== CONSUME_MODE) return false;
  if (knowledge.pluginId !== pluginId) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
  return true;
}

/** 插件固定快照消费页形状（统一库适配层输出；与既有插件消费面兼容）。 */
export interface PluginPinnedItem {
  knowledgeId: string;
  revision: number;
  contentDigest: string;
  state?: string;
  scope?: string;
  projectId?: string;
  pluginId?: string;
  kind?: string;
  title?: string;
  method?: string;
  scenarios?: string[];
  edc?: string[];
  topics?: string[];
  preconditions?: string[];
  notApplicable?: string[];
  counterexamples?: string[];
  sources?: string[];
  cardMeta?: { scenarioFamily: string; appliesTo?: { edcFamilies?: string[] } };
  [key: string]: unknown;
}
export interface PluginPinnedPage {
  items: PluginPinnedItem[];
  total: number;
  offset?: number;
  nextOffset: number | null;
  missingSlots?: Array<{ knowledgeId: string }>;
  conflicts?: Array<{ knowledgeId: string; with: string }>;
  inputManifest?: { digest: string; artifacts: string[] } | null;
  evidence?: unknown;
  [key: string]: unknown;
}

/** M3/D04：插件固定快照消费统一走统一知识库适配层（同一授权/同一快照引用），
 *  不再回退旧 knowledge_revisions 检索或活库；适配层缺席一律失败关闭。 */
export function searchPluginPinned(
  ctx: Context, request: KnowledgeContext, runId: string, options: SearchOptions, _legacyTopic?: string,
): PluginPinnedPage {
  const holder = ctx.clinicalKnowledge as unknown as {
    unifiedPluginSearch?: (request: KnowledgeContext, runId: string, options: SearchOptions) => unknown;
  } | undefined;
  if (holder && typeof holder.unifiedPluginSearch === 'function') {
    return holder.unifiedPluginSearch(request, runId, options) as unknown as PluginPinnedPage;
  }
  try {
    const worker = ctx.get?.('clinicalWorkerKnowledge');
    if (worker !== undefined && typeof worker.unifiedPluginSearch === 'function') {
      return worker.unifiedPluginSearch(request, runId, options) as unknown as PluginPinnedPage;
    }
  } catch { throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE'); }
  throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
}

export interface KnowledgeServiceCredentialConfig {
  /** Bearer 凭据值；支持 `env:VAR` 引用环境变量（DSH-007：实际密钥只在启动解析结果中，不写配置、不进日志）。 */
  token: string;
  /** 凭据映射的固定主体标识；客户端自报的 kind/actor/org 一律不采信（DSH-006）。 */
  actorId: string;
  /** 固定主体种类（封闭集合）；模型面 agent 不在服务间凭据的合法种类内。 */
  kind: 'operator' | 'service' | 'validator';
  /** 结构化临床纠正投递须显式授权插件；旧通道可缺省。 */
  pluginIds?: readonly string[];
  orgId?: string;
  region?: string;
}
export interface ResolvedHttpConfig {
  port: number;
  host?: string;
  token?: string;
  serviceCredentials?: KnowledgeServiceCredentialConfig[];
}
export interface Config {
  /** Absolute, or relative to `DSH_HOME`. 显式传入按该路径派生 PG 命名空间（KnowledgeStore 门面命名契约）；
   *  缺省走权威存储工厂（PG：KNOWLEDGE_PG_URL / EC_CLINICAL_PG_URL），缺配置插件初始化显式失败。 */
  storePath?: string;
  /** H04-01：组织发布策略（生产部署必须显式给出，否则自动晋级/缩减保护不可达）。 */
  releasePolicy?: unknown;
  /** H04-01：强制策略模式。开启后无策略即拒绝发布。
   *
   *  REG-02：受控回环开发模式（未配置 http，或 http 不带 token）缺省为 false；**其余部署必须显式声明**，
   *  缺省即拒绝启动——此前缺省 false，导致三道闸门（策略/缩减/指针 CAS）在任何生产装配里都不生效。
   *  生产应设 true 并在 `releasePolicy` 给出已签策略；确需关闭的组织兼容路径必须显式写 false。 */
  enforceReleasePolicy?: boolean;
  /** 部署级模板租户：模板是插件资产（计划 §6），生成端不带租户时按此对齐注册记录。 */
  templateTenant?: { orgId?: string; region?: string };
  /** H02-01 / REG-07：审计链独立受控锚点的库外文件（只增、自带哈希链）。应位于知识服务数据库
   *  之外的受控位置（独立盘/只增存储，由运维提供）。相对路径按 DSH_HOME 解析。未配置 = 只有库内锚点。 */
  auditAnchorFile?: string;
  /** 复盘工具面开关（默认关闭）：工具面捕获（platform_knowledge_capture_safe）只在显式复盘 profile 放行。
   *  只在操作者复盘 profile 显式开启。生成面（web/worker）不开启时，模型在生成阶段无法读取候选/个案元数据，
   *  候选与个案的阅读收口到操作者复盘 principal，而不是靠提示词自律。 */
  reviewTools?: boolean;
  /** 可信投递 service 绑定开关（默认 false）：开启后允许控制面随单投递、本地校验通过（格式/有效期/
   *  快照摘要匹配）的 service 绑定文件作为快照投影使用；默认严格拒绝直配绑定文件充当 Run 登记。 */
  trustDeliveredServiceBinding?: boolean;
  /** KNW-08：强制套件批准目录（默认 false；开启后未入目录的套件不登记也不参与验证）。 */
  requireApprovedValidators?: boolean;
  /** 可信授权范围（按插件）。未列出的插件不可通过工具访问知识服务。 */
  scopes?: KnowledgeScopeDeclaration[];
  /** 语料入口默认前缀；每个 scope 可覆盖。未声明则语料检索整体拒绝。 */
  corpusDocPrefixes?: string[];
  /** L1 权威服务 HTTP 面（可选）：让控制面/工作台经认证访问同一服务实例（§3）。
   *  token 校验通道；主体来自上游认证方转发的 x-dsh-subject 头（合同见 ADR-0004）。
   *  serviceCredentials（DSH-006）：服务间路由（绑定/发布写/回执）的封闭凭据映射，
   *  配置后这些路由只接受映射主体，员工通道 token 不再可用（分权）。
   *  非回环监听必须带 token；无 token 仅显式受控回环开发模式（DSH-007，启动时强制）。 */
  http?: {
    port: number;
    token?: string;
    host?: string;
    serviceCredentials?: KnowledgeServiceCredentialConfig[];
  };
  /** D17 Worker 固定消费（跨 home/机器）：配置后本进程不建/不读本机活库，
   *  知识检索只走中心服务的 R-01 readPinned。未配置 knowledgePluginId = 应用声明不消费知识。 */
  consume?: KnowledgeConsumeConfig;
  /** KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1（D1/D2/D5）：混合检索特征开关与 embedding/rerank 通道配置。
   *  默认关闭（未配置 = disabled，flag off 时检索行为与现状一致）；外部端点必须 allowExternal:true +
   *  非空 privacyApprovalRef（隐私硬门禁，失败关闭，非法形状/未审批外部端点拒绝启动）。
   *  本单（第一批）只做配置解析与校验；search()/service.ts 检索融合接线在下一单。 */
  hybridSearch?: HybridSearchConfigInput['hybridSearch'];
  embedding?: EmbeddingEndpointConfigInput;
  rerank?: RerankEndpointConfigInput;
  /** Phase 1 评测门禁（QA-5）：召回评测基线文件路径（fixtures/knowledge/knowledge-recall-baseline-*.json）。
   *  配置后在装配期读入并注入 KnowledgeService；hybrid flag 开启而基线缺失/不达门禁 → 服务拒绝启用
   *  hybrid（词法 + DEGRADED，fail-closed）。文件不可读/不可解析在装配期显式失败（配置错误，不静默）。 */
  evalBaselineFile?: string;
  /** 语义命中相似度下限（0..1，可选）：固定快照补召回与活库向量通道共用；缺省 0.55。 */
  semanticMinScore?: number;
  /** (i) 执行端 Run 绑定随单投递：dispatch 把本 Run 的知识绑定（只含标识与摘要）写进 job
   *  目录，并经 per-run cordis patch 把该路径注入本 bundle（worker profile 中真实存在、
   *  承载快照解析器的实体）。配置后，Run 快照解析器本地未命中时同步读该文件还原绑定，
   *  与对话路径同源；缺省不启用（web 宿主本地即可解析，行为不变）。
   *  失败关闭：文件缺失/损坏/形状不符或 `runId` 与请求不符 → 绑定不可用（不静默造快照）。 */
  runBindingFile?: string;
  /** 同 runBindingFile 的目录形态（可选）：无 runBindingFile 时按 `worker-<runId>-…/knowledge-binding.json`
   *  查找本 Run 的绑定文件（取 mtime 最新），供未逐单注入路径的宿主回落解析；缺省不启用。 */
  runBindingDir?: string;
}
const resolveSecretRef = (value: string, field: string): string => {
  if (!value.startsWith('env:')) return value;
  const name = value.slice('env:'.length);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`KNOWLEDGE_CONFIG_INVALID:${field}`);
  const actual = process.env[name];
  if (actual === undefined || actual === '') throw new Error(`KNOWLEDGE_CONFIG_INVALID:${field}`);
  return actual;
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
/** DSH-007 启动前解析与校验（在 validateConfig/apply 内强制执行，配置错误拒绝启动）：
 *  - `env:VAR` secretRef 就地解析；env 缺失拒绝。解析值只存在于返回对象，不写回配置、不进日志。
 *  - 非回环监听必须带通道 token；无 token 仅显式受控回环开发模式（缺省绑 127.0.0.1）。
 *  - 服务凭据映射封闭校验：1..N、kind ∈ operator/service/validator、actorId/org/region 非空有界、
 *    解析后 token 不重复、员工通道与服务凭据不同值（通道隔离是"普通 token 不进服务路由"的前提）。
 *  返回解析后的 http 配置段；`config.http` 未配置时返回 undefined。 */
export function resolveHttpConfig(config: Config): ResolvedHttpConfig | undefined {
  const http = config.http;
  if (http === undefined) return undefined;
  if (!http || typeof http !== 'object' || Array.isArray(http)) throw new Error('KNOWLEDGE_CONFIG_INVALID:http');
  for (const key of Object.keys(http)) {
    if (key !== 'port' && key !== 'token' && key !== 'host' && key !== 'serviceCredentials') {
      throw new Error(`KNOWLEDGE_CONFIG_INVALID:http.${key}`);
    }
  }
  if (!Number.isSafeInteger(http.port) || http.port < 1 || http.port > 65535) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.port');
  }
  if (http.host !== undefined && (typeof http.host !== 'string' || !http.host)) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.host');
  }
  if (http.token !== undefined && (typeof http.token !== 'string' || !http.token)) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.token');
  }
  const token = http.token !== undefined ? resolveSecretRef(http.token, 'http.token') : undefined;
  const rawCredentials = http.serviceCredentials;
  if (rawCredentials !== undefined && (!Array.isArray(rawCredentials) || rawCredentials.length === 0)) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials');
  }
  const serviceCredentials = rawCredentials?.map((credential) => {
    if (!credential || typeof credential !== 'object' || Array.isArray(credential)) {
      throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials');
    }
    if (typeof credential.token !== 'string' || !credential.token) {
      throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials.token');
    }
    if (typeof credential.actorId !== 'string' || !credential.actorId || credential.actorId.length > 160) {
      throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials.actorId');
    }
    if (credential.kind !== 'operator' && credential.kind !== 'service' && credential.kind !== 'validator') {
      throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials.kind');
    }
    for (const key of ['orgId', 'region'] as const) {
      const value = credential[key];
      if (value !== undefined && (typeof value !== 'string' || !value || value.length > 160)) {
        throw new Error(`KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials.${key}`);
      }
    }
    if (credential.pluginIds !== undefined && (!Array.isArray(credential.pluginIds) ||
        !credential.pluginIds.length || new Set(credential.pluginIds).size !== credential.pluginIds.length ||
        credential.pluginIds.some((id: unknown) => typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(id))))
      throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials.pluginIds');
    return {
      ...(credential.pluginIds !== undefined ? { pluginIds: [...credential.pluginIds] } : {}),
      token: resolveSecretRef(credential.token, 'http.serviceCredentials.token'),
      actorId: credential.actorId,
      kind: credential.kind,
      ...(credential.orgId !== undefined ? { orgId: credential.orgId } : {}),
      ...(credential.region !== undefined ? { region: credential.region } : {}),
    };
  });
  const host = http.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host) && token === undefined) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.token');
  }
  const credentialTokens = (serviceCredentials ?? []).map((credential) => credential.token);
  if (token !== undefined && credentialTokens.includes(token)) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials');
  }
  if (new Set(credentialTokens).size !== credentialTokens.length) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials.duplicate');
  }
  return {
    port: http.port,
    ...(http.host !== undefined ? { host: http.host } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(serviceCredentials !== undefined ? { serviceCredentials } : {}),
  };
}

const validateConfig = (
  config: Config,
): {
  /** 显式声明的知识库文件路径（已按 DSH_HOME 解析）；缺省 = 未声明，走权威存储工厂（PG）。 */
  storePath?: string;
  scopes: KnowledgeScopeDeclaration[];
  /** Phase 1 混合检索（默认关闭）：hybridSearch/embedding/rerank 原样透传 + 评测门禁基线文件。 */
  hybridSearch?: HybridSearchConfigInput['hybridSearch'];
  embedding?: EmbeddingEndpointConfigInput;
  rerank?: RerankEndpointConfigInput;
  evalBaselineFile?: string;
  semanticMinScore?: number;
  http?: ResolvedHttpConfig;
  consume?: KnowledgeConsumeConfig;
  runBindingFile?: string;
  runBindingDir?: string;
  /** H04-01：组织发布策略。生产部署必须显式给出，否则自动晋级/缩减保护不可达（QA P0-5）。 */
  releasePolicy?: unknown;
  /** H04-01：强制策略模式（REG-02：非开发部署必须显式声明；开发模式缺省 false）。 */
  enforceReleasePolicy?: boolean;
  /** 部署级模板租户：模板是插件资产，生成端不带租户时按此对齐注册记录。 */
  templateTenant?: { orgId?: string; region?: string };
  /** H02-01 / REG-07：审计链库外锚点文件（绝对路径）。 */
  auditAnchorFile?: string;
  /** 复盘工具面开关（默认 false）。 */
  reviewTools?: boolean;
  /** 可信投递 service 绑定开关（默认 false）。 */
  trustDeliveredServiceBinding: boolean;
  /** KNW-08：强制套件批准目录（默认 false；开启后未入目录的套件不登记也不参与验证）。 */
  requireApprovedValidators?: boolean;
} => {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('KNOWLEDGE_CONFIG_INVALID');
  for (const key of Object.keys(config))
    if (key !== 'storePath' && key !== 'scopes' && key !== 'corpusDocPrefixes' && key !== 'http' && key !== 'consume'
      && key !== 'runBindingFile' && key !== 'runBindingDir' && key !== 'releasePolicy' && key !== 'enforceReleasePolicy' && key !== 'templateTenant'
      && key !== 'auditAnchorFile' && key !== 'reviewTools'
      && key !== 'requireApprovedValidators' && key !== 'trustDeliveredServiceBinding'
      && key !== 'hybridSearch' && key !== 'embedding' && key !== 'rerank' && key !== 'evalBaselineFile' && key !== 'semanticMinScore')
      throw new Error(`KNOWLEDGE_CONFIG_INVALID:${key}`);
  if (config.semanticMinScore !== undefined
    && (typeof config.semanticMinScore !== 'number' || !Number.isFinite(config.semanticMinScore)
      || config.semanticMinScore < 0 || config.semanticMinScore > 1))
    throw new Error('KNOWLEDGE_CONFIG_INVALID:semanticMinScore');
  // Phase 1（KNOWLEDGE-UPGRADE-PLAN-20261221）：混合检索配置解析（默认关闭）。形状错误/隐私门禁
  // 拒绝（外部端点缺 allowExternal+privacyApprovalRef）显式抛 KNOWLEDGE_CONFIG_INVALID:*，失败关闭。
  if (config.hybridSearch !== undefined || config.embedding !== undefined || config.rerank !== undefined) {
    resolveHybridSearchConfig({ hybridSearch: config.hybridSearch, embedding: config.embedding, rerank: config.rerank });
  }
  if (config.reviewTools !== undefined && typeof config.reviewTools !== 'boolean')
    throw new Error('KNOWLEDGE_CONFIG_INVALID:reviewTools');
  if (config.trustDeliveredServiceBinding !== undefined && typeof config.trustDeliveredServiceBinding !== 'boolean')
    throw new Error('KNOWLEDGE_CONFIG_INVALID:trustDeliveredServiceBinding');
  if (config.requireApprovedValidators !== undefined && typeof config.requireApprovedValidators !== 'boolean')
    throw new Error('KNOWLEDGE_CONFIG_INVALID:requireApprovedValidators');
  if (config.storePath !== undefined && (typeof config.storePath !== 'string' || !config.storePath.trim())) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:storePath');
  }
  const http = resolveHttpConfig(config);
  const scopes = config.scopes ?? [];
  if (!Array.isArray(scopes)) throw new Error('KNOWLEDGE_CONFIG_INVALID:scopes');
  if (config.consume !== undefined) validateConsumeConfig(config.consume);
  const prefixDefaults = config.corpusDocPrefixes;
  if (prefixDefaults !== undefined && (!Array.isArray(prefixDefaults) || prefixDefaults.some((p) => typeof p !== 'string')))
    throw new Error('KNOWLEDGE_CONFIG_INVALID:corpusDocPrefixes');
  const byPlugin = new Map<string, KnowledgeScopeDeclaration>();
  for (const scope of scopes) {
    validateScopeDeclaration(scope);
    if (byPlugin.has(scope.pluginId)) throw new Error('KNOWLEDGE_CONFIG_INVALID:duplicate-scope');
    byPlugin.set(scope.pluginId, {
      ...scope,
      ...(scope.corpusDocPrefixes === undefined && prefixDefaults?.length ? { corpusDocPrefixes: prefixDefaults } : {}),
    });
  }
  const home = resolve(process.env.DSH_HOME ?? '.runtime/dsh-home');
  if (config.runBindingFile !== undefined && (typeof config.runBindingFile !== 'string' || !config.runBindingFile.trim()))
    throw new Error('KNOWLEDGE_CONFIG_INVALID:runBindingFile');
  if (config.runBindingDir !== undefined && (typeof config.runBindingDir !== 'string' || !config.runBindingDir.trim()))
    throw new Error('KNOWLEDGE_CONFIG_INVALID:runBindingDir');
  // H04-01 生产装配：策略形状在此校验（部署写错就启动失败，而不是静默不生效）。
  if (config.enforceReleasePolicy !== undefined && typeof config.enforceReleasePolicy !== 'boolean')
    throw new Error('KNOWLEDGE_CONFIG_INVALID:enforceReleasePolicy');
  // REG-02：受控回环开发模式 = 未配置 http，或 http 不带 token（非回环无 token 已被上面拒绝）。
  // 开发模式缺省不强制；其余部署必须显式声明——不再有「忘了配 = 策略门静默关闭」这条路。
  const developmentMode = http === undefined || http.token === undefined;
  let enforceReleasePolicy = config.enforceReleasePolicy;
  if (enforceReleasePolicy === undefined) {
    if (!developmentMode) {
      throw new Error('KNOWLEDGE_CONFIG_INVALID:enforceReleasePolicy（带 token 的服务部署必须显式声明 true/false；'
        + '生产应为 true 并在 releasePolicy 给出已签策略）');
    }
    enforceReleasePolicy = false;
  }
  if (config.auditAnchorFile !== undefined
    && (typeof config.auditAnchorFile !== 'string' || !config.auditAnchorFile.trim() || config.auditAnchorFile.length > 1024)) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:auditAnchorFile');
  }
  // Phase 1 评测门禁：基线文件路径形状在此校验（fail-closed；文件内容在装配期读取并注入服务）。
  if (config.evalBaselineFile !== undefined
    && (typeof config.evalBaselineFile !== 'string' || !config.evalBaselineFile.trim() || config.evalBaselineFile.length > 1024)) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:evalBaselineFile');
  }
  if (config.templateTenant !== undefined) {
    const tenant = config.templateTenant;
    if (!tenant || typeof tenant !== 'object' || Array.isArray(tenant)) throw new Error('KNOWLEDGE_CONFIG_INVALID:templateTenant');
    for (const key of Object.keys(tenant)) {
      if (key !== 'orgId' && key !== 'region') throw new Error(`KNOWLEDGE_CONFIG_INVALID:templateTenant.${key}`);
    }
    for (const key of ['orgId', 'region'] as const) {
      const value = (tenant as Record<string, unknown>)[key];
      if (value !== undefined && (typeof value !== 'string' || value.length > 160)) {
        throw new Error(`KNOWLEDGE_CONFIG_INVALID:templateTenant.${key}`);
      }
    }
  }
  let releasePolicy;
  if (config.releasePolicy !== undefined) {
    // H04-01 生产装配：策略形状在此校验（部署写错就启动失败，而不是静默不生效）。
    // 判定与 authority-cli 受管供给共用 validateReleasePolicyShape（单一来源）。
    releasePolicy = validateReleasePolicyShape(config.releasePolicy, (field) => {
      throw new Error(field === 'shape' ? 'KNOWLEDGE_CONFIG_INVALID:releasePolicy' : `KNOWLEDGE_CONFIG_INVALID:releasePolicy.${field}`);
    });
  }
  return {
    // WP-A：显式 storePath 才解析为命名空间派生路径；缺省由权威存储工厂按 PG 连接串装配。
    ...(config.storePath !== undefined ? { storePath: resolve(home, config.storePath) } : {}),
    scopes: [...byPlugin.values()],
    ...(http !== undefined ? { http } : {}),
    ...(config.consume !== undefined ? { consume: config.consume } : {}),
    // dispatch 写进 job 目录的是绝对路径；相对路径按 DSH_HOME 解析，避免按控制面进程 cwd 误读。
    ...(config.runBindingFile !== undefined ? { runBindingFile: resolve(home, config.runBindingFile) } : {}),
    ...(config.runBindingDir !== undefined ? { runBindingDir: resolve(home, config.runBindingDir) } : {}),
    // H04-01 生产装配：策略与强制位必须能被部署注入（QA P0-5：此前白名单拒绝，导致策略门不可达）。
    ...(releasePolicy !== undefined ? { releasePolicy } : {}),
    // REG-02：解析后的强制位总是有值（开发模式 false / 其余部署显式声明）。
    enforceReleasePolicy,
    ...(config.templateTenant !== undefined ? { templateTenant: config.templateTenant } : {}),
    // REG-07：锚点文件与知识库分离；相对路径按 DSH_HOME 解析，不按进程 cwd 误读。
    ...(config.auditAnchorFile !== undefined ? { auditAnchorFile: resolve(home, config.auditAnchorFile) } : {}),
    reviewTools: config.reviewTools === true,
    trustDeliveredServiceBinding: config.trustDeliveredServiceBinding === true,
    requireApprovedValidators: config.requireApprovedValidators === true,
    // Phase 1 混合检索（默认关闭）：三键原样透传（形状已由 resolveHybridSearchConfig 校验）；
    // evalBaselineFile 在装配期读文件注入（文件不可读 = 配置错误，显式失败，不静默）。
    ...(config.hybridSearch !== undefined ? { hybridSearch: config.hybridSearch } : {}),
    ...(config.embedding !== undefined ? { embedding: config.embedding } : {}),
    ...(config.rerank !== undefined ? { rerank: config.rerank } : {}),
    ...(config.evalBaselineFile !== undefined ? { evalBaselineFile: resolve(home, config.evalBaselineFile) } : {}),
    ...(config.semanticMinScore !== undefined ? { semanticMinScore: config.semanticMinScore } : {}),
  };
};

/** D17 固定消费模式的工具面：只注册按 Run 读取固定修订的工具；
 *  活库检索与客户端快照显式拒绝（不注册半可用的本地工具，也不静默缺失）。 */
function registerConsumeTools(ctx: Context, config: KnowledgeConsumeConfig, path: string | undefined,
  scopes: readonly KnowledgeScopeDeclaration[]): void {
  const consumer = new PinnedKnowledgeConsumer(config);
  const job = path && config.knowledgePluginId
    ? openClinicalConsumer(config, path, scopes, ctx.get('clinicalPinnedCitationAuthority')) : undefined;
  if (job) ctx.provide('clinicalKnowledge', job.reader);
  if (!job && consumer.applicable && process.env.NODE_ENV === 'production')
    throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
  const string = { type: 'string' as const };
  const scope = { pluginId: string, projectId: string, scenario: string, edc: string, locale: string };
  const output = {
    schema: { type: 'string' as const },
    render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
  };
  const run = async (action: () => unknown | Promise<unknown>) => {
    try {
      return JSON.stringify(await action());
    } catch (error) {
      return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_search_run',
      description:
        '在指定 Run 服务端绑定的知识固定集合内检索（runId）：走中心知识服务 readPinned，按可信 Run 引用解析固定修订。'
        + 'projectId 必须与 Run 绑定项目一致（该 Run 的记录所属项目）。'
        + '本执行端不读本机知识库、不回落活库 FTS 或客户端快照；绑定缺失/过期/跨 scope/服务不可达返回结构化错误（fallback=NONE）。'
        + '返回 evidence：固定集合、实际返回、被排除（撤回/撤权/不可用/已发布撤回）逐条可对账。',
      parameters: {
        ...scope,
        runId: { ...string, required: true },
        query: string,
        topic: string,
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      output,
      execute: async (args) => run(() => job ? job.searchRun({
        pluginId: args.pluginId ?? config.knowledgePluginId!, projectId: args.projectId,
        scenario: args.scenario, edc: args.edc, locale: args.locale,
      }, args.runId, { query: args.query, topics: args.topic ? [args.topic] : undefined, offset: args.offset, limit: args.limit })
        : consumer.searchRun({
        runId: args.runId,
        ...(typeof args.pluginId === 'string' ? { pluginId: args.pluginId } : {}),
        ...(typeof args.projectId === 'string' ? { projectId: args.projectId } : {}),
        ...(typeof args.scenario === 'string' ? { scenario: args.scenario } : {}),
        ...(typeof args.edc === 'string' ? { edc: args.edc } : {}),
        ...(typeof args.locale === 'string' ? { locale: args.locale } : {}),
        ...(typeof args.query === 'string' ? { query: args.query } : {}),
        ...(typeof args.topic === 'string' ? { topic: args.topic } : {}),
        ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      })),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_search',
      description:
        '固定消费模式下不可用：本执行端没有活库，也不允许回落活库 FTS。请改用 platform_knowledge_search_run（按 Run 读取固定修订）。',
      parameters: { ...scope, query: string, topic: string, includeCandidates: { type: 'boolean' } },
      output,
      execute: async () => run(() => consumer.liveSearchRefused()),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_search_pinned',
      description:
        '固定消费模式下不可用：不信任客户端自带快照。请改用 platform_knowledge_search_run（服务端按 Run 解析固定集合）。',
      parameters: { ...scope, snapshotJson: { ...string, required: true }, query: string, topic: string },
      output,
      execute: async () => run(() => consumer.localSnapshotRefused()),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_status',
      description: `当前知识消费模式（${CONSUME_MODE}）与应用是否声明消费知识；不代表业务已验证。`,
      parameters: scope,
      output,
      execute: async () => run(() => consumer.status()),
    }),
  );
  if (job) ctx.tools.register(defineTool({
    name: 'platform_knowledge_cite',
    description: '仅提交当前作业实际检索返回的修订，refsJson 每项必须包含 knowledgeId、revision 和 contentDigest。岗位由中心按 Run 解析，缺少可信裁决通道时拒绝。',
    parameters: { runId: { ...string, required: true }, refsJson: { ...string, required: true } },
    output,
    execute: async args => run(() => {
      if (Object.keys(args).some(k => k !== 'runId' && k !== 'refsJson')) throw new Error('KNOWLEDGE_CITATION_INVALID');
      return job.cite(args.runId, args.refsJson);
    }),
  }));
}

/** 按目录回落查找本 Run 的绑定文件：`worker-<runId>-…/knowledge-binding.json` 取 mtime 最新一个。
 *  任何目录/文件读取错误返回 undefined（失败关闭，不抛）。 */
function findRunBindingFileInDir(runBindingDir: string, runId: string): string | undefined {
  if (!runId) return undefined;
  const prefix = `worker-${runId}-`;
  try {
    let best: { path: string; mtimeMs: number } | undefined;
    for (const entry of readdirSync(runBindingDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
      const candidate = join(runBindingDir, entry.name, 'knowledge-binding.json');
      try {
        const stat = statSync(candidate);
        if (!stat.isFile()) continue;
        if (!best || stat.mtimeMs > best.mtimeMs) best = { path: candidate, mtimeMs: stat.mtimeMs };
      } catch { /* 单个 job 目录缺绑定文件或不可读，继续其它候选 */ }
    }
    return best?.path;
  } catch {
    return undefined;
  }
}

/** KT-2：逐条标注是否为场景判定卡。无卡元数据的条目一律 isCard:false——检索层不按场景族语义
 *  消费未标注条目（不设静默豁免）。 */
function withCards<T extends { items: ReadonlyArray<{ knowledgeId: string; revision: number; cardMeta?: unknown }> }>(
  page: T,
): T & { cards: Array<{ knowledgeId: string; revision: number; isCard: boolean; scenarioFamily: string | null }> } {
  return {
    ...page,
    cards: page.items.map((item) => {
      const meta = item.cardMeta as { scenarioFamily?: string } | null | undefined;
      return {
        knowledgeId: item.knowledgeId,
        revision: item.revision,
        isCard: Boolean(meta),
        scenarioFamily: meta?.scenarioFamily ?? null,
      };
    }),
  };
}

/** EL-08：search_run 真实纯页包装（withCards + withOutcome）——不依赖授权上下文、不调用服务，
 *  供 search_run 执行与纯页测试共用同一真实包装；原页字段原样保留。 */
export function searchRunPage<
  T extends { items: ReadonlyArray<{ knowledgeId: string; revision: number; cardMeta?: unknown }> },
>(page: T): T & { cards: Array<{ knowledgeId: string; revision: number; isCard: boolean; scenarioFamily: string | null }> } & {
  outcomeCode: string | null;
  countedAsNoHit: boolean;
  hitCount: number | null;
} {
  return withOutcome(withCards(page));
}

/** EL-08F6：文件绑定岗位决策的生产共用工厂（live/混合、search_pinned、searchBound 三入口共用）。
 *  依赖可注入（读 runId、严格解析绑定、权威授岗源、绑定租户）供测试直接驱动同一真实逻辑，不启动 apply；
 *  生产装配仍注入真实 readRunBindingRunId / resolveRunBindingFile / authoritativeGrantedRole / bindingTemplateTenant。
 *  规则：缺 runId 或解析失败一律拒 KNOWLEDGE_RUN_BINDING_UNAVAILABLE；role 只取严格解析对象，绝不回读 raw；
 *  无岗不派生 roleId；有授予时绑定岗位不属于授予拒 TRUSTED_ROLE_MISMATCH，无授予源沿用 resolveTrustedRole 原判。 */
export interface FileBindingDecisionDeps {
  readRunId: (bindingPath: string) => string | undefined;
  resolveBinding: (
    bindingPath: string,
    runId: string,
    requireService: boolean,
  ) => (RunBindingResolution & { role?: unknown }) | undefined;
  grantedRole: (runId: string) => string | undefined;
  bindingTenant: (bindingPath: string | undefined) => { orgId: string; region: string } | undefined;
}
export function createFileBindingDecision(deps: FileBindingDecisionDeps, requireService: boolean) {
  return (bindingPath: string): { runId: string; resolved: RunBindingResolution; roleId: SearchOptions['roleId'] } => {
    // EL-08F7：空串/纯空格 runId 视同缺失，直接拒绝且不调用解析器。
    const rawRunId = deps.readRunId(bindingPath);
    const runId = typeof rawRunId === 'string' && rawRunId.trim() !== '' ? rawRunId : undefined;
    const resolved = runId === undefined ? undefined : deps.resolveBinding(bindingPath, runId, requireService);
    if (runId === undefined || resolved === undefined) throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
    const role = normalizeBindingRole(resolved.role);
    if (role === undefined) return { runId, resolved, roleId: undefined };
    const granted = deps.grantedRole(runId);
    const tenant = deps.bindingTenant(bindingPath);
    const { context } = resolveTrustedRole({
      ...(granted !== undefined ? { principal: { actorId: `run:${runId}`, roleIds: [granted] } } : {}),
      binding: {
        orgId: tenant?.orgId ?? resolved.context.orgId,
        region: tenant?.region ?? resolved.context.region,
        projectId: resolved.context.projectId,
        roleId: role.roleId,
        ...(role.roleVersion !== undefined ? { roleVersion: role.roleVersion } : {}),
      },
    });
    if (granted !== undefined && context.authorized !== true) {
      throw new TrustedRoleError({
        decision: 'REJECTED',
        code: TRUSTED_ROLE_MISMATCH,
        roleId: role.roleId,
        orgId: context.orgId,
        projectId: context.projectId,
        ignoredSelfReportedFields: [],
        conflicts: [{ field: 'roleId', trusted: granted, reported: role.roleId }],
        missingTrustedFields: [],
      });
    }
    return { runId, resolved, roleId: context.roleId };
  };
}

export function apply(ctx: Context, config: Config = {}): void {
  const production = process.env.NODE_ENV === 'production';
  const validated = validateConfig(config);
  // D17：worker 固定消费模式不创建 KnowledgeService——没有 storePath，也就没有可回落的活库。
  // 同一 profile 里若已有本地活库服务，固定消费会静默退回活库语义，因此这里显式冲突失败，不默默降级。
  if (validated.consume) {
    if (ctx.get('clinicalKnowledge')) throw new Error('KNOWLEDGE_CONSUME_CONFLICT_LOCAL_SERVICE');
    if (ctx.get('clinicalWorkerKnowledge')) throw new Error('KNOWLEDGE_CONSUME_CONFLICT_LOCAL_SERVICE');
    registerConsumeTools(ctx, validated.consume, validated.runBindingFile, validated.scopes);
    return;
  }
  // A profile may still carry a legacy business-plugin copy of this adapter. Never create a second
  // writable service: the first installed provider owns the store for the whole profile.
  if (ctx.get('clinicalKnowledge')) return;
  const credentialEntries = [
    ...(validated.http?.serviceCredentials ?? []).map(({ token, ...principal }) => ({ token, principal })),
  ];
  const credentialChannel = credentialEntries.length > 0 ? credentialAuthenticator(credentialEntries) : undefined;
  const security = validated.http && installedHttpSecurity({
    token: validated.http.token, releasePolicy: validated.releasePolicy, enforceReleasePolicy: validated.enforceReleasePolicy,
  }, ctx.get('clinicalKnowledgeHttpSecurity'), credentialChannel);
  const installedChecker = ctx.get('clinicalKnowledgeSafetyChecker');
  const installedTopicVocabulary = ctx.get('clinicalKnowledgeTopicVocabulary');
  const installedNextRoundAuthority = ctx.get('clinicalKnowledgeNextRoundAuthority');
  const manifest = parseKnowledgeManifest(JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8')));
  // WP-A：显式 storePath → 按路径派生 PG 命名空间（KnowledgeStore 门面）；缺省 → 权威存储工厂（PG 连接串）。
  // 工厂失败（如 AUTHORITY_STORE_PG_REQUIRED）让插件初始化显式失败，禁止吞错降级。
  const service = new KnowledgeService(createKnowledgeAuthorityStore(
    validated.storePath !== undefined ? { storePath: validated.storePath } : {},
    installedNextRoundAuthority,
  ), {
    safetyChecker: typeof installedChecker === 'function' ? installedChecker : undefined,
    ...(installedTopicVocabulary && typeof installedTopicVocabulary.has === 'function'
      ? { topicVocabulary: installedTopicVocabulary }
      : {}),
    // H04-01：策略与强制位随部署配置进入服务（REG-02：强制位在装配层已解析为确定值）。
    ...(validated.releasePolicy !== undefined ? { releasePolicy: validated.releasePolicy as never } : {}),
    enforceReleasePolicy: validated.enforceReleasePolicy === true,
    // REG-07：装配了库外锚点文件才有独立见证；未装配时链校验如实报告 external.configured=false。
    ...(validated.auditAnchorFile !== undefined
      ? { auditAnchorSink: new FileAuditAnchorSink(validated.auditAnchorFile) }
      : {}),
    // KNW-08：部署显式开启后，未经具名独立批准入目录的套件不登记、不参与验证。
    requireApprovedValidators: validated.requireApprovedValidators === true,
    // Phase 1 混合检索（默认关闭）：配置段 + 评测基线注入服务；flag 开启而门禁不通过 → 服务词法降级 + DEGRADED。
    ...(validated.hybridSearch !== undefined || validated.embedding !== undefined || validated.rerank !== undefined
      ? {
          hybridSearch: {
            config: { hybridSearch: validated.hybridSearch, embedding: validated.embedding, rerank: validated.rerank },
            ...(validated.evalBaselineFile !== undefined
              ? { evalBaseline: JSON.parse(readFileSync(validated.evalBaselineFile, 'utf8')) as unknown }
              : {}),
            ...(validated.semanticMinScore !== undefined ? { semanticMinScore: validated.semanticMinScore } : {}),
          },
        }
      : {}),
  });
  // REG-07：锚点文件不可读 / 损坏 / 不属于本库 = 审计链失去独立见证。装配期拒绝启动（失败关闭优于带病运行）：
  // 先关掉已打开的库再抛，不留游离句柄。运维须先修复锚点位置或恢复正确的库。
  const witness = service.auditWitnessState();
  if (witness.problem) {
    service.close();
    throw new Error(witness.problem);
  }
  // 模板是插件资产：部署声明租户后，dm-dvp 等生成端只传 pluginId 也能解析到已注册母本。
  if (validated.templateTenant !== undefined) service.setTemplateTenant(validated.templateTenant);
  const unregister = service.registerAgentManifest(manifest);
  const bindingPath = validated.runBindingFile;
  const bindingDir = validated.runBindingDir;
  // A01-01 r8 裁决：宿主按实际 bindingPath 显式声明插件检索上下文。有绑定走与
  // clinicalWorkerKnowledge 相同的权威绑定 reader（此处共享同一实例），账读取异常拒绝；
  // 无绑定由装配闭包明示 NOT_APPLICABLE——插件门禁不得以 reader 读不到推断非 Run。
  const workerReader = bindingPath
    ? createWorkerKnowledgeReader(bindingPath, service, validated.scopes, {
      trustDeliveredServiceBinding: validated.trustDeliveredServiceBinding,
    })
    : undefined;
  const retrievalContextOf = (): KnowledgeRetrievalContext => workerReader
    ? { status: 'BOUND', runId: workerReader.runId,
      retrievalCalls: (runId: string) => workerReader.retrievalCalls(runId) }
    : { status: 'NOT_APPLICABLE' };
  // 插件面对的知识对象：模板查询统一为绑定本次 Run 租户的单参形状（生产裁剪面 / 非生产代理）。
  ctx.provide('clinicalKnowledge', production
    ? productionPluginKnowledge(service, bindingPath, retrievalContextOf)
    : pluginKnowledgeFacade(service, bindingPath, retrievalContextOf));
  // 统一知识库 Worker 步骤钩子（设计 6.8）：有 runBindingFile 时挂载，为场景决策点建立平台记录与检索事实。
  const detachUnifiedHooks = attachUnifiedKnowledgeHooks(ctx, service, bindingPath);
  ctx.effect(() => () => {
    detachUnifiedHooks();
    unregister();
    service.close();
  });
  // 生产端的文件是投递凭据，不充当 Run 登记。独立 Worker 由受信宿主注入权威解析器，
  // 同进程部署在实际读取时取得控制面解析器。缺口、身份变更或撤销均停止读取。
  // 未配置 runBindingFile 的同进程 profile 也安装解析闭包，按调用时的 ctx 解析器（同进程控制面提供）
  // 或绑定文件解析；两者皆无时返回 undefined，保持失败关闭。
  // G6/CR06：同一闭包即本实例权威 Run 登记，同时注入学习面受信岗位工厂（同实例双 run 逐请求取岗）。
  const runBindingRegistry = (runId: string, request?: LearningRoleRequest): RunBindingResolution | undefined => {
    // G10（CR03）：带实际认证主体/项目的学习与激活查询只走同实例权威 Run 登记（控制面按
    // 实际 principal 授权后映射 authorizedFor），绝不回落到本地绑定文件自授；缺解析失败关闭。
    if (request !== undefined) {
      const authResolver = ctx.get('clinicalKnowledgeRunResolver') as
        ((id: string, req?: LearningRoleRequest) => RunBindingResolution | undefined) | undefined;
      if (typeof authResolver !== 'function') return undefined;
      try {
        return authResolver(runId, request);
      } catch {
        return undefined;
      }
    }
    let direct = false;
    let projectedPath = bindingPath;
    let projected = bindingPath ? resolveRunBindingFile(bindingPath, runId, undefined, production) : undefined;
    if (projected) direct = true;
    else {
      // worker 内 bindingPath 可能只指向自身 run（调用方 runId 是 lead run）；未命中时回落到
      // 绑定文件所在 job 目录或其父目录（platform-jobs）按 runId 查找。
      const candidates = bindingDir !== undefined
        ? [bindingDir]
        : bindingPath !== undefined ? [dirname(bindingPath), dirname(dirname(bindingPath))] : [];
      for (const lookupDir of candidates) {
        const found = findRunBindingFileInDir(lookupDir, runId);
        if (!found) continue;
        projected = resolveRunBindingFile(found, runId, undefined, production);
        if (projected) { projectedPath = found; break; }
      }
    }
    if (bindingPath && !projected) return undefined;
    const resolver = ctx.get('clinicalKnowledgeRunResolver');
    let active: ReturnType<NonNullable<typeof resolver>> | undefined;
    if (resolver) {
      try { active = resolver(runId); } catch { active = undefined; }
    }
    if (active !== undefined && active !== null) {
      if (!('bindId' in active) || !active.bindDigest || active.bindingEpoch === undefined || !active.snapshotDigest)
        return undefined;
      if (projected && (!('bindId' in projected) || projected.bindId !== active.bindId ||
          projected.bindDigest !== active.bindDigest || projected.bindingEpoch !== active.bindingEpoch ||
          projected.snapshotDigest !== active.snapshotDigest)) return undefined;
      return withBindingTenantProjection(active, projectedPath);
    }
    // 生产端/直配的绑定文件是投递凭据，不充当 Run 登记；仅目录回落查找命中才按文件投影返回。
    // trustDeliveredServiceBinding 显式开启（worker profile）时：本地校验通过的投递 service 绑定可用。
    if (direct && (production || !projected || 'bindId' in projected
        || (projected as { bindingMode?: unknown }).bindingMode === 'service')) {
      if (!(validated.trustDeliveredServiceBinding && isLocallyValidServiceBinding(projected))) return undefined;
      // 非生产 worker 本地无中心绑定登记：按快照投影交给服务读取；生产端保留身份交权威登记核对。
      if (!production && projected) projected = snapshotOnlyProjection(projected);
    }
    return withBindingTenantProjection(projected, projectedPath);
  };
  service.setRunBindingResolver(runBindingRegistry, () => production || bindingPath !== undefined || bindingDir !== undefined
    || ctx.get('clinicalKnowledgeRunResolver') !== undefined);
  // A01-01 r8：clinicalWorkerKnowledge 通道保留给既有读取面（学习案例运行时/受管检索），
  // 与 retrievalContext 共享同一绑定 reader 实例；插件门禁只走显式 retrievalContext。
  if (bindingPath && workerReader) ctx.provide('clinicalWorkerKnowledge', workerReader);
  // 启动前已校验受信宿主。仅开发态允许使用默认转发头。
  if (validated.http && security) {
    const server = createKnowledgeServiceServer({
      service,
      // EL-08/CR02+CR06（G6）：学习面受信岗位工厂——与 service 同一实例权威 Run 登记，
      // 按「已认证主体 + 请求 runId」逐请求解析；生产缺登记注入失败关闭（null），绝不按
      // 任意文件路径读请求侧绑定充当授权，绝不取请求体自报。
      resolveTrustedLearningRole: learningRoleResolverOfRegistry(runBindingRegistry, { production }),
      ...security,
    });
    server.listen(validated.http.port, validated.http.host ?? '127.0.0.1');
    ctx.effect(() => () => server.close());
  }
  const boundaries = new Map<string, KnowledgeScopeBoundary>(
    validated.scopes.map((scope) => [scope.pluginId, new KnowledgeScopeBoundary(service, scope)]),
  );
  const boundaryFor = (pluginId: unknown): KnowledgeScopeBoundary => {
    if (typeof pluginId !== 'string' || !boundaries.has(pluginId)) throw new Error('KNOWLEDGE_SCOPE_UNAVAILABLE');
    return boundaries.get(pluginId)!;
  };
  /** R6 生成面边界：复盘枚举与候选读取只在 reviewTools 显式开启的复盘 profile 暴露。
   *  默认关闭（与 NODE_ENV 无关，per-run 配置显式选择）；候选元数据不得经 search/get 侧门绕过。 */
  const reviewSurface = config.reviewTools === true;
  const requireReviewSurface = (): void => {
    if (!reviewSurface) throw new Error('KNOWLEDGE_REVIEW_SCOPE_REQUIRED');
  };
  /** EL-08：检索岗位只来自随单绑定文件（部署/中心可信来源）；模型参数自报岗位字段一律
   *  KNOWLEDGE_SCOPE_ESCALATION 拒绝（记录即拒绝，不采信、不忽略后放行）。 */
  const rejectSelfReportedRole = (args: Record<string, unknown>): void => {
    if (args === null || typeof args !== 'object') return;
    for (const key of ['roleId', 'roleVersion', 'roles', 'authorized'] as const) {
      if (args[key] !== undefined) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    }
  };
  /** G5/CR01：主体已授岗位只来自服务端权威 Run 登记（clinicalKnowledgeRunResolver，中心真实
   *  授权来源）——绝不据欲核对的绑定岗位自授（roleIds:[role.roleId] 即自授权，已废除）。
   *  登记未给出岗位或本地无登记时不得伪造授权（返回 undefined，authorized 由 trusted-role
   *  如实判 false），绑定岗位仍作本 Run 的随单指派岗位用于收窄。 */
  const authoritativeGrantedRole = (runId: string): string | undefined => {
    const resolver = ctx.get('clinicalKnowledgeRunResolver');
    if (typeof resolver !== 'function') return undefined;
    try {
      const active = resolver(runId) as { role?: unknown } | null | undefined;
      return normalizeBindingRole(active?.role)?.roleId;
    } catch {
      return undefined;
    }
  };
  /** EL-08F6：三入口（live/混合、search_pinned、searchBound）共用模块级决策工厂，生产注入真实依赖。 */
  const decideFileBinding = createFileBindingDecision({
    readRunId: readRunBindingRunId,
    resolveBinding: (bindingPath, runId, requireService) =>
      resolveRunBindingFile(bindingPath, runId, undefined, requireService) as
        (RunBindingResolution & { role?: unknown }) | undefined,
    grantedRole: authoritativeGrantedRole,
    bindingTenant: bindingTemplateTenant,
  }, production);
  const fileBindingRole = (bindingPath: string | undefined): SearchOptions['roleId'] =>
    bindingPath === undefined ? undefined : decideFileBinding(bindingPath).roleId;
  // EL-08：withOutcome 纯页包装由 ./retrieval/outcome-codes.js 导出（原内联闭包移至共享分类模块），
  // search/search_pinned/search_run 共用同一口径；零命中单独计数，服务错误仍走 ok:false。
  const reachable = (): KnowledgeScopeBoundary | undefined => boundaries.values().next().value;
  const string = { type: 'string' as const };
  // 参数只保留收窄面：插件身份是范围选择器；org/region 不再暴露给模型。
  const scope = {
    pluginId: { ...string, required: true as const },
    projectId: string,
    scenario: string,
    edc: string,
    locale: string,
  };
  const output = {
    schema: { type: 'string' as const },
    render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
  };
  const request = (args: Record<string, unknown>) =>
    ({
      pluginId: args.pluginId,
      ...(typeof args.projectId === 'string' ? { projectId: args.projectId } : {}),
      ...(typeof args.scenario === 'string' ? { scenario: args.scenario } : {}),
      ...(typeof args.edc === 'string' ? { edc: args.edc } : {}),
      ...(typeof args.locale === 'string' ? { locale: args.locale } : {}),
    }) as { pluginId: string; projectId?: string; scenario?: string; edc?: string; locale?: string };
  const run = async (action: () => unknown | Promise<unknown>) => {
    try {
      return JSON.stringify(await action());
    } catch (error) {
      return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
  // KT-2：withCards 已提至模块级（与 searchRunPage 共用同一真实纯页包装）。
  /** 绑定 Run 检索：runId 取绑定文件顶层字段，经服务的 Run 绑定解析器读固定快照并写采用账；
   *  绑定缺失/无效按现有绑定类工具口径抛 KNOWLEDGE_RUN_BINDING_UNAVAILABLE，绝不回落活库。
   *  EL-08：岗位只取随单绑定严格解析 role（decideFileBinding），参数自报岗位字段一律拒绝；
   *  服务端 readResolvedPinned 同样按 resolved.role 收窄，这里不另发岗位。 */
  const searchBound = (args: Record<string, unknown>, bindingPath: string, queryEmbedding?: number[]) => {
    rejectSelfReportedRole(args);
    // EL-08F5：严格解析同时给出 runId/resolved/roleId；无效绑定拒、无岗不派生、禁 raw 角色回退。
    const { runId, resolved, roleId } = decideFileBinding(bindingPath);
    const boundRequest = request(args);
    if (boundRequest.projectId === undefined && resolved.context.projectId !== undefined)
      boundRequest.projectId = resolved.context.projectId;
    const page = boundaryFor(args.pluginId).searchPinnedForRun(boundRequest, runId, {
      query: typeof args.query === 'string' ? args.query : undefined,
      ...(queryEmbedding !== undefined ? { queryEmbedding } : {}),
      topics: typeof args.topic === 'string' && args.topic ? [args.topic] : undefined,
      states: ['ACTIVE'],
      offset: typeof args.offset === 'number' ? args.offset : undefined,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
      ...(roleId !== undefined ? { roleId } : {}),
    });
    return withOutcome(withCards({ ...page, bound: true as const, runId }));
  };
  /** 只有请求的 states 仅含 ACTIVE（缺省同义）才走绑定 Run；含候选/冲突保持活库+评审面路径。 */
  const unifiedRuntimeForArgs = (args: Record<string, unknown>) => {
    const context = boundaryFor(args.pluginId).context(request(args));
    const orgId = typeof context.orgId === 'string' && context.orgId.trim() !== '' ? context.orgId : 'default';
    const region = typeof context.region === 'string' && context.region.trim() !== '' ? context.region : 'default';
    return service.sharedUnifiedRuntime({ orgId, region });
  };
  const unifiedRunContextOf = (args: Record<string, unknown>) => {
    let binding: { runId?: string; resolved?: { context?: { scenario?: unknown } } } | undefined;
    if (bindingPath !== undefined) {
      try { binding = decideFileBinding(bindingPath); } catch { binding = undefined; }
    }
    const runId = typeof args.runId === 'string' && args.runId.trim() ? args.runId.trim() : binding?.runId;
    if (typeof runId !== 'string' || runId.trim() === '') throw new Error('UNIFIED_RUN_ID_REQUIRED');
    const fromArgs = typeof args.scenario === 'string' && args.scenario.trim() ? args.scenario.trim() : undefined;
    const scenarioRaw = binding?.resolved?.context?.scenario;
    const fromBinding = typeof scenarioRaw === 'string' && scenarioRaw.trim() ? scenarioRaw.trim() : undefined;
    return { runId: runId.trim(), scenario: fromArgs ?? fromBinding ?? 'unknown' };
  };
  const ensureUnifiedDecision = (
    runtime: ReturnType<KnowledgeService['sharedUnifiedRuntime']>,
    args: Record<string, unknown>,
    runId: string,
    scenario: string,
  ): string => {
    const decisionPointId = typeof args.decisionPointId === 'string' && args.decisionPointId.trim()
      ? args.decisionPointId.trim() : '';
    if (!decisionPointId) throw new Error('UNIFIED_DECISION_POINT_ID_REQUIRED');
    const exists = runtime.evaluateRunClosure(runId).decisions.some((item) => item.decisionPointId === decisionPointId);
    if (!exists) {
      const pluginId = String(args.pluginId);
      const declared = runtime.declaredDecisionPoints(pluginId, scenario).find((item) => item.id === decisionPointId);
      let declaration: unknown = declared;
      if (typeof args.declarationJson === 'string' && args.declarationJson.trim()) declaration = JSON.parse(args.declarationJson);
      if (declaration === undefined) {
        let topics: string[] = [];
        try {
          const parsed: unknown = typeof args.topicsJson === 'string' && args.topicsJson.trim() ? JSON.parse(args.topicsJson) : [];
          if (Array.isArray(parsed)) topics = parsed.filter((item): item is string => typeof item === 'string');
        } catch { topics = []; }
        if (topics.length === 0) {
          const declaredPoints = runtime.declaredDecisionPoints(pluginId, scenario);
          topics = declaredPoints.flatMap((item) => item.topics).slice(0, 1);
        }
        // 主题是召回提示不是硬边界；未声明决策点且无任何主题时用内置统一主题占位，模型仍可传 declarationJson 覆盖。
        if (topics.length === 0) topics = ['check-trigger-conditions'];
        declaration = { id: decisionPointId, scenario, stage: '知识检索', retrievalRequirement: 'CONDITIONAL', topics };
      }
      runtime.startDecisionPoint({
        runId, pluginId, scenario, decisionPointId, declaration: declaration as never,
        ...(typeof args.edc === 'string' && args.edc ? { targetEdc: args.edc } : {}),
      });
    }
    return decisionPointId;
  };
  const unifiedDecisionArgs = {
    ...scope,
    runId: { ...string, description: '当前 Run 的 ID（缺省从随单绑定读取）。' },
    decisionPointId: { ...string, required: true as const, description: '知识参与的决策点 ID（按需检索时由模型决定）。' },
    declarationJson: { ...string, description: '可选：未在插件清单声明时给出决策点声明 JSON。' },
  };
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_unified_search',
      description:
        '统一知识库按需检索（模型自主决定何时检索、检索什么）：返回命中五要素与四要素、确认态/风险分层、冲突与待核实参考（referenceOnly）、零命中/无适用事实与截断标注。'
        + '条件未知只提示核实；未声明采用记为未知。权限由平台身份与作用域决定，参数只能收窄。',
      parameters: {
        ...unifiedDecisionArgs,
        queryIntent: { ...string, required: true, description: '脱敏后的自然语言检索意图（不得含项目标识或临床原文）。' },
        topicsJson: { ...string, description: '可选：额外检索主题 JSON 数组（主题为召回提示，不是硬边界）。' },
        applicabilityJson: { ...string, description: '可选：请求适用条件 JSON（edcFamilies/scenarioFamilies 等）。' },
        detail: { ...string, description: '可选：L0 提要 / L1 五要素 / L2 全条目（缺省 L1）。' },
        budget: { type: 'number', description: '可选：返回预算（字符/条数），截断时如实报告。' },
      },
      output,
      execute: async (args) =>
        run(() => {
          const runtime = unifiedRuntimeForArgs(args);
          const { runId, scenario } = unifiedRunContextOf(args);
          const decisionPointId = ensureUnifiedDecision(runtime, args, runId, scenario);
          const extraTopics: string[] = [];
          if (typeof args.topicsJson === 'string' && args.topicsJson.trim()) {
            const parsed: unknown = JSON.parse(args.topicsJson);
            if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) throw new Error('UNIFIED_TOPICS_INVALID');
            extraTopics.push(...parsed as string[]);
          }
          const applicability = typeof args.applicabilityJson === 'string' && args.applicabilityJson.trim()
            ? JSON.parse(args.applicabilityJson) as Record<string, unknown> : undefined;
          const outcome = runtime.retrieve({
            runId, decisionPointId, queryIntent: args.queryIntent,
            ...(extraTopics.length > 0 ? { extraTopics } : {}),
            ...(applicability !== undefined ? { applicability } : {}),
            ...(typeof args.edc === 'string' && args.edc ? { targetEdc: args.edc } : {}),
            caller: { actorId: `tool:${String(args.pluginId)}`, principalKind: 'agent' },
          });
          // M3 五类事实：未收录(0)/未召回/被过滤(notApplicable 数)/被截断(truncated)/未采用(adoptions 未知)
          return {
            ok: true,
            zeroHit: outcome.zeroHit,
            noApplicable: outcome.noApplicable,
            truncated: outcome.truncated,
            degraded: outcome.degraded,
            annotations: outcome.annotations,
            queryCount: outcome.queryCount,
            hits: outcome.usage.hits,
            referenceOnly: outcome.usage.referenceOnly,
            adoptions: outcome.usage.adoptions,
            facts: {
              notIndexed: 0,
              filtered: outcome.usage.referenceOnly.length,
              truncated: outcome.truncated ? 1 : 0,
              notAdopted: outcome.usage.hits.filter((hit) => !outcome.usage.adoptions.some((a) => a.knowledgeId === hit.knowledgeId && a.revision === hit.revision)).length,
            },
          };
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_unified_read',
      description: '读取统一知识库条目（真实状态/五要素/确认态/有效期/来源）。项目作用域条目仅在授权项目内可见，未知授权默认不可见。',
      parameters: {
        ...scope,
        knowledgeId: { ...string, required: true },
        revision: { type: 'number' },
      },
      output,
      execute: async (args) =>
        run(() => {
          const runtime = unifiedRuntimeForArgs(args);
          const entry = runtime.readEntry({ knowledgeId: args.knowledgeId, ...(typeof args.revision === 'number' ? { revision: args.revision } : {}) });
          if (!entry) return { ok: false, error: 'UNIFIED_ENTRY_NOT_FOUND' };
          return { ok: true, entry };
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_unified_adopt',
      description:
        '声明对命中知识的采用或不采用及理由（adoptionsJson=[{knowledgeId,revision,adopted,reason}]）。必须逐条声明本决策点全部命中；未声明采用记为未知，不得冒称已采用。',
      parameters: {
        ...unifiedDecisionArgs,
        adoptionsJson: { ...string, required: true },
      },
      output,
      execute: async (args) =>
        run(() => {
          const runtime = unifiedRuntimeForArgs(args);
          const { runId, scenario } = unifiedRunContextOf(args);
          const decisionPointId = ensureUnifiedDecision(runtime, args, runId, scenario);
          const adoptions: unknown = JSON.parse(args.adoptionsJson);
          if (!Array.isArray(adoptions)) throw new Error('UNIFIED_ADOPTION_INVALID');
          return runtime.recordAdoptions({ runId, decisionPointId, adoptions: adoptions as never });
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_unified_cite',
      description: '为已采用的知识声明引用（进入依赖边账本并在提交时实时核对撤回/取代/到期）。未采用或已失效条目拒绝引用。',
      parameters: {
        ...unifiedDecisionArgs,
        knowledgeId: { ...string, required: true },
        revision: { type: 'number', required: true },
      },
      output,
      execute: async (args) =>
        run(() => {
          const runtime = unifiedRuntimeForArgs(args);
          const { runId, scenario } = unifiedRunContextOf(args);
          const decisionPointId = ensureUnifiedDecision(runtime, args, runId, scenario);
          return runtime.citeForDecision({ runId, decisionPointId, knowledgeId: args.knowledgeId, revision: args.revision });
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_unified_propose',
      description:
        '提交可复用的五要素经验（结论/原因/方法/适用条件/反例）到统一知识库：服务端固定以 AUTO_INGEST 来源写入，经卫生闸与不可自报确认态校验；'
        + '不能自报 VERIFIED/EXPERT_CONFIRMED；更正须显式 supersedes。临床数据与项目标识不得进入。',
      parameters: {
        ...scope,
        topicsJson: { ...string, required: true },
        fiveElementsJson: { ...string, required: true },
        applicabilityJson: string,
        knowledgeType: { ...string, description: 'METHOD | BUSINESS_RULE | EDC_ADAPTATION（缺省 METHOD）。' },
        scopeCategory: { ...string, description: 'GENERAL | OPERATIONAL | STATISTICAL | MEDICAL（缺省 GENERAL）。' },
        knowledgeId: string,
        supersedesJson: { ...string, description: '可选：{knowledgeId, revision}，生成候选修订。' },
        sourcePointer: { ...string, description: '可选：可核对来源指针（缺省 tool:unified_propose）。' },
      },
      output,
      execute: async (args) =>
        run(() => {
          const runtime = unifiedRuntimeForArgs(args);
          const topics: unknown = JSON.parse(args.topicsJson);
          const fiveElements: unknown = JSON.parse(args.fiveElementsJson);
          const applicability = typeof args.applicabilityJson === 'string' && args.applicabilityJson.trim()
            ? JSON.parse(args.applicabilityJson) : undefined;
          const supersedes = typeof args.supersedesJson === 'string' && args.supersedesJson.trim()
            ? JSON.parse(args.supersedesJson) : undefined;
          const result = runtime.ingestExperience({
            trigger: 'MANUAL',
            originPluginId: String(args.pluginId),
            knowledgeType: (typeof args.knowledgeType === 'string' ? args.knowledgeType : 'METHOD') as never,
            scopeCategory: (typeof args.scopeCategory === 'string' ? args.scopeCategory : 'GENERAL') as never,
            ...(typeof args.knowledgeId === 'string' && args.knowledgeId ? { knowledgeId: args.knowledgeId } : {}),
            topics: topics as never,
            ...(applicability !== undefined ? { applicability: applicability as never } : {}),
            fiveElements: fiveElements as never,
            ...(supersedes !== undefined ? { supersedes: supersedes as never } : {}),
            source: {
              type: 'AUTO_INGEST',
              pointer: typeof args.sourcePointer === 'string' && args.sourcePointer.trim() ? args.sourcePointer.trim() : 'tool:unified_propose',
              registeredBy: `tool:${String(args.pluginId)}`,
              registeredAt: new Date().toISOString(),
            },
          });
          return { ok: true, ...result };
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_unified_report_gap',
      description:
        '报告知识缺口或学习信号（零命中/无适用/纠正/评审等）：只入统一待学习队列，不凭空生成规则；按 eventId 或 run/决策点幂等。',
      parameters: {
        ...unifiedDecisionArgs,
        decisionPointId: string,
        trigger: { ...string, required: true, description: 'ZERO_HIT | NO_APPLICABLE_KNOWLEDGE | USER_CORRECTION | QC_COMPLETED | DECISION_APPROVED | REVIEW_COMMENTED | REVISION_MANUAL_EDITED' },
        eventId: string,
        payloadDigest: string,
      },
      output,
      execute: async (args) =>
        run(() => {
          const runtime = unifiedRuntimeForArgs(args);
          const { runId, scenario } = unifiedRunContextOf(args);
          return runtime.reportGap({
            runId,
            ...(typeof args.decisionPointId === 'string' && args.decisionPointId ? { decisionPointId: args.decisionPointId } : {}),
            ...(typeof args.eventId === 'string' && args.eventId ? { eventId: args.eventId } : {}),
            trigger: String(args.trigger),
            ...(typeof args.payloadDigest === 'string' && args.payloadDigest ? { payloadDigest: args.payloadDigest } : {}),
          });
        }),
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_capture_safe',
      description: '提交受限通用方法抽象到统一知识库（学习沉淀生产通道）：写入即进入统一发布（shared 作用域、AUTO_INGEST 来源），'
        + '经卫生闸与平台确定性验证（五要素/卫生/反例结构）标注确认态；不能自报已验证或专家确认。'
        + 'inputJson={schemaVersion:1,idempotencyKey:UUIDv4,title?,topics?,abstraction:{applicability,method,validationStrategy,limitations,syntheticCases,version}}；'
        + '内容经平台卫生检查（本机路径/UNC/邮箱/手机号/证件号/项目代号类别计数）；拒绝时只回报类别计数，不含命中原文。',
      parameters: {
        ...scope,
        inputJson: { ...string, required: true },
      },
      output,
      execute: async (args) => {
        // 生产端默认关闭工具面捕获；仅显式 per-run 复盘面（reviewTools=true）放行。
        if (production && !reviewSurface) return JSON.stringify({ status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED',
          detail: '生产端工具面捕获已关闭，请通过受信服务通道提交统一知识经验。' });
        if (typeof args.inputJson !== 'string' || args.inputJson.length > 32000)
          return JSON.stringify({ status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFE_SHAPE_INVALID' });
        let input: Parameters<KnowledgeService['unifiedCaptureSafeAbstract']>[1];
        try { input = JSON.parse(args.inputJson); }
        catch { return JSON.stringify({ status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFE_SHAPE_INVALID' }); }
        return run(() => boundaryFor(args.pluginId).unifiedCaptureSafeAbstract(request(args), input));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_validate',
      description:
        '不可用于激活：候选激活只接受独立验证执行域经中心 V-01 签发请求 → V-02 一次性回执（权限/epoch/覆盖/CAS）完成，'
        + '模型与员工工具面属于普通 Agent 主体，调用一律返回 KNOWLEDGE_ACTIVATION_NOT_ALLOWED。'
        + '提交候选请用 platform_knowledge_capture；需要独立验证时由控制面签发验证请求，不要在本工具重试。',
      parameters: {
        ...scope,
        knowledgeId: { ...string, required: true },
        revision: { type: 'number', required: true },
        validatorId: { ...string, required: true },
      },
      output,
      execute: async (args) => {
        try {
          const boundary = boundaryFor(args.pluginId);
          const result = await service.validate(
            boundary.context(request(args)),
            args.knowledgeId,
            args.revision,
            args.validatorId,
            MODEL_SURFACE_PRINCIPAL,
          );
          return JSON.stringify(result);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return JSON.stringify({
            ok: false,
            error: message,
            ...(message === 'KNOWLEDGE_ACTIVATION_NOT_ALLOWED'
              ? {
                  hint:
                    '工具面是普通 Agent 主体，没有激活权。候选激活走控制面 V-01 issueValidationRequest → '
                    + '独立验证执行域 V-02 applyValidationReceipt；不要自行提交"已验证"结论。',
                  fallback: 'NONE',
                }
              : {}),
          });
        }
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_check_snapshot',
      description:
        '检查知识快照引用的方法是否已被撤回/冲突/新修订替代（KA14）。传入 snapshot.records=[{knowledgeId,revision}]；不修改快照与历史。',
      parameters: { ...scope, snapshotJson: { ...string, required: true, description: 'KnowledgeService.snapshot() 结果 JSON' } },
      output,
      execute: async (args) =>
        run(() => {
          const parsed = JSON.parse(args.snapshotJson) as { records?: Array<{ knowledgeId: string; revision: number }> };
          if (!parsed || !Array.isArray(parsed.records)) throw new Error('KNOWLEDGE_SNAPSHOT_INVALID');
          return boundaryFor(args.pluginId).checkSnapshotImpact(request(args), { records: parsed.records });
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_docs_search',
      description:
        '检索平台文档语料（受声明前缀约束的分片）。返回带 doc_path#行号 的可点击引用与摘录；引用不替代原文，重要结论应打开原文件核对。',
      parameters: {
        query: { ...string, required: true, description: '检索词（≥3 个字符走全文索引；短词走降级扫描）' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      output,
      execute: async (args) =>
        run(() => {
          const boundary = reachable();
          if (!boundary) throw new Error('KNOWLEDGE_SCOPE_UNAVAILABLE');
          return boundary.searchCorpus({ query: args.query, offset: args.offset, limit: args.limit });
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_agent',
      description:
        '已注册插件知识智能体定义清单（身份/版本/负责人/激活状态）。多版本并存时按发布版本解析；Run 不默认换用新版。',
      parameters: { pluginId: string },
      output,
      execute: async (args) =>
        run(() => {
          const agents = service.agents.list();
          return { agents: args.pluginId ? agents.filter((agent) => agent.pluginId === args.pluginId) : agents };
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_status',
      description: '当前插件/项目知识状态与检索实现，不代表业务已验证。',
      parameters: scope,
      output,
      execute: async (args) =>
        run(() => {
          const boundary = boundaryFor(args.pluginId);
          return {
            active: boundary.search(request(args)).total,
            candidates: boundary.search(request(args), { states: ['CANDIDATE'] }).total,
            searchMode: service.searchMode,
            learning: 'activation requires declared claims fully covered by an installed validator',
          };
        }),
    }),
  );
}
