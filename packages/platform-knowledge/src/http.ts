/** L1 权威服务 HTTP 面（§1/§3：不同客户端经认证访问同一权威服务）。
 *  行为合同（§5）：请求主体、租户和区域来自验证过的身份连接（authenticator），不来自请求体；
 *  普通授权读取不加人工审批；越权与不存在对无权限方不可区分（404 掩蔽）；
 *  错误日志只记代码与路径，不记录查询词或正文。 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, createPublicKey, verify } from 'node:crypto';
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
// KG5-SVC r3：候选持有词表/证据形态判定唯一真源 revision-hold.ts（HTTP 与 service 共用，不手抄副本）。
import { isRevisionHoldEvidenceRef, isRevisionHoldReasonCode } from './revision-hold.js';
import type { ResolveClinicalGrant } from './learning/clinical-patterns.js';
import { operatorAcceptance } from './operator-acceptance.js';
import {
  createActivationProposalService,
  type ActivationRunBindingReader,
} from './learning/activation-evidence-service.js';
import type { ActivationEvidenceStore } from './learning/activation-evidence.js';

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
  // KG5：隔离行 CAS 版本陈旧/ABA 重放——与既有修订 CAS 冲突同一 409 合同。
  'KNOWLEDGE_HOLD_VERSION_STALE',
  // KG5-SVC r3：恢复落到持行 CAS、无生效行拒绝（不重隔离历史修订）——同一 409 合同。
  'KNOWLEDGE_HOLD_NOT_HELD',
  // D05 B/R：幂等冲突/版本漂移/未关联/插件不符；P-01 声明缺失
  'KNOWLEDGE_BIND_IDEMPOTENCY_CONFLICT',
  'KNOWLEDGE_BIND_STALE',
  'KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED',
  'KNOWLEDGE_BIND_PLUGIN_MISMATCH',
  'KNOWLEDGE_BIND_DECLARATION_REQUIRED',
  // 候选状态处置：CAS 失配/非法迁移按冲突返回（409），不改变其它路由既有错误语义。
  'KNOWLEDGE_REVISION_STALE',
  'KNOWLEDGE_TRANSITION_INVALID',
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
  // L01 反馈账：CORRECTED 是操作者主体专属陈述——种类不足按治理面语义回 403。
  'FEEDBACK_CORRECTION_PRINCIPAL_INVALID',
  // REG-07：审计链治理面——主体种类不足以校验/落锚点/重设基线。
  'KNOWLEDGE_AUDIT_FORBIDDEN',
  'KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED',
  // KNW-10：验证镜头——名册未登记/租户不符/角色不符/未获本案授权/非候选修订，一律 403。
  'KNOWLEDGE_LENS_VIEWER_UNRESOLVED',
  'KNOWLEDGE_LENS_TENANT_MISMATCH',
  'KNOWLEDGE_LENS_ROLE_DENIED',
  'KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED',
  'KNOWLEDGE_LENS_NOT_CANDIDATE',
  // KG5：持有中的修订拒绝验收/终态迁移——治理面显式拒绝按 403 传递。
  'KNOWLEDGE_REVIEW_CANDIDATE_HELD',
  // KG5-SVC r3：清点缺租户授权是治理面拒绝（非输入形态错）——全局按 403 传递。
  'KNOWLEDGE_INVENTORY_TENANT_REQUIRED',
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
  // KG5：底层连接缺席（无原生 PG 连接）——隔离台账不可写，调用方必须按不可用失败处理，不得当成功。
  'KNOWLEDGE_HOLD_STORE_UNSUPPORTED',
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
  // 检索调用账 / 规则采用账只读回查：operator/service 专用，主体种类不足按 403。
  ['/retrieval/calls', new Set(['KNOWLEDGE_VALIDATION_FORBIDDEN'])],
  // K-06：项目档案只读供数收窄为 operator/service 治理动作——主体种类不足按治理面语义回 403。
  ['/project-profile', new Set(['KNOWLEDGE_VALIDATION_FORBIDDEN'])],
  ['/usage/rules/report', new Set(['KNOWLEDGE_VALIDATION_FORBIDDEN'])],
  // 按运行学习沉淀回执只读回查：operator/service 专用，主体种类不足按 403。
  ['/learning/captures/by-run', new Set(['KNOWLEDGE_VALIDATION_FORBIDDEN'])],
  // KNW 只读内容投影：operator/service 专用，主体种类不足按 403。
  ['/knowledge/read', new Set(['KNOWLEDGE_READ_FORBIDDEN'])],
  // KG5：权威清点只读——主体种类不足/已认证主体缺租户授权按治理面语义回 403。
  ['/inventory-facts', new Set(['KNOWLEDGE_VALIDATION_FORBIDDEN', 'KNOWLEDGE_INVENTORY_TENANT_REQUIRED'])],
  // KG5：候选持有标记——主体种类不足/租户不符按 403（与审核面同闸；受理错误码不在此列，保持 400/409 合同）。
  ['/review/candidates/hold', new Set(['KNOWLEDGE_REVIEW_NOT_ALLOWED'])],
]);

/** G18（CR）：仅学习面岗位/项目/租户显式拒绝（含决策证据写入）按 403 传递；
 *  非学习路由（snapshot/binding/receipt 等）的 KNOWLEDGE_SCOPE_ESCALATION 保持既有 400 合同。 */
const isLearningScopeEscalationPath = (path: string): boolean =>
  path.startsWith('/learning/') || path.startsWith('/knowledge/feedback') || path === '/knowledge/decision-evidence';

/** 201：受控创建类路由（KNW-16 作用域提升另建新记录）。其余路由保持既有 200 合同。 */
const ROUTE_CREATED_CODES: ReadonlySet<string> = new Set(['/scope/promote']);

interface RouteCall {
  (service: KnowledgeService, principal: KnowledgePrincipal, body: Record<string, unknown>,
    options: KnowledgeServiceServerOptions, reviewScope?: ReviewProjectScope): unknown | Promise<unknown>;
}

/** G6/CR06：学习写入请求的请求 runId（登记查找键，不是授权本身）：body.runId /
 *  body.sourceRunId / body.input.sourceRunId 取首个非空字符串；是否授予只由权威 Run
 *  登记核实决定，此处绝不据其放行。普通非学习请求（无 run 字段）原样不受影响。 */
function learningRequestRunIdOf(body: Record<string, unknown>): string | undefined {
  const input = body && typeof body === 'object' && body.input && typeof body.input === 'object'
    ? body.input as Record<string, unknown>
    : undefined;
  for (const value of [body?.runId, body?.sourceRunId, input?.sourceRunId]) {
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

/** 服务端从连接身份派生学习上下文的租户（orgId/region），拒绝请求体越权携带。
 *  EL-08/CR02：学习面岗位只依服务端来源核实——请求体自报 roleId/roleVersion 一律先与
 *  resolveTrustedLearningRole 的受信值核对；未配置核实来源或无法核实（含受信版本缺省）即
 *  KNOWLEDGE_SCOPE_ESCALATION（记录即拒绝，不采信自报、不硬编码 authorized）；核实一致或
 *  受信来源单独给出岗位时按服务端值盖章，正常可信写入不受影响。
 *  G6/CR06：受信值按「已认证主体 + 请求 runId」逐请求从同一实例权威 Run 登记解析。
 *  G10（CR03）：同时传请求项目 projectId（请求上下文）供登记核验运行授权事实；
 *  runId 仅作查找键，不授权。 */
export function contextFrom(
  principal: KnowledgePrincipal,
  body: Record<string, unknown>,
  options?: Pick<KnowledgeServiceServerOptions, 'resolveTrustedLearningRole'>,
): KnowledgeContext {
  const raw = (body.context ?? {}) as Record<string, unknown>;
  const trustedRole = options?.resolveTrustedLearningRole !== undefined
    ? options.resolveTrustedLearningRole(Object.freeze({
      actorId: String(principal.actorId ?? ''),
      kind: principal.kind ?? 'agent',
      orgId: String(principal.orgId ?? ''),
      region: String(principal.region ?? ''),
      ...(typeof raw.projectId === 'string' && raw.projectId.trim() !== '' ? { projectId: raw.projectId } : {}),
      // G17（CR03）：请求声明的临床岗位与版本只交解析器与授权事实比对，绝不作为填充来源。
      ...(typeof raw.roleId === 'string' ? { role: raw.roleId } : {}),
      ...(typeof raw.roleVersion === 'string' ? { roleVersion: raw.roleVersion } : {}),
      runId: learningRequestRunIdOf(body),
    }))
    : undefined;
  // G17（CR02）：null 是解析器的显式拒绝（生产未知 run/缺授权事实/解析异常），必须按越权拒绝传递，
  // 不得吞成 undefined 让无自报请求照常放行；undefined 仅表示无 run 普通路径或开发态无信任来源。
  if (trustedRole === null) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
  const verified = trustedRole !== undefined
    && typeof trustedRole.roleId === 'string' && trustedRole.roleId.trim() !== ''
    ? trustedRole
    : undefined;
  if (trustedRole !== undefined && verified === undefined) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
  if (raw.roleId !== undefined || raw.roleVersion !== undefined) {
    if (verified === undefined
      || (raw.roleId !== undefined && raw.roleId !== verified.roleId)
      || (raw.roleVersion !== undefined && raw.roleVersion !== verified.roleVersion))
      throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
  }
  // CR02：项目只认受信来源。受信解析器给出 projectId 时以它为准：请求体自报项目必须一致才放行，
  // 自报缺席时用受信值盖章；自报与受信不一致或受信值形态非法一律越权拒绝（不采信 body 自报）。
  const rawProject = typeof raw.projectId === 'string' ? raw.projectId : undefined;
  const trustedProjectRaw = verified !== undefined ? (verified as { projectId?: unknown }).projectId : undefined;
  if (trustedProjectRaw !== undefined
    && (typeof trustedProjectRaw !== 'string' || trustedProjectRaw.trim() === '')) {
    throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
  }
  if (typeof trustedProjectRaw === 'string' && rawProject !== undefined && rawProject !== trustedProjectRaw) {
    throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
  }
  const projectId = typeof trustedProjectRaw === 'string' ? trustedProjectRaw : rawProject;
  const context: KnowledgeContext = {
    pluginId: String(raw.pluginId ?? ''),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(typeof raw.scenario === 'string' ? { scenario: raw.scenario } : {}),
    ...(verified !== undefined ? { roleId: verified.roleId } : {}),
    ...(verified !== undefined && verified.roleVersion !== undefined ? { roleVersion: verified.roleVersion } : {}),
    ...(typeof raw.edc === 'string' ? { edc: raw.edc } : {}),
    ...(typeof raw.locale === 'string' ? { locale: raw.locale } : {}),
    ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
    ...(principal.region !== undefined ? { region: principal.region } : {}),
  };
  if (raw.orgId !== undefined && raw.orgId !== principal.orgId) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
  if (raw.region !== undefined && raw.region !== principal.region) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
  return context;
}

/** EL-12 D3 / T6：激活上下文只读端点的装配检查——端口/可信 Run 项目解析未装配即失败关闭
 *  （ACTIVATION_CONTEXT_UNAVAILABLE）。租户只取鉴权主体（orgId/region），项目只取服务端可信 Run
 *  绑定解析（未知拒绝），查询串与请求体不得携带租户或项目。 */
export function requireLearningActivationContext(
  options: Pick<KnowledgeServiceServerOptions, 'learningActivationContext' | 'service'>,
): (reader: KnowledgePrincipal, knowledgeId: string, runId: string) => unknown {
  const query = options.learningActivationContext;
  if (typeof query !== 'function') throw new Error('ACTIVATION_CONTEXT_UNAVAILABLE');
  const service = options.service;
  if (!service || typeof service.activationRunProject !== 'function') throw new Error('ACTIVATION_CONTEXT_UNAVAILABLE');
  return (reader, knowledgeId, runId) => {
    const orgId = typeof reader.orgId === 'string' ? reader.orgId : '';
    const region = typeof reader.region === 'string' ? reader.region : '';
    // T6：projectId 只来自服务端可信 Run 绑定解析；未知/未命中/不符在服务内抛错 fail-closed。
    const projectId = service.activationRunProject({ runId, orgId, region });
    return query(Object.freeze({ knowledgeId, runId, orgId, region, projectId }));
  };
}

export const CLINICAL_OPEN_ROUTE = '/learning/cases/open-clinical';
export const CLINICAL_PATTERNS_ROUTE = '/learning/clinical-patterns';
export const ACTIVATION_EVIDENCE_ROUTE = '/knowledge/activation-evidence/by-proposal';
const ACTIVATION_EVIDENCE_REQUEST_KEYS = [
  'pluginId', 'projectId', 'runId', 'correctionId', 'artifactRef', 'artifactDigest', 'knowledge',
];

/** ACTPOST1X：按案激活证据只读 POST（服务专用）。真实 service 主体 + 受信只读 store +
 *  独立受信 readRunBinding 逐项核对；缺任一即拒，不冒 operator、不回临床正文。 */
async function activationEvidenceByProposal(
  options: KnowledgeServiceServerOptions,
  principal: KnowledgePrincipal,
  body: Record<string, unknown>,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  if (principal.kind !== 'service' || typeof principal.actorId !== 'string' || !principal.actorId.trim() ||
      typeof principal.orgId !== 'string' || !principal.orgId.trim() ||
      typeof principal.region !== 'string' || !principal.region.trim())
    return { status: 403, payload: { ok: false, error: 'ACTIVATION_SERVICE_PRINCIPAL_INVALID' } };
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !ACTIVATION_EVIDENCE_REQUEST_KEYS.includes(key)))
    return { status: 400, payload: { ok: false, error: 'ACTIVATION_EVIDENCE_INPUT_INVALID' } };
  const store = options.activationEvidenceStore;
  if (store === undefined)
    return { status: 503, payload: { ok: false, error: 'ACTIVATION_SERVICE_UNAVAILABLE' } };
  const service = createActivationProposalService({
    store,
    ...(options.activationRunBindingReader !== undefined
      ? { readRunBinding: options.activationRunBindingReader }
      : {}),
  });
  const pluginId = typeof body.pluginId === 'string' ? body.pluginId : '';
  const verdict = await service.read(
    { actorId: principal.actorId, kind: 'service', orgId: principal.orgId, region: principal.region },
    { orgId: principal.orgId, region: principal.region, pluginId },
    body,
  );
  return { status: 200, payload: { ok: true, result: verdict } };
}

/** ACTPOST1X：原始字节签名 + presentation 必经（所有环境缺一拒），再交核心只读核验。 */
export function activationEvidenceByProposalRequest(
  options: KnowledgeServiceServerOptions,
  request: IncomingMessage,
  path: string,
  bodyBytes: Buffer,
  principal: KnowledgePrincipal,
  at: string = new Date().toISOString(),
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const denied = { status: 403, payload: { ok: false, error: 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED' } };
  try {
    if (options.serviceTrust === undefined ||
        !signedServiceRequest(options, request, path, bodyBytes, principal, at) ||
        servicePresentationDenial(options, request, at).denial !== undefined) return Promise.resolve(denied);
  } catch {
    return Promise.resolve(denied);
  }
  let body: Record<string, unknown>;
  try {
    const text = bodyBytes.toString('utf8');
    body = text ? JSON.parse(text) as Record<string, unknown> : {};
  } catch {
    return Promise.resolve({ status: 400, payload: { ok: false, error: 'ACTIVATION_EVIDENCE_INPUT_INVALID' } });
  }
  return activationEvidenceByProposal(options, principal, body);
}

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
  '/learning/capture-safe': (service, principal, body, options) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED');
    const raw = body.context;
    if (Object.keys(body).some(key => !['context', 'input', 'sourceRunId', 'pattern'].includes(key)) ||
        ('sourceRunId' in body && (typeof body.sourceRunId !== 'string' || !body.sourceRunId.trim() ||
          (raw as KnowledgeContext | undefined)?.pluginId !== 'dm-dvp')) ||
        !raw || typeof raw !== 'object' || Array.isArray(raw) ||
        Object.keys(raw).some(key =>
          !['pluginId', 'orgId', 'region', 'projectId', 'roleId', 'scenario', 'roleVersion'].includes(key)))
      return { status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFE_SHAPE_INVALID' };
    return service.captureSafeAbstract(contextFrom(principal, body, options), body.input as Parameters<KnowledgeService['captureSafeAbstract']>[1],
      principal.actorId, body.sourceRunId as string | undefined, body.pattern);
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
  '/learning/cases/open': (service, principal, body, options) => {
    const sourceEvent = body.sourceEvent as LearningCaseSourceEvent;
    if (sourceEvent?.semantics?.clinical !== undefined) throw new Error('CLINICAL_DELIVERY_FORBIDDEN');
    return service.learningCaseOpen(contextFrom(principal, body, options), {
      sourceEvent,
      hypothesisKey: String(body.hypothesisKey ?? ''),
      ...(typeof body.category === 'string' ? { category: body.category } : {}),
    });
  },
  [CLINICAL_OPEN_ROUTE]: (service, principal, body, options) => {
    const input = { sourceEvent: body.sourceEvent as LearningCaseSourceEvent, hypothesisKey: body.hypothesisKey as string };
    if (Object.keys(body).some(k => !['context', 'sourceEvent', 'hypothesisKey'].includes(k)))
      throw new Error('CLINICAL_DELIVERY_FORBIDDEN');
    requireClinicalDelivery(principal, body.context as KnowledgeContext, input);
    return service.learningCaseOpen(contextFrom(principal, body, options), input);
  },
  '/learning/cases/list': (service, principal, body, options) =>
    service.learningCases(contextFrom(principal, body, options), {
      ...(typeof body.status === 'string' ? { status: body.status as LearningCaseStatus } : {}),
      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
      // caseId 透传单条核验；非字符串（含 null）由 learningCases 按既有 KNOWLEDGE_ID_INVALID 拒绝。
      ...(body.caseId !== undefined ? { caseId: body.caseId as string } : {}),
    }).map(projectLearningCase),
  '/learning/cases/dispose': (service, principal, body, options) =>
    projectLearningCase(service.learningCaseDispose(
      contextFrom(principal, body, options),
      String(body.caseId ?? ''),
      body.disposition as 'NO_REUSABLE' | 'PENDING' | 'CONFLICT',
      typeof body.reason === 'string' ? body.reason : undefined,
      principal, body.expectedUpdatedAt as string | undefined,
    )),
  '/learning/cases/propose': (service, principal, body, options) =>
    service.proposeFromCase(contextFrom(principal, body, options), principal, {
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
  '/templates/by-sha': (service, principal, body) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('TEMPLATE_FORBIDDEN');
    return {
      template: service.templateBySha(principal, {
        pluginId: String(body.pluginId ?? ''),
        sha256: String(body.sha256 ?? ''),
        ...(body.includeAsset === true ? { includeAsset: true } : {}),
      }),
    };
  },
  // 只读候选内容投影（operator/service）：学习轮驱动按修订读回 title/topics/abstraction 六字段/
  // state/claims，供构造逐条 claim 的验收 spec；不接受请求体自报租户，租户取连接身份。
  '/knowledge/read': (service, principal, body) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_READ_FORBIDDEN');
    const revision = body?.revision;
    if (
      !body || typeof body !== 'object' || Array.isArray(body)
      || typeof body.pluginId !== 'string' || !body.pluginId.trim()
      || typeof body.knowledgeId !== 'string' || !body.knowledgeId.trim()
      || (revision !== undefined && (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1))
    ) {
      throw new Error('KNOWLEDGE_READ_INPUT_INVALID');
    }
    return service.readKnowledgeRevision(principal, {
      pluginId: body.pluginId,
      knowledgeId: body.knowledgeId,
      ...(revision !== undefined ? { revision } : {}),
    });
  },
  '/templates/list': (service, principal, body) =>
    service.templateList({ pluginId: String(body.pluginId ?? ''), orgId: principal.orgId, region: principal.region }),
  '/templates/pin': (service, principal, body) =>
    service.templatePin(principal, {
      pluginId: String(body.pluginId ?? ''),
      version: body.version === null ? null : Number(body.version),
    }),
  '/learning/cases/projects': (service, principal, body, options) =>
    service.learningCaseProjects(contextFrom(principal, body, options), {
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
  // L01 反馈账生产写入面（Phase 0「反馈账」行）：RETRIEVED/USED/VALIDATED/CORRECTED 经服务凭据通道落账。
  // 主体与租户来自连接身份，请求体不得自报 orgId/region（contextFrom 越权抛 KNOWLEDGE_SCOPE_ESCALATION）；
  // 形状/种类/runId/CORRECTED 主体等合同全部复用 recordFeedback 既有校验，此处只做封闭键白名单与类型拒绝。
  '/knowledge/feedback': (service, principal, body, options) => {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(key => !['context', 'knowledgeId', 'revision', 'kind', 'runId', 'correctionCode'].includes(key)) ||
        (body.runId !== undefined && typeof body.runId !== 'string') ||
        (body.correctionCode !== undefined && typeof body.correctionCode !== 'string') ||
        (body.revision !== undefined && (!Number.isSafeInteger(body.revision) || (body.revision as number) < 1)))
      throw new Error('KNOWLEDGE_FEEDBACK_SHAPE_INVALID');
    const written = service.recordFeedback(contextFrom(principal, body, options), principal, {
      knowledgeId: String(body.knowledgeId ?? ''),
      revision: Number(body.revision ?? 0),
      kind: body.kind as Parameters<KnowledgeService['recordFeedback']>[2]['kind'],
      ...(typeof body.runId === 'string' ? { runId: body.runId } : {}),
      ...(typeof body.correctionCode === 'string'
        ? { correctionCode: body.correctionCode as Parameters<KnowledgeService['recordFeedback']>[2]['correctionCode'] }
        : {}),
    });
    return {
      feedbackId: written.feedback.feedbackId,
      knowledgeId: written.feedback.knowledgeId,
      revision: written.feedback.revision,
      kind: written.feedback.kind,
      duplicate: written.duplicate,
    };
  },
  // L1/EL-09+EL-11：PC 纠错 outbox 经受信服务身份投递真实收件箱——事实耐久落账、
  // effect 恒 NOT_PROVEN（不伪造采纳/拒绝或决策回执）；事实持久层/run 登记未装配即拒。
  '/knowledge/feedback/inbox': (service, principal, body) => {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new Error('FEEDBACK_INBOX_INVALID');
    return service.correctionFeedbackInboxDelivery(principal, body);
  },
  // ACTPOST1X：真实分派在 handleRequest 分流（所有环境原始字节签名 + presentation 必经）；
  // 此处仅保留路由发现，直调一律失败关闭，不得绕过验签。
  [ACTIVATION_EVIDENCE_ROUTE]: () => {
    throw new Error('KNOWLEDGE_SERVICE_PRESENTATION_DENIED');
  },
  // L1/EL-09：显式决策证据提交——本路由列入 SERVICE_ROUTES，只走服务凭据通道（serviceAuthenticator；
  // 未配置 serviceAuthenticator 的本地开发态回落到同一 authenticator，生产强制服务凭据表现验签），
  // 不是员工/模型可直连路由；handler 不按 principal.kind 另作 operator 放行。trustedRole 只取服务端
  // 受信岗位来源（按请求 runId 解析，无受信来源即拒）；roleId 等自报字段由 v1 封闭校验拒绝；
  // 未装配/错租户/错项目/错 run 由 service.decisionEvidenceSubmitV1 关联核实拒绝。
  '/knowledge/decision-evidence': (service, principal, body, options) => {
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.runId !== 'string'
      || !body.runId.trim())
      throw new Error('DECISION_EVIDENCE_INVALID');
    const requested = options.resolveTrustedLearningRole !== undefined
      ? options.resolveTrustedLearningRole(Object.freeze({
        actorId: String(principal.actorId ?? ''),
        kind: principal.kind ?? 'agent',
        orgId: String(principal.orgId ?? ''),
        region: String(principal.region ?? ''),
        runId: body.runId,
      }))
      : undefined;
    // G17（CR02）：null 是显式拒绝（生产未知 run/缺授权事实/解析异常），必须按 403 传递，
    // 不得转成 undefined 让服务端丢失拒绝标记；非法形状同样失败关闭。
    if (requested === null) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    if (requested !== undefined
      && (typeof requested.roleId !== 'string' || requested.roleId.trim() === ''))
      throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    const roleId = requested !== undefined ? requested.roleId : undefined;
    return service.decisionEvidenceSubmitV1(principal, body, { trustedRole: roleId });
  },
  // KT-3：规则级采用账只读回查（operator/service）；形状与 service.runRuleUsage 一致。
  '/usage/rules/report': (service, principal, body) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_VALIDATION_FORBIDDEN');
    if (!body || Array.isArray(body) || typeof body.runId !== 'string' || !body.runId.trim())
      throw new Error('KNOWLEDGE_REQUEST_INVALID');
    return service.runRuleUsage(principal, { runId: body.runId });
  },
  // 学习沉淀回执只读回查（operator/service）：按开案运行返回 PROPOSED 个案清单。
  '/learning/captures/by-run': (service, principal, body, options) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_VALIDATION_FORBIDDEN');
    if (!body || Array.isArray(body) || Object.keys(body).some(key => !['context', 'runId'].includes(key)) ||
        typeof body.runId !== 'string' || !body.runId.trim() || body.runId.length > 160)
      throw new Error('KNOWLEDGE_REQUEST_INVALID');
    const raw = body.context;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        Object.keys(raw).some(key => !['pluginId', 'projectId', 'orgId', 'region'].includes(key)))
      throw new Error('KNOWLEDGE_REQUEST_INVALID');
    return service.learningCasesByRun(contextFrom(principal, body, options), body.runId, { status: 'PROPOSED' });
  },
  // KNW-23：检索调用账只读回查（operator/service）；只暴露调用摘要，不返回 filters/摘要等账细节。
  // K-07：按主体租户命名空间过滤；不回显查询原文（§5，账面只留标识与命中/装入修订）。
  '/retrieval/calls': (service, principal, body) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_VALIDATION_FORBIDDEN');
    if (!body || Array.isArray(body) || typeof body.runId !== 'string' || !body.runId.trim())
      throw new Error('KNOWLEDGE_REQUEST_INVALID');
    return {
      items: service.retrievalCalls(body.runId, { orgId: principal.orgId, region: principal.region }).map((call) => ({
        callId: call.callId,
        runId: call.runId,
        roleId: call.roleId,
        hits: call.hits,
        loaded: call.loaded,
        createdAt: call.at,
      })),
    };
  },
  '/revalidation/request': (service, principal, body, options) =>
    service.requestRevalidation(contextFrom(principal, body, options), principal, {
      knowledgeId: String(body.knowledgeId ?? ''),
      ...(typeof body.revision === 'number' ? { revision: body.revision } : {}),
      reasonCode: body.reasonCode as Parameters<KnowledgeService['requestRevalidation']>[2]['reasonCode'],
      ...(typeof body.note === 'string' ? { note: body.note } : {}),
    }),
  '/revalidation/list': (service, principal, body, options) =>
    service.revalidationRequests(contextFrom(principal, body, options), {
      ...(typeof body.knowledgeId === 'string' ? { knowledgeId: body.knowledgeId } : {}),
      ...(typeof body.state === 'string' ? { state: body.state as 'OPEN' | 'DONE' } : {}),
    }),
  '/revalidation/resolve': (service, principal, body, options) => {
    service.resolveRevalidation(contextFrom(principal, body, options), String(body.requestId ?? ''), principal);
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
    service.reviewCandidates(principal, contextFrom(principal, body, _options), {
      ...(typeof body.pluginId === 'string' ? { pluginId: body.pluginId } : {}),
      ...(typeof body.projectId === 'string' ? { projectId: body.projectId } : {}),
      ...(typeof body.candidateId === 'string' ? { candidateId: body.candidateId } : {}),
      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
    }, scope),
  '/review/candidates/detail': (service, principal, body, _options, scope) =>
    service.readReviewCandidate(principal, {
      knowledgeId: body.candidateId as string, revision: body.expectedRevision as number,
      projectId: contextFrom(principal, body, _options).projectId!,
    }, scope),
  '/review/candidates/accept': (service, principal, body, _options, scope) =>
    service.acceptReviewCandidate(
      principal,
      contextFrom(principal, body, _options),
      String(body.candidateId ?? ''),
      Number(body.expectedRevision ?? 0),
      scope,
    ),
  '/review/candidates/state': (service, principal, body, _options, scope) =>
    service.setReviewCandidateState(
      principal,
      contextFrom(principal, body, _options),
      String(body.candidateId ?? ''),
      Number(body.expectedRevision ?? 0),
      String(body.state ?? ''),
      String(body.reason ?? ''),
      body.code === undefined ? undefined : String(body.code),
      scope,
    ),
  // KG5 AC2：候选持有标记（审核面服务凭据通道，与 /review/candidates/state 同强度）。body 白名单
  // knowledgeId/revision/expectedVersion/held/reasonCode/evidenceRef + 既有 context；输入严判不强转
  // （类型不符即拒，不吞错）：held/knowledgeId/revision/expectedVersion/reasonCode 形态不符回
  // KNOWLEDGE_HOLD_INPUT_INVALID，evidenceRef 缺失或非字符串回 KNOWLEDGE_HOLD_EVIDENCE_INVALID。
  // KG5-SVC r3：reasonCode 词表与 evidenceRef 封闭格式在 HTTP 面即按 revision-hold.ts 导出共用判定
  // 先行失败关闭（与 service.setReviewCandidateHold 同一真源），词表外 reasonCode 不再落到服务层兜底。
  '/review/candidates/hold': (service, principal, body, _options) => {
    if (typeof body.held !== 'boolean' || typeof body.knowledgeId !== 'string'
      || typeof body.revision !== 'number' || typeof body.expectedVersion !== 'number'
      || typeof body.reasonCode !== 'string')
      throw new Error('KNOWLEDGE_HOLD_INPUT_INVALID');
    if (!isRevisionHoldReasonCode(body.reasonCode)) throw new Error('KNOWLEDGE_HOLD_INPUT_INVALID');
    if (!isRevisionHoldEvidenceRef(body.evidenceRef)) throw new Error('KNOWLEDGE_HOLD_EVIDENCE_INVALID');
    return service.setReviewCandidateHold(
      principal,
      contextFrom(principal, body, _options),
      {
        knowledgeId: body.knowledgeId,
        revision: body.revision,
        expectedVersion: body.expectedVersion,
        held: body.held,
        reasonCode: body.reasonCode,
        evidenceRef: body.evidenceRef,
      },
    );
  },
  // KG5 AC1：权威服务端清点（CONTROL_READ_ROUTES 可信只读通道）。计数租户=已认证主体；body 一律
  // 不得携带主体/租户字段（orgId/region/tenant/principal/actorId/context 出现即拒，不接受歧义）。
  // KG5-SVC r3：缺租户授权的已认证主体在路由闸即拒（403），不触达服务（不给 0 充数）。
  '/inventory-facts': (service, principal, body) => {
    for (const key of ['orgId', 'region', 'tenant', 'principal', 'actorId', 'context'] as const) {
      if (body[key] !== undefined) throw new Error('KNOWLEDGE_INVENTORY_INPUT_REJECTED');
    }
    if (typeof principal.orgId !== 'string' || principal.orgId.trim() === '' ||
        typeof principal.region !== 'string' || principal.region.trim() === '')
      throw new Error('KNOWLEDGE_INVENTORY_TENANT_REQUIRED');
    return service.inventoryFacts(principal);
  },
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
  // 派发预取专用（服务凭据通道）：控制面按派发时已核验的绑定引用直读固定快照，
  // 早于 worker 侧 Run↔知识关联登记（runId 解析在该时点必然未命中）。鉴权与
  // scope 升越检查镜像 /binding/read；绑定过期/漂移/跨 scope 由服务端同一守卫链拒绝。
  '/binding/read-by-bind': (service, principal, body) => {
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
    if (typeof raw.bindId !== 'string' || !raw.bindId) throw new Error('KNOWLEDGE_BIND_NOT_FOUND');
    return service.readPinnedByBind(context, {
      runId: String(raw.runId ?? ''),
      pluginId: String(raw.pluginId ?? ''),
      bindId: raw.bindId,
      ...(typeof raw.bindDigest === 'string' ? { bindDigest: raw.bindDigest } : {}),
      ...(typeof raw.bindingEpoch === 'number' ? { bindingEpoch: raw.bindingEpoch } : {}),
      ...(typeof raw.snapshotDigest === 'string' ? { snapshotDigest: raw.snapshotDigest } : {}),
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
    // K-06：项目档案只读供数仅限 operator/service 治理主体；任意认证主体不得跨项目枚举档案。
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_VALIDATION_FORBIDDEN');
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.projectId !== 'string' || !body.projectId.trim())
      throw new Error('KNOWLEDGE_PROJECT_PROFILE_REQUEST_INVALID');
    const profile = service.projectProfile(principal, body.projectId);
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
  /** EL-08/CR02：学习面受信岗位来源（仅受信宿主代码装配，非请求体）。请求自报 role 必须与其
   *  核对一致才写入上下文；未配置或返回无法核实的形状时自报岗位一律 KNOWLEDGE_SCOPE_ESCALATION。
   *  G7（CR-G2）：请求类型补齐 runId——与 retrieval/learning-role-resolver.LearningRoleRequest
   *  及 contextFrom/决策证据路由实际传入的请求 run（body.runId/sourceRunId/input.sourceRunId，
   *  可能缺省）一致；runId 只是权威 Run 登记查找键，不是授权本身。
   *  G17（CR03）：补齐请求声明的临床岗位 role/roleVersion——只与运行授权事实逐项比对，
   *  绝不作为岗位来源或填充；operator 是主体种类不是临床岗位。 */
  resolveTrustedLearningRole?: (request: Readonly<{
    actorId: string; kind: NonNullable<KnowledgePrincipal['kind']>; orgId: string; region: string;
    projectId?: string;
    role?: string;
    roleVersion?: string;
    runId?: string;
  }>) => { roleId: string; roleVersion?: string; projectId?: string } | null | undefined;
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
  /** EL-12 D3 / T6：受信激活上下文查询端口（只读，由启动器用服务端存储装配）。租户只取鉴权
   *  主体，项目只取可信 Run 绑定解析（requireLearningActivationContext 透传 projectId 限定本项目）；
   *  未装配或查询不可得时端点失败关闭（ACTIVATION_CONTEXT_UNAVAILABLE），
   *  绝不伪造空历史/空模式。 */
  learningActivationContext?: (input: Readonly<{
    knowledgeId: string; runId: string; orgId: string; region: string; projectId: string;
  }>) => {
    knowledgeId: string; runId: string;
    revokedHistory: readonly { knowledgeId: string; revision: number; state: 'REVOKED' | 'SUPERSEDED' | 'CONFLICT'; receiptId?: string }[];
    activePatterns: readonly { patternId: string; topic?: string; state?: string }[];
  };
  /** G10（CR03）：激活上下文路由的运行授权核对（核实际认证主体与运行项目，不自授）。
   *  返回 false 或抛错即拒绝；未装配时生产态失败关闭，开发态保持旧行为。 */
  authorizeActivationRun?: (request: Readonly<{
    actorId: string; kind: NonNullable<KnowledgePrincipal['kind']>; orgId: string; region: string;
    knowledgeId: string; runId: string;
  }>) => boolean;
  /** ACTPOST1X：按案激活证据只读 POST 的受信只读存储与独立 Run 授权端口；缺一即拒。 */
  activationEvidenceStore?: ActivationEvidenceStore;
  activationRunBindingReader?: ActivationRunBindingReader;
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
/** 控制面只读回查与模板注册路由（operator/service 专用）：凭据认证器始终参与，
 *  header-only 认证器只在非生产环境参与。导出给 HTTP 客户端做凭据路由。 */
export const CONTROL_READ_ROUTES: ReadonlySet<string> = new Set([
  '/templates/by-sha',
  '/templates/register',
  '/retrieval/calls',
  '/usage/rules/report',
  '/knowledge/read',
  '/learning/captures/by-run',
  // KG5：权威服务端清点（脱敏计数只读；凭据认证器始终参与，计数租户=已认证主体）。
  '/inventory-facts',
]);

export const SERVICE_ROUTES: ReadonlySet<string> = new Set([
  CLINICAL_OPEN_ROUTE,
  CLINICAL_PATTERNS_ROUTE,
  ACTIVATION_EVIDENCE_ROUTE,
  '/learning/capture-safe',
  '/usage/run',
  '/usage/rules',
  // L01 反馈账写入：工具/Harness 的自我陈述（RETRIEVED/USED 必带 runId），与 /usage/run 同一服务凭据通道。
  '/knowledge/feedback',
  // L1/EL-09+EL-11：PC 纠错 outbox 投递与显式决策证据提交均只走本服务凭据通道
  // （auth 选择 serviceAuthenticator，生产强制服务凭据表现验签；不经员工/模型路由）。
  '/knowledge/feedback/inbox',
  '/knowledge/decision-evidence',
  '/binding/bind',
  '/binding/get',
  '/binding/revalidate',
  '/binding/read',
  '/binding/read-by-bind',
  '/snapshot/resolve',
  '/releases/publish',
  '/releases/withdraw',
  '/releases/rollback',
  // H03-04 审核面：验收是操作者命令，走服务凭据（控制面代操作者调用）。
  ...Object.keys(REVIEW_PURPOSES),
  // KG5：候选持有标记为审核面动作——显式列入服务凭据通道，不单靠 REVIEW_PURPOSES 注册时序
  // （集合去重；他人注册 knowledge.review.hold 后仍走同一通道）。
  '/review/candidates/hold',
  '/receipt/issue',
  '/receipt/apply',
  '/receipt/outcome',
  // REG-07：审计链治理面（校验/锚点/重设基线/导出）走服务凭据通道。
  '/audit/verify',
  '/audit/anchor',
  '/audit/anchor/rebaseline',
  '/audit/export',
  // H01-02：模板固定=操作者/控制面动作，走服务凭据通道（员工 token 不得访问）。
  '/templates/pin',
]);


/** 配置驱动的本地受信复核安全：由部署配置（或安装代码）装配，不从请求体或模型声明还原。
 *  token 映射到独立复核 operator；签名只接受配置公钥对应的 Ed25519 服务呈现。 */
export interface KnowledgeReviewSecurity {
  keyId: string;
  publicKeyPem: string;
  token: string;
  principal: KnowledgePrincipal;
  serviceTrust: KnowledgeServiceTrust;
  allowedProjects: readonly Readonly<{ pluginId: string; projectId: string }>[];
  clinicalReview: Readonly<{ source: string; windowMs: number }>;
}

/** 仅由安装代码提供，不从 Cordis JSON、模型或调用方声明中还原。 */
export type KnowledgeHttpSecurity = Pick<KnowledgeServiceServerOptions,
  'authenticator' | 'serviceAuthenticator' | 'authorizeLearningProject' | 'resolveClinicalGrant' | 'clinicalReviewAuthority' |
  'verifyDvpCaptureEvidence' | 'serviceTrust' | 'verifyServiceSignature' | 'servicePresentationVerifier' | 'serviceDecisionSink'>;

function reviewServiceSignatureVerifier(review: KnowledgeReviewSecurity): KnowledgeServiceServerOptions['verifyServiceSignature'] {
  const publicKey = createPublicKey(review.publicKeyPem);
  return (input) => {
    try {
      const presentation = JSON.parse(input.presentation) as { keyId?: unknown };
      if (presentation?.keyId !== review.keyId) return false;
      const payload = JSON.stringify([
        input.presentation, input.purpose, input.method, input.path,
        input.bodySha256, input.actorId, input.kind,
      ]);
      return verify(null, Buffer.from(payload, 'utf8'), publicKey, Buffer.from(input.signature, 'base64'));
    } catch {
      return false;
    }
  };
}

function reviewLearningProjectAuthorizer(review: KnowledgeReviewSecurity): NonNullable<KnowledgeServiceServerOptions['authorizeLearningProject']> {
  const allowed = new Set(review.allowedProjects.map((entry) => `${entry.pluginId}\u0000${entry.projectId}`));
  return (request) => {
    if (request.path.startsWith('/review/')) {
      return request.actorId === review.principal.actorId && request.kind === 'operator' &&
        request.orgId === review.principal.orgId && request.region === review.principal.region &&
        Array.isArray(review.principal.pluginIds) && review.principal.pluginIds.includes(request.pluginId) &&
        allowed.has(`${request.pluginId}\u0000${request.projectId}`);
    }
    // 非复核学习路径没有配置级项目清单：非生产保持既有开发行为；生产 fail closed。
    return process.env.NODE_ENV !== 'production';
  };
}

function reviewClinicalAuthority(review: KnowledgeReviewSecurity): NonNullable<KnowledgeServiceServerOptions['clinicalReviewAuthority']> {
  const allowed = new Set(review.allowedProjects.map((entry) => `${entry.pluginId}\u0000${entry.projectId}`));
  return (request) => {
    if (request.actorId !== review.principal.actorId || request.orgId !== review.principal.orgId ||
        request.region !== review.principal.region ||
        !Array.isArray(review.principal.pluginIds) || !review.principal.pluginIds.includes(request.pluginId) ||
        !allowed.has(`${request.pluginId}\u0000${request.projectId}`)) throw new Error('CLINICAL_REVIEW_NOT_ALLOWED');
    const now = Date.now();
    return {
      source: review.clinicalReview.source,
      capturedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + review.clinicalReview.windowMs).toISOString(),
    };
  };
}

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
  config: { token?: string; enforceReleasePolicy?: boolean; releasePolicy?: unknown; reviewSecurity?: KnowledgeReviewSecurity },
  installed?: KnowledgeHttpSecurity,
  credentialChannel?: KnowledgeAuthenticator,
): KnowledgeHttpSecurity {
  const { token, reviewSecurity: review } = config;
  if (installed?.serviceAuthenticator && credentialChannel)
    throw new Error('KNOWLEDGE_CONFIG_INVALID:duplicateServiceAuthenticator');
  const security: KnowledgeHttpSecurity = {
    authenticator: installed?.authenticator ?? headerIdentityAuthenticator({ token }),
    serviceAuthenticator: installed?.serviceAuthenticator ?? credentialChannel,
    authorizeLearningProject: installed?.authorizeLearningProject ??
      (review ? reviewLearningProjectAuthorizer(review) : undefined),
    verifyDvpCaptureEvidence: installed?.verifyDvpCaptureEvidence,
    resolveClinicalGrant: installed?.resolveClinicalGrant,
    clinicalReviewAuthority: installed?.clinicalReviewAuthority ??
      (review ? reviewClinicalAuthority(review) : undefined),
    serviceTrust: installed?.serviceTrust ?? review?.serviceTrust,
    verifyServiceSignature: installed?.verifyServiceSignature ??
      (review ? reviewServiceSignatureVerifier(review) : undefined),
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
  // KG5-SVC r3：候选持有命令的字段白名单与验收/清单分流——held/reasonCode/evidenceRef 严格形态
  // 由 /review/candidates/hold 路由按 revision-hold.ts 共用判定核（400），此处只收口字段集合与
  // context 形状，不吞掉路由级精确错误码。
  const hold = path === '/review/candidates/hold';
  const permitted = path === '/review/candidates/state'
    ? ['context', 'candidateId', 'expectedRevision', 'state', 'reason', 'code']
    : hold
      ? ['context', 'knowledgeId', 'revision', 'expectedVersion', 'held', 'reasonCode', 'evidenceRef']
      : single ? ['context', 'candidateId', 'expectedRevision'] :
        ['context', 'candidateId', 'limit', 'pluginId', 'projectId'];
  const context = body?.context as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !permitted.includes(key)) ||
      (context !== undefined && (!context || typeof context !== 'object' || Array.isArray(context) ||
        Object.keys(context).some(key => !['orgId', 'region', 'pluginId', 'projectId'].includes(key)))) ||
      (!hold && ((single || body.candidateId !== undefined) && (typeof body.candidateId !== 'string' || !body.candidateId))) ||
      (!hold && single && !Number.isSafeInteger(body.expectedRevision))) throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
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
    // EL-12 D3 / T6：受信激活上下文只读查询（撤回历史 + 有效模式）。鉴权后按主体租户受权；
    // 项目只取服务端可信 Run 绑定解析并透传查询端口（查询串不得自报 projectId/租户）；
    // 端口未装配/查询不可得/形状不符均失败关闭（ACTIVATION_CONTEXT_UNAVAILABLE）。
    if (request.method === 'GET' && path === '/knowledge/feedback/activation-context') {
      let reader: KnowledgePrincipal;
      try {
        reader = await options.authenticator(request);
      } catch {
        respond(401, { ok: false, error: 'KNOWLEDGE_AUTH_REQUIRED' });
        return;
      }
      try {
        for (const forbidden of ['projectId', 'orgId', 'region']) {
          if (url.searchParams.has(forbidden)) throw new Error('ACTIVATION_CONTEXT_INPUT_INVALID');
        }
        const knowledgeId = url.searchParams.get('knowledgeId') ?? '';
        const runId = url.searchParams.get('runId') ?? '';
        // G10（CR03）：激活上下文同样核实际认证主体与运行项目；不能自授。
        if (typeof options.authorizeActivationRun === 'function') {
          const allowed = options.authorizeActivationRun(Object.freeze({
            actorId: String(reader.actorId ?? ''),
            kind: reader.kind ?? 'agent',
            orgId: String(reader.orgId ?? ''),
            region: String(reader.region ?? ''),
            knowledgeId, runId,
          }));
          if (!allowed) throw new Error('ACTIVATION_CONTEXT_RUN_UNAUTHORIZED');
        } else if (production) {
          throw new Error('ACTIVATION_CONTEXT_RUN_UNAUTHORIZED');
        }
        const result = requireLearningActivationContext(options)(reader, knowledgeId, runId);
        respond(200, { ok: true, result });
      } catch (error) {
        respond(400, { ok: false, error: error instanceof Error && error.message ? error.message : 'ACTIVATION_CONTEXT_UNAVAILABLE' });
      }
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
    let principal: KnowledgePrincipal;
    try {
      if (CONTROL_READ_ROUTES.has(path)) {
        // 凭据认证器始终参与；header-only 认证器只在非生产环境参与（与 headerIdentityAuthenticator 同一生产判定）。
        // /templates/register 通过 CONTROL_READ_ROUTES 复用本规则，主体仍由 handler 限定为 operator。
        const headerOnlyAllowed = !production && process.env.NODE_ENV !== 'production';
        const candidates = [options.serviceAuthenticator, options.authenticator]
          .filter((candidate): candidate is KnowledgeAuthenticator =>
            typeof candidate === 'function' &&
            (!(candidate as AuthMetadata)[HEADER_ONLY] || headerOnlyAllowed));
        let authenticated: KnowledgePrincipal | undefined;
        let failure: unknown;
        for (const candidate of candidates) {
          try {
            authenticated = await candidate(request);
            break;
          } catch (error) {
            failure = error;
          }
        }
        if (authenticated === undefined) throw failure ?? new Error('KNOWLEDGE_AUTH_REQUIRED');
        principal = authenticated;
      } else {
        const authenticator = SERVICE_ROUTES.has(path) ? options.serviceAuthenticator ?? options.authenticator : options.authenticator;
        principal = await authenticator(request);
      }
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
    // IDN-06：配置服务信任后，仅 review 路由（与 production 全部服务路由）在正文验签阶段
    // 强制核对凭据表现；非 production 的普通 SERVICE_ROUTES 保持 serviceCredentials 认证即可。
    const review = isReviewPath(path);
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
    // ACTPOST1X：本路径在公共签名逻辑前独立分流——所有环境原始字节签名 + presentation 必经
    // （缺一即拒），只读核验；公共逻辑不再重复回调授权决策口（单次决策审计）。
    if (path === ACTIVATION_EVIDENCE_ROUTE) {
      const handled = await activationEvidenceByProposalRequest(options, request, path, bodyBytes, principal);
      respond(handled.status, handled.payload);
      return;
    }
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
    // 非 production 下这两个临床专用路由仍保留独立的信任检查（host 可注入自定义 verifier）；
    // production 已在正文验签阶段统一核对，不重复回调授权决策口。
    const devPresentationDenied = (): boolean => {
      if (production) return false;
      try {
        return servicePresentationDenial(options, request, new Date().toISOString()).denial !== undefined;
      } catch {
        return true;
      }
    };
    if (path === CLINICAL_OPEN_ROUTE && options.serviceTrust !== undefined) {
      // 网关验签后的用途、委托项目还必须与本操作及请求范围精确相符。
      const parsed = parseServicePresentation(request);
      if (devPresentationDenied() || parsed?.purpose !== 'knowledge.learning.correction' ||
          parsed.presentation.delegation?.projectId !== (body?.context as KnowledgeContext)?.projectId)
        throw new Error('CLINICAL_DELIVERY_FORBIDDEN');
    }
    if (path === CLINICAL_PATTERNS_ROUTE && options.serviceTrust !== undefined) {
      const parsed = parseServicePresentation(request);
      const delegate = parsed?.presentation.delegation;
      if (devPresentationDenied() || parsed?.purpose !== 'knowledge.learning.patterns' || delegate?.kind !== 'operator' ||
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
        const context = contextFrom(principal, body, options);
        if (path === '/learning/capture-safe' && context.pluginId === 'dm-dvp')
          requireDvpEvidence(options, principal, body, bodyBytes);
      }
    } else if (path === '/learning/captures/by-run') {
      // K-19：控制面对学习沉淀回执的只读核验路径（CONTROL_READ_ROUTES）——生产不得落入兜底拒绝，
      // 与 /learning/cases/ 同一项目授权闸（context.pluginId/projectId 缺失时 requireLearningProject 判形）。
      const raw = body?.context as KnowledgeContext | undefined;
      requireLearningProject(options, principal, path, raw?.pluginId, raw?.projectId);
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
    const forbidden = ROUTE_FORBIDDEN_CODES.get(routePath)?.has(base) === true
      || (base === 'KNOWLEDGE_SCOPE_ESCALATION' && isLearningScopeEscalationPath(routePath));
    respond(forbidden ? 403 : knowledgeErrorStatus(base), { ok: false, error: base });
  }
}
