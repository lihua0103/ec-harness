import { type KnowledgeDraft, type KnowledgeRecord, type State } from './schema.js';
import type { PersonalDraftRecord, PersonalSettingRecord } from './preferences.js';
import type { KnowledgeReleaseEntry, KnowledgeReleasePointer, KnowledgeReleaseRecord, LearningCaseProposal, LearningCaseRecord, LearningCaseStatus } from './learning.js';
import type { CorrectionCode, FeedbackKind, FeedbackRecord, RevocationCode } from './feedback.js';
/** FTS 正文：覆盖 canonical 记录的全部字段值（不含 JSON 键名）；与查询侧同样做 NFKC + 小写折叠。 */
export declare function searchText(record: KnowledgeRecord | KnowledgeDraft): string;
/** 标签面：供 SQL 侧过滤（scenario/edc/topic）。值为空的数组不写入标签行，检索时按“无该面标签即通过”处理。 */
declare const TAG_FACETS: readonly ["scenarios", "edc", "topics"];
type TagFacet = (typeof TAG_FACETS)[number];
export type ProjectionOutcome = 'PENDING_ANALYSIS' | 'CANDIDATE' | 'NO_REUSABLE_CONCLUSION' | 'CONFLICT' | 'RETRY_REQUIRED';
export interface ProjectionRecord {
    projectionKey: string;
    pluginId: string;
    eventId: string;
    contributor: string;
    projectionVersion: string;
    outcome: ProjectionOutcome;
    knowledgeId?: string;
    detail: unknown;
    createdAt: string;
    /** R5：认领时间/主体；NULL = 待认领。老化与产出率按 created_at 计算。 */
    claimedAt?: string;
    claimant?: string;
}
export type RevalidationState = 'OPEN' | 'DONE';
export type RunKnowledgeOutcome = 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';
export interface RevalidationRequestRow {
    requestId: string;
    orgId: string;
    region: string;
    pluginId: string;
    knowledgeId: string;
    revision: number;
    reasonCode: CorrectionCode;
    note?: string;
    requestedBy: string;
    state: RevalidationState;
    createdAt: string;
    closedAt?: string;
}
export interface RunUsageRow {
    runId: string;
    knowledgeId: string;
    revision: number;
    outcome: RunKnowledgeOutcome;
    recordedAt: string;
}
/** KT-3：规则级对账落账行。只含标识与摘要（规则 id、知识目标 + 内容摘要、产物 locator），
 *  不含规则正文、产物内容或任何业务文本。 */
export interface RunRuleUsageRow {
    runId: string;
    ruleId: string;
    matrixDigest: string;
    artifactSha256: string | null;
    page: string | null;
    rowKey: string | null;
    knowledgeId: string;
    revision: number;
    contentDigest: string;
    recordedAt: string;
}
export interface RunUsageSummary {
    runs: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    unknown: number;
    failureRate: number | null;
}
export interface ReceiptRecord {
    receiptDigest: string;
    requestId: string;
    pluginId: string;
    knowledgeId: string;
    revision: number;
    executorId: string;
    outcome: string;
    validationScope: string;
    detail: unknown;
    appliedAt: string;
}
/** 中心签发记录：请求体原样保存（canonical），回执只能按 requestId 回读，不接受调用方自造请求。 */
export interface ValidationRequestRow {
    requestId: string;
    idempotencyKey: string;
    pluginId: string;
    orgId: string;
    region: string;
    projectId?: string;
    knowledgeId: string;
    revision: number;
    candidateDigest: string;
    validatorId: string;
    validatorVersion: string;
    validatorDigest: string;
    caseSetDigest: string;
    executionEpoch: number;
    issuedAt: string;
    body: unknown;
}
export interface ReceiptPermissionRow {
    permissionId: string;
    requestId: string;
    issuedTo: string;
    executionEpoch: number;
    nonce: string;
    issuedAt: string;
    expiresAt: string;
    consumedBy?: string;
    consumedAt?: string;
}
export type ValidationOutcomeKind = 'ANALYSED' | 'NO_OUTPUT' | 'CANDIDATE' | 'RETRY';
export interface ValidationOutcomeRow {
    sequence?: number;
    idempotencyKey: string;
    pluginId: string;
    knowledgeId: string;
    revision: number;
    candidateDigest: string;
    kind: ValidationOutcomeKind;
    receiptDigest?: string;
    reason?: string;
    detail: unknown;
    recordedAt: string;
}
export interface CitationRecord {
    runId: string;
    snapshotDigest: string;
    knowledgeId: string;
    revision: number;
    contentDigest: string;
    citedBy: string;
    citedAt: string;
}
export declare class KnowledgeStore {
    private readonly db;
    private readonly dbPath;
    private closed;
    /** FTS5 + trigram 是否可用（运行时探测；不可用时检索降级为作用域子串扫描并如实上报）。 */
    readonly ftsEnabled: boolean;
    /** 文档语料 FTS 是否可用。 */
    readonly chunksFtsEnabled: boolean;
    constructor(path: string);
    close(): void;
    /** 库文件路径：快照公式共用（service.createSnapshot 委托 snapshot-readonly.readSnapshot 保证逐字节一致）。 */
    get path(): string;
    /** 事务（可重入）：外层 BEGIN IMMEDIATE，内层 SAVEPOINT——嵌套失败只回滚到保存点，外层仍可选择继续或整体回滚。
     *  （ADR-0005 D3：候选落库与个案推进 PROPOSED 必须同事务，而 learningCaseUpdateStatus 自带事务。） */
    private txDepth;
    transaction<T>(action: () => T): T;
    event(id: string, revision: number, operation: string, details: unknown): void;
    private decode;
    get(id: string, revision?: number): KnowledgeRecord | undefined;
    /** Scope filtering occurs in SQL before bodies are loaded or text searched. */
    scoped(pluginId: string, projectId?: string, tenant?: {
        orgId?: string;
        region?: string;
    }): KnowledgeRecord[];
    /**
     * 全文检索：匹配、作用域、状态、标签过滤、按 id 取最新命中修订、排序（作用域级别 → bm25 → id）
     * 与分页全部在 SQL 内完成；只解码当前页正文。命中语义 = trigram 短语包含于记录字段值
     * （searchText 覆盖全部字段值，不含 JSON 结构记号）；降级路径保持 v1 的 canonical 子串语义。
     */
    ftsPage(match: string, states: readonly State[], pluginId: string, projectId: string | undefined, facets: Partial<Record<TagFacet, string[]>>, offset: number, limit: number, tenant?: {
        orgId?: string;
        region?: string;
    }): {
        items: KnowledgeRecord[];
        total: number;
        refs: Array<{
            id: string;
            revision: number;
            digest: string;
            state: string;
        }>;
    };
    /** 文档语料：按文档整体替换分片（幂等重导）。FTS rowid 与 chunk_id 对齐。 */
    replaceDocChunks(docPath: string, docDigest: string, chunks: ReadonlyArray<import('./corpus.js').CorpusChunk>): {
        docPath: string;
        docDigest: string;
        chunks: number;
    };
    /** 语料当前状态：每文档 digest 与分片数（重导前比对，避免无谓重写）。 */
    corpusDocState(docPath: string): {
        docDigest: string;
        chunks: number;
    } | undefined;
    /** 语料检索：bm25 排序，引用（doc_path/行号/标题路径/digest）随行返回。 */
    searchChunksFts(match: string, offset: number, limit: number, docPrefixes?: readonly string[]): {
        items: Array<Record<string, unknown>>;
        total: number;
    };
    /** 短词降级：SQL LIKE 扫描语料正文（不折叠 NFKC，语义弱于 FTS 路径，searchMode 如实区分）。多词按 AND 组合。 */
    searchChunksLike(terms: readonly string[], offset: number, limit: number, docPrefixes?: readonly string[]): {
        items: Array<Record<string, unknown>>;
        total: number;
    };
    insert(value: KnowledgeDraft, expectedRevision: number): KnowledgeRecord;
    setState(id: string, revision: number, state: State, details: unknown): void;
    supersedeActive(id: string, exceptRevision: number): void;
    validation(id: string, record: KnowledgeRecord, body: unknown): void;
    countEvents(id: string): number;
    /** Newest-first event feed for one knowledge id; the caller owns visibility checks. */
    recentEvents(id: string, offset: number, limit: number): Array<{
        sequence: number;
        id: string;
        revision: number;
        operation: string;
        details: unknown;
        createdAt: string;
    }>;
    /** L01-B/C：反馈账本幂等写入；重复 (tenant,plugin,目标,kind,run) 返回原行，不追加第二条事实。 */
    feedbackInsert(value: FeedbackRecord): {
        record: FeedbackRecord;
        duplicate: boolean;
    };
    /** Newest-first feedback feed; callers own visibility checks. */
    feedbackList(knowledgeId: string, options?: {
        revision?: number;
        offset?: number;
        limit?: number;
    }): {
        items: FeedbackRecord[];
        total: number;
    };
    feedbackCounts(knowledgeId: string, revision: number): Record<FeedbackKind, number>;
    flags(key: string): {
        value: string;
        code?: string;
        updatedBy: string;
        updatedAt: string;
    } | undefined;
    flagSet(key: string, value: 'ENABLED' | 'DISABLED', actor: string, at: string, code?: string): void;
    flagEvents(key: string, limit?: number): Array<{
        value: string;
        code?: string;
        actor: string;
        createdAt: string;
    }>;
    revalidationInsert(value: RevalidationRequestRow): {
        record: RevalidationRequestRow;
        duplicate: boolean;
    };
    revalidationList(knowledgeId: string | undefined, state: 'OPEN' | 'DONE' | undefined, limit?: number): RevalidationRequestRow[];
    /** 'id@rev' keys among the given targets that still have an OPEN request. */
    revalidationOpenTargets(keys: ReadonlyArray<{
        knowledgeId: string;
        revision: number;
    }>): Set<string>;
    revalidationClose(requestId: string, at: string): void;
    runUsageUpsert(rows: ReadonlyArray<RunUsageRow>): void;
    runUsageFor(knowledgeId: string, revision: number): RunUsageSummary;
    /** KT-3：规则级采用账写入（幂等：同一 run×rule×目标 重复写只更新矩阵/产物 locator 与时刻）。 */
    runRuleUsageUpsert(rows: ReadonlyArray<RunRuleUsageRow>): void;
    /** KT-3：某 Run 的规则级采用账（评审者从规则行回查"用了哪版知识、落在哪个文件哪一格"）。 */
    runRuleUsageFor(runId: string): RunRuleUsageRow[];
    /** Applied receipts for one target; VALIDATED feedback derives from an ACTIVATED row here. */
    receiptsFor(knowledgeId: string, revision?: number): ReceiptRecord[];
    seedImport(pluginId: string, version: string, hash: string): 'new' | 'existing';
    seedState(pluginId: string, knowledgeId: string): {
        digest: string;
        packageVersion: string;
    } | undefined;
    setSeedState(pluginId: string, knowledgeId: string, digest: string, packageVersion: string): void;
    saveSnapshot(id: string, body: unknown): void;
    /** Optional lookup distinguishes absence from storage/JSON failures. */
    optionalSnapshot(id: string): unknown | undefined;
    /** Called under BEGIN IMMEDIATE; persisted epochs remain unique across instances/restarts. */
    nextBindingEpoch(releaseVersion: number): number;
    snapshot(id: string): unknown;
    /** 事件投影台账：同一 (eventId, contributor, projectionVersion) 只产生一个结局。 */
    projection(key: string): ProjectionRecord | undefined;
    /** 按插件的投影台账（M2-02 智能体侧读取）：最近在前，可按结局过滤。 */
    projectionsFor(pluginId: string, limit: number, outcome?: ProjectionOutcome): ProjectionRecord[];
    recordProjection(value: ProjectionRecord): void;
    /** R5：认领一条待分析投影（幂等：已认领返回原认领，不覆盖）。 */
    claimProjection(projectionKey: string, claimant: string, claimedAt: string): boolean;
    /** R5 指标：按插件聚合投影台账的投递/待分析/已认领/候选产出/明确不产出计数。 */
    projectionMetrics(pluginId: string): {
        delivered: number;
        pendingAnalysis: number;
        claimed: number;
        candidate: number;
        noReusable: number;
    };
    receiptByDigest(receipt: string): ReceiptRecord | undefined;
    receiptByRequest(requestId: string): ReceiptRecord | undefined;
    recordReceipt(value: ReceiptRecord): void;
    /** V-01：请求签发记录（唯一写者是中心服务；body 为 canonical 的 ValidationRequestV2）。 */
    validationRequestInsert(value: ValidationRequestRow): void;
    validationRequest(requestId: string): ValidationRequestRow | undefined;
    validationRequestByKey(idempotencyKey: string): ValidationRequestRow | undefined;
    /** 一次性回执权限：服务端签发、绑定请求与执行实例；consume 只成功一次（UPDATE ... WHERE consumed_by IS NULL）。 */
    receiptPermissionInsert(value: ReceiptPermissionRow): void;
    receiptPermission(permissionId: string): ReceiptPermissionRow | undefined;
    receiptPermissionByRequest(requestId: string, executionEpoch: number): ReceiptPermissionRow | undefined;
    consumeReceiptPermission(permissionId: string, receiptDigestValue: string, at: string): boolean;
    /** 结局投影：幂等键唯一，只追加不改写（D05 §3.4）。 */
    validationOutcomeAppend(value: ValidationOutcomeRow): boolean;
    validationOutcomes(knowledgeId: string, revision?: number): ValidationOutcomeRow[];
    /** 引用台账：同一 Run 对同一修订的引用幂等。 */
    recordCitation(value: CitationRecord): 'new' | 'existing';
    citationsForRun(runId: string): CitationRecord[];
    personalSetting(tenant: {
        orgId?: string;
        region?: string;
    }, owner: string, pluginKey: string, key: string): PersonalSettingRecord | undefined;
    /** 未删除（ACTIVE/PAUSED）的全部本人偏好；墓碑不出现。 */
    personalSettingsForOwner(tenant: {
        orgId?: string;
        region?: string;
    }, owner: string): PersonalSettingRecord[];
    /** 版本比较更新（§5）：同键不同 expectedRevision 拒绝，不用最后写入覆盖。
     *  墓碑上的重写是一次显式新选择，必须 expectedRevision=0 从修订 1 重新开始。 */
    personalSettingUpsert(input: {
        orgId?: string;
        region?: string;
        owner: string;
        pluginKey: string;
        key: string;
        value: string | boolean;
    }, expectedRevision: number): PersonalSettingRecord;
    /** 暂停/恢复保留值与修订；删除写墓碑（state DELETED、值清空、修订+1）。重复同状态幂等返回原记录。 */
    personalSettingSetState(tenant: {
        orgId?: string;
        region?: string;
    }, owner: string, pluginKey: string, key: string, state: 'PAUSED' | 'ACTIVE' | 'DELETED'): PersonalSettingRecord;
    personalDraftInsert(input: {
        draftId: string;
        orgId?: string;
        region?: string;
        owner: string;
        pluginId?: string;
        title: string;
        body: string;
        digest: string;
    }): PersonalDraftRecord;
    personalDraftGet(draftId: string): PersonalDraftRecord | undefined;
    personalDraftsForOwner(tenant: {
        orgId?: string;
        region?: string;
    }, owner: string): PersonalDraftRecord[];
    personalDraftUpdate(tenant: {
        orgId?: string;
        region?: string;
    }, draftId: string, owner: string, expectedRevision: number, patch: {
        title: string;
        body: string;
        digest: string;
    }): PersonalDraftRecord;
    /** 删除=墓碑（state DELETED）；重复删除幂等。备份恢复先重放墓碑（T03）。 */
    personalDraftDelete(tenant: {
        orgId?: string;
        region?: string;
    }, draftId: string, owner: string): PersonalDraftRecord;
    learningCaseInsert(record: LearningCaseRecord): void;
    learningCaseByEventKey(tenant: {
        orgId?: string;
        region?: string;
    }, pluginId: string, eventId: string, hypothesisKey: string): LearningCaseRecord | undefined;
    learningCaseGet(caseId: string): LearningCaseRecord | undefined;
    learningCasesList(tenant: {
        orgId?: string;
        region?: string;
        projectId?: string;
    }, pluginId: string, options?: {
        status?: LearningCaseStatus;
        limit?: number;
    }): LearningCaseRecord[];
    learningCaseUpdateStatus(caseId: string, status: LearningCaseStatus, proposal?: LearningCaseProposal): LearningCaseRecord;
    learningProposalGet(tenant: {
        orgId?: string;
        region?: string;
    }, idempotencyKey: string): {
        caseId: string;
        knowledgeId: string;
        revision: number;
        contentDigest: string;
        draftDigest: string;
    } | undefined;
    learningProposalInsert(input: {
        orgId?: string;
        region?: string;
        idempotencyKey: string;
        caseId: string;
        knowledgeId: string;
        revision: number;
        contentDigest: string;
        draftDigest: string;
    }): void;
    releaseInsert(record: KnowledgeReleaseRecord): void;
    releaseGet(releaseId: string): KnowledgeReleaseRecord | undefined;
    releasesList(tenant: {
        orgId?: string;
        region?: string;
    }, pluginId: string, options?: {
        state?: KnowledgeReleaseRecord['state'];
        limit?: number;
    }): KnowledgeReleaseRecord[];
    releasePointer(pluginId: string, tenant: {
        orgId?: string;
        region?: string;
    }): KnowledgeReleasePointer | undefined;
    /** expectedVersion 原子切换（§4：当前版本指针带 expectedVersion）。无指针时 expectedVersion 必须 0。
     *  不自开事务：publishRelease 在外层事务内调用；CAS 由 UPDATE ... WHERE version=? 单语句保证。 */
    releasePointerSwitch(pluginId: string, tenant: {
        orgId?: string;
        region?: string;
    }, releaseId: string, manifestDigest: string, expectedVersion: number): KnowledgeReleasePointer;
    /** 撤回：发布置 WITHDRAWN，条目逐条入台账（先阻止新取用，T06/§5 release.withdraw）。 */
    releaseWithdraw(releaseId: string, entries: KnowledgeReleaseEntry[], reason: string, code?: RevocationCode): void;
    /** 撤回台账查询：任何发布撤回过该 (knowledgeId, revision) 即失效——同一记录在同一租户内是同一事实。 */
    releaseWithdrawal(knowledgeId: string, revision: number): {
        releaseId: string;
        reason: string;
        code: RevocationCode;
    } | undefined;
    /** KA16：事务一致备份到新文件（SQLite VACUUM INTO），不修改源库。 */
    backup(targetPath: string): void;
}
export {};
