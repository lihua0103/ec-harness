/** Persistent control-plane state: approved application releases, runs, inputs, events and audit.
 *  PostgreSQL is the only live store; this module is the thin PlatformStore facade over it. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExecutionPlan } from '@ec-clinical/platform-runtime';
import type { RunSnapshot } from '@ec-clinical/platform-runtime';
import type { ModelConfigSnapshot } from './models.js';
import type { RunInputManifest } from '@ec-clinical/platform-knowledge/retrieval';
import { PgConnection } from './pg/pg-connection.js';
import { requireDeploymentOrgId } from './pg/control-session.js';
import { controlStoreDatabaseName, resolveControlStoreTarget, type ControlStoreTarget } from './pg/control-store-target.js';
import { currentRoundPgBaseUrl, isIsolatedTestRun } from './pg/isolated-test-target.js';
import { PgPlatformStore } from './pg/pg-platform-store.js';
import type { PgStoreOptions } from './pg/pg-store-options.js';
import type { WriterLeaseOptions } from './writer-lease.js';
import {
  assertExplicitDecisionSchema,
  ensureExplicitDecisionSchemaCurrent,
  explicitDecisionSchemaDefects,
  explicitDecisionSchemaSnapshot,
} from './delivery/explicit-decision-schema.js';
import {
  assertRunAuthorizationSchema,
  runAuthorizationSchemaDefects,
  runAuthorizationSchemaSnapshot,
} from './identity/run-authorization-schema.js';
import {
  assertNextRoundExecutionSchema,
  ensureNextRoundExecutionSchemaCurrent,
  nextRoundExecutionSchemaDefects,
  nextRoundExecutionSchemaSnapshot,
} from './delivery/next-round-execution-schema.js';

export const CONTROL_APPLICATION_ID = 1162038092;
import { canonical, approvalRevisionOf } from './canonical.js';

export { canonical, encodeCursor, decodeCursor, workRevisionOf, approvalRevisionOf } from './canonical.js';


export interface AppReleaseDraft {
  descriptor: {
    appId: string;
    version: string;
    displayName: string;
    description: string;
    listingTypes?: string[];
    materialRoles?: string[];
    resultTypes?: string[];
    /** 知识域 ID（插件 knowledge/manifest.json 的 pluginId）：Run 创建时据此绑定知识快照。 */
    knowledgePluginId?: string;
    /** 封闭参数 schema（R1/R3）：合同身份以 digest 固定进计划 v2；登记时拒绝封闭子集外的
     *  关键字（registry → assertClosedSchema），提交值在 Run 冻结入口校验（runs.create →
     *  validateRunInput，创建与换批共用）。必须是 JSON 对象，canonical ≤ 64KB；版本缺省 '1'。 */
    inputSchema?: unknown;
    inputSchemaVersion?: string;
    /** Declarative result views (E1-5): the app describes how its contributed findings render.
     *  The platform renders generically from this declaration and never branches on an appId. */
    resultViews?: Array<{
      viewId: string;
      title: string;
      kind: 'table' | 'metrics';
      /** Which finding kind this view renders; findings align across runs by stable key. */
      findingKind: string;
      columns?: Array<{ field: string; label: string }>;
      metrics?: Array<{ field: string; label: string; unit?: string; stat: 'count' | 'sum' | 'avg' }>;
    }>;
    /** 声明式选角映射（目标 §3）：输入工件类型 → 该类型任务应叠加的临床角色主题。
     *  由应用声明（权威元数据），Harness 据此把文档类型映射为 clinicalRoleSelection.topics；
     *  绝不从输入正文推断（D20）。 */
    clinicalRoleTopicHints?: Record<string, string[]>;
    /** 问题业务键（可选）：应用声明本批问题对应的业务键集合，供后续校验使用；此处只承载。 */
    issueBusinessKeys?: string[];
    /** 问题分类映射（可选）：业务键 → 分类名，供后续校验使用；此处只承载。 */
    issueCategories?: Record<string, string>;
  };
  requiredCapabilities: Array<{ capabilityId: string; version: string }>;
  providers: Array<{
    capabilityId: string;
    version: string;
    pluginId: string;
    pluginVersion: string;
    artifactDigest: string;
    protocolVersion: string;
    inputSchemaVersion: string;
    outputSchemaVersion: string;
    dependencies: Array<{ capabilityId: string; version: string }>;
  }>;
  runtimeBundleDigest: string;
  clinicalRoles?: NonNullable<ExecutionPlan['clinicalRoles']>;
  /** Build provenance: who built the bytes and from which source. Digest-only; no secrets. */
  provenance?: {
    sourceRevision?: string;
    builder?: string;
    builtAt?: string;
    /** SHA-256 of the SBOM produced for this release. */
    sbomDigest?: string;
    /** SHA-256 over the locked dependency graph. */
    dependenciesDigest?: string;
  };
}
export type AppState = 'ACTIVE' | 'REVOKED';
export interface ProjectRecord {
  projectId: string;
  name: string;
  code: string;
  source: 'local';
  createdBy: string;
  createdAt: string;
}
export interface WorkspaceRecord {
  workspaceId: string;
  projectId: string;
  name: string;
  /** Employee-chosen local directory (shown to the employee). */
  directory: string;
  /** Optional path the execution host actually sees, e.g. for Listing/R code path mapping. */
  executionDirectory?: string;
  /** Employee-chosen directory for run outputs; each run uses a subdirectory. */
  outputDirectory?: string;
  revision: number;
  createdBy: string;
  createdAt: string;
}
export interface WorkDraftRecord {
  text: string;
  revision: number;
  updatedAt: string;
}
export type WorkState = 'ACTIVE' | 'ARCHIVED';
/** A Work is the employee's continuous task; Runs are attempts under it. */
export interface WorkRecord {
  workId: string;
  projectId: string;
  workspaceId?: string;
  goal?: string;
  appId: string;
  appVersion: string;
  title: string;
  createdBy: string;
  state: WorkState;
  /** WB-10 optional batch label the employee grouped this Work under; absent means unbatched. */
  batch?: string;
  /** 修订号：每次成功更新加一，读侧经 workRevisionOf 取（缺省按 1 算）。 */
  revision?: number;
  /** 负责人；null 表示明确无人负责，缺省表示未标注。 */
  assignee?: string | null;
  createdAt: string;
  updatedAt: string;
}
/** Server-side Work filter (E4-3 + WB-10): appId is a column; batch and workspaceId live in the
 *  Work body, so they are matched through SQLite JSON rather than a column. */
export interface WorkFilter {
  appId?: string;
  batch?: string;
  workspaceId?: string;
  /** 按负责人过滤；null 匹配 body 里没有该字段或显式写成 null 的 Work。 */
  assignee?: string | null;
}
/** Work 的当前修订号：旧记录没有该字段，一律按第 1 修订算。 */
/** One facet bucket: the recorded key, how many Works carry it, and an optional display name. */
export interface WorkFacetBucket {
  key: string;
  count: number;
  label?: string;
}
/** WB-10 work-index facets: the five filter dimensions, each as key/count buckets. */
export interface WorkFacets {
  states: WorkFacetBucket[];
  appIds: WorkFacetBucket[];
  projectIds: WorkFacetBucket[];
  workspaces: WorkFacetBucket[];
  batches: WorkFacetBucket[];
}
/** The per-app default release pointer (W2/R6): which registered release new Works are created
 *  from. One row per app; `revision` is a monotonic CAS counter so concurrent switches cannot
 *  silently overwrite each other, and a stale creation form can be detected against it. */
export interface AppDefaultReleaseRecord {
  appId: string;
  appVersion: string;
  releaseDigest: string;
  revision: number;
  updatedBy: string;
  updatedAt: string;
}
export interface StoredAppBody {
  draft: AppReleaseDraft;
  plan: ExecutionPlan;
  releaseDigest: string;
}
export interface AppRecord extends StoredAppBody {
  appId: string;
  appVersion: string;
  state: AppState;
  createdAt: string;
  /** 登记该发布的已验证主体（P0-1 职责分离）：审批人不得与它相同。旧记录缺省，不猜测。 */
  registeredBy?: string;
  revokedAt?: string;
  revokeReason?: string;
}
export type RunAnchorSource = 'page' | 'chat' | 'formation';
/** Run 创建时冻结的工作绑定会话锚点（只读关联）：不共享会话、不跨 home；历史 Run 缺省为 null。 */
export interface RunAnchor {
  workId: string;
  bindingId: string;
  sessionId: string;
  source: RunAnchorSource;
  submissionId?: string;
  anchoredAt: string;
}
/** 已激活临床经验摘要条目（派发前预取，只含去项目化/脱敏字段；不改绑定 digest 与
 *  knowledge-binding.json 的封闭形状）。适用信息（edc/scenarios/preconditions/notApplicable/
 *  topics/claims 与泛化的 edcFamily/phase/studyType）随条目展示，供模型先核对适用条件再使用。 */
export interface KnowledgeExcerpt {
  knowledgeId: string;
  revision: number;
  title: string;
  problemSignal?: string;
  cause?: string;
  method?: string;
  scenarios?: string[];
  edc?: string[];
  topics?: string[];
  preconditions?: string[];
  notApplicable?: string[];
  claims?: string[];
  /** 泛化的证据属性（KNW-15 去项目化：EDC 族/分期/研究类型，不含项目名）。 */
  edcFamily?: string;
  phase?: string;
  studyType?: string;
}

export interface RunRecord {
  /** Trusted server-derived context, never accepted from run input. */
  workspace?: WorkspaceRecord;
  context?: {
    goal: string;
    previousRuns: Array<{ runId: string; input: unknown; result: RunRecord['result'] }>;
    truncated: boolean;
    /** A11：服务端从已授权 Work.batch 派生、格式校验后随 Run 创建事务冻结的结构化轮次；只经最小投影外发，不公开 context。 */
    roundId?: string;
  };
  /** Run 创建时绑定的知识快照（KA11）：只读摘要，在途运行不随知识更新漂移；未配置知识源时缺省。
   *  records 是实际修订集合（M1-02）：Run 可据此重放固定知识，而不只是校验一个摘要。
   *  orgId/region 是绑定时的可信租户范围（WP2）：快照按它过滤，重放按同一规则校验。
   *  LearningBinding（开发设计 §4）：release 是发布清单指针引用；preferences 是本人 ACTIVE 偏好的
   *  受限引用（只有键与修订）——共享运行记录不暴露私有偏好正文，撤权/删除后也不得重取正文。
   *  excerpts 是派发前按固定绑定快照预取的已激活临床经验摘要（workerPrompt 自动注入；可选，
   *  失败降级时缺席，不进 binding 文件与 digest 计算）。 */
  knowledge?: {
    snapshotDigest: string;
    total: number;
    pluginId: string;
    projectId?: string;
    orgId?: string;
    region?: string;
    /** 只保留权威绑定已冻结的显式场景，参与快照摘要；旧快照不补值。 */
    scenario?: string;
    edc?: string;
    locale?: string;
    boundAt: string;
    records?: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
    release?: { releaseId: string; version: number; manifestDigest: string };
    preferences?: Array<{ key: string; pluginKey: string; revision: number }>;
    excerpts?: KnowledgeExcerpt[];
  };
  runId: string;
  workId: string | null;
  /** 创建时冻结的 Work 绑定会话锚点（只读关联，不共享会话）；无绑定或历史 Run 为 null。 */
  anchor?: RunAnchor | null;
  /** KT-2 / 架构 §13 D-GAP1：Run 创建时冻结的**输入工件类型清单**（只含标签与摘要，不含正文/路径）。
   *  知识检索的槽位可满足性只按它评估；未声明时如实缺省，检索降级为 scenario/topics 排序。 */
  inputManifest?: RunInputManifest;
  /** 临床角色选角条件（目标 §1）：创建时由 Harness 从声明来源（调用方主题 + 应用 clinicalRoleTopicHints
   *  × inputArtifacts）冻结，绝不由输入正文推断（D20）。workerPrompt 按它与计划快照组合角色。 */
  clinicalRoleSelection?: { topics?: string[]; capabilities?: string[]; roles?: Array<{ id: string; version: string }> };
  /** D20：创建方声明的幂等键（同一 app 内唯一）。重复提交按现有 Run 拒绝，不产生第二次执行。 */
  idempotencyKey?: string;
  appId: string;
  appVersion: string;
  releaseDigest: string;
  planDigest: string;
  inputDigest: string;
  input: unknown;
  /** Frozen model route for this run; null when created before a catalog existed (legacy). */
  model: ModelConfigSnapshot | null;
  /** Highest input sequence included in the dispatched worker prompt; null before dispatch. */
  dispatchedThrough: number | null;
  /** Last root-session assistant text observed for this attempt; a projection, not a business result. */
  result: { finalResponse: string; sessionId?: string; at: string } | null;
  /** Live assistant messages observed through public SDK notifications; absent after a restart. */
  activities?: Array<{
    kind: 'text' | 'reasoning' | 'tool-call' | 'tool-result' | 'status';
    text: string;
    detail?: string;
    sessionId: string;
    seq?: number;
    createdAt: string;
  }>;
  /** Operator confirmed no live execution; releases the workspace but keeps the UNKNOWN history. */
  reconciledAt?: string;
  snapshot: RunSnapshot;
  createdAt: string;
  updatedAt: string;
}
export interface AuditEntry {
  sequence: number;
  actor: string;
  action: string;
  target: string;
  details: unknown;
  createdAt: string;
  /** Request correlation id captured when the entry was written (absent for old rows). */
  correlationId?: string;
}
export interface ArtifactRecord {
  name: string;
  digest: string;
  bytes: number;
  mediaType?: string;
  /** Control-owned sealed copy relative to the seal root; absent when only metadata was reported. */
  sealedPath?: string;
  sealedAt?: string;
  createdAt: string;
}
export type InputState = 'PENDING' | 'CONSUMED' | 'UNKNOWN' | 'NOT_SENT' | 'DEFERRED';
const interactionRow = (row: Record<string, unknown>): InteractionRecord => ({
  interactionId: String(row.interaction_id),
  runId: String(row.run_id),
  sessionId: String(row.session_id),
  requestId: String(row.request_id),
  kind: 'user-question',
  body: JSON.parse(String(row.body)),
  state: String(row.state) as InteractionState,
  createdAt: String(row.created_at),
  ...(row.resolved_at ? { resolvedAt: String(row.resolved_at) } : {}),
  ...(row.answer !== null && row.answer !== undefined ? { answer: JSON.parse(String(row.answer)) } : {}),
});
export type InteractionState = 'PENDING' | 'ANSWERED' | 'CANCELLED' | 'EXPIRED';
/** One SDK-native user question bound to a run, session and request id. */
export interface InteractionRecord {
  interactionId: string;
  runId: string;
  sessionId: string;
  requestId: string;
  kind: 'user-question';
  body: unknown;
  state: InteractionState;
  createdAt: string;
  resolvedAt?: string;
  answer?: unknown;
}
export interface InputCommit {
  commitId: string;
  runId: string;
  sequence: number;
  contentDigest: string;
  body: unknown;
  state: InputState;
  createdAt: string;
}
export type AttemptState = 'STARTING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';
export interface LaunchAttempt {
  launchId: string;
  runId: string;
  fencingToken: number;
  state: AttemptState;
  startedAt: string;
  endedAt?: string;
  detail?: string;
  /** Durable executor registry key selected before dispatch; absent means ownership unknown. */
  executorKey?: string;
  /** Supervisor that owns the launch lease (a service principal id). */
  leaseOwner?: string;
  /** ISO time after which the lease no longer proves the launch is supervised. */
  leaseExpiresAt?: string;
  /** Last lease renewal, distinct from process-exit evidence. */
  heartbeatAt?: string;
  /** Host process that runs the launch. `in-process` means the SDK harness runs inside the
   *  control process, so OS-level process-tree supervision cannot prove its exit separately;
   *  `child-process` means a deployment supplied a separately supervised worker process. */
  pid?: number;
  processIdentity?: string;
  processMode?: 'in-process' | 'child-process';
  /** A2: supervisor control file for child domains — the cross-restart read model. */
  domainControlPath?: string;
}

/** B02：spawn permit 是“允许启动”的持久许可。GRANTED 表示尚未消费（没有任何进程被允许启动）；
 *  CONSUMED 表示启动方已取得许可，spawn 结果可能未知；REVOKED/EXPIRED 表示许可作废但从未消费；
 *  ABORTED 表示执行器在启动前证明未启动（无进程）。对账只依据这个账本，不靠内存或 PID。 */
export type SpawnPermitState = 'GRANTED' | 'CONSUMED' | 'REVOKED' | 'EXPIRED' | 'ABORTED';
export interface SpawnPermit {
  permitId: string;
  runId: string;
  launchId: string;
  fencingToken: number;
  state: SpawnPermitState;
  grantedAt: string;
  consumedAt?: string;
  endedAt?: string;
  reason?: string;
}

/** Durable dispatch queue. A run and its dispatch message are committed in one transaction, so a
 *  crash between "run created" and "worker started" resumes instead of losing the run. */
export type OutboxState = 'PENDING' | 'CLAIMED' | 'DONE' | 'DEAD';
export interface OutboxMessage {
  messageId: string;
  runId: string;
  kind: 'run.dispatch';
  state: OutboxState;
  attempts: number;
  nextAttemptAt: string;
  claimedBy?: string;
  claimExpiresAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

/** EL06J：dispatch outbox 围栏结算原语。仅在 `outboxSettleFenced` 拿到行锁后的同步事务内调用；
 *  每个原语只允许命中本拍认领（CLAIMED + claimed_by），返回是否真的改了一行。 */
export interface OutboxSettlementFence {
  complete(): boolean;
  retry(error: string, nextAttemptAt: string): boolean;
  release(reason: string): boolean;
  dead(error: string): boolean;
  park(reason: string, nextAttemptAt: string): boolean;
  audit(actorId: string, action: string, target: string, details: Record<string, unknown>): void;
  /** R3-B：封禁首拍拒绝审计（同事务+审计链锁+checkpoint 门原子判重，限 requestKind='dispatch'
   *  同 reason）；返回是否写入。checkpoint 损坏或回读失败抛错，由围栏事务整体回滚。 */
  emergencyBanBlockedAudit(
    actorId: string,
    runId: string,
    details: { appId: string; appVersion: string; state?: string; requestKind: 'dispatch'; reason: string },
  ): boolean;
}

/** EL06J：dispatch outbox 围栏结算端口；实现方须按 message_id+CLAIMED+claimed_by 锁行（PG 用 FOR UPDATE），
 *  原持有者失效时零写、不记成功，并留迟到审计；回调内只允许同步结算与审计。 */
export interface OutboxSettlementPort {
  outboxSettleFenced(
    messageId: string,
    claimedBy: string,
    actorId: string,
    settle: (fence: OutboxSettlementFence) => void,
  ): boolean;
}

/** L3/T04 知识捕获 outbox：终端运行事实先持久入队（消费崩溃不丢失），泵投递 + 有限重试 + 死信 + 人工重放。
 *  幂等键 (kind, eventId)：同一终态/复核决定重复投递只占一条；DONE 不复活。 */
export interface KnowledgeOutboxMessage {
  messageId: string;
  kind: string;
  eventId: string;
  state: OutboxState;
  attempts: number;
  nextAttemptAt: string;
  claimedBy?: string;
  claimExpiresAt?: string;
  /** H02-03：领取令牌，由 knowledgeOutboxClaim 原子分配，完结（DONE/重试/死信）时必须匹配，
   *  防止租约过期后的 A 晚到覆盖 B 已完成的条目。 */
  claimToken?: string;
  /** H02-03：领取纪元，每次领取递增；完结时必须与当前纪元匹配。 */
  claimEpoch?: number;
  payload: unknown;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

/** A deployment approval binding a release digest to an approver and its evidence. */
export type ReleaseApprovalState = 'ACTIVE' | 'REVOKED';
export interface ReleaseApprovalRecord {
  approvalId: string;
  appId: string;
  appVersion: string;
  releaseDigest: string;
  state: ReleaseApprovalState;
  approvedBy: string;
  approvedAt: string;
  /** Deployment-supplied evidence reference (test run, review ticket); never a secret. */
  evidence?: string;
  /** Version this approval rolls back to when the release is withdrawn. */
  rollbackTarget?: string;
  expiresAt?: string;
  revokedAt?: string;
  revokeReason?: string;
  revision: number;
}

/** 审批记录的修订号：每次成功写入加一；存量记录（body 里还没有该字段）按 1 算，读侧不抛错。 */

/** 解码审批 body；旧库写下的 body 没有 revision 时补缺省值 1，不抛错。 */
const decodeApprovalBody = (body: string): ReleaseApprovalRecord => {
  const record = JSON.parse(body) as ReleaseApprovalRecord;
  return { ...record, revision: approvalRevisionOf(record) };
};

/** E2-4 model governance: an approval for one catalog selection, reusing the release-approval
 *  lifecycle. An approval binds to the selection id — the catalog entry itself is immutable data. */
export interface ModelApprovalRecord {
  /** 正式审批绑定当时的目录摘要。历史记录保留可读，缺摘要须重新审批。 */
  catalogDigest?: string;
  approvalId: string;
  selectionId: string;
  state: ReleaseApprovalState;
  approvedBy: string;
  approvedAt: string;
  evidence?: string;
  expiresAt?: string;
  revokedAt?: string;
  revokeReason?: string;
  revision: number;
}

/** Last recorded health of one catalog selection. Health is a deployment probe fact, not a
 *  guarantee that the next request succeeds. */
export type ModelHealthState = 'healthy' | 'degraded' | 'unavailable' | 'unknown';
export interface ModelHealthRecord {
  selectionId: string;
  state: ModelHealthState;
  reason?: string;
  checkedAt: string;
  catalogDigest?: string;
  revision: number;
}

/** A business review of one succeeded execution's results. Technical success, sealed artifacts
 *  and business approval are separate facts; this record is only the last one. */
export type ReviewState = 'REQUESTED' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED';
/**
 * R5 deliverable binding: the immutable manifest a review is requested against, built by the
 * server from the run's own sealed artifacts at request time. Records without one are legacy
 * reviews bound only to the run (未绑定具体成果版本) — they keep their existing facts and never
 * match any deliverable manifest.
 */
export interface ReviewDeliverable {
  /** Server-computed digest over the deliverable manifest; a decision must bind this exact
   *  target. Deliberately excludes review state, so a decision or a delivery package's seal-time
   *  snapshot can never change the target it binds (no circular dependency). */
  manifestDigest: string;
  manifest: { runId: string; artifacts: Array<{ name: string; digest: string; bytes: number }> };
}
export interface ReviewRecord {
  reviewId: string;
  runId: string;
  state: ReviewState;
  requestedBy: string;
  reviewer?: string;
  note?: string;
  /** Present on reviews requested after deliverable binding (R5); absent on legacy records. */
  deliverable?: ReviewDeliverable;
  /** 受管项目请求时冻结范围、运行版本与纠正集合。签署岗位仅从核验过的当前主体取得。 */
  clinical?: {
    orgId: string;
    region: string;
    projectId: string;
    runRevision: number;
    targetDigest: string;
    reviewerRole?: 'qc' | 'reviewer';
  };
  revision: number;
  createdAt: string;
  updatedAt: string;
}
/**
 * A delivery package (E1-3): sealing, delivering and receiving are three separate facts and one
 * package never silently replaces another. The manifest freezes the sealed artifact digests and
 * the review snapshot at seal time; a later review never migrates into an old package.
 */
export type DeliveryPackageState = 'SEALED' | 'DELIVERED' | 'RECEIVED' | 'WITHDRAWN' | 'SUPERSEDED';
export interface DeliveryManifest {
  runId: string;
  appId: string;
  appVersion: string;
  artifacts: Array<{ name: string; digest: string; bytes: number }>;
  /** Review snapshot read at seal time; null means the run was never reviewed. */
  review: { reviewId: string; state: ReviewState; updatedAt: string } | null;
  /** 交付依据引用（可选）：程序依据、规则集合与环境版本，只作留痕，不参与 packageDigest。 */
  references?: { programRef?: string; ruleRefs?: string[]; environmentVersion?: string };
}
export interface DeliveryPackageRecord {
  packageId: string;
  workId: string;
  runId: string;
  appId: string;
  state: DeliveryPackageState;
  manifest: DeliveryManifest;
  /** Deterministic digest over the frozen manifest; changes mean the package content changed. */
  packageDigest: string;
  note?: string;
  deliveredAt?: string;
  deliveredNote?: string;
  receivedAt?: string;
  receivedNote?: string;
  /** 交付接收人清单（可选）；与 receivedBy 一起记录谁应收、谁实收。 */
  recipients?: string[];
  /** 实际签收人（可选）。 */
  receivedBy?: string;
  /** 交付包版本号（可选，由调用方维护，store 不递增）。 */
  version?: number;
  withdrawnAt?: string;
  withdrawReason?: string;
  /** PLT-10：撤回时落库的影响面（受影响 Run + 同 Run 交付包 + 接收者），随包体持久化。 */
  withdrawalImpact?: { runId: string; packageIds: string[]; recipients: string[] };
  /** Set when this package was explicitly replaced by a newer package of the same Work. */
  supersededBy?: string;
  sealedBy: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}
/** 发布撤回水位（FAL-10）：每条撤回一行，交付出口据此拒绝绑定该发布的交付包。 */
export interface ReleaseWithdrawalRecord {
  releaseId: string;
  withdrawnAt: string;
  reason?: string;
}
/** 解码交付包一行：version 列为 NULL（旧行或写入时没带版本）时记录上不出现该字段，否则带数字。 */
const decodePackageRow = (row: { body: string; version?: number | null }): DeliveryPackageRecord => {
  const record = JSON.parse(row.body) as DeliveryPackageRecord;
  if (row.version === null || row.version === undefined) {
    delete record.version;
    return record;
  }
  return { ...record, version: Number(row.version) };
};
/**
 * Deterministic evaluation harness (E2-1 fallback): expert gold sets are not yet available, so
 * quality assurance starts with checks that need no expert judgement — artifact presence, sealed
 * digests, byte ceilings and goal-text anchors — executed against a Run's own records. Every
 * check is pure and recomputable; nothing here claims expert equivalence, and expert
 * expectations (gold sets) remain deferred until the business supplies them.
 */
export type DeterministicCheck =
  | { kind: 'artifact-present'; artifactName: string }
  | { kind: 'artifact-digest'; artifactName: string; digest: string }
  | { kind: 'artifact-bytes-max'; artifactName: string; maxBytes: number }
  | { kind: 'goal-contains'; text: string };
export interface EvaluationEntry {
  entryId: string;
  label: string;
  checks: DeterministicCheck[];
}
export type EvaluationSetState = 'ACTIVE' | 'ARCHIVED';
export interface EvaluationSetRecord {
  evaluationSetId: string;
  appId: string;
  name: string;
  description: string;
  entries: EvaluationEntry[];
  state: EvaluationSetState;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}
export interface EvaluationCheckResult {
  entryId: string;
  label: string;
  check: DeterministicCheck;
  pass: boolean;
  detail: string;
}
export interface EvaluationRunRecord {
  evaluationRunId: string;
  evaluationSetId: string;
  runId: string;
  appId: string;
  /** Deterministic checks always complete: no model, no pending expert state. */
  state: 'COMPLETED';
  results: EvaluationCheckResult[];
  passed: number;
  failed: number;
  createdBy: string;
  createdAt: string;
}

// ── H03-03 项目账本与 A2 学习闭环 ──────────────────────────────────────────
/** 项目经验账本状态：OPEN→SEALED→REVIEWED（§3 状态转移表「账本」行）。 */
export type ProjectLedgerState = 'OPEN' | 'SEALED' | 'REVIEWED';
/** 账本条目（草案 §4.3 ProjectExperienceLedger.entries）：只存标识/摘要/指纹，不含正文。 */
export interface ProjectLedgerEntry {
  entryId: string;
  kind:
    | 'METHOD_APPLIED'
    | 'DESIGN_PATTERN'
    | 'FIELD_MAPPING'
    | 'VISIT_MAPPING'
    | 'PARAMETER_CORRECTION'
    | 'FAILURE_CORRECTION'
    | 'UNRESOLVED'
    | 'PROJECT_EXCEPTION';
  situationFingerprint: string;
  methodFingerprint?: string;
  evidenceRefs: Array<{ source: string; digest: string; locator?: string }>;
  outcome: 'APPLIED' | 'CORRECTED' | 'REJECTED' | 'PENDING_REVIEW';
  reusableDecision?: 'PROJECT_ONLY' | 'CANDIDATE_FOR_TRANSFER' | 'NO_REUSE';
}
/** 项目经验账本记录（草案 §4.3）：Control 在项目域单写；幂等键 (runId, inputRevision)。 */
export interface ProjectLedgerRecord {
  ledgerId: string;
  projectId: string;
  runId: string;
  inputRevision: string;
  status: ProjectLedgerState;
  version: number;
  entries: ProjectLedgerEntry[];
  createdBy: string;
  reviewedBy?: string;
  createdAt: string;
  updatedAt: string;
}
/** 学习个案状态（§3 状态转移表「Episode」行 + 草案 §4.5）。 */
export type LearningEpisodeState =
  | 'PENDING_ANALYSIS'
  | 'LEASED'
  | 'PROPOSED'
  | 'NO_REUSABLE_CONCLUSION'
  | 'DEAD_LETTER';
/** 学习个案预算（TH-01）：原子扣减，触顶不再领新工作。 */
export interface LearningEpisodeBudget {
  max: number;
  used: number;
}
/** 学习个案记录（草案 §4.5 LearningEpisode）：K inbox 去重、分配 token/租约，预算 CAS。
 *  幂等键 (sourceEventId, contributor, projectionVersion)。 */
export interface LearningEpisodeRecord {
  episodeId: string;
  sourceEventId: string;
  contributor: string;
  projectionVersion: string;
  runId: string;
  pluginId: string;
  projectId?: string;
  state: LearningEpisodeState;
  budget: LearningEpisodeBudget;
  leaseHolder?: string;
  claimEpoch: number;
  expiresAt?: string;
  decisionDigest?: string;
  createdAt: string;
  updatedAt: string;
}
/** A registered execution domain: where native Sessions actually run. Public metadata only,
 *  never credentials or arbitrary proxy addresses. */
export type ExecutionDomainKind = 'local' | 'hosted';
export type ExecutionDomainState = 'HEALTHY' | 'DEGRADED' | 'UNKNOWN';
export interface ExecutionDomainRecord {
  domainId: string;
  /** Owning organization, or the local operator identity for standalone use. */
  owner: string;
  kind: ExecutionDomainKind;
  /** Controlled deployment reference (opaque, public); absent for a local domain. */
  deploymentRef?: string;
  /** Declared capability ids this domain can execute. */
  capabilities: string[];
  state: ExecutionDomainState;
  revision: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}
/** How a Work's current primary session was obtained. Fork/reopen are explicit, never silent. */
export type BindingRelation = 'primary' | 'fork' | 'reopened';
/** A Work's association to a native Session in one execution domain. */
export interface WorkSessionBindingRecord {
  bindingId: string;
  workId: string;
  domainId: string;
  sessionId: string;
  workspaceId?: string;
  releaseDigest: string;
  relation: BindingRelation;
  /** For fork/reopen: the Work whose session it derives from. */
  sourceWorkId?: string;
  revision: number;
  createdBy: string;
  createdAt: string;
}
export type SubmissionState = 'RECORDED' | 'ACCEPTED' | 'CONSUMED' | 'UNKNOWN' | 'REJECTED';
/** A trusted enterprise submission intent, correlated with one native prompt by requestId.
 *  Acceptance/consumption facts stay with the native log; the control plane records intent. */
export interface SubmissionRecord {
  submissionId: string;
  workId: string;
  domainId: string;
  sessionId: string;
  requestId: string;
  inputDigest: string;
  submittedBy: string;
  orgId?: string;
  state: SubmissionState;
  /** Native admission evidence (accepted receipt), never a client assertion. */
  admission?: string;
  consumedAt?: string;
  createdAt: string;
  updatedAt: string;
  /** 登记来源：native = 原生会话/宿主提交；page = 控制面页面发起 Run 时登记的等价可审计记录。 */
  source?: 'native' | 'page';
  /** page 来源关联的 Run。 */
  runId?: string;
}
/** 治理登记（ADR-0014 §5）的主体状态：登记缺省即 ACTIVE，只有显式撤权写入 REVOKED。 */
export type GovernedSubjectState = 'ACTIVE' | 'REVOKED';
/** 平台侧主体撤权登记：一行 = 该主体在原生会话面的治理状态。登记不存在视同 ACTIVE（默认信任），
 *  撤权/恢复都必须显式写行并留审计；修订号做并发 CAS。 */
export interface GovernedSessionSubjectRecord {
  subjectId: string;
  state: GovernedSubjectState;
  /** 撤权/恢复的企业理由；审计与行内各留一份，行内为最近一次动作的理由。 */
  reason: string;
  revision: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** An immutable input batch for a Work; a new batch appends, it never rewrites an old one. */
export interface InputBaselineRecord {
  baselineId: string;
  workId: string;
  /** Monotonic per Work; never renumbered. */
  revision: number;
  /** Stable reference to the source (e.g. a directory digest, an imported file set). */
  sourceRef: string;
  /** SHA-256 of the inputs this baseline covers. */
  digest: string;
  createdBy: string;
  createdAt: string;
}

/** Deterministic digest over a review's deliverable manifest (R5): runId + artifact identities
 *  only. Review state is deliberately excluded so the digest can never feed back into itself
 *  through a decision or a delivery package's seal-time review snapshot. */
export const reviewDeliverableDigest = (manifest: {
  runId: string;
  artifacts: Array<{ name: string; digest: string; bytes: number }>;
}): string =>
  createHash('sha256').update(canonical({ schema: 'review-deliverable/v1', ...manifest })).digest('hex');

const decodeAuditRow = (row: Record<string, unknown>): AuditEntry => ({
  sequence: Number(row.sequence),
  actor: String(row.actor),
  action: String(row.action),
  target: String(row.target),
  details: JSON.parse(String(row.details)),
  createdAt: String(row.created_at),
  ...(row.correlation_id ? { correlationId: String(row.correlation_id) } : {}),
});

const decodeAttempt = (row: Record<string, unknown>): LaunchAttempt => ({
  launchId: String(row.launch_id),
  runId: String(row.run_id),
  fencingToken: Number(row.fencing_token),
  state: String(row.state) as AttemptState,
  startedAt: String(row.started_at),
  ...(row.ended_at ? { endedAt: String(row.ended_at) } : {}),
  ...(row.detail ? { detail: String(row.detail) } : {}),
  ...(row.lease_owner ? { leaseOwner: String(row.lease_owner) } : {}),
  ...(row.lease_expires_at ? { leaseExpiresAt: String(row.lease_expires_at) } : {}),
  ...(row.heartbeat_at ? { heartbeatAt: String(row.heartbeat_at) } : {}),
  ...(row.executor_key ? { executorKey: String(row.executor_key) } : {}),
  ...(row.pid !== null && row.pid !== undefined ? { pid: Number(row.pid) } : {}),
  ...(row.process_identity ? { processIdentity: String(row.process_identity) } : {}),
  ...(row.process_mode ? { processMode: String(row.process_mode) as 'in-process' | 'child-process' } : {}),
  ...(row.domain_control_path ? { domainControlPath: String(row.domain_control_path) } : {}),
});

const decodeSpawnPermit = (row: Record<string, unknown>): SpawnPermit => ({
  permitId: String(row.permit_id),
  runId: String(row.run_id),
  launchId: String(row.launch_id),
  fencingToken: Number(row.fencing_token),
  state: String(row.state) as SpawnPermitState,
  grantedAt: String(row.granted_at),
  ...(row.consumed_at ? { consumedAt: String(row.consumed_at) } : {}),
  ...(row.ended_at ? { endedAt: String(row.ended_at) } : {}),
  ...(row.reason ? { reason: String(row.reason) } : {}),
});

const decodeModelHealth = (row: Record<string, unknown>): ModelHealthRecord => ({
  selectionId: String(row.selection_id),
  state: String(row.state) as ModelHealthState,
  ...(row.reason ? { reason: String(row.reason) } : {}),
  checkedAt: String(row.checked_at),
  ...(row.catalog_digest ? { catalogDigest: String(row.catalog_digest) } : {}),
  revision: Number(row.revision),
});

const decodeOutbox = (row: Record<string, unknown>): OutboxMessage => ({
  messageId: String(row.message_id),
  runId: String(row.run_id),
  kind: String(row.kind) as OutboxMessage['kind'],
  state: String(row.state) as OutboxState,
  attempts: Number(row.attempts),
  nextAttemptAt: String(row.next_attempt_at),
  ...(row.claimed_by ? { claimedBy: String(row.claimed_by) } : {}),
  ...(row.claim_expires_at ? { claimExpiresAt: String(row.claim_expires_at) } : {}),
  ...(row.last_error ? { lastError: String(row.last_error) } : {}),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const decodeKnowledgeOutbox = (row: Record<string, unknown>): KnowledgeOutboxMessage => ({
  messageId: String(row.message_id),
  kind: String(row.kind),
  eventId: String(row.event_id),
  state: String(row.state) as OutboxState,
  attempts: Number(row.attempts),
  nextAttemptAt: String(row.next_attempt_at),
  ...(row.claimed_by ? { claimedBy: String(row.claimed_by) } : {}),
  ...(row.claim_expires_at ? { claimExpiresAt: String(row.claim_expires_at) } : {}),
  ...(row.claim_token ? { claimToken: String(row.claim_token) } : {}),
  ...(row.claim_epoch !== undefined && row.claim_epoch !== null ? { claimEpoch: Number(row.claim_epoch) } : {}),
  payload: JSON.parse(String(row.payload)),
  ...(row.last_error ? { lastError: String(row.last_error) } : {}),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

// ── H03-03 项目账本编码 ───────────────────────────────────────────────────
const encodeProjectLedger = (record: ProjectLedgerRecord): string =>
  canonical({
    ledgerId: record.ledgerId,
    entries: record.entries,
    createdBy: record.createdBy,
    ...(record.reviewedBy !== undefined ? { reviewedBy: record.reviewedBy } : {}),
  });

export interface PlatformStoreOptions {
  /** Stop the schema ladder at this version instead of the latest. */
  schemaTargetVersion?: number;
  /** Opt-in single-writer lease. Off by default: writes stay guarded by the PG writer lease. */
  writerLease?: boolean | WriterLeaseOptions;
  /** 显式门面基址（bootstrap 传入已解析校验的控制 PG URL）；缺省按 facadeBaseUrl 环境口径解析。 */
  baseUrl?: string;
  /** 正式单机构部署只连接既有控制库，建库与迁移由 DBA 完成。 */
  deploymentOrgId?: string;
}
export const CONTROL_SCHEMA_VERSION = 11;

// ── PlatformStore 门面：PostgreSQL 是唯一现役存储（SQLite 实现面已删除）────────────────
// 契约保持 `new PlatformStore(path)` 不变：path 不再是 SQLite 文件，而是派生 PG 库名的种子——
// 绝对路径 sha256 前 24 位，**不带 pid**（稳定寻址见 pg/control-store-target）：同一持久路径
// 跨进程/重启命中同一库（生产库不再随控制进程换 PID 漂移）；并行测试用不同路径天然隔离。
// `:memory:` 每次构造随机临时库名。显式绑定走 EC_CLINICAL_PG_DB_MAP。
// 门面库供给走「模板库克隆」：schema 摘要命名的模板库一次性灌权威 DDL，之后每库 TEMPLATE 克隆
// （秒级），绝不 drop 任何库：库的生命周期归调用方与运维，门面不删任何数据库。

/** path → PG 库名（稳定派生，细节与旧候选/显式绑定见 pg/control-store-target）。 */
export function derivePgDatabaseName(path: string): string {
  return controlStoreDatabaseName(path);
}

/** 把连接串的数据库段替换为派生库名（用户/主机/端口/口令保持解析结果）。 */
function withDatabaseName(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
}

/** 门面同款派生：`new PlatformStore(path)` 打开的 PG 连接串。doctor / migration 等
 *  只读工具用它对**同一个库**做检查，避免两套派生漂移。基址解析口径见 facadeBaseUrl。 */
export function facadePgUrlForStore(path: string, baseUrl?: string): string {
  return resolveControlStoreTarget(facadeBaseUrl(baseUrl), path).connectionString;
}

/** 门面基址：显式传入优先（bootstrap 把已解析校验的控制 PG URL 作为 baseUrl 传进来），
 *  其次 EC_CLINICAL_PG_URL，再次 PGUSER/PGPASSWORD（主机端口仅同机坐标）。三者皆缺时
 *  明确报错——缺省口令回落（postgres:123456@localhost:5432）生产可达，已删除。 */
function facadeBaseUrl(explicit?: string): string {
  if (explicit !== undefined && explicit !== '') return explicit;
  const envUrl = process.env.EC_CLINICAL_PG_URL;
  if (envUrl) return envUrl;
  const user = process.env.PGUSER;
  const password = process.env.PGPASSWORD;
  if (user === undefined || user === '' || password === undefined || password === '') {
    throw new Error(
      '控制存储缺少 PG 基址：需显式传入 baseUrl，或设置 EC_CLINICAL_PG_URL，或同时设置 PGUSER 与 PGPASSWORD（缺省口令回落已删除）。',
    );
  }
  const host = process.env.PGHOST ?? 'localhost';
  const port = process.env.PGPORT ?? '5432';
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/postgres`;
}

/** 权威 PG DDL（pg/control-schema.sql，由 scripts/pg-schema/emit-pg-ddl.ts 生成）：全为
 *  CREATE TABLE IF NOT EXISTS 系幂等语句，重复应用无副作用。进程内读一次。
 *  增量迁移（pg/migrations/*.sql，expand-only 幂等可重放）追加在权威 schema 之后一并供给：
 *  当前注册 EL-03（delivery_final_receipt / delivery_consumer_grants）、EL-11
 *  （clinical_corrections）、EL-04（协作修订链/写预留/reviewAttempt）、EL-06（调度尝试/死信/
 *  outbox 去重；先 el-06-scheduler 后 el-06-scheduler-progress，后者守护式补租户/项目列）与
 *  EL-16（角色评测预登记租户/项目绑定列与索引）；新库经模板携带，既有库按缺席判据重放（真实
 *  迁移加载，不以迁移文件在场当作已执行）；部分缺表缺列的旧库任一关键表/列/索引缺席即整段
 *  重放补齐，列由迁移内 ALTER TABLE ADD COLUMN IF NOT EXISTS 补齐，旧数据不受影响（历史行缺
 *  绑定保持 NULL，不推断、不伪造租户）。 */
const CONTROL_PG_SCHEMA_PATH = fileURLToPath(new URL('../pg/control-schema.sql', import.meta.url));
const CONTROL_PG_MIGRATION_PATHS = [
  fileURLToPath(new URL('../pg/migrations/el-03-final-receipt.sql', import.meta.url)),
  fileURLToPath(new URL('../pg/migrations/el-03-consumer-grants.sql', import.meta.url)),
  fileURLToPath(new URL('../pg/migrations/el-11-clinical-corrections.sql', import.meta.url)),
  fileURLToPath(new URL('../pg/migrations/el-04-collaboration.sql', import.meta.url)),
  fileURLToPath(new URL('../pg/migrations/el-06-scheduler.sql', import.meta.url)),
  fileURLToPath(new URL('../pg/migrations/el-06-scheduler-progress.sql', import.meta.url)),
  fileURLToPath(new URL('../pg/migrations/el-16-role-evaluation.sql', import.meta.url)),
  fileURLToPath(new URL('../pg/migrations/el-16-execution-facts.sql', import.meta.url)),
  fileURLToPath(new URL('../pg/migrations/el-09-explicit-decisions.sql', import.meta.url)),
  // EL-09/DEC2A1：后轮验证独立权威账（执行方专用写、消费者仅按 receiptId 反查；expand-only 幂等可重放）
  fileURLToPath(new URL('../pg/migrations/el-09-next-round-authority.sql', import.meta.url)),
  // EL-09/DEC1C3RB1A：run 授权独立原件（一 run 唯一不可变）与撤回追加账（expand-only 幂等可重放）
  fileURLToPath(new URL('../pg/migrations/el-09-run-authorization.sql', import.meta.url)),
  // EL-09/DEC2B2A：独立执行事实原件账（R2 生产者专用写、按事件键精确读；expand-only 幂等可重放）
  fileURLToPath(new URL('../pg/migrations/el-09-next-round-execution.sql', import.meta.url)),
] as const;
let controlPgSchemaSql: string | null = null;
const controlPgSchemaSqlText = (): string => (controlPgSchemaSql ??= [
  readFileSync(CONTROL_PG_SCHEMA_PATH, 'utf8'),
  ...CONTROL_PG_MIGRATION_PATHS.map((path) => readFileSync(path, 'utf8')),
].join('\n'));

/** 增量迁移重放判据（与 CONTROL_PG_MIGRATION_PATHS 一一对应）：EL-03 哨兵表
 *  delivery_final_receipts 与 delivery_outbox、EL-11 哨兵表 clinical_corrections 与
 *  correction_decision_outbox，任一缺席即重放全量迁移文本；表全在场还要核对关键列/约束：
 *  correction_decision_outbox.claim_token（r3 补列，早期试图缺列不会建表）、
 *  correction_previews.run_id、回执幂等唯一索引 correction_receipts_idempotency_uq、
 *  E5/CR07 SLA 原子去重账本 correction_sla_alerts——任一缺席同样重放（EL-03/EL-11 全为
 *  幂等语句，部分缺列旧库由迁移内 ALTER ADD COLUMN IF NOT EXISTS 补齐，含 E5 补的
 *  correction_previews.run_id 缺列收敛）；全部在场视为已迁移，跳过重放——避免热库上
 *  无谓重复 DROP/CREATE 触发器（触发器缺失窗口会被并发写绕过 write-once）。 */
const controlMigrationsUpToDate = (conn: PgConnection): boolean => {
  const regclass = (name: string): boolean =>
    (conn.prepare('SELECT to_regclass(?) AS oid').get(name) as { oid?: string | null } | undefined)?.oid != null;
  const column = (table: string, name: string): boolean =>
    conn.prepare(
      'SELECT 1 AS one FROM information_schema.columns WHERE table_name=? AND column_name=? AND table_schema=current_schema()',
    ).get(table, name) !== undefined;
  // 列类型探针（2026-12-27 PG 迁移缺陷修复）：INTEGER 存毫秒/版本号的旧表必须重放改型为 BIGINT。
  const columnType = (table: string, name: string, dataType: string): boolean =>
    conn.prepare(
      'SELECT 1 AS one FROM information_schema.columns WHERE table_name=? AND column_name=? AND table_schema=current_schema() AND data_type=?',
    ).get(table, name, dataType) !== undefined;
  // 约束取值域探针：outbox 投递状态机含 CLAIMED（认领租约），早期 CHECK 漏了它——按约束定义文本核对。
  const constraintMentions = (table: string, name: string, token: string): boolean =>
    conn.prepare(
      'SELECT 1 AS one FROM pg_constraint WHERE conname=? AND conrelid = to_regclass(?) AND pg_get_constraintdef(oid) LIKE ?',
    ).get(name, table, `%${token}%`) !== undefined;
  return regclass('delivery_final_receipts') && regclass('delivery_outbox')
    && regclass('delivery_consumer_grants') && regclass('delivery_consumer_grants_idempotency_uq')
    && regclass('delivery_consumer_grants_lookup_idx') && column('delivery_consumer_grants', 'expires_at')
    && regclass('clinical_corrections') && regclass('correction_decision_outbox')
    && column('correction_decision_outbox', 'claim_token')
    && column('correction_previews', 'run_id')
    && regclass('correction_receipts_idempotency_uq')
    && regclass('correction_sla_alerts')
    // EL-11 旧形状补列（2026-12-27）：四表后加的列任一缺席即重放（迁移内逐列 ADD COLUMN IF NOT EXISTS 补齐）；
    // outbox 状态域须含 CLAIMED（早期 CHECK 漏列，应用层认领租约写入即被 23514 拒绝）
    && column('clinical_corrections', 'edc_version') && column('clinical_corrections', 'effect_label')
    && column('correction_audit', 'correction_id') && column('correction_audit', 'detail')
    && column('correction_claims', 'claimed_by')
    && column('correction_receipts', 'state')
    && column('correction_decision_outbox', 'next_attempt_at')
    && constraintMentions('correction_decision_outbox', 'correction_decision_outbox_state_check', 'CLAIMED')
    // EL-04：协作修订链/写预留/reviewAttempt 哨兵表与幂等唯一索引
    && regclass('collaboration_revisions') && regclass('collaboration_revisions_idempotency_uq')
    && regclass('write_reservations') && regclass('write_reservations_idempotency_uq')
    && regclass('review_attempts') && regclass('review_attempts_idempotency_uq')
    // EL-06：调度表族 + el-06-scheduler-progress 的作业租约账与三表租户/项目列
    && regclass('scheduler_job_attempts') && regclass('scheduler_dead_letters')
    && regclass('scheduler_outbox_dedup') && regclass('scheduler_jobs')
    && column('scheduler_job_attempts', 'tenant_id') && column('scheduler_job_attempts', 'project_id')
    && column('scheduler_dead_letters', 'tenant_id') && column('scheduler_dead_letters', 'project_id')
    && column('scheduler_outbox_dedup', 'tenant_id') && column('scheduler_outbox_dedup', 'project_id')
    // 租约到期 epoch 毫秒列须为 BIGINT（INTEGER 在 PostgreSQL 上写入即溢出；el-06 守护式 ALTER 就地改型）
    && columnType('scheduler_jobs', 'lease_expires_at_ms', 'bigint')
    // outbox 去重账派发状态列（同步原子占位端口依赖；el-06 守护式补列）
    && column('scheduler_outbox_dedup', 'dispatch_state')
    // PRJ-08/DMDBD-01/02：档案 applicability 与独立来源列（已达 v11 的旧库缺列同样重放补齐，
    // 无需新版本号——control-schema 内 ALTER ADD COLUMN IF NOT EXISTS 幂等收敛）
    && regclass('project_profile')
    && column('project_profile', 'applicability')
    && column('project_profile', 'source_protocol_version')
    && column('project_profile', 'source_als_version')
    // version 须为 BIGINT（keyset 游标以 Number.MAX_SAFE_INTEGER 起步；control-schema 内探测改型）
    && columnType('project_profile', 'version', 'bigint')
    && columnType('project_profile_center_bindings', 'version', 'bigint')
    // EL-16：预登记留档租户/项目绑定列与绑定索引（旧库缺列/缺索引同样重放补齐）
    && column('role_evaluation_preregistrations', 'tenant_id')
    && column('role_evaluation_preregistrations', 'project_id')
    && regclass('role_evaluation_preregistrations_binding')
    // EL-16/W5A2：执行事实追加账本表与 BIND/同 kind 同 run 唯一索引（旧库缺表/缺索引同样重放补齐）
    && regclass('role_evaluation_execution_facts')
    && regclass('role_evaluation_execution_facts_bind_run_uq')
    && regclass('role_evaluation_execution_facts_kind_run_uq')
    // EL-09/DEC1A：普通决策显式账、独立 outbox 与签发关联表/唯一索引哨兵（旧库缺件同样重放补齐）
    && regclass('explicit_decisions')
    && regclass('explicit_decisions_retracts_uq')
    && regclass('explicit_decision_outbox')
    && regclass('explicit_decision_outbox_evidence_uq')
    && regclass('explicit_decision_receipt_links')
    && regclass('explicit_decision_receipt_links_receipt_uq')
    // EL-09/DEC2A1：后轮权威独立账哨兵——表 + receipt/source 唯一约束索引 + evidence 反查索引
    //（旧库缺件同样重放补齐；DEC2A2 起守卫触发器/函数实体同入哨兵：缺失/禁用/换绑/错事件/
    // 同名弱函数体均判不就绪→重放补齐，重放后仍错由复验拒绝；判据见 explicitDecisionSchemaDefects）
    && regclass('explicit_decision_next_round_authority')
    && regclass('explicit_decision_next_round_authority_receipt_uq')
    && regclass('explicit_decision_next_round_authority_source_uq')
    && regclass('explicit_decision_next_round_authority_evidence_idx')
    // EL-09/DEC2B2A：独立执行事实原件账哨兵——表 + execution_key/receipt 全局唯一 + source 同域唯一
    // + evidence 反查索引（旧库缺件同样重放补齐；守卫触发器/函数实体同入哨兵：缺失/禁用/换绑/
    // 错事件/同名弱函数体均判不就绪→重放补齐，重放后仍错由复验拒绝；判据见 nextRoundExecutionSchemaDefects）
    && regclass('explicit_decision_next_round_execution')
    && regclass('explicit_decision_next_round_execution_execution_key_uq')
    && regclass('explicit_decision_next_round_execution_receipt_uq')
    && regclass('explicit_decision_next_round_execution_source_uq')
    && regclass('explicit_decision_next_round_execution_evidence_idx')
    // EL-09/DEC1C3RB1A：run 授权原件/撤回账哨兵——表、唯一约束索引、查找索引（旧库缺件同样重放补齐；
    // 守卫缺失/禁用/换绑/错事件/同名弱函数体均判不就绪→重放补齐，重放后仍缺由 assert 复验拒绝就绪）
    && regclass('run_authorizations')
    && regclass('run_authorizations_run_uq')
    && regclass('run_authorizations_actor_idx')
    && regclass('run_authorization_revocations')
    && regclass('run_authorization_revocations_revocation_uq')
    && regclass('run_authorization_revocations_run_uq')
    // OPS-02/R3-B：审计链完整性检查点表与按 action 分页索引（旧库缺表/缺列/缺索引同样重放补齐）
    && regclass('audit_integrity_checkpoint')
    && column('audit_integrity_checkpoint', 'chain_consistent')
    && column('audit_integrity_checkpoint', 'first_broken_sequence')
    && regclass('audit_by_action')
    // 哨兵只认名字不足：再核真实键定义/引用/局部条件/有效性（同名表缺内联约束、
    // 同名非唯一/错列/错域/未验证均判不就绪，重放后由复验拒绝就绪）
    && explicitDecisionSchemaDefects(explicitDecisionSchemaSnapshot(conn)).length === 0
    && runAuthorizationSchemaDefects(runAuthorizationSchemaSnapshot(conn)).length === 0
    && nextRoundExecutionSchemaDefects(nextRoundExecutionSchemaSnapshot(conn)).length === 0;
};

/** r4 测试/诊断入口：schema 策略控制库的真实 bootstrap 升级路径（同 PlatformStore 首启），
 *  供隔离 PG 测试验收「部分缺表缺列旧库按真实闸门重放补齐」——测试不得直 exec 迁移文本当验收。 */
export function ensureControlStoreSchemaForCheck(target: ControlStoreTarget): void {
  ensureControlSchema(target);
}

/** 同步小睡：克隆撞并发冲突时带退避重试用（worker 桥是同步等待，不能开异步定时器）。 */
const cloneSleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const cloneSleepSync = (ms: number): void => { Atomics.wait(cloneSleepBuffer, 0, 0, ms); };

/** 克隆重试上限与可重试错误：源库仍被占用（55006）、并发建同名库的目录索引冲突（23505）。 */
const TEMPLATE_CLONE_ATTEMPTS = 4;
const RETRYABLE_CLONE_CODES = new Set(['55006', '23505']);

/** 进程内已确认「库在场且 schema 已应用」的缓存。key = 实例摘要（基址 sha256 前 16）+ 库名：
 *  同实例同库重开（重开语义）不再起 admin 连接；不同基址实例（并发测试的隔离实例）互不串扰。
 *  契约：门面从不 drop 库，别的进程也不会 drop 带稳定名的控制库，缓存恒真；进程结束即失效。 */
const schemaVerifiedDatabases = new Set<string>();
const schemaCacheKey = (baseUrl: string, database: string): string =>
  `${createHash('sha256').update(baseUrl).digest('hex').slice(0, 16)}:${database}`;

/** 模板库供给的实例级会话咨询锁：两进程同时首建同一模板时串行化（建完灌完才放锁）。 */
const TEMPLATE_LOCK_SQL = "SELECT pg_advisory_lock(hashtext('ec-clinical/control-store-template'))";
const TEMPLATE_UNLOCK_SQL = "SELECT pg_advisory_unlock(hashtext('ec-clinical/control-store-template'))";

/** 模板库命名：ecctl_tmpl_<实际应用的 schema 文本 sha256 前 8 位>。schema 内容变更模板名随之
 *  更替；旧模板留库不 drop（与门面库治理一致）。 */
const templateDatabaseName = (schemaSql: string): string =>
  `ecctl_tmpl_${createHash('sha256').update(schemaSql).digest('hex').slice(0, 8)}`;

/** 已校验模板（本进程内）：key = 实例摘要 + 模板名，模板真实就绪后才登记；进程结束即失效。 */
const verifiedTemplateDatabases = new Set<string>();
const templateCacheKey = (url: string, template: string): string =>
  schemaCacheKey(url.slice(0, url.lastIndexOf('/')), template);

/** 模板真实就绪校验（只读目录）：早退模板同样校验，不因同名摘要假定完整，失败上抛不登记。 */
function assertTemplateSchemaReady(url: string, template: string): void {
  const cacheKey = templateCacheKey(url, template);
  if (verifiedTemplateDatabases.has(cacheKey)) return;
  const conn = new PgConnection(withDatabaseName(url, template));
  try {
    assertExplicitDecisionSchema(conn, `控制库模板 ${template} 的显式决策 schema 不完整`);
  } finally {
    conn.close();
  }
  verifiedTemplateDatabases.add(cacheKey);
}

/** 模板库一次性供给：缺才建（会话咨询锁内双检），建完灌权威 schema 后关闭连接保持空闲——
 *  PG 要求 TEMPLATE 源库无活动会话。 */
function ensureTemplateDatabase(admin: PgConnection, url: string, template: string, schemaSql: string): void {
  // 模板供给检查必须在咨询锁内，防止并发进程见到已建未灌的空模板。
  admin.exec(TEMPLATE_LOCK_SQL);
  try {
    // 双检：锁排队期间模板可能已被另一进程建好（同一 schema 摘要即同一模板）；
    // 早退前同样做真实就绪校验（每进程每模板一次），残缺拒绝而不是假定完整。
    if (admin.prepare('SELECT 1 FROM pg_database WHERE datname = ?').get(template)) {
      assertTemplateSchemaReady(url, template);
      return;
    }
    try {
      admin.exec(`CREATE DATABASE "${template}"`);
    } catch (error) {
      if ((error as { code?: string }).code !== '42P04') throw error;
    }
    const conn = new PgConnection(withDatabaseName(url, template));
    try {
      conn.exec(schemaSql);
      assertExplicitDecisionSchema(conn, `控制库模板 ${template} 灌入 schema 后显式决策 schema 不完整`);
    } finally {
      conn.close();
    }
    verifiedTemplateDatabases.add(templateCacheKey(url, template));
  } finally {
    admin.exec(TEMPLATE_UNLOCK_SQL);
  }
}

/** 克隆并发闸（跨进程信号量，PG 会话咨询锁实现）：同时最多 CLONE_GATE_LIMIT 个
 *  CREATE DATABASE ... TEMPLATE 在途——双套件并发 + 克隆风暴会压垮单实例（57P03 连接耗尽/
 *  崩溃恢复的教训）。worker 桥是同步等待，进程内克隆天然串行，风暴来自并发测试进程，故用
 *  pg_try_advisory_lock 双键轮询排队：250ms 步进，最长等 CLONE_GATE_TIMEOUT_MS，超时直接放行
 *  （闸只削峰，绝不死等阻塞启动）；会话断开锁自动释放，持有者崩溃不残留。 */
// 槽位数默认 2（生产并发克隆本就极少）；全量测试套件并发进程多，2 槽会让克隆在 250ms
// 步进里排队拖慢启动，测试环境用 EC_CLINICAL_PG_CLONE_GATE 拉大闸口（未设/非法值回落 2）。
const CLONE_GATE_LIMIT = Number(process.env.EC_CLINICAL_PG_CLONE_GATE) || 2;
const CLONE_GATE_KEYS = Array.from(
  { length: CLONE_GATE_LIMIT },
  (_, i) => `ec-clinical/control-store-clone-${i}`,
);
const CLONE_GATE_ATTEMPT_INTERVAL_MS = 250;
const CLONE_GATE_TIMEOUT_MS = 30_000;

/** 拿一个克隆闸位；拿不到（超时）返回 undefined，调用方照常克隆。 */
function acquireCloneSlot(admin: PgConnection): { release: () => void } | undefined {
  const deadline = Date.now() + CLONE_GATE_TIMEOUT_MS;
  for (;;) {
    for (const key of CLONE_GATE_KEYS) {
      const row = admin.prepare('SELECT pg_try_advisory_lock(hashtext(?)) AS locked').get(key) as { locked?: boolean } | undefined;
      if (row?.locked === true) {
        return {
          release: (): void => {
            try {
              admin.prepare('SELECT pg_advisory_unlock(hashtext(?)) AS unlocked').get(key);
            } catch {
              // 连接已关/实例重启时锁随之消失，无需清理。
            }
          },
        };
      }
    }
    if (Date.now() > deadline) return undefined;
    cloneSleepSync(CLONE_GATE_ATTEMPT_INTERVAL_MS);
  }
}

/** 门面库 = TEMPLATE 克隆（文件级拷贝，秒级）：表结构随模板就位，不再逐库灌 DDL。
 *  克隆走并发闸削峰；并发冲突带退避重试；撞 42P04（同名库已存在）按已存在处理。 */
function cloneControlDatabase(admin: PgConnection, database: string, template: string): void {
  const slot = acquireCloneSlot(admin);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        admin.exec(`CREATE DATABASE "${database}" TEMPLATE "${template}"`);
        return;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === '42P04') return;
        if (attempt >= TEMPLATE_CLONE_ATTEMPTS || code === undefined || !RETRYABLE_CLONE_CODES.has(code)) throw error;
        cloneSleepSync(100 * 2 ** attempt);
      }
    }
  } finally {
    slot?.release();
  }
}

/** 登记表锁键：多进程并发登记同一应用库时串行化登记表创建与写入（防撞 schema_name 主键）。 */
const SCHEMA_OWNER_REGISTRY_LOCK_KEY = 'ec-clinical/control-store-schema-registry';

/** 登记属主（schema 名 → 建它进程 pid）到应用库 public.ecctlx_schema_owners，供运行器在属主
 *  进程退出后回收：先取登记表级会话咨询锁，再确保登记表存在并 upsert（已就绪路径也登记，
 *  表示属主换成本进程），解锁放 finally；任何一步失败都上抛。表名显式带 public.（所在连接
 *  的 search_path 可能指向业务 schema）。 */
function registerSchemaOwner(conn: PgConnection, schema: string): void {
  conn.prepare('SELECT pg_advisory_lock(hashtext(?)) AS locked').get(SCHEMA_OWNER_REGISTRY_LOCK_KEY);
  try {
    conn.exec('CREATE TABLE IF NOT EXISTS public.ecctlx_schema_owners(schema_name text primary key, pid integer not null, created_at timestamptz not null default now())');
    conn.prepare('INSERT INTO public.ecctlx_schema_owners(schema_name, pid) VALUES ($1, $2) ON CONFLICT (schema_name) DO UPDATE SET pid = excluded.pid, created_at = now()').get(schema, process.pid);
  } finally {
    conn.prepare('SELECT pg_advisory_unlock(hashtext(?)) AS unlocked').get(SCHEMA_OWNER_REGISTRY_LOCK_KEY);
  }
}

/** schema 策略的门面供给：控制面表落在应用库的专属 schema 内（不建库、不触发 checkpoint）。
 *  会话级咨询锁串行化首建；schema 内已有表即视为就绪（DDL 全为 IF NOT EXISTS 系幂等语句）。
 *  无论就绪还是新灌表，关连接前都登记一次属主（registerSchemaOwner）。与克隆路径共用进程内
 *  缓存（基址摘要 + schema 名），命中即不再连接；连接关闭时会话锁随之释放。错误照克隆路径
 *  同样上抛，不吞。 */
function ensureControlSchema(target: ControlStoreTarget): void {
  const schema = target.schema;
  if (schema === undefined) throw new Error('schema 策略的 ControlStoreTarget 缺少 schema 字段。');
  const cacheKey = schemaCacheKey(target.connectionString, schema);
  if (schemaVerifiedDatabases.has(cacheKey)) return;
  const conn = new PgConnection(target.connectionString);
  try {
    conn.prepare('SELECT pg_advisory_lock(hashtext(?)) AS locked').get(`ec-clinical/control-store-schema:${schema}`);
    const row = conn
      .prepare('SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = ?')
      .get(schema) as { n: number | string };
    if (Number(row.n) === 0) {
      conn.exec(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      conn.exec(controlPgSchemaSqlText());
      assertExplicitDecisionSchema(conn, `隔离 schema ${schema} 首次应用后显式决策 schema 不完整`);
      assertRunAuthorizationSchema(conn, `隔离 schema ${schema} 首次应用后 run 授权 schema 不完整`);
      assertNextRoundExecutionSchema(conn, `隔离 schema ${schema} 首次应用后独立执行原件 schema 不完整`);
    } else {
      // 既有 schema：关键迁移件/显式决策真实键定义不全才重放（幂等 expand-only）；
      // 重放不能给既有表补内联约束/校验，重放后仍残缺即抛错（不登记属主、不写缓存）。
      ensureExplicitDecisionSchemaCurrent(
        conn,
        `隔离 schema ${schema}`,
        () => controlMigrationsUpToDate(conn),
        () => conn.exec(controlPgSchemaSqlText()),
      );
      // DEC1C3RB1A：重放或跳过后按真实键定义复验 run 授权 schema；仍残缺即抛错（不登记、不写缓存）。
      assertRunAuthorizationSchema(conn, `隔离 schema ${schema}`);
      // DEC2B2A：重放或跳过后按真实键定义复验独立执行原件 schema；仍残缺即抛错（不登记、不写缓存）。
      ensureNextRoundExecutionSchemaCurrent(
        conn,
        `隔离 schema ${schema}`,
        () => controlMigrationsUpToDate(conn),
        () => conn.exec(controlPgSchemaSqlText()),
      );
      assertNextRoundExecutionSchema(conn, `隔离 schema ${schema}`);
    }
    registerSchemaOwner(conn, schema);
  } finally {
    conn.close();
  }
  schemaVerifiedDatabases.add(cacheKey);
}

/** 库供给：显式绑定只验在场（缺库拒绝；隔离运行内例外——缺库按派生名同款从本轮模板克隆，
 *  绝不连无表旧库）；派生名走模板库（缺才建）→ 克隆出派生库，且建库前探测同路径旧 PID 候选
 *  ——发现即明确报错要求经 EC_CLINICAL_PG_DB_MAP 显式绑定，绝不猜测迁移或静默新建空库。
 *  并发首启（两进程同时克隆同名库）由模板咨询锁 + 42P04 按已存在处理。派生库建出来即带完整
 *  schema，无需二次连接灌 DDL。 */
function ensureControlDatabase(target: ControlStoreTarget): void {
  // 隔离运行的 schema 策略（control-store-target 解析出应用库专属 schema）：表落应用库内，
  // 不建库不克隆；模板/克隆/管理库以下原路径只在 clone 策略时执行。
  if (target.schema !== undefined) {
    ensureControlSchema(target);
    return;
  }
  const url = target.connectionString;
  const cacheKey = schemaCacheKey(url.slice(0, url.lastIndexOf('/')), target.database);
  if (schemaVerifiedDatabases.has(cacheKey)) return;
  const schemaSql = controlPgSchemaSqlText();
  const template = templateDatabaseName(schemaSql);
  const admin = new PgConnection(withDatabaseName(url, 'postgres'));
  try {
    if (target.explicit) {
      if (!admin.prepare('SELECT 1 FROM pg_database WHERE datname = ?').get(target.database)) {
        if (isIsolatedTestRun()) {
          // 隔离运行内显式绑定缺库：从本轮模板克隆（全量 schema 随库就位），绝不连无表旧库；
          // 非隔离运行保持缺库拒绝。
          ensureTemplateDatabase(admin, url, template, schemaSql);
          cloneControlDatabase(admin, target.database, template);
        } else {
          throw new Error(`EC_CLINICAL_PG_DB_MAP 指定的控制库「${target.database}」在实例上不存在（缺库拒绝）。`);
        }
      }
    } else {
      ensureTemplateDatabase(admin, url, template, schemaSql);
      if (!admin.prepare('SELECT 1 FROM pg_database WHERE datname = ?').get(target.database)) {
        if (target.legacyPattern !== undefined) {
          const legacy = admin.prepare('SELECT datname FROM pg_database WHERE datname LIKE ? ORDER BY datname LIMIT 1').get(target.legacyPattern) as { datname: string } | undefined;
          if (legacy !== undefined) {
            throw new Error(
              `发现同一存储路径的旧 PID 控制库「${legacy.datname}」：请在 EC_CLINICAL_PG_DB_MAP 里显式绑定该库后重启；绝不猜测迁移或静默新建。`,
            );
          }
        }
        cloneControlDatabase(admin, target.database, template);
      }
    }
  } finally {
    admin.close();
  }
  // 既有库（含显式绑定与历史克隆库）：关键迁移表缺席才重放增量迁移，补齐 EL-03 表族；
  // 新克隆库随模板已带表，此探测恒真、零重放。
  const migrated = new PgConnection(url);
  try {
    ensureExplicitDecisionSchemaCurrent(
      migrated,
      `控制库 ${target.database}`,
      () => controlMigrationsUpToDate(migrated),
      () => migrated.exec(controlPgSchemaSqlText()),
    );
    // DEC1C3RB1A：既有库重放或跳过后复验 run 授权 schema；仍残缺即抛错（不写缓存）。
    assertRunAuthorizationSchema(migrated, `控制库 ${target.database}`);
    // DEC2B2A：既有库补齐独立执行原件增量迁移并复验真实键定义；仍残缺即抛错（不写缓存）。
    ensureNextRoundExecutionSchemaCurrent(
      migrated,
      `控制库 ${target.database}`,
      () => controlMigrationsUpToDate(migrated),
      () => migrated.exec(controlPgSchemaSqlText()),
    );
    assertNextRoundExecutionSchema(migrated, `控制库 ${target.database}`);
  } finally {
    migrated.close();
  }
  schemaVerifiedDatabases.add(cacheKey);
}

export class PlatformStore extends PgPlatformStore {
  constructor(path: string, options: PlatformStoreOptions = {}) {
    // 在解析管理库和模板库之前拒绝未绑定的生产调用，避免任何建库尝试。
    if (process.env.NODE_ENV === 'production') requireDeploymentOrgId(options.deploymentOrgId);
    // 隔离运行内基址定向为本轮规范基址（派生/管理/模板库族都在本轮实例上解析，显式 baseUrl
    // 不参与）；其余环境保持原 facadeBaseUrl 口径逐字不变。
    const target = resolveControlStoreTarget(
      isIsolatedTestRun() ? currentRoundPgBaseUrl() : facadeBaseUrl(options.baseUrl),
      path,
    );
    if (options.deploymentOrgId === undefined) ensureControlDatabase(target);
    super({
      connectionString: target.connectionString,
      deploymentOrgId: options.deploymentOrgId,
      ...(options.writerLease !== undefined
        ? { writerLease: options.writerLease as PgStoreOptions['writerLease'] }
        : {}),
    });
  }

  /** 已打开的 PG 库标识（与 location 同值）：保持 SQLite 版 storePath 契约的调用方可读。
   *  它不再是文件系统路径——旁车文件类机制（recovery-epoch 旁车）不得拿它拼路径。 */
  get storePath(): string {
    return this.location;
  }
}


/** 控制面服务的存储端口（BASE-02）：只列服务与 7 个 Repository 实际调用的成员，外加服务把
 *  store 交给端口工厂时工厂所需的成员。每个成员用索引访问类型保持与 PlatformStore 完全一致的
 *  签名；SQLite PlatformStore 与 PgPlatformStore 都按结构满足，注入方不再要求实例是 PlatformStore
 *  类（该类带私有字段，结构子类型不能替身）。 */
export interface PlatformStorePort {
  activeRunCountForProject: PlatformStore['activeRunCountForProject'];
  runRetryCount: PlatformStore['runRetryCount'];
  activeRunForDirectory: PlatformStore['activeRunForDirectory'];
  activeRunForWork: PlatformStore['activeRunForWork'];
  appGet: PlatformStore['appGet'];
  appInsert: PlatformStore['appInsert'];
  appList: PlatformStore['appList'];
  appReplaceEnvelope: PlatformStore['appReplaceEnvelope'];
  appRevoke: PlatformStore['appRevoke'];
  bannedStepSettleFactOf: PlatformStore['bannedStepSettleFactOf'];
  bannedStepSettleRegister: PlatformStore['bannedStepSettleRegister'];
  emergencyBanAuthorityReader: PlatformStore['emergencyBanAuthorityReader'];
  emergencyBanBlockedAudit: PlatformStore['emergencyBanBlockedAudit'];
  emergencyBanRegister: PlatformStore['emergencyBanRegister'];
  approvalGet: PlatformStore['approvalGet'];
  approvalList: PlatformStore['approvalList'];
  approvalPut: PlatformStore['approvalPut'];
  artifactCount: PlatformStore['artifactCount'];
  artifactInsert: PlatformStore['artifactInsert'];
  artifacts: PlatformStore['artifacts'];
  attemptClearLease: PlatformStore['attemptClearLease'];
  attemptExitProven: PlatformStore['attemptExitProven'];
  attemptGet: PlatformStore['attemptGet'];
  attemptHeartbeat: PlatformStore['attemptHeartbeat'];
  attemptInsert: PlatformStore['attemptInsert'];
  attemptSetExitProven: PlatformStore['attemptSetExitProven'];
  attemptSetLease: PlatformStore['attemptSetLease'];
  attemptSetProcess: PlatformStore['attemptSetProcess'];
  attemptUpdate: PlatformStore['attemptUpdate'];
  attemptUpdateOpenByRun: PlatformStore['attemptUpdateOpenByRun'];
  attempts: PlatformStore['attempts'];
  audit: PlatformStore['audit'];
  auditList: PlatformStore['auditList'];
  auditRowsAfter: PlatformStore['auditRowsAfter'];
  auditRowsByAction: PlatformStore['auditRowsByAction'];
  auditRowsForTarget: PlatformStore['auditRowsForTarget'];
  autonomyAuditAppend: PlatformStore['autonomyAuditAppend'];
  baselineInsert: PlatformStore['baselineInsert'];
  baselineLatestRevision: PlatformStore['baselineLatestRevision'];
  baselinesForWork: PlatformStore['baselinesForWork'];
  bindingForSession: PlatformStore['bindingForSession'];
  bindingInsert: PlatformStore['bindingInsert'];
  deliveryEligibilityAppend: PlatformStore['deliveryEligibilityAppend'];
  deliveryFinalReceiptGet: PlatformStore['deliveryFinalReceiptGet'];
  deliveryFinalReceiptGetByIdempotencyKey: PlatformStore['deliveryFinalReceiptGetByIdempotencyKey'];
  deliveryFinalReceiptIssue: PlatformStore['deliveryFinalReceiptIssue'];
  deliveryFinalReceiptLatestByArtifact: PlatformStore['deliveryFinalReceiptLatestByArtifact'];
  deliveryFinalReceiptTransition: PlatformStore['deliveryFinalReceiptTransition'];
  deliveryOutboxAppend: PlatformStore['deliveryOutboxAppend'];
  deliveryRevisionAllocateMax: PlatformStore['deliveryRevisionAllocateMax'];
  bindingUpdate: PlatformStore['bindingUpdate'];
  bindingsForWork: PlatformStore['bindingsForWork'];
  clinicalJudgmentsGet: PlatformStore['clinicalJudgmentsGet'];
  clinicalJudgmentsReplace: PlatformStore['clinicalJudgmentsReplace'];
  close: PlatformStore['close'];
  db: PlatformStore['db'];
  decisionAuditAppend: PlatformStore['decisionAuditAppend'];
  decisionAuditLatestForRun: PlatformStore['decisionAuditLatestForRun'];
  decisionPackageCompareAndSave: PlatformStore['decisionPackageCompareAndSave'];
  decisionPackageDue: PlatformStore['decisionPackageDue'];
  decisionPackageDueOpen: PlatformStore['decisionPackageDueOpen'];
  decisionPackageGet: PlatformStore['decisionPackageGet'];
  decisionPackageInsert: PlatformStore['decisionPackageInsert'];
  decisionPackageListByRun: PlatformStore['decisionPackageListByRun'];
  decisionPackageListForAssignee: PlatformStore['decisionPackageListForAssignee'];
  decisionPackageQuery: PlatformStore['decisionPackageQuery'];
  decisionPackageSave: PlatformStore['decisionPackageSave'];
  decisionPolicyForScenario: PlatformStore['decisionPolicyForScenario'];
  decisionPolicyGetActive: PlatformStore['decisionPolicyGetActive'];
  decisionPolicyPut: PlatformStore['decisionPolicyPut'];
  defaultReleaseGet: PlatformStore['defaultReleaseGet'];
  defaultReleaseList: PlatformStore['defaultReleaseList'];
  defaultReleaseSet: PlatformStore['defaultReleaseSet'];
  dispatchClaimAcquire: PlatformStore['dispatchClaimAcquire'];
  dispatchClaimRelease: PlatformStore['dispatchClaimRelease'];
  domainGet: PlatformStore['domainGet'];
  domainInsert: PlatformStore['domainInsert'];
  domainList: PlatformStore['domainList'];
  domainUpdate: PlatformStore['domainUpdate'];
  draftGet: PlatformStore['draftGet'];
  draftPut: PlatformStore['draftPut'];
  evaluationRunGet: PlatformStore['evaluationRunGet'];
  evaluationRunInsert: PlatformStore['evaluationRunInsert'];
  evaluationRunsBySet: PlatformStore['evaluationRunsBySet'];
  evaluationSetGet: PlatformStore['evaluationSetGet'];
  evaluationSetInsert: PlatformStore['evaluationSetInsert'];
  evaluationSetUpdate: PlatformStore['evaluationSetUpdate'];
  evaluationSetsByApp: PlatformStore['evaluationSetsByApp'];
  expiredAttempts: PlatformStore['expiredAttempts'];
  findings: PlatformStore['findings'];
  findingsReplace: PlatformStore['findingsReplace'];
  formationAttemptByRun: PlatformStore['formationAttemptByRun'];
  formationAttemptInsert: PlatformStore['formationAttemptInsert'];
  formationAttemptSettle: PlatformStore['formationAttemptSettle'];
  formationGet: PlatformStore['formationGet'];
  formationHandoffAppend: PlatformStore['formationHandoffAppend'];
  formationInsert: PlatformStore['formationInsert'];
  formationLatestByWork: PlatformStore['formationLatestByWork'];
  formationListActive: PlatformStore['formationListActive'];
  formationStepUpdate: PlatformStore['formationStepUpdate'];
  globalStopGet: PlatformStore['globalStopGet'];
  globalStopSet: PlatformStore['globalStopSet'];
  governedSubjectGet: PlatformStore['governedSubjectGet'];
  governedSubjectInsert: PlatformStore['governedSubjectInsert'];
  governedSubjectList: PlatformStore['governedSubjectList'];
  governedSubjectUpdate: PlatformStore['governedSubjectUpdate'];
  inputInsert: PlatformStore['inputInsert'];
  inputMark: PlatformStore['inputMark'];
  inputNextSequence: PlatformStore['inputNextSequence'];
  inputs: PlatformStore['inputs'];
  insertReadReceipt: PlatformStore['insertReadReceipt'];
  interactionGet: PlatformStore['interactionGet'];
  interactionInsert: PlatformStore['interactionInsert'];
  interactionResolve: PlatformStore['interactionResolve'];
  interactionsForRun: PlatformStore['interactionsForRun'];
  knowledgeOutboxClaim: PlatformStore['knowledgeOutboxClaim'];
  knowledgeOutboxComplete: PlatformStore['knowledgeOutboxComplete'];
  knowledgeOutboxCounts: PlatformStore['knowledgeOutboxCounts'];
  knowledgeOutboxDeadLetter: PlatformStore['knowledgeOutboxDeadLetter'];
  knowledgeOutboxEnqueue: PlatformStore['knowledgeOutboxEnqueue'];
  knowledgeOutboxReplayDead: PlatformStore['knowledgeOutboxReplayDead'];
  knowledgeOutboxRetry: PlatformStore['knowledgeOutboxRetry'];
  knowledgeUsageClaim: PlatformStore['knowledgeUsageClaim'];
  knowledgeUsageComplete: PlatformStore['knowledgeUsageComplete'];
  knowledgeUsageDeadLetter: PlatformStore['knowledgeUsageDeadLetter'];
  knowledgeUsageEnqueue: PlatformStore['knowledgeUsageEnqueue'];
  knowledgeUsageRetry: PlatformStore['knowledgeUsageRetry'];
  learningEpisodeAdvance: PlatformStore['learningEpisodeAdvance'];
  learningEpisodeClaim: PlatformStore['learningEpisodeClaim'];
  learningEpisodeGet: PlatformStore['learningEpisodeGet'];
  learningEpisodeOpenIdempotent: PlatformStore['learningEpisodeOpenIdempotent'];
  learningEpisodeReclaimExpired: PlatformStore['learningEpisodeReclaimExpired'];
  location: PlatformStore['location'];
  modelApprovalGet: PlatformStore['modelApprovalGet'];
  modelApprovalList: PlatformStore['modelApprovalList'];
  modelApprovalPut: PlatformStore['modelApprovalPut'];
  modelCatalogGet: PlatformStore['modelCatalogGet'];
  modelCatalogPut: PlatformStore['modelCatalogPut'];
  modelHealthGet: PlatformStore['modelHealthGet'];
  modelHealthList: PlatformStore['modelHealthList'];
  modelHealthPut: PlatformStore['modelHealthPut'];
  modelPreferenceGet: PlatformStore['modelPreferenceGet'];
  modelPreferenceSet: PlatformStore['modelPreferenceSet'];
  openAttempts: PlatformStore['openAttempts'];
  openReviewForRun: PlatformStore['openReviewForRun'];
  openReviews: PlatformStore['openReviews'];
  orchestrationPlanActive: PlatformStore['orchestrationPlanActive'];
  orchestrationPlanGet: PlatformStore['orchestrationPlanGet'];
  orchestrationPlanInsert: PlatformStore['orchestrationPlanInsert'];
  orchestrationPlanList: PlatformStore['orchestrationPlanList'];
  orchestrationPlanStatusSet: PlatformStore['orchestrationPlanStatusSet'];
  outboxCancelRun: PlatformStore['outboxCancelRun'];
  outboxClaim: PlatformStore['outboxClaim'];
  outboxComplete: PlatformStore['outboxComplete'];
  outboxCounts: PlatformStore['outboxCounts'];
  outboxDeadLetter: PlatformStore['outboxDeadLetter'];
  outboxDispatchExists: PlatformStore['outboxDispatchExists'];
  outboxEnqueue: PlatformStore['outboxEnqueue'];
  outboxForRun: PlatformStore['outboxForRun'];
  outboxGet: PlatformStore['outboxGet'];
  outboxPark: PlatformStore['outboxPark'];
  outboxRearmByLastError: PlatformStore['outboxRearmByLastError'];
  outboxRelease: PlatformStore['outboxRelease'];
  outboxRetry: PlatformStore['outboxRetry'];
  outboxSettleFenced: PlatformStore['outboxSettleFenced'];
  packageGet: PlatformStore['packageGet'];
  packageInsert: PlatformStore['packageInsert'];
  packageUpdate: PlatformStore['packageUpdate'];
  packagesByState: PlatformStore['packagesByState'];
  packagesByStates: PlatformStore['packagesByStates'];
  packagesForRuns: PlatformStore['packagesForRuns'];
  packagesForWork: PlatformStore['packagesForWork'];
  pendingInteractions: PlatformStore['pendingInteractions'];
  primaryBindingForWork: PlatformStore['primaryBindingForWork'];
  projectGet: PlatformStore['projectGet'];
  projectInsert: PlatformStore['projectInsert'];
  projectLedgerAdvance: PlatformStore['projectLedgerAdvance'];
  projectLedgerGet: PlatformStore['projectLedgerGet'];
  projectLedgerOpenIdempotent: PlatformStore['projectLedgerOpenIdempotent'];
  projectLedgersByProject: PlatformStore['projectLedgersByProject'];
  projectList: PlatformStore['projectList'];
  queuedRuns: PlatformStore['queuedRuns'];
  readReceipts: PlatformStore['readReceipts'];
  recallRequestAck: PlatformStore['recallRequestAck'];
  recallRequestClaim: PlatformStore['recallRequestClaim'];
  recallRequestDue: PlatformStore['recallRequestDue'];
  recallRequestDueTenants: PlatformStore['recallRequestDueTenants'];
  recallRequestInsert: PlatformStore['recallRequestInsert'];
  recallRequestRetry: PlatformStore['recallRequestRetry'];
  recoveryFenceRead: PlatformStore['recoveryFenceRead'];
  releaseWithdrawalGet: PlatformStore['releaseWithdrawalGet'];
  releaseWithdrawalGetForUpdate: PlatformStore['releaseWithdrawalGetForUpdate'];
  releaseWithdrawalListByOrg: PlatformStore['releaseWithdrawalListByOrg'];
  releaseWithdrawalUpsert: PlatformStore['releaseWithdrawalUpsert'];
  reviewGet: PlatformStore['reviewGet'];
  reviewInsert: PlatformStore['reviewInsert'];
  reviewUpdate: PlatformStore['reviewUpdate'];
  reviewsForRun: PlatformStore['reviewsForRun'];
  runApplyKnowledgeBinding: PlatformStore['runApplyKnowledgeBinding'];
  runAttachIdempotencyKey: PlatformStore['runAttachIdempotencyKey'];
  runByIdempotencyKey: PlatformStore['runByIdempotencyKey'];
  runCommandAck: PlatformStore['runCommandAck'];
  runCommandClaim: PlatformStore['runCommandClaim'];
  runCommandDead: PlatformStore['runCommandDead'];
  runCommandDue: PlatformStore['runCommandDue'];
  runCommandEnqueue: PlatformStore['runCommandEnqueue'];
  runCommandList: PlatformStore['runCommandList'];
  runCommandReclaimExpired: PlatformStore['runCommandReclaimExpired'];
  runCommandRetry: PlatformStore['runCommandRetry'];
  runCountForProjectDay: PlatformStore['runCountForProjectDay'];
  runCounts: PlatformStore['runCounts'];
  runEvents: PlatformStore['runEvents'];
  runEventsAfter: PlatformStore['runEventsAfter'];
  runGet: PlatformStore['runGet'];
  runInsert: PlatformStore['runInsert'];
  runList: PlatformStore['runList'];
  runMarkReconciled: PlatformStore['runMarkReconciled'];
  runQuery: PlatformStore['runQuery'];
  runSetDispatchedThrough: PlatformStore['runSetDispatchedThrough'];
  runSetResult: PlatformStore['runSetResult'];
  runUpdate: PlatformStore['runUpdate'];
  runsBoundToRelease: PlatformStore['runsBoundToRelease'];
  runsForWork: PlatformStore['runsForWork'];
  spawnPermit: PlatformStore['spawnPermit'];
  spawnPermitAbort: PlatformStore['spawnPermitAbort'];
  spawnPermitConsume: PlatformStore['spawnPermitConsume'];
  spawnPermitExpire: PlatformStore['spawnPermitExpire'];
  spawnPermitForRun: PlatformStore['spawnPermitForRun'];
  spawnPermitGrant: PlatformStore['spawnPermitGrant'];
  spawnPermitRevoke: PlatformStore['spawnPermitRevoke'];
  submissionByRequest: PlatformStore['submissionByRequest'];
  submissionGet: PlatformStore['submissionGet'];
  submissionInsert: PlatformStore['submissionInsert'];
  submissionUpdate: PlatformStore['submissionUpdate'];
  submissionsForSubject: PlatformStore['submissionsForSubject'];
  submissionsForWork: PlatformStore['submissionsForWork'];
  transaction: PlatformStore['transaction'];
  usageReportInsert: PlatformStore['usageReportInsert'];
  usageReportsForProject: PlatformStore['usageReportsForProject'];
  usageReportsForWork: PlatformStore['usageReportsForWork'];
  workCommentInsert: PlatformStore['workCommentInsert'];
  workCommentsForWork: PlatformStore['workCommentsForWork'];
  workFacets: PlatformStore['workFacets'];
  workGet: PlatformStore['workGet'];
  workInsert: PlatformStore['workInsert'];
  workList: PlatformStore['workList'];
  workQuery: PlatformStore['workQuery'];
  workUpdate: PlatformStore['workUpdate'];
  workspaceGet: PlatformStore['workspaceGet'];
  workspaceInsert: PlatformStore['workspaceInsert'];
  workspaceList: PlatformStore['workspaceList'];
}
