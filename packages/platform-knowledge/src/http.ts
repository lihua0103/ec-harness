/** L1 权威服务 HTTP 面（§1/§3：不同客户端经认证访问同一权威服务）。
 *  行为合同（§5）：请求主体、租户和区域来自验证过的身份连接（authenticator），不来自请求体；
 *  普通授权读取不加人工审批；越权与不存在对无权限方不可区分（404 掩蔽）；
 *  错误日志只记代码与路径，不记录查询词或正文。 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { KnowledgeService } from './service.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import type { LearningCaseSourceEvent, LearningCaseStatus, KnowledgeReleaseRecord } from './learning.js';
import type { ValidationReceiptV2 } from './validation-protocol.js';
import type { KnowledgeContext } from './schema.js';
import { readSnapshot } from './snapshot-readonly.js';

export type KnowledgeAuthenticator = (request: IncomingMessage) => KnowledgePrincipal | Promise<KnowledgePrincipal>;

/** 默认身份适配：部署通道验证连接后转发主体断言（x-dsh-subject/org/region）。
 *  token 校验通道本身；主体断言的强度由控制面（上游认证方）负责——合同见 ADR-0004。 */
export function headerIdentityAuthenticator(options: { token?: string } = {}): KnowledgeAuthenticator {
  const expected = options.token === undefined ? undefined : `Bearer ${options.token}`;
  const headerValue = (request: IncomingMessage, name: string): string | undefined => {
    const value = request.headers[name];
    return typeof value === 'string' && value ? value : undefined;
  };
  return (request) => {
    if (expected !== undefined && request.headers.authorization !== expected) {
      throw new Error('KNOWLEDGE_AUTH_REQUIRED');
    }
    const subject = headerValue(request, 'x-dsh-subject');
    if (!subject || subject.length > 160) throw new Error('KNOWLEDGE_AUTH_SUBJECT_REQUIRED');
    const orgId = headerValue(request, 'x-dsh-org');
    const region = headerValue(request, 'x-dsh-region');
    return {
      actorId: subject,
      ...(orgId !== undefined ? { orgId } : {}),
      ...(region !== undefined ? { region } : {}),
    };
  };
}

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
    byToken.set(credential.token, credential.principal);
  }
  return (request) => {
    const header = request.headers.authorization;
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
    const principal = token !== undefined ? byToken.get(token) : undefined;
    if (!principal) throw new Error('KNOWLEDGE_AUTH_REQUIRED');
    return principal;
  };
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
]);
const CONFLICT_CODES = new Set([
  'PREFERENCE_REVISION_STALE',
  'PERSONAL_DRAFT_REVISION_STALE',
  'LEARNING_PROPOSAL_CONFLICT',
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
]);
/** 403：跨 scope / 回执权限主体不符（D05：KNOWLEDGE_BIND_SCOPE_MISMATCH 等）。 */
const FORBIDDEN_CODES = new Set([
  'KNOWLEDGE_BIND_SCOPE_MISMATCH',
  'KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH',
  'KNOWLEDGE_RECEIPT_PERMISSION_ABSENT',
  'KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH',
  'KNOWLEDGE_RECEIPT_ISSUE_NOT_ALLOWED',
]);
/** 410 Gone：绑定/回执权限过期。 */
const GONE_CODES = new Set(['KNOWLEDGE_BIND_EXPIRED', 'KNOWLEDGE_RECEIPT_PERMISSION_EXPIRED']);
/** 503：中心不可达（调用方必须失败关闭，不得回落本地库）。 */
const UNAVAILABLE_CODES = new Set(['KNOWLEDGE_BIND_SERVICE_UNAVAILABLE']);
export function knowledgeErrorStatus(code: string): number {
  if (NOT_FOUND_CODES.has(code)) return 404;
  if (CONFLICT_CODES.has(code)) return 409;
  if (FORBIDDEN_CODES.has(code)) return 403;
  if (GONE_CODES.has(code)) return 410;
  if (UNAVAILABLE_CODES.has(code)) return 503;
  if (code === 'KNOWLEDGE_AUTH_REQUIRED' || code === 'KNOWLEDGE_AUTH_SUBJECT_REQUIRED') return 401;
  return 400;
}

interface RouteCall {
  (service: KnowledgeService, principal: KnowledgePrincipal, body: Record<string, unknown>): unknown | Promise<unknown>;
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

/** 全部路由：1:1 对应 KnowledgeAccess 合同（access.ts）。 */
const ROUTES: Record<string, RouteCall> = {
  '/learning/capture-safe': (service, principal, body) => {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED');
    const raw = body.context;
    if (Object.keys(body).some(key => !['context', 'input'].includes(key)) ||
        !raw || typeof raw !== 'object' || Array.isArray(raw) ||
        Object.keys(raw).some(key => !['pluginId', 'orgId', 'region', 'projectId'].includes(key)))
      return { status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFE_SHAPE_INVALID' };
    return service.captureSafeAbstract(contextFrom(principal, body), body.input as Parameters<KnowledgeService['captureSafeAbstract']>[1], principal.actorId);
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
  '/learning/cases/open': (service, principal, body) =>
    service.learningCaseOpen(contextFrom(principal, body), {
      sourceEvent: body.sourceEvent as LearningCaseSourceEvent,
      hypothesisKey: String(body.hypothesisKey ?? ''),
      ...(typeof body.category === 'string' ? { category: body.category } : {}),
    }),
  '/learning/cases/list': (service, principal, body) =>
    service.learningCases(contextFrom(principal, body), {
      ...(typeof body.status === 'string' ? { status: body.status as LearningCaseStatus } : {}),
      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
    }),
  '/learning/cases/dispose': (service, principal, body) =>
    service.learningCaseDispose(
      contextFrom(principal, body),
      String(body.caseId ?? ''),
      body.disposition as 'NO_REUSABLE' | 'PENDING' | 'CONFLICT',
      typeof body.reason === 'string' ? body.reason : undefined,
    ),
  '/learning/cases/propose': (service, principal, body) =>
    service.proposeFromCase(contextFrom(principal, body), principal, {
      caseId: String(body.caseId ?? ''),
      contributionConfirmed: body.contributionConfirmed === true,
      idempotencyKey: String(body.idempotencyKey ?? ''),
      draft: (body.draft ?? {}) as Parameters<KnowledgeService['proposeFromCase']>[2]['draft'],
    }),
  '/usage/run': (service, principal, body) =>
    service.recordRunKnowledgeUsage(principal, {
      runId: String(body.runId ?? ''),
      usages: Array.isArray(body.usages)
        ? (body.usages as Parameters<KnowledgeService['recordRunKnowledgeUsage']>[1]['usages'])
        : [],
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
  '/releases/list': (service, principal, body) =>
    service.releasesList(principal, {
      pluginId: String(body.pluginId ?? ''),
      ...(typeof body.state === 'string' ? { state: body.state as KnowledgeReleaseRecord['state'] } : {}),
      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
    }),
  '/releases/publish': (service, principal, body) =>
    service.publishRelease(principal, {
      pluginId: String(body.pluginId ?? ''),
      audience: String(body.audience ?? ''),
      entries: (body.entries ?? []) as Array<{ knowledgeId: string; revision: number }>,
      ...(typeof body.evalReportRef === 'string' ? { evalReportRef: body.evalReportRef } : {}),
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
    return readSnapshot(service.storePath, context);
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
    return service.readPinned(context, {
      runId: String(raw.runId ?? ''),
      pluginId: String(raw.pluginId ?? ''),
      ...(typeof raw.projectId === 'string' ? { projectId: raw.projectId } : {}),
      ...(typeof raw.scenario === 'string' ? { scenario: raw.scenario } : {}),
      ...(typeof raw.query === 'string' ? { query: raw.query } : {}),
      ...(Array.isArray(raw.topics) ? { topics: raw.topics as string[] } : {}),
      ...(typeof raw.offset === 'number' ? { offset: raw.offset } : {}),
      ...(typeof raw.limit === 'number' ? { limit: raw.limit } : {}),
    }, {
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
};

export interface KnowledgeServiceServerOptions {
  service: KnowledgeService;
  authenticator: KnowledgeAuthenticator;
  /** 服务间路由（/binding/*、/snapshot/resolve、发布写操作）的独立凭据。
   *  配置后这些路由只接受服务身份，员工/模型入口的 token 不再可用（D05 §2.3 分权）。
   *  未配置 = 本地开发模式：服务路由回落到同一 authenticator（D05 §4 的显式开发态）。 */
  serviceAuthenticator?: KnowledgeAuthenticator;
  /** /snapshot/resolve 的只读文件口是否可用。缺省：仅在未配置 serviceAuthenticator（开发态）时开启；
   *  企业态默认关闭——鉴权或绑定失败绝不回落到本地文件快照。 */
  allowLocalSnapshot?: boolean;
  /** 请求体上限（字节）。默认 1MB。 */
  maxBodyBytes?: number;
}

/** 服务间路由：绑定/回执/发布写操作。员工/模型入口不得挂这些路径（D05 §2.3）。
 *  导出给 HTTP 客户端（HttpKnowledgeAccess）做凭据路由：这些路径使用服务凭据而非员工 token。 */
export const SERVICE_ROUTES: ReadonlySet<string> = new Set([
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
  '/receipt/issue',
  '/receipt/apply',
  '/receipt/outcome',
]);

export function createKnowledgeServiceServer(options: KnowledgeServiceServerOptions): Server {
  const maxBodyBytes = options.maxBodyBytes ?? 1_000_000;
  const server = createServer((request, response) => {
    void handleRequest(options, request, response);
  });
  return server;
}

async function handleRequest(
  options: KnowledgeServiceServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const maxBodyBytes = options.maxBodyBytes ?? 1_000_000;
  const respond = (status: number, payload: unknown): void => {
    response.statusCode = status;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(payload));
  };
  try {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (request.method === 'GET' && path === '/health') {
      respond(200, { ok: true });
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
    const authenticator = SERVICE_ROUTES.has(path) ? options.serviceAuthenticator ?? options.authenticator : options.authenticator;
    let principal: KnowledgePrincipal;
    try {
      principal = await authenticator(request);
    } catch {
      respond(401, { ok: false, error: 'KNOWLEDGE_AUTH_REQUIRED' });
      return;
    }
    // 鉴权通过后才判断文件快照口是否可用：鉴权失败一律 401，绝不进入只读文件路径。
    if (path === '/snapshot/resolve' && !allowLocalSnapshot) {
      respond(404, { ok: false, error: 'KNOWLEDGE_HTTP_ROUTE_NOT_FOUND' });
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let aborted = false;
    for await (const chunk of request) {
      bytes += (chunk as Buffer).length;
      if (bytes > maxBodyBytes) {
        aborted = true;
        break;
      }
      chunks.push(chunk as Buffer);
    }
    if (aborted) {
      respond(413, { ok: false, error: 'KNOWLEDGE_HTTP_BODY_TOO_LARGE' });
      return;
    }
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
    const result = await route(options.service, principal, body);
    respond(200, { ok: true, result });
  } catch (error) {
    const code = error instanceof Error ? error.message : 'KNOWLEDGE_HTTP_INTERNAL';
    const base = code.split(':')[0] ?? code;
    // 错误日志不含正文/查询词（§5）：只记代码与路径。
    respond(knowledgeErrorStatus(base), { ok: false, error: base });
  }
}
