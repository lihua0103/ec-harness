/** Same-origin HTTP client for the platform control plane (T02/T06/T07).
 *
 *  The browser half talks only to `/api/*` on its own origin; the deployment's identity-aware
 *  proxy authenticates the request, so no token or actor travels in the URL or body. A failed
 *  response surfaces the control plane's own public code instead of being collapsed to "unknown".
 */
import { parseWorkContext, type WorkContext } from './work-context.js';
import type { PlanActivityInput } from './view-models/plan-activity.js';
import type { ComputeReassignInput, ReassignChange, ReassignOutcome } from './view-models/plan-reassign.js';
import type { CoverageMatrixInput } from './view-models/coverage-matrix.js';
import type { ProjectProfileInput } from './view-models/project-profile-panel.js';
import type { WorkbenchIssue } from './view-models/issues.js';
import type { KnowledgeCitationInput } from './view-models/knowledge-citation.js';
import type { ModelRouteFacts } from './view-models/model-route.js';
import type { CollabViewLike } from './client/collaboration/collab-copy.js';

/** KNW-17 知识引用展示项：四要素字段恒在，缺失为 null，unknown 标记是否有要素缺失。 */
export interface KnowledgeCitationDisplayItem {
  readonly validationReceiptId?: string;
  readonly lastValidationAttempt?: { id: string; scope: string; passed: boolean; at?: string };
  readonly source: string | null;
  readonly applicability: string | null;
  readonly counterExamples: readonly string[] | null;
  readonly validationScope: string | null;
  readonly unknown: boolean;
}

/** 队形步骤种类：与控制面 formation-executor 的同构取值。 */
export type FormationStepKind = 'lead' | 'contribution' | 'integration' | 'review';

/** 队形步骤状态：与控制面 formation-executor 的同构取值。 */
export type FormationStepState =
  | 'PENDING' | 'RUNNING' | 'UNKNOWN' | 'DONE' | 'FAILED' | 'CANCELLED' | 'SKIPPED' | 'DEGRADED';

/** 队形步骤视图：`toFormationView` 输出的同构只读形状。
 *  工作台 `src/view-models/formation-view.ts` 尚未落地，客户端先在此声明消费合同。 */
export interface FormationStepView {
  readonly stepId: string;
  readonly roleId: string;
  readonly kind: FormationStepKind;
  readonly dependsOn: readonly string[];
  readonly state: FormationStepState;
  readonly activeRunId: string | null;
  readonly attempts: number;
  readonly outputRevision: string | null;
  readonly inputRevision: string | null;
  readonly degradedTo: string | null;
  /** 服务端补齐的该步最近一次运行（control service.formationViewWithStepRuns）；真实响应字段。 */
  readonly runId?: string | null;
  /** 该步最近一次运行的 snapshot.reason 原文（如 SUBJECT_DATA_BLOCKED）；缺省 null。 */
  readonly lastReason?: string | null;
}

/** 一条降级记录：哪个步骤由哪个角色补位、缺岗是否已标注。 */
export interface FormationDegradationRecord {
  readonly stepId: string;
  readonly fromRoleId: string;
  readonly degradedTo: string;
  readonly vacancyNoted: boolean;
}

/** 一条 UNKNOWN 步骤的裁定记录：按证据收口为 FAILED 或 DONE。 */
export interface FormationResolutionRecord {
  readonly stepId: string;
  readonly disposition: 'FAILED' | 'DONE';
  readonly evidenceRef: string;
}

/** 队形视图：`toFormationView` 输出的同构只读形状（步骤按 stepId 排序）。 */
export interface FormationView {
  readonly scenarioId: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly maxConcurrency: number;
  readonly degradable: readonly (readonly [string, string])[];
  readonly cancelRequested: boolean;
  readonly steps: readonly FormationStepView[];
  readonly degradations: readonly FormationDegradationRecord[];
  readonly resolutions: readonly FormationResolutionRecord[];
}

export interface WorkbenchItem {
  workId: string;
  title: string;
  projectId: string;
  appId: string;
  appVersion: string;
  state: 'ACTIVE' | 'ARCHIVED';
  /** The employee's recorded goal sentence (workbench bootstrap/list carry it verbatim). */
  goal?: string;
  updatedAt?: string;
  /** Optional delivery batch label; absent when the Work was not created inside a batch. */
  batch?: string;
  /** Optimistic-concurrency revision; absent when this read did not report one (never assumed 0). */
  revision?: number;
  /** Assigned owner id; `null` is an explicit "unassigned", absent means the read omitted it. */
  assignee?: string | null;
}

/** One comment on a Work. `editedAt` / `withdrawnAt` are recorded facts; a withdrawn comment stays
 *  readable (the panel fades it) instead of disappearing from the history. */
export interface WorkCommentView {
  commentId: string;
  workId: string;
  authorId: string;
  text: string;
  createdAt: string;
  editedAt?: string;
  withdrawnAt?: string;
}

/** Sharing scope of a Work: `private` (owner only), `project` or `team`. */
export type WorkShareScope = 'private' | 'project' | 'team';

/** The Work's sharing scope as the collaboration panel reads it. */
export interface WorkShareView {
  workId: string;
  scope: WorkShareScope;
}

/** The model route frozen into a run at creation (control-plane ModelConfigSnapshot subset). */
export interface RunModelSnapshot {
  selectionId: string;
  provider: string;
  model: string;
}

/** The execution-domain conversation a run is anchored to (control-plane contract). */
export interface RunAnchor {
  workId: string;
  bindingId: string;
  sessionId: string;
  source: 'page' | 'chat';
  submissionId?: string;
  anchoredAt: string;
}

export interface RunSummary {
  runId: string;
  workId: string | null;
  appId: string;
  appVersion: string;
  createdAt: string;
  snapshot?: { state?: string; revision?: number; reason?: string; cancelRequested?: boolean };
  model?: RunModelSnapshot | null;
  sessionId?: string | null;
  anchor?: RunAnchor | null;
  /** GET /works/:id/runs 原样携带的可信服务端上下文（control http.ts 不剥 context）；
   *  队形步骤运行的 context.formation 是创建时冻结的步骤身份（FormationStepIdentity）。
   *  自动关联据此识别 lead 主运行；普通运行/旧响应缺省，绝不造假。 */
  context?: {
    formation?: { formationId?: string; stepId?: string; roleId?: string; attempt?: number } | null;
  } | null;
}

export type RunConversationItemKind = 'input' | 'status' | 'step' | 'activity' | 'result' | 'failure' | 'artifact';

/** One artifact carried by a run conversation item. Training-derived outputs stay candidates
 *  until accepted; the view must never present them as effective. */
export interface RunConversationArtifact {
  name?: string;
  digest?: string;
  bytes?: number;
  mediaType?: string;
  sealedAt?: string;
  candidate?: boolean;
  state?: string;
}

export interface RunConversationItem {
  seq: number;
  kind: RunConversationItemKind;
  roleId?: string;
  stepId?: string;
  status?: string;
  text?: string;
  errorCode?: string;
  artifact?: RunConversationArtifact;
}

/** `GET /api/works/:workId/runs/:runId/conversation` — the durable run conversation projection.
 *  A run without an anchor returns anchor: null; its items remain available (read-only fallback). */
export interface RunConversation {
  workId: string;
  runId: string;
  anchor: RunAnchor | null;
  items: RunConversationItem[];
}

/** Unified createRun request (page launch and chat follow-up). */
export interface CreateRunInput {
  input: unknown;
  modelSelectionId?: string;
  /** 发起来源事实（CR-04）：只声明 page/chat，客户端不再发送续跑血缘字段。 */
  source?: 'page' | 'chat';
}

export interface ArtifactItem {
  name: string;
  digest: string;
  bytes: number;
  mediaType?: string;
  sealedAt?: string;
  createdAt?: string;
}

/** One live assistant message observed through public SDK notifications while a run executed.
 *  These are projections: the control plane keeps them only for the current attempt and they
 *  are absent after a control-plane restart. */
export interface RunActivity {
  kind: 'text' | 'reasoning' | 'tool-call' | 'tool-result' | 'status';
  text: string;
  detail?: string;
  createdAt: string;
}

/** One deterministic check result (E2-1): recomputable from run records, no expert judgement. */
export interface EvaluationRunItem {
  evaluationRunId: string;
  evaluationSetId: string;
  runId: string;
  state: 'COMPLETED';
  results: Array<{ entryId: string; label: string; check: { kind: string }; pass: boolean; detail: string }>;
  passed: number;
  failed: number;
  createdAt: string;
}

/** The transcript-shaped slice of one run record: last root-session assistant text plus the
 *  observed activity window. Never a fabricated summary — absent fields stay absent. */
export interface RunDetail {
  result: { finalResponse: string; sessionId?: string; at: string } | null;
  /** The run's conversation anchor (new contract) and the anchored session id when recorded. */
  anchor?: RunAnchor | null;
  sessionId?: string | null;
  activities?: RunActivity[];
  /** KA11/M1-03：Run 创建时绑定的知识快照；未绑定时缺省，工作台据此如实显示“未绑定”。 */
  knowledge?: RunKnowledgeBinding;
  /** WB-08：控制面带出的运行目录事实（工作/执行/输出目录）；仅作展示引用，不作授权依据。 */
  workspace?: { directory: string; executionDirectory?: string; outputDirectory?: string };
  /** WB-08：run 级执行环境事实（节点/位置/工作目录/资料引用/输出路径）；仅展示引用。
   *  位置是执行主机实际路径，输出路径含该 Run 自己的子目录；缺工作空间时为 null。 */
  environment?: {
    node: string;
    location: string | null;
    workDirectory: string | null;
    materialReferences: string[];
    outputPath: string | null;
  };
}

/** WB-08 `GET /api/execution-environment` 的执行环境事实；控制面未提供该路由时读取为 null。
 *  字段只是展示引用，不作授权依据。 */
export interface ExecutionEnvironmentFacts {
  node?: string;
  executionDirectory?: string;
  isolation?: string;
}

/** I18-02 `GET /api/knowledge/releases?pluginId=` 的发布驻留事实；路由未提供时读取为 null。 */
export interface KnowledgeReleaseResidency {
  pluginId?: string;
  region?: string;
  releaseRevision?: number;
  residency?: string;
}

/** I18-02 区域端点的当前区域与跨区消费状态；路由未提供时读取为 null。 */
export interface RegionResidencyFacts {
  region?: string;
  crossRegionConsumption?: string;
}

/** The read-only knowledge snapshot a run was created with (never a live lookup).
 *  LearningBinding（开发设计 §4）：release 为发布清单指针引用；preferences 为本人偏好的受限引用
 *  （只有键与修订）——私有偏好值永不进入共享运行记录。 */
export interface RunKnowledgeBinding {
  snapshotDigest: string;
  total: number;
  pluginId: string;
  projectId?: string;
  boundAt: string;
  records?: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
  release?: { releaseId: string; version: number; manifestDigest: string };
  preferences?: Array<{ key: string; pluginKey: string; revision: number }>;
}

/** L2 个人记忆（我的习惯）：服务端按主体持久化的类型化偏好。值是封闭注册表的标量。 */
export interface PersonalPreferenceItem {
  orgId?: string;
  region?: string;
  pluginKey: string;
  key: string;
  revision: number;
  value: string | boolean | null;
  state: 'ACTIVE' | 'PAUSED';
  updatedAt: string;
}

export interface InputCommitItem {
  commitId: string;
  runId: string;
  sequence: number;
  contentDigest: string;
  state: 'PENDING' | 'CONSUMED' | 'UNKNOWN' | 'NOT_SENT' | 'DEFERRED';
  createdAt: string;
}

export interface InputBaselineItem {
  baselineId: string;
  workId: string;
  revision: number;
  sourceRef: string;
  digest: string;
  createdBy: string;
  createdAt: string;
}

/** One delivery package (E1-3): a frozen manifest of a run's sealed artifacts plus the review
 *  snapshot taken at seal time. 封存(SEAL) ≠ 交付(DELIVER) ≠ 接收(RECEIVED) are three separate,
 *  separately audited facts; WITHDRAWN and SUPERSEDED are explicit operator acts, never silent. */
export interface DeliveryPackageItem {
  packageId: string;
  workId: string;
  runId: string;
  state: 'SEALED' | 'DELIVERED' | 'RECEIVED' | 'WITHDRAWN' | 'SUPERSEDED';
  manifest: {
    runId: string;
    appId: string;
    appVersion: string;
    artifacts: Array<{ name: string; digest: string; bytes: number }>;
    review: { reviewId: string; state: ReviewItem['state']; updatedAt: string } | null;
  };
  packageDigest: string;
  note?: string;
  deliveredAt?: string;
  deliveredNote?: string;
  receivedAt?: string;
  receivedNote?: string;
  withdrawnAt?: string;
  withdrawReason?: string;
  supersededBy?: string;
  sealedBy: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** 交付事实四轴：知识状态、受众发布、QC/UAT、临床批准；四轴各自保存，互不推导。 */
export type DeliveryFactAxis = 'knowledgeState' | 'audienceRelease' | 'qcUat' | 'clinicalApproval';

/** 批准受众轴：是否已向受众发布，修订号可缺。 */
export interface AudienceReleaseFactView {
  released: boolean;
  revision?: number;
}

/** 四轴事实的裸投影：每一轴都可缺，缺就如实缺，不携带任何总体结论。 */
export interface DeliveryFactsView {
  knowledgeState?: 'CANDIDATE' | 'ACTIVE' | 'CONFLICT' | 'SUPERSEDED' | 'REVOKED';
  audienceRelease?: AudienceReleaseFactView;
  qcUat?: 'NOT_RUN' | 'PASSED' | 'FAILED';
  clinicalApproval?: 'NOT_SUBMITTED' | 'APPROVED' | 'REJECTED';
}

/** 逐轴完备性：各轴是否有值，不含总体结论。 */
export interface DeliveryFactsCompletenessView {
  knowledgeState: boolean;
  audienceRelease: boolean;
  qcUat: boolean;
  clinicalApproval: boolean;
}

/** 一条轴上的登记记录（谁在何时记下了什么）。 */
export interface DeliveryFactRecordView {
  axis: DeliveryFactAxis;
  state: string;
  detail?: string;
  recordedBy: string;
  recordedAt: string;
}

/** `GET /api/delivery-packages/:id/facts` 的裸响应：事实、逐轴完备性与登记记录。 */
export interface DeliveryPackageFactsView {
  packageId: string;
  facts: DeliveryFactsView;
  completeness: DeliveryFactsCompletenessView;
  records: DeliveryFactRecordView[];
}

/** 缺陷引用（DLV-05）：程序、规则、环境版本三类，可任缺；三类全空控制面按无效缺陷拒绝。 */
export interface RecallDefectRef {
  programRef?: string;
  ruleRefs?: string[];
  environmentVersion?: string;
}

/** 一个受影响交付物：matchedBy 记命中的缺陷引用；runId 缺失如实为 null。 */
export interface ImpactedDeliveryView {
  deliveryId: string;
  runId: string | null;
  recipients: string[];
  matchedBy: string[];
  alreadyWithdrawn: boolean;
}

/** `POST /api/recalls/impact` 的响应：受影响交付、Run、接收对象，以及证据不足（unknown）
 *  与受影响但接收对象未登记（unaddressed）的交付 id 清单。 */
export interface RecallImpactView {
  defectKey: string;
  impacted: ImpactedDeliveryView[];
  impactedRuns: string[];
  recipients: string[];
  unknown: string[];
  unaddressed: string[];
}

/** I18-02：区域驻留计划——五类处理面（deployment/backup/log/index/model-processing）的
 *  允许落位区域，加 KNW-25 获准副本区域清单。 */
export interface RegionResidencyPlanView {
  surfaces: Record<string, string[]>;
  approvedCopyRegions: string[];
}

/** 一条取证记录：某区域某处理面的允许落位集合与本区自洽性（不自洽即计划矛盾）。 */
export interface RegionResidencyEvidenceItemView {
  region: string;
  surface: string;
  allowedRegions: string[];
  selfCompliant: boolean;
}

/** 抽检样本的状态：待裁决、裁决为正确、裁决为误判；裁决由控制面记录，工作台只读。 */
export type SpotCheckState = 'PENDING' | 'CORRECT' | 'MISJUDGED';

/** 抽检样本的来源：决定审计、决定包、自动处置。 */
export type SpotCheckSourceKind = 'DECISION_AUDIT' | 'DECISION_PACKAGE' | 'AUTO_DISPOSITION';

/** 抽检触发原因：随机抽样、高批准率、短审阅、异常处置。 */
export type SpotCheckReason = 'RANDOM' | 'HIGH_APPROVAL_RATE' | 'SHORT_REVIEW' | 'ABNORMAL_DISPOSITION';

/** 一条抽检样本的裸投影：未裁决时裁决字段为空，工作台不补默认值。 */
export interface SpotCheckView {
  sampleId: string;
  sourceKind: SpotCheckSourceKind;
  sourceRef: string;
  subject: string;
  level: string;
  reason: SpotCheckReason;
  status: SpotCheckState;
  verdictBy?: string;
  verdictAt?: string;
  verdictNote?: string;
  sampledAt: string;
  appliedAt?: string;
}

/** 一个样本的影响范围：受影响的运行与交付包；state 原样展示，不合成结论。 */
export interface SpotCheckAffectedView {
  runs: Array<{ runId: string; workId: string | null; state: string }>;
  packages: Array<{ packageId: string; workId: string | null; state: string }>;
}

/** One app-contributed result fact with a stable business key (E1-4). */
export interface FindingItem {
  key: string;
  kind: string;
  severity?: 'info' | 'warning' | 'error';
  summary?: string;
  fields?: Record<string, string | number | boolean>;
}

/** Key-aligned finding diff between two runs (E1-4). Different apps or app versions answer
 *  `comparable: false` — the platform declares that instead of guessing an alignment. */
export interface FindingsDiff {
  comparable: boolean;
  reason?: string;
  appId?: string;
  fromRunId: string;
  toRunId: string;
  kinds?: Array<{
    kind: string;
    added: number;
    resolved: number;
    changed: number;
    unchanged: number;
    items: Array<{ key: string; state: 'added' | 'resolved' | 'changed' | 'unchanged'; before?: FindingItem; after?: FindingItem }>;
  }>;
}

/** Declarative result view (E1-5) contributed by the app descriptor; the platform renders it
 *  generically and never branches on which application it is. */
export interface ResultViewDecl {
  viewId: string;
  title: string;
  kind: 'table' | 'metrics';
  findingKind: string;
  columns?: Array<{ field: string; label: string }>;
  metrics?: Array<{ field: string; label: string; unit?: string; stat: 'count' | 'sum' | 'avg' }>;
}

/** One durable audit entry; the export adds the SHA-256 chain links (prevDigest/digest) per line. */
export interface AuditEntryItem {
  sequence: number;
  actor: string;
  action: string;
  target: string;
  details?: unknown;
  createdAt: string;
  correlationId?: string;
  prevDigest?: string;
  digest?: string;
}

export interface AuditExportResult {
  entries: AuditEntryItem[];
  headDigest: string;
  lastSequence: number;
  count: number;
}

/** One durable run-ledger event (state transition), distinct from the live activity window. */
export interface RunEventItem {
  sequence: number;
  revision: number;
  event: { type: string; [key: string]: unknown };
  actor: string;
  createdAt: string;
}

export interface Page<T> {
  total: number;
  items: T[];
}

/** One platform model-catalog entry, as the control plane publishes it (never a free-form id). */
export interface ModelEntry {
  selectionId: string;
  provider: string;
  model: string;
  displayName?: string;
  description?: string;
  enabled: boolean;
  available?: boolean;
  unavailableReason?: string | null;
  capabilities?: { contextWindow?: number; modalities?: string[]; reasoning?: string };
}

export interface ModelCatalog {
  catalogId: string;
  catalogDigest?: string;
  runtimeBundleDigest: string;
  defaultSelectionId: string | null;
  entries: ModelEntry[];
}

/** Saved default model preference of the authenticated employee. */
export interface ModelPreference {
  selectionId: string | null;
  updatedAt: string | null;
  state: 'none' | 'available' | 'unavailable' | 'unknown';
  entry?: ModelEntry | null;
  reason?: string;
}

/** 平台提交的一条完整模型路由（协议/端点/凭据引用名/模型清单）。 */
export interface ModelRouteDraft {
  provider: string;
  displayName: string;
  api?: string;
  baseURL?: string;
  apiKeyEnv?: string;
  models: Array<{
    id: string;
    name?: string;
    contextWindow?: number;
    maxTokens?: number;
    modalities?: string[];
  }>;
}

/** 保存模型路由的结果。 */
export interface ModelRouteSaveResult {
  providers: string[];
  unmappable: string[];
  invalidModels: string[];
  catalogEntries: number;
}

/** 宿主默认模型同步结果（见 `model-route-host.ts` 的 HostDefaultSyncResult）。 */
export interface HostDefaultSyncResult {
  synced: boolean;
  reason?: string;
  /** 实际写入宿主的 provider 路由键（自愈时与目录条目不同）。 */
  provider?: string;
  model?: string;
  /** provider 是否由目录条目被纠正为宿主真实路由键。 */
  corrected?: boolean;
  /** 纠正/说明文字（已注册 provider 等），供界面直接展示。 */
  note?: string;
}

export interface WorkspaceItem {
  workspaceId: string;
  projectId: string;
  name: string;
  directory: string;
  executionDirectory?: string;
  outputDirectory?: string;
}

/** One execution domain as the control plane publishes it (metadata only, never a proxy address). */
export interface ExecutionDomainItem {
  domainId: string;
  owner?: string;
  kind: 'local' | 'hosted';
  state: 'HEALTHY' | 'DEGRADED' | 'UNKNOWN';
  revision?: number;
}

/** One Work↔Session association; a Work keeps exactly one `primary`. */
export interface WorkSessionBindingItem {
  bindingId: string;
  workId: string;
  domainId: string;
  sessionId: string;
  workspaceId?: string;
  releaseDigest: string;
  relation: 'primary' | 'fork' | 'reopened';
  revision: number;
  createdBy?: string;
  createdAt?: string;
}

export interface WorkDraft {
  workId: string;
  text: string;
  revision: number;
  updatedAt?: string;
}

export interface InteractionItem {
  interactionId: string;
  runId: string;
  sessionId: string;
  requestId: string;
  kind: 'user-question';
  body: {
    questions?: Array<{
      id: string;
      question: string;
      detail?: string;
      options?: Array<{ label: string; description?: string } | string>;
      multiSelect?: boolean;
    }>;
  };
  state: 'PENDING' | 'ANSWERED' | 'CANCELLED' | 'EXPIRED';
  createdAt: string;
  resolvedAt?: string;
  answer?: unknown;
}

/** One business review of one succeeded execution. Technical success, sealed artifacts and this
 *  review are independent facts. A bound record additionally carries the server-frozen deliverable
 *  manifest (W4/R5): decisions must echo `deliverable.manifestDigest`, so an approval can never
 *  silently migrate to a different deliverable. Records without `deliverable` are legacy
 *  run-only reviews — they stay decidable by revision alone and are labelled as unbound. */
export interface ReviewItem {
  reviewId: string;
  runId: string;
  state: 'REQUESTED' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED';
  requestedBy: string;
  reviewer?: string;
  note?: string;
  deliverable?: {
    manifestDigest: string;
    manifest: { runId: string; artifacts: Array<{ name: string; digest: string; bytes: number }> };
  };
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** H03-04 审核面候选（只读）：candidateId、revision、生命周期与技术验证回执结局。前端只做只读
 *  展示与发送操作者验收命令，不提供模型可自批的激活入口。 */
export interface KnowledgeReviewCandidate {
  candidateId: string;
  revision: number;
  lifecycle: 'CANDIDATE' | 'VALIDATED' | 'ACTIVE';
  /** 服务端记录的创建时间；用于区分既有条目与本轮新增候选。 */
  createdAt?: string;
  /** 来源插件 / 项目；历史记录可能未携带。 */
  pluginId?: string;
  projectId?: string;
  clinicalRoleId?: string;
  contentDigest?: string;
  runId?: string;
  validation?: {
    outcome: 'PASSED' | 'FAILED' | 'UNKNOWN' | 'STALE';
    requestId?: string;
    receiptDigest?: string;
    candidateDigest?: string;
    expiresAt?: string;
  };
  /** U-05：来源学习个案（候选经 captureSafeAbstract 落库时携带）。 */
  sourceCaseId?: string;
  /** U-05：合成用例（提案 JSON 持久化；历史记录可能未携带）。 */
  syntheticCases?: Array<{ input: string; expected: string }>;
  /** U-05：卫生检查类别计数（不含命中原文）。 */
  hygiene?: Partial<Record<'LOCAL_PATH' | 'UNC_PATH' | 'EMAIL' | 'PHONE' | 'ID_NUMBER' | 'PROJECT_CODE', number>>;
  /** U-05：候选所在发布清单状态与指针版本；未发布时缺省。 */
  release?: {
    releaseId: string;
    pointerVersion: number;
    state: 'CURRENT' | 'WITHDRAWN';
    withdrawnReason?: string;
  };
  /** U-05：已应用验证回执（验收回执可读/可导出）。 */
  receipts?: KnowledgeReviewReceipt[];
  /** U-05：操作者验收事件。 */
  acceptedEvents?: KnowledgeReviewAcceptedEvent[];
  /** KG5 r1：暂隔记录版本（CAS 用）；缺省 = 该行不可暂隔/恢复操作（不猜）。 */
  holdVersion?: number;
  /** KG5 r1：当前是否处于暂隔（隔离）态；与 holdVersion 同时明确返回才可操作。 */
  held?: boolean;
}

/** KG5 r1 候选暂隔/恢复理由枚举：暂隔四类证据理由；恢复固定 RELEASE_HOLD。 */
export type KnowledgeReviewHoldReasonCode =
  | 'TEST_ARTIFACT'
  | 'EMPTY_PAYLOAD'
  | 'VERIFIED_DUPLICATE'
  | 'DISPROVED'
  | 'RELEASE_HOLD';

/** KG5 r1 暂隔/恢复命令回执：held = 服务端确认后的暂隔态；version = 写入后的记录版本；
 *  changed = false 表示幂等防重复（无实际变更），不是失败。 */
export interface KnowledgeReviewHoldResult {
  held: boolean;
  version: number;
  changed: boolean;
}

/** KG5 r1 审核页独立盘点摘要：全部为服务端计算的非负整数统计。三类修订计数
 *  （nonCard / incompleteCard / unparseable）各自独立列出、均不代表无效，不得合并为无效。 */
export interface KnowledgeReviewInventorySummary {
  totalRevisions: number;
  distinctItems: number;
  latestRevisions: number;
  historyRevisions: number;
  byState: { ACTIVE: number; CANDIDATE: number; REVOKED: number; SUPERSEDED: number; CONFLICT: number };
  /** 非卡修订（与不完整卡、不可解析修订三类独立，不代表无效）。 */
  nonCardRevisions: number;
  /** 适用信息不完整卡修订（独立类别，不代表无效）。 */
  incompleteCardRevisions: number;
  /** 不可解析修订（独立类别，不代表无效）。 */
  unparseableRevisions: number;
  heldCandidates: number;
}

/** U-05 一条已应用验证回执（只含标识与结局，不含受限正文）。 */
export interface KnowledgeReviewReceipt {
  receiptDigest: string;
  requestId: string;
  pluginId: string;
  revision: number;
  outcome: string;
  appliedAt: string;
}

/** U-05 一次操作者验收事件（验收人 + 回执摘要）。 */
export interface KnowledgeReviewAcceptedEvent {
  acceptedBy: string;
  receiptDigests: string[];
  at: string;
}

/** KNW-10 验证镜头回流的结构化发现（与知识包 LensFinding 镜像）：只含公开定位与描述，
 *  绝不携带受限细节与主体归属。字段名与可选性以知识包为准。 */
export interface KnowledgeLensFinding {
  knowledgeId: string;
  revision: number;
  locator: string;
  description: string;
}

/** KNW-10 一次验证镜头读取的留痕证据（与知识包 LensReadEvidence 镜像）：谁在何时经哪个
 *  通道读哪条修订、结果与拒绝码。 */
export interface KnowledgeLensEvidence {
  knowledgeId: string;
  revision: number;
  viewerSubject: string;
  viewerRole: string;
  channel: 'validation-lens' | 'production-search' | 'production-prompt' | 'export' | 'derived-summary';
  allowed: boolean;
  code?: string;
  at: string;
}

/** KNW-10 具名证据验收的一次读取结果（控制面合同 `POST /api/knowledge/lens/read`）：
 *  成功 200 时总是带 evidence；allowed=false 时镜头拒绝码记在 evidence.code，界面只按
 *  evidence 渲染。临床方法仅在具名复核获准后返回。 */
export interface KnowledgeLensReadResult {
  reviewDetail?: { method: string; contentDigest: string };
  finding: KnowledgeLensFinding;
  evidence: KnowledgeLensEvidence;
}

/** One creatable release in a project's approved catalog (W2/R2): a bounded summary the control
 *  plane only returns when this release is the app's ACTIVE default pointer and passes the policy
 *  and approval gates. Never carries the descriptor, result views or input schema — the detail
 *  read (`catalogRelease`) serves the full declaration after a release has been selected. */
export interface CatalogSummary {
  appId: string;
  appVersion: string;
  displayName: string;
  releaseDigest: string;
  planDigest: string;
  listingTypes?: string[];
  revision: number;
  updatedAt: string;
}

/** The full declaration of one approved release, resolved through the server-owned default
 *  pointer (W2): the browser never picks a version for itself. `app.descriptor` is the optional
 *  declaration (scenarios, result views, input schema) the bounded catalog omits. */
export interface CatalogReleaseDetail {
  app: {
    appId: string;
    appVersion: string;
    state: 'ACTIVE' | 'REVOKED';
    descriptor?: { displayName?: string; description?: string; listingTypes?: string[]; resultViews?: ResultViewDecl[]; inputSchema?: unknown };
    requiredCapabilities?: string[];
    runtimeBundleDigest?: string;
    planDigest: string;
    releaseDigest: string;
  };
  catalog: { appId: string; appVersion: string; releaseDigest: string; revision: number; updatedBy: string; updatedAt: string };
}

/** Last recorded model health fact for one catalog selection. Absence means "not probed", never
 *  "healthy". */
export interface ModelHealthItem {
  selectionId: string;
  state: 'healthy' | 'degraded' | 'unavailable' | 'unknown';
  reason?: string;
  checkedAt: string;
  revision: number;
}

/** Honest storage/recovery topology (E0d): what the control plane persists and what backup
 *  covers — explicitly including what it does NOT cover. `false` never means "unknown". */
export interface StorageFacts {
  controlStorePath: string;
  backupStatus?: 'UNKNOWN' | 'INVALID' | 'VERIFIED';
  backupVerifiedAt?: string;
  backupCreatedAt?: string;
  backupManifestDigest?: string;
  restoreStatus?: 'UNKNOWN' | 'VERIFIED' | 'FAILED';
  backupCoverage: {
    controlStore: boolean | null;
    sealedArtifacts: boolean | null;
    knowledgeStore: boolean | null;
    nativeSessionHomes: boolean;
  };
  /** Whether recovery restrictions persist as machine-readable markers. False today. */
  recoveryRestrictionMarkers: boolean;
}

/** Model-governance record (E2-4): one catalog selection's approval lifecycle. */
export interface ModelApprovalItem {
  approvalId: string;
  selectionId: string;
  state: 'ACTIVE' | 'REVOKED';
  approvedBy: string;
  approvedAt: string;
  expiresAt?: string;
  revokedAt?: string;
  revokeReason?: string;
  revision: number;
}

/** Per-project run budget facts (E2-3). A cap of 0 means "not enforced", never "unlimited
 *  headroom"; the counting boundary is stated so the panel cannot imply full coverage. */
export interface QuotaFacts {
  maxConcurrentRunsPerProject: number;
  maxRunsPerDayPerProject: number;
  scope: { counted: string; notCounted: string[] };
  dayBoundary: string;
}

/** E3-1 operations panel payload: measurements plus the deployment's doctor probe. `slo.targets`
 *  is null until the deployment defines targets — the panel says so instead of implying success. */
export interface OpsPanel {
  generatedAt: string;
  metrics: {
    startedAt: string;
    counters: Record<string, number>;
    gauges: Record<string, number>;
    histograms: Record<string, { count: number; p50: number; p95: number; p99: number; max: number }>;
  };
  status?: { executor?: string; runs?: Record<string, number>; outbox?: Record<string, number>; approvals?: { active: number; revoked: number } };
  storage?: StorageFacts;
  quotas?: QuotaFacts;
  doctor: {
    ok: boolean;
    generatedAt: string;
    checks: Array<{ name: string; status: 'ok' | 'warn' | 'fail'; detail: string }>;
  } | null;
  doctorNote: string;
  slo: { targets: null; note: string };
}

/** WB-07 per-Work usage and cost facts. `totals` is null when the control plane has no
 *  report at all (or the read is UNKNOWN) — the panel says "unknown" instead of rendering 0. */
export interface UsageTotalsView {
  status: 'REPORTED' | 'PARTIAL' | 'UNKNOWN';
  reportCount: number;
  totals: {
    inputTokens: number;
    outputTokens: number;
    toolCalls: number;
    queueMs: number;
    serviceMs: number;
    validationCost: number;
    failures: number;
    recalls: number;
  } | null;
  byRole: Array<{ roleId: string; reportCount: number }>;
  byModel: Array<{ modelId: string; modelVersion: string | null; reportCount: number }>;
}

/** WB-07 run diagnosis: counts per state/role/project plus the most recent failures. */
export interface RunDiagnosisView {
  generatedAt: string;
  byState: Array<{ key: string; count: number }>;
  byRole: Array<{ key: string; count: number }>;
  byProject: Array<{ key: string; count: number }>;
  recentFailures: Array<{ runId: string; at: string; code: string }>;
}

/** One facet bucket: the recorded key and how many Works carry it. `label` is the display name the
 *  control plane chose for that key (workspaces have one); absent means show the key itself. */
export interface WorkFacetCount {
  key: string;
  count: number;
  label?: string;
}

/** WB-10 work-index facets (`GET /api/works/facets`): the five filter dimensions the index offers,
 *  each as key/count buckets. A dimension the control plane reports as empty stays an empty list. */
export interface WorkFacets {
  states: WorkFacetCount[];
  appIds: WorkFacetCount[];
  projectIds: WorkFacetCount[];
  workspaces: WorkFacetCount[];
  batches: WorkFacetCount[];
}

export interface WorkbenchBootstrap {
  projects: Array<{ projectId: string; name: string; code?: string }>;
  apps: Array<{
    appId: string;
    appVersion: string;
    displayName?: string;
    state: 'ACTIVE' | 'REVOKED';
    /** Bounded availability digests (W2/R2): the bootstrap never ships descriptor, result views
     *  or input schema. The approved per-project catalog and its detail read serve those. */
    listingTypes?: string[];
    planDigest?: string;
    releaseDigest?: string;
  }>;
  works: { total: number; items: WorkbenchItem[] };
  runs?: { total: number; items: RunSummary[] };
  /** Questions still waiting for this employee's answer, authorized per run. */
  pending?: Array<{
    interactionId: string;
    runId: string;
    workId: string | null;
    sessionId: string;
    createdAt: string;
    questions: number;
    runState?: string;
  }>;
  models?: {
    catalog: ModelCatalog | null;
    preference: ModelPreference;
    health?: ModelHealthItem[];
    approvals?: ModelApprovalItem[];
  };
  /** E3-4 unified todos: distinct sources on one read surface, each keeping its own kind and verb. */
  todos?: Array<{
    kind: 'question' | 'review' | 'delivery-receipt' | 'model-approval';
    id: string;
    runId: string | null;
    workId: string | null;
    createdAt: string;
    summary: string;
    resolveHint: string;
  }>;
  status?: { executor?: string; runs?: Record<string, number>; outbox?: Record<string, number>; approvals?: { active: number; revoked: number } };
  storage?: StorageFacts;
  quotas?: QuotaFacts;
}

/** 提交一条发现项回答的请求体：answer 非空，expectedRevision 是读到的修订号（从 0 起）。
 *  合同见控制面 `issue-answer-routes`：修订号过期返回 ISSUE_REVISION_STALE，不覆盖他人回答。 */
export interface IssueAnswerRequest {
  answer: string;
  expectedRevision: number;
}

export class PlatformApiError extends Error {
  constructor(readonly code: string, readonly status: number, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'PlatformApiError';
  }
}

/** 原始错误文本（诊断/分类专用，QA-01）：保留 `code: detail` 原样事实；展示层一律走 errorText
 *  的人话呈现，折叠「技术详情」渲染它之前先经 redactLocalPaths 脱敏。 */
export function errorDetail(reason: unknown): string {
  if (reason instanceof PlatformApiError) return reason.message;
  return reason instanceof Error ? reason.message : 'WORKBENCH_UNAVAILABLE';
}

/** 已知错误码族 → 一句人话（QA-01，页面展示语言默认中文，与页内既有内联文案同口径）。 */
const ERROR_FAMILY_TEXT: readonly [RegExp, string][] = [
  [/SUBJECT_DATA_BLOCKED/, '受试者数据访问被平台策略阻止，请联系管理员确认数据授权范围。'],
  [/SERVICE_UNAVAILABLE/, '平台服务暂不可用，请稍后重试。'],
  [/REVISION_STALE|STALE_REVISION/, '内容已被他人修改，请刷新后重试。'],
  [/RUN_RETRY_NOT_TERMINAL_FAILURE/, '当前运行状态不支持重试，请先确认运行已结束。'],
  [/APP_RELEASE_CONFLICT/, '应用版本已更新，请刷新页面后重试。'],
];

/** 一个裸错误码/原因串 → 人话（QA-03：formation lastReason 等直接来自服务端的原因串）。 */
export function describeCode(code: unknown): string {
  const raw = String(code ?? '').trim();
  if (raw === '') return '';
  for (const [pattern, text] of ERROR_FAMILY_TEXT) {
    if (pattern.test(raw)) return text;
  }
  return '平台操作未完成，请稍后重试。';
}

/** 网络层失败的统一人话（CR-01 回归修复）：errorText / friendlyFromDetail / errorDisplay 共用。 */
const NETWORK_ERROR_TEXT = '无法连接平台服务，请稍后重试。';
const NETWORK_ERROR_PATTERN = /fetch|network|socket|econn|load failed/i;

/** QA-01/CR-01：把 `CODE: detail` / 纯码形态的原文还原成人话（座位直接持有原文时用）。
 *  网络层失败（Failed to fetch / fetch failed 等）同样映射人话；其余非码文本原样返回
 *  （调用方已人话化的消息不被二次改写）。 */
export function friendlyFromDetail(detail: string): string {
  const raw = String(detail ?? '').trim();
  if (raw === '') return '';
  if (NETWORK_ERROR_PATTERN.test(raw)) return NETWORK_ERROR_TEXT;
  const match = /^([A-Z][A-Z0-9_]{2,})(?::[\s\S]*)?$/.exec(raw);
  return match ? describeCode(match[1]) : raw;
}

/** CR-01（2026-12-22）：统一错误展示解析。座位消息可能是「前缀：CODE: detail」「CODE: detail」
 *  （catch 里改存 errorDetail）或已人话文本。返回 { text, detail? }：
 *  - text：首屏人话，绝不含原始码、内部 detail 或本机路径（前缀保留，如「无法读取运行记录：」）；
 *  - detail：脱敏原文（technical 优先，否则 message 原文），供默认关闭的技术详情；纯人话且无
 *    technical 时缺省——不渲染 details。
 *  redact 由调用方注入（api 层不依赖客户端脱敏器）。 */
export function errorDisplay(
  message: string,
  technical: string | undefined,
  redact: (text: string) => string,
): { text: string; detail?: string } {
  const raw = String(message ?? '').trim();
  if (raw === '') return { text: '' };
  const source = technical && technical.trim() !== '' ? technical : raw;
  // 1) 裸码分支（CR-02）：`CODE` / `CODE: detail`——`E_DVP: INTERNAL STACK` 整个按裸码处理，
  //    不把 CODE: 当前缀，避免码原文泄上首屏。
  const bare = /^([A-Z][A-Z0-9_]{2,})(?::\s*([\s\S]*))?$/.exec(raw);
  if (bare) return { text: describeCode(bare[1]), detail: redact(source) };
  // 2) 前缀分支：`前缀：CODE: detail` / `前缀：CODE` / `前缀：网络错误`。前缀主体不得以
  //    [A-Z0-9_] 结尾（防止把大写码误当前缀）。
  const prefixed = /^(.*?[：:])\s*([\s\S]+)$/.exec(raw);
  if (prefixed && !/[A-Z0-9_]$/.test(prefixed[1].slice(0, -1))) {
    const prefix = prefixed[1];
    const rest = prefixed[2].trim();
    const code = /^([A-Z][A-Z0-9_]{2,})(?::\s*([\s\S]*))?$/.exec(rest);
    if (code) return { text: `${prefix}${describeCode(code[1])}`, detail: redact(source) };
    if (NETWORK_ERROR_PATTERN.test(rest)) return { text: `${prefix}${NETWORK_ERROR_TEXT}` };
  }
  // 3) 裸网络错误（Failed to fetch / fetch failed / network…）：只出中文人话，无英文原文。
  if (NETWORK_ERROR_PATTERN.test(raw)) return { text: NETWORK_ERROR_TEXT };
  if (technical && technical.trim() !== '') return { text: raw, detail: redact(technical) };
  return { text: raw };
}

const CODE_LIKE_TEXT_PATTERN = /^[A-Z][A-Z0-9_]{2,}(:|$)/;

/** One human message for any failure a shell surface reports (QA-01，2026-12-22)：控制面错误码
 *  按已知族给一句人话，未知码不给原文（原文只在折叠技术详情里，经 errorDetail + 路径脱敏）；
 *  网络层失败（Failed to fetch / fetch failed 等）统一映射「无法连接平台服务」。401/403/404 的
 *  句式由 host-hardening 在外层组织，本函数不再内嵌原始码。 */
export function errorText(reason: unknown): string {
  if (reason instanceof PlatformApiError) return describeCode(reason.code);
  if (reason instanceof Error) {
    if (NETWORK_ERROR_PATTERN.test(reason.message)) return NETWORK_ERROR_TEXT;
    if (CODE_LIKE_TEXT_PATTERN.test(reason.message.trim())) return '平台操作未完成，请稍后重试。';
    return reason.message;
  }
  return '平台操作未完成，请稍后重试。';
}

/** 普通控制面请求的默认超时（毫秒）：没有超时会让页面在控制面卡住时永久占位。 */
export const DEFAULT_API_TIMEOUT_MS = 30_000

/** 链完整性 / 四要素齐全率这类全链聚合读的长超时（毫秒），按端点覆盖默认值。 */
export const SLOW_API_TIMEOUT_MS = 120_000

/** 前端请求超时的独立错误码（状态记 504）：与传输失败、控制面拒绝区分开。 */
export const API_TIMEOUT_CODE = 'PLATFORM_REQUEST_TIMEOUT'

export interface WorkbenchApiOptions {
  /** 覆盖普通端点的默认超时（毫秒）。 */
  timeoutMs?: number
  /** 覆盖全链聚合读的超时（毫秒）。 */
  slowTimeoutMs?: number
}

const positiveMs = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback

export interface FetchLike {
  (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }): Promise<{
    ok: boolean;
    status: number;
    text(): Promise<string>;
    headers?: { get(name: string): string | null };
  }>;
}

/** EL-13 只读协作视图聚合（控制面 collab-view.ts 投影，`GET /api/runs/:id/collab-view`）：
 *  两个开关相互独立——`collabEnabled` 只反映 WORKBENCH_COLLAB_VIEW（关闭时 summary 恒为 null），
 *  `canCorrect` 反映「授权 + CLINICAL_CORRECTION_V1 开启 + 有权威可纠错版本」，不依赖 summary；
 *  调用方对失败/未知一律 fail-closed（不挂写操作），不得回退开放。 */
export interface RunCollabView {
  runId: string;
  workId: string | null;
  canCorrect: boolean;
  collabEnabled: boolean;
  summary: CollabViewLike | null;
}

export class WorkbenchApi {
  private readonly baseUrl: string
  private readonly fetchImpl: FetchLike
  private readonly timeoutMs: number
  private readonly slowTimeoutMs: number

  constructor(baseUrl = '', fetchImpl?: FetchLike, options: WorkbenchApiOptions = {}) {
    this.baseUrl = baseUrl
    this.timeoutMs = positiveMs(options.timeoutMs, DEFAULT_API_TIMEOUT_MS)
    this.slowTimeoutMs = positiveMs(options.slowTimeoutMs, SLOW_API_TIMEOUT_MS)
    const globalFetch = (globalThis as unknown as { fetch?: FetchLike }).fetch
    // `fetch` must be invoked with its global receiver; calling a bare reference throws
    // "Illegal invocation" in browsers. Bind once here instead of at every call site.
    this.fetchImpl = fetchImpl ?? (globalFetch ? globalFetch.bind(globalThis) : (() => {
      throw new Error('FETCH_UNAVAILABLE')
    }) as unknown as FetchLike)
  }

  private async call(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs = this.timeoutMs,
  ): Promise<unknown> {
    // 默认超时与调用方 signal 合并：任一方中止都中止请求；超时单独标记并映射成独立错误码，
    // 调用方主动取消保留原来的 abort 错误，不伪装成超时。
    const effectiveTimeoutMs = positiveMs(timeoutMs, this.timeoutMs)
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, effectiveTimeoutMs)
    const onCallerAbort = (): void => { controller.abort(signal?.reason) }
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason)
      else signal.addEventListener('abort', onCallerAbort, { once: true })
    }
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      const text = await response.text();
      // 非 JSON 正文不再抛裸 SyntaxError（W-15）：成功响应解析失败按明确错误码报出，
      // 错误响应解析失败则置空正文，走下方通用错误码路径。
      let payload: unknown = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        if (response.ok) {
          throw new PlatformApiError('PLATFORM_BAD_RESPONSE_BODY', response.status, 'response body is not valid JSON');
        }
        payload = null;
      }
      if (!response.ok) {
        const error = payload as { code?: string; detail?: string } | null;
        // 宿主把模型路由等失败原因放在 `x-sync-reason` 响应头里（正文只有 code），
        // 缺了这个回退，真实原因会被吞成 "MODEL_ROUTE_FAILED"。
        const headerReason = response.headers?.get('x-sync-reason') ?? null;
        // 头部百分号编码残缺时按原样回退，不抛 URIError（W-15）。
        let headerDetail: string | undefined;
        if (headerReason) {
          try { headerDetail = decodeURIComponent(headerReason); } catch { headerDetail = headerReason; }
        }
        const detail = error?.detail ?? headerDetail;
        throw new PlatformApiError(error?.code ?? 'PLATFORM_OPERATION_FAILED', response.status, detail);
      }
      return payload;
    } catch (reason) {
      if (timedOut && !(reason instanceof PlatformApiError)) {
        throw new PlatformApiError(API_TIMEOUT_CODE, 504, `timeout after ${effectiveTimeoutMs}ms`);
      }
      throw reason;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  /** 读取一个控制面尚未提供的端点：404 表示路由不存在，返回 null 让界面显示「未提供」；
   *  其它失败（权限、传输）照常抛出，不把真实故障伪装成「未提供」。 */
  private async callOrMissing<T>(path: string, signal?: AbortSignal): Promise<T | null> {
    try {
      return await this.call('GET', path, undefined, signal) as T;
    } catch (reason) {
      if (reason instanceof PlatformApiError && reason.status === 404) return null;
      throw reason;
    }
  }

  bootstrap(signal?: AbortSignal): Promise<WorkbenchBootstrap> {
    return this.call('GET', '/api/workbench', undefined, signal) as Promise<WorkbenchBootstrap>;
  }

  /** Resolve a Work into its native Session. A requested deep link is validated server-side. */
  async workContext(
    workId: string,
    requested: { sessionId?: string; domainId?: string } = {},
    signal?: AbortSignal,
  ): Promise<WorkContext> {
    const query = new URLSearchParams();
    if (requested.sessionId) query.set('sessionId', requested.sessionId);
    if (requested.domainId) query.set('domainId', requested.domainId);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    const raw = await this.call('GET', `/api/works/${encodeURIComponent(workId)}/context${suffix}`, undefined, signal);
    return parseWorkContext(raw);
  }

  /** The project's approved, creatable releases (W2/R2): only ACTIVE default-pointer releases
   *  that pass the policy and approval gates, keyset-paginated. The formal create flow is
   *  catalog → detail → POST /api/works with the pointer's own appVersion. */
  catalogSummaries(
    projectId: string,
    params: { cursor?: string | null; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ items: CatalogSummary[]; nextCursor: string | null }> {
    const query = new URLSearchParams();
    query.set('projectId', projectId);
    if (params.cursor) query.set('cursor', params.cursor);
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    return this.call('GET', `/api/catalog?${query.toString()}`, undefined, signal) as Promise<{ items: CatalogSummary[]; nextCursor: string | null }>;
  }

  /** The full declaration of one approved release, resolved through the server-owned default
   *  pointer for the given project — never a browser-chosen version. */
  catalogRelease(appId: string, projectId: string, signal?: AbortSignal): Promise<CatalogReleaseDetail> {
    return this.call(
      'GET',
      `/api/catalog/${encodeURIComponent(appId)}?projectId=${encodeURIComponent(projectId)}`,
      undefined,
      signal,
    ) as Promise<CatalogReleaseDetail>;
  }

  /** Works visible to the caller. Paging is explicit so a large catalogue is never silently cut.
   *  `appId` / `batch` / `workspaceId` narrow the same list to one application, one delivery batch
   *  and one workspace. */
  listWorks(
    state?: 'ACTIVE' | 'ARCHIVED',
    page?: { offset: number; limit: number; appId?: string; batch?: string; workspaceId?: string },
    signal?: AbortSignal,
  ): Promise<{ total: number; items: WorkbenchItem[] }> {
    const query = new URLSearchParams();
    if (state) query.set('state', state);
    if (page?.appId) query.set('appId', page.appId);
    if (page?.batch) query.set('batch', page.batch);
    if (page?.workspaceId) query.set('workspaceId', page.workspaceId);
    if (page) {
      query.set('offset', String(page.offset));
      query.set('limit', String(page.limit));
    }
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.call('GET', `/api/works${suffix}`, undefined, signal) as Promise<{ total: number; items: WorkbenchItem[] }>;
  }

  /** WB-10 index facets: state / application / project / workspace / batch buckets in one read, so
   *  the filter menu never guesses which applications, spaces or batches exist. */
  workFacets(signal?: AbortSignal): Promise<WorkFacets> {
    return this.call('GET', '/api/works/facets', undefined, signal) as Promise<WorkFacets>;
  }

  /** E4-3 server-side filtered, cursor-paginated Works. The q filter matches titles server-side,
   *  and `batch` / `workspaceId` narrow the same query to one delivery batch and one workspace;
   *  `assignee` narrows to one assigned owner (an empty value means "no narrowing"). */
  queryWorks(
    params: { projectId?: string; appId?: string; batch?: string; workspaceId?: string; state?: 'ACTIVE' | 'ARCHIVED'; q?: string; assignee?: string; cursor?: string | null },
    signal?: AbortSignal,
  ): Promise<{ items: WorkbenchItem[]; nextCursor: string | null }> {
    const query = new URLSearchParams();
    if (params.projectId) query.set('projectId', params.projectId);
    if (params.appId) query.set('appId', params.appId);
    if (params.batch) query.set('batch', params.batch);
    if (params.workspaceId) query.set('workspaceId', params.workspaceId);
    if (params.state) query.set('state', params.state);
    if (params.q) query.set('q', params.q);
    if (params.assignee) query.set('assignee', params.assignee);
    if (params.cursor) query.set('cursor', params.cursor);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.call('GET', `/api/works/query${suffix}`, undefined, signal) as Promise<{ items: WorkbenchItem[]; nextCursor: string | null }>;
  }

  /** E4-3 server-side filtered, cursor-paginated Runs. The q filter matches the input goal server-side. */
  queryRuns(
    params: { appId?: string; workId?: string; projectId?: string; state?: string; q?: string; cursor?: string | null },
    signal?: AbortSignal,
  ): Promise<{ items: RunSummary[]; nextCursor: string | null }> {
    const query = new URLSearchParams();
    if (params.appId) query.set('appId', params.appId);
    if (params.workId) query.set('workId', params.workId);
    if (params.projectId) query.set('projectId', params.projectId);
    if (params.state) query.set('state', params.state);
    if (params.q) query.set('q', params.q);
    if (params.cursor) query.set('cursor', params.cursor);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.call('GET', `/api/runs/query${suffix}`, undefined, signal) as Promise<{ items: RunSummary[]; nextCursor: string | null }>;
  }

  /** E4-6 global search: one query across works, runs, projects and apps. */
  async search(q: string, signal?: AbortSignal): Promise<Array<{
    kind: 'work' | 'run' | 'project' | 'app';
    id: string;
    title: string;
    detail: string;
    workId?: string;
    runId?: string;
  }>> {
    // The control plane answers with a page envelope ({items}); the palette wants the bare list.
    const page = await this.call('GET', `/api/search?q=${encodeURIComponent(q)}`, undefined, signal) as {
      items: Array<{
        kind: 'work' | 'run' | 'project' | 'app';
        id: string;
        title: string;
        detail: string;
        workId?: string;
        runId?: string;
      }>;
    };
    return page.items;
  }

  /** E2-1 deterministic evaluation sets: checks that need no expert gold set. */
  async listEvaluationSets(appId?: string, signal?: AbortSignal): Promise<Array<{
    evaluationSetId: string;
    appId: string;
    name: string;
    description: string;
    state: 'ACTIVE' | 'ARCHIVED';
    entries: Array<{ entryId: string; label: string; checks: Array<{ kind: string }> }>;
  }>> {
    const suffix = appId ? `?appId=${encodeURIComponent(appId)}` : '';
    // The control plane answers with a page envelope ({items}); unwrap to the bare list.
    const page = await this.call('GET', `/api/evaluations${suffix}`, undefined, signal) as {
      items: Array<{
        evaluationSetId: string;
        appId: string;
        name: string;
        description: string;
        state: 'ACTIVE' | 'ARCHIVED';
        entries: Array<{ entryId: string; label: string; checks: Array<{ kind: string }> }>;
      }>;
    };
    return page.items;
  }

  /** Run every deterministic check of one set against one run; pure recomputation, no model. */
  evaluateSet(evaluationSetId: string, runId: string, signal?: AbortSignal): Promise<EvaluationRunItem> {
    return this.call(
      'POST',
      `/api/evaluations/${encodeURIComponent(evaluationSetId)}/evaluate`,
      { runId },
      signal,
    ) as Promise<EvaluationRunItem>;
  }

  /** Recorded evaluation runs of one set, newest first. */
  evaluationRuns(evaluationSetId: string, signal?: AbortSignal): Promise<{ items: EvaluationRunItem[] }> {
    return this.call(
      'GET',
      `/api/evaluations/${encodeURIComponent(evaluationSetId)}/runs`,
      undefined,
      signal,
    ) as Promise<{ items: EvaluationRunItem[] }>;
  }

  /** Durable execution records for one Work, newest first as the control plane orders them. */
  workRuns(workId: string, page: { offset: number; limit: number }, signal?: AbortSignal): Promise<Page<RunSummary>> {
    return this.call(
      'GET',
      `/api/works/${encodeURIComponent(workId)}/runs?offset=${page.offset}&limit=${page.limit}`,
      undefined,
      signal,
    ) as Promise<Page<RunSummary>>;
  }

  /** Append-only input batches for one Work; a newer batch never rewrites an older one. */
  workInputBaselines(workId: string, page: { offset: number; limit: number }, signal?: AbortSignal): Promise<Page<InputBaselineItem>> {
    return this.call(
      'GET',
      `/api/works/${encodeURIComponent(workId)}/input-baselines?offset=${page.offset}&limit=${page.limit}`,
      undefined,
      signal,
    ) as Promise<Page<InputBaselineItem>>;
  }

  /** Append one input batch (SC-03): the actor is the server-side principal, never a body field. */
  appendInputBaseline(workId: string, draft: { sourceRef: string; digest: string }, signal?: AbortSignal): Promise<InputBaselineItem> {
    return this.call(
      'POST',
      `/api/works/${encodeURIComponent(workId)}/input-baselines`,
      { sourceRef: draft.sourceRef, digest: draft.digest },
      signal,
    ) as Promise<InputBaselineItem>;
  }

  /** Delivery packages of one Work, newest first; every lifecycle state stays visible. */
  workDeliveryPackages(workId: string, page: { offset: number; limit: number }, signal?: AbortSignal): Promise<Page<DeliveryPackageItem>> {
    return this.call(
      'GET',
      `/api/works/${encodeURIComponent(workId)}/delivery-packages?offset=${page.offset}&limit=${page.limit}`,
      undefined,
      signal,
    ) as Promise<Page<DeliveryPackageItem>>;
  }

  /** Seal a SUCCEEDED run's artifacts into a delivery package (review snapshot frozen at seal). */
  sealDeliveryPackage(workId: string, draft: { runId: string; note?: string }, signal?: AbortSignal): Promise<DeliveryPackageItem> {
    return this.call(
      'POST',
      `/api/works/${encodeURIComponent(workId)}/delivery-packages`,
      draft.note ? draft : { runId: draft.runId },
      signal,
    ) as Promise<DeliveryPackageItem>;
  }

  /** SEALED → DELIVERED: record the handover. CAS on revision keeps concurrent edits honest. */
  deliverDeliveryPackage(packageId: string, body: { note?: string; expectedRevision: number }, signal?: AbortSignal): Promise<DeliveryPackageItem> {
    return this.call('POST', `/api/delivery-packages/${encodeURIComponent(packageId)}/deliver`, body, signal) as Promise<DeliveryPackageItem>;
  }

  /** DELIVERED → RECEIVED: a declared counterpart fact; the platform does not verify receipt. */
  acknowledgeDeliveryPackage(packageId: string, body: { note?: string; expectedRevision: number }, signal?: AbortSignal): Promise<DeliveryPackageItem> {
    return this.call('POST', `/api/delivery-packages/${encodeURIComponent(packageId)}/acknowledge`, body, signal) as Promise<DeliveryPackageItem>;
  }

  /** SEALED/DELIVERED → WITHDRAWN with a mandatory reason; history stays. */
  withdrawDeliveryPackage(packageId: string, body: { reason: string; expectedRevision: number }, signal?: AbortSignal): Promise<DeliveryPackageItem> {
    return this.call('POST', `/api/delivery-packages/${encodeURIComponent(packageId)}/withdraw`, body, signal) as Promise<DeliveryPackageItem>;
  }

  /** Active → SUPERSEDED by another live package of the same Work; never automatic. */
  supersedeDeliveryPackage(packageId: string, body: { supersededBy: string; expectedRevision: number }, signal?: AbortSignal): Promise<DeliveryPackageItem> {
    return this.call('POST', `/api/delivery-packages/${encodeURIComponent(packageId)}/supersede`, body, signal) as Promise<DeliveryPackageItem>;
  }

  /** `GET /api/delivery-packages/:id/facts`：四轴事实、逐轴完备性与登记记录（裸对象，无总体结论）。 */
  deliveryPackageFacts(packageId: string, signal?: AbortSignal): Promise<DeliveryPackageFactsView> {
    return this.call('GET', `/api/delivery-packages/${encodeURIComponent(packageId)}/facts`, undefined, signal) as Promise<DeliveryPackageFactsView>;
  }

  /** DLV-05：缺陷召回影响查询（只读）——按程序/规则/环境版本三类引用追受影响交付、Run 与接收对象。 */
  recallImpact(defect: RecallDefectRef, signal?: AbortSignal): Promise<RecallImpactView> {
    return this.call('POST', '/api/recalls/impact', { defect }, signal) as Promise<RecallImpactView>;
  }

  /** DLV-05：缺陷召回派发——先算影响面再经专用撤回通道入队（不走普通队列）；发起租户必填。 */
  requestRecall(defect: RecallDefectRef, dispatch: { tenantId: string; requestId?: string }, signal?: AbortSignal): Promise<RecallImpactView> {
    return this.call('POST', '/api/recalls/request', { defect, dispatch }, signal) as Promise<RecallImpactView>;
  }

  /** I18-02：区域驻留计划写入（平台负责人）；形状校验在控制面完成。 */
  residencyPlanPut(plan: RegionResidencyPlanView, signal?: AbortSignal): Promise<RegionResidencyPlanView> {
    return this.call('POST', '/api/residency/plan', { plan }, signal) as Promise<RegionResidencyPlanView>;
  }

  /** I18-02：区域驻留计划读取；未写入时 plan 为 null。 */
  residencyPlan(signal?: AbortSignal): Promise<{ plan: RegionResidencyPlanView | null }> {
    return this.call('GET', '/api/residency/plan', undefined, signal) as Promise<{ plan: RegionResidencyPlanView | null }>;
  }

  /** I18-02：多区域 × 五面取证（各自落盘、缓存、备份及处理位置的自洽性）。 */
  residencyEvidence(regions: string[], signal?: AbortSignal): Promise<{ items: RegionResidencyEvidenceItemView[] }> {
    return this.call('POST', '/api/residency/evidence', { regions }, signal) as Promise<{ items: RegionResidencyEvidenceItemView[] }>;
  }

  /** `GET /api/spot-checks`：按状态/来源筛选抽检样本，分页显式给出总数；工作台只读。 */
  spotChecks(
    filter: { state?: string; sourceKind?: string; limit?: number; offset?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ items: SpotCheckView[]; total: number }> {
    const query = new URLSearchParams();
    if (filter.state) query.set('state', filter.state);
    if (filter.sourceKind) query.set('sourceKind', filter.sourceKind);
    if (filter.limit !== undefined) query.set('limit', String(filter.limit));
    if (filter.offset !== undefined) query.set('offset', String(filter.offset));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.call('GET', `/api/spot-checks${suffix}`, undefined, signal) as Promise<{
      items: SpotCheckView[];
      total: number;
    }>;
  }

  /** `GET /api/spot-checks/:id/affected`：一个样本影响到的运行与交付包（只读）。 */
  spotCheckAffected(sampleId: string, signal?: AbortSignal): Promise<SpotCheckAffectedView> {
    return this.call(
      'GET',
      `/api/spot-checks/${encodeURIComponent(sampleId)}/affected`,
      undefined,
      signal,
    ) as Promise<SpotCheckAffectedView>;
  }

  /** Sealed and metadata-only artifacts of one execution. */
  runArtifacts(runId: string, signal?: AbortSignal): Promise<{ items: ArtifactItem[] }> {
    return this.call('GET', `/api/runs/${encodeURIComponent(runId)}/artifacts`, undefined, signal) as Promise<{ items: ArtifactItem[] }>;
  }

  /** App-contributed result facts of one succeeded run (E1-4); empty until an app contributes. */
  runFindings(runId: string, signal?: AbortSignal): Promise<{ items: FindingItem[] }> {
    return this.call('GET', `/api/runs/${encodeURIComponent(runId)}/findings`, undefined, signal) as Promise<{ items: FindingItem[] }>;
  }

  /** Key-aligned finding diff, `from = runId`, `to = against` (E1-4). */
  runFindingsDiff(runId: string, against: string, signal?: AbortSignal): Promise<FindingsDiff> {
    return this.call(
      'GET',
      `/api/runs/${encodeURIComponent(runId)}/findings-diff?against=${encodeURIComponent(against)}`,
      undefined,
      signal,
    ) as Promise<FindingsDiff>;
  }

  /** 目标 §6：结构化临床角色判断文档（clinical-role-judgment/1，结构镜像 platform-knowledge 的
   *  ClinicalRoleJudgmentDocument——控制面收口时已封闭校验；工作台不经包依赖，只取已校验文档）。
   *  无声明/未收口时 document 为 null。 */
  runClinicalJudgments(runId: string, signal?: AbortSignal): Promise<{
    document: {
      protocol: 'clinical-role-judgment/1';
      roles: ReadonlyArray<{
        id: string;
        version: string;
        verdict: 'endorse' | 'concern' | 'object';
        claims: ReadonlyArray<{
          claim: string;
          evidence: ReadonlyArray<string>;
          conflicts: ReadonlyArray<string>;
          openQuestions: ReadonlyArray<string>;
          suggestedActions: ReadonlyArray<string>;
        }>;
      }>;
    } | null;
  }> {
    return this.call('GET', `/api/runs/${encodeURIComponent(runId)}/clinical-judgments`, undefined, signal) as Promise<{
      document: {
        protocol: 'clinical-role-judgment/1';
        roles: ReadonlyArray<{
          id: string;
          version: string;
          verdict: 'endorse' | 'concern' | 'object';
          claims: ReadonlyArray<{
            claim: string;
            evidence: ReadonlyArray<string>;
            conflicts: ReadonlyArray<string>;
            openQuestions: ReadonlyArray<string>;
            suggestedActions: ReadonlyArray<string>;
          }>;
        }>;
      } | null;
    }>;
  }

  /** The transcript-shaped slice of one run record (result text + observed activities). */
  runDetail(runId: string, signal?: AbortSignal): Promise<RunDetail> {
    return this.call('GET', `/api/runs/${encodeURIComponent(runId)}`, undefined, signal).then((record) => {
      const source = record as {
        result?: RunDetail['result'];
        anchor?: RunAnchor | null;
        sessionId?: string | null;
        activities?: RunActivity[];
        knowledge?: RunKnowledgeBinding;
      };
      return {
        ...(source.result !== undefined ? { result: source.result } : { result: null }),
        ...(source.anchor !== undefined ? { anchor: source.anchor } : {}),
        ...(source.sessionId !== undefined ? { sessionId: source.sessionId } : {}),
        ...(source.activities !== undefined ? { activities: source.activities } : {}),
        ...(source.knowledge !== undefined ? { knowledge: source.knowledge } : {}),
      };
    }) as Promise<RunDetail>;
  }

  /** One run's durable conversation projection (input/status/step/result/failure/artifact items).
   *  A malformed body is refused, never rendered as an empty conversation. */
  runConversation(workId: string, runId: string, signal?: AbortSignal): Promise<RunConversation> {
    return this.call(
      'GET',
      `/api/works/${encodeURIComponent(workId)}/runs/${encodeURIComponent(runId)}/conversation`,
      undefined,
      signal,
    ).then((payload) => {
      const source = payload as Partial<RunConversation> | null
      if (typeof source !== 'object' || source === null || !Array.isArray(source.items)) {
        throw new Error('RUN_CONVERSATION_INVALID')
      }
      return {
        workId: typeof source.workId === 'string' ? source.workId : workId,
        runId: typeof source.runId === 'string' ? source.runId : runId,
        anchor: source.anchor ?? null,
        items: source.items,
      }
    }) as Promise<RunConversation>;
  }

  /** Input commits accepted for one execution, paged by the control plane. */
  runInputs(runId: string, page: { offset: number; limit: number }, signal?: AbortSignal): Promise<Page<InputCommitItem>> {
    return this.call(
      'GET',
      `/api/runs/${encodeURIComponent(runId)}/inputs?offset=${page.offset}&limit=${page.limit}`,
      undefined,
      signal,
    ) as Promise<Page<InputCommitItem>>;
  }

  /** Durable run-ledger events (state transitions), newest first; survives a control-plane restart. */
  runEvents(runId: string, page: { offset: number; limit: number }, signal?: AbortSignal): Promise<Page<RunEventItem>> {
    return this.call(
      'GET',
      `/api/runs/${encodeURIComponent(runId)}/events?offset=${page.offset}&limit=${page.limit}`,
      undefined,
      signal,
    ) as Promise<Page<RunEventItem>>;
  }

  /** Verifiable audit export (NDJSON with a SHA-256 chain). The body is newline-delimited JSON, not
   *  one JSON document, so it is parsed line by line; the chain head/last sequence come from the
   *  lines themselves (the proxy does not forward the X-Audit response headers). The read is
   *  bounded by the slow-request timeout like the other audit reads, and a truncated proxy line is
   *  skipped instead of discarding the whole export (W-15). */
  async auditExport(
    options: { target?: string; after?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<AuditExportResult> {
    const query = new URLSearchParams();
    if (options.target) query.set('target', options.target);
    if (options.after !== undefined) query.set('after', String(options.after));
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    // 导出接与 call 一致的超时兜底（W-15）：控制面无响应时不无限挂起。
    const controller = new AbortController();
    const effectiveTimeoutMs = this.slowTimeoutMs;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeoutMs);
    const onCallerAbort = (): void => { controller.abort(signal?.reason) };
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/audit/export${suffix}`, {
        method: 'GET',
        headers: { accept: 'application/x-ndjson' },
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        let code = 'PLATFORM_OPERATION_FAILED';
        try { code = (JSON.parse(text) as { code?: string }).code ?? code; } catch { /* non-JSON error body */ }
        throw new PlatformApiError(code, response.status);
      }
      const entries = text.split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => {
          try { return JSON.parse(line) as AuditEntryItem; } catch { return null; }
        })
        .filter((entry): entry is AuditEntryItem => entry !== null);
      const last = entries[entries.length - 1];
      return {
        entries,
        headDigest: last?.digest ?? '0'.repeat(64),
        lastSequence: last?.sequence ?? (options.after ?? 0),
        count: entries.length,
      };
    } catch (reason) {
      if (timedOut && !(reason instanceof PlatformApiError)) {
        throw new PlatformApiError(API_TIMEOUT_CODE, 504, `timeout after ${effectiveTimeoutMs}ms`);
      }
      throw reason;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  /** E3-1 operations panel: measured latency distribution (p50/p95/p99), outbox depth, run
   *  counts, doctor probe and the honest "no SLO targets defined yet" statement. */
  opsPanel(signal?: AbortSignal): Promise<OpsPanel> {
    return this.call('GET', '/api/ops/panel', undefined, signal) as Promise<OpsPanel>;
  }

  /** WB-07 usage and cost for one Work: totals plus report counts per role and model. */
  workUsage(workId: string, signal?: AbortSignal): Promise<UsageTotalsView> {
    return this.call('GET', `/api/usage/works/${encodeURIComponent(workId)}`, undefined, signal) as Promise<UsageTotalsView>;
  }

  /** WB-07 run diagnosis: state/role/project counts and the most recent failures. */
  runDiagnosis(signal?: AbortSignal): Promise<RunDiagnosisView> {
    return this.call('GET', '/api/usage/diagnosis', undefined, signal) as Promise<RunDiagnosisView>;
  }

  /** Record one enterprise submission intent for an already-bound native Session.
   *  The submitter is the authenticated principal on the server; the body never carries it. */
  recordSubmission(
    input: { workId: string; domainId: string; sessionId: string; requestId: string; input: unknown },
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.call('POST', '/api/submissions', input, signal);
  }

  /** Acknowledge a recorded intent with the native admission evidence the observer saw. */
  acknowledgeSubmission(submissionId: string, admission: string, signal?: AbortSignal): Promise<SubmissionItem> {
    return this.call(
      'POST',
      `/api/submissions/${encodeURIComponent(submissionId)}/acknowledge`,
      { admission },
      signal,
    ) as Promise<SubmissionItem>;
  }

  /** Mark a recorded intent consumed by a durable native event. */
  consumeSubmission(submissionId: string, signal?: AbortSignal): Promise<SubmissionItem> {
    return this.call('POST', `/api/submissions/${encodeURIComponent(submissionId)}/consume`, {}, signal) as Promise<SubmissionItem>;
  }

  workSubmissions(workId: string, signal?: AbortSignal): Promise<{ items: SubmissionItem[] }> {
    return this.call('GET', `/api/works/${encodeURIComponent(workId)}/submissions`, undefined, signal) as Promise<{ items: SubmissionItem[] }>;
  }

  /** Model catalog and the signed-in employee's saved default preference. */
  models(signal?: AbortSignal): Promise<{ catalog: ModelCatalog | null; preference: ModelPreference }> {
    return this.call('GET', '/api/models', undefined, signal) as Promise<{ catalog: ModelCatalog | null; preference: ModelPreference }>;
  }

  /** Persist the caller's own default model; it never changes another employee's default. */
  setModelPreference(selectionId: string, signal?: AbortSignal): Promise<ModelPreference> {
    return this.call('PUT', '/api/models/preference', { selectionId }, signal) as Promise<ModelPreference>;
  }

  /** Mirror a catalog selection onto this host's `agent-default-model` (native menus + executor).
   *  `provider`/`model` echo what was actually written; `corrected` means the catalog entry's
   *  provider was replaced by the host's real route key, and `note` says so in plain words. */
  setHostDefaultModel(
    selectionId: string,
    signal?: AbortSignal,
  ): Promise<HostDefaultSyncResult> {
    return this.call('PUT', '/api/model-routes/default', { selectionId }, signal) as Promise<HostDefaultSyncResult>;
  }

  /** Save one complete model route (protocol/endpoint/credential ref/models) to this host. */
  saveModelRoute(
    draft: ModelRouteDraft,
    apiKey?: string,
    signal?: AbortSignal,
    setDefault?: boolean,
  ): Promise<ModelRouteSaveResult> {
    return this.call('POST', '/api/model-routes', { draft, apiKey, ...(setDefault ? { setDefault } : {}) }, signal) as Promise<ModelRouteSaveResult>;
  }

  // ── L2 个人记忆（我的习惯）：owner 由服务端从登录身份派生，API 没有 owner 参数 ──
  preferences(signal?: AbortSignal): Promise<{ items: PersonalPreferenceItem[] }> {
    return this.call('GET', '/api/preferences', undefined, signal) as Promise<{ items: PersonalPreferenceItem[] }>;
  }

  /** 保存偏好（版本比较更新）：expectedRevision 过期时服务端返回 409 PREFERENCE_REVISION_STALE。 */
  setPreference(
    key: string,
    value: unknown,
    options: { pluginId?: string; expectedRevision?: number } = {},
    signal?: AbortSignal,
  ): Promise<PersonalPreferenceItem> {
    return this.call('PUT', `/api/preferences/${encodeURIComponent(key)}`, {
      value,
      ...(options.pluginId !== undefined ? { pluginId: options.pluginId } : {}),
      expectedRevision: options.expectedRevision ?? 0,
    }, signal) as Promise<PersonalPreferenceItem>;
  }

  pausePreference(key: string, pluginId?: string, signal?: AbortSignal): Promise<PersonalPreferenceItem> {
    return this.call('POST', `/api/preferences/${encodeURIComponent(key)}/pause`, pluginId ? { pluginId } : {}, signal) as Promise<PersonalPreferenceItem>;
  }

  deletePreference(key: string, pluginId?: string, signal?: AbortSignal): Promise<PersonalPreferenceItem> {
    const query = pluginId ? `?pluginId=${encodeURIComponent(pluginId)}` : '';
    return this.call('DELETE', `/api/preferences/${encodeURIComponent(key)}${query}`, undefined, signal) as Promise<PersonalPreferenceItem>;
  }

  projectWorkspaces(projectId: string, signal?: AbortSignal): Promise<{ items: WorkspaceItem[] }> {
    return this.call('GET', `/api/projects/${encodeURIComponent(projectId)}/workspaces`, undefined, signal) as Promise<{ items: WorkspaceItem[] }>;
  }

  /** Create a project; the control plane authorizes `project.create` for the caller. */
  createProject(input: { name: string; code?: string }, signal?: AbortSignal): Promise<{ projectId: string; name: string; code?: string }> {
    return this.call('POST', '/api/projects', input, signal) as Promise<{ projectId: string; name: string; code?: string }>;
  }

  /** Register a workspace on the execution host (name + directory). */
  createWorkspace(
    projectId: string,
    input: { name: string; directory: string; outputDirectory?: string },
    signal?: AbortSignal,
  ): Promise<WorkspaceItem> {
    return this.call('POST', `/api/projects/${encodeURIComponent(projectId)}/workspaces`, input, signal) as Promise<WorkspaceItem>;
  }

  /** Archive a Work; archived Works stay readable but refuse new runs. */
  archiveWork(workId: string, signal?: AbortSignal): Promise<WorkbenchItem> {
    return this.call('POST', `/api/works/${encodeURIComponent(workId)}/archive`, {}, signal) as Promise<WorkbenchItem>;
  }

  /** One Work as the collaboration panel reads it: title, goal, revision and assignee. */
  getWork(workId: string, signal?: AbortSignal): Promise<WorkbenchItem> {
    return this.call('GET', `/api/works/${encodeURIComponent(workId)}`, undefined, signal) as Promise<WorkbenchItem>;
  }

  /** WB-08 `GET /api/execution-environment`：执行目录、执行节点与隔离方式。
   *  控制面尚未提供该路由时返回 null，界面显示「未提供」而不是编造默认值。 */
  executionEnvironment(signal?: AbortSignal): Promise<ExecutionEnvironmentFacts | null> {
    return this.callOrMissing<ExecutionEnvironmentFacts>('/api/execution-environment', signal);
  }

  /** I18-02 `GET /api/knowledge/releases?pluginId=`：知识发布的区域驻留事实。
   *  路由未提供或该插件无发布时返回 null，界面显示「未知」。 */
  knowledgeReleases(pluginId: string, signal?: AbortSignal): Promise<KnowledgeReleaseResidency | null> {
    return this.callOrMissing<KnowledgeReleaseResidency>(
      `/api/knowledge/releases?pluginId=${encodeURIComponent(pluginId)}`,
      signal,
    );
  }

  /** I18-02 区域端点：当前区域与跨区消费状态。路由未提供时返回 null，界面显示「未知」。 */
  regionResidency(signal?: AbortSignal): Promise<RegionResidencyFacts | null> {
    return this.callOrMissing<RegionResidencyFacts>('/api/regions/current', signal);
  }

  /** Assign (or clear, with `null`) the Work's owner; a stale revision is refused by the server. */
  assignWork(workId: string, input: { assignee: string | null; expectedRevision: number }, signal?: AbortSignal): Promise<WorkbenchItem> {
    return this.call('POST', `/api/works/${encodeURIComponent(workId)}/assign`, input, signal) as Promise<WorkbenchItem>;
  }

  /** Edit the Work's title and/or goal. Only the fields present in `input` are sent. */
  updateWork(
    workId: string,
    input: { title?: string; goal?: string | null; expectedRevision: number },
    signal?: AbortSignal,
  ): Promise<WorkbenchItem> {
    return this.call('PATCH', `/api/works/${encodeURIComponent(workId)}`, input, signal) as Promise<WorkbenchItem>;
  }

  /** The Work's comments, oldest first (the server returns them ascending). */
  workComments(workId: string, limit = 100, signal?: AbortSignal): Promise<{ items: WorkCommentView[] }> {
    return this.call(
      'GET',
      `/api/works/${encodeURIComponent(workId)}/comments?limit=${encodeURIComponent(String(limit))}`,
      undefined,
      signal,
    ) as Promise<{ items: WorkCommentView[] }>;
  }

  /** Post one comment; the optional revision makes the post fail loudly on a concurrent edit. */
  addWorkComment(workId: string, input: { text: string; expectedRevision?: number }, signal?: AbortSignal): Promise<WorkCommentView> {
    return this.call('POST', `/api/works/${encodeURIComponent(workId)}/comments`, input, signal) as Promise<WorkCommentView>;
  }

  /** The Work's sharing scope (who may see it); defaults to `private` server-side. */
  workShareScope(workId: string, signal?: AbortSignal): Promise<WorkShareView> {
    return this.call('GET', `/api/works/${encodeURIComponent(workId)}/share`, undefined, signal) as Promise<WorkShareView>;
  }

  /** Set the Work's sharing scope; a stale revision is refused by the server. */
  shareWork(workId: string, input: { scope: WorkShareScope; expectedRevision: number }, signal?: AbortSignal): Promise<WorkShareView> {
    return this.call('POST', `/api/works/${encodeURIComponent(workId)}/share`, input, signal) as Promise<WorkShareView>;
  }

  /** Hand the Work over to another owner; the server audits the transfer as a comment. */
  transferWork(workId: string, input: { toActor: string; expectedRevision: number }, signal?: AbortSignal): Promise<WorkbenchItem> {
    return this.call('POST', `/api/works/${encodeURIComponent(workId)}/transfer`, input, signal) as Promise<WorkbenchItem>;
  }

  /** Request a run stop through the native/control-plane cancel path; never writes a terminal state. */
  cancelRun(runId: string, expectedRevision: number, signal?: AbortSignal): Promise<{ record: RunSummary; cancelSettled: boolean }> {
    return this.call(
      'POST',
      `/api/runs/${encodeURIComponent(runId)}/cancel`,
      { expectedRevision },
      signal,
    ) as Promise<{ record: RunSummary; cancelSettled: boolean }>;
  }

  /** EL-11 临床纠错 v1（CLINICAL_CORRECTION_V1 服务端默认关）：预览锁定目标业务版本与证据摘要，
   *  前后值只回脱敏占位（REDACTED + 类型），原文永不出控制面。多工件无法唯一对应时返回
   *  PENDING_VERIFICATION（待核实），服务端不按顺序猜。契约：控制面 http.ts:2474-2499
   *  （authorizeAdmin('work.edit')）与 learning/correction-preview.ts。 */
  clinicalCorrectionPreview(
    input: {
      runId: string;
      target: {
        planVersion: string; edcVersion: string; visitId: string; formId: string; fieldName: string;
        condition: string;
        artifactId?: string; sha256?: string; revision?: number;
        artifacts?: ReadonlyArray<{ artifactId: string; sha256: string; revision: number }>;
        selectedArtifactId?: string; selectedArtifactSha256?: string;
      };
      change: { before: unknown; after: unknown };
      reasonCode: string;
      evidenceDigest: string;
    },
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.call('POST', '/api/clinical-corrections/preview', input, signal);
  }

  /** EL-11 确认落纠错：previewId + 幂等键；同键同内容重放返回原回执（duplicate:true）不新增；
   *  目标版本已变化按 409 CORRECTION_CONFLICT 拒绝并要求重新预览。correctionId 只证明操作发生。 */
  clinicalCorrectionConfirm(
    input: { runId: string; previewId: string; idempotencyKey: string },
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.call('POST', '/api/clinical-corrections/confirm', input, signal);
  }

  /** EL-11 效果视图：授权可见，每行恒标「操作已确认、未证明改善」（effectNotProven/provesOperationOnly）。 */
  clinicalCorrectionEffect(projectId?: string, signal?: AbortSignal): Promise<{ items: unknown[] }> {
    return this.call(
      'GET',
      `/api/clinical-corrections/effect${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`,
      undefined,
      signal,
    ) as Promise<{ items: unknown[] }>;
  }

  /** EL-13 只读协作视图聚合：真实 GET `/api/runs/:id/collab-view`（控制面 collab-view.ts 投影）。
   *  只读不写；请求失败照常抛错，由调用方 fail-closed，不本地拼接或缓存替代服务端事实。 */
  runCollabView(runId: string, signal?: AbortSignal): Promise<RunCollabView> {
    return this.call(
      'GET',
      `/api/runs/${encodeURIComponent(runId)}/collab-view`,
      undefined,
      signal,
    ) as Promise<RunCollabView>;
  }

  /** Retry a terminal run as a new run on the same Work, optionally with a new model. */
  retryRun(runId: string, modelSelectionId?: string, signal?: AbortSignal): Promise<RunSummary> {
    return this.call(
      'POST',
      `/api/runs/${encodeURIComponent(runId)}/retry`,
      modelSelectionId ? { modelSelectionId } : {},
      signal,
    ) as Promise<RunSummary>;
  }

  /** Operator-confirmed reconciliation of an UNKNOWN run; it releases the workspace only. */
  reconcileRun(runId: string, signal?: AbortSignal): Promise<RunSummary> {
    return this.call('POST', `/api/runs/${encodeURIComponent(runId)}/reconcile`, {}, signal) as Promise<RunSummary>;
  }

  createWork(
    input: { projectId: string; workspaceId?: string; appId: string; appVersion: string; title: string; goal?: string },
    signal?: AbortSignal,
  ): Promise<WorkbenchItem> {
    return this.call('POST', '/api/works', input, signal) as Promise<WorkbenchItem>;
  }

  workDraft(workId: string, signal?: AbortSignal): Promise<WorkDraft> {
    return this.call('GET', `/api/works/${encodeURIComponent(workId)}/draft`, undefined, signal) as Promise<WorkDraft>;
  }

  saveWorkDraft(workId: string, text: string, expectedRevision: number, signal?: AbortSignal): Promise<WorkDraft> {
    return this.call(
      'PUT',
      `/api/works/${encodeURIComponent(workId)}/draft`,
      { text, expectedRevision },
      signal,
    ) as Promise<WorkDraft>;
  }

  /** Start one enterprise execution on this Work; the control plane freezes the model snapshot.
   *  Both page launch (`source: 'page'`) and chat follow-up (`source: 'chat'`) go through this
   *  one contract; lineage is a control-plane fact, not a client request field (CR-04). */
  createRun(
    workId: string,
    input: CreateRunInput,
    signal?: AbortSignal,
  ): Promise<RunSummary> {
    return this.call('POST', `/api/works/${encodeURIComponent(workId)}/runs`, input, signal) as Promise<RunSummary>;
  }

  /** Pending and settled questions for one execution (answers included, same principal). */
  runInteractions(runId: string, signal?: AbortSignal): Promise<{ total: number; items: InteractionItem[] }> {
    return this.call('GET', `/api/runs/${encodeURIComponent(runId)}/interactions`, undefined, signal) as Promise<{
      total: number;
      items: InteractionItem[];
    }>;
  }

  /** Business review records for one execution. */
  runReviews(runId: string, signal?: AbortSignal): Promise<{ items: ReviewItem[] }> {
    return this.call('GET', `/api/runs/${encodeURIComponent(runId)}/reviews`, undefined, signal) as Promise<{
      items: ReviewItem[];
    }>;
  }

  /** Request a business review of a succeeded run; the server refuses anything else. */
  requestReview(runId: string, note?: string, signal?: AbortSignal): Promise<ReviewItem> {
    return this.call('POST', `/api/runs/${encodeURIComponent(runId)}/reviews`, note ? { note } : {}, signal) as Promise<ReviewItem>;
  }

  /** Record a review decision with CAS on the review revision (W4/R5). A bound record requires
   *  `expectedManifestDigest` — echo the digest the record froze; a legacy run-only record must
   *  not send one (the server rejects a digest it cannot bind). */
  decideReview(
    reviewId: string,
    decision: 'APPROVED' | 'REJECTED',
    expectedRevision: number,
    target: { expectedManifestDigest?: string; note?: string } = {},
    signal?: AbortSignal,
  ): Promise<ReviewItem> {
    return this.call('POST', `/api/reviews/${encodeURIComponent(reviewId)}/decision`, {
      decision,
      expectedRevision,
      ...(target.expectedManifestDigest ? { expectedManifestDigest: target.expectedManifestDigest } : {}),
      ...(target.note ? { note: target.note } : {}),
    }, signal) as Promise<ReviewItem>;
  }

  /** Knowledge review (H03-04): list candidates visible to the review face (read-only).
   *  Returns { items: KnowledgeReviewCandidate[] }; the review face renders them without
   *  any activation entry and never leaks candidate counts to business Run views. */
  knowledgeReviewCandidates(signal?: AbortSignal): Promise<{ items: KnowledgeReviewCandidate[] }> {
    return this.call('GET', '/api/knowledge/review/candidates', undefined, signal) as Promise<{
      items: KnowledgeReviewCandidate[];
    }>;
  }

  /** Knowledge review (H03-04): operator acceptance command for one candidate.
   *  Frontend only sends the command; the actual activation decision goes through the backend
   *  standard transaction (no client-side bypass, no model self-approval). */
  acceptKnowledgeCandidate(candidateId: string, expectedRevision: number, signal?: AbortSignal): Promise<KnowledgeReviewCandidate> {
    return this.call('POST', '/api/knowledge/review/candidates/accept', { candidateId, expectedRevision }, signal) as Promise<
      KnowledgeReviewCandidate
    >;
  }

  /** Knowledge review (Phase 0 激活审计/撤回视图): operator state disposition command.
   *  Sends the command to the backend standard transaction; the state transition, reason
   *  validation and audit event are all server-owned. `state` is the retired-state vocabulary
   *  shared with platform-knowledge (REVOKED / SUPERSEDED / CONFLICT); `reason` is required by
   *  the authoritative service and `code` stays optional. Failures surface as PlatformApiError —
   *  never swallowed. */
  setKnowledgeReviewCandidateState(
    candidateId: string,
    expectedRevision: number,
    state: 'REVOKED' | 'SUPERSEDED' | 'CONFLICT',
    reason: string,
    code?: string,
    signal?: AbortSignal,
  ): Promise<KnowledgeReviewCandidate> {
    return this.call('POST', '/api/knowledge/review/candidates/state', {
      candidateId,
      expectedRevision,
      state,
      reason,
      ...(code === undefined ? {} : { code }),
    }, signal) as Promise<KnowledgeReviewCandidate>;
  }

  /** KG5 r1 审核页独立盘点摘要（只读）：GET /api/knowledge/review/inventory。
   *  统计由服务端计算（签发器不可用不影响独立统计）；授权拒绝与数据异常由调用方显式呈现，
   *  不得伪装为 0 或空。盘点是只读统计，不代表审核授权。 */
  knowledgeReviewInventory(signal?: AbortSignal): Promise<KnowledgeReviewInventorySummary> {
    return this.call('GET', '/api/knowledge/review/inventory', undefined, signal) as Promise<KnowledgeReviewInventorySummary>;
  }

  /** KG5 r1 候选暂隔/恢复（可逆、证据留痕）：仅对服务端返回明确 holdVersion:number + held:boolean
   *  的行可操作；expectedVersion 用该行 holdVersion（CAS）。证据编号仅限不含正文的系统引用；
   *  reasonCode 属暂隔理由枚举（恢复固定 RELEASE_HOLD）。状态迁移、防重复与审计事件都在
   *  服务端标准事务内；失败以 PlatformApiError 显式上抛，不静默、前端不自动改任何状态。 */
  setKnowledgeReviewCandidateHold(
    input: {
      knowledgeId: string;
      revision: number;
      expectedVersion: number;
      held: boolean;
      reasonCode: KnowledgeReviewHoldReasonCode;
      evidenceRef: string;
    },
    signal?: AbortSignal,
  ): Promise<KnowledgeReviewHoldResult> {
    return this.call('POST', '/api/knowledge/review/hold', { ...input }, signal) as Promise<KnowledgeReviewHoldResult>;
  }

  /** U-05 审核面验收回执（只读）：回执台账与验收事件，供评审面展示与导出。 */
  knowledgeReviewReceipts(
    candidateId: string,
    signal?: AbortSignal,
  ): Promise<{ receipts: KnowledgeReviewReceipt[]; acceptedEvents: KnowledgeReviewAcceptedEvent[] }> {
    return this.call('GET', `/api/knowledge/review/receipts?candidateId=${encodeURIComponent(candidateId)}`, undefined, signal) as Promise<{
      receipts: KnowledgeReviewReceipt[];
      acceptedEvents: KnowledgeReviewAcceptedEvent[];
    }>;
  }

  /** U-05 审核面回执导出（只读）：控制面返回 text/csv 附件正文，由调用方落盘。 */
  async exportKnowledgeReviewReceipts(candidateId: string, signal?: AbortSignal): Promise<string> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/api/knowledge/review/receipts/export?candidateId=${encodeURIComponent(candidateId)}`,
      { headers: { accept: 'text/csv' }, ...(signal ? { signal } : {}) },
    );
    const text = await response.text();
    if (!response.ok) {
      // 非 JSON 错误正文退回通用错误码，不抛裸 SyntaxError（W-15）。
      let payload: { code?: string; detail?: string } | null = null;
      try { payload = text ? (JSON.parse(text) as { code?: string; detail?: string }) : null; } catch { payload = null; }
      throw new PlatformApiError(payload?.code ?? 'PLATFORM_OPERATION_FAILED', response.status, payload?.detail);
    }
    return text;
  }

  /** KNW-10 named evidence acceptance: read one knowledge revision through the validation lens.
   *  The control plane resolves the viewer (subject / role / case authorization) server-side and
   *  returns the structured finding with audit evidence; identity, role and authorization denials
   *  arrive as control-plane error codes, lens denials as evidence.allowed=false with evidence.code.
   *  `revision` is optional: omitted means the record's current revision. */
  knowledgeLensRead(knowledgeId: string, revision?: number, signal?: AbortSignal): Promise<KnowledgeLensReadResult> {
    return this.call('POST', '/api/knowledge/lens/read', {
      knowledgeId,
      ...(revision === undefined ? {} : { revision }),
    }, signal) as Promise<KnowledgeLensReadResult>;
  }

  /** Answer one native question. A late, duplicate or post-terminal answer is rejected by the server. */
  answerInteraction(interactionId: string, answers: Array<{ id: string; selected: string[]; custom?: string }>): Promise<InteractionItem> {
    return this.call(
      'POST',
      `/api/interactions/${encodeURIComponent(interactionId)}/answer`,
      { answer: { answers } },
    ) as Promise<InteractionItem>;
  }

  /** Execution domains visible to this principal; empty means a binding must register one first. */
  domains(signal?: AbortSignal): Promise<{ items: ExecutionDomainItem[] }> {
    return this.call('GET', '/api/domains', undefined, signal) as Promise<{ items: ExecutionDomainItem[] }>;
  }

  /** Register an execution domain. For the local deployment this is the operator's own machine. */
  createDomain(
    input: { kind?: 'local' | 'hosted'; owner?: string; capabilities?: string[] },
    signal?: AbortSignal,
  ): Promise<ExecutionDomainItem> {
    return this.call('POST', '/api/domains', input, signal) as Promise<ExecutionDomainItem>;
  }

  /** Bind a Work to the real native Session id the native create returned. */
  bindWorkSession(
    workId: string,
    input: { domainId: string; sessionId: string; releaseDigest: string; workspaceId?: string; relation?: 'primary' | 'fork' | 'reopened'; sourceWorkId?: string },
    signal?: AbortSignal,
  ): Promise<WorkSessionBindingItem> {
    return this.call('POST', `/api/works/${encodeURIComponent(workId)}/bindings`, input, signal) as Promise<WorkSessionBindingItem>;
  }

  // ── WP-14 视图模型数据端点（控制面由另一路实现；端点未就绪时调用方显示失败态） ──

  /** E1 `GET /works/:id/formation`：该工作的队形视图（步骤、降级与裁定记录）。 */
  workFormation(workId: string, signal?: AbortSignal): Promise<FormationView> {
    return this.call('GET', `/api/works/${encodeURIComponent(workId)}/formation`, undefined, signal) as Promise<FormationView>;
  }

  /** `POST /works/:id/formation`：为该工作发起默认场景队形；已有活动队形时报 FORMATION_ACTIVE_EXISTS。 */
  startWorkFormation(workId: string, signal?: AbortSignal): Promise<FormationView> {
    return this.call('POST', `/api/works/${encodeURIComponent(workId)}/formation`, {}, signal) as Promise<FormationView>;
  }

  /** E2 `GET /works/:id/plan-activity`：服务端已按查看者裁剪的计划活动输入。
   *  客户端不再二次裁剪；只把它交给 `buildPlanActivityView` 做展示整形。 */
  workPlanActivity(workId: string, signal?: AbortSignal): Promise<PlanActivityInput> {
    return this.call('GET', `/api/works/${encodeURIComponent(workId)}/plan-activity`, undefined, signal) as Promise<PlanActivityInput>;
  }

  /** E3 `GET /works/:id/plan`：计划快照与步骤状态账（`computeReassign` 输入去掉 `changes`）。 */
  workPlan(workId: string, signal?: AbortSignal): Promise<Omit<ComputeReassignInput, 'changes'>> {
    return this.call('GET', `/api/works/${encodeURIComponent(workId)}/plan`, undefined, signal) as Promise<
      Omit<ComputeReassignInput, 'changes'>
    >;
  }

  /** E4 `POST /works/:id/plan/reassign`：改派未开始步骤；修订不符由服务端拒改并返回错误码。 */
  reassignWorkPlan(
    workId: string,
    body: { changes: readonly ReassignChange[]; expectedPlanRevision: number },
    signal?: AbortSignal,
  ): Promise<ReassignOutcome> {
    return this.call('POST', `/api/works/${encodeURIComponent(workId)}/plan/reassign`, body, signal) as Promise<ReassignOutcome>;
  }

  /** E5 `GET /coverage-matrix`：覆盖矩阵的输入事实（插件 × 场景族 × 页集合 × EDC 族）。 */
  coverageMatrix(signal?: AbortSignal): Promise<CoverageMatrixInput> {
    return this.call('GET', '/api/coverage-matrix', undefined, signal) as Promise<CoverageMatrixInput>;
  }

  /** E6 `GET /projects/:id/profile`：项目档案面板的输入事实。 */
  projectProfile(projectId: string, signal?: AbortSignal): Promise<ProjectProfileInput> {
    return this.call('GET', `/api/projects/${encodeURIComponent(projectId)}/profile`, undefined, signal) as Promise<ProjectProfileInput>;
  }

  /** E7 `GET /issues?workId=&runId=`：按工作/运行过滤的问题清单。 */
  issues(
    filter: { workId?: string; runId?: string } = {},
    signal?: AbortSignal,
  ): Promise<{ items: WorkbenchIssue[] }> {
    const query = new URLSearchParams();
    if (filter.workId) query.set('workId', filter.workId);
    if (filter.runId) query.set('runId', filter.runId);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.call('GET', `/api/issues${suffix}`, undefined, signal) as Promise<{ items: WorkbenchIssue[] }>;
  }

  /** `POST /runs/:runId/findings/:key/answer`：提交一条发现项回答，成功返回更新后的同形条目。
   *  expectedRevision 是读到的修订号；过期由服务端回 ISSUE_REVISION_STALE，不覆盖他人回答。 */
  answerRunFinding(
    runId: string,
    findingKey: string,
    body: IssueAnswerRequest,
    signal?: AbortSignal,
  ): Promise<WorkbenchIssue> {
    return this.call(
      'POST',
      `/api/runs/${encodeURIComponent(runId)}/findings/${encodeURIComponent(findingKey)}/answer`,
      body,
      signal,
    ) as Promise<WorkbenchIssue>;
  }

  /** E8 `GET /runs/:id/knowledge-citations`：该运行的知识引用四要素输入列表。 */
  runKnowledgeCitations(runId: string, signal?: AbortSignal): Promise<{ items: KnowledgeCitationInput[] }> {
    return this.call('GET', `/api/runs/${encodeURIComponent(runId)}/knowledge-citations`, undefined, signal) as Promise<{ items: KnowledgeCitationInput[] }>;
  }

  /** KNW-17 `GET /knowledge/citations?runId=`：知识引用四要素展示项（缺失为 null，unknown 标缺要素）。 */
  knowledgeCitations(runId: string, signal?: AbortSignal): Promise<{ items: KnowledgeCitationDisplayItem[] }> {
    const query = new URLSearchParams({ runId });
    return this.call('GET', `/api/knowledge/citations?${query.toString()}`, undefined, signal) as Promise<{
      items: KnowledgeCitationDisplayItem[];
    }>;
  }

  /** E9 `GET /runs/:id/model-route`：该运行的模型路由事实（声明/配置/探测/成功四态输入）。 */
  runModelRoute(runId: string, signal?: AbortSignal): Promise<ModelRouteFacts> {
    return this.call('GET', `/api/runs/${encodeURIComponent(runId)}/model-route`, undefined, signal) as Promise<ModelRouteFacts>;
  }

  // ── WP-13 决定包、全局停止与审计端点（控制面由另一路实现；端点未就绪时调用方显示失败态） ──

  /** `GET /decisions/todo`：当前主体的未决决定包，最早到期在前。 */
  decisionTodo(
    page: { limit?: number; offset?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ items: DecisionPackageView[]; total: number }> {
    const query = new URLSearchParams();
    if (page.limit !== undefined) query.set('limit', String(page.limit));
    if (page.offset !== undefined) query.set('offset', String(page.offset));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.call('GET', `/api/decisions/todo${suffix}`, undefined, signal) as Promise<{
      items: DecisionPackageView[];
      total: number;
    }>;
  }

  /** `GET /decisions`：按运行、工作、状态与负责人筛选决定包。 */
  decisions(
    filter: { runId?: string; workId?: string; status?: DecisionPackageStatus; assignee?: string; limit?: number; offset?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ items: DecisionPackageView[]; total: number }> {
    const query = new URLSearchParams();
    if (filter.runId) query.set('runId', filter.runId);
    if (filter.workId) query.set('workId', filter.workId);
    if (filter.status) query.set('status', filter.status);
    if (filter.assignee) query.set('assignee', filter.assignee);
    if (filter.limit !== undefined) query.set('limit', String(filter.limit));
    if (filter.offset !== undefined) query.set('offset', String(filter.offset));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.call('GET', `/api/decisions${suffix}`, undefined, signal) as Promise<{
      items: DecisionPackageView[];
      total: number;
    }>;
  }

  /** `GET /decisions/:id`：一个决定包的完整事实。 */
  decision(packageId: string, signal?: AbortSignal): Promise<DecisionPackageView> {
    return this.call('GET', `/api/decisions/${encodeURIComponent(packageId)}`, undefined, signal) as Promise<DecisionPackageView>;
  }

  /** `POST /decisions/:id/decide`：提交裁决；已关闭或已到期的包由服务端拒收。 */
  decideDecision(
    packageId: string,
    body: { outcome: 'approve' | 'reject'; note: string },
    signal?: AbortSignal,
  ): Promise<DecisionPackageView> {
    return this.call('POST', `/api/decisions/${encodeURIComponent(packageId)}/decide`, body, signal) as Promise<DecisionPackageView>;
  }

  /** `POST /decisions/:id/withdraw`：撤回决定包。 */
  withdrawDecision(
    packageId: string,
    body: { reason?: string } = {},
    signal?: AbortSignal,
  ): Promise<DecisionPackageView> {
    return this.call('POST', `/api/decisions/${encodeURIComponent(packageId)}/withdraw`, body, signal) as Promise<DecisionPackageView>;
  }

  /** `POST /decisions/:id/reassign`：把决定包改派给另一位负责人。 */
  reassignDecision(
    packageId: string,
    body: { assignee: string; reason?: string },
    signal?: AbortSignal,
  ): Promise<DecisionPackageView> {
    return this.call('POST', `/api/decisions/${encodeURIComponent(packageId)}/reassign`, body, signal) as Promise<DecisionPackageView>;
  }

  /** `GET /global-stop`：全局停止开关的当前状态与代次。 */
  globalStop(signal?: AbortSignal): Promise<GlobalStopView> {
    return this.call('GET', '/api/global-stop', undefined, signal) as Promise<GlobalStopView>;
  }

  /** `POST /global-stop/trigger`：触发全局停止（原因必填）。 */
  triggerGlobalStop(body: { reason: string }, signal?: AbortSignal): Promise<GlobalStopView> {
    return this.call('POST', '/api/global-stop/trigger', body, signal) as Promise<GlobalStopView>;
  }

  /** `POST /global-stop/release`：解除全局停止；确认人由服务端记入审计。 */
  releaseGlobalStop(body: { confirmationBy: string; reason?: string }, signal?: AbortSignal): Promise<GlobalStopView> {
    return this.call('POST', '/api/global-stop/release', body, signal) as Promise<GlobalStopView>;
  }

  /** `GET /audit`：按动作类型检索审计链。 */
  auditEntries(
    filter: { action?: string; limit?: number; offset?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ items: AuditEntryView[]; total: number }> {
    const query = new URLSearchParams();
    if (filter.action) query.set('action', filter.action);
    if (filter.limit !== undefined) query.set('limit', String(filter.limit));
    if (filter.offset !== undefined) query.set('offset', String(filter.offset));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.call('GET', `/api/audit${suffix}`, undefined, signal) as Promise<{
      items: AuditEntryView[];
      total: number;
    }>;
  }

  /** `GET /audit/integrity`：审计链的连续性事实与首个断点序号。 */
  auditIntegrity(signal?: AbortSignal): Promise<AuditIntegrityView> {
    // 全链摘要要遍历整条审计链，允许比普通读更长的超时。
    return this.call('GET', '/api/audit/integrity', undefined, signal, this.slowTimeoutMs) as Promise<AuditIntegrityView>;
  }

  /** `GET /audit/autonomy`：按事件类型等条件检索自治审计事件；空串与 undefined 的参数不带。 */
  auditAutonomy(
    filter: {
      type?: string;
      actor?: string;
      action?: string;
      traceId?: string;
      from?: string;
      to?: string;
      limit?: number;
      offset?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<{ items: AutonomyAuditEntryView[]; total: number }> {
    const query = new URLSearchParams();
    if (filter.type) query.set('type', filter.type);
    if (filter.actor) query.set('actor', filter.actor);
    if (filter.action) query.set('action', filter.action);
    if (filter.traceId) query.set('traceId', filter.traceId);
    if (filter.from) query.set('from', filter.from);
    if (filter.to) query.set('to', filter.to);
    if (filter.limit !== undefined) query.set('limit', String(filter.limit));
    if (filter.offset !== undefined) query.set('offset', String(filter.offset));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.call('GET', `/api/audit/autonomy${suffix}`, undefined, signal) as Promise<{
      items: AutonomyAuditEntryView[];
      total: number;
    }>;
  }

  /** `GET /audit/completeness`：自治审计四要素的齐全条数与占比（没有事件时 ratio 为 null）。 */
  auditCompleteness(
    filter: { type?: string; from?: string; to?: string } = {},
    signal?: AbortSignal,
  ): Promise<AutonomyCompletenessView> {
    const query = new URLSearchParams();
    if (filter.type) query.set('type', filter.type);
    if (filter.from) query.set('from', filter.from);
    if (filter.to) query.set('to', filter.to);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.call('GET', `/api/audit/completeness${suffix}`, undefined, signal, this.slowTimeoutMs) as Promise<AutonomyCompletenessView>;
  }

  // ── 训练控制器（U-01～U-04）：控制面按同一合同实现；端点未就绪时调用方显示失败态 ──

  /** `GET /training/projects`：训练项目清单；母本摘要只以存在性外发。 */
  async listTrainingProjects(signal?: AbortSignal): Promise<{ items: TrainingProjectView[] }> {
    return await this.call('GET', '/api/training/projects', undefined, signal) as { items: TrainingProjectView[] };
  }

  /** `POST /training/projects`：登记项目（必填项由服务端复核，缺项即拒收）。 */
  createTrainingProject(
    input: TrainingProjectInput,
    signal?: AbortSignal,
  ): Promise<TrainingProjectView> {
    return this.call('POST', '/api/training/projects', input, signal) as Promise<TrainingProjectView>;
  }

  /** `GET /training/projects/:id`：一个项目的当前事实与修订号。 */
  trainingProject(projectId: string, signal?: AbortSignal): Promise<TrainingProjectView> {
    return this.call(
      'GET',
      `/api/training/projects/${encodeURIComponent(projectId)}`,
      undefined,
      signal,
    ) as Promise<TrainingProjectView>;
  }

  /** `POST /training/projects/:id/baseline`：九项基线首冻（REGISTERED 专用）。 */
  freezeTrainingBaseline(
    projectId: string,
    baseline: Record<string, TrainingBaselineItem>,
    signal?: AbortSignal,
  ): Promise<TrainingProjectView> {
    return this.call(
      'POST',
      `/api/training/projects/${encodeURIComponent(projectId)}/baseline`,
      { baseline },
      signal,
    ) as Promise<TrainingProjectView>;
  }

  /** `POST /training/projects/:id/baseline/recompute`：重算基线另起新列，不原地改值。 */
  recomputeTrainingBaseline(
    projectId: string,
    baseline: Record<string, TrainingBaselineItem>,
    signal?: AbortSignal,
  ): Promise<TrainingProjectView> {
    return this.call(
      'POST',
      `/api/training/projects/${encodeURIComponent(projectId)}/baseline/recompute`,
      { baseline },
      signal,
    ) as Promise<TrainingProjectView>;
  }

  /** `POST /training/projects/:id/transition`：项目状态推进，带读取时的修订号。 */
  transitionTrainingProject(
    projectId: string,
    body: { to: TrainingProjectState; expectedRevision: string },
    signal?: AbortSignal,
  ): Promise<TrainingProjectView> {
    return this.call(
      'POST',
      `/api/training/projects/${encodeURIComponent(projectId)}/transition`,
      body,
      signal,
    ) as Promise<TrainingProjectView>;
  }

  /** `POST /training/projects/:id/als-exemption`：ALS 豁免口径裁定（U-01/H-12）。 */
  setTrainingProjectAlsExemption(
    projectId: string,
    body: { status: TrainingAlsExemptionStatus; reason?: string },
    signal?: AbortSignal,
  ): Promise<TrainingProjectView> {
    return this.call(
      'POST',
      `/api/training/projects/${encodeURIComponent(projectId)}/als-exemption`,
      body,
      signal,
    ) as Promise<TrainingProjectView>;
  }

  /** `GET /training/rounds?projectId=`：轮次清单，每条带修订号与缺失闸。 */
  async listTrainingRounds(projectId?: string, signal?: AbortSignal): Promise<{ items: TrainingRoundView[] }> {
    const suffix = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    return await this.call('GET', `/api/training/rounds${suffix}`, undefined, signal) as { items: TrainingRoundView[] };
  }

  /** `POST /training/rounds`：在已冻结基线的项目下建一轮（R0..R5 各一轮）。 */
  createTrainingRound(
    body: { projectId: string; kind: TrainingRoundKind },
    signal?: AbortSignal,
  ): Promise<TrainingRoundView> {
    return this.call('POST', '/api/training/rounds', body, signal) as Promise<TrainingRoundView>;
  }

  /** `GET /training/rounds/:id`：轮次详情，含当前缺失闸清单。 */
  trainingRound(roundId: string, signal?: AbortSignal): Promise<TrainingRoundView> {
    return this.call(
      'GET',
      `/api/training/rounds/${encodeURIComponent(roundId)}`,
      undefined,
      signal,
    ) as Promise<TrainingRoundView>;
  }

  /** `POST /training/rounds/:id/transition`：轮次状态推进，修订号不符即 409。 */
  transitionTrainingRound(
    roundId: string,
    body: { to: TrainingRoundState; expectedRevision: string },
    signal?: AbortSignal,
  ): Promise<TrainingRoundView> {
    return this.call(
      'POST',
      `/api/training/rounds/${encodeURIComponent(roundId)}/transition`,
      body,
      signal,
    ) as Promise<TrainingRoundView>;
  }

  /** `POST /training/rounds/:id/stop`：轮次停止事件（事件文本原样追加到 stopEvents）。 */
  stopTrainingRound(
    roundId: string,
    body: { event: string; expectedRevision: string },
    signal?: AbortSignal,
  ): Promise<TrainingRoundView> {
    return this.call(
      'POST',
      `/api/training/rounds/${encodeURIComponent(roundId)}/stop`,
      body,
      signal,
    ) as Promise<TrainingRoundView>;
  }

  /** `POST /training/rounds/:id/acceptance`：单项验收结论（键=验收项编号）。 */
  setTrainingRoundAcceptance(
    roundId: string,
    body: { key: string; verdict: string; expectedRevision: string },
    signal?: AbortSignal,
  ): Promise<TrainingRoundView> {
    return this.call(
      'POST',
      `/api/training/rounds/${encodeURIComponent(roundId)}/acceptance`,
      body,
      signal,
    ) as Promise<TrainingRoundView>;
  }

  /** `POST /training/rounds/:id/process-audit`：R2 过程审计标记。 */
  markTrainingRoundProcessAudit(
    roundId: string,
    body: { done: boolean; expectedRevision: string },
    signal?: AbortSignal,
  ): Promise<TrainingRoundView> {
    return this.call(
      'POST',
      `/api/training/rounds/${encodeURIComponent(roundId)}/process-audit`,
      body,
      signal,
    ) as Promise<TrainingRoundView>;
  }

  /** `POST /training/rounds/:id/classification-coverage`：六分类覆盖率（0..1）。 */
  setTrainingRoundClassificationCoverage(
    roundId: string,
    body: { coverage: number; expectedRevision: string },
    signal?: AbortSignal,
  ): Promise<TrainingRoundView> {
    return this.call(
      'POST',
      `/api/training/rounds/${encodeURIComponent(roundId)}/classification-coverage`,
      body,
      signal,
    ) as Promise<TrainingRoundView>;
  }

  /** `GET /training/rounds/:id/classification-items`：差异复盘清单（U-04）。 */
  async listTrainingClassificationItems(
    roundId: string,
    signal?: AbortSignal,
  ): Promise<{ items: TrainingClassificationItemView[] }> {
    return await this.call(
      'GET',
      `/api/training/rounds/${encodeURIComponent(roundId)}/classification-items`,
      undefined,
      signal,
    ) as { items: TrainingClassificationItemView[] };
  }

  /** `POST /training/rounds/:id/classification-items`：录一条差异复盘，itemId 重复即覆盖。 */
  recordTrainingClassificationItem(
    roundId: string,
    body: {
      itemId: string;
      category: TrainingClassificationCategory;
      disposition: TrainingClassificationDisposition;
      evidenceRef?: string;
    },
    signal?: AbortSignal,
  ): Promise<TrainingRoundView> {
    return this.call(
      'POST',
      `/api/training/rounds/${encodeURIComponent(roundId)}/classification-items`,
      body,
      signal,
    ) as Promise<TrainingRoundView>;
  }

  /** `POST /training/rounds/:id/arms`：派发双臂之一（OFF/ON 各一条，冻结项原样记录）。 */
  planTrainingArm(
    roundId: string,
    body: { knowledgeMode: TrainingArmMode; spec?: TrainingArmPlanSpec },
    signal?: AbortSignal,
  ): Promise<TrainingArmView> {
    return this.call(
      'POST',
      `/api/training/rounds/${encodeURIComponent(roundId)}/arms`,
      body,
      signal,
    ) as Promise<TrainingArmView>;
  }

  /** `POST /training/arms/:id/bind`：绑定 Run 与五项冻结指纹（合同未带修订号）。 */
  bindTrainingArm(
    armId: string,
    binding: TrainingArmBinding,
    signal?: AbortSignal,
  ): Promise<TrainingArmView> {
    return this.call(
      'POST',
      `/api/training/arms/${encodeURIComponent(armId)}/bind`,
      binding,
      signal,
    ) as Promise<TrainingArmView>;
  }

  /** `POST /training/arms/:id/transition`：臂状态推进，请求体带目标状态与读取时的修订号。 */
  transitionTrainingArm(
    armId: string,
    body: { to: TrainingArmState; expectedRevision: string },
    signal?: AbortSignal,
  ): Promise<TrainingArmView> {
    return this.call(
      'POST',
      `/api/training/arms/${encodeURIComponent(armId)}/transition`,
      body,
      signal,
    ) as Promise<TrainingArmView>;
  }

  /** `POST /training/arms/:id/score`：臂评分（指标值可留 null，不伪装 0；合同未带修订号）。 */
  /** `POST /training/arms/:id/score`：臂评分（指标值可留 null，不伪装 0；可带 column 归列）。 */
  scoreTrainingArm(
    armId: string,
    score: Record<string, number | null>,
    options: { column?: TrainingScoreColumn } = {},
    signal?: AbortSignal,
  ): Promise<TrainingArmView> {
    return this.call(
      'POST',
      `/api/training/arms/${encodeURIComponent(armId)}/score`,
      { score, ...(options.column === undefined ? {} : { column: options.column }) },
      signal,
    ) as Promise<TrainingArmView>;
  }

  /** `GET /training/rounds/:id/delta?metric=`：R5 双臂差值（on - off），缺一臂即无值。 */
  trainingArmDelta(roundId: string, metric: string, signal?: AbortSignal): Promise<TrainingArmDeltaView> {
    return this.call(
      'GET',
      `/api/training/rounds/${encodeURIComponent(roundId)}/delta?metric=${encodeURIComponent(metric)}`,
      undefined,
      signal,
    ) as Promise<TrainingArmDeltaView>;
  }

  /** `GET /training/rounds/:id/score-report`：U-06 评分报告（三列/分层/误报/门）。 */
  getTrainingScoreReport(roundId: string, signal?: AbortSignal): Promise<TrainingScoreReportView> {
    return this.call(
      'GET',
      `/api/training/rounds/${encodeURIComponent(roundId)}/score-report`,
      undefined,
      signal,
    ) as Promise<TrainingScoreReportView>;
  }
}

/** 决定包状态：未决、已升级、已裁决、已到期、已撤回。 */
export type DecisionPackageStatus = 'PENDING' | 'ESCALATED' | 'DECIDED' | 'EXPIRED' | 'WITHDRAWN';

/** 一条证据引用：ref 是可定位坐标，label 是人读说明。 */
export interface DecisionEvidenceRef {
  ref: string;
  label?: string;
}

/** 一个可选方案：id 与说明；其余字段原样保留由界面逐项展示。 */
export interface DecisionOption {
  id: string;
  description?: string;
  [key: string]: unknown;
}

/** 已有裁决：结论、裁决人、说明与时刻。 */
export interface DecisionRecord {
  outcome: 'approve' | 'reject';
  actor: string;
  note: string;
  at: string;
  [key: string]: unknown;
}

/** 决定包的正文：证据、方案、推荐、反方证据、被否方案、有效期、等待策略与路由。 */
export interface DecisionPackage {
  evidence: DecisionEvidenceRef[];
  options: DecisionOption[];
  recommendation: string;
  counterEvidence: DecisionEvidenceRef[];
  rejectedOptions: string[];
  validUntil: string | null;
  waitPolicy: string;
  routing: {
    postId: string;
    level: number;
    assignees: string[];
    escalatedAt: string[];
    manualDispatch?: { actor: string; at: string; reason: string };
  };
  defaultAction: 'view-evidence';
  decision?: DecisionRecord;
}

/** 决定包视图：一条待办或已裁决记录的全部事实。 */
export interface DecisionPackageView {
  packageId: string;
  runId: string;
  workId: string | null;
  scenarioId: string;
  subject: string;
  status: DecisionPackageStatus;
  level: number;
  validUntil: string | null;
  createdAt: string;
  updatedAt: string;
  package: DecisionPackage;
}

/** 全局停止状态：是否激活、代次与触发 / 解除记录。 */
export interface GlobalStopView {
  active: boolean;
  epoch: number;
  triggeredBy?: string;
  triggeredAt?: string;
  releasedBy?: string;
  releasedAt?: string;
}

/** 一条审计记录：序号、操作者、动作、对象、细节与时刻。 */
export interface AuditEntryView {
  sequence: number;
  actor: string;
  action: string;
  target: string;
  details: unknown;
  createdAt: string;
}

/** 审计链完整性：是否连续、条目数、链头摘要与首个断点序号。 */
export interface AuditIntegrityView {
  continuous: boolean;
  entries: number;
  headDigest: string;
  firstBrokenSequence: number | null;
}

/** 一条自治审计事件：四要素（事件类型、操作者、动作、结果）与追溯用的 traceId、文档原文。 */
export interface AutonomyAuditEntryView {
  sequence: number;
  eventId: string;
  traceId: string | null;
  eventType: string;
  tenantId: string | null;
  actor: string | null;
  action: string | null;
  autonomyLevel: string | null;
  outcome: string | null;
  /** OPS-02「依据」：服务端 basis 出口字段，缺省为 null。 */
  basis?: string | null;
  /** OPS-02「档位」：服务端 level 出口字段（autonomy_level 的别名）。 */
  level?: string | null;
  at: string;
  document: string;
}

/** 自治审计四要素齐全率：总数、齐全条数与占比；没有事件时占比为 null。 */
export interface AutonomyCompletenessView {
  total: number;
  complete: number;
  ratio: number | null;
}

export interface SubmissionItem {
  submissionId: string;
  workId: string;
  domainId: string;
  sessionId: string;
  requestId: string;
  inputDigest: string;
  submittedBy: string;
  state: 'RECORDED' | 'ACCEPTED' | 'CONSUMED' | 'UNKNOWN' | 'REJECTED';
  admission?: string;
  consumedAt?: string;
  createdAt: string;
  updatedAt: string;
}

// ── 训练控制器（U-01～U-04）的对外形状 ──────────────────────────────────────
// 与服务端视图同构：项目视图剥掉母本摘要、只给 masterDigestPresent；项目与轮次视图带
// revision（写操作的乐观并发凭据），轮次视图另带 missingGates（空数组才可推进）。

/** 项目状态：草稿 → 已登记 → 基线已冻结 → 活动中，另有暂停、关闭与作废。 */
export type TrainingProjectState = 'DRAFT' | 'REGISTERED' | 'BASELINE_FROZEN' | 'ACTIVE' | 'SUSPENDED' | 'CLOSED' | 'ABORTED';

/** 轮次状态：待备 → 就绪 → 运行 → 复盘，复盘后验收或判无效，另有中止。 */
export type TrainingRoundState = 'PENDING' | 'READY' | 'RUNNING' | 'REVIEW' | 'ACCEPTED' | 'INVALID' | 'ABORTED';

/** 臂状态：已计划 → 已绑定 → 已派发 → 已终止 → 已评分。 */
export type TrainingArmState = 'PLANNED' | 'BOUND' | 'DISPATCHED' | 'TERMINATED' | 'SCORED';

/** 轮次编号：R0..R5 各一轮。 */
export type TrainingRoundKind = 'R0' | 'R1' | 'R2' | 'R3' | 'R4' | 'R5';

/** 臂的知识模式：同一轮两臂只差这一项（OFF 臂不承载知识快照）。 */
export type TrainingArmMode = 'OFF' | 'ON';

/** 一份输入工件：逻辑名、sha256 与类型；脱敏状态未记录时留空。 */
export interface TrainingInput {
  logicalName: string;
  sha256: string;
  type: string;
  desensStatus?: string;
}

/** ALS 豁免口径（U-01/H-12）：未定夺 PENDING；EXEMPT = 已裁定豁免，REQUIRED = 必须执行。 */
export type TrainingAlsExemptionStatus = 'PENDING' | 'EXEMPT' | 'REQUIRED';

/** 项目级 ALS 豁免裁定记录（PENDING 起 R1 禁跑）。 */
export interface TrainingAlsExemptionView {
  status: TrainingAlsExemptionStatus;
  reason?: string;
  decidedAt?: string;
  decidedBy?: string;
}

/** 一项基线：值与 hash 都必填，缺任一项不可冻结。 */
export interface TrainingBaselineItem {
  hash: string;
  value: string;
}

/** 登记入参：母本摘要只在登记时给出，此后仅以存在性外发；ALS 口径缺省 PENDING。 */
export interface TrainingProjectInput {
  codeName: string;
  controlledDir: string;
  inputs: TrainingInput[];
  masterDigest?: string;
  alsExemption?: { status: TrainingAlsExemptionStatus; reason?: string };
}

/** 项目视图：母本摘要只报是否存在；revision 是写操作的乐观并发凭据。 */
export interface TrainingProjectView {
  projectId: string;
  codeName: string;
  controlledDir: string;
  inputs: TrainingInput[];
  masterDigestPresent: boolean;
  baseline?: Record<string, TrainingBaselineItem>;
  baselineFrozenAt?: string;
  baselineVersion: number;
  alsExemption?: TrainingAlsExemptionView;
  state: TrainingProjectState;
  createdAt: string;
  revision: string;
}

/** 臂视图：Run 绑定、冻结指纹与评分；OFF 臂如实标注结构化禁用。 */
export interface TrainingArmView {
  armId: string;
  roundId: string;
  knowledgeMode: TrainingArmMode;
  runId?: string;
  snapshotDigest?: string;
  inputManifestDigest?: string;
  taskBookHash?: string;
  budget?: string;
  /** 评分指标键（U-06）：`precision.<layer>`/`recall.<layer>`/`fp.<kind>`，值 0..1 或 null。 */
  score?: Record<string, number | null>;
  /** 该臂评分归入的列（U-06）；缺省按回归列计。 */
  column?: TrainingScoreColumn;
  state: TrainingArmState;
  knowledgeAnnotation?: 'disabled-by-arm';
  modelSelectionId?: string;
  modelRuntimeBundleDigest?: string;
  scorerVersion?: string;
  /** 写操作的乐观并发凭据：状态迁移必须带回读取时的修订号。 */
  revision: string;
}

/** 轮次视图：状态、双臂、验收记录、覆盖率与过程审计，另带 revision 与 missingGates。 */
export interface TrainingRoundView {
  roundId: string;
  projectId: string;
  kind: TrainingRoundKind;
  state: TrainingRoundState;
  baselineVersion: number;
  arms: TrainingArmView[];
  acceptance: Record<string, string>;
  classificationCoverage?: number;
  /** R3 差异复盘逐条记录（U-04）：有记录时覆盖率由条目现算，旧数字字段仅作回退。 */
  classificationItems?: TrainingClassificationItemView[];
  processAuditDone?: boolean;
  excludedFromCurve?: boolean;
  stopEvents: string[];
  ledgerRef?: string;
  createdAt: string;
  revision: string;
  missingGates: string[];
  /** 缺失闸的人读原因（U-01：ALS 未定夺时 H-12 带原因）。 */
  gateReasons?: Record<string, string>;
}

/** 双臂计划时的冻结项：模型路由与评分器版本，双臂必须相同。 */
export interface TrainingArmPlanSpec {
  budget?: string;
  modelSelectionId?: string;
  modelRuntimeBundleDigest?: string;
  scorerVersion?: string;
}

/** 臂绑定入参：五项冻结指纹必填，仅知识模式不同（OFF 臂不承载快照）。 */
export interface TrainingArmBinding {
  runId: string;
  snapshotDigest?: string;
  inputManifestDigest: string;
  taskBookHash: string;
  modelSelectionId: string;
  modelRuntimeBundleDigest: string;
  scorerVersion: string;
  /** U-06：评分列（baseline/regression/blind）；缺省按回归列计。 */
  column?: TrainingScoreColumn;
}

/** R5 双臂差值：两臂同一指标分开出数，delta = on - off；缺一臂即为 null。 */
export interface TrainingArmDeltaView {
  off: number | null;
  on: number | null;
  delta: number | null;
}

/** U-06 评分列（与训练台账 SCORE_COLUMNS 同值，出处需求书 FR-012）。 */
export type TrainingScoreColumn = 'baseline' | 'regression' | 'blind';

/** U-06 分层主指标三层（EC / MR / Dynamic）。 */
export type TrainingScoreLayer = 'EC' | 'MR' | 'Dynamic';

/** U-06 三类误报：关键遗漏 / 虚构 / 重复。 */
export type TrainingFalsePositiveKind = 'omission' | 'fabrication' | 'duplication';

/** 一层一列的指标单元：缺数据即 null。 */
export interface TrainingScoreMetricCell {
  precision: number | null;
  recall: number | null;
}

/** 一列的聚合结果：多臂同键取中位数，另带基线 hash 与评分器版本。 */
export interface TrainingScoreColumnView {
  armCount: number;
  scoredArmCount: number;
  baselineVersion: number;
  baselineHashes: string[];
  scorerVersions: string[];
  layers: Record<TrainingScoreLayer, TrainingScoreMetricCell>;
  falsePositives: Record<TrainingFalsePositiveKind, number | null>;
}

/** 门判定：阈值、结论与未达标项（逐层逐指标）。 */
export interface TrainingScoreGateView {
  precisionThreshold: number;
  recallThreshold: number;
  passed: boolean;
  failures: string[];
}

/** U-06 评分报告：三列对照 + 分层指标 + 三类误报 + 阶段门/泛化门 + 缺数清单。 */
export interface TrainingScoreReportView {
  roundId: string;
  columns: Record<TrainingScoreColumn, TrainingScoreColumnView>;
  layers: TrainingScoreLayer[];
  falsePositives: TrainingFalsePositiveKind[];
  /** P2 阶段门（70%，回归列）。 */
  gate: TrainingScoreGateView;
  /** P3 泛化门（90%，盲测列）。 */
  generalizationGate: TrainingScoreGateView;
  missing: string[];
}

/** U-04 六分类（与训练台账 CLASSIFICATION_CATEGORIES 同值，出处需求书 FR-009）。 */
export type TrainingClassificationCategory =
  | 'project-exception'
  | 'business-misjudgment'
  | 'tool-bug'
  | 'scoring-bug'
  | 'template-issue'
  | 'transferable-method';

/** U-04 处置四类（与训练台账 CLASSIFICATION_DISPOSITIONS 同值）。 */
export type TrainingClassificationDisposition =
  | 'ticket'
  | 'scorer-revision'
  | 'project-scope'
  | 'candidate';

/** 一条差异复盘记录：六分类 + 处置去向 + 依据/目标 + 录用人时。 */
export interface TrainingClassificationItemView {
  itemId: string;
  category: TrainingClassificationCategory;
  disposition: TrainingClassificationDisposition;
  evidenceRef?: string;
  recordedAt: string;
  recordedBy: string;
}
