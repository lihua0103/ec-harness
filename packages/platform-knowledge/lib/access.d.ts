/** L1 权威服务访问面：进程内与 HTTP 两种实现共享同一合同。
 *  控制面用它代理工作台的交互操作（偏好/草稿/学习个案/发布清单）；
 *  Run 创建时的绑定（快照/发布指针/偏好引用）走 snapshot-readonly 只读文件口，保持同步事务语义。
 *  身份合同（§5）：主体、租户和区域来自已验证的身份连接。普通通道支持转发头，
 *  审核通道使用操作者专属凭据和签名委托；服务端从认证器派生主体。 */
import type { KnowledgeService } from './service.js';
import type { ReviewCandidateOptions, ReviewCandidateView } from './review.js';
import type { ClinicalReviewAuthority } from './learning/clinical-review.js';
export type { ClinicalReviewAuthority } from './learning/clinical-review.js';
import { type KnowledgeReviewDelegation } from './review-delegation.js';
export { installKnowledgeReviewDelegation, takeKnowledgeReviewDelegation, type KnowledgeReviewDelegation } from './review-delegation.js';
import type { SafeCaptureInput, SafeCaptureResult } from './safety.js';
type SafeContext = Pick<KnowledgeContext, 'pluginId' | 'orgId' | 'region' | 'projectId'>;
import type { PersonalDraftRecord, PersonalSettingRecord } from './preferences.js';
import type { KnowledgeReleasePointer, KnowledgeReleaseRecord, LearningCaseRecord, LearningCaseSourceEvent, LearningCaseStatus } from './learning.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import type { KnowledgeContext } from './schema.js';
import type { BindInput, KnowledgeBind, ReadPinnedInput, RevalidateResult } from './binding.js';
import type { ValidationReceiptV2, ValidationRequestV2 } from './validation-protocol.js';
import type { RunCitationFact } from './read-facts/citation-facts.js';
import type { CoverageFact } from './read-facts/coverage-facts.js';
import type { RetrievalProfile } from './profile/confirm.js';
import type { ReviewLensResult } from './lens/review-detail.js';
import type { OperatorAcceptanceInput, OperatorAcceptanceResult } from './operator-acceptance.js';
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
    outcomes: Array<{
        kind: 'ANALYSED' | 'NO_OUTPUT' | 'CANDIDATE' | 'RETRY';
        revision: number;
        at: string;
        reason?: string;
        receiptDigest?: string;
    }>;
    lastActivation?: {
        receiptDigest: string;
        at: string;
        executionEpoch?: number;
    };
}
/** L01-C：控制面在 Run 终态推送的聚合使用账（可选能力；文件口部署可缺省）。 */
export interface KnowledgeRunUsageInput {
    runId: string;
    usages: Array<{
        knowledgeId: string;
        revision: number;
        outcome: 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';
    }>;
    /** KNW-13：运行范围维度（场景/EDC 族/用途）；缺省即缺观测，不由服务补默认值。 */
    scope?: {
        scenarioId?: string;
        edcFamily?: string;
        purpose?: string;
    };
}
/** KT-3：规则级采用账入参——规则 → 知识目标（含内容摘要）+ 产物 locator + 矩阵摘要。
 *  只有标识与摘要；不含规则正文或产物内容（数据边界：正文不进知识库）。 */
export interface KnowledgeRunRuleUsageInput {
    runId: string;
    matrixDigest: string;
    rules: Array<{
        ruleId: string;
        artifactRef?: {
            sha256: string;
            page: string;
            rowKey: string;
        } | null;
        knowledgeRefs: Array<{
            knowledgeId: string;
            revision: number;
            contentDigest: string;
        }>;
    }>;
}
export interface KnowledgeAccess {
    /** 仅供同进程受信宿主安装；远端权威服务独立安装自己的复核授权器。 */
    setClinicalReviewAuthority?(authority: ClinicalReviewAuthority): void;
    captureSafeAbstract(principal: KnowledgePrincipal, context: SafeContext, input: SafeCaptureInput): Promise<SafeCaptureResult>;
    preferencesGetMine(principal: KnowledgePrincipal, options?: {
        pluginId?: string;
    }): Promise<PersonalSettingRecord[]>;
    preferencesSetMine(principal: KnowledgePrincipal, input: {
        key: string;
        value: unknown;
        pluginId?: string;
        expectedRevision: number;
    }): Promise<PersonalSettingRecord>;
    preferencesPauseMine(principal: KnowledgePrincipal, key: string, pluginId?: string): Promise<PersonalSettingRecord>;
    preferencesDeleteMine(principal: KnowledgePrincipal, key: string, pluginId?: string): Promise<PersonalSettingRecord>;
    personalDraftCreate(principal: KnowledgePrincipal, input: {
        pluginId?: string;
        title: string;
        body: string;
    }): Promise<PersonalDraftRecord>;
    personalDraftListMine(principal: KnowledgePrincipal): Promise<PersonalDraftRecord[]>;
    personalDraftUpdateMine(principal: KnowledgePrincipal, draftId: string, expectedRevision: number, patch: {
        title?: string;
        body?: string;
    }): Promise<PersonalDraftRecord>;
    personalDraftDeleteMine(principal: KnowledgePrincipal, draftId: string): Promise<PersonalDraftRecord>;
    learningCaseOpen(principal: KnowledgePrincipal, context: KnowledgeContext, input: {
        sourceEvent: LearningCaseSourceEvent;
        hypothesisKey: string;
        category?: string;
    }): Promise<{
        case: LearningCaseRecord;
        duplicate: boolean;
    }>;
    learningCases(principal: KnowledgePrincipal, context: KnowledgeContext, options?: {
        status?: LearningCaseStatus;
        limit?: number;
        caseId?: string;
    }): Promise<LearningCaseRecord[]>;
    learningCaseDispose(principal: KnowledgePrincipal, context: KnowledgeContext, caseId: string, disposition: 'NO_REUSABLE' | 'PENDING' | 'CONFLICT', reason?: string, expectedUpdatedAt?: string): Promise<LearningCaseRecord>;
    proposeFromCase(context: KnowledgeContext, principal: KnowledgePrincipal, input: {
        caseId: string;
        contributionConfirmed: boolean;
        idempotencyKey: string;
        draft: Record<string, unknown>;
    }): Promise<{
        knowledgeId: string;
        revision: number;
        contentDigest: string;
        duplicate: boolean;
        caseId: string;
    }>;
    releasesList(principal: KnowledgePrincipal, input: {
        pluginId: string;
        state?: KnowledgeReleaseRecord['state'];
        limit?: number;
        after?: {
            createdAt: string;
            releaseId: string;
        };
    }): Promise<KnowledgeReleaseRecord[]>;
    /** 单读发布（§5 release.get，租户掩蔽：跨租户与不存在均按不存在返回 undefined）。
     *  与 releasesList 复用同一内部 RPC，releaseId 互斥分流。 */
    getRelease(principal: KnowledgePrincipal, releaseId: string): Promise<KnowledgeReleaseRecord | undefined>;
    /** 仅供进程内同步交付调用。远程装配必须使用异步复核出口。 */
    getReleaseSync?(principal: KnowledgePrincipal, releaseId: string): KnowledgeReleaseRecord | undefined;
    publishRelease(principal: KnowledgePrincipal, input: {
        pluginId: string;
        audience: string;
        entries: Array<{
            knowledgeId: string;
            revision: number;
        }>;
        evalReportRef?: string;
        expectedVersion: number;
    }): Promise<{
        release: KnowledgeReleaseRecord;
        pointer: KnowledgeReleasePointer;
    }>;
    withdrawRelease(principal: KnowledgePrincipal, releaseId: string, reason: string): Promise<{
        releaseId: string;
        entries: KnowledgeReleaseRecord['entries'];
        affectedReleases: string[];
    }>;
    rollbackRelease(principal: KnowledgePrincipal, input: {
        pluginId: string;
        expectedVersion: number;
        toReleaseId?: string;
        reason: string;
    }): Promise<{
        pointer: KnowledgeReleasePointer;
        release: KnowledgeReleaseRecord;
    }>;
    releasePointerInfo(principal: KnowledgePrincipal, pluginId: string): Promise<KnowledgeReleasePointer | undefined>;
    /** H03-04 审核面：候选只读清单（控制面审核路由专用；业务 Run 视图不可达）。 */
    reviewCandidates(principal: KnowledgePrincipal, context: KnowledgeContext, options?: ReviewCandidateOptions): Promise<ReviewCandidateView[]>;
    /** H03-04 审核面：操作者验收命令（证据闸 + 单事务激活）。 */
    acceptReviewCandidate(principal: KnowledgePrincipal, context: KnowledgeContext, input: {
        candidateId: string;
        expectedRevision: number;
    }): Promise<ReviewCandidateView>;
    /** H01-02/REG-03①：DVP 母本模板注册表（控制面代理；租户来自可信主体，请求体不参与）。 */
    templateRegister(principal: KnowledgePrincipal, input: {
        pluginId: string;
        assetBase64: string;
        sha256?: string;
        sourceProject?: string;
        note?: string;
    }): Promise<{
        version: number;
        sha256: string;
        duplicate: boolean;
        pinnedVersion: number | null;
    }>;
    templateLatest(principal: KnowledgePrincipal, input: {
        pluginId: string;
        orgId?: string;
        region?: string;
    }): Promise<{
        version: number;
        sha256: string;
        assetBase64: string;
        sourceProject?: string;
        registeredAt: string;
        pinnedVersion: number | null;
    } | undefined>;
    templateList(principal: KnowledgePrincipal, input: {
        pluginId: string;
        orgId?: string;
        region?: string;
    }): Promise<import('./store.js').TemplateRegistrySummary[]>;
    templatePin(principal: KnowledgePrincipal, input: {
        pluginId: string;
        version: number | null;
    }): Promise<{
        pinnedVersion: number | null;
    }>;
    bindKnowledge(principal: KnowledgePrincipal, input: BindInput): Promise<KnowledgeBind & {
        duplicate: boolean;
    }>;
    getBinding(principal: KnowledgePrincipal, input: {
        bindId: string;
        bindDigest?: string;
    }): Promise<KnowledgeBind>;
    recordRunUsage?(input: KnowledgeRunUsageInput): Promise<{
        recorded: number;
    }>;
    /** KT-3：规则级采用账（对账四元组）的受控写入面——只收标识与摘要。 */
    recordRunRuleUsage?(input: KnowledgeRunRuleUsageInput): Promise<{
        recorded: number;
        rules: number;
    }>;
    /** 控制面只读供数（运行知识引用/覆盖矩阵/项目档案）；可选能力——文件口部署与既有部分实现可缺省。 */
    runCitationFacts?(runId: string, principal?: KnowledgePrincipal): Promise<RunCitationFact[]>;
    coverageFacts?(principal: KnowledgePrincipal, filter?: {
        pluginIds?: readonly string[];
    }): Promise<{
        facts: CoverageFact[];
        skipped: number;
    }>;
    projectProfile?(projectId: string): Promise<RetrievalProfile | undefined>;
    /** 验证镜头读取转发：控制面代理工作台的具名证据验收入口（KNW-10，operator 专用路由）。 */
    readCandidate?(principal: KnowledgePrincipal, input: {
        knowledgeId: string;
        revision?: number;
        projectId?: string;
    }): Promise<ReviewLensResult>;
    revalidateBinding(principal: KnowledgePrincipal, input: {
        bindId: string;
        bindDigest: string;
        need?: 'records' | 'digest-only';
    }): Promise<RevalidateResult>;
    readPinned(principal: KnowledgePrincipal, input: ReadPinnedInput): Promise<unknown>;
    issueValidationRequest(principal: KnowledgePrincipal, input: {
        pluginId: string;
        projectId?: string;
        knowledgeId: string;
        revision: number;
        validatorId: string;
        executionEpoch: number;
        executorId: string;
    }): Promise<ValidationRequestV2 & {
        duplicate: boolean;
    }>;
    applyValidationReceipt(principal: KnowledgePrincipal, input: {
        requestId: string;
        executionEpoch: number;
        permissionId: string;
        receipt: ValidationReceiptV2;
    }): Promise<ReceiptOutcome>;
    queryValidationOutcome(principal: KnowledgePrincipal, input: {
        pluginId: string;
        knowledgeId: string;
        revision?: number;
    }): Promise<ValidationOutcomeReport>;
    /** 候选自动验证泵（operator/service）：签发 → 独立套件 → 回执 → 激活条件写。 */
    drainValidationTasks(principal: KnowledgePrincipal, options?: {
        limit?: number;
        executorId?: string;
        leaseTtlMs?: number;
        maxAttempts?: number;
    }): Promise<{
        claimed: number;
        activated: number;
        notActivated: number;
        retried: number;
        dead: number;
    }>;
    close?(): void | Promise<void>;
}
/** 进程内适配：DSH bundle 与知识服务同进程时使用（单一写者即本进程）。 */
export declare class InProcessKnowledgeAccess implements KnowledgeAccess {
    private readonly service;
    constructor(service: KnowledgeService);
    setClinicalReviewAuthority(authority: ClinicalReviewAuthority): void;
    captureSafeAbstract(principal: KnowledgePrincipal, context: SafeContext, input: SafeCaptureInput): Promise<SafeCaptureResult>;
    preferencesGetMine(principal: KnowledgePrincipal, options?: {
        pluginId?: string;
    }): Promise<PersonalSettingRecord[]>;
    preferencesSetMine(principal: KnowledgePrincipal, input: {
        key: string;
        value: unknown;
        pluginId?: string;
        expectedRevision: number;
    }): Promise<PersonalSettingRecord>;
    preferencesPauseMine(principal: KnowledgePrincipal, key: string, pluginId?: string): Promise<PersonalSettingRecord>;
    preferencesDeleteMine(principal: KnowledgePrincipal, key: string, pluginId?: string): Promise<PersonalSettingRecord>;
    personalDraftCreate(principal: KnowledgePrincipal, input: {
        pluginId?: string;
        title: string;
        body: string;
    }): Promise<PersonalDraftRecord>;
    personalDraftListMine(principal: KnowledgePrincipal): Promise<PersonalDraftRecord[]>;
    personalDraftUpdateMine(principal: KnowledgePrincipal, draftId: string, expectedRevision: number, patch: {
        title?: string;
        body?: string;
    }): Promise<PersonalDraftRecord>;
    personalDraftDeleteMine(principal: KnowledgePrincipal, draftId: string): Promise<PersonalDraftRecord>;
    learningCaseOpen(principal: KnowledgePrincipal, context: KnowledgeContext, input: {
        sourceEvent: LearningCaseSourceEvent;
        hypothesisKey: string;
        category?: string;
    }): Promise<{
        case: LearningCaseRecord;
        duplicate: boolean;
    }>;
    learningCases(principal: KnowledgePrincipal, context: KnowledgeContext, options?: {
        status?: LearningCaseStatus;
        limit?: number;
        caseId?: string;
    }): Promise<LearningCaseRecord[]>;
    learningCaseDispose(principal: KnowledgePrincipal, context: KnowledgeContext, caseId: string, disposition: 'NO_REUSABLE' | 'PENDING' | 'CONFLICT', reason?: string, expectedUpdatedAt?: string): Promise<LearningCaseRecord>;
    proposeFromCase(context: KnowledgeContext, principal: KnowledgePrincipal, input: {
        caseId: string;
        contributionConfirmed: boolean;
        idempotencyKey: string;
        draft: Record<string, unknown>;
    }): Promise<{
        knowledgeId: string;
        revision: number;
        contentDigest: string;
        duplicate: boolean;
        caseId: string;
    }>;
    releasesList(principal: KnowledgePrincipal, input: {
        pluginId: string;
        state?: KnowledgeReleaseRecord['state'];
        limit?: number;
        after?: {
            createdAt: string;
            releaseId: string;
        };
    }): Promise<KnowledgeReleaseRecord[]>;
    getReleaseSync(principal: KnowledgePrincipal, releaseId: string): KnowledgeReleaseRecord | undefined;
    getRelease(principal: KnowledgePrincipal, releaseId: string): Promise<KnowledgeReleaseRecord | undefined>;
    publishRelease(principal: KnowledgePrincipal, input: {
        pluginId: string;
        audience: string;
        entries: Array<{
            knowledgeId: string;
            revision: number;
        }>;
        evalReportRef?: string;
        expectedVersion: number;
    }): Promise<{
        release: KnowledgeReleaseRecord;
        pointer: KnowledgeReleasePointer;
    }>;
    withdrawRelease(principal: KnowledgePrincipal, releaseId: string, reason: string): Promise<{
        releaseId: string;
        entries: import("./learning.js").KnowledgeReleaseEntry[];
        affectedReleases: string[];
        code: import("./feedback.ts").RevocationCode;
    }>;
    rollbackRelease(principal: KnowledgePrincipal, input: {
        pluginId: string;
        expectedVersion: number;
        toReleaseId?: string;
        reason: string;
    }): Promise<{
        pointer: KnowledgeReleasePointer;
        release: KnowledgeReleaseRecord;
    }>;
    releasePointerInfo(principal: KnowledgePrincipal, pluginId: string): Promise<KnowledgeReleasePointer | undefined>;
    /** 与生产 HTTP 入口同样在同步租户事务内完成查询和验收，机构只取认证主体。 */
    private reviewInTenant;
    reviewCandidates(principal: KnowledgePrincipal, context: KnowledgeContext, options?: ReviewCandidateOptions): Promise<ReviewCandidateView[]>;
    acceptReviewCandidate(principal: KnowledgePrincipal, context: KnowledgeContext, input: {
        candidateId: string;
        expectedRevision: number;
    }): Promise<ReviewCandidateView>;
    bindKnowledge(principal: KnowledgePrincipal, input: BindInput): Promise<KnowledgeBind & {
        duplicate: boolean;
    }>;
    getBinding(principal: KnowledgePrincipal, input: {
        bindId: string;
        bindDigest?: string;
    }): Promise<KnowledgeBind>;
    revalidateBinding(principal: KnowledgePrincipal, input: {
        bindId: string;
        bindDigest: string;
        need?: 'records' | 'digest-only';
    }): Promise<RevalidateResult>;
    readPinned(principal: KnowledgePrincipal, input: ReadPinnedInput): Promise<{
        reason?: import("./retrieval.ts").ZeroMatchReason | undefined;
        escalations?: import("./authority/escalation.ts").AuthorityEscalation[] | undefined;
        contextAssembly?: import("./context-assembly.ts").ContextAssembly | undefined;
        evidence: import("./evidence.ts").KnowledgeEvidence;
        matched: number;
        ranking: "slots-scenario-topics" | "scenario-topics" | "topics-only";
        inputManifest: {
            digest: string;
            artifacts: string[];
        } | null;
        missingSlots: import("./retrieval.ts").MissingSlotDisclosure[];
        conflicts: import("./retrieval.ts").ConflictDisclosure[];
        profileBasis?: {
            revision: number;
            status: "draft" | "confirmed";
            pendingRevision?: number;
        } | undefined;
        pendingEvidence?: {
            knowledgeId: string;
            revision: number;
            fields: string[];
        }[] | undefined;
        items: (import("./schema.js").KnowledgeRecord & {
            currencyUnknown?: true;
        } & {
            sourceCount?: 0;
            redacted?: true;
        })[];
        total: number;
        offset: number;
        nextOffset: number | null;
        resultDigest: string;
        searchMode: "PINNED_SNAPSHOT";
        excludedReasons: Pick<import("./applicability/profile-narrowing.ts").ApplicabilityExclusion, "knowledgeId" | "revision" | "reason">[];
        bind: {
            bindId: string | null;
            bindingEpoch: number;
            bindDigest: string | null;
            snapshotDigest: string;
            total: number;
        };
    }>;
    issueValidationRequest(principal: KnowledgePrincipal, input: {
        pluginId: string;
        projectId?: string;
        knowledgeId: string;
        revision: number;
        validatorId: string;
        executionEpoch: number;
        executorId: string;
    }): Promise<ValidationRequestV2 & {
        duplicate: boolean;
    }>;
    applyValidationReceipt(principal: KnowledgePrincipal, input: {
        requestId: string;
        executionEpoch: number;
        permissionId: string;
        receipt: ValidationReceiptV2;
    }): Promise<{
        receiptDigest: string;
        state: import("./schema.js").State;
        reason?: string;
        validationScope: "CONTENT_CLAIMS" | "TOOL_REGRESSION_ONLY";
        duplicate: boolean;
        supersededReceipts: string[];
    }>;
    queryValidationOutcome(principal: KnowledgePrincipal, input: {
        pluginId: string;
        knowledgeId: string;
        revision?: number;
    }): Promise<{
        knowledgeId: string;
        revision: number;
        candidateDigest: string;
        outcomes: Array<{
            kind: "ANALYSED" | "NO_OUTPUT" | "CANDIDATE" | "RETRY";
            revision: number;
            at: string;
            reason?: string;
            receiptDigest?: string;
        }>;
        lastActivation?: {
            receiptDigest: string;
            at: string;
            executionEpoch?: number;
        };
    }>;
    drainValidationTasks(_principal: KnowledgePrincipal, options?: {
        limit?: number;
        executorId?: string;
        leaseTtlMs?: number;
        maxAttempts?: number;
    }): Promise<import("./validation-task.ts").DrainValidationTasksResult>;
    /** L01-C：同进程部署同样要落运行使用账——此前本实现缺该方法，控制面 `pushKnowledgeUsage`
     *  直接跳过，等于同进程部署永不记账（评估报告恒为 0）。服务身份由本适配器固定，
     *  不接受调用方自报 principal。 */
    recordRunUsage(input: KnowledgeRunUsageInput): Promise<{
        recorded: number;
    }>;
    /** KT-3：同进程部署的规则级采用账（对账四元组），同样只落标识与摘要。 */
    recordRunRuleUsage(input: KnowledgeRunRuleUsageInput): Promise<{
        recorded: number;
        rules: number;
    }>;
    /** 控制面只读供数：同进程直接转发 service 只读方法（租户按调用方主体收窄）。 */
    runCitationFacts(runId: string, principal?: KnowledgePrincipal): Promise<RunCitationFact[]>;
    coverageFacts(principal: KnowledgePrincipal, filter?: {
        pluginIds?: readonly string[];
    }): Promise<{
        facts: CoverageFact[];
        skipped: number;
    }>;
    projectProfile(projectId: string): Promise<RetrievalProfile | undefined>;
    /** 验证镜头读取转发：同进程直接转发 service（KNW-10；查看者名册由服务端装配裁决）。 */
    readCandidate(principal: KnowledgePrincipal, input: {
        knowledgeId: string;
        revision?: number;
        projectId?: string;
    }): Promise<ReviewLensResult>;
    templateRegister(principal: KnowledgePrincipal, input: {
        pluginId: string;
        assetBase64: string;
        sha256?: string;
        sourceProject?: string;
        note?: string;
    }): Promise<{
        version: number;
        sha256: string;
        duplicate: boolean;
        pinnedVersion: number | null;
    }>;
    templateLatest(principal: KnowledgePrincipal, input: {
        pluginId: string;
        orgId?: string;
        region?: string;
    }): Promise<{
        version: number;
        sha256: string;
        assetBase64: string;
        sourceProject?: string;
        registeredAt: string;
        pinnedVersion: number | null;
    } | undefined>;
    templateList(principal: KnowledgePrincipal, input: {
        pluginId: string;
        orgId?: string;
        region?: string;
    }): Promise<import("./store.js").TemplateRegistrySummary[]>;
    templatePin(principal: KnowledgePrincipal, input: {
        pluginId: string;
        version: number | null;
    }): Promise<{
        pinnedVersion: number | null;
    }>;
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
/** HTTP 适配：知识服务与控制面分进程部署时使用（同一区域一个权威服务实例，§3）。
 *  审核路由仅允许操作者专属委托。其余服务间路由按凭据选项路由，serviceToken/validatorToken 优先，
 *  未配置专用凭据时回落通道 token（D05 §4 显式开发态；企业态服务端按凭据映射裁决并拒绝）。 */
export declare class HttpKnowledgeAccess implements KnowledgeAccess {
    captureSafeAbstract(principal: KnowledgePrincipal, context: SafeContext, input: SafeCaptureInput): Promise<SafeCaptureResult>;
    recordRunUsage(input: KnowledgeRunUsageInput): Promise<{
        recorded: number;
    }>;
    recordRunRuleUsage(input: KnowledgeRunRuleUsageInput): Promise<{
        recorded: number;
        rules: number;
    }>;
    /** 控制面只读供数：只读路由，不挂服务间凭据——覆盖矩阵按转发头主体的租户收窄；
     *  引用沿用调用主体，档案方法不携带调用方主体，服务身份由本适配器固定转发（同 recordRunUsage 先例）。 */
    runCitationFacts(runId: string, principal?: KnowledgePrincipal): Promise<RunCitationFact[]>;
    coverageFacts(principal: KnowledgePrincipal, filter?: {
        pluginIds?: readonly string[];
    }): Promise<{
        facts: CoverageFact[];
        skipped: number;
    }>;
    projectProfile(projectId: string): Promise<RetrievalProfile | undefined>;
    /** 具名复核只用绑定项目和修订的签名路由。旧验证镜头仅返回公开投影。 */
    readCandidate(principal: KnowledgePrincipal, input: {
        knowledgeId: string;
        revision?: number;
        projectId?: string;
    }): Promise<ReviewLensResult>;
    /** 操作者证据验收转发：POST /acceptance/operator——operator 主体走转发头，规格与证据随请求体上行，
     *  sha256 由服务端按规范化 JSON 计算；套件随请求临时注册、验收后注销，非 2xx 错误码原样带出。 */
    operatorAcceptance(principal: KnowledgePrincipal, input: OperatorAcceptanceInput): Promise<OperatorAcceptanceResult>;
    private readonly baseUrl;
    private readonly credentials;
    constructor(baseUrl: string, credentials?: HttpKnowledgeAccessOptions | string);
    private call;
    preferencesGetMine(principal: KnowledgePrincipal, options?: {
        pluginId?: string;
    }): Promise<PersonalSettingRecord[]>;
    preferencesSetMine(principal: KnowledgePrincipal, input: {
        key: string;
        value: unknown;
        pluginId?: string;
        expectedRevision: number;
    }): Promise<PersonalSettingRecord>;
    preferencesPauseMine(principal: KnowledgePrincipal, key: string, pluginId?: string): Promise<PersonalSettingRecord>;
    preferencesDeleteMine(principal: KnowledgePrincipal, key: string, pluginId?: string): Promise<PersonalSettingRecord>;
    personalDraftCreate(principal: KnowledgePrincipal, input: {
        pluginId?: string;
        title: string;
        body: string;
    }): Promise<PersonalDraftRecord>;
    personalDraftListMine(principal: KnowledgePrincipal): Promise<PersonalDraftRecord[]>;
    personalDraftUpdateMine(principal: KnowledgePrincipal, draftId: string, expectedRevision: number, patch: {
        title?: string;
        body?: string;
    }): Promise<PersonalDraftRecord>;
    personalDraftDeleteMine(principal: KnowledgePrincipal, draftId: string): Promise<PersonalDraftRecord>;
    learningCaseOpen(principal: KnowledgePrincipal, context: KnowledgeContext, input: {
        sourceEvent: LearningCaseSourceEvent;
        hypothesisKey: string;
        category?: string;
    }): Promise<{
        case: LearningCaseRecord;
        duplicate: boolean;
    }>;
    learningCases(principal: KnowledgePrincipal, context: KnowledgeContext, options?: {
        status?: LearningCaseStatus;
        limit?: number;
        caseId?: string;
    }): Promise<LearningCaseRecord[]>;
    learningCaseDispose(principal: KnowledgePrincipal, context: KnowledgeContext, caseId: string, disposition: 'NO_REUSABLE' | 'PENDING' | 'CONFLICT', reason?: string, expectedUpdatedAt?: string): Promise<LearningCaseRecord>;
    proposeFromCase(context: KnowledgeContext, principal: KnowledgePrincipal, input: {
        caseId: string;
        contributionConfirmed: boolean;
        idempotencyKey: string;
        draft: Record<string, unknown>;
    }): Promise<{
        knowledgeId: string;
        revision: number;
        contentDigest: string;
        duplicate: boolean;
        caseId: string;
    }>;
    releasesList(principal: KnowledgePrincipal, input: {
        pluginId: string;
        state?: KnowledgeReleaseRecord['state'];
        limit?: number;
        after?: {
            createdAt: string;
            releaseId: string;
        };
    }): Promise<KnowledgeReleaseRecord[]>;
    /** 单读发布复用 /releases/list 内部 RPC（releaseId 互斥分流）；空结果按 null 传输、归还为
     *  undefined；旧服务若按列表形状应答，拒按单条采信。 */
    getRelease(principal: KnowledgePrincipal, releaseId: string): Promise<KnowledgeReleaseRecord | undefined>;
    publishRelease(principal: KnowledgePrincipal, input: {
        pluginId: string;
        audience: string;
        entries: Array<{
            knowledgeId: string;
            revision: number;
        }>;
        evalReportRef?: string;
        expectedVersion: number;
    }): Promise<{
        release: KnowledgeReleaseRecord;
        pointer: KnowledgeReleasePointer;
    }>;
    withdrawRelease(principal: KnowledgePrincipal, releaseId: string, reason: string): Promise<{
        releaseId: string;
        entries: KnowledgeReleaseRecord["entries"];
        affectedReleases: string[];
    }>;
    rollbackRelease(principal: KnowledgePrincipal, input: {
        pluginId: string;
        expectedVersion: number;
        toReleaseId?: string;
        reason: string;
    }): Promise<{
        pointer: KnowledgeReleasePointer;
        release: KnowledgeReleaseRecord;
    }>;
    releasePointerInfo(principal: KnowledgePrincipal, pluginId: string): Promise<KnowledgeReleasePointer | undefined>;
    reviewCandidates(principal: KnowledgePrincipal, context: KnowledgeContext, options?: ReviewCandidateOptions): Promise<ReviewCandidateView[]>;
    acceptReviewCandidate(principal: KnowledgePrincipal, context: KnowledgeContext, input: {
        candidateId: string;
        expectedRevision: number;
    }): Promise<ReviewCandidateView>;
    templateRegister(principal: KnowledgePrincipal, input: {
        pluginId: string;
        assetBase64: string;
        sha256?: string;
        sourceProject?: string;
        note?: string;
    }): Promise<{
        version: number;
        sha256: string;
        duplicate: boolean;
        pinnedVersion: number | null;
    }>;
    templateLatest(principal: KnowledgePrincipal, input: {
        pluginId: string;
        orgId?: string;
        region?: string;
    }): Promise<{
        version: number;
        sha256: string;
        assetBase64: string;
        sourceProject?: string;
        registeredAt: string;
        pinnedVersion: number | null;
    } | undefined>;
    templateList(principal: KnowledgePrincipal, input: {
        pluginId: string;
        orgId?: string;
        region?: string;
    }): Promise<import("./store.js").TemplateRegistrySummary[]>;
    templatePin(principal: KnowledgePrincipal, input: {
        pluginId: string;
        version: number | null;
    }): Promise<{
        pinnedVersion: number | null;
    }>;
    bindKnowledge(principal: KnowledgePrincipal, input: BindInput): Promise<KnowledgeBind & {
        duplicate: boolean;
    }>;
    getBinding(principal: KnowledgePrincipal, input: {
        bindId: string;
        bindDigest?: string;
    }): Promise<KnowledgeBind>;
    revalidateBinding(principal: KnowledgePrincipal, input: {
        bindId: string;
        bindDigest: string;
        need?: 'records' | 'digest-only';
    }): Promise<RevalidateResult>;
    readPinned(principal: KnowledgePrincipal, input: ReadPinnedInput): Promise<unknown>;
    issueValidationRequest(principal: KnowledgePrincipal, input: {
        pluginId: string;
        projectId?: string;
        knowledgeId: string;
        revision: number;
        validatorId: string;
        executionEpoch: number;
        executorId: string;
    }): Promise<ValidationRequestV2 & {
        duplicate: boolean;
    }>;
    applyValidationReceipt(principal: KnowledgePrincipal, input: {
        requestId: string;
        executionEpoch: number;
        permissionId: string;
        receipt: ValidationReceiptV2;
    }): Promise<ReceiptOutcome>;
    queryValidationOutcome(principal: KnowledgePrincipal, input: {
        pluginId: string;
        knowledgeId: string;
        revision?: number;
    }): Promise<ValidationOutcomeReport>;
    drainValidationTasks(principal: KnowledgePrincipal, options?: {
        limit?: number;
        executorId?: string;
        leaseTtlMs?: number;
        maxAttempts?: number;
    }): Promise<{
        claimed: number;
        activated: number;
        notActivated: number;
        retried: number;
        dead: number;
    }>;
}
