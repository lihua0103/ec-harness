/** 主笔草稿 / 贡献 / 整合 / 修订物化 / 独立 QC 的协作修订状态机（EL-04）。
 *
 *  状态机：FROZEN -> DRAFTED -> INTEGRATED -> MATERIALIZED -> QC_PENDING
 *    -> { REVISE（最多 2 轮自动修订）| APPROVED -> RECEIPTED -> SCORED } | ESCALATED | FAILED_TECH；
 *  并行派生显示态 PARTIAL_DRAFT（见 deriveRevisionDisplayState）。
 *
 *  约定：
 *  - 主笔只写草稿一次，绑定 draft 回执与确切工作区相对路径；
 *  - 贡献必须引用确切 artifact revision + sha256 + 服务端受信角色，拒绝「最新」/无版本引用；
 *  - 整合者对每条待处置贡献给出 accept/reject/defer 与理由码；
 *  - 每次整合提交（即使字节无变化）都经 EL-03 分配器获得新 revision、独立路径、新 QC 与新回执，
 *    同一提交的幂等重放返回原 revision 与原回执；
 *  - 修订物化只能从整合/修订态进入新 revision 的新路径，不复用旧路径；
 *  - 独立 QC 绑定 exact revision + sha256 + receiptId，旧版本或摘要不符拒绝；
 *  - 受控接管开启新 reviewAttempt（新尝试、新暂存、新预留、新围栏），旧 attempt/旧判定只留痕。
 *
 *  复用 delivery/final-receipt.ts 的回执契约与 delivery/revision-allocator.ts 的单调修订分配、
 *  资格冻结/复验与租约围栏；本模块只组合、不修改对方文件，也不自行落盘或接线。
 *  开关 `COLLAB_REVISION_FLOW` 默认关。
 */
import { randomUUID } from 'node:crypto';
import { PlatformError } from '../registry.js';
import {
  assertWorkspaceRelativePath,
  canonicalJson,
  deriveReceiptIdempotencyKey,
  digestCanonical,
  isReceiptConsumable,
  type FinalReceiptV1,
  type ReceiptArtifact,
  type ReceiptScope,
  type ReceiptStateChange,
  type ReceiptType,
  type TerminalState,
} from '../delivery/final-receipt.js';
import {
  freezeEligibility,
  InMemoryRevisionAllocator,
  recheckEligibility,
  type AllocatableReceipt,
  type CurrentEligibility,
  type FenceLease,
  type FrozenEligibility,
  type IssuanceResult,
} from '../delivery/revision-allocator.js';

/** 开关名：默认关；关闭后回到旧单 run 路径，新表与新目录只读保留不删。 */
export const COLLAB_REVISION_FLOW_FLAG = 'COLLAB_REVISION_FLOW';

/** 开关判定：未设、空串、'0'、'false'、'off'、'no' 一律视为关闭；其余视为打开。 */
export function collabRevisionFlowEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[COLLAB_REVISION_FLOW_FLAG];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

/** 协作修订状态（封闭枚举）。 */
export const REVISION_STATES = [
  'FROZEN',
  'DRAFTED',
  'INTEGRATED',
  'MATERIALIZED',
  'QC_PENDING',
  'REVISE',
  'APPROVED',
  'RECEIPTED',
  'SCORED',
  'ESCALATED',
  'FAILED_TECH',
] as const;
export type RevisionState = (typeof REVISION_STATES)[number];

/** 并行派生显示态。 */
export const PARTIAL_DRAFT_DISPLAY_STATE = 'PARTIAL_DRAFT' as const;
export type RevisionDisplayState = RevisionState | typeof PARTIAL_DRAFT_DISPLAY_STATE;

/** 自动修订上限：最多 2 轮「修订 → 复核」，耗尽转项目负责人/授权 QC 待办，不自动开第三轮。 */
export const MAX_AUTO_REVISION_ROUNDS = 2;

/** 整合者对单条贡献的处置（封闭枚举）。 */
export const INTEGRATION_DECISIONS = ['accept', 'reject', 'defer'] as const;
export type IntegrationDecision = (typeof INTEGRATION_DECISIONS)[number];

/** QC 判定（封闭枚举）。 */
export const QC_DECISIONS = ['approve', 'request_revision'] as const;
export type QcDecision = (typeof QC_DECISIONS)[number];

/** 服务端受信角色声明：trustedSource 只能是 'server'，不接受模型/调用方自报。 */
export interface TrustedRoleClaim {
  actorId: string;
  roleId: string;
  trustedSource: 'server';
}

/** 冻结计划中的角色分配（服务端冻结值，不随单次提交变化）。 */
export interface FrozenRolePlan {
  leadRoleId: string;
  integratorRoleId: string;
  qcRoleId: string;
  contributorRoleIds: readonly string[];
  /** 自动修订耗尽后的待办角色（缺省 project-owner）。 */
  projectOwnerRoleId?: string;
}

/** 创建冻结计划入参。 */
export interface RevisionPlanInput {
  planId?: string;
  scope: ReceiptScope;
  tenantId: string;
  projectId: string;
  artifactId: string;
  formationId: string;
  reviewAttemptId: string;
  producerRunId: string;
  modelId: string;
  roles: FrozenRolePlan;
  snapshotDigest: string;
  digests: { guidance: string; knowledgeManifest: string; input: string };
}

/** 草稿提交入参：主笔只写一次，绑定确切相对路径与摘要。 */
export interface SubmitDraftInput extends TrustedRoleClaim {
  idempotencyKey: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  mediaType: string;
}

/** 贡献提交入参：必须引用确切 revision + sha256 + 理由码。 */
export interface AddContributionInput extends TrustedRoleClaim {
  idempotencyKey?: string;
  /** 精确修订号；'latest' 或缺失一律拒绝（不接受无版本引用）。 */
  artifactRevision: number;
  artifactSha256: string;
  reasonCode: string;
  comment: string;
}

/** 整合提交入参：对每条待处置贡献给出 accept/reject/defer 与理由码。 */
export interface SubmitIntegrationInput extends TrustedRoleClaim {
  idempotencyKey: string;
  artifact: { sha256: string; sizeBytes: number; mediaType: string; fileName?: string };
  decisions: Array<{ contributionId: string; decision: IntegrationDecision; reasonCode: string }>;
}

/** 修订物化入参：主笔在新版本目录物化新修订。 */
export interface MaterializeInput extends TrustedRoleClaim {
  idempotencyKey: string;
  artifact: { sha256: string; sizeBytes: number; mediaType: string; fileName?: string };
}

/** 开启 QC 的绑定入参：必须精确指向当前物化 revision + sha256 + receiptId。 */
export interface OpenQcInput extends TrustedRoleClaim {
  targetRevision: number;
  targetSha256: string;
  targetReceiptId: string;
}

/** QC 判定入参。 */
export interface DecideQcInput extends TrustedRoleClaim {
  idempotencyKey: string;
  decision: QcDecision;
  reasonCode: string;
  summary?: string;
}

/** 最终回执签发入参（与 QC 判定分离）。 */
export interface IssueFinalReceiptInput extends TrustedRoleClaim {
  idempotencyKey: string;
}

/** 终稿评分入参。 */
export interface ScoreInput {
  actorId: string;
  score: number;
}

export interface DraftRecord {
  receipt: FinalReceiptV1;
  receiptDigest: string;
  revision: number;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  mediaType: string;
  actorId: string;
  roleId: string;
  submittedAt: string;
}
export interface ContributionRecord {
  contributionId: string;
  artifactRevision: number;
  artifactSha256: string;
  reasonCode: string;
  comment: string;
  roleId: string;
  actorId: string;
  submittedAt: string;
  decision: IntegrationDecision | null;
  decisionReasonCode: string | null;
  decidedAt: string | null;
  integratedRevision: number | null;
}

export interface IntegrationRecord {
  revision: number;
  receipt: FinalReceiptV1;
  receiptDigest: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  mediaType: string;
  decisions: Array<{ contributionId: string; decision: IntegrationDecision; reasonCode: string }>;
  actorId: string;
  roleId: string;
  submittedAt: string;
}
export interface MaterializedRecord {
  revision: number;
  receipt: FinalReceiptV1;
  receiptDigest: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  mediaType: string;
  /** 0 = 首次物化；1/2 = 自动修订轮次。 */
  round: number;
  actorId: string;
  roleId: string;
  materializedAt: string;
}
export interface QcBindingView {
  targetRevision: number;
  targetSha256: string;
  targetReceiptId: string;
  actorId: string;
  roleId: string;
  openedAt: string;
}

export interface QcDecisionRecord {
  decisionId: string;
  targetRevision: number;
  targetSha256: string;
  targetReceiptId: string;
  decision: QcDecision;
  reasonCode: string;
  summary: string;
  receipt: FinalReceiptV1;
  receiptDigest: string;
  /** QC 报告自身规范摘要（另存）；不再冒充被审制品的 artifact.sha256。 */
  reportDigest: string;
  actorId: string;
  roleId: string;
  decidedAt: string;
}
export interface EscalationRecord {
  todoRoles: string[];
  reasonCode: string;
  reviewAttemptId: string;
  at: string;
}

export interface RevisionScoreRecord {
  finalReceiptId: string;
  artifactRevision: number;
  artifactSha256: string;
  score: number;
  actorId: string;
  scoredAt: string;
}

export interface ReviewAttemptRecord {
  attemptId: string;
  planId: string;
  formationId: string;
  state: RevisionState;
  stagingDir: string;
  reservationKey: string;
  createdAt: string;
  supersededByAttemptId: string | null;
  closedAt: string | null;
  closeReason: string | null;
}

export interface RevisionPlanView {
  planId: string;
  scope: ReceiptScope;
  tenantId: string;
  projectId: string;
  artifactId: string;
  formationId: string;
  reviewAttemptId: string;
  producerRunId: string;
  modelId: string;
  roles: FrozenRolePlan;
  snapshotDigest: string;
  state: RevisionState;
  displayState: RevisionDisplayState;
  stagingDir: string;
  reservationKey: string;
  draft: DraftRecord | null;
  contributions: ContributionRecord[];
  integrations: IntegrationRecord[];
  materialized: MaterializedRecord[];
  qcBinding: QcBindingView | null;
  qcDecisions: QcDecisionRecord[];
  finalReceipt: FinalReceiptV1 | null;
  revisionRounds: number;
  escalation: EscalationRecord | null;
  supersededByAttemptId: string | null;
  failureReason: string | null;
  score: RevisionScoreRecord | null;
  receipts: FinalReceiptV1[];
}

export interface DraftResult {
  receipt: FinalReceiptV1;
  receiptDigest: string;
  revision: number;
  relativePath: string;
  replayed: boolean;
}

export interface IntegrationResult {
  receipt: FinalReceiptV1;
  receiptDigest: string;
  revision: number;
  relativePath: string;
  supersededReceiptIds: string[];
  replayed: boolean;
}

export interface MaterializeResult {
  receipt: FinalReceiptV1;
  receiptDigest: string;
  revision: number;
  relativePath: string;
  round: number;
  replayed: boolean;
}

export interface QcDecisionResult {
  decision: QcDecisionRecord;
  receipt: FinalReceiptV1;
  receiptDigest: string;
  state: RevisionState;
  revisionRound: number;
  escalation: EscalationRecord | null;
  replayed: boolean;
}

export interface FinalReceiptResult {
  receipt: FinalReceiptV1;
  receiptDigest: string;
  replayed: boolean;
}

export interface ScoreResult {
  state: 'SCORED';
  score: RevisionScoreRecord;
}

export interface TakeoverInput {
  actorId: string;
  reasonCode: string;
  newReviewAttemptId?: string;
}

/** 写操作统一前置：旧 attempt 在受控接管后只可只读留痕，写入一律按旧围栏拒绝。 */
export interface RevisionPlanState {
  planId: string;
  scope: ReceiptScope;
  tenantId: string;
  projectId: string;
  artifactId: string;
  formationId: string;
  reviewAttemptId: string;
  producerRunId: string;
  modelId: string;
  roles: FrozenRolePlan;
  snapshotDigest: string;
  digests: { guidance: string; knowledgeManifest: string; input: string };
  state: RevisionState;
  createdAt: string;
  updatedAt: string;
  lease: FenceLease;
  frozenEligibility: FrozenEligibility;
  stagingDir: string;
  reservationKey: string;
  draft: DraftRecord | null;
  contributions: ContributionRecord[];
  integrations: IntegrationRecord[];
  materialized: MaterializedRecord[];
  qcBinding: QcBindingView | null;
  qcDecisions: QcDecisionRecord[];
  finalReceipts: FinalReceiptV1[];
  currentFinal: FinalReceiptV1 | null;
  lastReceiptId: string | null;
  revisionRounds: number;
  escalation: EscalationRecord | null;
  supersededByAttemptId: string | null;
  failureReason: string | null;
  score: RevisionScoreRecord | null;
  submissions: Map<string, { fingerprint: string; result: unknown }>;
}

/** 分配器端口：内存实现与 PG（EL-03 权威存储）实现同签名，服务只依赖本接口。 */
export interface RevisionAllocatorPort {
  maxRevision(identity: { tenantId: string; projectId: string; artifactId: string }): number;
  allocate(request: AllocatableReceipt): IssuanceResult;
  getReceipt(receiptId: string): FinalReceiptV1 | undefined;
  transition(receiptId: string, change: ReceiptStateChange): FinalReceiptV1;
  acquireFence(target: { tenantId: string; projectId: string; artifactId: string }): FenceLease;
}

/** 持久化事件：每次产生新 revision/回执时追加到 collaboration_revisions。 */
export interface RevisionPersistenceEvent {
  /** 全局唯一提交幂等键（planId + 阶段 + 调用方幂等键）。 */
  idempotencyKey: string;
  receipt: FinalReceiptV1;
  receiptDigest: string;
  receiptType: ReceiptType;
  stage: RevisionState;
  relativePath: string;
  sha256: string;
  parentReceiptId: string | null;
  createdAt: string;
}

/** 计划持久化端口：生产由 PG 实现（review_attempts + collaboration_revisions），内存实现供单测。
 *  load 必须返回与已持久化 attempt 一致的完整计划快照；load 不到即 fail-closed。 */
export interface RevisionPlanRepository {
  createAttempt(plan: RevisionPlanState): void;
  load(planId: string): RevisionPlanState | undefined;
  save(plan: RevisionPlanState, event?: RevisionPersistenceEvent): void;
  takeover?(previous: RevisionPlanState, next: RevisionPlanState, input: { reasonCode: string; at: string }): void;
  listAttempts(artifactId: string, tenantId?: string, projectId?: string): ReviewAttemptRecord[];
}

/** 资格复验上下文：外部当前资格来源按计划维度返回现状（不得回退到 plan 自证）。 */
export interface RevisionEligibilityContext {
  planId: string;
  scope: ReceiptScope;
  tenantId: string;
  projectId: string;
  artifactId: string;
  formationId: string;
  reviewAttemptId: string;
  snapshotDigest: string;
}

export interface RevisionServiceOptions {
  now?: () => string;
  uuid?: () => string;
  /** 可选注入分配器（缺省内部新建内存分配器；生产传 PG 权威分配器）。 */
  allocator?: RevisionAllocatorPort;
  /** 可选注入持久化仓库（缺省仅内存；生产必须提供 PG 仓库以保证跨重启与权威证据）。 */
  repository?: RevisionPlanRepository;
  /** 可选注入外部当前资格来源：提供后复验一律以它为准；缺省用 plan 自证。 */
  currentEligibility?: (context: RevisionEligibilityContext) => CurrentEligibility | undefined;
}

const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const isNonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= 4096;

const requireNonEmpty = (value: unknown, code: string, field: string): string => {
  if (!isNonEmpty(value)) throw new PlatformError(code, `${field}:shape`);
  return value;
};

const requireSha256 = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !SHA256.test(value)) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:sha256`);
  }
  return value;
};

const requireSize = (value: unknown, field: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:shape`);
  }
  return value;
};

const requirePositiveRevision = (value: unknown, field: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:shape`);
  }
  return value;
};

const requireSafeSegment = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !SAFE_SEGMENT.test(value)) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:segment`);
  }
  return value;
};

const requireTrustedRole = (claim: TrustedRoleClaim, allowedRoleIds: readonly string[], field: string): void => {
  if (typeof claim.actorId !== 'string' || claim.actorId.trim() === '') {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}.actorId:shape`);
  }
  if (claim.trustedSource !== 'server') {
    throw new PlatformError('TRUSTED_ROLE_MISMATCH', `${field}.trustedSource`);
  }
  if (typeof claim.roleId !== 'string' || !allowedRoleIds.includes(claim.roleId)) {
    throw new PlatformError('TRUSTED_ROLE_MISMATCH', `${field}.roleId=${String(claim.roleId)}`);
  }
};

const assertPlanId = (value: unknown): string => requireNonEmpty(value, 'FINAL_RECEIPT_INVALID', 'planId');

const deepCopyValue = <T>(value: T): T => structuredClone(value);

/** 隔离副本：提交先在副本完成全部嵌套状态与幂等登记，持久成功后才替换内存计划；失败零污染、可同 key 重试。 */
export function clonePlanState(plan: RevisionPlanState): RevisionPlanState {
  return structuredClone(plan);
}
/** 派生显示态：终态/已批准返回本体状态；其余已有草稿的阶段并行显示 PARTIAL_DRAFT。 */
export function deriveRevisionDisplayState(plan: Pick<RevisionPlanView, 'state' | 'draft'>): RevisionDisplayState {
  if (
    plan.state === 'APPROVED'
    || plan.state === 'RECEIPTED'
    || plan.state === 'SCORED'
    || plan.state === 'ESCALATED'
    || plan.state === 'FAILED_TECH'
  ) {
    return plan.state;
  }
  return plan.draft ? PARTIAL_DRAFT_DISPLAY_STATE : plan.state;
}

/** 内存协作修订服务：可注入时钟与 UUID，语义与 PG 表 collaboration_revisions /
 *  review_attempts 一一对应（唯一键与围栏列见 pg/migrations/el-04-collaboration.sql）。 */
export class InMemoryRevisionService {
  private readonly now: () => string;
  private readonly uuid: () => string;
  private readonly allocator: RevisionAllocatorPort;
  private readonly repository: RevisionPlanRepository | undefined;
  private readonly currentEligibility: ((context: RevisionEligibilityContext) => CurrentEligibility | undefined) | undefined;
  private readonly plans = new Map<string, RevisionPlanState>();
  private readonly attempts: ReviewAttemptRecord[] = [];

  constructor(options: RevisionServiceOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.uuid = options.uuid ?? (() => randomUUID());
    this.allocator = options.allocator ?? new InMemoryRevisionAllocator({ now: this.now });
    this.repository = options.repository;
    this.currentEligibility = options.currentEligibility;
  }

  /** 创建冻结计划：冻结角色、快照摘要、尝试标识与新租约围栏。 */
  createPlan(input: RevisionPlanInput): RevisionPlanView {
    const planId = input.planId === undefined ? this.uuid() : requireNonEmpty(input.planId, 'FINAL_RECEIPT_INVALID', 'planId');
    if (this.plans.has(planId)) throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `planId=${planId}`);
    const tenantId = requireNonEmpty(input.tenantId, 'FINAL_RECEIPT_INVALID', 'tenantId');
    const projectId = requireNonEmpty(input.projectId, 'FINAL_RECEIPT_INVALID', 'projectId');
    if (input.scope.projectId !== projectId) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'scope.projectId:mismatch');
    }
    const artifactId = requireNonEmpty(input.artifactId, 'FINAL_RECEIPT_INVALID', 'artifactId');
    const formationId = requireNonEmpty(input.formationId, 'FINAL_RECEIPT_INVALID', 'formationId');
    const reviewAttemptId = requireNonEmpty(input.reviewAttemptId, 'FINAL_RECEIPT_INVALID', 'reviewAttemptId');
    const producerRunId = requireSafeSegment(input.producerRunId, 'producerRunId');
    const modelId = requireNonEmpty(input.modelId, 'FINAL_RECEIPT_INVALID', 'modelId');
    const snapshotDigest = requireSha256(input.snapshotDigest, 'snapshotDigest');
    requireSha256(input.digests?.guidance, 'digests.guidance');
    requireSha256(input.digests?.knowledgeManifest, 'digests.knowledgeManifest');
    requireSha256(input.digests?.input, 'digests.input');
    const roles = this.validateRoles(input.roles);
    const lease = this.allocator.acquireFence({ tenantId, projectId, artifactId });
    const createdAt = this.now();
    const frozenEligibility = freezeEligibility({ reviewAttemptId, snapshotDigest, frozenAt: createdAt }, createdAt);
    const plan: RevisionPlanState = {
      planId,
      scope: { ...input.scope },
      tenantId,
      projectId,
      artifactId,
      formationId,
      reviewAttemptId,
      producerRunId,
      modelId,
      roles,
      snapshotDigest,
      digests: { ...input.digests },
      state: 'FROZEN',
      createdAt,
      updatedAt: createdAt,
      lease,
      frozenEligibility,
      stagingDir: `workspace/${producerRunId}/attempts/${reviewAttemptId}/staging`,
      reservationKey: `attempt:${reviewAttemptId}`,
      draft: null,
      contributions: [],
      integrations: [],
      materialized: [],
      qcBinding: null,
      qcDecisions: [],
      finalReceipts: [],
      currentFinal: null,
      lastReceiptId: null,
      revisionRounds: 0,
      escalation: null,
      supersededByAttemptId: null,
      failureReason: null,
      score: null,
      submissions: new Map(),
    };
    // 生产仓库：先持久化 review_attempts 权威行（含冻结尝试/围栏与资格），成功后再发布内存态；失败不留脏状态。
    this.repository?.createAttempt(plan);
    this.plans.set(planId, plan);
    this.attempts.push(this.attemptRecordOf(plan));
    return this.viewOf(plan);  }

  /** 主笔提交草稿（每个尝试仅一次）：绑定 draft 回执与确切相对路径。 */
  submitDraft(planId: string, input: SubmitDraftInput): DraftResult {
    const plan = this.mustPlan(planId);
    this.assertWritableAttempt(plan);
    requireTrustedRole(input, [plan.roles.leadRoleId], 'draft');
    if (!isNonEmpty(input.idempotencyKey)) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'idempotencyKey:shape');
    }
    const relativePath = assertWorkspaceRelativePath(input.relativePath);
    const sha256 = requireSha256(input.sha256, 'sha256');
    const sizeBytes = requireSize(input.sizeBytes, 'sizeBytes');
    const mediaType = requireNonEmpty(input.mediaType, 'FINAL_RECEIPT_INVALID', 'mediaType');
    const fingerprint = digestCanonical({ relativePath, sha256, sizeBytes, mediaType, roleId: input.roleId, actorId: input.actorId });
    const replay = this.replay<DraftResult>(plan, `draft:${input.idempotencyKey}`, fingerprint);
    if (replay) return replay;
    if (plan.draft !== null) {
      throw new PlatformError('WRITE_ONCE_VIOLATION', 'draft already written once');
    }
    if (plan.state !== 'FROZEN') {
      throw new PlatformError('FINAL_RECEIPT_INVALID', `draft:state=${plan.state}`);
    }
    // 隔离副本：先在 working 上完成全部嵌套变更与幂等登记，持久成功后才发布到内存。
    const working = clonePlanState(plan);
    const planned = this.planIssuance(working, 'draft', input.idempotencyKey, fingerprint);
    const issuance = this.allocateReceipt(working, {
      type: 'draft',
      artifact: { path: relativePath, sha256, sizeBytes, mediaType },
      parentReceiptId: null,
      producerRoleId: input.roleId,
      issuanceKey: planned.issuanceKey,
      expectedRevision: planned.revision,
    });
    const submittedAt = this.now();
    const draft: DraftRecord = {
      receipt: issuance.receipt,
      receiptDigest: issuance.receiptDigest,
      revision: issuance.revision,
      relativePath,
      sha256,
      sizeBytes,
      mediaType,
      actorId: input.actorId,
      roleId: input.roleId,
      submittedAt,
    };
    working.draft = draft;
    working.state = 'DRAFTED';
    working.updatedAt = submittedAt;
    working.lastReceiptId = issuance.receipt.receiptId;
    const result: DraftResult = {
      receipt: issuance.receipt,
      receiptDigest: issuance.receiptDigest,
      revision: issuance.revision,
      relativePath,
      replayed: false,
    };
    working.submissions.set(`draft:${input.idempotencyKey}`, { fingerprint, result });
    this.persist(working, {
      idempotencyKey: `${plan.planId}:draft:${input.idempotencyKey}`,
      receipt: issuance.receipt,
      receiptDigest: issuance.receiptDigest,
      receiptType: 'draft',
      stage: 'DRAFTED',
      relativePath,
      sha256,
      parentReceiptId: null,
      createdAt: submittedAt,
    });
    this.plans.set(plan.planId, working);
    return result;  }

  /** 贡献者提交意见：必须引用当前草稿的确切 revision + sha256 与冻结角色，缺理由码拒绝。 */
  addContribution(planId: string, input: AddContributionInput): ContributionRecord {
    const plan = this.mustPlan(planId);
    this.assertWritableAttempt(plan);
    requireTrustedRole(input, plan.roles.contributorRoleIds, 'contribution');
    if (plan.draft === null) throw new PlatformError('FINAL_RECEIPT_INVALID', 'contribution:draft-missing');
    if (plan.state !== 'DRAFTED' && plan.state !== 'INTEGRATED') {
      throw new PlatformError('FINAL_RECEIPT_INVALID', `contribution:state=${plan.state}`);
    }
    const artifactRevision = requirePositiveRevision(input.artifactRevision, 'artifactRevision');
    if (artifactRevision !== plan.draft.revision) {
      throw new PlatformError('STALE_ARTIFACT', `contribution revision=${artifactRevision} current=${plan.draft.revision}`);
    }
    const artifactSha256 = requireSha256(input.artifactSha256, 'artifactSha256');
    if (artifactSha256 !== plan.draft.sha256) {
      throw new PlatformError('ARTIFACT_DIGEST_MISMATCH', 'contribution artifactSha256');
    }
    const reasonCode = requireNonEmpty(input.reasonCode, 'FINAL_RECEIPT_INVALID', 'reasonCode');
    const comment = requireNonEmpty(input.comment, 'FINAL_RECEIPT_INVALID', 'comment');
    const fingerprint = digestCanonical({ artifactRevision, artifactSha256, reasonCode, comment, roleId: input.roleId, actorId: input.actorId });
    if (input.idempotencyKey !== undefined) {
      const entry = plan.submissions.get(`contribution:${input.idempotencyKey}`);
      if (entry) {
        if (entry.fingerprint !== fingerprint) {
          throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `contribution idempotencyKey=${input.idempotencyKey}`);
        }
        const stored = entry.result as ContributionRecord;
        const current = plan.contributions.find((item) => item.contributionId === stored.contributionId);
        if (current) return this.contributionView(current);
        return this.contributionView(stored);
      }
    }
    const contribution: ContributionRecord = {
      contributionId: this.uuid(),
      artifactRevision,
      artifactSha256,
      reasonCode,
      comment,
      roleId: input.roleId,
      actorId: input.actorId,
      submittedAt: this.now(),
      decision: null,
      decisionReasonCode: null,
      decidedAt: null,
      integratedRevision: null,
    };
    const working = clonePlanState(plan);
    working.contributions.push(contribution);
    working.updatedAt = contribution.submittedAt;
    if (input.idempotencyKey !== undefined) {
      working.submissions.set(`contribution:${input.idempotencyKey}`, {
        fingerprint,
        result: { ...contribution },
      });
    }
    this.persist(working);
    this.plans.set(plan.planId, working);
    return this.contributionView(contribution);  }

  /** 整合提交：逐条处置 + 分配新 revision / 独立路径 / 新回执；相同提交幂等重放原 revision/原回执。 */
  submitIntegration(planId: string, input: SubmitIntegrationInput): IntegrationResult {
    const plan = this.mustPlan(planId);
    this.assertWritableAttempt(plan);
    requireTrustedRole(input, [plan.roles.integratorRoleId], 'integration');
    if (plan.draft === null) throw new PlatformError('FINAL_RECEIPT_INVALID', 'integration:draft-missing');
    if (!isNonEmpty(input.idempotencyKey)) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'idempotencyKey:shape');
    }
    const allowedStates: RevisionState[] = [
      'DRAFTED', 'INTEGRATED', 'MATERIALIZED', 'QC_PENDING', 'REVISE', 'APPROVED', 'RECEIPTED', 'SCORED',
    ];
    const sha256 = requireSha256(input.artifact?.sha256, 'artifact.sha256');
    const sizeBytes = requireSize(input.artifact?.sizeBytes, 'artifact.sizeBytes');
    const mediaType = requireNonEmpty(input.artifact?.mediaType, 'FINAL_RECEIPT_INVALID', 'artifact.mediaType');
    const fileName = requireSafeSegment(input.artifact?.fileName ?? 'integrated.xlsx', 'artifact.fileName');
    if (!Array.isArray(input.decisions)) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'decisions:shape');
    }
    const fingerprintDecisions = input.decisions
      .map((raw) => ({
        contributionId: typeof raw?.contributionId === 'string' ? raw.contributionId : '',
        decision: typeof raw?.decision === 'string' ? raw.decision : '',
        reasonCode: typeof raw?.reasonCode === 'string' ? raw.reasonCode : '',
      }))
      .sort((a, b) => a.contributionId.localeCompare(b.contributionId));
    const fingerprint = digestCanonical({
      sha256,
      sizeBytes,
      mediaType,
      fileName,
      decisions: fingerprintDecisions,
      actorId: input.actorId,
      roleId: input.roleId,
    });
    // 幂等重放先于状态/已处置校验：同提交重放返回原 revision/原回执，同键不同内容拒绝。
    const replay = this.replay<IntegrationResult>(plan, `integration:${input.idempotencyKey}`, fingerprint);
    if (replay) return replay;
    const pending = plan.contributions.filter((item) => item.decision === null);
    // 空 pending 的新键整合是既定合同：新整合提交即使内容相同也分配新 revision/独立路径/新 QC/新回执，
    // 取代旧物化与旧回执（旧链只留痕）。重复提交「已决策内容」由下方 decisions.already-decided 拒绝；
    // 同键同内容重放由上面的 replay 原样返回，不新增。
    const pendingIds = new Set(pending.map((item) => item.contributionId));
    const knownIds = new Set(plan.contributions.map((item) => item.contributionId));
    const seen = new Set<string>();
    const normalizedDecisions: Array<{ contributionId: string; decision: IntegrationDecision; reasonCode: string }> = [];
    for (const raw of input.decisions) {
      const contributionId = requireNonEmpty(raw?.contributionId, 'FINAL_RECEIPT_INVALID', 'decisions.contributionId');
      if (seen.has(contributionId)) throw new PlatformError('FINAL_RECEIPT_INVALID', 'decisions.duplicate');
      seen.add(contributionId);
      if (!knownIds.has(contributionId)) throw new PlatformError('FINAL_RECEIPT_INVALID', 'decisions.unknown-contribution');
      if (!pendingIds.has(contributionId)) throw new PlatformError('FINAL_RECEIPT_INVALID', 'decisions.already-decided');
      if (!INTEGRATION_DECISIONS.includes(raw.decision)) {
        throw new PlatformError('FINAL_RECEIPT_INVALID', `decisions.decision=${String(raw.decision)}`);
      }
      const reasonCode = requireNonEmpty(raw.reasonCode, 'FINAL_RECEIPT_INVALID', 'decisions.reasonCode');
      normalizedDecisions.push({ contributionId, decision: raw.decision, reasonCode });
    }
    for (const item of pending) {
      if (!seen.has(item.contributionId)) {
        throw new PlatformError('FINAL_RECEIPT_INVALID', `decisions.missing=${item.contributionId}`);
      }
    }
    if (!allowedStates.includes(plan.state)) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', `integration:state=${plan.state}`);
    }
    const working = clonePlanState(plan);
    const planned = this.planIssuance(working, 'integrated', input.idempotencyKey, fingerprint);
    const parentReceiptId = plan.lastReceiptId;
    const relativePath = assertWorkspaceRelativePath(
      `workspace/${plan.producerRunId}/revisions/${planned.revision}/${fileName}`,
    );
    // 先建新件并完成校验（分配/覆盖/围栏/资格任一失败都不触碰旧链）；旧链回执在持久成功后统一撤销。
    const issuance = this.allocateReceipt(working, {
      type: 'integrated',
      artifact: { path: relativePath, sha256, sizeBytes, mediaType },
      parentReceiptId,
      producerRoleId: input.roleId,
      issuanceKey: planned.issuanceKey,
      expectedRevision: planned.revision,
    });
    const chainIds = this.activeChainReceiptIds(plan);
    const submittedAt = this.now();
    for (const decision of normalizedDecisions) {
      const contribution = working.contributions.find((item) => item.contributionId === decision.contributionId);
      if (!contribution) continue;
      contribution.decision = decision.decision;
      contribution.decisionReasonCode = decision.reasonCode;
      contribution.decidedAt = submittedAt;
      contribution.integratedRevision = issuance.revision;
    }
    const record: IntegrationRecord = {
      revision: issuance.revision,
      receipt: issuance.receipt,
      receiptDigest: issuance.receiptDigest,
      relativePath,
      sha256,
      sizeBytes,
      mediaType,
      decisions: normalizedDecisions,
      actorId: input.actorId,
      roleId: input.roleId,
      submittedAt,
    };
    working.integrations.push(record);
    working.state = 'INTEGRATED';
    working.updatedAt = submittedAt;
    working.lastReceiptId = issuance.receipt.receiptId;
    working.currentFinal = null;
    working.qcBinding = null;
    const result: IntegrationResult = {
      receipt: issuance.receipt,
      receiptDigest: issuance.receiptDigest,
      revision: issuance.revision,
      relativePath,
      supersededReceiptIds: chainIds,
      replayed: false,
    };
    working.submissions.set(`integration:${input.idempotencyKey}`, { fingerprint, result });
    this.persist(working, {
      idempotencyKey: `${plan.planId}:integration:${input.idempotencyKey}`,
      receipt: issuance.receipt,
      receiptDigest: issuance.receiptDigest,
      receiptType: 'integrated',
      stage: 'INTEGRATED',
      relativePath,
      sha256,
      parentReceiptId,
      createdAt: submittedAt,
    });
    // 持久成功后再撤销旧链（持久失败时 live plan 与旧链 ACTIVE 完整回滚）。
    this.transitionChain(working, chainIds, input.actorId, `superseded by integration ${input.idempotencyKey}`);
    this.syncChainReceipts(working);
    this.plans.set(plan.planId, working);
    return result;  }

  /** 修订物化：在按 revision 隔离的新路径物化；首次物化必须与整合内容一致，自动修订可给新内容。 */
  materialize(planId: string, input: MaterializeInput): MaterializeResult {
    const plan = this.mustPlan(planId);
    this.assertWritableAttempt(plan);
    requireTrustedRole(input, [plan.roles.leadRoleId], 'materialize');
    if (!isNonEmpty(input.idempotencyKey)) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'idempotencyKey:shape');
    }
    const sha256 = requireSha256(input.artifact?.sha256, 'artifact.sha256');
    const sizeBytes = requireSize(input.artifact?.sizeBytes, 'artifact.sizeBytes');
    const mediaType = requireNonEmpty(input.artifact?.mediaType, 'FINAL_RECEIPT_INVALID', 'artifact.mediaType');
    const fileName = requireSafeSegment(input.artifact?.fileName ?? 'dvp.xlsx', 'artifact.fileName');
    const fingerprint = digestCanonical({ sha256, sizeBytes, mediaType, fileName, actorId: input.actorId, roleId: input.roleId });
    const replay = this.replay<MaterializeResult>(plan, `materialize:${input.idempotencyKey}`, fingerprint);
    if (replay) return replay;
    if (plan.state !== 'INTEGRATED' && plan.state !== 'REVISE') {
      throw new PlatformError('FINAL_RECEIPT_INVALID', `materialize:state=${plan.state}`);
    }
    const latestIntegration = plan.integrations[plan.integrations.length - 1];
    if (plan.state === 'INTEGRATED') {
      if (!latestIntegration) throw new PlatformError('FINAL_RECEIPT_INVALID', 'materialize:integration-missing');
      if (latestIntegration.sha256 !== sha256 || latestIntegration.sizeBytes !== sizeBytes) {
        throw new PlatformError('ARTIFACT_DIGEST_MISMATCH', 'materialize artifact differs from integrated');
      }
    }
    const working = clonePlanState(plan);
    const planned = this.planIssuance(working, 'revision', input.idempotencyKey, fingerprint);
    const parentReceiptId = plan.lastReceiptId;
    const relativePath = assertWorkspaceRelativePath(
      `workspace/${plan.producerRunId}/revisions/${planned.revision}/${fileName}`,
    );
    const issuance = this.allocateReceipt(working, {
      type: 'revision',
      artifact: { path: relativePath, sha256, sizeBytes, mediaType },
      parentReceiptId,
      producerRoleId: input.roleId,
      issuanceKey: planned.issuanceKey,
      expectedRevision: planned.revision,
    });
    const materializedAt = this.now();
    const record: MaterializedRecord = {
      revision: issuance.revision,
      receipt: issuance.receipt,
      receiptDigest: issuance.receiptDigest,
      relativePath,
      sha256,
      sizeBytes,
      mediaType,
      round: working.revisionRounds,
      actorId: input.actorId,
      roleId: input.roleId,
      materializedAt,
    };
    working.materialized.push(record);
    working.state = 'MATERIALIZED';
    working.updatedAt = materializedAt;
    working.lastReceiptId = issuance.receipt.receiptId;
    const result: MaterializeResult = {
      receipt: issuance.receipt,
      receiptDigest: issuance.receiptDigest,
      revision: issuance.revision,
      relativePath,
      round: working.revisionRounds,
      replayed: false,
    };
    working.submissions.set(`materialize:${input.idempotencyKey}`, { fingerprint, result });
    this.persist(working, {
      idempotencyKey: `${plan.planId}:materialize:${input.idempotencyKey}`,
      receipt: issuance.receipt,
      receiptDigest: issuance.receiptDigest,
      receiptType: 'revision',
      stage: 'MATERIALIZED',
      relativePath,
      sha256,
      parentReceiptId,
      createdAt: materializedAt,
    });
    this.plans.set(plan.planId, working);
    return result;  }

  /** 开启独立 QC：绑定 exact revision + sha256 + receiptId，任何偏离拒绝；QC 操作者不得兼任主笔/贡献/整合/物化。 */
  openQc(planId: string, input: OpenQcInput): QcBindingView {
    const plan = this.mustPlan(planId);
    this.assertWritableAttempt(plan);
    requireTrustedRole(input, [plan.roles.qcRoleId], 'qc');
    if (!this.qcActorIsIndependent(plan, input.actorId, input.roleId)) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'qc:not-independent');
    }
    if (plan.state !== 'MATERIALIZED') {
      throw new PlatformError('FINAL_RECEIPT_INVALID', `open-qc:state=${plan.state}`);
    }
    const current = plan.materialized[plan.materialized.length - 1];
    if (!current) throw new PlatformError('FINAL_RECEIPT_INVALID', 'open-qc:materialized-missing');
    const targetRevision = requirePositiveRevision(input.targetRevision, 'targetRevision');
    const targetSha256 = requireSha256(input.targetSha256, 'targetSha256');
    const targetReceiptId = requireNonEmpty(input.targetReceiptId, 'FINAL_RECEIPT_INVALID', 'targetReceiptId');
    if (targetRevision !== current.revision) {
      throw new PlatformError('STALE_ARTIFACT', `qc targetRevision=${targetRevision} current=${current.revision}`);
    }
    if (targetSha256 !== current.sha256) {
      throw new PlatformError('ARTIFACT_DIGEST_MISMATCH', 'qc targetSha256');
    }
    if (targetReceiptId !== current.receipt.receiptId) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'qc targetReceiptId');
    }
    const storedReceipt = this.allocator.getReceipt(targetReceiptId);
    if (!storedReceipt || storedReceipt.state !== 'ACTIVE' || storedReceipt.artifact.sha256 !== targetSha256) {
      throw new PlatformError('STALE_ARTIFACT', 'qc target receipt not active or digest mismatch');
    }
    const binding: QcBindingView = {
      targetRevision,
      targetSha256,
      targetReceiptId,
      actorId: input.actorId,
      roleId: input.roleId,
      openedAt: this.now(),
    };
    const working = clonePlanState(plan);
    working.qcBinding = binding;
    working.state = 'QC_PENDING';
    working.updatedAt = binding.openedAt;
    this.persist(working);
    this.plans.set(plan.planId, working);
    return { ...binding };  }

  /** 独立 QC 判定：绑定失配拒绝；退回最多 2 轮自动修订，耗尽转 ESCALATED 待办。 */
  decideQc(planId: string, input: DecideQcInput): QcDecisionResult {
    const plan = this.mustPlan(planId);
    this.assertWritableAttempt(plan);
    requireTrustedRole(input, [plan.roles.qcRoleId], 'qc');
    if (!this.qcActorIsIndependent(plan, input.actorId, input.roleId)) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'qc:not-independent');
    }
    if (!isNonEmpty(input.idempotencyKey)) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'idempotencyKey:shape');
    }
    if (!QC_DECISIONS.includes(input.decision)) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', `decision=${String(input.decision)}`);
    }
    const reasonCode = requireNonEmpty(input.reasonCode, 'FINAL_RECEIPT_INVALID', 'reasonCode');
    const summary = input.summary === undefined ? '' : requireNonEmpty(input.summary, 'FINAL_RECEIPT_INVALID', 'summary');
    const fingerprint = digestCanonical({
      decision: input.decision,
      reasonCode,
      summary,
      actorId: input.actorId,
      roleId: input.roleId,
    });
    const replay = this.replay<QcDecisionResult>(plan, `qc:${input.idempotencyKey}`, fingerprint);
    if (replay) return replay;
    if (plan.state !== 'QC_PENDING' || plan.qcBinding === null) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', `qc-decision:state=${plan.state}`);
    }
    const binding = plan.qcBinding;
    if (binding.actorId !== input.actorId || binding.roleId !== input.roleId) {
      throw new PlatformError('TRUSTED_ROLE_MISMATCH', 'qc binding actor/role mismatch');
    }
    const current = plan.materialized[plan.materialized.length - 1];
    if (!current || current.revision !== binding.targetRevision) {
      throw new PlatformError('STALE_ARTIFACT', 'qc binding revision stale');
    }
    if (current.sha256 !== binding.targetSha256) {
      throw new PlatformError('ARTIFACT_DIGEST_MISMATCH', 'qc binding digest');
    }
    if (current.receipt.receiptId !== binding.targetReceiptId) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'qc binding receiptId');
    }
    const qcReportCanonical = canonicalJson({
      targetRevision: binding.targetRevision,
      targetSha256: binding.targetSha256,
      targetReceiptId: binding.targetReceiptId,
      decision: input.decision,
      reasonCode,
      summary,
    });
    const reportDigest = digestCanonical({
      targetRevision: binding.targetRevision,
      targetSha256: binding.targetSha256,
      targetReceiptId: binding.targetReceiptId,
      decision: input.decision,
      reasonCode,
      summary,
    });
    const working = clonePlanState(plan);
    const planned = this.planIssuance(working, 'qc', input.idempotencyKey, fingerprint);
    const parentReceiptId = plan.lastReceiptId;
    // QC 回执绑定被审制品的精确 artifactId+revision(targetReceiptId)+sha+attempt；
    // 报告自身摘要单独保存在 reportDigest，绝不写入 receipt.artifact.sha256。
    const issuance = this.allocateReceipt(working, {
      type: 'qc',
      artifact: {
        path: current.relativePath,
        sha256: current.sha256,
        sizeBytes: current.sizeBytes,
        mediaType: current.mediaType,
      },
      parentReceiptId,
      producerRoleId: input.roleId,
      issuanceKey: planned.issuanceKey,
      expectedRevision: planned.revision,
    });
    const decidedAt = this.now();
    // 退回（request_revision）的 QC 回执立即 SUPERSEDED：退回件不得以 ACTIVE 冒充批准；
    // 批准/退回结论与目标版本由 payload.qcVerdict 显式持久化供 AP 校验（缺字段不推定批准）。
    let qcReceipt = issuance.receipt;
    if (input.decision !== 'approve' && qcReceipt.state === 'ACTIVE') {
      qcReceipt = this.allocator.transition(qcReceipt.receiptId, {
        to: 'SUPERSEDED', actor: input.actorId, reason: `qc:request_revision:${reasonCode}`, at: decidedAt,
      });
    }
    const decisionRecord: QcDecisionRecord = {
      decisionId: this.uuid(),
      targetRevision: binding.targetRevision,
      targetSha256: binding.targetSha256,
      targetReceiptId: binding.targetReceiptId,
      decision: input.decision,
      reasonCode,
      summary,
      receipt: qcReceipt,
      receiptDigest: issuance.receiptDigest,
      reportDigest,
      actorId: input.actorId,
      roleId: input.roleId,
      decidedAt,
    };
    working.qcDecisions.push(decisionRecord);
    working.lastReceiptId = qcReceipt.receiptId;
    working.qcBinding = null;
    working.updatedAt = decidedAt;
    let state: RevisionState;
    let escalation: EscalationRecord | null = null;
    if (input.decision === 'approve') {
      state = 'APPROVED';
      working.state = state;
    } else if (working.revisionRounds >= MAX_AUTO_REVISION_ROUNDS) {
      state = 'ESCALATED';
      escalation = {
        todoRoles: [working.roles.projectOwnerRoleId ?? 'project-owner', working.roles.qcRoleId],
        reasonCode,
        reviewAttemptId: working.reviewAttemptId,
        at: decidedAt,
      };
      working.state = state;
      working.escalation = escalation;
    } else {
      state = 'REVISE';
      working.revisionRounds += 1;
      working.state = state;
    }
    const result: QcDecisionResult = {
      decision: this.decisionView(decisionRecord),
      receipt: qcReceipt,
      receiptDigest: issuance.receiptDigest,
      state,
      revisionRound: working.revisionRounds,
      escalation: escalation ? { ...escalation, todoRoles: [...escalation.todoRoles] } : null,
      replayed: false,
    };
    working.submissions.set(`qc:${input.idempotencyKey}`, { fingerprint, result });
    this.persist(working, {
      idempotencyKey: `${plan.planId}:qc:${input.idempotencyKey}`,
      receipt: qcReceipt,
      receiptDigest: issuance.receiptDigest,
      receiptType: 'qc',
      stage: state,
      relativePath: current.relativePath,
      sha256: current.sha256,
      parentReceiptId,
      createdAt: decidedAt,
    });
    this.plans.set(plan.planId, working);
    return result;  }

  /** 正式终稿签发唯一走 AP（delivery_final_receipts / final-receipt 路由）：
   *  本服务不再分配最终 revision、不重复签发回执；已批准的计划交给 AP 权威签发器。 */
  issueFinalReceipt(planId: string, _input: IssueFinalReceiptInput): FinalReceiptResult {
    this.mustPlan(planId);
    throw new PlatformError('FINAL_RECEIPT_INVALID', 'final:issued-by-ap-delivery-receipt');
  }

  /** 终稿评分：仅 RECEIPTED 且最终回执 ACTIVE/COMPLETE/ELIGIBLE 且摘要与物化件一致才可评分。 */
  score(planId: string, input: ScoreInput): ScoreResult {
    const plan = this.mustPlan(planId);
    this.assertWritableAttempt(plan);
    if (plan.state !== 'RECEIPTED') {
      throw new PlatformError('FINAL_RECEIPT_INVALID', `score:state=${plan.state}`);
    }
    const final = plan.currentFinal;
    const current = plan.materialized[plan.materialized.length - 1];
    if (!final || !current) throw new PlatformError('FINAL_RECEIPT_INVALID', 'score:final-missing');
    const stored = this.allocator.getReceipt(final.receiptId);
    if (!stored || !isReceiptConsumable(stored)) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'score:final-not-consumable');
    }
    if (stored.artifact.sha256 !== current.sha256) {
      throw new PlatformError('ARTIFACT_DIGEST_MISMATCH', 'score:artifact-digest');
    }
    if (typeof input.score !== 'number' || !Number.isFinite(input.score) || input.score < 0) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'score:shape');
    }
    const scoredAt = this.now();
    const record: RevisionScoreRecord = {
      finalReceiptId: final.receiptId,
      artifactRevision: current.revision,
      artifactSha256: current.sha256,
      score: input.score,
      actorId: requireNonEmpty(input.actorId, 'FINAL_RECEIPT_INVALID', 'actorId'),
      scoredAt,
    };
    const working = clonePlanState(plan);
    working.score = record;
    working.state = 'SCORED';
    working.updatedAt = scoredAt;
    this.persist(working);
    this.plans.set(plan.planId, working);
    return { state: 'SCORED', score: { ...record } };  }

  /** 受控接管：开启新 reviewAttempt（新尝试、新暂存、新预留、新租约围栏），旧 attempt 只留痕。 */
  takeover(planId: string, input: TakeoverInput): RevisionPlanView {
    const plan = this.mustPlan(planId);
    requireNonEmpty(input.actorId, 'FINAL_RECEIPT_INVALID', 'actorId');
    const reasonCode = requireNonEmpty(input.reasonCode, 'FINAL_RECEIPT_INVALID', 'reasonCode');
    if (plan.supersededByAttemptId !== null) {
      throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `attempt ${plan.reviewAttemptId} already superseded`);
    }
    const newReviewAttemptId = input.newReviewAttemptId === undefined
      ? this.uuid()
      : requireNonEmpty(input.newReviewAttemptId, 'FINAL_RECEIPT_INVALID', 'newReviewAttemptId');
    if (newReviewAttemptId === plan.reviewAttemptId) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'takeover:same-attempt');
    }
    const now = this.now();
    const chainIds = this.activeChainReceiptIds(plan);
    // 旧 attempt 的隔离副本：先持久化（含 next 快照/旧 attempt 替代/新 attempt 与资格），成功后再发布内存。
    const previousWorking = clonePlanState(plan);
    previousWorking.supersededByAttemptId = newReviewAttemptId;
    previousWorking.updatedAt = now;
    previousWorking.qcBinding = null;
    previousWorking.currentFinal = null;
    const nextPlanId = this.uuid();
    const lease = this.allocator.acquireFence({ tenantId: plan.tenantId, projectId: plan.projectId, artifactId: plan.artifactId });
    const frozenEligibility = freezeEligibility(
      { reviewAttemptId: newReviewAttemptId, snapshotDigest: plan.snapshotDigest, frozenAt: now },
      now,
    );
    const next: RevisionPlanState = {
      planId: nextPlanId,
      scope: { ...plan.scope },
      tenantId: plan.tenantId,
      projectId: plan.projectId,
      artifactId: plan.artifactId,
      formationId: plan.formationId,
      reviewAttemptId: newReviewAttemptId,
      producerRunId: plan.producerRunId,
      modelId: plan.modelId,
      roles: { ...plan.roles, contributorRoleIds: [...plan.roles.contributorRoleIds] },
      snapshotDigest: plan.snapshotDigest,
      digests: { ...plan.digests },
      state: 'FROZEN',
      createdAt: now,
      updatedAt: now,
      lease,
      frozenEligibility,
      stagingDir: `workspace/${plan.producerRunId}/attempts/${newReviewAttemptId}/staging`,
      reservationKey: `attempt:${newReviewAttemptId}`,
      draft: null,
      contributions: [],
      integrations: [],
      materialized: [],
      qcBinding: null,
      qcDecisions: [],
      finalReceipts: [],
      currentFinal: null,
      lastReceiptId: null,
      revisionRounds: 0,
      escalation: null,
      supersededByAttemptId: null,
      failureReason: null,
      score: null,
      submissions: new Map(),
    };
    if (this.repository) {
      if (this.repository.takeover) {
        this.repository.takeover(previousWorking, next, { reasonCode, at: now });
      } else {
        this.repository.save(previousWorking);
        this.repository.createAttempt(next);
      }
    }
    // 持久成功后：旧 attempt 仍 ACTIVE 的整合/物化/QC/终稿回执统一 SUPERSEDED（记录接管原因），不得再消费/放行。
    this.transitionChain(previousWorking, chainIds, input.actorId, `takeover:${reasonCode}`);
    this.syncChainReceipts(previousWorking);
    this.plans.set(plan.planId, previousWorking);
    this.plans.set(nextPlanId, next);
    const previousAttempt = this.attempts.find((item) => item.planId === plan.planId);
    if (previousAttempt) {
      previousAttempt.state = previousWorking.state;
      previousAttempt.supersededByAttemptId = newReviewAttemptId;
      previousAttempt.closedAt = now;
      previousAttempt.closeReason = reasonCode;
    }
    this.attempts.push(this.attemptRecordOf(next));
    return this.viewOf(next);  }

  /** 技术失败：记 FAILED_TECH，保留诊断证据但不进入正式评分。 */
  markFailedTech(planId: string, input: { actorId: string; reasonCode: string }): RevisionPlanView {
    const plan = this.mustPlan(planId);
    this.assertWritableAttempt(plan);
    const reasonCode = requireNonEmpty(input.reasonCode, 'FINAL_RECEIPT_INVALID', 'reasonCode');
    requireNonEmpty(input.actorId, 'FINAL_RECEIPT_INVALID', 'actorId');
    const working = clonePlanState(plan);
    working.state = 'FAILED_TECH';
    working.failureReason = reasonCode;
    working.updatedAt = this.now();
    this.persist(working);
    this.plans.set(plan.planId, working);
    return this.viewOf(working);  }

  /** 计划只读视图。 */
  getPlan(planId: string): RevisionPlanView {
    return this.viewOf(this.mustPlan(planId));
  }

  /** 某计划/尝试的全部回执（按 revision 升序，含已被替代/撤回的历史状态）。 */
  receiptsOfPlan(planId: string): FinalReceiptV1[] {
    const plan = this.mustPlan(planId);
    const collected: FinalReceiptV1[] = [];
    if (plan.draft) collected.push(this.freshReceipt(plan.draft.receipt));
    for (const record of plan.integrations) collected.push(this.freshReceipt(record.receipt));
    for (const record of plan.materialized) collected.push(this.freshReceipt(record.receipt));
    for (const record of plan.qcDecisions) collected.push(this.freshReceipt(record.receipt));
    for (const receipt of plan.finalReceipts) collected.push(this.freshReceipt(receipt));
    return collected.sort((left, right) => left.revision - right.revision);
  }

  /** 某制品的 reviewAttempt 留痕历史（旧 attempt 与旧判定只读保留）。 */
  attemptsOf(artifactId: string, tenantId?: string, projectId?: string): ReviewAttemptRecord[] {
    if (this.repository) return this.repository.listAttempts(artifactId, tenantId, projectId);
    return this.attempts
      .filter((item) => {
        const plan = this.plans.get(item.planId);
        if (!plan || plan.artifactId !== artifactId) return false;
        if (tenantId !== undefined && plan.tenantId !== tenantId) return false;
        if (projectId !== undefined && plan.projectId !== projectId) return false;
        return true;
      })
      .map((item) => ({ ...item }));
  }

  private validateRoles(roles: FrozenRolePlan): FrozenRolePlan {
    const leadRoleId = requireNonEmpty(roles?.leadRoleId, 'FINAL_RECEIPT_INVALID', 'roles.leadRoleId');
    const integratorRoleId = requireNonEmpty(roles?.integratorRoleId, 'FINAL_RECEIPT_INVALID', 'roles.integratorRoleId');
    const qcRoleId = requireNonEmpty(roles?.qcRoleId, 'FINAL_RECEIPT_INVALID', 'roles.qcRoleId');
    if (!Array.isArray(roles.contributorRoleIds) || roles.contributorRoleIds.length === 0) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'roles.contributorRoleIds:shape');
    }
    const contributorRoleIds = roles.contributorRoleIds.map((roleId) =>
      requireNonEmpty(roleId, 'FINAL_RECEIPT_INVALID', 'roles.contributorRoleIds'));
    // QC 角色必须与主笔、整合者及所有贡献角色互斥（同一受信角色不得自审）。
    if (
      qcRoleId === leadRoleId
      || qcRoleId === integratorRoleId
      || contributorRoleIds.includes(qcRoleId)
    ) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'roles.qc-not-independent');
    }
    return {
      leadRoleId,
      integratorRoleId,
      qcRoleId,
      contributorRoleIds,
      ...(roles.projectOwnerRoleId === undefined
        ? {}
        : { projectOwnerRoleId: requireNonEmpty(roles.projectOwnerRoleId, 'FINAL_RECEIPT_INVALID', 'roles.projectOwnerRoleId') }),
    };
  }

  private mustPlan(planId: string): RevisionPlanState {
    const id = assertPlanId(planId);
    let plan = this.plans.get(id);
    if (!plan && this.repository) {
      // 跨重启/跨进程：从权威仓库按 planId 重建完整计划快照；缺失即 fail-closed。
      plan = this.repository.load(id);
      if (plan) this.plans.set(id, plan);
    }
    if (!plan) throw new PlatformError('FINAL_RECEIPT_INVALID', `plan not found: ${id}`);
    return plan;
  }

  private persist(plan: RevisionPlanState, event?: RevisionPersistenceEvent): void {
    if (this.repository) this.repository.save(plan, event);
  }

  /** 独立 QC：同一受信 actor 或同一岗位（角色）不得兼任主笔、贡献者、整合者或物化者。 */
  private qcActorIsIndependent(plan: RevisionPlanState, actorId: string, roleId: string): boolean {
    if (roleId === plan.roles.leadRoleId || roleId === plan.roles.integratorRoleId
      || plan.roles.contributorRoleIds.includes(roleId)) return false;
    const producers: Array<{ actorId: string; roleId?: string }> = [];
    if (plan.draft) producers.push(plan.draft);
    producers.push(...plan.contributions);
    producers.push(...plan.integrations);
    producers.push(...plan.materialized);
    return !producers.some((item) => item.actorId === actorId
      || (typeof item.roleId === 'string' && item.roleId === roleId));
  }
  private eligibilityContextOf(plan: RevisionPlanState): RevisionEligibilityContext {
    return {
      planId: plan.planId,
      scope: { ...plan.scope },
      tenantId: plan.tenantId,
      projectId: plan.projectId,
      artifactId: plan.artifactId,
      formationId: plan.formationId,
      reviewAttemptId: plan.reviewAttemptId,
      snapshotDigest: plan.snapshotDigest,
    };
  }

  private assertWritableAttempt(plan: RevisionPlanState): void {
    if (plan.supersededByAttemptId !== null) {
      throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `attempt ${plan.reviewAttemptId} superseded`);
    }
  }

  private replay<T>(plan: RevisionPlanState, key: string, fingerprint: string): T | null {
    const entry = plan.submissions.get(key);
    if (!entry) return null;
    if (entry.fingerprint !== fingerprint) {
      throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `idempotencyKey reused: ${key}`);
    }
    // 幂等重放只读已持久成功的提交记录（隔离副本在持久成功后才登记，失败不会出现假成功）。
    return { ...(deepCopyValue(entry.result) as Record<string, unknown>), replayed: true } as T;
  }
  private freshReceipt(receipt: FinalReceiptV1): FinalReceiptV1 {
    return this.allocator.getReceipt(receipt.receiptId) ?? receipt;
  }

  /** 规划本次签发的修订号与签发键：同调用方幂等键且内容指纹相同但上次未持久成功时复用原修订；
   *  同键不同内容（前次残留）拒绝。 */
  private planIssuance(
    plan: RevisionPlanState,
    type: ReceiptType,
    callerKey: string,
    fingerprint: string,
  ): { revision: number; issuanceKey: string } {
    const identity = { tenantId: plan.tenantId, projectId: plan.projectId, artifactId: plan.artifactId };
    const max = this.allocator.maxRevision(identity);
    const keyBase = `${plan.planId}:${type}:${callerKey}`;
    const issuanceKey = `${keyBase}:${fingerprint}`;
    let revision = max + 1;
    if (max >= 1) {
      const candidate = this.allocator.getReceipt(`${plan.planId}:${type}:${max}`);
      if (
        candidate !== undefined
        && candidate.receiptType === type
        && candidate.reviewAttemptId === plan.reviewAttemptId
        && candidate.identity.tenantId === plan.tenantId
        && candidate.identity.projectId === plan.projectId
        && candidate.identity.artifactId === plan.artifactId
      ) {
        if (candidate.issuance.key === issuanceKey) {
          revision = max;
        } else if (candidate.issuance.key.startsWith(`${keyBase}:`)) {
          throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `idempotencyKey reused: ${keyBase}`);
        }
      }
    }
    return { revision, issuanceKey };
  }

  /** 当前链上仍 ACTIVE 的整合/物化/QC/终稿回执 id（草稿不在此列，保留留痕）。 */
  private activeChainReceiptIds(plan: RevisionPlanState): string[] {
    const ids: string[] = [];
    const consider = (receipt: FinalReceiptV1): void => {
      const current = this.allocator.getReceipt(receipt.receiptId) ?? receipt;
      if (current.state === 'ACTIVE') ids.push(current.receiptId);
    };
    for (const record of plan.integrations) consider(record.receipt);
    for (const record of plan.materialized) consider(record.receipt);
    for (const record of plan.qcDecisions) consider(record.receipt);
    for (const receipt of plan.finalReceipts) consider(receipt);
    return ids;
  }

  /** 持久成功后撤销旧链仍 ACTIVE 回执并同步到计划快照（草稿保留，旧件只留痕）。 */
  private transitionChain(plan: RevisionPlanState, receiptIds: readonly string[], actorId: string, reason: string): string[] {
    const at = this.now();
    const superseded: string[] = [];
    for (const receiptId of receiptIds) {
      const current = this.allocator.getReceipt(receiptId);
      if (!current || current.state !== 'ACTIVE') continue;
      const next = this.allocator.transition(receiptId, { to: 'SUPERSEDED', actor: actorId, reason, at });
      this.applyReceiptToPlan(plan, next);
      superseded.push(next.receiptId);
    }
    return superseded;
  }

  private applyReceiptToPlan(plan: RevisionPlanState, next: FinalReceiptV1): void {
    for (const record of plan.integrations) if (record.receipt.receiptId === next.receiptId) record.receipt = next;
    for (const record of plan.materialized) if (record.receipt.receiptId === next.receiptId) record.receipt = next;
    for (const record of plan.qcDecisions) if (record.receipt.receiptId === next.receiptId) record.receipt = next;
    plan.finalReceipts = plan.finalReceipts.map((receipt) => receipt.receiptId === next.receiptId ? next : receipt);
    if (plan.draft && plan.draft.receipt.receiptId === next.receiptId) plan.draft.receipt = next;
    if (plan.currentFinal && plan.currentFinal.receiptId === next.receiptId) plan.currentFinal = next;
  }

  private syncChainReceipts(plan: RevisionPlanState): void {
    for (const record of plan.integrations) record.receipt = this.freshReceipt(record.receipt);
    for (const record of plan.materialized) record.receipt = this.freshReceipt(record.receipt);
    for (const record of plan.qcDecisions) record.receipt = this.freshReceipt(record.receipt);
    plan.finalReceipts = plan.finalReceipts.map((receipt) => this.freshReceipt(receipt));
    if (plan.draft) plan.draft.receipt = this.freshReceipt(plan.draft.receipt);
    if (plan.currentFinal) plan.currentFinal = this.freshReceipt(plan.currentFinal);
  }
  private allocateReceipt(
    plan: RevisionPlanState,
    args: {
      type: ReceiptType;
      artifact: ReceiptArtifact;
      parentReceiptId: string | null;
      producerRoleId: string;
      issuanceKey: string;
      terminalState?: TerminalState;
      expectedRevision: number;
    },
  ): IssuanceResult {
    const revision = args.expectedRevision;
    let currentEligibility: CurrentEligibility;
    if (this.currentEligibility) {
      // 外部资格来源为准：缺失/非 ELIGIBLE 一律由 recheckEligibility 抛 ELIGIBILITY_FROZEN。
      const provided = this.currentEligibility(this.eligibilityContextOf(plan));
      currentEligibility = provided ?? {
        reviewAttemptId: plan.reviewAttemptId,
        state: 'INELIGIBLE',
        snapshotDigest: plan.snapshotDigest,
      };
    } else {
      currentEligibility = {
        reviewAttemptId: plan.reviewAttemptId,
        state: 'ELIGIBLE',
        snapshotDigest: plan.snapshotDigest,
      };
    }
    const eligibility = recheckEligibility(plan.frozenEligibility, currentEligibility, this.now());
    const idempotencyKey = deriveReceiptIdempotencyKey({
      scope: plan.scope,
      receiptType: args.type,
      revision,
      artifactSha256: args.artifact.sha256,
      producerRunId: plan.producerRunId,
    });
    const request: AllocatableReceipt = {
      receiptId: `${plan.planId}:${args.type}:${revision}`,
      idempotencyKey,
      scope: plan.scope,
      tenantId: plan.tenantId,
      projectId: plan.projectId,
      artifactId: plan.artifactId,
      producerRunId: plan.producerRunId,
      formationId: plan.formationId,
      reviewAttemptId: plan.reviewAttemptId,
      consumer: { consumerRunId: null, purpose: 'scoring', authorized: false },
      receiptType: args.type,
      issuance: { key: args.issuanceKey, issuedOnce: true },
      eligibility,
      fenceToken: plan.lease.fenceToken,
      parentReceiptId: args.parentReceiptId,
      producer: {
        roleId: args.producerRoleId,
        producerRunId: plan.producerRunId,
        trustedSource: 'server',
        modelId: plan.modelId,
      },
      artifact: args.artifact,
      digests: plan.digests,
      // 非 final 回执不得冒充正式终稿：强制 PARTIAL，使消费/放行/评分路径一律拒绝。
      terminalState: args.type === 'final' ? (args.terminalState ?? 'COMPLETE') : 'PARTIAL',
      supersedes: null,
      outboxEventId: `${plan.planId}:outbox:${args.type}:${revision}`,
      expectedRevision: revision,
    };
    return this.allocator.allocate(request);
  }

  private attemptRecordOf(plan: RevisionPlanState): ReviewAttemptRecord {
    return {
      attemptId: plan.reviewAttemptId,
      planId: plan.planId,
      formationId: plan.formationId,
      state: plan.state,
      stagingDir: plan.stagingDir,
      reservationKey: plan.reservationKey,
      createdAt: plan.createdAt,
      supersededByAttemptId: plan.supersededByAttemptId,
      closedAt: null,
      closeReason: null,
    };
  }

  private contributionView(contribution: ContributionRecord): ContributionRecord {
    return { ...contribution };
  }

  private decisionView(record: QcDecisionRecord): QcDecisionRecord {
    return { ...record, receipt: this.freshReceipt(record.receipt) };
  }

  private viewOf(plan: RevisionPlanState): RevisionPlanView {
    const receipts = this.receiptsOfPlan(plan.planId);
    const view: RevisionPlanView = {
      planId: plan.planId,
      scope: { ...plan.scope },
      tenantId: plan.tenantId,
      projectId: plan.projectId,
      artifactId: plan.artifactId,
      formationId: plan.formationId,
      reviewAttemptId: plan.reviewAttemptId,
      producerRunId: plan.producerRunId,
      modelId: plan.modelId,
      roles: { ...plan.roles, contributorRoleIds: [...plan.roles.contributorRoleIds] },
      snapshotDigest: plan.snapshotDigest,
      state: plan.state,
      displayState: deriveRevisionDisplayState({ state: plan.state, draft: plan.draft }),
      stagingDir: plan.stagingDir,
      reservationKey: plan.reservationKey,
      draft: plan.draft ? { ...plan.draft, receipt: this.freshReceipt(plan.draft.receipt) } : null,
      contributions: plan.contributions.map((item) => this.contributionView(item)),
      integrations: plan.integrations.map((item) => ({
        ...item,
        receipt: this.freshReceipt(item.receipt),
        decisions: item.decisions.map((decision) => ({ ...decision })),
      })),
      materialized: plan.materialized.map((item) => ({ ...item, receipt: this.freshReceipt(item.receipt) })),
      qcBinding: plan.qcBinding ? { ...plan.qcBinding } : null,
      qcDecisions: plan.qcDecisions.map((item) => this.decisionView(item)),
      finalReceipt: plan.currentFinal ? this.freshReceipt(plan.currentFinal) : null,
      revisionRounds: plan.revisionRounds,
      escalation: plan.escalation ? { ...plan.escalation, todoRoles: [...plan.escalation.todoRoles] } : null,
      supersededByAttemptId: plan.supersededByAttemptId,
      failureReason: plan.failureReason,
      score: plan.score ? { ...plan.score } : null,
      receipts,
    };
    return view;
  }
}
