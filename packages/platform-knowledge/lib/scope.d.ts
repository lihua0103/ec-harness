/** M1-01：服务端授权范围。
 *  可信主体验证后由平台装配方给出声明式范围（插件、组织、区域、允许项目、语料前缀）；
 *  调用方（模型工具参数、插件）只能在声明内收窄查询，永远不能改写插件身份/租户/区域或跨项目读取。
 *  任何越界都显式拒绝，不做静默回落。 */
import { KnowledgeService, type SearchOptions } from './service.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import type { KnowledgeSnapshot } from './snapshot-readonly.js';
import { type KnowledgeContext, type KnowledgeRecord } from './schema.js';
import type { ValidationRequest } from './validation-protocol.js';
export interface KnowledgeScopeDeclaration {
    pluginId: string;
    orgId?: string;
    region?: string;
    /** 允许的项目集合；与 allProjects 二选一。 */
    projectIds?: readonly string[];
    allProjects?: boolean;
    locale?: string;
    /** 语料入口约束：只有这些前缀下的文档可检索。未声明则语料检索整体拒绝。 */
    corpusDocPrefixes?: readonly string[];
}
export interface ScopeRequest {
    pluginId?: string;
    orgId?: string;
    region?: string;
    projectId?: string;
    scenario?: string;
    edc?: string;
    locale?: string;
}
export declare class KnowledgeScopeError extends Error {
    readonly code: string;
    constructor(code: string);
}
export declare function validateScopeDeclaration(declaration: KnowledgeScopeDeclaration): void;
/** 从可信声明与调用方请求派生检索上下文；请求只能收窄。 */
export declare function deriveContext(declaration: KnowledgeScopeDeclaration, request?: ScopeRequest): KnowledgeContext;
/** 快照必须属于同一授权范围：换插件/租户/区域或越界项目一律拒绝。 */
export declare function assertSnapshotInScope(declaration: KnowledgeScopeDeclaration, snapshot: KnowledgeSnapshot): void;
/** 绑定一个声明范围的轻量门面：所有读写都先派生可信上下文再进入服务。 */
export declare class KnowledgeScopeBoundary {
    private readonly service;
    readonly declaration: KnowledgeScopeDeclaration;
    constructor(service: KnowledgeService, declaration: KnowledgeScopeDeclaration);
    context(request?: ScopeRequest): KnowledgeContext;
    search(request: ScopeRequest, options?: SearchOptions): {
        degraded?: import("./service.js").HybridDegradedEntry[] | undefined;
        hybrid?: Record<string, unknown> | undefined;
        roleFilter?: {} | null | undefined;
        pendingEvidence?: {} | null | undefined;
        applicabilityUnknown?: {} | null | undefined;
        excludedReasons?: {} | null | undefined;
        items: KnowledgeRecord[];
        total: number;
        nextOffset: number | null;
        resultDigest: string;
        searchMode: "FTS5_TRIGRAM" | "HYBRID_RRF_PGVECTOR" | "HYBRID_RRF_APP_COSINE";
        matched: number | null;
        narrowedTotal: number | null;
        ranking: string;
        reason?: "FILTERS_EXCLUDED_ALL" | undefined;
        profileBasis?: {
            revision: number;
            status: "draft" | "confirmed";
            pendingRevision?: number;
        } | undefined;
        excludedTruncated?: boolean | undefined;
        narrowedOut?: number | undefined;
        truncated?: boolean | undefined;
        offset: number;
    } | {
        reason?: "FILTERS_EXCLUDED_ALL" | "NO_RECORD_IN_SCOPE" | undefined;
        matched: number;
        ranking: "topics-only";
        roleFilter?: import("./applicability/role-narrowing.ts").RoleFilterMeta | undefined;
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
        applicabilityUnknown?: Pick<import("./applicability/profile-narrowing.ts").ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
        items: (KnowledgeRecord & {
            revalidationPending?: true;
        } & {
            currencyUnknown?: true;
        } & {
            applicabilityUnknown?: true;
        } & {
            sourceCount?: 0;
            redacted?: true;
        })[];
        total: number;
        offset: number;
        nextOffset: number | null;
        resultDigest: string;
        searchMode: "SCOPED_UNICODE_SUBSTRING";
        excludedReasons: Pick<import("./applicability/profile-narrowing.ts").ApplicabilityExclusion, "knowledgeId" | "revision" | "reason">[];
    };
    /** 语义检索入口（2026-12-27）：调用方已向量化的查询直接带入词法+向量融合；否则由服务向量化。
     *  未装配 embedding 时与 search() 逐字段一致。 */
    searchAdaptive(request: ScopeRequest, options?: SearchOptions, queryEmbedding?: number[]): Promise<{
        degraded?: import("./service.js").HybridDegradedEntry[] | undefined;
        hybrid?: Record<string, unknown> | undefined;
        roleFilter?: {} | null | undefined;
        pendingEvidence?: {} | null | undefined;
        applicabilityUnknown?: {} | null | undefined;
        excludedReasons?: {} | null | undefined;
        items: KnowledgeRecord[];
        total: number;
        nextOffset: number | null;
        resultDigest: string;
        searchMode: "FTS5_TRIGRAM" | "HYBRID_RRF_PGVECTOR" | "HYBRID_RRF_APP_COSINE";
        matched: number | null;
        narrowedTotal: number | null;
        ranking: string;
        reason?: "FILTERS_EXCLUDED_ALL" | undefined;
        profileBasis?: {
            revision: number;
            status: "draft" | "confirmed";
            pendingRevision?: number;
        } | undefined;
        excludedTruncated?: boolean | undefined;
        narrowedOut?: number | undefined;
        truncated?: boolean | undefined;
        offset: number;
    } | {
        reason?: "FILTERS_EXCLUDED_ALL" | "NO_RECORD_IN_SCOPE" | undefined;
        matched: number;
        ranking: "topics-only";
        roleFilter?: import("./applicability/role-narrowing.ts").RoleFilterMeta | undefined;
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
        applicabilityUnknown?: Pick<import("./applicability/profile-narrowing.ts").ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
        items: (KnowledgeRecord & {
            revalidationPending?: true;
        } & {
            currencyUnknown?: true;
        } & {
            applicabilityUnknown?: true;
        } & {
            sourceCount?: 0;
            redacted?: true;
        })[];
        total: number;
        offset: number;
        nextOffset: number | null;
        resultDigest: string;
        searchMode: "SCOPED_UNICODE_SUBSTRING";
        excludedReasons: Pick<import("./applicability/profile-narrowing.ts").ApplicabilityExclusion, "knowledgeId" | "revision" | "reason">[];
    }>;
    searchPinned(request: ScopeRequest, snapshot: KnowledgeSnapshot, options?: SearchOptions): {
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
        semanticMatched?: string[] | undefined;
        roleFilter?: import("./applicability/role-narrowing.ts").RoleFilterMeta | undefined;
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
        applicabilityUnknown?: Pick<import("./applicability/profile-narrowing.ts").ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
        items: (KnowledgeRecord & {
            currencyUnknown?: true;
        } & {
            applicabilityUnknown?: true;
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
    };
    /** 服务端按 runRef 还原绑定快照（解析器由控制面装配注入，§5：不信任客户端自带快照）。 */
    searchPinnedForRun(request: ScopeRequest, runId: string, options?: SearchOptions): {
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
        semanticMatched?: string[] | undefined;
        roleFilter?: import("./applicability/role-narrowing.ts").RoleFilterMeta | undefined;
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
        applicabilityUnknown?: Pick<import("./applicability/profile-narrowing.ts").ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
        items: (KnowledgeRecord & {
            currencyUnknown?: true;
        } & {
            applicabilityUnknown?: true;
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
    };
    get(request: ScopeRequest, knowledgeId: string, revision?: number): KnowledgeRecord;
    events(request: ScopeRequest, knowledgeId: string, offset?: number, limit?: number): {
        items: ReturnType<import("./store.ts").KnowledgeStore["recentEvents"]>;
        total: number;
        offset: number;
    };
    /** V2.1 统一学习捕获（插件知识沉淀工具后端）：边界只做插件/作用域上下文派生与形状校验，
     *  写入统一知识库由服务层完成。 */
    unifiedCaptureSafeAbstract(request: ScopeRequest, input: Parameters<KnowledgeService['unifiedCaptureSafeAbstract']>[1], proposedBy?: string, expectedSourceRunId?: string): import("./safety.ts").SafeCaptureResult;
    /** D29 legacy 收口：门面不提供"无主体即激活"的通道。激活必须由带 Principal 的调用方发起，
     *  服务层再按 kind 收口（仅 validator 可激活）；工具面固定以 agent 主体调用并因此被拒。 */
    validate(request: ScopeRequest, knowledgeId: string, revision: number, validatorId: string, principal: KnowledgePrincipal): Promise<{
        state: import("./schema.js").State;
        candidateId: string;
        executorId: string;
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
        results: (import("./validation-protocol.js").ValidationResult | {
            id: string;
            group: import("./schema.js").CaseGroup;
            passed: false;
            error: string;
        })[];
        recordedAt: string;
        revalidationRequestId?: string | undefined;
        id: `${string}-${string}-${string}-${string}-${string}`;
    }>;
    createValidationRequestFor(request: ScopeRequest, knowledgeId: string, revision: number, validatorId: string, actor: string, executionEpoch?: number): ValidationRequest;
    checkSnapshotImpact(request: ScopeRequest, snapshot: {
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
    snapshot(request: ScopeRequest, runId: string): {
        context: KnowledgeContext;
        records: import("./evidence.ts").KnowledgeRef[];
        snapshotDigest: string;
    };
    readSnapshot(request: ScopeRequest, runId: string): unknown;
    cite(request: ScopeRequest, runId: string, snapshot: KnowledgeSnapshot, refs: ReadonlyArray<Parameters<KnowledgeService['cite']>[3][number]>): {
        recorded: import("./evidence.ts").KnowledgeRef[];
        existing: import("./evidence.ts").KnowledgeRef[];
        rejected: Array<{
            knowledgeId: string;
            revision: number;
            reason: string;
        }>;
    };
    /** 语料入口同样受约束：未声明前缀即拒绝，不做全库检索。 */
    searchCorpus(options: {
        query: string;
        offset?: number;
        limit?: number;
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
}
