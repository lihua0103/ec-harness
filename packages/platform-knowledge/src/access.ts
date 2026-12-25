/** L1 权威服务访问面：进程内与 HTTP 两种实现共享同一合同。
 *  控制面用它代理工作台的交互操作（偏好/草稿/学习个案/发布清单）；
 *  Run 创建时的绑定（快照/发布指针/偏好引用）走 snapshot-readonly 只读文件口，保持同步事务语义。
 *  身份合同（§5）：主体、租户和区域来自已验证的身份连接。普通通道支持转发头，
 *  审核通道使用操作者专属凭据和签名委托；服务端从认证器派生主体。 */
import type { KnowledgeService } from './service.js';
import type { ReviewCandidateOptions, ReviewCandidateView } from './review.js';
import type { ClinicalReviewAuthority } from './learning/clinical-review.js';
export type { ClinicalReviewAuthority } from './learning/clinical-review.js';
import { reviewHeaders, isReviewPath, type KnowledgeReviewDelegation } from './review-delegation.js';
export { installKnowledgeReviewDelegation, takeKnowledgeReviewDelegation, REVIEW_PURPOSES, isReviewPath, type KnowledgeReviewDelegation } from './review-delegation.js';
/** KG5 r1 AC1：审核面只读清点事实（纯计数聚合）随访问面合同一并出站，控制面按此对型。 */
export type { InventoryFacts } from './read-facts/inventory-facts.js';
import type { SafeCaptureInput, SafeCaptureResult } from './safety.js';
type SafeContext = Pick<KnowledgeContext, 'pluginId' | 'orgId' | 'region' | 'projectId'>;
function safeContext(principal: KnowledgePrincipal, context: SafeContext): SafeContext {
  if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED');
  if ((context.orgId !== undefined && context.orgId !== principal.orgId) ||
      (context.region !== undefined && context.region !== principal.region)) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
  return { ...context, ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
    ...(principal.region !== undefined ? { region: principal.region } : {}) };
}
import type { PersonalDraftRecord, PersonalSettingRecord } from './preferences.js';
import type {
  KnowledgeReleasePointer,
  KnowledgeReleaseRecord,
  LearningCaseRecord,
  LearningCaseSourceEvent,
  LearningCaseStatus,
} from './learning.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import type { KnowledgeContext } from './schema.js';
import type { BindInput, KnowledgeBind, ReadPinnedInput, RevalidateResult } from './binding.js';

/** 派发预取按绑定引用直读的入参：绑定身份/摘要素由控制面派发时核验后固定，
 *  服务端仍按 readResolvedPinned 复核 scope/过期/漂移（绝不放大集合）。 */
export type ReadPinnedByBindInput = ReadPinnedInput & {
  bindId: string;
  bindDigest?: string;
  bindingEpoch?: number;
  snapshotDigest?: string;
};
import type { ValidationReceiptV2, ValidationRequestV2 } from './validation-protocol.js';
import type { RunCitationFact } from './read-facts/citation-facts.js';
import type { CoverageFact } from './read-facts/coverage-facts.js';
import type { InventoryFacts } from './read-facts/inventory-facts.js';
import type { RetrievalProfile } from './profile/confirm.js';
import type { LensReadResult } from './lens/lens-read-service.js';
import type { ReviewLensResult } from './lens/review-detail.js';
import type { OperatorAcceptanceInput, OperatorAcceptanceResult } from './operator-acceptance.js';
import { CLINICAL_OPEN_ROUTE, CONTROL_READ_ROUTES, SERVICE_ROUTES, projectLearningCase, requireClinicalDelivery } from './http.js';

/** V-02 结局：与 service.applyValidationReceipt 同形（HTTP 与进程内共享）。 */
export interface ReceiptOutcome {
  receiptDigest: string;
  state: 'CANDIDATE' | 'ACTIVE' | 'SUPERSEDED' | 'REVOKED' | 'CONFLICT';
  reason?: string;
  validationScope: 'CONTENT_CLAIMS' | 'TOOL_REGRESSION_ONLY';
  duplicate: boolean;
  supersededReceipts: string[];
}
export interface ValidationOutcomeReport {
  knowledgeId: string;
  revision: number;
  candidateDigest: string;
  outcomes: Array<{ kind: 'ANALYSED' | 'NO_OUTPUT' | 'CANDIDATE' | 'RETRY'; revision: number; at: string; reason?: string; receiptDigest?: string }>;
  lastActivation?: { receiptDigest: string; at: string; executionEpoch?: number };
}

/** L01-C：控制面在 Run 终态推送的聚合使用账（可选能力；文件口部署可缺省）。 */
export interface KnowledgeRunUsageInput {
  runId: string;
  usages: Array<{ knowledgeId: string; revision: number; outcome: 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN' }>;
  /** KNW-13：运行范围维度（场景/EDC 族/用途）；缺省即缺观测，不由服务补默认值。 */
  scope?: { scenarioId?: string; edcFamily?: string; purpose?: string };
}

/** KT-3：规则级采用账入参——规则 → 知识目标（含内容摘要）+ 产物 locator + 矩阵摘要。
 *  只有标识与摘要；不含规则正文或产物内容（数据边界：正文不进知识库）。 */
export interface KnowledgeRunRuleUsageInput {
  runId: string;
  matrixDigest: string;
  rules: Array<{
    ruleId: string;
    artifactRef?: { sha256: string; page: string; rowKey: string } | null;
    knowledgeRefs: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
  }>;
}

/** 按内容摘要查已注册模板版本（可选只读能力；includeAsset 时随行模板字节）。 */
export interface KnowledgeTemplateByShaView {
  pluginId: string;
  version: number;
  sha256: string;
  sourceProject?: string;
  pinnedVersion: number | null;
  registeredAt: string;
  assetBase64?: string;
}

/** 检索调用账只读摘要（按 Run 读回；只含标识、查询词、命中/装入清单与时间）。 */
export interface KnowledgeRetrievalCallView {
  callId: string;
  runId: string;
  roleId: string;
  query: string;
  hits: Array<{ knowledgeId: string; revision: number }>;
  loaded: Array<{ knowledgeId: string; revision: number }>;
  createdAt: string;
}

/** KT-3：规则级采用账只读回查形状（与 service.runRuleUsage 一致）。 */
export interface KnowledgeRunRuleUsageReport {
  runId: string;
  rules: Array<{
    ruleId: string;
    matrixDigest: string;
    artifactRef: { sha256: string; page: string; rowKey: string } | null;
    knowledgeRefs: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
  }>;
  recordedAt: string | null;
}

export interface KnowledgeAccess {
  /** 仅供同进程受信宿主安装；远端权威服务独立安装自己的复核授权器。 */
  setClinicalReviewAuthority?(authority: ClinicalReviewAuthority): void;
  captureSafeAbstract(principal: KnowledgePrincipal, context: SafeContext, input: SafeCaptureInput): Promise<SafeCaptureResult>;
  preferencesGetMine(principal: KnowledgePrincipal, options?: { pluginId?: string }): Promise<PersonalSettingRecord[]>;
  preferencesSetMine(
    principal: KnowledgePrincipal,
    input: { key: string; value: unknown; pluginId?: string; expectedRevision: number },
  ): Promise<PersonalSettingRecord>;
  preferencesPauseMine(principal: KnowledgePrincipal, key: string, pluginId?: string): Promise<PersonalSettingRecord>;
  preferencesDeleteMine(principal: KnowledgePrincipal, key: string, pluginId?: string): Promise<PersonalSettingRecord>;
  personalDraftCreate(
    principal: KnowledgePrincipal,
    input: { pluginId?: string; title: string; body: string },
  ): Promise<PersonalDraftRecord>;
  personalDraftListMine(principal: KnowledgePrincipal): Promise<PersonalDraftRecord[]>;
  personalDraftUpdateMine(
    principal: KnowledgePrincipal,
    draftId: string,
    expectedRevision: number,
    patch: { title?: string; body?: string },
  ): Promise<PersonalDraftRecord>;
  personalDraftDeleteMine(principal: KnowledgePrincipal, draftId: string): Promise<PersonalDraftRecord>;
  learningCaseOpen(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    input: { sourceEvent: LearningCaseSourceEvent; hypothesisKey: string; category?: string },
  ): Promise<{ case: LearningCaseRecord; duplicate: boolean }>;
  learningCases(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    options?: { status?: LearningCaseStatus; limit?: number; caseId?: string },
  ): Promise<LearningCaseRecord[]>;
  /** 按 Run 读回已沉淀个案清单（可选只读能力；status 缺省不过滤）。 */
  learningCasesByRun?(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    runId: string,
    options?: { status?: LearningCaseStatus },
  ): Promise<LearningCaseRecord[]>;
  learningCaseDispose(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    caseId: string,
    disposition: 'NO_REUSABLE' | 'PENDING' | 'CONFLICT',
    reason?: string,
    expectedUpdatedAt?: string,
  ): Promise<LearningCaseRecord>;
  proposeFromCase(
    context: KnowledgeContext,
    principal: KnowledgePrincipal,
    input: {
      caseId: string;
      contributionConfirmed: boolean;
      idempotencyKey: string;
      draft: Record<string, unknown>;
    },
  ): Promise<{ knowledgeId: string; revision: number; contentDigest: string; duplicate: boolean; caseId: string }>;
  releasesList(
    principal: KnowledgePrincipal,
    input: { pluginId: string; state?: KnowledgeReleaseRecord['state']; limit?: number; after?: { createdAt: string; releaseId: string } },
  ): Promise<KnowledgeReleaseRecord[]>;
  /** 单读发布（§5 release.get，租户掩蔽：跨租户与不存在均按不存在返回 undefined）。
   *  与 releasesList 复用同一内部 RPC，releaseId 互斥分流。 */
  getRelease(principal: KnowledgePrincipal, releaseId: string): Promise<KnowledgeReleaseRecord | undefined>;
  /** 仅供进程内同步交付调用。远程装配必须使用异步复核出口。 */
  getReleaseSync?(principal: KnowledgePrincipal, releaseId: string): KnowledgeReleaseRecord | undefined;
  publishRelease(
    principal: KnowledgePrincipal,
    input: {
      pluginId: string;
      audience: string;
      entries: Array<{ knowledgeId: string; revision: number }>;
      evalReportRef?: string;
      expectedVersion: number;
    },
  ): Promise<{ release: KnowledgeReleaseRecord; pointer: KnowledgeReleasePointer }>;
  withdrawRelease(
    principal: KnowledgePrincipal,
    releaseId: string,
    reason: string,
  ): Promise<{ releaseId: string; entries: KnowledgeReleaseRecord['entries']; affectedReleases: string[] }>;
  rollbackRelease(
    principal: KnowledgePrincipal,
    input: { pluginId: string; expectedVersion: number; toReleaseId?: string; reason: string },
  ): Promise<{ pointer: KnowledgeReleasePointer; release: KnowledgeReleaseRecord }>;
  releasePointerInfo(principal: KnowledgePrincipal, pluginId: string): Promise<KnowledgeReleasePointer | undefined>;
  /** H03-04 审核面：候选只读清单（控制面审核路由专用；业务 Run 视图不可达）。 */
  reviewCandidates(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    options?: ReviewCandidateOptions,
  ): Promise<ReviewCandidateView[]>;
  /** H03-04 审核面：操作者验收命令（证据闸 + 单事务激活）。 */
  acceptReviewCandidate(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    input: { candidateId: string; expectedRevision: number },
  ): Promise<ReviewCandidateView>;
  /** 审核面状态处置（撤回/替代/冲突标记；控制面代理转发权威服务 /review/candidates/state）。
   *  可选能力：旧访问实现缺席时调用方显式 KNOWLEDGE_SERVICE_UNAVAILABLE，不静默。 */
  setReviewCandidateState?(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    input: { candidateId: string; expectedRevision: number; state: string; reason: string; code?: string },
  ): Promise<unknown>;
  /** KG5 r1 AC1：审核面只读脱敏清点（仅非负整数计数，不回 knowledgeId/正文）。与 /knowledge/read
   *  同 CONTROL_READ_ROUTES 可信服务读通道——租户由服务端按连接凭据盖章，请求体不参与选租户。
   *  可选能力：旧访问实现缺席时调用方显式 KNOWLEDGE_SERVICE_UNAVAILABLE，不静默。 */
  inventoryFacts?(principal: KnowledgePrincipal): Promise<InventoryFacts>;
  /** KG5 r1 AC3：候选隔离/恢复（operator 写命令；经审核委托 /review/candidates/hold，
   *  purpose 与候选状态处置同映射 knowledge.review.state，普通 token 不可达）。
   *  KG5-SVC r3：evidenceRef 为写命令必填项（审计可追溯的合同必填，不依赖服务层兜底）；
   *  形态由权威服务 revision-hold 合同核验，先行失败关闭。
   *  可选能力：旧访问实现缺席时调用方显式 KNOWLEDGE_SERVICE_UNAVAILABLE，不静默。 */
  setReviewCandidateHold?(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    input: {
      knowledgeId: string; revision: number; expectedVersion: number;
      held: boolean; reasonCode: string; evidenceRef: string;
    },
  ): Promise<{ held: boolean; version: number; changed: boolean }>;
  /** H01-02/REG-03①：DVP 母本模板注册表（控制面代理；租户来自可信主体，请求体不参与）。 */
  templateRegister(
    principal: KnowledgePrincipal,
    input: { pluginId: string; assetBase64: string; sha256?: string; sourceProject?: string; note?: string },
  ): Promise<{ version: number; sha256: string; duplicate: boolean; pinnedVersion: number | null }>;
  templateLatest(
    principal: KnowledgePrincipal,
    input: { pluginId: string; orgId?: string; region?: string },
  ): Promise<{
    version: number;
    sha256: string;
    assetBase64: string;
    sourceProject?: string;
    registeredAt: string;
    pinnedVersion: number | null;
  } | undefined>;
  templateList(
    principal: KnowledgePrincipal,
    input: { pluginId: string; orgId?: string; region?: string },
  ): Promise<import('./store.js').TemplateRegistrySummary[]>;
  templatePin(
    principal: KnowledgePrincipal,
    input: { pluginId: string; version: number | null },
  ): Promise<{ pinnedVersion: number | null }>;
  /** H01-02：按内容摘要查已注册模板版本（可选只读能力；未命中 template 为 null）。 */
  templateBySha?(input: { pluginId: string; sha256: string; includeAsset?: boolean }): Promise<{
    template: KnowledgeTemplateByShaView | null;
  }>;
  /** KNW-23：按 Run 读回检索调用账（可选只读能力；无记录返回空数组）。 */
  retrievalCalls?(runId: string): Promise<KnowledgeRetrievalCallView[]>;
  /** KT-3：按 Run 读回规则级采用账（可选只读能力）。 */
  runRuleUsageReport?(runId: string): Promise<KnowledgeRunRuleUsageReport>;
  // D11 中心固定绑定（服务间通道；草稿/候选仍按本人，发布/撤回仅服务/操作者通道）。
  bindKnowledge(principal: KnowledgePrincipal, input: BindInput): Promise<KnowledgeBind & { duplicate: boolean }>;
  getBinding(principal: KnowledgePrincipal, input: { bindId: string; bindDigest?: string }): Promise<KnowledgeBind>;
  recordRunUsage?(input: KnowledgeRunUsageInput): Promise<{ recorded: number }>;
  /** KT-3：规则级采用账（对账四元组）的受控写入面——只收标识与摘要。 */
  recordRunRuleUsage?(input: KnowledgeRunRuleUsageInput): Promise<{ recorded: number; rules: number }>;
  /** 控制面只读供数（运行知识引用/覆盖矩阵/项目档案）；可选能力——文件口部署与既有部分实现可缺省。 */
  runCitationFacts?(runId: string, principal?: KnowledgePrincipal): Promise<RunCitationFact[]>;
  coverageFacts?(
    principal: KnowledgePrincipal,
    filter?: { pluginIds?: readonly string[] },
  ): Promise<{ facts: CoverageFact[]; skipped: number }>;
  projectProfile?(projectId: string): Promise<RetrievalProfile | undefined>;
  /** 验证镜头读取转发：控制面代理工作台的具名证据验收入口（KNW-10，operator 专用路由）。 */
  readCandidate?(
    principal: KnowledgePrincipal,
    input: { knowledgeId: string; revision?: number; projectId?: string },
  ): Promise<ReviewLensResult>;
  revalidateBinding(
    principal: KnowledgePrincipal,
    input: { bindId: string; bindDigest: string; need?: 'records' | 'digest-only' },
  ): Promise<RevalidateResult>;
  readPinned(principal: KnowledgePrincipal, input: ReadPinnedInput): Promise<unknown>;
  /** 派发预取：按派发时已核验的绑定引用（bindId/摘要）直读固定快照，不依赖 Run↔知识关联登记。
   *  可选成员：旧访问实现缺席时调用方回落 readPinned（按 runId 服务端解析）。 */
  readPinnedByBind?(principal: KnowledgePrincipal, input: ReadPinnedByBindInput): Promise<unknown>;
  /** Phase 0 反馈账生产写入：消费面经既定 HTTP 反馈路由落账。可选成员——缺席时调用方按
   *  KNOWLEDGE_FEEDBACK_CHANNEL_UNAVAILABLE 留痕，不静默吞。租户由服务端按连接凭据盖章，
   *  调用方只带目标与 runId，不携带 orgId/region（与 HTTP /knowledge/feedback 同一合同）。 */
  recordFeedback?(
    principal: KnowledgePrincipal,
    input: {
      knowledgeId: string;
      revision: number;
      kind: 'RETRIEVED' | 'USED' | 'VALIDATED' | 'CORRECTED';
      runId?: string;
      correctionCode?: string;
    },
  ): Promise<unknown>;
  // D23 独立验证（V 族）：签发归 operator/service，回执归被分配的执行实例；不挂员工入口。
  issueValidationRequest(
    principal: KnowledgePrincipal,
    input: {
      pluginId: string;
      projectId?: string;
      knowledgeId: string;
      revision: number;
      validatorId: string;
      executionEpoch: number;
      executorId: string;
    },
  ): Promise<ValidationRequestV2 & { duplicate: boolean }>;
  applyValidationReceipt(
    principal: KnowledgePrincipal,
    input: { requestId: string; executionEpoch: number; permissionId: string; receipt: ValidationReceiptV2 },
  ): Promise<ReceiptOutcome>;
  queryValidationOutcome(
    principal: KnowledgePrincipal,
    input: { pluginId: string; knowledgeId: string; revision?: number },
  ): Promise<ValidationOutcomeReport>;
  /** 候选自动验证泵（operator/service）：签发 → 独立套件 → 回执 → 激活条件写。 */
  drainValidationTasks(
    principal: KnowledgePrincipal,
    options?: { limit?: number; executorId?: string; leaseTtlMs?: number; maxAttempts?: number },
  ): Promise<{ claimed: number; activated: number; notActivated: number; retried: number; dead: number }>;
  /** EL-11 L6（可选投递能力）：只由持有受信 HTTP 投递通道的访问面提供（HttpKnowledgeAccess，或
   *  同进程面在已有配置化 HTTP 访问面可委派时）。无受信通道的访问面不得提供本方法——调度泵探测
   *  不到即如实保留 outbox pending，绝不构造服务身份或读取凭据映射。 */
  feedbackInboxDeliver?(input: KnowledgeFeedbackInboxDeliveryInput): Promise<KnowledgeFeedbackInboxAck>;
  close?(): void | Promise<void>;
}

/** 进程内适配：DSH bundle 与知识服务同进程时使用（单一写者即本进程）。 */
/** 进程内通道与 HTTP call 同语义：服务层抛出的 KNOWLEDGE_* 码（错误对象 message 即码）
 *  随 error.code 透出，调用方按 code 降级/审计时不被静默掩码。 */
const withServiceCode = (error: unknown): unknown => {
  if (error instanceof Error && !('code' in error) && /^[A-Z][A-Z0-9_]*$/.test(error.message)) {
    return Object.assign(error, { code: error.message });
  }
  return error;
};

export class InProcessKnowledgeAccess implements KnowledgeAccess {
  /** EL-11 L6：默认不提供投递能力（保持 undefined）；仅当组合根确认已配置受信 HTTP 访问面具备
   *  feedbackInboxDeliver 时按接口委派，不新建主体、不读凭据映射。 */
  feedbackInboxDeliver?: KnowledgeAccess['feedbackInboxDeliver'];
  constructor(private readonly service: KnowledgeService) {}
  setClinicalReviewAuthority(authority: ClinicalReviewAuthority): void {
    this.service.setClinicalReviewAuthority(authority);
  }
  async captureSafeAbstract(principal: KnowledgePrincipal, context: SafeContext, input: SafeCaptureInput): Promise<SafeCaptureResult> {
    return this.service.captureSafeAbstract(safeContext(principal, context), input, principal.actorId);
  }
  preferencesGetMine(principal: KnowledgePrincipal, options?: { pluginId?: string }) {
    return Promise.resolve(this.service.preferencesGetMine(principal, options));
  }
  preferencesSetMine(
    principal: KnowledgePrincipal,
    input: { key: string; value: unknown; pluginId?: string; expectedRevision: number },
  ) {
    return Promise.resolve(this.service.preferencesSetMine(principal, input));
  }
  preferencesPauseMine(principal: KnowledgePrincipal, key: string, pluginId?: string) {
    return Promise.resolve(this.service.preferencesPauseMine(principal, key, pluginId));
  }
  preferencesDeleteMine(principal: KnowledgePrincipal, key: string, pluginId?: string) {
    return Promise.resolve(this.service.preferencesDeleteMine(principal, key, pluginId));
  }
  personalDraftCreate(principal: KnowledgePrincipal, input: { pluginId?: string; title: string; body: string }) {
    return Promise.resolve(this.service.personalDraftCreate(principal, input));
  }
  personalDraftListMine(principal: KnowledgePrincipal) {
    return Promise.resolve(this.service.personalDraftsListMine(principal));
  }
  personalDraftUpdateMine(
    principal: KnowledgePrincipal,
    draftId: string,
    expectedRevision: number,
    patch: { title?: string; body?: string },
  ) {
    return Promise.resolve(this.service.personalDraftUpdateMine(principal, draftId, expectedRevision, patch));
  }
  personalDraftDeleteMine(principal: KnowledgePrincipal, draftId: string) {
    return Promise.resolve(this.service.personalDraftDeleteMine(principal, draftId));
  }
  learningCaseOpen(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    input: { sourceEvent: LearningCaseSourceEvent; hypothesisKey: string; category?: string },
  ) {
    if (input.sourceEvent?.semantics?.clinical !== undefined) requireClinicalDelivery(principal, context, input);
    return Promise.resolve(this.service.learningCaseOpen(context, input));
  }
  learningCases(principal: KnowledgePrincipal, context: KnowledgeContext, options?: { status?: LearningCaseStatus; limit?: number; caseId?: string }) {
    return Promise.resolve(this.service.learningCases(context, options).map(projectLearningCase));
  }
  learningCasesByRun(
    _principal: KnowledgePrincipal,
    context: KnowledgeContext,
    runId: string,
    options?: { status?: LearningCaseStatus },
  ) {
    return Promise.resolve(this.service.learningCasesByRun(context, runId, options));
  }
  learningCaseDispose(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    caseId: string,
    disposition: 'NO_REUSABLE' | 'PENDING' | 'CONFLICT',
    reason?: string,
    expectedUpdatedAt?: string,
  ) {
    return Promise.resolve(projectLearningCase(this.service.learningCaseDispose(context, caseId, disposition, reason, principal, expectedUpdatedAt)));
  }
  proposeFromCase(
    context: KnowledgeContext,
    principal: KnowledgePrincipal,
    input: { caseId: string; contributionConfirmed: boolean; idempotencyKey: string; draft: Record<string, unknown> },
  ) {
    return Promise.resolve(
      this.service.proposeFromCase(context, principal, input as Parameters<KnowledgeService['proposeFromCase']>[2]),
    );
  }
  releasesList(
    principal: KnowledgePrincipal,
    input: { pluginId: string; state?: KnowledgeReleaseRecord['state']; limit?: number; after?: { createdAt: string; releaseId: string } },
  ) {
    return Promise.resolve(this.service.releasesList(principal, input));
  }
  getReleaseSync(principal: KnowledgePrincipal, releaseId: string) {
    return this.service.getRelease(principal, releaseId);
  }
  getRelease(principal: KnowledgePrincipal, releaseId: string) {
    return Promise.resolve(this.getReleaseSync(principal, releaseId));
  }
  publishRelease(
    principal: KnowledgePrincipal,
    input: {
      pluginId: string;
      audience: string;
      entries: Array<{ knowledgeId: string; revision: number }>;
      evalReportRef?: string;
      expectedVersion: number;
    },
  ) {
    return Promise.resolve(this.service.publishRelease(principal, input));
  }
  withdrawRelease(principal: KnowledgePrincipal, releaseId: string, reason: string) {
    return Promise.resolve(this.service.withdrawRelease(principal, releaseId, reason));
  }
  rollbackRelease(
    principal: KnowledgePrincipal,
    input: { pluginId: string; expectedVersion: number; toReleaseId?: string; reason: string },
  ) {
    return Promise.resolve(this.service.rollbackRelease(principal, input));
  }
  releasePointerInfo(principal: KnowledgePrincipal, pluginId: string) {
    return Promise.resolve(this.service.releasePointerInfo(principal, pluginId));
  }
  /** 与生产 HTTP 入口同样在同步租户事务内完成查询和验收，机构只取认证主体。 */
  private reviewInTenant<T>(principal: KnowledgePrincipal, operation: () => T): T {
    if (process.env.NODE_ENV !== 'production') return operation();
    if (principal.kind !== 'operator' || !principal.orgId) throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
    return this.service.runInLearningTenant(principal.orgId, operation);
  }
  reviewCandidates(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    options: ReviewCandidateOptions = {},
  ) {
    return Promise.resolve(this.reviewInTenant(principal, () => this.service.reviewCandidates(principal, context, options)));
  }
  acceptReviewCandidate(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    input: { candidateId: string; expectedRevision: number },
  ) {
    return Promise.resolve(this.reviewInTenant(principal, () =>
      this.service.acceptReviewCandidate(principal, context, input.candidateId, input.expectedRevision)));
  }
  setReviewCandidateState(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    input: { candidateId: string; expectedRevision: number; state: string; reason: string; code?: string },
  ) {
    return Promise.resolve(this.reviewInTenant(principal, () =>
      this.service.setReviewCandidateState(
        principal, context, input.candidateId, input.expectedRevision, input.state, input.reason, input.code)));
  }
  /** KG5 r1 AC1：权威服务端清点（同步方法按访问面既定异步合同包装；租户=已认证主体）。 */
  inventoryFacts(principal: KnowledgePrincipal): Promise<InventoryFacts> {
    return Promise.resolve(this.reviewInTenant(principal, () => this.service.inventoryFacts(principal)));
  }
  /** KG5 r1 AC3：候选隔离/恢复——方法名/入参与权威服务 setReviewCandidateHold 一致，不重复造形；
   *  KG5-SVC r3：evidenceRef 写命令必填（原样透传，权威服务按封闭格式失败关闭）。 */
  setReviewCandidateHold(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    input: { knowledgeId: string; revision: number; expectedVersion: number; held: boolean; reasonCode: string; evidenceRef: string },
  ) {
    return Promise.resolve(this.reviewInTenant(principal, () =>
      this.service.setReviewCandidateHold(principal, context, input)));
  }
  bindKnowledge(principal: KnowledgePrincipal, input: BindInput) {
    return Promise.resolve(this.service.bindKnowledge(principal, input));
  }
  getBinding(principal: KnowledgePrincipal, input: { bindId: string; bindDigest?: string }) {
    return Promise.resolve(this.service.getBinding(principal, input));
  }
  revalidateBinding(
    principal: KnowledgePrincipal,
    input: { bindId: string; bindDigest: string; need?: 'records' | 'digest-only' },
  ) {
    return Promise.resolve(this.service.revalidateBinding(principal, input));
  }
  readPinned(principal: KnowledgePrincipal, input: ReadPinnedInput) {
    const context: KnowledgeContext = {
      pluginId: input.pluginId,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.scenario !== undefined ? { scenario: input.scenario } : {}),
      ...(input.edc !== undefined ? { edc: input.edc } : {}),
      ...(input.locale !== undefined ? { locale: input.locale } : {}),
      ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
      ...(principal.region !== undefined ? { region: principal.region } : {}),
    };
    try {
      return Promise.resolve(
        this.service.readPinned(context, input, {
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(input.topics !== undefined ? { topics: input.topics } : {}),
          ...(input.offset !== undefined ? { offset: input.offset } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        }),
      );
    } catch (error) {
      throw withServiceCode(error);
    }
  }
  readPinnedByBind(principal: KnowledgePrincipal, input: ReadPinnedByBindInput) {
    const context: KnowledgeContext = {
      pluginId: input.pluginId,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.scenario !== undefined ? { scenario: input.scenario } : {}),
      ...(input.edc !== undefined ? { edc: input.edc } : {}),
      ...(input.locale !== undefined ? { locale: input.locale } : {}),
      ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
      ...(principal.region !== undefined ? { region: principal.region } : {}),
    };
    try {
      return Promise.resolve(
        this.service.readPinnedByBind(context, input, {
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(input.topics !== undefined ? { topics: input.topics } : {}),
          ...(input.offset !== undefined ? { offset: input.offset } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        }),
      );
    } catch (error) {
      throw withServiceCode(error);
    }
  }
  issueValidationRequest(
    principal: KnowledgePrincipal,
    input: {
      pluginId: string;
      projectId?: string;
      knowledgeId: string;
      revision: number;
      validatorId: string;
      executionEpoch: number;
      executorId: string;
    },
  ) {
    return Promise.resolve(this.service.issueValidationRequest(principal, input));
  }
  applyValidationReceipt(
    principal: KnowledgePrincipal,
    input: { requestId: string; executionEpoch: number; permissionId: string; receipt: ValidationReceiptV2 },
  ) {
    return Promise.resolve(this.service.applyValidationReceipt(principal, input));
  }
  queryValidationOutcome(
    principal: KnowledgePrincipal,
    input: { pluginId: string; knowledgeId: string; revision?: number },
  ) {
    return Promise.resolve(this.service.queryValidationOutcome(principal, input));
  }
  drainValidationTasks(
    _principal: KnowledgePrincipal,
    options?: { limit?: number; executorId?: string; leaseTtlMs?: number; maxAttempts?: number },
  ) {
    return this.service.drainValidationTasks(options);
  }
  /** L01-C：同进程部署同样要落运行使用账——此前本实现缺该方法，控制面 `pushKnowledgeUsage`
   *  直接跳过，等于同进程部署永不记账（评估报告恒为 0）。服务身份由本适配器固定，
   *  不接受调用方自报 principal。 */
  recordRunUsage(input: KnowledgeRunUsageInput): Promise<{ recorded: number }> {
    return Promise.resolve(
      this.service.recordRunKnowledgeUsage(
        { actorId: 'service:platform-control', kind: 'service' },
        {
          runId: input.runId,
          usages: input.usages,
          ...(input.scope !== undefined ? { scope: input.scope } : {}),
        },
      ),
    );
  }
  /** KT-3：同进程部署的规则级采用账（对账四元组），同样只落标识与摘要。 */
  recordRunRuleUsage(input: KnowledgeRunRuleUsageInput): Promise<{ recorded: number; rules: number }> {
    return Promise.resolve(
      this.service.recordRunRuleUsage(
        { actorId: 'service:platform-control', kind: 'service' },
        { runId: input.runId, matrixDigest: input.matrixDigest, rules: input.rules },
      ),
    );
  }
  /** 控制面只读供数：同进程直接转发 service 只读方法（租户按调用方主体收窄）。 */
  runCitationFacts(runId: string, principal?: KnowledgePrincipal): Promise<RunCitationFact[]> {
    return Promise.resolve(this.service.runCitationFacts(runId, principal));
  }
  coverageFacts(
    principal: KnowledgePrincipal,
    filter: { pluginIds?: readonly string[] } = {},
  ): Promise<{ facts: CoverageFact[]; skipped: number }> {
    return Promise.resolve(this.service.coverageFacts(principal, filter));
  }
  projectProfile(projectId: string): Promise<RetrievalProfile | undefined> {
    // 同 recordRunUsage：服务身份由本适配器固定（service），不落调用方可控主体（K-06 门控放行同进程受信路径）。
    return Promise.resolve(this.service.projectProfile({ actorId: 'service:platform-control', kind: 'service' }, projectId));
  }
  /** 验证镜头读取转发：同进程直接转发 service（KNW-10；查看者名册由服务端装配裁决）。 */
  readCandidate(
    principal: KnowledgePrincipal,
    input: { knowledgeId: string; revision?: number; projectId?: string },
  ): Promise<ReviewLensResult> {
    const { projectId, knowledgeId, revision } = input;
    return Promise.resolve(this.reviewInTenant(principal, () => projectId !== undefined
      ? this.service.readReviewCandidate(principal, { knowledgeId, revision, projectId })
      : this.service.readCandidate(principal, { knowledgeId, revision })));
  }
  templateRegister(
    principal: KnowledgePrincipal,
    input: { pluginId: string; assetBase64: string; sha256?: string; sourceProject?: string; note?: string },
  ) {
    return Promise.resolve(this.service.templateRegister(principal, input));
  }
  templateLatest(
    principal: KnowledgePrincipal,
    input: { pluginId: string; orgId?: string; region?: string },
  ) {
    void principal;
    return Promise.resolve(this.service.templateLatest(input));
  }
  templateList(principal: KnowledgePrincipal, input: { pluginId: string; orgId?: string; region?: string }) {
    void principal;
    return Promise.resolve(this.service.templateList(input));
  }
  templatePin(principal: KnowledgePrincipal, input: { pluginId: string; version: number | null }) {
    return Promise.resolve(this.service.templatePin(principal, input));
  }
}

interface KnowledgeCallInit {
  principal?: KnowledgePrincipal;
  body?: unknown;
}

/** HTTP 客户端凭据选项（DSH-006/007）：员工通道与服务间路由分凭据。
 *  服务间路由配置专用凭据后绝不使用员工 token，且不携带主体转发头——主体来自服务器端
 *  凭据映射（credentialAuthenticator），客户端自报的 kind/actor 不被采信。 */
export interface HttpKnowledgeAccessOptions {
  /** 审核路由独占的委托签发器。缺省拒绝，不回退到任一静态凭据。 */
  reviewDelegation?: KnowledgeReviewDelegation;
  /** 员工/模型通道 token（headerIdentityAuthenticator 通道）；主体仍经转发头传递。 */
  token?: string;
  /** 服务间路由凭据（/binding/*、发布写、/receipt/issue、/receipt/outcome 等）。 */
  serviceToken?: string;
  /** /receipt/apply 凭据：必须是签发时分配的 validator 执行实例（issuedTo 匹配由服务端裁决）。 */
  validatorToken?: string;
  /** SM-05 / OPS-01：出站追踪 ID 取数（缺省不发送）——只放请求头，不改变主体与凭据语义。 */
  correlationId?: () => string | undefined;
}

/** EL-11 L2：PC 纠错决策 outbox → PK 受信收件箱（POST /knowledge/feedback/inbox）投递信封。
 *  字段与 feedback/feedback-inbox.ts 的封闭解析一致：只带事件标识/幂等键/来源服务/项目与原始
 *  payload；orgId/region/角色不在请求体自报（由服务端凭据映射裁决），未知键会被服务端拒绝。 */
export interface KnowledgeFeedbackInboxDeliveryInput {
  eventId: string;
  idempotencyKey: string;
  sourceService: 'platform-control';
  projectId?: string;
  payload: unknown;
}

/** 收件箱回执（L1 受信服务形状）：accepted=true 仅表示收件箱收账与纠错事实耐久落账的确认，
 *  effect 恒 NOT_PROVEN（操作发生不等于采纳/改善）；duplicate=true 表示重投确认（幂等不重放）；
 *  accepted=false 时带拒绝码（errorCode）。调用方必须再按本条 messageId/idempotencyKey/effect
 *  严格核实，不把确认当采用。 */
export interface KnowledgeFeedbackInboxAck {
  eventId: string;
  idempotencyKey: string;
  accepted: boolean;
  effect: 'NOT_PROVEN';
  duplicate?: boolean;
  errorCode?: string;
}

/** HTTP 适配：知识服务与控制面分进程部署时使用（同一区域一个权威服务实例，§3）。
 *  审核路由仅允许操作者专属委托。其余服务间路由按凭据选项路由，serviceToken/validatorToken 优先，
 *  未配置专用凭据时回落通道 token（D05 §4 显式开发态；企业态服务端按凭据映射裁决并拒绝）。 */
export class HttpKnowledgeAccess implements KnowledgeAccess {
  captureSafeAbstract(principal: KnowledgePrincipal, context: SafeContext, input: SafeCaptureInput): Promise<SafeCaptureResult> {
    return this.call('/learning/capture-safe', { principal, body: { context, input } });
  }
  recordRunUsage(input: KnowledgeRunUsageInput): Promise<{ recorded: number }> {
    return this.call('/usage/run', { body: input });
  }
  /** Phase 0 反馈账生产写入：POST /knowledge/feedback（SERVICE_ROUTES，走服务凭据通道；
   *  请求体不带 orgId/region——主体与租户由服务端凭据映射裁决，插件不可自报越权）。 */
  recordFeedback(
    principal: KnowledgePrincipal,
    input: {
      knowledgeId: string;
      revision: number;
      kind: 'RETRIEVED' | 'USED' | 'VALIDATED' | 'CORRECTED';
      runId?: string;
      correctionCode?: string;
    },
  ): Promise<{ feedbackId: string; knowledgeId: string; revision: number; kind: string; duplicate: boolean }> {
    return this.call('/knowledge/feedback', { principal, body: input });
  }
  /** EL-11 L2：PC 纠错决策 outbox 投递（POST /knowledge/feedback/inbox，SERVICE_ROUTES 服务凭据
   *  通道，复用既有 HttpKnowledgeAccess 认证：serviceToken 优先、开发态回落 token，不携带主体
   *  转发头/orgId/region 自报）。只做传输与类型收敛：回执的 accepted/eventId/idempotencyKey/
   *  effect 由 PC 泵按本条消息严格核实，绝不在此解释为采纳或改善。 */
  feedbackInboxDeliver(input: KnowledgeFeedbackInboxDeliveryInput): Promise<KnowledgeFeedbackInboxAck> {
    return this.call<KnowledgeFeedbackInboxAck>('/knowledge/feedback/inbox', { body: input });
  }
  recordRunRuleUsage(input: KnowledgeRunRuleUsageInput): Promise<{ recorded: number; rules: number }> {
    return this.call('/usage/rules', { body: input });
  }
  /** 控制面只读供数：只读路由，不挂服务间凭据——覆盖矩阵按转发头主体的租户收窄；
   *  引用沿用调用主体，档案方法不携带调用方主体，服务身份由本适配器固定转发（同 recordRunUsage 先例）。 */
  runCitationFacts(runId: string, principal?: KnowledgePrincipal): Promise<RunCitationFact[]> {
    return this
      .call<{ items: RunCitationFact[] }>('/citations', {
        principal: principal ?? { actorId: 'service:platform-control', kind: 'service' },
        body: { runId },
      })
      .then((page) => page.items);
  }
  coverageFacts(
    principal: KnowledgePrincipal,
    filter: { pluginIds?: readonly string[] } = {},
  ): Promise<{ facts: CoverageFact[]; skipped: number }> {
    return this.call<{ facts: CoverageFact[]; skipped: number }>('/coverage-facts', { principal, body: filter });
  }
  projectProfile(projectId: string): Promise<RetrievalProfile | undefined> {
    return this.call<RetrievalProfile | undefined>('/project-profile', {
      principal: { actorId: 'service:platform-control', kind: 'service' },
      body: { projectId },
    });
  }
  /** 具名复核只用绑定项目和修订的签名路由。旧验证镜头仅返回公开投影。 */
  readCandidate(
    principal: KnowledgePrincipal,
    input: { knowledgeId: string; revision?: number; projectId?: string },
  ): Promise<ReviewLensResult> {
    const { projectId, knowledgeId, revision } = input;
    if (projectId !== undefined) {
      return this.call<ReviewLensResult>('/review/candidates/detail', {
        principal,
        body: {
          context: { pluginId: 'review', projectId, orgId: principal.orgId, region: principal.region },
          candidateId: knowledgeId, expectedRevision: revision,
        },
      });
    }
    // 镜头读取的普通通道没有按项目委托的合同，生产及已装审核签发器的客户端不得代读。
    if (process.env.NODE_ENV === 'production' || this.credentials.reviewDelegation)
      return Promise.reject(new Error('KNOWLEDGE_VALIDATION_FORBIDDEN'));
    return this.call<LensReadResult>('/lens/read', {
      principal,
      body: { knowledgeId: input.knowledgeId, ...(input.revision !== undefined ? { revision: input.revision } : {}) },
    });
  }
  /** 操作者证据验收转发：POST /acceptance/operator——operator 主体走转发头，规格与证据随请求体上行，
   *  sha256 由服务端按规范化 JSON 计算；套件随请求临时注册、验收后注销，非 2xx 错误码原样带出。 */
  operatorAcceptance(principal: KnowledgePrincipal, input: OperatorAcceptanceInput): Promise<OperatorAcceptanceResult> {
    return this.call<OperatorAcceptanceResult>('/acceptance/operator', { principal, body: input });
  }
  private readonly baseUrl: string;
  private readonly credentials: HttpKnowledgeAccessOptions;
  constructor(baseUrl: string, credentials: HttpKnowledgeAccessOptions | string = {}) {
    this.baseUrl = baseUrl;
    this.credentials = typeof credentials === 'string' ? { token: credentials } : credentials;
  }
  private async call<T>(path: string, init: KnowledgeCallInit = {}): Promise<T> {
    let principal = init.principal;
    let authorization: string | undefined;
    const url = new URL(path, this.baseUrl);
    const body = JSON.stringify(init.body ?? {});
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const review = isReviewPath(path);
    if (review) {
      Object.assign(headers, await reviewHeaders(url, path, principal, body, this.credentials));
      principal = undefined;
    } else if (SERVICE_ROUTES.has(path) || CONTROL_READ_ROUTES.has(path)) {
      const credential =
        path === '/receipt/apply'
          ? this.credentials.validatorToken ?? this.credentials.serviceToken
          : this.credentials.serviceToken ?? this.credentials.validatorToken;
      if (credential !== undefined) {
        // 专用服务凭据：不携带主体转发头（主体来自服务器端凭据映射，不是客户端自报）。
        authorization = `Bearer ${credential}`;
        principal = undefined;
      } else if (this.credentials.token !== undefined) {
        // 开发态回落：服务端未配置 serviceAuthenticator 时同一 authenticator 兼容既有部署。
        authorization = `Bearer ${this.credentials.token}`;
      }
    } else if (this.credentials.token !== undefined) {
      authorization = `Bearer ${this.credentials.token}`;
    }
    // SM-05 / OPS-01：把当前请求的追踪 ID 带给知识服务，服务端按同一 ID 记账/记日志。
    const correlationId = this.credentials.correlationId?.();
    if (correlationId !== undefined) headers['x-correlation-id'] = correlationId;
    if (authorization !== undefined) headers.authorization = authorization;
    if (principal) {
      headers['x-dsh-subject'] = principal.actorId;
      // 主体种类随同一转发头通道声明（服务端 headerIdentityAuthenticator 封闭词汇表校验）；
      // 服务凭据通道不携带主体转发头，种类仍由服务端凭据映射裁决（DSH-006）。
      if (principal.kind !== undefined) headers['x-dsh-kind'] = principal.kind;
      if (principal.orgId !== undefined) headers['x-dsh-org'] = principal.orgId;
      if (principal.region !== undefined) headers['x-dsh-region'] = principal.region;
    }
    const response = await fetch(url, {
      method: 'POST', headers, body,
      ...(review ? { redirect: 'error' } : {}),
    });
    const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; result?: T; error?: string };
    if (!response.ok || !payload.ok) {
      // 真实错误码随错误对象透出（message 保持不变，既有按 message 匹配的调用方不受影响）；
      // HTTP 层无错误码（如 5xx/网关错）时回落 KNOWLEDGE_HTTP_STATUS_<status>，不静默吞码。
      const code = payload.error ?? `KNOWLEDGE_HTTP_STATUS_${response.status}`;
      throw Object.assign(new Error(code), { code });
    }
    return payload.result as T;
  }
  preferencesGetMine(principal: KnowledgePrincipal, options?: { pluginId?: string }) {
    return this.call<PersonalSettingRecord[]>('/preferences/get', { principal, body: options ?? {} });
  }
  preferencesSetMine(
    principal: KnowledgePrincipal,
    input: { key: string; value: unknown; pluginId?: string; expectedRevision: number },
  ) {
    return this.call<PersonalSettingRecord>('/preferences/set', { principal, body: input });
  }
  preferencesPauseMine(principal: KnowledgePrincipal, key: string, pluginId?: string) {
    return this.call<PersonalSettingRecord>('/preferences/pause', {
      principal,
      body: { key, ...(pluginId !== undefined ? { pluginId } : {}) },
    });
  }
  preferencesDeleteMine(principal: KnowledgePrincipal, key: string, pluginId?: string) {
    return this.call<PersonalSettingRecord>('/preferences/delete', {
      principal,
      body: { key, ...(pluginId !== undefined ? { pluginId } : {}) },
    });
  }
  personalDraftCreate(principal: KnowledgePrincipal, input: { pluginId?: string; title: string; body: string }) {
    return this.call<PersonalDraftRecord>('/drafts/create', { principal, body: input });
  }
  personalDraftListMine(principal: KnowledgePrincipal) {
    return this.call<PersonalDraftRecord[]>('/drafts/list', { principal });
  }
  personalDraftUpdateMine(
    principal: KnowledgePrincipal,
    draftId: string,
    expectedRevision: number,
    patch: { title?: string; body?: string },
  ) {
    return this.call<PersonalDraftRecord>('/drafts/update', { principal, body: { draftId, expectedRevision, ...patch } });
  }
  personalDraftDeleteMine(principal: KnowledgePrincipal, draftId: string) {
    return this.call<PersonalDraftRecord>('/drafts/delete', { principal, body: { draftId } });
  }
  learningCaseOpen(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    input: { sourceEvent: LearningCaseSourceEvent; hypothesisKey: string; category?: string },
  ) {
    const clinical = input.sourceEvent?.semantics?.clinical !== undefined;
    if (clinical) {
      requireClinicalDelivery(principal, context, input);
      // 普通通道令牌与 validator 凭据都不能代替控制面的专用服务凭据。
      if (!this.credentials.serviceToken?.trim()) throw new Error('CLINICAL_DELIVERY_FORBIDDEN');
    }
    return this.call<{ case: LearningCaseRecord; duplicate: boolean }>(clinical ? CLINICAL_OPEN_ROUTE : '/learning/cases/open', {
      principal,
      body: { context, ...input },
    });
  }
  learningCases(principal: KnowledgePrincipal, context: KnowledgeContext, options?: { status?: LearningCaseStatus; limit?: number; caseId?: string }) {
    return this.call<LearningCaseRecord[]>('/learning/cases/list', { principal, body: { context, ...options } });
  }
  learningCaseDispose(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    caseId: string,
    disposition: 'NO_REUSABLE' | 'PENDING' | 'CONFLICT',
    reason?: string,
    expectedUpdatedAt?: string,
  ) {
    return this.call<LearningCaseRecord>('/learning/cases/dispose', {
      principal,
      body: { context, caseId, disposition, expectedUpdatedAt, ...(reason !== undefined ? { reason } : {}) },
    });
  }
  proposeFromCase(
    context: KnowledgeContext,
    principal: KnowledgePrincipal,
    input: { caseId: string; contributionConfirmed: boolean; idempotencyKey: string; draft: Record<string, unknown> },
  ) {
    return this.call<{ knowledgeId: string; revision: number; contentDigest: string; duplicate: boolean; caseId: string }>(
      '/learning/cases/propose',
      { principal, body: { context, ...input } },
    );
  }
  releasesList(
    principal: KnowledgePrincipal,
    input: { pluginId: string; state?: KnowledgeReleaseRecord['state']; limit?: number; after?: { createdAt: string; releaseId: string } },
  ) {
    return this.call<KnowledgeReleaseRecord[]>('/releases/list', { principal, body: input });
  }
  /** 单读发布复用 /releases/list 内部 RPC（releaseId 互斥分流）；空结果按 null 传输、归还为
   *  undefined；旧服务若按列表形状应答，拒按单条采信。 */
  getRelease(principal: KnowledgePrincipal, releaseId: string): Promise<KnowledgeReleaseRecord | undefined> {
    return this.call<KnowledgeReleaseRecord | null>('/releases/list', { principal, body: { releaseId } }).then((result) => {
      if (Array.isArray(result)) throw new Error('RELEASE_LOOKUP_LIST_UNEXPECTED');
      return result ?? undefined;
    });
  }
  publishRelease(
    principal: KnowledgePrincipal,
    input: {
      pluginId: string;
      audience: string;
      entries: Array<{ knowledgeId: string; revision: number }>;
      evalReportRef?: string;
      expectedVersion: number;
    },
  ) {
    return this.call<{ release: KnowledgeReleaseRecord; pointer: KnowledgeReleasePointer }>('/releases/publish', {
      principal,
      body: input,
    });
  }
  withdrawRelease(principal: KnowledgePrincipal, releaseId: string, reason: string) {
    return this.call<{
      releaseId: string;
      entries: KnowledgeReleaseRecord['entries'];
      affectedReleases: string[];
    }>('/releases/withdraw', { principal, body: { releaseId, reason } });
  }
  rollbackRelease(
    principal: KnowledgePrincipal,
    input: { pluginId: string; expectedVersion: number; toReleaseId?: string; reason: string },
  ) {
    return this.call<{ pointer: KnowledgeReleasePointer; release: KnowledgeReleaseRecord }>('/releases/rollback', {
      principal,
      body: input,
    });
  }
  releasePointerInfo(principal: KnowledgePrincipal, pluginId: string) {
    return this.call<KnowledgeReleasePointer | undefined>('/releases/pointer', { principal, body: { pluginId } });
  }
  reviewCandidates(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    options: ReviewCandidateOptions = {},
  ) {
    const { pluginId, projectId, orgId, region } = context;
    return this.call<ReviewCandidateView[]>('/review/candidates', {
      principal,
      body: {
        context: { pluginId, projectId, orgId, region },
        pluginId: options.pluginId, projectId: options.projectId ?? projectId,
        candidateId: options.candidateId, limit: options.limit,
      },
    });
  }
  acceptReviewCandidate(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    input: { candidateId: string; expectedRevision: number },
  ) {
    const { pluginId, projectId, orgId, region } = context;
    return this.call<ReviewCandidateView>('/review/candidates/accept', {
      principal,
      body: { context: { pluginId, projectId, orgId, region }, candidateId: input.candidateId, expectedRevision: input.expectedRevision },
    });
  }
  /** 审核面状态处置：转发权威服务 /review/candidates/state（body 形状经服务端 requestReviewScope
   *  白名单核对：context/candidateId/expectedRevision/state/reason/code；purpose=knowledge.review.state）。 */
  setReviewCandidateState(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    input: { candidateId: string; expectedRevision: number; state: string; reason: string; code?: string },
  ): Promise<unknown> {
    const { pluginId, projectId, orgId, region } = context;
    return this.call<unknown>('/review/candidates/state', {
      principal,
      body: {
        context: { pluginId, projectId, orgId, region },
        candidateId: input.candidateId,
        expectedRevision: input.expectedRevision,
        state: input.state,
        reason: input.reason,
        ...(input.code !== undefined ? { code: input.code } : {}),
      },
    });
  }
  /** KG5 r1 AC1：审核面只读清点——与 /knowledge/read 同 CONTROL_READ_ROUTES 可信服务读通道：
   *  计数租户由服务端按连接凭据盖章（body 一律为空，禁止主体/租户/context 字段，路由闸拒绝），
   *  不走审核写委托。 */
  inventoryFacts(principal: KnowledgePrincipal): Promise<InventoryFacts> {
    return this.call<InventoryFacts>('/inventory-facts', { principal, body: {} });
  }
  /** KG5 r1 AC3：候选隔离/恢复——转发权威服务 /review/candidates/hold（REVIEW_PURPOSES 显式登记
   *  purpose=knowledge.review.state；body 白名单 context/knowledgeId/revision/expectedVersion/held/
   *  reasonCode/evidenceRef，held 必须布尔；服务凭据委托通道，普通 token 不可达）。
   *  KG5-SVC r3：evidenceRef 写命令必填，无条件携带（缺失由权威服务按封闭格式失败关闭）。 */
  setReviewCandidateHold(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    input: { knowledgeId: string; revision: number; expectedVersion: number; held: boolean; reasonCode: string; evidenceRef: string },
  ): Promise<{ held: boolean; version: number; changed: boolean }> {
    const { pluginId, projectId, orgId, region } = context;
    return this.call<{ held: boolean; version: number; changed: boolean }>('/review/candidates/hold', {
      principal,
      body: {
        context: { pluginId, projectId, orgId, region },
        knowledgeId: input.knowledgeId,
        revision: input.revision,
        expectedVersion: input.expectedVersion,
        held: input.held,
        reasonCode: input.reasonCode,
        evidenceRef: input.evidenceRef,
      },
    });
  }
  templateRegister(
    principal: KnowledgePrincipal,
    input: { pluginId: string; assetBase64: string; sha256?: string; sourceProject?: string; note?: string },
  ) {
    return this.call<{ version: number; sha256: string; duplicate: boolean; pinnedVersion: number | null }>(
      '/templates/register',
      { principal, body: input },
    );
  }
  templateLatest(principal: KnowledgePrincipal, input: { pluginId: string; orgId?: string; region?: string }) {
    return this.call<Awaited<ReturnType<KnowledgeAccess['templateLatest']>>>('/templates/latest', {
      principal,
      body: input,
    });
  }
  templateList(principal: KnowledgePrincipal, input: { pluginId: string; orgId?: string; region?: string }) {
    return this.call<import('./store.js').TemplateRegistrySummary[]>('/templates/list', { principal, body: input });
  }
  templatePin(principal: KnowledgePrincipal, input: { pluginId: string; version: number | null }) {
    return this.call<{ pinnedVersion: number | null }>('/templates/pin', { principal, body: input });
  }
  /** 控制面只读回查：模板按摘要/检索调用账/规则采用账走凭据通道（serviceToken 优先，或回落通道 token），
   *  不携带客户端自报主体；主体由服务端凭据映射裁决，租户由服务端凭据或部署模板租户确定。 */
  templateBySha(input: { pluginId: string; sha256: string; includeAsset?: boolean }) {
    return this.call<{ template: KnowledgeTemplateByShaView | null }>('/templates/by-sha', { body: input });
  }
  retrievalCalls(runId: string) {
    return this
      .call<{ items: KnowledgeRetrievalCallView[] }>('/retrieval/calls', { body: { runId } })
      .then((page) => page.items);
  }
  runRuleUsageReport(runId: string) {
    return this.call<KnowledgeRunRuleUsageReport>('/usage/rules/report', { body: { runId } });
  }
  learningCasesByRun(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    runId: string,
    _options?: { status?: LearningCaseStatus },
  ) {
    const { pluginId, projectId, orgId, region } = context;
    return this.call<LearningCaseRecord[]>('/learning/captures/by-run', {
      principal,
      body: {
        context: {
          pluginId,
          ...(projectId !== undefined ? { projectId } : {}),
          ...(orgId !== undefined ? { orgId } : {}),
          ...(region !== undefined ? { region } : {}),
        },
        runId,
      },
    });
  }
  bindKnowledge(principal: KnowledgePrincipal, input: BindInput) {
    return this.call<KnowledgeBind & { duplicate: boolean }>('/binding/bind', { principal, body: input });
  }
  getBinding(principal: KnowledgePrincipal, input: { bindId: string; bindDigest?: string }) {
    return this.call<KnowledgeBind>('/binding/get', { principal, body: input });
  }
  revalidateBinding(
    principal: KnowledgePrincipal,
    input: { bindId: string; bindDigest: string; need?: 'records' | 'digest-only' },
  ) {
    return this.call<RevalidateResult>('/binding/revalidate', { principal, body: input });
  }
  readPinned(principal: KnowledgePrincipal, input: ReadPinnedInput) {
    return this.call<unknown>('/binding/read', { principal, body: input });
  }
  readPinnedByBind(principal: KnowledgePrincipal, input: ReadPinnedByBindInput) {
    // 服务间专用路由（SERVICE_ROUTES）：只能走服务凭据通道，不落员工/控制面可读路由。
    return this.call<unknown>('/binding/read-by-bind', { principal, body: input });
  }
  issueValidationRequest(
    principal: KnowledgePrincipal,
    input: {
      pluginId: string;
      projectId?: string;
      knowledgeId: string;
      revision: number;
      validatorId: string;
      executionEpoch: number;
      executorId: string;
    },
  ) {
    return this.call<ValidationRequestV2 & { duplicate: boolean }>('/receipt/issue', { principal, body: input });
  }
  applyValidationReceipt(
    principal: KnowledgePrincipal,
    input: { requestId: string; executionEpoch: number; permissionId: string; receipt: ValidationReceiptV2 },
  ) {
    return this.call<ReceiptOutcome>('/receipt/apply', { principal, body: input });
  }
  queryValidationOutcome(
    principal: KnowledgePrincipal,
    input: { pluginId: string; knowledgeId: string; revision?: number },
  ) {
    return this.call<ValidationOutcomeReport>('/receipt/outcome', { principal, body: input });
  }
  drainValidationTasks(
    principal: KnowledgePrincipal,
    options?: { limit?: number; executorId?: string; leaseTtlMs?: number; maxAttempts?: number },
  ) {
    return this.call<{ claimed: number; activated: number; notActivated: number; retried: number; dead: number }>(
      '/validation/tasks/drain',
      { principal, body: options ?? {} },
    );
  }
}
