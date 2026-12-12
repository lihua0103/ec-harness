/** Persistent control-plane state: approved application releases, runs, inputs, events and audit.
 *  SQLite is the local single-owner store; a deployment may replace it with its central service. */
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { ExecutionPlan } from '@ec-clinical/platform-runtime';
import type { RunEvent, RunSnapshot } from '@ec-clinical/platform-runtime';
import { parseDecisionPolicy, type DecisionPolicy } from '@ec-clinical/platform-runtime';
import type { ModelCatalogRecord, ModelConfigSnapshot } from './models.js';
import type { RunFinding } from './service.js';
import { currentCorrelation } from './observability.js';
import { PlatformError } from './registry.js';
import { applySchemaLadder, readSchemaVersion, type SchemaStep } from './schema-ladder.js';
import { applyBaseSchema, applyLazyCreatedTables, applyReleaseWithdrawalSchema } from './schema-tables.js';
import { addFormationStepColumns } from './schema-legacy-columns.js';
import { acquireWriterLease, releaseWriterLease, type WriterLeaseHandle, type WriterLeaseOptions } from './writer-lease.js';
import { applyWriterLeaseSchema } from './writer-lease-schema.js';
import { applyDecisionSchema } from './decision-schema.js';
import {
  decisionAuditAppend, decisionAuditLatestForRun, decisionPolicyGetActive, decisionPolicyPut,
  type DecisionAuditRecord, type DecisionPolicyRecord, type DecisionPolicyScope,
} from './decision-store.js';
import { applyFormationSchema } from './formation-schema.js';
import { applyFormationInitiatorSchema } from './formation-initiator-schema.js';
import { applyLevel5Schema } from './orchestration-schema.js';
import { applyLevel6Schema } from './run-admission-schema.js';
import { applyLevel7Schema } from './recovery/recovery-fence-schema.js';
import { applyUsageReportSchema } from './integration/usage-report-schema.js';
import { applyExternalHandoffSchema } from './delivery/handoff-schema.js';
import { applyIssueLedgerSchema } from './review/issue-ledger-schema.js';
import { applyRoleEvaluationSchema } from './training/role-evaluation-schema.js';
import { applyWorkCommentSchema } from './collaboration/work-comment-schema.js';
import { applyIssueAnswerSchema } from './api-data/issue-answer-schema.js';
import { applyDeliveryFactsSchema } from './delivery/delivery-facts-schema.js';
import { applySpotCheckSchema } from './autonomy/spot-check-schema.js';
import { applyCandidateProvenanceSchema } from './delivery/candidate-provenance-schema.js';
import { applyReadinessSchema } from './delivery/readiness-schema.js';
import { applyFaultCatalogSchema } from './fault/fault-catalog-schema.js';
import { applyContextBudgetSchema } from './orchestration/context-budget-schema.js';
import { applyPeerReviewSchema } from './review/peer-review-schema.js';
import { applyProjectProfileSchema } from './project/profile-schema.js';
import { applyTenantChannelSchema } from './identity/tenant-channel-schema.js';
import { applyIsolationSchema } from './isolation/isolation-schema.js';
import { applyRoleModelRoutingSchema } from './model/role-model-routing-schema.js';
import { applyDefaultPointerSchema } from './release/default-pointer-schema.js';
import { applyScenarioCatalogSchema } from './scenario-catalog-schema.js';
import { applyDecisionPolicySchema } from './autonomy/decision-policy-schema.js';
import { applyTaskStateSchema } from './task-state/task-state-schema.js';
import { applyWorkBudgetExtensionSchema } from './autonomy/budget-extension.js';
import { applyAutonomyRelaxSchema } from './autonomy/relax-confirmation.js';
import { applyConsultConclusionSchema } from './scenarios/consult-conclusion.js';
import { applyWorkCancellationSchema } from './autonomy/work-cancel.js';
import { applyRelayHandoffSchema } from './scenarios/relay-wiring.js';
import { applyDefectPatternSchema } from './review/defect-pattern-store.js';
import { applyReviewRecordsSchema } from './review/review-records.js';
import type { PgConnection } from './pg/pg-connection.js';
import { applyTenantDirectorySchema } from './enterprise/tenant-directory.js';
import { applyAssetCatalogSchema } from './enterprise/asset-catalog.js';
import { applySloTargetsSchema } from './enterprise/slo-targets.js';
import { applyReleaseCompatSchema } from './enterprise/release-compat-window.js';
import { applyRollbackWindowSchema } from './cutover/rollback-window.js';
import { applyRestoreDrillSchema } from './cutover/restore-drill.js';
import { applyRetentionPolicySchema } from './ops/retention-policy.js';
import { applyAssetImpactSchema } from './enterprise/asset-impact.js';
import { applyIntegrationConnectorSchema } from './integration/connector-store.js';
import { applyIntegrationWriteLedgerSchema } from './integration/pg-write-ledger.js';
import { applyRegionTopologySchema } from './enterprise/region-topology.js';
import { applyQuotaGovernorSchema } from './enterprise/quota-governor.js';
import {
  workCommentInsert, workCommentListForWork,
  type WorkCommentInsertInput, type WorkCommentPage, type WorkCommentRecord,
} from './collaboration/work-comment-store.js';
import {
  roleEvaluationRunInsert, roleEvaluationRunListFor, roleEvaluationSetGetById,
  roleEvaluationSetGetByRoleScenario, roleEvaluationSetInsert, roleEvaluationSetList,
  roleEvaluationSetMarkLocked, roleEvaluationSetUpdate,
  type RoleEvaluationRunRecord, type RoleEvaluationSetRecord,
} from './training/role-evaluation-store.js';
import {
  installRecoveryFence, readRecoveryFence, recoveryEpochOf,
  type FenceInstallInput, type FenceInstallReport, type RecoveryFenceState,
} from './recovery/epoch-fence.js';
import {
  usageReportInsert, usageReportsForProject, usageReportsForWork, type UsageReportRecord,
} from './integration/usage-report-store.js';
import { handoffGet, handoffUpsert, handoffsForWork, type HandoffRow } from './delivery/handoff-store.js';
import { issueLedgerGet, issueLedgerSave, type IssueLedgerRow } from './review/issue-ledger-store.js';
import {
  formationGet, formationHandoffAppend, formationInsert, formationLatestByWork, formationListActive,
  formationStepClaim, formationStepRelease, formationStepUpdate, formationStepsList,
  type FormationHandoffRecord, type FormationRecord, type FormationSnapshot, type FormationStepPatch,
  type FormationStepRecord,
} from './formation-store.js';
import {
  orchestrationPlanActive, orchestrationPlanGet, orchestrationPlanInsert, orchestrationPlanList,
  orchestrationPlanStatusSet,
  type OrchestrationPlanRecord, type OrchestrationPlanStatus,
} from './orchestration-plan-store.js';
import {
  formationAttemptByRun, formationAttemptInsert, formationAttemptList, formationAttemptSettle,
  type FormationAttemptOutcome, type FormationStepAttemptRecord,
} from './formation-attempt-store.js';
import {
  runCommandAck, runCommandClaim, runCommandDead, runCommandDue, runCommandEnqueue, runCommandList,
  runCommandReclaimExpired, runCommandRetry,
  type RunCommandMessage, type RunCommandRecord,
} from './command-outbox-store.js';
import {
  outboxDispatchExists, runApplyKnowledge,
  type RunKnowledgeApplyResult,
} from './run-knowledge-apply-store.js';
import type { RunKnowledgeBindingResult } from './service.js';
import {
  decisionPackageCompareAndSave, decisionPackageDue, decisionPackageDueOpen, decisionPackageGet,
  decisionPackageInsert, decisionPackageListByRun,
  decisionPackageListForAssignee, decisionPackageListOpen, decisionPackageQuery, decisionPackageSave,
  type DecisionPackagePage, type DecisionPackageQuery, type DecisionPackageRecord, type DecisionPackageStatus,
} from './decision-package-store.js';
import { globalStopGet, globalStopSet, type GlobalStopRecord } from './global-stop-store.js';
import {
  autonomyAuditAppend, autonomyAuditGet, autonomyAuditList,
  type AutonomyAuditQuery, type AutonomyAuditRecord, type AutonomyAuditRow,
} from './autonomy-audit-store.js';
import {
  launchExitEvidenceGet, launchExitEvidenceListByRun, launchExitEvidencePut,
  type LaunchExitEvidenceRecord,
} from './exit-evidence-store.js';
import {
  releaseReceiptGet, releaseReceiptInsert, releaseReceiptLatest,
  type ReleaseTierReceiptRecord,
} from './release-receipt-store.js';
import { parseKnowledgeCaseEvent } from './knowledge-case-payload.js';
import type { ReadReceipt } from './controlled-files.js';
import type { RunInputManifest } from '@ec-clinical/platform-knowledge/retrieval';

export const CONTROL_APPLICATION_ID = 1162038092;

/** E4-3 keyset cursor: opaque to clients, base64url of the sort key that produced the page.
 *  Exported so the service's catalog pagination encodes cursors the same way. */
export const encodeCursor = (t: string, id: string): string =>
  Buffer.from(JSON.stringify({ t, id }), 'utf8').toString('base64url');
export const decodeCursor = (cursor: string): { t: string; id: string } | null => {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { t?: unknown; id?: unknown };
    return typeof value.t === 'string' && typeof value.id === 'string' ? { t: value.t, id: value.id } : null;
  } catch {
    return null;
  }
};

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
export const workRevisionOf = (work: WorkRecord): number => work.revision ?? 1;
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
export interface RunRecord {
  /** Trusted server-derived context, never accepted from run input. */
  workspace?: WorkspaceRecord;
  context?: { goal: string; previousRuns: Array<{ runId: string; input: unknown; result: RunRecord['result'] }>; truncated: boolean };
  /** Run 创建时绑定的知识快照（KA11）：只读摘要，在途运行不随知识更新漂移；未配置知识源时缺省。
   *  records 是实际修订集合（M1-02）：Run 可据此重放固定知识，而不只是校验一个摘要。
   *  orgId/region 是绑定时的可信租户范围（WP2）：快照按它过滤，重放按同一规则校验。
   *  LearningBinding（开发设计 §4）：release 是发布清单指针引用；preferences 是本人 ACTIVE 偏好的
   *  受限引用（只有键与修订）——共享运行记录不暴露私有偏好正文，撤权/删除后也不得重取正文。 */
  knowledge?: {
    snapshotDigest: string;
    total: number;
    pluginId: string;
    projectId?: string;
    orgId?: string;
    region?: string;
    boundAt: string;
    records?: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
    release?: { releaseId: string; version: number; manifestDigest: string };
    preferences?: Array<{ key: string; pluginKey: string; revision: number }>;
  };
  runId: string;
  workId: string | null;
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
export const approvalRevisionOf = (record: ReleaseApprovalRecord): number => record.revision ?? 1;

/** 解码审批 body；旧库写下的 body 没有 revision 时补缺省值 1，不抛错。 */
const decodeApprovalBody = (body: string): ReleaseApprovalRecord => {
  const record = JSON.parse(body) as ReleaseApprovalRecord;
  return { ...record, revision: approvalRevisionOf(record) };
};

/** 存量库补 revision 列；列已有则不动，重复执行无副作用。新库的建表 DDL 不带该列，
 *  首次写入时按需补上，阶梯版本号不变。 */
const ensureApprovalRevisionColumn = (db: DatabaseSync): void => {
  const columns = db.prepare('PRAGMA table_info(release_approvals)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'revision')) {
    db.exec('ALTER TABLE release_approvals ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
  }
};

/** E2-4 model governance: an approval for one catalog selection, reusing the release-approval
 *  lifecycle. An approval binds to the selection id — the catalog entry itself is immutable data. */
export interface ModelApprovalRecord {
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

/** Deterministic JSON (sorted keys) shared by digest computations over stored facts. */
export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, item[key]]),
      );
    }
    return item;
  });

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
  /** Opt-in single-writer lease. Off by default: writes stay guarded only by SQLite's file lock. */
  writerLease?: boolean | WriterLeaseOptions;
}
export const CONTROL_SCHEMA_VERSION = 11;

/** 第 7 级整体入口：先装恢复代次栅栏，再建用量报告、外部交接、问题台账、角色评测集、工作评论、
 *  发现项回答、交付四轴事实、抽检样本各表。各 apply 自身幂等，重复执行无副作用。 */
function applyLevel7(db: DatabaseSync): void {
  applyLevel7Schema(db);
  applyUsageReportSchema(db);
  applyExternalHandoffSchema(db);
  applyIssueLedgerSchema(db);
  applyRoleEvaluationSchema(db);
  applyWorkCommentSchema(db);
  applyIssueAnswerSchema(db);
  applyDeliveryFactsSchema(db);
  applySpotCheckSchema(db);
}

/** 第 8 级整体入口：把原先靠懒建表/生成器补跑的 12 个 schema 正式挂进阶梯——候选工件来源、就绪
 *  条件与观察、异常目录、上下文预算、平级复核、项目档案、身份接入、隔离取证、角色模型路由、
 *  发布默认指针、场景目录与队形声明、决策策略，以及插件本地状态迁入的 task_state 两表；另挂企业域
 *  4 个 applier（租户目录、资产目录、SLO 目标、发布兼容窗/灰度计划）。各 apply 均为
 *  CREATE TABLE IF NOT EXISTS，重复执行无副作用。 */
function applyLevel8(db: DatabaseSync): void {
  applyCandidateProvenanceSchema(db);
  applyReadinessSchema(db);
  applyFaultCatalogSchema(db);
  applyContextBudgetSchema(db);
  applyPeerReviewSchema(db);
  applyProjectProfileSchema(db);
  applyTenantChannelSchema(db);
  applyIsolationSchema(db);
  applyRoleModelRoutingSchema(db);
  applyDefaultPointerSchema(db);
  applyScenarioCatalogSchema(db);
  applyDecisionPolicySchema(db);
  applyTaskStateSchema(db);
  // 企业域 4 个 applier 按 PgConnection 声明，实际只调 exec(DDL)；同一份 DDL 在 SQLite 侧可重放。
  const pg = db as unknown as PgConnection;
  applyTenantDirectorySchema(pg);
  applyAssetCatalogSchema(pg);
  applySloTargetsSchema(pg);
  applyReleaseCompatSchema(pg);
}

/** 第 9 级整体入口：企业域 ENT-02 区域拓扑（区域边界、唯一权威写者、跨区副本授予）与
 *  ENT-03 多维配额（策略与用量）。各 apply 均为 CREATE TABLE IF NOT EXISTS，重复执行无副作用。 */
function applyLevel9(db: DatabaseSync): void {
  // 两个 applier 按 PgConnection 声明，实际只调 exec(DDL)；同一份 DDL 在 SQLite 侧可重放。
  const pg = db as unknown as PgConnection;
  applyRegionTopologySchema(pg);
  applyQuotaGovernorSchema(pg);
  // ORC-08 人工纠正记录：每条纠正一行（correction_id 主键），可重放：CREATE TABLE IF NOT EXISTS。
  db.exec(`CREATE TABLE IF NOT EXISTS run_corrections(
    correction_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    note TEXT NOT NULL,
    actor TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
}

/** 第 10 级整体入口：schema 收口（FAL-10 发布撤回水位 + 回退窗口、演练登记、保留策略、
 *  集成连接器与外部写入台账、资产影响处置动作）。
 *  各 apply 均为 CREATE TABLE IF NOT EXISTS，重复执行无副作用。 */
function applyLevel10(db: DatabaseSync): void {
  applyReleaseWithdrawalSchema(db);
  applyRollbackWindowSchema(db);
  // OPS-03：写切换放行闸的演练登记（新环境须有「演练通过」记录才允许切写）。
  applyRestoreDrillSchema(db);
  applyRetentionPolicySchema(db);
  applyIntegrationConnectorSchema(db);
  applyIntegrationWriteLedgerSchema(db);
  // ENT-04：资产退役/换版的影响清单逐项处置动作（挂起/清缓存/待重做各留一行）。
  applyAssetImpactSchema(db);
  // PLT-13 / PRJ-07：原先懒建的两张表（幂等 UNKNOWN 审计行、用户当前项目偏好）收进第 10 级建表源。
  applyLazyCreatedTables(db);
}

/** 第 11 级整体入口：原生会话治理（ADR-0014 §5）的平台侧主体撤权登记，以及 ORC-06 的计划预算
 *  扩限登记表。各表 CREATE TABLE IF NOT EXISTS，重复执行无副作用。 */
function applyLevel11(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS governed_session_subjects(
    subject_id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    reason TEXT NOT NULL,
    revision INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK(state IN ('ACTIVE','REVOKED'))
  )`);
  applyWorkBudgetExtensionSchema(db);
  // AUT-05：首次放宽的待确认决定包登记（包号 ↔ 岗位×场景×动作）。
  applyAutonomyRelaxSchema(db);
  // SCN-09：会诊结论（结构化结论 + 证据引用）按 Run 一行。
  applyConsultConclusionSchema(db);
  // ORC-02：Work 级持久取消登记（叫停后不再派发新活，重启保持）。
  applyWorkCancellationSchema(db);
  // SCN-05：跨应用接力交接留痕（注册键由登记三元组冻结）。
  applyRelayHandoffSchema(db);
  // ORC-07：缺陷模式候选/验证/预检（同类反复出现方得验证）。
  applyDefectPatternSchema(db);
  // ORC-05：死锁仲裁（范围限一条发现）与候选修订差异校验留痕。
  applyReviewRecordsSchema(db);
  // ORC-11：压缩后的上下文摘要按 Run 落一行（五项强制内容校验通过的才写入）。
  db.exec(`CREATE TABLE IF NOT EXISTS run_context_summaries(
    run_id TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    recorded_by TEXT NOT NULL,
    recorded_at TEXT NOT NULL
  )`);
}

export const CONTROL_SCHEMA_STEPS: SchemaStep[] = [
  { version: 1, name: 'base', convergent: true, apply: applyBaseSchema },
  { version: 2, name: 'writer-lease', convergent: false, apply: applyWriterLeaseSchema },
  { version: 3, name: 'decision-policies', convergent: false, apply: applyDecisionSchema },
  { version: 4, name: 'formations', convergent: false, apply: applyFormationSchema },
  { version: 5, name: 'orchestration', convergent: false, apply: applyLevel5Schema },
  {
    version: 6,
    name: 'run-admission',
    convergent: false,
    apply: (db) => {
      applyLevel6Schema(db);
      applyFormationInitiatorSchema(db);
    },
  },
  { version: 7, name: 'recovery-fence', convergent: false, apply: applyLevel7 },
  { version: 8, name: 'delivery-and-catalog', convergent: false, apply: applyLevel8 },
  { version: 9, name: 'region-and-quota', convergent: false, apply: applyLevel9 },
  { version: 10, name: 'level-10-schema-hygiene', convergent: false, apply: applyLevel10 },
  { version: 11, name: 'session-governance', convergent: false, apply: applyLevel11 },
];

/** 身份校验：两条 PRAGMA 必须读在同一个快照里。写入侧把 application_id 与 user_version 放在同一事务
 *  提交（schema-ladder 的 BEGIN IMMEDIATE…COMMIT），而两条独立语句各取一次读快照；多进程并发首开同一
 *  新库时中间被别的进程 COMMIT 穿过，就会读到 user_version=0 + application_id=<id> 的撕裂态。 */
export function assertStoreIdentity(db: DatabaseSync): void {
  const readIdentity = (): void => {
    const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
    const id = Number(db.prepare('PRAGMA application_id').get()!.application_id);
    if (version === 0 && id === 0) return;
    if (version < 1 || version > CONTROL_SCHEMA_VERSION || id !== CONTROL_APPLICATION_ID) throw new Error('PLATFORM_STORE_IDENTITY_MISMATCH');
  };
  // 已在事务里就不嵌套 BEGIN；BEGIN 本身失败时退化为原来的无事务读，加固不引入新失败。
  if (db.isTransaction) { readIdentity(); return; }
  try {
    db.exec('BEGIN');
  } catch {
    readIdentity();
    return;
  }
  try {
    readIdentity();
  } finally {
    // 只读事务里 COMMIT 与 ROLLBACK 等价；收尾失败也不覆盖上面抛出的身份错误。
    try { db.exec('COMMIT'); } catch { try { db.exec('ROLLBACK'); } catch { /* the read transaction is already unwound: nothing to undo */ } }
  }
}

export class PlatformStore {
  private readonly connection: DatabaseSync;
  private readonly storeLocation: string;
  private closed = false;
  private writerLease?: WriterLeaseHandle;
  private leaseTimer?: NodeJS.Timeout;
  constructor(path: string, options: PlatformStoreOptions = {}) {
    this.storeLocation = resolve(path);
    mkdirSync(dirname(path), { recursive: true });
    let existing = false;
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('PLATFORM_STORE_PATH_INVALID');
      existing = true;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    const identity = (db: DatabaseSync): void => assertStoreIdentity(db);
    if (existing) {
      // 探测连接与主连接一样设 5 秒 busy timeout：多进程并发首开同一新库时，
      // 只读探测否则会立刻报 database is locked。
      const probe = new DatabaseSync(path, { readOnly: true, allowExtension: false, timeout: 5000 });
      try {
        identity(probe);
      } finally {
        probe.close();
      }
    }
    this.connection = new DatabaseSync(path, { allowExtension: false });
    try {
      this.connection.exec('PRAGMA busy_timeout=5000');
      identity(this.connection);
      this.connection.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      identity(this.connection);
      applySchemaLadder(this.connection, CONTROL_SCHEMA_STEPS, { applicationId: CONTROL_APPLICATION_ID, targetVersion: options.schemaTargetVersion });
      // 第 7 级不是收敛步，阶梯只在 user_version < 7 时执行它：已宣称第 7 级却缺该级结构
      // （缺表、缺 recovery_epoch 列）的库在此补跑一次。applyLevel7 幂等，结构齐备时无写入。
      if (readSchemaVersion(this.connection) >= 7) applyLevel7(this.connection);
      // 第 8 级同样不是收敛步：已宣称第 8 级却缺该级表的损坏库在此补跑一次。applyLevel8 全为
      // CREATE TABLE IF NOT EXISTS，结构齐备时无写入。
      if (readSchemaVersion(this.connection) >= 8) applyLevel8(this.connection);
      // 第 9 级同样不是收敛步：已宣称第 9 级却缺该级表的损坏库在此补跑一次。applyLevel9 全为
      // CREATE TABLE IF NOT EXISTS，结构齐备时无写入。
      if (readSchemaVersion(this.connection) >= 9) applyLevel9(this.connection);
      // 第 10 级同样不是收敛步：已宣称第 10 级却缺该级表的损坏库在此补跑一次。applyLevel10 全为
      // CREATE TABLE IF NOT EXISTS，结构齐备时无写入。
      if (readSchemaVersion(this.connection) >= 10) applyLevel10(this.connection);
      // 第 11 级同样不是收敛步：已宣称第 11 级却缺治理登记表的损坏库在此补跑一次。applyLevel11
      // 为 CREATE TABLE IF NOT EXISTS，结构齐备时无写入。
      if (readSchemaVersion(this.connection) >= 11) applyLevel11(this.connection);
      // 第 4 级同样不是收敛步：已建 formation_steps 却缺级别列的老库在此补列（幂等，表不存在时跳过）。
      addFormationStepColumns(this.connection);
      if (options.writerLease) {
        this.writerLease = acquireWriterLease(this.connection, typeof options.writerLease === 'object' ? options.writerLease : {});
        this.leaseTimer = this.writerLease.timer;
      }
    } catch (error) {
      this.connection.close();
      throw error;
    }
  }
  close(): void {
    if (!this.closed) {
      if (this.leaseTimer) clearInterval(this.leaseTimer);
      if (this.writerLease) {
        try { releaseWriterLease(this.connection, this.writerLease); } catch { /* best effort: closing anyway */ }
      }
      this.connection.close();
      this.closed = true;
    }
  }
  /** Current single-writer lease state, or null when the lease was not enabled. */
  writerLeaseStatus(): { owner: string; epoch: number; expiresAt: number } | null {
    if (!this.writerLease) return null;
    const row = this.connection.prepare('SELECT owner, epoch, expires_at FROM writer_lease WHERE lease_id=1').get() as
      | { owner: string | null; epoch: number; expires_at: number }
      | undefined;
    return row ? { owner: String(row.owner), epoch: Number(row.epoch), expiresAt: Number(row.expires_at) } : null;
  }
  /** The absolute on-disk store location, for honest storage-topology labels (E0d). */
  get location(): string {
    return this.storeLocation;
  }
  /** 底层 SQLite 句柄，只读暴露：供模块级函数与挂接方注入使用，读写仍走本类的公开方法；
   *  不在 store 之外自行写库，也不得关闭或替换该连接。 */
  get db(): DatabaseSync {
    return this.connection;
  }
  /** 已打开的库文件绝对路径（构造时按 resolve 归一化），与 location 同值。 */
  get storePath(): string {
    return this.storeLocation;
  }
  /** SQLite's own consistency check plus a schema identity check; used by the doctor and backup. */
  integrityCheck(): { ok: boolean; messages: string[] } {
    const messages: string[] = [];
    let ok = true;
    try {
      const quick = this.connection.prepare('PRAGMA quick_check').all() as Array<{ quick_check?: string }>;
      for (const row of quick) {
        const message = String(row.quick_check ?? '');
        if (message && message.toLowerCase() !== 'ok') { ok = false; messages.push(message) }
      }
      const version = Number((this.connection.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      const application = Number((this.connection.prepare('PRAGMA application_id').get() as { application_id: number }).application_id);
      if (version < 1 || version > CONTROL_SCHEMA_VERSION || application !== CONTROL_APPLICATION_ID) {
        ok = false;
        messages.push(`schema identity mismatch (user_version=${version}, application_id=${application})`);
      }
    } catch (error) {
      ok = false;
      messages.push(error instanceof Error ? error.message : 'INTEGRITY_CHECK_FAILED');
    }
    return { ok, messages };
  }
  private transactionDepth = 0;
  transaction<T>(action: () => T): T {
    // Nested calls use a savepoint so an inner failure rolls back only the inner unit.
    if (this.transactionDepth > 0) {
      const savepoint = `sp_${this.transactionDepth}`;
      this.connection.exec(`SAVEPOINT ${savepoint}`);
      this.transactionDepth++;
      try {
        const result = action();
        this.connection.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (error) {
        this.connection.exec(`ROLLBACK TO ${savepoint}`);
        this.connection.exec(`RELEASE ${savepoint}`);
        throw error;
      } finally {
        this.transactionDepth--;
      }
    }
    this.connection.exec('BEGIN IMMEDIATE');
    if (this.writerLease && !this.writerLease.held(this.connection)) {
      this.connection.exec('ROLLBACK');
      throw new PlatformError('WRITER_LEASE_LOST', 'writer lease is no longer held by this process');
    }
    this.transactionDepth = 1;
    try {
      const result = action();
      this.connection.exec('COMMIT');
      return result;
    } catch (error) {
      this.connection.exec('ROLLBACK');
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
  }
  projectGet(projectId: string): ProjectRecord | undefined {
    const row = this.connection.prepare('SELECT body FROM projects WHERE project_id=?').get(projectId);
    return row ? JSON.parse(String(row.body)) as ProjectRecord : undefined;
  }
  projectList(): ProjectRecord[] {
    return this.connection.prepare('SELECT body FROM projects ORDER BY rowid DESC').all()
      .map((row) => JSON.parse(String(row.body)) as ProjectRecord);
  }
  projectInsert(project: ProjectRecord): void {
    this.connection.prepare('INSERT INTO projects(project_id,body) VALUES(?,?)')
      .run(project.projectId, canonical(project));
  }
  workspaceGet(workspaceId: string): WorkspaceRecord | undefined {
    const row = this.connection.prepare('SELECT body FROM project_workspaces WHERE workspace_id=?').get(workspaceId);
    return row ? JSON.parse(String(row.body)) as WorkspaceRecord : undefined;
  }
  workspaceList(projectId: string): WorkspaceRecord[] {
    return this.connection.prepare('SELECT body FROM project_workspaces WHERE project_id=? ORDER BY rowid').all(projectId)
      .map((row) => JSON.parse(String(row.body)) as WorkspaceRecord);
  }
  workspaceInsert(workspace: WorkspaceRecord): void {
    this.connection.prepare('INSERT INTO project_workspaces(workspace_id,project_id,directory,body) VALUES(?,?,?,?)')
      .run(workspace.workspaceId, workspace.projectId, workspace.directory, canonical(workspace));
  }
  draftGet(workId: string, actorId: string): WorkDraftRecord {
    const row = this.connection.prepare('SELECT text,revision,updated_at FROM work_drafts WHERE work_id=? AND actor_id=?')
      .get(workId, actorId);
    return row
      ? { text: String(row.text), revision: Number(row.revision), updatedAt: String(row.updated_at) }
      : { text: '', revision: 0, updatedAt: '' };
  }
  draftPut(workId: string, actorId: string, text: string, expectedRevision: number): WorkDraftRecord | null {
    return this.transaction(() => {
      const current = this.draftGet(workId, actorId);
      if (current.revision !== expectedRevision) return null;
      const next = { text, revision: current.revision + 1, updatedAt: new Date().toISOString() };
      this.connection.prepare(`INSERT INTO work_drafts(work_id,actor_id,text,revision,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(work_id,actor_id) DO UPDATE SET text=excluded.text,revision=excluded.revision,updated_at=excluded.updated_at`)
        .run(workId, actorId, next.text, next.revision, next.updatedAt);
      return next;
    });
  }
  audit(actor: string, action: string, target: string, details: unknown): void {
    const correlation = currentCorrelation();
    this.connection
      .prepare('INSERT INTO audit_events(actor,action,target,details,created_at,correlation_id) VALUES(?,?,?,?,?,?)')
      .run(
        actor,
        action,
        target,
        canonical(details),
        new Date().toISOString(),
        correlation?.correlationId ?? null,
      );
  }
  auditList(offset: number, limit: number): { items: AuditEntry[]; total: number } {
    const rows = this.connection
      .prepare('SELECT * FROM audit_events ORDER BY sequence DESC LIMIT ? OFFSET ?')
      .all(limit, offset) as Array<Record<string, unknown>>;
    const total = Number(
      (this.connection.prepare('SELECT COUNT(*) AS count FROM audit_events').get() as { count: number }).count,
    );
    return { total, items: rows.map(decodeAuditRow) };
  }
  /** Ascending audit pages for a verifiable export; never reorders or rewrites facts. */
  auditRowsAfter(after: number, limit: number): AuditEntry[] {
    const rows = this.connection
      .prepare('SELECT * FROM audit_events WHERE sequence>? ORDER BY sequence ASC LIMIT ?')
      .all(after, limit) as Array<Record<string, unknown>>;
    return rows.map(decodeAuditRow);
  }
  auditRowsForTarget(target: string, limit = 1000): AuditEntry[] {
    const rows = this.connection
      .prepare('SELECT * FROM audit_events WHERE target=? ORDER BY sequence ASC LIMIT ?')
      .all(target, limit) as Array<Record<string, unknown>>;
    return rows.map(decodeAuditRow);
  }
  /** 读取事实登记：同一事实只留一条；返回是否新落库（重复不报错、不覆盖时刻）。 */
  insertReadReceipt(receipt: ReadReceipt): boolean {
    const result = this.connection
      .prepare(`INSERT OR IGNORE INTO run_read_receipts(run_id,tool,logical_name,content_digest,at,recorded_at)
        VALUES(?,?,?,?,?,?)`)
      .run(
        receipt.runId,
        receipt.tool,
        receipt.logicalName,
        receipt.contentDigest,
        receipt.at,
        new Date().toISOString(),
      );
    return Number(result.changes) > 0;
  }
  /** 某 Run 的读取事实，按登记顺序返回（回执只增不改）。 */
  readReceipts(runId: string): ReadReceipt[] {
    const rows = this.connection
      .prepare('SELECT run_id,tool,logical_name,content_digest,at FROM run_read_receipts WHERE run_id=? ORDER BY recorded_at, tool, logical_name')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      runId: String(row.run_id),
      tool: String(row.tool),
      logicalName: String(row.logical_name),
      contentDigest: String(row.content_digest),
      at: String(row.at),
    }));
  }
  appGet(appId: string, appVersion?: string): AppRecord | undefined {
    const row = appVersion
      ? this.connection.prepare('SELECT * FROM app_releases WHERE app_id=? AND app_version=?').get(appId, appVersion)
      : this.connection
          .prepare('SELECT * FROM app_releases WHERE app_id=? ORDER BY created_at DESC, app_version DESC LIMIT 1')
          .get(appId);
    return row ? this.decodeApp(row as Record<string, unknown>) : undefined;
  }
  appActive(appId: string, appVersion: string): AppRecord | undefined {
    const record = this.appGet(appId, appVersion);
    return record?.state === 'ACTIVE' ? record : undefined;
  }
  appList(state?: AppState): AppRecord[] {
    const rows = state
      ? this.connection.prepare('SELECT * FROM app_releases WHERE state=? ORDER BY app_id, app_version').all(state)
      : this.connection.prepare('SELECT * FROM app_releases ORDER BY app_id, app_version').all();
    return (rows as Array<Record<string, unknown>>).map((row) => this.decodeApp(row));
  }
  appInsert(app: AppRecord): void {
    this.connection
      .prepare('INSERT INTO app_releases(app_id,app_version,release_digest,state,body,created_at) VALUES(?,?,?,?,?,?)')
      .run(app.appId, app.appVersion, app.releaseDigest, app.state, canonical(app), app.createdAt);
  }
  appRevoke(appId: string, appVersion: string, reason: string, revokedAt: string): void {
    this.connection
      .prepare(
        "UPDATE app_releases SET state='REVOKED', revoked_at=?, revoke_reason=? WHERE app_id=? AND app_version=?",
      )
      .run(revokedAt, reason, appId, appVersion);
  }
  /** Contract migration (v1/v2 → v3, registry-verified identical approval content): replace the
   *  stored envelope bytes (draft/plan/releaseDigest) for the SAME appId@version. State and
   *  provenance columns are untouched; the caller must audit the migration. */
  appReplaceEnvelope(app: AppRecord): void {
    this.connection
      .prepare('UPDATE app_releases SET release_digest=?, body=? WHERE app_id=? AND app_version=?')
      .run(app.releaseDigest, canonical(app), app.appId, app.appVersion);
  }
  // ── Default release pointers (W2/R6) ───────────────────────────────────────
  defaultReleaseGet(appId: string): AppDefaultReleaseRecord | undefined {
    const row = this.connection.prepare('SELECT * FROM app_default_releases WHERE app_id=?').get(appId) as
      | Record<string, unknown>
      | undefined;
    return row
      ? {
          appId: String(row.app_id),
          appVersion: String(row.app_version),
          releaseDigest: String(row.release_digest),
          revision: Number(row.revision),
          updatedBy: String(row.updated_by),
          updatedAt: String(row.updated_at),
        }
      : undefined;
  }
  defaultReleaseList(): AppDefaultReleaseRecord[] {
    const rows = this.connection.prepare('SELECT * FROM app_default_releases ORDER BY app_id').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((row) => ({
      appId: String(row.app_id),
      appVersion: String(row.app_version),
      releaseDigest: String(row.release_digest),
      revision: Number(row.revision),
      updatedBy: String(row.updated_by),
      updatedAt: String(row.updated_at),
    }));
  }
  /** CAS write of the default pointer. `expectedRevision: null` means "expect no existing
   *  pointer" (initial selection); a number means "expect the pointer at exactly that
   *  revision". Returns the new record, or null when the expectation does not hold — the
   *  caller surfaces that as a conflict and the caller's transaction (if any) rolls back.
   *  Must run inside a store transaction to be atomic against concurrent switches. */
  defaultReleaseSet(
    appId: string,
    appVersion: string,
    releaseDigest: string,
    updatedBy: string,
    updatedAt: string,
    expectedRevision: number | null,
  ): AppDefaultReleaseRecord | null {
    return this.transaction(() => {
      const current = this.defaultReleaseGet(appId);
      if (current) {
        if (expectedRevision === null || current.revision !== expectedRevision) return null;
        this.connection
          .prepare(
            `UPDATE app_default_releases SET app_version=?, release_digest=?, revision=revision+1,
             updated_by=?, updated_at=? WHERE app_id=? AND revision=?`,
          )
          .run(appVersion, releaseDigest, updatedBy, updatedAt, appId, expectedRevision);
      } else {
        if (expectedRevision !== null) return null;
        this.connection
          .prepare(
            'INSERT INTO app_default_releases(app_id,app_version,release_digest,revision,updated_by,updated_at) VALUES(?,?,?,1,?,?)',
          )
          .run(appId, appVersion, releaseDigest, updatedBy, updatedAt);
      }
      return this.defaultReleaseGet(appId)!;
    });
  }
  modelCatalogGet(): ModelCatalogRecord | undefined {
    const row = this.connection.prepare('SELECT body FROM model_catalog WHERE singleton=1').get() as
      | { body: string }
      | undefined;
    return row ? (JSON.parse(row.body) as ModelCatalogRecord) : undefined;
  }
  modelCatalogPut(record: ModelCatalogRecord): void {
    this.connection
      .prepare(
        `INSERT INTO model_catalog(singleton,catalog_id,catalog_digest,body,created_at,updated_at)
         VALUES(1,?,?,?,?,?)
         ON CONFLICT(singleton) DO UPDATE SET
           catalog_id=excluded.catalog_id,
           catalog_digest=excluded.catalog_digest,
           body=excluded.body,
           updated_at=excluded.updated_at`,
      )
      .run(record.catalogId, record.catalogDigest, JSON.stringify(record), record.createdAt, record.updatedAt);
  }
  modelPreferenceGet(actorId: string): { selectionId: string; updatedAt: string } | undefined {
    const row = this.connection
      .prepare('SELECT selection_id, updated_at FROM model_preferences WHERE actor_id=?')
      .get(actorId) as { selection_id: string; updated_at: string } | undefined;
    return row ? { selectionId: row.selection_id, updatedAt: row.updated_at } : undefined;
  }
  modelPreferenceSet(actorId: string, selectionId: string, updatedAt: string): void {
    this.connection
      .prepare(
        `INSERT INTO model_preferences(actor_id,selection_id,updated_at) VALUES(?,?,?)
         ON CONFLICT(actor_id) DO UPDATE SET selection_id=excluded.selection_id, updated_at=excluded.updated_at`,
      )
      .run(actorId, selectionId, updatedAt);
  }
  runInsert(run: RunRecord): void {
    this.connection
      .prepare(
        `INSERT INTO runs(run_id,work_id,idempotency_key,dispatched_through,result_body,app_id,app_version,release_digest,plan_digest,state,revision,input_digest,input_body,body,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        run.runId,
        run.workId,
        run.idempotencyKey ?? null,
        run.dispatchedThrough,
        run.result === null ? null : JSON.stringify(run.result),
        run.appId,
        run.appVersion,
        run.releaseDigest,
        run.planDigest,
        run.snapshot.state,
        run.snapshot.revision,
        run.inputDigest,
        canonical(run.input),
        canonical(run),
        run.createdAt,
        run.updatedAt,
      );
  }
  runGet(runId: string): RunRecord | undefined {
    const row = this.connection.prepare('SELECT * FROM runs WHERE run_id=?').get(runId);
    return row ? this.decodeRun(row as Record<string, unknown>) : undefined;
  }
  /** D20：同一 app 内按创建方声明的幂等键查找既有 Run。唯一索引保证这里最多命中一行。 */
  runByIdempotencyKey(appId: string, idempotencyKey: string): RunRecord | undefined {
    const row = this.connection
      .prepare('SELECT * FROM runs WHERE app_id=? AND idempotency_key=?')
      .get(appId, idempotencyKey);
    return row ? this.decodeRun(row as Record<string, unknown>) : undefined;
  }
  /** D20：在创建事务内把幂等键写入列与记录体，使唯一约束与读出的 Run 记录一致。 */
  runAttachIdempotencyKey(runId: string, idempotencyKey: string): void {
    const current = this.runGet(runId);
    if (!current) throw new Error('RUN_NOT_FOUND');
    const next: RunRecord = { ...current, idempotencyKey };
    const update = this.connection
      .prepare('UPDATE runs SET idempotency_key=?, body=? WHERE run_id=?')
      .run(idempotencyKey, canonical(next), runId);
    if (Number(update.changes) !== 1) throw new Error('RUN_NOT_FOUND');
  }
  runList(appId: string | undefined, offset: number, limit: number, projectIds?: string[]): { items: RunRecord[]; total: number } {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (appId) { clauses.push('app_id=?'); args.push(appId); }
    // R2 (W2): project visibility is a server-side filter, applied before pagination. Runs
    // without a Work (work_id NULL) match no project and are hidden when a project filter is
    // set — fail-closed, because their ownership cannot be resolved.
    if (projectIds !== undefined) {
      if (projectIds.length === 0) return { total: 0, items: [] };
      clauses.push(`work_id IN (SELECT work_id FROM works WHERE project_id IN (${projectIds.map(() => '?').join(',')}))`);
      args.push(...projectIds);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.connection
      .prepare(`SELECT * FROM runs ${where} ORDER BY updated_at DESC, run_id LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as Array<Record<string, unknown>>;
    const total = Number(
      (this.connection.prepare(`SELECT COUNT(*) AS count FROM runs ${where}`).get(...args) as { count: number }).count,
    );
    return { total, items: rows.map((row) => this.decodeRun(row)) };
  }

  // ── E4-3 server-side filtering + keyset pagination ─────────────────────────
  /** Works matching a filter, newest first, keyed on (updated_at, work_id). The cursor is opaque
   *  to clients; a null nextCursor means the end of the result set. */
  workQuery(
    filter: { projectId?: string; projectIds?: string[]; appId?: string; batch?: string; workspaceId?: string;
      state?: WorkState; q?: string; assignee?: string | null },
    cursor: string | null,
    limit: number,
  ): { items: WorkRecord[]; nextCursor: string | null } {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.projectId !== undefined) { clauses.push('project_id=?'); args.push(filter.projectId); }
    if (filter.projectIds !== undefined) {
      if (filter.projectIds.length === 0) return { items: [], nextCursor: null };
      clauses.push(`project_id IN (${filter.projectIds.map(() => '?').join(',')})`);
      args.push(...filter.projectIds);
    }
    if (filter.appId !== undefined) { clauses.push('app_id=?'); args.push(filter.appId); }
    if (filter.batch !== undefined) {
      // Batch and workspace live in the Work body; matching them is a JSON read, not a column scan.
      clauses.push("json_extract(body, '$.batch') = ?");
      args.push(filter.batch);
    }
    if (filter.workspaceId !== undefined) {
      clauses.push("json_extract(body, '$.workspaceId') = ?");
      args.push(filter.workspaceId);
    }
    if (filter.state !== undefined) { clauses.push('state=?'); args.push(filter.state); }
    if (filter.assignee !== undefined) {
      // 负责人只在 body 里：null 表示「没有负责人」，字段缺省与显式 null 一并命中。
      if (filter.assignee === null) clauses.push("json_extract(body, '$.assignee') IS NULL");
      else { clauses.push("json_extract(body, '$.assignee') = ?"); args.push(filter.assignee); }
    }
    if (filter.q !== undefined) {
      // Title search only (the title lives in the work's JSON body, not a column): the goal body
      // can be 100k chars and is not a search index.
      clauses.push("json_extract(body, '$.title') LIKE ? ESCAPE '\\'");
      args.push(`%${filter.q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`);
    }
    const key = cursor ? decodeCursor(cursor) : null;
    if (cursor && !key) throw new PlatformError('WORK_PAGE_INVALID', 'cursor');
    if (key) {
      clauses.push('(updated_at < ? OR (updated_at = ? AND work_id > ?))');
      args.push(key.t, key.t, key.id);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    // Lookahead by one row so a full page that is also the last page ends the walk with
    // nextCursor=null instead of emitting a trailing empty page.
    const rows = this.connection
      .prepare(`SELECT body FROM works ${where} ORDER BY updated_at DESC, work_id LIMIT ?`)
      .all(...args, limit + 1) as Array<{ body: string }>;
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items = page.map((row) => JSON.parse(row.body) as WorkRecord);
    const last = hasMore ? items.at(-1) : undefined;
    return { items, nextCursor: last ? encodeCursor(last.updatedAt, last.workId) : null };
  }
  /** Runs matching a filter, newest first, keyed on (updated_at, run_id). The optional q matches
   *  the run's input goal via SQLite JSON — a real server-side filter, not a client shortcut. */
  runQuery(
    filter: { appId?: string; workId?: string; projectId?: string; projectIds?: string[]; state?: string; q?: string },
    cursor: string | null,
    limit: number,
  ): { items: RunRecord[]; nextCursor: string | null } {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.appId !== undefined) { clauses.push('app_id=?'); args.push(filter.appId); }
    if (filter.workId !== undefined) { clauses.push('work_id=?'); args.push(filter.workId); }
    if (filter.projectId !== undefined) {
      clauses.push('work_id IN (SELECT work_id FROM works WHERE project_id=?)');
      args.push(filter.projectId);
    }
    // R2 (W2): server-resolved project visibility, intersected with any explicit filter.
    // Work-less runs match no project and are hidden when a filter is set (fail-closed).
    if (filter.projectIds !== undefined) {
      if (filter.projectIds.length === 0) return { items: [], nextCursor: null };
      clauses.push(
        `work_id IN (SELECT work_id FROM works WHERE project_id IN (${filter.projectIds.map(() => '?').join(',')}))`,
      );
      args.push(...filter.projectIds);
    }
    if (filter.state !== undefined) { clauses.push('state=?'); args.push(filter.state); }
    if (filter.q !== undefined) {
      clauses.push("json_extract(input_body, '$.goal') LIKE ? ESCAPE '\\'");
      args.push(`%${filter.q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`);
    }
    const key = cursor ? decodeCursor(cursor) : null;
    if (cursor && !key) throw new PlatformError('RUN_PAGE_INVALID', 'cursor');
    if (key) {
      clauses.push('(updated_at < ? OR (updated_at = ? AND run_id > ?))');
      args.push(key.t, key.t, key.id);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    // Same one-row lookahead as workQuery: the last full page ends the walk.
    const rows = this.connection
      .prepare(`SELECT * FROM runs ${where} ORDER BY updated_at DESC, run_id LIMIT ?`)
      .all(...args, limit + 1) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items = page.map((row) => this.decodeRun(row));
    const last = hasMore ? items.at(-1) : undefined;
    return { items, nextCursor: last ? encodeCursor(last.updatedAt, last.runId) : null };
  }
  /** Fair queue scan: oldest QUEUED first, independent of how many newer terminal rows exist. */
  queuedRuns(limit: number): RunRecord[] {
    const rows = this.connection
      .prepare("SELECT * FROM runs WHERE state='QUEUED' ORDER BY created_at ASC, run_id LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.decodeRun(row));
  }
  /** Same-Work admission: at most one non-terminal Run may exist for a Work. */
  activeRunForWork(workId: string): RunRecord | undefined {
    const rows = this.connection
      .prepare(
        "SELECT * FROM runs WHERE work_id=? AND state IN ('QUEUED','STARTING','RUNNING','UNKNOWN') ORDER BY created_at",
      )
      .all(workId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.decodeRun(row)).find((run) => !run.reconciledAt);
  }
  /** Conservatively reserve a registered source directory until all prior execution is settled. */
  activeRunForDirectory(directory: string): RunRecord | undefined {
    const rows = this.connection.prepare("SELECT * FROM runs WHERE state IN ('QUEUED','STARTING','RUNNING','UNKNOWN')").all();
    return rows.map((row) => this.decodeRun(row)).find((run) =>
      !run.reconciledAt && run.workspace?.directory === directory);
  }
  /** Record an explicit operator reconciliation without rewriting the UNKNOWN outcome. */
  runMarkReconciled(runId: string, at: string): void {
    const current = this.runGet(runId);
    if (!current) throw new Error('RUN_NOT_FOUND');
    const next: RunRecord = { ...current, reconciledAt: at, updatedAt: at };
    const update = this.connection.prepare('UPDATE runs SET body=?, updated_at=? WHERE run_id=?')
      .run(canonical(next), at, runId);
    if (Number(update.changes) !== 1) throw new Error('RUN_NOT_FOUND');
  }
  runsForWork(workId: string, offset: number, limit: number): { items: RunRecord[]; total: number } {
    const rows = this.connection
      .prepare('SELECT * FROM runs WHERE work_id=? ORDER BY created_at DESC, run_id LIMIT ? OFFSET ?')
      .all(workId, limit, offset) as Array<Record<string, unknown>>;
    const total = Number(
      (this.connection.prepare('SELECT COUNT(*) AS count FROM runs WHERE work_id=?').get(workId) as { count: number })
        .count,
    );
    return { total, items: rows.map((row) => this.decodeRun(row)) };
  }
  runUpdate(snapshot: RunSnapshot, expectedRevision: number, event: RunEvent, actor: string): RunRecord {
    const current = this.runGet(snapshot.runId);
    if (!current) throw new Error('RUN_NOT_FOUND');
    if (current.snapshot.revision !== expectedRevision) throw new Error('RUN_REVISION_STALE');
    const updatedAt = new Date().toISOString();
    const next: RunRecord = { ...current, snapshot, updatedAt };
    const update = this.connection
      .prepare('UPDATE runs SET state=?, revision=?, body=?, updated_at=? WHERE run_id=? AND revision=?')
      .run(next.snapshot.state, next.snapshot.revision, canonical(next), updatedAt, next.runId, expectedRevision);
    if (Number(update.changes) !== 1) throw new Error('RUN_REVISION_STALE');
    this.connection
      .prepare('INSERT INTO run_events(run_id,revision,event,actor,created_at) VALUES(?,?,?,?,?)')
      .run(next.runId, next.snapshot.revision, canonical(event), actor, updatedAt);
    return next;
  }
  /** Persist which input sequence range was actually included in the dispatched prompt.
   *  This is a launch fact, not a state transition; it does not advance the run revision. */
  runSetDispatchedThrough(runId: string, through: number): void {
    const result = this.connection
      .prepare('UPDATE runs SET dispatched_through=?, updated_at=? WHERE run_id=?')
      .run(through, new Date().toISOString(), runId);
    if (Number(result.changes) !== 1) throw new Error('RUN_NOT_FOUND');
  }
  /** Record the last observed assistant text without advancing the run revision. */
  runSetResult(runId: string, result: RunRecord['result']): void {
    const update = this.connection
      .prepare('UPDATE runs SET result_body=?, updated_at=? WHERE run_id=?')
      .run(result === null ? null : JSON.stringify(result), new Date().toISOString(), runId);
    if (Number(update.changes) !== 1) throw new Error('RUN_NOT_FOUND');
  }
  /** DP07: one dispatch claim per run, taken before any worker is spawned. A concurrent
   *  dispatcher (another scheduler turn or control process) sees the claim and refuses; an
   *  expired claim left by a crashed dispatcher is reclaimable. */
  dispatchClaimAcquire(runId: string, launchId: string, fencingToken: number, nowIso: string, ttlMs: number): boolean {
    return this.transaction(() => {
      this.connection.prepare('DELETE FROM dispatch_claims WHERE run_id=? AND expires_at<=?').run(runId, nowIso);
      const result = this.connection
        .prepare(
          'INSERT OR IGNORE INTO dispatch_claims(run_id,launch_id,fencing_token,claimed_at,expires_at) VALUES(?,?,?,?,?)',
        )
        .run(runId, launchId, fencingToken, nowIso, new Date(Date.parse(nowIso) + ttlMs).toISOString());
      return Number(result.changes) === 1;
    });
  }
  dispatchClaimRelease(runId: string, launchId: string): void {
    this.connection.prepare('DELETE FROM dispatch_claims WHERE run_id=? AND launch_id=?').run(runId, launchId);
  }
  spawnPermitGrant(value: { permitId: string; runId: string; launchId: string; fencingToken: number; grantedAt: string }): void {
    // launch_id 有唯一索引，重复 grant 同一 launch 会抛 UNIQUE 约束错误——这是幂等保证：
    // 并发 dispatch 不会产生第二份 GRANTED permit（2026-11-29 收口）。
    this.connection
      .prepare('INSERT INTO spawn_permits(permit_id,run_id,launch_id,fencing_token,state,granted_at,recovery_epoch) VALUES(?,?,?,?,?,?,?)')
      .run(value.permitId, value.runId, value.launchId, value.fencingToken, 'GRANTED', value.grantedAt, recoveryEpochOf(this.connection));
  }
  spawnPermit(launchId: string): SpawnPermit | undefined {
    const row = this.connection.prepare('SELECT * FROM spawn_permits WHERE launch_id=?').get(launchId);
    return row ? decodeSpawnPermit(row as Record<string, unknown>) : undefined;
  }
  spawnPermitForRun(runId: string): SpawnPermit | undefined {
    const row = this.connection
      .prepare('SELECT * FROM spawn_permits WHERE run_id=? ORDER BY granted_at DESC, permit_id DESC LIMIT 1')
      .get(runId);
    return row ? decodeSpawnPermit(row as Record<string, unknown>) : undefined;
  }
  /** CAS：只有 GRANTED 的许可能被消费；消费失败必须阻止 spawn。 */
  spawnPermitConsume(launchId: string, at: string): boolean {
    const result = this.connection
      .prepare("UPDATE spawn_permits SET state='CONSUMED', consumed_at=? WHERE launch_id=? AND state='GRANTED'")
      .run(at, launchId);
    return Number(result.changes) === 1;
  }
  /** 撤销仅对未消费许可生效；返回 false 表示已消费或已作废（调用方按 UNKNOWN 对账）。 */
  spawnPermitRevoke(launchId: string, at: string, reason: string): boolean {
    const result = this.connection
      .prepare("UPDATE spawn_permits SET state='REVOKED', ended_at=?, reason=? WHERE launch_id=? AND state='GRANTED'")
      .run(at, reason, launchId);
    return Number(result.changes) === 1;
  }
  spawnPermitAbort(launchId: string, at: string, reason: string): boolean {
    const result = this.connection
      .prepare("UPDATE spawn_permits SET state='ABORTED', ended_at=?, reason=? WHERE launch_id=? AND state='CONSUMED'")
      .run(at, reason, launchId);
    return Number(result.changes) === 1;
  }
  spawnPermitExpire(launchId: string, at: string, reason: string): boolean {
    const result = this.connection
      .prepare("UPDATE spawn_permits SET state='EXPIRED', ended_at=?, reason=? WHERE launch_id=? AND state='GRANTED'")
      .run(at, reason, launchId);
    return Number(result.changes) === 1;
  }
  spawnPermitsOpen(): SpawnPermit[] {
    return (this.connection
      .prepare("SELECT * FROM spawn_permits WHERE state IN ('GRANTED','CONSUMED') ORDER BY granted_at")
      .all() as Array<Record<string, unknown>>).map(decodeSpawnPermit);
  }
  attemptInsert(attempt: LaunchAttempt): void {
    this.connection
      .prepare(
        'INSERT INTO launch_attempts(launch_id,run_id,fencing_token,state,started_at,lease_owner,lease_expires_at,heartbeat_at,pid,process_identity,process_mode,executor_key,recovery_epoch) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        attempt.launchId,
        attempt.runId,
        attempt.fencingToken,
        attempt.state,
        attempt.startedAt,
        attempt.leaseOwner ?? null,
        attempt.leaseExpiresAt ?? null,
        attempt.heartbeatAt ?? null,
        attempt.pid ?? null,
        attempt.processIdentity ?? null,
        attempt.processMode ?? null,
        attempt.executorKey ?? null,
        recoveryEpochOf(this.connection),
      );
  }
  /** Record the host process that actually runs a launch; identity is never just a reusable pid. */
  attemptSetProcess(launchId: string, process: {
    pid?: number;
    identity?: string;
    mode?: 'in-process' | 'child-process';
    domainControlPath?: string;
  }): void {
    this.connection
      .prepare('UPDATE launch_attempts SET pid=?, process_identity=?, process_mode=?, domain_control_path=? WHERE launch_id=?')
      .run(process.pid ?? null, process.identity ?? null, process.mode ?? null, process.domainControlPath ?? null, launchId);
  }
  attemptGet(launchId: string): LaunchAttempt | undefined {
    const row = this.connection.prepare('SELECT * FROM launch_attempts WHERE launch_id=?').get(launchId) as
      | Record<string, unknown>
      | undefined;
    return row ? decodeAttempt(row) : undefined;
  }
  attemptUpdate(launchId: string, state: AttemptState, detail?: string): void {
    const terminal = state === 'SUCCEEDED' || state === 'FAILED' || state === 'CANCELLED' || state === 'UNKNOWN';
    this.connection
      .prepare('UPDATE launch_attempts SET state=?, ended_at=?, detail=? WHERE launch_id=?')
      .run(state, terminal ? new Date().toISOString() : null, detail ?? null, launchId);
  }
  /** Take or replace the supervision lease for an open launch. */
  /** A2: persist the supervisor control file path for cross-restart evidence reads. */
  attemptSetDomain(launchId: string, domainControlPath: string): void {
    const result = this.connection
      .prepare('UPDATE launch_attempts SET domain_control_path=? WHERE launch_id=?')
      .run(domainControlPath, launchId);
    if (Number(result.changes) !== 1) throw new Error('LAUNCH_ATTEMPT_NOT_FOUND');
  }
  attemptSetLease(launchId: string, owner: string, expiresAt: string): boolean {
    const result = this.connection
      .prepare('UPDATE launch_attempts SET lease_owner=?, lease_expires_at=?, heartbeat_at=? WHERE launch_id=?')
      .run(owner, expiresAt, new Date().toISOString(), launchId);
    return Number(result.changes) === 1;
  }
  /** Renew only when this owner still holds the lease; a stolen/expired lease is not silently kept. */
  attemptHeartbeat(launchId: string, owner: string, expiresAt: string): boolean {
    const result = this.connection
      .prepare(
        'UPDATE launch_attempts SET lease_expires_at=?, heartbeat_at=? WHERE launch_id=? AND lease_owner=? AND state IN (\'STARTING\',\'RUNNING\')',
      )
      .run(expiresAt, new Date().toISOString(), launchId, owner);
    return Number(result.changes) === 1;
  }
  attemptClearLease(launchId: string): void {
    this.connection.prepare('UPDATE launch_attempts SET lease_owner=NULL, lease_expires_at=NULL WHERE launch_id=?').run(launchId);
  }
  attemptSetExitProven(launchId: string, proven: boolean): void {
    this.connection.prepare('UPDATE launch_attempts SET exit_proven=? WHERE launch_id=?').run(proven ? 1 : 0, launchId);
  }
  attemptExitProven(launchId: string): boolean | null {
    const row = this.connection.prepare('SELECT exit_proven FROM launch_attempts WHERE launch_id=?').get(launchId) as
      | { exit_proven: number | null }
      | undefined;
    if (!row || row.exit_proven === null) return null;
    return row.exit_proven === 1;
  }
  attemptUpdateOpenByRun(runId: string, state: AttemptState, detail: string): void {
    this.connection
      .prepare(
        "UPDATE launch_attempts SET state=?, ended_at=?, detail=? WHERE run_id=? AND (state='STARTING' OR state='RUNNING')",
      )
      .run(state, new Date().toISOString(), detail, runId);
  }
  attempts(runId: string): LaunchAttempt[] {
    const rows = this.connection
      .prepare('SELECT * FROM launch_attempts WHERE run_id=? ORDER BY started_at')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map(decodeAttempt);
  }
  /** Open launches whose lease has expired; these need reconciliation before anything restarts. */
  expiredAttempts(now: string, limit = 100): LaunchAttempt[] {
    const rows = this.connection
      .prepare(
        "SELECT * FROM launch_attempts WHERE state IN ('STARTING','RUNNING') AND (lease_expires_at IS NULL OR lease_expires_at<=?) ORDER BY started_at LIMIT ?",
      )
      .all(now, limit) as Array<Record<string, unknown>>;
    return rows.map(decodeAttempt);
  }
  openAttempts(limit = 100): LaunchAttempt[] {
    const rows = this.connection
      .prepare("SELECT * FROM launch_attempts WHERE state IN ('STARTING','RUNNING') ORDER BY started_at LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(decodeAttempt);
  }
  inputInsert(commit: InputCommit): void {
    this.connection
      .prepare(
        'INSERT INTO run_inputs(commit_id,run_id,sequence,content_digest,body,state,created_at) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        commit.commitId,
        commit.runId,
        commit.sequence,
        commit.contentDigest,
        canonical(commit.body),
        commit.state,
        commit.createdAt,
      );
  }
  inputs(runId: string, offset: number, limit: number): { items: InputCommit[]; total: number } {
    const rows = this.connection
      .prepare('SELECT * FROM run_inputs WHERE run_id=? ORDER BY sequence LIMIT ? OFFSET ?')
      .all(runId, limit, offset) as Array<Record<string, unknown>>;
    const total = Number(
      (this.connection.prepare('SELECT COUNT(*) AS count FROM run_inputs WHERE run_id=?').get(runId) as { count: number })
        .count,
    );
    return {
      total,
      items: rows.map((row) => ({
        commitId: String(row.commit_id),
        runId: String(row.run_id),
        sequence: Number(row.sequence),
        contentDigest: String(row.content_digest),
        body: JSON.parse(String(row.body)),
        state: String(row.state) as InputState,
        createdAt: String(row.created_at),
      })),
    };
  }
  inputNextSequence(runId: string): number {
    const row = this.connection.prepare('SELECT MAX(sequence) AS value FROM run_inputs WHERE run_id=?').get(runId) as {
      value: number | null;
    };
    return Number(row.value ?? 0) + 1;
  }
  inputMark(runId: string, commitId: string, state: InputState): void {
    const result = this.connection
      .prepare('UPDATE run_inputs SET state=? WHERE run_id=? AND commit_id=?')
      .run(state, runId, commitId);
    if (Number(result.changes) !== 1) throw new Error('RUN_INPUT_NOT_FOUND');
  }
  artifactInsert(runId: string, artifact: ArtifactRecord): void {
    this.connection
      .prepare(
        'INSERT INTO run_artifacts(run_id,name,digest,bytes,media_type,sealed_path,sealed_at,created_at) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(
        runId,
        artifact.name,
        artifact.digest,
        artifact.bytes,
        artifact.mediaType ?? null,
        artifact.sealedPath ?? null,
        artifact.sealedAt ?? null,
        artifact.createdAt,
      );
  }
  artifacts(runId: string): ArtifactRecord[] {
    const rows = this.connection.prepare('SELECT * FROM run_artifacts WHERE run_id=? ORDER BY name').all(runId) as Array<
      Record<string, unknown>
    >;
    return rows.map((row) => ({
      name: String(row.name),
      digest: String(row.digest),
      bytes: Number(row.bytes),
      ...(row.media_type ? { mediaType: String(row.media_type) } : {}),
      ...(row.sealed_path ? { sealedPath: String(row.sealed_path) } : {}),
      ...(row.sealed_at ? { sealedAt: String(row.sealed_at) } : {}),
      createdAt: String(row.created_at),
    }));
  }
  artifactCount(): number {
    return Number((this.connection.prepare('SELECT COUNT(*) AS count FROM run_artifacts').get() as { count: number }).count);
  }
  /** Replace one run's contributed findings wholesale (E1-4): the outcome arrives once, and a
   *  re-observation must not double-insert. Runs inside one transaction so a partial set never
   *  becomes readable. */
  findingsReplace(runId: string, findings: RunFinding[]): void {
    this.transaction(() => {
      this.connection.prepare('DELETE FROM run_findings WHERE run_id=?').run(runId);
      const insert = this.connection.prepare(
        'INSERT INTO run_findings(run_id,finding_key,kind,severity,summary,fields,location,evidence_refs,recommendation,bound_candidate_revision,escalation_level,created_at) ' +
        'VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      );
      const now = new Date().toISOString();
      for (const finding of findings) {
        insert.run(
          runId,
          finding.key,
          finding.kind,
          finding.severity ?? null,
          finding.summary ?? null,
          finding.fields !== undefined ? canonical(finding.fields) : null,
          finding.location ?? null,
          finding.evidenceRefs !== undefined ? canonical(finding.evidenceRefs) : null,
          finding.recommendation ?? null,
          finding.boundCandidateRevision ?? null,
          finding.escalationLevel ?? null,
          now,
        );
      }
      // 回答表的行不随发现项整批替换消失，所以这里补一刀：key 已不在本次上报里的回答一并删掉，
      // 否则同 key 再上报时旧回答会复活、修订号错位。旧库可能没有该表，缺表时跳过。
      const answerTable = this.connection
        .prepare("SELECT 1 AS one FROM sqlite_master WHERE type='table' AND name='finding_answers'")
        .get();
      if (answerTable !== undefined) {
        this.connection
          .prepare(
            'DELETE FROM finding_answers WHERE run_id=? AND finding_key NOT IN ' +
            '(SELECT finding_key FROM run_findings WHERE run_id=?)',
          )
          .run(runId, runId);
      }
    });
  }
  /** 目标 §6：收口一次性写入结构化角色判断文档（封闭校验后的 canonical JSON）。
   *  同一 Run 重复收口以最后一份为准（与 findings 的 replace 语义一致）。 */
  clinicalJudgmentsReplace(runId: string, body: unknown): void {
    this.transaction(() => {
      this.connection
        .prepare(
          'INSERT INTO run_clinical_judgments(run_id,body,created_at) VALUES(?,?,?) ' +
          'ON CONFLICT(run_id) DO UPDATE SET body=excluded.body, created_at=excluded.created_at',
        )
        .run(runId, canonical(body), new Date().toISOString());
    });
  }
  clinicalJudgmentsGet(runId: string): unknown {
    const row = this.connection.prepare('SELECT body FROM run_clinical_judgments WHERE run_id=?').get(runId) as { body: string } | undefined;
    return row ? JSON.parse(row.body) : undefined;
  }
  findings(runId: string): RunFinding[] {
    const rows = this.connection
      .prepare('SELECT * FROM run_findings WHERE run_id=? ORDER BY kind ASC, finding_key ASC')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const fields = row.fields ? JSON.parse(String(row.fields)) as Record<string, string | number | boolean> : undefined;
      const evidenceRefs = row.evidence_refs ? JSON.parse(String(row.evidence_refs)) as string[] : undefined;
      return {
        key: String(row.finding_key),
        kind: String(row.kind),
        ...(row.severity ? { severity: row.severity as RunFinding['severity'] } : {}),
        ...(row.summary ? { summary: String(row.summary) } : {}),
        ...(fields !== undefined ? { fields } : {}),
        ...(row.location ? { location: String(row.location) } : {}),
        ...(evidenceRefs !== undefined ? { evidenceRefs } : {}),
        ...(row.recommendation ? { recommendation: String(row.recommendation) } : {}),
        ...(row.bound_candidate_revision ? { boundCandidateRevision: String(row.bound_candidate_revision) } : {}),
        ...(row.escalation_level ? { escalationLevel: row.escalation_level as RunFinding['escalationLevel'] } : {}),
      };
    });
  }
  interactionInsert(record: InteractionRecord): void {
    this.connection
      .prepare(
        'INSERT INTO run_interactions(interaction_id,run_id,session_id,request_id,kind,body,state,created_at) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(
        record.interactionId,
        record.runId,
        record.sessionId,
        record.requestId,
        record.kind,
        JSON.stringify(record.body),
        record.state,
        record.createdAt,
      );
  }
  interactionGet(interactionId: string): InteractionRecord | null {
    const row = this.connection.prepare('SELECT * FROM run_interactions WHERE interaction_id=?').get(interactionId) as
      | Record<string, unknown>
      | undefined;
    return row ? interactionRow(row) : null;
  }
  interactionsForRun(runId: string): InteractionRecord[] {
    const rows = this.connection
      .prepare('SELECT * FROM run_interactions WHERE run_id=? ORDER BY created_at ASC, interaction_id ASC')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map(interactionRow);
  }

  /** Every still-pending question, oldest first; the service applies the caller's run access policy. */
  pendingInteractions(limit = 200): InteractionRecord[] {
    const rows = this.connection
      .prepare("SELECT * FROM run_interactions WHERE state='PENDING' ORDER BY created_at ASC, interaction_id ASC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(interactionRow);
  }
  /** CAS: only a PENDING interaction can be answered or expired; returns whether this call won. */
  interactionResolve(interactionId: string, state: InteractionState, answer: unknown): boolean {
    const result = this.connection
      .prepare("UPDATE run_interactions SET state=?, answer=?, resolved_at=? WHERE interaction_id=? AND state='PENDING'")
      .run(state, answer === null || answer === undefined ? null : JSON.stringify(answer), new Date().toISOString(), interactionId);
    return Number(result.changes) === 1;
  }
  runCounts(): Record<string, number> {
    const rows = this.connection.prepare('SELECT state, COUNT(*) AS count FROM runs GROUP BY state').all() as Array<{
      state: string;
      count: number;
    }>;
    return Object.fromEntries(rows.map((row) => [String(row.state), Number(row.count)]));
  }
  /** Ascending replay after a durable cursor; used by the resumable event stream. */
  runEventsAfter(
    runId: string,
    after: number,
    limit: number,
  ): Array<{ sequence: number; revision: number; event: unknown; actor: string; createdAt: string }> {
    const rows = this.connection
      .prepare('SELECT * FROM run_events WHERE run_id=? AND sequence>? ORDER BY sequence ASC LIMIT ?')
      .all(runId, after, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      sequence: Number(row.sequence),
      revision: Number(row.revision),
      event: JSON.parse(String(row.event)),
      actor: String(row.actor),
      createdAt: String(row.created_at),
    }));
  }
  runEvents(
    runId: string,
    offset: number,
    limit: number,
  ): {
    items: Array<{ sequence: number; revision: number; event: unknown; actor: string; createdAt: string }>;
    total: number;
  } {
    const rows = this.connection
      .prepare('SELECT * FROM run_events WHERE run_id=? ORDER BY sequence DESC LIMIT ? OFFSET ?')
      .all(runId, limit, offset) as Array<Record<string, unknown>>;
    const total = Number(
      (this.connection.prepare('SELECT COUNT(*) AS count FROM run_events WHERE run_id=?').get(runId) as { count: number })
        .count,
    );
    return {
      total,
      items: rows.map((row) => ({
        sequence: Number(row.sequence),
        revision: Number(row.revision),
        event: JSON.parse(String(row.event)),
        actor: String(row.actor),
        createdAt: String(row.created_at),
      })),
    };
  }
  /** FAL-12：该 Run 已用掉的网关退避重派次数（只数 retry 事件，别的迁移不混算）。 */
  runRetryCount(runId: string): number {
    const row = this.connection
      .prepare("SELECT COUNT(*) AS count FROM run_events WHERE run_id=? AND event LIKE '%\"type\":\"retry\"%'")
      .get(runId) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }
  private decodeApp(row: Record<string, unknown>): AppRecord {
    const body = JSON.parse(String(row.body)) as StoredAppBody;
    const record: AppRecord = {
      ...body,
      appId: String(row.app_id),
      appVersion: String(row.app_version),
      state: String(row.state) as AppState,
      createdAt: String(row.created_at),
      ...(row.revoked_at ? { revokedAt: String(row.revoked_at) } : {}),
      ...(row.revoke_reason ? { revokeReason: String(row.revoke_reason) } : {}),
    };
    if (canonical(record.draft) !== canonical(body.draft) || record.releaseDigest !== String(row.release_digest)) {
      throw new Error('APP_RECORD_CHANGED');
    }
    return record;
  }
  private decodeRun(row: Record<string, unknown>): RunRecord {
    const body = JSON.parse(String(row.body)) as RunRecord;
    if (body.runId !== String(row.run_id) || body.snapshot.revision !== Number(row.revision)) {
      throw new Error('RUN_RECORD_CHANGED');
    }
    // Historical runs created before the model catalog / Work existed read as unrecorded.
    return {
      ...body,
      workId: body.workId ?? (row.work_id ? String(row.work_id) : null),
      ...(body.idempotencyKey === undefined && row.idempotency_key
        ? { idempotencyKey: String(row.idempotency_key) }
        : {}),
      model: body.model ?? null,
      dispatchedThrough:
        row.dispatched_through === null || row.dispatched_through === undefined
          ? body.dispatchedThrough ?? null
          : Number(row.dispatched_through),
      result:
        row.result_body === null || row.result_body === undefined
          ? body.result ?? null
          : (JSON.parse(String(row.result_body)) as RunRecord['result']),
    };
  }
  workInsert(work: WorkRecord): void {
    this.connection
      .prepare(
        'INSERT INTO works(work_id,project_id,app_id,app_version,state,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(
        work.workId,
        work.projectId,
        work.appId,
        work.appVersion,
        work.state,
        canonical(work),
        work.createdAt,
        work.updatedAt,
      );
  }
  workGet(workId: string): WorkRecord | undefined {
    const row = this.connection.prepare('SELECT body FROM works WHERE work_id=?').get(workId) as
      | { body: string }
      | undefined;
    return row ? (JSON.parse(row.body) as WorkRecord) : undefined;
  }
  workList(
    state: WorkState | undefined,
    offset: number,
    limit: number,
    projectIds?: string[],
    filter: WorkFilter = {},
  ): { items: WorkRecord[]; total: number } {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (state) { clauses.push('state=?'); args.push(state); }
    if (filter.appId !== undefined) { clauses.push('app_id=?'); args.push(filter.appId); }
    if (filter.batch !== undefined) { clauses.push("json_extract(body, '$.batch') = ?"); args.push(filter.batch); }
    if (filter.workspaceId !== undefined) {
      clauses.push("json_extract(body, '$.workspaceId') = ?");
      args.push(filter.workspaceId);
    }
    if (filter.assignee !== undefined) {
      // 与 workQuery 同口径：null 命中「没有负责人」，其余按值等值匹配。
      if (filter.assignee === null) clauses.push("json_extract(body, '$.assignee') IS NULL");
      else { clauses.push("json_extract(body, '$.assignee') = ?"); args.push(filter.assignee); }
    }
    // R2 (W2): visibility filter applied before pagination, not after.
    if (projectIds !== undefined) {
      if (projectIds.length === 0) return { total: 0, items: [] };
      clauses.push(`project_id IN (${projectIds.map(() => '?').join(',')})`);
      args.push(...projectIds);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.connection
      .prepare(`SELECT body FROM works ${where} ORDER BY updated_at DESC, work_id LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as Array<{ body: string }>;
    const total = Number(
      (this.connection.prepare(`SELECT COUNT(*) AS count FROM works ${where}`).get(...args) as { count: number }).count,
    );
    return { total, items: rows.map((row) => JSON.parse(row.body) as WorkRecord) };
  }
  /** WB-10 facets over the Works this principal may see: five dimensions of key/count buckets.
   *  projectIds null means unrestricted. Workspaces carry the recorded workspace name as label,
   *  projects the project name; other dimensions have no display name. Each dimension is sorted by
   *  count desc then key asc and capped at 100 buckets — the index renders what it gets, so a
   *  truncated dimension is still an honest count of what was reported. */
  workFacets(projectIds: string[] | null): WorkFacets {
    const clauses: string[] = [];
    const args: string[] = [];
    if (projectIds !== null) {
      if (projectIds.length === 0) return { states: [], appIds: [], projectIds: [], workspaces: [], batches: [] };
      clauses.push(`project_id IN (${projectIds.map(() => '?').join(',')})`);
      args.push(...projectIds);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.connection.prepare(`SELECT body FROM works ${where}`).all(...args) as Array<{ body: string }>;
    const counts = new Map<string, Map<string, number>>();
    const dimension = (name: keyof WorkFacets): Map<string, number> => {
      const existing = counts.get(name);
      if (existing) return existing;
      const created = new Map<string, number>();
      counts.set(name, created);
      return created;
    };
    const bump = (name: keyof WorkFacets, key: string): void => {
      const bucket = dimension(name);
      bucket.set(key, (bucket.get(key) ?? 0) + 1);
    };
    for (const row of rows) {
      const work = JSON.parse(row.body) as WorkRecord;
      bump('states', work.state);
      bump('appIds', work.appId);
      bump('projectIds', work.projectId);
      if (work.workspaceId !== undefined) bump('workspaces', work.workspaceId);
      if (typeof work.batch === 'string' && work.batch.length > 0) bump('batches', work.batch);
    }
    const bucketsOf = (name: keyof WorkFacets, labelOf?: (key: string) => string | undefined): WorkFacetBucket[] =>
      [...dimension(name).entries()]
        .map(([key, count]) => {
          const label = labelOf?.(key);
          return label === undefined ? { key, count } : { key, count, label };
        })
        .sort((left, right) => right.count - left.count || left.key.localeCompare(right.key))
        .slice(0, 100);
    return {
      states: bucketsOf('states'),
      appIds: bucketsOf('appIds'),
      projectIds: bucketsOf('projectIds', (key) => this.projectGet(key)?.name),
      workspaces: bucketsOf('workspaces', (key) => this.workspaceGet(key)?.name),
      batches: bucketsOf('batches'),
    };
  }
  /** 整体覆盖一条 Work。expectedRevision 传了就先比对当前修订号（经 workRevisionOf 取），
   *  不符抛 WORK_REVISION_STALE 且零写入；不传则不比对，既有调用方行为不变。成功更新后修订号
   *  在库里加一。不自带事务。副作用：至多改一行。 */
  workUpdate(work: WorkRecord, expectedRevision?: number): void {
    this.transaction(() => {
      const current = this.workGet(work.workId);
      if (expectedRevision !== undefined) {
        if (!current) throw new Error('WORK_NOT_FOUND');
        if (workRevisionOf(current) !== expectedRevision) {
          throw new PlatformError(
            'WORK_REVISION_STALE',
            `工作 ${work.workId} 修订号不符：期望 ${String(expectedRevision)}，实际 ${String(workRevisionOf(current))}`,
          );
        }
      }
      const next: WorkRecord = current === undefined ? work : { ...work, revision: workRevisionOf(current) + 1 };
      const result = this.connection
        .prepare('UPDATE works SET state=?, body=?, updated_at=? WHERE work_id=?')
        .run(next.state, canonical(next), next.updatedAt, next.workId);
      if (Number(result.changes) !== 1) throw new Error('WORK_NOT_FOUND');
    });
  }

  // ── Execution domains ──────────────────────────────────────────────────────
  domainGet(domainId: string): ExecutionDomainRecord | undefined {
    const row = this.connection.prepare('SELECT body FROM execution_domains WHERE domain_id=?').get(domainId) as
      | { body: string }
      | undefined;
    return row ? (JSON.parse(row.body) as ExecutionDomainRecord) : undefined;
  }
  domainList(owner: string): ExecutionDomainRecord[] {
    return this.connection.prepare('SELECT body FROM execution_domains WHERE owner=? ORDER BY created_at')
      .all(owner)
      .map((row) => JSON.parse(String((row as { body: string }).body)) as ExecutionDomainRecord);
  }
  domainInsert(domain: ExecutionDomainRecord): void {
    this.connection
      .prepare('INSERT INTO execution_domains(domain_id,owner,state,body,created_at,updated_at) VALUES(?,?,?,?,?,?)')
      .run(domain.domainId, domain.owner, domain.state, canonical(domain), domain.createdAt, domain.updatedAt);
  }
  /** CAS on revision; a stale writer cannot silently change health. */
  domainUpdate(domain: ExecutionDomainRecord, expectedRevision: number): boolean {
    return this.transaction(() => {
      const current = this.domainGet(domain.domainId);
      if (!current || current.revision !== expectedRevision) return false;
      const result = this.connection
        .prepare('UPDATE execution_domains SET owner=?,state=?,body=?,updated_at=? WHERE domain_id=?')
        .run(domain.owner, domain.state, canonical(domain), domain.updatedAt, domain.domainId);
      return Number(result.changes) === 1;
    });
  }

  // ── Work ↔ Session bindings ────────────────────────────────────────────────
  bindingGet(bindingId: string): WorkSessionBindingRecord | undefined {
    const row = this.connection.prepare('SELECT body FROM work_session_bindings WHERE binding_id=?').get(bindingId) as
      | { body: string }
      | undefined;
    return row ? (JSON.parse(row.body) as WorkSessionBindingRecord) : undefined;
  }
  bindingsForWork(workId: string): WorkSessionBindingRecord[] {
    return this.connection.prepare('SELECT body FROM work_session_bindings WHERE work_id=? ORDER BY created_at')
      .all(workId)
      .map((row) => JSON.parse(String((row as { body: string }).body)) as WorkSessionBindingRecord);
  }
  /** The single current primary binding for a Work, if any (relation='primary'). */
  primaryBindingForWork(workId: string): WorkSessionBindingRecord | undefined {
    const row = this.connection
      .prepare("SELECT body FROM work_session_bindings WHERE work_id=? AND relation='primary' ORDER BY created_at DESC LIMIT 1")
      .get(workId) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as WorkSessionBindingRecord) : undefined;
  }
  bindingForSession(domainId: string, sessionId: string): WorkSessionBindingRecord | undefined {
    const row = this.connection
      .prepare('SELECT body FROM work_session_bindings WHERE domain_id=? AND session_id=? ORDER BY created_at LIMIT 1')
      .get(domainId, sessionId) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as WorkSessionBindingRecord) : undefined;
  }
  bindingInsert(binding: WorkSessionBindingRecord): void {
    this.connection
      .prepare(
        'INSERT INTO work_session_bindings(binding_id,work_id,domain_id,session_id,release_digest,relation,body,created_at) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(
        binding.bindingId, binding.workId, binding.domainId, binding.sessionId,
        binding.releaseDigest, binding.relation, canonical(binding), binding.createdAt,
      );
  }
  bindingCount(workId: string): number {
    return Number(
      (this.connection.prepare('SELECT COUNT(*) AS count FROM work_session_bindings WHERE work_id=?').get(workId) as {
        count: number;
      }).count,
    );
  }
  /** CAS on revision; the Work's current primary is demoted to a superseded copy by the caller. */
  bindingUpdate(binding: WorkSessionBindingRecord, expectedRevision: number): boolean {
    return this.transaction(() => {
      const current = this.bindingGet(binding.bindingId);
      if (!current || current.revision !== expectedRevision) return false;
      const result = this.connection
        .prepare('UPDATE work_session_bindings SET body=?, relation=? WHERE binding_id=?')
        .run(canonical(binding), binding.relation, binding.bindingId);
      return Number(result.changes) === 1;
    });
  }

  // ── Submission intents ─────────────────────────────────────────────────────
  submissionGet(submissionId: string): SubmissionRecord | undefined {
    const row = this.connection.prepare('SELECT body FROM submissions WHERE submission_id=?').get(submissionId) as
      | { body: string }
      | undefined;
    return row ? (JSON.parse(row.body) as SubmissionRecord) : undefined;
  }
  /** The unique (domainId, sessionId, requestId) natural key: a retry returns the same intent. */
  submissionByRequest(domainId: string, sessionId: string, requestId: string): SubmissionRecord | undefined {
    const row = this.connection
      .prepare('SELECT body FROM submissions WHERE domain_id=? AND session_id=? AND request_id=?')
      .get(domainId, sessionId, requestId) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as SubmissionRecord) : undefined;
  }
  submissionInsert(submission: SubmissionRecord): void {
    this.connection
      .prepare(
        'INSERT INTO submissions(submission_id,work_id,domain_id,session_id,request_id,input_digest,submitted_by,state,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        submission.submissionId, submission.workId, submission.domainId, submission.sessionId,
        submission.requestId, submission.inputDigest, submission.submittedBy, submission.state,
        canonical(submission), submission.createdAt, submission.updatedAt,
      );
  }
  /** CAS on state: only RECORDED/ACCEPTED advance; a terminal outcome is never rewritten blindly. */
  submissionUpdate(submission: SubmissionRecord, expectedState: SubmissionState): boolean {
    const result = this.connection
      .prepare('UPDATE submissions SET state=?, body=?, updated_at=? WHERE submission_id=? AND state=?')
      .run(submission.state, canonical(submission), submission.updatedAt, submission.submissionId, expectedState);
    return Number(result.changes) === 1;
  }
  submissionsForWork(workId: string): SubmissionRecord[] {
    return this.connection.prepare('SELECT body FROM submissions WHERE work_id=? ORDER BY created_at')
      .all(workId)
      .map((row) => JSON.parse(String((row as { body: string }).body)) as SubmissionRecord);
  }
  /** 治理在途处置用：按提交主体列出其全部意图（含各状态），供撤权联动判定影响面。 */
  submissionsForSubject(submittedBy: string): SubmissionRecord[] {
    return this.connection.prepare('SELECT body FROM submissions WHERE submitted_by=? ORDER BY created_at')
      .all(submittedBy)
      .map((row) => JSON.parse(String((row as { body: string }).body)) as SubmissionRecord);
  }

  // ── Governed session subjects（ADR-0014 §5 平台侧撤权登记）───────────────────
  governedSubjectGet(subjectId: string): GovernedSessionSubjectRecord | undefined {
    const row = this.connection.prepare('SELECT * FROM governed_session_subjects WHERE subject_id=?').get(subjectId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.decodeGovernedSubject(row) : undefined;
  }
  governedSubjectList(): GovernedSessionSubjectRecord[] {
    return (this.connection.prepare('SELECT * FROM governed_session_subjects ORDER BY created_at, subject_id')
      .all() as Array<Record<string, unknown>>).map((row) => this.decodeGovernedSubject(row));
  }
  governedSubjectInsert(record: GovernedSessionSubjectRecord): void {
    this.connection
      .prepare(
        'INSERT INTO governed_session_subjects(subject_id,state,reason,revision,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      )
      .run(record.subjectId, record.state, record.reason, record.revision, record.createdBy, record.createdAt, record.updatedAt);
  }
  /** CAS on revision; a stale revocation or reinstatement cannot silently win. */
  governedSubjectUpdate(record: GovernedSessionSubjectRecord, expectedRevision: number): boolean {
    const result = this.connection
      .prepare('UPDATE governed_session_subjects SET state=?, reason=?, revision=?, updated_at=? WHERE subject_id=? AND revision=?')
      .run(record.state, record.reason, record.revision, record.updatedAt, record.subjectId, expectedRevision);
    return Number(result.changes) === 1;
  }
  private decodeGovernedSubject(row: Record<string, unknown>): GovernedSessionSubjectRecord {
    return {
      subjectId: String(row.subject_id),
      state: String(row.state) as GovernedSubjectState,
      reason: String(row.reason),
      revision: Number(row.revision),
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  // ── Input baselines ────────────────────────────────────────────────────────
  baselineGet(baselineId: string): InputBaselineRecord | undefined {
    const row = this.connection.prepare('SELECT body FROM input_baselines WHERE baseline_id=?').get(baselineId) as
      | { body: string }
      | undefined;
    return row ? (JSON.parse(row.body) as InputBaselineRecord) : undefined;
  }
  baselinesForWork(workId: string): InputBaselineRecord[] {
    return this.connection.prepare('SELECT body FROM input_baselines WHERE work_id=? ORDER BY revision')
      .all(workId)
      .map((row) => JSON.parse(String((row as { body: string }).body)) as InputBaselineRecord);
  }
  baselineLatestRevision(workId: string): number {
    const row = this.connection.prepare('SELECT MAX(revision) AS value FROM input_baselines WHERE work_id=?').get(workId) as {
      value: number | null;
    };
    return Number(row.value ?? 0);
  }
  baselineInsert(baseline: InputBaselineRecord): void {
    this.connection
      .prepare('INSERT INTO input_baselines(baseline_id,work_id,revision,body,created_at) VALUES(?,?,?,?,?)')
      .run(baseline.baselineId, baseline.workId, baseline.revision, canonical(baseline), baseline.createdAt);
  }

  // ── Durable dispatch outbox ────────────────────────────────────────────────
  outboxEnqueue(runId: string, at: string): OutboxMessage {
    const message: OutboxMessage = {
      messageId: `dispatch-${runId}`,
      runId,
      kind: 'run.dispatch',
      state: 'PENDING',
      attempts: 0,
      nextAttemptAt: at,
      createdAt: at,
      updatedAt: at,
    };
    this.connection
      .prepare(
        'INSERT INTO outbox_messages(message_id,run_id,kind,state,attempts,next_attempt_at,created_at,updated_at,recovery_epoch) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(message.messageId, message.runId, message.kind, message.state, message.attempts, message.nextAttemptAt, at, at, recoveryEpochOf(this.connection));
    return message;
  }
  outboxGet(messageId: string): OutboxMessage | undefined {
    const row = this.connection.prepare('SELECT * FROM outbox_messages WHERE message_id=?').get(messageId) as
      | Record<string, unknown>
      | undefined;
    return row ? decodeOutbox(row) : undefined;
  }
  outboxForRun(runId: string): OutboxMessage | undefined {
    const row = this.connection
      .prepare('SELECT * FROM outbox_messages WHERE run_id=? ORDER BY created_at DESC LIMIT 1')
      .get(runId) as Record<string, unknown> | undefined;
    return row ? decodeOutbox(row) : undefined;
  }
  /** Atomic claim: stale claims return to the pool, then due PENDING rows are leased to one owner. */
  outboxClaim(owner: string, nowIso: string, limit: number, claimTtlMs: number): OutboxMessage[] {
    return this.transaction(() => {
      this.connection
        .prepare(
          "UPDATE outbox_messages SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE state='CLAIMED' AND claim_expires_at IS NOT NULL AND claim_expires_at<=?",
        )
        .run(nowIso, nowIso);
      const due = this.connection
        .prepare(
          "SELECT * FROM outbox_messages WHERE state='PENDING' AND next_attempt_at<=? ORDER BY next_attempt_at, created_at LIMIT ?",
        )
        .all(nowIso, limit) as Array<Record<string, unknown>>;
      const expires = new Date(Date.parse(nowIso) + claimTtlMs).toISOString();
      const claimed: OutboxMessage[] = [];
      const claim = this.connection.prepare(
        "UPDATE outbox_messages SET state='CLAIMED', claimed_by=?, claim_expires_at=?, attempts=attempts+1, updated_at=? WHERE message_id=? AND state='PENDING'",
      );
      for (const row of due) {
        const result = claim.run(owner, expires, nowIso, String(row.message_id));
        if (Number(result.changes) === 1) {
          const claimedRow = this.connection.prepare('SELECT * FROM outbox_messages WHERE message_id=?').get(String(row.message_id));
          if (claimedRow) claimed.push(decodeOutbox(claimedRow as Record<string, unknown>));
        }
      }
      return claimed;
    });
  }
  /** 完成投递：带持有者时只完成自己仍持有的认领（晚到回执按 0 行处理，不覆盖他人认领）；
   *  不带持有者时只完成未被 CLAIMED 持有的行。0 行都写一条拒绝审计。 */
  outboxComplete(messageId: string, claimedBy?: string): void {
    const now = new Date().toISOString();
    const result = claimedBy === undefined
      ? this.connection
        .prepare(
          "UPDATE outbox_messages SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE message_id=? AND state<>'CLAIMED'",
        )
        .run(now, messageId)
      : this.connection
        .prepare(
          "UPDATE outbox_messages SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claimed_by=?",
        )
        .run(now, messageId, claimedBy);
    if (Number(result.changes) === 0) {
      this.audit(claimedBy ?? 'outbox', 'OUTBOX_LATE_RECEIPT_REJECTED', messageId, { claimedBy: claimedBy ?? null });
    }
  }
  outboxRetry(messageId: string, error: string, nextAttemptAt: string): void {
    this.connection
      .prepare(
        "UPDATE outbox_messages SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, last_error=?, next_attempt_at=?, updated_at=? WHERE message_id=?",
      )
      .run(error.slice(0, 2000), nextAttemptAt, new Date().toISOString(), messageId);
  }
  /** Return a claimed message to the pool WITHOUT spending its attempt budget, recording why it
   *  cannot start. A run whose registered artifact has no executor must stay due and visible
   *  (last_error names the missing bundle) instead of retrying into a dead letter. */
  outboxRelease(messageId: string, reason: string): void {
    // Returning the claim refunds the attempt the claim charged (claim does attempts+1): a run
    // whose registered artifact is missing must stay due and visible WITHOUT marching toward the
    // dead letter while its executor is not configured yet.
    this.connection
      .prepare(
        "UPDATE outbox_messages SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, attempts=CASE WHEN attempts>0 THEN attempts-1 ELSE 0 END, last_error=?, updated_at=? WHERE message_id=?",
      )
      .run(reason.slice(0, 2000), new Date().toISOString(), messageId);
  }
  outboxDeadLetter(messageId: string, error: string): void {
    this.connection
      .prepare(
        "UPDATE outbox_messages SET state='DEAD', claimed_by=NULL, claim_expires_at=NULL, last_error=?, updated_at=? WHERE message_id=?",
      )
      .run(error.slice(0, 2000), new Date().toISOString(), messageId);
  }
  /** 按失败原因重新武装：把 last_error 等于入参的死信消息按入队顺序复位成可再次认领的 PENDING，
   *  其余字段（含 attempts）不动，返回受影响行数；其他失败原因的死信一概不碰。 */
  outboxRearmByLastError(lastError: string, limit = 100): number {
    const result = this.connection
      .prepare(
        "UPDATE outbox_messages SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE message_id IN (SELECT message_id FROM outbox_messages WHERE state='DEAD' AND last_error=? ORDER BY created_at, message_id LIMIT ?)",
      )
      .run(new Date().toISOString(), lastError, limit);
    return Number(result.changes);
  }
  /** 把一条仍待发的消息挂起：只对 PENDING 行写 last_error=reason、next_attempt_at=nextAttemptAt，
   *  不动 attempts；CLAIMED/DONE/DEAD 行或消息不存在时零改动。返回是否真的改了一行。 */
  outboxPark(messageId: string, reason: string, nextAttemptAt: string): boolean {
    const result = this.connection
      .prepare(
        "UPDATE outbox_messages SET last_error=?, next_attempt_at=?, updated_at=? WHERE message_id=? AND state='PENDING'",
      )
      .run(reason.slice(0, 2000), nextAttemptAt, new Date().toISOString(), messageId);
    return Number(result.changes) === 1;
  }
  /** A run that can no longer be dispatched (cancelled, terminal, archived) leaves the queue. */
  outboxCancelRun(runId: string, reason: string): number {
    const result = this.connection
      .prepare(
        "UPDATE outbox_messages SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, last_error=?, updated_at=? WHERE run_id=? AND state IN ('PENDING','CLAIMED')",
      )
      .run(reason.slice(0, 2000), new Date().toISOString(), runId);
    return Number(result.changes);
  }
  outboxCounts(): Record<string, number> {
    const rows = this.connection.prepare('SELECT state, COUNT(*) AS count FROM outbox_messages GROUP BY state').all() as Array<{
      state: string;
      count: number;
    }>;
    return Object.fromEntries(rows.map((row) => [String(row.state), Number(row.count)]));
  }

  // ── Knowledge capture outbox (ADR-0005 D2)：学习个案事件先持久入队，泵投递；消费崩溃不丢失 ──
  /** 同一 (kind, eventId) 只占一条：重复终态/重投幂等；已 DONE 不复活，未 DONE 保持原状态与预算。 */
  knowledgeOutboxEnqueue(kind: string, eventId: string, payload: unknown, at: string): 'new' | 'existing' | 'done' {
    // 经验侧持久化介质的第一道门：学习个案事件体必须已是 D2 封闭形态，否则落库前拒绝。
    if (!parseKnowledgeCaseEvent(payload)) throw new PlatformError('KNOWLEDGE_CASE_PAYLOAD_INVALID');
    const messageId = `kcap:${kind}:${eventId}`;
    const result = this.connection
      .prepare(
        "INSERT OR IGNORE INTO knowledge_capture_outbox(message_id,kind,event_id,state,attempts,next_attempt_at,payload,created_at,updated_at) VALUES(?,?,?,'PENDING',0,?,?,?,?)",
      )
      .run(messageId, kind, eventId, at, JSON.stringify(payload ?? null), at, at);
    if (Number(result.changes) === 1) return 'new';
    const row = this.connection.prepare('SELECT state FROM knowledge_capture_outbox WHERE message_id=?').get(messageId) as
      | { state: string }
      | undefined;
    return row && row.state === 'DONE' ? 'done' : 'existing';
  }
  knowledgeOutboxReclaimStale(nowIso: string): void {
    this.connection
      .prepare(
        "UPDATE knowledge_capture_outbox SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, claim_token=NULL, updated_at=? WHERE state='CLAIMED' AND claim_expires_at IS NOT NULL AND claim_expires_at<=?",
      )
      .run(nowIso, nowIso);
  }
  knowledgeOutboxClaim(nowIso: string, limit: number, claimTtlMs: number): KnowledgeOutboxMessage[] {
    return this.transaction(() => {
      this.knowledgeOutboxReclaimStale(nowIso);
      const due = this.connection
        .prepare(
          "SELECT * FROM knowledge_capture_outbox WHERE state='PENDING' AND next_attempt_at<=? ORDER BY next_attempt_at, created_at LIMIT ?",
        )
        .all(nowIso, limit) as Array<Record<string, unknown>>;
      const expires = new Date(Date.parse(nowIso) + claimTtlMs).toISOString();
      const claimed: KnowledgeOutboxMessage[] = [];
      // H02-03：每次领取原子分配新 claim_token + 递增 claim_epoch（fencing）。
      const claim = this.connection.prepare(
        "UPDATE knowledge_capture_outbox SET state='CLAIMED', claimed_by='knowledge-pump', claim_expires_at=?, claim_token=?, claim_epoch=claim_epoch+1, attempts=attempts+1, updated_at=? WHERE message_id=? AND state='PENDING'",
      );
      for (const row of due) {
        const claimToken = randomUUID();
        const result = claim.run(expires, claimToken, nowIso, String(row.message_id));
        if (Number(result.changes) === 1) {
          const claimedRow = this.connection.prepare('SELECT * FROM knowledge_capture_outbox WHERE message_id=?').get(String(row.message_id));
          if (claimedRow) claimed.push(decodeKnowledgeOutbox(claimedRow as Record<string, unknown>));
        }
      }
      return claimed;
    });
  }
  /** H02-03：完结/重试/死信必须携带领取时分配的 claim_token；不匹配（A 租约过期后 B 已领取/完结）
   *  则拒绝（changes=0），绝不覆盖 B 的终态。返回是否实际生效。 */
  knowledgeOutboxComplete(messageId: string, claimToken: string | undefined): boolean {
    const result = this.connection
      .prepare(
        "UPDATE knowledge_capture_outbox SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, claim_token=NULL, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claim_token=?",
      )
      .run(new Date().toISOString(), messageId, claimToken ?? null);
    return Number(result.changes) === 1;
  }
  knowledgeOutboxRetry(messageId: string, claimToken: string | undefined, error: string, nextAttemptAt: string): boolean {
    const result = this.connection
      .prepare(
        "UPDATE knowledge_capture_outbox SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, claim_token=NULL, last_error=?, next_attempt_at=?, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claim_token=?",
      )
      .run(error.slice(0, 2000), nextAttemptAt, new Date().toISOString(), messageId, claimToken ?? null);
    return Number(result.changes) === 1;
  }
  knowledgeOutboxDeadLetter(messageId: string, claimToken: string | undefined, error: string): boolean {
    const result = this.connection
      .prepare(
        "UPDATE knowledge_capture_outbox SET state='DEAD', claimed_by=NULL, claim_expires_at=NULL, claim_token=NULL, last_error=?, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claim_token=?",
      )
      .run(error.slice(0, 2000), new Date().toISOString(), messageId, claimToken ?? null);
    return Number(result.changes) === 1;
  }
  /** 人工重放（§5 故障语义）：死信回到队列并重置预算；证据不删（last_error 保留）。 */
  knowledgeOutboxReplayDead(nowIso: string): number {
    const result = this.connection
      .prepare(
        "UPDATE knowledge_capture_outbox SET state='PENDING', attempts=0, next_attempt_at=?, claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE state='DEAD'",
      )
      .run(nowIso, nowIso);
    return Number(result.changes);
  }
  knowledgeOutboxCounts(): Record<string, number> {
    // Legacy queue is retired; the table may not exist in a migrated/fresh DB. Counts are
    // diagnostic only, so a missing table yields an empty map rather than throwing and
    // breaking status endpoints (2026-11-29 收口).
    try {
      const rows = this.connection.prepare('SELECT state, COUNT(*) AS count FROM knowledge_capture_outbox GROUP BY state').all() as Array<{
        state: string;
        count: number;
      }>;
      return Object.fromEntries(rows.map((row) => [String(row.state), Number(row.count)]));
    } catch {
      return {};
    }
  }
  // ── A2: knowledge usage push retry queue ──
  knowledgeUsageEnqueue(value: { messageId: string; runId: string; payload: unknown; at: string }): void {
    this.connection
      .prepare('INSERT OR IGNORE INTO knowledge_usage_outbox(message_id,run_id,state,attempts,next_attempt_at,payload,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(value.messageId, value.runId, 'PENDING', 0, value.at, JSON.stringify(value.payload), value.at, value.at);
  }
  /** KT-0b：过期认领回收。调度器崩溃/被 kill 会留下 `CLAIMED` 且租约已过的消息，此前永远不再投递。
   *  回收与认领在同一 `BEGIN IMMEDIATE` 事务内完成（先回收后认领），避免与并发认领交错；
   *  `attempts` 不递增（回收不是投递失败），`next_attempt_at` 保持原值（到期即下一次 tick 可取），
   *  `payload` 字节不变；DONE/DEAD 终态不受影响。 */
  knowledgeUsageReclaimStale(nowIso: string): number {
    const result = this.connection
      .prepare(
        "UPDATE knowledge_usage_outbox SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE state='CLAIMED' AND claim_expires_at IS NOT NULL AND claim_expires_at<=?",
      )
      .run(nowIso, nowIso);
    return Number(result.changes);
  }
  knowledgeUsageClaim(nowIso: string, limit: number, claimTtlMs: number): Array<{ messageId: string; runId: string; payload: string; attempts: number }> {
    this.connection.exec('BEGIN IMMEDIATE');
    try {
      this.knowledgeUsageReclaimStale(nowIso);
      const rows = this.connection
        .prepare("SELECT message_id,run_id,payload,attempts FROM knowledge_usage_outbox WHERE state='PENDING' AND next_attempt_at<=? ORDER BY created_at LIMIT ?")
        .all(nowIso, limit) as Array<{ message_id: string; run_id: string; payload: string; attempts: number }>;
      const claimed: Array<{ messageId: string; runId: string; payload: string; attempts: number }> = [];
      const until = new Date(Date.parse(nowIso) + claimTtlMs).toISOString();
      for (const row of rows) {
        const result = this.connection
          .prepare("UPDATE knowledge_usage_outbox SET state='CLAIMED', claimed_by='worker', claim_expires_at=?, updated_at=? WHERE message_id=? AND state='PENDING'")
          .run(until, nowIso, row.message_id);
        if (Number(result.changes) === 1) claimed.push({ messageId: row.message_id, runId: row.run_id, payload: row.payload, attempts: row.attempts });
      }
      this.connection.exec('COMMIT');
      return claimed;
    } catch (error) {
      this.connection.exec('ROLLBACK');
      throw error;
    }
  }
  knowledgeUsageComplete(messageId: string, at: string): void {
    this.connection.prepare("UPDATE knowledge_usage_outbox SET state='DONE', updated_at=? WHERE message_id=? AND state='CLAIMED'").run(at, messageId);
  }
  knowledgeUsageRetry(messageId: string, error: string, nextAttemptAt: string, at: string): void {
    this.connection
      .prepare("UPDATE knowledge_usage_outbox SET state='PENDING', attempts=attempts+1, next_attempt_at=?, last_error=?, claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE message_id=? AND state='CLAIMED'")
      .run(nextAttemptAt, error.slice(0, 300), at, messageId);
  }
  knowledgeUsageDeadLetter(messageId: string, error: string, at: string): void {
    this.connection
      .prepare("UPDATE knowledge_usage_outbox SET state='DEAD', last_error=?, claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE message_id=? AND state='CLAIMED'")
      .run(error.slice(0, 300), at, messageId);
  }
  knowledgeUsageCounts(): Record<string, number> {
    const rows = this.connection.prepare('SELECT state, COUNT(*) AS count FROM knowledge_usage_outbox GROUP BY state').all() as Array<{ state: string; count: number }>;
    return Object.fromEntries(rows.map((row) => [String(row.state), Number(row.count)]));
  }
  /** 发布撤回影响面（T06）：绑定该发布的 Run 待复核清单（不重写运行事实）。 */
  runsBoundToRelease(releaseId: string): string[] {
    return (
      this.connection
        .prepare(
          "SELECT run_id FROM runs WHERE json_extract(body,'$.knowledge.release.releaseId')=? ORDER BY created_at DESC LIMIT 500",
        )
        .all(releaseId) as Array<{ run_id: string }>
    ).map((row) => String(row.run_id));
  }
  /** 发布撤回水位（FAL-10）：撤回时落一行；重复撤回覆盖时刻与原因，不产生第二行。不自带事务。 */
  releaseWithdrawalUpsert(releaseId: string, withdrawnAt: string, reason?: string): void {
    this.connection
      .prepare(
        'INSERT INTO release_withdrawals(release_id,withdrawn_at,reason) VALUES(?,?,?) ON CONFLICT(release_id) DO UPDATE SET withdrawn_at=excluded.withdrawn_at, reason=excluded.reason',
      )
      .run(releaseId, withdrawnAt, reason ?? null);
  }
  /** 读一条发布撤回水位；没有撤回记录返回 undefined。只读。 */
  releaseWithdrawalGet(releaseId: string): ReleaseWithdrawalRecord | undefined {
    const row = this.connection
      .prepare('SELECT release_id, withdrawn_at, reason FROM release_withdrawals WHERE release_id=?')
      .get(releaseId) as { release_id: string; withdrawn_at: string; reason: string | null } | undefined;
    if (!row) return undefined;
    return {
      releaseId: String(row.release_id),
      withdrawnAt: String(row.withdrawn_at),
      ...(row.reason === null ? {} : { reason: String(row.reason) }),
    };
  }

  // ── Release approvals ──────────────────────────────────────────────────────
  approvalGet(appId: string, appVersion: string): ReleaseApprovalRecord | undefined {
    const row = this.connection
      .prepare('SELECT body FROM release_approvals WHERE app_id=? AND app_version=?')
      .get(appId, appVersion) as { body: string } | undefined;
    return row ? decodeApprovalBody(row.body) : undefined;
  }
  approvalList(): ReleaseApprovalRecord[] {
    return this.connection.prepare('SELECT body FROM release_approvals ORDER BY created_at DESC').all()
      .map((row) => decodeApprovalBody(String((row as { body: string }).body)));
  }
  /** 写入一条发布审批。expectedRevision 不传则整条 UPSERT，行为与既有调用方一致；
   *  传 null 要求该 app + version 尚无记录；传数字则按主键加修订号比对更新。
   *  比对不符一律抛 APP_APPROVAL_REVISION_STALE 且零写入，成功后修订号在库里加一。
   *  不自带事务。副作用：可能补一列、插入或覆盖一行。 */
  approvalPut(record: ReleaseApprovalRecord, expectedRevision?: number | null): void {
    ensureApprovalRevisionColumn(this.connection);
    const current = this.approvalGet(record.appId, record.appVersion);
    if (expectedRevision === undefined) {
      this.connection
        .prepare(
          `INSERT INTO release_approvals(app_id,app_version,approval_id,release_digest,state,body,created_at,updated_at,revision)
           VALUES(?,?,?,?,?,?,?,?,?)
           ON CONFLICT(app_id,app_version) DO UPDATE SET
             approval_id=excluded.approval_id,
             release_digest=excluded.release_digest,
             state=excluded.state,
             body=excluded.body,
             updated_at=excluded.updated_at,
             revision=excluded.revision`,
        )
        .run(
          record.appId,
          record.appVersion,
          record.approvalId,
          record.releaseDigest,
          record.state,
          canonical(record),
          record.approvedAt,
          record.revokedAt ?? record.approvedAt,
          approvalRevisionOf(record),
        );
      return;
    }
    if (expectedRevision === null) {
      if (current !== undefined) {
        throw new PlatformError(
          'APP_APPROVAL_REVISION_STALE',
          `审批 ${record.appId}@${record.appVersion} 已存在：期望新建，实际修订号 ${String(approvalRevisionOf(current))}`,
        );
      }
      const next: ReleaseApprovalRecord = { ...record, revision: 1 };
      const result = this.connection
        .prepare(
          `INSERT INTO release_approvals(app_id,app_version,approval_id,release_digest,state,body,created_at,updated_at,revision)
           VALUES(?,?,?,?,?,?,?,?,?)
           ON CONFLICT(app_id,app_version) DO NOTHING`,
        )
        .run(
          next.appId,
          next.appVersion,
          next.approvalId,
          next.releaseDigest,
          next.state,
          canonical(next),
          next.approvedAt,
          next.revokedAt ?? next.approvedAt,
          next.revision,
        );
      if (Number(result.changes) !== 1) {
        throw new PlatformError(
          'APP_APPROVAL_REVISION_STALE',
          `审批 ${record.appId}@${record.appVersion} 已存在：期望新建，实际修订号 ${String(approvalRevisionOf(this.approvalGet(record.appId, record.appVersion) ?? next))}`,
        );
      }
      return;
    }
    const actual = current === undefined ? undefined : approvalRevisionOf(current);
    if (actual !== expectedRevision) {
      throw new PlatformError(
        'APP_APPROVAL_REVISION_STALE',
        `审批 ${record.appId}@${record.appVersion} 修订号不符：期望 ${String(expectedRevision)}，实际 ${String(actual)}`,
      );
    }
    const next: ReleaseApprovalRecord = { ...record, revision: expectedRevision + 1 };
    const result = this.connection
      .prepare(
        `UPDATE release_approvals SET approval_id=?, release_digest=?, state=?, body=?, updated_at=?, revision=?
         WHERE app_id=? AND app_version=?`,
      )
      .run(
        next.approvalId,
        next.releaseDigest,
        next.state,
        canonical(next),
        next.revokedAt ?? next.approvedAt,
        next.revision,
        next.appId,
        next.appVersion,
      );
    if (Number(result.changes) !== 1) {
      throw new PlatformError(
        'APP_APPROVAL_REVISION_STALE',
        `审批 ${record.appId}@${record.appVersion} 修订号不符：期望 ${String(expectedRevision)}，实际不存在`,
      );
    }
  }

  // ── Model approvals (E2-4) ─────────────────────────────────────────────────
  modelApprovalGet(selectionId: string): ModelApprovalRecord | undefined {
    const row = this.connection
      .prepare('SELECT body FROM model_approvals WHERE selection_id=?')
      .get(selectionId) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as ModelApprovalRecord) : undefined;
  }
  modelApprovalList(): ModelApprovalRecord[] {
    return this.connection.prepare('SELECT body FROM model_approvals ORDER BY created_at DESC').all()
      .map((row) => JSON.parse(String((row as { body: string }).body)) as ModelApprovalRecord);
  }
  modelApprovalPut(record: ModelApprovalRecord): void {
    this.connection
      .prepare(
        `INSERT INTO model_approvals(selection_id,approval_id,state,body,created_at,updated_at)
         VALUES(?,?,?,?,?,?)
         ON CONFLICT(selection_id) DO UPDATE SET
           approval_id=excluded.approval_id,
           state=excluded.state,
           body=excluded.body,
           updated_at=excluded.updated_at`,
      )
      .run(
        record.selectionId,
        record.approvalId,
        record.state,
        canonical(record),
        record.approvedAt,
        record.revokedAt ?? record.approvedAt,
      );
  }

  // ── Quota counting (E2-3) ──────────────────────────────────────────────────
  /** Runs created for one project on one UTC day (YYYY-MM-DD prefix). Quota counts every run
   *  attempt — a failed run consumed the budget just like a succeeded one. */
  runCountForProjectDay(projectId: string, dayPrefix: string): number {
    const row = this.connection
      .prepare(
        `SELECT COUNT(*) AS count FROM runs JOIN works ON runs.work_id=works.work_id
         WHERE works.project_id=? AND runs.created_at LIKE ?`,
      )
      .get(projectId, `${dayPrefix}%`) as { count: number };
    return Number(row.count);
  }
  /** Non-terminal runs of one project, for the concurrency quota. */
  activeRunCountForProject(projectId: string): number {
    const row = this.connection
      .prepare(
        `SELECT COUNT(*) AS count FROM runs JOIN works ON runs.work_id=works.work_id
         WHERE works.project_id=? AND runs.state IN ('QUEUED','STARTING','RUNNING')`,
      )
      .get(projectId) as { count: number };
    return Number(row.count);
  }

  // ── Model health facts ─────────────────────────────────────────────────────
  modelHealthGet(selectionId: string): ModelHealthRecord | undefined {
    const row = this.connection.prepare('SELECT * FROM model_health WHERE selection_id=?').get(selectionId) as
      | Record<string, unknown>
      | undefined;
    return row ? decodeModelHealth(row) : undefined;
  }
  modelHealthList(): ModelHealthRecord[] {
    const rows = this.connection.prepare('SELECT * FROM model_health ORDER BY selection_id').all() as Array<Record<string, unknown>>;
    return rows.map(decodeModelHealth);
  }
  modelHealthPut(record: ModelHealthRecord): void {
    this.connection
      .prepare(
        `INSERT INTO model_health(selection_id,state,reason,checked_at,catalog_digest,revision) VALUES(?,?,?,?,?,?)
         ON CONFLICT(selection_id) DO UPDATE SET
           state=excluded.state,
           reason=excluded.reason,
           checked_at=excluded.checked_at,
           catalog_digest=excluded.catalog_digest,
           revision=excluded.revision`,
      )
      .run(
        record.selectionId,
        record.state,
        record.reason ?? null,
        record.checkedAt,
        record.catalogDigest ?? null,
        record.revision,
      );
  }

  // ── Delivery reviews ───────────────────────────────────────────────────────
  reviewGet(reviewId: string): ReviewRecord | undefined {
    const row = this.connection.prepare('SELECT body FROM delivery_reviews WHERE review_id=?').get(reviewId) as
      | { body: string }
      | undefined;
    return row ? (JSON.parse(row.body) as ReviewRecord) : undefined;
  }
  reviewsForRun(runId: string): ReviewRecord[] {
    return this.connection.prepare('SELECT body FROM delivery_reviews WHERE run_id=? ORDER BY created_at').all(runId)
      .map((row) => JSON.parse(String((row as { body: string }).body)) as ReviewRecord);
  }
  openReviewForRun(runId: string): ReviewRecord | undefined {
    const row = this.connection
      .prepare("SELECT body FROM delivery_reviews WHERE run_id=? AND state='REQUESTED' ORDER BY created_at DESC LIMIT 1")
      .get(runId) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as ReviewRecord) : undefined;
  }
  /** Every open (REQUESTED) review, oldest first — the E3-4 unified-todo scan. */
  openReviews(limit = 200): ReviewRecord[] {
    return this.connection
      .prepare("SELECT body FROM delivery_reviews WHERE state='REQUESTED' ORDER BY created_at LIMIT ?")
      .all(limit)
      .map((row) => JSON.parse(String((row as { body: string }).body)) as ReviewRecord);
  }
  reviewInsert(record: ReviewRecord): void {
    this.connection
      .prepare(
        'INSERT INTO delivery_reviews(review_id,run_id,state,manifest_digest,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        record.reviewId,
        record.runId,
        record.state,
        record.deliverable?.manifestDigest ?? null,
        canonical(record),
        record.createdAt,
        record.updatedAt,
      );
  }
  /** CAS on revision so two reviewers cannot silently overwrite each other's decision. The
   *  manifest digest column follows the record body: legacy run-only records stay NULL — a
   *  decision never retrofits a manifest onto a record that has none. */
  reviewUpdate(record: ReviewRecord, expectedRevision: number): boolean {
    return this.transaction(() => {
      const current = this.reviewGet(record.reviewId);
      if (!current || current.state !== 'REQUESTED' || current.revision !== expectedRevision) return false;
      const result = this.connection
        .prepare('UPDATE delivery_reviews SET state=?, manifest_digest=?, body=?, updated_at=? WHERE review_id=?')
        .run(record.state, record.deliverable?.manifestDigest ?? null, canonical(record), record.updatedAt, record.reviewId);
      return Number(result.changes) === 1;
    });
  }

  // ── Delivery packages ──────────────────────────────────────────────────────
  /** 存量库补 version 列；列已有则不动，重复执行无副作用（建表 DDL 与阶梯版本号都不动）。 */
  private ensurePackageVersionColumn(): void {
    const columns = this.connection.prepare('PRAGMA table_info(delivery_packages)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'version')) {
      this.connection.exec('ALTER TABLE delivery_packages ADD COLUMN version INTEGER');
    }
  }
  /** 交付包的读取列：存量库还没补 version 列时用 NULL 顶替，读侧不因缺列报错。 */
  private packageVersionColumns(): string {
    const columns = this.connection.prepare('PRAGMA table_info(delivery_packages)').all() as Array<{ name: string }>;
    return columns.some((column) => column.name === 'version') ? 'body, version' : 'body, NULL AS version';
  }
  packageGet(packageId: string): DeliveryPackageRecord | undefined {
    const row = this.connection.prepare(`SELECT ${this.packageVersionColumns()} FROM delivery_packages WHERE package_id=?`).get(packageId) as
      | { body: string; version?: number | null }
      | undefined;
    return row ? decodePackageRow(row) : undefined;
  }
  packagesForWork(workId: string): DeliveryPackageRecord[] {
    return this.connection.prepare(`SELECT ${this.packageVersionColumns()} FROM delivery_packages WHERE work_id=? ORDER BY created_at DESC, package_id`)
      .all(workId)
      .map((row) => decodePackageRow(row as { body: string; version?: number | null }));
  }
  /** Packages in one state, oldest first — the E3-4 delivery-receipt todo scan. */
  packagesByState(state: DeliveryPackageRecord['state'], limit = 200): DeliveryPackageRecord[] {
    return this.connection.prepare(`SELECT ${this.packageVersionColumns()} FROM delivery_packages WHERE state=? ORDER BY created_at LIMIT ?`)
      .all(state, limit)
      .map((row) => decodePackageRow(row as { body: string; version?: number | null }));
  }
  /** 状态落在给定集合内的交付包，按 created_at 升序（与 packagesByState 同序）偏移分页；
   *  states 为空返回空数组，最多 limit 条。只读。 */
  packagesByStates(
    states: Array<DeliveryPackageRecord['state']>, offset = 0, limit = 200,
  ): DeliveryPackageRecord[] {
    if (states.length === 0) return [];
    const marks = states.map(() => '?').join(',');
    return this.connection
      .prepare(`SELECT ${this.packageVersionColumns()} FROM delivery_packages WHERE state IN (${marks}) ORDER BY created_at LIMIT ? OFFSET ?`)
      .all(...states, limit, offset)
      .map((row) => decodePackageRow(row as { body: string; version?: number | null }));
  }
  /** 绑定到给定 Run 集合的交付包（FAL-10 影响面），按 created_at 倒序；runIds 为空返回空数组。只读。 */
  packagesForRuns(runIds: readonly string[]): DeliveryPackageRecord[] {
    if (runIds.length === 0) return [];
    const marks = runIds.map(() => '?').join(',');
    return this.connection
      .prepare(`SELECT ${this.packageVersionColumns()} FROM delivery_packages WHERE run_id IN (${marks}) ORDER BY created_at DESC, package_id`)
      .all(...runIds)
      .map((row) => decodePackageRow(row as { body: string; version?: number | null }));
  }
  packageInsert(record: DeliveryPackageRecord): void {
    this.ensurePackageVersionColumn();
    this.connection
      .prepare(
        'INSERT INTO delivery_packages(package_id,work_id,run_id,app_id,state,package_digest,body,created_at,updated_at,version) VALUES(?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        record.packageId, record.workId, record.runId, record.appId, record.state,
        record.packageDigest, canonical(record), record.createdAt, record.updatedAt, record.version ?? null,
      );
  }
  /** CAS on revision so two operators cannot silently overwrite each other's delivery act. */
  packageUpdate(record: DeliveryPackageRecord, expectedRevision: number): boolean {
    return this.transaction(() => {
      this.ensurePackageVersionColumn();
      const current = this.packageGet(record.packageId);
      if (!current || current.revision !== expectedRevision) return false;
      const result = this.connection
        .prepare('UPDATE delivery_packages SET state=?, package_digest=?, body=?, updated_at=?, version=? WHERE package_id=?')
        .run(
          record.state, record.packageDigest, canonical(record), record.updatedAt,
          record.version ?? null, record.packageId,
        );
      return Number(result.changes) === 1;
    });
  }

  // ── Deterministic evaluation harness (E2-1 fallback) ──────────────────────
  evaluationSetGet(evaluationSetId: string): EvaluationSetRecord | undefined {
    const row = this.connection.prepare('SELECT body FROM evaluation_sets WHERE evaluation_set_id=?').get(evaluationSetId) as
      | { body: string }
      | undefined;
    return row ? (JSON.parse(row.body) as EvaluationSetRecord) : undefined;
  }
  evaluationSetsByApp(appId: string | undefined): EvaluationSetRecord[] {
    const rows = (appId === undefined
      ? this.connection.prepare('SELECT body FROM evaluation_sets ORDER BY created_at').all()
      : this.connection.prepare('SELECT body FROM evaluation_sets WHERE app_id=? ORDER BY created_at').all(appId)) as
      Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as EvaluationSetRecord);
  }
  evaluationSetInsert(record: EvaluationSetRecord): void {
    this.connection
      .prepare('INSERT INTO evaluation_sets(evaluation_set_id,app_id,state,body,created_at,updated_at) VALUES(?,?,?,?,?,?)')
      .run(record.evaluationSetId, record.appId, record.state, canonical(record), record.createdAt, record.updatedAt);
  }
  evaluationSetUpdate(record: EvaluationSetRecord): void {
    this.connection
      .prepare('UPDATE evaluation_sets SET state=?, body=?, updated_at=? WHERE evaluation_set_id=?')
      .run(record.state, canonical(record), record.updatedAt, record.evaluationSetId);
  }
  evaluationRunGet(evaluationRunId: string): EvaluationRunRecord | undefined {
    const row = this.connection.prepare('SELECT body FROM evaluation_runs WHERE evaluation_run_id=?').get(evaluationRunId) as
      | { body: string }
      | undefined;
    return row ? (JSON.parse(row.body) as EvaluationRunRecord) : undefined;
  }
  evaluationRunsBySet(evaluationSetId: string): EvaluationRunRecord[] {
    return this.connection
      .prepare('SELECT body FROM evaluation_runs WHERE evaluation_set_id=? ORDER BY created_at DESC, evaluation_run_id')
      .all(evaluationSetId)
      .map((row) => JSON.parse(String((row as { body: string }).body)) as EvaluationRunRecord);
  }
  evaluationRunInsert(record: EvaluationRunRecord): void {
    this.connection
      .prepare('INSERT INTO evaluation_runs(evaluation_run_id,evaluation_set_id,run_id,app_id,body,created_at) VALUES(?,?,?,?,?,?)')
      .run(record.evaluationRunId, record.evaluationSetId, record.runId, record.appId, canonical(record), record.createdAt);
  }

  // ── H03-03 项目经验账本（ProjectExperienceLedger）──────────────────────────
  /** 幂等立账：同一 (runId, inputRevision) 同体重复调用返回既有记录，不产生第二行；
   *  同键异体抛 IDEMPOTENCY_KEY_CONFLICT（409），不静默沿用首案。
   *  返回 { record, created }，created=true 表示本次新建。 */
  projectLedgerOpenIdempotent(input: {
    ledgerId: string;
    projectId: string;
    runId: string;
    inputRevision: string;
    entries: ProjectLedgerEntry[];
    createdBy: string;
    at: string;
  }): { record: ProjectLedgerRecord; created: boolean } {
    return this.transaction(() => {
      const existing = this.projectLedgerByRunRevision(input.runId, input.inputRevision);
      if (existing) {
        // 同键同体返回原引用；同键异体报冲突。entries 只在账本未被推进（OPEN/v1）时可比，
        // 推进后 entries 属账本自身演进，不算请求异体。
        const sameEntries = existing.status !== 'OPEN' || existing.version !== 1
          ? true
          : canonical(existing.entries) === canonical(input.entries);
        const sameBody = existing.ledgerId === input.ledgerId
          && existing.projectId === input.projectId
          && existing.createdBy === input.createdBy
          && sameEntries;
        if (!sameBody) throw new PlatformError('IDEMPOTENCY_KEY_CONFLICT', input.ledgerId);
        return { record: existing, created: false };
      }
      const record: ProjectLedgerRecord = {
        ledgerId: input.ledgerId,
        projectId: input.projectId,
        runId: input.runId,
        inputRevision: input.inputRevision,
        status: 'OPEN',
        version: 1,
        entries: input.entries,
        createdBy: input.createdBy,
        createdAt: input.at,
        updatedAt: input.at,
      };
      this.connection
        .prepare(
          `INSERT INTO project_experience_ledgers(ledger_id,project_id,run_id,input_revision,status,version,body,created_by,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          record.ledgerId, record.projectId, record.runId, record.inputRevision,
          record.status, record.version, encodeProjectLedger(record), record.createdBy,
          record.createdAt, record.updatedAt,
        );
      return { record, created: true };
    });
  }
  projectLedgerGet(ledgerId: string): ProjectLedgerRecord | undefined {
    const row = this.connection.prepare('SELECT * FROM project_experience_ledgers WHERE ledger_id=?').get(ledgerId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    const body = JSON.parse(String(row.body)) as Pick<ProjectLedgerRecord, 'ledgerId' | 'entries' | 'createdBy' | 'reviewedBy'>;
    return {
      ledgerId: String(row.ledger_id),
      projectId: String(row.project_id),
      runId: String(row.run_id),
      inputRevision: String(row.input_revision),
      status: String(row.status) as ProjectLedgerState,
      version: Number(row.version),
      entries: body.entries ?? [],
      createdBy: String(row.created_by),
      ...(row.reviewed_by ? { reviewedBy: String(row.reviewed_by) } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
  projectLedgerByRunRevision(runId: string, inputRevision: string): ProjectLedgerRecord | undefined {
    const row = this.connection
      .prepare('SELECT * FROM project_experience_ledgers WHERE run_id=? AND input_revision=?')
      .get(runId, inputRevision) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const body = JSON.parse(String(row.body)) as Pick<ProjectLedgerRecord, 'ledgerId' | 'entries' | 'createdBy' | 'reviewedBy'>;
    return {
      ledgerId: String(row.ledger_id),
      projectId: String(row.project_id),
      runId: String(row.run_id),
      inputRevision: String(row.input_revision),
      status: String(row.status) as ProjectLedgerState,
      version: Number(row.version),
      entries: body.entries ?? [],
      createdBy: String(row.created_by),
      ...(row.reviewed_by ? { reviewedBy: String(row.reviewed_by) } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
  projectLedgersByProject(projectId: string): ProjectLedgerRecord[] {
    const rows = this.connection
      .prepare('SELECT * FROM project_experience_ledgers WHERE project_id=? ORDER BY created_at')
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const body = JSON.parse(String(row.body)) as Pick<ProjectLedgerRecord, 'ledgerId' | 'entries' | 'createdBy' | 'reviewedBy'>;
      return {
        ledgerId: String(row.ledger_id),
        projectId: String(row.project_id),
        runId: String(row.run_id),
        inputRevision: String(row.input_revision),
        status: String(row.status) as ProjectLedgerState,
        version: Number(row.version),
        entries: body.entries ?? [],
        createdBy: String(row.created_by),
        ...(row.reviewed_by ? { reviewedBy: String(row.reviewed_by) } : {}),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      };
    });
  }
  /** CAS 推进账本状态（OPEN→SEALED→REVIEWED）。expectedVersion 不匹配返回 null。
   *  调用方须在同一事务内完成。 */
  projectLedgerAdvance(
    ledgerId: string,
    expectedVersion: number,
    next: { status: ProjectLedgerState; entries?: ProjectLedgerEntry[]; reviewedBy?: string; at: string },
  ): ProjectLedgerRecord | null {
    return this.transaction(() => {
      const current = this.projectLedgerGet(ledgerId);
      if (!current || current.version !== expectedVersion) return null;
      const updated: ProjectLedgerRecord = {
        ...current,
        status: next.status,
        version: current.version + 1,
        ...(next.entries !== undefined ? { entries: next.entries } : {}),
        ...(next.reviewedBy !== undefined ? { reviewedBy: next.reviewedBy } : {}),
        updatedAt: next.at,
      };
      const result = this.connection
        .prepare(
          `UPDATE project_experience_ledgers SET status=?, version=?, body=?, reviewed_by=?, updated_at=?
           WHERE ledger_id=? AND version=?`,
        )
        .run(
          updated.status, updated.version, encodeProjectLedger(updated),
          updated.reviewedBy ?? null, updated.updatedAt, ledgerId, expectedVersion,
        );
      if (Number(result.changes) !== 1) return null;
      return updated;
    });
  }

  // ── H03-03 学习个案（LearningEpisode）────────────────────────────────────
  /** 幂等开案：同一 (sourceEventId, contributor, projectionVersion) 同体重复投递返回既有记录；
   *  同键异体抛 IDEMPOTENCY_KEY_CONFLICT（409），不静默沿用首案。
   *  返回 { record, created }，created=true 表示本次新建。 */
  learningEpisodeOpenIdempotent(input: {
    episodeId: string;
    sourceEventId: string;
    contributor: string;
    projectionVersion: string;
    runId: string;
    pluginId: string;
    projectId?: string;
    budget: LearningEpisodeBudget;
    at: string;
  }): { record: LearningEpisodeRecord; created: boolean } {
    return this.transaction(() => {
      const existing = this.learningEpisodeByEvent(input.sourceEventId, input.contributor, input.projectionVersion);
      if (existing) {
        // 同键同体返回原引用；同键异体报冲突。budget.used 属开案后的演进，不参与比对。
        const sameBody = existing.episodeId === input.episodeId
          && existing.runId === input.runId
          && existing.pluginId === input.pluginId
          && (existing.projectId ?? null) === (input.projectId ?? null)
          && canonical({ max: existing.budget.max }) === canonical({ max: input.budget.max });
        if (!sameBody) throw new PlatformError('IDEMPOTENCY_KEY_CONFLICT', input.episodeId);
        return { record: existing, created: false };
      }
      const record: LearningEpisodeRecord = {
        episodeId: input.episodeId,
        sourceEventId: input.sourceEventId,
        contributor: input.contributor,
        projectionVersion: input.projectionVersion,
        runId: input.runId,
        pluginId: input.pluginId,
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        state: 'PENDING_ANALYSIS',
        budget: input.budget,
        claimEpoch: 0,
        createdAt: input.at,
        updatedAt: input.at,
      };
      this.connection
        .prepare(
          `INSERT INTO learning_episodes(episode_id,source_event_id,contributor,projection_version,run_id,plugin_id,project_id,state,budget,claim_epoch,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          record.episodeId, record.sourceEventId, record.contributor, record.projectionVersion,
          record.runId, record.pluginId, record.projectId ?? null, record.state,
          canonical(record.budget), record.claimEpoch, record.createdAt, record.updatedAt,
        );
      return { record, created: true };
    });
  }
  learningEpisodeGet(episodeId: string): LearningEpisodeRecord | undefined {
    const row = this.connection.prepare('SELECT * FROM learning_episodes WHERE episode_id=?').get(episodeId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.decodeLearningEpisodeRow(row) : undefined;
  }
  learningEpisodeByEvent(sourceEventId: string, contributor: string, projectionVersion: string): LearningEpisodeRecord | undefined {
    const row = this.connection
      .prepare('SELECT * FROM learning_episodes WHERE source_event_id=? AND contributor=? AND projection_version=?')
      .get(sourceEventId, contributor, projectionVersion) as Record<string, unknown> | undefined;
    return row ? this.decodeLearningEpisodeRow(row) : undefined;
  }
  learningEpisodesByProject(projectId: string): LearningEpisodeRecord[] {
    const rows = this.connection
      .prepare('SELECT * FROM learning_episodes WHERE project_id=? ORDER BY created_at')
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.decodeLearningEpisodeRow(row));
  }
  learningEpisodesByState(state: LearningEpisodeState): LearningEpisodeRecord[] {
    const rows = this.connection
      .prepare('SELECT * FROM learning_episodes WHERE state=? ORDER BY created_at')
      .all(state) as Array<Record<string, unknown>>;
    return rows.map((row) => this.decodeLearningEpisodeRow(row));
  }
  /** 回收过期租约：LEASED 且 expiresAt<=now 的个案回到 PENDING_ANALYSIS，claimEpoch 不变
   *  （fencing：旧持有者持旧 epoch 的结算仍被拒）。返回回收条数。 */
  learningEpisodeReclaimExpired(nowIso: string): number {
    const result = this.connection
      .prepare(
        `UPDATE learning_episodes SET state='PENDING_ANALYSIS', lease_holder=NULL, expires_at=NULL, updated_at=?
         WHERE state='LEASED' AND expires_at IS NOT NULL AND expires_at<=?`,
      )
      .run(nowIso, nowIso);
    return Number(result.changes);
  }
  /** CAS 领取：仅 PENDING_ANALYSIS 可被领取；分配新 claimEpoch + 租约 + 预算检查。
   *  返回 { record, claimed }，claimed=false 表示状态已变或预算耗尽（调用方据 code 区分）。 */
  learningEpisodeClaim(
    episodeId: string,
    holder: string,
    expiresAt: string,
    at: string,
    budgetCost: number,
  ): { record: LearningEpisodeRecord | null; claimed: boolean; reason?: 'LEASE_NOT_AVAILABLE' | 'BUDGET_EXHAUSTED' } {
    return this.transaction(() => {
      const current = this.learningEpisodeGet(episodeId);
      if (!current || current.state !== 'PENDING_ANALYSIS') {
        return { record: current ?? null, claimed: false, reason: 'LEASE_NOT_AVAILABLE' as const };
      }
      if (current.budget.used + budgetCost > current.budget.max) {
        return { record: current, claimed: false, reason: 'BUDGET_EXHAUSTED' as const };
      }
      const next: LearningEpisodeRecord = {
        ...current,
        state: 'LEASED',
        leaseHolder: holder,
        claimEpoch: current.claimEpoch + 1,
        expiresAt,
        budget: { ...current.budget, used: current.budget.used + budgetCost },
        updatedAt: at,
      };
      const result = this.connection
        .prepare(
          `UPDATE learning_episodes SET state=?, lease_holder=?, claim_epoch=?, expires_at=?, budget=?, updated_at=?
           WHERE episode_id=? AND state='PENDING_ANALYSIS'`,
        )
        .run(
          next.state, next.leaseHolder ?? null, next.claimEpoch, next.expiresAt ?? null,
          canonical(next.budget), next.updatedAt, episodeId,
        );
      if (Number(result.changes) !== 1) {
        return { record: this.learningEpisodeGet(episodeId) ?? null, claimed: false, reason: 'LEASE_NOT_AVAILABLE' as const };
      }
      return { record: next, claimed: true };
    });
  }
  /** CAS 推进（带 fencing token）：仅当 claimEpoch 匹配且状态为 LEASED 才生效。
   *  STALE_LEASE：epoch 不匹配（租约过期被回收后旧持有者晚到）。
   *  返回 { record, advanced }，advanced=false 表示 stale。 */
  learningEpisodeAdvance(
    episodeId: string,
    claimEpoch: number,
    next: { state: LearningEpisodeState; decisionDigest?: string; at: string },
  ): { record: LearningEpisodeRecord | null; advanced: boolean } {
    return this.transaction(() => {
      const current = this.learningEpisodeGet(episodeId);
      if (!current || current.state !== 'LEASED' || current.claimEpoch !== claimEpoch) {
        return { record: current ?? null, advanced: false };
      }
      const updated: LearningEpisodeRecord = {
        ...current,
        state: next.state,
        ...(next.decisionDigest !== undefined ? { decisionDigest: next.decisionDigest } : {}),
        ...(next.state !== 'LEASED' ? { leaseHolder: undefined, expiresAt: undefined } : {}),
        updatedAt: next.at,
      };
      const result = this.connection
        .prepare(
          `UPDATE learning_episodes SET state=?, decision_digest=?, lease_holder=?, expires_at=?, updated_at=?
           WHERE episode_id=? AND claim_epoch=? AND state='LEASED'`,
        )
        .run(
          updated.state, updated.decisionDigest ?? null,
          updated.leaseHolder ?? null, updated.expiresAt ?? null,
          updated.updatedAt, episodeId, claimEpoch,
        );
      if (Number(result.changes) !== 1) {
        return { record: this.learningEpisodeGet(episodeId) ?? null, advanced: false };
      }
      return { record: updated, advanced: true };
    });
  }
  private decodeLearningEpisodeRow(row: Record<string, unknown>): LearningEpisodeRecord {
    return {
      episodeId: String(row.episode_id),
      sourceEventId: String(row.source_event_id),
      contributor: String(row.contributor),
      projectionVersion: String(row.projection_version),
      runId: String(row.run_id),
      pluginId: String(row.plugin_id),
      ...(row.project_id ? { projectId: String(row.project_id) } : {}),
      state: String(row.state) as LearningEpisodeState,
      budget: row.budget ? JSON.parse(String(row.budget)) : { max: 0, used: 0 },
      ...(row.lease_holder ? { leaseHolder: String(row.lease_holder) } : {}),
      claimEpoch: Number(row.claim_epoch),
      ...(row.expires_at ? { expiresAt: String(row.expires_at) } : {}),
      ...(row.decision_digest ? { decisionDigest: String(row.decision_digest) } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  // ── schema v3：决策策略与决策审计（实现见 decision-store.ts）────────────────
  /** 写入一条策略并使之成为该 scope 的唯一 active：同 scope 旧 active 先置 retired（同事务）。 */
  decisionPolicyPut(record: DecisionPolicyRecord): void {
    this.transaction(() => decisionPolicyPut(this.connection, record));
  }
  decisionPolicyGetActive(scope: DecisionPolicyScope, scenarioId?: string): DecisionPolicyRecord | undefined {
    return decisionPolicyGetActive(this.connection, scope, scenarioId);
  }
  /** 追加一条决策审计事实，返回库内分配的 sequence。 */
  decisionAuditAppend(record: DecisionAuditRecord): number {
    return decisionAuditAppend(this.connection, record);
  }
  /** 读取某 Run 某动作最近一条未拒绝的决策审计（实现见 decision-store.ts）；没有返回 undefined。 */
  decisionAuditLatestForRun(runId: string, action: string): DecisionAuditRecord | undefined {
    return decisionAuditLatestForRun(this.connection, runId, action);
  }
  /** 按场景加载现行决策策略：scenario 范围 active 优先，缺省回退 global active；
   *  document 经 JSON.parse + parseDecisionPolicy 解析，任何失败抛 DECISION_POLICY_INVALID；
   *  两处都没有返回 undefined。只读。 */
  decisionPolicyForScenario(scenarioId: string): DecisionPolicy | undefined {
    const record = decisionPolicyGetActive(this.connection, 'scenario', scenarioId) ?? decisionPolicyGetActive(this.connection, 'global');
    if (!record) return undefined;
    try {
      return parseDecisionPolicy(JSON.parse(record.document));
    } catch (error) {
      throw new PlatformError('DECISION_POLICY_INVALID', error instanceof Error ? error.message : record.policyId);
    }
  }

  // ── schema v4：队形执行（实现见 formation-store.ts）────────────────────────
  /** 插入队形与其全部步骤（同事务）。 */
  formationInsert(formation: FormationRecord, steps: readonly FormationStepRecord[]): void {
    this.transaction(() => formationInsert(this.connection, formation, steps));
  }
  formationGet(formationId: string): FormationSnapshot | undefined {
    return formationGet(this.connection, formationId);
  }
  /** 某 Work 的最新一个队形；没有返回 undefined。 */
  formationLatestByWork(workId: string): FormationSnapshot | undefined {
    return formationLatestByWork(this.connection, workId);
  }
  /** 仍有至少一步未到终态的队形，按创建时间升序。 */
  formationListActive(): FormationSnapshot[] {
    return formationListActive(this.connection);
  }
  /** 认领步骤槽位：同步已有占用（RUNNING/UNKNOWN）返回 false。 */
  formationStepClaim(formationId: string, stepId: string, runId: string): boolean {
    return this.transaction(() => formationStepClaim(this.connection, formationId, stepId, runId));
  }
  /** 释放步骤槽位：runId 与占用不符不释放、返回 false。 */
  formationStepRelease(formationId: string, stepId: string, runId: string): boolean {
    return this.transaction(() => formationStepRelease(this.connection, formationId, stepId, runId));
  }
  /** 增量更新步骤字段，返回是否命中一行。 */
  formationStepUpdate(formationId: string, stepId: string, patch: FormationStepPatch): boolean {
    return formationStepUpdate(this.connection, formationId, stepId, patch);
  }
  formationStepsList(formationId: string): FormationStepRecord[] {
    return formationStepsList(this.connection, formationId);
  }
  /** 追加一次交接；(formation, from, to, revision) 重复被 UNIQUE 拒绝。 */
  formationHandoffAppend(handoff: FormationHandoffRecord): void {
    this.transaction(() => formationHandoffAppend(this.connection, handoff));
  }

  // ── schema v5：编排、自主治理与运行命令（实现见各 *-store.ts）────────────────
  /** 插入一版编排计划；主键 (plan_id, version) 重复由 UNIQUE 当场拒绝（原始 SqliteError 向上抛）。
   *  不自带事务。副作用：插一行。 */
  orchestrationPlanInsert(record: OrchestrationPlanRecord): void {
    this.transaction(() => orchestrationPlanInsert(this.connection, record));
  }
  /** 按 (plan_id, version) 取一版计划；不存在返回 undefined。只读。 */
  orchestrationPlanGet(planId: string, version: number): OrchestrationPlanRecord | undefined {
    return orchestrationPlanGet(this.connection, planId, version);
  }
  /** 某 work 当前参与调度的计划：status='ACTIVE' 中 version 最大的一条；没有返回 undefined。只读。 */
  orchestrationPlanActive(workId: string): OrchestrationPlanRecord | undefined {
    return orchestrationPlanActive(this.connection, workId);
  }
  /** 某 work 的全部计划版本，按 version 升序（同版本按 plan_id 稳定排序）；没有返回空数组。只读。 */
  orchestrationPlanList(workId: string): OrchestrationPlanRecord[] {
    return orchestrationPlanList(this.connection, workId);
  }
  /** 状态 CAS：仅当当前 status 等于 expected 时改为 status；返回是否改动一行。不自带事务。
   *  副作用：成功时改一行 status，失败时零写入。 */
  orchestrationPlanStatusSet(
    planId: string,
    version: number,
    status: OrchestrationPlanStatus,
    expected: OrchestrationPlanStatus,
  ): boolean {
    return this.transaction(() => orchestrationPlanStatusSet(this.connection, planId, version, status, expected));
  }
  /** 插入一次步骤尝试；主键 (formation_id, step_id, attempt) 重复由 UNIQUE 当场拒绝（原始
   *  SqliteError 向上抛）。不自带事务。副作用：插一行。 */
  formationAttemptInsert(record: FormationStepAttemptRecord): void {
    this.transaction(() => formationAttemptInsert(this.connection, record));
  }
  /** 结算一次尝试：只在 outcome 仍为 NULL 时写入 outcome 与 settledAt，返回是否改动一行；
   *  已结算或尝试不存在返回 false 且零写入。不自带事务。副作用：成功时改一行。 */
  formationAttemptSettle(
    formationId: string,
    stepId: string,
    attempt: number,
    outcome: FormationAttemptOutcome,
    settledAt: string,
  ): boolean {
    return this.transaction(() =>
      formationAttemptSettle(this.connection, formationId, stepId, attempt, outcome, settledAt));
  }
  /** 某队形的全部尝试，按 step_id、attempt 升序；没有返回空数组。只读。 */
  formationAttemptList(formationId: string): FormationStepAttemptRecord[] {
    return formationAttemptList(this.connection, formationId);
  }
  /** 按 run_id 索引取尝试；正常的 run 只对应一条尝试，没有返回 undefined。只读。 */
  formationAttemptByRun(runId: string): FormationStepAttemptRecord | undefined {
    return formationAttemptByRun(this.connection, runId);
  }
  /** 入队一条运行命令，初始 state=PENDING、attempts=0、claim_epoch=0，next_attempt_at 取 createdAt
   *  （新消息立即可派）。idempotency_key 已存在时不再插行、返回 DUPLICATE；message_id 主键重复
   *  仍抛原始 SqliteError。不自带事务。副作用：新键插一行，重复键零写入。 */
  runCommandEnqueue(record: RunCommandRecord): 'ENQUEUED' | 'DUPLICATE' {
    return this.transaction(() => runCommandEnqueue(this.connection, record));
  }
  /** 到期待派消息：state='PENDING' 且 next_attempt_at<=now，按 created_at 升序取前 limit 条；
   *  没有返回空数组。只读。 */
  runCommandDue(now: string, limit: number): RunCommandMessage[] {
    return runCommandDue(this.connection, now, limit);
  }
  /** 认领一条消息：仅从 PENDING 认领，成功时 attempts+1、claim_epoch+1、写 claimed_by 与
   *  claim_expires_at=now+leaseMs、state='CLAIMED'；返回认领后的消息。非 PENDING 或不存在返回
   *  undefined 且零写入。不自带事务。 */
  runCommandClaim(
    messageId: string,
    claimedBy: string,
    now: string,
    leaseMs: number,
  ): RunCommandMessage | undefined {
    return this.transaction(() => runCommandClaim(this.connection, messageId, claimedBy, now, leaseMs));
  }
  /** 确认执行完成：仅当当前 state='CLAIMED' 且 claim_epoch 与认领时一致才置 DONE 并清空认领；
   *  返回是否改动一行。epoch 过期（被回收后再认领）返回 false 且零写入。不自带事务。 */
  runCommandAck(messageId: string, claimEpoch: number): boolean {
    return this.transaction(() => runCommandAck(this.connection, messageId, claimEpoch));
  }
  /** 失败重试：仅当 CLAIMED 且 epoch 一致才处理；attempts>=maxAttempts 置 DEAD，否则回 PENDING、
   *  写 next_attempt_at 与 last_error 并清空认领。返回最终状态；围栏不符返回 false 且零写入。
   *  不自带事务。 */
  runCommandRetry(
    messageId: string,
    claimEpoch: number,
    nextAttemptAt: string,
    lastError: string,
    maxAttempts: number,
  ): 'PENDING' | 'DEAD' | false {
    return this.transaction(() =>
      runCommandRetry(this.connection, messageId, claimEpoch, nextAttemptAt, lastError, maxAttempts));
  }
  /** 回收过期认领：state='CLAIMED' 且 claim_expires_at<now 的消息回到 PENDING、清空认领，
   *  返回回收条数。不自带事务。副作用：至多改回条数行。 */
  runCommandReclaimExpired(now: string): number {
    return this.transaction(() => runCommandReclaimExpired(this.connection, now));
  }
  /** 某运行的全部命令消息，按 created_at、message_id 升序；没有返回空数组。只读。 */
  runCommandList(runId: string): RunCommandMessage[] {
    return runCommandList(this.connection, runId);
  }
  /** 某 kind 的死信消息：state='DEAD' 且 kind 相符，按更新时间升序取前 limit 条。只读。 */
  runCommandDead(kind: string, limit: number): RunCommandMessage[] {
    return runCommandDead(this.connection, kind, limit);
  }
  /** 绑定写回 Run 并补入派发消息（同一事务）：结果如实返回，语义见 run-knowledge-apply-store。 */
  runApplyKnowledgeBinding(
    runId: string,
    binding: RunKnowledgeBindingResult,
    now: string,
    enqueueDispatch: () => void,
  ): RunKnowledgeApplyResult {
    return this.transaction(() => runApplyKnowledge(this.connection, runId, binding, now, enqueueDispatch));
  }
  /** 派发意图 dispatch-<runId> 是否已存在。只读。 */
  outboxDispatchExists(runId: string): boolean {
    return outboxDispatchExists(this.connection, runId);
  }
  /** 插入一条决定包；package_id 重复由主键当场拒绝。不自带事务。副作用：插一行。 */
  decisionPackageInsert(record: DecisionPackageRecord): void {
    this.transaction(() => decisionPackageInsert(this.connection, record));
  }
  /** 按 package_id 读取一条决定包；不存在返回 undefined。只读。 */
  decisionPackageGet(packageId: string): DecisionPackageRecord | undefined {
    return decisionPackageGet(this.connection, packageId);
  }
  /** 按 package_id 整体更新 status/level/valid_until/document/updated_at；返回是否命中一行，
   *  不存在返回 false 且零写入。不自带事务。副作用：至多改一行。 */
  decisionPackageSave(record: DecisionPackageRecord): boolean {
    return this.transaction(() => decisionPackageSave(this.connection, record));
  }
  /** 列出已到期且未决（PENDING/ESCALATED）的决定包，按 valid_until 升序、package_id 稳定排序；
   *  最多 limit 条，没有返回空数组。只读。 */
  decisionPackageDue(now: string, limit: number): DecisionPackageRecord[] {
    return decisionPackageDue(this.connection, now, limit);
  }
  /** 某 Run 的全部决定包，按 created_at、package_id 升序；没有返回空数组。只读。 */
  decisionPackageListByRun(runId: string): DecisionPackageRecord[] {
    return decisionPackageListByRun(this.connection, runId);
  }
  /** 全部未决（PENDING/ESCALATED）决定包，按 created_at、package_id 升序；没有返回空数组。只读。 */
  decisionPackageListOpen(): DecisionPackageRecord[] {
    return decisionPackageListOpen(this.connection);
  }
  /** 按 run/work/status/assignee 组合筛选并分页，参数与返回原样透传模块查询。只读。 */
  decisionPackageQuery(query: DecisionPackageQuery): DecisionPackagePage {
    return decisionPackageQuery(this.connection, query);
  }
  /** 某人的未决待办（PENDING/ESCALATED 且候选含该人），参数与返回原样透传模块查询。只读。 */
  decisionPackageListForAssignee(assignee: string, limit: number, offset: number): DecisionPackagePage {
    return decisionPackageListForAssignee(this.connection, assignee, limit, offset);
  }
  /** 带比对的整体更新，参数与返回（'SAVED'）原样透传模块函数；库内行不存在或已到终态、
   *  或状态/层级已被改过时由模块函数抛 DECISION_PACKAGE_CLOSED / DECISION_PACKAGE_CHANGED。
   *  不自带事务。副作用：至多改一行。 */
  decisionPackageCompareAndSave(
    record: DecisionPackageRecord, expected: { status: DecisionPackageStatus; level: number },
  ): 'SAVED' {
    return decisionPackageCompareAndSave(this.connection, record, expected);
  }
  /** 到期候选的键集分页读取，参数与返回原样透传模块函数。只读。 */
  decisionPackageDueOpen(
    staleBefore: string, after: { updatedAt: string; packageId: string } | null, limit: number,
  ): DecisionPackageRecord[] {
    return decisionPackageDueOpen(this.connection, staleBefore, after, limit);
  }
  /** 读取全局停止状态；没有行时返回全零值（active=false、epoch=0、其余 null），不写库。只读。 */
  globalStopGet(): GlobalStopRecord {
    return globalStopGet(this.connection);
  }
  /** 对 id=1 做 UPSERT，覆盖整行状态；不自带事务。副作用：插入或覆盖一行。 */
  globalStopSet(record: GlobalStopRecord): void {
    this.transaction(() => globalStopSet(this.connection, record));
  }
  /** 追加一条审计事实，返回库内分配的 sequence；event_id 重复时 sqlite 原始错误向上抛。
   *  不自带事务。副作用：插一行并推进 AUTOINCREMENT。 */
  autonomyAuditAppend(record: AutonomyAuditRecord): number {
    return this.transaction(() => autonomyAuditAppend(this.connection, record));
  }
  /** 按 event_id 读一条审计事实；不存在返回 undefined。只读。 */
  autonomyAuditGet(eventId: string): AutonomyAuditRow | undefined {
    return autonomyAuditGet(this.connection, eventId);
  }
  /** 按可选条件（trace_id/event_type 等值、at 闭区间）列出审计事实，按 sequence 倒序，最多
   *  limit 条；没有返回空数组。只读。 */
  autonomyAuditList(query: AutonomyAuditQuery): AutonomyAuditRow[] {
    return autonomyAuditList(this.connection, query);
  }
  /** 按 launch_id 做 UPSERT，覆盖整条证据；不自带事务。副作用：插入或覆盖一行。 */
  launchExitEvidencePut(record: LaunchExitEvidenceRecord): void {
    this.transaction(() => launchExitEvidencePut(this.connection, record));
  }
  /** 按 launch_id 读取一条退出证据；不存在返回 undefined。只读。 */
  launchExitEvidenceGet(launchId: string): LaunchExitEvidenceRecord | undefined {
    return launchExitEvidenceGet(this.connection, launchId);
  }
  /** 某 Run 的全部退出证据，按 observed_at、launch_id 升序；没有返回空数组。只读。 */
  launchExitEvidenceListByRun(runId: string): LaunchExitEvidenceRecord[] {
    return launchExitEvidenceListByRun(this.connection, runId);
  }
  /** 插入一条放行回执；receipt_id 重复由主键当场拒绝。不自带事务。副作用：插一行。 */
  releaseReceiptInsert(record: ReleaseTierReceiptRecord): void {
    this.transaction(() => releaseReceiptInsert(this.connection, record));
  }
  /** 按 receipt_id 读取一条放行回执；不存在返回 undefined。只读。 */
  releaseReceiptGet(receiptId: string): ReleaseTierReceiptRecord | undefined {
    return releaseReceiptGet(this.connection, receiptId);
  }
  /** 取同一 (app_id, app_version, release_digest) 下 decided_at 最大的一条回执，时刻相同按
   *  receipt_id 倒序稳定取一条；没有返回 undefined。只读。 */
  releaseReceiptLatest(
    appId: string,
    appVersion: string,
    releaseDigest: string,
  ): ReleaseTierReceiptRecord | undefined {
    return releaseReceiptLatest(this.connection, appId, appVersion, releaseDigest);
  }
  /** 按 (work_id, source, report_id) 幂等插入一条用量报告，返回 INSERTED/SAME/CONFLICT；冲突不写
   *  第二行。副作用：可能插一行。 */
  usageReportInsert(record: UsageReportRecord): 'INSERTED' | 'SAME' | 'CONFLICT' {
    return this.transaction(() => usageReportInsert(this.connection, record));
  }
  /** 某 Work 的全部用量报告，按上报时间升序；没有返回空数组。只读。 */
  usageReportsForWork(workId: string): UsageReportRecord[] {
    return usageReportsForWork(this.connection, workId);
  }
  /** 某项目的用量报告，按接收时间倒序，最多 limit 条（缺省 500）、跳过前 offset 条；没有返回
   *  空数组。offset 让调用方能翻页读全，不被单页截断。只读。 */
  usageReportsForProject(projectId: string, limit = 500, offset = 0): UsageReportRecord[] {
    return usageReportsForProject(this.connection, projectId, limit, offset);
  }
  /** 按 handoff_id 做 UPSERT，覆盖整条交接台账行；expectedRevision 原样透传给存储层做版本校验
   *  （null 表示新建、数字表示更新，缺省时已存在的行拒绝覆盖）；自开事务。副作用：插入或覆盖一行。 */
  handoffUpsert(row: HandoffRow, expectedRevision?: number | null): void {
    this.transaction(() => handoffUpsert(this.connection, row, expectedRevision));
  }
  /** 按 handoff_id 读取一条交接台账；不存在返回 undefined。只读。 */
  handoffGet(handoffId: string): HandoffRow | undefined {
    return handoffGet(this.connection, handoffId);
  }
  /** 某 Work 的全部交接台账，按 handoff_id 升序；没有返回空数组。只读。 */
  handoffsForWork(workId: string): HandoffRow[] {
    return handoffsForWork(this.connection, workId);
  }
  /** 按 app_id 读取一份问题台账；没有行返回 undefined。只读。 */
  issueLedgerGet(appId: string): IssueLedgerRow | undefined {
    return issueLedgerGet(this.connection, appId);
  }
  /** 按 app_id 保存整份问题台账并返回新修订号：expectedRevision 为 null 表示新建，否则要求当前
   *  修订号相等后加一，不符抛 ISSUE_LEDGER_REVISION_STALE 且零写入。副作用：插入或覆盖一行。 */
  issueLedgerSave(
    appId: string,
    ledger: IssueLedgerRow['ledger'],
    expectedRevision: number | null,
    now: string,
  ): number {
    return this.transaction(() => issueLedgerSave(this.connection, appId, ledger, expectedRevision, now));
  }
  /** 按 set_id 读一套评测集；不存在返回 undefined。只读。 */
  roleEvaluationSetGetById(setId: string): RoleEvaluationSetRecord | undefined {
    return roleEvaluationSetGetById(this.connection, setId);
  }
  /** 按角色 + 场景读一套评测集；不存在返回 undefined。只读。 */
  roleEvaluationSetGetByRoleScenario(roleId: string, scenarioId: string): RoleEvaluationSetRecord | undefined {
    return roleEvaluationSetGetByRoleScenario(this.connection, roleId, scenarioId);
  }
  /** 插入一套评测集；set_id 或角色 + 场景重复由唯一约束当场拒绝。不自带事务。副作用：插一行。 */
  roleEvaluationSetInsert(record: RoleEvaluationSetRecord): void {
    this.transaction(() => roleEvaluationSetInsert(this.connection, record));
  }
  /** 整体更新一套评测集并返回新修订号；修订号不符抛 ROLE_EVALUATION_REVISION_STALE 且零写入。 */
  roleEvaluationSetUpdate(record: RoleEvaluationSetRecord, expectedRevision: number): number {
    return this.transaction(() => roleEvaluationSetUpdate(this.connection, record, expectedRevision));
  }
  /** 把评测集标记为 LOCKED，不动 revision；修订号不符抛 ROLE_EVALUATION_REVISION_STALE 且零写入。 */
  roleEvaluationSetMarkLocked(record: RoleEvaluationSetRecord, expectedRevision: number): void {
    this.transaction(() => roleEvaluationSetMarkLocked(this.connection, record, expectedRevision));
  }
  /** 列出评测集，可按 roleId / scenarioId 过滤；没有返回空数组。只读。 */
  roleEvaluationSetList(filter: { roleId?: string; scenarioId?: string } = {}): RoleEvaluationSetRecord[] {
    return roleEvaluationSetList(this.connection, filter);
  }
  /** 插入一条评测运行记录；run_id 重复由唯一约束当场拒绝。不自带事务。副作用：插一行。 */
  roleEvaluationRunInsert(record: RoleEvaluationRunRecord): void {
    this.transaction(() => roleEvaluationRunInsert(this.connection, record));
  }
  /** 某套评测集的全部运行记录，按落库序号升序；没有返回空数组。只读。 */
  roleEvaluationRunListFor(setId: string): RoleEvaluationRunRecord[] {
    return roleEvaluationRunListFor(this.connection, setId);
  }
  /** 插入一条工作评论，返回含工作内序号的记录；comment_id 重复抛 WORK_COMMENT_ALREADY_EXISTS。
   *  模块自带事务，此处不再套一层。副作用：插一行。 */
  workCommentInsert(input: WorkCommentInsertInput): WorkCommentRecord {
    return workCommentInsert(this.connection, input);
  }
  /** 某工作的评论，按 seq 升序分页（缺省 limit 100、offset 0）；没有返回空数组。只读。 */
  workCommentsForWork(workId: string, limit = 100, offset = 0): WorkCommentPage {
    return workCommentListForWork(this.connection, workId, limit, offset);
  }
  /** 读已安装的恢复栅栏；从未装过返回 undefined。只读。 */
  recoveryFenceRead(): RecoveryFenceState | undefined {
    return readRecoveryFence(this.connection);
  }
  /** 读已安装代次；没有栅栏行视为第 0 代。只读。 */
  recoveryEpochCurrent(): number {
    return recoveryEpochOf(this.connection);
  }
  /** 安装栅栏并返回安装报告；代次倒退抛 RECOVERY_EPOCH_REGRESSED。不自带事务（模块内部用保存点）。 */
  recoveryFenceInstall(input: FenceInstallInput): FenceInstallReport {
    return installRecoveryFence(this.connection, input);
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
  auditRowsForTarget: PlatformStore['auditRowsForTarget'];
  autonomyAuditAppend: PlatformStore['autonomyAuditAppend'];
  baselineInsert: PlatformStore['baselineInsert'];
  baselineLatestRevision: PlatformStore['baselineLatestRevision'];
  baselinesForWork: PlatformStore['baselinesForWork'];
  bindingForSession: PlatformStore['bindingForSession'];
  bindingInsert: PlatformStore['bindingInsert'];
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
  packageGet: PlatformStore['packageGet'];
  packageInsert: PlatformStore['packageInsert'];
  packageUpdate: PlatformStore['packageUpdate'];
  packagesByState: PlatformStore['packagesByState'];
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
  recoveryFenceRead: PlatformStore['recoveryFenceRead'];
  releaseWithdrawalGet: PlatformStore['releaseWithdrawalGet'];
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
