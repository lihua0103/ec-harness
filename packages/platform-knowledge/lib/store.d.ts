import { type KnowledgeDraft, type KnowledgeRecord } from './schema.js';
import type { TriageCategory } from './triage/learning-triage.js';
import type { CorrectionCode, RevocationCode } from './feedback.js';
import { PgKnowledgeStore } from './pg/pg-knowledge-store.js';
export { AUDIT_GENESIS, auditEventHash } from './pg/audit-hash.js';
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
/** 知识存储门面：SQLite 文件口已整体退役，`constructor(path)` 的字符串路径按命名契约派生 PostgreSQL
 *  库名（见 pg/bootstrap.ts deriveKnowledgePgDatabase 的契约注释），方法面全部继承自 PgKnowledgeStore；
 *  `path` getter 仍返回构造时的原始路径字符串（service.storePath 透传与 authority-store 用例按它比对）。
 *  `:memory:`（或以 ':memory:' 结尾）映射为「每次构造一个随机临时库」；门面不自动 drop 任何库。 */
export declare class KnowledgeStore extends PgKnowledgeStore {
    /** 构造时收到的原始路径（store.path 合同不变：原样读回）。 */
    private readonly namespacePath;
    constructor(path: string);
    /** 库标识：返回构造时的原始路径字符串；派生的 PG 库名是内部实现细节。 */
    get path(): string;
}
