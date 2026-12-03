import { type SafeSeed, type SafetyChecker, type SafeCaptureInput, type SafeCaptureResult } from './safety.js';
import { type HygieneChecker } from './hygiene.js';
import { KnowledgeStore } from './store.js';
import type { CitationRecord, ProjectionOutcome, ProjectionRecord, RevalidationRequestRow, RunKnowledgeOutcome, RunUsageSummary } from './store.js';
import { type KnowledgeSnapshot } from './snapshot-readonly.js';
import { type RunInputManifest } from './retrieval.js';
import { type BindInput, type KnowledgeBind, type ReadPinnedInput, type RevalidateResult, type RunBindingResolution } from './binding.js';
import { KnowledgeAgentRegistry } from './manifest.js';
import type { KnowledgeEvidence, KnowledgeRef } from './evidence.js';
import { type PersonalDraftRecord, type PersonalSettingRecord, type PreferenceRef } from './preferences.js';
import { type KnowledgeReleaseEntry, type KnowledgeReleasePointer, type KnowledgeReleaseRecord, type LearningCaseRecord, type LearningCaseSourceEvent, type LearningCaseStatus } from './learning.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import { type FeedbackInput, type FeedbackRecord, type LearningFlagCode, type RevocationCode } from './feedback.js';
import { type ValidationReceipt, type ValidationReceiptV2, type ValidationRequest, type ValidationRequestV2 } from './validation-protocol.js';
import { type KnowledgeContext, type KnowledgeDraft, type KnowledgeRecord, type PluginContribution, type State, type ValidationSuite } from './schema.js';
export interface SearchOptions {
    query?: string;
    topics?: string[];
    states?: State[];
    offset?: number;
    limit?: number;
}
/** V-02 结构核验失败 → D05 登记码；未登记的形态错误统一以 KNOWLEDGE_RECEIPT_REJECTED:<reason> 拒绝（400）。 */
export declare class KnowledgeService {
    private readonly store;
    private readonly contributions;
    private readonly suites;
    /** M2-01：已注册的插件知识智能体定义（按插件与版本解析）。 */
    private readonly agentRegistry;
    private readonly safetyChecker?;
    /** ADR-0005 D4：学习候选走独立卫生检查（默认平台实现；显式传 null 表示部署未装配 → 候选写入失败关闭）。
     *  种子导入（importSeeds）与 capture 仍走精确目录 safetyChecker，不受本检查器影响。 */
    private readonly hygieneChecker;
    /** L01-C：纠正阈值自动召回是**显式 opt-in** 的部署策略；未配置时纠正只记账，绝不自动撤回。 */
    private readonly autoRecallThreshold?;
    constructor(path: string, options?: {
        safetyChecker?: SafetyChecker;
        hygieneChecker?: HygieneChecker | null;
        feedbackPolicy?: {
            autoRecall?: {
                correctionsThreshold: number;
            };
        };
    });
    /** Only restricted, independently checked abstractions may enter experience storage.
     * The checker is trusted installed code, never a request/model-supplied approval.
     * ADR-0005 D3/D4：学习候选必须带 PENDING 来源个案（sourceCaseId），经平台卫生检查器放行后
     * 止于 CANDIDATE，并把个案推进到 PROPOSED（回写提案人/修订）；种子导入不受本方法影响。 */
    captureSafeAbstract(context: Pick<KnowledgeContext, 'pluginId' | 'orgId' | 'region' | 'projectId'>, input: SafeCaptureInput, proposedBy?: string): SafeCaptureResult;
    private safeDraft;
    /** KT-1/D-GAP2：卡声明的冲突目标必须真实存在且对卡的 scope 可达，否则拒绝写入。
     *  可达性：shared 只引用 shared；plugin 引用 shared 或同插件 plugin；project 只引用 shared 或同项目记录；
     *  租户/区域必须一致（借道 store 的 latest 修订与既有 visible() 语义，不让卡声明成为越权读取通道）。 */
    private assertCardConflictTargets;
    private cardTargetReachable;
    get agents(): KnowledgeAgentRegistry;
    /** 由插件 bundle 在装配时注册自己的 manifest；卸载时只撤销本次注册的版本。 */
    registerAgentManifest(value: unknown): () => void;
    close(): void;
    /** 库文件路径（快照公式与只读绑定口共用；HTTP /snapshot/resolve 用它读库）。 */
    get storePath(): string;
    registerContribution(value: PluginContribution): () => void;
    /** Only installed plugin code supplies executable validation. Never accept a validator from capture JSON. */
    registerValidator(pluginId: string, suite: ValidationSuite): () => void;
    private visible;
    get(context: KnowledgeContext, id: string, revision?: number): KnowledgeRecord;
    private rejectLegacyExperienceWrite;
    capture(context: KnowledgeContext, value: KnowledgeDraft | SafeSeed, expectedRevision?: number): KnowledgeRecord;
    /** KA12：从可信运行事件自动提炼候选。事件由平台/Worker 提供，模型只可补充方法语义；
     *  runId 与摘要不可由模型自报为“已验证”。候选仍为 CANDIDATE，激活仍走 claims/coverage。 */
    captureFromRunEvent(context: KnowledgeContext, event: {
        kind: NonNullable<KnowledgeDraft['eventRef']>['kind'];
        runId: string;
        inputDigest?: string;
        artifactDigest?: string;
    }, draft: Omit<KnowledgeDraft, 'eventRef'>): KnowledgeRecord;
    /** 运行事件投影（M2-02 / ADR-0005 D2）：同一 (eventId, contributor, projectionVersion) 只产生一个结局。
     *  重复投递返回原结局；无证据时显式记录待处理/无法提炼；失败只记台账，不改写业务 Run 状态。
     *  L-B 收窄：投影只接受无 draft 的个案结局（draft 路径保持关闭）；PENDING_ANALYSIS 同时打开
     *  学习个案（幂等键自带），个案永远不是知识——不进修订表、不进索引、不进快照。 */
    captureFromProjection(context: KnowledgeContext, input: {
        event: {
            eventId: string;
            contributor: string;
            projectionVersion: string;
            kind: NonNullable<KnowledgeDraft['eventRef']>['kind'];
            runId: string;
            inputDigest?: string;
            artifactDigest?: string;
        };
        draft?: Omit<KnowledgeDraft, 'eventRef'>;
        disposition?: 'PENDING_ANALYSIS' | 'NO_REUSABLE_CONCLUSION';
    }): {
        projectionKey: string;
        outcome: ProjectionOutcome;
        duplicate: boolean;
        knowledgeId?: string;
        reason?: string;
    };
    /** M2-02 智能体侧链路：按插件读取最近的投影台账，供智能体把 PENDING_ANALYSIS 事故
     *  提炼为候选（候选仍走 capture/validate，不可由模型自报通过）。只读，按上下文插件过滤。 */
    listProjections(context: KnowledgeContext, options?: {
        outcome?: ProjectionOutcome;
        limit?: number;
    }): ProjectionRecord[];
    /** R5：分析主体认领一条待分析投影（经认证的 principal 派生 claimant，不接受请求体自报）。
     *  认领后仍需产出候选或显式 NO_REUSABLE_CONCLUSION；outbox delivered 不等于学习完成。 */
    claimProjection(context: KnowledgeContext, projectionKey: string, principal: KnowledgePrincipal): ProjectionRecord | undefined;
    /** R5 指标：投递数、待分析（未认领）、已认领、候选产出、明确不产出。不把 delivered 当完成。 */
    projectionMetrics(context: KnowledgeContext): {
        delivered: number;
        pendingAnalysis: number;
        claimed: number;
        candidate: number;
        noReusable: number;
    };
    importSeeds(pluginId: string, packageVersion: string, records: readonly (SafeSeed | KnowledgeDraft)[]): {
        imported: number;
        revised: number;
        conflicts: {
            knowledgeId: string;
            reason: string;
        }[];
        digest: string;
    };
    /** 检索能力标识：FTS5/trigram 可用时为全文召回；否则为作用域子串降级扫描。 */
    get searchMode(): 'FTS5_TRIGRAM' | 'SCOPED_UNICODE_SUBSTRING';
    /** 检索附注：命中修订存在 OPEN 再验证请求时如实标记（调用方可提示“待复核”）。 */
    private withRevalidationFlags;
    search(context: KnowledgeContext, options?: SearchOptions): {
        reason?: "FILTERS_EXCLUDED_ALL" | undefined;
        items: (KnowledgeRecord & {
            revalidationPending?: true;
        })[];
        total: number;
        offset: number;
        nextOffset: number | null;
        resultDigest: string;
        searchMode: "FTS5_TRIGRAM";
        matched: number;
        ranking: "topics-only";
    } | {
        reason?: "FILTERS_EXCLUDED_ALL" | "NO_RECORD_IN_SCOPE" | undefined;
        items: (KnowledgeRecord & {
            revalidationPending?: true;
        })[];
        total: number;
        offset: number;
        nextOffset: number | null;
        resultDigest: string;
        searchMode: "SCOPED_UNICODE_SUBSTRING";
        matched: number;
        ranking: "topics-only";
    };
    /** 绑定快照必须来自同一可信上下文，且摘要可由实际修订集合重新计算。 */
    private boundSnapshot;
    /** M1-02：在 Run 创建时绑定的固定修订集合内检索。
     *  新修订/升级不改变原 Run（原修订照常读取）；撤权（不可见）与撤回（REVOKED/CONFLICT）失败关闭，
     *  逐条进入 evidence.excluded，绝不改读活库或暗换新版。
     *  KT-2：槽位可满足性只按 Run 输入工件清单评估（`retrieval.inputManifest`）；未声明时降级排序并
     *  如实标注 ranking，缺证/冲突只披露、不丢卡、不回落。 */
    searchPinned(context: KnowledgeContext, snapshot: KnowledgeSnapshot, options?: SearchOptions, retrieval?: {
        inputManifest?: RunInputManifest;
    }): {
        reason?: import("./retrieval.js").ZeroMatchReason | undefined;
        items: KnowledgeRecord[];
        total: number;
        offset: number;
        nextOffset: number | null;
        resultDigest: string;
        searchMode: "PINNED_SNAPSHOT";
        evidence: KnowledgeEvidence;
        matched: number;
        ranking: "slots-scenario-topics" | "scenario-topics" | "topics-only";
        inputManifest: {
            digest: string;
            artifacts: string[];
        } | null;
        missingSlots: import("./retrieval.js").MissingSlotDisclosure[];
        conflicts: import("./retrieval.js").ConflictDisclosure[];
    };
    /** 服务端按 runRef 解析关联的接缝（§5：不信任客户端自带快照）。由控制面装配注入。
     *  既支持旧式内嵌快照（{snapshot,context}），也支持引用中心绑定（{bindId,context,...}）。
     *  未注入或 Run 无关联 → 调用失败，绝不回落到客户端快照或本地文件。 */
    private runBindingResolver?;
    setRunSnapshotResolver(resolver: ((runId: string) => RunBindingResolution | undefined) | undefined): void;
    /** D11 更明确的别名：注入的是按 runId 返回 Run→绑定关联的解析器（readPinned 使用）。 */
    setRunBindingResolver(resolver: ((runId: string) => RunBindingResolution | undefined) | undefined): void;
    /** 调用方上下文与绑定上下文必须逐字段一致（只准收窄，不得跨插件/租户/项目）。 */
    private assertContextMatches;
    /** No cache: only committed bindings can be returned; storage failures propagate. */
    private resolveBinding;
    /** 发布感知快照中被剔除的条目（逐条给理由）：与 snapshot-readonly 的过滤规则保持一致。 */
    private computeBindExcluded;
    /** 在服务端还原的 Run 绑定快照内检索（legacy 内嵌快照路径）。调用方上下文只能收窄。 */
    searchPinnedForRun(context: KnowledgeContext, runId: string, options?: SearchOptions & {
        topics?: string[];
    }): {
        reason?: import("./retrieval.js").ZeroMatchReason | undefined;
        items: KnowledgeRecord[];
        total: number;
        offset: number;
        nextOffset: number | null;
        resultDigest: string;
        searchMode: "PINNED_SNAPSHOT";
        evidence: KnowledgeEvidence;
        matched: number;
        ranking: "slots-scenario-topics" | "scenario-topics" | "topics-only";
        inputManifest: {
            digest: string;
            artifacts: string[];
        } | null;
        missingSlots: import("./retrieval.js").MissingSlotDisclosure[];
        conflicts: import("./retrieval.js").ConflictDisclosure[];
    };
    private frameReadPinned;
    /** R-01 readPinned：按 runId 服务端解析绑定，绝不信客户端自带集合；缺失/过期/跨 scope/版本漂移按 D05 拒绝。 */
    readPinned(context: KnowledgeContext, input: ReadPinnedInput, options?: SearchOptions & {
        topics?: string[];
    }): {
        reason?: import("./retrieval.js").ZeroMatchReason | undefined;
        items: KnowledgeRecord[];
        total: number;
        offset: number;
        nextOffset: number | null;
        resultDigest: string;
        searchMode: "PINNED_SNAPSHOT";
        evidence: KnowledgeEvidence;
        matched: number;
        ranking: "slots-scenario-topics" | "scenario-topics" | "topics-only";
        inputManifest: {
            digest: string;
            artifacts: string[];
        } | null;
        missingSlots: import("./retrieval.js").MissingSlotDisclosure[];
        conflicts: import("./retrieval.js").ConflictDisclosure[];
        bind: {
            bindId: string | null;
            bindingEpoch: number;
            bindDigest: string | null;
            snapshotDigest: string;
            total: number;
        };
    };
    /** B-01 bindKnowledge：受信身份+项目+场景+发布 → 不可变绑定引用（内容寻址、含版本与时效）。 */
    bindKnowledge(principal: KnowledgePrincipal, input: BindInput): KnowledgeBind & {
        duplicate: boolean;
    };
    /** B-02 getBinding：只读复核，不延长有效期；跨租户与不存在对无权限方不可区分（404 掩蔽）。 */
    getBinding(principal: KnowledgePrincipal, input: {
        bindId: string;
        bindDigest?: string;
    }): KnowledgeBind;
    /** B-03 revalidateBinding：派发前复核“这个绑定现在还能不能按原引用消费”；不改写已绑定 Run 的引用。 */
    revalidateBinding(principal: KnowledgePrincipal, input: {
        bindId: string;
        bindDigest: string;
        need?: 'records' | 'digest-only';
    }): RevalidateResult;
    /** M1-03：记录答案最终引用了哪些实际返回的修订。引用必须来自同一快照，未引用不冒称采纳。 */
    cite(context: KnowledgeContext, runId: string, snapshot: KnowledgeSnapshot, refs: ReadonlyArray<{
        knowledgeId: string;
        revision: number;
        contentDigest?: string;
    }>, citedBy?: string): {
        recorded: KnowledgeRef[];
        existing: KnowledgeRef[];
        rejected: Array<{
            knowledgeId: string;
            revision: number;
            reason: string;
        }>;
    };
    citations(context: KnowledgeContext, runId: string): CitationRecord[];
    /** owner 永远从可信身份派生；租户来自身份断言（orgId/region），不从参数取。 */
    private principalTenant;
    /** 本人偏好清单：乙永远查不到甲的条目——查询键里的 owner 来自身份，API 没有 owner 参数可传。 */
    preferencesGetMine(principal: KnowledgePrincipal, options?: {
        pluginId?: string;
    }): PersonalSettingRecord[];
    /** 保存偏好：值按封闭注册表 schema 校验；版本比较更新（同键过期修订拒绝，不用最后写入覆盖）。
     *  暂停中的键再次保存即恢复 ACTIVE（本人明确选择）。 */
    preferencesSetMine(principal: KnowledgePrincipal, input: {
        key: string;
        value: unknown;
        pluginId?: string;
        expectedRevision: number;
    }): PersonalSettingRecord;
    preferencesPauseMine(principal: KnowledgePrincipal, key: string, pluginId?: string): PersonalSettingRecord;
    /** 删除=墓碑（值清理、备份恢复先重放墓碑）；重复删除幂等返回原墓碑。 */
    preferencesDeleteMine(principal: KnowledgePrincipal, key: string, pluginId?: string): PersonalSettingRecord;
    /** 注入 Run 的受限引用：只含 key/pluginKey/revision，永不携带值（LearningBinding §4）。
     *  仅 ACTIVE 参与（PAUSED/DELETED 不注入）；全局键与插件覆盖都适用。 */
    preferencesForRunBinding(principal: KnowledgePrincipal, pluginId: string): PreferenceRef[];
    personalDraftCreate(principal: KnowledgePrincipal, input: {
        pluginId?: string;
        title: string;
        body: string;
    }): PersonalDraftRecord;
    personalDraftsListMine(principal: KnowledgePrincipal): PersonalDraftRecord[];
    personalDraftUpdateMine(principal: KnowledgePrincipal, draftId: string, expectedRevision: number, patch: {
        title?: string;
        body?: string;
    }): PersonalDraftRecord;
    personalDraftDeleteMine(principal: KnowledgePrincipal, draftId: string): PersonalDraftRecord;
    /** 打开个案：幂等键 (tenant, pluginId, eventId, hypothesisKey)；重复打开返回原个案（duplicate=true）。 */
    learningCaseOpen(context: KnowledgeContext, input: {
        sourceEvent: LearningCaseSourceEvent;
        hypothesisKey: string;
        category?: string;
    }): {
        case: LearningCaseRecord;
        duplicate: boolean;
    };
    /** 个案清单：按上下文插件与租户过滤；PENDING/NO_REUSABLE 都是有效结局，不隐瞒。 */
    learningCases(context: KnowledgeContext, options?: {
        status?: LearningCaseStatus;
        limit?: number;
    }): LearningCaseRecord[];
    /** 个案处置：无需复用（NO_REUSABLE）与暂挂（PENDING）都是有效结局；已提案个案不可改判。 */
    learningCaseDispose(context: KnowledgeContext, caseId: string, disposition: 'NO_REUSABLE' | 'PENDING' | 'CONFLICT', reason?: string): LearningCaseRecord;
    private learningCaseVisible;
    /** 从个案提出公共候选：去项目化**新建**记录，不原地改可见性；拒绝直接 ACTIVE、拒绝携带项目身份。
     *  幂等：同幂等键同内容返回原 candidateRef；同键不同内容返回冲突（不用最后写入覆盖）。
     *  eventRef 用个案来源事件的真实 runId 与摘要（KA12），候选仍是 CANDIDATE，激活仍走 claims/coverage。 */
    proposeFromCase(context: KnowledgeContext, principal: KnowledgePrincipal, input: {
        caseId: string;
        /** 私人贡献必须显式选择（§2 界面例子：先看到将提议的去项目化文本、范围和用途）。 */
        contributionConfirmed: boolean;
        idempotencyKey: string;
        draft: Omit<KnowledgeDraft, 'eventRef' | 'scope' | 'pluginId' | 'projectId'> & {
            scope?: string;
            projectId?: string;
        };
    }): {
        knowledgeId: string;
        revision: number;
        contentDigest: string;
        duplicate: boolean;
        caseId: string;
    };
    /** 发布：entries 必须是本插件、本租户、当前 ACTIVE 的修订；清单不可变（内容寻址），
     *  当前指针按 expectedVersion 原子切换。发布角色（授权在控制面）决定目标受众，不凭模型评分放行。 */
    publishRelease(principal: KnowledgePrincipal, input: {
        pluginId: string;
        audience: string;
        entries: Array<{
            knowledgeId: string;
            revision: number;
        }>;
        evalReportRef?: string;
        expectedVersion: number;
    }): {
        release: KnowledgeReleaseRecord;
        pointer: KnowledgeReleasePointer;
    };
    /** 撤回：先阻止新取用（台账逐条失效），返回影响范围供控制面列出待复核 Run；不改写历史事实。 */
    withdrawRelease(principal: KnowledgePrincipal, releaseId: string, reason: string, code?: RevocationCode): {
        releaseId: string;
        entries: KnowledgeReleaseEntry[];
        affectedReleases: string[];
        code: RevocationCode;
    };
    /** 回滚：只切换到仍获准（CURRENT）的清单；撤回条目不因回滚复活（台账继续生效）。 */
    rollbackRelease(principal: KnowledgePrincipal, input: {
        pluginId: string;
        expectedVersion: number;
        toReleaseId?: string;
        reason: string;
    }): {
        pointer: KnowledgeReleasePointer;
        release: KnowledgeReleaseRecord;
    };
    releasesList(principal: KnowledgePrincipal, input: {
        pluginId: string;
        state?: KnowledgeReleaseRecord['state'];
        limit?: number;
    }): KnowledgeReleaseRecord[];
    releasePointerInfo(principal: KnowledgePrincipal, pluginId: string): KnowledgeReleasePointer | undefined;
    /** 读取单个发布（租户掩蔽：跨租户与不存在对无权限方不可区分）。 */
    getRelease(principal: KnowledgePrincipal, releaseId: string): KnowledgeReleaseRecord | undefined;
    /** Runs installed actual tests, binds their results to the exact candidate, and activates only when
     *  every claim the knowledge declares is covered by the installed suite. A suite without coverage is a
     *  tool-regression check: its receipt is recorded, but the knowledge stays CANDIDATE.
     *
     *  D29 legacy 收口：这是 D23 回执链路之外的进程内激活入口。调用方带 Principal 时按 kind 收口
     *  （只有独立验证执行域 kind='validator' 可以激活；operator/agent/service 一律
     *  KNOWLEDGE_ACTIVATION_NOT_ALLOWED，不写任何激活状态）。不带 Principal 的四参调用只保留给
     *  部署装配的可信进程内代码（唯一写者进程/验收入口脚本）；模型与员工面没有 Principal 可传，
     *  工具面 platform_knowledge_validate 固定以 agent 主体调用（见 cordis.ts），因此不可能自激活。 */
    private validationDeps;
    validate(context: KnowledgeContext, id: string, revision: number, validatorId: string, principal?: KnowledgePrincipal): Promise<{
        state: State;
        id: `${string}-${string}-${string}-${string}-${string}`;
        candidateId: string;
        revision: number;
        candidateDigest: string;
        validatorId: string;
        validatorVersion: string;
        caseDigest: string;
        passed: boolean;
        contentBinding: {
            matched: boolean;
            candidateDigest: string;
            boundDigest: string | null;
        };
        claimEvidence: {
            valid: boolean;
            entries: readonly import("./schema.js").ClaimEvidence[];
        };
        validationScope: "CONTENT_CLAIMS" | "TOOL_REGRESSION_ONLY";
        claims: {
            declared: string[];
            covered: string[];
            uncovered: string[];
        };
        results: ({
            id: string;
            group: import("./schema.js").CaseGroup;
            passed: boolean;
            actualDigest: string;
            expectedDigest: string;
            error?: undefined;
        } | {
            id: string;
            group: import("./schema.js").CaseGroup;
            passed: boolean;
            error: string;
            actualDigest?: undefined;
            expectedDigest?: undefined;
        })[];
        recordedAt: string;
    }>;
    /** KA13：为已安装套件签发跨进程验证请求；候选与套件摘要都从 store 读取，不接受模型自报。 */
    createValidationRequestFor(context: KnowledgeContext, id: string, revision: number, validatorId: string, actor: string, executionEpoch?: number): ValidationRequest;
    validateWithReceipt(context: KnowledgeContext, id: string, revision: number, request: ValidationRequest, receipt: ValidationReceipt, allowedExecutors: readonly string[]): {
        receiptDigest: string;
        state: State;
        reason?: string;
        validationScope: 'CONTENT_CLAIMS' | 'TOOL_REGRESSION_ONLY';
        duplicate: boolean;
    };
    /** V-01 issueValidationRequest：中心签发请求并附一次性回执权限。 */
    issueValidationRequest(principal: KnowledgePrincipal, input: {
        pluginId: string;
        projectId?: string;
        knowledgeId: string;
        revision: number;
        validatorId: string;
        executionEpoch: number;
        executorId: string;
    }): ValidationRequestV2 & {
        duplicate: boolean;
    };
    /** V-02 applyValidationReceipt：一次性回执核验 + 事务内 CAS 激活。 */
    applyValidationReceipt(principal: KnowledgePrincipal, input: {
        requestId: string;
        executionEpoch: number;
        permissionId: string;
        receipt: ValidationReceiptV2;
    }): {
        receiptDigest: string;
        state: State;
        reason?: string;
        validationScope: 'CONTENT_CLAIMS' | 'TOOL_REGRESSION_ONLY';
        duplicate: boolean;
        supersededReceipts: string[];
    };
    /** V-03 queryValidationOutcome：只增不改的结局投影（ANALYSED/NO_OUTPUT/CANDIDATE/RETRY）。 */
    queryValidationOutcome(principal: KnowledgePrincipal, input: {
        pluginId: string;
        knowledgeId: string;
        revision?: number;
    }): {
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
    };
    /** Learning/validation event feed for one knowledge id; visibility is enforced before any row loads. */
    events(context: KnowledgeContext, knowledgeId: string, offset?: number, limit?: number): {
        items: ReturnType<KnowledgeStore['recentEvents']>;
        total: number;
        offset: number;
    };
    /** KA14：检查运行快照所绑定的知识引用是否已被撤回/冲突/替代，便于工作台如实提示重新评估。
     *  不修改快照、不改写历史；运行事实仍由控制面拥有。 */
    checkSnapshotImpact(context: KnowledgeContext, snapshot: {
        records: Array<{
            knowledgeId: string;
            revision: number;
        }>;
    }): {
        affected: Array<{
            knowledgeId: string;
            boundRevision: number;
            currentState: string;
            currentRevision: number;
        }>;
        unchanged: number;
    };
    /** 学习闭环状态：无标志行 = ENABLED（既有部署行为不变）。 */
    learningState(): {
        enabled: boolean;
        code?: LearningFlagCode;
        updatedBy?: string;
        updatedAt?: string;
        events: Array<{
            value: string;
            code?: string;
            actor: string;
            createdAt: string;
        }>;
    };
    /** 停用/恢复学习闭环：仅 operator 主体；停用期间 capture/反馈失败关闭（LEARNING_DISABLED），
     *  检索、验证、消费、快照与发布继续工作——停用学习不得阻断普通任务。 */
    setLearningEnabled(principal: KnowledgePrincipal, enabled: boolean, code?: LearningFlagCode): void;
    private tenantFlagKey;
    /** 组织级学习开关：租户键优先于全局键；未设置租户键时回落全局。 */
    setTenantLearningEnabled(principal: KnowledgePrincipal, tenant: {
        orgId?: string;
        region?: string;
    }, enabled: boolean, code?: LearningFlagCode): void;
    tenantLearningState(tenant: {
        orgId?: string;
        region?: string;
    }): {
        enabled: boolean;
        scope: 'tenant' | 'global';
        code?: string;
        updatedAt?: string;
    };
    private ensureLearningEnabled;
    /** 反馈账本：RETRIEVED/USED 是调用方陈述（必须带 runId 审计引用）；VALIDATED 必须命中该修订
     *  已应用的独立验证回执（ACTIVATED），工具成功或模型自评无法产生；CORRECTED 仅 operator 可记。
     *  账本无自由文本通道，敏感失败样本不能借反馈回灌经验库。 */
    private feedbackDeps;
    recordFeedback(context: KnowledgeContext, principal: KnowledgePrincipal, input: FeedbackInput): {
        feedback: FeedbackRecord;
        duplicate: boolean;
    };
    /** 账本分页：先做可见性判定，再加载任何反馈行。 */
    feedback(context: KnowledgeContext, knowledgeId: string, options?: {
        revision?: number;
        offset?: number;
        limit?: number;
    }): {
        items: FeedbackRecord[];
        total: number;
        offset: number;
    };
    /** 提出再验证请求：附着到具体修订；同一目标的 OPEN 请求幂等。操作者治理动作，agent 不可发起。 */
    requestRevalidation(context: KnowledgeContext, principal: KnowledgePrincipal, input: {
        knowledgeId: string;
        revision?: number;
        reasonCode: RevalidationRequestRow['reasonCode'];
        note?: string;
    }): {
        request: RevalidationRequestRow;
        duplicate: boolean;
    };
    /** 再验证请求列表：可见性先于加载；行按租户/插件过滤。 */
    revalidationRequests(context: KnowledgeContext, options?: {
        knowledgeId?: string;
        state?: 'OPEN' | 'DONE';
    }): RevalidationRequestRow[];
    /** 人工关闭（已人工复核）：仅 operator；目标必须可见。 */
    resolveRevalidation(context: KnowledgeContext, requestId: string, principal: KnowledgePrincipal): void;
    /** 控制面在 Run 终态推送的聚合使用账：只有 runId/目标/结局枚举，绝无业务内容或项目标识。
     *  这是评估“失败率/纠后使用”所需的跨服务读取通道（L01-C §7.3），以 L01 允许的审计关系形式存在。 */
    recordRunKnowledgeUsage(principal: KnowledgePrincipal, input: {
        runId: string;
        usages: Array<{
            knowledgeId: string;
            revision: number;
            outcome: RunKnowledgeOutcome;
        }>;
    }): {
        recorded: number;
    };
    /** KT-3：规则级采用账的受控写入面。只接受服务身份（控制面/评分端），只收标识与摘要：
     *  规则 id、知识目标 + 内容摘要、产物 locator（sha256/page/rowKey）与矩阵摘要；
     *  不接受规则正文、产物内容或模型自报的 used/validated 结论。
     *  引用校验：`knowledgeId@revision` 必须存在且 `contentDigest` 与当前记录一致——越快照/过期修订
     *  一律拒绝（`KNOWLEDGE_REF_NOT_IN_SNAPSHOT` / `KNOWLEDGE_REF_DIGEST_MISMATCH`）。 */
    recordRunRuleUsage(principal: KnowledgePrincipal, input: {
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
    }): {
        recorded: number;
        rules: number;
    };
    /** KT-3：规则级采用账读取（评审/评分端）。只读，不改运行事实。 */
    runRuleUsage(principal: KnowledgePrincipal, input: {
        runId: string;
    }): {
        runId: string;
        rules: Array<{
            ruleId: string;
            matrixDigest: string;
            artifactRef: {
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
        recordedAt: string | null;
    };
    /** 评估报告：只报告账本与回执可度量的事实（采用率、纠正率、验证通过率）。
     *  同类失败复发率/回归需要控制面 Run 历史与独立评测，本方法不伪造这些指标。 */
    evaluationReport(principal: KnowledgePrincipal, input: {
        pluginId: string;
    }): {
        generatedAt: string;
        pluginId: string;
        orgId: string;
        region: string;
        learning: {
            enabled: boolean;
            code?: string;
            updatedAt?: string;
        };
        items: Array<{
            knowledgeId: string;
            revision: number;
            state: State;
            feedback: Record<'RETRIEVED' | 'USED' | 'VALIDATED' | 'CORRECTED', number>;
            adoptionRate: number | null;
            correctionRate: number | null;
            validation: {
                receipts: number;
                activated: number;
                passRate: number | null;
            };
            runUsage: RunUsageSummary;
        }>;
        totals: {
            entries: number;
            feedback: Record<'RETRIEVED' | 'USED' | 'VALIDATED' | 'CORRECTED', number>;
            adoptionRate: number | null;
            correctionRate: number | null;
            validation: {
                receipts: number;
                activated: number;
                passRate: number | null;
            };
            usage: {
                runs: number;
                succeeded: number;
                failed: number;
                cancelled: number;
                unknown: number;
                failureRate: number | null;
            };
        };
        requiresRunHistory: readonly string[];
    };
    /** 替代关系：旧修订置 SUPERSEDED 并记录替代目标；新目标必须可见且 ACTIVE。 */
    supersede(context: KnowledgeContext, id: string, expectedRevision: number, replacementKnowledgeId: string): void;
    setState(context: KnowledgeContext, id: string, expectedRevision: number, state: 'CONFLICT' | 'REVOKED' | 'SUPERSEDED', reason: string, code?: RevocationCode): void;
    snapshot(context: KnowledgeContext, runId: string): {
        context: KnowledgeContext;
        records: KnowledgeRef[];
        snapshotDigest: string;
    };
    /** 文档语料摄入（KA10）：按文档整体幂等重导；digest 与分片数不变时跳过写入。 */
    ingestDocument(docPath: string, text: string): {
        docPath: string;
        docDigest: string;
        chunks: number;
        skipped: boolean;
    };
    /** 文档语料检索：返回可点击引用（doc_path + 行号 + 标题路径），引用不替代原文。 */
    searchCorpus(options: {
        query: string;
        offset?: number;
        limit?: number;
        docPrefixes?: readonly string[];
    }): {
        items: {
            docPath: string;
            docDigest: string;
            lineStart: number;
            lineEnd: number;
            heading: string;
            headingPath: string[];
            locale: string;
            bodyChars: number;
            excerpt: string;
            citation: string;
        }[];
        total: number;
        offset: number;
        nextOffset: number | null;
        searchMode: "FTS5_TRIGRAM";
    } | {
        items: {
            docPath: string;
            docDigest: string;
            lineStart: number;
            lineEnd: number;
            heading: string;
            headingPath: string[];
            locale: string;
            bodyChars: number;
            excerpt: string;
            citation: string;
        }[];
        total: number;
        offset: number;
        nextOffset: number | null;
        searchMode: "SQL_LIKE";
    };
    private createSnapshot;
    private snapshotKey;
    /** KA16：一致备份（由部署/运维调用；知识服务仍是唯一写者，备份只读源库）。 */
    backup(targetPath: string): void;
    readSnapshot(context: KnowledgeContext, runId: string): unknown;
}
