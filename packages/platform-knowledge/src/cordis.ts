/** Platform adapter: installed once as its own Cordis bundle, independent of any business plugin.
 *  M1-01：工具参数只能收窄查询；插件身份/租户/区域/允许项目来自部署装配方声明的可信范围，
 *  未声明范围的插件调用一律失败关闭（KNOWLEDGE_SCOPE_UNAVAILABLE），不回落到模型自报身份。 */
import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createPublicKey } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { parseKnowledgeManifest } from './manifest.js';
import { AUTO_VALIDATION_SUITE_ID, createAutoKnowledgeValidatorFactory } from './auto-validation.js';
import { createKnowledgeAuthorityStore } from './authority-store.js';
import { KnowledgeService, type SearchOptions } from './service.js';
import type { SafetyChecker } from './safety.js';
import { deriveContext, KnowledgeScopeBoundary, validateScopeDeclaration, type KnowledgeScopeDeclaration } from './scope.js';
import { verifySnapshotDigest, type KnowledgeSnapshot } from './snapshot-readonly.js';
import { digest, type KnowledgeContext, type KnowledgeDraft } from './schema.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import type { ProjectionOutcome } from './store.js';
import type { LearningCaseStatus } from './learning.js';
import { clinicalReviewWindow } from './learning/clinical-patterns.js';
import { createKnowledgeServiceServer, credentialAuthenticator, installedHttpSecurity, type KnowledgeHttpSecurity, type KnowledgeReviewSecurity } from './http.js';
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
import { lensViewerResolverOf, loadLensViewerDirectory } from './lens/lens-viewer-directory.js';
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
  'validatorIds' | 'search' | 'searchPinnedForRun' | 'captureSafeAbstract' | 'events' | 'get' | 'validate' |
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
      if (property === 'learningCaseOpen' && typeof target.learningCaseOpen === 'function') {
        return (request: KnowledgeContext, input: Parameters<KnowledgeService['learningCaseOpen']>[1]) => {
          const stamped = stampRunRole(input as unknown as RunBindingRoleInput, bindingRunRole(bindingPath, false));
          return target.learningCaseOpen(
            withRunBinding(request, bindingPath, false),
            stamped as unknown as Parameters<KnowledgeService['learningCaseOpen']>[1],
          );
        };
      }
      if (property === 'captureSafeAbstract' && typeof target.captureSafeAbstract === 'function') {
        return (
          request: Parameters<KnowledgeService['captureSafeAbstract']>[0],
          input: Parameters<KnowledgeService['captureSafeAbstract']>[1],
          proposedBy?: string,
          expectedSourceRunId?: string,
        ) => target.captureSafeAbstract(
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
    // Phase 0 反馈账：生产裁剪面只放行反馈写入这一条写通道（租户/主体由绑定盖章，见 pluginFeedbackMethod）。
    recordFeedback: pluginFeedbackMethod(service, bindingPath, false),
    // A01-01 r8 裁决：生产裁剪面同样按装配闭包显式暴露只读检索上下文（未注入=缺席=未知宿主）。
    ...(retrievalContext ? { retrievalContext } : {}),
    captureSafeAbstract: forbidden, events: forbidden, get: forbidden, search: forbidden, validate: forbidden,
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
  Partial<Pick<KnowledgeService, 'retrievalCalls' | 'learningCaseOpen' | 'recordFeedback'>>;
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
    /** 新开学习个案（PENDING）：按绑定文件还原受信上下文，与同进程/HTTP learningCaseOpen 同输入形状；
     *  兼容 (context, input) 与 (principal, context, input) 两种调用。 */
    learningCaseOpen(...callArgs: unknown[]) {
      const isContext = (value: unknown): value is Record<string, unknown> & { pluginId: string } => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
        return typeof (value as Record<string, unknown>).pluginId === 'string';
      };
      const request = isContext(callArgs[0]) && callArgs.length === 2 ? callArgs[0] : callArgs[1];
      const input = isContext(callArgs[0]) && callArgs.length === 2 ? callArgs[1] : callArgs[2];
      if (!isContext(request) || !input || typeof input !== 'object' || Array.isArray(input))
        return Promise.reject(new Error('KNOWLEDGE_LEARNING_CASE_INPUT_INVALID'));
      const wrapped = input as { sourceEvent?: unknown; hypothesisKey?: unknown };
      if (!wrapped.sourceEvent || typeof wrapped.sourceEvent !== 'object' || typeof wrapped.hypothesisKey !== 'string')
        return Promise.reject(new Error('KNOWLEDGE_LEARNING_CASE_INPUT_INVALID'));
      const openCase = service.learningCaseOpen;
      if (typeof openCase !== 'function') return Promise.reject(new Error('KNOWLEDGE_LEARNING_CASE_UNAVAILABLE'));
      try {
        if (!initial || readFileSync(path, 'utf8') !== initial) throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
        const raw = JSON.parse(initial) as { runId?: string; context?: KnowledgeContext };
        const runId = raw?.runId;
        if (typeof runId !== 'string' || !runId.trim()) throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
        const binding = resolveRunBindingFile(path, runId, undefined, requireCenter);
        if (!binding || !('snapshot' in binding) || !binding.context.projectId || !verifySnapshotDigest(binding.snapshot))
          throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
        const { pluginId } = request as unknown as KnowledgeContext;
        const grants = scopes.filter((scope) => scope.pluginId === pluginId);
        const [declared] = grants;
        if (!declared || binding.context.pluginId !== pluginId) throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
        for (const grant of grants) {
          if (grant.orgId !== binding.context.orgId || grant.region !== binding.context.region)
            throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
          try { deriveContext(grant, binding.context); } catch { throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE'); }
        }
        for (const key of ['pluginId', 'projectId', 'orgId', 'region', 'scenario', 'edc', 'locale'] as const) {
          if (raw.context?.[key] !== binding.context[key] ||
              (request[key] !== undefined && request[key] !== binding.context[key]))
            throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
        }
        const role = bindingRunRole(path, requireCenter);
        if (role !== undefined) {
          if (request.roleId !== undefined && request.roleId !== role.roleId)
            throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
          if (request.roleVersion !== undefined && role.roleVersion !== undefined && request.roleVersion !== role.roleVersion)
            throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
        }
        const context: KnowledgeContext = {
          ...deriveContext(declared, binding.context),
          ...(role !== undefined
            ? { roleId: role.roleId, ...(role.roleVersion !== undefined ? { roleVersion: role.roleVersion } : {}) }
            : {}),
        };
        const stamped = stampRunRole(wrapped as unknown as RunBindingRoleInput, role);
        return Promise.resolve(openCase.call(
          service,
          context,
          stamped as unknown as Parameters<KnowledgeService['learningCaseOpen']>[1],
        ));
      } catch (error) {
        return Promise.reject(error);
      }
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
        item.state === 'ACTIVE' && item.pluginId === pluginId && !blocked.has(item.knowledgeId)
        && (item.scope === 'plugin' || (item.scope === 'project' && item.projectId === context.projectId))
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

/** Unmanaged hosts retain the original strict service call. A worker failure is always terminal. */
export function searchPluginPinned(
  ctx: Context, request: KnowledgeContext, runId: string, options: SearchOptions, legacyTopic?: string,
) {
  if (isClinicalConsumer(ctx.clinicalKnowledge, request.pluginId))
    return ctx.clinicalKnowledge.searchPinnedForRun(request, runId, options);
  try {
    const worker = ctx.get?.('clinicalWorkerKnowledge');
    if (worker !== undefined) return worker.searchPinnedForRun(request, runId, options);
  } catch { throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE'); }
  // Listing's legacy topic hint ('medical', etc.) is distinct from a frozen Run scenario.
  const context = legacyTopic === undefined ? request : { ...request, scenario: legacyTopic };
  return ctx.clinicalKnowledge.searchPinnedForRun(context, runId, options);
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
  reviewSecurity?: KnowledgeReviewSecurity;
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
  /** 复盘工具面开关（默认关闭）：learning_cases / learning_case_dispose / candidates 与 knowledge-review 技能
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
    /** 本地受信复核安全配置（JSON 文件）：Ed25519 公钥、独立复核 operator 凭据、
     *  服务信任、允许的项目与在岗复核来源。密钥只在启动解析结果中。 */
    reviewSecurity?: { configFile: string };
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
  /** (i) 执行端 Run 绑定随单投递：dispatch 把本 Run 的知识绑定（只含标识与摘要）写进 job
   *  目录，并经 per-run cordis patch 把该路径注入本 bundle（worker profile 中真实存在、
   *  承载快照解析器的实体）。配置后，Run 快照解析器本地未命中时同步读该文件还原绑定，
   *  与对话路径同源；缺省不启用（web 宿主本地即可解析，行为不变）。
   *  失败关闭：文件缺失/损坏/形状不符或 `runId` 与请求不符 → 绑定不可用（不静默造快照）。 */
  runBindingFile?: string;
  /** 同 runBindingFile 的目录形态（可选）：无 runBindingFile 时按 `worker-<runId>-…/knowledge-binding.json`
   *  查找本 Run 的绑定文件（取 mtime 最新），供未逐单注入路径的宿主回落解析；缺省不启用。 */
  runBindingDir?: string;
  /** KNW-10 验证镜头查看者名册（可选）：只读 JSON 文件（dsh.lens-viewers/1）路径。配置后，
   *  候选仅可由名册登记的主体（按 actorId 匹配）经验证镜头读取；文件缺失/形状不符启动即失败。
   *  相对路径按 DSH_HOME 解析。未配置 = 名册端口未装配，镜头读取一律拒绝（失败关闭）。 */
  lensViewerDirectoryFile?: string;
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
const REVIEW_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const REVIEW_HEADER_TOKEN_PATTERN = /^[!-~]+$/;

function invalidReviewSecurity(field: string): never {
  throw new Error(`KNOWLEDGE_CONFIG_INVALID:http.reviewSecurity.${field}`);
}

function isValidReviewIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 160 && REVIEW_IDENTIFIER_PATTERN.test(value);
}

function parseReviewSecurityFile(value: unknown): KnowledgeReviewSecurity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidReviewSecurity('configFile');
  const raw = value as Record<string, unknown>;
  const allowedKeys = new Set([
    'schemaVersion', 'keyId', 'publicKeyPem', 'reviewToken', 'operator', 'serviceTrust', 'allowedProjects', 'clinicalReview',
  ]);
  for (const key of Object.keys(raw)) if (!allowedKeys.has(key)) invalidReviewSecurity(key);
  if (raw.schemaVersion !== 1) invalidReviewSecurity('schemaVersion');
  if (typeof raw.keyId !== 'string' || !raw.keyId || raw.keyId.length > 160 || !REVIEW_HEADER_TOKEN_PATTERN.test(raw.keyId)) {
    invalidReviewSecurity('keyId');
  }
  if (typeof raw.publicKeyPem !== 'string' || !raw.publicKeyPem.trim()) invalidReviewSecurity('publicKeyPem');
  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    publicKey = createPublicKey(raw.publicKeyPem);
  } catch {
    invalidReviewSecurity('publicKeyPem');
  }
  if (publicKey.asymmetricKeyType !== 'ed25519') invalidReviewSecurity('publicKeyPem');
  if (typeof raw.reviewToken !== 'string' || !raw.reviewToken) invalidReviewSecurity('reviewToken');
  const token = resolveSecretRef(raw.reviewToken, 'http.reviewSecurity.reviewToken');
  if (!token) invalidReviewSecurity('reviewToken');
  const operator = raw.operator;
  if (!operator || typeof operator !== 'object' || Array.isArray(operator)) invalidReviewSecurity('operator');
  const op = operator as Record<string, unknown>;
  for (const key of Object.keys(op)) {
    if (!['actorId', 'orgId', 'region', 'pluginIds'].includes(key)) invalidReviewSecurity(`operator.${key}`);
  }
  if (!isValidReviewIdentifier(op.actorId)) invalidReviewSecurity('operator.actorId');
  if (!isValidReviewIdentifier(op.orgId)) invalidReviewSecurity('operator.orgId');
  if (!isValidReviewIdentifier(op.region)) invalidReviewSecurity('operator.region');
  if (!Array.isArray(op.pluginIds) || !op.pluginIds.length || op.pluginIds.length > 64 ||
      op.pluginIds.some((id) => !isValidReviewIdentifier(id)) || new Set(op.pluginIds).size !== op.pluginIds.length) {
    invalidReviewSecurity('operator.pluginIds');
  }
  const pluginIds = [...(op.pluginIds as string[])];
  const trust = raw.serviceTrust;
  if (!trust || typeof trust !== 'object' || Array.isArray(trust)) invalidReviewSecurity('serviceTrust');
  const tr = trust as Record<string, unknown>;
  for (const key of Object.keys(tr)) {
    if (!['trustedUpstreams', 'audience', 'acceptedPurposes'].includes(key)) invalidReviewSecurity(`serviceTrust.${key}`);
  }
  const stringList = (item: unknown, field: string): string[] => {
    if (!Array.isArray(item) || !item.length || item.length > 64 ||
        item.some((entry) => typeof entry !== 'string' || !entry.trim() || entry.length > 160)) invalidReviewSecurity(field);
    return [...(item as string[])];
  };
  const trustedUpstreams = stringList(tr.trustedUpstreams, 'serviceTrust.trustedUpstreams');
  if (typeof tr.audience !== 'string' || !tr.audience.trim() || tr.audience.length > 160) invalidReviewSecurity('serviceTrust.audience');
  const acceptedPurposes = stringList(tr.acceptedPurposes, 'serviceTrust.acceptedPurposes');
  if (!acceptedPurposes.includes('knowledge.review.accept')) invalidReviewSecurity('serviceTrust.acceptedPurposes');
  const projects = raw.allowedProjects;
  if (!Array.isArray(projects) || !projects.length || projects.length > 256) invalidReviewSecurity('allowedProjects');
  const allowedProjects: Array<{ pluginId: string; projectId: string }> = [];
  const seenProjects = new Set<string>();
  for (const entry of projects) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) invalidReviewSecurity('allowedProjects');
    const item = entry as Record<string, unknown>;
    for (const key of Object.keys(item)) {
      if (key !== 'pluginId' && key !== 'projectId') invalidReviewSecurity(`allowedProjects.${key}`);
    }
    if (!isValidReviewIdentifier(item.pluginId) || !isValidReviewIdentifier(item.projectId)) {
      invalidReviewSecurity('allowedProjects');
    }
    const key = `${item.pluginId}\u0000${item.projectId}`;
    if (seenProjects.has(key)) invalidReviewSecurity('allowedProjects.duplicate');
    seenProjects.add(key);
    allowedProjects.push({ pluginId: item.pluginId, projectId: item.projectId });
  }
  if (allowedProjects.some((entry) => !pluginIds.includes(entry.pluginId))) {
    invalidReviewSecurity('allowedProjects.pluginId');
  }
  const clinicalReview = raw.clinicalReview;
  if (!clinicalReview || typeof clinicalReview !== 'object' || Array.isArray(clinicalReview)) invalidReviewSecurity('clinicalReview');
  const cr = clinicalReview as Record<string, unknown>;
  for (const key of Object.keys(cr)) {
    if (key !== 'source' && key !== 'windowMs') invalidReviewSecurity(`clinicalReview.${key}`);
  }
  if (typeof cr.source !== 'string' || !cr.source.trim() || cr.source.length > 256) invalidReviewSecurity('clinicalReview.source');
  if (!Number.isSafeInteger(cr.windowMs) || (cr.windowMs as number) < 1_000 || (cr.windowMs as number) > 86_400_000) {
    invalidReviewSecurity('clinicalReview.windowMs');
  }
  return {
    keyId: raw.keyId,
    publicKeyPem: raw.publicKeyPem,
    token,
    principal: { actorId: op.actorId as string, kind: 'operator', orgId: op.orgId as string, region: op.region as string, pluginIds },
    serviceTrust: { trustedUpstreams, audience: tr.audience as string, acceptedPurposes },
    allowedProjects,
    clinicalReview: { source: cr.source as string, windowMs: cr.windowMs as number },
  };
}

function loadReviewSecurityConfig(raw: unknown): KnowledgeReviewSecurity | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalidReviewSecurity('configFile');
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (key !== 'configFile') invalidReviewSecurity(key);
  }
  const configFile = (raw as Record<string, unknown>).configFile;
  if (typeof configFile !== 'string' || !configFile.trim() || configFile.length > 1024) invalidReviewSecurity('configFile');
  const home = resolve(process.env.DSH_HOME ?? '.runtime/dsh-home');
  const file = resolve(home, configFile);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    invalidReviewSecurity('configFile');
  }
  return parseReviewSecurityFile(parsed);
}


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
    if (key !== 'port' && key !== 'token' && key !== 'host' && key !== 'serviceCredentials' && key !== 'reviewSecurity') {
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
  const reviewSecurity = loadReviewSecurityConfig(http.reviewSecurity);
  const credentialTokens = (serviceCredentials ?? []).map((credential) => credential.token);
  if (token !== undefined && credentialTokens.includes(token)) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials');
  }
  if (reviewSecurity !== undefined && token !== undefined && reviewSecurity.token === token) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.reviewSecurity.token');
  }
  if (reviewSecurity !== undefined && credentialTokens.includes(reviewSecurity.token)) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.reviewSecurity.token');
  }
  if (new Set(credentialTokens).size !== credentialTokens.length) {
    throw new Error('KNOWLEDGE_CONFIG_INVALID:http.serviceCredentials.duplicate');
  }
  return {
    port: http.port,
    ...(http.host !== undefined ? { host: http.host } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(serviceCredentials !== undefined ? { serviceCredentials } : {}),
    ...(reviewSecurity !== undefined ? { reviewSecurity } : {}),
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
  http?: ResolvedHttpConfig;
  consume?: KnowledgeConsumeConfig;
  runBindingFile?: string;
  runBindingDir?: string;
  /** KNW-10：验证镜头查看者名册文件（绝对路径，validateConfig 已按 DSH_HOME 解析）。 */
  lensViewerDirectoryFile?: string;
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
      && key !== 'auditAnchorFile' && key !== 'reviewTools' && key !== 'lensViewerDirectoryFile'
      && key !== 'requireApprovedValidators' && key !== 'trustDeliveredServiceBinding'
      && key !== 'hybridSearch' && key !== 'embedding' && key !== 'rerank' && key !== 'evalBaselineFile')
      throw new Error(`KNOWLEDGE_CONFIG_INVALID:${key}`);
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
  if (config.lensViewerDirectoryFile !== undefined
    && (typeof config.lensViewerDirectoryFile !== 'string' || !config.lensViewerDirectoryFile.trim()))
    throw new Error('KNOWLEDGE_CONFIG_INVALID:lensViewerDirectoryFile');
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
    // KNW-10：查看者名册与知识库分离；相对路径按 DSH_HOME 解析，不按进程 cwd 误读。
    ...(config.lensViewerDirectoryFile !== undefined
      ? { lensViewerDirectoryFile: resolve(home, config.lensViewerDirectoryFile) }
      : {}),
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

/** ADR-0005 L-C：知识智能体复盘技能正文。只写目标、可用能力、边界与验收，不编排工具调用顺序（规范 §6.3）。
 *  提炼由插件知识智能体在操作者触发的任务里完成；个案不是知识，候选止于 CANDIDATE，模型不能自评验证通过。 */
const KNOWLEDGE_REVIEW_SKILL = `# 知识复盘（knowledge-review）

## 目标
把本插件 PENDING 学习个案提炼成跨项目可复用的方法抽象，或如实记为无需复用（NO_REUSABLE）/ 仍待分析（PENDING）。
复盘由操作者触发；每个结论必须可追溯到个案 ID。

## 可用能力
- platform_knowledge_learning_cases：列出个案标识、结局和受控临床复核提示。冲突仅检查当前返回页，位置摘要不可用于跨项目匹配。发现冲突或证据不足时保持待审，不自动采纳。
- platform_knowledge_projections：查看事件投影台账（PENDING_ANALYSIS 等结局）。
- platform_knowledge_candidates：列出现有学习候选（CANDIDATE）元数据。
- platform_knowledge_search（states:["CANDIDATE"]）/ platform_knowledge_get：在声明范围内检索与读取知识。
- platform_knowledge_capture_safe：提交受限方法抽象（必带 sourceCaseId；止于 CANDIDATE，内容经平台卫生检查）。
- platform_knowledge_learning_case_dispose：记录个案处置结局（操作者动作）。
- 查看运行事实（Run 产物与事件）用控制面既有工具：platform_run_get / platform_run_artifacts / platform_run_events。

## 边界
- 抽象里不得出现项目正文、本机路径、受试者信息、工具输出原文或项目代号（plugin scope；卫生检查拒绝并只回类别计数）。
- 候选止于 CANDIDATE：激活由独立验证套件或操作者证据验收完成，模型面不能自评验证通过，任何模型侧工具都不能产生 ACTIVE。
- 个案不是知识：它只是运行台账的标识与结局，不进修订表、不进索引、不进快照。
- 不把运行产物内容复制进知识库；需要证据时引用标识（runId、digest），不复制正文。

## 验收
- 每个被处理的 PENDING 个案：要么有来源它的候选（capture_safe 回执带 sourceCaseId），要么有明确处置结局（NO_REUSABLE / PENDING / CONFLICT）。
- 复盘报告只列个案 ID、结局与候选 ID，不包含项目正文。`.trim();

/** 知识库工程师技能正文（知识库工程师能力清单 v1 的可执行流程）：自主处理系统经验、结构化抽象、
 *  证据与来源、topics/cardMeta 与去项目化；只提交候选，绝不伪造状态或调用验证工具。 */
const KNOWLEDGE_ENGINEER_SKILL = `# 知识库工程师（knowledge-engineer）

## 目标
把本插件 PENDING 学习个案自主提炼成可检索、可执行、可迁移、可追责的知识候选，或如实记为无需复用 / 冲突 / 仍待分析。
召回优先：覆盖多 EDC 系统（如 Rave 等）、多项目、多分期与不同项目类型——宁多积累人工/系统处理经验，也不能少漏；项目/EDC/分期特定经验按 scope 合规入库（项目数据留 project scope；跨项目才去项目化新 ID 新建候选）。
召回优先只适用于已去项目化/脱敏的抽象经验，绝不放宽卫生闸：禁写真实项目名称/项目代号/方案号/研究编号/中心/受试者/患者信息、真实业务数值或记录、真实日期/凭据；只写泛化的 EDC 系统类型、项目类型/分期、疾病/场景类别与抽象方法；遇真实信息必须先清洗去标识，无法安全抽象则不写入（按规则处置并说明原因），不得把原始材料搬入候选或 cardMeta/edc/topics/sources。
每条结论必须可追溯到个案 ID 与证据来源；候选止于 CANDIDATE，激活由平台受信验证链完成。

## 可执行流程
1. 读 PENDING 个案：platform_knowledge_learning_cases（status=PENDING）列出待处理个案；逐个处理，不遗漏。
2. 查重与冲突：用 platform_knowledge_search（states:["CANDIDATE","ACTIVE"]）、platform_knowledge_get、platform_knowledge_search_run（按 Run 固定集合）查找现有条目；判断是否已覆盖、是否重复、是否与现有条目冲突或需补边界。位置摘要不可用于跨项目匹配。
3. 可复用（召回优先）：用 platform_knowledge_capture_safe 提交结构化候选——必带 sourceCaseId；plugin scope（不带 projectId；同项目专属经验留在 project scope，不把项目固定数据挤进跨项目通用池）；applicability / method / validationStrategy / limitations / syntheticCases 字段完整；在 edc / scenarios / cardMeta / topics / notApplicable / preconditions 中如实记录泛化的适用 EDC 系统类型、项目类型/分期与限制；声明受控 topics 与必要的 cardMeta（仅检索与分流元数据）；证据只引用可核验标识与摘要，不编造来源、数值或规则。适用面窄、仅适用某 EDC 类型/项目类型/分期的已脱敏合规经验同样提交，不因不够通用或跨项目证据不足而丢弃或记 NO_REUSABLE。提交前用禁写清单自查：真实项目名称/代号、方案号/研究编号、中心、受试者/患者信息、真实业务数值或记录、真实日期/凭据一律不得出现（含 cardMeta/edc/topics/sources 与 syntheticCases）；出现即先清洗去标识，无法安全抽象则不写入。
4. 不可复用或冲突：只有确实无可复用经验（或含无法安全抽象的真实信息）时才用 platform_knowledge_learning_case_dispose 记 NO_REUSABLE（说明原因）；冲突记 CONFLICT、证据不足记 PENDING，并给出 reason（≤200）；冲突按版本与冲突治理留痕，不删除他方条目、不把分歧写成共识。
5. 输出结构化结论摘要：每个 caseId 对应 capture_safe 回执（knowledgeId、revision、status）或处置结局（disposition、reason），只含标识与结局，不含项目正文。

## 边界
- 绝不声称或伪造状态为 ACTIVE；绝不调用 platform_knowledge_validate（模型面调用必被拒绝）；不猜测或自报验证通过。
- 绝不泄漏患者/受试者信息、真实项目名称/项目号/方案号/研究编号/中心、真实业务数值或记录、真实日期、本机路径、工具输出原文或凭据；跨项目必须去项目化改写并保留字段结构；项目数据留 project scope，不原地改可见性；不得把原始材料搬入候选或 cardMeta/edc/topics/sources；卫生检查拒绝时只回类别计数。
- 不编造临床、法规或来源事实；不裁定业务口径（升级给产品/领域负责人）；不调模型/检索参数，不做生产工程实现。
- 人工处理经验与系统沉淀一并积累并保留来源证据；不把运行产物正文复制进知识库，证据用标识（runId、digest、caseId）引用。

## 验收
- 每个被处理的 PENDING 个案：要么有来源它的候选（capture_safe 回执带 sourceCaseId），要么有明确处置结局（NO_REUSABLE / CONFLICT / PENDING）。
- 结论摘要只列个案 ID、候选 ID 与结局，不包含项目正文。`.trim();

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
    ...(validated.http?.reviewSecurity ? [{
      token: validated.http.reviewSecurity.token,
      principal: validated.http.reviewSecurity.principal,
    }] : []),
  ];
  const credentialChannel = credentialEntries.length > 0 ? credentialAuthenticator(credentialEntries) : undefined;
  const security = validated.http && installedHttpSecurity({
    token: validated.http.token, releasePolicy: validated.releasePolicy, enforceReleasePolicy: validated.enforceReleasePolicy,
    reviewSecurity: validated.http.reviewSecurity,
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
  // KNW-10：查看者名册随部署配置注入（按 actorId 匹配）；文件缺失/形状不符让启动直接失败
  // （失败关闭优于带病运行），名册已过期则在每次镜头读取时显式报错，不静默拒绝。
  if (validated.lensViewerDirectoryFile !== undefined) {
    service.setLensViewerResolver(lensViewerResolverOf(loadLensViewerDirectory(validated.lensViewerDirectoryFile)));
  }
  const unregister = service.registerAgentManifest(manifest);
  // 受信默认自动验收工厂：对未显式注册同 id 工厂的插件生效（显式插件工厂优先），让
  // captureSafeAbstract 的合规候选经既有 validation-task 泵自动转 ACTIVE；不合规保持 CANDIDATE。
  const unregisterAutoValidator = service.registerDefaultValidatorFactory(
    AUTO_VALIDATION_SUITE_ID,
    createAutoKnowledgeValidatorFactory(),
  );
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
  ctx.effect(() => () => {
    unregisterAutoValidator();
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
      // G10（CR03）：激活上下文路由同样按实际认证主体 + 运行项目核对授权事实（不自授）。
      authorizeActivationRun: learningRunAuthorizationOfRegistry(runBindingRegistry, { production }),
      // EL-12 D3：受信激活上下文查询端口（服务端真实存储查询，失败关闭）。
      learningActivationContext: (input) => service.learningActivationContext(input),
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
  const searchBound = (args: Record<string, unknown>, bindingPath: string) => {
    rejectSelfReportedRole(args);
    // EL-08F5：严格解析同时给出 runId/resolved/roleId；无效绑定拒、无岗不派生、禁 raw 角色回退。
    const { runId, resolved, roleId } = decideFileBinding(bindingPath);
    const boundRequest = request(args);
    if (boundRequest.projectId === undefined && resolved.context.projectId !== undefined)
      boundRequest.projectId = resolved.context.projectId;
    const page = boundaryFor(args.pluginId).searchPinnedForRun(boundRequest, runId, {
      query: typeof args.query === 'string' ? args.query : undefined,
      topics: typeof args.topic === 'string' && args.topic ? [args.topic] : undefined,
      states: ['ACTIVE'],
      offset: typeof args.offset === 'number' ? args.offset : undefined,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
      ...(roleId !== undefined ? { roleId } : {}),
    });
    return withOutcome(withCards({ ...page, bound: true as const, runId }));
  };
  /** 只有请求的 states 仅含 ACTIVE（缺省同义）才走绑定 Run；含候选/冲突保持活库+评审面路径。 */
  const activeOnlyStates = (states: SearchOptions['states']): boolean =>
    states === undefined || (states.length > 0 && states.every((state) => state === 'ACTIVE'));
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_search',
      description:
        '按插件/当前项目/场景检索经验。默认ACTIVE；CANDIDATE/CONFLICT 只在复盘 profile（reviewTools=true）可用，生成/执行 profile 传入 includeCandidates 或 states 含候选会返回 KNOWLEDGE_REVIEW_SCOPE_REQUIRED。范围由平台部署声明，参数只能收窄。配置 Run 绑定时，只查 ACTIVE 走绑定快照并留检索调用记录，其余（含候选或无绑定）走活库检索；排序只按作用域/主题（ranking="topics-only"），返回体 cards[] 逐条标注是否场景判定卡。',
      parameters: {
        ...scope,
        query: string,
        topic: string,
        includeCandidates: { type: 'boolean' },
        states: { type: 'array', items: { type: 'string', enum: ['CANDIDATE', 'ACTIVE'] } },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      output,
      execute: async (args) =>
        run(() => {
          // enum 由 registry 层校验；service.search 对非法状态抛 KNOWLEDGE_STATE_INVALID 兜底。
          const states: SearchOptions['states'] = Array.isArray(args.states)
            ? (args.states as SearchOptions['states'])
            : args.includeCandidates
              ? ['ACTIVE', 'CANDIDATE', 'CONFLICT']
              : undefined;
          // 候选/冲突状态只在复盘 profile 可见；生成面只允许 ACTIVE。
          if (args.includeCandidates === true || (states?.some((state) => state !== 'ACTIVE') ?? false))
            requireReviewSurface();
          // EL-08：活库检索同样不接受模型自报岗位；受信岗位只来自随单绑定文件。
          rejectSelfReportedRole(args);
          const bindingPath = validated.runBindingFile;
          if (bindingPath !== undefined && activeOnlyStates(states)) return searchBound(args, bindingPath);
          // EL-08F5：活库（含混合 states）与 searchBound 同口径严格校验绑定岗位。
          const roleId = fileBindingRole(bindingPath);
          return withOutcome(withCards(boundaryFor(args.pluginId).search(request(args), {
            query: args.query,
            topics: args.topic ? [args.topic] : undefined,
            states,
            offset: args.offset,
            limit: args.limit,
            ...(roleId !== undefined ? { roleId } : {}),
          })));
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_search_pinned',
      description:
        '在 Run 创建时绑定的知识快照内检索（snapshotJson=snapshot 对象）。返回 evidence：固定集合、实际返回、被排除（撤回/撤权/不可用）。不读取活库、不换新版。客户端自带快照没有 Run 输入工件清单，槽位可满足性无法评估：返回 ranking 与 missingSlots 时如实标注。',
      parameters: {
        ...scope,
        snapshotJson: { ...string, required: true },
        query: string,
        topic: string,
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      output,
      execute: async (args) =>
        run(() => {
          // EL-08：客户端快照检索不接受模型自报岗位；受信岗位只来自随单绑定文件。
          rejectSelfReportedRole(args);
          // EL-08F5：客户端快照检索与 searchBound 同口径严格校验绑定岗位。
          const roleId = fileBindingRole(validated.runBindingFile);
          const snapshot = JSON.parse(args.snapshotJson) as KnowledgeSnapshot;
          return withOutcome(withCards(boundaryFor(args.pluginId).searchPinned(request(args), snapshot, {
            query: args.query,
            topics: args.topic ? [args.topic] : undefined,
            offset: args.offset,
            limit: args.limit,
            ...(roleId !== undefined ? { roleId } : {}),
          })));
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_search_run',
      description:
        '在指定 Run 服务端绑定的知识快照内检索（runId）。快照由服务端按 Run 还原，不信任客户端自带快照；参数只能收窄查询。返回 evidence：实际返回与被排除（撤回/撤权/不可用/已发布撤回）逐条可对账。KT-2：ranking 标注真实排序口径（slots-scenario-topics/scenario-topics/topics-only）；missingSlots 列出命中卡但 Run 输入工件清单无法填充的槽位；conflicts 列出卡片冲突声明及目标是否可消费（不静默丢弃冲突方）；零命中时 matched=0 且给出 reason，不回落活库或候选。',
      parameters: {
        ...scope,
        runId: { ...string, required: true },
        query: string,
        topic: string,
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      output,
      execute: async (args) =>
        run(() => {
          // EL-08：与其他检索路径同口径——模型自报岗位字段一律拒绝（记录即拒绝，不采信）；
          // 随单岗位由服务端按 runId 绑定解析盖章（searchPinnedForRun / readResolvedPinned）。
          rejectSelfReportedRole(args);
          return searchRunPage(boundaryFor(args.pluginId).searchPinnedForRun(request(args), args.runId, {
            query: args.query,
            topics: args.topic ? [args.topic] : undefined,
            offset: args.offset,
            limit: args.limit,
          }));
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_cite',
      description:
        '记录答案最终引用了快照中的哪些修订（refsJson=[{knowledgeId,revision}]）。引用必须来自同一快照；未引用不冒称采纳。',
      parameters: {
        ...scope,
        runId: { ...string, required: true },
        snapshotJson: { ...string, required: true },
        refsJson: { ...string, required: true },
      },
      output,
      execute: async (args) =>
        run(() => {
          const snapshot = JSON.parse(args.snapshotJson) as KnowledgeSnapshot;
          const refs = JSON.parse(args.refsJson) as Array<{ knowledgeId: string; revision: number; contentDigest?: string }>;
          if (!Array.isArray(refs)) throw new Error('KNOWLEDGE_CITATION_INVALID');
          return boundaryFor(args.pluginId).cite(request(args), args.runId, snapshot, refs);
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_get',
      description: '读取明确知识修订，返回实际状态/前提/反例/可验证claims。候选/冲突（CANDIDATE/CONFLICT）只在复盘 profile（reviewTools=true）可读；生成/执行 profile 返回 KNOWLEDGE_REVIEW_SCOPE_REQUIRED。',
      parameters: { ...scope, knowledgeId: { ...string, required: true }, revision: { type: 'number' } },
      output,
      execute: async (args) =>
        run(() => {
          const record = boundaryFor(args.pluginId).get(request(args), args.knowledgeId, args.revision);
          if (record.state === 'CANDIDATE' || record.state === 'CONFLICT') requireReviewSurface();
          // KNW-24：生成/执行 profile 无来源权限——来源标题/ID/计数置空并标 redacted；复盘 profile 原样。
          // KNW-24：可读版本（译文/可读摘要）另带来源修订与摘要版本；对不上时结论停止并给出回原文/待确认。
          const disclosed = withSourceDisclosure(record, reviewSurface);
          if (record.i18n?.translation === undefined) return disclosed;
          return { ...disclosed, readable: translationFreshness(record) };
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_capture',
      description:
        '旧项目经验格式已关闭。请用 platform_knowledge_capture_safe 提交受限、独立合成的通用方法抽象；业务事实留在业务域。',
      parameters: { ...scope, draftJson: { ...string, required: true }, expectedRevision: { type: 'number' } },
      output,
      execute: async (args) =>
        run(() => {
          if (production) throw new Error('KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED');
          if (args.draftJson.length > 200000) throw new Error('KNOWLEDGE_DRAFT_TOO_LARGE');
          return boundaryFor(args.pluginId).capture(
            request(args),
            JSON.parse(args.draftJson) as KnowledgeDraft,
            args.expectedRevision ?? 0,
          );
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_capture_safe',
      description: '提交受限通用方法抽象（ADR-0005：学习候选只能从 PENDING_ANALYSIS 来源个案提案，止于 CANDIDATE）。'
        + 'inputJson={schemaVersion:1,idempotencyKey:UUIDv4,abstraction:{applicability,method,validationStrategy,limitations,syntheticCases,version}}；'
        + 'sourceCaseId=来源个案 ID；只能从 PENDING_ANALYSIS 个案提案，止于 CANDIDATE，激活另需独立合成验证。'
        + '内容经平台卫生检查（本机路径/UNC/邮箱/手机号/证件号/项目代号类别计数）；拒绝时只回报类别计数，不含命中原文。',
      parameters: {
        ...scope,
        sourceCaseId: { ...string, required: true },
        inputJson: { ...string, required: true },
      },
      output,
      execute: async (args) => {
        // 生产端默认关闭工具面捕获；仅显式 per-run 复盘面（reviewTools=true，如 curation Run）放行。
        if (production && !reviewSurface) return JSON.stringify({ status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED',
          detail: '请通过企业网关认证并授权后提交 POST /learning/capture-safe。' });
        if (typeof args.inputJson !== 'string' || args.inputJson.length > 32000)
          return JSON.stringify({ status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFE_SHAPE_INVALID' });
        let input: Parameters<KnowledgeService['captureSafeAbstract']>[1];
        try { input = JSON.parse(args.inputJson); }
        catch { return JSON.stringify({ status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFE_SHAPE_INVALID' }); }
        return run(() => boundaryFor(args.pluginId).captureSafeAbstract(request(args), { ...input, sourceCaseId: args.sourceCaseId }));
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
      name: 'platform_knowledge_projections',
      description:
        '当前授权项目和插件的可信事件投影台账（M2-02）：run 失败/未知或复核决定会留下 PENDING_ANALYSIS，供智能体提炼候选。只读；同 (eventId,contributor,version) 只记一次；提出候选仍走 capture 与验证器，不接受自报通过。',
      parameters: {
        ...scope,
        projectId: { ...string, required: true as const },
        outcome: { type: 'string', enum: ['PENDING_ANALYSIS', 'CANDIDATE', 'NO_REUSABLE_CONCLUSION', 'CONFLICT', 'RETRY_REQUIRED'] },
        limit: { type: 'number' },
      },
      output,
      execute: async (args) =>
        run(() => {
          requireReviewSurface();
          const boundary = boundaryFor(args.pluginId);
          const context = boundary.context(request(args));
          if (!context.projectId) throw new Error('KNOWLEDGE_EVENT_CONTEXT_REQUIRED');
          const projections = service.listProjections(context, {
            ...(args.outcome ? { outcome: args.outcome as ProjectionOutcome } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          });
          return { projections };
        }),
    }),
  );
  if (reviewSurface) {
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_learning_cases',
      description:
        '按插件列出学习个案（ADR-0005 L-C 复盘入口），返回标识、结局和受控临床复核提示。冲突仅限当前返回页，不可据此确认全局无冲突。'
        + '复盘任务从 PENDING 个案中挑选提炼对象；可复用走 platform_knowledge_capture_safe（必带 sourceCaseId），'
        + '不可复用经 platform_knowledge_learning_case_dispose 记录结局。',
      parameters: {
        ...scope,
        status: { type: 'string', enum: ['PENDING', 'NO_REUSABLE', 'PROPOSED', 'CONFLICT'] },
        limit: { type: 'number' },
      },
      output,
      execute: async (args) =>
        run(() => {
          const boundary = boundaryFor(args.pluginId);
          const cases = service.learningCases(boundary.context(request(args)), {
            ...(args.status ? { status: args.status as LearningCaseStatus } : {}),
            ...(typeof args.limit === 'number' ? { limit: Math.min(Math.max(Math.trunc(args.limit), 1), 200) } : {}),
          });
          // 边界只负责建立/校验可信上下文；个案清单按上下文租户与插件过滤。
          void boundary;
          return clinicalReviewWindow(cases);
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_learning_case_dispose',
      description:
        '把学习个案记为处置结局（ADR-0005 L-C，操作者动作）：NO_REUSABLE=无需复用、PENDING=仍待分析、CONFLICT=冲突（CONFLICT 必须给 reason）。'
        + '必须在操作者触发、授权的复盘任务中执行；只写个案台账的结局，不改任何知识记录；已提案（PROPOSED）个案不可改判。',
      parameters: {
        ...scope,
        caseId: { ...string, required: true },
        disposition: { type: 'string', enum: ['NO_REUSABLE', 'PENDING', 'CONFLICT'], required: true },
        reason: { type: 'string', description: '冲突、裁决、复位时必填，限 200 字符' },
        expectedUpdatedAt: { type: 'string', description: '个案清单返回的 updatedAt，裁决、复位必填' },
      },
      output,
      execute: async (args) =>
        run(() => {
          if (args.reason !== undefined && (typeof args.reason !== 'string' || args.reason.length > 200))
            throw new Error('LEARNING_DISPOSITION_INVALID');
          const boundary = boundaryFor(args.pluginId);
          const updated = service.learningCaseDispose(boundary.context(request(args)), args.caseId, args.disposition, args.reason,
            { actorId: 'service:local-review', kind: 'service' }, args.expectedUpdatedAt);
          // 边界只负责建立/校验可信上下文；处置只更新个案状态（PROPOSED 个案拒绝改判）。
          void boundary;
          return { case: clinicalReviewWindow([updated]).cases[0] };
        }),
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'platform_knowledge_candidates',
      description:
        '列出本插件上下文内的学习候选（CANDIDATE）元数据：knowledgeId/revision/state/contentDigest/createdAt（有来源事件引用就带 eventRef）。'
        + '不返回方法正文。候选不进入默认检索（默认只搜 ACTIVE）；激活另需独立合成验证或操作者证据验收，模型侧不能自评验证通过。',
      parameters: { ...scope, limit: { type: 'number' } },
      output,
      execute: async (args) =>
        run(() => {
          const boundary = boundaryFor(args.pluginId);
          const limit = typeof args.limit === 'number' ? Math.min(Math.max(Math.trunc(args.limit), 1), 100) : 100;
          // EL-08F7：复盘枚举与三入口同判（fileBindingRole：严格解析 + 授信校验）；绑定未声明岗位时
          // 不收窄，未声明 roles 的存量候选保留（roleFilter 元数据随返回体可审计，不静默）。
          const roleId = fileBindingRole(validated.runBindingFile);
          const page = service.search(boundary.context(request(args)), {
            query: '', states: ['CANDIDATE'], limit,
            ...(roleId !== undefined ? { roleId } : {}),
          });
          // 只挑元数据字段：绝不透传正文（title/problemSignal/method 等），候选仍止于 CANDIDATE。
          const records = page.items.map((record) => ({
            knowledgeId: record.knowledgeId,
            revision: record.revision,
            state: record.state,
            contentDigest: record.contentDigest,
            createdAt: record.createdAt,
            ...(record.eventRef !== undefined ? { eventRef: record.eventRef } : {}),
          }));
          // EL-08/CR03：岗位过滤元数据必在——有受信岗位返回实际 roleFilter（applied/degraded 由
          // 服务端给出）；无受信岗位显式降级标注 TRUSTED_ROLE_NOT_BOUND（可审计，不静默、不冒充已收窄）。
          return {
            records,
            roleFilter: page.roleFilter !== undefined ? page.roleFilter
              : { requested: null, applied: false, degraded: 'TRUSTED_ROLE_NOT_BOUND' as const },
          };
        }),
    }),
  );
  }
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
  // ADR-0005 L-C：知识智能体复盘技能。可选能力（规范 §5.1）：dsh-skill 未装配时跳过，工具面不受影响。
  // skills.register 的 effect 挂在 registry 的 ctx 上而不是本 bundle 的 ctx，因此把返回的 disposer
  // 挂进本 ctx.effect，本插件卸载时才撤销注册；同层同名先到先得（重复安装告警并跳过，不报错）。
  const skills = ctx.get('skills') as
    | { register: (skill: { name: string; description: string; content: string }) => () => void }
    | undefined;
  if (reviewSurface && skills && typeof skills.register === 'function') {
    ctx.effect(() =>
      skills.register({
        name: 'knowledge-review',
        description:
          '把 PENDING 学习个案提炼成跨项目可复用的方法抽象（ADR-0005 L-C 复盘任务）：'
          + '或经 capture_safe 提交带来源个案的候选，或如实记录无需复用 / 仍待分析。',
        content: KNOWLEDGE_REVIEW_SKILL,
      }),
    );
    // 知识库工程师技能（能力清单 v1）：与 knowledge-review 同一复盘 profile 边界，默认生成面不注册。
    ctx.effect(() =>
      skills.register({
        name: 'knowledge-engineer',
        description:
          '知识库工程师自主处理 PENDING 学习个案：查重与冲突判断后用 capture_safe 提交结构化候选'
          + '（sourceCaseId、plugin scope、topics/cardMeta），不可复用或冲突则记录处置结局；只提交候选，不伪造状态。',
        content: KNOWLEDGE_ENGINEER_SKILL,
      }),
    );
  }
}