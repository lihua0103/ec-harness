/** L1 权威服务 HTTP 面（§1/§3：不同客户端经认证访问同一权威服务）。
 *  行为合同（§5）：请求主体、租户和区域来自验证过的身份连接（authenticator），不来自请求体；
 *  普通授权读取不加人工审批；越权与不存在对无权限方不可区分（404 掩蔽）；
 *  错误日志只记代码与路径，不记录查询词或正文。 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import type { KnowledgeService } from './service.js';
import { CARD_SCENARIO_FAMILIES, type CardScenarioFamily } from './safety.js';
import { TEMPLATE_MAX_BASE64_CHARS } from './service.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import type { LearningCaseRecord, LearningCaseSourceEvent, LearningCaseStatus, KnowledgeReleaseRecord } from './learning.js';
import type { SourceRegistration } from './sources/registry.js';
import type { ValidationReceiptV2 } from './validation-protocol.js';
import { identifier, type KnowledgeContext } from './schema.js';
import type { ClinicalReviewAuthority } from './learning/clinical-review.js';
import type { ReviewProjectScope } from './lens/review-detail.js';
import { isReviewPath, REVIEW_PURPOSES, type ReviewPath } from './review-delegation.js';
import type { ResolveClinicalGrant } from './learning/clinical-patterns.js';
import { operatorAcceptance } from './operator-acceptance.js';

// Independent bundles may each compile this module. Tag development-only authenticators
// across entry points without exposing a credential or relying on a module-local WeakSet.
const HEADER_ONLY = Symbol.for('ec.knowledge.headerOnly');
const TOKEN_FINGERPRINTS = Symbol.for('ec.knowledge.credentialFingerprints');
type AuthMetadata = { [HEADER_ONLY]?: true; [TOKEN_FINGERPRINTS]?: readonly string[] };
const tokenFingerprint = (token: string) => createHash('sha256').update(token).digest('hex');

export type KnowledgeAuthenticator = (request: IncomingMessage) => KnowledgePrincipal | Promise<KnowledgePrincipal>;

/** 默认身份适配：部署通道验证连接后转发主体断言（x-dsh-subject/org/region）。
 *  token 校验通道本身；主体断言的强度由控制面（上游认证方）负责——合同见 ADR-0004。 */
export function headerIdentityAuthenticator(options: { token?: string } = {}): KnowledgeAuthenticator {
  const expected = options.token === undefined ? undefined : `Bearer ${options.token}`;
  const headerValue = (request: IncomingMessage, name: string): string | undefined => {
    const value = request.headers[name];
    return typeof value === 'string' && value ? value : undefined;
  };
  const authenticate: KnowledgeAuthenticator = (request) => {
    if (process.env.NODE_ENV === 'production') throw new Error('KNOWLEDGE_AUTH_REQUIRED');
    if (expected !== undefined && request.headers.authorization !== expected) {
      throw new Error('KNOWLEDGE_AUTH_REQUIRED');
    }
    const subject = headerValue(request, 'x-dsh-subject');
    if (!subject || subject.length > 160) throw new Error('KNOWLEDGE_AUTH_SUBJECT_REQUIRED');
    const orgId = headerValue(request, 'x-dsh-org');
    const region = headerValue(request, 'x-dsh-region');
    // 主体种类来自同一转发头通道（x-dsh-kind，封闭词汇表；形状不符一律忽略）。
    // 该通道里 subject 本就是客户端声明并由服务端采信的同一信任级别——kind 头不构成越权升级；
    // 服务凭据通道（credentialAuthenticator）不读本头，种类仍只来自服务端映射（DSH-006）。
    // 没有它，operator/service 门控路由（验证泵、审计锚点等）在 header 通道拓扑下永远不可达。
    const kindHeader = headerValue(request, 'x-dsh-kind');
    const kind = kindHeader !== undefined && KNOWLEDGE_PRINCIPAL_KINDS.has(kindHeader) ? kindHeader : undefined;
    return {
      actorId: subject,
      ...(kind !== undefined ? { kind: kind as KnowledgePrincipal['kind'] } : {}),
      ...(orgId !== undefined ? { orgId } : {}),
      ...(region !== undefined ? { region } : {}),
    };
  };
  return Object.defineProperty(authenticate, HEADER_ONLY, { value: true });
}

/** header 通道可声明的主体种类（封闭词汇表；与主体 kind 的合法集合一致）。 */
const KNOWLEDGE_PRINCIPAL_KINDS = new Set(['operator', 'service', 'agent', 'validator', 'employee']);

/** 服务间凭据条目（DSH-006）：token → 固定主体的封闭映射。主体种类/身份完全来自此配置，
 *  连接转发头与请求体一律不参与——绝不信任客户端自报的 kind/actor/org。 */
export interface KnowledgeServiceCredential {
  token: string;
  principal: KnowledgePrincipal;
}

/** 服务间路由 authenticator（DSH-006/007）：Bearer token 精确匹配封闭凭据集，命中即返回
 *  配置的固定 principal；缺失/未命中一律 KNOWLEDGE_AUTH_REQUIRED（不泄露失败细节）。
 *  与 headerIdentityAuthenticator 分通道使用：员工通道 token 与服务凭据必须不同值
 *  （resolveHttpConfig 启动时强制），否则普通 token 会进入服务专属路由。 */
export function credentialAuthenticator(credentials: readonly KnowledgeServiceCredential[]): KnowledgeAuthenticator {
  const byToken = new Map<string, KnowledgePrincipal>();
  for (const credential of credentials) {
    if (!credential || typeof credential.token !== 'string' || !credential.token || !credential.principal) {
      throw new Error('KNOWLEDGE_CONFIG_INVALID:credential');
    }
    if (byToken.has(credential.token)) throw new Error('KNOWLEDGE_CONFIG_INVALID:credential-duplicate');
    const { principal } = credential;
    byToken.set(credential.token, Object.freeze({
      ...principal,
      ...(principal.pluginIds !== undefined ? { pluginIds: Object.freeze([...principal.pluginIds]) } : {}),
    }));
  }
  const authenticate: KnowledgeAuthenticator = (request) => {
    const header = request.headers.authorization;
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
    const principal = token !== undefined ? byToken.get(token) : undefined;
    if (!principal) throw new Error('KNOWLEDGE_AUTH_REQUIRED');
    return principal;
  };
  return Object.defineProperty(authenticate, TOKEN_FINGERPRINTS, {
    value: Object.freeze([...byToken.keys()].map(tokenFingerprint)),
  });
}

const NOT_FOUND_CODES = new Set([
  'KNOWLEDGE_NOT_FOUND',
  'PREFERENCE_NOT_FOUND',
  'PERSONAL_DRAFT_NOT_FOUND',
  'LEARNING_CASE_NOT_FOUND',
  'RELEASE_NOT_FOUND',
  'RELEASE_POINTER_MISSING',
  'RELEASE_ROLLBACK_TARGET_MISSING',
  // D05 B/R：不存在或跨租户掩蔽
  'KNOWLEDGE_BIND_NOT_FOUND',
  'KNOWLEDGE_BIND_RUN_NOT_FOUND',
  // v11 模板注册表 / 缺陷 b 项目枚举
  'TEMPLATE_VERSION_NOT_FOUND',
  // 控制面只读供数：项目没有可用档案（confirmed/draft 皆无）按不存在掩蔽
  'KNOWLEDGE_PROJECT_PROFILE_NOT_FOUND',
]);
const CONFLICT_CODES = new Set([
  'PREFERENCE_REVISION_STALE',
  'PERSONAL_DRAFT_REVISION_STALE',
  'LEARNING_PROPOSAL_CONFLICT',
  'LEARNING_CASE_EVENT_CONFLICT',
  'LEARNING_CASE_STALE',
  'LEARNING_CASE_ALREADY_PROPOSED',
  'RELEASE_ALREADY_WITHDRAWN',
  'RELEASE_WITHDRAW_CONFLICT',
  'RELEASE_ROLLBACK_TARGET_WITHDRAWN',
  'RELEASE_VERSION_STALE',
  'KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH',
  // D05 B/R：幂等冲突/版本漂移/未关联/插件不符；P-01 声明缺失
  'KNOWLEDGE_BIND_IDEMPOTENCY_CONFLICT',
  'KNOWLEDGE_BIND_STALE',
  'KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED',
  'KNOWLEDGE_BIND_PLUGIN_MISMATCH',
  'KNOWLEDGE_BIND_DECLARATION_REQUIRED',
  // D05 V（D23 实现；此处先按合同登记状态，避免被 knowledgeErrorStatus 静默降级为 400）
  'KNOWLEDGE_RECEIPT_EPOCH_MISMATCH',
  'KNOWLEDGE_RECEIPT_COVERAGE_EMPTY',
  'KNOWLEDGE_RECEIPT_REVISION_DRIFT',
  // FAL-10：区域无可信撤回水位/水位落后——读取已关闭，调用方必须按失败处理。
  'KNOWLEDGE_REGION_WATERMARK_UNTRUSTED',
]);
/** 403：跨 scope / 回执权限主体不符（D05：KNOWLEDGE_BIND_SCOPE_MISMATCH 等）。 */
const FORBIDDEN_CODES = new Set([
  'KNOWLEDGE_REVIEW_NOT_ALLOWED',
  'CLINICAL_DELIVERY_FORBIDDEN',
  'CLINICAL_PATTERN_FORBIDDEN',
  'CLINICAL_PATTERN_SCOPE_MISMATCH',
  'LEARNING_PROJECT_FORBIDDEN',
  // H04-01：发布/撤回/回滚/阶段推进是 operator 治理动作（无权限 = 403）。
  'RELEASE_AUTHORITY_REQUIRED',
  'RELEASE_POLICY_DENIED',
  'RELEASE_POLICY_MISSING',
  'RELEASE_POLICY_UNAPPROVED',
  'RELEASE_POLICY_EXPIRED',
  'KNOWLEDGE_BIND_SCOPE_MISMATCH',
  'KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH',
  'KNOWLEDGE_RECEIPT_PERMISSION_ABSENT',
  'KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH',
  'KNOWLEDGE_RECEIPT_ISSUE_NOT_ALLOWED',
  // H01-02：模板注册/固定无操作者角色 → 403。
  'TEMPLATE_FORBIDDEN',
  // REG-07：审计链治理面——主体种类不足以校验/落锚点/重设基线。
  'KNOWLEDGE_AUDIT_FORBIDDEN',
  'KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED',
  // KNW-10：验证镜头——名册未登记/租户不符/角色不符/未获本案授权/非候选修订，一律 403。
  'KNOWLEDGE_LENS_VIEWER_UNRESOLVED',
  'KNOWLEDGE_LENS_TENANT_MISMATCH',
  'KNOWLEDGE_LENS_ROLE_DENIED',
  'KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED',
  'KNOWLEDGE_LENS_NOT_CANDIDATE',
]);
/** 413：请求体/解码 payload 超限（H01-02 模板资产上限）。 */
const TOO_LARGE_CODES = new Set(['TEMPLATE_ASSET_TOO_LARGE', 'KNOWLEDGE_HTTP_BODY_TOO_LARGE']);
/** 410 Gone：绑定/回执权限过期。 */
const GONE_CODES = new Set(['KNOWLEDGE_BIND_EXPIRED', 'KNOWLEDGE_RECEIPT_PERMISSION_EXPIRED']);
/** 503：中心不可达（调用方必须失败关闭，不得回落本地库）；REG-07：库外审计锚点写不出/不可读/损坏/
 *  不属于本库/被清空或改写/本库落后于库外见证（服务此刻无法保证审计链的独立见证，调用方必须按失败处理，
 *  不得当成成功）。 */
const UNAVAILABLE_CODES = new Set([
  'KNOWLEDGE_BIND_SERVICE_UNAVAILABLE',
  'KNOWLEDGE_AUDIT_META_INVALID',
  'KNOWLEDGE_AUDIT_ANCHOR_UNWRITABLE',
  'KNOWLEDGE_AUDIT_ANCHOR_FILE_UNREADABLE',
  'KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN',
  'KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH',
  'KNOWLEDGE_AUDIT_ANCHOR_REPLAY',
  'KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED',
  'KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN',
]);
export function knowledgeErrorStatus(code: string): number {
  if (NOT_FOUND_CODES.has(code)) return 404;
  if (CONFLICT_CODES.has(code)) return 409;
  if (FORBIDDEN_CODES.has(code)) return 403;
  if (TOO_LARGE_CODES.has(code)) return 413;
  if (GONE_CODES.has(code)) return 410;
  if (UNAVAILABLE_CODES.has(code)) return 503;
  if (code === 'KNOWLEDGE_AUTH_REQUIRED' || code === 'KNOWLEDGE_AUTH_SUBJECT_REQUIRED') return 401;
  return 400;
}

/** KNW-10：按路由收窄的 403 映射——/lens/read 的主体种类闸按治理面语义回 403；
 *  /business-decision 对同一码的既有 400 合同不受影响。 */
const ROUTE_FORBIDDEN_CODES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['/lens/read', new Set(['KNOWLEDGE_VALIDATION_FORBIDDEN'])],
  // KNW-16：作用域提升是 operator 治理动作——主体种类不足按治理面语义回 403。
  ['/scope/promote', new Set(['KNOWLEDGE_VALIDATION_FORBIDDEN'])],
  // KNW-26：文控源登记是 operator/service 治理动作——主体种类不足按治理面语义回 403。
  ['/sources/register', new Set(['KNOWLEDGE_SOURCE_NOT_ALLOWED'])],
  // KNW-30：分诊决定登记是 operator/service 治理动作——主体种类不足按治理面语义回 403。
  ['/triage/decisions', new Set(['KNOWLEDGE_TRIAGE_NOT_ALLOWED'])],
  // KNW-19：taxonomy 登记是 operator/service 治理动作——主体种类不足按治理面语义回 403。
  ['/taxonomy/terms', new Set(['KNOWLEDGE_TAXONOMY_NOT_ALLOWED'])],
  // PRJ-05：项目档案更正是 operator 治理动作——主体种类不足按治理面语义回 403。
  ['/project-profile/corrections', new Set(['KNOWLEDGE_PROFILE_CORRECTION_NOT_ALLOWED'])],
  // PRJ-02/04：项目档案抽取登记是 operator/service 治理动作——主体种类不足按治理面语义回 403。
  ['/project-profile/registrations', new Set(['KNOWLEDGE_PROFILE_REGISTER_NOT_ALLOWED'])],
  // FAL-10：区域可信撤回水位是 operator/service 治理动作——主体种类不足按治理面语义回 403。
  ['/revocation/watermark', new Set(['KNOWLEDGE_VALIDATION_FORBIDDEN'])],
]);

/** 201：受控创建类路由（KNW-16 作用域提升另建新记录）。其余路由保持既有 200 合同。 */
const ROUTE_CREATED_CODES: ReadonlySet<string> = new Set(['/scope/promote']);

interface RouteCall {
  (service: KnowledgeService, principal: KnowledgePrincipal, body: Record<string, unknown>,
    options: KnowledgeServiceServerOptions, reviewScope?: ReviewProjectScope): unknown | Promise<unknown>;
}

/** 服务端从连接身份派生学习上下文的租户（orgId/region），拒绝请求体越权携带。 */
function contextFrom(principal: KnowledgePrincipal, body: Record<string, unknown>): KnowledgeContext {
  const raw = (body.context ?? {}) as Record<string, unknown>;
  const context: KnowledgeContext = {
    pluginId: String(raw.pluginId ?? ''),
    ...(typeof raw.projectId === 'string' ? { projectId: raw.projectId } : {}),
    ...(typeof raw.scenario === 'string' ? { scenario: raw.scenario } : {}),
    ...(typeof raw.edc === 'string' ? { edc: raw.edc } : {}),
    ...(typeof raw.locale === 'string' ? { locale: raw.locale } : {}),
    ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
    ...(principal.region !== undefined ? { region: principal.region } : {}),
  };
  if (raw.orgId !== undefined && raw.orgId !== principal.orgId) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
  if (raw.region !== undefined && raw.region !== principal.region) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
  return context;
}

export const CLINICAL_OPEN_ROUTE = '/learning/cases/open-clinical';
export const CLINICAL_PATTERNS_ROUTE = '/learning/clinical-patterns';

/** 普通个案兼容既有认证。显式插件范围是硬上限。装配项目授权后，缺少指定项目时
 * 不允许查全租户汇总。授权回调只接收认证主体和请求目标，不接收 body 权限字段。 */
function requireLearningProject(
  options: KnowledgeServiceServerOptions, principal: KnowledgePrincipal,
  path: string, pluginId: unknown, projectId: unknown,
): void {
  if (principal.pluginIds !== undefined && (!Array.isArray(principal.pluginIds) ||
      typeof pluginId !== 'string' || !principal.pluginIds.includes(pluginId)))
    throw new Error('LEARNING_PROJECT_FORBIDDEN');
  if (options.authorizeLearningProject === undefined) return;
  try {
    const { actorId, orgId, region, kind } = principal;
    for (const id of [actorId, orgId, region, pluginId, projectId]) identifier(id);
    const accepted: unknown = options.authorizeLearningProject(Object.freeze({
      actorId, kind: kind ?? 'agent', orgId: orgId!, region: region!,
      pluginId: pluginId as string, projectId: projectId as string, path,
    }));
    if (accepted === true) return;
    if (accepted instanceof Promise) void accepted.catch(() => undefined);
  } catch { /* 不回显授权服务异常 */ }
  throw new Error('LEARNING_PROJECT_FORBIDDEN');
}

// DVP 差异证明由受信宿主独立核验。模型可写的清单、摘要和 runId 均不能充当批准。
function requireDvpEvidence(
  options: KnowledgeServiceServerOptions, principal: KnowledgePrincipal,
  body: Record<string, unknown>, bytes: Buffer,
): void {
  try {
    const { actorId, kind, orgId, region } = principal;
    const { projectId } = body.context as KnowledgeContext;
    const { sourceCaseId, title, topics } = body.input as Record<string, unknown>;
    if (typeof title !== 'string' || !title.trim() || title.length > 200 || !Array.isArray(topics) ||
        !topics.length || topics.some(item => typeof item !== 'string' || !item.trim())) throw new Error();
    const sourceRunId = body.sourceRunId;
    if (kind !== 'operator' && kind !== 'service') throw new Error();
    identifier(sourceCaseId);
    identifier(sourceRunId);
    const accepted: unknown = options.verifyDvpCaptureEvidence?.(Object.freeze({
      actorId, kind, orgId: orgId!, region: region!, projectId: projectId!, pluginId: 'dm-dvp',
      sourceCaseId, sourceRunId, bodySha256: createHash('sha256').update(bytes).digest('hex'),
    }));
    if (accepted === true) return;
    if (accepted instanceof Promise) void accepted.catch(() => undefined);
  } catch { /* 统一拒绝，不返回见证目录内容或异常。 */ }
  throw new Error('KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED');
}

function patternRequest(body: Record<string, unknown>): Parameters<KnowledgeService['clinicalPatterns']>[1] {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(k => k !== 'pluginId' && k !== 'cases') ||
      !Array.isArray(body.cases) || !body.cases.length || body.cases.length > 200)
    throw new Error('CLINICAL_PATTERN_INPUT_INVALID');
  identifier(body.pluginId);
  const cases = body.cases.map(ref => {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref) ||
        Object.keys(ref).some(k => k !== 'projectId' && k !== 'caseId'))
      throw new Error('CLINICAL_PATTERN_INPUT_INVALID');
    identifier(ref.projectId);
    identifier(ref.caseId);
    return { projectId: ref.projectId as string, caseId: ref.caseId as string };
  });
  return { pluginId: body.pluginId, cases };
}

/** 临床线索投递只接受受管服务通道，不能从请求转发头或原始事件声明权限。
 *  两端都检查，以免控制面通用个案代理代普通用户套用服务凭据。 */
export function requireClinicalDelivery(
  principal: KnowledgePrincipal,
  context: KnowledgeContext,
  input: { sourceEvent: LearningCaseSourceEvent; hypothesisKey: string; category?: string },
): void {
  if (principal.kind !== 'service' || !principal.actorId?.trim() ||
      !principal.orgId?.trim() || !principal.region?.trim() ||
      context?.orgId !== principal.orgId || context.region !== principal.region ||
      typeof context.projectId !== 'string' || !context.projectId.trim() ||
      typeof context.pluginId !== 'string' || !Array.isArray(principal.pluginIds) ||
      !principal.pluginIds.includes(context.pluginId) ||
      !input.sourceEvent?.semantics?.clinical || input.hypothesisKey !== 'PENDING_ANALYSIS' ||
      input.category !== undefined) throw new Error('CLINICAL_DELIVERY_FORBIDDEN');
}

/** 普通个案列表和处置接口只需提供状态及来源标识。原始定位仅留在授权知识服务内。 */
export function projectLearningCase(record: LearningCaseRecord): LearningCaseRecord {
  if (!record.sourceEvent?.semantics?.clinical) return record;
  const { semantics, payloadVersion, ...sourceEvent } = record.sourceEvent;
  return { ...record, sourceEvent };
}

/** 全部路由：1:1 对应 KnowledgeAccess 合同（access.ts）。 */
/** KNW-22：/binding/read 的消费身份透传——body 里带 consumer 才传；必须是对象且三个字段为非空字符串。 */
function readPinnedConsumer(value: unknown): { subject: string; role: string; purpose: string } {
  const raw = value as Record<string, unknown>;
  if (
    !raw || typeof raw !== 'object' || Array.isArray(raw) ||
    typeof raw.subject !== 'string' || !raw.subject.trim() ||
    typeof raw.role !== 'string' || !raw.role.trim() ||
    typeof raw.purpose !== 'string' || !raw.purpose.trim()
  )
    throw new Error('KNOWLEDGE_CONSUMER_INVALID');
  return { subject: raw.subject, role: raw.role, purpose: raw.purpose };
}

/** KNW-13：运行使用账的范围维度（场景/EDC 族/用途）——只采信非空字符串，
 *  缺观测就不写该键（读回按 UNKNOWN），服务不按默认值补齐。 */
function usageScopeFrom(value: unknown): { scenarioId?: string; edcFamily?: string; purpose?: string } | undefined {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const text = (key: string): string | undefined =>
    typeof raw[key] === 'string' && (raw[key] as string).trim() !== '' ? (raw[key] as string) : undefined;
  const scenarioId = text('scenarioId');
  const edcFamily = text('edcFamily');
  const purpose = text('purpose');
  if (scenarioId === undefined && edcFamily === undefined && purpose === undefined) return undefined;
  return {
    ...(scenarioId !== undefined ? { scenarioId } : {}),
    ...(edcFamily !== undefined ? { edcFamily } : {}),
    ...(purpose !== undefined ? { purpose } : {}),
  };
}

const ROUTES: Record<string, RouteCall> = {
  [CLINICAL_PATTERNS_ROUTE]: (service, principal, body, options) => {
    const input = patternRequest(body);

    return service.clinicalPatterns(principal, input, request => {
      try {
        const grant = options.resolveClinicalGrant?.(request);
        if (grant instanceof Promise) void grant.catch(() => undefined);
        else if (grant?.authorized === true) return grant;
      } catch { /* 授权查询异常与拒绝同形，不暴露身份、血缘或内部错误。 */ }
      throw new Error('CLINICAL_PATTERN_FORBIDDEN');
    });
  },
  '/learning/capture-safe': (service, principal, body) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED');
    const raw = body.context;
    if (Object.keys(body).some(key => !['context', 'input', 'sourceRunId'].includes(key)) ||
        ('sourceRunId' in body && (typeof body.sourceRunId !== 'string' || !body.sourceRunId.trim() ||
          (raw as KnowledgeContext | undefined)?.pluginId !== 'dm-dvp')) ||
        !raw || typeof raw !== 'object' || Array.isArray(raw) ||
        Object.keys(raw).some(key => !['pluginId', 'orgId', 'region', 'projectId'].includes(key)))
      return { status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFE_SHAPE_INVALID' };
    return service.captureSafeAbstract(contextFrom(principal, body), body.input as Parameters<KnowledgeService['captureSafeAbstract']>[1],
      principal.actorId, body.sourceRunId as string | undefined);
  },
  '/preferences/get': (service, principal, body) =>
    service.preferencesGetMine(principal, typeof body.pluginId === 'string' ? { pluginId: body.pluginId } : {}),
  '/preferences/set': (service, principal, body) =>
    service.preferencesSetMine(principal, {
      key: String(body.key ?? ''),
      value: body.value,
      ...(typeof body.pluginId === 'string' ? { pluginId: body.pluginId } : {}),
      expectedRevision: Number(body.expectedRevision ?? 0),
    }),
  '/preferences/pause': (service, principal, body) =>
    service.preferencesPauseMine(principal, String(body.key ?? ''), typeof body.pluginId === 'string' ? body.pluginId : undefined),
  '/preferences/delete': (service, principal, body) =>
    service.preferencesDeleteMine(principal, String(body.key ?? ''), typeof body.pluginId === 'string' ? body.pluginId : undefined),
  '/preferences/for-run': (service, principal, body) => service.preferencesForRunBinding(principal, String(body.pluginId ?? '')),
  '/drafts/create': (service, principal, body) =>
    service.personalDraftCreate(principal, {
      ...(typeof body.pluginId === 'string' ? { pluginId: body.pluginId } : {}),
      title: String(body.title ?? ''),
      body: String(body.body ?? ''),
    }),
  '/drafts/list': (service, principal) => service.personalDraftsListMine(principal),
  '/drafts/update': (service, principal, body) =>
    service.personalDraftUpdateMine(principal, String(body.draftId ?? ''), Number(body.expectedRevision ?? 0), {
      ...(typeof body.title === 'string' ? { title: body.title } : {}),
      ...(typeof body.body === 'string' ? { body: body.body } : {}),
    }),
  '/drafts/delete': (service, principal, body) => service.personalDraftDeleteMine(principal, String(body.draftId ?? '')),
  '/learning/cases/open': (service, principal, body) => {
    const sourceEvent = body.sourceEvent as LearningCaseSourceEvent;
    if (sourceEvent?.semantics?.clinical !== undefined) throw new Error('CLINICAL_DELIVERY_FORBIDDEN');
    return service.learningCaseOpen(contextFrom(principal, body), {
      sourceEvent,
      hypothesisKey: String(body.hypothesisKey ?? ''),
      ...(typeof body.category === 'string' ? { category: body.category } : {}),
    });
  },
  [CLINICAL_OPEN_ROUTE]: (service, principal, body) => {
    const input = { sourceEvent: body.sourceEvent as LearningCaseSourceEvent, hypothesisKey: body.hypothesisKey as string };
    if (Object.keys(body).some(k => !['context', 'sourceEvent', 'hypothesisKey'].includes(k)))
      throw new Error('CLINICAL_DELIVERY_FORBIDDEN');
    requireClinicalDelivery(principal, body.context as KnowledgeContext, input);
    return service.learningCaseOpen(contextFrom(principal, body), input);
  },
  '/learning/cases/list': (service, principal, body) =>
    service.learningCases(contextFrom(principal, body), {
      ...(typeof body.status === 'string' ? { status: body.status as LearningCaseStatus } : {}),
      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
      // caseId 透传单条核验；非字符串（含 null）由 learningCases 按既有 KNOWLEDGE_ID_INVALID 拒绝。
      ...(body.caseId !== undefined ? { caseId: body.caseId as string } : {}),
    }).map(projectLearningCase),
  '/learning/cases/dispose': (service, principal, body) =>
    projectLearningCase(service.learningCaseDispose(
      contextFrom(principal, body),
      String(body.caseId ?? ''),
      body.disposition as 'NO_REUSABLE' | 'PENDING' | 'CONFLICT',
      typeof body.reason === 'string' ? body.reason : undefined,
      principal, body.expectedUpdatedAt as string | undefined,
    )),
  '/learning/cases/propose': (service, principal, body) =>
    service.proposeFromCase(contextFrom(principal, body), principal, {
      caseId: String(body.caseId ?? ''),
      contributionConfirmed: body.contributionConfirmed === true,
      idempotencyKey: String(body.idempotencyKey ?? ''),
      draft: (body.draft ?? {}) as Parameters<KnowledgeService['proposeFromCase']>[2]['draft'],
    }),
  '/usage/run': (service, principal, body) => {
    const scope = usageScopeFrom(body.scope);
    return service.recordRunKnowledgeUsage(principal, {
      runId: String(body.runId ?? ''),
      usages: Array.isArray(body.usages)
        ? (body.usages as Parameters<KnowledgeService['recordRunKnowledgeUsage']>[1]['usages'])
        : [],
      ...(scope !== undefined ? { scope } : {}),
    });
  },
  // v11 DVP 母本模板注册表（缺陷 c）。register/pin=操作者/控制面动作（员工通道，走普通 authenticator）；
  // latest/list=生成端只读取值。租户一律来自连接身份，请求体不参与。
  '/templates/register': (service, principal, body) =>
    service.templateRegister(principal, {
      pluginId: String(body.pluginId ?? ''),
      assetBase64: String(body.assetBase64 ?? ''),
      ...(typeof body.sha256 === 'string' ? { sha256: body.sha256 } : {}),
      ...(typeof body.sourceProject === 'string' ? { sourceProject: body.sourceProject } : {}),
      ...(typeof body.note === 'string' ? { note: body.note } : {}),
    }),
  '/templates/latest': (service, principal, body) =>
    service.templateLatest({ pluginId: String(body.pluginId ?? ''), orgId: principal.orgId, region: principal.region }),
  '/templates/list': (service, principal, body) =>
    service.templateList({ pluginId: String(body.pluginId ?? ''), orgId: principal.orgId, region: principal.region }),
  '/templates/pin': (service, principal, body) =>
    service.templatePin(principal, {
      pluginId: String(body.pluginId ?? ''),
      version: body.version === null ? null : Number(body.version),
    }),
  '/learning/cases/projects': (service, principal, body) =>
    service.learningCaseProjects(contextFrom(principal, body), {
      ...(typeof body.status === 'string' ? { status: body.status as LearningCaseStatus } : {}),
    }),
  // KT-3：规则级采用账（对账四元组）。只传标识与摘要，服务端另做引用校验。
  '/usage/rules': (service, principal, body) =>
    service.recordRunRuleUsage(principal, {
      runId: String(body.runId ?? ''),
      matrixDigest: String(body.matrixDigest ?? ''),
      rules: Array.isArray(body.rules)
        ? (body.rules as Parameters<KnowledgeService['recordRunRuleUsage']>[1]['rules'])
        : [],
    }),
  '/revalidation/request': (service, principal, body) =>
    service.requestRevalidation(contextFrom(principal, body), principal, {
      knowledgeId: String(body.knowledgeId ?? ''),
      ...(typeof body.revision === 'number' ? { revision: body.revision } : {}),
      reasonCode: body.reasonCode as Parameters<KnowledgeService['requestRevalidation']>[2]['reasonCode'],
      ...(typeof body.note === 'string' ? { note: body.note } : {}),
    }),
  '/revalidation/list': (service, principal, body) =>
    service.revalidationRequests(contextFrom(principal, body), {
      ...(typeof body.knowledgeId === 'string' ? { knowledgeId: body.knowledgeId } : {}),
      ...(typeof body.state === 'string' ? { state: body.state as 'OPEN' | 'DONE' } : {}),
    }),
  '/revalidation/resolve': (service, principal, body) => {
    service.resolveRevalidation(contextFrom(principal, body), String(body.requestId ?? ''), principal);
    return { ok: true };
  },
  '/releases/list': (service, principal, body) => {
    // 单读与列表复用同一内部 RPC：releaseId 与列表参数互斥，混合即拒（不猜意图）；
    // 空结果以 null 传输（JSON 不保留 undefined 键），客户端把 null 归还为 undefined。
    if (body.releaseId !== undefined) {
      if (typeof body.releaseId !== 'string' || body.pluginId !== undefined || body.state !== undefined || body.limit !== undefined || body.after !== undefined)
        throw new Error('RELEASE_LOOKUP_INPUT_MIXED');
      return service.getRelease(principal, body.releaseId) ?? null;
    }
    if (body.after !== undefined && (typeof body.after !== 'object' || body.after === null
      || !('createdAt' in body.after) || typeof body.after.createdAt !== 'string'
      || !('releaseId' in body.after) || typeof body.after.releaseId !== 'string')) {
      throw new Error('RELEASE_CURSOR_INVALID');
    }
    return service.releasesList(principal, {
      ...(body.after ? { after: { createdAt: body.after.createdAt, releaseId: body.after.releaseId } } : {}),
      pluginId: String(body.pluginId ?? ''),
      ...(typeof body.state === 'string' ? { state: body.state as KnowledgeReleaseRecord['state'] } : {}),
      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
    });
  },
  '/releases/publish': (service, principal, body) =>
    service.publishRelease(principal, {
      pluginId: String(body.pluginId ?? ''),
      audience: String(body.audience ?? ''),
      entries: (Array.isArray(body.entries) ? body.entries : []).map((entry) => {
        const raw = entry as Record<string, unknown>;
        return {
          knowledgeId: String(raw?.knowledgeId ?? ''),
          revision: Number(raw?.revision ?? 0),
          ...(typeof raw?.form === 'string' ? { form: raw.form as Parameters<KnowledgeService['publishRelease']>[1]['entries'][number]['form'] } : {}),
        };
      }),
      ...(typeof body.evalReportRef === 'string' ? { evalReportRef: body.evalReportRef } : {}),
      ...(typeof body.changeRef === 'string' ? { changeRef: body.changeRef } : {}),
      expectedVersion: Number(body.expectedVersion ?? 0),
    }),
  '/releases/withdraw': (service, principal, body) =>
    service.withdrawRelease(principal, String(body.releaseId ?? ''), String(body.reason ?? '')),
  '/releases/rollback': (service, principal, body) =>
    service.rollbackRelease(principal, {
      pluginId: String(body.pluginId ?? ''),
      expectedVersion: Number(body.expectedVersion ?? 0),
      ...(typeof body.toReleaseId === 'string' ? { toReleaseId: body.toReleaseId } : {}),
      reason: String(body.reason ?? ''),
    }),
  '/releases/pointer': (service, principal, body) => service.releasePointerInfo(principal, String(body.pluginId ?? '')),
  // H03-04 审核面：候选清单与操作者验收（服务凭据通道；员工 token 不可达）。
  '/review/candidates': (service, principal, body, _options, scope) =>
    service.reviewCandidates(principal, contextFrom(principal, body), {
      ...(typeof body.pluginId === 'string' ? { pluginId: body.pluginId } : {}),
      ...(typeof body.projectId === 'string' ? { projectId: body.projectId } : {}),
      ...(typeof body.candidateId === 'string' ? { candidateId: body.candidateId } : {}),
      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
    }, scope),
  '/review/candidates/detail': (service, principal, body, _options, scope) =>
    service.readReviewCandidate(principal, {
      knowledgeId: body.candidateId as string, revision: body.expectedRevision as number,
      projectId: contextFrom(principal, body).projectId!,
    }, scope),
  '/review/candidates/accept': (service, principal, body, _options, scope) =>
    service.acceptReviewCandidate(
      principal,
      contextFrom(principal, body),
      String(body.candidateId ?? ''),
      Number(body.expectedRevision ?? 0),
      scope,
    ),
  // 操作者证据验收：按调用方提交的规格与证据临时构建验证套件、执行、落回执；仅 operator 主体，
  // 请求体不得自报身份字段；套件随请求注册、验收后即注销，不绕过 requireApprovedValidators。
  '/acceptance/operator': (service, principal, body) => operatorAcceptance(service, principal, body),
  '/snapshot/resolve': (service, principal, body) => {
    const raw = body as Record<string, unknown>;
    const context: KnowledgeContext = {
      pluginId: String(raw.pluginId ?? ''),
      ...(typeof raw.projectId === 'string' ? { projectId: raw.projectId } : {}),
      ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
      ...(principal.region !== undefined ? { region: principal.region } : {}),
    };
    if (raw.orgId !== undefined && raw.orgId !== principal.orgId) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    if (raw.region !== undefined && raw.region !== principal.region) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    return service.readOnlySnapshot(context);
  },
  // D11 中心知识固定绑定（服务间路由，走服务凭据；不挂员工入口）。
  '/binding/bind': (service, principal, body) => {
    for (const key of ['orgId', 'region', 'actorId'] as const) {
      if (body[key] !== undefined) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    }
    return service.bindKnowledge(principal, {
      pluginId: String(body.pluginId ?? ''),
      projectId: String(body.projectId ?? ''),
      ...(typeof body.scenario === 'string' ? { scenario: body.scenario } : {}),
      ...(typeof body.edc === 'string' ? { edc: body.edc } : {}),
      ...(typeof body.locale === 'string' ? { locale: body.locale } : {}),
      appId: String(body.appId ?? ''),
      appVersion: String(body.appVersion ?? ''),
      releaseDigest: String(body.releaseDigest ?? ''),
      ...(typeof body.idempotencyKey === 'string' ? { idempotencyKey: body.idempotencyKey } : {}),
      ...(typeof body.requestedTtlSeconds === 'number' ? { requestedTtlSeconds: body.requestedTtlSeconds } : {}),
      ...(typeof body.expectedReleaseVersion === 'number' ? { expectedReleaseVersion: body.expectedReleaseVersion } : {}),
      ...(body.declaration === 'consumes' || body.declaration === 'declared-none' ? { declaration: body.declaration } : {}),
    });
  },
  '/binding/get': (service, principal, body) =>
    service.getBinding(principal, {
      bindId: String(body.bindId ?? ''),
      ...(typeof body.bindDigest === 'string' ? { bindDigest: body.bindDigest } : {}),
    }),
  '/binding/revalidate': (service, principal, body) =>
    service.revalidateBinding(principal, {
      bindId: String(body.bindId ?? ''),
      bindDigest: String(body.bindDigest ?? ''),
      ...(body.need === 'records' || body.need === 'digest-only' ? { need: body.need } : {}),
    }),
  '/binding/read': (service, principal, body) => {
    const raw = body as Record<string, unknown>;
    if (raw.orgId !== undefined && raw.orgId !== principal.orgId) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    if (raw.region !== undefined && raw.region !== principal.region) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    const context: KnowledgeContext = {
      pluginId: String(raw.pluginId ?? ''),
      ...(typeof raw.projectId === 'string' ? { projectId: raw.projectId } : {}),
      ...(typeof raw.scenario === 'string' ? { scenario: raw.scenario } : {}),
      ...(typeof raw.edc === 'string' ? { edc: raw.edc } : {}),
      ...(typeof raw.locale === 'string' ? { locale: raw.locale } : {}),
      ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
      ...(principal.region !== undefined ? { region: principal.region } : {}),
    };
    if (principal.pluginIds && !principal.pluginIds.includes(context.pluginId)) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    const families = raw.scenarioFamilies;
    if (families !== undefined && (!Array.isArray(families) || !families.length ||
        !families.every(value => CARD_SCENARIO_FAMILIES.includes(value)))) throw new Error('KNOWLEDGE_REQUEST_INVALID');
    return service.readPinned(context, {
      runId: String(raw.runId ?? ''),
      pluginId: String(raw.pluginId ?? ''),
      ...(typeof raw.projectId === 'string' ? { projectId: raw.projectId } : {}),
      ...(typeof raw.scenario === 'string' ? { scenario: raw.scenario } : {}),
      ...(typeof raw.query === 'string' ? { query: raw.query } : {}),
      ...(raw.consumer !== undefined ? { consumer: readPinnedConsumer(raw.consumer) } : {}),
      ...(Array.isArray(raw.topics) ? { topics: raw.topics as string[] } : {}),
      ...(typeof raw.offset === 'number' ? { offset: raw.offset } : {}),
      ...(typeof raw.limit === 'number' ? { limit: raw.limit } : {}),
    }, {
      ...(families !== undefined ? { scenarioFamilies: families as CardScenarioFamily[] } : {}),
      ...(typeof raw.query === 'string' ? { query: raw.query } : {}),
      ...(Array.isArray(raw.topics) ? { topics: raw.topics as string[] } : {}),
      ...(typeof raw.offset === 'number' ? { offset: raw.offset } : {}),
      ...(typeof raw.limit === 'number' ? { limit: raw.limit } : {}),
    });
  },
  // D23 独立验证（V 族，服务间通道）：主体种类与身份来自身份连接，请求体不得自报 kind/org/region。
  '/receipt/issue': (service, principal, body) => {
    for (const key of ['orgId', 'region', 'actorId', 'kind'] as const) {
      if (body[key] !== undefined) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    }
    return service.issueValidationRequest(principal, {
      pluginId: String(body.pluginId ?? ''),
      ...(typeof body.projectId === 'string' ? { projectId: body.projectId } : {}),
      knowledgeId: String(body.knowledgeId ?? ''),
      revision: Number(body.revision ?? 0),
      validatorId: String(body.validatorId ?? ''),
      executionEpoch: Number(body.executionEpoch ?? 0),
      executorId: String(body.executorId ?? ''),
    });
  },
  '/receipt/apply': (service, principal, body) => {
    for (const key of ['orgId', 'region', 'actorId', 'kind'] as const) {
      if (body[key] !== undefined) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    }
    return service.applyValidationReceipt(principal, {
      requestId: String(body.requestId ?? ''),
      executionEpoch: Number(body.executionEpoch ?? 0),
      permissionId: String(body.permissionId ?? ''),
      receipt: body.receipt as ValidationReceiptV2,
    });
  },
  '/receipt/outcome': (service, principal, body) =>
    service.queryValidationOutcome(principal, {
      pluginId: String(body.pluginId ?? ''),
      knowledgeId: String(body.knowledgeId ?? ''),
      ...(typeof body.revision === 'number' ? { revision: body.revision } : {}),
    }),
  // 候选自动验证：台账查询与有界泵（仅 operator/service，员工面不可达）。
  '/validation/tasks': (service, principal, body) =>
    service.validationTasks(principal, {
      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
    }),
  '/validation/tasks/drain': (service, principal, body) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_VALIDATION_FORBIDDEN');
    return service.drainValidationTasks({
      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
      ...(typeof body.executorId === 'string' ? { executorId: body.executorId } : {}),
      ...(typeof body.leaseTtlMs === 'number' ? { leaseTtlMs: body.leaseTtlMs } : {}),
      ...(typeof body.maxAttempts === 'number' ? { maxAttempts: body.maxAttempts } : {}),
    });
  },
  // KNW-11：业务裁定通道——只有 operator 可发起；具名负责人本人由服务内负责人名单再核。
  '/business-decision': (service, principal, body) => {
    if ((principal.kind ?? '') !== 'operator') throw new Error('KNOWLEDGE_VALIDATION_FORBIDDEN');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('KNOWLEDGE_BUSINESS_DECISION_INVALID');
    return service.decideBusinessActivation(principal, body as unknown as Parameters<KnowledgeService['decideBusinessActivation']>[1]);
  },
  // KNW-10：验证镜头读取——只有 operator 可发起；查看者角色与本案授权由注入的名册端口再核。
  '/lens/read': (service, principal, body) => {
    if ((principal.kind ?? '') !== 'operator') throw new Error('KNOWLEDGE_VALIDATION_FORBIDDEN');
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.knowledgeId !== 'string' || !body.knowledgeId.trim())
      throw new Error('KNOWLEDGE_LENS_REQUEST_INVALID');
    return service.readCandidate(principal, {
      knowledgeId: body.knowledgeId,
      ...(typeof body.revision === 'number' ? { revision: body.revision } : {}),
    });
  },
  // KNW-16：shared/project 范围受控写入口——operator 治理动作；主体与租户来自连接身份，
  // 请求体不得自报；另建新 ID 落候选，原记录一字不改。
  '/scope/promote': (service, principal, body) => {
    if ((principal.kind ?? '') !== 'operator') throw new Error('KNOWLEDGE_VALIDATION_FORBIDDEN');
    if (
      !body || typeof body !== 'object' || Array.isArray(body) ||
      typeof body.knowledgeId !== 'string' || !body.knowledgeId.trim() ||
      !Number.isSafeInteger(body.revision) || (body.revision as number) < 1 ||
      !body.target || typeof body.target !== 'object' || Array.isArray(body.target) ||
      typeof body.idempotencyKey !== 'string' || !body.idempotencyKey.trim() ||
      !body.authorization || typeof body.authorization !== 'object' || Array.isArray(body.authorization)
    )
      throw new Error('KNOWLEDGE_PROMOTION_REQUEST_INVALID');
    return service.promoteScope(principal, body as unknown as Parameters<KnowledgeService['promoteScope']>[1]);
  },
  // KNW-26：文控源登记入口——operator/service 治理动作（员工通道）；actor 取连接身份，
  // 请求体不得自报。显式给 sourceId+revision 且来源已有历史修订时，registry 触发 SOURCE_CHANGED 影响。
  '/sources/register': (service, principal, body) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_SOURCE_NOT_ALLOWED');
    if (
      !body || typeof body !== 'object' || Array.isArray(body) ||
      typeof body.sourceId !== 'string' || !body.sourceId.trim() ||
      !Number.isSafeInteger(body.revision) || (body.revision as number) < 1 ||
      typeof body.category !== 'string' || !body.category.trim() ||
      typeof body.authority !== 'string' || !body.authority.trim() ||
      typeof body.owner !== 'string' || !body.owner.trim() ||
      !body.locator || typeof body.locator !== 'object' || Array.isArray(body.locator) ||
      !body.rights || typeof body.rights !== 'object' || Array.isArray(body.rights) ||
      (body.bodyClass !== 'generic' && body.bodyClass !== 'project') ||
      typeof body.shared !== 'boolean'
    )
      throw new Error('KNOWLEDGE_SOURCE_INPUT_INVALID');
    return service.registerKnowledgeSource({
      source: body as unknown as SourceRegistration,
      actor: principal.actorId,
    });
  },
  // KNW-30：分诊决定登记——operator/service 治理动作；决定形状与授权/计划清单在服务端校验，
  // 闸门拒绝按 KNOWLEDGE_TRIAGE_REJECTED:<门码> 稳定返回，不落库。
  '/triage/decisions': (service, principal, body) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_TRIAGE_NOT_ALLOWED');
    const decision = body.decision as Record<string, unknown> | undefined;
    const decidedBy = decision?.decidedBy as Record<string, unknown> | undefined;
    const isStringList = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((item) => typeof item === 'string');
    if (
      !decision || typeof decision !== 'object' || Array.isArray(decision) ||
      typeof decision.caseId !== 'string' || !decision.caseId.trim() ||
      typeof decision.category !== 'string' || !decision.category.trim() ||
      typeof decision.planId !== 'string' || !decision.planId.trim() ||
      typeof decision.at !== 'string' || !decision.at.trim() ||
      !isStringList(decision.reasons) ||
      !decidedBy || typeof decidedBy !== 'object' || Array.isArray(decidedBy) ||
      typeof decidedBy.subject !== 'string' || !decidedBy.subject.trim() ||
      typeof decidedBy.independent !== 'boolean' ||
      !isStringList(body.authorizedSubjects) || !isStringList(body.approvedPlanIds) ||
      (body.adoption !== undefined && (typeof body.adoption !== 'object' || Array.isArray(body.adoption)))
    )
      throw new Error('KNOWLEDGE_TRIAGE_INPUT_INVALID');
    return service.recordTriageDecision({
      decision: decision as unknown as Parameters<KnowledgeService['recordTriageDecision']>[0]['decision'],
      authorizedSubjects: body.authorizedSubjects as string[],
      approvedPlanIds: body.approvedPlanIds as string[],
      ...(body.adoption !== undefined
        ? { adoption: body.adoption as Parameters<KnowledgeService['recordTriageDecision']>[0]['adoption'] }
        : {}),
    });
  },
  // REG-07：审计链校验/锚点/重设基线/导出——治理面，此前四个服务方法没有任何生产调用入口。
  //  校验、落锚点、导出：operator 或 service；重设基线：仅 operator（人工治理动作，服务身份不得自我批准
  //  把「库被回滚」的截断事实追认为无问题）。
  '/audit/verify': (service, principal) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_AUDIT_FORBIDDEN');
    return service.verifyAuditChain();
  },
  '/audit/anchor': (service, principal, body) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_AUDIT_FORBIDDEN');
    return service.recordAuditAnchor(String(body.reason ?? ''));
  },
  '/audit/anchor/rebaseline': (service, principal, body) => {
    if (principal.kind !== 'operator') throw new Error('KNOWLEDGE_AUDIT_FORBIDDEN');
    return service.auditAnchorRebaseline(String(body.reason ?? ''), String(body.ticket ?? ''));
  },
  '/audit/export': (service, principal, body) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_AUDIT_FORBIDDEN');
    return service.auditExport({
      ...(typeof body.afterSequence === 'number' ? { afterSequence: body.afterSequence } : {}),
      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
    });
  },
  // 控制面只读供数：运行知识引用 / 覆盖矩阵 / 项目档案。只读路由，不挂服务间凭据——
  // 覆盖矩阵按转发头主体做租户收窄；体不合法一律 400，档案缺失按不存在掩蔽（404）。
  '/citations': (service, principal, body) => {
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.runId !== 'string' || !body.runId.trim())
      throw new Error('KNOWLEDGE_CITATIONS_REQUEST_INVALID');
    return { items: service.runCitationFacts(body.runId, principal) };
  },
  '/coverage-facts': (service, principal, body) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('KNOWLEDGE_COVERAGE_FACTS_REQUEST_INVALID');
    if (
      body.pluginIds !== undefined &&
      (!Array.isArray(body.pluginIds) || body.pluginIds.some((id) => typeof id !== 'string'))
    )
      throw new Error('KNOWLEDGE_COVERAGE_FACTS_REQUEST_INVALID');
    const filter = Array.isArray(body.pluginIds) ? { pluginIds: body.pluginIds as string[] } : {};
    return service.coverageFacts(principal, filter);
  },
  '/project-profile': (service, principal, body) => {
    void principal;
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.projectId !== 'string' || !body.projectId.trim())
      throw new Error('KNOWLEDGE_PROJECT_PROFILE_REQUEST_INVALID');
    const profile = service.projectProfile(body.projectId);
    if (profile === undefined) throw new Error('KNOWLEDGE_PROJECT_PROFILE_NOT_FOUND');
    return profile;
  },
  // KNW-19：taxonomy 术语登记——operator/service 治理动作；术语形状与别名归一冲突由 terms.ts 校验。
  '/taxonomy/terms': (service, principal, body) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_TAXONOMY_NOT_ALLOWED');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('KNOWLEDGE_TAXONOMY_TERM_INVALID');
    return service.registerTaxonomyTerm(principal, body as unknown as Parameters<KnowledgeService['registerTaxonomyTerm']>[1]);
  },
  // PRJ-05：项目档案人工更正——operator 治理动作；actor 取连接身份，请求体不得自报。
  '/project-profile/corrections': (service, principal, body) => {
    if (principal.kind !== 'operator') throw new Error('KNOWLEDGE_PROFILE_CORRECTION_NOT_ALLOWED');
    if (
      !body || typeof body !== 'object' || Array.isArray(body) ||
      typeof body.projectId !== 'string' || !body.projectId.trim() ||
      !Number.isSafeInteger(body.baseRevision) || (body.baseRevision as number) < 1 ||
      typeof body.field !== 'string' || !body.field.trim() ||
      typeof body.value !== 'string' || !body.value.trim() ||
      typeof body.reason !== 'string' || !body.reason.trim() ||
      !Array.isArray(body.evidence) || body.evidence.length === 0 ||
      body.evidence.some((item) => !item || typeof item !== 'object' || Array.isArray(item)) ||
      body.actor !== undefined
    )
      throw new Error('KNOWLEDGE_PROFILE_CORRECTION_INVALID');
    return service.correctProjectProfile(principal, {
      projectId: body.projectId,
      baseRevision: body.baseRevision as number,
      field: body.field as Parameters<KnowledgeService['correctProjectProfile']>[1]['field'],
      value: body.value,
      evidence: body.evidence as Parameters<KnowledgeService['correctProjectProfile']>[1]['evidence'],
      reason: body.reason,
    });
  },
  // FAL-10：区域可信撤回水位登记——operator/service 治理动作；主体来自连接身份，不入请求体。
  '/revocation/watermark': (service, principal, body) =>
    service.recordRevocationWatermark(principal, {
      orgId: String(body.orgId ?? ''),
      region: String(body.region ?? ''),
      watermark: Number(body.watermark),
    }),
  // PRJ-02/04：项目档案抽取登记——operator/service 治理动作；actor 取连接身份，请求体不得自报。
  '/project-profile/registrations': (service, principal, body) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_PROFILE_REGISTER_NOT_ALLOWED');
    if (
      !body || typeof body !== 'object' || Array.isArray(body) ||
      typeof body.projectId !== 'string' || !body.projectId.trim() ||
      typeof body.inputDigest !== 'string' || !/^[a-f0-9]{64}$/.test(body.inputDigest) ||
      typeof body.protocolVersion !== 'string' || !body.protocolVersion.trim() ||
      typeof body.alsVersion !== 'string' || !body.alsVersion.trim() ||
      body.document === null || typeof body.document !== 'object' || Array.isArray(body.document) ||
      body.actor !== undefined
    )
      throw new Error('KNOWLEDGE_PROFILE_REGISTER_INVALID');
    return service.registerProfileExtraction(principal, {
      projectId: body.projectId,
      inputDigest: body.inputDigest,
      protocolVersion: body.protocolVersion,
      alsVersion: body.alsVersion,
      document: body.document as Parameters<KnowledgeService['registerProfileExtraction']>[1]['document'],
    });
  },
};

export interface KnowledgeServiceServerOptions {
  service: KnowledgeService;
  authenticator: KnowledgeAuthenticator;
  /** 服务间路由（/binding/*、/snapshot/resolve、发布写操作）的独立凭据。
   *  配置后这些路由只接受服务身份，员工/模型入口的 token 不再可用（D05 §2.3 分权）。
   *  未配置 = 本地开发模式：服务路由回落到同一 authenticator（D05 §4 的显式开发态）。 */
  serviceAuthenticator?: KnowledgeAuthenticator;
  /** 只由可信宿主配置。临床归纳缺省关闭，服务通道的 operator 还须逐项取得证据。 */
  resolveClinicalGrant?: ResolveClinicalGrant;
  /** 仅安装端可提供的在岗核对，不能用签名服务令牌或项目成员资格替代。 */
  clinicalReviewAuthority?: ClinicalReviewAuthority;
  /** 可选二次授权，适用于个案、受控捕获与临床归纳。同步，显式 true 才准入。
   * 宿主必须先验证连接身份，转发头必须由受信上游覆写。 */
  authorizeLearningProject?: (request: Readonly<{
    actorId: string; kind: NonNullable<KnowledgePrincipal['kind']>; orgId: string; region: string;
    pluginId: string; projectId: string; path: string;
  }>) => boolean;
  /** DVP 专用，生产缺省关闭。仅受信宿主可对独立差异登记进行核对，必须核验已交付母本、
   * 本次输出、非空差异和分类归因，并将授权绑定以下全部字段及已签名请求原文摘要。 */
  verifyDvpCaptureEvidence?: (request: Readonly<{
    actorId: string; kind: 'operator' | 'service'; orgId: string; region: string; pluginId: 'dm-dvp';
    projectId: string; sourceCaseId: string; sourceRunId: string; bodySha256: string;
  }>) => boolean;
  /** /snapshot/resolve 的只读文件口是否可用。缺省：仅在未配置 serviceAuthenticator（开发态）时开启；
   *  企业态默认关闭——鉴权或绑定失败绝不回落到本地文件快照。 */
  allowLocalSnapshot?: boolean;
  /** 请求体上限（字节）。默认 1MB。 */
  maxBodyBytes?: number;
  /** /templates/register 专用的放宽上限（字节）：母本工作簿经 base64 上行，默认 32MB。
   *  只放宽该路由，其余路由仍受 maxBodyBytes 约束。 */
  templateMaxBodyBytes?: number;
  /** IDN-06：服务凭据通道的验签信任配置。配置后，服务间路由必须携带可验证的服务凭据表现
   *  （`x-dsh-service-presentation` JSON + `x-dsh-purpose`），按受众/用途/有效期/委托逐个核对；
   *  未配置 = 开发态，仍只靠 serviceAuthenticator（与既有行为一致）。 */
  serviceTrust?: KnowledgeServiceTrust;
  /** 生产服务通道必须由安装代码验证签名，覆盖原始表现、用途、HTTP 方法、路径、请求体摘要和认证主体。
   * 不接受仅凭签名头存在的断言。验签失败、异常、异步结果均拒绝。 */
  verifyServiceSignature?: (input: Readonly<{
    presentation: string; signature: string; purpose: string; path: string; method: 'POST';
    bodySha256: string; actorId: string; kind: NonNullable<KnowledgePrincipal['kind']>;
  }>) => boolean;
  /** 可选验签器：生产接线可注入 identity 包的 verifyServicePresentation；缺省用本文件内
   *  shape 相同的同语义内核（知识包不依赖 identity 包）。 */
  servicePresentationVerifier?: KnowledgeServicePresentationVerifier;
  /** IDN-04：服务间调用的授权决策记录口。每次带凭据表现的调用（接受与拒绝）都以同一决策号
   *  回调一次；部署据此把知识侧审计与控制面审计对到同一次判定。 */
  serviceDecisionSink?: (decision: KnowledgeServiceDecisionRecord) => void;
}

/** IDN-04 的知识侧授权决策记录：决策号与控制面同公式，两侧可对账。 */
export interface KnowledgeServiceDecisionRecord {
  decisionId: string;
  accepted: boolean;
  subjectService: string;
  purpose: string;
  at: string;
  code?: string;
}

/** 服务调用方身份表现：签名已由上游网关校验，本层只核对声明内容（IDN-06）。 */
export interface KnowledgeServicePresentation {
  subjectService: string;
  audience: string;
  keyId: string;
  purposes: readonly string[];
  notBefore: string;
  notAfter: string;
  delegation: { subject: string; kind: 'operator' | 'service'; projectId?: string } | null;
}

/** 本服务接受的信任配置：可信上游、期望受众、可服务的用途。 */
export interface KnowledgeServiceTrust {
  trustedUpstreams: readonly string[];
  audience: string;
  acceptedPurposes: readonly string[];
}

/** 验签器签名面：与 identity 的 verifyServicePresentation 同形，便于直接注入。 */
export type KnowledgeServicePresentationVerifier = (input: {
  presentation: KnowledgeServicePresentation;
  trust: KnowledgeServiceTrust;
  request: { purpose: string; at: string };
}) => { accepted: boolean; code?: string };

/** IDN-06 的验签内核：逐项核对可信上游、受众、用途授权/接受、有效期与委托主体，失败给拒绝码。
 *  签名本身假定由上游已校验；这里只做声明内容判定，不做 I/O。 */
/** 从请求头解析服务凭据表现：JSON 体形状不符或关键字段缺失即返回 null（按拒绝处理）。
 *  签名头必须非空——没有签名声明就不是「签名已被上游校验」的凭据。 */
function parseServicePresentation(
  request: IncomingMessage,
): { presentation: KnowledgeServicePresentation; purpose: string } | null {
  const raw = request.headers['x-dsh-service-presentation'];
  const purpose = request.headers['x-dsh-purpose'];
  const signature = request.headers['x-dsh-service-signature'];
  if (typeof raw !== 'string' || typeof purpose !== 'string' || purpose.trim() === '') return null;
  if (typeof signature !== 'string' || signature.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const candidate = parsed as Record<string, unknown>;
  const delegation = candidate.delegation;
  const delegationValid = delegation === null || (
    typeof delegation === 'object' && delegation !== null &&
    typeof (delegation as Record<string, unknown>).subject === 'string' &&
    ((delegation as Record<string, unknown>).kind === 'operator' || (delegation as Record<string, unknown>).kind === 'service')
  );
  if (
    typeof candidate.subjectService !== 'string' ||
    typeof candidate.audience !== 'string' ||
    typeof candidate.keyId !== 'string' ||
    !Array.isArray(candidate.purposes) || candidate.purposes.some((item) => typeof item !== 'string') ||
    typeof candidate.notBefore !== 'string' ||
    typeof candidate.notAfter !== 'string' ||
    !delegationValid
  ) {
    return null;
  }
  return { presentation: candidate as unknown as KnowledgeServicePresentation, purpose };
}

/** IDN-04：授权决策号。与控制面 identity/service-presentation 的 serviceCallDecisionIdOf 同一
 *  公式（主体服务、受众、用途、时刻、委托主体/种类/项目，排序后逐行 sha256），两侧同值。
 *  纯函数，不读时钟。 */
export function knowledgeServiceDecisionIdOf(input: {
  presentation: KnowledgeServicePresentation;
  request: { purpose: string; at: string };
}): string {
  const lines = [
    `subject:${input.presentation.subjectService}`,
    `audience:${input.presentation.audience}`,
    `purpose:${input.request.purpose}`,
    `at:${input.request.at}`,
    `delegation:${input.presentation.delegation?.subject ?? ''}`,
    `delegationKind:${input.presentation.delegation?.kind ?? ''}`,
    `project:${input.presentation.delegation?.projectId ?? ''}`,
  ].sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** 服务间路由的验签前置：配置 serviceTrust 后调用方必须带可核对的服务凭据表现；
 *  返回 undefined 表示放行，否则返回拒绝码（HTTP 403）。两条路都把决策记录交给
 *  serviceDecisionSink（IDN-04），使知识侧审计带上与控制面相同的授权决策号。 */
export function servicePresentationDenial(
  options: KnowledgeServiceServerOptions,
  request: IncomingMessage,
  at: string,
): { denial?: string; decisionId?: string } {
  const parsed = parseServicePresentation(request);
  if (parsed === null) return { denial: 'SERVICE_PRESENTATION_MISSING' };
  const verifier = options.servicePresentationVerifier ?? verifyKnowledgeServicePresentation;
  const verdict = verifier({
    presentation: parsed.presentation,
    trust: options.serviceTrust as KnowledgeServiceTrust,
    request: { purpose: parsed.purpose, at },
  });
  const decisionId = knowledgeServiceDecisionIdOf({
    presentation: parsed.presentation,
    request: { purpose: parsed.purpose, at },
  });
  options.serviceDecisionSink?.({
    decisionId,
    accepted: verdict.accepted,
    subjectService: parsed.presentation.subjectService,
    purpose: parsed.purpose,
    at,
    ...(verdict.accepted ? {} : { code: verdict.code ?? 'SERVICE_PRESENTATION_DENIED' }),
  });
  return verdict.accepted ? { decisionId } : { denial: verdict.code ?? 'SERVICE_PRESENTATION_DENIED', decisionId };
}

export function verifyKnowledgeServicePresentation(input: {
  presentation: KnowledgeServicePresentation;
  trust: KnowledgeServiceTrust;
  request: { purpose: string; at: string };
}): { accepted: boolean; code?: string } {
  const { presentation, trust, request } = input;
  if (!trust.trustedUpstreams.includes(presentation.subjectService)) return { accepted: false, code: 'SERVICE_SUBJECT_UNTRUSTED' };
  if (presentation.audience !== trust.audience) return { accepted: false, code: 'SERVICE_AUDIENCE_MISMATCH' };
  if (!presentation.purposes.includes(request.purpose)) return { accepted: false, code: 'SERVICE_PURPOSE_NOT_GRANTED' };
  if (!trust.acceptedPurposes.includes(request.purpose)) return { accepted: false, code: 'SERVICE_PURPOSE_NOT_ACCEPTED' };
  const at = Date.parse(request.at);
  const notBefore = Date.parse(presentation.notBefore);
  const notAfter = Date.parse(presentation.notAfter);
  if (!Number.isFinite(at) || !Number.isFinite(notBefore) || !Number.isFinite(notAfter) || at < notBefore || at > notAfter) {
    return { accepted: false, code: 'SERVICE_TIME_INVALID' };
  }
  if (presentation.delegation === null || presentation.delegation.subject.trim().length === 0) {
    return { accepted: false, code: 'SERVICE_DELEGATION_SUBJECT_MISSING' };
  }
  return { accepted: true };
}

/** 服务间路由：绑定/回执/发布写操作。员工/模型入口不得挂这些路径（D05 §2.3）。
 *  导出给 HTTP 客户端（HttpKnowledgeAccess）做凭据路由：这些路径使用服务凭据而非员工 token。 */
export const SERVICE_ROUTES: ReadonlySet<string> = new Set([
  CLINICAL_OPEN_ROUTE,
  CLINICAL_PATTERNS_ROUTE,
  '/learning/capture-safe',
  '/usage/run',
  '/usage/rules',
  '/binding/bind',
  '/binding/get',
  '/binding/revalidate',
  '/binding/read',
  '/snapshot/resolve',
  '/releases/publish',
  '/releases/withdraw',
  '/releases/rollback',
  // H03-04 审核面：验收是操作者命令，走服务凭据（控制面代操作者调用）。
  ...Object.keys(REVIEW_PURPOSES),
  '/receipt/issue',
  '/receipt/apply',
  '/receipt/outcome',
  // REG-07：审计链治理面（校验/锚点/重设基线/导出）走服务凭据通道。
  '/audit/verify',
  '/audit/anchor',
  '/audit/anchor/rebaseline',
  '/audit/export',
  // H01-02：模板注册/固定=操作者/控制面动作，走服务凭据通道（员工 token 不得访问）。
  '/templates/register',
  '/templates/pin',
]);


/** 仅由安装代码提供，不从 Cordis JSON、模型或调用方声明中还原。 */
export type KnowledgeHttpSecurity = Pick<KnowledgeServiceServerOptions,
  'authenticator' | 'serviceAuthenticator' | 'authorizeLearningProject' | 'resolveClinicalGrant' | 'clinicalReviewAuthority' |
  'verifyDvpCaptureEvidence' | 'serviceTrust' | 'verifyServiceSignature' | 'servicePresentationVerifier' | 'serviceDecisionSink'>;

function assertProductionSecurity(security: KnowledgeHttpSecurity): void {
  const { authenticator: ordinary, serviceAuthenticator: service, serviceTrust: trust } = security;
  const fail = () => { throw new Error('KNOWLEDGE_CONFIG_INVALID:productionHttpSecurity'); };
  if (typeof ordinary !== 'function' || typeof service !== 'function' || ordinary === service ||
      (ordinary as AuthMetadata)[HEADER_ONLY] || (service as AuthMetadata)[HEADER_ONLY] ||
      typeof security.authorizeLearningProject !== 'function' || typeof security.verifyServiceSignature !== 'function' ||
      typeof trust?.audience !== 'string' || !trust.audience.trim() ||
      ![trust.trustedUpstreams, trust.acceptedPurposes].every(list =>
        Array.isArray(list) && list.length && list.every(item => typeof item === 'string' && item.trim()))) fail();
  const userTokens = (ordinary as AuthMetadata)[TOKEN_FINGERPRINTS];
  if (userTokens && (service as AuthMetadata)[TOKEN_FINGERPRINTS]?.some(t => userTokens.includes(t))) fail();
}

/** 生产启动在打开数据库之前执行。既有通道令牌仍然是前置条件，不能替代身份验证。 */
export function installedHttpSecurity(
  config: { token?: string; enforceReleasePolicy?: boolean; releasePolicy?: unknown },
  installed?: KnowledgeHttpSecurity,
  credentialChannel?: KnowledgeAuthenticator,
): KnowledgeHttpSecurity {
  const { token } = config;
  if (installed?.serviceAuthenticator && credentialChannel)
    throw new Error('KNOWLEDGE_CONFIG_INVALID:duplicateServiceAuthenticator');
  const security: KnowledgeHttpSecurity = {
    authenticator: installed?.authenticator ?? headerIdentityAuthenticator({ token }),
    serviceAuthenticator: installed?.serviceAuthenticator ?? credentialChannel,
    authorizeLearningProject: installed?.authorizeLearningProject,
    verifyDvpCaptureEvidence: installed?.verifyDvpCaptureEvidence,
    resolveClinicalGrant: installed?.resolveClinicalGrant,
    clinicalReviewAuthority: installed?.clinicalReviewAuthority,
    serviceTrust: installed?.serviceTrust,
    verifyServiceSignature: installed?.verifyServiceSignature,
    servicePresentationVerifier: installed?.servicePresentationVerifier,
    serviceDecisionSink: installed?.serviceDecisionSink,
  };
  if (process.env.NODE_ENV === 'production') {
    assertProductionSecurity(security);
    if (config.enforceReleasePolicy !== true || !config.releasePolicy)
      throw new Error('KNOWLEDGE_CONFIG_INVALID:productionReleasePolicy');
  }
  if (token !== undefined && installed?.authenticator) {
    const ordinary = security.authenticator;
    if ((security.serviceAuthenticator as AuthMetadata | undefined)?.[TOKEN_FINGERPRINTS]?.includes(tokenFingerprint(token)))
      throw new Error('KNOWLEDGE_CONFIG_INVALID:sharedChannelCredential');
    security.authenticator = request => {
      if (request.headers.authorization !== 'Bearer ' + token) throw new Error('KNOWLEDGE_AUTH_REQUIRED');
      return ordinary(request);
    };
  }
  return security;
}

function signedServiceRequest(
  options: KnowledgeServiceServerOptions, request: IncomingMessage, path: string, bytes: Buffer,
  principal: KnowledgePrincipal, at: string,
): boolean {
  const parsed = parseServicePresentation(request);
  if (!parsed || !principal.kind || !principal.actorId?.trim() || !options.serviceTrust ||
      !parsed.presentation.keyId.trim() || !verifyKnowledgeServicePresentation({
        presentation: parsed.presentation, trust: options.serviceTrust, request: { purpose: parsed.purpose, at },
      }).accepted) return false;
  if (path.startsWith('/learning/')) {
    const delegate = parsed.presentation.delegation;
    if (delegate?.kind !== principal.kind || delegate.subject !== principal.actorId) return false;
  }
  const accepted: unknown = options.verifyServiceSignature?.(Object.freeze({
    presentation: request.headers['x-dsh-service-presentation'] as string,
    signature: request.headers['x-dsh-service-signature'] as string,
    purpose: parsed.purpose, method: 'POST', path,
    bodySha256: createHash('sha256').update(bytes).digest('hex'),
    actorId: principal.actorId, kind: principal.kind,
  }));
  if (accepted instanceof Promise) void accepted.catch(() => undefined);
  return accepted === true;
}

// 审核服务令牌不能代行人签。验签后再按路径、当前操作人、委托项目及来源个案二次收窄。
function requestReviewScope(
  options: KnowledgeServiceServerOptions, principal: KnowledgePrincipal,
  request: IncomingMessage, path: ReviewPath, body: Record<string, unknown>,
): ReviewProjectScope {
  const single = path !== '/review/candidates';
  const permitted = single ? ['context', 'candidateId', 'expectedRevision'] :
    ['context', 'candidateId', 'limit', 'pluginId', 'projectId'];
  const context = body?.context as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !permitted.includes(key)) ||
      (context !== undefined && (!context || typeof context !== 'object' || Array.isArray(context) ||
        Object.keys(context).some(key => !['orgId', 'region', 'pluginId', 'projectId'].includes(key)))) ||
      ((single || body.candidateId !== undefined) && (typeof body.candidateId !== 'string' || !body.candidateId)) ||
      (single && !Number.isSafeInteger(body.expectedRevision))) throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
  if (path === '/review/candidates/detail' && (!options.serviceTrust || context?.pluginId !== 'review' ||
      typeof context.projectId !== 'string' || !context.projectId || context.orgId !== principal.orgId ||
      context.region !== principal.region || (body.expectedRevision as number) < 1))
    throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
  // 旧本地无服务信任的通道仅保留对非临床候选的既有能力。
  if (!options.serviceTrust) return () => false;
  const parsed = parseServicePresentation(request);
  const delegate = parsed?.presentation.delegation;
  if (!options.serviceAuthenticator || options.serviceAuthenticator === options.authenticator ||
      (options.serviceAuthenticator as AuthMetadata)[HEADER_ONLY] || principal.kind !== 'operator' ||
      parsed?.purpose !== REVIEW_PURPOSES[path] ||
      delegate?.kind !== 'operator' || delegate.subject !== principal.actorId ||
      (body.projectId !== undefined && body.projectId !== delegate.projectId) ||
      (context?.projectId !== undefined && context.projectId !== delegate.projectId))
    throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
  return ({ pluginId, projectId }) => {
    if (delegate.projectId !== projectId || !Array.isArray(principal.pluginIds) ||
        typeof options.authorizeLearningProject !== 'function') return false;
    requireLearningProject(options, principal, path, pluginId, projectId);
    return true;
  };
}

export function createKnowledgeServiceServer(options: KnowledgeServiceServerOptions): Server {
  const production = process.env.NODE_ENV === 'production';
  if (production) {
    assertProductionSecurity(options);
    options = Object.freeze({ ...options, allowLocalSnapshot: false });
  }
  if (options.clinicalReviewAuthority !== undefined)
    options.service.setClinicalReviewAuthority(options.clinicalReviewAuthority);
  const server = createServer((request, response) => {
    void handleRequest(options, request, response, production);
  });
  return server;
}

async function handleRequest(
  options: KnowledgeServiceServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  production: boolean,
): Promise<void> {
  const maxBodyBytes = options.maxBodyBytes ?? 1_000_000;
  // SM-05 / OPS-01：入站追踪 ID 只接受安全 token；合法就在响应头原样回带，便于跨服务串联。
  const rawCorrelation = request.headers['x-correlation-id'];
  const inboundCorrelation = typeof rawCorrelation === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(rawCorrelation)
    ? rawCorrelation
    : undefined;
  const respond = (status: number, payload: unknown): void => {
    response.statusCode = status;
    response.setHeader('content-type', 'application/json');
    if (routePath === '/review/candidates/detail') response.setHeader('cache-control', 'no-store');
    if (inboundCorrelation !== undefined) response.setHeader('x-correlation-id', inboundCorrelation);
    response.end(JSON.stringify(payload));
  };
  // 路由路径提升到 try 外：错误分派（含按路由收窄的 403 映射）在 catch 里也要用到。
  let routePath = '/';
  try {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    routePath = path;
    if (request.method === 'GET' && path === '/health') {
      respond(200, { ok: true });
      return;
    }
    // KNW-19：术语读取面——GET /taxonomy/terms?taxonomyVersion=&namespace= 按命名空间过滤。
    if (request.method === 'GET' && path === '/taxonomy/terms') {
      let reader: KnowledgePrincipal;
      try {
        reader = await options.authenticator(request);
      } catch {
        respond(401, { ok: false, error: 'KNOWLEDGE_AUTH_REQUIRED' });
        return;
      }
      const taxonomyVersion = url.searchParams.get('taxonomyVersion') ?? '';
      const namespace = url.searchParams.get('namespace');
      const result = options.service.listTaxonomyTerms(reader, {
        taxonomyVersion,
        ...(namespace !== null ? { namespace } : {}),
      });
      respond(200, { ok: true, result });
      return;
    }
    if (request.method !== 'POST') {
      respond(405, { ok: false, error: 'KNOWLEDGE_HTTP_METHOD_NOT_ALLOWED' });
      return;
    }
    const route = ROUTES[path];
    if (!route) {
      respond(404, { ok: false, error: 'KNOWLEDGE_HTTP_ROUTE_NOT_FOUND' });
      return;
    }
    // 只读文件快照口仅作为显式开发态；企业态（配置了 serviceAuthenticator）默认关闭。
    const allowLocalSnapshot = options.allowLocalSnapshot ?? options.serviceAuthenticator === undefined;
    // 服务间路由走独立服务凭据；员工入口的 token 不能访问（分权）。
    if (path === CLINICAL_OPEN_ROUTE &&
        (!options.serviceAuthenticator || options.serviceAuthenticator === options.authenticator)) {
      respond(403, { ok: false, error: 'CLINICAL_DELIVERY_FORBIDDEN' });
      return;
    }
    if (path === CLINICAL_PATTERNS_ROUTE && (typeof options.resolveClinicalGrant !== 'function' ||
        !options.serviceAuthenticator || options.serviceAuthenticator === options.authenticator))
      throw new Error('CLINICAL_PATTERN_FORBIDDEN');
    const authenticator = SERVICE_ROUTES.has(path) ? options.serviceAuthenticator ?? options.authenticator : options.authenticator;
    let principal: KnowledgePrincipal;
    try {
      principal = await authenticator(request);
    } catch {
      if (path === CLINICAL_PATTERNS_ROUTE) throw new Error('CLINICAL_PATTERN_FORBIDDEN');
      respond(401, { ok: false, error: 'KNOWLEDGE_AUTH_REQUIRED' });
      return;
    }
    if (production && path.startsWith('/learning/') && (!principal?.kind ||
        !KNOWLEDGE_PRINCIPAL_KINDS.has(principal.kind) || !Array.isArray(principal.pluginIds) ||
        !principal.pluginIds.length || typeof options.authorizeLearningProject !== 'function'))
      throw new Error('LEARNING_PROJECT_FORBIDDEN');
    if (path === CLINICAL_PATTERNS_ROUTE && (principal?.kind !== 'operator' ||
        !principal.actorId?.trim() || !principal.orgId?.trim() || !principal.region?.trim() ||
        !Array.isArray(principal.pluginIds) || !principal.pluginIds.length))
      throw new Error('CLINICAL_PATTERN_FORBIDDEN');
    // IDN-06：配置服务信任后，服务间路由还要核对凭据表现（受众/用途/有效期/委托），
    // 失败一律 403，不进入业务处理。
    const review = isReviewPath(path);
    if (!production && !review && SERVICE_ROUTES.has(path) && options.serviceTrust !== undefined) {
      let decision: ReturnType<typeof servicePresentationDenial>;
      try {
        decision = servicePresentationDenial(options, request, new Date().toISOString());
      } catch (error) {
        if (path === CLINICAL_PATTERNS_ROUTE) throw new Error('CLINICAL_PATTERN_FORBIDDEN');
        throw error;
      }
      if (decision.denial !== undefined) {
        if (path === CLINICAL_PATTERNS_ROUTE) throw new Error('CLINICAL_PATTERN_FORBIDDEN');
        respond(403, {
          ok: false,
          error: 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED',
          detail: decision.denial,
          ...(decision.decisionId !== undefined ? { authorizationDecisionId: decision.decisionId } : {}),
        });
        return;
      }
    }
    // 鉴权通过后才判断文件快照口是否可用：鉴权失败一律 401，绝不进入只读文件路径。
    if (path === '/snapshot/resolve' && !allowLocalSnapshot) {
      respond(404, { ok: false, error: 'KNOWLEDGE_HTTP_ROUTE_NOT_FOUND' });
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let aborted = false;
    // 模板注册单路由放宽（母本 base64 上行）：体上限必须大于 base64 字符上限 + JSON 包装，
    // 否则 32MB 母本会在 HTTP 层先 413，永远到不了业务校验。
    const bodyLimit = path === '/templates/register'
      ? options.templateMaxBodyBytes ?? TEMPLATE_MAX_BASE64_CHARS + 2_000_000
      : maxBodyBytes;
    for await (const chunk of request) {
      bytes += (chunk as Buffer).length;
      if (bytes > bodyLimit) {
        aborted = true;
        break;
      }
      chunks.push(chunk as Buffer);
    }
    if (aborted) {
      respond(413, { ok: false, error: 'KNOWLEDGE_HTTP_BODY_TOO_LARGE' });
      return;
    }
    const bodyBytes = Buffer.concat(chunks);
    // 签名绑定到实际接收的消息字节；对慢请求在收完后重验有效期。旧声明校验无法替代生产验签。
    if ((production || (review && options.serviceTrust !== undefined)) && SERVICE_ROUTES.has(path)) {
      const at = new Date().toISOString();
      try {
        if (!signedServiceRequest(options, request, path, bodyBytes, principal, at) ||
            servicePresentationDenial(options, request, at).denial !== undefined) {
          throw new Error('KNOWLEDGE_SERVICE_PRESENTATION_DENIED');
        }
      } catch {
        respond(403, { ok: false, error: 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED' });
        return;
      }
    }
    const bodyText = bodyBytes.toString('utf8');
    let body: Record<string, unknown>;
    try {
      body = bodyText ? JSON.parse(bodyText) as Record<string, unknown> : {};
    } catch (error) {
      if (path === CLINICAL_PATTERNS_ROUTE) throw new Error('CLINICAL_PATTERN_INPUT_INVALID');
      if (production) throw new Error('KNOWLEDGE_REQUEST_INVALID');
      throw error;
    }
    const reviewScope = review ? requestReviewScope(options, principal, request, path, body) : undefined;
    if (production && path === '/learning/capture-safe') {
      const parsed = parseServicePresentation(request);
      if (parsed?.purpose !== 'knowledge.learning.capture' ||
          parsed.presentation.delegation?.projectId !== (body?.context as KnowledgeContext)?.projectId)
        throw new Error('LEARNING_PROJECT_FORBIDDEN');
    }
    if (path === CLINICAL_OPEN_ROUTE && options.serviceTrust !== undefined) {
      // 网关验签后的用途、委托项目还必须与本操作及请求范围精确相符。
      const parsed = parseServicePresentation(request);
      if (parsed?.purpose !== 'knowledge.learning.correction' ||
          parsed.presentation.delegation?.projectId !== (body?.context as KnowledgeContext)?.projectId)
        throw new Error('CLINICAL_DELIVERY_FORBIDDEN');
    }
    if (path === CLINICAL_PATTERNS_ROUTE && options.serviceTrust !== undefined) {
      const parsed = parseServicePresentation(request);
      const delegate = parsed?.presentation.delegation;
      if (parsed?.purpose !== 'knowledge.learning.patterns' || delegate?.kind !== 'operator' ||
          delegate.subject !== principal.actorId || (delegate.projectId !== undefined &&
          patternRequest(body).cases.some(ref => ref.projectId !== delegate.projectId)))
        throw new Error('CLINICAL_PATTERN_FORBIDDEN');
    }
    if (path === CLINICAL_PATTERNS_ROUTE) {
      const input = patternRequest(body);
      for (const ref of input.cases)
        requireLearningProject(options, principal, path, input.pluginId, ref.projectId);
    } else if (path.startsWith('/learning/cases/') || path === '/learning/capture-safe') {
      const raw = body?.context as KnowledgeContext | undefined;
      requireLearningProject(options, principal, path, raw?.pluginId, raw?.projectId);
      if (production) {
        const context = contextFrom(principal, body);
        if (path === '/learning/capture-safe' && context.pluginId === 'dm-dvp')
          requireDvpEvidence(options, principal, body, bodyBytes);
      }
    } else if (production && path.startsWith('/learning/')) {
      throw new Error('LEARNING_PROJECT_FORBIDDEN');
    }
    // PostgreSQL tenant settings are transaction-local. Never let an await outlive that transaction.
    let result: unknown;
    if (production && (review || path === '/lens/read' || path.startsWith('/learning/') || path.startsWith('/receipt/'))) {
      identifier(principal.orgId);
      result = options.service.runInLearningTenant(principal.orgId, () =>
        route(options.service, principal, body, options, reviewScope));
    } else {
      result = await route(options.service, principal, body, options, reviewScope);
    }
    respond(ROUTE_CREATED_CODES.has(routePath) ? 201 : 200, { ok: true, result });
  } catch (error) {
    const code = error instanceof Error ? error.message : 'KNOWLEDGE_HTTP_INTERNAL';
    const base = code.split(':')[0] ?? code;
    // 错误日志不含正文/查询词（§5）：只记代码与路径。
    respond(ROUTE_FORBIDDEN_CODES.get(routePath)?.has(base) === true ? 403 : knowledgeErrorStatus(base), { ok: false, error: base });
  }
}
