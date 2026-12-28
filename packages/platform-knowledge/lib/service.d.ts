/** 模板母本解码上限（32MB）与 base64 上行字符上限。
 *  HTTP 路由体上限必须覆盖 base64 膨胀（约 4/3）与 JSON 包装；两处常量同源，避免 413 早于业务校验。 */
export declare const TEMPLATE_MAX_ASSET_BYTES = 32000000;
export declare const TEMPLATE_MAX_BASE64_CHARS = 43000000;
import { type SafeSeed, type SafetyChecker, type SafeCaptureInput, type SafeCaptureResult, type CardScenarioFamily } from './safety.js';
import { type HygieneChecker } from './hygiene.js';
import { KnowledgeStore } from './store.js';
import { type CorrectionDeliveryAck } from './feedback/correction-delivery.js';
import type { AuditAnchorSink, CitationRecord, ImpactChangeKind, ReceiptRecord, RevalidationRequestRow, RunKnowledgeOutcome, RunUsageRow, RunUsageSummary, RunRuleUsageRow, TemplateRegistryRecord, TemplateRegistrySummary, ValidationRequestRow, ValidationTaskRow } from './store.js';
import type { CorpusChunk } from './corpus.js';
import type { ConsumptionStore } from './consumption/consumption-store.js';
import { type KnowledgeSnapshot, type ReadOnlySnapshot } from './snapshot-readonly.js';
import type { PgKnowledgeConn } from './pg/store/connection.js';
import { type RunInputManifest } from './retrieval.js';
import { type ContextBudget } from './context-assembly.js';
import { type BindInput, type KnowledgeBind, type ReadPinnedInput, type RevalidateResult, type RunBindingResolution } from './binding.js';
import { KnowledgeAgentRegistry } from './manifest.js';
import { UnifiedKnowledgeRuntime, type UnifiedRuntimeOptions } from './unified/runtime.js';
import { type UnifiedPluginSearchOptions } from './unified/plugin-adapter.js';
import { type LegacyMigrationReport, type LegacyScopeApproval } from './unified/migration.js';
import { type PracticeBrief } from './unified/practice-brief.js';
import type { KnowledgeEvidence, KnowledgeRef } from './evidence.js';
import { type ProjectProfile } from './profile/project-profile.js';
import { type ApplicabilityExclusion, type ApplicabilityUnknown } from './applicability/profile-narrowing.js';
import { type EmbeddingProvider, type HybridSearchConfigInput, type RerankProvider } from './embedding/index.js';
import { type EdcAdapter, type EdcAdapterRegistry } from './applicability/edc-adapter.js';
import type { EdcApplicabilityCard } from './applicability/edc-narrowing.js';
import { type AuthorityEscalation } from './authority/escalation.js';
import type { RetrievalProfile } from './profile/confirm.js';
import { type PersonalDraftRecord, type PersonalSettingRecord, type PreferenceRef } from './preferences.js';
import { type KnowledgeReleaseEntry, type KnowledgeReleasePointer, type KnowledgeReleaseRecord } from './learning.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import { type FeedbackInput, type FeedbackKind, type FeedbackRecord, type LearningFlagCode, type RevocationCode } from './feedback.js';
import { type ValidationReceipt, type ValidationReceiptV2, type ValidationRequest, type ValidationRequestV2 } from './validation-protocol.js';
import { type ApprovedSuiteRecord } from './validation/suite-catalogue.js';
import { type DraftedSuite } from './validation/suite-drafting.js';
import { type KnowledgeContext, type KnowledgeDraft, type KnowledgeRecord, type PluginContribution, type State, type ValidationSuite } from './schema.js';
import * as releaseModule from './release.js';
import { type UsageFact } from './usage/usage-facts.js';
import { type RetrievalCallRow } from './retrieval/retrieval-call-ledger.js';
import { type ReadableVerdict } from './i18n/translation-freshness.js';
import { type RegionWatermarkState } from './revocation/watermark.js';
import * as validationTaskModule from './validation-task.js';
import * as scopePromotionModule from './scope-promotion/promote.js';
import * as businessDecisionModule from './consumption/business-decision.js';
import type * as businessOwnerModule from './consumption/business-owners.js';
import { type SourceRegistration, type SourceRegistrationResult } from './sources/registry.js';
import { type RunCitationFact, type ValidationEvidence } from './read-facts/citation-facts.js';
import { type CoverageFact } from './read-facts/coverage-facts.js';
import { type CrossRegionAdmissionPort } from './residency/admission-port.js';
import type { CrossRegionConsumptionRequest } from './residency/cross-region-barrier.js';
import type { KnowledgeForm } from './consumption/form-promotion.js';
import type { ListTermsQuery, ResolveTermQuery, TaxonomyTermInput, TaxonomyTermView, TermResolution } from './taxonomy/terms.js';
import type { ProfileCorrectionInput, ProfileCorrectionResult } from './profile/correction.js';
import type { ProfileImpactRecorder, ProfileRegistrationInput, ProfileRegistrationResult } from './profile/register.js';
export interface SearchOptions {
    query?: string;
    topics?: string[];
    states?: State[];
    /** 岗位维度过滤（Phase 0 role 贯通）：声明 roles 的记录不匹配时排除并记 ROLE_NOT_APPLICABLE；
     *  未声明 roles 的记录视为全岗位适用；候选池无任何 roles 声明时显式降级不过滤并标记
     *  roleFilter.degraded = 'ROLE_DIMENSION_NOT_COVERED'（结果元数据，测试固化）。 */
    roleId?: string;
    /** A retrieval facet within the bound records. It does not participate in identity or visibility. */
    scenarioFamilies?: readonly CardScenarioFamily[];
    /** 项目档案（PRJ-01/03/06）：在场即以档案置信度决定 EDC 收窄口径——低置信按项目族未知（只走显式通配）；
     *  不做项目相似度检索，携带相似度键的选项被拒。 */
    profile?: ProjectProfile;
    /** 检索视角主体种类（KNW-21）：缺省按最小可见 'agent'（排除项只给原因码）；operator/validator/service
     *  另见权威摘要与待补证字段。只影响披露粒度，不改变身份边界或排序。 */
    viewerKind?: KnowledgePrincipal['kind'];
    /** 业务法域（KNW-21，调用方声明）：缺省视为未知——涉法域权威条件进待补证，不猜测。 */
    jurisdiction?: string;
    offset?: number;
    limit?: number;
    /** KNW-23：固定读的上下文预算（只在 searchPinned / searchPinnedForRun / readPinned 生效）；
     *  缺省不装配预算清单，保持既有返回形状。 */
    budget?: ContextBudget;
    /** KNW-13：运行范围维度（场景/EDC 族/用途）。给出即随检索与装入事实入账；缺省按 UNKNOWN，
     *  不由服务按默认值补齐。 */
    scope?: {
        scenarioId?: string;
        edcFamily?: string;
        purpose?: string;
    };
    /** Phase 1 混合检索：查询向量（预嵌入）。同步 search() 无法 await HTTP provider——调用方
     *  预嵌入传入时走向量通道；缺失时如实词法 + DEGRADED（见 KnowledgeService.searchHybrid）。 */
    queryEmbedding?: number[];
}
/** ===== 混合检索装配与运行时形状（KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1 / D2 / D5 / QA-5）===== */
export interface HybridSearchAssembly {
    /** knowledge 配置段（hybridSearch/embedding/rerank 三键，默认关闭，env 覆盖）。 */
    config?: HybridSearchConfigInput;
    /** 配置解析环境（缺省 process.env）；注入供测试。 */
    env?: Record<string, string | undefined>;
    /** 注入 provider（测试 stub / 装配方复用）；缺省按 config 构造 HTTP provider（隐私门禁失败关闭）。 */
    embeddingProvider?: EmbeddingProvider;
    rerankProvider?: RerankProvider;
    /** pgvector 探测结果注入；缺省首次检索时经 store 探测（无探测口 = 无扩展 → 应用层余弦退路）。 */
    pgvectorAvailable?: boolean;
    /** RRF 常数 k（默认 60，可配置）。 */
    rrfK?: number;
    /** 应用层余弦候选装载上限（防全表拉取；候选先按租户过滤再算相似度）。 */
    candidateCap?: number;
    /** 评测基线（fixtures/knowledge/knowledge-recall-baseline-*.json 内容）：缺失/不达门禁 → 拒绝启用（QA-5 fail-closed）。 */
    evalBaseline?: unknown;
    /** golden 文件 sha256 预期值（基线与 golden 错版防护）。 */
    expectedGoldenSha256?: string;
    /** 固定快照语义命中的相似度下限（0..1）；缺省 HYBRID_DEFAULT_SEMANTIC_MIN_SCORE，部署可调。 */
    semanticMinScore?: number;
}
export interface HybridDegradedEntry {
    channel: 'vector' | 'rerank' | 'embedding' | 'fusion';
    reason: string;
}
interface HybridRuntime {
    mode: 'lexical-only' | 'hybrid-pgvector' | 'hybrid-app-cosine';
    rrfK: number;
    candidateCap: number;
    embedding?: EmbeddingProvider;
    embeddingModel?: {
        modelId: string;
        dim: number;
        version: string;
    };
    rerank?: RerankProvider;
    degraded: HybridDegradedEntry[];
    capabilityNames: string[];
    gateRefusal?: string;
    pgvectorOverride?: boolean;
    semanticMinScore?: number;
}
export interface HybridAug {
    searchMode: 'FTS5_TRIGRAM' | 'HYBRID_RRF_PGVECTOR' | 'HYBRID_RRF_APP_COSINE';
    items: KnowledgeRecord[];
    total: number;
    /** EL-08F4：收窄后准确命中数（未知为 null；未收窄为原始 total）。 */
    narrowedTotal?: number | null;
    /** EL-08F5M：真实匹配总数（与最终 narrowedTotal 同源；同池词法降级复用 narrowedTotal，融合不可证实为 null）。 */
    matched?: number | null;
    nextOffset: number | null;
    resultDigest: string;
    ranking: string;
    hybrid?: Record<string, unknown>;
    degraded: HybridDegradedEntry[];
    excludedReasons?: unknown;
    applicabilityUnknown?: unknown;
    pendingEvidence?: unknown;
    roleFilter?: unknown;
}
/** 装配期解析（纯配置，无 I/O）：flag off → undefined（search() 行为与现状完全一致，不加任何元数据）；
 *  评测门禁不通过 → lexical-only + DEGRADED（fail-closed，绝不静默放行向量通道，QA-5）；
 *  embedding 未装配/不可用 → lexical-only + DEGRADED（词法永远保留）。 */
export declare function resolveHybridRuntime(input: HybridSearchAssembly): HybridRuntime | undefined;
export declare function isRetryableStorageError(error: unknown): boolean;
export interface KnowledgeStoreLike {
    /** 受控宿主的同步事务入口。未装配原生 PG 连接时不可进入多租户学习执行域。 */
    getConnection?(): PgKnowledgeConn;
    /** 库定位（快照公式与只读绑定口共用）：SQLite 为库文件路径，PG 为不含凭据的连接标识。 */
    readonly path: string;
    readonly ftsEnabled: boolean;
    readonly chunksFtsEnabled: boolean;
    readonly businessOwners: businessOwnerModule.BusinessOwnerBindingStore;
    readonly consumption: ConsumptionStore;
    transaction<T>(action: () => T): T;
    close(): void;
    backup(targetPath: string): void;
    get(id: string, revision?: number, tenant?: {
        orgId?: string;
        region?: string;
    }): KnowledgeRecord | undefined;
    insert(value: KnowledgeDraft, expectedRevision: number): KnowledgeRecord;
    setState(id: string, revision: number, state: State, details: unknown, tenant?: {
        orgId?: string;
        region?: string;
    }): void;
    event(id: string, revision: number, operation: string, details: unknown, tenant?: {
        orgId?: string;
        region?: string;
    }): void;
    countEvents(id: string): number;
    recentEvents(id: string, offset: number, limit: number, namespace?: {
        orgId: string;
        region: string;
    }): Array<{
        sequence: number;
        id: string;
        revision: number;
        operation: string;
        details: unknown;
        createdAt: string;
    }>;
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
        external: {
            configured: boolean;
            entries: number;
            live: number;
            missing: number[];
            mismatched: number[];
            superseded: number[];
            problems: string[];
        };
    };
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
    auditWitnessState(): {
        configured: boolean;
        problem?: string;
    };
    auditChainHead(): {
        headSequence: number;
        headHash: string | null;
        total: number;
    };
    recordAuditAnchor(reason: string): {
        anchorId: number;
        headSequence: number;
        headHash: string | null;
        total: number;
        recordedAt: string;
        reason: string;
    };
    auditAnchorRebaseline(reason: string, ticket: string): {
        superseded: number[];
        head: {
            headSequence: number;
            headHash: string | null;
            total: number;
        };
        fileEntries: number;
    };
    setExternalAuditAnchorSink(sink: AuditAnchorSink | undefined): void;
    saveSnapshot(id: string, body: unknown): void;
    optionalSnapshot(id: string): unknown | undefined;
    snapshot(id: string): unknown;
    searchChunksFts(match: string, offset: number, limit: number, docPrefixes?: readonly string[]): {
        items: Array<Record<string, unknown>>;
        total: number;
    };
    searchChunksLike(terms: readonly string[], offset: number, limit: number, docPrefixes?: readonly string[]): {
        items: Array<Record<string, unknown>>;
        total: number;
    };
    replaceDocChunks(docPath: string, docDigest: string, chunks: ReadonlyArray<CorpusChunk>): {
        docPath: string;
        docDigest: string;
        chunks: number;
    };
    corpusDocState(docPath: string): {
        docDigest: string;
        chunks: number;
    } | undefined;
    pgvectorAvailable?(): boolean;
    loadChunkEmbeddings?(filters: {
        orgId: string;
        region: string;
        modelId: string;
        modelVersion: string;
        candidateCap: number;
    }): Array<{
        chunkId: number;
        orgId: string;
        region: string;
        knowledgeId: string;
        revision: number;
        modelId: string;
        dim: number;
        modelVersion: string;
        contentSha256: string;
        contextText: string;
        vector: number[];
    }>;
    searchChunkEmbeddingsPgvector?(queryVector: readonly number[], filters: {
        orgId: string;
        region: string;
        modelId: string;
        modelVersion: string;
        topK: number;
    }): Array<{
        chunkId: number;
        orgId: string;
        region: string;
        knowledgeId: string;
        revision: number;
        modelId: string;
        dim: number;
        modelVersion: string;
        contentSha256: string;
        contextText: string;
        vector: number[];
    }>;
    upsertChunkEmbeddings?(rows: ReadonlyArray<{
        chunkId: number;
        orgId: string;
        region: string;
        knowledgeId: string;
        revision: number;
        modelId: string;
        dim: number;
        modelVersion: string;
        contentSha256: string;
        contextText: string;
        vector: readonly number[];
    }>): {
        written: number;
    };
    docChunksForEmbedding?(docPath: string): Array<{
        chunkId: number;
        body: string;
        contextText: string | null;
        embeddingText: string;
    }>;
    upsertRecordEmbeddings?(rows: ReadonlyArray<{
        orgId: string;
        region: string;
        knowledgeId: string;
        revision: number;
        modelId: string;
        dim: number;
        modelVersion: string;
        contentSha256: string;
        text: string;
        vector: readonly number[];
    }>): {
        written: number;
    };
    recordsForEmbeddingRefs?(refs: ReadonlyArray<{
        knowledgeId: string;
        revision: number;
        orgId: string;
        region: string;
    }>, options: {
        states: readonly State[];
        pluginId: string;
        projectId?: string;
        orgId?: string;
        region?: string;
    }): KnowledgeRecord[];
    feedbackCounts(knowledgeId: string, revision: number, namespace?: {
        orgId: string;
        region: string;
    }): Record<FeedbackKind, number>;
    recordCitation(value: CitationRecord, tenant?: {
        orgId?: string;
        region?: string;
    }): 'new' | 'existing';
    citationsForRun(runId: string, tenant?: {
        orgId?: string;
        region?: string;
    }): CitationRecord[];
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
    validationsFor(knowledgeId: string, revision: number, namespace?: {
        orgId: string;
        region: string;
    }): ValidationEvidence[];
    receiptsFor(knowledgeId: string, revision?: number, namespace?: {
        orgId: string;
        region: string;
    }): ReceiptRecord[];
    validationRequest(requestId: string): ValidationRequestRow | undefined;
    validationTasks(limit?: number): ValidationTaskRow[];
    releaseGet(releaseId: string): KnowledgeReleaseRecord | undefined;
    releasePointer(pluginId: string, tenant: {
        orgId?: string;
        region?: string;
    }): KnowledgeReleasePointer | undefined;
    releaseSetStage(releaseId: string, from: string, to: string): boolean;
    releaseWithdrawal(knowledgeId: string, revision: number, tenant?: {
        orgId?: string;
        region?: string;
    }): {
        releaseId: string;
        reason: string;
        code: RevocationCode;
    } | undefined;
    linkKnowledgeSource(input: {
        knowledgeId: string;
        revision: number;
        sourceId: string;
        sourceRevision: number;
    }): void;
    knowledgeLinkedToSource(sourceId: string): Array<{
        knowledgeId: string;
        revision: number;
    }>;
    recordChangeImpact(input: {
        knowledgeId: string;
        revision: number;
        changeKind: ImpactChangeKind;
        /** 发起变更的系统写者标识：来自服务代码，不来自调用方输入。 */
        actor: string;
        /** 受影响发布的引用修订：缺省取本次修订；翻译版本变更指向被替代的旧修订。 */
        affectedRevision?: number;
    }): boolean;
    nextBindingEpoch(releaseVersion: number): number;
    revalidationOpenTargets(keys: ReadonlyArray<{
        knowledgeId: string;
        revision: number;
    }>): Set<string>;
    usageFactRecord(fact: UsageFact): boolean;
    usageFactsFor(runId: string): UsageFact[];
    retrievalCallRecord(call: RetrievalCallRow, tenant?: {
        orgId?: string;
        region?: string;
    }): boolean;
    retrievalCallsFor(runId: string, tenant?: {
        orgId?: string;
        region?: string;
    }): RetrievalCallRow[];
    regionRevocationState(orgId: string, region: string): RegionWatermarkState;
    regionWatermarkRecord(orgId: string, region: string, watermark: number, recordedAt: string): {
        watermark: number;
        raised: boolean;
    };
    runUsageUpsert(rows: ReadonlyArray<RunUsageRow>): void;
    runUsageFor(knowledgeId: string, revision: number): RunUsageSummary;
    runRuleUsageUpsert(rows: ReadonlyArray<RunRuleUsageRow>): void;
    runRuleUsageFor(runId: string): RunRuleUsageRow[];
    seedImport(pluginId: string, version: string, hash: string): 'new' | 'existing';
    seedState(pluginId: string, knowledgeId: string): {
        digest: string;
        packageVersion: string;
    } | undefined;
    setSeedState(pluginId: string, knowledgeId: string, digest: string, packageVersion: string): void;
    templateInsert(record: Omit<TemplateRegistryRecord, 'version' | 'pinned' | 'orgId' | 'region'> & {
        orgId: string;
        region: string;
        asset: Buffer;
    }): {
        version: number;
        duplicate: boolean;
    };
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
    templateByDigest(tenant: {
        orgId?: string;
        region?: string;
    }, pluginId: string, sha256: string): (TemplateRegistryRecord & {
        asset: Buffer;
    }) | undefined;
    templateSetPin(tenant: {
        orgId?: string;
        region?: string;
    }, pluginId: string, version: number | null): void;
    profileForRetrieval(projectId: string, asOf?: string): RetrievalProfile | undefined;
    scoped(pluginId: string, projectId?: string, tenant?: {
        orgId?: string;
        region?: string;
    }): KnowledgeRecord[];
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
    ftsPage(match: string, states: readonly State[], pluginId: string, projectId: string | undefined, facets: Partial<Record<'scenarios' | 'edc' | 'topics', string[]>>, offset: number, limit: number, tenant?: {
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
    applyProfileCorrection(input: ProfileCorrectionInput): ProfileCorrectionResult;
    /** PRJ-02/04：抽取登记（同 inputDigest 幂等；换版新修订并对项目知识记 INPUT_PROTOCOL_CHANGED）。 */
    registerProfileExtraction(input: ProfileRegistrationInput, impact?: ProfileImpactRecorder): ProfileRegistrationResult;
    registerTaxonomyTerm(term: TaxonomyTermInput, actor: string): void;
    listTaxonomyTerms(query: ListTermsQuery): TaxonomyTermView[];
    resolveTaxonomyTerm(query: ResolveTermQuery): TermResolution;
}
/** V-02 结构核验失败 → D05 登记码；未登记的形态错误统一以 KNOWLEDGE_RECEIPT_REJECTED:<reason> 拒绝（400）。 */
export declare class KnowledgeService {
    private readonly store;
    private readonly contributions;
    private readonly suites;
    /** 统一知识库 HTTP/工具共用实例（按租户缓存任务索引/使用缓存/台账水位）。 */
    private readonly sharedUnifiedRuntimes;
    /** M5 实践简报缓存（随发布版本/撤回水位失效）。 */
    private readonly practiceBriefCache;
    private readonly unifiedManifests;
    /** KNW-26：套件换版检测——记住每个 pluginId:suiteId 曾注册过的版本（dispose 后仍保留），
     *  仅在同 id 版本变化时把受影响知识置待验证，避免启动期重复注册产生噪声。 */
    private readonly suiteVersions;
    /** 动态套件工厂（按 pluginId:validatorId 注册）：只有已安装插件代码可注册，用于让新候选
     *  在提交后自动获得验证覆盖。工厂返回的套件必须绑定该候选的内容摘要，否则只能记为工具回归。 */
    private readonly validatorFactories;
    /** 默认/通配动态套件工厂（按 validatorId 登记）：对未显式注册同 id 工厂的插件生效；
     *  显式 registerValidatorFactory(pluginId, validatorId, ...) 优先。只由受信装配层（如知识插件
     *  cordis 初始化）注册，用于平台级自动验收策略（见 auto-validation.ts）。 */
    private readonly defaultValidatorFactories;
    /** KNW-08：套件批准目录与强制准入开关。开启后未经具名独立批准并签版本的套件既不进注册表，
     *  工厂按候选生成的套件也不参与验证（失败关闭）；缺省关闭以兼容既有部署与夹具。 */
    private readonly suiteCatalogue;
    private readonly requireApprovedValidators;
    /** M2-01：已注册的插件知识智能体定义（按插件与版本解析）。 */
    private readonly agentRegistry;
    private readonly safetyChecker?;
    /** 受控 topic 词表（部署批准目录的主题并集）。候选抽象是新的，不可能命中精确摘要白名单；
     *  topics 走词表校验，抽象正文仍由 hygieneChecker 把关。 */
    private readonly topicVocabulary?;
    /** ADR-0005 D4：学习候选走独立卫生检查（默认平台实现；显式传 null 表示部署未装配 → 候选写入失败关闭）。
     *  种子导入（importSeeds）仍走精确目录 safetyChecker，不受本检查器影响。 */
    private readonly hygieneChecker;
    /** L01-C：纠正阈值自动召回是**显式 opt-in** 的部署策略；未配置时纠正只记账，绝不自动撤回。 */
    private readonly autoRecallThreshold?;
    /** H04-01：组织发布策略与强制模式（未强制时保留旧兼容调用）。 */
    private releasePolicy?;
    private readonly enforceReleasePolicy;
    /** TRN-04：EDC 适配器注册表（缺省即 KNW-02 九族）；族归一与按族收窄都经此。 */
    private readonly edcAdapters;
    /** Phase 1 混合检索运行时：undefined = 未装配/flag off（search() 行为与现状完全一致）。 */
    private readonly hybrid?;
    private hybridPgvectorProbed;
    private hybridPgvectorProbedValue;
    constructor(path: string | KnowledgeStoreLike, options?: {
        safetyChecker?: SafetyChecker;
        topicVocabulary?: ReadonlySet<string>;
        hygieneChecker?: HygieneChecker | null;
        feedbackPolicy?: {
            autoRecall?: {
                correctionsThreshold: number;
            };
        };
        /** H04-01：组织发布策略（A4/A5/缩减阈值）。 */
        releasePolicy?: releaseModule.ReleasePolicy;
        /** H04-01：强制要求已签发布策略——开启后无策略/过期/未授权一律拒绝；未开启保留旧兼容路径。 */
        enforceReleasePolicy?: boolean;
        /** H02-01/REG-07：审计链独立受控锚点的库外写入面（运维提供的受控位置）。
         *  未装配 = 只有库内锚点：库被整体替换时无从发现。 */
        auditAnchorSink?: AuditAnchorSink;
        /** KNW-05：学习预算容量（每个 租户|区域|插件 作用域）；缺省 100，成功轮个案上限为其 20%。 */
        learningBudgetTotalCases?: number;
        /** TRN-04：EDC 适配器注册表；缺省按 KNW-02 九族创建。 */
        edcAdapters?: EdcAdapterRegistry;
        /** KNW-08：开启后 registerValidator 只接受已入批准目录且摘要匹配的套件；工厂产出的套件
         *  也须按当前摘要入目录才参与验证。缺省关闭（既有部署行为不变）。 */
        requireApprovedValidators?: boolean;
        /** KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1：混合检索装配（默认关闭）。评测门禁不通过/通道不可用
         *  一律词法降级 + DEGRADED，绝不抛崩检索主链路，也绝不静默放行。 */
        hybridSearch?: HybridSearchAssembly;
    });
    /** 统一知识库运行时（设计 V1.0）：平台级单一知识库的决策点/检索/自动录入/依赖边/模板授权入口。
     *  与既有知识服务共用同一 PostgreSQL 权威存储（UK-01 增量表）；服务自身不代理任何权限。 */
    unifiedRuntime(options?: Omit<UnifiedRuntimeOptions, 'tenant'> & {
        tenant?: {
            orgId: string;
            region: string;
        };
    }): UnifiedKnowledgeRuntime;
    /** HTTP/工具面共用运行时：同租户复用同一实例以保留任务绑定与台账水位缓存。
     *  默认注入平台确定性验证器（五要素/作用域/卫生闸三组用例）；无套件/迁移条目不伪造验证。 */
    sharedUnifiedRuntime(tenant: {
        orgId: string;
        region: string;
    }): UnifiedKnowledgeRuntime;
    /** V2.1 统一学习捕获（插件知识沉淀工具的唯一后端）：受限方法抽象经形状/卫生闸校验后直接写入
     *  统一知识库（shared 作用域、AUTO_INGEST 来源、可核对的幂等指针），由统一确定性验证器标注确认态；
     *  不再创建学习个案/旧 CANDIDATE。返回与 SafeCaptureResult 兼容（DELIVERED/NO_OUTPUT）。 */
    unifiedCaptureSafeAbstract(context: Pick<KnowledgeContext, 'pluginId' | 'orgId' | 'region' | 'projectId' | 'roleId' | 'scenario' | 'roleVersion'>, input: SafeCaptureInput, proposedBy?: string, expectedSourceRunId?: string): SafeCaptureResult;
    /** M5 实践简报：按租户/岗位/适用条件从统一发布版本合成（仅 VERIFIED/EXPERT_CONFIRMED 适用条目），
     *  带引用、反例、失效条件与 withheld 统计；缓存随发布/撤回水位失效。 */
    unifiedPracticeBrief(input: {
        tenant?: {
            orgId: string;
            region: string;
        };
        roleId: string;
        applicability?: Record<string, unknown>;
        limit?: number;
        now?: string;
    }): PracticeBrief;
    /** M5 统一知识库维护（自动调度任务入口）：再验证队列 / 补盲优先队列 / 开放冲突计数；
     *  executeDeprojectize=true 时对项目作用域条目执行去项目化泛化 Job（新建共享条目、保留血缘、
     *  原条目不原地提级、卫生闸复检），每拍有界。 */
    unifiedMaintenance(input?: {
        tenant?: {
            orgId: string;
            region: string;
        };
        executeDeprojectize?: boolean;
        limit?: number;
        now?: string;
    }): {
        tenant: {
            orgId: string;
            region: string;
        };
        generatedAt: string;
        revalidation: ReturnType<UnifiedKnowledgeRuntime['revalidationQueue']>;
        priorityGaps: ReturnType<UnifiedKnowledgeRuntime['priorityGapQueue']>;
        conflicts: number;
        deprojectized: Array<{
            from: string;
            to: string;
        }>;
        deprojectizeSkipped: Array<{
            from: string;
            reason: string;
        }>;
    };
    /** 旧知识库 → 统一知识库一次性迁移/对账（运维动作）：按操作者显式批准把隔离项归入核定作用域，
     *  返回闭合分类报告；不自动共享、不复活撤回/候选条目。 */
    unifiedMigrateLegacy(input?: {
        tenant?: {
            orgId: string;
            region: string;
        };
        includeTenantless?: boolean;
        approvals?: readonly LegacyScopeApproval[];
        limit?: number;
    }): LegacyMigrationReport & {
        approvedCount: number;
    };
    /** M3/D04 插件统一知识适配：dm-dvp / dm-listing 等插件的固定快照消费改读统一知识库
     *  （同一 Run 绑定、同一授权、同一快照引用），不回读旧 knowledge_revisions，也不回退活库。
     *  绑定缺失/插件不一致/状态非法按 KNOWLEDGE_ 语义错误失败关闭。 */
    unifiedPluginSearch(context: KnowledgeContext, runId: string, options?: UnifiedPluginSearchOptions): import("./unified/plugin-adapter.js").UnifiedPluginPage;
    /** TRN-04：按族取 EDC 适配器；族名先经注册表归一，未知族抛 EDC_FAMILY_UNKNOWN。 */
    edcAdapterFor(familyId: string): EdcAdapter;
    /** TRN-04：按项目档案（优先）或调用方上下文收窄知识；两者都解析不出族时原样返回，本次不做 EDC 收窄。 */
    narrowKnowledgeForProject<T extends EdcApplicabilityCard>(records: readonly T[], profile: ProjectProfile | null, context: KnowledgeContext): readonly T[];
    private safeDraft;
    /** KNW-15：从项目档案（检索口径）派生沉淀用维度属性——只取高置信 phase/studyType；edcFamily 以
     *  本次 Run 绑定解析到的 EDC 为准（CR-03 主控裁定），绑定空才回退档案高置信 edcFamily；
     *  无档案或全缺省返回 undefined（不伪造）。档案读取/解析异常按维度未知处理（返回 undefined，
     *  不阻断 capture 与幂等重放，CR-02）；维度是平台事实，不走请求或模型输入。 */
    private evidenceAttributesFromProfile;
    /** KT-1/D-GAP2：卡声明的冲突目标必须真实存在且对卡的 scope 可达，否则拒绝写入。
     *  可达性：shared 只引用 shared；plugin 引用 shared 或同插件 plugin；project 只引用 shared 或同项目记录；
     *  租户/区域必须一致（借道 store 的 latest 修订与既有 visible() 语义，不让卡声明成为越权读取通道）。 */
    private assertCardConflictTargets;
    private cardTargetReachable;
    get agents(): KnowledgeAgentRegistry;
    /** 由插件 bundle 在装配时注册自己的 manifest；卸载时只撤销本次注册的版本。 */
    registerAgentManifest(value: unknown): () => void;
    close(): void;
    /** WP-A：仍按 SQLite 实现的 KnowledgeStore 形状收参的辅助域文件（validation/release/personal/feedback-ledger 等）；
     *  断言只放宽编译期形状，不改变运行时行为。 */
    private get legacyStore();
    /** 库文件路径（快照公式与只读绑定口共用；HTTP /snapshot/resolve 用它读库）。 */
    get storePath(): string;
    registerContribution(value: PluginContribution): () => void;
    /** Only installed plugin code supplies executable validation. Never accept a validator from capture JSON.
     *  KNW-08：配置 requireApprovedValidators 后，套件必须已按同一登记摘要入批准目录，否则拒绝登记。 */
    registerValidator(pluginId: string, suite: ValidationSuite): () => void;
    /** KNW-26：权利/权威到期是变更事件——评估路径首次发现过期即落影响索引；同一 knowledge+revision
     *  由影响索引幂等键去重，重复检索不产生噪声。 */
    private recordRightsExpiredImpact;
    /** KNW-26：路由变更（控制面 MODEL_ROUTE_CHANGED）的知识侧 API——按调用方给出的受影响知识逐条
     *  落影响索引并复用重评队列；routeId 只做留痕，不影响判定。控制面调用点不在本包，本次只提供入口。 */
    recordRouteChangeImpact(routeId: string, scope: {
        knowledgeIds: readonly string[];
        projectId?: string;
        actor?: string;
    }): {
        routeId: string;
        recorded: number;
    };
    /** KNW-26：文控源↔知识记录链接（导入/发布路径调用）——登记该知识修订引用哪个来源修订；
     *  来源换版时 registry.registerSource 据此反查并落 SOURCE_CHANGED 影响。控制面接线点不在本包，
     *  本次只提供公开入口。目标 knowledge@revision 必须已存在，避免映射指向不存在的修订。 */
    linkKnowledgeToSource(knowledgeId: string, revision: number, sourceId: string, sourceRevision: number): void;
    /** KNW-26：文控源登记入口——首次登记只落来源行；显式修订且来源已有历史修订时，
     *  经 SourceChangeImpactSink 对引用该来源的知识逐条落 SOURCE_CHANGED 影响。
     *  登记委托给 store 自身的连接（SQLite 用库连接、PG 用 PG 连接），不另开第二个连接。 */
    registerKnowledgeSource(input: {
        source: SourceRegistration;
        actor: string;
    }): SourceRegistrationResult;
    /** 动态验证套件工厂：候选提交后才存在，所以套件必须按候选运行时构造。
     *  只有已安装插件代码能注册；工厂输出在解析时按最小不变量复核（id 对应、目标包含、三组用例齐全），
     *  更严格的摘要/覆盖校验仍由 V-01/V-02 执行。 */
    registerValidatorFactory(pluginId: string, validatorId: string, factory: (record: KnowledgeRecord) => ValidationSuite | undefined): () => void;
    /** 默认/通配动态验证套件工厂：按 validatorId 登记，对未显式注册同 id 工厂的插件生效
     *  （显式 plugin 工厂优先）。只由受信装配层注册；工厂本身仍按候选记录构造并绑定内容摘要。 */
    registerDefaultValidatorFactory(validatorId: string, factory: (record: KnowledgeRecord) => ValidationSuite | undefined): () => void;
    /** 插件可自动验证的验证器 id（已安装工厂优先，显式 plugin 工厂优先于默认工厂）。空数组表示无覆盖。 */
    validatorIds(pluginId: string): string[];
    /** 默认工厂里未被同插件显式工厂覆盖的 validatorId（显式按 pluginId:validatorId 优先）。 */
    private defaultValidatorIdsFor;
    /** 仅为**动态候选**入队选择验证器：只认已安装工厂（显式 plugin 工厂优先，其次默认工厂）。
     *  静态套件绑定的是已知知识 id，对新捕获的候选天然不覆盖——把它们排进任务只会产生必然失败的 DEAD 噪音。 */
    private autoValidatorIds;
    private resolveSuite;
    /** KNW-08：具名独立批准一套已安装套件并写入批准目录。批准人必须与作者不同；登记摘要由服务
     *  自己按 validatorDigest 复算，调用方不能自报摘要。 */
    admitValidationSuite(pluginId: string, suite: ValidationSuite, input: {
        authorId: string;
        approverId: string;
        approvedAt?: string;
    }): ApprovedSuiteRecord;
    /** KNW-08：把「起草 → 具名独立批准」的结论接到批准目录。起草口径的批准与套件摘要先由
     *  admitToCatalogue 逐项复核，再绑定安装套件的登记摘要；两者 id/版本不符即拒。 */
    admitDraftedSuite(pluginId: string, drafted: DraftedSuite, installed: ValidationSuite, admittedAt?: string): ApprovedSuiteRecord;
    /** KNW-08 读口：当前批准目录条目（按插件:套件@版本排序）。 */
    approvedValidationSuites(): ApprovedSuiteRecord[];
    /** 固定快照读取：先按可信租户命名空间精确取行；缺失时仅允许受控种子（importSeeds 登记的无租户
     *  plug-in 记录）回落无命名空间读，非种子旧行/他租户行不回退（K-14 不变）。 */
    private readPinnedRevision;
    private visible;
    get(context: KnowledgeContext, id: string, revision?: number): KnowledgeRecord;
    private rejectLegacyExperienceWrite;
    /** FAL-10：登记区域可信撤回水位（operator/service 治理动作）。只升不降；
     *  区域有撤回台账而水位缺失或落后时，相关读取一律关闭。 */
    recordRevocationWatermark(principal: KnowledgePrincipal, input: {
        orgId: string;
        region: string;
        watermark: number;
    }): {
        orgId: string;
        region: string;
        watermark: number;
        raised: boolean;
    };
    /** FAL-10：读侧守卫——区域撤回台账存在而可信水位缺失/落后即关闭读取（fail-closed）。 */
    private assertRegionWatermarkOpen;
    /** KNW-24：可读版本（译文/可读摘要）判定——可读文本的来源修订或摘要版本对不上时，
     *  该可读版本生成的结论必须停止（回获准原文定位或等人确认）。不存在/无权仍按不存在掩蔽。 */
    readableFreshness(context: KnowledgeContext, id: string, revision?: number): {
        knowledgeId: string;
        revision: number;
        readable: ReadableVerdict;
    };
    /** KNW-19：通用 taxonomy 登记（operator/service 治理动作；actor 取连接身份）。 */
    registerTaxonomyTerm(principal: KnowledgePrincipal, term: TaxonomyTermInput): TaxonomyTermView;
    /** KNW-19：按版本/命名空间读取术语（检索与装配按命名空间过滤的读口）。 */
    listTaxonomyTerms(principal: KnowledgePrincipal, query: ListTermsQuery): TaxonomyTermView[];
    /** KNW-19：按别名解析规范 term_id（命名空间参与消歧）。 */
    resolveTaxonomyTerm(principal: KnowledgePrincipal, query: ResolveTermQuery): TermResolution;
    /** PRJ-05：项目档案人工更正——operator 治理动作；actor 取连接身份，留痕与学习信号由更正事务写入。 */
    correctProjectProfile(principal: KnowledgePrincipal, input: Omit<ProfileCorrectionInput, 'actor'>): ProfileCorrectionResult;
    /** PRJ-02/04：项目档案抽取登记——执行域插件提取的方案/ALS 档案经控制面校验后按修订登记；
     *  operator/service 治理动作，actor 取连接身份（请求体不得自报）。同输入幂等返回原修订；
     *  方案换版产生新修订并对该项目下已有知识记 INPUT_PROTOCOL_CHANGED（经 store 影响口落库）。 */
    registerProfileExtraction(principal: KnowledgePrincipal, input: Omit<ProfileRegistrationInput, 'actor'>): ProfileRegistrationResult;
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
    /** 现行性未知附注（KNW-21）：regulation 类别现行性未知的命中条目如实标注——它是适用性标注而非
     *  权威摘要，agent 视角同样可见；只贴标记，不改排序、不排除。 */
    private withCurrencyUnknownFlags;
    /** ARCH-07：适用性未知候选如实打标（applicabilityUnknown=true），与 currencyUnknown 同款——只贴标记，
     *  不排除、不改排序、不改披露内容。 */
    private withApplicabilityUnknownFlags;
    /** KNW-24：来源披露按调用方权限收窄——无权视角把来源标题/ID/计数置空并标 redacted，授权视角原样。 */
    private withSourceRedaction;
    /** EL12LIVE1：实时召回受信同域（缺省空域 '' 归一，非通配）；固定快照/绑定路径同口径。 */
    private liveRecallTenant;
    /** EL12LIVE1：实时召回统一失效闸（新召回口径）。逐条按精确 id/revision 与受信同域核对修订真实状态、
     *  最新修订与发布撤回台账；显式 states 不能绕过；存储错误不吞，fail-closed。历史读取不经过本闸。 */
    private liveRecallExclusion;
    search(context: KnowledgeContext, options?: SearchOptions): {
        degraded?: HybridDegradedEntry[] | undefined;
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
        roleFilter?: import("./applicability/role-narrowing.js").RoleFilterMeta | undefined;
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
        applicabilityUnknown?: Pick<ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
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
        excludedReasons: Pick<ApplicabilityExclusion, "knowledgeId" | "revision" | "reason">[];
    };
    /** pgvector 探测（注入优先，store 探测口缺省视为无扩展 → 应用层余弦退路）。只读、惰性、缓存。 */
    private hybridPgvectorAvailable;
    /** 检索能力名（Phase 1）：searchMode getter 保持既有枚举向后兼容；本方法按装配与探测返回完整能力名。
     *  flag off/未装配/embedding 不可用 → 词法两能力；门禁通过且向量通道在场 → 追加向量能力名。 */
    retrievalCapability(): string[];
    /** Phase 1 混合检索（flag on）：词法 + 向量双通道 RRF 融合。
     *  降级合同：embedding 未装配 / 查询向量缺失或维度不符 / store 向量面未装配 → 词法结果 + DEGRADED
     *  标注（不抛崩、不模糊放行；未命中如实零）。向量候选先按租户 (org_id,region) 等值过滤、再经与词法
     *  完全相同的作用域/状态/适用性/岗位过滤（recordsForEmbeddingRefs + narrowCandidate），绝不跨租户或
     *  跨 scope 泄漏（K-01/K-14）。同步 search() 无法 await HTTP provider：查询向量经 options.queryEmbedding
     *  预嵌入传入（异步口见 searchHybrid），缺失时如实词法 + DEGRADED。 */
    private hybridAugmentFtsPage;
    /** Phase 1 混合检索异步口：用装配的 embedding provider 嵌入查询文本后走 search() 混合路径；
     *  装配 rerank provider 时对融合页重排。embed/rerank 不可用 → 词法 + DEGRADED（不抛崩）。 */
    searchHybrid(context: KnowledgeContext, options?: SearchOptions): Promise<ReturnType<KnowledgeService['search']> & {
        degraded?: HybridDegradedEntry[];
        hybrid?: Record<string, unknown>;
    }>;
    /** 查询向量化：装配了 embedding 才有值；未装配/调用失败 → undefined，调用方按纯词法继续，绝不抛崩检索。
     *  这是把向量能力接入各检索入口的统一入口（2026-12-27 之前 searchHybrid 没有任何生产调用方，
     *  同步 search()/固定快照检索拿不到查询向量，向量通道从未在生产路径运行）。 */
    embedQuery(query: string | undefined): Promise<number[] | undefined>;
    /** 有查询文本且未带查询向量时先向量化；否则原样返回（词法路径零变化）。 */
    private withQueryEmbedding;
    /** 活库检索的自适应入口（异步）：装配了混合检索走 searchHybrid（向量 + RRF 融合 + 可选 rerank），
     *  否则与同步 search() 逐字段一致。 */
    searchAdaptive(context: KnowledgeContext, options?: SearchOptions): Promise<{
        degraded?: HybridDegradedEntry[] | undefined;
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
        roleFilter?: import("./applicability/role-narrowing.js").RoleFilterMeta | undefined;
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
        applicabilityUnknown?: Pick<ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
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
        excludedReasons: Pick<ApplicabilityExclusion, "knowledgeId" | "revision" | "reason">[];
    }>;
    /** 固定快照检索的语义增强入口（异步）：先向量化查询，再走同步 searchPinned——只放宽"词面全含"的匹配谓词，
     *  可用性/篡改/撤回/适用性/岗位等每一道闸门照旧逐条生效。 */
    searchPinnedSmart(context: KnowledgeContext, snapshot: KnowledgeSnapshot, options?: SearchOptions, retrieval?: Parameters<KnowledgeService['searchPinned']>[3]): Promise<{
        reason?: import("./retrieval.js").ZeroMatchReason | undefined;
        escalations?: AuthorityEscalation[] | undefined;
        contextAssembly?: import("./context-assembly.js").ContextAssembly | undefined;
        evidence: KnowledgeEvidence;
        matched: number;
        ranking: "slots-scenario-topics" | "scenario-topics" | "topics-only";
        inputManifest: {
            digest: string;
            artifacts: string[];
        } | null;
        missingSlots: import("./retrieval.js").MissingSlotDisclosure[];
        conflicts: import("./retrieval.js").ConflictDisclosure[];
        semanticMatched?: string[] | undefined;
        roleFilter?: import("./applicability/role-narrowing.js").RoleFilterMeta | undefined;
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
        applicabilityUnknown?: Pick<ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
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
        excludedReasons: Pick<ApplicabilityExclusion, "knowledgeId" | "revision" | "reason">[];
    }>;
    searchPinnedForRunSmart(context: KnowledgeContext, runId: string, options?: SearchOptions): Promise<{
        reason?: import("./retrieval.js").ZeroMatchReason | undefined;
        escalations?: AuthorityEscalation[] | undefined;
        contextAssembly?: import("./context-assembly.js").ContextAssembly | undefined;
        evidence: KnowledgeEvidence;
        matched: number;
        ranking: "slots-scenario-topics" | "scenario-topics" | "topics-only";
        inputManifest: {
            digest: string;
            artifacts: string[];
        } | null;
        missingSlots: import("./retrieval.js").MissingSlotDisclosure[];
        conflicts: import("./retrieval.js").ConflictDisclosure[];
        semanticMatched?: string[] | undefined;
        roleFilter?: import("./applicability/role-narrowing.js").RoleFilterMeta | undefined;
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
        applicabilityUnknown?: Pick<ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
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
        excludedReasons: Pick<ApplicabilityExclusion, "knowledgeId" | "revision" | "reason">[];
        bind: {
            bindId: string | null;
            bindingEpoch: number;
            bindDigest: string | null;
            snapshotDigest: string;
            total: number;
        };
    }>;
    readPinnedSmart(context: KnowledgeContext, input: ReadPinnedInput, options?: SearchOptions & {
        topics?: string[];
    }): Promise<{
        reason?: import("./retrieval.js").ZeroMatchReason | undefined;
        escalations?: AuthorityEscalation[] | undefined;
        contextAssembly?: import("./context-assembly.js").ContextAssembly | undefined;
        evidence: KnowledgeEvidence;
        matched: number;
        ranking: "slots-scenario-topics" | "scenario-topics" | "topics-only";
        inputManifest: {
            digest: string;
            artifacts: string[];
        } | null;
        missingSlots: import("./retrieval.js").MissingSlotDisclosure[];
        conflicts: import("./retrieval.js").ConflictDisclosure[];
        semanticMatched?: string[] | undefined;
        roleFilter?: import("./applicability/role-narrowing.js").RoleFilterMeta | undefined;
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
        applicabilityUnknown?: Pick<ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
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
        excludedReasons: Pick<ApplicabilityExclusion, "knowledgeId" | "revision" | "reason">[];
        bind: {
            bindId: string | null;
            bindingEpoch: number;
            bindDigest: string | null;
            snapshotDigest: string;
            total: number;
        };
    }>;
    readPinnedByBindSmart(context: KnowledgeContext, input: Parameters<KnowledgeService['readPinnedByBind']>[1], options?: SearchOptions & {
        topics?: string[];
    }): Promise<{
        reason?: import("./retrieval.js").ZeroMatchReason | undefined;
        escalations?: AuthorityEscalation[] | undefined;
        contextAssembly?: import("./context-assembly.js").ContextAssembly | undefined;
        evidence: KnowledgeEvidence;
        matched: number;
        ranking: "slots-scenario-topics" | "scenario-topics" | "topics-only";
        inputManifest: {
            digest: string;
            artifacts: string[];
        } | null;
        missingSlots: import("./retrieval.js").MissingSlotDisclosure[];
        conflicts: import("./retrieval.js").ConflictDisclosure[];
        semanticMatched?: string[] | undefined;
        roleFilter?: import("./applicability/role-narrowing.js").RoleFilterMeta | undefined;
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
        applicabilityUnknown?: Pick<ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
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
        excludedReasons: Pick<ApplicabilityExclusion, "knowledgeId" | "revision" | "reason">[];
        bind: {
            bindId: string | null;
            bindingEpoch: number;
            bindDigest: string | null;
            snapshotDigest: string;
            total: number;
        };
    }>;
    /** 固定快照内的语义近邻：在已存分块向量（同租户、同模型）里按余弦找 topK，只保留属于本快照 (id, revision)
     *  且不低于下限的条目，键 `${knowledgeId}@${revision}` → 最高余弦。纵深防御：应用层再按租户等值复核一次。
     *  向量面未装配 / 维度不符 → 空表（纯词法）。 */
    private semanticPinnedHits;
    private applyHybridRerank;
    /** Phase 1 增量双写（D5）：对已导入文档的分块计算 embedding 写 knowledge_chunk_embeddings（幂等 upsert，
     *  content_sha256 同指纹跳过）。ingestDocument 是同步口，无法 await HTTP provider——双写由调用方/回填
     *  任务显式调用本方法（未自动接线，见交付说明）。文本取 context_text 优先、body 回退（contextual text）。
     *  provider/store 不可用或部分失败 → 显式 degraded 返回，绝不静默丢、不阻断词法语料。 */
    embedDocumentChunks(input: {
        docPath: string;
        tenant?: {
            orgId?: string;
            region?: string;
        };
        provider?: EmbeddingProvider;
    }): Promise<{
        docPath: string;
        written: number;
        failed: number;
        skipped: boolean;
        degraded?: {
            code: string;
            reason: string;
        };
    }>;
    /** Phase 1b record 级增量双写（真实数据路径）：为一条 ACTIVE 知识修订生成 embedding 并写
     *  knowledge_chunk_embeddings（org_id/region/knowledge_id/revision/model_id/dim/version/content_sha256）。
     *  chunk_id 由存储层按同键复用/新分配；检索侧 searchChunkEmbeddings* 按租户过滤后经
     *  recordsForEmbeddingRefs 以 knowledge_id/revision 映射回记录（直接命中，无需 doc 范围关联）。
     *  provider/store 缺席或修订不可见 → 显式 degraded，不写不抛；非 ACTIVE 如实 skipped（候选不入向量）。 */
    embedKnowledgeRevision(input: {
        knowledgeId: string;
        revision?: number;
        tenant?: {
            orgId?: string;
            region?: string;
        };
        provider?: EmbeddingProvider;
    }): Promise<{
        knowledgeId: string;
        revision: number;
        written: number;
        failed: number;
        skipped: boolean;
        degraded?: {
            code: string;
            reason: string;
        };
    }>;
    /** 激活后增量双写钩子（Phase 1b）：验收/激活路径同步，provider 异步——调度式写入不阻断主流程；
     *  失败落 knowledge_events（EMBEDDING_DUAL_WRITE_DEGRADED，可显式重试 embedKnowledgeRevision），
     *  绝不静默吞（仅事件账不可用时兜底不叠加抛错）。未装配 hybrid = 无调度，行为与现状一致。 */
    private readonly pendingEmbeddingWrites;
    private scheduleRecordEmbedding;
    /** 测试/优雅停机用：等待在途双写落定（无在途立即返回）。 */
    drainEmbeddingWrites(): Promise<void>;
    /** WP-A：只读快照经 PG 适配的同一实现（pg/snapshot-readonly：发布感知/撤回台账/可见性语义）取快照。
     *  公开给 HTTP /snapshot/resolve 复用（SQLite 文件口已退役）。 */
    readOnlySnapshot(context: KnowledgeContext): ReadOnlySnapshot | undefined;
    /** V2.1 统一库发布快照（Run 知识绑定的唯一在线权威）：按租户/项目作用域取统一发布中 ACTIVE 条目
     *  （有效期实时否决），摘要公式与 legacy 快照一致（context + records）。旧库无发布指针时绑定走此口，
     *  不再回落旧库活库；统一表缺失/异常返回 undefined（失败关闭）。 */
    private unifiedBindSnapshot;
    /** 绑定快照必须来自同一可信上下文，且摘要可由实际修订集合重新计算。 */
    private boundSnapshot;
    /** L1/EL-09+EL-11：PC 纠错 outbox → 真实收件箱 + 纠错事实耐久落账（只有事实，effect 恒
     *  NOT_PROVEN，绝不伪造采纳/拒绝或决策回执）。事实持久层（PK PG 表，H6 域）未装配即
     *  CORRECTION_DELIVERY_UNWIRED 拒绝；服务端角色/项目/run 关联经权威 Run 登记核实。 */
    correctionFeedbackInboxDelivery(principal: KnowledgePrincipal, delivery: unknown): CorrectionDeliveryAck;
    /** L1/EL-09：显式决策证据提交（服务端 trustedRole 由 HTTP 面受信岗位来源注入，
     *  trustedRegion 取鉴权主体、trustedProjectId 取权威登记项目，绝不采信 body）；
     *  校验/幂等/同键异内容由 decision-evidence-v1 与 PG 存储层事务收口。 */
    decisionEvidenceSubmitV1(principal: KnowledgePrincipal, input: unknown, trusted: {
        trustedRole?: string;
    }): {
        record: unknown;
        duplicate: boolean;
    };
    /** 存储鸭子端口：inbox 事务收账/事实落账/显式决策提交（PG 域由 H6 另接，缺能力即拒绝）。 */
    private correctionDeliveryPort;
    /** M1-02：在 Run 创建时绑定的固定修订集合内检索。
     *  新修订/升级不改变原 Run（原修订照常读取）；撤权（不可见）与撤回（REVOKED/CONFLICT）失败关闭，
     *  逐条进入 evidence.excluded，绝不改读活库或暗换新版。
     *  KT-2：槽位可满足性只按 Run 输入工件清单评估（`retrieval.inputManifest`）；未声明时降级排序并
     *  如实标注 ranking，缺证/冲突只披露、不丢卡、不回落。 */
    searchPinned(context: KnowledgeContext, snapshot: KnowledgeSnapshot, options?: SearchOptions, retrieval?: {
        inputManifest?: RunInputManifest;
        frozenProfile?: RetrievalProfile | null;
        asOf?: string;
    }): {
        reason?: import("./retrieval.js").ZeroMatchReason | undefined;
        escalations?: AuthorityEscalation[] | undefined;
        contextAssembly?: import("./context-assembly.js").ContextAssembly | undefined;
        evidence: KnowledgeEvidence;
        matched: number;
        ranking: "slots-scenario-topics" | "scenario-topics" | "topics-only";
        inputManifest: {
            digest: string;
            artifacts: string[];
        } | null;
        missingSlots: import("./retrieval.js").MissingSlotDisclosure[];
        conflicts: import("./retrieval.js").ConflictDisclosure[];
        semanticMatched?: string[] | undefined;
        roleFilter?: import("./applicability/role-narrowing.js").RoleFilterMeta | undefined;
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
        applicabilityUnknown?: Pick<ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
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
        excludedReasons: Pick<ApplicabilityExclusion, "knowledgeId" | "revision" | "reason">[];
    };
    /** 服务端按 runRef 解析关联的接缝（§5：不信任客户端自带快照）。由控制面装配注入。
     *  既支持旧式内嵌快照（{snapshot,context}），也支持引用中心绑定（{bindId,context,...}）。
     *  未注入或 Run 无关联 → 调用失败，绝不回落到客户端快照或本地文件。 */
    private runBindingResolver?;
    /** 可选判定：resolver 未命中时是否视为「不要求绑定」；缺省保持失败关闭。 */
    private runBindingResolverRequired?;
    setRunSnapshotResolver(resolver: ((runId: string) => RunBindingResolution | undefined) | undefined): void;
    /** D11：宿主注入按 Run 的只读登记，生产端拒绝无身份快照、缺失或不完整的登记。 */
    setRunBindingResolver(resolver: ((runId: string) => RunBindingResolution | undefined) | undefined, required?: () => boolean): void;
    /** I18-02 / PLT-12：跨区准入端口（控制面按 region 表注入）。未注入时用默认拒绝端口，
     *  不把「没接线」伪装成放行；显式放行必须由装配方注入 allow-all 端口。 */
    private crossRegionAdmission;
    setCrossRegionAdmission(port: CrossRegionAdmissionPort | null | undefined): void;
    /** KNW-25：跨区屏障判定端口（控制面按副本登记/决定域台账注入）；未注入 = 不改变现有消费行为。 */
    private crossRegionBarrier?;
    setCrossRegionBarrier(port: ((knowledgeId: string, revision: number) => Omit<CrossRegionConsumptionRequest, 'at'> | undefined) | null | undefined): void;
    /** 调用方上下文与绑定上下文必须逐字段一致（只准收窄，不得跨插件/租户/项目）。 */
    private assertContextMatches;
    /** No cache: only committed bindings can be returned; storage failures propagate. */
    private resolveBinding;
    /** 旧绑定按签发时间回看当时的档案；有界缓存只用于旧格式，授权与撤回仍逐次复核。 */
    private readonly legacyProfiles;
    private boundProfile;
    /** 只信来源事件关联的 Run。候选的源 EDC 与卡片获准适用的族分列，不从请求或现档补写。 */
    private sourceEdc;
    /** 发布感知快照中被剔除的条目（逐条给理由）：与 snapshot-readonly 的过滤规则保持一致。 */
    private computeBindExcluded;
    /** 在服务端还原的 Run 绑定内检索。调用方上下文只能收窄。 */
    searchPinnedForRun(context: KnowledgeContext, runId: string, options?: SearchOptions): {
        reason?: import("./retrieval.js").ZeroMatchReason | undefined;
        escalations?: AuthorityEscalation[] | undefined;
        contextAssembly?: import("./context-assembly.js").ContextAssembly | undefined;
        evidence: KnowledgeEvidence;
        matched: number;
        ranking: "slots-scenario-topics" | "scenario-topics" | "topics-only";
        inputManifest: {
            digest: string;
            artifacts: string[];
        } | null;
        missingSlots: import("./retrieval.js").MissingSlotDisclosure[];
        conflicts: import("./retrieval.js").ConflictDisclosure[];
        semanticMatched?: string[] | undefined;
        roleFilter?: import("./applicability/role-narrowing.js").RoleFilterMeta | undefined;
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
        applicabilityUnknown?: Pick<ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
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
        excludedReasons: Pick<ApplicabilityExclusion, "knowledgeId" | "revision" | "reason">[];
        bind: {
            bindId: string | null;
            bindingEpoch: number;
            bindDigest: string | null;
            snapshotDigest: string;
            total: number;
        };
    };
    private frameReadPinned;
    /** R-01 readPinned：按 runId 服务端解析绑定，绝不信客户端自带集合；缺失/过期/跨 scope/版本漂移按 D05 拒绝。 */
    readPinned(context: KnowledgeContext, input: ReadPinnedInput, options?: SearchOptions & {
        topics?: string[];
    }): {
        reason?: import("./retrieval.js").ZeroMatchReason | undefined;
        escalations?: AuthorityEscalation[] | undefined;
        contextAssembly?: import("./context-assembly.js").ContextAssembly | undefined;
        evidence: KnowledgeEvidence;
        matched: number;
        ranking: "slots-scenario-topics" | "scenario-topics" | "topics-only";
        inputManifest: {
            digest: string;
            artifacts: string[];
        } | null;
        missingSlots: import("./retrieval.js").MissingSlotDisclosure[];
        conflicts: import("./retrieval.js").ConflictDisclosure[];
        semanticMatched?: string[] | undefined;
        roleFilter?: import("./applicability/role-narrowing.js").RoleFilterMeta | undefined;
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
        applicabilityUnknown?: Pick<ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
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
        excludedReasons: Pick<ApplicabilityExclusion, "knowledgeId" | "revision" | "reason">[];
        bind: {
            bindId: string | null;
            bindingEpoch: number;
            bindDigest: string | null;
            snapshotDigest: string;
            total: number;
        };
    };
    /** R-01 readPinnedByBind：派发预取专用——控制面持有派发时已核验的绑定引用（bindId/摘要素），
     *  在 Run↔知识关联登记（worker 侧落库）完成前即可读固定快照；解析、scope 逐字校验、
     *  过期/漂移拒绝、消费闸与用量入账与 readPinned 共用 readResolvedPinned，绝不放大集合；
     *  bindId 无 active 按 KNOWLEDGE_BIND_NOT_FOUND 掩蔽（同 getBinding）。 */
    readPinnedByBind(context: KnowledgeContext, input: ReadPinnedInput & {
        bindId: string;
        bindDigest?: string;
        bindingEpoch?: number;
        snapshotDigest?: string;
    }, options?: SearchOptions & {
        topics?: string[];
    }): {
        reason?: import("./retrieval.js").ZeroMatchReason | undefined;
        escalations?: AuthorityEscalation[] | undefined;
        contextAssembly?: import("./context-assembly.js").ContextAssembly | undefined;
        evidence: KnowledgeEvidence;
        matched: number;
        ranking: "slots-scenario-topics" | "scenario-topics" | "topics-only";
        inputManifest: {
            digest: string;
            artifacts: string[];
        } | null;
        missingSlots: import("./retrieval.js").MissingSlotDisclosure[];
        conflicts: import("./retrieval.js").ConflictDisclosure[];
        semanticMatched?: string[] | undefined;
        roleFilter?: import("./applicability/role-narrowing.js").RoleFilterMeta | undefined;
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
        applicabilityUnknown?: Pick<ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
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
        excludedReasons: Pick<ApplicabilityExclusion, "knowledgeId" | "revision" | "reason">[];
        bind: {
            bindId: string | null;
            bindingEpoch: number;
            bindDigest: string | null;
            snapshotDigest: string;
            total: number;
        };
    };
    private readResolvedPinned;
    /** KNW-22：读取面消费许可校验——已登记消费许可的修订必须带消费身份并通过判定才返回；
     *  被拒绝的记录不进结果，拒绝明细随 consumptionDenials 返回（无拒绝为空数组）。
     *  PLT-12：只有跨区请求真实发生才过跨区准入端口——调用方区域已知且与消费区域不同，或调用方
     *  上下文整体缺失（无法证明同区，交端口按装配裁定；未注入端口时默认拒绝）。无区域上下文或
     *  同区域一律放行，不让默认拒绝误伤同区绑定/消费链。 */
    private applyConsumptionGuard;
    /** KNW-22：受众发布状态——修订是否在现行发布清单里。
     *  现成读口：store.releasePointer（现行发布指针）→ store.releaseGet（发布条目比对）；
     *  无现行指针按未发布处理。 */
    private revisionAudiencePublished;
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
    }>, citedBy?: string, trustedRoleId?: string): {
        recorded: KnowledgeRef[];
        existing: KnowledgeRef[];
        rejected: Array<{
            knowledgeId: string;
            revision: number;
            reason: string;
        }>;
    };
    citations(context: KnowledgeContext, runId: string): CitationRecord[];
    /** 按引用、修订、回执三者相同的内容摘要披露验证范围。最近尝试与有效通过证据分列。 */
    runCitationFacts(runId: string, principal?: Pick<KnowledgePrincipal, 'orgId' | 'region'>): RunCitationFact[];
    /** 控制面只读供数：覆盖矩阵事实——全部 ACTIVE/CANDIDATE 记录（精简行查询，不受 500 条上限
     *  截断）按卡元数据展开；租户两行规则按可信主体收窄（带归属的记录必须一致，NULL 旧行保持可见）。 */
    coverageFacts(principal: KnowledgePrincipal, filter?: {
        pluginIds?: readonly string[];
    }): {
        facts: CoverageFact[];
        skipped: number;
    };
    /** 控制面只读供数：项目档案（检索口径：最新 confirmed 优先，无则最新 draft 并如实记状态）。
     *  K-06：仅 operator/service 治理主体可读；同进程受信适配器以固定服务身份调用（access.ts 同口径）。 */
    projectProfile(principal: KnowledgePrincipal, projectId: string): RetrievalProfile | undefined;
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
    /** 仅供可信宿主在认证、逐项目授权后调用。orgId 取固定主体，不接受工具或请求体声明。
     *  同一连接内完成租户设置和同步操作。嵌套调用禁止切换租户，事务结束由 PG 清除本地值。 */
    runInLearningTenant<T>(orgId: string, action: () => T): T;
    /** KNW-16：shared/project 范围受控写入口——只委托 scope-promotion 模块（校验、去项目化、
     *  落候选、事件留据与幂等台账都在模块内；端口式，KnowledgeStore 结构兼容）。 */
    promoteScope(principal: KnowledgePrincipal, input: scopePromotionModule.ScopePromotionInput): scopePromotionModule.ScopePromotionResult;
    /** 部署级模板租户：模板是插件资产（计划 §6），仅在调用方未显式给租户时兜底；
     *  显式租户的隔离语义不变（跨租户读取仍互不可见）。 */
    private templateTenant?;
    setTemplateTenant(scope?: {
        orgId?: string;
        region?: string;
    }): void;
    /** H01-02/REG-03②：租户一致性闸——部署声明模板租户后，注册/固定必须落在同一租户键。
     *  否则控制面按主体租户写（如 acme/eu）、生成端按部署租户读（''/''），注册成功却永远 EMPTY。 */
    private assertTemplateTenant;
    /** 注册（晋升）新模板版本：同指纹去重返回既有版本；版本按租户+插件单调递增，逐版本不可变。
     *  操作者/控制面动作（生成端模型无注册入口）：principal 记入 registered_by 留账。 */
    templateRegister(principal: KnowledgePrincipal, input: {
        pluginId: string;
        assetBase64: string;
        sha256?: string;
        sourceProject?: string;
        note?: string;
    }): {
        version: number;
        sha256: string;
        duplicate: boolean;
        pinnedVersion: number | null;
    };
    /** 解析生效模板：pin 优先，否则最新版；空注册表返回 undefined（插件端显式报错，不静默降级）。 */
    templateLatest(context: Pick<KnowledgeContext, 'pluginId' | 'orgId' | 'region'>): {
        version: number;
        sha256: string;
        assetBase64: string;
        sourceProject?: string;
        registeredAt: string;
        pinnedVersion: number | null;
    } | undefined;
    templateList(context: Pick<KnowledgeContext, 'pluginId' | 'orgId' | 'region'>): TemplateRegistrySummary[];
    /** 按已注册内容摘要查单版本（只读）：操作者/服务主体；未命中返回 null。 */
    templateBySha(principal: KnowledgePrincipal, input: {
        pluginId: string;
        sha256: string;
        includeAsset?: boolean;
    }): {
        pluginId: string;
        version: number;
        sha256: string;
        sourceProject?: string;
        pinnedVersion: number | null;
        registeredAt: string;
        assetBase64?: string;
    } | null;
    /** pin/unpin：把生效版本固定到指定版本（回退/防坏晋升），null 解除固定恢复跟随最新。操作者动作。 */
    templatePin(principal: KnowledgePrincipal, input: {
        pluginId: string;
        version: number | null;
    }): {
        pinnedVersion: number | null;
    };
    /** 发布：entries 必须是本插件、本租户、当前 ACTIVE 的修订；清单不可变（内容寻址），
     *  当前指针按 expectedVersion 原子切换。发布角色（授权在控制面）决定目标受众，不凭模型评分放行。
     *  H04-01：组织发布策略；缺省时未签署 → 自动晋级与缩减一律失败关闭。 */
    publishRelease(principal: KnowledgePrincipal, input: {
        pluginId: string;
        audience: string;
        entries: Array<{
            knowledgeId: string;
            revision: number;
            form?: KnowledgeForm;
        }>;
        evalReportRef?: string;
        /** KNW-18：形态升级对应的软件变更引用（升级必填）。 */
        changeRef?: string;
        expectedVersion: number;
    }, policy?: releaseModule.ReleasePolicy): {
        release: KnowledgeReleaseRecord;
        pointer: KnowledgeReleasePointer;
    };
    /** H04-01：发布阶段推进（STAGED→SHADOW→CANARY→ACTIVE）；未签策略/指标退化/样本不足一律失败关闭。
     *  REG-02：阶段推进是治理动作——必须带 operator 主体（此前无主体参数，任何进程内调用方都可推进）；
     *  策略缺省取部署声明的组织策略，强制模式下无策略拒绝，逐调用策略的口子同 publishRelease 封死。 */
    advanceReleaseStage(principal: KnowledgePrincipal, releaseId: string, from: releaseModule.ReleaseStage, input: releaseModule.ReleaseStageInput, policy?: releaseModule.ReleasePolicy): {
        stage: releaseModule.ReleaseStage;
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
    /** 有界执行待验证候选：V-01 → 已安装套件 → V-02 → V-03。激活由 V-02 事务完成，不触发发布。 */
    drainValidationTasks(options?: validationTaskModule.DrainValidationTasksOptions): Promise<validationTaskModule.DrainValidationTasksResult>;
    /** 验证任务台账（operator/service 可见；按租户过滤，不返回候选正文）。 */
    validationTasks(principal: KnowledgePrincipal, options?: {
        limit?: number;
    }): ValidationTaskRow[];
    /** KNW-11：项目业务负责人映射端口（部署装配方注入；置 undefined = 未配置，一律待裁定）。 */
    private businessOwnerResolver?;
    setBusinessOwnerResolver(resolver: ((projectId: string) => readonly string[] | undefined) | undefined): void;
    /** KNW-11：登记具名业务负责人绑定（项目 × 用途）；只有 operator 可写，boundBy 取发起主体。 */
    bindBusinessOwner(principal: KnowledgePrincipal, input: Omit<businessOwnerModule.BusinessOwnerBindingInput, 'boundBy'>): businessOwnerModule.BusinessOwnerBinding;
    /** KNW-11：按项目/用途查询负责人绑定；operator/service 可读，agent 一律拒绝。 */
    businessOwnerBindings(principal: KnowledgePrincipal, filter?: {
        projectId?: string;
        purpose?: string;
    }): businessOwnerModule.BusinessOwnerBinding[];
    /** KNW-11：业务裁定通道——具名业务负责人以 A1 决定包把 project_decision 修订裁为 ACTIVE 并登记消费许可。 */
    decideBusinessActivation(principal: KnowledgePrincipal, input: businessDecisionModule.BusinessDecisionInput): businessDecisionModule.BusinessDecisionResult;
    validate(context: KnowledgeContext, id: string, revision: number, validatorId: string, principal?: KnowledgePrincipal): Promise<{
        state: State;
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
    /** KNW-13：一条知识使用事实入账。给出时间与回执引用才算可观测，否则按未知落库。 */
    private recordUsageFact;
    /** KNW-23：一次检索调用的账（query/filters、绑定、命中与装入清单）。
     *  只记标识与选项：知识正文不落账；未声明的维度留空，不按默认值补齐。 */
    private recordRetrievalCall;
    /** KNW-23：按 Run 读回检索调用账（只读）。tenant 给出时按租户命名空间精确过滤（K-07）。 */
    retrievalCalls(runId: string, tenant?: {
        orgId?: string;
        region?: string;
    }): RetrievalCallRow[];
    /** KNW-13：固定读命中/装入事实——被检索与装入上下文分开记，命中未使用可从账本拆分。 */
    private recordRetrievalUsageFacts;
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
        /** KNW-13：运行范围维度（场景/EDC 族/用途）；缺省按 UNKNOWN，不由服务补默认值。 */
        scope?: {
            scenarioId?: string;
            edcFamily?: string;
            purpose?: string;
        };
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
    /** H02-01：审计写时链——链头（最大 sequence 的 prev_hash；空库 null）。 */
    auditChainHead(): {
        headSequence: number;
        headHash: string | null;
        total: number;
    };
    /** REG-07：锚点面状态（装配期核对结果）。`problem` 非空 = 本进程内审计写入失败关闭。 */
    auditWitnessState(): ReturnType<KnowledgeStore['auditWitnessState']>;
    /** H02-01：审计链校验（只验不造）。从锚点重算，插删改重排/截断 → chainValid=false + breaks；
     *  REG-07：装配了库外锚点面时同时比对库外锚点（`external`），整库替换/回滚到旧副本可检测。 */
    verifyAuditChain(): ReturnType<KnowledgeStore['verifyAuditChain']>;
    /** H02-01/REG-07：显式落一个审计锚点（库内一行 + 库外一条）。运维/操作者动作。 */
    recordAuditAnchor(reason: string): ReturnType<KnowledgeStore['recordAuditAnchor']>;
    /** REG-07：经批准的恢复/回退之后重设锚点基线。必须带批准凭据引用；截断事实保留在锚点文件里。 */
    auditAnchorRebaseline(reason: string, ticket: string): ReturnType<KnowledgeStore['auditAnchorRebaseline']>;
    /** H02-01：审计导出（只验不造）。逐条 prevHash/computedHash/ok；旧链外历史 legacy 明示。
     *  REG-07：HTTP 入口按 sequence 分页（afterSequence/limit 只做切片，不改校验口径）。 */
    auditExport(options?: {
        afterSequence?: number;
        limit?: number;
    }): Array<{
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
}
export {};
