import { type KnowledgeDraft, type KnowledgeRecord, type State } from './schema.js';
import type { TriageCategory } from './triage/learning-triage.js';
import { type SourceChangeImpactSink, type SourceRegistration, type SourceRegistrationResult } from './sources/registry.js';
import { type ListTermsQuery, type ResolveTermQuery, type TaxonomyTermInput, type TaxonomyTermView, type TermResolution } from './taxonomy/terms.js';
import { type ProfileAuditRow, type ProfileCorrectionInput, type ProfileCorrectionResult } from './profile/correction.js';
import { type ConsumptionStore } from './consumption/consumption-store.js';
import { type BusinessOwnerBindingStore } from './consumption/business-owners.js';
import { type RetrievalCallRow } from './retrieval/retrieval-call-ledger.js';
import { type RegionWatermarkState } from './revocation/watermark.js';
import type { UsageFact } from './usage/usage-facts.js';
import { type LearningBudgetGate } from './learning/learning-budget-schema.js';
import { type ProfileConfirmInput, type RetrievalProfile } from './profile/confirm.js';
import type { ProfileRevisionRecord } from './profile/register.js';
import type { PersonalDraftRecord, PersonalSettingRecord } from './preferences.js';
import type { KnowledgeReleaseEntry, KnowledgeReleasePointer, KnowledgeReleaseRecord, LearningCaseProposal, LearningCaseRecord, LearningCaseStatus } from './learning.js';
import type { CorrectionCode, FeedbackKind, FeedbackRecord, RevocationCode } from './feedback.js';
/** H02-01 审计链创世锚点：首条链内事件 prev_hash 必须等于该值（旧链外历史 prev_hash=NULL 明示）。 */
export declare const AUDIT_GENESIS: string;
/** H02-01：审计事件写时链 hash = sha256(prevHash|id|revision|operation|details|created_at)。 */
export declare function auditEventHash(prevHash: string, id: string, revision: number, operation: string, details: string, createdAt: string): string;
/** H02-01 / REG-07：独立受控锚点——库外只增锚点写入面。
 *
 *  库内 `knowledge_audit_anchors` 与被审计的数据同库同文件：整库被替换或回滚到旧副本时，库内锚点
 *  随之一起被换掉，仅凭库内锚点无从发现（独立审计 §三 P1-5）。锚点因此必须同时落在知识服务
 *  数据库**之外**的受控位置（独立盘 / 只增存储，路径由运维提供），校验时逐条与库内比对。 */
export interface AuditAnchorRecord {
    storeId: string;
    anchorId: number;
    headSequence: number;
    headHash: string | null;
    total: number;
    recordedAt: string;
    reason: string;
}
export interface ExternalAuditAnchorEntry {
    /** anchor = 常规锚点；rebaseline = 经批准的恢复/回退之后重设基线（列出库中确认缺失的锚点）。 */
    kind: 'anchor' | 'rebaseline';
    storeId: string;
    at: string;
    reason: string;
    anchor?: Omit<AuditAnchorRecord, 'storeId'>;
    /** rebaseline：库外已记录、库内确认不存在、经批准不再追认的锚点 id。 */
    superseded?: number[];
    /** rebaseline：重设基线时的库内链头。 */
    head?: {
        headSequence: number;
        headHash: string | null;
        total: number;
    };
    /** rebaseline：批准凭据引用（受控记录编号；只记标识，不记正文）。 */
    ticket?: string;
    /** rebaseline：重设基线时锚点文件的记录条数（文件曾被截短/清空时，丢失的历史条数由此可对账）。 */
    fileEntries?: number;
}
export interface AuditAnchorSink {
    /** 追加一条记录（只增）。任何失败必须抛错——绝不静默丢锚点。 */
    append(entry: ExternalAuditAnchorEntry): void;
    /** 按追加顺序读回全部记录。文件损坏 / 链断必须抛错，不得当成「没有锚点」。 */
    list(): ExternalAuditAnchorEntry[];
}
/** 周期锚点间隔（事件条数）：链每前进这么多步落一个锚点，不依赖任何外部调用方，
 *  使「末个锚点之后被截断/替换」的可检测窗口有界。 */
export declare const AUDIT_ANCHOR_INTERVAL = 128;
/** 链校验里库外锚点的比对结果。`configured=false` 表示未装配库外锚点面（缺口仍在，只是如实标注）。 */
export interface AuditChainExternalReport {
    configured: boolean;
    /** 锚点文件里的记录总数（含 rebaseline 与别的库的记录）。 */
    entries: number;
    /** 属于本库、且未被重设基线豁免的锚点数。 */
    live: number;
    missing: number[];
    mismatched: number[];
    superseded: number[];
    problems: string[];
}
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
/** KNW-26：影响索引的变更类型与待验证状态。变更事件先落索引，再触发有范围的重评。 */
export type ImpactChangeKind = 'RELEASE_WITHDRAWN' | 'RELEASE_PUBLISHED' | 'SOURCE_CHANGED' | 'SUITE_CHANGED' | 'ROUTE_CHANGED' | 'INPUT_PROTOCOL_CHANGED' | 'RIGHTS_EXPIRED' | 'TRANSLATION_CHANGED';
export type ImpactIndexStatus = 'PENDING_VALIDATION' | 'REVALIDATED' | 'DISMISSED';
/** 影响范围：只记受众/区域/项目标识，不存正文。 */
export interface ImpactIndexScope {
    audiences: string[];
    regions: string[];
    projects: string[];
}
export interface ImpactIndexRow {
    /** v19（STG-08）：租户键进主键；缺省写入按 'default'（共享/无归属行）。 */
    orgId?: string;
    region?: string;
    impactId: string;
    knowledgeId: string;
    revision: number;
    changeKind: ImpactChangeKind;
    scope: ImpactIndexScope;
    affectedReleaseIds: string[];
    status: ImpactIndexStatus;
    createdAt: string;
}
/** KNW-28：撤回墓碑——撤回后该发布不可再读的审计事实，一行对应一条被失效的发布条目。
 *  口径：watermark = 撤回时刻库内该 knowledge 的最高修订（读不到则退回条目 revision）；
 *  recipients = 发布受众 + 租户（org/region）标识；in_flight_blocks = 本次失效的发布条目清单——
 *  知识库看不到 Run，故以 release entry 数与 id 作为在途阻断事实；cache_invalidated 为 false：
 *  库内没有发布指针/条目缓存，也没有按发布建立的检索索引，撤回靠台账在读取期失效。 */
export interface ReleaseTombstoneRow {
    tombstoneId: string;
    releaseId: string;
    orgId: string;
    region: string;
    audience: string;
    knowledgeId: string;
    revision: number;
    watermark: number;
    recipients: string[];
    inFlightBlocks: {
        runBlocking: 'UNAVAILABLE';
        releaseEntryCount: number;
        releaseEntries: Array<{
            knowledgeId: string;
            revision: number;
        }>;
    };
    cacheInvalidated: boolean;
    reason: string;
    code: RevocationCode;
    createdAt: string;
}
/** KNW-30：分诊决定持久记录——个案分诊结果与采用四项前提（缺项按未满足计）。
 *  caseId 唯一：同一案个重复登记覆盖为最新决定，created_at 保留首次落库时刻。 */
export interface TriageDecisionRow {
    caseId: string;
    category: TriageCategory;
    decidedBy: {
        subject: string;
        independent: boolean;
    };
    planId: string;
    reasons: string[];
    deprojected: boolean;
    deduplicated: boolean;
    independentlyVerified: boolean;
    audiencePublished: boolean;
    at: string;
    createdAt: string;
}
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
export interface ValidationTaskRow {
    taskId: string;
    idempotencyKey: string;
    pluginId: string;
    orgId: string;
    region: string;
    projectId?: string;
    knowledgeId: string;
    revision: number;
    candidateDigest: string;
    validatorId: string;
    state: 'QUEUED' | 'LEASED' | 'RETRY' | 'COMPLETED' | 'DEAD';
    attempt: number;
    executionEpoch: number;
    executorId?: string;
    leaseExpiresAt?: string;
    requestId?: string;
    nextAttemptAt: string;
    outcome?: string;
    reason?: string;
    detail?: unknown;
    createdAt: string;
    updatedAt: string;
}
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
/** v11 模板注册表记录（元数据面；asset 字节仅在读取单版本/解析最新时随行）。 */
export interface TemplateRegistryRecord {
    pluginId: string;
    orgId: string;
    region: string;
    version: number;
    sha256: string;
    sourceProject?: string;
    note?: string;
    registeredBy: string;
    registeredAt: string;
    pinned: boolean;
}
/** 清单面：不含租户列与字节体。 */
export type TemplateRegistrySummary = Omit<TemplateRegistryRecord, 'asset' | 'orgId' | 'region'>;
export declare class KnowledgeStore {
    private readonly db;
    private readonly dbPath;
    private closed;
    /** REG-12：库外内容寻址资产库（模板字节等不可变资产），与库同目录、随备份一起覆盖。 */
    private readonly assetsDir;
    /** FTS5 + trigram 是否可用（运行时探测；不可用时检索降级为作用域子串扫描并如实上报）。 */
    readonly ftsEnabled: boolean;
    /** 文档语料 FTS 是否可用。 */
    readonly chunksFtsEnabled: boolean;
    /** v18（KNW-22）：消费数据面读写面——修订生命周期与消费许可。 */
    readonly consumption: ConsumptionStore;
    /** KNW-11：具名业务负责人绑定通道（项目 × 用途）。 */
    readonly businessOwners: BusinessOwnerBindingStore;
    constructor(path: string);
    close(): void;
    /** 库文件路径：快照公式共用（service.createSnapshot 委托 snapshot-readonly.readSnapshot 保证逐字节一致）。 */
    get path(): string;
    /** 事务（可重入）：外层 BEGIN IMMEDIATE，内层 SAVEPOINT——嵌套失败只回滚到保存点，外层仍可选择继续或整体回滚。
     *  （ADR-0005 D3：候选落库与个案推进 PROPOSED 必须同事务，而 learningCaseUpdateStatus 自带事务。） */
    private txDepth;
    transaction<T>(action: () => T): T;
    private externalAnchorSink?;
    private pendingExternalAnchors;
    private auditStoreIdValue?;
    /** 装配时发现的锚点面问题（不可读 / 损坏 / 不属于本库 / 被截短或改写）。置位后本进程内全部审计写入
     *  失败关闭，直到重新装配（换新锚点文件或恢复正确的库）；读与校验照常，便于运维取证。 */
    private anchorStartProblem?;
    /** 重设基线自身的追加不受「截短/改写」守卫拦截（它正是对这两种状态的经批准处置）。 */
    private anchorRebaselinePending;
    /** 装配库外锚点写入面（运维提供的受控位置）。未装配 = 只有库内锚点（独立审计指出的缺口仍在）。
     *  有排队中的锚点时不得更换写入面。装配即固化库标识并核对锚点文件：库外第一条记录之前库里就有
     *  storeId，任何一份之后的库副本都带同一标识（否则恢复出的旧副本会被误判为「别的库」）。 */
    setExternalAuditAnchorSink(sink: AuditAnchorSink | undefined): void;
    /** 锚点面状态（装配期核对结果；只读）。部署装配据此决定是否拒绝启动。 */
    auditWitnessState(): {
        configured: boolean;
        problem?: string;
    };
    private assertAuditWritable;
    /** 库标识的只读窥视（校验路径不借机创建标识）。 */
    private peekAuditStoreId;
    /** 库外见证的尾巴：库里记住「在锚点文件写到了第几条、最后一条是什么」。锚点文件被整个清空或换成
     *  空文件时，文件自身的哈希链读回是「零条记录」——没有这份库内记忆，外部见证会被静默关掉而校验照样通过。
     *  元数据缺失 = 从未写出过；元数据损坏 → n=NaN（按不可信处理）。 */
    private readExternalTail;
    private writeExternalTail;
    /** 锚点文件 vs 库内记忆（只读）。调用方保证 sink.list() 已校验文件自身哈希链（损坏即抛）。
     *  foreign：文件里有别的库的记录（文件被挪用，或本库被换成了另一个库）；
     *  truncated：文件比库里记的短（被清空/截短/换了新路径的空文件）；
     *  rewritten：文件不短于库里记的，但第 n 条不是库里记的那条（清空后重长/中段改写），或库内记忆不可读。 */
    private anchorFileState;
    /** 每个库一个不可变标识（首开时生成并固化）：库外锚点记录都带上它，使一份锚点文件无法被
     *  挪去给另一个库背书——库被换成别的库 → storeId 对不上 → 校验失败。 */
    auditStoreId(): string;
    private emitExternalAnchor;
    private flushExternalAnchors;
    /** 在已有事务内落一个锚点（库内一行 + 库外一条）。 */
    private insertAuditAnchor;
    /** H02-01/P0-5a：写时审计链。**读链头与追加在同一事务内**（外层调用已有事务时走 SAVEPOINT），
     *  因此并发写者不会读到同一链头；prev_hash 唯一索引让任何事务外分叉写入直接失败。
     *  首条链式事件 = GENESIS；旧链外历史（迁移前写入、prev_hash NULL 且 ≤ 水位线）在导出时明示，不重签、不伪造。 */
    event(id: string, revision: number, operation: string, details: unknown, tenant?: {
        orgId?: string;
        region?: string;
    }): void;
    /** H02-01/P0-5b：迁移水位线——只有 sequence ≤ 水位线的行允许 prev_hash IS NULL（旧链外历史）。
     *  水位线在库首次以 v13 打开时固化：有链式事件则取首条链式事件之前的 NULL 行上界，否则取当前最大 sequence；
     *  固化后不再重算（否则伪造的 NULL 会被吸收进边界），水位线之后的 NULL 锚点一律判伪造。 */
    private auditLegacyWatermark;
    /** P0-5c：已提交过的最大 sequence（只增）。当前最大 sequence 低于它 = 尾部被删或序号被复用。 */
    private auditHighWater;
    /** 从当前库读出链头（只读）。链头 hash 与导出/锚点同口径：sha256(prev_hash ?? GENESIS | 行字段)。 */
    private readAuditChainHead;
    /** P0-5c：持久锚点（只增）。每次链头被读取或显式记录时追加一行；
     *  锚点一旦记录不会被删除或改写，verifyAuditChain 以最严格锚点判定尾部截断/锚点行改写。 */
    recordAuditAnchor(reason: string): {
        anchorId: number;
        headSequence: number;
        headHash: string | null;
        total: number;
        recordedAt: string;
    };
    /** H02-01：审计链头（最大 sequence 事件的计算 hash；空库返回 null）。P0-5c：读取即追加持久锚点。 */
    auditChainHead(): {
        headSequence: number;
        headHash: string | null;
        total: number;
    };
    /** REG-07：库外锚点比对（只读）。返回库外锚点里库内缺失/不一致的锚点 id，供校验与重设基线共用。 */
    private externalAnchorDiff;
    private externalAnchorProblems;
    /** REG-07：经批准的恢复/回退之后重设基线。把「库外已见证、库内确认不存在」的锚点登记为不再追认
     *  （只增一条 rebaseline 记录，带批准凭据引用与当时库内链头）——截断事实保留在锚点文件里，
     *  后续校验不再把它们当问题。锚点文件曾被清空/截短/改写时同样在此经批准接受其现状（当时的文件条数记入
     *  rebaseline 记录）。没有非空的批准凭据引用不得重设基线；锚点文件不属于本库时不得借重设基线追认。 */
    auditAnchorRebaseline(reason: string, ticket: string): {
        superseded: number[];
        head: {
            headSequence: number;
            headHash: string | null;
            total: number;
        };
        fileEntries: number;
    };
    /** H02-01/P0-5b/P0-5c：从锚点重算写时链（只验不造）。
     *  - 每条 hash 按写者口径自洽重算：sha256(prev_hash ?? GENESIS | 行字段)；
     *  - 只有 sequence ≤ 迁移水位线的 NULL 锚点行算 legacy，水位线之后 NULL → NULL_ANCHOR_AFTER_WATERMARK；
     *  - 当前 headSequence/total 低于任一持久锚点 → TRUNCATED_BELOW_ANCHOR；
     *  - 当前最大 sequence 低于已提交高水位 → TRUNCATED_BELOW_HIGH_WATER（尾部删除/序号复用）；
     *  - 锚点行的重算 hash 与锚点记录不一致 → ANCHOR_HEAD_HASH_MISMATCH；
     *  - REG-07：装配了库外锚点面时逐条比对 → EXTERNAL_ANCHOR_MISSING_IN_DB / EXTERNAL_ANCHOR_MISMATCH /
     *    EXTERNAL_ANCHOR_STORE_MISMATCH / TRUNCATED_BELOW_EXTERNAL_ANCHOR；锚点文件被清空/截短/改写
     *    （靠库内记忆 audit_external_tail 发现）→ EXTERNAL_ANCHOR_FILE_TRUNCATED / EXTERNAL_ANCHOR_FILE_REWRITTEN；
     *    库外不可读或损坏 → EXTERNAL_ANCHOR_UNREADABLE / EXTERNAL_ANCHOR_FILE_BROKEN。 */
    verifyAuditChain(): {
        chainValid: boolean;
        total: number;
        breaks: Array<{
            sequence: number;
            id: string;
            expectedPrevHash: string;
            actualPrevHash: string | null;
        }>;
        problems: string[];
        genesis: string;
        legacyRows: number;
        watermark: number;
        headSequence: number;
        anchor: {
            anchorId: number;
            headSequence: number;
            headHash: string | null;
            total: number;
        } | null;
        external: AuditChainExternalReport;
    };
    /** H02-01/P0-5b：审计导出（只验不造）。逐条给出 prevHash/computedHash/ok；只有水位线以内的
     *  NULL 锚点行才算 legacy（ok），水位线之后的 NULL 一律 ok=false。不改库、不补链。 */
    auditExport(): Array<{
        sequence: number;
        id: string;
        revision: number;
        operation: string;
        details: unknown;
        createdAt: string;
        prevHash: string | null;
        computedHash: string;
        ok: boolean;
        legacy: boolean;
    }>;
    private decode;
    /** 读取修订。v21（STG-08）：给定租户时只在该租户命名空间内取（外加归属不明的旧行，
     *  与 scoped() 的 NULL 旧行可见性同口径），两个租户的同名同修订互不可见。 */
    get(id: string, revision?: number, tenant?: {
        orgId?: string;
        region?: string;
    }): KnowledgeRecord | undefined;
    /** Scope filtering occurs in SQL before bodies are loaded or text searched. */
    scoped(pluginId: string, projectId?: string, tenant?: {
        orgId?: string;
        region?: string;
    }): KnowledgeRecord[];
    /**
     * 审核面（H03-04）：租户可见范围内指定状态的记录（跨插件；只读）。
     * 与 scoped() 的区别：不按插件收窄——审核面是租户级「独立有权评审」视图；
     * NULL 旧行仅在未提供对应过滤值时可见（与 scoped() 同口径，不猜测迁移归属）。
     */
    listByStates(states: readonly State[], tenant?: {
        orgId?: string;
        region?: string;
    }, limit?: number): KnowledgeRecord[];
    /**
     * 覆盖矩阵供数（只读精简行）：指定状态的全部记录，不分页（不受 listByStates 的 500 条上限截断）；
     * 只取展开事实行所需的列，cardMeta 用 json_extract 从 body 内取切片，不整行解码。
     * 租户口径与 listByStates 相同：带归属的行必须一致，NULL 旧行在未提供对应过滤值时可见。
     */
    listStatesLean(states: readonly State[], tenant?: {
        orgId?: string;
        region?: string;
    }): Array<{
        pluginId: string;
        knowledgeId: string;
        revision: number;
        state: State;
        cardMeta: unknown;
    }>;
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
    setState(id: string, revision: number, state: State, details: unknown, tenant?: {
        orgId?: string;
        region?: string;
    }): void;
    supersedeActive(id: string, exceptRevision: number, tenant?: {
        orgId?: string;
        region?: string;
    }): void;
    /** v21（STG-08）：修订行的租户命名空间（org_id,region）。
     *  显式给定（两个分量都给了）时直接用：写入方已知自己盖章的租户。
     *  否则按 (id,revision) 唯一确定；命中多个命名空间 = 该修订在两个租户都存在，此时无租户上下文的
     *  状态/事件写入会误改别人家的行，故失败关闭 KNOWLEDGE_TENANT_AMBIGUOUS，要求调用方带租户。
     *  零命中按旧口径回 'default'（历史上事件/派生行的归属回退，不用于修订行本身）。 */
    private revisionNamespace;
    /** 某修订的全部验证证据（in-process 与 cross-process 两条路径都落在这里或 receipts 表）。
     *  QA P0-7 的重验清除需要「有合格验证证据」而不是「operator 点一下」。 */
    validationsFor(knowledgeId: string, revision: number): Array<{
        id: string;
        digest: string;
        passed: boolean;
        scope: string;
    }>;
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
    /** 同一 (tenant, knowledge, revision, changeKind) 只记一条影响；重复变更事件返回原行，不追加第二条事实。 */
    impactIndexInsert(value: ImpactIndexRow): {
        record: ImpactIndexRow;
        duplicate: boolean;
    };
    /** KNW-26：文控源登记——复用 registry 同口径校验与去重，直接写本库连接（不另开 SQLite 文件）。
     *  换版影响经 impact 交给本 store 的影响索引；未装配时只登记。 */
    registerSource(source: SourceRegistration, actor: string, impact?: SourceChangeImpactSink): SourceRegistrationResult;
    /** KNW-19：通用 taxonomy 写入面（登记/读取/解析）——直接写本库连接，命名空间隔离在 terms.ts。 */
    registerTaxonomyTerm(term: TaxonomyTermInput, actor: string): void;
    listTaxonomyTerms(query: ListTermsQuery): TaxonomyTermView[];
    resolveTaxonomyTerm(query: ResolveTermQuery): TermResolution;
    /** PRJ-05：项目档案人工更正——新修订 + profile_audit 留痕 + 学习信号同事务写入。 */
    applyProfileCorrection(input: ProfileCorrectionInput): ProfileCorrectionResult;
    profileAuditRows(projectId: string, options?: {
        limit?: number;
    }): ProfileAuditRow[];
    /** KNW-26：文控源↔知识记录映射（KNW-20 来源登记的换版接入点）——导入/发布路径登记引用；
     *  换版时 registry.registerSource 按 sourceId 反查受影响 knowledge@revision 再落影响索引。
     *  同一 (knowledge_id, revision, source_id) 幂等 upsert，只更新 source_revision 与登记时刻。 */
    linkKnowledgeSource(input: {
        knowledgeId: string;
        revision: number;
        sourceId: string;
        sourceRevision: number;
    }): void;
    /** 读取引用某来源的全部知识修订（来源换版的影响范围）；调用方负责租户范围判定。 */
    knowledgeLinkedToSource(sourceId: string): Array<{
        knowledgeId: string;
        revision: number;
    }>;
    /** KNW-26：变更事件（套件换版、翻译版本等）落影响索引并发重评请求——与 feedback-ledger.requestRevalidation
     *  写同一张 knowledge_revalidation_requests 表与同一个 REVALIDATION_REQUESTED 事件；库层没有操作者主体，
     *  requestedBy 固定为系统写者标识，不冒充操作者治理动作。影响范围取记录自身的区域/项目，
     *  受影响发布按「仍 CURRENT 且引用同一 knowledge@revision」逐条计算（与撤回同口径）。 */
    recordChangeImpact(input: {
        knowledgeId: string;
        revision: number;
        changeKind: ImpactChangeKind;
        /** 发起变更的系统写者标识：来自服务代码，不来自调用方输入。 */
        actor: string;
        /** 受影响发布的引用修订：缺省取本次修订；翻译版本变更指向被替代的旧修订。 */
        affectedRevision?: number;
    }): boolean;
    /** 影响索引查询：按租户/知识/修订/状态过滤；未给租户时保持全局视图（调用方负责租户范围判定）。 */
    impactIndexList(options?: {
        orgId?: string;
        region?: string;
        knowledgeId?: string;
        revision?: number;
        status?: ImpactIndexStatus;
        limit?: number;
    }): ImpactIndexRow[];
    runUsageUpsert(rows: ReadonlyArray<RunUsageRow>): void;
    runUsageFor(knowledgeId: string, revision: number): RunUsageSummary;
    /** KNW-05：学习预算闸（作用域 = 租户|区域|插件）。表按需自建；CAS 扣减见 learning-budget-schema.ts。 */
    learningBudgetGate(scopeId: string, totalCases: number, capPct?: number): LearningBudgetGate;
    /** KNW-13：一条知识使用事实入账（幂等：fact_id 主键 + 自然键唯一索引，重复写返回 false）。 */
    usageFactRecord(fact: UsageFact): boolean;
    /** KNW-13：按 Run 读回使用事实（只读，含缺观测的未知事实）。 */
    usageFactsFor(runId: string): UsageFact[];
    /** KNW-23：检索调用事实入账（幂等：同 call_id 重复写返回 false）。 */
    retrievalCallRecord(call: RetrievalCallRow): boolean;
    /** KNW-23：按 Run 读回检索调用账（query/filters/版本/绑定/命中/装入）。 */
    retrievalCallsFor(runId: string): RetrievalCallRow[];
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
    validationTaskInsert(value: ValidationTaskRow): boolean;
    validationTask(taskId: string): ValidationTaskRow | undefined;
    validationTaskByKey(idempotencyKey: string): ValidationTaskRow | undefined;
    validationTaskClaim(executorId: string, now: string, leaseExpiresAt: string): ValidationTaskRow | undefined;
    validationTaskUpdateLease(taskId: string, executorId: string, epoch: number, leaseExpiresAt: string, updatedAt: string): boolean;
    validationTaskComplete(taskId: string, executorId: string, epoch: number, requestId: string, outcome: string, detail: unknown, updatedAt: string): boolean;
    validationTaskRetry(taskId: string, executorId: string, epoch: number, nextAttemptAt: string, reason: string, dead: boolean, updatedAt: string): boolean;
    validationTasks(limit?: number): ValidationTaskRow[];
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
    /** 引用台账：同一 (tenant, Run, 修订) 的引用幂等。 */
    recordCitation(value: CitationRecord, tenant?: {
        orgId?: string;
        region?: string;
    }): 'new' | 'existing';
    citationsForRun(runId: string, tenant?: {
        orgId?: string;
        region?: string;
    }): CitationRecord[];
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
    /** U-05：按候选 knowledgeId 反查来源个案（提案 JSON 内的绑定，无新列/新 schema 版本）。 */
    learningCaseByKnowledgeId(knowledgeId: string): LearningCaseRecord | undefined;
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
    learningCaseProjectStats(tenant: {
        orgId?: string;
        region?: string;
    }, pluginId: string, status?: LearningCaseStatus, projectId?: string): Array<{
        projectId: string;
        total: number;
        pending: number;
    }>;
    /** 旧 `dvp_templates`（asset BLOB）→ 通用资产引用 + 资产文件。幂等；旧表只读保留。 */
    private migrateLegacyTemplates;
    private writeAsset;
    private readAsset;
    templateInsert(record: Omit<TemplateRegistryRecord, 'version' | 'pinned' | 'orgId' | 'region'> & {
        orgId: string;
        region: string;
        asset: Buffer;
    }): {
        version: number;
        duplicate: boolean;
    };
    private assetVersionRow;
    templateByDigest(tenant: {
        orgId?: string;
        region?: string;
    }, pluginId: string, sha256: string): (TemplateRegistryRecord & {
        asset: Buffer;
    }) | undefined;
    templateGetVersion(tenant: {
        orgId?: string;
        region?: string;
    }, pluginId: string, version: number): (TemplateRegistryRecord & {
        asset: Buffer;
    }) | undefined;
    /** 解析生效版本：有 pin 用 pin（pin 指向的版本被删/不存在时回退最新并如实返回 pinnedVersion），否则最新版。 */
    templateResolveLatest(tenant: {
        orgId?: string;
        region?: string;
    }, pluginId: string): {
        record: TemplateRegistryRecord & {
            asset: Buffer;
        };
        pinnedVersion: number | null;
    } | undefined;
    templateList(tenant: {
        orgId?: string;
        region?: string;
    }, pluginId: string): TemplateRegistrySummary[];
    templateSetPin(tenant: {
        orgId?: string;
        region?: string;
    }, pluginId: string, version: number | null): void;
    releaseInsert(record: KnowledgeReleaseRecord): void;
    /** QA P0-4：把阶段推进持久化，并与库内当前阶段比对（调用方的 from 只是「它以为的当前阶段」）。 */
    releaseSetStage(releaseId: string, from: string, to: string): boolean;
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
    /** 撤回：发布置 WITHDRAWN，条目逐条入台账（先阻止新取用，T06/§5 release.withdraw）；
     *  同一事务内写 KNW-28 墓碑，记录水位、在途阻断（发布条目清单）与接收者。 */
    releaseWithdraw(releaseId: string, entries: KnowledgeReleaseEntry[], reason: string, code?: RevocationCode): void;
    /** FAL-10：区域撤回台账与可信水位现状（读侧守卫用；只读）。 */
    regionRevocationState(orgId: string, region: string): RegionWatermarkState;
    /** FAL-10：登记区域可信撤回水位（只升不降）。 */
    regionWatermarkRecord(orgId: string, region: string, watermark: number, recordedAt: string): {
        watermark: number;
        raised: boolean;
    };
    /** KNW-28：撤回墓碑查询；不传 releaseId 时返回全部（按撤回时间倒序）。 */
    releaseTombstones(releaseId?: string): ReleaseTombstoneRow[];
    /** KNW-30：分诊决定登记（UPSERT）——同一 caseId 重复登记覆盖为最新决定；created_at 保留首次落库时刻。 */
    triageDecisionUpsert(record: TriageDecisionRow): void;
    /** KNW-30：按个案读分诊决定；无记录时返回 undefined（调用方保持既有行为，不猜）。 */
    triageDecisionGet(caseId: string): TriageDecisionRow | undefined;
    /** 撤回台账查询：任何发布撤回过该 (knowledgeId, revision) 即失效——同一记录在同一租户内是同一事实。 */
    releaseWithdrawal(knowledgeId: string, revision: number): {
        releaseId: string;
        reason: string;
        code: RevocationCode;
    } | undefined;
    /** KA16：事务一致备份到新文件（SQLite VACUUM INTO），不修改源库。 */
    backup(targetPath: string): void;
    /** 项目档案确认（PRJ-07）：转发 confirmProfile——规则校验与 confirm 审计同一事务。 */
    confirmProjectProfile(input: ProfileConfirmInput): ProfileRevisionRecord;
    /** 检索用档案（PRJ-07）：转发 resolveRetrievalProfile——最新 confirmed 修订，无则最新 draft。 */
    profileForRetrieval(projectId: string): RetrievalProfile | undefined;
}
export {};
