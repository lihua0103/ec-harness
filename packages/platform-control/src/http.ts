/** Local workbench HTTP API over the platform control service.
 *
 *  This is the browser-facing seam: a trusted authenticator derives the Principal, the service
 *  re-authorizes every read/write, and projections never include raw run input, credentials or
 *  worker paths. It is not an enterprise gateway; production deployments replace the dev
 *  authenticator and put this behind their identity-aware proxy/BFF.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { PgConnection } from './pg/pg-connection.js';
import { readFile, realpath, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { runScenarioOf } from './scenarios/scenario-match.js';
import { stripInternalRunFields } from './runs.js';
import { FORMATION_IDS, type FormationId } from './scenarios/formations.js';
import type { CoauthorDeclaration } from './scenario-catalog.js';
import { PlatformControlService, effectiveAdmissionLabels } from './service.js';
import type { RunFinding } from './service.js';
import type { FormationStartInput } from './formation-executor/formation-service.js';
import type { PlanReassignRequest } from './api-data/plan-data-service.js';
import type { DecisionPackageQuery, DecisionPackageStatus } from './decision-package-store.js';
import type {
  DecisionPackageView,
  DecisionPackageViewPage,
  OpenDecisionPackageInput,
} from './autonomy/decision-package-service.js';
import type { BasisInvalidationEvent } from './autonomy/decision-outcome.js';
import { PlatformError, identifier } from './registry.js';
import { typedErrorCode, typedErrorCodeStatus } from './http-error-status.js';
import { handleWorkCollabRequest, matchWorkCollabRoute } from './collaboration/work-collab-routes.js';
import { runCollabViewRecordsOf } from './collaboration/run-collab-view.js';
import { runCollabSourcesOf } from './collaboration/revision-wiring.js';
import type { CollabQcReport, CollabReceiptRecord } from './collaboration/collab-view.js';
import { handleRunCollabViewRequest, matchRunCollabViewRoute } from './collaboration/run-collab-route.js';
import { createFinalReceiptRoutes } from './delivery/final-receipt-routes.js';
import { finalReceiptServiceEnabled } from './delivery/final-receipt-wiring.js';
import type { FinalReceiptEvidenceSources } from './delivery/final-receipt-evidence.js';
import { handleIssueRequest, matchIssueRoute } from './api-data/issue-answer-routes.js';
import { handleRunFreezeRequest, matchRunFreezeRoute } from './observation/run-freeze-route.js';
import { knowledgeCitationsDisplayOf } from './api-data/knowledge-citation-input.js';
import { createAuditWiring } from './wiring/audit-wiring.js';
import {
  createDeliveryFactsWiring,
  fromPackageGet,
  type DeliveryPackageStateRecord,
} from './wiring/delivery-facts-wiring.js';
import { createChangeReportWiring } from './wiring/change-report-wiring.js';
import { createCandidateProvenanceWiring } from './wiring/candidate-provenance-wiring.js';
import { createHandoffWiring, type HandoffStorePorts } from './wiring/handoff-wiring.js';
import { createReadinessWiring } from './wiring/readiness-wiring.js';
import { workProjectsByApp } from './delivery/readiness-store.js';
import { createRoleEvaluationWiring, type RoleEvaluationWiringDeps } from './wiring/role-evaluation-wiring.js';
import { createSpotCheckWiring } from './wiring/spot-check-wiring.js';
import type { FormationSnapshot } from './formation-store.js';
import type { TrainingWiring } from './wiring/training-wiring.js';
import type { ConnectorDescriptor } from './integration/connector-contract.js';
import type { ConnectorStore } from './integration/connector-store.js';
import { exportAuditToSiem } from './integration/siem-export.js';
import {
  AuthorizationError,
  type PlatformAction,
  type PlatformPolicy,
  type Principal,
  type ResourceScope,
} from './policy.js';
import { RunError, type AutonomyLevel, type DefectRef } from '@ec-clinical/platform-runtime';
import type { RegionResidencyPlan } from '@ec-clinical/platform-knowledge/residency';
import type { DecisionPolicyRule } from './autonomy/decision-policy.js';
import type { DefectStatus } from './ops/defect-ledger.js';
import { TEMPLATE_MAX_BASE64_CHARS } from '@ec-clinical/platform-knowledge';
import type { WorkBaselineProjection } from './pg/store/knowledge-work-baseline.js';
import type { AssetStatus, AssetType } from './enterprise/asset-catalog.js';
import { publicCatalog } from './models.js';
import { currentControlRuntime } from './bootstrap.js';
import { closeRollbackWindow, rollbackWindowOf } from './cutover/rollback-window.js';
import { latestRestoreDrill, recordRestoreDrill, requireRestoreDrillPassed } from './cutover/restore-drill.js';
import type { DoctorReport } from './doctor.js';
import {
  workRevisionOf,
  type AppRecord,
  type PlatformStorePort,
  type ArtifactRecord,
  type InputCommit,
  type ReviewRecord,
  type RunRecord,
  type WorkRecord,
} from './store.js';
import { correlationFromHeader, metrics, runWithCorrelation } from './observability.js';
import { sloPanelFacts, type SloTarget } from './enterprise/slo-targets.js';
import type { IsolationEvidenceService } from './isolation/isolation-evidence-service.js';
import { probeContainerRuntime, type ContainerRuntimeProbe } from './isolation/container-runtime.js';
import { runContainerPilot, type ContainerPilotResult } from './isolation/container-pilot.js';
import type { SloDrillRegistry } from './enterprise/slo-drills.js';
import type { CostCenterLedger } from './enterprise/cost-center.js';
import type { UpgradeGateLedger } from './release/upgrade-gate.js';

export type Authenticator = (req: IncomingMessage) => Principal | Promise<Principal>;

/** D09: external subject headers a client/gateway might set to impersonate an identity. After the
 *  trusted authenticator has derived the Principal from the verified assertion, these are stripped
 *  so no downstream handler, service or proxied knowledge call can treat a client-supplied header as
 *  an authenticated subject (the gateway owns stripping too; this is defence in depth). */
const EXTERNAL_PRINCIPAL_HEADERS = [
  'x-dsh-subject',
  'x-dsh-actor',
  'x-dsh-principal',
  'x-dsh-org',
  'x-dsh-org-id',
  'x-dsh-orgid',
  'x-dsh-region',
  'x-dsh-roles',
  'x-dsh-tenant',
  'x-dsh-scope',
];

/** Remove client-supplied principal headers from an incoming request (mutates `req.headers`).
 *  Exported so the behaviour is unit-tested directly rather than only inferred from a handler. */
export function stripExternalPrincipalHeaders(req: { headers: Record<string, string | string[] | undefined> }): void {
  for (const name of EXTERNAL_PRINCIPAL_HEADERS) {
    if (name in req.headers) delete req.headers[name];
  }
  for (const key of Object.keys(req.headers)) {
    if (EXTERNAL_PRINCIPAL_HEADERS.includes(key.toLowerCase())) delete req.headers[key];
  }
}

export interface WorkbenchApiOptions {
  service: PlatformControlService;
  authenticate: Authenticator;
  /** Static workbench assets served on the same origin; API-only when omitted. */
  appDir?: string;
  /** Display context included in the bootstrap payload. */
  workspace?: { name: string; note?: string };
  configuration?: {
    mode: string;
    worker: { configured: boolean; profile?: string; workspace?: string };
    instructions: string[];
  };
  /** Operations panel (E3-1): the deployment's doctor probe. Absent means the panel states
   *  "doctor 未接入" instead of inventing checks. */
  doctor?: () => Promise<DoctorReport> | DoctorReport;
  /** ENT-06：启动层解析出的 SLO 目标（配置或 slo_targets 登记表）。未提供时面板如实报「尚未定义」。 */
  sloTargets?: readonly SloTarget[] | null;
  /** 训练控制面接线（TRN-02）：台账实例由启动层建好交进来，本层只转调。
   *  未提供时训练路径按部署缺口明确回 503（TRAINING_SERVICE_UNAVAILABLE），不混进 404。 */
  training?: TrainingWiring;
  /** 生产晋级需要宿主提供独立的评分记录和训练暴露清单。 */
  scoreWitness?: RoleEvaluationWiringDeps['scoreWitness'];
  seenCaseIds?: RoleEvaluationWiringDeps['seenCaseIds'];
  /** ENT-05：连接器登记台账，由启动层建好交进来；未提供时连接器路由按部署缺口回 503。 */
  connectors?: ConnectorStore;
  /** ISO-01：三项隔离取证服务；未提供时取证路由按部署缺口回 503。 */
  isolationEvidence?: IsolationEvidenceService;
  /** ISO-02：容器运行时探测与试点端口；未提供时按本机真实探测（测试可注入假 runner）。 */
  containerRuntime?: {
    probe(): ContainerRuntimeProbe;
    pilot(): ContainerPilotResult;
  };
  /** ENT-06：SLO 演练与三类预案登记台账；未提供时演练路由按部署缺口回 503。 */
  sloDrills?: SloDrillRegistry;
  /** ENT-07：成本中心对账台账（含告警）；未提供时对账路由按部署缺口回 503。 */
  costCenters?: CostCenterLedger;
  /** ENG-08：升级回归/回退演练记录台账；未提供时记录路由按部署缺口回 503。 */
  upgradeGate?: UpgradeGateLedger;
}

const MAX_BODY = 1024 * 1024;
/** REG-03①：模板母本经 base64 上行，沿用知识服务同一上限（base64 字符上限 + JSON 包装余量）。 */
const TEMPLATE_BODY_MAX = TEMPLATE_MAX_BASE64_CHARS + 2_000_000;
/** KG5 AC3：候选隔离理由封闭枚举——与权威服务 revision-hold 的 REVISION_HOLD_REASON_CODES 同域。
 *  权威服务仍是语义裁决方；控制面网关仅做同域先行校验（CR-02 fail-closed，非法 400 不转发）。 */
const REVIEW_HOLD_REASON_CODES: ReadonlySet<string> = new Set([
  'TEST_ARTIFACT',
  'EMPTY_PAYLOAD',
  'VERIFIED_DUPLICATE',
  'DISPROVED',
  'RELEASE_HOLD',
]);
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

export const publicApp = (app: AppRecord) => ({
  appId: app.appId,
  appVersion: app.appVersion,
  state: app.state,
  descriptor: app.draft.descriptor,
  requiredCapabilities: app.draft.requiredCapabilities,
  runtimeBundleDigest: app.draft.runtimeBundleDigest,
  planDigest: app.plan.planDigest,
  releaseDigest: app.releaseDigest,
  createdAt: app.createdAt,
  ...(app.revokedAt ? { revokedAt: app.revokedAt } : {}),
});
/** Bounded employee-surface projection (W2/R2): identity, availability digests and display
 *  metadata only — no descriptor, result views or input schema. The full declaration is served
 *  by the catalog detail endpoint after a project and release have been selected. */
export const publicAppSummary = (app: AppRecord) => ({
  appId: app.appId,
  appVersion: app.appVersion,
  state: app.state,
  displayName: app.draft.descriptor.displayName,
  ...(app.draft.descriptor.listingTypes !== undefined ? { listingTypes: app.draft.descriptor.listingTypes } : {}),
  planDigest: app.plan.planDigest,
  releaseDigest: app.releaseDigest,
});
export const publicRun = (record: RunRecord) => {
  // Run input and prior-work context are exposed only through their authorized scoped views.
  const { input: _input, context, ...rest } = record as RunRecord & Record<string, unknown>;
  const anchor = record.anchor ?? null;
  // A11：最小投影只带服务端冻结的结构化 roundId（不公开 context 其他字段；缺省 null）。
  const contextObject = context !== null && typeof context === 'object' && !Array.isArray(context)
    ? context as { roundId?: unknown } : undefined;
  const roundId = typeof contextObject?.roundId === 'string' ? contextObject.roundId : null;
  // M12（CR03）：输出去除全部内部键（含嵌套）——不靠入参白名单；roundId 保留。
  const safe = stripInternalRunFields(rest);
  return { ...safe, anchor, sessionId: anchor?.sessionId ?? record.result?.sessionId ?? null, roundId };
};
/** D26: identity-shaped fields a request body must never carry. The authorization re-review
 *  context (role/actor/org) is derived from the authenticated Principal by the gateway; a body
 *  that tries to declare it is refused, not silently ignored. */
const IDENTITY_BODY_FIELDS = ['role', 'roles', 'actorId', 'actor', 'principal', 'authorizedBy', 'authorization', 'orgId', 'region'] as const;
const assertNoIdentityInBody = (body: Record<string, unknown>): void => {
  const declared = IDENTITY_BODY_FIELDS.filter((field) => body[field] !== undefined);
  if (declared.length > 0) {
    throw new PlatformError('RUN_AUTHORIZATION_CONTEXT_INVALID', declared.join(','));
  }
};
/** D26: the D20 admission parameters a create/retry entry accepts. Values are passed through
 *  UNCOERCED so the service's own shape validation rejects a malformed one instead of having the
 *  entry quietly stringify it into something valid. */
const admissionOptions = (body: Record<string, unknown>): { scenario?: string; riskLevel?: string; idempotencyKey?: string } => ({
  ...(body.scenario !== undefined ? { scenario: body.scenario as string } : {}),
  ...(body.riskLevel !== undefined ? { riskLevel: body.riskLevel as string } : {}),
  ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey as string } : {}),
});
/** What the entry asked for and what the service does with it — a projection of the already
 *  judged/audited facts, never a second judgment. Defaults are the service's documented ones. */
const admissionProjection = (
  service: PlatformControlService,
  principal: Principal,
  body: Record<string, unknown>,
  fact: ReturnType<typeof runScenarioOf>,
) => ({
  ...effectiveAdmissionLabels({
    ...(typeof body.scenario === 'string' ? { scenario: body.scenario }
      : fact?.match === 'declared' && fact.id !== null ? { scenario: fact.id } : {}),
    ...(typeof body.riskLevel === 'string' ? { riskLevel: body.riskLevel } : {}),
  }),
  idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : null,
  // 授权复核上下文：来自认证主体，不来自请求体。
  role: principal.kind,
  actorId: principal.actorId,
  policyConfigured: service.scenarioAdmissionConfigured(),
});
/** Input content belongs to this authorized Work; a digest is not a usable conversation. */
export const publicInput = (commit: InputCommit) => commit;
export const publicWork = (work: WorkRecord) => work;
/** Artifact projections never expose the control-plane seal path. */
export const publicArtifact = (artifact: ArtifactRecord) => {
  const { sealedPath: _sealedPath, ...rest } = artifact;
  return rest;
};

/** U-05 审核面回执转出：知识服务候选视图的可选回执字段（控制面只读投影）。 */
interface ReviewReceiptRow {
  candidateId: string;
  receipts?: Array<{ receiptDigest: string; revision: number; outcome: string; appliedAt: string }>;
  acceptedEvents?: Array<{ acceptedBy: string; receiptDigests: string[]; at: string }>;
}

/** CSV 单元格转义（逗号/引号/换行；值只来自标识与摘要）。 */
const csvCell = (value: string): string => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

const json = (res: ServerResponse, status: number, body: unknown): void => {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
};

/** PlatformError → HTTP 状态码（DEV-01b/DEV-03b：导出仅供错误码映射回归测试直接断言）。 */
export const errorStatus = (error: unknown): number => {
  if (error instanceof AuthorizationError) return 403;
  if (error instanceof PlatformError) {
    // Historical capture records remain readable, but the unsafe replay protocol is retired.
    if (error.code === 'KNOWLEDGE_LEGACY_CAPTURE_DISABLED') return 410;
    // ADR-0014 §5：治理拒绝是权限不足（403），后缀规则会把它误判成冲突（409）。
    if (error.code === 'SESSION_SUBJECT_REVOKED') return 403;
    // ROL-08：未核验角色卡发起生产队形是权限不足，后缀规则会把它误判成冲突（409）。
    if (error.code === 'ROLE_CARD_UNVERIFIED') return 403;
    // ORC-12：计划须按问题清单重出是请求内容不成立（422），不是冲突。
    if (error.code === 'ORCHESTRATION_PLAN_REPAIR_REQUIRED') return 422;
    // PLT-01：基线投影与库内事实不符是与当前状态冲突（409），后缀规则会把它误判成请求体非法。
    if (error.code === 'PROJECTION_MISMATCH') return 409;
    // DEV-01b：就绪条件的归属反查不到（应用未登记任何项目 / Work 行缺失或 projectId 为 NULL）
    // 是 fail-closed 的鉴权拒绝（403），后缀规则会把它误判成请求非法（400）。
    if (error.code === 'READINESS_SCOPE_UNKNOWN') return 403;
    // DEV-03b：受限项目范围的全量可见行扫描超页数预算是部署容量护栏（503）：请求本身合法，
    // 服务拒绝无界扫描，需收窄过滤或扩大预算；落 409/400 会误导调用方原样重试。
    if (error.code === 'DELIVERY_FACTS_SCAN_LIMIT') return 503;
    if (/_NOT_FOUND$|_NOT_BOUND$/.test(error.code)) return 404;
    if (/_ACCESS_DENIED$|_AUTHORIZATION_DENIED$/.test(error.code)) return 403;
    if (/_TOO_LARGE$/.test(error.code)) return 413;
    if (/_QUOTA_/.test(error.code)) return 429;
    // §5 故障语义：知识/偏好权威服务不可用是部署降级（503），不是请求错误。
    // 训练台账未装配同属部署缺口，也按 503 回，不落到下面 _UNAVAILABLE$ 的 400。
    if (error.code === 'KNOWLEDGE_SERVICE_UNAVAILABLE' || error.code === 'PREFERENCE_SERVICE_UNAVAILABLE'
      || error.code === 'TRAINING_SERVICE_UNAVAILABLE' || error.code === 'CONTROL_RUNTIME_UNAVAILABLE'
      || error.code === 'ROLLBACK_WINDOW_STORE_UNAVAILABLE' || error.code === 'PLATFORM_POLICY_UNAVAILABLE'
      || error.code === 'APPROVAL_HISTORY_UNAVAILABLE'
      || error.code === 'ROLE_EVALUATION_SEEN_CASES_UNAVAILABLE'
      || error.code === 'INTEGRATION_CONNECTOR_STORE_UNAVAILABLE'
      || error.code === 'UPGRADE_GATE_LEDGER_UNAVAILABLE') return 503;
    if (/_EXISTS$|_ARCHIVED$|_TERMINAL$|_NOT_ACTIVE$|_REVISION_STALE$|_VERSION_STALE$|_CANCEL_|_ALREADY_|_CONFLICT$/.test(error.code)) return 409;
    if (/_INVALID$|_UNKNOWN$|_REQUIRED$|_UNAVAILABLE$|_MISMATCH$|_OPTION_|_CHANGED$|_LEAK$/.test(error.code)) return 400;
    return 409;
  }
  if (error instanceof RunError) return 409;
  // runtime 等非控制面错误带字符串 code：按统一映射表给状态码，不静默折成 500。
  const typed = typedErrorCode(error);
  if (typed) return typedErrorCodeStatus(typed);
  // 知识权威服务经 KnowledgeAccess 抛出 Error('CODE') 形式的错误代码：按同一张表映射，
  // 不让代理错误静默变成 500（越权/不存在掩蔽、修订冲突等语义必须对工作台如实可见）。
  const knowledgeCode = knowledgeCodeOf(error);
  if (knowledgeCode) return knowledgeErrorStatus(knowledgeCode);
  return 500;
};
/** 知识服务错误形如 `KNOWLEDGE_NOT_FOUND` / `PREFERENCE_REVISION_STALE`；识别 ALLCAPS 代码。 */
const knowledgeCodeOf = (error: unknown): string | null => {
  if (!(error instanceof Error)) return null;
  const firstLine = error.message.split('\n')[0] ?? '';
  const match = /^([A-Z][A-Z0-9_]{3,80})(?::|$)/.exec(firstLine);
  return match ? match[1] : null;
};
const knowledgeErrorStatus = (code: string): number => {
  if (['KNOWLEDGE_SERVICE_PRESENTATION_DENIED', 'KNOWLEDGE_REVIEW_NOT_ALLOWED', 'KNOWLEDGE_VALIDATION_FORBIDDEN',
    // KG5：持有中的修订拒绝处置（FORBIDDEN_CODES）、清点主体缺租户授权（/inventory-facts 路由闸）
    // ——治理面显式拒绝与权威服务同按 403 传递，不得静默折成 400。
    'KNOWLEDGE_REVIEW_CANDIDATE_HELD', 'KNOWLEDGE_INVENTORY_TENANT_REQUIRED'].includes(code)) return 403;
  if (/TEMPLATE_FORBIDDEN|TEMPLATE_TENANT_MISMATCH/.test(code)) return 403;
  if (code === 'TEMPLATE_ASSET_TOO_LARGE') return 413;
  if (/_NOT_FOUND$|_UNAVAILABLE$/.test(code) && code !== 'KNOWLEDGE_SERVICE_UNAVAILABLE') return 404;
  if (code === 'KNOWLEDGE_SERVICE_UNAVAILABLE' || code === 'PREFERENCE_SERVICE_UNAVAILABLE'
    // KG5：底层连接缺席（UNAVAILABLE_CODES 同族）——隔离台账不可写按部署降级 503，不得回落 400。
    || code === 'KNOWLEDGE_HOLD_STORE_UNSUPPORTED') return 503;
  // KNOWLEDGE_HOLD_VERSION_STALE 走下面 VERSION_STALE$ 后缀规则；KNOWLEDGE_HOLD_NOT_HELD 是恢复时
  // 无生效隔离行的拒绝（KG5-SVC r3 CONFLICT_CODES 新码）——均与权威服务同按 409。
  if (code === 'KNOWLEDGE_HOLD_NOT_HELD'
    || /REVISION_STALE$|VERSION_STALE$|_ALREADY_|_CONFLICT$|_WITHDRAW_CONFLICT$/.test(code)) return 409;
  return 400;
};
const errorBody = (error: unknown): { ok: false; code: string; detail: string } => {
  if (error instanceof PlatformError || error instanceof AuthorizationError || error instanceof RunError) {
    return { ok: false, code: error.code, detail: error.message };
  }
  // 非控制面错误的字符串 code 同样带出，正文与状态码同源，工作台可按码分支。
  const typed = typedErrorCode(error);
  if (typed) return { ok: false, code: typed, detail: (error as Error).message };
  const knowledgeCode = knowledgeCodeOf(error);
  if (knowledgeCode) return { ok: false, code: knowledgeCode, detail: '知识权威服务拒绝该请求（见错误代码）。' };
  return { ok: false, code: 'PLATFORM_OPERATION_FAILED', detail: '操作未完成；控制面未返回可公开的错误正文。' };
};

const readBody = (req: IncomingMessage, maxBytes = MAX_BODY): Promise<unknown> =>
  new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new PlatformError('REQUEST_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size === 0) {
        resolveBody(undefined);
        return;
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new PlatformError('REQUEST_JSON_INVALID'));
      }
    });
    req.on('error', reject);
  });

const page = (value: string | null, fallback: number, max: number): number => {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > max) throw new PlatformError('PAGE_INVALID');
  return parsed;
};

const objectBody = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PlatformError('REQUEST_JSON_INVALID');
  return value as Record<string, unknown>;
};

/** 创建命令的幂等键：请求头大小写不敏感（Node 已小写化）；缺失返回 undefined，重复头按非法请求拒绝。 */
const idempotencyKeyOf = (req: IncomingMessage): string | undefined => {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new PlatformError('REQUEST_JSON_INVALID', 'Idempotency-Key');
  }
  return raw.trim();
};

/** 决定包状态筛选：缺省不筛；'OPEN' 是伪状态（PENDING 或 ESCALATED）；其余必须是封闭枚举里的值。 */
const DECISION_PACKAGE_STATUSES: readonly (DecisionPackageStatus | 'OPEN')[] = [
  'OPEN', 'PENDING', 'ESCALATED', 'DECIDED', 'EXPIRED', 'WITHDRAWN',
];
const decisionStatus = (value: string | null): DecisionPackageStatus | 'OPEN' | undefined => {
  if (value === null || value === '') return undefined;
  const hit = DECISION_PACKAGE_STATUSES.find((status) => status === value);
  if (hit === undefined) throw new PlatformError('DECISION_PACKAGE_QUERY_INVALID', 'status');
  return hit;
};

/** 决定包视图投影：工作台合同把解析后的内核对象放在 `package` 字段，服务模块的视图叫
 *  `document`；这里只换键名，不解释正文。 */
const decisionPackageJson = (view: DecisionPackageView) => {
  const { document, ...rest } = view;
  return { ...rest, package: document };
};
const decisionPageJson = (page: DecisionPackageViewPage) => ({
  items: page.items.map(decisionPackageJson),
  total: page.total,
});

/** Serve only whitelisted assets inside appDir; never the repository or arbitrary files. */
async function serveAsset(appDir: string, pathname: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return false;
  const file = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  if (!/^[A-Za-z0-9._/-]+$/.test(file) || file.split('/').includes('..')) return false;
  const target = resolve(appDir, file);
  const rootReal = await realpath(appDir);
  let real: string;
  try {
    const info = await stat(target);
    if (!info.isFile()) return false;
    real = await realpath(target);
  } catch {
    return false;
  }
  const relativePath = relative(rootReal, real);
  if (relativePath.startsWith('..') || relativePath.includes(`..${sep}`) || isAbsolute(relativePath)) return false;
  const type = MIME[extname(real).toLowerCase()];
  if (!type) return false;
  const body = await readFile(real);
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  });
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}

const execFileAsync = promisify(execFile);

/** Open the local machine's native folder dialog. Only a user-chosen absolute path is returned. */
async function pickLocalDirectory(): Promise<string | null> {
  if (process.platform !== 'win32') {
    throw new PlatformError('FS_PICKER_UNAVAILABLE', '当前系统没有内置目录选择；请在桌面端选择或使用受管部署。');
  }
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$f = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$f.Description = '选择工作目录'",
    "if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($f.SelectedPath) }",
  ].join('; ');
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
    timeout: 180_000,
    windowsHide: true,
  });
  const selected = stdout.trim();
  return selected || null;
}

/** R03：交接阶段备注的整合岗授权判定。生产 HTTP 只认平台操作员/管理员——策略里唯一持有
 *  work.delivery 的角色集合（policy.ts 的 operatorActions）；其余角色一律按未授权处理，
 *  阈值改写备注被屏蔽并落一条审计。判定留在挂接层，路由与接线只透传。 */
export const isIntegrationAuthorized = (principal: Principal): boolean =>
  principal.kind === 'operator' && (principal.role === undefined || principal.role === 'admin');

export function createWorkbenchServer(options: WorkbenchApiOptions): Server {
  const { service, authenticate, appDir, workspace, training, seenCaseIds, scoreWitness } = options;

  // ── 已建接线模块的装配（DLV-03/07/08、OPS-02、TRN-01、抽检）：控制面服务没有公开库与策略，
  //    沿用 bootstrap.ts 在同一进程内取窄口的既有做法；取不到库或策略就不挂载，请求仍走 404。
  //    鉴权动作、租户口径与 Work 归属判定全部留在各模块内部，本层只转调，不另加也不放宽。
  const bridge = service as unknown as {
    store?: HandoffStorePorts & Pick<PlatformStorePort, 'transaction'> & {
      db: PgConnection;
      packageGet(packageId: string): DeliveryPackageStateRecord | undefined;
      workGet(workId: string): WorkRecord | undefined;
      runGet(runId: string): RunRecord | undefined;
      formationLatestByWork(workId: string): FormationSnapshot | undefined;
      reviewsForRun(runId: string): ReviewRecord[];
      inputs(runId: string, offset: number, limit: number): { items: InputCommit[]; total: number };
      findings(runId: string): RunFinding[];
      audit(actor: string, action: string, target: string, details: unknown): void;
    };
    policy?: PlatformPolicy;
    /** REV-DSH r4-AP：FinalReceipt 显式受信来源（来源链/消费授权；装配侧注入，非请求自报）。 */
    finalReceiptSources?: FinalReceiptEvidenceSources;
  };
  /** 接线只装配一次：构造幂等（建表均 IF NOT EXISTS），handle 复用同一组端口。
   *  库或策略取不到时返回 null，各族都不挂载、请求仍走 404，不伪造可用性。 */
  let evaluationWiring: ReturnType<typeof createRoleEvaluationWiring> | undefined;
  /** REV-DSH r4-AP：run 级版本级权威记录（终稿回执/独立 QC 封存）——按 producer_run_id 与
   *  attempt 联动从 delivery_final_receipts 读同版事实；库缺席或行缺席返回空数组，
   *  协作投影按缺项诊断如实展示，不本地拼接、不伪造内容。 */
  const collabReceiptRecordsOfRun = (runId: string): CollabReceiptRecord[] => {
    const db = bridge.store?.db;
    if (db === undefined) return [];
    const rows = db.prepare(
      'SELECT receipt_id, receipt_type, revision, artifact_id, state, terminal_state, created_at, artifact_sha256 FROM delivery_final_receipts WHERE producer_run_id=? ORDER BY revision ASC, created_at ASC',
    ).all(runId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      receiptId: String(row.receipt_id),
      receiptType: String(row.receipt_type) as CollabReceiptRecord['receiptType'],
      revision: Number(row.revision),
      artifactId: String(row.artifact_id),
      state: String(row.state) as CollabReceiptRecord['state'],
      terminalState: String(row.terminal_state) as CollabReceiptRecord['terminalState'],
      createdAt: String(row.created_at),
      artifact: { sha256: String(row.artifact_sha256) },
    }));
  };
  const collabQcReportsOfRun = (runId: string): CollabQcReport[] => {
    const db = bridge.store?.db;
    if (db === undefined) return [];
    const rows = db.prepare(
      "SELECT qc.receipt_id, qc.revision, qc.artifact_sha256, qc.created_at FROM delivery_final_receipts qc WHERE qc.receipt_type='qc' AND qc.state='ACTIVE' AND qc.review_attempt_id IN (SELECT fr.review_attempt_id FROM delivery_final_receipts fr WHERE fr.producer_run_id=?) ORDER BY qc.revision ASC, qc.created_at ASC",
    ).all(runId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      qcId: String(row.receipt_id),
      revision: Number(row.revision),
      sha256: String(row.artifact_sha256),
      outcome: 'APPROVED' as const,
      at: String(row.created_at),
    }));
  };
  /** REV-DSH r4-AP2：FinalReceipt 受信来源装配——显式注入（own property）优先；未注入时默认
   *  调用 service.finalReceiptSources()（服务端冻结计划/运行记录解析，禁请求自报/按项目猜）。 */
  const finalReceiptSourcesOf = (): FinalReceiptEvidenceSources | undefined => {
    const candidate = (service as unknown as { finalReceiptSources?: unknown }).finalReceiptSources;
    if (candidate === undefined) return undefined;
    if (typeof candidate === 'function') {
      return (candidate as () => FinalReceiptEvidenceSources).call(service);
    }
    return candidate as FinalReceiptEvidenceSources;
  };
  /** REV-DSH r4-AP：FinalReceipt v1 签发/消费/撤回路由（EL-03/04）。开关未开、库或策略缺席
   *  一律不挂载（null → 上层 404），不伪造可用性；门复核与授权在各路由内部完成。 */
  let finalReceiptRoutes: ReturnType<typeof createFinalReceiptRoutes> | null | undefined;
  const finalReceiptRoutesOf = () => {
    if (finalReceiptRoutes !== undefined) return finalReceiptRoutes;
    const store = bridge.store;
    const policy = bridge.policy;
    if (store === undefined || policy === undefined || !finalReceiptServiceEnabled()) {
      finalReceiptRoutes = null;
      return finalReceiptRoutes;
    }
    const sources = finalReceiptSourcesOf();
    const auditFn = (store as { audit?: unknown }).audit;
    const audit = typeof auditFn === 'function'
      ? (actor: string, action: string, target: string, details: unknown) =>
        (auditFn as (actor: string, action: string, target: string, details: unknown) => void).call(store, actor, action, target, details)
      : undefined;
    finalReceiptRoutes = createFinalReceiptRoutes({
      store,
      db: store.db,
      authorize: (principal, action, resource) => policy.authorize(principal, action, resource),
      ...(sources !== undefined ? { sources } : {}),
      ...(audit !== undefined ? { audit } : {}),
      now: () => new Date().toISOString(),
    });
    return finalReceiptRoutes;
  };
  let mounted: {
    audit: ReturnType<typeof createAuditWiring>;
    deliveryFacts: ReturnType<typeof createDeliveryFactsWiring>;
    readiness: ReturnType<typeof createReadinessWiring>;
    handoff: ReturnType<typeof createHandoffWiring>;
    spotCheck: ReturnType<typeof createSpotCheckWiring>;
    changeReport: ReturnType<typeof createChangeReportWiring>;
    candidateProvenance: ReturnType<typeof createCandidateProvenanceWiring>;
  } | null | undefined;
  const wiringOf = () => {
    if (mounted !== undefined) return mounted;
    const store = bridge.store;
    const policy = bridge.policy;
    if (store === undefined || policy === undefined) {
      mounted = null;
      return mounted;
    }
    const now = () => new Date().toISOString();
    const authorize = (principal: Principal, action: PlatformAction, resource?: ResourceScope): void =>
      policy.authorize(principal, action, resource);
    mounted = {
      audit: createAuditWiring({
        db: store.db,
        projectReader: principal => service.projectAuditReader(principal),
        authorize: (principal, action, resource) => policy.authorize(principal, action, resource),
        now,
      }),
      deliveryFacts: createDeliveryFactsWiring({
        db: store.db,
        // C-01/C-02 修复后鉴权按包归属（appId/projectId/workId）判域：projectId 由 Work 行反查，
        // 不由请求提交；跨项目按轴列表按可见项目过滤（visibleProjects 为空集即全不可见）。
        packageOf: fromPackageGet(
          (packageId) => store.packageGet(packageId),
          (workId) => store.workGet(workId)?.projectId,
        ),
        authorize,
        visibleProjectIds: (principal) => policy.visibleProjects?.(principal) ?? null,
        now,
      }),
      readiness: createReadinessWiring({
        db: store.db,
        workGet: (workId) => store.workGet(workId),
        // DEV-01：应用级登记/读条件的项目域从 Work 行反查，不由请求提交。
        appProjectsOf: (appId) => workProjectsByApp(store.db, appId),
        authorize,
        now,
      }),
      handoff: createHandoffWiring({
        store,
        now,
        authorize,
        canAccessWork: (principal, workId) => {
          service.getWork(workId, principal);
        },
        dataSecurity: service.dataSecurityConfigOf(),
        isIntegrationAuthorized,
        // R03：阈值改写被屏蔽时落控制面审计（入口与屏蔽条数由路由给出，不含原文）。
        audit: (actorId, event, subject, detail) => store.audit(actorId, event, subject, detail),
      }),
      spotCheck: createSpotCheckWiring({
        db: store.db,
        // 抽检采样由调度拍按部署配置驱动，本 HTTP 层没有策略来源；四端点不走采样口。
        policyOf: () => {
          throw new PlatformError('SPOT_CHECK_POLICY_UNAVAILABLE');
        },
        authorize,
        now,
      }),
      // 差异报告与候选工件来源登记都落在 runs 分支内部，转调在 runs 子路径之后（见下）。
      changeReport: createChangeReportWiring({
        // C-01 修复：Run 读取走 service.getRun（含 authorizeRunScope 的 Run 归属鉴权），
        // 不再按裸 runId 直读库；主体由接线层随取数传入。
        runGet: (runId, principal) => service.getRun(runId, principal),
        findings: (runId) => store.findings(runId),
        db: store.db,
        authorize,
        now,
      }),
      candidateProvenance: createCandidateProvenanceWiring({
        db: store.db,
        runGet: (runId) => store.runGet(runId),
        // C-06 修复：读来源链/放行判定前按 Run 归属鉴权（解析 Run 并走 authorizeRunScope），
        // 不再只凭无范围的 run.read 直接查 artifact_provenance。
        runScopeAuthorize: (principal, runId) => {
          service.getRun(runId, principal);
        },
        workGet: (workId) => store.workGet(workId),
        formationLatestByWork: (workId) => store.formationLatestByWork(workId),
        reviewsForRun: (runId) => store.reviewsForRun(runId),
        inputs: (runId, offset, limit) => store.inputs(runId, offset, limit),
        authorize,
        now,
        // ORC-08：登记成功即由宿主服务发 revision.manual_edited 知识信号；身份只进幂等键。
        onRegistered: ({ runId, artifactName }) =>
          service.recordCandidateProvenanceRegistered({ runId, artifactName }),
      }),
    };
    return mounted;
  };

  const handleApi = async (req: IncomingMessage, res: ServerResponse, url: URL, principal: Principal) => {
    const segments = url.pathname.split('/').filter(Boolean); // ['api', ...]
    const method = req.method ?? 'GET';
    const offset = () => page(url.searchParams.get('offset'), 0, 1_000_000);
    const limit = (fallback = 20) => page(url.searchParams.get('limit'), fallback, 100);

    if (segments[1] === 'health' && method === 'GET') {
      json(res, 200, { ok: true });
      return;
    }
    if (segments[1] === 'metrics' && segments.length === 2 && method === 'GET') {
      service.authorizeMetrics(principal);
      if (url.searchParams.get('format') === 'prometheus') {
        const text = metrics.text();
        res.writeHead(200, {
          'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
          'Content-Length': Buffer.byteLength(text),
          'Cache-Control': 'no-store',
        });
        res.end(text);
        return;
      }
      json(res, 200, metrics.snapshot());
      return;
    }
    // OPS-01：错误率/延迟/队列积压三类告警；阈值可由查询参数覆盖，缺省读部署配置。
    if (segments[1] === 'alerts' && segments.length === 2 && method === 'GET') {
      const numeric = (name: string): number | undefined => {
        const raw = url.searchParams.get(name);
        if (raw === null || raw === '') return undefined;
        const parsed = Number(raw);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
      };
      const errorRate = numeric('errorRate');
      const latencyP95Ms = numeric('latencyP95Ms');
      const queueBacklog = numeric('queueBacklog');
      json(res, 200, service.alertsFacts(principal, {
        ...(errorRate !== undefined ? { errorRate } : {}),
        ...(latencyP95Ms !== undefined ? { latencyP95Ms } : {}),
        ...(queueBacklog !== undefined ? { queueBacklog } : {}),
      }));
      return;
    }
    // OPS-01：判定并投递到配置的告警通道（NDJSON / webhook），每次投递留审计。
    if (segments[1] === 'alerts' && segments[2] === 'notify' && segments.length === 3 && method === 'POST') {
      json(res, 200, await service.notifyAlerts(principal));
      return;
    }
    // ENT-04：资产目录读写面；退役时按影响清单逐项处置（停止在途 Run / 清缓存 / 记待重做）。
    if (segments[1] === 'assets' && segments.length === 2 && method === 'GET') {
      const assetTypes = ['MODEL', 'TOOL', 'PLUGIN', 'KNOWLEDGE', 'PROMPT_TEMPLATE'];
      const assetStatuses = ['DRAFT', 'APPROVED', 'DEPRECATED', 'RETIRED'];
      const assetType = url.searchParams.get('assetType');
      const status = url.searchParams.get('status');
      if (assetType !== null && assetType !== '' && !assetTypes.includes(assetType)) {
        throw new PlatformError('REQUEST_JSON_INVALID', 'assetType');
      }
      if (status !== null && status !== '' && !assetStatuses.includes(status)) {
        throw new PlatformError('REQUEST_JSON_INVALID', 'status');
      }
      json(res, 200, {
        items: service.listAssets(principal, {
          ...(assetType !== null && assetType !== '' ? { assetType: assetType as AssetType } : {}),
          ...(status !== null && status !== '' ? { status: status as AssetStatus } : {}),
        }),
      });
      return;
    }
    if (segments[1] === 'assets' && segments.length === 2 && method === 'POST') {
      const body = objectBody(await readBody(req));
      json(res, 200, service.registerAsset({
        assetId: String(body.assetId),
        assetType: body.assetType as AssetType,
        version: String(body.version),
        digest: String(body.digest),
        owner: String(body.owner),
        purpose: String(body.purpose),
        source: String(body.source),
        region: String(body.region),
        provider: String(body.provider),
        dependencies: String(body.dependencies),
        evaluation: String(body.evaluation),
        impact: String(body.impact),
      }, principal));
      return;
    }
    if (segments[1] === 'assets' && segments.length === 4 && segments[3] === 'approve' && method === 'POST') {
      json(res, 200, service.approveAsset(segments[2], principal));
      return;
    }
    if (segments[1] === 'assets' && segments.length === 4 && segments[3] === 'retire' && method === 'POST') {
      json(res, 200, await service.retireAsset(segments[2], principal));
      return;
    }
    if (segments[1] === 'assets' && segments.length === 4 && segments[3] === 'impact' && method === 'GET') {
      json(res, 200, { actions: service.assetImpactActions(segments[2], principal) });
      return;
    }
    // WB-08：执行目录 / 执行节点 / 隔离方式（执行环境展示事实，只作展示引用）。
    if (segments[1] === 'execution-environment' && segments.length === 2 && method === 'GET') {
      json(res, 200, service.executionEnvironment(url.searchParams.get('projectId') || null, principal));
      return;
    }
    // NFR-09：场景级人工介入质量（一次裁决通过率 / 审阅中位时长 / 抽检误判率）。
    if (segments[1] === 'intervention-quality' && segments.length === 2 && method === 'GET') {
      const rawLimit = url.searchParams.get('limit');
      const parsedLimit = rawLimit === null || rawLimit === '' ? undefined : Number(rawLimit);
      if (parsedLimit !== undefined && (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1)) {
        throw new PlatformError('REQUEST_JSON_INVALID', 'limit');
      }
      json(res, 200, { scenarios: service.interventionQualityReport(principal, parsedLimit) });
      return;
    }
    // OPS-05：五类对象保留期限与恢复路径；到期计数只统计，不删除任何对象。
    if (segments[1] === 'retention' && segments.length === 2 && method === 'GET') {
      const now = url.searchParams.get('now');
      json(res, 200, {
        policies: service.retentionPolicies(principal),
        evaluations: service.retentionEvaluations(principal, now === null || now === '' ? undefined : now),
      });
      return;
    }
    if (segments[1] === 'retention' && segments.length === 3 && method === 'PUT') {
      const body = objectBody(await readBody(req));
      json(res, 200, service.updateRetentionPolicy({
        objectClass: String(segments[2]),
        retentionDays: body.retentionDays as number,
        restorePath: body.restorePath as string,
        ...(body.legalBasis !== undefined ? { legalBasis: body.legalBasis as string | null } : {}),
      }, principal));
      return;
    }
    // STG-05 写切换运维面：排空/恢复由启动层装配的运行时执行；未装配时如实回部署缺口，
    // 不伪造调度器状态。回退窗口读写走控制面库，判据在模块内裁决。
    const authorizeAdmin = (action: PlatformAction): void => {
      const policy = bridge.policy;
      if (policy === undefined) throw new PlatformError('PLATFORM_POLICY_UNAVAILABLE');
      policy.authorize(principal, action);
    };
    const rollbackDb = (): PgConnection => {
      const db = bridge.store?.db;
      if (db === undefined) throw new PlatformError('ROLLBACK_WINDOW_STORE_UNAVAILABLE');
      return db;
    };
    if (segments[1] === 'admin' && segments[2] === 'cutover' && method === 'POST'
      && (segments[3] === 'drain' || segments[3] === 'resume')) {
      authorizeAdmin('run.reconcile');
      const runtime = currentControlRuntime();
      if (runtime === undefined) throw new PlatformError('CONTROL_RUNTIME_UNAVAILABLE');
      if (segments[3] === 'resume') {
        // OPS-03：写切换前必须先有一条「演练通过」登记，演练结果不再只用于回退窗口关闭。
        // 环境参数可选：不带体时按全局最近一条演练判定，兼容既有只发空体的调用。
        const rawResumeBody = await readBody(req);
        const resumeBody = rawResumeBody === undefined ? {} : objectBody(rawResumeBody);
        const environment = typeof resumeBody.environment === 'string' && resumeBody.environment !== ''
          ? resumeBody.environment
          : undefined;
        const drill = requireRestoreDrillPassed(rollbackDb(), environment);
        runtime.resume();
        json(res, 200, { paused: false, restoreDrill: drill });
        return;
      }
      json(res, 200, await runtime.drainAndPause());
      return;
    }
    // OPS-03：演练登记入口（运维在真实环境演练后登记；门禁只认 passed===steps 的记录）。
    if (segments[1] === 'admin' && segments[2] === 'restore-drills' && segments.length === 3 && method === 'POST') {
      authorizeAdmin('run.reconcile');
      const body = objectBody(await readBody(req));
      const record = recordRestoreDrill(rollbackDb(), {
        drillId: String(body.drillId),
        environment: String(body.environment),
        executedAt: String(body.executedAt),
        steps: body.steps as number,
        passed: body.passed as number,
        evidenceRef: String(body.evidenceRef),
      });
      bridge.store?.audit(principal.actorId, 'RESTORE_DRILL_RECORDED', record.drillId, {
        environment: record.environment,
        steps: record.steps,
        passed: record.passed,
        evidenceRef: record.evidenceRef,
      });
      json(res, 200, record);
      return;
    }
    if (segments[1] === 'admin' && segments[2] === 'restore-drills' && segments.length === 3 && method === 'GET') {
      authorizeAdmin('metrics.read');
      const environment = url.searchParams.get('environment');
      json(res, 200, {
        drill: latestRestoreDrill(rollbackDb(), environment === null || environment === '' ? undefined : environment) ?? null,
      });
      return;
    }
    if (segments[1] === 'admin' && segments[2] === 'rollback-window' && segments.length === 3 && method === 'GET') {
      authorizeAdmin('metrics.read');
      json(res, 200, { window: rollbackWindowOf(rollbackDb()) ?? null });
      return;
    }
    if (segments[1] === 'admin' && segments[2] === 'rollback-window' && segments[3] === 'close' && method === 'POST') {
      authorizeAdmin('run.reconcile');
      const body = objectBody(await readBody(req));
      if (typeof body.rollbackTriggered !== 'boolean' || typeof body.restoreDrillPassed !== 'boolean') {
        throw new PlatformError('REQUEST_JSON_INVALID', 'rollbackTriggered/restoreDrillPassed');
      }
      json(res, 200, closeRollbackWindow(rollbackDb(), new Date().toISOString(), {
        rollbackTriggered: body.rollbackTriggered,
        restoreDrillPassed: body.restoreDrillPassed,
      }));
      return;
    }
    // ENT-05 连接器登记：登记声明（方向、用途、数据边界、幂等键、外部确认、补偿），非法声明
    // 在 store 内按 validateConnector 拒绝。台账未装配是部署缺口，按 503 如实降级，不伪造成功。
    if (segments[1] === 'integration' && segments[2] === 'connectors' && segments.length === 3) {
      authorizeAdmin('work.edit');
      const connectors = options.connectors;
      if (connectors === undefined) throw new PlatformError('INTEGRATION_CONNECTOR_STORE_UNAVAILABLE');
      if (method === 'POST') {
        const body = objectBody(await readBody(req));
        // kind 与获准目标要落台账供 SIEM 出口裁决：kind 非字符串按未声明忽略；
        // approvedTargets 逐项 trim、去空、去重后再交给 store 校验与落库。
        if (typeof body.kind !== 'string') delete body.kind;
        if (Array.isArray(body.approvedTargets)) {
          const targets: string[] = [];
          for (const item of body.approvedTargets) {
            if (typeof item !== 'string') continue;
            const target = item.trim();
            if (target !== '' && !targets.includes(target)) targets.push(target);
          }
          body.approvedTargets = targets;
        }
        json(res, 200, { connector: connectors.register(body as unknown as ConnectorDescriptor) });
        return;
      }
      if (method === 'GET') {
        const items = connectors.list();
        json(res, 200, { items, total: items.length });
        return;
      }
    }
    // ENT-05 SIEM 出口：按连接器登记的获准目标，把审计事件最小化字段后送出（NDJSON 文件或 HTTP）。
    // 鉴权在 service.auditExport 内做（audit.read）；台账未装配是部署缺口，沿用连接器登记的降级。
    if (segments[1] === 'integration' && segments[2] === 'siem' && segments[3] === 'export'
      && segments.length === 4 && method === 'POST') {
      const connectors = options.connectors;
      if (connectors === undefined) throw new PlatformError('INTEGRATION_CONNECTOR_STORE_UNAVAILABLE');
      const body = objectBody(await readBody(req));
      if (typeof body.connectorId !== 'string' || body.connectorId === ''
        || typeof body.target !== 'string' || body.target === '') {
        throw new PlatformError('INTEGRATION_SINK_INPUT_INVALID', 'connectorId/target');
      }
      const limit = body.limit === undefined ? 500 : body.limit;
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 5000) {
        throw new PlatformError('INTEGRATION_SINK_INPUT_INVALID', 'limit 须为 1..5000 的整数，缺省 500');
      }
      const after = body.after === undefined ? 0 : body.after;
      if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0) {
        throw new PlatformError('INTEGRATION_SINK_INPUT_INVALID', 'after 须为非负整数');
      }
      // C-31：翻页续链——调用方回传上一页的 headDigest，缺失时服务端 fail-closed 拒绝。
      const exported = service.auditExport(principal, {
        after,
        limit,
        ...(typeof body.headDigest === 'string' && body.headDigest !== '' ? { headDigest: body.headDigest } : {}),
      });
      json(res, 200, await exportAuditToSiem({
        connectors,
        connectorId: body.connectorId,
        target: body.target,
        lines: exported.lines,
      }));
      return;
    }
    // ISO-01 基线隔离取证：GET 查最近一次三项证据（含 PASS/FAIL/UNVERIFIED），
    // POST /collect 真正跑探针并落库。未装配取证服务按 503 如实降级。
    if (segments[1] === 'isolation' && segments[2] === 'evidence') {
      authorizeAdmin(method === 'GET' ? 'metrics.read' : 'run.reconcile');
      const isolation = options.isolationEvidence;
      if (isolation === undefined) throw new PlatformError('ISOLATION_EVIDENCE_UNAVAILABLE');
      if (method === 'GET' && segments.length === 3) {
        const items = isolation.list();
        json(res, 200, { items, ok: items.length === 3 && items.every((item) => item.verdict === 'PASS') });
        return;
      }
      if (method === 'POST' && segments.length === 4 && segments[3] === 'collect') {
        json(res, 200, isolation.collect());
        return;
      }
    }
    // ISO-02 容器隔离：GET 探测本机运行时（docker/podman/wsl），POST 跑一次最小试点并把结论
    // 按 ISO-01 三态落库。本机没有运行时就如实回 UNVERIFIED，不安装、不伪造。
    if (segments[1] === 'isolation' && segments[2] === 'container-probe'
      && segments.length === 3 && method === 'GET') {
      authorizeAdmin('metrics.read');
      json(res, 200, options.containerRuntime?.probe() ?? probeContainerRuntime());
      return;
    }
    if (segments[1] === 'isolation' && segments[2] === 'container-pilot'
      && segments.length === 3 && method === 'POST') {
      authorizeAdmin('run.reconcile');
      const isolation = options.isolationEvidence;
      if (isolation === undefined) throw new PlatformError('ISOLATION_EVIDENCE_UNAVAILABLE');
      const result = options.containerRuntime?.pilot() ?? runContainerPilot(probeContainerRuntime());
      isolation.recordContainerPilot(result);
      json(res, 200, result);
      return;
    }
    // ENT-06 SLO 演练与预案：GET 查询（?serviceId=），POST 登记。三类预案由模块封闭校验。
    if (segments[1] === 'ops' && segments[2] === 'slo' && segments.length >= 4) {
      const slo = options.sloDrills;
      if (slo === undefined) throw new PlatformError('SLO_DRILL_SERVICE_UNAVAILABLE');
      const serviceId = url.searchParams.get('serviceId') ?? undefined;
      if (segments[3] === 'drills') {
        authorizeAdmin(method === 'GET' ? 'metrics.read' : 'run.reconcile');
        if (method === 'GET') {
          json(res, 200, { items: slo.listDrills(serviceId) });
          return;
        }
        if (method === 'POST') {
          const body = objectBody(await readBody(req));
          json(res, 200, { drill: slo.recordDrill(body as unknown as Parameters<SloDrillRegistry['recordDrill']>[0]) });
          return;
        }
      }
      if (segments[3] === 'plans') {
        authorizeAdmin(method === 'GET' ? 'metrics.read' : 'run.reconcile');
        if (method === 'GET') {
          json(res, 200, { items: slo.listPlans(serviceId) });
          return;
        }
        if (method === 'POST') {
          const body = objectBody(await readBody(req));
          json(res, 200, { plan: slo.recordPlan(body as unknown as Parameters<SloDrillRegistry['recordPlan']>[0]) });
          return;
        }
      }
    }
    // ENT-07 成本中心：POST /reconcile 按用量×单价对预算并在超阈时写审计，GET /alerts 查告警。
    if (segments[1] === 'enterprise' && segments[2] === 'cost-centers' && segments.length === 4) {
      authorizeAdmin(method === 'GET' ? 'metrics.read' : 'run.reconcile');
      const ledger = options.costCenters;
      if (ledger === undefined) throw new PlatformError('COST_CENTER_LEDGER_UNAVAILABLE');
      if (method === 'GET' && segments[3] === 'alerts') {
        json(res, 200, { items: ledger.alerts(url.searchParams.get('costCenterId') ?? undefined) });
        return;
      }
      if (method === 'POST' && segments[3] === 'reconcile') {
        const body = objectBody(await readBody(req));
        const threshold = typeof body.thresholdRatio === 'number' ? body.thresholdRatio : 1;
        json(res, 200, ledger.reconcile(
          String(body.costCenterId ?? ''),
          String(body.period ?? ''),
          new Date().toISOString(),
          threshold,
        ));
        return;
      }
    }
    // E3-1 operations panel: process metrics (p50/p95/p99), outbox depth, run counts, storage
    // and quota facts, plus the deployment's doctor probe in one authorized read. SLO targets
    // are a deployment decision that has not been made yet — the panel shows measurements and
    // says so, it never claims a target is met.
    if (segments[1] === 'ops' && segments[2] === 'panel' && method === 'GET') {
      service.authorizeMetrics(principal);
      let doctor: DoctorReport | null = null;
      let doctorNote = 'doctor 探针未接入部署（可用 scripts/doctor-cli.ts 本地运行）';
      if (options.doctor) {
        try {
          doctor = await options.doctor();
          doctorNote = doctor.ok ? 'doctor 全部检查通过（warn 不计为失败）' : 'doctor 存在失败检查，按 runbook 处置';
        } catch (error) {
          doctor = null;
          doctorNote = `doctor 探针执行失败：${error instanceof Error ? error.message.slice(0, 200) : 'UNKNOWN'}`;
        }
      }
      json(res, 200, {
        generatedAt: new Date().toISOString(),
        metrics: metrics.snapshot(),
        status: service.status(),
        storage: await service.verifiedStorageFacts(principal),
        quotas: service.quotaFacts(principal),
        doctor,
        doctorNote,
        slo: sloPanelFacts(options.sloTargets ?? null),
      });
      return;
    }
    if (segments[1] === 'workbench' && method === 'GET') {
      const works = service.listWorks(undefined, 0, 50, principal);
      const runs = service.listRuns(undefined, 0, 50, principal);
      json(res, 200, {
        projects: service.listProjects(principal),
        // W2/R2: the employee home no longer ships full declarations; apps are ACTIVE-only
        // bounded summaries, gated per app by policy.
        apps: service.workbenchApps(principal).map(publicAppSummary),
        works: { total: works.total, items: works.items.map(publicWork) },
        runs: { total: runs.total, items: runs.items.map(publicRun) },
        pending: service.pendingInteractions(principal),
        todos: service.pendingTodos(principal),
        models: {
          catalog: publicCatalog(service.modelCatalog(principal)),
          preference: service.modelPreference(principal),
          health: service.modelHealth(principal),
          approvals: service.listModelApprovals(principal),
        },
        status: service.status(),
        storage: await service.verifiedStorageFacts(principal),
        quotas: service.quotaFacts(principal),
        ...(options.configuration ? { configuration: options.configuration } : {}),
        ...(workspace ? { workspace } : {}),
      });
      return;
    }
    if (segments[1] === 'models') {
      if (segments.length === 2 && method === 'GET') {
        json(res, 200, {
          catalog: publicCatalog(service.modelCatalog(principal)),
          preference: service.modelPreference(principal),
          health: service.modelHealth(principal),
          approvals: service.listModelApprovals(principal),
        });
        return;
      }
      // H01-03：宿主写模型路由/默认前的授权预检（model.register 门禁）。
      //  无管理权主体 → 403；宿主据此在零写入前拒绝，保证「宿主零变更」。
      if (segments.length === 3 && segments[2] === 'authorization' && method === 'GET') {
        service.authorizeModelRouteWrite(principal);
        json(res, 200, { authorized: true, actorId: principal.actorId });
        return;
      }
      // MDL-02：角色级模型路由（复核异族校验的事实来源）。读要 model.read，写要 model.default.set；
      //  给的是「角色 → 模型 + 族」，不给协议/端点/凭据。
      if (segments.length === 3 && segments[2] === 'role-routing' && method === 'GET') {
        json(res, 200, { items: service.listRoleModelRouting(principal) });
        return;
      }
      if (segments.length === 4 && segments[2] === 'role-routing' && method === 'PUT') {
        const body = objectBody(await readBody(req));
        json(res, 200, service.setRoleModelRouting({
          roleId: segments[3],
          modelId: String(body.modelId ?? ''),
          family: String(body.family ?? ''),
        }, principal));
        return;
      }
      // 平台设置页维护模型目录：写一份完整草稿，服务端按部署规则校验（摘要、必填、默认项可用）。
      // 目录条目由完整 provider 路由派生，路由本身的协议/端点/凭据在宿主 llm-pi-ai 侧落盘。
      if (segments.length === 3 && segments[2] === 'catalog' && method === 'PUT') {
        const body = objectBody(await readBody(req));
        json(res, 200, publicCatalog(service.registerModelCatalog(body.catalog, principal)));
        return;
      }
      if (segments.length === 3 && segments[2] === 'preference' && method === 'PUT') {
        const body = objectBody(await readBody(req));
        if (typeof body.selectionId !== 'string') throw new PlatformError('MODEL_SELECTION_UNKNOWN');
        json(res, 200, service.setModelPreference(body.selectionId, principal));
        return;
      }
      // H01-03：管理员按代际变更目录默认模型（model.default.set，operator 专属）。
      //  员工/服务主体无此能力 → 403；代际 CAS 冲突 → 409。
      if (segments.length === 3 && segments[2] === 'default' && method === 'PUT') {
        const body = objectBody(await readBody(req));
        if (typeof body.selectionId !== 'string') throw new PlatformError('MODEL_SELECTION_UNKNOWN');
        json(res, 200, service.setModelDefault(
          body.selectionId,
          principal,
          typeof body.expectedGeneration === 'number' ? body.expectedGeneration : undefined,
        ));
        return;
      }
      // E2-4 model approvals: GET /api/models/:selectionId/approval, POST to grant,
      // POST .../approval/revoke to revoke, GET /api/models/approvals to list.
      if (segments.length === 4 && segments[3] === 'approval') {
        if (method === 'GET') {
          json(res, 200, { approval: service.modelApproval(segments[2], principal) });
          return;
        }
        if (method === 'POST') {
          const body = objectBody(await readBody(req));
          json(res, 201, service.approveModel({
            selectionId: segments[2],
            ...(body.evidence !== undefined ? { evidence: body.evidence as string } : {}),
            ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt as string } : {}),
          }, principal));
          return;
        }
      }
      if (segments.length === 5 && segments[3] === 'approval' && segments[4] === 'revoke' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, service.revokeModelApproval(segments[2], body.reason as string, principal));
        return;
      }
      if (segments.length === 3 && segments[2] === 'approvals' && method === 'GET') {
        json(res, 200, { items: service.listModelApprovals(principal) });
        return;
      }
    }
    // ── L2 个人记忆（我的习惯）：owner 由服务端身份派生；偏好服务未装配时 503 如实降级 ──
    if (segments[1] === 'preferences') {
      if (segments.length === 2 && method === 'GET') {
        const pluginId = url.searchParams.get('pluginId') ?? undefined;
        json(res, 200, { items: await service.preferencesGetMine(principal, pluginId ? { pluginId } : {}) });
        return;
      }
      if (segments.length === 3 && method === 'PUT') {
        const body = objectBody(await readBody(req));
        json(res, 200, await service.preferencesSetMine(principal, {
          key: decodeURIComponent(segments[2]),
          value: body.value,
          ...(typeof body.pluginId === 'string' ? { pluginId: body.pluginId } : {}),
          expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : 0,
        }));
        return;
      }
      if (segments.length === 4 && segments[3] === 'pause' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, await service.preferencesPauseMine(
          principal,
          decodeURIComponent(segments[2]),
          typeof body.pluginId === 'string' ? body.pluginId : undefined,
        ));
        return;
      }
      if (segments.length === 3 && method === 'DELETE') {
        const pluginId = url.searchParams.get('pluginId') ?? undefined;
        json(res, 200, await service.preferencesDeleteMine(principal, decodeURIComponent(segments[2]), pluginId));
        return;
      }
    }
    // ── L2 私人方法草稿：仅本人可见 ──
    if (segments[1] === 'personal-drafts') {
      if (segments.length === 2 && method === 'GET') {
        json(res, 200, { items: await service.personalDraftListMine(principal) });
        return;
      }
      if (segments.length === 2 && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 201, await service.personalDraftCreate(principal, {
          ...(typeof body.pluginId === 'string' ? { pluginId: body.pluginId } : {}),
          title: String(body.title ?? ''),
          body: String(body.body ?? ''),
        }));
        return;
      }
      if (segments.length === 3 && method === 'PUT') {
        const body = objectBody(await readBody(req));
        json(res, 200, await service.personalDraftUpdateMine(principal, decodeURIComponent(segments[2]), Number(body.expectedRevision ?? 0), {
          ...(typeof body.title === 'string' ? { title: body.title } : {}),
          ...(typeof body.body === 'string' ? { body: body.body } : {}),
        }));
        return;
      }
      if (segments.length === 3 && method === 'DELETE') {
        json(res, 200, await service.personalDraftDeleteMine(principal, decodeURIComponent(segments[2])));
        return;
      }
    }
    // ── L3 学习个案与提案（§5 learning.proposeFromCase 行为合同） ──
    if (segments[1] === 'learning') {
      if (segments.length === 3 && segments[2] === 'cases' && method === 'GET') {
        const pluginId = url.searchParams.get('pluginId') ?? '';
        if (!pluginId) throw new PlatformError('REQUEST_JSON_INVALID', 'pluginId');
        json(res, 200, {
          items: await service.learningCasesList(principal, {
            pluginId,
            ...(url.searchParams.get('projectId') ? { projectId: url.searchParams.get('projectId')! } : {}),
            ...(url.searchParams.get('status')
              ? { status: url.searchParams.get('status') as 'PENDING' | 'NO_REUSABLE' | 'PROPOSED' | 'CONFLICT' }
              : {}),
          }),
        });
        return;
      }
      if (segments.length === 4 && segments[2] === 'cases' && segments[3] === 'open' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 201, await service.learningCaseOpen(principal, {
          pluginId: String(body.pluginId ?? ''),
          ...(typeof body.projectId === 'string' ? { projectId: body.projectId } : {}),
          sourceEvent: body.sourceEvent as Parameters<typeof service.learningCaseOpen>[1]['sourceEvent'],
          hypothesisKey: String(body.hypothesisKey ?? ''),
          ...(typeof body.category === 'string' ? { category: body.category } : {}),
        }));
        return;
      }
      if (segments.length === 5 && segments[2] === 'cases' && segments[4] === 'disposition' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, await service.learningCaseDispose(principal, {
          pluginId: String(body.pluginId ?? ''),
          ...(typeof body.projectId === 'string' ? { projectId: body.projectId } : {}),
          caseId: decodeURIComponent(segments[3]),
          disposition: body.disposition as 'NO_REUSABLE' | 'PENDING' | 'CONFLICT',
          expectedUpdatedAt: body.expectedUpdatedAt as string | undefined,
          ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
        }));
        return;
      }
      if (segments.length === 5 && segments[2] === 'cases' && segments[4] === 'propose' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 201, await service.learningProposeFromCase(principal, {
          pluginId: String(body.pluginId ?? ''),
          ...(typeof body.projectId === 'string' ? { projectId: body.projectId } : {}),
          caseId: decodeURIComponent(segments[3]),
          contributionConfirmed: body.contributionConfirmed === true,
          idempotencyKey: String(body.idempotencyKey ?? ''),
          draft: (body.draft ?? {}) as Record<string, unknown>,
        }));
        return;
      }
    }
    // KNW-17 知识引用四要素展示：按 runId 读引用（来源/适用性/反例/验证范围），缺要素由映射
    // 置 null 并标 unknown。知识权威服务未装配是部署缺口，按 503 如实降级，不伪造空引用。
    if (segments[1] === 'knowledge' && segments[2] === 'citations' && segments.length === 3 && method === 'GET') {
      const runId = url.searchParams.get('runId') ?? '';
      if (!runId) throw new PlatformError('REQUEST_JSON_INVALID', 'runId');
      if (service.getKnowledgeAccess() === undefined) {
        throw new PlatformError('KNOWLEDGE_SERVICE_UNAVAILABLE', '知识权威服务未装配');
      }
      json(res, 200, knowledgeCitationsDisplayOf((await service.runKnowledgeCitations(principal, runId)).items));
      return;
    }
    // ── L3 知识发布清单（不可变清单 + expectedVersion 指针 + 撤回台账） ──
    if (segments[1] === 'knowledge' && segments[2] === 'releases') {
      if (segments.length === 3 && method === 'GET') {
        const pluginId = url.searchParams.get('pluginId') ?? '';
        if (!pluginId) throw new PlatformError('REQUEST_JSON_INVALID', 'pluginId');
        const pointer = await service.knowledgeReleasePointer(principal, pluginId);
        const items = await service.releasesList(principal, {
          pluginId,
          ...(url.searchParams.get('state')
            ? { state: url.searchParams.get('state') as 'CURRENT' | 'WITHDRAWN' }
            : {}),
        });
        json(res, 200, { pointer, items });
        return;
      }
      if (segments.length === 3 && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 201, await service.knowledgeReleasePublish(principal, {
          pluginId: String(body.pluginId ?? ''),
          audience: String(body.audience ?? ''),
          entries: Array.isArray(body.entries) ? (body.entries as Array<{ knowledgeId: string; revision: number }>) : [],
          ...(typeof body.evalReportRef === 'string' ? { evalReportRef: body.evalReportRef } : {}),
          expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : 0,
        }));
        return;
      }
      if (segments.length === 5 && segments[4] === 'impact' && method === 'GET') {
        json(res, 200, service.knowledgeReleaseImpact(principal, decodeURIComponent(segments[3])));
        return;
      }
      if (segments.length === 5 && (segments[4] === 'withdraw' || segments[4] === 'rollback') && method === 'POST') {
        const body = objectBody(await readBody(req));
        if (segments[4] === 'withdraw') {
          json(res, 200, await service.knowledgeReleaseWithdraw(principal, decodeURIComponent(segments[3]), String(body.reason ?? '')));
          return;
        }
        json(res, 200, await service.knowledgeReleaseRollback(principal, {
          pluginId: String(body.pluginId ?? ''),
          expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : 0,
          ...(typeof body.toReleaseId === 'string' ? { toReleaseId: body.toReleaseId } : {}),
          reason: String(body.reason ?? ''),
        }));
        return;
      }
    }
    // ── H01-02/REG-03①：DVP 母本模板注册表代理（控制面唯一入口；租户只来自连接主体） ──
    if (segments[1] === 'templates' && segments.length === 3) {
      if (segments[2] === 'register' && method === 'POST') {
        const body = objectBody(await readBody(req, TEMPLATE_BODY_MAX));
        json(res, 201, await service.knowledgeTemplateRegister(principal, {
          pluginId: String(body.pluginId ?? ''),
          assetBase64: String(body.assetBase64 ?? ''),
          ...(typeof body.sha256 === 'string' ? { sha256: body.sha256 } : {}),
          ...(typeof body.sourceProject === 'string' ? { sourceProject: body.sourceProject } : {}),
          ...(typeof body.note === 'string' ? { note: body.note } : {}),
        }));
        return;
      }
      if (segments[2] === 'latest' && method === 'GET') {
        const pluginId = url.searchParams.get('pluginId') ?? '';
        if (!pluginId) throw new PlatformError('REQUEST_JSON_INVALID', 'pluginId');
        const template = await service.knowledgeTemplateLatest(principal, pluginId);
        json(res, 200, { template: template ?? null });
        return;
      }
      if (segments[2] === 'list' && method === 'GET') {
        const pluginId = url.searchParams.get('pluginId') ?? '';
        if (!pluginId) throw new PlatformError('REQUEST_JSON_INVALID', 'pluginId');
        json(res, 200, { items: await service.knowledgeTemplateList(principal, pluginId) });
        return;
      }
      if (segments[2] === 'pin' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, await service.knowledgeTemplatePin(principal, {
          pluginId: String(body.pluginId ?? ''),
          version: body.version === null ? null : Number(body.version),
        }));
        return;
      }
    }
    // ── H03-04 审核面：候选只读清单 + 操作者验收（仅 operator；业务 Run 视图不可达） ──
    if (segments[1] === 'knowledge' && segments[2] === 'review' && segments[3] === 'candidates') {
      if (segments.length === 4 && method === 'GET') {
        json(res, 200, { items: await service.knowledgeReviewCandidates(principal) });
        return;
      }
      if (segments.length === 5 && segments[4] === 'accept' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, await service.acceptKnowledgeCandidate(
          principal,
          String(body.candidateId ?? ''),
          typeof body.expectedRevision === 'number' ? body.expectedRevision : 0,
        ));
        return;
      }
      // 知识候选状态处置（撤回/替代/冲突标记）：与 accept 同一审核面写口径；state/reason 校验
      // 与审计事件都在权威服务内，这里只做非空防呆后转发，拒绝码原样透传不静默。
      if (segments.length === 5 && segments[4] === 'state' && method === 'POST') {
        const body = objectBody(await readBody(req));
        const candidateId = String(body.candidateId ?? '');
        const state = String(body.state ?? '');
        const reason = String(body.reason ?? '');
        if (!candidateId) throw new PlatformError('REQUEST_JSON_INVALID', 'candidateId');
        if (!state) throw new PlatformError('REQUEST_JSON_INVALID', 'state');
        if (!reason) throw new PlatformError('REQUEST_JSON_INVALID', 'reason');
        json(res, 200, await service.setKnowledgeReviewCandidateState(principal, {
          candidateId,
          expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : 0,
          state,
          reason,
          ...(typeof body.code === 'string' && body.code !== '' ? { code: body.code } : {}),
        }));
        return;
      }
    }
    // ── KG5 r1：审核面只读清点（脱敏聚合，GET）与候选隔离处置（写口径同 accept/state，POST）。
    //  租户不来自请求体：清点 body 恒空，隔离命令只带命令字段；鉴权/审计在 service 内完成，
    //  拒绝码原样透传不静默。 ──
    if (segments[1] === 'knowledge' && segments[2] === 'review' && segments[3] === 'inventory') {
      if (segments.length === 4 && method === 'GET') {
        json(res, 200, await service.knowledgeReviewInventory(principal));
        return;
      }
    }
    if (segments[1] === 'knowledge' && segments[2] === 'review' && segments[3] === 'hold') {
      if (segments.length === 4 && method === 'POST') {
        const body = objectBody(await readBody(req));
        const knowledgeId = String(body.knowledgeId ?? '');
        // CR-02（KG5 r2 UI 审查）：全部命令字段在网关先行失败关闭，非法一律 400，禁静默补值——
        // revision 正安全整数（须等于当前修订）、expectedVersion 非负安全整数（无隔离行为 0）、
        // held 必须 JSON 布尔（缺省强转 false 会把误发隔离静默变「恢复」）、reasonCode 封闭枚举
        //（与权威服务 revision-hold REVISION_HOLD_REASON_CODES 同域，语义裁决仍在权威服务）、
        // evidenceRef 必填且封闭格式（拒绝路径/网址/邮箱/空白）。
        if (!knowledgeId) throw new PlatformError('REQUEST_JSON_INVALID', 'knowledgeId');
        // typeof 先收窄再校验：body 字段是 unknown，Number.isSafeInteger 不缩窄类型，直接透传给
        // number 形参会带出 any/unknown（r2 类型审查）。revision 正安全整数、expectedVersion 非负。
        const revision = body.revision;
        if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
          throw new PlatformError('REQUEST_JSON_INVALID', 'revision');
        }
        const expectedVersion = body.expectedVersion;
        if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
          throw new PlatformError('REQUEST_JSON_INVALID', 'expectedVersion');
        }
        const held = body.held;
        if (typeof held !== 'boolean') throw new PlatformError('REQUEST_JSON_INVALID', 'held');
        const reasonCode = body.reasonCode;
        if (typeof reasonCode !== 'string' || !REVIEW_HOLD_REASON_CODES.has(reasonCode)) {
          throw new PlatformError('REQUEST_JSON_INVALID', 'reasonCode');
        }
        const evidenceRef = body.evidenceRef;
        if (typeof evidenceRef !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(evidenceRef)) {
          throw new PlatformError('REQUEST_JSON_INVALID', 'evidenceRef');
        }
        json(res, 200, await service.setKnowledgeReviewCandidateHold(principal, {
          knowledgeId,
          revision,
          expectedVersion,
          held,
          reasonCode,
          evidenceRef,
        }));
        return;
      }
    }
    // ── U-05 审核面回执：读取验收回执台账与 CSV 导出（鉴权沿用审核面 candidates） ──
    if (segments[1] === 'knowledge' && segments[2] === 'review' && segments[3] === 'receipts') {
      if ((segments.length === 4 || (segments.length === 5 && segments[4] === 'export')) && method === 'GET') {
        const candidateId = url.searchParams.get('candidateId') ?? '';
        if (!candidateId) throw new PlatformError('REQUEST_JSON_INVALID', 'candidateId');
        const rows: ReviewReceiptRow[] = await service.knowledgeReviewCandidates(principal);
        const row = rows.find((item) => item.candidateId === candidateId);
        if (!row) throw new PlatformError('KNOWLEDGE_NOT_FOUND', candidateId);
        const receipts = row.receipts ?? [];
        const acceptedEvents = row.acceptedEvents ?? [];
        if (segments.length === 5) {
          const acceptedBy = new Map<string, string>();
          for (const event of acceptedEvents) for (const digest of event.receiptDigests) acceptedBy.set(digest, event.acceptedBy);
          const lines = ['candidateId,revision,acceptedBy,receiptDigest,at'];
          for (const receipt of receipts)
            lines.push(
              [candidateId, String(receipt.revision), acceptedBy.get(receipt.receiptDigest) ?? '', receipt.receiptDigest, receipt.appliedAt]
                .map(csvCell)
                .join(','),
            );
          const text = `${lines.join('\n')}\n`;
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Length': Buffer.byteLength(text),
            'Content-Disposition': `attachment; filename="review-receipts-${candidateId.replace(/[^A-Za-z0-9._-]/g, '_')}.csv"`,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(text);
          return;
        }
        json(res, 200, { receipts, acceptedEvents });
        return;
      }
    }
    // ── 验证镜头读取代理：工作台经控制面转发到知识权威服务（KNW-10，operator 专用路由） ──
    if (segments[1] === 'knowledge' && segments[2] === 'lens' && segments[3] === 'read' && segments.length === 4 && method === 'POST') {
      const body = objectBody(await readBody(req));
      json(res, 200, await service.knowledgeLensRead(
        principal,
        String(body.knowledgeId ?? ''),
        typeof body.revision === 'number' ? body.revision : undefined,
      ));
      return;
    }
    // ── T04：知识捕获 outbox 状态与死信重放（运维观测面，不记录私有正文） ──
    if (segments[1] === 'learning' && segments[2] === 'capture-outbox' && method === 'POST' && segments.length === 3) {
      // D26：重放是写动作；服务端按主体授权（run.reconcile），不再是任何人都能触发的入口。
      json(res, 200, service.replayKnowledgeCaptureDeadLetters(principal));
      return;
    }
    if (segments[1] === 'learning' && segments[2] === 'capture-outbox' && method === 'GET' && segments.length === 3) {
      // C-34：outbox 状态读取不再无授权——观测面按主体 metrics.read 校验（服务端收口）。
      json(res, 200, { counts: service.knowledgeCaptureOutboxStatus(principal) });
      return;
    }
    // ── D26：outbox 对账（滞留/重复投影）与派发死信重放 ──
    if (segments[1] === 'outbox') {
      if (segments.length === 3 && segments[2] === 'reconciliation' && method === 'GET') {
        json(res, 200, service.outboxReconciliation(principal, {
          limit: page(url.searchParams.get('limit'), 500, 2_000),
        }));
        return;
      }
      if (segments.length === 4 && segments[2] === 'dispatch' && segments[3] === 'replay' && method === 'POST') {
        // 仅 run.dispatch（监督器/服务身份）可重放：重放会把工作放回派发队列。
        json(res, 200, service.replayDispatchDeadLetters(principal));
        return;
      }
    }
    // ── D26：候选冻结输入清单（各成分版本+摘要，不含密钥；可复算） ──
    if (segments[1] === 'deployment' && segments.length === 3 && segments[2] === 'candidate-freeze' && method === 'GET') {
      json(res, 200, await service.candidateFreezeManifest(principal));
      return;
    }
    // W2/R6: per-app default release pointer — read for CAS clients, set through the
    // dedicated 'app.default.set' action (never the security-revocation path).
    if (segments[1] === 'apps' && segments.length === 4 && segments[3] === 'default-release') {
      if (method === 'GET') {
        json(res, 200, { default: service.defaultRelease(segments[2], principal) });
        return;
      }
      if (method === 'POST') {
        const body = objectBody(await readBody(req));
        if (typeof body.version !== 'string' || (body.expectedRevision !== null && typeof body.expectedRevision !== 'number')) {
          throw new PlatformError('REQUEST_JSON_INVALID', 'version / expectedRevision');
        }
        json(res, 200, service.setDefaultRelease(segments[2], body.version, {
          expectedRevision: body.expectedRevision as number | null,
          ...(body.reason !== undefined && typeof body.reason === 'string' ? { reason: body.reason } : {}),
        }, principal));
        return;
      }
    }
    // W2/R2: per-project employee catalog — creatable release summaries before the full
    // descriptor; the detail read resolves through the server-owned default pointer.
    if (segments[1] === 'catalog' && method === 'GET') {
      const projectId = url.searchParams.get('projectId') ?? '';
      if (segments.length === 2) {
        const cursor = url.searchParams.get('cursor');
        const limit = page(url.searchParams.get('limit'), 50, 100);
        json(res, 200, service.catalogSummaries(projectId, cursor, limit, principal));
        return;
      }
      if (segments.length === 3) {
        const { app, catalog } = service.catalogRelease(segments[2], projectId, principal);
        json(res, 200, { app: publicApp(app), catalog });
        return;
      }
    }
    if (segments[1] === 'apps') {
      // REL-05 POST /api/apps/:appId/:version/emergency-ban：立即阻断该版本派发与读取。
      if (segments.length === 5 && segments[4] === 'emergency-ban' && method === 'POST') {
        const body = objectBody(await readBody(req));
        const level = body.level === 'safety' ? 'safety' : 'normal';
        json(res, 200, await service.emergencyBanRelease(
          segments[2], segments[3], String(body.reason ?? ''), level, principal,
        ));
        return;
      }
      // ENG-08 升级回归门禁：登记回归运行与回退演练记录（写台账 + 审计），供置默认指针前判定读取。
      // 版本取自路径，台账只收记录；未装配台账按部署缺口回 503，不伪造放行证据。
      if (segments.length === 5 && method === 'POST'
        && (segments[4] === 'regression-runs' || segments[4] === 'rollback-drills')) {
        authorizeAdmin('run.reconcile');
        const gate = options.upgradeGate;
        if (gate === undefined) throw new PlatformError('UPGRADE_GATE_LEDGER_UNAVAILABLE');
        const body = objectBody(await readBody(req));
        if (segments[4] === 'regression-runs') {
          json(res, 200, {
            run: gate.recordRegressionRun({
              runId: String(body.runId ?? ''),
              appId: segments[2],
              appVersion: segments[3],
              releaseDigest: String(body.releaseDigest ?? ''),
              passed: body.passed as boolean,
              executedAt: String(body.executedAt ?? ''),
            }),
          });
          return;
        }
        json(res, 200, {
          drill: gate.recordRollbackDrill({
            drillId: String(body.drillId ?? ''),
            appId: segments[2],
            appVersion: segments[3],
            rollbackTarget: String(body.rollbackTarget ?? ''),
            passed: body.passed as boolean,
            evidenceRef: String(body.evidenceRef ?? ''),
            executedAt: String(body.executedAt ?? ''),
          }),
        });
        return;
      }
      if (segments.length === 4 && segments[3] === 'models' && method === 'GET') {
        json(res, 200, service.availableModels(segments[2], url.searchParams.get('version') ?? '', principal));
        return;
      }
      if (segments.length === 5 && segments[4] === 'approval') {
        if (method === 'GET') {
          json(res, 200, { approval: service.releaseApproval(segments[2], segments[3], principal) });
          return;
        }
        if (method === 'POST') {
          const body = objectBody(await readBody(req));
          json(res, 201, service.approveRelease({
            appId: segments[2],
            appVersion: segments[3],
            releaseDigest: body.releaseDigest as string,
            ...(body.evidence !== undefined ? { evidence: body.evidence as string } : {}),
            ...(body.rollbackTarget !== undefined ? { rollbackTarget: body.rollbackTarget as string } : {}),
            ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt as string } : {}),
          }, principal));
          return;
        }
      }
      if (segments.length === 6 && segments[4] === 'approval' && segments[5] === 'revoke' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, service.revokeReleaseApproval(segments[2], segments[3], body.reason as string, principal));
        return;
      }
      if (segments.length === 5 && segments[4] === 'rollback' && method === 'POST') {
        const body = objectBody(await readBody(req));
        // W2/R6: ordinary rollback switches the default pointer; expectedRevision guards
        // concurrent pointer switches. No revocation happens on this path.
        const opts = body.expectedRevision === undefined ? {} : { expectedRevision: body.expectedRevision as number | null };
        json(res, 200, service.rollbackRelease(
          segments[2],
          segments[3],
          body.toVersion as string,
          body.reason as string,
          principal,
          opts,
        ));
        return;
      }
      if (segments.length === 2 && method === 'GET') {
        json(res, 200, { items: service.listApps(undefined, principal).map(publicApp) });
        return;
      }
      if (segments.length === 4 && method === 'GET') {
        json(res, 200, publicApp(service.getApp(segments[2], segments[3], principal)));
        return;
      }
    }
    if (segments[1] === 'approvals' && segments.length === 2 && method === 'GET') {
      json(res, 200, { items: service.listReleaseApprovals(principal) });
      return;
    }
    // 自治档位决策策略：读现行 active 清单；写一份版本化策略（document 必须能被
    // parseDecisionPolicy 解析，版本回退拒绝）。授权与校验在服务方法内。
    if (segments[1] === 'decision-policies' && segments.length === 2) {
      if (method === 'GET') {
        json(res, 200, service.listDecisionPolicies(principal));
        return;
      }
      if (method === 'PUT') {
        const body = objectBody(await readBody(req));
        const scope = body.scope === 'global' || body.scope === 'scenario' ? body.scope : undefined;
        if (scope === undefined) throw new PlatformError('REQUEST_JSON_INVALID', 'scope');
        if (typeof body.document !== 'string' || typeof body.version !== 'number'
          || !Number.isSafeInteger(body.version) || body.version < 1) {
          throw new PlatformError('REQUEST_JSON_INVALID', 'version / document');
        }
        json(res, 201, service.putDecisionPolicy({
          scope,
          version: body.version,
          document: body.document,
          ...(scope === 'scenario' ? { scenarioId: identifier(body.scenarioId) } : {}),
        }, principal));
        return;
      }
    }
    // ROL-06 战绩账：按角色 × 场景返回四项指标；无可信数据如实返回 item=null，不补零。
    if (segments[1] === 'track-records' && segments.length === 2 && method === 'GET') {
      const roleId = url.searchParams.get('roleId');
      const scenarioId = url.searchParams.get('scenarioId');
      if (roleId === null || roleId === '' || scenarioId === null || scenarioId === '') {
        throw new PlatformError('TRACK_RECORD_QUERY_INVALID', 'roleId / scenarioId');
      }
      json(res, 200, { item: service.trackRecord(roleId, scenarioId, principal) });
      return;
    }
    // AUT-05：逐条决策策略规则（decision_policy 表）的修改面：只接受具名管理员——校验在服务
    // 方法内（名单/角色口径，拒绝零写入），档位/版本/生效时间的封闭校验抛 DECISION_POLICY_INVALID；
    // createdAt 由服务端补齐，不接受请求体指派。
    if (segments[1] === 'decision-policy-rules' && segments.length === 2 && method === 'PUT') {
      const body = objectBody(await readBody(req));
      const record: DecisionPolicyRule = {
        policyId: String(body.policyId ?? ''),
        scenarioId: String(body.scenarioId ?? ''),
        roleId: String(body.roleId ?? ''),
        action: String(body.action ?? ''),
        level: body.level as AutonomyLevel,
        version: Number(body.version),
        effectiveFrom: String(body.effectiveFrom ?? ''),
        createdAt: new Date().toISOString(),
      };
      json(res, 201, service.putDecisionPolicyRule(record, principal));
      return;
    }
    // SCN-02/04：场景目录读取面——列出现役目录、按应用 × 工件 × 声明场景做匹配（默认队形带标注）。
    if (segments[1] === 'scenario-catalog' && segments.length === 2 && method === 'GET') {
      json(res, 200, service.listScenarioCatalog(principal));
      return;
    }
    if (segments[1] === 'scenario-catalog' && segments[2] === 'match' && segments.length === 3 && method === 'GET') {
      const declaredScenarioId = url.searchParams.get('declaredScenarioId');
      const appDefaultScenarioId = url.searchParams.get('appDefaultScenarioId');
      json(res, 200, { item: service.matchScenario({
        appId: identifier(url.searchParams.get('appId')),
        inputArtifactTypes: url.searchParams.getAll('inputArtifact'),
        ...(declaredScenarioId ? { declaredScenarioId } : {}),
        ...(appDefaultScenarioId ? { appDefaultScenarioId } : {}),
      }, principal) });
      return;
    }
    // SCN-02/03：队形声明的读取与写入面——格式封闭校验与审计在服务方法内。
    if (segments[1] === 'formation-declarations' && segments.length === 2 && method === 'GET') {
      const formationId = identifier(url.searchParams.get('formationId'));
      const scenarioId = identifier(url.searchParams.get('scenarioId'));
      const item = FORMATION_IDS.some((formation) => formation.id === formationId)
        ? service.getFormationDeclaration(formationId as FormationId, scenarioId, principal)
        : undefined;
      json(res, 200, { item: item ?? null });
      return;
    }
    if (segments[1] === 'formation-declarations' && segments.length === 2 && method === 'PUT') {
      const body = objectBody(await readBody(req));
      const formationId = identifier(body.formationId);
      if (!FORMATION_IDS.some((formation) => formation.id === formationId)) {
        throw new PlatformError('REQUEST_JSON_INVALID', 'formationId');
      }
      json(res, 201, { item: service.putFormationDeclaration({
        formationId: formationId as FormationId,
        scenarioId: identifier(body.scenarioId),
        version: Number(body.version),
        declaration: body.declaration,
        ...(body.coauthorStructure !== undefined
          ? { coauthorStructure: body.coauthorStructure as CoauthorDeclaration }
          : {}),
      }, principal) });
      return;
    }
    // ORC-07：缺陷模式验证与责任岗位预检清单。C-43：verifierRoleId 由服务端主体解析，
    // 请求体不再传入/自填验证岗位。
    if (segments[1] === 'defect-patterns' && segments.length === 4 && segments[3] === 'verify' && method === 'POST') {
      const body = objectBody(await readBody(req));
      json(res, 200, {
        item: service.verifyDefectPattern(segments[2], {
          accepted: body.accepted === true,
          note: typeof body.note === 'string' ? body.note : '',
        }, principal),
      });
      return;
    }
    if (segments[1] === 'defect-patterns' && segments.length === 3 && method === 'GET') {
      json(res, 200, { item: service.defectPattern(segments[2], principal) ?? null });
      return;
    }
    if (segments[1] === 'defect-patterns' && segments.length === 2 && method === 'GET') {
      json(res, 200, { items: service.defectPrecheck(identifier(url.searchParams.get('roleId')), principal) });
      return;
    }
    // OPS-04：缺陷台账登记与查询（授权在服务方法内：登记 run.reconcile，查询 audit.read；
    // 同编号幂等——重复登记返回 200 与既有行，首次登记返回 201）。
    if (segments[1] === 'defects') {
      if (segments.length === 2 && method === 'POST') {
        const body = objectBody(await readBody(req));
        const result = service.recordDefect({
          defectId: String(body.defectId ?? ''),
          rootCause: String(body.rootCause ?? ''),
          ...(Array.isArray(body.reproRefs) ? { reproRefs: body.reproRefs.map(String) } : {}),
          ...(typeof body.status === 'string' ? { status: body.status as DefectStatus } : {}),
        }, principal);
        json(res, result.created ? 201 : 200, result);
        return;
      }
      if (segments.length === 2 && method === 'GET') {
        json(res, 200, service.defects(principal));
        return;
      }
      if (segments.length === 3 && method === 'GET') {
        json(res, 200, { item: service.defect(identifier(segments[2]), principal) ?? null });
        return;
      }
    }
    // SCN-05：跨应用接力交接留痕读口（只读；登记只来自部署配置）。
    if (segments[1] === 'relays' && segments[2] === 'handoffs' && segments.length === 3 && method === 'GET') {
      json(res, 200, {
        items: service.relayHandoffs(url.searchParams.get('formationId') ?? undefined, principal),
      });
      return;
    }
    // AUT-05：战绩驱动的首次放宽申请（只开待确认决定包；确认走 /api/decisions/:id/decide）。
    if (segments[1] === 'autonomy' && segments[2] === 'relaxation-requests'
      && segments.length === 3 && method === 'POST') {
      const body = objectBody(await readBody(req));
      json(res, 200, service.requestAutonomyRelaxation({
        roleId: identifier(body.roleId),
        scenarioId: identifier(body.scenarioId),
        action: body.action === 'release' ? 'release' : 'other',
        tenantCap: body.tenantCap as 'A0' | 'A1' | 'A2' | 'A3',
        thresholds: body.thresholds as { relaxCompleted: number; relaxCorrectedRate: number; tightenCorrectedRate: number },
        ...(typeof body.environmentChanged === 'boolean' ? { environmentChanged: body.environmentChanged } : {}),
        ...(body.tier === 'junior' || body.tier === 'senior' || body.tier === 'expert' || body.tier === null
          ? { tier: body.tier } : {}),
      }, principal));
      return;
    }
    if (segments[1] === 'quotas' && segments.length === 2 && method === 'GET') {
      json(res, 200, service.quotaFacts(principal));
      return;
    }
    // E3-4 unified todos: questions, open reviews and delivered packages on one read surface,
    // each item keeping its own kind and resolution verb.
    if (segments[1] === 'todos' && segments.length === 2 && method === 'GET') {
      json(res, 200, { items: service.pendingTodos(principal) });
      return;
    }
    // ── WP-13 决定包：列表 / 我的待办 / 详情 / 开包 / 裁决 / 撤回 / 改派（鉴权在 service 方法内） ──
    if (segments[1] === 'decisions') {
      if (segments.length === 3 && segments[2] === 'todo' && method === 'GET') {
        json(res, 200, decisionPageJson(service.decisionTodo(principal, limit(), offset())));
        return;
      }
      if (segments.length === 2 && method === 'GET') {
        const status = decisionStatus(url.searchParams.get('status'));
        const query: DecisionPackageQuery = {
          ...(url.searchParams.get('runId') !== null ? { runId: url.searchParams.get('runId') as string } : {}),
          ...(url.searchParams.get('workId') !== null ? { workId: url.searchParams.get('workId') as string } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(url.searchParams.get('assignee') !== null ? { assignee: url.searchParams.get('assignee') as string } : {}),
          limit: limit(),
          offset: offset(),
        };
        json(res, 200, decisionPageJson(service.listDecisionPackages(query, principal)));
        return;
      }
      if (segments.length === 2 && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 201, decisionPackageJson(service.openDecisionPackage({
          packageId: identifier(body.packageId),
          subject: String(body.subject ?? ''),
          scenarioId: identifier(body.scenarioId),
          evidence: body.evidence as OpenDecisionPackageInput['evidence'],
          options: body.options as OpenDecisionPackageInput['options'],
          recommendation: String(body.recommendation ?? ''),
          counterEvidence: body.counterEvidence as OpenDecisionPackageInput['counterEvidence'],
          ...(body.rejectedOptions !== undefined
            ? { rejectedOptions: body.rejectedOptions as readonly string[] }
            : {}),
          validUntil: String(body.validUntil ?? ''),
          waitPolicy: body.waitPolicy as OpenDecisionPackageInput['waitPolicy'],
          routing: body.routing as OpenDecisionPackageInput['routing'],
          runId: identifier(body.runId),
          ...(body.workId !== undefined ? { workId: body.workId as string | null } : {}),
        }, principal)));
        return;
      }
      if (segments.length === 3 && method === 'GET') {
        json(res, 200, decisionPackageJson(service.getDecisionPackage(segments[2], principal)));
        return;
      }
      if (segments.length === 4 && method === 'POST' && segments[3] === 'decide') {
        const body = objectBody(await readBody(req));
        if (body.outcome !== 'approve' && body.outcome !== 'reject') {
          throw new PlatformError('REQUEST_JSON_INVALID', 'outcome');
        }
        json(res, 200, decisionPackageJson(service.decideDecisionPackage(segments[2], {
          outcome: body.outcome,
          note: String(body.note ?? ''),
        }, principal)));
        return;
      }
      if (segments.length === 4 && method === 'POST' && segments[3] === 'withdraw') {
        const body = objectBody(await readBody(req));
        json(res, 200, decisionPackageJson(service.withdrawDecisionPackage(segments[2], {
          ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
        }, principal)));
        return;
      }
      if (segments.length === 4 && method === 'POST' && segments[3] === 'reassign') {
        const body = objectBody(await readBody(req));
        if (typeof body.assignee !== 'string' || !body.assignee.trim()) {
          throw new PlatformError('REQUEST_JSON_INVALID', 'assignee');
        }
        json(res, 200, decisionPackageJson(service.reassignDecisionPackage(segments[2], {
          assignee: body.assignee,
          // 工作台合同里的 reason 就是改派备注（内核分派记录固定记 MANUAL_DISPATCH）。
          ...(typeof body.reason === 'string' ? { note: body.reason } : {}),
        }, principal)));
        return;
      }
    }
    // ── WP-13 全局停止：查看 / 触发（原因必填）/ 解除（第二确认人必填） ──
    if (segments[1] === 'global-stop') {
      if (segments.length === 2 && method === 'GET') {
        json(res, 200, service.globalStopView(principal));
        return;
      }
      if (segments.length === 3 && segments[2] === 'trigger' && method === 'POST') {
        const body = objectBody(await readBody(req));
        if (typeof body.reason !== 'string' || !body.reason.trim()) {
          throw new PlatformError('REQUEST_JSON_INVALID', 'reason');
        }
        json(res, 200, service.triggerGlobalStop({ reason: body.reason }, principal).state);
        return;
      }
      if (segments.length === 3 && segments[2] === 'release' && method === 'POST') {
        const body = objectBody(await readBody(req));
        // 第二确认人是解除动作的授权事实（须与操作者不同人），缺省按未获授权拒绝。
        if (typeof body.confirmationBy !== 'string' || !body.confirmationBy.trim()) {
          throw new AuthorizationError('GLOBAL_STOP_RELEASE_UNCONFIRMED', '解除全局停止需要第二人确认');
        }
        const released = service.releaseGlobalStop({
          confirmationBy: body.confirmationBy,
          ...(typeof body.reason === 'string' ? { note: body.reason } : {}),
        }, principal);
        // 合同形状是停止状态视图；rearmed 是解除后重启受阻派发的实数，如实一并给出。
        json(res, 200, { ...released.state, rearmed: released.rearmed });
        return;
      }
    }
    // E4-6 global search across works, runs, projects and apps.
    if (segments[1] === 'search' && segments.length === 2 && method === 'GET') {
      json(res, 200, { items: service.globalSearch(url.searchParams.get('q') ?? '', principal) });
      return;
    }
    if (segments[1] === 'audit' && segments[2] === 'export' && method === 'GET') {
      const numeric = (value: string | null): number | undefined => {
        if (value === null) return undefined;
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 0) throw new PlatformError('AUDIT_EXPORT_RANGE_INVALID');
        return parsed;
      };
      const result = service.auditExport(principal, {
        ...(url.searchParams.get('target') ? { target: url.searchParams.get('target') as string } : {}),
        ...(numeric(url.searchParams.get('after')) !== undefined ? { after: numeric(url.searchParams.get('after')) as number } : {}),
        ...(numeric(url.searchParams.get('limit')) !== undefined ? { limit: numeric(url.searchParams.get('limit')) as number } : {}),
        // C-31：翻页续链——上一页返回的 headDigest 原样回传，服务端校验后作链初值。
        ...(url.searchParams.get('headDigest') ? { headDigest: url.searchParams.get('headDigest') as string } : {}),
      });
      const text = result.lines.length ? `${result.lines.join('\n')}\n` : '';
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Audit-Head': result.headDigest,
        'X-Audit-Last-Sequence': String(result.lastSequence),
      });
      res.end(text);
      return;
    }
    if (segments[1] === 'fs' && segments.length === 3 && segments[2] === 'pick' && method === 'POST') {
      service.authorizePick(principal);
      json(res, 200, { path: await pickLocalDirectory() });
      return;
    }
    // ── E5/E7 工作台运行数据只读端点（鉴权在 service 方法内，路由不重复判定） ──
    if (segments[1] === 'coverage-matrix' && segments.length === 2 && method === 'GET') {
      json(res, 200, await service.coverageMatrix(principal));
      return;
    }
    if (segments[1] === 'issues' && segments.length === 2 && method === 'GET') {
      json(res, 200, service.issues(principal, {
        ...(url.searchParams.get('workId') !== null ? { workId: url.searchParams.get('workId') as string } : {}),
        ...(url.searchParams.get('runId') !== null ? { runId: url.searchParams.get('runId') as string } : {}),
        // ORC-09：运行事实带角色与场景两个标签，两个过滤都从这里进入服务。
        ...(url.searchParams.get('roleId') ? { roleId: url.searchParams.get('roleId') as string } : {}),
        ...(url.searchParams.get('scenarioId') ? { scenarioId: url.searchParams.get('scenarioId') as string } : {}),
      }));
      return;
    }
    // ── WB-07 用量与运行诊断（鉴权在 service 方法内，路由不重复判定） ──
    if (segments[1] === 'usage' && segments[2] === 'works' && segments.length === 4 && method === 'GET') {
      json(res, 200, service.workUsage(segments[3], principal));
      return;
    }
    // ── ENT-07 用量上报入库与对账（鉴权在 service 方法内，路由不重复判定） ──
    if (segments[1] === 'usage' && segments[2] === 'works' && segments.length === 5 && segments[4] === 'reports' && method === 'POST') {
      const outcome = service.submitUsageReport(segments[3], objectBody(await readBody(req)), principal, idempotencyKeyOf(req));
      json(res, outcome.outcome === 'INSERTED' ? 201 : 200, outcome);
      return;
    }
    if (segments[1] === 'usage' && segments[2] === 'works' && segments.length === 5 && segments[4] === 'reconcile' && method === 'POST') {
      json(res, 200, service.reconcileUsage(segments[3], objectBody(await readBody(req)), principal));
      return;
    }
    if (segments[1] === 'usage' && segments[2] === 'diagnosis' && segments.length === 3 && method === 'GET') {
      json(res, 200, service.runDiagnosis(principal));
      return;
    }
    if (segments[1] === 'projects') {
      if (segments.length === 2 && method === 'GET') {
        json(res, 200, { items: service.listProjects(principal) });
        return;
      }
      if (segments.length === 2 && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 201, service.createProject(
          { name: body.name as string, code: body.code as string | undefined },
          principal,
          idempotencyKeyOf(req),
        ));
        return;
      }
      // E6 GET /api/projects/:id/profile：项目档案面板输入事实（鉴权在 service 方法内）。
      if (segments.length === 4 && segments[3] === 'profile' && method === 'GET') {
        json(res, 200, await service.projectProfile(principal, segments[2]));
        return;
      }
      // PRJ-07 POST /api/projects/:id/activate：写当前项目偏好，不改业务事实。
      if (segments.length === 4 && segments[3] === 'activate' && method === 'POST') {
        json(res, 200, service.activateProject(segments[2], principal));
        return;
      }
      if (segments.length === 4 && segments[3] === 'workspaces') {
        if (method === 'GET') {
          json(res, 200, { items: service.projectWorkspaces(segments[2], principal) });
          return;
        }
        if (method === 'POST') {
          const body = objectBody(await readBody(req));
          json(res, 201, await service.createWorkspace({
            projectId: segments[2], name: body.name as string, directory: body.directory as string,
            ...(body.outputDirectory !== undefined ? { outputDirectory: body.outputDirectory as string } : {}),
            ...(body.executionDirectory !== undefined ? { executionDirectory: body.executionDirectory as string } : {}),
          }, principal));
          return;
        }
      }
    }
    if (segments[1] === 'works') {
      if (segments.length === 3 && segments[2] === 'query' && method === 'GET') {
        // E4-3: server-side filter + keyset cursor; offset pagination stays on /api/works.
        const param = (name: string) => {
          const value = url.searchParams.get(name);
          return value === null || value === '' ? undefined : value;
        };
        const state = param('state');
        const result = service.queryWorks({
          ...(param('projectId') !== undefined ? { projectId: param('projectId') } : {}),
          ...(param('appId') !== undefined ? { appId: param('appId') } : {}),
          ...(param('batch') !== undefined ? { batch: param('batch') } : {}),
          ...(param('workspaceId') !== undefined ? { workspaceId: param('workspaceId') } : {}),
          ...(state !== undefined ? { state: state as 'ACTIVE' | 'ARCHIVED' } : {}),
          ...(param('q') !== undefined ? { q: param('q') } : {}),
        }, param('cursor') ?? null, limit(50), principal);
        json(res, 200, { items: result.items.map(publicWork), nextCursor: result.nextCursor });
        return;
      }
      // WB-10 facets must match before the generic /api/works/:id read below, which would
      // otherwise treat "facets" as a Work id.
      if (segments.length === 3 && segments[2] === 'facets' && method === 'GET') {
        json(res, 200, service.workFacets(principal));
        return;
      }
      if (segments.length === 2 && method === 'GET') {
        const param = (name: string) => {
          const value = url.searchParams.get(name);
          return value === null || value === '' ? undefined : value;
        };
        const state = param('state');
        json(res, 200, service.listWorks(state as 'ACTIVE' | 'ARCHIVED' | undefined, offset(), limit(), principal, {
          ...(param('appId') !== undefined ? { appId: param('appId') } : {}),
          ...(param('batch') !== undefined ? { batch: param('batch') } : {}),
          ...(param('workspaceId') !== undefined ? { workspaceId: param('workspaceId') } : {}),
        }));
        return;
      }
      if (segments.length === 2 && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(
          res,
          201,
          service.createWork(
            {
              projectId: body.projectId as string,
              appId: body.appId as string,
              appVersion: body.appVersion as string,
              title: body.title as string,
              ...(body.workspaceId !== undefined ? { workspaceId: body.workspaceId as string } : {}),
              ...(body.goal !== undefined ? { goal: body.goal as string } : {}),
              ...(body.batch !== undefined ? { batch: body.batch as string } : {}),
            },
            principal,
            idempotencyKeyOf(req),
          ),
        );
        return;
      }
      if (segments.length === 3 && method === 'GET') {
        // 记录全量原样外发，仅叠 revision（缺省按 1）与 assignee（未标注为 null）。
        const work = service.getWork(segments[2], principal);
        json(res, 200, { ...work, revision: workRevisionOf(work), assignee: work.assignee ?? null });
        return;
      }
      // ── WB-09 工作协作四端点：PATCH 修改、POST 改派、GET/POST 评论 ──
      if (matchWorkCollabRoute(method, segments) !== null) {
        const collab = await handleWorkCollabRequest(service.workCollab(principal), {
          method,
          segments,
          query: url.searchParams,
          readJsonBody: () => readBody(req),
          principal,
        });
        if (collab !== null) {
          json(res, collab.status, collab.body);
          return;
        }
      }
      if (segments.length === 4 && segments[3] === 'workspace' && method === 'PUT') {
        const body = objectBody(await readBody(req));
        if (typeof body.workspaceId !== 'string') throw new PlatformError('WORKSPACE_REQUIRED');
        json(res, 200, service.bindWorkWorkspace(segments[2], body.workspaceId, principal));
        return;
      }
      if (segments.length === 4 && segments[3] === 'conversation' && method === 'GET') {
        json(res, 200, service.workConversation(segments[2], principal));
        return;
      }
      // PLT-01：Work 基线的只读投影（先按 Work 可见性鉴权，读的是库内权威行，不回显角色自报）。
      if (segments.length === 4 && segments[3] === 'baseline' && method === 'GET') {
        service.getWork(segments[2], principal);
        const rawVersion = url.searchParams.get('version');
        if (rawVersion === null || rawVersion === '') {
          json(res, 200, service.workBaseline(segments[2]));
          return;
        }
        const version = Number(rawVersion);
        if (!Number.isSafeInteger(version) || version < 1) {
          throw new PlatformError('REQUEST_JSON_INVALID', 'version');
        }
        json(res, 200, service.workBaseline(segments[2], version));
        return;
      }
      // PLT-01：投影校验（作业目录携带的不可变投影 vs 库内基线；不符回 409 + PROJECTION_MISMATCH）。
      if (segments.length === 5 && segments[3] === 'baseline' && segments[4] === 'verify' && method === 'POST') {
        service.getWork(segments[2], principal);
        const body = objectBody(await readBody(req));
        const projection = body.projection as Record<string, unknown> | undefined;
        if (
          projection === null || typeof projection !== 'object' || Array.isArray(projection)
          || typeof projection.workId !== 'string'
          || !Number.isSafeInteger(projection.baselineVersion)
          || !Array.isArray(projection.bindings)
          || projection.bindings.some((binding) => binding === null || typeof binding !== 'object')
        ) {
          throw new PlatformError('REQUEST_JSON_INVALID', 'projection');
        }
        const verdict = service.verifyWorkBaselineProjection(projection as unknown as WorkBaselineProjection);
        json(res, verdict.ok ? 200 : 409, verdict);
        return;
      }
      if (segments.length === 4 && segments[3] === 'draft') {
        if (method === 'GET') {
          json(res, 200, service.workDraft(segments[2], principal));
          return;
        }
        if (method === 'PUT') {
          const body = objectBody(await readBody(req));
          json(res, 200, service.saveWorkDraft(segments[2], body.text, body.expectedRevision, principal));
          return;
        }
      }
      if (segments.length === 4 && segments[3] === 'archive' && method === 'POST') {
        json(res, 200, service.archiveWork(segments[2], principal));
        return;
      }
      // ORC-02：Work 级持久取消（隔离 + 级联停止 + 未收口对账；幂等）。
      if (segments.length === 4 && segments[3] === 'cancel' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, await service.cancelWork(segments[2], {
          ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
        }, principal));
        return;
      }
      // ORC-06：受审计的预算扩限（只上调、必须带原因；鉴权与校验在 service 方法内）。
      if (segments.length === 4 && segments[3] === 'budget-extension' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, service.extendWorkBudget(segments[2], {
          ...(body.maxSteps !== undefined ? { maxSteps: body.maxSteps as number } : {}),
          ...(body.maxTokens !== undefined ? { maxTokens: body.maxTokens as number } : {}),
          ...(body.maxDurationMs !== undefined ? { maxDurationMs: body.maxDurationMs as number } : {}),
        }, String(body.reason ?? ''), principal));
        return;
      }
      // ── E2/E3/E4 计划数据端点（鉴权与工作可见性在 service 方法内） ──
      if (segments.length === 4 && segments[3] === 'plan-activity' && method === 'GET') {
        json(res, 200, service.workPlanActivity(segments[2], principal));
        return;
      }
      if (segments.length === 4 && segments[3] === 'plan' && method === 'GET') {
        json(res, 200, service.workPlan(segments[2], principal));
        return;
      }
      if (segments.length === 5 && segments[3] === 'plan' && segments[4] === 'reassign' && method === 'POST') {
        const body = objectBody(await readBody(req));
        if (!Array.isArray(body.changes) || typeof body.expectedPlanRevision !== 'number') {
          throw new PlatformError('REQUEST_JSON_INVALID', 'changes');
        }
        // Reassignment returns the outcome (ok true/false) with 200: a rejected change is a
        // domain answer the workbench renders, not an HTTP failure.
        json(res, 200, service.reassignWorkPlan(segments[2], {
          changes: body.changes as PlanReassignRequest['changes'],
          expectedPlanRevision: body.expectedPlanRevision,
        }, principal));
        return;
      }
      if (segments.length === 4 && segments[3] === 'runs' && method === 'GET') {
        const page = service.runsForWork(segments[2], offset(), limit(), principal);
        json(res, 200, { ...page, items: page.items.map(publicRun) });
        return;
      }
      // 只读派生投影：工作会话↔Run 运行视图（即时派生，不落第二权威表、不写回会话日志）。
      if (segments.length === 6 && segments[3] === 'runs' && segments[5] === 'conversation' && method === 'GET') {
        json(res, 200, service.runConversation(segments[2], segments[4], principal));
        return;
      }
      if (segments.length === 4 && segments[3] === 'runs' && method === 'POST') {
        const body = objectBody(await readBody(req));
        if (!('input' in body)) throw new PlatformError('REQUEST_JSON_INVALID', 'input');
        // D26：D20 的场景/风险等级、幂等键与授权复核上下文在此接线；身份只来自 Principal。
        assertNoIdentityInBody(body);
        // CR-04（2026-12-22 主控裁定）：发起来源（source）白名单透传——会话追问的 composer 携带
        // source:'chat'（服务端据此落库审计/血缘）；'page'/缺省走服务端默认；其他值显式拒绝，
        // 不静默降级（service.ts 对非法 source 仍会再校验一次）。
        let chatSource: { source?: 'chat' } = {};
        if (body.source !== undefined) {
          if (body.source === 'chat') chatSource = { source: 'chat' };
          else if (body.source !== 'page') throw new PlatformError('RUN_ANCHOR_SOURCE_INVALID', String(body.source));
        }
        const admission = admissionOptions(body);
        const run = service.createWorkRun(segments[2], body.input, principal, {
          ...chatSource,
          ...(body.modelSelectionId !== undefined
            ? { modelSelectionId: body.modelSelectionId as string }
            : {}),
          ...(body.modelOptions !== undefined ? { modelOptions: body.modelOptions } : {}),
          // KT-2：输入工件类型声明（服务端调用方按权威元数据给出）；形状由服务层封闭校验。
          ...(body.inputArtifacts !== undefined ? { inputArtifacts: body.inputArtifacts as string[] } : {}),
          ...(body.knowledgeMode === 'OFF' || body.knowledgeMode === 'ON'
            ? { knowledgeMode: body.knowledgeMode as 'OFF' | 'ON' }
            : {}),
          // H01-04：trainingArmId 只作为已批准 arm 的引用透传；授权由服务层按
          // experimentPolicy + 训练台账裁决，员工请求体不能自行授权 OFF。
          ...(typeof body.trainingArmId === 'string' ? { trainingArmId: body.trainingArmId } : {}),
          ...admission,
        });
        json(res, 201, { ...publicRun(run), admission: admissionProjection(service, principal, body, runScenarioOf(run)) });
        return;
      }
      if (segments.length === 4 && segments[3] === 'formation' && method === 'GET') {
        json(res, 200, service.getWorkFormation(segments[2], principal));
        return;
      }
      if (segments.length === 4 && segments[3] === 'formation' && method === 'POST') {
        const body = objectBody(await readBody(req));
        assertNoIdentityInBody(body);
        json(res, 201, service.startWorkFormation(segments[2], body as FormationStartInput, principal));
        return;
      }
      // ORC-03：编排者建议入口——控制面裁决后仅返回 accepted/拒绝码，不替编排者执行操作。
      if (segments.length === 4 && segments[3] === 'orchestrator-proposals' && method === 'POST') {
        const body = objectBody(await readBody(req));
        assertNoIdentityInBody(body);
        json(res, 201, service.submitOrchestratorProposal(segments[2], body, principal));
        return;
      }
      // QCP-01：同 Work 平级复核 Run 创建——落 peer_review_runs 台账并返回独立规格。
      if (segments.length === 4 && segments[3] === 'peer-reviews' && method === 'POST') {
        const body = objectBody(await readBody(req));
        assertNoIdentityInBody(body);
        json(res, 201, await service.createPeerReviewRun(segments[2], {
          sourceRunId: body.sourceRunId as string,
          reviewerRoleId: body.reviewerRoleId as string,
          ...(body.writingRoleIds === undefined ? {} : { writingRoleIds: body.writingRoleIds as string[] }),
          ...(body.visibleInputs === undefined ? {} : { visibleInputs: body.visibleInputs as string[] }),
        }, principal));
        return;
      }
      if (segments.length === 4 && segments[3] === 'binding' && method === 'GET') {
        json(res, 200, { binding: service.workBinding(segments[2], principal) ?? null });
        return;
      }
      if (segments.length === 4 && segments[3] === 'context' && method === 'GET') {
        json(res, 200, service.resolveWorkContext(segments[2], principal, {
          ...(url.searchParams.get('sessionId') ? { sessionId: url.searchParams.get('sessionId') as string } : {}),
          ...(url.searchParams.get('domainId') ? { domainId: url.searchParams.get('domainId') as string } : {}),
        }));
        return;
      }
      if (segments.length === 4 && segments[3] === 'bindings') {
        if (method === 'GET') {
          json(res, 200, { items: service.workBindingHistory(segments[2], principal) });
          return;
        }
        if (method === 'POST') {
          const body = objectBody(await readBody(req));
          json(res, 201, service.bindWorkSession({
            workId: segments[2],
            domainId: body.domainId as string,
            sessionId: body.sessionId as string,
            releaseDigest: body.releaseDigest as string,
            ...(body.workspaceId !== undefined ? { workspaceId: body.workspaceId as string } : {}),
            ...(body.relation !== undefined ? { relation: body.relation as 'primary' | 'fork' | 'reopened' } : {}),
            ...(body.sourceWorkId !== undefined ? { sourceWorkId: body.sourceWorkId as string } : {}),
          }, principal));
          return;
        }
      }
      if (segments.length === 4 && segments[3] === 'submissions' && method === 'GET') {
        json(res, 200, { items: service.submissionsForWork(segments[2], principal) });
        return;
      }
      if (segments.length === 4 && segments[3] === 'input-baselines') {
        if (method === 'GET') {
          const result = service.inputBaselinesForWork(segments[2], offset(), limit(), principal);
          json(res, 200, { total: result.total, items: result.items });
          return;
        }
        if (method === 'POST') {
          const body = objectBody(await readBody(req));
          json(res, 201, service.appendInputBaseline(segments[2], {
            sourceRef: body.sourceRef as string,
            digest: body.digest as string,
          }, principal));
          return;
        }
      }
      if (segments.length === 4 && segments[3] === 'delivery-packages') {
        if (method === 'GET') {
          const result = service.deliveryPackagesForWork(segments[2], offset(), limit(), principal);
          json(res, 200, { total: result.total, items: result.items });
          return;
        }
        if (method === 'POST') {
          const body = objectBody(await readBody(req));
          json(res, 201, service.sealDeliveryPackage(segments[2], {
            runId: body.runId as string,
            ...(body.note !== undefined ? { note: body.note as string } : {}),
          }, principal));
          return;
        }
      }
    }
    if (segments[1] === 'domains') {
      if (segments.length === 2 && method === 'GET') {
        json(res, 200, { items: service.listDomains(principal) });
        return;
      }
      if (segments.length === 2 && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 201, service.registerDomain({
          owner: (body.owner as string | undefined) ?? principal.orgId ?? ('owner:' + principal.actorId),
          kind: (body.kind as 'local' | 'hosted' | undefined) ?? 'local',
          ...(body.deploymentRef !== undefined ? { deploymentRef: body.deploymentRef as string } : {}),
          capabilities: Array.isArray(body.capabilities) ? body.capabilities as string[] : [],
        }, principal));
        return;
      }
      if (segments.length === 4 && segments[3] === 'state' && method === 'PUT') {
        const body = objectBody(await readBody(req));
        if (!Number.isSafeInteger(body.expectedRevision)) throw new PlatformError('DOMAIN_INVALID', 'expectedRevision');
        json(res, 200, service.setDomainState(
          segments[2], body.state as 'HEALTHY' | 'DEGRADED' | 'UNKNOWN', body.expectedRevision as number, principal,
        ));
        return;
      }
    }
    if (segments[1] === 'sessions') {
      if (segments.length === 3 && method === 'GET') {
        // Reverse lookup: the native shell knows only a sessionId; resolve its Work, or null.
        const resolved = service.workForSession(segments[2], principal);
        json(res, 200, {
          sessionId: segments[2],
          work: resolved?.work ?? null,
          binding: resolved?.binding ?? null,
        });
        return;
      }
    }
    if (segments[1] === 'submissions') {
      if (segments.length === 2 && method === 'POST') {
        const body = objectBody(await readBody(req));
        // The trusted submitter is the authenticated principal, never a body-supplied actor.
        json(res, 201, service.recordSubmission({
          workId: body.workId as string,
          domainId: body.domainId as string,
          sessionId: body.sessionId as string,
          requestId: body.requestId as string,
          submittedBy: principal.actorId,
          ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
          input: body.input,
        }, principal));
        return;
      }
      if (segments.length === 4 && method === 'POST') {
        const body = objectBody(await readBody(req));
        switch (segments[3]) {
          case 'acknowledge':
            json(res, 200, service.acknowledgeSubmission(segments[2], String(body.admission ?? ''), principal));
            return;
          case 'consume':
            json(res, 200, service.consumeSubmission(segments[2], principal));
            return;
          case 'unknown':
            json(res, 200, service.markSubmissionUnknown(segments[2], String(body.note ?? ''), principal));
            return;
          default:
            break;
        }
      }
    }
    if (segments[1] === 'session-governance') {
      // ADR-0014 §5：平台侧主体撤权登记。读清单与撤销/恢复都走 session.governance 动作，
      // 治理门拒绝（SESSION_SUBJECT_REVOKED）映射 403，让工作台能按码分支。
      if (segments.length === 3 && segments[2] === 'revocations' && method === 'POST') {
        const body = objectBody(await readBody(req));
        assertNoIdentityInBody(body);
        if (body.expectedRevision !== undefined && !Number.isSafeInteger(body.expectedRevision)) {
          throw new PlatformError('GOVERNED_SUBJECT_INVALID', 'expectedRevision');
        }
        json(res, 201, service.revokeSessionSubject(
          String(body.subjectId ?? ''), String(body.reason ?? ''),
          body.expectedRevision === undefined ? undefined : body.expectedRevision as number, principal,
        ));
        return;
      }
      if (segments.length === 3 && segments[2] === 'reinstate' && method === 'POST') {
        const body = objectBody(await readBody(req));
        assertNoIdentityInBody(body);
        if (!Number.isSafeInteger(body.expectedRevision)) throw new PlatformError('GOVERNED_SUBJECT_INVALID', 'expectedRevision');
        json(res, 200, service.reinstateSessionSubject(
          String(body.subjectId ?? ''), body.expectedRevision as number, principal,
        ));
        return;
      }
      if (segments.length === 3 && segments[2] === 'subjects' && method === 'GET') {
        json(res, 200, { items: service.sessionGovernanceSubjects(principal) });
        return;
      }
      if (segments.length === 4 && segments[2] === 'subjects' && method === 'GET') {
        json(res, 200, { subject: service.sessionGovernanceSubject(decodeURIComponent(segments[3]), principal) });
        return;
      }
    }
    if (segments[1] === 'interactions') {
      if (segments.length === 4 && segments[3] === 'answer' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, service.answerInteraction(segments[2], body.answer, principal));
        return;
      }
    }
    if (segments[1] === 'reviews') {
      if (segments.length === 4 && segments[3] === 'decision' && method === 'POST') {
        const body = objectBody(await readBody(req));
        if (Object.keys(body).some(key => !['decision', 'note', 'expectedRevision', 'expectedManifestDigest'].includes(key))) {
          throw new PlatformError('RUN_REVIEW_INVALID', 'unsupported field');
        }
        json(res, 200, service.recordReviewDecision(
          segments[2],
          body.decision as 'APPROVED' | 'REJECTED',
          body.note as string | undefined,
          body.expectedRevision as number,
          body.expectedManifestDigest as string | undefined,
          principal,
        ));
        return;
      }
    }
    if (segments[1] === 'evaluations') {
      // E2-1 fallback: deterministic evaluation sets — expert gold sets stay deferred.
      if (segments.length === 2 && method === 'GET') {
        json(res, 200, { items: service.listEvaluationSets(url.searchParams.get('appId') ?? undefined, principal) });
        return;
      }
      if (segments.length === 2 && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 201, service.createEvaluationSet(
          { appId: body.appId, name: body.name, description: body.description, entries: body.entries },
          principal,
        ));
        return;
      }
      if (segments.length === 3 && method === 'GET') {
        json(res, 200, service.getEvaluationSet(segments[2], principal));
        return;
      }
      if (segments.length === 4 && segments[3] === 'evaluate' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, service.evaluateEvaluationSet(segments[2], body.runId as string, principal));
        return;
      }
      if (segments.length === 4 && segments[3] === 'runs' && method === 'GET') {
        json(res, 200, { items: service.listEvaluationRuns(segments[2], principal) });
        return;
      }
      if (segments.length === 4 && segments[3] === 'archive' && method === 'POST') {
        json(res, 200, service.archiveEvaluationSet(segments[2], principal));
        return;
      }
    }
    if (segments[1] === 'evaluation-runs' && segments.length === 3 && method === 'GET') {
      json(res, 200, service.getEvaluationRun(segments[2], principal));
      return;
    }
    if (segments[1] === 'delivery-packages') {
      if (segments.length === 3 && method === 'GET') {
        json(res, 200, service.getDeliveryPackage(segments[2], principal));
        return;
      }
      if (segments.length === 4 && method === 'POST') {
        const body = objectBody(await readBody(req));
        if (segments[3] === 'deliver') {
          json(res, 200, await service.deliverVerifiedPackage(segments[2], body.note, body.expectedRevision as number, principal));
          return;
        }
        if (segments[3] === 'acknowledge') {
          json(res, 200, service.acknowledgeDeliveryPackage(segments[2], body.note, body.expectedRevision as number, principal));
          return;
        }
        if (segments[3] === 'withdraw') {
          json(res, 200, service.withdrawDeliveryPackage(segments[2], body.reason, body.expectedRevision as number, principal));
          return;
        }
        if (segments[3] === 'supersede') {
          json(res, 200, service.supersedeDeliveryPackage(segments[2], body.supersededBy, body.expectedRevision as number, principal));
          return;
        }
      }
    }
    if (segments[1] === 'recalls' && segments.length === 3 && method === 'POST') {
      // DLV-05：缺陷召回——impact 只读查影响面；request 经专用撤回通道派发（不走普通队列）。
      const body = objectBody(await readBody(req));
      const defect = objectBody(body.defect);
      if (segments[2] === 'impact') {
        json(res, 200, service.recallImpactQuery(principal, defect as DefectRef));
        return;
      }
      if (segments[2] === 'request') {
        const dispatch = objectBody(body.dispatch);
        json(res, 200, service.recallRequest(principal, defect as DefectRef, {
          tenantId: String(dispatch.tenantId ?? ''),
          ...(typeof dispatch.requestId === 'string' && dispatch.requestId.trim()
            ? { requestId: dispatch.requestId }
            : {}),
        }));
        return;
      }
    }
    if (segments[1] === 'residency') {
      // I18-02：区域驻留——计划读写与多区域五面取证；计划形状校验在 service 内完成。
      if (segments.length === 3 && segments[2] === 'plan' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, service.residencyPlanPut(objectBody(body.plan) as unknown as RegionResidencyPlan, principal));
        return;
      }
      if (segments.length === 2 && method === 'GET') {
        json(res, 200, { plan: service.residencyPlanOf(principal) });
        return;
      }
      if (segments.length === 3 && segments[2] === 'evidence' && method === 'POST') {
        const body = objectBody(await readBody(req));
        const regions = (Array.isArray(body.regions) ? body.regions : [])
          .filter((region): region is string => typeof region === 'string' && region.trim().length > 0)
          .map((region) => region.trim());
        json(res, 200, { items: service.residencyEvidence(regions, principal) });
        return;
      }
    }
    if (segments[1] === 'clinical-corrections') {
      // EL-11：临床纠错 v1（CLINICAL_CORRECTION_V1 默认关）。授权口径与旧纠错入口一致（work.edit），
      // 身份/项目范围一律服务端绑定；旧 ORC-08 /api/runs/:id/corrections 路径原样保留，不降权。
      authorizeAdmin('work.edit');
      if (segments.length === 3 && segments[2] === 'guard' && method === 'POST') {
        json(res, 200, service.guardClinicalCaptureV1(principal, objectBody(await readBody(req))));
        return;
      }
      if (segments.length === 3 && segments[2] === 'preview' && method === 'POST') {
        json(res, 200, service.previewClinicalCorrectionV1(principal, objectBody(await readBody(req))));
        return;
      }
      if (segments.length === 3 && segments[2] === 'confirm' && method === 'POST') {
        json(res, 200, service.confirmClinicalCorrectionV1(principal, objectBody(await readBody(req))));
        return;
      }
      if (segments.length === 3 && segments[2] === 'effect' && method === 'GET') {
        const projectId = url.searchParams.get('projectId') ?? undefined;
        json(res, 200, { items: service.clinicalCorrectionEffectViewV1(principal, projectId) });
        return;
      }
      if (segments.length === 3 && segments[2] === 'sla' && method === 'POST') {
        json(res, 200, service.clinicalCorrectionSlaEvaluateV1(principal, objectBody(await readBody(req))));
        return;
      }
    }
    if (segments[1] === 'runs') {
      if (segments.length === 5 && segments[3] === 'corrections' && segments[4] === 'preview' && method === 'POST') {
        authorizeAdmin('work.edit');
        json(res, 200, service.previewHumanCorrections(segments[2], principal, objectBody(await readBody(req))));
        return;
      }
      // ORC-08：人工纠正写入口——纠正事实落库并留审计，知识信号按服务既有降级发出；
      // 未装配知识服务时仍记录纠正并返回 200，不伪造信号。
      if (segments.length === 4 && segments[3] === 'corrections' && method === 'POST') {
        authorizeAdmin('work.edit');
        const body = objectBody(await readBody(req));
        if (typeof body.note !== 'string' || body.note.trim() === '') {
          throw new PlatformError('REQUEST_JSON_INVALID', 'note');
        }
        if (Object.keys(body).some((k) => k !== 'note' && k !== 'clinical')) {
          throw new PlatformError('CORRECTION_INPUT_INVALID');
        }
        json(res, 200, { correction: service.recordHumanCorrection(segments[2], body.note, principal, body.clinical) });
        return;
      }
      if (segments.length === 3 && segments[2] === 'query' && method === 'GET') {
        // E4-3: server-side filter + keyset cursor; offset pagination stays on /api/runs.
        const param = (name: string) => {
          const value = url.searchParams.get(name);
          return value === null || value === '' ? undefined : value;
        };
        const state = param('state');
        const result = service.queryRuns({
          ...(param('appId') !== undefined ? { appId: param('appId') } : {}),
          ...(param('workId') !== undefined ? { workId: param('workId') } : {}),
          ...(param('projectId') !== undefined ? { projectId: param('projectId') } : {}),
          ...(state !== undefined ? { state } : {}),
          ...(param('q') !== undefined ? { q: param('q') } : {}),
        }, param('cursor') ?? null, limit(50), principal);
        json(res, 200, { items: result.items.map(publicRun), nextCursor: result.nextCursor });
        return;
      }
      if (segments.length === 2 && method === 'GET') {
        const appId = url.searchParams.get('appId') ?? undefined;
        const result = service.listRuns(appId, offset(), limit(), principal);
        json(res, 200, { total: result.total, items: result.items.map(publicRun) });
        return;
      }
      if (segments.length === 4 && segments[3] === 'reconcile' && method === 'POST') {
        json(res, 200, publicRun(service.reconcileUnknown(segments[2], principal)));
        return;
      }
      // (c) 手动重绑：权限同 run.dispatch，重绑该 Run 并把派发 outbox 死信恢复待投递。
      if (segments.length === 4 && segments[3] === 'rebind' && method === 'POST') {
        json(res, 200, await service.rebindRunKnowledge(segments[2], principal));
        return;
      }
      if (segments.length === 4 && segments[3] === 'producer-view' && method === 'GET') {
        // QCP-02：生产者侧源 Run 可见面——无推理痕迹与基准件；发现回流只带缺陷描述与定位。
        json(res, 200, service.producerRunView(segments[2], principal));
        return;
      }
      // EL-13 工作台协作视图（只读聚合，不写）：先服务端 run/work 同租户读取授权（getRun/getWork），
      // 再投影装配；两开关独立（WORKBENCH_COLLAB_VIEW→summary、CLINICAL_CORRECTION_V1→canCorrect）；
      // 版本级权威记录（回执/QC/学习/意见按 run 读取）服务读取方法装配前如实缺项诊断，不伪造内容。
      if (matchRunCollabViewRoute(method, segments) !== null) {
        json(res, 200, handleRunCollabViewRequest(
          {
            recordsOf: (reader, runId) => {
              const sources = runCollabSourcesOf(bridge.store?.db, runId);
              return runCollabViewRecordsOf(service, reader, runId, () => authorizeAdmin('work.edit'), {
                revisionsOf: () => sources.revisionsOf(),
                opinionsOf: () => sources.opinionsOf(),
                receiptsOf: () => sources.receiptsOf(),
                qcReportsOf: () => sources.qcReportsOf(),
                learningStatesOf: () => sources.learningStatesOf(),
              });
            },
          },
          segments[2],
          { principal },
        ).body);
        return;
      }
      if (segments.length === 3 && method === 'GET') {
        const runRecord = service.getRun(segments[2], principal);
        json(res, 200, { ...publicRun(runRecord), environment: service.runEnvironmentOf(runRecord) });
        return;
      }
      if (segments.length === 5 && segments[3] === 'activities' && segments[4] === 'stream' && method === 'GET') {
        // Live activity feed (E4-7): replay after a cursor, then push each recorded activity.
        // Not durable by design — activities are the worker's public notification projection, and
        // the stream says so instead of pretending to be conversation history.
        const raw = req.headers['last-event-id'] ?? url.searchParams.get('after') ?? '0';
        const after = Number(Array.isArray(raw) ? raw[0] : raw);
        if (!Number.isSafeInteger(after) || after < 0) throw new PlatformError('RUN_EVENT_CURSOR_INVALID');
        // Authorize before headers so a 403/404 is an honest HTTP answer, not an empty stream.
        service.getRun(segments[2], principal);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          'X-Content-Type-Options': 'nosniff',
        });
        res.flushHeaders();
        let stopped = false;
        let unsubscribe: (() => void) | undefined;
        const stop = (): void => {
          if (stopped) return;
          stopped = true;
          clearInterval(ping);
          clearInterval(watch);
          unsubscribe?.();
          res.end();
        };
        const send = (entry: { cursor: number; activity: unknown }): void => {
          if (stopped) return;
          res.write(`id: ${entry.cursor}\ndata: ${JSON.stringify(entry)}\n\n`);
        };
        const ping = setInterval(() => { if (!stopped) res.write(': keep-alive\n\n'); }, 15_000);
        // End honestly once the run is terminal and its last activity has been delivered.
        const watch = setInterval(() => {
          try {
            const state = service.getRun(segments[2], principal).snapshot.state;
            if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) stop();
          } catch {
            stop();
          }
        }, 2_000);
        req.on('close', stop);
        res.on('close', stop);
        try {
          const unsubscribeNow = service.activityStream(segments[2], after, principal, send);
          unsubscribe = unsubscribeNow;
          // C-33：订阅返回前客户端可能已断开（stopped 已置位）——立即退订，waiter 不残留泄漏。
          if (stopped) {
            unsubscribeNow();
            unsubscribe = undefined;
          }
        } catch {
          stop();
        }
        return;
      }
      if (segments.length === 5 && segments[3] === 'events' && segments[4] === 'stream' && method === 'GET') {
        const raw = req.headers['last-event-id'] ?? url.searchParams.get('after') ?? '0';
        const after = Number(Array.isArray(raw) ? raw[0] : raw);
        if (!Number.isSafeInteger(after) || after < 0) throw new PlatformError('RUN_EVENT_CURSOR_INVALID');
        service.eventsAfter(segments[2], after, principal);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          'X-Content-Type-Options': 'nosniff',
        });
        res.flushHeaders();
        let cursor = after;
        let stopped = false;
        const stop = () => {
          if (stopped) return;
          stopped = true;
          clearInterval(pump);
          clearInterval(ping);
          res.end();
        };
        const send = () => {
          if (stopped) return;
          try {
            for (const item of service.eventsAfter(segments[2], cursor, principal)) {
              cursor = item.sequence;
              res.write(`id: ${item.sequence}\ndata: ${JSON.stringify(item)}\n\n`);
            }
          } catch {
            // Authorization revoked or run removed mid-stream: end honestly instead of replaying stale data.
            stop();
          }
        };
        const pump = setInterval(send, 1000);
        const ping = setInterval(() => {
          if (!stopped) res.write(': keep-alive\n\n');
        }, 15_000);
        req.on('close', stop);
        res.on('close', stop);
        send();
        return;
      }
      if (segments.length === 4 && segments[3] === 'events' && method === 'GET') {
        json(res, 200, service.runEvents(segments[2], offset(), limit(50), principal));
        return;
      }
      if (segments.length === 4 && segments[3] === 'inputs') {
        if (method === 'GET') {
          const page = service.inputs(segments[2], offset(), limit(), principal);
          json(res, 200, { total: page.total, items: page.items.map(publicInput) });
          return;
        }
        if (method === 'POST') {
          const body = objectBody(await readBody(req));
          if (!('input' in body)) throw new PlatformError('REQUEST_JSON_INVALID', 'input');
          json(res, 201, publicInput(service.appendInput(segments[2], body.input, principal)));
          return;
        }
      }
      if (segments.length === 4 && segments[3] === 'cancel' && method === 'POST') {
        const body = objectBody(await readBody(req));
        if (!Number.isSafeInteger(body.expectedRevision)) {
          throw new PlatformError('RUN_REVISION_INVALID');
        }
        const result = await service.cancelRun(segments[2], body.expectedRevision as number, principal);
        json(res, 200, { record: publicRun(result.record), cancelSettled: result.cancelSettled });
        return;
      }
      // SCN-09：会诊结论登记与读取（结构化结论 + 证据引用；校验在 service 内）。
      if (segments.length === 4 && segments[3] === 'consult-conclusion' && method === 'POST') {
        json(res, 200, service.recordConsultConclusion(segments[2], await readBody(req), principal));
        return;
      }
      if (segments.length === 4 && segments[3] === 'consult-conclusion' && method === 'GET') {
        json(res, 200, { item: service.consultConclusion(segments[2], principal) ?? null });
        return;
      }
      // ORC-05：死锁仲裁（范围限一条发现）与候选修订差异校验。
      if (segments.length === 4 && segments[3] === 'arbitration' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, {
          item: service.arbitrateDeadlockFinding(segments[2], {
            findingKey: identifier(body.findingKey),
            verdict: body.verdict === 'reviewer' ? 'reviewer' : 'producer',
            evidenceRefs: Array.isArray(body.evidenceRefs) ? body.evidenceRefs.map((ref) => String(ref)) : [],
          }, principal),
        });
        return;
      }
      if (segments.length === 4 && segments[3] === 'arbitration' && method === 'GET') {
        json(res, 200, { items: service.deadlockArbitrations(segments[2], principal) });
        return;
      }
      if (segments.length === 4 && segments[3] === 'revision-verification' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, service.verifyRevision(segments[2], {
          findingKeys: Array.isArray(body.findingKeys) ? body.findingKeys.map((key) => String(key)) : [],
          original: {
            ref: String((body.original as Record<string, unknown> | undefined)?.ref ?? ''),
            digest: String((body.original as Record<string, unknown> | undefined)?.digest ?? ''),
            lines: Array.isArray((body.original as Record<string, unknown> | undefined)?.lines)
              ? ((body.original as Record<string, unknown>).lines as unknown[]).map((line) => String(line))
              : [],
          },
          revised: {
            ref: String((body.revised as Record<string, unknown> | undefined)?.ref ?? ''),
            digest: String((body.revised as Record<string, unknown> | undefined)?.digest ?? ''),
            lines: Array.isArray((body.revised as Record<string, unknown> | undefined)?.lines)
              ? ((body.revised as Record<string, unknown>).lines as unknown[]).map((line) => String(line))
              : [],
          },
          changes: Array.isArray(body.changes)
            ? (body.changes as Array<Record<string, unknown>>).map((change) => ({
              findingKey: String(change.findingKey ?? ''),
              originalRange: change.originalRange as { from: number; to: number },
              revisedRange: change.revisedRange as { from: number; to: number },
            }))
            : [],
          changeNote: typeof body.changeNote === 'string' ? body.changeNote : '',
          receipt: {
            artifactRef: String((body.receipt as Record<string, unknown> | undefined)?.artifactRef ?? ''),
            artifactDigest: String((body.receipt as Record<string, unknown> | undefined)?.artifactDigest ?? ''),
            verdict: String((body.receipt as Record<string, unknown> | undefined)?.verdict ?? ''),
          },
        }, principal));
        return;
      }
      // ORC-07：把本 Run 的阻塞发现归为缺陷模式候选。
      if (segments.length === 4 && segments[3] === 'defect-patterns' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, service.proposeDefectPatterns(segments[2], {
          ...(typeof body.ownerRoleId === 'string' ? { ownerRoleId: body.ownerRoleId } : {}),
          ...(Array.isArray(body.findingKeys)
            ? { findingKeys: body.findingKeys.map((key) => String(key)) } : {}),
        }, principal));
        return;
      }
      // ORC-11：预算压缩后的摘要登记（五项强制内容缺一即拒；鉴权与校验在 service 方法内）。
      if (segments.length === 4 && segments[3] === 'context-summary' && method === 'POST') {
        const body = objectBody(await readBody(req));
        json(res, 200, service.recordRunContextSummary(segments[2], {
          ...(body.forbiddenConditions !== undefined
            ? { forbiddenConditions: body.forbiddenConditions as readonly string[] } : {}),
          ...(body.counterexamples !== undefined
            ? { counterexamples: body.counterexamples as readonly string[] } : {}),
          ...(typeof body.license === 'string' ? { license: body.license } : {}),
          ...(typeof body.missingEvidenceAction === 'string'
            ? { missingEvidenceAction: body.missingEvidenceAction } : {}),
          ...(typeof body.resumeFrom === 'string' ? { resumeFrom: body.resumeFrom } : {}),
        }, principal));
        return;
      }
      // FAL-08：来源新版 / 显式替换 / 改范围 / 强制失效——写放行依据失效行与操作审计。
      if (segments.length === 4 && segments[3] === 'invalidations' && method === 'POST') {
        const body = objectBody(await readBody(req));
        if (typeof body.event !== 'string' || !body.event) throw new PlatformError('REQUEST_JSON_INVALID', 'event');
        const optionalInt = (name: string): number | undefined => {
          const value = body[name];
          if (value === undefined) return undefined;
          if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
            throw new PlatformError('REQUEST_JSON_INVALID', name);
          }
          return value;
        };
        json(res, 200, service.invalidateRunBasis(segments[2], {
          event: body.event as BasisInvalidationEvent,
          ...(typeof body.action === 'string' && body.action ? { action: body.action } : {}),
          ...(optionalInt('sourceRevision') !== undefined ? { sourceRevision: optionalInt('sourceRevision') } : {}),
          ...(optionalInt('generation') !== undefined ? { generation: optionalInt('generation') } : {}),
          ...(optionalInt('effectiveSequence') !== undefined ? { effectiveSequence: optionalInt('effectiveSequence') } : {}),
          ...(typeof body.targetWorkId === 'string' && body.targetWorkId ? { targetWorkId: body.targetWorkId } : {}),
          ...(typeof body.correlationId === 'string' && body.correlationId ? { correlationId: body.correlationId } : {}),
        }, principal));
        return;
      }
      if (segments.length === 4 && segments[3] === 'interactions' && method === 'GET') {
        const items = service.interactions(segments[2], principal);
        json(res, 200, { total: items.length, items });
        return;
      }
      if (segments.length === 4 && segments[3] === 'reviews') {
        if (method === 'GET') {
          json(res, 200, { items: service.reviewsForRun(segments[2], principal) });
          return;
        }
        if (method === 'POST') {
          const raw = await readBody(req);
          const body = raw === undefined ? {} : objectBody(raw);
          if (Object.keys(body).some(key => !['note'].includes(key))) {
            throw new PlatformError('RUN_REVIEW_INVALID', 'unsupported field');
          }
          json(res, 201, service.requestReview(segments[2], principal, body.note as string | undefined));
          return;
        }
      }
      if (segments.length === 4 && segments[3] === 'artifacts' && method === 'GET') {
        json(res, 200, { items: service.artifacts(segments[2], principal).map(publicArtifact) });
        return;
      }
      if (segments.length === 4 && segments[3] === 'findings' && method === 'GET') {
        json(res, 200, { items: service.findings(segments[2], principal) });
        return;
      }
      // W6/W5 可观测性：某 Run 的 launch 尝试（state/ended_at/detail，detail 经审计脱敏）；
      // 授权在 service.runAttempts 内按既有 run 读口径（getRun → run.read）收口。
      if (segments.length === 4 && segments[3] === 'attempts' && method === 'GET') {
        json(res, 200, { items: service.runAttempts(segments[2], principal) });
        return;
      }
      // 发现项回答（POST /api/runs/:runId/findings/:key/answer）：先按路径匹配，命中才读 JSON 体。
      if (matchIssueRoute(method, segments) !== null) {
        const answer = handleIssueRequest(service.issueRouteDeps(principal), {
          method,
          segments,
          body: await readBody(req),
          principal,
        });
        if (answer !== null) {
          json(res, answer.status, answer.body);
          return;
        }
      }
      // EL-01 冻结运行证据只读查询（GET /api/runs/:runId/run-freeze）：真实主体经 getRun 做
      // run.read 与项目范围授权；受信数据源只取服务端 RunRecord（项目/租户/可信项目工作区）并校验
      // 冻结记录 binding，请求只带 roundId/digest 过滤标识，不接受文件路径；不写控制面库。
      if (matchRunFreezeRoute(method, segments) !== null) {
        const answer = handleRunFreezeRequest({
          authorizeRun: (runId) => {
            const run = service.getRun(runId, principal);
            return {
              runId: run.runId,
              projectId: run.workspace?.projectId ?? null,
              // A11：禁止 default 兜底与 goal 解析；缺结构化 roundId/tenantId 由路由 fail-closed 拒绝。
              tenantId: run.knowledge?.orgId ?? null,
              roundId: typeof run.context?.roundId === 'string' ? run.context.roundId : null,
              workspaceRoot: run.workspace ? (run.workspace.executionDirectory ?? run.workspace.directory) : null,
            };
          },
          env: process.env,
        }, {
          method,
          segments,
          query: url.searchParams,
        });
        if (answer !== null) {
          json(res, answer.status, answer.body);
          return;
        }
      }
      // ── E8/E9 运行知识引用与模型路由事实（鉴权在 service 方法内） ──
      if (segments.length === 4 && segments[3] === 'knowledge-citations' && method === 'GET') {
        json(res, 200, await service.runKnowledgeCitations(principal, segments[2]));
        return;
      }
      if (segments.length === 4 && segments[3] === 'model-route' && method === 'GET') {
        json(res, 200, service.runModelRoute(principal, segments[2]));
        return;
      }
      // 目标 §6：结构化临床角色判断文档（无声明/未收口时 items 为 null，如实缺省）。
      if (segments.length === 4 && segments[3] === 'clinical-judgments' && method === 'GET') {
        json(res, 200, { document: service.clinicalRoleJudgments(segments[2], principal) ?? null });
        return;
      }
      if (segments.length === 4 && segments[3] === 'findings-diff' && method === 'GET') {
        const against = url.searchParams.get('against');
        if (!against) throw new PlatformError('RUN_FINDING_INVALID', 'against');
        json(res, 200, service.diffRunFindings(segments[2], against, principal));
        return;
      }
      if (
        segments.length >= 6 &&
        segments[3] === 'artifacts' &&
        segments[segments.length - 1] === 'download' &&
        (method === 'GET' || method === 'HEAD')
      ) {
        let name: string;
        try {
          name = segments.slice(4, -1).map((segment) => decodeURIComponent(segment)).join('/');
        } catch {
          throw new PlatformError('RUN_ARTIFACT_NOT_FOUND');
        }
        const artifact = await service.readArtifact(segments[2], name, principal);
        const fallback = artifact.name.replace(/[^A-Za-z0-9._-]/g, '_');
        res.writeHead(200, {
          'Content-Type': artifact.mediaType ?? 'application/octet-stream',
          'Content-Length': artifact.data.byteLength,
          'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(artifact.name)}`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(method === 'HEAD' ? undefined : artifact.data);
        return;
      }
      // A2: restart-safe domain evidence / operator takeover for supervised child domains.
      if (segments.length === 4 && segments[3] === 'domain' && method === 'GET') {
        json(res, 200, service.domainEvidence(segments[2], principal));
        return;
      }
      if (segments.length === 5 && segments[3] === 'domain' && segments[4] === 'terminate' && method === 'POST') {
        const raw = await readBody(req);
        const body = raw === undefined ? {} : objectBody(raw);
        const timeoutMs = typeof body.timeoutMs === 'number' && Number.isSafeInteger(body.timeoutMs) && body.timeoutMs > 0
          ? body.timeoutMs
          : undefined;
        const result = await service.terminateRunDomain(segments[2], principal, timeoutMs !== undefined ? { timeoutMs } : {});
        json(res, 200, { record: publicRun(result.record), drained: result.drained, evidence: result.evidence });
        return;
      }
      if (segments.length === 4 && segments[3] === 'retry' && method === 'POST') {
        const raw = await readBody(req);
        const body = raw === undefined ? {} : objectBody(raw);
        // D26：重试是新建 Run，接受与首次创建相同的 D20 声明；身份不来自请求体。
        assertNoIdentityInBody(body);
        const admission = admissionOptions(body);
        const run = service.retryRunWithModel(segments[2], principal, {
          ...(body.modelSelectionId !== undefined
            ? { modelSelectionId: body.modelSelectionId as string }
            : {}),
          ...(body.modelOptions !== undefined ? { modelOptions: body.modelOptions } : {}),
          ...admission,
        });
        json(res, 201, { ...publicRun(run), admission: admissionProjection(service, principal, body, runScenarioOf(run)) });
        return;
      }
      // DLV-06 / DLV-04：差异报告与候选工件来源登记都落在 runs 分支内部，排在既有子路径之后，
      // 不抢占 artifacts/findings 等既有路径；未命中返回 null，命中就按模块给的状态码与正文写回。
      const runWiring = wiringOf();
      if (runWiring !== null) {
        const changeReport = segments.length === 4 && segments[3] === 'change-report' && method === 'GET'
          ? await runWiring.changeReport.handle(method, segments, url.searchParams, () => readBody(req), principal)
          : null;
        if (changeReport !== null) {
          json(res, changeReport.status, changeReport.body);
          return;
        }
        const provenance = segments.length === 6
          && segments[3] === 'artifacts'
          && segments[5] === 'provenance'
          && method === 'GET'
          ? runWiring.candidateProvenance.handle(method, segments, url.searchParams, () => readBody(req), principal)
          : null;
        if (provenance !== null) {
          json(res, provenance.status, provenance.body);
          return;
        }
      }
    }
    // 评测只读写已迁移的表。单独挂载，避免受限写入角色触发其他模块的建表语句。
    if (segments[1] === 'role-evaluation') {
      const { store, policy } = bridge;
      if (store && policy) {
        evaluationWiring ??= createRoleEvaluationWiring({
          store, db: store.db, now: () => new Date().toISOString(),
          authorize: (user, action, resource) => policy.authorize(user, action, resource),
          ...(scoreWitness === undefined ? {} : { scoreWitness }),
          ...(seenCaseIds === undefined ? {} : { seenCaseIds }),
        });
        const result = await evaluationWiring.handle(method, segments, url.searchParams, () => readBody(req), principal);
        if (result !== null) {
          json(res, result.status, result.body);
          return;
        }
      }
      json(res, 404, { ok: false, code: 'API_ROUTE_NOT_FOUND', detail: url.pathname });
      return;
    }
    // REV-DSH r4-AP/AP3：FinalReceipt v1 签发/消费/撤回与消费授权账本（consumer-grants）
    //    同族独立挂载（EL-03/04）；开关未开或存储/策略缺席时路由为 null，落兜底 404。
    if (segments[1] === 'delivery'
      && (segments[2] === 'final-receipts' || segments[2] === 'consumer-grants')) {
      const routes = finalReceiptRoutesOf();
      if (routes !== null) {
        const reply = await routes.handle(method, segments, url.searchParams, () => readBody(req), principal);
        if (reply !== null) {
          json(res, reply.status, reply.body);
          return;
        }
      }
    }
    // DEC1C3D3：普通显式决策撤回路由（撤回半部真实桥；record 缺独立知识源，显式拒绝不放行）。
    //    库或策略缺席不挂载（404）；生产装配失败显式抛错，不伪造成功。
    if (segments[1] === 'delivery' && segments[2] === 'explicit-decisions') {
      const store = bridge.store;
      const policy = bridge.policy;
      if (store !== undefined && policy !== undefined) {
        const { createExplicitDecisionProductionHttpRoutes } = await import('./delivery/explicit-decision-production.js');
        const routes = createExplicitDecisionProductionHttpRoutes({
          store,
          authorize: (principal, action, resource) => policy.authorize(principal, action, resource),
        });
        const reply = await routes.handle(method, segments, url.searchParams, () => readBody(req), principal);
        if (reply !== null) {
          json(res, reply.status, reply.body);
          return;
        }
      }
    }
    // ── 已建接线模块的转调（DLV-03/07/08、OPS-02、抽检四端点）：放在既有分支之后、
    //    兜底 404 之前，既有路径的命中顺序与响应不变（/api/audit/export 仍先命中上面的分支）。
    //    各模块未命中返回 null，命中就按它给的状态码与正文写回；错误原样抛出交给统一映射。
    const wiring = wiringOf();
    if (wiring !== null) {
      const readJsonBody = () => readBody(req);
      const audit = segments[1] === 'audit'
        ? await wiring.audit.handle(method, segments, url.searchParams, principal)
        : null;
      if (audit !== null) {
        json(res, audit.status, audit.body);
        return;
      }
      const deliveryFacts = segments[1] === 'delivery-facts' || segments[1] === 'delivery-packages'
        ? await wiring.deliveryFacts.handle(method, segments, url.searchParams, readJsonBody, principal)
        : null;
      if (deliveryFacts !== null) {
        json(res, deliveryFacts.status, deliveryFacts.body);
        return;
      }
      const readiness = segments[1] === 'apps' || segments[1] === 'works'
        ? await wiring.readiness.handle(method, segments, url.searchParams, readJsonBody, principal)
        : null;
      if (readiness !== null) {
        json(res, readiness.status, readiness.body);
        return;
      }
      const handoff = segments[1] === 'works' || segments[1] === 'handoffs'
        ? await wiring.handoff.handle(method, segments, url.searchParams, readJsonBody, principal)
        : null;
      if (handoff !== null) {
        json(res, handoff.status, handoff.body);
        return;
      }
      const spotCheck = segments[1] === 'spot-checks'
        ? await wiring.spotCheck.handle(method, segments, url.searchParams, readJsonBody, principal)
        : null;
      if (spotCheck !== null) {
        json(res, spotCheck.status, spotCheck.body);
        return;
      }
    }
    // ── 训练控制面（TRN-02）：接线由启动层注入（台账实例与鉴权口），本层只转调。
    //    台账未装配是部署缺口，按知识/偏好同一故障语义回 503，不退回 404 让人误当路径不存在。
    if (segments[1] === 'training') {
      if (training === undefined) throw new PlatformError('TRAINING_SERVICE_UNAVAILABLE');
      const trained = await training.handle(method, segments, url.searchParams, () => readBody(req), principal);
      if (trained !== null) {
        json(res, trained.status, trained.body);
        return;
      }
    }
    json(res, 404, { ok: false, code: 'API_ROUTE_NOT_FOUND', detail: url.pathname });
  };

  return createServer(async (req, res) => {
    const requestId = correlationFromHeader(req.headers['x-request-id']);
    const startedAt = performance.now();
    res.setHeader('x-request-id', requestId);
    await runWithCorrelation({ requestId, correlationId: requestId }, async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (req.method === 'GET' && url.pathname === '/health') {
          json(res, 200, { ok: true });
          return;
        }
        if (url.pathname.startsWith('/api/')) {
          let principal: Principal;
          try {
            principal = await authenticate(req);
          } catch (error) {
            json(res, error instanceof AuthorizationError ? 403 : 401, {
              ok: false,
              code: error instanceof Error && 'code' in error ? String(error.code) : 'UNAUTHENTICATED',
              detail: '请求未通过平台身份校验。',
            });
            return;
          }
          // D09: once the trusted authenticator has produced a Principal, no client-supplied
          // subject header survives into the handler.
          stripExternalPrincipalHeaders(req);
          await handleApi(req, res, url, principal);
          return;
        }
        if ((req.method === 'GET' || req.method === 'HEAD') && appDir) {
          if (await serveAsset(appDir, url.pathname, req, res)) return;
        }
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
      } catch (error) {
        // 兜底异常必须留痕：映射表未覆盖的错误只回 PLATFORM_OPERATION_FAILED 500 时，
        // 事后无从判断是部署降级（应为 503）还是真实缺陷；已分类的错误（含 503 降级）不刷日志。
        // 只记异常名与首行消息，不记正文与身份数据。
        const body = errorBody(error);
        if (!res.headersSent) {
          if (body.code === 'PLATFORM_OPERATION_FAILED') {
            console.error('[control] unclassified error', error instanceof Error ? `${error.name}: ${error.message}` : String(error));
          }
          json(res, errorStatus(error), body);
        } else {
          res.end();
        }
      } finally {
        const path = (req.url ?? '/').split('?')[0];
        const route = path
          .replace(/\/[0-9a-f]{8}-[0-9a-f-]{20,}(?=\/|$)/gi, '/:id')
          .replace(/\/api\/(runs|works|projects|apps|sessions|interactions|domains)\/[^/]+/g, '/api/$1/:id');
        const labels = { method: req.method ?? 'GET', route, status: res.statusCode };
        metrics.counter('platform_http_requests', labels);
        metrics.observe('platform_http_duration_ms', performance.now() - startedAt, {
          method: labels.method,
          route: labels.route,
        });
      }
    });
  });
}

export interface RunningWorkbenchApi {
  server: Server;
  port: number;
  url: string;
  close(): Promise<void>;
}

export async function startWorkbenchServer(options: WorkbenchApiOptions & { port?: number }): Promise<RunningWorkbenchApi> {
  const server = createWorkbenchServer(options);
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    // C-30：默认只监听回环——控制面不是公网服务，多网卡主机上不再向局域网暴露管理接口。
    server.listen({ port: options.port ?? 0, host: '127.0.0.1' }, () => resolveListen());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolveClose, reject) => {
        server.close((error) => (error ? reject(error) : resolveClose()));
      }),
  };
}
