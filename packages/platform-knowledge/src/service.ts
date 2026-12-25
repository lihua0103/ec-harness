import { randomUUID, createHash } from 'node:crypto';
import { types as utilTypes } from 'node:util';

/** 模板母本解码上限（32MB）与 base64 上行字符上限。
 *  HTTP 路由体上限必须覆盖 base64 膨胀（约 4/3）与 JSON 包装；两处常量同源，避免 413 早于业务校验。 */
export const TEMPLATE_MAX_ASSET_BYTES = 32_000_000;
export const TEMPLATE_MAX_BASE64_CHARS = 43_000_000;
import { parseSafeCapture, parseSafeSeed, checkSafeAbstraction, KNOWLEDGE_CARD_META_INVALID, type SafeSeed, type SafetyChecker, type SafeAbstraction, type SafeCaptureInput, type SafeCaptureResult, type CardMeta, type CardScenarioFamily } from './safety.js';
import { abstractionText, createSensitiveContentHygieneChecker, mergeHygieneHits, scanRealDataHits, type HygieneChecker } from './hygiene.js';
import { bindCandidatePatternEvidence, parseCandidatePatternForWrite, CANDIDATE_PATTERN_SCOPE_MISMATCH, CANDIDATE_PATTERN_STORE_UNAVAILABLE, CANDIDATE_PATTERN_TRUSTED_PROJECT_REQUIRED, type CandidatePatternEvidenceStore } from './experience/candidate-pattern.js';
import { experiencePatternV1Enabled, KNOWLEDGE_CONFLICT_SUSPECTED, type ConflictCheckResult, type ExperiencePatternV1 } from './experience/pattern-v1.js';
import { KnowledgeStore } from './store.js';
import { assertAuthorizedActivationRun, buildActivationContext, type ActivationContextResult } from './feedback/activation-context.js';
import { createWithdrawalAuditEventsFor } from './feedback/withdrawal-audit.js';
import {
  CORRECTION_DELIVERY_UNWIRED,
  deliverCorrectionInbox,
  submitExplicitDecisionEvidence,
  type CorrectionDeliveryAck,
  type CorrectionDeliveryPort,
  type CorrectionFactRecord,
  type InboxApplyLike,
} from './feedback/correction-delivery.js';
import type {
  AuditAnchorSink,
  CitationRecord,
  ImpactChangeKind,
  ProjectionOutcome,
  ProjectionRecord,
  ReceiptRecord,
  RevalidationRequestRow,
  RunKnowledgeOutcome,
  RunUsageRow,
  RunUsageSummary,
  RunRuleUsageRow,
  TemplateRegistryRecord,
  TemplateRegistrySummary,
  TriageDecisionRow,
  ValidationRequestRow,
  ValidationTaskRow,
} from './store.js';
import { documentEntry } from './corpus.js';
import type { CorpusChunk } from './corpus.js';
import type { ConsumptionStore } from './consumption/consumption-store.js';
import { verifySnapshotDigest, type KnowledgeSnapshot, type ReadOnlySnapshot } from './snapshot-readonly.js';
import { readSnapshot as readSnapshotPg } from './pg/snapshot-readonly.js';
import type { PgKnowledgeConn } from './pg/store/connection.js';
import type { LiveFtsPageResult } from './pg/store/live-search.js';
import {
  parseRunInputManifest,
  rankPinnedRecords,
  withSourceDisclosure,
  zeroMatchReason,
  type RunInputManifest,
} from './retrieval.js';
import { adoptionGate, validateTriageDecision, type AdoptionEligibility, type TriageDecision } from './triage/learning-triage.js';
import { assembleContext, type ContextBudget } from './context-assembly.js';
import {
  authoritativeRunBinding,
  runBindingIdentity,
  bindScopeOf,
  buildBind,
  idempotencyContentDigest,
  isExpired,
  scopeToContext,
  type BindDeclaration,
  type BindExcluded,
  type BindInput,
  type BindRelease,
  type KnowledgeBind,
  type ReadPinnedInput,
  type RevalidateResult,
  type RunBindingResolution,
} from './binding.js';
import { KnowledgeAgentRegistry } from './manifest.js';
import { edcTagsFromBinding, type EdcTags, type RunBindingEdcSource } from './learning/edc-tagging.js';
import type { EvidenceAttributes } from './applicability/evidence-tags.js';
import type { ExclusionReason, KnowledgeEvidence, KnowledgeRef } from './evidence.js';
import { confirmedFacts, type ProjectProfile } from './profile/project-profile.js';
import { assertNoProjectSimilarity, resolveNarrowing, resolveNarrowingContext, type NarrowingProvenance } from './applicability/profile-guard.js';
import { collectNarrowedPage, narrowCandidate, type ApplicabilityContext, type ApplicabilityExclusion, type ApplicabilityUnknown } from './applicability/profile-narrowing.js';
import { fuseGlobalPage, type FusionVectorEntry } from './applicability/fusion-page.js';
import { roleFilterMeta, roleVerdict, emptyRoleScan, type RoleFilterScan } from './applicability/role-narrowing.js';
import {
  hybridSearchGate,
  resolveEmbeddingChannel,
  resolveHybridSearchConfig,
  resolveRerankChannel,
  type EmbeddingProvider,
  type HybridSearchConfigInput,
  type RerankProvider,
} from './embedding/index.js';
import { autoActivationEligible, classifyKnowledgeRisk, riskReasonOf } from './applicability/risk.js';
import { createEdcAdapterRegistry, type EdcAdapter, type EdcAdapterRegistry } from './applicability/edc-adapter.js';
import type { EdcApplicabilityCard } from './applicability/edc-narrowing.js';
import { deriveAuthorityEscalations, type AuthorityEscalation } from './authority/escalation.js';
import type { AuthorityContext } from './authority/evaluate.js';
import type { RetrievalProfile } from './profile/confirm.js';
import {
  type PersonalDraftRecord,
  type PersonalSettingRecord,
  type PreferenceRef,
} from './preferences.js';
import {
  type KnowledgeReleaseEntry,
  type KnowledgeReleasePointer,
  type KnowledgeReleaseRecord,
  type LearningCaseProposal,
  type LearningCaseRecord,
  type LearningCaseSourceEvent,
  parseLearningCaseSourceEvent,
  type LearningCaseStatus,
} from './learning.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import {
  validateLearningFlagCode,
  validateRevocationCode,
  type FeedbackInput,
  type FeedbackKind,
  type FeedbackRecord,
  type LearningFlagCode,
  type RevocationCode,
} from './feedback.js';
import {
  receiptDigest,
  validatorDigest,
  type ValidationReceipt,
  type ValidationReceiptV2,
  type ValidationRequest,
  type ValidationRequestV2,
} from './validation-protocol.js';
import {
  approveSuiteVersion,
  suiteAdmissionSignatureOf,
  SuiteCatalogue,
  type ApprovedSuiteRecord,
} from './validation/suite-catalogue.js';
import { type DraftedSuite, admitToCatalogue } from './validation/suite-drafting.js';
import {
  canonical,
  digest,
  identifier,
  normalizeDraft,
  validateContext,
  type KnowledgeContext,
  type KnowledgeDraft,
  type KnowledgeRecord,
  type PluginContribution,
  type State,
  type ValidationSuite,
} from './schema.js';
import * as releaseModule from './release.js';
import * as reviewModule from './review.js';
// KG5-SVC r3：封闭词表/证据形态判定唯一真源 revision-hold.ts（导出共用符号，本文件不再手抄副本）。
import {
  isRevisionHoldEvidenceRef,
  isRevisionHoldReasonCode,
  isRevisionHeld,
  setRevisionHold,
  type RevisionHoldReasonCode,
  type RevisionHoldResult,
} from './revision-hold.js';
import type { InventoryFacts } from './read-facts/inventory-facts.js';
import { bindClinicalSource, hasClinicalReview, type ClinicalReviewAuthority, type ClinicalReviewScope } from './learning/clinical-review.js';
export type { ClinicalReviewAuthority, ClinicalReviewRequest } from './learning/clinical-review.js';
import * as personalModule from './personal.js';
import * as learningCasesModule from './learning-cases.js';
import { summarizeClinicalPatterns, type ClinicalPatternEvidence, type ResolveClinicalGrant } from './learning/clinical-patterns.js';
import { dispatchLearningSignal, knowledgeStoreLearningCasePort, type LearningSignalKind } from './learning/learning-signal-dispatch.js';
import type { LearningBudgetGate } from './learning/learning-budget-schema.js';
import { buildUsageFact, type UsageFact, type UsageFactKind } from './usage/usage-facts.js';
import { buildRetrievalCall, type RetrievalCallRow } from './retrieval/retrieval-call-ledger.js';
import { translationFreshness, type ReadableVerdict } from './i18n/translation-freshness.js';
import { REGION_WATERMARK_UNTRUSTED, regionWatermarkVerdict, type RegionWatermarkState } from './revocation/watermark.js';
import * as feedbackLedgerModule from './feedback-ledger.js';
import * as validationModule from './validation.js';
import * as validationTaskModule from './validation-task.js';
import * as scopePromotionModule from './scope-promotion/promote.js';
import * as businessDecisionModule from './consumption/business-decision.js';
import type * as businessOwnerModule from './consumption/business-owners.js';
import * as lensReadServiceModule from './lens/lens-read-service.js';
import { readReviewDetail, type ReviewLensResult, type ReviewProjectScope } from './lens/review-detail.js';
import {
  type SourceChangeImpactSink,
  type SourceRegistration,
  type SourceRegistrationResult,
} from './sources/registry.js';
import { belongsToRevision, runCitationFactsOf, validationFacts, type RunCitationFact, type ValidationEvidence } from './read-facts/citation-facts.js';
import { coverageFactsOf, type CoverageFact } from './read-facts/coverage-facts.js';
import { consumableRecords, type ConsumptionDenial } from './consumption/read-guard.js';
import { createDefaultAdmissionPort, type CrossRegionAdmissionPort } from './residency/admission-port.js';
import type { CrossRegionConsumptionRequest } from './residency/cross-region-barrier.js';
import type { KnowledgeForm } from './consumption/form-promotion.js';
import type {
  ListTermsQuery,
  ResolveTermQuery,
  TaxonomyTermInput,
  TaxonomyTermView,
  TermResolution,
} from './taxonomy/terms.js';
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
  scope?: { scenarioId?: string; edcFamily?: string; purpose?: string };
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
}
export interface HybridDegradedEntry { channel: 'vector' | 'rerank' | 'embedding' | 'fusion'; reason: string }
interface HybridRuntime {
  mode: 'lexical-only' | 'hybrid-pgvector' | 'hybrid-app-cosine';
  rrfK: number;
  candidateCap: number;
  embedding?: EmbeddingProvider;
  embeddingModel?: { modelId: string; dim: number; version: string };
  rerank?: RerankProvider;
  degraded: HybridDegradedEntry[];
  capabilityNames: string[];
  gateRefusal?: string;
  pgvectorOverride?: boolean;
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
const HYBRID_DEFAULT_RRF_K = 60;
const HYBRID_DEFAULT_CANDIDATE_CAP = 2000;
const HYBRID_VECTOR_TOP_K = 50;
const LEXICAL_CAPABILITY_NAMES = ['FTS5_TRIGRAM', 'SCOPED_UNICODE_SUBSTRING'] as const;

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return Number.NaN;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index];
    na += a[index] * a[index];
    nb += b[index] * b[index];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/** 装配期解析（纯配置，无 I/O）：flag off → undefined（search() 行为与现状完全一致，不加任何元数据）；
 *  评测门禁不通过 → lexical-only + DEGRADED（fail-closed，绝不静默放行向量通道，QA-5）；
 *  embedding 未装配/不可用 → lexical-only + DEGRADED（词法永远保留）。 */
export function resolveHybridRuntime(input: HybridSearchAssembly): HybridRuntime | undefined {
  const config = resolveHybridSearchConfig(input.config, input.env ?? process.env);
  if (!config.hybridSearch.enabled) return undefined;
  const rrfK = input.rrfK ?? HYBRID_DEFAULT_RRF_K;
  const candidateCap = input.candidateCap ?? HYBRID_DEFAULT_CANDIDATE_CAP;
  const gate = hybridSearchGate(input.evalBaseline, { expectedGoldenSha256: input.expectedGoldenSha256 });
  if (!gate.pass) {
    return {
      mode: 'lexical-only',
      rrfK,
      candidateCap,
      degraded: [{ channel: 'vector', reason: 'EVAL_GATE_NOT_PASSED:' + gate.violations.join('|') }],
      capabilityNames: [...LEXICAL_CAPABILITY_NAMES],
      gateRefusal: gate.violations.join('|'),
    };
  }
  const degraded: HybridRuntime['degraded'] = [];
  const embedding = input.embeddingProvider ? { status: 'AVAILABLE' as const, provider: input.embeddingProvider } : resolveEmbeddingChannel(config);
  if (embedding.status !== 'AVAILABLE') {
    const reason = embedding.status === 'DISABLED' ? embedding.reason : embedding.code;
    return {
      mode: 'lexical-only',
      rrfK,
      candidateCap,
      degraded: [{ channel: 'embedding', reason }],
      capabilityNames: [...LEXICAL_CAPABILITY_NAMES],
    };
  }
  const rerank = input.rerankProvider ? { status: 'AVAILABLE' as const, provider: input.rerankProvider } : resolveRerankChannel(config);
  if (rerank.status !== 'AVAILABLE')
    degraded.push({ channel: 'rerank', reason: rerank.status === 'DISABLED' ? rerank.reason : rerank.code });
  const embeddingModel = config.embedding !== undefined
    ? { modelId: config.embedding.model, dim: config.embedding.dim, version: config.embedding.version }
    : embedding.provider.identity;
  return {
    mode: 'hybrid-app-cosine', // 初值：pgvector 探测在首次检索/能力查询时定（注入优先）
    rrfK,
    candidateCap,
    embedding: embedding.provider,
    ...(embeddingModel ? { embeddingModel } : {}),
    ...(rerank.status === 'AVAILABLE' ? { rerank: rerank.provider } : {}),
    degraded,
    capabilityNames: [...LEXICAL_CAPABILITY_NAMES, 'VECTOR_APP_COSINE'],
  };
}
/** Freeze copied JSON metadata recursively; execution receives its own mutable clone. */
function freezeMetadata<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeMetadata(child);
    Object.freeze(value);
  }
  return value;
}
/** 检索的档案依据（PRJ-06）：仅当用的是库内档案时返回——让调用方看见收窄依据的是未确认草稿或存在未确认新修订。 */
function profileBasisOf(profile: RetrievalProfile): { revision: number; status: 'draft' | 'confirmed'; pendingRevision?: number } {
  return {
    revision: profile.revision,
    status: profile.status,
    ...(profile.pendingRevision !== undefined ? { pendingRevision: profile.pendingRevision } : {}),
  };
}
/** 排除项最小披露（KNW-21）：agent 视角只保留 id/revision/reason，不给权威摘要与待补证字段。 */
function minimalExclusions(exclusions: readonly ApplicabilityExclusion[]): Array<Pick<ApplicabilityExclusion, 'knowledgeId' | 'revision' | 'reason'>> {
  return exclusions.map(({ knowledgeId, revision, reason }) => ({ knowledgeId, revision, reason }));
}
/** 未知适用性最小披露（ARCH-07）：agent 视角只保留 id/revision/reason（EDC_UNKNOWN）；
 *  operator/validator/service 另见未知侧与收窄依据（来源/置信度/档案 basis）。 */
function minimalUnknown(unknown: readonly ApplicabilityUnknown[]): Array<Pick<ApplicabilityUnknown, 'knowledgeId' | 'revision' | 'reason'>> {
  return unknown.map(({ knowledgeId, revision, reason }) => ({ knowledgeId, revision, reason }));
}
/** 投影表没有单独范围列。只由服务端受信上下文派生等值索引，绝不从事件、备注或后补个案认领历史归属。 */
function projectionScope(context: KnowledgeContext): string {
  if (!context.projectId) throw new Error('KNOWLEDGE_EVENT_CONTEXT_REQUIRED');
  return digest(['projection-scope-v1', context.orgId ?? '', context.region ?? '', context.pluginId, context.projectId]);
}

/** 无范围的历史行仅供存储层核查。复盘不需要来源指纹或跨表检索键。 */
function visibleProjection(row: ProjectionRecord | undefined, pluginId: string, scope: string): ProjectionRecord | undefined {
  if (row?.pluginId !== pluginId || !row.detail || typeof row.detail !== 'object') return undefined;
  const { projectionScopeV1, sourceDigest, ...detail } = row.detail as Record<string, unknown>;
  if (projectionScopeV1 !== scope) return undefined;
  return { ...row, detail };
}

/** KNW-06：投影事件种类 → 学习信号种类（四类信号映射）；program.revised 不在映射内，保留原开案路径。 */
const PROJECTION_LEARNING_SIGNAL: Readonly<
  Partial<Record<NonNullable<KnowledgeDraft['eventRef']>['kind'], LearningSignalKind>>
> = Object.freeze({
  'run.failed': 'run.failed',
  'run.succeeded': 'run.succeeded',
  'qc.completed': 'qc.completed',
  'business.clarified': 'business.clarified',
});
/** 披露粒度（KNW-21）：viewerKind 缺省按最小可见 agent——operator/validator/service 才见权威摘要、待补证字段与升级事项。 */
function viewerSeesAuthorityDetail(options: SearchOptions): boolean {
  return (options.viewerKind ?? 'agent') !== 'agent';
}
/** 统一适用判定上下文（KNW-21）：now 取当日；法域缺省视为未知；档案口径与收窄一致。 */
function authorityContextOf(options: SearchOptions, profile: ProjectProfile | null, projectId?: string): AuthorityContext {
  return {
    now: new Date().toISOString(),
    ...(options.jurisdiction !== undefined ? { jurisdiction: options.jurisdiction } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    profile,
  };
}
/** KNW-21 选项校验：viewerKind 封闭枚举、jurisdiction 非空字符串；非法即拒。 */
function assertDisclosureOptions(options: SearchOptions): void {
  if (options.viewerKind !== undefined && !['operator', 'agent', 'validator', 'service'].includes(options.viewerKind))
    throw new Error('KNOWLEDGE_VIEWER_KIND_INVALID');
  if (options.jurisdiction !== undefined && (typeof options.jurisdiction !== 'string' || !options.jurisdiction.trim()))
    throw new Error('KNOWLEDGE_JURISDICTION_INVALID');
}
/** 服务实际用到的存储成员面（WP-A）：SQLite 的 KnowledgeStore 与 PG 的 PgKnowledgeStore 都按
 *  结构满足本接口，服务不再绑死 SQLite 实现。签名以 SQLite 口为合同原文；PG 侧缺失参数
 *  （get/setState/event 的 tenant 尾参）按「少参可赋值」结构兼容。 */
/** CR01：仅明确可重试的存储错误（PG 瞬时类 / SQLite 锁忙）才允许返回 RETRY；
 *  校验、权限、证据绑定、业务冲突与未知错误一律显式上抛，不得折成可重试或静默吞掉。 */
const RETRYABLE_STORAGE_CODES = new Set([
  '40001', '40P01', '40003', '57P01', '57P02', '57P03', '53300', '53200', '53100',
  '08000', '08001', '08003', '08006',
]);
export function isRetryableStorageError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : '';
  if (RETRYABLE_STORAGE_CODES.has(code) || /^(SQLITE_BUSY|SQLITE_LOCKED|SQLITE_PROTOCOL)$/i.test(code)) return true;
  const message = error instanceof Error ? error.message
    : (typeof (error as { message?: unknown }).message === 'string' ? (error as { message: string }).message : '');
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|deadlock detected|could not serialize|could not obtain lock/i.test(message);
}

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
  // 主档与事件
  get(id: string, revision?: number, tenant?: { orgId?: string; region?: string }): KnowledgeRecord | undefined;
  insert(value: KnowledgeDraft, expectedRevision: number): KnowledgeRecord;
  setState(id: string, revision: number, state: State, details: unknown, tenant?: { orgId?: string; region?: string }): void;
  event(id: string, revision: number, operation: string, details: unknown, tenant?: { orgId?: string; region?: string }): void;
  countEvents(id: string): number;
  recentEvents(
    id: string,
    offset: number,
    limit: number,
    namespace?: { orgId: string; region: string },
  ): Array<{ sequence: number; id: string; revision: number; operation: string; details: unknown; createdAt: string }>;
  // 审计链与锚点
  verifyAuditChain(): {
    chainValid: boolean;
    total: number;
    breaks: Array<{ sequence: number; id: string; expectedPrevHash: string; actualPrevHash: string | null }>;
    problems: string[];
    genesis: string;
    legacyRows: number;
    watermark: number;
    headSequence: number;
    anchor: { anchorId: number; headSequence: number; headHash: string | null; total: number } | null;
    external: { configured: boolean; entries: number; live: number; missing: number[]; mismatched: number[]; superseded: number[]; problems: string[] };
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
  auditWitnessState(): { configured: boolean; problem?: string };
  auditChainHead(): { headSequence: number; headHash: string | null; total: number };
  recordAuditAnchor(reason: string): { anchorId: number; headSequence: number; headHash: string | null; total: number; recordedAt: string; reason: string };
  auditAnchorRebaseline(reason: string, ticket: string): { superseded: number[]; head: { headSequence: number; headHash: string | null; total: number }; fileEntries: number };
  setExternalAuditAnchorSink(sink: AuditAnchorSink | undefined): void;
  // 快照与语料
  saveSnapshot(id: string, body: unknown): void;
  optionalSnapshot(id: string): unknown | undefined;
  snapshot(id: string): unknown;
  searchChunksFts(match: string, offset: number, limit: number, docPrefixes?: readonly string[]): { items: Array<Record<string, unknown>>; total: number };
  searchChunksLike(terms: readonly string[], offset: number, limit: number, docPrefixes?: readonly string[]): { items: Array<Record<string, unknown>>; total: number };
  replaceDocChunks(docPath: string, docDigest: string, chunks: ReadonlyArray<CorpusChunk>): { docPath: string; docDigest: string; chunks: number };
  corpusDocState(docPath: string): { docDigest: string; chunks: number } | undefined;
  // ===== Phase 1 混合检索向量通道（可选：未装配 = 向量通道不可用，检索侧如实 DEGRADED，不抛崩）=====
  pgvectorAvailable?(): boolean;
  loadChunkEmbeddings?(filters: { orgId: string; region: string; modelId: string; modelVersion: string; candidateCap: number }): Array<{
    chunkId: number; orgId: string; region: string; knowledgeId: string; revision: number; modelId: string; dim: number;
    modelVersion: string; contentSha256: string; contextText: string; vector: number[];
  }>;
  searchChunkEmbeddingsPgvector?(queryVector: readonly number[], filters: { orgId: string; region: string; modelId: string; modelVersion: string; topK: number }): Array<{
    chunkId: number; orgId: string; region: string; knowledgeId: string; revision: number; modelId: string; dim: number;
    modelVersion: string; contentSha256: string; contextText: string; vector: number[];
  }>;
  upsertChunkEmbeddings?(rows: ReadonlyArray<{
    chunkId: number; orgId: string; region: string; knowledgeId: string; revision: number; modelId: string; dim: number;
    modelVersion: string; contentSha256: string; contextText: string; vector: readonly number[];
  }>): { written: number };
  docChunksForEmbedding?(docPath: string): Array<{ chunkId: number; body: string; contextText: string | null; embeddingText: string }>;
  upsertRecordEmbeddings?(rows: ReadonlyArray<{
    orgId: string; region: string; knowledgeId: string; revision: number; modelId: string; dim: number;
    modelVersion: string; contentSha256: string; text: string; vector: readonly number[];
  }>): { written: number };
  recordsForEmbeddingRefs?(refs: ReadonlyArray<{ knowledgeId: string; revision: number; orgId: string; region: string }>,
    options: { states: readonly State[]; pluginId: string; projectId?: string; orgId?: string; region?: string }): KnowledgeRecord[];
  // 反馈与运行旗标
  feedbackCounts(knowledgeId: string, revision: number, namespace?: { orgId: string; region: string }): Record<FeedbackKind, number>;
  recordCitation(value: CitationRecord, tenant?: { orgId?: string; region?: string }): 'new' | 'existing';
  citationsForRun(runId: string, tenant?: { orgId?: string; region?: string }): CitationRecord[];
  flags(key: string): { value: string; code?: string; updatedBy: string; updatedAt: string } | undefined;
  flagSet(key: string, value: 'ENABLED' | 'DISABLED', actor: string, at: string, code?: string): void;
  flagEvents(key: string, limit?: number): Array<{ value: string; code?: string; actor: string; createdAt: string }>;
  // 验证台账
  validationsFor(knowledgeId: string, revision: number, namespace?: { orgId: string; region: string }): ValidationEvidence[];
  receiptsFor(knowledgeId: string, revision?: number, namespace?: { orgId: string; region: string }): ReceiptRecord[];
  validationRequest(requestId: string): ValidationRequestRow | undefined;
  validationTasks(limit?: number): ValidationTaskRow[];
  // 发布与来源
  releaseGet(releaseId: string): KnowledgeReleaseRecord | undefined;
  releasePointer(pluginId: string, tenant: { orgId?: string; region?: string }): KnowledgeReleasePointer | undefined;
  releaseSetStage(releaseId: string, from: string, to: string): boolean;
  releaseWithdrawal(knowledgeId: string, revision: number, tenant?: { orgId?: string; region?: string }): { releaseId: string; reason: string; code: RevocationCode } | undefined;
  linkKnowledgeSource(input: { knowledgeId: string; revision: number; sourceId: string; sourceRevision: number }): void;
  knowledgeLinkedToSource(sourceId: string): Array<{ knowledgeId: string; revision: number }>;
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
  revalidationOpenTargets(keys: ReadonlyArray<{ knowledgeId: string; revision: number }>): Set<string>;
  // 预算与使用账（KNW-05/13/23）
  learningBudgetGate(scopeId: string, totalCases: number, capPct?: number): LearningBudgetGate;
  usageFactRecord(fact: UsageFact): boolean;
  usageFactsFor(runId: string): UsageFact[];
  retrievalCallRecord(call: RetrievalCallRow, tenant?: { orgId?: string; region?: string }): boolean;
  retrievalCallsFor(runId: string, tenant?: { orgId?: string; region?: string }): RetrievalCallRow[];
  // FAL-10 区域撤回水位
  regionRevocationState(orgId: string, region: string): RegionWatermarkState;
  regionWatermarkRecord(orgId: string, region: string, watermark: number, recordedAt: string): { watermark: number; raised: boolean };
  // KNW-30 分诊决定
  triageDecisionUpsert(record: TriageDecisionRow): void;
  triageDecisionGet(caseId: string): TriageDecisionRow | undefined;
  // 运行采用聚合
  runUsageUpsert(rows: ReadonlyArray<RunUsageRow>): void;
  runUsageFor(knowledgeId: string, revision: number): RunUsageSummary;
  runRuleUsageUpsert(rows: ReadonlyArray<RunRuleUsageRow>): void;
  runRuleUsageFor(runId: string): RunRuleUsageRow[];
  // 投影
  projection(key: string): ProjectionRecord | undefined;
  projectionsFor(pluginId: string, limit: number, outcome: ProjectionOutcome | undefined, scope: string): ProjectionRecord[];
  recordProjection(value: ProjectionRecord): void;
  claimProjection(projectionKey: string, claimant: string, claimedAt: string, scope: string): boolean;
  projectionMetrics(pluginId: string, scope: string): { delivered: number; pendingAnalysis: number; claimed: number; candidate: number; noReusable: number };
  // 种子与模板
  seedImport(pluginId: string, version: string, hash: string): 'new' | 'existing';
  seedState(pluginId: string, knowledgeId: string): { digest: string; packageVersion: string } | undefined;
  setSeedState(pluginId: string, knowledgeId: string, digest: string, packageVersion: string): void;
  templateInsert(record: Omit<TemplateRegistryRecord, 'version' | 'pinned' | 'orgId' | 'region'> & { orgId: string; region: string; asset: Buffer }): { version: number; duplicate: boolean };
  templateResolveLatest(
    tenant: { orgId?: string; region?: string },
    pluginId: string,
  ): { record: TemplateRegistryRecord & { asset: Buffer }; pinnedVersion: number | null } | undefined;
  templateList(tenant: { orgId?: string; region?: string }, pluginId: string): TemplateRegistrySummary[];
  templateByDigest(
    tenant: { orgId?: string; region?: string },
    pluginId: string,
    sha256: string,
  ): (TemplateRegistryRecord & { asset: Buffer }) | undefined;
  templateSetPin(tenant: { orgId?: string; region?: string }, pluginId: string, version: number | null): void;
  // 档案与检索
  profileForRetrieval(projectId: string, asOf?: string): RetrievalProfile | undefined;
  scoped(pluginId: string, projectId?: string, tenant?: { orgId?: string; region?: string }): KnowledgeRecord[];
  listStatesLean(
    states: readonly State[],
    tenant?: { orgId?: string; region?: string },
  ): Array<{ pluginId: string; knowledgeId: string; revision: number; state: State; cardMeta: unknown }>;
  // 学习个案（服务与学习信号通道共用）
  learningCaseGet(caseId: string): LearningCaseRecord | undefined;
  learningCaseUpdateStatus(caseId: string, status: LearningCaseStatus, proposal?: LearningCaseProposal,
    decision?: import('./learning.js').LearningDisposition): LearningCaseRecord;
  learningCaseProjectStats(
    tenant: { orgId?: string; region?: string },
    pluginId: string,
    status?: LearningCaseStatus,
    projectId?: string,
  ): Array<{ projectId: string; total: number; pending: number }>;
  learningCasesByRun(
    tenant: { orgId?: string; region?: string },
    pluginId: string,
    runId: string,
    options?: { status?: LearningCaseStatus; projectId?: string },
  ): LearningCaseRecord[];
  ftsPage(
    match: string,
    states: readonly State[],
    pluginId: string,
    projectId: string | undefined,
    facets: Partial<Record<'scenarios' | 'edc' | 'topics', string[]>>,
    offset: number,
    limit: number,
    tenant?: { orgId?: string; region?: string },
  ): { items: KnowledgeRecord[]; total: number; refs: Array<{ id: string; revision: number; digest: string; state: string }> };
  // PRJ-05 档案人工更正与 KNW-19 taxonomy
  applyProfileCorrection(input: ProfileCorrectionInput): ProfileCorrectionResult;
  /** PRJ-02/04：抽取登记（同 inputDigest 幂等；换版新修订并对项目知识记 INPUT_PROTOCOL_CHANGED）。 */
  registerProfileExtraction(input: ProfileRegistrationInput, impact?: ProfileImpactRecorder): ProfileRegistrationResult;
  registerTaxonomyTerm(term: TaxonomyTermInput, actor: string): void;
  listTaxonomyTerms(query: ListTermsQuery): TaxonomyTermView[];
  resolveTaxonomyTerm(query: ResolveTermQuery): TermResolution;
  /** KG5：权威服务端清点（仅脱敏计数，同步）。实现必须按租户过滤；缺租户授权不得返回 0 充数。 */
  inventoryFacts(tenant: { orgId?: string; region?: string }): InventoryFacts;
}
/** V-02 结构核验失败 → D05 登记码；未登记的形态错误统一以 KNOWLEDGE_RECEIPT_REJECTED:<reason> 拒绝（400）。 */
export class KnowledgeService {
  private readonly store: KnowledgeStoreLike;
  private readonly contributions = new Map<string, PluginContribution>();
  private readonly suites = new Map<string, ValidationSuite>();
  /** KNW-26：套件换版检测——记住每个 pluginId:suiteId 曾注册过的版本（dispose 后仍保留），
   *  仅在同 id 版本变化时把受影响知识置待验证，避免启动期重复注册产生噪声。 */
  private readonly suiteVersions = new Map<string, string>();
  /** 动态套件工厂（按 pluginId:validatorId 注册）：只有已安装插件代码可注册，用于让新候选
   *  在提交后自动获得验证覆盖。工厂返回的套件必须绑定该候选的内容摘要，否则只能记为工具回归。 */
  private readonly validatorFactories = new Map<string, (record: KnowledgeRecord) => ValidationSuite | undefined>();
  /** 默认/通配动态套件工厂（按 validatorId 登记）：对未显式注册同 id 工厂的插件生效；
   *  显式 registerValidatorFactory(pluginId, validatorId, ...) 优先。只由受信装配层（如知识插件
   *  cordis 初始化）注册，用于平台级自动验收策略（见 auto-validation.ts）。 */
  private readonly defaultValidatorFactories = new Map<string, (record: KnowledgeRecord) => ValidationSuite | undefined>();
  /** KNW-08：套件批准目录与强制准入开关。开启后未经具名独立批准并签版本的套件既不进注册表，
   *  工厂按候选生成的套件也不参与验证（失败关闭）；缺省关闭以兼容既有部署与夹具。 */
  private readonly suiteCatalogue = new SuiteCatalogue();
  private readonly requireApprovedValidators: boolean;
  /** M2-01：已注册的插件知识智能体定义（按插件与版本解析）。 */
  private readonly agentRegistry = new KnowledgeAgentRegistry();
  private readonly safetyChecker?: SafetyChecker;
  /** 受控 topic 词表（部署批准目录的主题并集）。候选抽象是新的，不可能命中精确摘要白名单；
   *  topics 走词表校验，抽象正文仍由 hygieneChecker 把关。 */
  private readonly topicVocabulary?: ReadonlySet<string>;
  /** ADR-0005 D4：学习候选走独立卫生检查（默认平台实现；显式传 null 表示部署未装配 → 候选写入失败关闭）。
   *  种子导入（importSeeds）仍走精确目录 safetyChecker，不受本检查器影响。 */
  private readonly hygieneChecker: HygieneChecker | null;
  /** L01-C：纠正阈值自动召回是**显式 opt-in** 的部署策略；未配置时纠正只记账，绝不自动撤回。 */
  private readonly autoRecallThreshold?: number;
  /** H04-01：组织发布策略与强制模式（未强制时保留旧兼容调用）。 */
  private releasePolicy?: releaseModule.ReleasePolicy;
  private readonly enforceReleasePolicy: boolean;
  /** KNW-05：学习预算容量（成功轮个案上限 = floor(容量 × 20%)）；缺省 100。 */
  private readonly learningBudgetTotalCases: number;
  /** TRN-04：EDC 适配器注册表（缺省即 KNW-02 九族）；族归一与按族收窄都经此。 */
  private readonly edcAdapters: EdcAdapterRegistry;
  /** Phase 1 混合检索运行时：undefined = 未装配/flag off（search() 行为与现状完全一致）。 */
  private readonly hybrid?: HybridRuntime;
  private hybridPgvectorProbed = false;
  private hybridPgvectorProbedValue = false;
  constructor(
    path: string | KnowledgeStoreLike,
    options: {
      safetyChecker?: SafetyChecker;
      topicVocabulary?: ReadonlySet<string>;
      hygieneChecker?: HygieneChecker | null;
      feedbackPolicy?: { autoRecall?: { correctionsThreshold: number } };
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
    } = {},
  ) {
    // WP-A：string 按命名契约派生 PG 命名空间自建 KnowledgeStore；已装配的存储实例（如 PG 权威工厂产物）直接注入。
    this.store = typeof path === 'string' ? new KnowledgeStore(path) : path;
    this.requireApprovedValidators = options.requireApprovedValidators === true;
    if (options.auditAnchorSink) this.store.setExternalAuditAnchorSink(options.auditAnchorSink);
    this.safetyChecker = options.safetyChecker;
    this.topicVocabulary = options.topicVocabulary;
    this.releasePolicy = options.releasePolicy;
    this.enforceReleasePolicy = options.enforceReleasePolicy === true;
    const learningBudgetTotalCases = options.learningBudgetTotalCases ?? 100;
    if (!Number.isSafeInteger(learningBudgetTotalCases) || learningBudgetTotalCases < 1)
      throw new Error('LEARNING_BUDGET_INVALID');
    this.learningBudgetTotalCases = learningBudgetTotalCases;
    this.edcAdapters = options.edcAdapters ?? createEdcAdapterRegistry();
    if (options.hybridSearch !== undefined) this.hybrid = resolveHybridRuntime(options.hybridSearch);
    this.hygieneChecker = options.hygieneChecker === undefined ? createSensitiveContentHygieneChecker() : options.hygieneChecker;
    const autoRecall = options.feedbackPolicy?.autoRecall;
    if (autoRecall !== undefined) {
      const threshold = autoRecall.correctionsThreshold;
      if (!Number.isSafeInteger(threshold) || threshold < 2 || threshold > 64)
        throw new Error('KNOWLEDGE_FEEDBACK_POLICY_INVALID');
      this.autoRecallThreshold = threshold;
    }
  }
  /** TRN-04：按族取 EDC 适配器；族名先经注册表归一，未知族抛 EDC_FAMILY_UNKNOWN。 */
  edcAdapterFor(familyId: string): EdcAdapter {
    return this.edcAdapters.adapterFor(familyId);
  }
  /** TRN-04：按项目档案（优先）或调用方上下文收窄知识；两者都解析不出族时原样返回，本次不做 EDC 收窄。 */
  narrowKnowledgeForProject<T extends EdcApplicabilityCard>(
    records: readonly T[],
    profile: ProjectProfile | null,
    context: KnowledgeContext,
  ): readonly T[] {
    const project = resolveNarrowingContext(profile, context);
    if (project === null) return records;
    const adapter = this.edcAdapters.adapterForProfile(profile, context);
    if (adapter === null) return records;
    return adapter.narrow(records, project).kept;
  }
  /** Only restricted, independently checked abstractions may enter experience storage.
   * The checker is trusted installed code, never a request/model-supplied approval.
   * ADR-0005 D3/D4：学习候选必须带 PENDING 来源个案（sourceCaseId），经平台卫生检查器放行后
   * 止于 CANDIDATE，并把个案推进到 PROPOSED（回写提案人/修订）；种子导入不受本方法影响。 */
  captureSafeAbstract(
    context: Pick<KnowledgeContext, 'pluginId' | 'orgId' | 'region' | 'projectId' | 'roleId' | 'scenario' | 'roleVersion'>,
    input: SafeCaptureInput,
    proposedBy?: string,
    expectedSourceRunId?: string,
    pattern?: unknown,
  ): SafeCaptureResult {
    const invalid = { status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFE_SHAPE_INVALID' } as const;
    let parsed: SafeCaptureInput | undefined;
    try {
      if (!context || Object.keys(context).some(key =>
        !['pluginId', 'orgId', 'region', 'projectId', 'roleId', 'scenario', 'roleVersion'].includes(key))) return invalid;
      validateContext(context);
      parsed = parseSafeCapture(input);
    } catch (error) {
      // P0-P4：cardMeta 不合规按 KT-1 合同精确拒绝（KNOWLEDGE_CARD_META_INVALID），
      // 不折入泛化形状错——调用方需要区分"形状错"与"卡元数据错"。
      if (error instanceof Error && error.message === KNOWLEDGE_CARD_META_INVALID) throw error;
      return invalid;
    }
    if (!parsed) return invalid;
    // L01-C / D1：学习停用只关经验写入，与本服务 capture / captureFromRunEvent 同款（租户键优先、回落全局）。
    // 形状非法仍先返回 invalid（幂等重放语义不变）；合法候选提案在停用时失败关闭（LEARNING_DISABLED）。
    this.ensureLearningEnabled(context);
    if (!parsed.sourceCaseId) throw new Error('KNOWLEDGE_SOURCE_CASE_REQUIRED');
    if (!context.projectId) throw new Error('KNOWLEDGE_EVENT_CONTEXT_REQUIRED');
    const captureProjectId = context.projectId;
    // EL-10：显式完整模式先过开关与封闭 schema（未知键/缺项/非 CANDIDATE 一律拒绝，不补默认字段）。
    const candidatePattern = pattern === undefined ? undefined : parseCandidatePatternForWrite(pattern);
    if (candidatePattern !== undefined && (context.orgId === undefined || context.region === undefined)) {
      throw new Error('KNOWLEDGE_CONTEXT_MISMATCH');
    }
    // 个案可见性（租户/插件/项目掩蔽）先行：找不到对上下文不可见的一律 LEARNING_CASE_NOT_FOUND。
    const source = learningCasesModule.learningCaseVisible(this.legacyStore, context, parsed.sourceCaseId);
    learningCasesModule.requireVerifiedCorrection(source);
    // DVP 见证的运行必须与已授权、可见的来源事件一致，含幂等重放。串运行与不可见同形。
    if (expectedSourceRunId !== undefined && expectedSourceRunId !== source.sourceEvent.runId)
      throw new Error('LEARNING_CASE_NOT_FOUND');
    const actor = proposedBy ?? 'tool:platform_knowledge_capture_safe';
    identifier(actor);
    const a = parsed.abstraction;
    // v3 在 v2 基础上把岗位维度（roleId/scenario/roleVersion）纳入指纹；未声明岗位时三元为 null，
    // 语义与 v2 等价。v2 旧回执仅在本次未声明岗位时兼容（既有重试不因升级失效）。
    const roleDims = { roleId: context.roleId ?? null, scenario: context.scenario ?? null, roleVersion: context.roleVersion ?? null };
    const roleDeclared = roleDims.roleId !== null || roleDims.scenario !== null || roleDims.roleVersion !== null;
    // 带模式候选纳入模式内容指纹（v4）；无模式候选保持 v3 旧指纹，历史重放/幂等兼容不变。
    const fingerprint = candidatePattern === undefined
      ? digest({
        version: 3, actor, projectId: context.projectId, caseId: source.caseId, role: roleDims, abstraction: a,
        title: parsed.title ?? null, topics: parsed.topics ?? [], cardMeta: parsed.cardMeta ?? null,
      })
      : digest({
        version: 4, actor, projectId: context.projectId, caseId: source.caseId, role: roleDims, abstraction: a,
        title: parsed.title ?? null, topics: parsed.topics ?? [], cardMeta: parsed.cardMeta ?? null,
        pattern: candidatePattern,
      });
    const legacyFingerprint = digest({
      version: 2, actor, projectId: context.projectId, caseId: source.caseId, abstraction: a,
      title: parsed.title ?? null, topics: parsed.topics ?? [], cardMeta: parsed.cardMeta ?? null,
    });
    type CaptureReceipt = { fingerprint: string; knowledgeId: string; revision: number };
    const matches = (receipt: CaptureReceipt, current: LearningCaseRecord): boolean => {
      const proposal = current.proposal;
      if (current.status !== 'PROPOSED' || !proposal || proposal.proposedBy !== actor ||
          proposal.knowledgeId !== receipt.knowledgeId || proposal.revision !== receipt.revision ||
          (proposal.sourceCaseId !== undefined && proposal.sourceCaseId !== current.caseId)) return false;
      if (receipt.fingerprint === fingerprint || (!roleDeclared && receipt.fingerprint === legacyFingerprint)) return true;
      // v1 仅摘要 abstraction。只有个案绑定和原修订完整内容都吻合时，才兼容历史重试。
      // v1 历史回执的 body 不含档案派生维度：此处不传 evidenceAttributes（也避免重放被档案读取阻塞，
      // CR-02）；v2/v3 指纹匹配直接短路返回 duplicate，不依赖 body digest。
      if (receipt.fingerprint !== digest(a)) return false;
      const record = this.store.get(receipt.knowledgeId, receipt.revision, context);
      const body = this.safeDraft(context, receipt.knowledgeId, a, parsed.topics, parsed.cardMeta, parsed.title);
      return !!record && record.contentDigest === digest(body);
    };
    const key = 'safe-capture:' + digest({ pluginId: context.pluginId, orgId: context.orgId ?? '', region: context.region ?? '', key: parsed.idempotencyKey });
    if (source.status !== 'PENDING') {
      // 已提案个案：同一幂等键的重放返回原回执（duplicate）；其余一律显式冲突，不用最后写入覆盖。
      const existing = this.store.optionalSnapshot(key) as CaptureReceipt | undefined;
      if (existing && matches(existing, source)) {
        return { status: 'DELIVERED', knowledgeId: existing.knowledgeId, revision: existing.revision,
            contentDigest: this.store.get(existing.knowledgeId, existing.revision, context)?.contentDigest, duplicate: true };
      }
      throw new Error('LEARNING_CASE_ALREADY_PROPOSED');
    }
    if (!this.hygieneChecker) return { status: 'UNAVAILABLE', code: 'KNOWLEDGE_SAFETY_UNAVAILABLE' };
    // 卫生检查：只回类别计数，绝不携带命中原文；候选 ID 参与项目代号分段扫描。
    // 检查器抛错 / 返回 Promise / decision 不在 ALLOW|REJECT 之内 → 一律失败关闭（UNAVAILABLE），不放行。
    const knowledgeId = randomUUID();
    let hygiene: ReturnType<HygieneChecker>;
    let hygieneText: string;
    try {
      hygieneText = [abstractionText(a), parsed.title ?? '', ...(parsed.topics ?? []),
        parsed.cardMeta ? JSON.stringify(parsed.cardMeta) : '',
        ...(candidatePattern !== undefined ? [JSON.stringify(candidatePattern)] : [])].join('\n');
      hygiene = this.hygieneChecker({ knowledgeId, text: hygieneText, scope: 'plugin' });
      if (hygiene instanceof Promise) {
        void (hygiene as Promise<unknown>).catch(() => undefined);
        return { status: 'UNAVAILABLE', code: 'KNOWLEDGE_SAFETY_UNAVAILABLE' };
      }
    } catch {
      return { status: 'UNAVAILABLE', code: 'KNOWLEDGE_SAFETY_UNAVAILABLE' };
    }
    // 真实项目信息/数据规则与自动验收共用 hygiene.ts 单一事实源：无论 checker 是否内置扫描、
    // 是否装配 topicVocabulary，命中即拒绝；只回类别计数，绝不回显命中原文。
    const realHits = scanRealDataHits(hygieneText);
    const hygieneHits = mergeHygieneHits(hygiene.hits, realHits);
    if (hygiene.decision === 'REJECT' || Object.keys(realHits).length > 0) {
      return { status: 'NO_OUTPUT', code: 'HYGIENE_REJECTED', ...(Object.keys(hygieneHits).length ? { hits: hygieneHits } : {}) };
    }
    if (hygiene.decision !== 'ALLOW') return { status: 'UNAVAILABLE', code: 'KNOWLEDGE_SAFETY_UNAVAILABLE' };
    // P0-P4/AF-2 受控 topics：候选抽象按定义是新的，不可能命中精确摘要白名单；因此候选阶段
    // topics 只校验是否属于部署批准目录的受控词表，抽象正文仍由 hygieneChecker 把关。
    // 未装配词表（旧部署/单测）时保留精确目录检查，行为向后兼容。绝不静默降级为空 topics。
    let topics: readonly string[] = [];
    if (parsed.topics?.length) {
      if (this.topicVocabulary && this.topicVocabulary.size > 0) {
        if (parsed.topics.some((topic) => !this.topicVocabulary!.has(topic)))
          return { status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFETY_REJECTED' };
      } else {
        const decision = checkSafeAbstraction(a, this.safetyChecker, parsed.topics);
        if (decision !== 'ALLOW') return { status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFETY_REJECTED' };
      }
      topics = parsed.topics;
    }
    try {
      return this.store.transaction(() => {
        const existing = this.store.optionalSnapshot(key) as CaptureReceipt | undefined;
        const current = learningCasesModule.learningCaseVisible(this.legacyStore, context, source.caseId);
        if (existing) {
          if (!matches(existing, current)) return invalid;
          return { status: 'DELIVERED', knowledgeId: existing.knowledgeId, revision: existing.revision,
            contentDigest: this.store.get(existing.knowledgeId, existing.revision, context)?.contentDigest, duplicate: true };
        }
        // 竞态兜底：事务内复查个案仍为 PENDING（并发提案同一个个案时只允许一个胜出）。
        if (current.status !== 'PENDING') throw new Error('LEARNING_CASE_ALREADY_PROPOSED');
        const edc = this.sourceEdc(context, current.sourceEvent.runId);
        // KNW-15：维度属性只由服务端派生（绝不接受模型传入）；edcFamily 以本次 Run 绑定解析到的
        // EDC 为准（CR-03，主控裁定），绑定空才回退档案高置信 edcFamily；无档案或全缺省时不写。
        // EL-10/CR02：模式与本条候选同事务绑定；可信项目只认权威 Run 绑定登记（与 sourceEdc 同源），
        // 不接受请求体自报项目；个案的租户/项目/证据真实摘要校验失败即整体拒绝/回滚。
        if (candidatePattern !== undefined) {
          if (!this.runBindingResolver) throw new Error(CANDIDATE_PATTERN_TRUSTED_PROJECT_REQUIRED);
          const resolution = this.runBindingResolver(current.sourceEvent.runId);
          if (!resolution) throw new Error(CANDIDATE_PATTERN_TRUSTED_PROJECT_REQUIRED);
          if (resolution.context.projectId !== context.projectId || resolution.context.pluginId !== context.pluginId
            || (resolution.context.orgId ?? '') !== (context.orgId ?? '')
            || (resolution.context.region ?? '') !== (context.region ?? '')) {
            throw new Error(CANDIDATE_PATTERN_SCOPE_MISMATCH);
          }
          bindCandidatePatternEvidence(this.store as unknown as CandidatePatternEvidenceStore, candidatePattern, {
            orgId: context.orgId as string, region: context.region as string, projectId: context.projectId as string,
            ...(context.pluginId !== undefined ? { pluginId: context.pluginId } : {}),
          });
        }
        const body = this.safeDraft({ ...context, edc }, knowledgeId, a, topics, parsed.cardMeta, parsed.title,
          this.evidenceAttributesFromProfile(captureProjectId, edc), candidatePattern);
        this.assertCardConflictTargets(body);
        const record = this.store.insert(body, 0);
        // EL-10/CR05：候选唯一性与冲突检查用既有 store 在同事务完成；冲突保留 CANDIDATE 并写真实审计事件。
        if (candidatePattern !== undefined) {
          const patternStore = this.store as unknown as {
            experiencePatternInsert?: (input: unknown) => { duplicate: boolean };
            experiencePatternConflictCheck?: (input: unknown) => ConflictCheckResult;
          };
          if (typeof patternStore.experiencePatternInsert !== 'function'
            || typeof patternStore.experiencePatternConflictCheck !== 'function') {
            throw new Error(CANDIDATE_PATTERN_STORE_UNAVAILABLE);
          }
          patternStore.experiencePatternInsert(candidatePattern);
          const conflict = patternStore.experiencePatternConflictCheck(candidatePattern);
          if (conflict.conflict && conflict.event !== null) {
            this.store.event(record.knowledgeId, record.revision, KNOWLEDGE_CONFLICT_SUSPECTED, conflict.event,
              { orgId: context.orgId as string, region: context.region as string });
          }
        }
        this.store.saveSnapshot(key, { fingerprint, knowledgeId: record.knowledgeId, revision: record.revision });
        this.store.learningCaseUpdateStatus(source.caseId, 'PROPOSED', {
          knowledgeId: record.knowledgeId,
          revision: record.revision,
          proposedAt: new Date().toISOString(),
          proposedBy: actor,
          sourceCaseId: source.caseId,
          ...(a.syntheticCases.length ? { syntheticCases: a.syntheticCases.map((item) => ({ ...item })) } : {}),
          hygiene: { ...hygieneHits },
        });
        bindClinicalSource(this.legacyStore, record, current, actor);
        // 自动验证入队：与候选落库同事务（要么候选与任务都在，要么都不在），失败即整体回滚可重试。
        // KNW-07：按批准目录（已装插件工厂清单）匹配验证器；匹配不到由 enqueue 落分诊记录，不再直接 DEAD。
        const approvedValidators = this.autoValidatorIds(context.pluginId);
        // Phase 0 风险边界（用户 2026-12-21 裁定）：自动激活仅限低风险技术类。非 LOW 风险候选不入自动
        // 验证队列，留 hash-chain 事件（AUTO_VALIDATION_WITHHELD_RISK，含判定依据）走人工复核；
        // 已装工厂为空时保持 KNW-07 既有分诊口径不变。
        if (approvedValidators.length > 0 && !autoActivationEligible(record)) {
          this.store.event(record.knowledgeId, record.revision, 'AUTO_VALIDATION_WITHHELD_RISK', {
            risk: classifyKnowledgeRisk(record),
            reason: riskReasonOf(record),
            validatorIds: [...approvedValidators],
          });
        } else {
          validationTaskModule.enqueueValidationTask(this.legacyStore, {
            context,
            record,
            validatorId: approvedValidators[0] ?? '',
            approvedValidatorIds: approvedValidators,
          });
        }
        return { status: 'DELIVERED', knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest, duplicate: false };
      });
    } catch (error) {
      if (isRetryableStorageError(error)) return { status: 'RETRY', code: 'KNOWLEDGE_CAPTURE_RETRY' };
      throw error;
    }
  }
  private safeDraft(
    context: Pick<KnowledgeContext, 'pluginId' | 'orgId' | 'region' | 'roleId'> & RunBindingEdcSource,
    knowledgeId: string,
    a: SafeAbstraction,
    topics: readonly string[] = [],
    cardMeta?: CardMeta | null,
    title?: string,
    evidenceAttributes?: EvidenceAttributes,
    pattern?: ExperiencePatternV1,
  ): KnowledgeDraft {
    // 候选按 ADR-0005 D3 去项目化：plugin scope 草稿不得携带 projectId（schema 也拒绝该组合）。
    const { pluginId, orgId, region } = context;
    // KNW-04：沉淀时写入源 EDC——edc 标签与 appliesTo 只从 Run 绑定带入，空绑定仍为空（不伪造）。
    const edcTags = edcTagsFromBinding(context);
    // Phase 0 role 贯通：capture 上下文带 roleId 时写入记录 roles（检索 role 过滤的唯一数据来源）。
    const { roleId } = context;
    return normalizeDraft({
      knowledgeId, scope: 'plugin', pluginId,
      ...(orgId !== undefined ? { orgId } : {}),
      ...(region !== undefined ? { region } : {}), kind: edcTags.kind ?? 'technical_method',
      ...(roleId !== undefined ? { roles: [roleId] } : {}),
      title: title ?? `Safe abstraction ${a.version}`, problemSignal: a.applicability.join('\n'),
      cause: 'Checked reusable abstraction; not a source incident record.', method: a.method,
      scenarios: [], edc: edcTags.edc, topics: [...topics],
      // appliesTo（`edc:<族>` / `page:<页>`）作为适用前提落库：正文/检索口径不变，只是可读的适用面声明。
      preconditions: [...new Set([...a.applicability, ...edcTags.appliesTo])],
      notApplicable: a.limitations, counterexamples: a.syntheticCases.map(c => JSON.stringify(c)),
      // Source category only: never copy incident identifiers or source fragments.
      // Independent content-bound validation is still required for activation.
      sources: ['safe-abstraction/synthetic-cases'], claims: [a.validationStrategy],
      // KT-1：卡元数据随草稿落盘（封闭键已在 parseCardMeta/normalizeDraft 校验）；null = 非卡，不写入。
      ...(cardMeta ? { cardMeta } : {}),
      // KNW-15：项目档案派生的去项目化维度随草稿落盘（封闭键与取值由 normalizeDraft 的
      // parseEvidenceAttributes 单点校验并派生 evidenceTags）；undefined = 无档案/全缺省，不写入。
      ...(evidenceAttributes ? { evidenceAttributes } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
    });
  }
  /** KNW-15：从项目档案（检索口径）派生沉淀用维度属性——只取高置信 phase/studyType；edcFamily 以
   *  本次 Run 绑定解析到的 EDC 为准（CR-03 主控裁定），绑定空才回退档案高置信 edcFamily；
   *  无档案或全缺省返回 undefined（不伪造）。档案读取/解析异常按维度未知处理（返回 undefined，
   *  不阻断 capture 与幂等重放，CR-02）；维度是平台事实，不走请求或模型输入。 */
  private evidenceAttributesFromProfile(projectId: string, boundEdc?: string): EvidenceAttributes | undefined {
    try {
      const retrieval = this.store.profileForRetrieval(projectId);
      if (!retrieval) return undefined;
      const facts = confirmedFacts(retrieval.profile);
      const binding = typeof boundEdc === 'string' && boundEdc.trim() !== '' ? boundEdc.trim() : undefined;
      const attributes: EvidenceAttributes = {
        ...(binding !== undefined ? { edcFamily: binding }
          : facts.edcFamily !== undefined ? { edcFamily: facts.edcFamily } : {}),
        ...(facts.phase !== undefined ? { phase: facts.phase } : {}),
        ...(facts.studyType !== undefined ? { studyType: facts.studyType } : {}),
      };
      return Object.keys(attributes).length > 0 ? attributes : undefined;
    } catch {
      // 档案损坏/不可解析：只省略该元数据维度，正文与既有审计链路照常（显式降维，不吞正文错误）。
      return undefined;
    }
  }
  /** KT-1/D-GAP2：卡声明的冲突目标必须真实存在且对卡的 scope 可达，否则拒绝写入。
   *  可达性：shared 只引用 shared；plugin 引用 shared 或同插件 plugin；project 只引用 shared 或同项目记录；
   *  租户/区域必须一致（借道 store 的 latest 修订与既有 visible() 语义，不让卡声明成为越权读取通道）。 */
  private assertCardConflictTargets(card: KnowledgeDraft): void {
    const meta = card.cardMeta;
    if (!meta) return;
    for (const ref of meta.conflictsWith) {
      if (ref.knowledgeId === card.knowledgeId) throw new Error('KNOWLEDGE_CARD_CONFLICT_TARGET_INVALID');
      const target = this.store.get(ref.knowledgeId);
      if (!target || !this.cardTargetReachable(card, target)) throw new Error('KNOWLEDGE_CARD_CONFLICT_TARGET_INVALID');
    }
  }
  private cardTargetReachable(card: KnowledgeDraft, target: KnowledgeRecord): boolean {
    if (target.orgId !== undefined && target.orgId !== card.orgId) return false;
    if (target.region !== undefined && target.region !== card.region) return false;
    if (card.scope === 'shared') return target.scope === 'shared';
    if (card.scope === 'plugin')
      return target.scope === 'shared' || (target.scope === 'plugin' && target.pluginId === card.pluginId);
    return target.scope === 'shared'
      || (target.scope === 'project' && target.projectId === card.projectId && target.pluginId === card.pluginId);
  }
  get agents(): KnowledgeAgentRegistry {
    return this.agentRegistry;
  }
  /** 由插件 bundle 在装配时注册自己的 manifest；卸载时只撤销本次注册的版本。 */
  registerAgentManifest(value: unknown): () => void {
    const result = this.agentRegistry.register(value);
    return () => {
      if (result.status === 'REGISTERED') this.agentRegistry.unregister(result.pluginId, result.version);
    };
  }
  close(): void {
    this.store.close();
  }
  /** WP-A：旧辅助模块（validation/release/review/personal/learning-cases/feedback-ledger 等域文件）
   *  仍按 SQLite 实现的 KnowledgeStore 形状收参，注入 PG 存储时这些路径是未收口的遗留面；
   *  断言只放宽编译期形状，不改变运行时行为，域文件收口后应删除。 */
  private get legacyStore(): KnowledgeStore {
    return this.store as KnowledgeStore;
  }
  /** 库文件路径（快照公式与只读绑定口共用；HTTP /snapshot/resolve 用它读库）。 */
  get storePath(): string {
    return this.store.path;
  }
  registerContribution(value: PluginContribution): () => void {
    identifier(value.pluginId);
    if (this.contributions.has(value.pluginId)) throw new Error('KNOWLEDGE_PLUGIN_ALREADY_REGISTERED');
    const contribution = structuredClone(value);
    for (const [key, values] of Object.entries(contribution.scenarioAliases)) {
      identifier(key);
      if (!Array.isArray(values)) throw new Error('KNOWLEDGE_ALIAS_INVALID');
      values.forEach(identifier);
    }
    this.contributions.set(value.pluginId, contribution);
    return () => {
      if (this.contributions.get(value.pluginId) === contribution) this.contributions.delete(value.pluginId);
    };
  }
  /** Only installed plugin code supplies executable validation. Never accept a validator from capture JSON.
   *  KNW-08：配置 requireApprovedValidators 后，套件必须已按同一登记摘要入批准目录，否则拒绝登记。 */
  registerValidator(pluginId: string, suite: ValidationSuite): () => void {
    identifier(pluginId);
    identifier(suite.id);
    identifier(suite.version);
    if (this.requireApprovedValidators) this.suiteCatalogue.assertRegistered(pluginId, suite);
    const key = `${pluginId}:${suite.id}`;
    if (this.suites.has(key)) throw new Error('KNOWLEDGE_VALIDATOR_ALREADY_REGISTERED');
    const cases = structuredClone(suite.cases),
      knowledgeIds = [...suite.knowledgeIds];
    if (!knowledgeIds.length) throw new Error('KNOWLEDGE_VALIDATOR_TARGET_REQUIRED');
    knowledgeIds.forEach(identifier);
    if (
      !cases.length ||
      new Set(cases.map((c) => c.id)).size !== cases.length ||
      cases.some((c) => !['positive', 'negative', 'boundary'].includes(c.group))
    )
      throw new Error('KNOWLEDGE_CASES_INVALID');
    for (const c of cases) {
      identifier(c.id);
      canonical(c.input);
      canonical(c.expected);
    }
    const coverage = (suite.coverage ?? []).map((entry) => {
      identifier(entry.knowledgeId);
      if (!knowledgeIds.includes(entry.knowledgeId)) throw new Error('KNOWLEDGE_COVERAGE_TARGET_MISMATCH');
      if (typeof entry.candidateDigest !== 'string' || !/^[a-f0-9]{64}$/.test(entry.candidateDigest))
        throw new Error('KNOWLEDGE_COVERAGE_DIGEST_INVALID');
      const claims = [...new Set(entry.claims.map((claim) => (typeof claim === 'string' ? claim.trim() : claim)))];
      if (claims.some((claim) => typeof claim !== 'string' || !claim.trim() || claim.length > 512))
        throw new Error('KNOWLEDGE_COVERAGE_INVALID');
      const suiteCaseIds = new Set(suite.cases.map((c) => c.id));
      const evidence = (entry.evidence ?? []).map((item) => {
        identifier(item.suiteId);
        if (typeof item.suiteVersion !== 'string' || !item.suiteVersion.trim() || item.suiteVersion.length > 64)
          throw new Error('KNOWLEDGE_CLAIM_EVIDENCE_INVALID');
        if (!Array.isArray(item.caseIds) || !item.caseIds.length || item.caseIds.length > 128 ||
          item.caseIds.some((caseId) => typeof caseId !== 'string' || !suiteCaseIds.has(caseId)))
          throw new Error('KNOWLEDGE_CLAIM_EVIDENCE_CASE_INVALID');
        return Object.freeze({ suiteId: item.suiteId, suiteVersion: item.suiteVersion, caseIds: Object.freeze([...new Set(item.caseIds)]) });
      });
      if (new Set(evidence.map((item) => item.suiteId)).size !== evidence.length)
        throw new Error('KNOWLEDGE_CLAIM_EVIDENCE_DUPLICATE');
      // H03-02：claim→结构化断言映射在注册时校验（安装元数据，绝不来自候选正文/模型输入）。
      const claimChecks = (entry.claimChecks ?? []).map((check) => {
        if (typeof check.claimId !== 'string' || !check.claimId.trim() || check.claimId.length > 160)
          throw new Error('KNOWLEDGE_CLAIM_CHECK_INVALID');
        if (typeof check.claim !== 'string' || !check.claim.trim() || check.claim.length > 512)
          throw new Error('KNOWLEDGE_CLAIM_CHECK_INVALID');
        if (!claims.includes(check.claim)) throw new Error('KNOWLEDGE_CLAIM_CHECK_NOT_A_CLAIM');
        if (typeof check.checkType !== 'string' || !check.checkType.trim() || check.checkType.length > 64)
          throw new Error('KNOWLEDGE_CLAIM_CHECK_INVALID');
        if (check.checkArgs !== undefined) canonical(check.checkArgs);
        if (!Array.isArray(check.caseIds) || !check.caseIds.length ||
          check.caseIds.some((caseId) => typeof caseId !== 'string' || !suiteCaseIds.has(caseId)))
          throw new Error('KNOWLEDGE_CLAIM_CHECK_CASE_INVALID');
        return Object.freeze({
          claimId: check.claimId,
          claim: check.claim,
          checkType: check.checkType,
          ...(check.checkArgs !== undefined ? { checkArgs: Object.freeze({ ...check.checkArgs }) } : {}),
          caseIds: Object.freeze([...new Set(check.caseIds)]),
        });
      });
      if (new Set(claimChecks.map((check) => check.claimId)).size !== claimChecks.length)
        throw new Error('KNOWLEDGE_CLAIM_CHECK_DUPLICATE');
      if (new Set(claimChecks.map((check) => check.claim)).size !== claimChecks.length)
        throw new Error('KNOWLEDGE_CLAIM_CHECK_DUPLICATE');
      return Object.freeze({
        knowledgeId: entry.knowledgeId,
        candidateDigest: entry.candidateDigest,
        claims: Object.freeze(claims),
        evidence: Object.freeze(evidence),
        claimChecks: Object.freeze(claimChecks),
      });
    });
    if (new Set(coverage.map((entry) => entry.knowledgeId)).size !== coverage.length)
      throw new Error('KNOWLEDGE_COVERAGE_DUPLICATE');
    const registered = freezeMetadata({ ...suite, knowledgeIds, cases, coverage });
    this.suites.set(key, registered);
    // KNW-26：同 id 套件换版是变更事件——受影响知识置 PENDING_VALIDATION 并复用重评队列。
    const priorVersion = this.suiteVersions.get(key);
    this.suiteVersions.set(key, suite.version);
    if (priorVersion !== undefined && priorVersion !== suite.version) {
      for (const knowledgeId of knowledgeIds) {
        const target = this.store.get(knowledgeId);
        if (target) this.store.recordChangeImpact({
          knowledgeId,
          revision: target.revision,
          changeKind: 'SUITE_CHANGED',
          actor: 'system:suite-registry',
        });
      }
    }
    return () => {
      if (this.suites.get(key) === registered) this.suites.delete(key);
    };
  }
  /** KNW-26：权利/权威到期是变更事件——评估路径首次发现过期即落影响索引；同一 knowledge+revision
   *  由影响索引幂等键去重，重复检索不产生噪声。 */
  private recordRightsExpiredImpact(record: KnowledgeRecord): void {
    const expiresAt = record.authority?.expiresAt;
    if (expiresAt === undefined || expiresAt >= new Date().toISOString().slice(0, 10)) return;
    this.store.recordChangeImpact({
      knowledgeId: record.knowledgeId,
      revision: record.revision,
      changeKind: 'RIGHTS_EXPIRED',
      actor: 'system:authority-evaluation',
    });
  }
  /** KNW-26：路由变更（控制面 MODEL_ROUTE_CHANGED）的知识侧 API——按调用方给出的受影响知识逐条
   *  落影响索引并复用重评队列；routeId 只做留痕，不影响判定。控制面调用点不在本包，本次只提供入口。 */
  recordRouteChangeImpact(
    routeId: string,
    scope: { knowledgeIds: readonly string[]; projectId?: string; actor?: string },
  ): { routeId: string; recorded: number } {
    identifier(routeId);
    if (!Array.isArray(scope.knowledgeIds) || scope.knowledgeIds.length === 0 || scope.knowledgeIds.length > 1000)
      throw new Error('KNOWLEDGE_ROUTE_SCOPE_INVALID');
    if (scope.projectId !== undefined) identifier(scope.projectId);
    if (scope.actor !== undefined) identifier(scope.actor);
    const knowledgeIds = [...new Set(scope.knowledgeIds)];
    knowledgeIds.forEach(identifier);
    let recorded = 0;
    for (const knowledgeId of knowledgeIds) {
      const target = this.store.get(knowledgeId);
      if (!target || (scope.projectId !== undefined && target.projectId !== scope.projectId)) continue;
      if (this.store.recordChangeImpact({
        knowledgeId,
        revision: target.revision,
        changeKind: 'ROUTE_CHANGED',
        actor: scope.actor ?? `system:model-route:${routeId}`,
      })) recorded += 1;
    }
    return { routeId, recorded };
  }
  /** KNW-26：文控源↔知识记录链接（导入/发布路径调用）——登记该知识修订引用哪个来源修订；
   *  来源换版时 registry.registerSource 据此反查并落 SOURCE_CHANGED 影响。控制面接线点不在本包，
   *  本次只提供公开入口。目标 knowledge@revision 必须已存在，避免映射指向不存在的修订。 */
  linkKnowledgeToSource(knowledgeId: string, revision: number, sourceId: string, sourceRevision: number): void {
    identifier(knowledgeId);
    identifier(sourceId);
    if (!Number.isInteger(revision) || revision < 1) throw new Error('KNOWLEDGE_SOURCE_LINK_INVALID');
    if (!Number.isInteger(sourceRevision) || sourceRevision < 1) throw new Error('KNOWLEDGE_SOURCE_LINK_INVALID');
    if (!this.store.get(knowledgeId, revision)) throw new Error('KNOWLEDGE_SOURCE_LINK_TARGET_UNKNOWN');
    this.store.linkKnowledgeSource({ knowledgeId, revision, sourceId, sourceRevision });
  }
  /** KNW-26：文控源登记入口——首次登记只落来源行；显式修订且来源已有历史修订时，
   *  经 SourceChangeImpactSink 对引用该来源的知识逐条落 SOURCE_CHANGED 影响。
   *  登记委托给 store 自身的连接（SQLite 用库连接、PG 用 PG 连接），不另开第二个连接。 */
  registerKnowledgeSource(input: { source: SourceRegistration; actor: string }): SourceRegistrationResult {
    identifier(input.actor);
    if (input.source === null || typeof input.source !== 'object' || Array.isArray(input.source))
      throw new Error('KNOWLEDGE_SOURCE_INPUT_INVALID');
    const store = this.store as unknown as {
      registerSource?: (source: SourceRegistration, actor: string, impact?: SourceChangeImpactSink) => SourceRegistrationResult;
    };
    if (typeof store.registerSource !== 'function') throw new Error('KNOWLEDGE_SOURCE_STORE_UNSUPPORTED');
    const impact: SourceChangeImpactSink = {
      knowledgeLinkedToSource: (sourceId) => this.store.knowledgeLinkedToSource(sourceId),
      recordChangeImpact: (entry) => this.store.recordChangeImpact(entry),
    };
    return store.registerSource(input.source, input.actor, impact);
  }
  /** 动态验证套件工厂：候选提交后才存在，所以套件必须按候选运行时构造。
   *  只有已安装插件代码能注册；工厂输出在解析时按最小不变量复核（id 对应、目标包含、三组用例齐全），
   *  更严格的摘要/覆盖校验仍由 V-01/V-02 执行。 */
  registerValidatorFactory(
    pluginId: string,
    validatorId: string,
    factory: (record: KnowledgeRecord) => ValidationSuite | undefined,
  ): () => void {
    identifier(pluginId);
    identifier(validatorId);
    const key = `${pluginId}:${validatorId}`;
    if (this.validatorFactories.has(key)) throw new Error('KNOWLEDGE_VALIDATOR_ALREADY_REGISTERED');
    this.validatorFactories.set(key, factory);
    return () => {
      if (this.validatorFactories.get(key) === factory) this.validatorFactories.delete(key);
    };
  }
  /** 默认/通配动态验证套件工厂：按 validatorId 登记，对未显式注册同 id 工厂的插件生效
   *  （显式 plugin 工厂优先）。只由受信装配层注册；工厂本身仍按候选记录构造并绑定内容摘要。 */
  registerDefaultValidatorFactory(
    validatorId: string,
    factory: (record: KnowledgeRecord) => ValidationSuite | undefined,
  ): () => void {
    identifier(validatorId);
    if (this.defaultValidatorFactories.has(validatorId)) throw new Error('KNOWLEDGE_VALIDATOR_ALREADY_REGISTERED');
    this.defaultValidatorFactories.set(validatorId, factory);
    return () => {
      if (this.defaultValidatorFactories.get(validatorId) === factory) this.defaultValidatorFactories.delete(validatorId);
    };
  }
  /** 插件可自动验证的验证器 id（已安装工厂优先，显式 plugin 工厂优先于默认工厂）。空数组表示无覆盖。 */
  validatorIds(pluginId: string): string[] {
    identifier(pluginId);
    const ids = new Set<string>();
    for (const key of this.validatorFactories.keys()) {
      if (key.startsWith(`${pluginId}:`)) ids.add(key.slice(pluginId.length + 1));
    }
    for (const key of this.suites.keys()) {
      if (key.startsWith(`${pluginId}:`)) ids.add(key.slice(pluginId.length + 1));
    }
    for (const validatorId of this.defaultValidatorIdsFor(pluginId)) ids.add(validatorId);
    return [...ids].sort();
  }
  /** 默认工厂里未被同插件显式工厂覆盖的 validatorId（显式按 pluginId:validatorId 优先）。 */
  private defaultValidatorIdsFor(pluginId: string): string[] {
    const ids: string[] = [];
    for (const validatorId of this.defaultValidatorFactories.keys()) {
      if (!this.validatorFactories.has(`${pluginId}:${validatorId}`)) ids.push(validatorId);
    }
    return ids.sort();
  }
  /** 仅为**动态候选**入队选择验证器：只认已安装工厂（显式 plugin 工厂优先，其次默认工厂）。
   *  静态套件绑定的是已知知识 id，对新捕获的候选天然不覆盖——把它们排进任务只会产生必然失败的 DEAD 噪音。 */
  private autoValidatorIds(pluginId: string): string[] {
    const explicit: string[] = [];
    for (const key of this.validatorFactories.keys()) {
      if (key.startsWith(`${pluginId}:`)) explicit.push(key.slice(pluginId.length + 1));
    }
    // 显式 plugin 工厂排在默认工厂之前：approvedValidators[0] 优先选显式验证器。
    return [...new Set([...explicit.sort(), ...this.defaultValidatorIdsFor(pluginId)])];
  }
  private resolveSuite(pluginId: string, validatorId: string, record: KnowledgeRecord): ValidationSuite | undefined {
    // 显式 plugin 工厂优先；缺省回落到同 id 的默认/通配工厂。
    const factory = this.validatorFactories.get(`${pluginId}:${validatorId}`)
      ?? this.defaultValidatorFactories.get(validatorId);
    if (!factory) return undefined;
    let suite: ValidationSuite | undefined;
    try {
      suite = factory(record);
    } catch {
      return undefined;
    }
    if (!suite || suite.id !== validatorId) return undefined;
    if (!suite.knowledgeIds.includes(record.knowledgeId)) return undefined;
    if (!['positive', 'negative', 'boundary'].every((group) => suite!.cases.some((testCase) => testCase.group === group))) return undefined;
    // KNW-08：强制准入时，工厂产出的套件必须按当前登记摘要入过批准目录，否则不参与验证。
    if (this.requireApprovedValidators && !this.suiteCatalogue.isRegistered(pluginId, suite)) return undefined;
    return suite;
  }
  /** KNW-08：具名独立批准一套已安装套件并写入批准目录。批准人必须与作者不同；登记摘要由服务
   *  自己按 validatorDigest 复算，调用方不能自报摘要。 */
  admitValidationSuite(
    pluginId: string,
    suite: ValidationSuite,
    input: { authorId: string; approverId: string; approvedAt?: string },
  ): ApprovedSuiteRecord {
    identifier(pluginId);
    identifier(suite.id);
    identifier(suite.version);
    const record = approveSuiteVersion({
      pluginId,
      suiteId: suite.id,
      version: suite.version,
      validatorDigest: validatorDigest(suite),
      authorId: input.authorId,
      approverId: input.approverId,
      approvedAt: input.approvedAt ?? new Date().toISOString(),
    });
    this.suiteCatalogue.admit(record);
    return record;
  }
  /** KNW-08：把「起草 → 具名独立批准」的结论接到批准目录。起草口径的批准与套件摘要先由
   *  admitToCatalogue 逐项复核，再绑定安装套件的登记摘要；两者 id/版本不符即拒。 */
  admitDraftedSuite(
    pluginId: string,
    drafted: DraftedSuite,
    installed: ValidationSuite,
    admittedAt?: string,
  ): ApprovedSuiteRecord {
    identifier(pluginId);
    const admission = admitToCatalogue(drafted, admittedAt);
    if (admission.suiteId !== installed.id || admission.version !== installed.version) {
      throw new Error('KNOWLEDGE_SUITE_APPROVAL_INVALID:installed-mismatch');
    }
    const base = {
      pluginId,
      suiteId: installed.id,
      version: installed.version,
      validatorDigest: validatorDigest(installed),
      approverId: admission.approverId,
      approvedAt: admission.approvedAt,
    };
    const record: ApprovedSuiteRecord = { ...base, signature: suiteAdmissionSignatureOf(base) };
    this.suiteCatalogue.admit(record);
    return record;
  }
  /** KNW-08 读口：当前批准目录条目（按插件:套件@版本排序）。 */
  approvedValidationSuites(): ApprovedSuiteRecord[] {
    return this.suiteCatalogue.list();
  }
  private visible(context: KnowledgeContext, record: KnowledgeRecord): boolean {
    // 租户/区域来自可信上下文：非空记录必须匹配；NULL 旧行保留本地兼容可见性（未猜测归属）。
    if (record.orgId !== undefined && record.orgId !== context.orgId) return false;
    if (record.region !== undefined && record.region !== context.region) return false;
    return (
      record.scope === 'shared' ||
      (record.pluginId === context.pluginId && (record.scope === 'plugin' || record.projectId === context.projectId))
    );
  }
  get(context: KnowledgeContext, id: string, revision?: number): KnowledgeRecord {
    validateContext(context);
    identifier(id);
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1))
      throw new Error('KNOWLEDGE_REVISION_INVALID');
    // v21（STG-08）：按可信上下文限定租户命名空间再读——两个租户的同名同修订各自读回自己的行。
    // 精确命名空间未命中时回落无命名空间读，由 visible() 定可见性：带归属的行必须与上下文一致，
    // 归属不明（NULL/''）的旧行保留本地兼容（review.ts visible 同口径），不猜测归属。
    const tenant = { orgId: context.orgId, region: context.region };
    const record = this.store.get(id, revision, tenant)
      ?? ((context.orgId !== undefined || context.region !== undefined) ? this.store.get(id, revision) : undefined);
    if (!record || !this.visible(context, record)) throw new Error('KNOWLEDGE_NOT_FOUND');
    return record;
  }
  /** 只读候选内容投影（operator/service）：返回 title、topics、state、claims、method 与
   *  abstraction 六字段。abstraction 从落库字段还原：applicability 取 problemSignal 按行拆分
   *  （缺省回退 preconditions），validationStrategy 取 claims[0]，limitations 取 notApplicable，
   *  syntheticCases 取 counterexamples，version 仅在默认标题中可还原、否则记为 unknown。 */
  readKnowledgeRevision(
    principal: KnowledgePrincipal,
    input: { pluginId: string; knowledgeId: string; revision?: number },
  ): {
    pluginId: string;
    knowledgeId: string;
    revision: number;
    title: string;
    topics: string[];
    state: KnowledgeRecord['state'];
    claims: string[];
    method: string;
    abstraction: SafeAbstraction;
    /** EL-10：仅当该修订确实存有显式完整模式且 EXPERIENCE_PATTERN_V1 开启时暴露；
     *  关态/历史无模式候选不返回字段（不得用于激活），读取按授权同租户同修订精确命中。 */
    pattern?: ExperiencePatternV1;
  } {
    if ((principal.kind ?? '') !== 'operator' && (principal.kind ?? '') !== 'service') {
      throw new Error('KNOWLEDGE_READ_FORBIDDEN');
    }
    const context: KnowledgeContext = {
      pluginId: input.pluginId,
      ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
      ...(principal.region !== undefined ? { region: principal.region } : {}),
    };
    const record = this.get(context, input.knowledgeId, input.revision);
    const claims = [...(record.claims ?? [])];
    const applicability = record.problemSignal
      ? record.problemSignal.split('\n').filter((line) => line.length > 0)
      : [...record.preconditions];
    const defaultTitle = /^Safe abstraction (\d{1,4}\.\d{1,4}\.\d{1,4})$/.exec(record.title);
    const syntheticCases: SafeAbstraction['syntheticCases'] = [];
    for (const raw of record.counterexamples) {
      try {
        const parsed = JSON.parse(raw) as { input?: unknown; expected?: unknown };
        if (typeof parsed?.input === 'string' && typeof parsed?.expected === 'string') {
          syntheticCases.push({ input: parsed.input, expected: parsed.expected });
        }
      } catch {
        // 非合成用例 JSON 的旧记录不计入 syntheticCases。
      }
    }
    return {
      pluginId: input.pluginId,
      knowledgeId: record.knowledgeId,
      revision: record.revision,
      title: record.title,
      topics: [...record.topics],
      state: record.state,
      claims,
      method: record.method,
      abstraction: {
        applicability,
        method: record.method,
        validationStrategy: claims[0] ?? '',
        limitations: [...record.notApplicable],
        syntheticCases,
        version: defaultTitle?.[1] ?? 'unknown',
      },
      ...(record.pattern !== undefined && experiencePatternV1Enabled() ? { pattern: record.pattern } : {}),
    };
  }
  private rejectLegacyExperienceWrite(): void {
    throw new Error('KNOWLEDGE_SAFE_ABSTRACT_REQUIRED');
  }
  /** FAL-10：登记区域可信撤回水位（operator/service 治理动作）。只升不降；
   *  区域有撤回台账而水位缺失或落后时，相关读取一律关闭。 */
  recordRevocationWatermark(
    principal: KnowledgePrincipal,
    input: { orgId: string; region: string; watermark: number },
  ): { orgId: string; region: string; watermark: number; raised: boolean } {
    if (principal.kind !== 'operator' && principal.kind !== 'service') {
      throw new Error('KNOWLEDGE_VALIDATION_FORBIDDEN');
    }
    if (typeof input?.orgId !== 'string' || !input.orgId.trim()) throw new Error('KNOWLEDGE_WATERMARK_INVALID');
    if (typeof input?.region !== 'string' || !input.region.trim()) throw new Error('KNOWLEDGE_WATERMARK_INVALID');
    if (!Number.isSafeInteger(input.watermark) || input.watermark < 0) throw new Error('KNOWLEDGE_WATERMARK_INVALID');
    // 跨租户不能替别人登记水位：主体带 orgId/region 时必须与入参一致。
    if (principal.orgId !== undefined && principal.orgId !== input.orgId) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    if (principal.region !== undefined && principal.region !== input.region) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    const recorded = this.store.regionWatermarkRecord(input.orgId, input.region, input.watermark, new Date().toISOString());
    return { orgId: input.orgId, region: input.region, ...recorded };
  }
  /** FAL-10：读侧守卫——区域撤回台账存在而可信水位缺失/落后即关闭读取（fail-closed）。 */
  private assertRegionWatermarkOpen(context: KnowledgeContext): void {
    const verdict = regionWatermarkVerdict(
      this.store.regionRevocationState(context.orgId ?? '', context.region ?? ''),
    );
    if (verdict.status === 'CLOSED') throw new Error(REGION_WATERMARK_UNTRUSTED);
  }
  /** KNW-24：可读版本（译文/可读摘要）判定——可读文本的来源修订或摘要版本对不上时，
   *  该可读版本生成的结论必须停止（回获准原文定位或等人确认）。不存在/无权仍按不存在掩蔽。 */
  readableFreshness(context: KnowledgeContext, id: string, revision?: number): {
    knowledgeId: string;
    revision: number;
    readable: ReadableVerdict;
  } {
    const record = this.get(context, id, revision);
    return { knowledgeId: record.knowledgeId, revision: record.revision, readable: translationFreshness(record) };
  }
  capture(
    context: KnowledgeContext & RunBindingEdcSource,
    value: KnowledgeDraft | SafeSeed,
    expectedRevision = 0,
    pattern?: unknown,
  ): KnowledgeRecord {
    // L01-C：学习闭环可被运行时停用；停用只关经验写入，插件种子导入（importSeeds 自有路径）
    // 与普通检索/验证/消费不受影响。
    this.ensureLearningEnabled(context);
    const seed = parseSafeSeed(value);
    if (!seed) throw new Error('KNOWLEDGE_SAFE_ABSTRACT_REQUIRED');
    // EL-10/CR02：普通 capture 没有权威 Run/个案可信项目可核验 pattern.scope.projectId，模式一律拒绝；
    // 模式只能经 captureSafeAbstract（受信项目+可见真实个案+真实双证据绑定）写入。
    if (pattern !== undefined) {
      parseCandidatePatternForWrite(pattern);
      throw new Error(CANDIDATE_PATTERN_TRUSTED_PROJECT_REQUIRED);
    }
    // KNW-04：Run 绑定可带入 edc/appliesTo（只收绑定声明，不接受正文或路径）。
    if (Object.keys(context).some(key => !['pluginId', 'orgId', 'region', 'edc', 'appliesTo', 'edcFamilies'].includes(key)))
      throw new Error('KNOWLEDGE_SAFE_SHAPE_INVALID');
    validateContext(context);
    const decision = checkSafeAbstraction(seed.abstraction, this.safetyChecker, seed.topics);
    if (decision === 'UNAVAILABLE') throw new Error('KNOWLEDGE_SAFETY_UNAVAILABLE');
    if (decision !== 'ALLOW') throw new Error('KNOWLEDGE_SAFETY_REJECTED');
    const body = this.safeDraft(context, seed.knowledgeId, seed.abstraction, seed.topics, seed.cardMeta,
      undefined, undefined);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('KNOWLEDGE_REVISION_INVALID');
    // 租户/区域以可信上下文为准：候选未声明时盖章，已声明时必须与上下文一致（不得靠工具参数跨租户写入）。
    if (body.orgId === undefined && context.orgId !== undefined) body.orgId = context.orgId;
    else if (body.orgId !== undefined && body.orgId !== context.orgId) throw new Error('KNOWLEDGE_CONTEXT_MISMATCH');
    if (body.region === undefined && context.region !== undefined) body.region = context.region;
    else if (body.region !== undefined && body.region !== context.region) throw new Error('KNOWLEDGE_CONTEXT_MISMATCH');
    if (!this.visible(context, { ...body, revision: 0, contentDigest: '', state: 'CANDIDATE', createdAt: '' }))
      throw new Error('KNOWLEDGE_CONTEXT_MISMATCH');
    return this.store.transaction(() => {
      this.assertCardConflictTargets(body);
      return this.store.insert(body, expectedRevision);
    });
  }
  /** KA12：从可信运行事件自动提炼候选。事件由平台/Worker 提供，模型只可补充方法语义；
   *  runId 与摘要不可由模型自报为“已验证”。候选仍为 CANDIDATE，激活仍走 claims/coverage。 */
  captureFromRunEvent(
    context: KnowledgeContext,
    event: { kind: NonNullable<KnowledgeDraft['eventRef']>['kind']; runId: string; inputDigest?: string; artifactDigest?: string },
    draft: Omit<KnowledgeDraft, 'eventRef'>,
  ): KnowledgeRecord {
    if (!context.orgId || !context.projectId) throw new Error('KNOWLEDGE_EVENT_CONTEXT_REQUIRED');
    return this.capture(context, {
      ...draft,
      eventRef: {
        kind: event.kind,
        runId: event.runId,
        ...(event.inputDigest !== undefined ? { inputDigest: event.inputDigest } : {}),
        ...(event.artifactDigest !== undefined ? { artifactDigest: event.artifactDigest } : {}),
        at: new Date().toISOString(),
      },
    });
  }
  /** 运行事件投影（M2-02 / ADR-0005 D2）：同一 (eventId, contributor, projectionVersion) 只产生一个结局。
   *  重复投递返回原结局；无证据时显式记录待处理/无法提炼；失败只记台账，不改写业务 Run 状态。
   *  L-B 收窄：投影只接受无 draft 的个案结局（draft 路径保持关闭）；PENDING_ANALYSIS 同时打开
   *  学习个案（幂等键自带），个案永远不是知识——不进修订表、不进索引、不进快照。 */
  captureFromProjection(
    context: KnowledgeContext,
    input: {
      event: LearningCaseSourceEvent & {
        /** KNW-30：事件关联的个案；显式 adoption 缺省时按它读持久化分诊记录重建采用资格。 */
        caseId?: string;
        /** KNW-30：个案 ID 的兼容字段名；caseId 缺省时按它回退。 */
        sourceCaseId?: string;
      };
      draft?: Omit<KnowledgeDraft, 'eventRef'>;
      disposition?: 'PENDING_ANALYSIS' | 'NO_REUSABLE_CONCLUSION';
      /** KNW-30：分诊采用资格（显式优先）；缺省时按事件个案读持久化分诊记录，仍无记录则跳过门、保持现状。 */
      adoption?: AdoptionEligibility;
    },
  ): { projectionKey: string; outcome: ProjectionOutcome; duplicate: boolean; knowledgeId?: string; reason?: string } {
    this.ensureLearningEnabled(context);
    validateContext(context);
    identifier(input.event.eventId);
    identifier(input.event.contributor);
    identifier(input.event.projectionVersion);
    identifier(input.event.runId);
    // draft 路径继续关闭：候选只能经 captureSafeAbstract + 来源个案（ADR-0005 D3）。
    if (input.draft) throw new Error('KNOWLEDGE_SAFE_ABSTRACT_REQUIRED');
    if (!context.projectId) throw new Error('KNOWLEDGE_EVENT_CONTEXT_REQUIRED');
    const sourceEvent = parseLearningCaseSourceEvent(input.event, context.pluginId);
    const outcome: ProjectionOutcome = input.disposition ?? 'NO_REUSABLE_CONCLUSION';
    if (outcome !== 'PENDING_ANALYSIS' && outcome !== 'NO_REUSABLE_CONCLUSION')
      throw new Error('LEARNING_CASE_SOURCE_INVALID');
    // 旧事件沿用全局三元键。临床事件在全局投影表采用租户内别名，避免 kp_event
    // 的跨组织冲突和明文 Run 暴露；完整来源只在项目个案中保留。
    const clinical = sourceEvent.semantics?.clinical;
    const eventId = clinical ? 'clinical:' + digest({
      orgId: context.orgId ?? '', region: context.region ?? '', pluginId: context.pluginId, eventId: sourceEvent.eventId,
    }) : sourceEvent.eventId;
    const { contributor, projectionVersion } = sourceEvent;
    const projectionKey = digest({ eventId, contributor, projectionVersion });
    const sourceDigest = clinical ? digest({ projectId: context.projectId, sourceEvent }) : undefined;
    const projectionScopeV1 = projectionScope(context);
    const replay = (existing: ProjectionRecord) => {
      if (!visibleProjection(existing, context.pluginId, projectionScopeV1))
        throw new Error('LEARNING_CASE_EVENT_CONFLICT');
      const detail = existing.detail as { sourceDigest?: string } | undefined;
      if ((clinical || detail?.sourceDigest !== undefined) &&
        (existing.outcome !== outcome || detail?.sourceDigest !== sourceDigest || existing.pluginId !== context.pluginId))
        throw new Error('LEARNING_CASE_EVENT_CONFLICT');
      return {
        projectionKey,
        outcome: existing.outcome,
        duplicate: true,
        ...(existing.knowledgeId !== undefined ? { knowledgeId: existing.knowledgeId } : {}),
      };
    };
    const commit = () => this.store.transaction(() => {
      const existing = this.store.projection(projectionKey);
      if (existing) return replay(existing);
      // 投影和个案同一事务。校验、入库任一步异常都不能留下“已处理”投影。
      this.store.recordProjection({
        projectionKey, pluginId: context.pluginId, eventId, contributor, projectionVersion, outcome,
        detail: {
          reason: 'NO_DRAFT_SUPPLIED', projectionScopeV1,
          ...(clinical ? { sourceDigest } : { runId: sourceEvent.runId }),
        },
        createdAt: new Date().toISOString(),
      });
      if (outcome === 'PENDING_ANALYSIS') {
        const signalKind = PROJECTION_LEARNING_SIGNAL[sourceEvent.kind];
        if (signalKind) {
          // KNW-30：显式 adoption 优先，缺省时按事件个案读持久化分诊。
          const adoption = input.adoption ?? this.triageAdoption(input.event.caseId ?? input.event.sourceCaseId);
          if (adoption) {
            const gate = adoptionGate(adoption);
            if (gate !== null) return { projectionKey, outcome, duplicate: false, reason: gate };
          }
          const port = knowledgeStoreLearningCasePort(this.legacyStore);
          const dispatched = dispatchLearningSignal({
            kind: signalKind,
            payload: sourceEvent,
            context,
            port: {
              findByKey: port.findByKey,
              insertCase: (record) => port.insertCase({ ...record, sourceEvent }),
            },
            ...(signalKind === 'run.succeeded' ? { budget: this.learningBudgetGate(context) } : {}),
          });
          if (!dispatched.opened && dispatched.reason === 'BUDGET_EXCEEDED')
            return { projectionKey, outcome, duplicate: false, reason: 'BUDGET_EXCEEDED' };
        } else {
          // 人工纠正、审阅备注等完整保留与 HTTP 开案相同的受控语义及不可变证据引用。
          learningCasesModule.learningCaseOpen(this.legacyStore, context, {
            sourceEvent, hypothesisKey: 'PENDING_ANALYSIS',
          });
        }
      }
      return { projectionKey, outcome, duplicate: false };
    });
    try {
      return commit();
    } catch (error) {
      // 并发同键的输家须等事务回滚后才能读赢家，仍执行相同的内容冲突校验。
      if ((error as { code?: string } | null)?.code === '23505') {
        const winner = this.store.projection(projectionKey);
        if (winner) return replay(winner);
      }
      throw error;
    }
  }
  /** KNW-30：登记分诊决定——先过闸门（个案/授权/独立/计划），过则 UPSERT 持久化。
   *  拒绝时抛 KNOWLEDGE_TRIAGE_REJECTED:<门码>，不落库；adoption 只收采用四项前提，
   *  个案与类别取自决定本身，避免两处口径漂移。 */
  recordTriageDecision(input: {
    decision: TriageDecision;
    authorizedSubjects: readonly string[];
    approvedPlanIds: readonly string[];
    adoption?: Omit<AdoptionEligibility, 'caseId' | 'category'>;
  }): TriageDecisionRow {
    const gate = validateTriageDecision({
      decision: input.decision,
      authorizedSubjects: input.authorizedSubjects,
      approvedPlanIds: input.approvedPlanIds,
    });
    if (gate !== null) throw new Error(`KNOWLEDGE_TRIAGE_REJECTED:${gate}`);
    const record: TriageDecisionRow = {
      caseId: input.decision.caseId,
      category: input.decision.category,
      decidedBy: { subject: input.decision.decidedBy.subject, independent: input.decision.decidedBy.independent === true },
      planId: input.decision.planId,
      reasons: Array.isArray(input.decision.reasons) ? [...input.decision.reasons] : [],
      deprojected: input.adoption?.deprojected === true,
      deduplicated: input.adoption?.deduplicated === true,
      independentlyVerified: input.adoption?.independentlyVerified === true,
      audiencePublished: input.adoption?.audiencePublished === true,
      at: input.decision.at,
      createdAt: new Date().toISOString(),
    };
    this.store.triageDecisionUpsert(record);
    return record;
  }
  /** KNW-19：通用 taxonomy 登记（operator/service 治理动作；actor 取连接身份）。 */
  registerTaxonomyTerm(principal: KnowledgePrincipal, term: TaxonomyTermInput): TaxonomyTermView {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_TAXONOMY_NOT_ALLOWED');
    this.store.registerTaxonomyTerm(term, principal.actorId);
    const [view] = this.store
      .listTaxonomyTerms({ taxonomyVersion: term.taxonomyVersion, namespace: term.namespace })
      .filter((row) => row.termId === term.termId);
    if (!view) throw new Error('KNOWLEDGE_TAXONOMY_TERM_MISSING');
    return view;
  }
  /** KNW-19：按版本/命名空间读取术语（检索与装配按命名空间过滤的读口）。 */
  listTaxonomyTerms(principal: KnowledgePrincipal, query: ListTermsQuery): TaxonomyTermView[] {
    void principal;
    return this.store.listTaxonomyTerms(query);
  }
  /** KNW-19：按别名解析规范 term_id（命名空间参与消歧）。 */
  resolveTaxonomyTerm(principal: KnowledgePrincipal, query: ResolveTermQuery): TermResolution {
    void principal;
    return this.store.resolveTaxonomyTerm(query);
  }
  /** PRJ-05：项目档案人工更正——operator 治理动作；actor 取连接身份，留痕与学习信号由更正事务写入。 */
  correctProjectProfile(
    principal: KnowledgePrincipal,
    input: Omit<ProfileCorrectionInput, 'actor'>,
  ): ProfileCorrectionResult {
    if (principal.kind !== 'operator') throw new Error('KNOWLEDGE_PROFILE_CORRECTION_NOT_ALLOWED');
    return this.store.applyProfileCorrection({ ...input, actor: principal.actorId });
  }
  /** PRJ-02/04：项目档案抽取登记——执行域插件提取的方案/ALS 档案经控制面校验后按修订登记；
   *  operator/service 治理动作，actor 取连接身份（请求体不得自报）。同输入幂等返回原修订；
   *  方案换版产生新修订并对该项目下已有知识记 INPUT_PROTOCOL_CHANGED（经 store 影响口落库）。 */
  registerProfileExtraction(
    principal: KnowledgePrincipal,
    input: Omit<ProfileRegistrationInput, 'actor'>,
  ): ProfileRegistrationResult {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_PROFILE_REGISTER_NOT_ALLOWED');
    const impact: ProfileImpactRecorder = { recordChangeImpact: (entry) => this.store.recordChangeImpact(entry) };
    return this.store.registerProfileExtraction({ ...input, actor: principal.actorId }, impact);
  }
  /** KNW-30：按事件个案读持久化分诊记录并重建采用资格；无个案或未登记时 undefined。 */
  private triageAdoption(caseId?: string): AdoptionEligibility | undefined {
    if (!caseId) return undefined;
    const record = this.store.triageDecisionGet(caseId);
    if (!record) return undefined;
    return {
      caseId: record.caseId,
      category: record.category,
      deprojected: record.deprojected,
      deduplicated: record.deduplicated,
      independentlyVerified: record.independentlyVerified,
      audiencePublished: record.audiencePublished,
    };
  }
  /** M2-02 智能体侧链路：按插件读取最近的投影台账，供智能体把 PENDING_ANALYSIS 事故
   *  提炼为候选（候选仍走 capture/validate，不可由模型自报通过）。只读，在分页前按组织、区域、插件、项目等值过滤。 */
  listProjections(
    context: KnowledgeContext,
    options: { outcome?: ProjectionOutcome; limit?: number } = {},
  ): ProjectionRecord[] {
    validateContext(context);
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    if (!context.projectId) return [];
    const scope = projectionScope(context);
    return this.store.projectionsFor(context.pluginId, limit, options.outcome, scope)
      .map(row => visibleProjection(row, context.pluginId, scope))
      .filter((row): row is ProjectionRecord => row !== undefined);
  }
  /** R5：分析主体认领一条待分析投影（经认证的 principal 派生 claimant，不接受请求体自报）。
   *  认领后仍需产出候选或显式 NO_REUSABLE_CONCLUSION；outbox delivered 不等于学习完成。 */
  claimProjection(context: KnowledgeContext, projectionKey: string, principal: KnowledgePrincipal): ProjectionRecord | undefined {
    validateContext(context);
    identifier(projectionKey);
    identifier(principal.actorId);
    if (!context.projectId || principal.orgId !== context.orgId || principal.region !== context.region ||
        (principal.pluginIds !== undefined && !principal.pluginIds.includes(context.pluginId))) return undefined;
    const scope = projectionScope(context);
    if (!visibleProjection(this.store.projection(projectionKey), context.pluginId, scope)) return undefined;
    if (!this.store.claimProjection(projectionKey, principal.actorId, new Date().toISOString(), scope)) return undefined;
    return visibleProjection(this.store.projection(projectionKey), context.pluginId, scope);
  }
  /** R5 指标：投递数、待分析（未认领）、已认领、候选产出、明确不产出。不把 delivered 当完成。 */
  projectionMetrics(context: KnowledgeContext): { delivered: number; pendingAnalysis: number; claimed: number; candidate: number; noReusable: number } {
    validateContext(context);
    if (!context.projectId) return { delivered: 0, pendingAnalysis: 0, claimed: 0, candidate: 0, noReusable: 0 };
    return this.store.projectionMetrics(context.pluginId, projectionScope(context));
  }
  importSeeds(pluginId: string, packageVersion: string, records: readonly (SafeSeed | KnowledgeDraft)[]) {
    identifier(pluginId);
    identifier(packageVersion);
    if (!Array.isArray(records) || records.length > 1000) throw new Error('KNOWLEDGE_SAFE_SHAPE_INVALID');
    // Validate and check the complete batch before opening a transaction or recording its digest.
    // Legacy drafts remain rejected: a checker cannot authorize a broader persistence schema.
    const normalized = records.map(value => {
      const seed = parseSafeSeed(value);
      if (!seed) throw new Error('KNOWLEDGE_SAFE_ABSTRACT_REQUIRED');
      const decision = checkSafeAbstraction(seed.abstraction, this.safetyChecker, seed.topics);
      if (decision === 'UNAVAILABLE') throw new Error('KNOWLEDGE_SAFETY_UNAVAILABLE');
      if (decision !== 'ALLOW') throw new Error('KNOWLEDGE_SAFETY_REJECTED');
      return this.safeDraft({ pluginId }, seed.knowledgeId, seed.abstraction, seed.topics, seed.cardMeta);
    });
    if (!this.safetyChecker) throw new Error('KNOWLEDGE_SAFETY_UNAVAILABLE');
    if (
      normalized.some((r) => r.scope !== 'plugin' || r.pluginId !== pluginId) ||
      new Set(normalized.map((r) => r.knowledgeId)).size !== normalized.length
    )
      throw new Error('KNOWLEDGE_SEED_SCOPE_INVALID');
    const hash = digest(normalized);
    return this.store.transaction(() => {
      if (this.store.seedImport(pluginId, packageVersion, hash) === 'existing')
        return { imported: 0, revised: 0, conflicts: [], digest: hash };
      let imported = 0,
        revised = 0;
      const conflicts: Array<{ knowledgeId: string; reason: string }> = [];
      const conflictsRef = conflicts;
      for (const record of normalized) {
        const recordDigest = digest(record);
        const previous = this.store.get(record.knowledgeId);
        if (previous?.contentDigest === recordDigest) {
          this.store.setSeedState(pluginId, record.knowledgeId, recordDigest, packageVersion);
          continue;
        }
        // A seed whose live revision differs from the last imported digest was dynamically revised;
        // never overwrite it silently — record a conflict and keep the human edit in place.
        const lastImport = this.store.seedState(pluginId, record.knowledgeId);
        if (previous && (!lastImport || lastImport.digest !== previous.contentDigest)) {
          this.store.event(record.knowledgeId, previous.revision, 'SEED_CONFLICT_DYNAMIC_REVISION', {
            packageVersion,
            seedDigest: recordDigest,
            currentDigest: previous.contentDigest,
            seedLastImported: lastImport?.digest ?? null,
          });
          conflictsRef.push({ knowledgeId: record.knowledgeId, reason: 'DYNAMICALLY_REVISED' });
          continue;
        }
        this.assertCardConflictTargets(record);
        this.store.insert(record, previous ? previous.revision : 0);
        if (previous) revised++;
        else imported++;
        this.store.setSeedState(pluginId, record.knowledgeId, recordDigest, packageVersion);
      }
      return { imported, revised, conflicts, digest: hash };
    });
  }
  /** 检索能力标识：FTS5/trigram 可用时为全文召回；否则为作用域子串降级扫描。 */
  get searchMode(): 'FTS5_TRIGRAM' | 'SCOPED_UNICODE_SUBSTRING' {
    return this.store.ftsEnabled ? 'FTS5_TRIGRAM' : 'SCOPED_UNICODE_SUBSTRING';
  }
  /** 检索附注：命中修订存在 OPEN 再验证请求时如实标记（调用方可提示“待复核”）。 */
  private withRevalidationFlags<T extends { knowledgeId: string; revision: number }>(
    items: readonly T[],
  ): Array<T & { revalidationPending?: true }> {
    if (items.length === 0) return [...items];
    const open = this.store.revalidationOpenTargets(items.map((item) => ({ knowledgeId: item.knowledgeId, revision: item.revision })));
    if (open.size === 0) return [...items];
    return items.map((item) =>
      open.has(`${item.knowledgeId}@${item.revision}`) ? { ...item, revalidationPending: true as const } : item,
    );
  }
  /** 现行性未知附注（KNW-21）：regulation 类别现行性未知的命中条目如实标注——它是适用性标注而非
   *  权威摘要，agent 视角同样可见；只贴标记，不改排序、不排除。 */
  private withCurrencyUnknownFlags<T extends { knowledgeId: string; revision: number }>(
    items: readonly T[],
    unknown: ReadonlySet<string>,
  ): Array<T & { currencyUnknown?: true }> {
    if (items.length === 0 || unknown.size === 0) return [...items];
    return items.map((item) =>
      unknown.has(`${item.knowledgeId}@${item.revision}`) ? { ...item, currencyUnknown: true as const } : item,
    );
  }
  /** ARCH-07：适用性未知候选如实打标（applicabilityUnknown=true），与 currencyUnknown 同款——只贴标记，
   *  不排除、不改排序、不改披露内容。 */
  private withApplicabilityUnknownFlags<T extends { knowledgeId: string; revision: number }>(
    items: readonly T[],
    unknown: ReadonlySet<string>,
  ): Array<T & { applicabilityUnknown?: true }> {
    if (items.length === 0 || unknown.size === 0) return [...items];
    return items.map((item) =>
      unknown.has(`${item.knowledgeId}@${item.revision}`) ? { ...item, applicabilityUnknown: true as const } : item,
    );
  }
  /** KNW-24：来源披露按调用方权限收窄——无权视角把来源标题/ID/计数置空并标 redacted，授权视角原样。 */
  private withSourceRedaction<T extends { knowledgeId: string; revision: number; sources: readonly string[] }>(
    items: readonly T[],
    discloseSources: boolean,
  ): Array<T & { sourceCount?: 0; redacted?: true }> {
    return items.map((item) => withSourceDisclosure(item, discloseSources));
  }
  /** EL12LIVE1：实时召回受信同域（缺省空域 '' 归一，非通配）；固定快照/绑定路径同口径。 */
  private liveRecallTenant(context: KnowledgeContext): { orgId: string; region: string } {
    return { orgId: context.orgId ?? '', region: context.region ?? '' };
  }
  /** EL12LIVE1：实时召回统一失效闸（新召回口径）。逐条按精确 id/revision 与受信同域核对修订真实状态、
   *  最新修订与发布撤回台账；显式 states 不能绕过；存储错误不吞，fail-closed。历史读取不经过本闸。 */
  private liveRecallExclusion(
    candidate: { knowledgeId: string; revision: number },
    tenant: { orgId: string; region: string },
  ): ExclusionReason | 'SUPERSEDED' | undefined {
    const record = this.store.get(candidate.knowledgeId, candidate.revision, tenant);
    if (!record) return 'UNAVAILABLE';
    if (record.state === 'REVOKED' || record.state === 'CONFLICT' || record.state === 'SUPERSEDED') return record.state;
    const latest = this.store.get(candidate.knowledgeId, undefined, tenant);
    if (!latest) return 'UNAVAILABLE';
    if (latest.state === 'REVOKED' || latest.state === 'CONFLICT') return latest.state;
    if (latest.state === 'ACTIVE' && latest.revision > record.revision) return 'SUPERSEDED';
    if (this.store.releaseWithdrawal(candidate.knowledgeId, candidate.revision, tenant)) return 'WITHDRAWN';
    return undefined;
  }
  search(context: KnowledgeContext, options: SearchOptions = {}) {
    validateContext(context);
    // PRJ-06：档案不做项目相似度检索——检索选项出现相似度键（similarProject/projectCluster/projectSimilarity）即拒绝。
    assertNoProjectSimilarity(options);
    // role 维度（Phase 0）：roleId 必须是合法标识符；过滤口径见 SearchOptions.roleId。
    if (options.roleId !== undefined) identifier(options.roleId);
    const { offset = 0, limit = 20 } = options;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('KNOWLEDGE_PAGE_INVALID');
    const states = options.states ?? ['ACTIVE'];
    if (!states.length || states.some((s) => !['CANDIDATE', 'ACTIVE', 'CONFLICT', 'SUPERSEDED', 'REVOKED'].includes(s)))
      throw new Error('KNOWLEDGE_STATE_INVALID');
    const aliases = this.contributions.get(context.pluginId)?.scenarioAliases ?? {};
    const scenarios = context.scenario ? new Set([context.scenario, ...(aliases[context.scenario] ?? [])]) : undefined;
    const terms = (options.query ?? '').normalize('NFKC').toLocaleLowerCase().split(/\s+/).filter(Boolean);
    // CD-07/PRJ-03：EDC 适用收窄统一走 applicability 判定；项目族未知只放行显式通配，
    // 专属其他族排除并记原因（excludedReasons）；无档案且上下文无 EDC 时不收窄（旧口径）。
    // PRJ-06：调用方未显式传档案且上下文带项目时，改用库内档案——最新 confirmed 修订，无则最新草稿
    // （profileBasis 如实标注）；显式传入 options.profile 时行为不变。
    const retrievalProfile =
      options.profile === undefined && context.projectId !== undefined ? this.store.profileForRetrieval(context.projectId) : undefined;
    // ARCH-07：优先级 高置信档案 > 显式 context.edc > 未知标注；低置信档案不覆盖显式 context.edc。
    const { narrowing, provenance } = resolveNarrowing(
      options.profile ?? retrievalProfile?.profile ?? null,
      context,
      retrievalProfile ? profileBasisOf(retrievalProfile) : undefined,
    );
    // KNW-21：统一适用判定（档案收窄 + 权威求值）；权威不影响排序，只产出排除原因/待补证/披露粒度。
    assertDisclosureOptions(options);
    const authority = authorityContextOf(options, options.profile ?? retrievalProfile?.profile ?? null, context.projectId);
    // trigram 全文召回要求每个词 ≥3 个码位且不含短语引号；不满足时走作用域子串扫描（语义与 v1 完全一致）。
    const ftsEligible =
      this.store.ftsEnabled &&
      terms.length > 0 &&
      terms.every((term) => [...term].length >= 3 && !term.includes('"'));
    if (ftsEligible) {
      // FTS 路径：匹配/过滤/去重/排序/分页全部在 SQL 内完成，只解码当前页。
      // 命中语义为 trigram 短语包含于记录字段值；降级路径保持 canonical 子串语义（searchMode 如实区分）。
      const match = terms.map((term) => `"${term}"`).join(' ');
      const facets: { scenarios?: string[]; edc?: string[]; topics?: string[] } = {};
      if (scenarios) facets.scenarios = [...scenarios];
      // 声明可独立于旧标签，不能用旧式 EDC 索引提前排除。收窄统一在逐条判定完成。
      if (options.topics?.length) facets.topics = [...new Set(options.topics)];
      // PRJ-06/KNW-21：FTS 命中走统一适用判定——逐页取候选做档案收窄、权威求值与卡片 appliesTo
      // 声明收窄（KNW-01，声明异族不占页额），凑满一页或取尽即停；两者都不在场时只取第一页、
      // 不排除，结果与原行为逐字段相同。
      // EL12LIVE2A：实时召回优先走 §9 专用 live 分页端口（PG 下推同域精确失效判定与有效分页）；
      // 未装配该口的旧 store 保持 EL12LIVE1 原扫描路径，不降权、不截断假总数。
      const ftsTenant = this.liveRecallTenant(context);
      type LiveFtsStorePort = {
        liveFtsPage?: (
          match: string,
          states: readonly string[],
          pluginId: string,
          projectId: string | undefined,
          facets: { scenarios?: string[]; edc?: string[]; topics?: string[] },
          offset: number,
          limit: number,
          tenant: { orgId: string; region: string },
        ) => LiveFtsPageResult;
      };
      const liveFtsPort = (this.store as unknown as LiveFtsStorePort).liveFtsPage;
      const ftsLiveExcluded: Array<{ knowledgeId: string; revision: number; reason: ExclusionReason | 'SUPERSEDED' }> = [];
      const ftsLiveItems: KnowledgeRecord[] = [];
      const ftsRawPageLimit = Math.max(limit, 50);
      let ftsScanOffset = 0;
      let ftsScanDone = false;
      let liveExcludedCaptured = false;
      let liveExcludedTruncated = false;
      const lexicalFetch: Parameters<typeof collectNarrowedPage>[0] = (pageOffset: number, pageLimit: number) => {
        if (typeof liveFtsPort === 'function') {
          const fetched = liveFtsPort.call(this.store, match, states, context.pluginId, context.projectId, facets, pageOffset, pageLimit, ftsTenant);
          if (!liveExcludedCaptured) {
            liveExcludedCaptured = true;
            liveExcludedTruncated = fetched.excludedTruncated === true;
            for (const entry of fetched.excluded ?? []) {
              ftsLiveExcluded.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: entry.reason });
            }
          }
          for (const item of fetched.items) this.recordRightsExpiredImpact(item);
          return {
            items: fetched.items,
            total: fetched.total,
            refs: fetched.refs.map((ref) => ({ id: ref.id, revision: ref.revision, digest: ref.digest, state: ref.state })),
          };
        }
        while (!ftsScanDone) {
          const fetched = this.store.ftsPage(match, states, context.pluginId, context.projectId, facets, ftsScanOffset, ftsRawPageLimit, {
            orgId: context.orgId,
            region: context.region,
          });
          for (const item of fetched.items) {
            const invalidReason = this.liveRecallExclusion(item, ftsTenant);
            if (invalidReason !== undefined) {
              ftsLiveExcluded.push({ knowledgeId: item.knowledgeId, revision: item.revision, reason: invalidReason });
              continue;
            }
            // KNW-26：评估路径首次发现权威/权利到期即记变更影响（幂等键 knowledge+revision+kind）。
            this.recordRightsExpiredImpact(item);
            ftsLiveItems.push(item);
          }
          ftsScanOffset += fetched.items.length;
          if (fetched.items.length === 0 || ftsScanOffset >= fetched.total) ftsScanDone = true;
        }
        return {
          items: ftsLiveItems.slice(pageOffset, pageOffset + pageLimit),
          total: ftsLiveItems.length,
          refs: ftsLiveItems.slice(pageOffset, pageOffset + pageLimit).map((item) => ({
            id: item.knowledgeId,
            revision: item.revision,
            digest: item.contentDigest,
            state: item.state,
          })),
        };
      };
      const narrowedPage = collectNarrowedPage(
        lexicalFetch,
        narrowing,
        offset,
        limit,
        10,
        authority,
        provenance,
        options.roleId !== undefined ? { roleId: options.roleId } : undefined,
      );
      // 既有 ApplicabilityExclusion.reason 联合未含实时失效字面量；运行时按真实原因透出（不改历史/PIN 类型面）。
      const page = ftsLiveExcluded.length === 0
        ? narrowedPage
        : { ...narrowedPage, exclusions: [...narrowedPage.exclusions, ...(ftsLiveExcluded as unknown as ApplicabilityExclusion[])] };
      // Phase 1 混合检索（flag on）：向量通道 + RRF 融合。未装配（flag off）时 hybridAug === undefined，
      // 返回形状与现状逐字段相同（既有测试不改断言可过）。
      const hybridAug = this.hybrid === undefined
        ? undefined
        : this.hybridAugmentFtsPage(context, options, {
            states,
            scenarios,
            narrowing,
            authority,
            narrowingProvenance: provenance,
            page,
            offset,
            limit,
            fetchLexical: lexicalFetch,
            match,
            facets,
            liveFtsPort,
          });
      // KNW-21：统一判定在场（收窄或产生了权威排除/待补证）才披露排除三元组；agent 视角只给原因码。
      const applicabilityActive = narrowing !== null || page.exclusions.length > 0 || (page.pending?.length ?? 0) > 0;
      const roleScan = page.roleScan ?? emptyRoleScan();
      // EL-08F4：准确收窄命中数。原始 total 保持候选总数（分页/nextOffset 不变）；未收窄时 narrowedTotal=原始 total；
      // 收窄时仅首段 offset=0 且候选扫尽（nextOffset>=total）且未截断才取 items.length（非 scanned），其余未知置 null。
      const narrowedByFilter = narrowing !== null || authority !== undefined || options.roleId !== undefined;
      const narrowedTotal = !narrowedByFilter
        ? page.total
        : offset === 0 && !page.truncated && page.nextOffset >= page.total ? page.items.length : null;
      const discloseDetail = viewerSeesAuthorityDetail(options);
      const currencyUnknownIds = new Set((page.currencyUnknown ?? []).map((e) => `${e.knowledgeId}@${e.revision}`));
      const unknownApplicability = page.applicabilityUnknown ?? [];
      const applicabilityUnknownIds = new Set(unknownApplicability.map((e) => `${e.knowledgeId}@${e.revision}`));
      return {
        items: this.withSourceRedaction(
          this.withApplicabilityUnknownFlags(
            this.withCurrencyUnknownFlags(this.withRevalidationFlags(page.items), currencyUnknownIds),
            applicabilityUnknownIds,
          ),
          discloseDetail,
        ),
        total: page.total,
        narrowedTotal,
        offset,
        nextOffset: page.nextOffset < page.total ? page.nextOffset : null,
        resultDigest: digest(
          page.refs.map((r) => ({ id: r.id, revision: r.revision, digest: r.digest, state: r.state })),
        ),
        searchMode: 'FTS5_TRIGRAM' as const,
        ...(applicabilityActive
          ? {
              excludedReasons: discloseDetail ? page.exclusions : minimalExclusions(page.exclusions),
              narrowedOut: page.exclusions.length,
              truncated: page.truncated,
            }
          : {}),
        // EL12LIVE2A：同域命中失效项超过披露上界时如实标注（不静默丢）。
        ...(liveExcludedTruncated ? { excludedTruncated: true } : {}),
        // ARCH-07：未知适用性候选保留在 items 内并逐条披露（不进 excludedReasons）；agent 只给原因码。
        ...(unknownApplicability.length
          ? { applicabilityUnknown: discloseDetail ? unknownApplicability : minimalUnknown(unknownApplicability) }
          : {}),
        ...(discloseDetail && page.pending?.length ? { pendingEvidence: page.pending } : {}),
        // 活库检索没有 Run 输入工件清单，排序只能按作用域/主题：如实标注，不假称场景排序。
        // EL-08F5M：matched 取真实匹配总数，与最终 narrowedTotal 一致（未收窄即 total；收窄未知为 null）。
        matched: narrowedTotal,
        ranking: 'topics-only' as const,
        ...(retrievalProfile ? { profileBasis: profileBasisOf(retrievalProfile) } : {}),
        // role 维度（Phase 0）：请求 roleId 时必返回过滤元数据；未覆盖显式降级标记（不静默）。
        ...(options.roleId !== undefined ? { roleFilter: roleFilterMeta(options.roleId, roleScan) } : {}),
        ...(page.items.length === 0 &&
        (applicabilityActive ? !page.truncated && (page.total === 0 || page.exclusions.length > 0) : page.total === 0)
          ? { reason: 'FILTERS_EXCLUDED_ALL' as const }
          : {}),
        // Phase 1 混合检索：融合结果整体覆盖（items/分页/摘要/能力名/元数据）；flag off 时逐字段不变。
        ...(hybridAug === undefined
          ? {}
          : {
              items: hybridAug.items,
              total: hybridAug.total,
              nextOffset: hybridAug.nextOffset,
              resultDigest: hybridAug.resultDigest,
              searchMode: hybridAug.searchMode,
              matched: hybridAug.matched !== undefined ? hybridAug.matched : null,
              // EL-08F5M：matched 与最终 narrowedTotal 同源；融合跨通道 RRF 不可证实为 null，同池词法降级复用 narrowedTotal。
              narrowedTotal: hybridAug.narrowedTotal !== undefined ? hybridAug.narrowedTotal : null,
              ranking: hybridAug.ranking,
              ...(hybridAug.excludedReasons !== undefined ? { excludedReasons: hybridAug.excludedReasons } : {}),
              ...(hybridAug.applicabilityUnknown !== undefined ? { applicabilityUnknown: hybridAug.applicabilityUnknown } : {}),
              ...(hybridAug.pendingEvidence !== undefined ? { pendingEvidence: hybridAug.pendingEvidence } : {}),
              ...(options.roleId !== undefined && hybridAug.roleFilter !== undefined ? { roleFilter: hybridAug.roleFilter } : {}),
              ...(hybridAug.hybrid !== undefined ? { hybrid: hybridAug.hybrid } : {}),
              ...(hybridAug.degraded.length ? { degraded: hybridAug.degraded } : {}),
            }),
      };
    }
    const liveTenant = this.liveRecallTenant(context);
    // EL12LIVE2A：精确同域（缺省空串 '' 归一，非通配）——与实时失效闸同一受信租户口径。
    const rows = this.store.scoped(context.pluginId, context.projectId, liveTenant);
    // CD-07/PRJ-03/KNW-21：统一适用判定（档案收窄 + 权威求值）；项目族未知只放行显式通配，
    // 专属其他族或权威显性不符排除并记原因（excludedReasons）；无收窄口径且无权威元数据时与旧口径一致。
    const applicabilityExcluded: ApplicabilityExclusion[] = [];
    const roleScan = emptyRoleScan();
    const pendingEvidenceRows: Array<{ knowledgeId: string; revision: number; fields: string[] }> = [];
    const applicabilityUnknown: ApplicabilityUnknown[] = [];
    const currencyUnknownIds = new Set<string>();
    // Keep the newest eligible revision per id: a new CANDIDATE never silently masks an old ACTIVE.
    const seen = new Set<string>(),
      matching: KnowledgeRecord[] = [];
    for (const row of rows) {
      if (!states.includes(row.state) || seen.has(row.knowledgeId)) continue;
      if (scenarios && row.scenarios.length && !row.scenarios.some((s) => scenarios.has(s))) continue;
      // KNW-01/ARCH-07：声明了 appliesTo 的卡片按声明收窄（声明优先）已串入统一判定；未声明记录沿用旧式 edc 判定。
      // 已知不适用排除；适用性未知保留为候选并记披露（EDC_UNKNOWN）。
      const verdict = narrowCandidate(row, { narrowing, authority, narrowingProvenance: provenance });
      if (!verdict.applicable) {
        // KNW-26：评估路径首次发现权威/权利到期即记变更影响（幂等键 knowledge+revision+kind）。
        if (verdict.exclusion.reason === 'AUTHORITY_EXPIRED') this.recordRightsExpiredImpact(row);
        applicabilityExcluded.push(verdict.exclusion);
        continue;
      }
      if (options.topics?.length && !options.topics.some((t) => row.topics.includes(t))) continue;
      const text = canonical(row).normalize('NFKC').toLocaleLowerCase();
      if (!terms.every((term) => text.includes(term))) continue;
      // EL12LIVE2A：精确域 + 查询场景/主题/词面命中之后才报告实时失效；未命中或越域候选不产生排除 ID。
      const liveReason = this.liveRecallExclusion(row, liveTenant);
      if (liveReason !== undefined) {
        applicabilityExcluded.push({ knowledgeId: row.knowledgeId, revision: row.revision, reason: liveReason as unknown as ApplicabilityExclusion['reason'] });
        continue;
      }
      // role 维度（Phase 0）：声明 roles 且不匹配请求岗位时排除并记原因；未声明 = 全岗位适用。
      // 与 FTS 路径同口径：计数只覆盖词面命中的候选池。
      if (options.roleId !== undefined) {
        const role = roleVerdict(row, options.roleId);
        if (role.verdict === 'ROLE_MISMATCH') {
          roleScan.tagged += 1;
          roleScan.mismatch += 1;
          applicabilityExcluded.push({ knowledgeId: row.knowledgeId, revision: row.revision, reason: 'ROLE_NOT_APPLICABLE' });
          continue;
        }
        if (role.verdict === 'APPLICABLE') roleScan.tagged += 1;
        else roleScan.untagged += 1;
      }
      seen.add(row.knowledgeId);
      if (verdict.status === 'UNKNOWN') applicabilityUnknown.push(verdict.unknown);
      if (verdict.pendingFields?.length)
        pendingEvidenceRows.push({ knowledgeId: row.knowledgeId, revision: row.revision, fields: verdict.pendingFields });
      if (verdict.currencyUnknown) currencyUnknownIds.add(`${row.knowledgeId}@${row.revision}`);
      matching.push(row);
    }
    matching.sort((a, b) => {
      const rank = (r: KnowledgeRecord) => (r.scope === 'project' ? 0 : r.scope === 'plugin' ? 1 : 2);
      return rank(a) - rank(b) || a.knowledgeId.localeCompare(b.knowledgeId);
    });
    // KNW-21：agent 视角为最小披露（只给原因码）；operator/validator/service 另见权威摘要与待补证字段。
    const discloseDetail = viewerSeesAuthorityDetail(options);
    const applicabilityUnknownIds = new Set(applicabilityUnknown.map((e) => `${e.knowledgeId}@${e.revision}`));
    return {
      items: this.withSourceRedaction(
        this.withApplicabilityUnknownFlags(
          this.withCurrencyUnknownFlags(this.withRevalidationFlags(matching.slice(offset, offset + limit)), currencyUnknownIds),
          applicabilityUnknownIds,
        ),
        discloseDetail,
      ),
      total: matching.length,
      offset,
      nextOffset: offset + limit < matching.length ? offset + limit : null,
      resultDigest: digest(
        matching.map((r) => ({ id: r.knowledgeId, revision: r.revision, digest: r.contentDigest, state: r.state })),
      ),
      searchMode: 'SCOPED_UNICODE_SUBSTRING' as const,
      // PRJ-06/KNW-21：被统一适用判定排除的条目逐条给原因，不静默丢弃。
      excludedReasons: discloseDetail ? applicabilityExcluded : minimalExclusions(applicabilityExcluded),
      // ARCH-07：未知适用性候选保留并逐条披露（不进 excludedReasons）；agent 只给原因码。
      ...(applicabilityUnknown.length
        ? { applicabilityUnknown: discloseDetail ? applicabilityUnknown : minimalUnknown(applicabilityUnknown) }
        : {}),
      ...(discloseDetail && pendingEvidenceRows.length ? { pendingEvidence: pendingEvidenceRows } : {}),
      ...(retrievalProfile ? { profileBasis: profileBasisOf(retrievalProfile) } : {}),
      // role 维度（Phase 0）：请求 roleId 时必返回过滤元数据；未覆盖显式降级标记（不静默）。
      ...(options.roleId !== undefined ? { roleFilter: roleFilterMeta(options.roleId, roleScan) } : {}),
      // 活库检索无 Run 输入工件清单：排序只按作用域/主题，如实标注。
      matched: matching.length,
      ranking: 'topics-only' as const,
      ...(matching.length === 0
        ? { reason: rows.length === 0 ? ('NO_RECORD_IN_SCOPE' as const) : ('FILTERS_EXCLUDED_ALL' as const) }
        : {}),
    };
  }
  /** pgvector 探测（注入优先，store 探测口缺省视为无扩展 → 应用层余弦退路）。只读、惰性、缓存。 */
  private hybridPgvectorAvailable(): boolean {
    if (this.hybrid?.pgvectorOverride !== undefined) return this.hybrid.pgvectorOverride;
    if (this.hybridPgvectorProbed) return this.hybridPgvectorProbedValue;
    this.hybridPgvectorProbed = true;
    this.hybridPgvectorProbedValue =
      typeof this.store.pgvectorAvailable === 'function' ? this.store.pgvectorAvailable() === true : false;
    return this.hybridPgvectorProbedValue;
  }
  /** 检索能力名（Phase 1）：searchMode getter 保持既有枚举向后兼容；本方法按装配与探测返回完整能力名。
   *  flag off/未装配/embedding 不可用 → 词法两能力；门禁通过且向量通道在场 → 追加向量能力名。 */
  retrievalCapability(): string[] {
    if (this.hybrid === undefined || this.hybrid.embedding === undefined) return [...LEXICAL_CAPABILITY_NAMES];
    return [...LEXICAL_CAPABILITY_NAMES, this.hybridPgvectorAvailable() ? 'VECTOR_PGVECTOR' : 'VECTOR_APP_COSINE'];
  }
  /** Phase 1 混合检索（flag on）：词法 + 向量双通道 RRF 融合。
   *  降级合同：embedding 未装配 / 查询向量缺失或维度不符 / store 向量面未装配 → 词法结果 + DEGRADED
   *  标注（不抛崩、不模糊放行；未命中如实零）。向量候选先按租户 (org_id,region) 等值过滤、再经与词法
   *  完全相同的作用域/状态/适用性/岗位过滤（recordsForEmbeddingRefs + narrowCandidate），绝不跨租户或
   *  跨 scope 泄漏（K-01/K-14）。同步 search() 无法 await HTTP provider：查询向量经 options.queryEmbedding
   *  预嵌入传入（异步口见 searchHybrid），缺失时如实词法 + DEGRADED。 */
  private hybridAugmentFtsPage(
    context: KnowledgeContext,
    options: SearchOptions,
    args: {
      states: State[];
      scenarios: Set<string> | undefined;
      narrowing: Parameters<typeof narrowCandidate>[1]['narrowing'];
      authority: Parameters<typeof narrowCandidate>[1]['authority'];
      narrowingProvenance: Parameters<typeof narrowCandidate>[1]['narrowingProvenance'];
      page: ReturnType<typeof collectNarrowedPage>;
      offset: number;
      limit: number;
      fetchLexical: Parameters<typeof collectNarrowedPage>[0];
      match: string;
      facets: { scenarios?: string[]; edc?: string[]; topics?: string[] };
      liveFtsPort?: (
        match: string,
        states: readonly string[],
        pluginId: string,
        projectId: string | undefined,
        facets: { scenarios?: string[]; edc?: string[]; topics?: string[] },
        offset: number,
        limit: number,
        tenant: { orgId: string; region: string },
        probes?: ReadonlyArray<{ id: string; revision: number }>,
      ) => LiveFtsPageResult;
    },
  ): HybridAug {
    const hybrid = this.hybrid!;
    const mode = this.hybridPgvectorAvailable() ? 'hybrid-pgvector' : 'hybrid-app-cosine';
    const capabilitySearchMode: HybridAug['searchMode'] =
      mode === 'hybrid-pgvector' ? 'HYBRID_RRF_PGVECTOR' : 'HYBRID_RRF_APP_COSINE';
    const degraded: HybridDegradedEntry[] = [...hybrid.degraded];
    // EL12LIVE2B3AR(CR03)：向量侧逐条判定产物提前声明——降级出口（含 visible==0）也能并合披露。
    const vectorExclusions: ApplicabilityExclusion[] = [];
    const vectorUnknown: ApplicabilityUnknown[] = [];
    const vectorPending: Array<{ knowledgeId: string; revision: number; fields: string[] }> = [];
    const vectorCurrency: Array<{ knowledgeId: string; revision: number }> = [];
    const vectorRoleScan = emptyRoleScan();
    // EL-08F5M：词法同池降级（未产生任何向量候选）复用纯 FTS 口径的 narrowedTotal，matched 与其同值。
    const lexicalNarrowedTotal = (): number | null => {
      const page = args.page;
      const narrowedByFilter = args.narrowing !== null || args.authority !== undefined || options.roleId !== undefined;
      if (!narrowedByFilter) return page.total;
      return args.offset === 0 && !page.truncated && page.nextOffset >= page.total ? page.items.length : null;
    };
    // EL12LIVE2B3AR：统一安全词面出口——items 全部来自既有实时失效闸后的词法页（无撤回正文），
    // 并合向量侧排除/unknown/pending/currency 与岗位披露；unknownNarrowedTotal 时收窄量如实 null。
    const lexicalFallback = (
      extra: HybridDegradedEntry[] = [],
      opts: { unknownNarrowedTotal?: boolean } = {},
    ): HybridAug => {
      const page = args.page;
      const narrowedTotal = opts.unknownNarrowedTotal === true ? null : lexicalNarrowedTotal();
      const discloseDetail = viewerSeesAuthorityDetail(options);
      const mergedExclusions = [...page.exclusions, ...vectorExclusions];
      const mergedUnknown = [...(page.applicabilityUnknown ?? []), ...vectorUnknown];
      const mergedPending = [...(page.pending ?? []), ...vectorPending];
      const mergedCurrency = [...(page.currencyUnknown ?? []), ...vectorCurrency];
      const mergedRoleScan = emptyRoleScan();
      if (page.roleScan) {
        mergedRoleScan.tagged += page.roleScan.tagged;
        mergedRoleScan.mismatch += page.roleScan.mismatch;
        mergedRoleScan.untagged += page.roleScan.untagged;
      }
      mergedRoleScan.tagged += vectorRoleScan.tagged;
      mergedRoleScan.mismatch += vectorRoleScan.mismatch;
      mergedRoleScan.untagged += vectorRoleScan.untagged;
      const currencyUnknownIds = new Set(mergedCurrency.map((e) => `${e.knowledgeId}@${e.revision}`));
      return {
        searchMode: 'FTS5_TRIGRAM',
        items: this.withSourceRedaction(
          this.withApplicabilityUnknownFlags(
            this.withCurrencyUnknownFlags(this.withRevalidationFlags(page.items), currencyUnknownIds),
            new Set(mergedUnknown.map((e) => `${e.knowledgeId}@${e.revision}`)),
          ),
          discloseDetail,
        ),
        total: page.total,
        narrowedTotal,
        matched: narrowedTotal,
        nextOffset: page.nextOffset < page.total ? page.nextOffset : null,
        resultDigest: digest(page.refs.map((r) => ({ id: r.id, revision: r.revision, digest: r.digest, state: r.state }))),
        ranking: 'topics-only',
        degraded: [...degraded, ...extra],
        ...(mergedExclusions.length
          ? { excludedReasons: discloseDetail ? mergedExclusions : minimalExclusions(mergedExclusions) }
          : {}),
        ...(mergedUnknown.length
          ? { applicabilityUnknown: discloseDetail ? mergedUnknown : minimalUnknown(mergedUnknown) }
          : {}),
        ...(discloseDetail && mergedPending.length ? { pendingEvidence: mergedPending } : {}),
        ...(options.roleId !== undefined ? { roleFilter: roleFilterMeta(options.roleId, mergedRoleScan) } : {}),
      };
    };
    if (hybrid.embedding === undefined) return lexicalFallback();
    if (options.queryEmbedding === undefined)
      return lexicalFallback([{ channel: 'vector', reason: 'QUERY_EMBEDDING_REQUIRED_SYNC' }]);
    const model = hybrid.embeddingModel;
    if (!model) return lexicalFallback([{ channel: 'vector', reason: 'EMBEDDING_MODEL_IDENTITY_MISSING' }]);
    if (options.queryEmbedding.length !== model.dim)
      return lexicalFallback([{ channel: 'vector', reason: 'QUERY_EMBEDDING_DIM_MISMATCH' }]);
    if (mode === 'hybrid-pgvector' && this.store.searchChunkEmbeddingsPgvector === undefined)
      return lexicalFallback([{ channel: 'vector', reason: 'EMBEDDING_STORE_UNAVAILABLE' }]);
    if (mode === 'hybrid-app-cosine' && this.store.loadChunkEmbeddings === undefined)
      return lexicalFallback([{ channel: 'vector', reason: 'EMBEDDING_STORE_UNAVAILABLE' }]);
    // 租户预过滤在 SQL 内先于相似度计算（K-01/K-14）；记录归属缺失（knowledge_id=''）的语料分块行不参与。
    const filters = {
      orgId: context.orgId ?? '',
      region: context.region ?? '',
      modelId: model.modelId,
      modelVersion: model.version,
    };
    const rows = mode === 'hybrid-pgvector'
      ? this.store.searchChunkEmbeddingsPgvector!(options.queryEmbedding, { ...filters, topK: HYBRID_VECTOR_TOP_K })
      : this.store
          .loadChunkEmbeddings!({ ...filters, candidateCap: hybrid.candidateCap })
          .map((row) => ({ ...row, score: cosineSimilarity(options.queryEmbedding!, row.vector) }))
          .filter((row) => Number.isFinite(row.score))
          .sort((a, b) => b.score - a.score)
          .slice(0, HYBRID_VECTOR_TOP_K);
    // 纵深防御（K-01/K-14）：存储实现漏过滤时应用层再按租户等值复核一次，fail-closed。
    const tenantRows = rows.filter((row) => row.orgId === filters.orgId && row.region === filters.region);
    const ranked: Array<{ knowledgeId: string; revision: number; orgId: string; region: string }> = [];
    const seenVectorIds = new Set<string>();
    for (const row of tenantRows) {
      if (!row.knowledgeId || seenVectorIds.has(row.knowledgeId)) continue;
      seenVectorIds.add(row.knowledgeId);
      ranked.push({ knowledgeId: row.knowledgeId, revision: row.revision, orgId: row.orgId, region: row.region });
    }
    if (ranked.length === 0) return lexicalFallback(); // 向量未命中如实零：词法结果保持，无伪造向量结果
    // 可见性过滤：与词法完全同口径（作用域/状态在 SQL 内，适用性/场景/主题/岗位在此逐条判定）。
    const vectorTenant = this.liveRecallTenant(context);
    const records = this.store.recordsForEmbeddingRefs!(ranked, {
      states: args.states,
      pluginId: context.pluginId,
      projectId: context.projectId,
      orgId: vectorTenant.orgId,
      region: vectorTenant.region,
    });
    // 向量侧判定数组已于上方声明（CR03：visible==0/截断降级出口同样并合披露），此处只建可见列表。
    const visible: Array<{ record: KnowledgeRecord; rank: number }> = [];
    let vectorRank = 0;
    for (const record of records) {
      const currentRank = vectorRank;
      vectorRank += 1;
      if (args.scenarios && record.scenarios.length && !record.scenarios.some((s) => args.scenarios!.has(s))) continue;
      if (options.topics?.length && !options.topics.some((t) => record.topics.includes(t))) continue;
      // EL12LIVE2A：查询场景/主题命中后再报告实时失效；越域/未命中候选不产生排除 ID（精确域由上面钉住过滤）。
      const vectorLiveReason = this.liveRecallExclusion(record, vectorTenant);
      if (vectorLiveReason !== undefined) {
        vectorExclusions.push({ knowledgeId: record.knowledgeId, revision: record.revision, reason: vectorLiveReason as unknown as ApplicabilityExclusion['reason'] });
        continue;
      }
      const verdict = narrowCandidate(record, {
        narrowing: args.narrowing,
        authority: args.authority,
        narrowingProvenance: args.narrowingProvenance,
      });
      if (!verdict.applicable) {
        vectorExclusions.push(verdict.exclusion);
        continue;
      }
      if (options.roleId !== undefined) {
        const role = roleVerdict(record, options.roleId);
        if (role.verdict === 'ROLE_MISMATCH') {
          vectorRoleScan.tagged += 1;
          vectorRoleScan.mismatch += 1;
          vectorExclusions.push({ knowledgeId: record.knowledgeId, revision: record.revision, reason: 'ROLE_NOT_APPLICABLE' });
          continue;
        }
        if (role.verdict === 'APPLICABLE') vectorRoleScan.tagged += 1;
        else vectorRoleScan.untagged += 1;
      }
      if (verdict.status === 'UNKNOWN') vectorUnknown.push(verdict.unknown);
      if (verdict.pendingFields?.length)
        vectorPending.push({ knowledgeId: record.knowledgeId, revision: record.revision, fields: verdict.pendingFields });
      if (verdict.currencyUnknown) vectorCurrency.push({ knowledgeId: record.knowledgeId, revision: record.revision });
      visible.push({ record, rank: currentRank });
    }
    // EL12LIVE2B3A：全局融合分页（替代窗口相对 RRF）：K=可见向量候选数，词面池绝对窗
    // [max(0,offset-K), min(N,offset+limit))，RRF 用绝对名次、扣窗前纯词面，total=N+向量独有数，
    // 分页全局序唯一（不随 offset 漂移、不重不漏）。
    // EL12LIVE2B3AR2：词面名次唯一来源=实时失效闸后探针重排（collectNarrowedPage rankProbes
    // 探针模式）：§9 端口经口取页、旧口（无端口）闸后全扫描；不读闸前 rankData，不泄露闸前
    // 排名/计数（authority 恒在使闸前直读生产不可达，已移除）。probe 只认精确 id+revision
    // （跨版不借分，旧修订高分不遮新修订），null=缺席转 undefined=向量独有。
    // 出口统一失效闸：页内发现失效项/缺正文时限次整页重取并校正 total，成功才返回；耗尽
    // fail-closed 拒绝（不静默丢页项、不假分页）。
    const k = hybrid.rrfK;
    const fusionTenant = this.liveRecallTenant(context);
    const probes = visible.map((entry) => ({ id: entry.record.knowledgeId, revision: entry.record.revision }));
    const scanPageLimit = Math.max(args.limit, 50);
    // rerank 为异步口能力：同步 search() 配置了 rerank 时不静默跳过——如实标注。
    // EL12LIVE2B3AR(CR03)：提前到 visible==0 早退之前——向量候选全被排除的降级页同样披露 rerank 跳过。
    if (hybrid.rerank !== undefined) degraded.push({ channel: 'rerank', reason: 'RERANK_SKIPPED_SYNC_PATH' });
    // EL12LIVE2B3AR(CR03)：visible==0 亦走统一安全词面出口——向量侧排除/unknown/pending 披露并入，不静默丢。
    if (visible.length === 0) return lexicalFallback();
    // 旧口（无 §9 端口）闸后全扫描：每次 attempt 重取，出口重取必须见到底层最新状态。
    const freshGatedRecords = (): KnowledgeRecord[] => {
      const records: KnowledgeRecord[] = [];
      let scanOffset = 0;
      for (let pages = 0; pages < 100; pages += 1) {
        const fetched = this.store.ftsPage(args.match, args.states, context.pluginId, context.projectId, args.facets, scanOffset, scanPageLimit, { orgId: context.orgId, region: context.region });
        for (const item of fetched.items) {
          if (this.liveRecallExclusion(item, fusionTenant) !== undefined) continue;
          records.push(item);
        }
        scanOffset += fetched.items.length;
        if (fetched.items.length === 0 || scanOffset >= fetched.total) return records;
      }
      throw new Error('KNOWLEDGE_FUSION_SCAN_INCOMPLETE');
    };
    // EL12LIVE2B3AR(CR01)：已知分页上限截断的哨兵错误——与硬失败（出口撤回耗尽）严格区分。
    class FusionScanTruncatedError extends Error {}
    type FusionRankSource = {
      lexicalTotal: number;
      lexicalWindow: Array<{ id: string; revision: number; digest: string; state: string }>;
      probeRanks: ReadonlyArray<{ id: string; revision: number; rank: number | null }>;
    };
    const probeRankOf = (source: FusionRankSource, id: string, revision: number): number | undefined => {
      const hit = source.probeRanks.find((entry) => entry.id === id && entry.revision === revision);
      return hit !== undefined && hit.rank !== null ? hit.rank : undefined;
    };
    // 词面名次来源（每次 attempt 重建）：统一实时失效闸后探针重排——§9 端口经口取页、旧口全扫描；
    // 不读闸前 rankData（authority 恒在使直读生产不可达，EL12LIVE2B3AR2 移除死分支）。
    const rankSource = (): FusionRankSource => {
      const port = args.liveFtsPort;
      const records = typeof port === 'function' ? null : freshGatedRecords();
      const scanned = collectNarrowedPage(
        (pageOffset, pageLimit) => {
          if (records !== null) {
            const slice = records.slice(pageOffset, pageOffset + pageLimit);
            return {
              items: slice,
              total: records.length,
              refs: slice.map((item) => ({ id: item.knowledgeId, revision: item.revision, digest: item.contentDigest, state: item.state })),
            };
          }
          const fetched = port!.call(this.store, args.match, args.states, context.pluginId, context.projectId, args.facets, pageOffset, pageLimit, fusionTenant, probes);
          return {
            items: fetched.items,
            total: fetched.total,
            refs: fetched.refs.map((ref) => ({ id: ref.id, revision: ref.revision, digest: ref.digest, state: ref.state })),
          };
        },
        args.narrowing,
        0,
        scanPageLimit,
        10,
        args.authority,
        args.narrowingProvenance,
        options.roleId !== undefined ? { roleId: options.roleId } : undefined,
        probes,
      );
      if (scanned.probeRanks === undefined) throw new Error('KNOWLEDGE_FUSION_SCAN_INCOMPLETE');
      // EL12LIVE2B3AR(CR01)：命中已知 maxPages 上限→哨兵降级；probeRanks 缺失仍 fail-closed。
      if (scanned.truncated) throw new FusionScanTruncatedError();
      const start = Math.max(0, args.offset - probes.length);
      const end = Math.min(scanned.items.length, args.offset + args.limit);
      return {
        lexicalTotal: scanned.items.length,
        lexicalWindow: scanned.items.slice(start, end).map((item) => ({ id: item.knowledgeId, revision: item.revision, digest: item.contentDigest, state: item.state })),
        probeRanks: scanned.probeRanks,
      };
    };
    const FUSION_REFETCH_LIMIT = 3;
    let lastFailure: unknown = new Error('KNOWLEDGE_FUSION_EXIT_REVOKED');
    for (let attempt = 0; attempt < FUSION_REFETCH_LIMIT; attempt += 1) {
      try {
        const source = rankSource();
        const vectors: FusionVectorEntry[] = visible.map((entry) => {
          const lexicalRank = probeRankOf(source, entry.record.knowledgeId, entry.record.revision);
          return {
            id: entry.record.knowledgeId,
            revision: entry.record.revision,
            digest: entry.record.contentDigest,
            state: entry.record.state,
            ...(lexicalRank !== undefined ? { lexicalRank } : {}),
          };
        });
        const fused = fuseGlobalPage({
          lexicalTotal: source.lexicalTotal,
          lexicalWindow: source.lexicalWindow,
          vectors,
          offset: args.offset,
          limit: args.limit,
          rrfK: k,
        });
        // 出口统一失效闸（同 liveRecallExclusion 口径）：页内逐条精确核对；缺正文=不一致同样重取。
        const pageRecords: KnowledgeRecord[] = [];
        let exitRevoked = false;
        for (const ref of fused.refs) {
          const record = this.store.get(ref.id, ref.revision, fusionTenant);
          if (record === undefined || this.liveRecallExclusion({ knowledgeId: ref.id, revision: ref.revision }, fusionTenant) !== undefined) {
            exitRevoked = true;
            break;
          }
          pageRecords.push(record);
        }
        if (exitRevoked) throw new Error('KNOWLEDGE_FUSION_EXIT_REVOKED');
        // 披露与附注合并：词法页 + 向量侧逐条判定结果（不静默丢排除原因/未知标注/待补证）。
        const discloseDetail = viewerSeesAuthorityDetail(options);
        const mergedExclusions = [...args.page.exclusions, ...vectorExclusions];
        const mergedUnknown = [...(args.page.applicabilityUnknown ?? []), ...vectorUnknown];
        const mergedPending = [...(args.page.pending ?? []), ...vectorPending];
        const mergedCurrency = [...(args.page.currencyUnknown ?? []), ...vectorCurrency];
        const currencyIds = new Set(mergedCurrency.map((e) => `${e.knowledgeId}@${e.revision}`));
        const unknownIds = new Set(mergedUnknown.map((e) => `${e.knowledgeId}@${e.revision}`));
        const mergedRoleScan = emptyRoleScan();
        if (args.page.roleScan) {
          mergedRoleScan.tagged += args.page.roleScan.tagged;
          mergedRoleScan.mismatch += args.page.roleScan.mismatch;
          mergedRoleScan.untagged += args.page.roleScan.untagged;
        }
        mergedRoleScan.tagged += vectorRoleScan.tagged;
        mergedRoleScan.mismatch += vectorRoleScan.mismatch;
        mergedRoleScan.untagged += vectorRoleScan.untagged;
        return {
          searchMode: capabilitySearchMode,
          items: this.withSourceRedaction(
            this.withApplicabilityUnknownFlags(
              this.withCurrencyUnknownFlags(this.withRevalidationFlags(pageRecords), currencyIds),
              unknownIds,
            ),
            discloseDetail,
          ),
          total: fused.total,
          // EL-08F5M：真融合（跨通道 RRF）无可靠同池收窄数——matched/narrowedTotal 显式 null，不伪精确。
          matched: null,
          narrowedTotal: null,
          nextOffset: fused.nextOffset,
          resultDigest: digest(fused.refs.map((r) => ({ id: r.id, revision: r.revision, digest: r.digest, state: r.state }))),
          ranking: 'hybrid-rrf',
          hybrid: {
            enabled: true,
            mode,
            rrfK: k,
            fusion: 'rrf',
            channels: { lexical: 'fts-trigram', vector: mode === 'hybrid-pgvector' ? 'pgvector' : 'app-cosine' },
            ...(hybrid.embeddingModel ? { model: hybrid.embeddingModel } : {}),
            rerank: hybrid.rerank !== undefined ? 'deferred-to-searchHybrid' : 'not-configured',
            vectorCandidates: rows.length,
            vectorVisible: visible.length,
            vectorOnly: fused.total - source.lexicalTotal,
          },
          degraded,
          excludedReasons: discloseDetail ? mergedExclusions : minimalExclusions(mergedExclusions),
          ...(mergedUnknown.length
            ? { applicabilityUnknown: discloseDetail ? mergedUnknown : minimalUnknown(mergedUnknown) }
            : {}),
          ...(discloseDetail && mergedPending.length ? { pendingEvidence: mergedPending } : {}),
          ...(options.roleId !== undefined ? { roleFilter: roleFilterMeta(options.roleId, mergedRoleScan) } : {}),
        };
      } catch (error) {
        // EL12LIVE2B3AR(CR01)：已知 cap 截断→经闸词法安全页降级（真 total、收窄量未知 null、degraded 披露）；
        // 出口撤回耗尽等硬失败不降级，限次后 fail-closed 抛出。
        if (error instanceof FusionScanTruncatedError) {
          return lexicalFallback([{ channel: 'fusion', reason: 'FUSION_SCAN_TRUNCATED' }], { unknownNarrowedTotal: true });
        }
        lastFailure = error;
      }
    }
    throw lastFailure instanceof Error ? lastFailure : new Error('KNOWLEDGE_FUSION_EXIT_REVOKED');
  }
  /** Phase 1 混合检索异步口：用装配的 embedding provider 嵌入查询文本后走 search() 混合路径；
   *  装配 rerank provider 时对融合页重排。embed/rerank 不可用 → 词法 + DEGRADED（不抛崩）。 */
  async searchHybrid(context: KnowledgeContext, options: SearchOptions = {}): Promise<
    ReturnType<KnowledgeService['search']> & { degraded?: HybridDegradedEntry[]; hybrid?: Record<string, unknown> }
  > {
    if (this.hybrid === undefined || this.hybrid.embedding === undefined) return this.search(context, options);
    const query = options.query ?? '';
    const outcome = await this.hybrid.embedding.embed([query]);
    if (outcome.status !== 'OK' || outcome.vectors[0] === undefined) {
      const lexical = this.search(context, options) as ReturnType<KnowledgeService['search']> & {
        degraded?: HybridDegradedEntry[];
        hybrid?: Record<string, unknown>;
      };
      return {
        ...lexical,
        degraded: [
          ...(lexical.degraded ?? []),
          { channel: 'vector', reason: outcome.status === 'DEGRADED' ? outcome.code : 'EMBEDDING_PARTIAL_FAILURE' },
        ],
      };
    }
    const result = this.search(context, { ...options, queryEmbedding: outcome.vectors[0] }) as ReturnType<KnowledgeService['search']> & {
      degraded?: HybridDegradedEntry[];
      hybrid?: Record<string, unknown>;
    };
    if (this.hybrid.rerank === undefined) return result;
    return this.applyHybridRerank(result, query);
  }
  private async applyHybridRerank<
    TR extends { items: KnowledgeRecord[]; degraded?: HybridDegradedEntry[]; hybrid?: Record<string, unknown> },
  >(result: TR, query: string): Promise<TR> {
    const outcome = await this.hybrid!.rerank!.rerank(query, result.items.map((item) => canonical(item)));
    const withoutSkipMarker = (result.degraded ?? []).filter(
      (entry) => !(entry.channel === 'rerank' && entry.reason === 'RERANK_SKIPPED_SYNC_PATH'),
    );
    if (outcome.status !== 'OK') {
      return { ...result, degraded: [...withoutSkipMarker, { channel: 'rerank', reason: outcome.code }] };
    }
    const reordered = result.items
      .map((item, index) => ({ item, score: outcome.scores[index] }))
      .filter((entry): entry is { item: KnowledgeRecord; score: number } => entry.score !== undefined)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.item);
    return { ...result, items: reordered, degraded: withoutSkipMarker, hybrid: { ...(result.hybrid ?? {}), rerank: 'applied' } };
  }
  /** Phase 1 增量双写（D5）：对已导入文档的分块计算 embedding 写 knowledge_chunk_embeddings（幂等 upsert，
   *  content_sha256 同指纹跳过）。ingestDocument 是同步口，无法 await HTTP provider——双写由调用方/回填
   *  任务显式调用本方法（未自动接线，见交付说明）。文本取 context_text 优先、body 回退（contextual text）。
   *  provider/store 不可用或部分失败 → 显式 degraded 返回，绝不静默丢、不阻断词法语料。 */
  async embedDocumentChunks(
    input: { docPath: string; tenant?: { orgId?: string; region?: string }; provider?: EmbeddingProvider },
  ): Promise<{ docPath: string; written: number; failed: number; skipped: boolean; degraded?: { code: string; reason: string } }> {
    const provider = input.provider ?? this.hybrid?.embedding;
    if (provider === undefined)
      return { docPath: input.docPath, written: 0, failed: 0, skipped: true, degraded: { code: 'EMBEDDING_NOT_CONFIGURED', reason: 'no embedding provider assembled' } };
    if (this.store.docChunksForEmbedding === undefined || this.store.upsertChunkEmbeddings === undefined)
      return { docPath: input.docPath, written: 0, failed: 0, skipped: true, degraded: { code: 'EMBEDDING_STORE_UNAVAILABLE', reason: 'store lacks chunk embedding surface' } };
    const model = input.provider?.identity ?? this.hybrid?.embeddingModel;
    if (!model)
      return { docPath: input.docPath, written: 0, failed: 0, skipped: true, degraded: { code: 'EMBEDDING_MODEL_IDENTITY_MISSING', reason: 'provider identity missing' } };
    const chunks = this.store.docChunksForEmbedding(input.docPath);
    if (chunks.length === 0) return { docPath: input.docPath, written: 0, failed: 0, skipped: true };
    const outcome = await provider.embed(chunks.map((chunk) => chunk.embeddingText));
    if (outcome.status !== 'OK')
      return { docPath: input.docPath, written: 0, failed: chunks.length, skipped: false, degraded: { code: outcome.code, reason: outcome.reason } };
    const entries = chunks
      .map((chunk, index) => ({ chunk, vector: outcome.vectors[index] }))
      .filter((entry): entry is { chunk: (typeof chunks)[number]; vector: number[] } => entry.vector !== undefined)
      .filter((entry) => entry.vector.length === model.dim);
    const failed = chunks.length - entries.length;
    if (entries.length === 0)
      return { docPath: input.docPath, written: 0, failed, skipped: false, degraded: { code: 'EMBEDDING_RESPONSE_INVALID', reason: 'no usable vectors for this model dim' } };
    const written = this.store.upsertChunkEmbeddings(
      entries.map((entry) => ({
        chunkId: entry.chunk.chunkId,
        orgId: input.tenant?.orgId ?? '',
        region: input.tenant?.region ?? '',
        knowledgeId: '',
        revision: 0,
        modelId: model.modelId,
        dim: model.dim,
        modelVersion: model.version,
        contentSha256: createHash('sha256').update(entry.chunk.embeddingText).digest('hex'),
        contextText: entry.chunk.contextText ?? '',
        vector: entry.vector,
      })),
    );
    return {
      docPath: input.docPath,
      written: written.written,
      failed,
      skipped: false,
      ...(failed > 0 ? { degraded: { code: 'EMBEDDING_PARTIAL_FAILURE', reason: `${failed} chunk(s) failed` } } : {}),
    };
  }
  /** Phase 1b record 级增量双写（真实数据路径）：为一条 ACTIVE 知识修订生成 embedding 并写
   *  knowledge_chunk_embeddings（org_id/region/knowledge_id/revision/model_id/dim/version/content_sha256）。
   *  chunk_id 由存储层按同键复用/新分配；检索侧 searchChunkEmbeddings* 按租户过滤后经
   *  recordsForEmbeddingRefs 以 knowledge_id/revision 映射回记录（直接命中，无需 doc 范围关联）。
   *  provider/store 缺席或修订不可见 → 显式 degraded，不写不抛；非 ACTIVE 如实 skipped（候选不入向量）。 */
  async embedKnowledgeRevision(
    input: { knowledgeId: string; revision?: number; tenant?: { orgId?: string; region?: string }; provider?: EmbeddingProvider },
  ): Promise<{ knowledgeId: string; revision: number; written: number; failed: number; skipped: boolean; degraded?: { code: string; reason: string } }> {
    const provider = input.provider ?? this.hybrid?.embedding;
    const revisionFallback = input.revision ?? 0;
    if (provider === undefined)
      return { knowledgeId: input.knowledgeId, revision: revisionFallback, written: 0, failed: 0, skipped: true, degraded: { code: 'EMBEDDING_NOT_CONFIGURED', reason: 'no embedding provider assembled' } };
    if (this.store.upsertRecordEmbeddings === undefined)
      return { knowledgeId: input.knowledgeId, revision: revisionFallback, written: 0, failed: 0, skipped: true, degraded: { code: 'EMBEDDING_STORE_UNAVAILABLE', reason: 'store lacks record embedding surface' } };
    const model = input.provider?.identity ?? this.hybrid?.embeddingModel;
    if (!model)
      return { knowledgeId: input.knowledgeId, revision: revisionFallback, written: 0, failed: 0, skipped: true, degraded: { code: 'EMBEDDING_MODEL_IDENTITY_MISSING', reason: 'provider identity missing' } };
    const record = this.store.get(input.knowledgeId, input.revision, input.tenant);
    if (record === undefined || record.knowledgeId !== input.knowledgeId)
      return { knowledgeId: input.knowledgeId, revision: revisionFallback, written: 0, failed: 0, skipped: true, degraded: { code: 'KNOWLEDGE_REVISION_NOT_FOUND', reason: 'revision not visible for this tenant' } };
    if (record.state !== 'ACTIVE')
      return { knowledgeId: record.knowledgeId, revision: record.revision, written: 0, failed: 0, skipped: true };
    const text = canonical(record);
    const outcome = await provider.embed([text]);
    if (outcome.status !== 'OK')
      return { knowledgeId: record.knowledgeId, revision: record.revision, written: 0, failed: 1, skipped: false, degraded: { code: outcome.code, reason: outcome.reason } };
    const vector = outcome.vectors[0];
    if (vector === undefined || vector.length !== model.dim)
      return { knowledgeId: record.knowledgeId, revision: record.revision, written: 0, failed: 1, skipped: false, degraded: { code: 'EMBEDDING_RESPONSE_INVALID', reason: 'vector missing or dim mismatch' } };
    const written = this.store.upsertRecordEmbeddings([{
      orgId: record.orgId ?? '', region: record.region ?? '',
      knowledgeId: record.knowledgeId, revision: record.revision,
      modelId: model.modelId, dim: model.dim, modelVersion: model.version,
      contentSha256: createHash('sha256').update(text).digest('hex'), text, vector,
    }]);
    return { knowledgeId: record.knowledgeId, revision: record.revision, written: written.written, failed: 0, skipped: false };
  }
  /** 激活后增量双写钩子（Phase 1b）：验收/激活路径同步，provider 异步——调度式写入不阻断主流程；
   *  失败落 knowledge_events（EMBEDDING_DUAL_WRITE_DEGRADED，可显式重试 embedKnowledgeRevision），
   *  绝不静默吞（仅事件账不可用时兜底不叠加抛错）。未装配 hybrid = 无调度，行为与现状一致。 */
  private readonly pendingEmbeddingWrites: Array<Promise<unknown>> = [];
  private scheduleRecordEmbedding(record: { knowledgeId: string; revision: number }, tenant: { orgId?: string; region?: string }): void {
    if (this.hybrid?.embedding === undefined) return;
    const write = this.embedKnowledgeRevision({ knowledgeId: record.knowledgeId, revision: record.revision, tenant })
      .then((outcome) => {
        if (outcome.degraded !== undefined || outcome.failed > 0)
          this.store.event(record.knowledgeId, record.revision, 'EMBEDDING_DUAL_WRITE_DEGRADED', {
            code: outcome.degraded?.code ?? 'EMBEDDING_PARTIAL_FAILURE',
            reason: outcome.degraded?.reason ?? `${outcome.failed} failure(s)`,
          });
        return outcome;
      })
      .catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        try {
          this.store.event(record.knowledgeId, record.revision, 'EMBEDDING_DUAL_WRITE_DEGRADED', { code: 'EMBEDDING_DUAL_WRITE_ERROR', reason });
        } catch {
          // 事件账不可用时的兜底：不再叠加抛错阻断激活主流程（降级已尽力留痕）。
        }
      });
    this.pendingEmbeddingWrites.push(write);
    void write.finally(() => {
      const index = this.pendingEmbeddingWrites.indexOf(write);
      if (index >= 0) this.pendingEmbeddingWrites.splice(index, 1);
    });
  }
  /** 测试/优雅停机用：等待在途双写落定（无在途立即返回）。 */
  async drainEmbeddingWrites(): Promise<void> {
    while (this.pendingEmbeddingWrites.length > 0) await Promise.all([...this.pendingEmbeddingWrites]);
  }
  /** WP-A：只读快照经 PG 适配的同一实现（pg/snapshot-readonly：发布感知/撤回台账/可见性语义）取快照。
   *  公开给 HTTP /snapshot/resolve 复用（SQLite 文件口已退役）。 */
  readOnlySnapshot(context: KnowledgeContext): ReadOnlySnapshot | undefined {
    const store = this.store as unknown as { getConnection?: () => PgKnowledgeConn };
    return readSnapshotPg(store.getConnection!(), context);
  }
  /** 绑定快照必须来自同一可信上下文，且摘要可由实际修订集合重新计算。 */
  private boundSnapshot(context: KnowledgeContext, snapshot: KnowledgeSnapshot): void {
    if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.records))
      throw new Error('KNOWLEDGE_SNAPSHOT_INVALID');
    if (!verifySnapshotDigest(snapshot)) throw new Error('KNOWLEDGE_SNAPSHOT_INVALID');
    const bound = snapshot.context;
    if (
      !bound ||
      bound.pluginId !== context.pluginId ||
      (bound.orgId ?? undefined) !== (context.orgId ?? undefined) ||
      (bound.region ?? undefined) !== (context.region ?? undefined) ||
      (bound.projectId ?? undefined) !== (context.projectId ?? undefined)
    )
      throw new Error('KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH');
  }
  /** EL-12 D3 / T6：受信激活上下文（撤回历史 + 有效模式）服务端查询。租户只取鉴权主体（orgId/region 必填）；
   *  T6：项目只取服务端 Run 绑定解析（assertAuthorizedActivationRun 返回可信 Run 的 projectId；未知/缺失拒绝，
   *  不补齐、不采信自报；入参若带 projectId 必须逐字一致）；模式列表按该受信项目在 SQL 前置过滤。
   *  逐修订真实查询 REVOKED/SUPERSEDED/CONFLICT 历史（证据溯源只认真实审计事实，不借验证回执），
   *  经验模式走存储真实列表；条目缺失/来源不可得/租户或项目不可证实一律抛错（fail-closed），绝不伪造空数组。
   *  G5/CR05：查询 runId 先经服务端 Run 绑定解析核实为请求主体真实授权的租户项目 Run
   *  （未接线报 ACTIVATION_CONTEXT_UNAVAILABLE，未授权报 ACTIVATION_CONTEXT_RUN_UNAUTHORIZED），
   *  不把查询串回显当授权；回执号按同修订事件/主体/run 核实后附（feedback/activation-context.ts）。
   *  G8/G9：auditEventsFor 接真实审计事实（feedback/withdrawal-audit.ts 完整分页读 knowledge_events，
   *  限定鉴权租户与真实事件，端口缺失/读不完整即 fail-closed）；不接 receiptsFor 验证回执。
   *  G9（CR05）：每请求新建端口实例——本请求内按 (id,tenant) 一次一致读取、多个修订复用同一快照，
   *  不跨请求共享缓存。 */
  learningActivationContext(input: {
    knowledgeId: string; runId: string; orgId: string; region: string; projectId?: string;
  }): ActivationContextResult {
    const projectId = assertAuthorizedActivationRun(this.runBindingResolver, input);
    const patternStore = this.store as KnowledgeStoreLike & {
      experiencePatternList?: (filter?: unknown) => readonly unknown[];
    };
    return buildActivationContext({
      get: (id, revision, tenant) => this.store.get(id, revision, tenant),
      auditEventsFor: createWithdrawalAuditEventsFor(this.store),
      // EL10M1：以 store 为接收者调用（方法可能依赖 this，如 PgKnowledgeStore.conn）；不裸取方法后丢失绑定。
      ...(typeof patternStore.experiencePatternList === 'function'
        ? { experiencePatternList: (filter?: unknown) => patternStore.experiencePatternList!(filter) }
        : {}),
    }, { knowledgeId: input.knowledgeId, runId: input.runId, orgId: input.orgId, region: input.region, projectId });
  }
  /** T6：HTTP 层激活上下文前置解析可信 Run 项目（供查询端口透传 projectId 限定本项目模式；
   *  未接线/未命中/租户或项目不符一律抛错，未知不补齐、不采信自报）。 */
  activationRunProject(input: { runId: string; orgId: string; region: string }): string {
    return assertAuthorizedActivationRun(this.runBindingResolver, input);
  }
  /** L1/EL-09+EL-11：PC 纠错 outbox → 真实收件箱 + 纠错事实耐久落账（只有事实，effect 恒
   *  NOT_PROVEN，绝不伪造采纳/拒绝或决策回执）。事实持久层（PK PG 表，H6 域）未装配即
   *  CORRECTION_DELIVERY_UNWIRED 拒绝；服务端角色/项目/run 关联经权威 Run 登记核实。 */
  correctionFeedbackInboxDelivery(principal: KnowledgePrincipal, delivery: unknown): CorrectionDeliveryAck {
    return deliverCorrectionInbox(
      this.correctionDeliveryPort(),
      { actorId: principal.actorId, kind: principal.kind, orgId: principal.orgId, region: principal.region },
      delivery,
      { resolveRun: this.runBindingResolver },
    );
  }
  /** L1/EL-09：显式决策证据提交（服务端 trustedRole 由 HTTP 面受信岗位来源注入，
   *  trustedRegion 取鉴权主体、trustedProjectId 取权威登记项目，绝不采信 body）；
   *  校验/幂等/同键异内容由 decision-evidence-v1 与 PG 存储层事务收口。 */
  decisionEvidenceSubmitV1(principal: KnowledgePrincipal, input: unknown, trusted: { trustedRole?: string }): { record: unknown; duplicate: boolean } {
    return submitExplicitDecisionEvidence(
      this.correctionDeliveryPort(),
      { actorId: principal.actorId, kind: principal.kind, orgId: principal.orgId, region: principal.region },
      input,
      { trustedRole: trusted.trustedRole, resolveRun: this.runBindingResolver },
    );
  }
  /** 存储鸭子端口：inbox 事务收账/事实落账/显式决策提交（PG 域由 H6 另接，缺能力即拒绝）。 */
  private correctionDeliveryPort(): CorrectionDeliveryPort {
    const store = this.store as KnowledgeStoreLike & {
      feedbackInboxApply?: (delivery: unknown, apply: (payload: unknown) => void) => InboxApplyLike;
      recordCorrectionFact?: (fact: CorrectionFactRecord) => unknown;
      verifyCorrectionFact?: (fact: CorrectionFactRecord) => { verified: boolean; record?: CorrectionFactRecord; reason?: 'MISSING' | 'CONTENT_MISMATCH' };
      decisionEvidenceSubmit?: (input: unknown, options: { trustedRole: string; trustedProjectId?: string; trustedRegion?: string }) => { record: unknown; duplicate: boolean };
    };
    if (typeof store.feedbackInboxApply !== 'function') throw new Error(CORRECTION_DELIVERY_UNWIRED);
    return {
      feedbackInboxApply: (delivery, apply) => store.feedbackInboxApply!(delivery, apply),
      ...(typeof store.recordCorrectionFact === 'function'
        ? { recordCorrectionFact: (fact: CorrectionFactRecord) => store.recordCorrectionFact!(fact) }
        : {}),
      ...(typeof store.verifyCorrectionFact === 'function'
        ? { verifyCorrectionFact: (fact: CorrectionFactRecord) => store.verifyCorrectionFact!(fact) }
        : {}),
      ...(typeof store.decisionEvidenceSubmit === 'function'
        ? { decisionEvidenceSubmit: (input: unknown, options: { trustedRole: string; trustedProjectId?: string; trustedRegion?: string }) => store.decisionEvidenceSubmit!(input, options) }
        : {}),
    } as CorrectionDeliveryPort;
  }
  /** M1-02：在 Run 创建时绑定的固定修订集合内检索。
   *  新修订/升级不改变原 Run（原修订照常读取）；撤权（不可见）与撤回（REVOKED/CONFLICT）失败关闭，
   *  逐条进入 evidence.excluded，绝不改读活库或暗换新版。
   *  KT-2：槽位可满足性只按 Run 输入工件清单评估（`retrieval.inputManifest`）；未声明时降级排序并
   *  如实标注 ranking，缺证/冲突只披露、不丢卡、不回落。 */
  searchPinned(
    context: KnowledgeContext,
    snapshot: KnowledgeSnapshot,
    options: SearchOptions = {},
    retrieval: { inputManifest?: RunInputManifest; frozenProfile?: RetrievalProfile | null; asOf?: string } = {},
  ) {
    validateContext(context);
    this.boundSnapshot(context, snapshot);
    // EL12-PIN2：固定快照消费按可信快照域取租户；缺省域按真实空域 '' 归一（非通配），精确/latest/撤回/消费链同域。
    const tenant = { orgId: snapshot.context.orgId ?? '', region: snapshot.context.region ?? '' };
    // FAL-10：区域没有可信撤回水位时关闭有关读取——缓存/内嵌快照命中同样不豁免。
    this.assertRegionWatermarkOpen(context);
    // PRJ-06：档案不做项目相似度检索——检索选项出现相似度键（similarProject/projectCluster/projectSimilarity）即拒绝。
    assertNoProjectSimilarity(options);
    const { offset = 0, limit = 20 } = options;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('KNOWLEDGE_PAGE_INVALID');
    // EL-08F2：role 维度与活库检索同口径——roleId 必须是合法标识符（见 SearchOptions.roleId）。
    if (options.roleId !== undefined) identifier(options.roleId);
    // 缺省排除候选：只返回 ACTIVE 及原 Run 重放所需的 SUPERSEDED/CONFLICT；显式传入（含空数组）按调用方约束。
    // KG5-SVC r3：显式 CANDIDATE 不靠缺省闸兜底——下方对放行记录按可信租户复核隔离标记（held 不返回）。
    const states = options.states ?? ['ACTIVE', 'SUPERSEDED', 'CONFLICT'];
    if (!states.length || states.some((s) => !['CANDIDATE', 'ACTIVE', 'CONFLICT', 'SUPERSEDED', 'REVOKED'].includes(s)))
      throw new Error('KNOWLEDGE_STATE_INVALID');
    const aliases = this.contributions.get(context.pluginId)?.scenarioAliases ?? {};
    const scenarios = context.scenario ? new Set([context.scenario, ...(aliases[context.scenario] ?? [])]) : undefined;
    const terms = (options.query ?? '').normalize('NFKC').toLocaleLowerCase().split(/\s+/).filter(Boolean);
    // CD-07/PRJ-03：EDC 适用收窄统一走 applicability 判定（口径与活库检索一致，见 search）。
    // Run 始终使用冻结档案（null 表示绑定时没有档案）。仅独立检索可使用显式档案或当前版本。
    const pinned = retrieval.frozenProfile !== undefined;
    const retrievalProfile = pinned ? retrieval.frozenProfile :
      options.profile === undefined && context.projectId !== undefined ? this.store.profileForRetrieval(context.projectId) : undefined;
    const profile = pinned ? retrievalProfile?.profile ?? null : options.profile ?? retrievalProfile?.profile ?? null;
    // ARCH-07：优先级 高置信档案 > 显式 context.edc > 未知标注；低置信档案不覆盖显式 context.edc。
    const { narrowing, provenance } = resolveNarrowing(
      profile,
      context,
      retrievalProfile ? profileBasisOf(retrievalProfile) : undefined,
    );
    assertDisclosureOptions(options);
    const authority = authorityContextOf(options, profile, context.projectId);
    const today = authority.now.slice(0, 10);
    if (retrieval.asOf !== undefined) authority.now = retrieval.asOf;
    const applicabilityExcluded: ApplicabilityExclusion[] = [];
    const roleScan = emptyRoleScan();
    const pendingEvidenceRows: Array<{ knowledgeId: string; revision: number; fields: string[] }> = [];
    const applicabilityUnknown: ApplicabilityUnknown[] = [];
    const currencyUnknownIds = new Set<string>();
    const matching: KnowledgeRecord[] = [];
    const excluded: Array<KnowledgeRef & { reason: ExclusionReason }> = [];
    for (const ref of snapshot.records) {
      const record = this.store.get(ref.knowledgeId, ref.revision, tenant);
      if (!record) {
        excluded.push({ ...ref, reason: 'UNAVAILABLE' });
        continue;
      }
      if (record.contentDigest !== ref.contentDigest) {
        excluded.push({ ...ref, reason: 'TAMPERED' });
        continue;
      }
      if (!this.visible(context, record)) {
        excluded.push({ ...ref, reason: 'NOT_VISIBLE' });
        continue;
      }
      // EL12-PIN1：latest 按可信快照域读取；权威行缺失按不可用拒绝，不回落全局读。
      const latest = this.store.get(ref.knowledgeId, undefined, tenant);
      if (!latest) {
        excluded.push({ ...ref, reason: 'UNAVAILABLE' });
        continue;
      }
      // 撤回/冲突按精确修订判废：不论 states 是否显式包含 REVOKED/CONFLICT 都不返回失效正文。
      if (record.state === 'REVOKED' || record.state === 'CONFLICT') {
        excluded.push({ ...ref, reason: record.state });
        continue;
      }
      // 撤回/冲突是显式失效：保留审计事实，但不再返回失效正文（原 latest 拒绝语义保留）。
      if (latest.state === 'REVOKED' || latest.state === 'CONFLICT') {
        excluded.push({ ...ref, reason: latest.state });
        continue;
      }
      // 发布撤回（T06）：台账中的 (id, rev) 对新旧 Run 都失效——撤回后不能重取失效正文。
      const withdrawal = this.store.releaseWithdrawal(ref.knowledgeId, ref.revision, tenant);
      if (withdrawal) {
        excluded.push({ ...ref, reason: 'WITHDRAWN' });
        continue;
      }
      if (!states.includes(record.state)) continue;
      // KG5-SVC r3：显式候选读取按可信快照租户（EL12-PIN2 同域，跨租户标记不可见不泄露）复核
      // 精确修订隔离标记——held 一律不返回；合法未挂候选照常返回；判定读不到（无底层连接/
      // 查询失败）抛错不放行（fail-closed）。持有行只随 CANDIDATE 修订存在（setRevisionHold
      // KNOWLEDGE_HOLD_STATE_INVALID 拒绝非候选），故仅对 CANDIDATE 放行记录读取，其余不查。
      // boundSnapshot 已核 context≡snapshot.context（orgId/region 逐字段相等），故按 context 取
      // 持行命名空间与可信快照租户同域（'' 缺省归一同 tenant）。
      if (record.state === 'CANDIDATE' && isRevisionHeld(this.legacyStore, context, ref.knowledgeId, ref.revision)) continue;
      if (scenarios && record.scenarios.length && !record.scenarios.some((s) => scenarios.has(s))) continue;
      // KNW-01：固定快照路径同样按卡片 appliesTo 声明收窄（声明优先），已串入统一判定，与活库检索口径一致。
      // 签发后才生效的条目不自动加入，已过期的条目即时失效。
      const effectiveAuthority = record.authority?.expiresAt && record.authority.expiresAt < today
        ? { ...authority, now: today } : authority;
      const verdict = narrowCandidate(record, { narrowing, authority: effectiveAuthority, narrowingProvenance: provenance });
      if (!verdict.applicable) {
        applicabilityExcluded.push(verdict.exclusion);
        continue;
      }
      if (options.topics?.length && !options.topics.some((t) => record.topics.includes(t))) continue;
      if (options.scenarioFamilies?.length && (!record.cardMeta || !options.scenarioFamilies.includes(record.cardMeta.scenarioFamily))) continue;
      if (terms.length) {
        const text = canonical(record).normalize('NFKC').toLocaleLowerCase();
        if (!terms.every((term) => text.includes(term))) continue;
      }
      // role 维度（EL-08F2）：固定快照与活库检索同口径——声明 roles 且不匹配请求/随单岗位时排除并记原因；
      // 未声明 roles = 全岗位共享（存量兼容）；无 roleId 时旧语义不变。计数只覆盖词面命中的候选池。
      if (options.roleId !== undefined) {
        const role = roleVerdict(record, options.roleId);
        if (role.verdict === 'ROLE_MISMATCH') {
          roleScan.tagged += 1;
          roleScan.mismatch += 1;
          applicabilityExcluded.push({ knowledgeId: record.knowledgeId, revision: record.revision, reason: 'ROLE_NOT_APPLICABLE' });
          continue;
        }
        if (role.verdict === 'APPLICABLE') roleScan.tagged += 1;
        else roleScan.untagged += 1;
      }
      if (verdict.status === 'UNKNOWN') applicabilityUnknown.push(verdict.unknown);
      if (verdict.pendingFields?.length)
        pendingEvidenceRows.push({ knowledgeId: record.knowledgeId, revision: record.revision, fields: verdict.pendingFields });
      if (verdict.currencyUnknown) currencyUnknownIds.add(`${record.knowledgeId}@${record.revision}`);
      matching.push(record);
    }
    // KT-2：过滤链第 3/4 级——快照内按场景排序，并把缺证槽位与冲突声明显式披露。
    const ranked = rankPinnedRecords(matching, {
      ...(retrieval.inputManifest ? { manifest: parseRunInputManifest(retrieval.inputManifest) } : {}),
      ...((options.scenarioFamilies?.length || scenarios)
        ? { scenarios: new Set([...(options.scenarioFamilies ?? []), ...(scenarios ?? [])]) }
        : {}),
      ...(options.topics?.length ? { topics: options.topics } : {}),
      excluded,
    });
    const ordered = ranked.items;
    const returned = ordered.map((record) => ({
      knowledgeId: record.knowledgeId,
      revision: record.revision,
      contentDigest: record.contentDigest,
      state: record.state,
    }));
    const evidence: KnowledgeEvidence = {
      status: excluded.length ? 'DEGRADED' : ordered.length ? 'BOUND' : 'EMPTY',
      snapshot: { digest: snapshot.snapshotDigest, total: snapshot.records.length },
      returned,
      excluded,
    };
    // KNW-21：跨权威升级只在冲突披露可推导处产出——双方都在适用集合（matching）内才成立。
    const applicableById = new Map(matching.map((record) => [record.knowledgeId, record]));
    const escalations = deriveAuthorityEscalations(ranked.conflicts, (knowledgeId) => applicableById.get(knowledgeId));
    // KNW-21：agent 视角为最小披露（只给原因码）；operator/validator/service 另见权威摘要与待补证字段。
    const discloseDetail = viewerSeesAuthorityDetail(options);
    const applicabilityUnknownIds = new Set(applicabilityUnknown.map((e) => `${e.knowledgeId}@${e.revision}`));
    return {
      items: this.withSourceRedaction(
        this.withApplicabilityUnknownFlags(
          this.withCurrencyUnknownFlags(ordered.slice(offset, offset + limit), currencyUnknownIds),
          applicabilityUnknownIds,
        ),
        discloseDetail,
      ),
      total: ordered.length,
      offset,
      nextOffset: offset + limit < ordered.length ? offset + limit : null,
      resultDigest: digest(returned.map((ref) => ({ id: ref.knowledgeId, revision: ref.revision, digest: ref.contentDigest, state: ref.state }))),
      searchMode: 'PINNED_SNAPSHOT' as const,
      // PRJ-06/KNW-21：被统一适用判定排除的条目逐条给原因，不静默丢弃。
      excludedReasons: discloseDetail ? applicabilityExcluded : minimalExclusions(applicabilityExcluded),
      // ARCH-07：未知适用性候选保留在 items 内并逐条披露（不进 excludedReasons）；agent 只给原因码。
      ...(applicabilityUnknown.length
        ? { applicabilityUnknown: discloseDetail ? applicabilityUnknown : minimalUnknown(applicabilityUnknown) }
        : {}),
      ...(discloseDetail && pendingEvidenceRows.length ? { pendingEvidence: pendingEvidenceRows } : {}),
      ...(retrievalProfile ? { profileBasis: profileBasisOf(retrievalProfile) } : {}),
      // role 维度（EL-08F2）：请求/随单 roleId 时必返回过滤元数据；候选池无 roles 声明时显式降级标记（不静默）。
      ...(options.roleId !== undefined ? { roleFilter: roleFilterMeta(options.roleId, roleScan) } : {}),
      evidence,
      // 五级过滤链第 4/5 级：零命中给结构化原因，不回落活库、不读候选。
      matched: ordered.length,
      ranking: ranked.ranking,
      inputManifest: retrieval.inputManifest
        ? { digest: retrieval.inputManifest.digest, artifacts: [...retrieval.inputManifest.artifacts] }
        : null,
      missingSlots: ranked.missingSlots,
      conflicts: ranked.conflicts,
      // KNW-23：显式给预算时才产出装入清单；预算不足在 contextAssembly.budget.truncated 如实报告。
      ...(options.budget !== undefined ? { contextAssembly: assembleContext(ranked, options.budget) } : {}),
      ...(discloseDetail && escalations.length ? { escalations } : {}),
      ...(ordered.length === 0 ? { reason: zeroMatchReason(snapshot.records.length, excluded.length) } : {}),
    };
  }
  /** 服务端按 runRef 解析关联的接缝（§5：不信任客户端自带快照）。由控制面装配注入。
   *  既支持旧式内嵌快照（{snapshot,context}），也支持引用中心绑定（{bindId,context,...}）。
   *  未注入或 Run 无关联 → 调用失败，绝不回落到客户端快照或本地文件。 */
  private runBindingResolver?: (runId: string) => RunBindingResolution | undefined;
  /** 可选判定：resolver 未命中时是否视为「不要求绑定」；缺省保持失败关闭。 */
  private runBindingResolverRequired?: () => boolean;
  setRunSnapshotResolver(resolver: ((runId: string) => RunBindingResolution | undefined) | undefined): void {
    this.setRunBindingResolver(resolver);
  }
  /** D11：宿主注入按 Run 的只读登记，生产端拒绝无身份快照、缺失或不完整的登记。 */
  setRunBindingResolver(
    resolver: ((runId: string) => RunBindingResolution | undefined) | undefined,
    required?: () => boolean,
  ): void {
    const production = process.env.NODE_ENV === 'production';
    this.runBindingResolverRequired = resolver ? required : undefined;
    this.runBindingResolver = resolver ? (runId) => {
      const active = authoritativeRunBinding(resolver(runId));
      if (!active || !production) return active;
      if (!('bindId' in active) || !active.snapshotDigest) return undefined;
      try { runBindingIdentity(active, true); } catch { return undefined; }
      return active;
    } : undefined;
  }
  /** I18-02 / PLT-12：跨区准入端口（控制面按 region 表注入）。未注入时用默认拒绝端口，
   *  不把「没接线」伪装成放行；显式放行必须由装配方注入 allow-all 端口。 */
  private crossRegionAdmission: CrossRegionAdmissionPort = createDefaultAdmissionPort();
  setCrossRegionAdmission(port: CrossRegionAdmissionPort | null | undefined): void {
    this.crossRegionAdmission = port ?? createDefaultAdmissionPort();
  }
  /** KNW-25：跨区屏障判定端口（控制面按副本登记/决定域台账注入）；未注入 = 不改变现有消费行为。 */
  private crossRegionBarrier?: (knowledgeId: string, revision: number) => Omit<CrossRegionConsumptionRequest, 'at'> | undefined;
  setCrossRegionBarrier(port: ((knowledgeId: string, revision: number) => Omit<CrossRegionConsumptionRequest, 'at'> | undefined) | null | undefined): void {
    this.crossRegionBarrier = port ?? undefined;
  }
  /** 调用方上下文与绑定上下文必须逐字段一致（只准收窄，不得跨插件/租户/项目）。 */
  private assertContextMatches(
    caller: KnowledgeContext,
    bound: KnowledgeContext,
    scopeCode: string,
    pluginCode: string,
  ): void {
    if (caller.pluginId !== bound.pluginId) throw new Error(pluginCode);
    if ((caller.orgId ?? undefined) !== (bound.orgId ?? undefined)) throw new Error(scopeCode);
    if ((caller.region ?? undefined) !== (bound.region ?? undefined)) throw new Error(scopeCode);
    if ((caller.projectId ?? undefined) !== (bound.projectId ?? undefined)) throw new Error(scopeCode);
  }
  /** No cache: only committed bindings can be returned; storage failures propagate. */
  private resolveBinding(bindId: string): KnowledgeBind | undefined {
    const raw = this.store.optionalSnapshot(`binding:${bindId}`);
    if (raw === undefined) return undefined;
    if (!raw || typeof raw !== 'object' || !('bindId' in raw) || raw.bindId !== bindId) {
      throw new Error('KNOWLEDGE_BIND_STALE');
    }
    // Stored by buildBind; each read decodes a fresh JSON object, never a shared mutable cache.
    const bind = raw as KnowledgeBind;
    if (buildBind({ ...bind, declaration: bind.policy.declaration }).bindDigest !== bind.bindDigest)
      throw new Error('KNOWLEDGE_BIND_STALE');
    return bind;
  }
  /** 旧绑定按签发时间回看当时的档案；有界缓存只用于旧格式，授权与撤回仍逐次复核。 */
  private readonly legacyProfiles = new Map<string, RetrievalProfile | null>();
  private boundProfile(bind: KnowledgeBind): RetrievalProfile | null {
    if (bind.profileBasis === null) return null;
    if (bind.profileBasis === undefined) {
      if (this.legacyProfiles.has(bind.bindDigest)) return this.legacyProfiles.get(bind.bindDigest)!;
      const historical = this.store.profileForRetrieval(bind.scope.projectId, bind.issuedAt) ?? null;
      const edc = resolveNarrowingContext(historical?.profile ?? null, bind.scope)?.edcFamily;
      if (bind.scope.edc && edc && edc.toLowerCase() !== bind.scope.edc.toLowerCase()) throw new Error('KNOWLEDGE_BIND_STALE');
      if (this.legacyProfiles.size >= 256) this.legacyProfiles.delete(this.legacyProfiles.keys().next().value!);
      this.legacyProfiles.set(bind.bindDigest, historical);
      return historical;
    }
    const pinned = this.store.optionalSnapshot(`binding-profile:${bind.bindId}`) as RetrievalProfile | undefined;
    if (!pinned || pinned.revision !== bind.profileBasis.revision || pinned.status !== bind.profileBasis.status ||
        digest(pinned) !== bind.profileBasis.profileDigest) throw new Error('KNOWLEDGE_BIND_STALE');
    return pinned;
  }
  /** 只信来源事件关联的 Run。候选的源 EDC 与卡片获准适用的族分列，不从请求或现档补写。 */
  private sourceEdc(context: KnowledgeContext, runId: string): string | undefined {
    if (!this.runBindingResolver) return undefined;
    const resolved = this.runBindingResolver(runId);
    if (!resolved) {
      if (this.runBindingResolverRequired && !this.runBindingResolverRequired()) return undefined;
      throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
    }
    this.assertContextMatches(context, resolved.context, 'LEARNING_CASE_NOT_FOUND', 'LEARNING_CASE_NOT_FOUND');
    if ('snapshot' in resolved) {
      this.boundSnapshot(resolved.context, resolved.snapshot);
      return resolved.context.edc;
    }
    const bind = this.resolveBinding(resolved.bindId);
    if (!bind || (resolved.bindDigest !== undefined && bind.bindDigest !== resolved.bindDigest) ||
        (resolved.bindingEpoch !== undefined && bind.bindingEpoch !== resolved.bindingEpoch) ||
        (resolved.snapshotDigest !== undefined && bind.snapshot.snapshotDigest !== resolved.snapshotDigest))
      throw new Error('KNOWLEDGE_BIND_STALE');
    this.assertContextMatches(context, bind.scope, 'LEARNING_CASE_NOT_FOUND', 'LEARNING_CASE_NOT_FOUND');
    return bind.profileBasis ? bind.profileBasis.edcFamily ?? undefined : bind.scope.edc;
  }
  /** 发布感知快照中被剔除的条目（逐条给理由）：与 snapshot-readonly 的过滤规则保持一致。 */
  private computeBindExcluded(context: KnowledgeContext, releaseId: string): BindExcluded[] {
    const release = this.store.releaseGet(releaseId);
    if (!release) return [];
    const out: BindExcluded[] = [];
    // CR-01（CODE-REVIEW-20261221）：撤回判定与修订读取都按可信上下文限定租户——跨租户同 id@rev
    // 各自成行时，无租户的全局判定会把其他租户的撤回/修订误套到本租户快照上。
    // EL12-PIN2：缺省域按真实空域 '' 归一（非通配），精确读与撤回判定同域，不回落全局读。
    const tenant = { orgId: context.orgId ?? '', region: context.region ?? '' };
    for (const entry of release.entries) {
      if (this.store.releaseWithdrawal(entry.knowledgeId, entry.revision, tenant)) {
        out.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: 'WITHDRAWN' });
        continue;
      }
      const record = this.store.get(entry.knowledgeId, entry.revision, tenant);
      if (!record) {
        out.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: 'UNAVAILABLE' });
        continue;
      }
      if (record.contentDigest !== entry.contentDigest) {
        out.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: 'TAMPERED' });
        continue;
      }
      if (record.state !== 'ACTIVE') {
        out.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: 'NON_ACTIVE' });
        continue;
      }
      if (!this.visible(context, record)) {
        out.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: 'NOT_VISIBLE' });
      }
    }
    return out;
  }
  /** 在服务端还原的 Run 绑定内检索。调用方上下文只能收窄。 */
  searchPinnedForRun(context: KnowledgeContext, runId: string, options: SearchOptions = {}) {
    validateContext(context);
    identifier(runId);
    const resolved = this.runBindingResolver?.(runId);
    if (!resolved) throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
    // PIN4/FR3-CR01：legacy 内嵌快照与中央绑定同口径——统一经 readResolvedPinned（KT-2 输入工件
    // 清单仍由服务端还原；EL-08 roleId 只取绑定解析 resolved.role）。scope 逐字校验不再从绑定
    // 继承缺省域（单边缺域/跨域拒绝，双方缺省兼容），消费闸、撤回复核与过期/漂移拒绝共用；
    // 命中/装入事实与检索调用账只记消费闸后实际返回，legacy 输出与 readPinned 同帧（bindId null）。
    return this.readResolvedPinned(context, { runId, pluginId: context.pluginId }, resolved, options);
  }
  private frameReadPinned(
    meta: { bindId: string | null; bindingEpoch: number; bindDigest: string | null; snapshotDigest: string; total: number },
    result: ReturnType<KnowledgeService['searchPinned']>,
  ) {
    return { bind: meta, ...result };
  }
  /** R-01 readPinned：按 runId 服务端解析绑定，绝不信客户端自带集合；缺失/过期/跨 scope/版本漂移按 D05 拒绝。 */
  readPinned(context: KnowledgeContext, input: ReadPinnedInput, options: SearchOptions & { topics?: string[] } = {}) {
    validateContext(context);
    identifier(input.runId);
    if (input.pluginId !== undefined && input.pluginId !== context.pluginId) {
      // 请求体伪造插件身份：context 已从身份派生，这里只做一致性兜底。
      throw new Error('KNOWLEDGE_BIND_PLUGIN_MISMATCH');
    }
    const resolved = this.runBindingResolver?.(input.runId);
    if (!resolved) throw new Error('KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED');
    return this.readResolvedPinned(context, input, resolved, options);
  }
  /** R-01 readPinnedByBind：派发预取专用——控制面持有派发时已核验的绑定引用（bindId/摘要素），
   *  在 Run↔知识关联登记（worker 侧落库）完成前即可读固定快照；解析、scope 逐字校验、
   *  过期/漂移拒绝、消费闸与用量入账与 readPinned 共用 readResolvedPinned，绝不放大集合；
   *  bindId 无 active 按 KNOWLEDGE_BIND_NOT_FOUND 掩蔽（同 getBinding）。 */
  readPinnedByBind(
    context: KnowledgeContext,
    input: ReadPinnedInput & { bindId: string; bindDigest?: string; bindingEpoch?: number; snapshotDigest?: string },
    options: SearchOptions & { topics?: string[] } = {},
  ) {
    validateContext(context);
    identifier(input.runId);
    if (input.pluginId !== undefined && input.pluginId !== context.pluginId) {
      // 请求体伪造插件身份：context 已从身份派生，这里只做一致性兜底。
      throw new Error('KNOWLEDGE_BIND_PLUGIN_MISMATCH');
    }
    if (typeof input.bindId !== 'string' || !input.bindId) throw new Error('KNOWLEDGE_BIND_NOT_FOUND');
    const bind = this.resolveBinding(input.bindId);
    if (!bind) throw new Error('KNOWLEDGE_BIND_NOT_FOUND');
    // 纯引用关联：绑定身份/摘要素来自调用方（派发闸已核验），过期/漂移由 readResolvedPinned 拒绝；
    // 绑定上下文由服务端按绑定还原（同 runId 解析路径），绝不以调用方 context 充当绑定上下文——
    // 调用方 context 只作为收窄请求参与 readResolvedPinned 的一致性校验。
    const resolved: RunBindingResolution = {
      bindId: input.bindId,
      ...(input.bindDigest !== undefined ? { bindDigest: input.bindDigest } : {}),
      ...(input.bindingEpoch !== undefined ? { bindingEpoch: input.bindingEpoch } : {}),
      ...(input.snapshotDigest !== undefined ? { snapshotDigest: input.snapshotDigest } : {}),
      context: scopeToContext(bind.scope),
    };
    return this.readResolvedPinned(context, input, resolved, options);
  }
  private readResolvedPinned(context: KnowledgeContext, input: ReadPinnedInput, resolved: RunBindingResolution, options: SearchOptions) {
    const merged: SearchOptions = {
      ...(options.states !== undefined ? { states: options.states } : {}),
      ...(options.scenarioFamilies !== undefined ? { scenarioFamilies: options.scenarioFamilies } : {}),
      ...(options.query !== undefined ? { query: options.query } : input.query !== undefined ? { query: input.query } : {}),
      ...(options.topics !== undefined ? { topics: options.topics } : input.topics !== undefined ? { topics: input.topics } : {}),
      ...(options.offset !== undefined ? { offset: options.offset } : input.offset !== undefined ? { offset: input.offset } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : input.limit !== undefined ? { limit: input.limit } : {}),
      ...(options.budget !== undefined ? { budget: options.budget } : {}),
      // EL-08：绑定快照按随单受信岗位收窄。roleId 只来自绑定解析结果 resolved.role
      // （部署/中心随单投递的可信来源），绝不取请求体自报值；HTTP 面不映射 body roleId。
      // 绑定未声明岗位时不传 roleId：固定快照按既有语义不产出 roleFilter（不降级、不排除）。
      ...(resolved.role !== undefined && typeof resolved.role.roleId === 'string' && resolved.role.roleId.trim() !== ''
        ? { roleId: resolved.role.roleId }
        : {}),
    };
    if (!('snapshot' in resolved)) {
      const bind = this.resolveBinding(resolved.bindId);
      if (!bind) throw new Error('KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED');
      const boundContext = scopeToContext(bind.scope);
      // 关联处记录的 Run scope 必须与该绑定一致（防跨 Run 串味）。
      this.assertContextMatches(resolved.context, boundContext, 'KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH', 'KNOWLEDGE_BIND_PLUGIN_MISMATCH');
      // 调用方只能收窄到绑定范围内。
      this.assertContextMatches(context, boundContext, 'KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH', 'KNOWLEDGE_BIND_PLUGIN_MISMATCH');
      // 权威投影必须完整重现绑定上下文。历史纯引用不带代次，仅核对其显式声明。
      for (const field of ['scenario', 'edc', 'locale'] as const) {
        if ((resolved.bindingEpoch !== undefined || resolved.context[field] !== undefined) &&
            resolved.context[field] !== boundContext[field]) throw new Error('KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH');
      }
      if (!Number.isFinite(Date.parse(bind.validUntil)) || isExpired(bind)) throw new Error('KNOWLEDGE_BIND_EXPIRED');
      if (resolved.snapshotDigest !== undefined && resolved.snapshotDigest !== bind.snapshot.snapshotDigest) {
        throw new Error('KNOWLEDGE_BIND_STALE');
      }
      if (resolved.bindDigest !== undefined && resolved.bindDigest !== bind.bindDigest) {
        throw new Error('KNOWLEDGE_BIND_STALE');
      }
      if (resolved.bindingEpoch !== undefined && resolved.bindingEpoch !== bind.bindingEpoch) throw new Error('KNOWLEDGE_BIND_STALE');
      const snapshot: KnowledgeSnapshot = {
        context: boundContext,
        records: bind.snapshot.records,
        snapshotDigest: bind.snapshot.snapshotDigest,
      };
      const result = this.searchPinned(
        boundContext,
        snapshot,
        merged,
        { inputManifest: resolved.inputManifest, frozenProfile: this.boundProfile(bind), asOf: bind.issuedAt },
      );
      const guarded = this.applyConsumptionGuard(boundContext, input, result, context);
      // KNW-13：命中/装入事实按 Run 入账（消费许可拒绝的条目不进结果，也不记命中）。
      this.recordRetrievalUsageFacts(input.runId, guarded, options);
      // KNW-23：检索调用账按绑定记录（query/filters 取合并后的实际入参）。
      this.recordRetrievalCall(input.runId, merged, guarded, {
        bindId: bind.bindId,
        snapshotDigest: bind.snapshot.snapshotDigest,
      }, boundContext);
      return this.frameReadPinned(
        {
          bindId: bind.bindId,
          bindingEpoch: bind.bindingEpoch,
          bindDigest: bind.bindDigest,
          snapshotDigest: bind.snapshot.snapshotDigest,
          total: bind.snapshot.total,
        },
        guarded,
      );
    }
    // legacy：内嵌快照，无中心绑定可核对。
    const bound = resolved.context;
    this.assertContextMatches(context, bound, 'KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH', 'KNOWLEDGE_BIND_PLUGIN_MISMATCH');
    const result = this.searchPinned(
      bound,
      resolved.snapshot,
      merged,
      { inputManifest: resolved.inputManifest, frozenProfile: null },
    );
    const guarded = this.applyConsumptionGuard(bound, input, result, context);
    this.recordRetrievalUsageFacts(input.runId, guarded, options);
    // KNW-23：legacy 内嵌快照的检索调用账（无中心绑定）。
    this.recordRetrievalCall(input.runId, merged, guarded, { snapshotDigest: resolved.snapshot.snapshotDigest }, bound);
    return this.frameReadPinned(
      { bindId: null, bindingEpoch: 0, bindDigest: null, snapshotDigest: resolved.snapshot.snapshotDigest, total: resolved.snapshot.records.length },
      guarded,
    );
  }
  /** KNW-22：读取面消费许可校验——已登记消费许可的修订必须带消费身份并通过判定才返回；
   *  被拒绝的记录不进结果，拒绝明细随 consumptionDenials 返回（无拒绝为空数组）。
   *  PLT-12：只有跨区请求真实发生才过跨区准入端口——调用方区域已知且与消费区域不同，或调用方
   *  上下文整体缺失（无法证明同区，交端口按装配裁定；未注入端口时默认拒绝）。无区域上下文或
   *  同区域一律放行，不让默认拒绝误伤同区绑定/消费链。 */
  private applyConsumptionGuard(
    boundContext: KnowledgeContext,
    input: ReadPinnedInput,
    result: ReturnType<KnowledgeService['searchPinned']>,
    callerContext?: KnowledgeContext,
  ) {
    const admission = this.crossRegionAdmission;
    const callerRegion = callerContext?.region;
    const crossRegion = boundContext.region !== undefined
      && (callerContext === undefined || (callerRegion !== undefined && callerRegion !== boundContext.region));
    if (crossRegion) {
      const verdict = admission({
        ...(boundContext.orgId !== undefined ? { orgId: boundContext.orgId } : {}),
        region: boundContext.region,
      });
      // I18-02：跨区未获准 → 整批零正文，拒绝说明随结果透出（不新造错误码）。
      if (!verdict.admitted) {
        return {
          ...result,
          items: [],
          consumptionDenials: [] as readonly ConsumptionDenial[],
          ...(verdict.refusal !== undefined ? { crossRegionRefusal: verdict.refusal } : {}),
        };
      }
    }
    // EL12-PIN2：消费链与固定读同域——缺省域按真实空域 '' 归一（非通配），不跨域读错。
    const tenant = { orgId: boundContext.orgId ?? '', region: boundContext.region ?? '' };
    const guarded = consumableRecords({
      records: result.items.map((record) => ({ knowledgeId: record.knowledgeId, revision: record.revision, record })),
      consumer: input.consumer,
      at: new Date().toISOString(),
      region: tenant.region,
      projectId: boundContext.projectId,
      lifecycleOf: (knowledgeId, revision) => this.store.consumption.lifecycleGet(knowledgeId, revision),
      licensesOf: (knowledgeId, revision) =>
        this.store.consumption.licenseList(knowledgeId, revision).map((row) => row.license),
      audiencePublishedOf: (knowledgeId, revision) => this.revisionAudiencePublished(tenant, knowledgeId, revision),
      ...(this.crossRegionBarrier !== undefined ? { barrierOf: this.crossRegionBarrier } : {}),
    });
    const denied = new Set(guarded.denied.map((entry) => `${entry.knowledgeId}@${entry.revision}`));
    return {
      ...result,
      items: result.items.filter((record) => !denied.has(`${record.knowledgeId}@${record.revision}`)),
      consumptionDenials: guarded.denied as readonly ConsumptionDenial[],
    };
  }
  /** KNW-22：受众发布状态——修订是否在现行发布清单里。
   *  现成读口：store.releasePointer（现行发布指针）→ store.releaseGet（发布条目比对）；
   *  无现行指针按未发布处理。 */
  private revisionAudiencePublished(tenant: { orgId: string; region: string }, knowledgeId: string, revision: number): boolean {
    const record = this.store.get(knowledgeId, revision, tenant);
    if (!record || record.pluginId === undefined) return false;
    const pointer = this.store.releasePointer(record.pluginId, tenant);
    if (!pointer) return false;
    const release = this.store.releaseGet(pointer.releaseId);
    return release?.entries.some((entry) => entry.knowledgeId === knowledgeId && entry.revision === revision) ?? false;
  }
  /** B-01 bindKnowledge：受信身份+项目+场景+发布 → 不可变绑定引用（内容寻址、含版本与时效）。 */
  bindKnowledge(principal: KnowledgePrincipal, input: BindInput): KnowledgeBind & { duplicate: boolean } {
    identifier(principal.actorId);
    const raw = input as unknown as Record<string, unknown>;
    const allowed = new Set([
      'pluginId', 'projectId', 'scenario', 'edc', 'locale',
      'appId', 'appVersion', 'releaseDigest', 'idempotencyKey',
      'requestedTtlSeconds', 'expectedReleaseVersion', 'declaration',
    ]);
    for (const key of Object.keys(raw)) {
      if (key === 'orgId' || key === 'region' || key === 'actorId') throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
      if (!allowed.has(key)) throw new Error('KNOWLEDGE_BIND_REQUEST_INVALID');
    }
    const orgId = principal.orgId;
    const region = principal.region;
    if (!orgId || !region) throw new Error('KNOWLEDGE_SCOPE_UNAVAILABLE');
    identifier(orgId);
    identifier(region);
    identifier(input.pluginId);
    identifier(input.projectId);
    if (input.scenario !== undefined) identifier(input.scenario);
    if (typeof input.appId !== 'string' || !input.appId) throw new Error('KNOWLEDGE_BIND_REQUEST_INVALID');
    if (typeof input.appVersion !== 'string' || !input.appVersion) throw new Error('KNOWLEDGE_BIND_REQUEST_INVALID');
    if (typeof input.releaseDigest !== 'string' || !input.releaseDigest) throw new Error('KNOWLEDGE_BIND_REQUEST_INVALID');
    const ttl = input.requestedTtlSeconds ?? 900;
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86400) throw new Error('KNOWLEDGE_BIND_REQUEST_INVALID');
    if (input.expectedReleaseVersion !== undefined && (!Number.isSafeInteger(input.expectedReleaseVersion) || input.expectedReleaseVersion < 0)) {
      throw new Error('KNOWLEDGE_BIND_REQUEST_INVALID');
    }
    if (input.idempotencyKey !== undefined && (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey || input.idempotencyKey.length > 200)) {
      throw new Error('KNOWLEDGE_BIND_REQUEST_INVALID');
    }
    if (input.declaration !== undefined && !['consumes', 'declared-none'].includes(input.declaration)) {
      throw new Error('KNOWLEDGE_BIND_REQUEST_INVALID');
    }
    validateContext({ pluginId: input.pluginId, edc: input.edc, locale: input.locale });
    const scenario = input.scenario;
    const contentDigest = idempotencyContentDigest({
      orgId,
      region,
      projectId: input.projectId,
      pluginId: input.pluginId,
      ...(scenario !== undefined ? { scenario } : {}),
      appId: input.appId,
      appVersion: input.appVersion,
      releaseDigest: input.releaseDigest,
      requestedTtlSeconds: ttl,
      declaration: input.declaration ?? 'consumes',
      ...(input.edc !== undefined ? { edc: input.edc } : {}),
      ...(input.locale !== undefined ? { locale: input.locale } : {}),
      ...(input.expectedReleaseVersion !== undefined ? { expectedReleaseVersion: input.expectedReleaseVersion } : {}),
    });
    const requestKey = input.idempotencyKey === undefined ? undefined : `binding-request:${digest({
      orgId, region, actorId: principal.actorId, key: input.idempotencyKey,
    })}`;
    // Acquire the writer lock before reading pointer/snapshot. The separate read-only connection
    // sees the same committed state: no writes have happened here and other writers are excluded.
    return this.store.transaction(() => {
      if (requestKey !== undefined) {
        const prior = this.store.optionalSnapshot(requestKey);
        if (prior !== undefined) {
          if (!prior || typeof prior !== 'object' || !('contentDigest' in prior) || !('bindId' in prior) ||
              typeof prior.bindId !== 'string') throw new Error('KNOWLEDGE_BIND_STALE');
          if (prior.contentDigest !== contentDigest) throw new Error('KNOWLEDGE_BIND_IDEMPOTENCY_CONFLICT');
          const existing = this.resolveBinding(prior.bindId);
          if (!existing) throw new Error('KNOWLEDGE_BIND_STALE');
          return { ...existing, duplicate: true };
        }
      }
    const pointer = this.store.releasePointer(input.pluginId, { orgId, region });
    if (input.expectedReleaseVersion !== undefined && (pointer?.version ?? 0) !== input.expectedReleaseVersion) {
      throw new Error('KNOWLEDGE_BIND_STALE');
    }
    const context: KnowledgeContext = {
      pluginId: input.pluginId,
      projectId: input.projectId,
      orgId,
      region,
      ...(scenario !== undefined ? { scenario } : {}),
      ...(input.edc !== undefined ? { edc: input.edc } : {}),
      ...(input.locale !== undefined ? { locale: input.locale } : {}),
    };
    const resolvedSnapshot = input.declaration === 'declared-none'
      ? { context, records: [], total: 0, snapshotDigest: digest({ context, records: [] }) }
      : this.readOnlySnapshot(context);
    if (!resolvedSnapshot) throw new Error('KNOWLEDGE_BIND_SERVICE_UNAVAILABLE');
    let release: BindRelease | undefined;
    let excluded: BindExcluded[] = [];
    if (pointer) {
      const record = this.store.releaseGet(pointer.releaseId);
      if (record) {
        release = {
          releaseId: record.releaseId,
          version: pointer.version,
          manifestDigest: record.manifestDigest,
          audience: record.audience,
        };
        excluded = this.computeBindExcluded(context, pointer.releaseId);
      }
    }
    const bindingEpoch = this.store.nextBindingEpoch(pointer?.version ?? 0);
    const issuedAt = new Date().toISOString();
    const validUntil = new Date(Date.parse(issuedAt) + ttl * 1000).toISOString();
    const scope = bindScopeOf(orgId, region, input.projectId, input.pluginId, scenario);
    if (input.edc !== undefined) scope.edc = input.edc;
    if (input.locale !== undefined) scope.locale = input.locale;
    const declaration: BindDeclaration = input.declaration ?? 'consumes';
    const profile = this.store.profileForRetrieval(input.projectId);
    const edcFamily = resolveNarrowingContext(profile?.profile ?? null, context)?.edcFamily ?? null;
    if (input.edc && edcFamily && input.edc.toLowerCase() !== edcFamily.toLowerCase())
      throw new Error('KNOWLEDGE_BIND_SCOPE_MISMATCH');
    const bind = buildBind({
      bindId: randomUUID(),
      profileBasis: profile ? {
        revision: profile.revision, status: profile.status, profileDigest: digest(profile), edcFamily,
      } : null,
      bindingEpoch,
      issuedAt,
      validUntil,
      scope,
      app: { appId: input.appId, appVersion: input.appVersion, releaseDigest: input.releaseDigest },
      snapshot: {
        context: resolvedSnapshot.context,
        records: resolvedSnapshot.records,
        snapshotDigest: resolvedSnapshot.snapshotDigest,
        total: resolvedSnapshot.total,
      },
      ...(release !== undefined ? { release } : {}),
      excluded,
      declaration,
    });
    // K02 并发写者同幂等键（remediation-binding 的 fork 夹具）：先占者赢，后到者撞唯一键/不可变键
    // 不当失败——重读幂等键定胜负，输者以先占者的既有绑定回放（与事务内重放同一路径）。
    if (requestKey !== undefined) {
      try {
        this.store.saveSnapshot(requestKey, { contentDigest, bindId: bind.bindId });
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'KNOWLEDGE_SNAPSHOT_IMMUTABLE') throw error;
      }
      const committed = this.store.optionalSnapshot(requestKey);
      const entry = committed !== null && typeof committed === 'object' && 'bindId' in committed
        ? (committed as { contentDigest: unknown; bindId: unknown })
        : undefined;
      if (entry === undefined || typeof entry.bindId !== 'string') throw new Error('KNOWLEDGE_BIND_STALE');
      if (entry.contentDigest !== contentDigest) throw new Error('KNOWLEDGE_BIND_IDEMPOTENCY_CONFLICT');
      if (entry.bindId !== bind.bindId) {
        const existing = this.resolveBinding(entry.bindId);
        if (!existing) throw new Error('KNOWLEDGE_BIND_STALE');
        return { ...existing, duplicate: true };
      }
    }
    if (profile) this.store.saveSnapshot(`binding-profile:${bind.bindId}`, profile);
    this.store.saveSnapshot(`binding:${bind.bindId}`, bind);
    return { ...bind, duplicate: false };
    });
  }
  /** B-02 getBinding：只读复核，不延长有效期；跨租户与不存在对无权限方不可区分（404 掩蔽）。 */
  getBinding(principal: KnowledgePrincipal, input: { bindId: string; bindDigest?: string }): KnowledgeBind {
    identifier(principal.actorId);
    if (!input || typeof input.bindId !== 'string' || !input.bindId) throw new Error('KNOWLEDGE_BIND_NOT_FOUND');
    const bind = this.resolveBinding(input.bindId);
    if (!bind) throw new Error('KNOWLEDGE_BIND_NOT_FOUND');
    if (bind.scope.orgId !== (principal.orgId ?? '') || bind.scope.region !== (principal.region ?? '')) {
      throw new Error('KNOWLEDGE_BIND_NOT_FOUND');
    }
    if (input.bindDigest !== undefined && input.bindDigest !== bind.bindDigest) {
      throw new Error('KNOWLEDGE_BIND_SCOPE_MISMATCH');
    }
    return bind;
  }
  /** B-03 revalidateBinding：派发前复核“这个绑定现在还能不能按原引用消费”；不改写已绑定 Run 的引用。 */
  revalidateBinding(
    principal: KnowledgePrincipal,
    input: { bindId: string; bindDigest: string; need?: 'records' | 'digest-only' },
  ): RevalidateResult {
    const bind = this.getBinding(principal, { bindId: input.bindId, bindDigest: input.bindDigest });
    if (isExpired(bind)) return { valid: false, reason: 'EXPIRED' };
    const affected: Array<{ knowledgeId: string; revision: number }> = [];
    for (const ref of bind.snapshot.records) {
      if (this.store.releaseWithdrawal(ref.knowledgeId, ref.revision, { orgId: bind.scope.orgId, region: bind.scope.region })) {
        affected.push({ knowledgeId: ref.knowledgeId, revision: ref.revision });
      }
    }
    if (affected.length) return { valid: false, reason: 'WITHDRAWN_ENTRIES', affected };
    const current = this.store.releasePointer(bind.scope.pluginId, { orgId: bind.scope.orgId, region: bind.scope.region });
    // 发布已前进但历史绑定不漂移：仍 valid，只是 currentReleaseVersion 与绑定时的版本不同。
    return { valid: true, bindingEpoch: bind.bindingEpoch, currentReleaseVersion: current?.version ?? 0 };
  }
  /** M1-03：记录答案最终引用了哪些实际返回的修订。引用必须来自同一快照，未引用不冒称采纳。 */
  cite(
    context: KnowledgeContext,
    runId: string,
    snapshot: KnowledgeSnapshot,
    refs: ReadonlyArray<{ knowledgeId: string; revision: number; contentDigest?: string }>,
    citedBy?: string,
    trustedRoleId?: string,
  ): { recorded: KnowledgeRef[]; existing: KnowledgeRef[]; rejected: Array<{ knowledgeId: string; revision: number; reason: string }> } {
    validateContext(context);
    identifier(runId);
    this.boundSnapshot(context, snapshot);
    const actor = citedBy ?? `plugin:${context.pluginId}`;
    identifier(actor);
    if (trustedRoleId !== undefined) identifier(trustedRoleId);
    if (!Array.isArray(refs) || refs.length > 256) throw new Error('KNOWLEDGE_CITATION_INVALID');
    const byKey = new Map(snapshot.records.map((ref) => [`${ref.knowledgeId}@${ref.revision}`, ref]));
    const recorded: KnowledgeRef[] = [];
    const existing: KnowledgeRef[] = [];
    const rejected: Array<{ knowledgeId: string; revision: number; reason: string }> = [];
    const accepted: KnowledgeRef[] = [];
    for (const ref of refs) {
      if (!ref || typeof ref.knowledgeId !== 'string' || !Number.isSafeInteger(ref.revision) || ref.revision < 1 ||
          (ref.contentDigest !== undefined && typeof ref.contentDigest !== 'string'))
        throw new Error('KNOWLEDGE_CITATION_INVALID');
      identifier(ref.knowledgeId);
      const bound = byKey.get(`${ref.knowledgeId}@${ref.revision}`);
      if (!bound || (ref.contentDigest !== undefined && ref.contentDigest !== bound.contentDigest)) {
        rejected.push({ knowledgeId: ref.knowledgeId, revision: ref.revision, reason: bound ? 'DIGEST_MISMATCH' : 'NOT_IN_SNAPSHOT' });
      } else accepted.push(bound);
    }
    // 任何一项不合法时，整批不写；明确区分坏项与随批撤销的合法项。
    if (rejected.length) {
      for (const { knowledgeId, revision } of accepted) rejected.push({ knowledgeId, revision, reason: 'BATCH_REJECTED' });
      return { recorded, existing, rejected };
    }
    const tenant = { orgId: context.orgId ?? 'default', region: context.region ?? 'default' };
    // 统一取得自然键锁的顺序，避免两批逆序重试互相等待。返回值仍遵循调用方输入顺序。
    const ordered = accepted.map((bound, index) => ({ bound, index })).sort((a, b) =>
      a.bound.knowledgeId < b.bound.knowledgeId ? -1 : a.bound.knowledgeId > b.bound.knowledgeId ? 1 :
        a.bound.revision - b.bound.revision);
    return this.store.transaction(() => {
      const created = new Set<number>();
      for (const { bound, index } of ordered) {
        const { knowledgeId, revision, contentDigest } = bound;
        const receipt = {
          runId, snapshotDigest: snapshot.snapshotDigest, knowledgeId, revision, contentDigest,
          citedBy: actor, citedAt: new Date().toISOString(),
        };
        const inserted = this.store.recordCitation(receipt, tenant) === 'new';
        // 旧数据可能只有引用没有 CITED。仅按已存原始回执补账，绝不用重试人的身份或时间。
        const source = inserted ? receipt : this.store.citationsForRun(runId, tenant).find((row) =>
          row.knowledgeId === knowledgeId && row.revision === revision && row.contentDigest === contentDigest &&
          row.snapshotDigest === snapshot.snapshotDigest);
        if (!source || !Number.isFinite(Date.parse(source.citedAt))) throw new Error('KNOWLEDGE_CITATION_RECEIPT_MISMATCH');
        // 经授权的岗位与实际提交人分开记录。重放时从原始回执的不可变关联恢复岗位。
        const roleKey = 'citation-role:' + digest({ tenant, source });
        if (inserted && trustedRoleId !== undefined) this.store.saveSnapshot(roleKey, { roleId: trustedRoleId });
        const original = inserted ? undefined : this.store.optionalSnapshot(roleKey);
        const roleId = inserted ? trustedRoleId ?? source.citedBy : original === undefined ? source.citedBy :
          original && typeof original === 'object' && 'roleId' in original ? original.roleId : null;
        if (typeof roleId !== 'string' ||
            (trustedRoleId !== undefined && (trustedRoleId !== roleId || source.citedBy !== actor)))
          throw new Error('KNOWLEDGE_CITATION_RECEIPT_MISMATCH');
        identifier(roleId);
        const evidenceRef = `citation:${runId}:${knowledgeId}@${revision}`;
        const written = this.recordUsageFact({
          kind: 'CITED', runId, roleId, knowledge: { knowledgeId, revision },
          observedAt: source.citedAt, evidenceRef,
        });
        if (!written && !this.store.usageFactsFor(runId).some((fact) =>
          fact.kind === 'CITED' && fact.roleId === roleId &&
          fact.knowledge?.knowledgeId === knowledgeId && fact.knowledge.revision === revision &&
          fact.observation.observed && fact.observation.evidenceRef === evidenceRef))
          throw new Error('KNOWLEDGE_CITATION_USAGE_MISMATCH');
        if (inserted) created.add(index);
      }
      accepted.forEach((bound, index) => (created.has(index) ? recorded : existing).push(bound));
      return { recorded, existing, rejected };
    });
  }
  citations(context: KnowledgeContext, runId: string): CitationRecord[] {
    validateContext(context);
    identifier(runId);
    return this.store.citationsForRun(runId, { orgId: context.orgId ?? 'default', region: context.region ?? 'default' });
  }
  /** 按引用、修订、回执三者相同的内容摘要披露验证范围。最近尝试与有效通过证据分列。 */
  runCitationFacts(runId: string, principal: Pick<KnowledgePrincipal, 'orgId' | 'region'> = {}): RunCitationFact[] {
    identifier(runId);
    const now = Date.now();
    const tenant = { orgId: principal.orgId ?? 'default', region: principal.region ?? 'default' };
    return runCitationFactsOf(this.store.citationsForRun(runId, tenant), (knowledgeId, revision, contentDigest) => {
      // K-08：验证证据按修订行租户命名空间校验（与下方 get 同一 '' 口径键；review-evidence.ts 同式）。
      const namespace = { orgId: principal.orgId ?? '', region: principal.region ?? '' };
      const record = this.store.get(knowledgeId, revision, namespace);
      if (!record || record.contentDigest !== contentDigest) return undefined;
      return {
        cardMeta: record.cardMeta ?? null,
        ...validationFacts(this.store.validationsFor(knowledgeId, revision, namespace).filter(row => belongsToRevision(row, record)), contentDigest, now),
      };
    });
  }
  /** 控制面只读供数：覆盖矩阵事实——全部 ACTIVE/CANDIDATE 记录（精简行查询，不受 500 条上限
   *  截断）按卡元数据展开；租户两行规则按可信主体收窄（带归属的记录必须一致，NULL 旧行保持可见）。 */
  coverageFacts(
    principal: KnowledgePrincipal,
    filter: { pluginIds?: readonly string[] } = {},
  ): { facts: CoverageFact[]; skipped: number } {
    const tenant = this.principalTenant(principal);
    // K-08：回执按租户命名空间校验；无租户上下文的系统调用方保持旧全局口径（citations.ts 合同）。
    const namespace = tenant.orgId !== undefined || tenant.region !== undefined
      ? { orgId: tenant.orgId ?? '', region: tenant.region ?? '' }
      : undefined;
    const wanted = filter.pluginIds !== undefined && filter.pluginIds.length > 0 ? new Set(filter.pluginIds) : undefined;
    const rows = this.store
      .listStatesLean(['ACTIVE', 'CANDIDATE'], tenant)
      .filter((row) => wanted === undefined || wanted.has(row.pluginId))
      .map((row) => ({
        ...row,
        state: row.state as 'ACTIVE' | 'CANDIDATE',
        cardMeta: (row.cardMeta ?? null) as CardMeta | null,
      }));
    return coverageFactsOf(rows, (record) => {
      const validators = new Set<string>();
      for (const receipt of this.store.receiptsFor(record.knowledgeId, record.revision, namespace)) {
        const validatorId = this.store.validationRequest(receipt.requestId)?.validatorId;
        if (validatorId !== undefined) validators.add(validatorId);
      }
      return [...validators];
    });
  }
  /** 控制面只读供数：项目档案（检索口径：最新 confirmed 优先，无则最新 draft 并如实记状态）。
   *  K-06：仅 operator/service 治理主体可读；同进程受信适配器以固定服务身份调用（access.ts 同口径）。 */
  projectProfile(principal: KnowledgePrincipal, projectId: string): RetrievalProfile | undefined {
    if (!['operator', 'service'].includes(principal.kind ?? '')) throw new Error('KNOWLEDGE_VALIDATION_FORBIDDEN');
    identifier(principal.actorId);
    identifier(projectId);
    return this.store.profileForRetrieval(projectId);
  }
  // ================= L2 个人记忆（§5 preferences.* 操作合同） =================
  /** owner 永远从可信身份派生；租户来自身份断言（orgId/region），不从参数取。 */
  private principalTenant(principal: KnowledgePrincipal): { orgId?: string; region?: string } {
    identifier(principal.actorId);
    if (principal.orgId !== undefined) identifier(principal.orgId);
    if (principal.region !== undefined) identifier(principal.region);
    return {
      ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
      ...(principal.region !== undefined ? { region: principal.region } : {}),
    };
  }
  /** 本人偏好清单：乙永远查不到甲的条目——查询键里的 owner 来自身份，API 没有 owner 参数可传。 */
  preferencesGetMine(principal: KnowledgePrincipal, options: { pluginId?: string } = {}): PersonalSettingRecord[] {
    return personalModule.preferencesGetMine(this.legacyStore, principal, options);
  }
  /** 保存偏好：值按封闭注册表 schema 校验；版本比较更新（同键过期修订拒绝，不用最后写入覆盖）。
   *  暂停中的键再次保存即恢复 ACTIVE（本人明确选择）。 */
  preferencesSetMine(
    principal: KnowledgePrincipal,
    input: { key: string; value: unknown; pluginId?: string; expectedRevision: number },
  ): PersonalSettingRecord {
    return personalModule.preferencesSetMine(this.legacyStore, principal, input);
  }
  preferencesPauseMine(principal: KnowledgePrincipal, key: string, pluginId?: string): PersonalSettingRecord {
    return personalModule.preferencesPauseMine(this.legacyStore, principal, key, pluginId);
  }
  /** 删除=墓碑（值清理、备份恢复先重放墓碑）；重复删除幂等返回原墓碑。 */
  preferencesDeleteMine(principal: KnowledgePrincipal, key: string, pluginId?: string): PersonalSettingRecord {
    return personalModule.preferencesDeleteMine(this.legacyStore, principal, key, pluginId);
  }
  /** 注入 Run 的受限引用：只含 key/pluginKey/revision，永不携带值（LearningBinding §4）。
   *  仅 ACTIVE 参与（PAUSED/DELETED 不注入）；全局键与插件覆盖都适用。 */
  preferencesForRunBinding(principal: KnowledgePrincipal, pluginId: string): PreferenceRef[] {
    return personalModule.preferencesForRunBinding(this.legacyStore, principal, pluginId);
  }
  // ================= L2 私人方法草稿：私有记录，不当作事实或组织标准 =================
  personalDraftCreate(
    principal: KnowledgePrincipal,
    input: { pluginId?: string; title: string; body: string },
  ): PersonalDraftRecord {
    return personalModule.personalDraftCreate(this.legacyStore, principal, input);
  }
  personalDraftsListMine(principal: KnowledgePrincipal): PersonalDraftRecord[] {
    return personalModule.personalDraftsListMine(this.legacyStore, principal);
  }
  personalDraftUpdateMine(
    principal: KnowledgePrincipal,
    draftId: string,
    expectedRevision: number,
    patch: { title?: string; body?: string },
  ): PersonalDraftRecord {
    return personalModule.personalDraftUpdateMine(this.legacyStore, principal, draftId, expectedRevision, patch);
  }
  personalDraftDeleteMine(principal: KnowledgePrincipal, draftId: string): PersonalDraftRecord {
    return personalModule.personalDraftDeleteMine(this.legacyStore, principal, draftId);
  }
  // ================= L3 学习个案与提案（§5 learning.proposeFromCase 行为合同） =================
  /** 打开个案：幂等键 (tenant, pluginId, eventId, hypothesisKey)；重复打开返回原个案（duplicate=true）。 */
  learningCaseOpen(
    context: KnowledgeContext,
    input: { sourceEvent: LearningCaseSourceEvent; hypothesisKey: string; category?: string },
  ): { case: LearningCaseRecord; duplicate: boolean } {
    // 同进程和 HTTP 投递走此入口，同步执行与投影相同的学习暂停策略。旧台账仍可读取、处置。
    if (input.sourceEvent?.semantics?.clinical !== undefined) this.ensureLearningEnabled(context);
    return learningCasesModule.learningCaseOpen(this.legacyStore, context, input);
  }
  /** 仅供可信宿主在认证、逐项目授权后调用。orgId 取固定主体，不接受工具或请求体声明。
   *  同一连接内完成租户设置和同步操作。嵌套调用禁止切换租户，事务结束由 PG 清除本地值。 */
  runInLearningTenant<T>(orgId: string, action: () => T): T {
    identifier(orgId);
    if (typeof action !== 'function' || utilTypes.isAsyncFunction(action))
      throw new Error('KNOWLEDGE_LEARNING_SYNC_REQUIRED');
    const conn = this.store.getConnection?.();
    if (!conn || (conn.instanceOrgId !== undefined && conn.instanceOrgId !== orgId))
      throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
    return conn.transaction(() => {
      const [scope] = conn.query("SELECT current_setting('app.org_id', true) AS org_id");
      if (!scope || (scope.org_id !== null && scope.org_id !== '' && scope.org_id !== orgId))
        throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
      const [bound] = conn.query("SELECT set_config('app.org_id', ?, true) AS org_id", [orgId]);
      if (bound?.org_id !== orgId) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
      const result = action();
      if (utilTypes.isPromise(result)) {
        // 意外返回的 Promise 不能在提交后继续代表受控操作，先消化可能悬挂的拒绝，再回滚。
        void result.catch(() => undefined);
        throw new Error('KNOWLEDGE_LEARNING_SYNC_REQUIRED');
      }
      if (typeof (result as { then?: unknown } | null | undefined)?.then === 'function')
        throw new Error('KNOWLEDGE_LEARNING_SYNC_REQUIRED');
      return result;
    });
  }
  /** 个案清单：按上下文插件与租户过滤；PENDING/NO_REUSABLE 都是有效结局，不隐瞒。
   *  options.caseId 给出时按主键精确取单条（scope 精确匹配、status 叠加），不可见或不存在返回 []。 */
  learningCases(
    context: KnowledgeContext,
    options: { status?: LearningCaseStatus; limit?: number; caseId?: string } = {},
  ): LearningCaseRecord[] {
    return learningCasesModule.learningCases(this.legacyStore, context, options);
  }
  /** 按开案运行读回学习个案（event_id 前缀 learning-fresh:<runId>:），可按状态收窄。 */
  learningCasesByRun(
    context: KnowledgeContext,
    runId: string,
    options?: { status?: LearningCaseStatus },
  ): LearningCaseRecord[] {
    validateContext(context);
    if (typeof runId !== 'string' || !runId.trim()) throw new Error('LEARNING_RUN_ID_INVALID');
    return this.legacyStore.learningCasesByRun(
      { orgId: context.orgId, region: context.region },
      context.pluginId,
      runId,
      {
        ...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
        ...(options?.status !== undefined ? { status: options.status } : {}),
      },
    );
  }
  /** 后端只读归纳。先授权整批项目，再查台账。保留未入选个案的血缘以隔离同族留出集。
   *  只使用当前仍有效、未撤回且与独立复核证据一致的源修订。仅开放可信宿主及独立凭据服务路由，不向模型工具面开放。 */
  clinicalPatterns(
    principal: KnowledgePrincipal,
    input: { pluginId: string; cases: readonly { projectId: string; caseId: string }[] },
    resolveGrant: ResolveClinicalGrant,
  ) {
    if (principal?.kind !== 'operator' || !principal.orgId || !principal.region ||
        !Array.isArray(principal.pluginIds) || !principal.pluginIds.includes(input?.pluginId) ||
        typeof resolveGrant !== 'function') throw new Error('CLINICAL_PATTERN_FORBIDDEN');
    const { orgId, region, actorId } = principal;
    const { pluginId, cases } = input;
    const context = { orgId, region, pluginId };
    identifier(actorId);
    validateContext(context);
    if (!Array.isArray(cases) || !cases.length || cases.length > 200 ||
        Object.keys(input).some(key => key !== 'pluginId' && key !== 'cases'))
      throw new Error('CLINICAL_PATTERN_INPUT_INVALID');
    const grants = Array.from(cases, (ref) => {
      if (!ref || typeof ref !== 'object' || Object.keys(ref).some(k => k !== 'projectId' && k !== 'caseId'))
        throw new Error('CLINICAL_PATTERN_INPUT_INVALID');
      const { projectId, caseId } = ref;
      identifier(projectId);
      identifier(caseId);
      const grant = resolveGrant(Object.freeze({ ...context, actorId, projectId, caseId }));
      if (grant?.authorized !== true) throw new Error('CLINICAL_PATTERN_FORBIDDEN');
      return { projectId, caseId, grant };
    });
    return this.store.transaction(() => {
      this.ensureLearningEnabled(context);
      this.assertRegionWatermarkOpen(context);
      const proofs = new Map<LearningCaseRecord, ClinicalPatternEvidence>();
      const records = grants.map(({ projectId, caseId, grant }) => {
        // 缓存可能对重复引用返回同一对象。每个授权快照必须独占一个键，不能覆盖留出标志。
        const record = { ...this.learningCaseVisible({ ...context, projectId }, caseId) };
        if (record.caseId !== caseId) throw new Error('LEARNING_CASE_NOT_FOUND');
        const { use, familyId, original, review } = grant;
        const base = { authorized: true as const, familyId, caseId, use, original };
        proofs.set(record, { ...base, independent: false, state: 'INACTIVE' });
        const { proposal, sourceEvent } = record;
        if (use !== 'LEARNING' || original !== true || review?.independent !== true ||
            record.status !== 'PROPOSED' || !sourceEvent.semantics?.clinical || !proposal) return record;
        const { knowledgeId, revision, proposedBy } = proposal;
        identifier(review.reviewerId);
        identifier(knowledgeId);
        if (review.reviewerId === proposedBy || review.caseId !== caseId || proposal.sourceCaseId !== caseId ||
            review.knowledgeId !== knowledgeId || !Number.isSafeInteger(revision) || revision < 1 ||
            review.revision !== revision || review.sourceDigest !== digest(sourceEvent))
          throw new Error('CLINICAL_PATTERN_EVIDENCE_MISMATCH');
        // 禁止 get 的历史无租户回退。读取已批准修订，并对照当前库头和发布撤回账。
        const item = this.store.get(knowledgeId, revision, context);
        if (!item || item.state !== 'ACTIVE' || item.derivedFrom !== undefined) return record;
        if (item.knowledgeId !== knowledgeId || item.revision !== revision || item.scope !== 'plugin' ||
            item.pluginId !== pluginId || item.orgId !== orgId || item.region !== region || item.projectId !== undefined ||
            item.contentDigest !== review.contentDigest || !/^[a-f0-9]{64}$/.test(item.contentDigest) ||
            (item.eventRef && (item.eventRef.runId !== sourceEvent.runId || item.eventRef.kind !== sourceEvent.kind ||
              item.eventRef.inputDigest !== sourceEvent.inputDigest)))
          throw new Error('CLINICAL_PATTERN_EVIDENCE_MISMATCH');
        const latest = this.store.get(knowledgeId, undefined, context);
        if (latest?.state === 'ACTIVE' && latest.revision === revision && latest.contentDigest === item.contentDigest &&
            !this.store.releaseWithdrawal(knowledgeId, revision, { orgId: context.orgId, region: context.region })) {
          if (!hasClinicalReview(this.legacyStore, item, record, review.reviewerId))
            throw new Error('CLINICAL_PATTERN_EVIDENCE_MISMATCH');
          proofs.set(record, {
            ...base, knowledgeId, revision, independent: true, state: 'ACTIVE',
            reviewerId: review.reviewerId, contentDigest: item.contentDigest, mapping: review.mapping,
          });
        }
        return record;
      });
      return summarizeClinicalPatterns(records, record => proofs.get(record));
    });
  }
  /** 个案处置：无需复用（NO_REUSABLE）与暂挂（PENDING）都是有效结局；已提案个案不可改判。 */
  learningCaseDispose(
    context: KnowledgeContext,
    caseId: string,
    disposition: 'NO_REUSABLE' | 'PENDING' | 'CONFLICT',
    reason?: string,
    principal?: KnowledgePrincipal,
    expectedUpdatedAt?: string,
  ): LearningCaseRecord {
    return learningCasesModule.learningCaseDispose(this.legacyStore, context, caseId, disposition, reason, principal, expectedUpdatedAt);
  }
  private learningCaseVisible(context: KnowledgeContext, caseId: string): LearningCaseRecord {
    return learningCasesModule.learningCaseVisible(this.legacyStore, context, caseId);
  }
  /** 从个案提出公共候选：去项目化**新建**记录，不原地改可见性；拒绝直接 ACTIVE、拒绝携带项目身份。
   *  幂等：同幂等键同内容返回原 candidateRef；同键不同内容返回冲突（不用最后写入覆盖）。
   *  eventRef 用个案来源事件的真实 runId 与摘要（KA12），候选仍是 CANDIDATE，激活仍走 claims/coverage。 */
  proposeFromCase(
    context: KnowledgeContext,
    principal: KnowledgePrincipal,
    input: {
      caseId: string;
      /** 私人贡献必须显式选择（§2 界面例子：先看到将提议的去项目化文本、范围和用途）。 */
      contributionConfirmed: boolean;
      idempotencyKey: string;
      draft: Omit<KnowledgeDraft, 'eventRef' | 'scope' | 'pluginId' | 'projectId'> & { scope?: string; projectId?: string };
    },
  ): { knowledgeId: string; revision: number; contentDigest: string; duplicate: boolean; caseId: string } {
    return learningCasesModule.proposeFromCase(this.legacyStore, (context, draft) => this.capture(context, draft), context, principal, input);
  }
  /** KNW-16：shared/project 范围受控写入口——只委托 scope-promotion 模块（校验、去项目化、
   *  落候选、事件留据与幂等台账都在模块内；端口式，KnowledgeStore 结构兼容）。 */
  promoteScope(
    principal: KnowledgePrincipal,
    input: scopePromotionModule.ScopePromotionInput,
  ): scopePromotionModule.ScopePromotionResult {
    return scopePromotionModule.promoteScope(this.store, principal, input);
  }
  /** 个案项目枚举（缺陷 b）：capture 报 LEARNING_CASE_NOT_FOUND 时给调用方可用的 projectId 值域。
   *  与个案清单不同——本方法**不做 projectId 掩蔽**（传错 projectId 的调用方恰恰需要看到正确值域）；
   *  只回项目标识与个案计数（标识级披露），不回个案正文/假设键。 */
  learningCaseProjects(
    context: KnowledgeContext,
    options: { status?: LearningCaseStatus } = {},
  ): Array<{ projectId: string; total: number; pending: number }> {
    validateContext(context);
    // H02-04：以原项目遮蔽与授权后聚合——指定项目时只返回该项目，避免跨域枚举泄露
    // 他项目案例；不指定项目则按租户+插件聚合（原项目遮蔽）。
    return this.store.learningCaseProjectStats(
      { orgId: context.orgId, region: context.region },
      context.pluginId,
      options.status,
      context.projectId,
    );
  }
  // ================= v11 DVP 母本模板注册表（缺陷 c：跨轮资产，版本化托管） =================
  /** 部署级模板租户：模板是插件资产（计划 §6），仅在调用方未显式给租户时兜底；
   *  显式租户的隔离语义不变（跨租户读取仍互不可见）。 */
  private templateTenant?: { orgId: string; region: string };
  setTemplateTenant(scope?: { orgId?: string; region?: string }): void {
    this.templateTenant = scope ? { orgId: scope.orgId ?? '', region: scope.region ?? '' } : undefined;
  }
  /** H01-02/REG-03②：租户一致性闸——部署声明模板租户后，注册/固定必须落在同一租户键。
   *  否则控制面按主体租户写（如 acme/eu）、生成端按部署租户读（''/''），注册成功却永远 EMPTY。 */
  private assertTemplateTenant(principal: KnowledgePrincipal): void {
    const configured = this.templateTenant;
    if (!configured) return;
    const orgId = principal.orgId ?? '';
    const region = principal.region ?? '';
    if (orgId !== configured.orgId || region !== configured.region) {
      throw new Error(
        `TEMPLATE_TENANT_MISMATCH: 主体租户 ${orgId}/${region} 与部署模板租户 ${configured.orgId}/${configured.region} 不一致`,
      );
    }
  }
  /** 注册（晋升）新模板版本：同指纹去重返回既有版本；版本按租户+插件单调递增，逐版本不可变。
   *  操作者/控制面动作（生成端模型无注册入口）：principal 记入 registered_by 留账。 */
  templateRegister(
    principal: KnowledgePrincipal,
    input: { pluginId: string; assetBase64: string; sha256?: string; sourceProject?: string; note?: string },
  ): { version: number; sha256: string; duplicate: boolean; pinnedVersion: number | null } {
    // H01-02：模板注册=操作者/控制面动作，员工/agent/validator 一律拒绝（403）。
    if (principal.kind !== 'operator') throw new Error('TEMPLATE_FORBIDDEN: 模板注册仅限操作者主体');
    identifier(principal.actorId);
    this.assertTemplateTenant(principal);
    if (!input || typeof input.pluginId !== 'string' || !input.pluginId.trim()) throw new Error('TEMPLATE_PLUGIN_ID_REQUIRED');
    if (typeof input.assetBase64 !== 'string' || !input.assetBase64) throw new Error('TEMPLATE_ASSET_REQUIRED');
    // H01-02：统一解码 payload 上限 32MB；base64 字符串上限按 42MB（decoded≈32MB），超过即拒绝，零写。
    if (input.assetBase64.length > TEMPLATE_MAX_BASE64_CHARS) throw new Error('TEMPLATE_ASSET_TOO_LARGE');
    // base64 字符集先行校验（Node 解码对非法字符静默忽略，会掩盖坏输入）。
    if (!/^[A-Za-z0-9+/=\r\n]+$/.test(input.assetBase64)) throw new Error('TEMPLATE_ASSET_INVALID_BASE64');
    let asset: Buffer;
    try {
      asset = Buffer.from(input.assetBase64, 'base64');
    } catch {
      throw new Error('TEMPLATE_ASSET_INVALID_BASE64');
    }
    if (!asset.length) throw new Error('TEMPLATE_ASSET_REQUIRED');
    if (asset.length > TEMPLATE_MAX_ASSET_BYTES) throw new Error('TEMPLATE_ASSET_TOO_LARGE');
    const sha256 = createHash('sha256').update(asset).digest('hex');
    if (input.sha256 !== undefined && input.sha256 !== sha256) throw new Error('TEMPLATE_DIGEST_MISMATCH');
    for (const field of ['sourceProject', 'note'] as const) {
      const value = input[field];
      if (value !== undefined && (typeof value !== 'string' || value.length > 200)) throw new Error('TEMPLATE_META_INVALID');
    }
    const tenant = { orgId: principal.orgId, region: principal.region };
    const result = this.store.templateInsert({
      pluginId: input.pluginId,
      orgId: tenant.orgId ?? '',
      region: tenant.region ?? '',
      sha256,
      asset,
      ...(input.sourceProject !== undefined ? { sourceProject: input.sourceProject } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      registeredBy: principal.actorId,
      registeredAt: new Date().toISOString(),
    });
    const resolved = this.store.templateResolveLatest(tenant, input.pluginId);
    return {
      version: result.version,
      sha256,
      duplicate: result.duplicate,
      pinnedVersion: resolved?.pinnedVersion ?? null,
    };
  }
  /** 解析生效模板：pin 优先，否则最新版；空注册表返回 undefined（插件端显式报错，不静默降级）。 */
  templateLatest(
    context: Pick<KnowledgeContext, 'pluginId' | 'orgId' | 'region'>,
  ): { version: number; sha256: string; assetBase64: string; sourceProject?: string; registeredAt: string; pinnedVersion: number | null } | undefined {
    const resolved = this.store.templateResolveLatest(
      { orgId: context.orgId ?? this.templateTenant?.orgId ?? '', region: context.region ?? this.templateTenant?.region ?? '' },
      context.pluginId,
    );
    if (!resolved) return undefined;
    const { record, pinnedVersion } = resolved;
    return {
      version: record.version,
      sha256: record.sha256,
      assetBase64: record.asset.toString('base64'),
      ...(record.sourceProject !== undefined ? { sourceProject: record.sourceProject } : {}),
      registeredAt: record.registeredAt,
      pinnedVersion,
    };
  }
  templateList(
    context: Pick<KnowledgeContext, 'pluginId' | 'orgId' | 'region'>,
  ): TemplateRegistrySummary[] {
    return this.store.templateList(
      { orgId: context.orgId ?? this.templateTenant?.orgId ?? '', region: context.region ?? this.templateTenant?.region ?? '' },
      context.pluginId,
    );
  }
  /** 按已注册内容摘要查单版本（只读）：操作者/服务主体；未命中返回 null。 */
  templateBySha(
    principal: KnowledgePrincipal,
    input: { pluginId: string; sha256: string; includeAsset?: boolean },
  ): {
    pluginId: string;
    version: number;
    sha256: string;
    sourceProject?: string;
    pinnedVersion: number | null;
    registeredAt: string;
    assetBase64?: string;
  } | null {
    if (!['operator', 'service'].includes(principal.kind ?? '')) {
      throw new Error('TEMPLATE_FORBIDDEN: 模板按摘要读取仅限操作者或服务主体');
    }
    identifier(principal.actorId);
    if (!input || typeof input.pluginId !== 'string' || !input.pluginId.trim()) throw new Error('TEMPLATE_PLUGIN_ID_REQUIRED');
    if (typeof input.sha256 !== 'string' || !input.sha256.trim()) throw new Error('KNOWLEDGE_ID_INVALID');
    const tenant = {
      orgId: principal.orgId ?? this.templateTenant?.orgId ?? '',
      region: principal.region ?? this.templateTenant?.region ?? '',
    };
    const record = this.store.templateByDigest(tenant, input.pluginId, input.sha256);
    if (!record) return null;
    const pinnedVersion = this.store.templateList(tenant, input.pluginId).find((entry) => entry.pinned)?.version ?? null;
    return {
      pluginId: record.pluginId,
      version: record.version,
      sha256: record.sha256,
      ...(record.sourceProject !== undefined ? { sourceProject: record.sourceProject } : {}),
      pinnedVersion,
      registeredAt: record.registeredAt,
      ...(input.includeAsset === true ? { assetBase64: record.asset.toString('base64') } : {}),
    };
  }
  /** pin/unpin：把生效版本固定到指定版本（回退/防坏晋升），null 解除固定恢复跟随最新。操作者动作。 */
  templatePin(principal: KnowledgePrincipal, input: { pluginId: string; version: number | null }): { pinnedVersion: number | null } {
    // H01-02：模板固定=操作者/控制面动作，员工/agent/validator 一律拒绝（403）。
    if (principal.kind !== 'operator') throw new Error('TEMPLATE_FORBIDDEN: 模板固定仅限操作者主体');
    identifier(principal.actorId);
    this.assertTemplateTenant(principal);
    if (!input || typeof input.pluginId !== 'string' || !input.pluginId.trim()) throw new Error('TEMPLATE_PLUGIN_ID_REQUIRED');
    if (input.version !== null && (!Number.isInteger(input.version) || input.version < 1)) throw new Error('TEMPLATE_VERSION_INVALID');
    this.store.templateSetPin({ orgId: principal.orgId, region: principal.region }, input.pluginId, input.version);
    return { pinnedVersion: input.version };
  }
  // ================= L3 发布清单（§4 KnowledgeRelease / §5 release.* 行为合同） =================
  /** 发布：entries 必须是本插件、本租户、当前 ACTIVE 的修订；清单不可变（内容寻址），
   *  当前指针按 expectedVersion 原子切换。发布角色（授权在控制面）决定目标受众，不凭模型评分放行。
   *  H04-01：组织发布策略；缺省时未签署 → 自动晋级与缩减一律失败关闭。 */
  publishRelease(
    principal: KnowledgePrincipal,
    input: {
      pluginId: string;
      audience: string;
      entries: Array<{ knowledgeId: string; revision: number; form?: KnowledgeForm }>;
      evalReportRef?: string;
      /** KNW-18：形态升级对应的软件变更引用（升级必填）。 */
      changeRef?: string;
      expectedVersion: number;
    },
    policy?: releaseModule.ReleasePolicy,
  ): { release: KnowledgeReleaseRecord; pointer: KnowledgeReleasePointer } {
    // REG-02：部署已声明策略时，调用方不得自带策略——否则进程内任何调用方都能用自拟策略顶替
    // 「已签组织策略」。逐调用策略只在未声明策略的开发态可用（单测借此覆盖策略分支）。
    if (policy !== undefined && this.releasePolicy !== undefined) {
      throw new Error('RELEASE_POLICY_OVERRIDE_NOT_ALLOWED');
    }
    const effective = policy ?? this.releasePolicy;
    // H04-01：强制模式下无策略直接拒绝；未强制时保持既有调用兼容（策略缺省 = 不做自动门）。
    if (this.enforceReleasePolicy && !effective) throw new Error('RELEASE_POLICY_MISSING');
    return releaseModule.publishRelease(this.legacyStore, principal, input, effective, this.enforceReleasePolicy);
  }
  /** H04-01：发布阶段推进（STAGED→SHADOW→CANARY→ACTIVE）；未签策略/指标退化/样本不足一律失败关闭。
   *  REG-02：阶段推进是治理动作——必须带 operator 主体（此前无主体参数，任何进程内调用方都可推进）；
   *  策略缺省取部署声明的组织策略，强制模式下无策略拒绝，逐调用策略的口子同 publishRelease 封死。 */
  advanceReleaseStage(
    principal: KnowledgePrincipal,
    releaseId: string,
    from: releaseModule.ReleaseStage,
    input: releaseModule.ReleaseStageInput,
    policy?: releaseModule.ReleasePolicy,
  ): { stage: releaseModule.ReleaseStage } {
    releaseModule.assertReleaseAuthority(principal, 'advance');
    // 与 publishRelease 同一口径：只有「已声明组织策略」时禁止逐调用自带策略。
    if (policy !== undefined && this.releasePolicy !== undefined) {
      throw new Error('RELEASE_POLICY_OVERRIDE_NOT_ALLOWED');
    }
    const effective = policy ?? this.releasePolicy;
    if (this.enforceReleasePolicy && !effective) throw new Error('RELEASE_POLICY_MISSING');
    const release = this.store.releaseGet(releaseId);
    if (!release) throw new Error('RELEASE_NOT_FOUND');
    const result = releaseModule.advanceReleaseStage(release, from, input, effective);
    // QA P0-4：CAS 落库（stage 必须真的前进，且以库内当前值为前置条件）。
    const advanced = this.store.releaseSetStage(releaseId, from, result.stage);
    if (!advanced) throw new Error('RELEASE_STAGE_STALE');
    return result;
  }
  /** 撤回：先阻止新取用（台账逐条失效），返回影响范围供控制面列出待复核 Run；不改写历史事实。 */
  withdrawRelease(principal: KnowledgePrincipal, releaseId: string, reason: string, code: RevocationCode = 'OTHER'): {
    releaseId: string;
    entries: KnowledgeReleaseEntry[];
    affectedReleases: string[];
    code: RevocationCode;
  } {
    return releaseModule.withdrawRelease(this.legacyStore, principal, releaseId, reason, code);
  }
  /** 回滚：只切换到仍获准（CURRENT）的清单；撤回条目不因回滚复活（台账继续生效）。 */
  rollbackRelease(
    principal: KnowledgePrincipal,
    input: { pluginId: string; expectedVersion: number; toReleaseId?: string; reason: string },
  ): { pointer: KnowledgeReleasePointer; release: KnowledgeReleaseRecord } {
    return releaseModule.rollbackRelease(this.legacyStore, principal, input);
  }
  releasesList(
    principal: KnowledgePrincipal,
    input: { pluginId: string; state?: KnowledgeReleaseRecord['state']; limit?: number },
  ): KnowledgeReleaseRecord[] {
    return releaseModule.releasesList(this.legacyStore, principal, input);
  }
  releasePointerInfo(principal: KnowledgePrincipal, pluginId: string): KnowledgeReleasePointer | undefined {
    return releaseModule.releasePointerInfo(this.legacyStore, principal, pluginId);
  }
  /** 读取单个发布（租户掩蔽：跨租户与不存在对无权限方不可区分）。 */
  getRelease(principal: KnowledgePrincipal, releaseId: string): KnowledgeReleaseRecord | undefined {
    return releaseModule.getRelease(this.legacyStore, principal, releaseId);
  }
  private clinicalReviewAuthority?: ClinicalReviewAuthority;
  /** 仅由受信宿主装配，绝不由模型、请求体或客户端传入。 */
  setClinicalReviewAuthority(authority?: ClinicalReviewAuthority): void {
    this.clinicalReviewAuthority = authority;
  }
  /** H03-04 审核面：候选只读清单（CANDIDATE/ACTIVE，租户可见范围内）。 */
  reviewCandidates(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    options: reviewModule.ReviewCandidateOptions = {},
    scope?: ClinicalReviewScope,
  ): reviewModule.ReviewCandidateView[] {
    if (principal.kind !== 'operator' || principal.orgId !== context.orgId || principal.region !== context.region)
      throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
    return reviewModule.reviewCandidates(this.legacyStore, context, principal, options, this.clinicalReviewAuthority, scope);
  }
  /** H03-04 审核面：操作者验收命令（证据闸 + 单事务激活；模型无 Principal 可传，不能自批）。 */
  acceptReviewCandidate(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    candidateId: string,
    expectedRevision: number,
    scope?: ClinicalReviewScope,
  ): reviewModule.ReviewCandidateView {
    if (principal.kind !== 'operator' || principal.orgId !== context.orgId || principal.region !== context.region)
      throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
    const accepted = reviewModule.acceptReviewCandidate(this.legacyStore, context, principal, candidateId, expectedRevision, this.clinicalReviewAuthority, scope);
    // Phase 1b 增量双写钩子：操作者验收激活 ACTIVE 后调度 record 级 embedding 写入（不阻断、失败落事件账）。
    if (accepted && typeof accepted.candidateId === 'string' && typeof accepted.revision === 'number')
      this.scheduleRecordEmbedding(
        { knowledgeId: accepted.candidateId, revision: accepted.revision },
        { orgId: context.orgId, region: context.region },
      );
    return accepted;
  }
  /** H03-04 审核面：操作者候选状态处置（CANDIDATE→CONFLICT/REVOKED/SUPERSEDED；Phase 0 补口：
   *  误激活 ACTIVE→同组终态，单事务 CAS + 审计事件带 previousState）。 */
  setReviewCandidateState(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    candidateId: string,
    expectedRevision: number,
    state: string,
    reason: string,
    code?: string,
    scope?: ClinicalReviewScope,
  ): reviewModule.ReviewCandidateStateView {
    if (principal.kind !== 'operator' || principal.orgId !== context.orgId || principal.region !== context.region)
      throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
    return reviewModule.setCandidateState(
      this.legacyStore, context, principal, candidateId, expectedRevision, state, reason, code,
      this.clinicalReviewAuthority, scope,
    );
  }
  /** KG5 AC1：权威服务端清点——仅脱敏计数只读。租户严格取已认证主体（控制面可信租户），不接受调用方
   *  自报主体（body 主体由路由闸拒绝）；已认证主体缺租户授权时拒绝（KNOWLEDGE_INVENTORY_TENANT_REQUIRED），
   *  不得返回全库或 0 充数。 */
  inventoryFacts(principal: KnowledgePrincipal): InventoryFacts {
    if (principal.kind !== 'operator' && principal.kind !== 'service') throw new Error('KNOWLEDGE_VALIDATION_FORBIDDEN');
    const orgId = principal.orgId;
    const region = principal.region;
    if (typeof orgId !== 'string' || orgId.trim() === '' || typeof region !== 'string' || region.trim() === '')
      throw new Error('KNOWLEDGE_INVENTORY_TENANT_REQUIRED');
    return this.store.inventoryFacts({ orgId, region });
  }
  /** KG5 AC2：候选持有标记——与候选终态同强度的 operator 治理动作（REVIEW_PURPOSES 委托服务凭据通道）。
   *  写入/CAS/审计委托 revision-hold.setRevisionHold；身份（actorId）取已验证主体，不从输入携带；
   *  reasonCode 按封闭词表、evidenceRef 按封闭格式先行失败关闭（判定复用 revision-hold.ts 导出共用符号），
   *  返回 {held, version, changed}。 */
  setReviewCandidateHold(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    input: { knowledgeId: string; revision: number; expectedVersion: number; held: boolean; reasonCode: string; evidenceRef?: string },
  ): RevisionHoldResult {
    if (principal.kind !== 'operator' || principal.orgId !== context.orgId || principal.region !== context.region)
      throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
    identifier(principal.actorId);
    identifier(input.knowledgeId);
    if (!Number.isSafeInteger(input.revision) || input.revision < 1) throw new Error('KNOWLEDGE_REVIEW_REVISION_INVALID');
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) throw new Error('KNOWLEDGE_HOLD_INPUT_INVALID');
    if (typeof input.held !== 'boolean') throw new Error('KNOWLEDGE_HOLD_INPUT_INVALID');
    const reasonCode = input.reasonCode;
    if (!isRevisionHoldReasonCode(reasonCode)) throw new Error('KNOWLEDGE_HOLD_INPUT_INVALID');
    const evidenceRef = input.evidenceRef;
    if (!isRevisionHoldEvidenceRef(evidenceRef)) throw new Error('KNOWLEDGE_HOLD_EVIDENCE_INVALID');
    return setRevisionHold(this.legacyStore, { ...context, actorId: principal.actorId }, { ...input, reasonCode, evidenceRef });
  }
  /** Runs installed actual tests, binds their results to the exact candidate, and activates only when
   *  every claim the knowledge declares is covered by the installed suite. A suite without coverage is a
   *  tool-regression check: its receipt is recorded, but the knowledge stays CANDIDATE.
   *
   *  D29 legacy 收口：这是 D23 回执链路之外的进程内激活入口。调用方带 Principal 时按 kind 收口
   *  （只有独立验证执行域 kind='validator' 可以激活；operator/agent/service 一律
   *  KNOWLEDGE_ACTIVATION_NOT_ALLOWED，不写任何激活状态）。不带 Principal 的四参调用只保留给
   *  部署装配的可信进程内代码（唯一写者进程/验收入口脚本）；模型与员工面没有 Principal 可传，
   *  工具面 platform_knowledge_validate 固定以 agent 主体调用（见 cordis.ts），因此不可能自激活。 */
  private validationDeps(): validationModule.ValidationDeps {
    return {
      get: (context, id, revision) => this.get(context, id, revision),
      suites: this.suites,
      resolveSuite: (pluginId, validatorId, record) => this.resolveSuite(pluginId, validatorId, record),
    };
  }
  /** 有界执行待验证候选：V-01 → 已安装套件 → V-02 → V-03。激活由 V-02 事务完成，不触发发布。 */
  async drainValidationTasks(
    options: validationTaskModule.DrainValidationTasksOptions = {},
  ): Promise<validationTaskModule.DrainValidationTasksResult> {
    return validationTaskModule.drainValidationTasks(this.legacyStore, this.validationDeps(), options);
  }
  /** 验证任务台账（operator/service 可见；按租户过滤，不返回候选正文）。 */
  validationTasks(
    principal: KnowledgePrincipal,
    options: { limit?: number } = {},
  ) {
    const kind = principal.kind ?? 'agent';
    if (kind !== 'operator' && kind !== 'service') throw new Error('KNOWLEDGE_VALIDATION_FORBIDDEN');
    const limit = Number.isSafeInteger(options.limit) && options.limit! > 0 ? Math.min(options.limit!, 500) : 50;
    return this.store.validationTasks(limit).filter((task) =>
      (principal.orgId === undefined || principal.orgId === task.orgId) &&
      (principal.region === undefined || principal.region === task.region));
  }
  /** KNW-11：项目业务负责人映射端口（部署装配方注入；置 undefined = 未配置，一律待裁定）。 */
  private businessOwnerResolver?: (projectId: string) => readonly string[] | undefined;
  setBusinessOwnerResolver(resolver: ((projectId: string) => readonly string[] | undefined) | undefined): void {
    this.businessOwnerResolver = resolver;
  }
  /** KNW-10：验证镜头查看者名册端口（部署装配方注入；置 undefined = 未配置，一律拒绝）。 */
  private lensViewerResolver?: lensReadServiceModule.LensViewerResolver;
  setLensViewerResolver(resolver: lensReadServiceModule.LensViewerResolver | undefined): void {
    this.lensViewerResolver = resolver;
  }
  /** 只供已核准项目及修订的审核口使用。普通验证镜头没有正文读取能力。 */
  readReviewCandidate(
    principal: KnowledgePrincipal, input: lensReadServiceModule.LensReadInput & { projectId: string },
    scope?: ReviewProjectScope,
  ): ReviewLensResult {
    return readReviewDetail(this.legacyStore, principal, input, this.lensViewerResolver, this.clinicalReviewAuthority, scope);
  }
  /** KNW-10：验证镜头读取——获本案授权的验证角色经专门镜头读取候选修订并留据；生产检索不受影响。 */
  readCandidate(
    principal: KnowledgePrincipal,
    input: lensReadServiceModule.LensReadInput,
  ): lensReadServiceModule.LensReadResult {
    const store = this.store;
    const tenant = process.env.NODE_ENV === 'production'
      ? { orgId: principal.orgId, region: principal.region } : undefined;
    return lensReadServiceModule.readCandidate(
      {
        get: (id, revision) => store.get(id, revision, tenant),
        event: (id, revision, operation, details) => store.event(id, revision, operation, details, tenant),
        viewerResolver: this.lensViewerResolver,
        now: () => new Date().toISOString(),
      },
      principal,
      input,
    );
  }
  /** KNW-11：登记具名业务负责人绑定（项目 × 用途）；只有 operator 可写，boundBy 取发起主体。 */
  bindBusinessOwner(
    principal: KnowledgePrincipal,
    input: Omit<businessOwnerModule.BusinessOwnerBindingInput, 'boundBy'>,
  ): businessOwnerModule.BusinessOwnerBinding {
    if ((principal.kind ?? 'agent') !== 'operator') throw new Error('KNOWLEDGE_BUSINESS_OWNER_FORBIDDEN');
    return this.store.businessOwners.bind({ ...input, boundBy: principal.actorId }, new Date().toISOString());
  }
  /** KNW-11：按项目/用途查询负责人绑定；operator/service 可读，agent 一律拒绝。 */
  businessOwnerBindings(
    principal: KnowledgePrincipal,
    filter: { projectId?: string; purpose?: string } = {},
  ): businessOwnerModule.BusinessOwnerBinding[] {
    const kind = principal.kind ?? 'agent';
    if (kind !== 'operator' && kind !== 'service') throw new Error('KNOWLEDGE_BUSINESS_OWNER_FORBIDDEN');
    return this.store.businessOwners.list(filter);
  }
  /** KNW-11：业务裁定通道——具名业务负责人以 A1 决定包把 project_decision 修订裁为 ACTIVE 并登记消费许可。 */
  decideBusinessActivation(
    principal: KnowledgePrincipal,
    input: businessDecisionModule.BusinessDecisionInput,
  ): businessDecisionModule.BusinessDecisionResult {
    const store = this.store;
    return businessDecisionModule.applyBusinessDecision(
      {
        recordOf: (knowledgeId, revision) => store.get(knowledgeId, revision),
        // 部署装配的 resolver 优先；未装配时读具名负责人绑定表（按裁定用途匹配）。
        projectOwnersOf: (projectId, purpose) =>
          this.businessOwnerResolver?.(projectId) ?? store.businessOwners.ownersFor(projectId, purpose),
        lifecycleOf: (knowledgeId, revision) => store.consumption.lifecycleGet(knowledgeId, revision),
        lifecyclePut: (record) => store.consumption.lifecyclePut(record),
        licenseInsert: (knowledgeId, license, createdAt) => {
          // 续裁幂等：同主体同用途已登记的许可沿用原 notBefore（同文档 → 同 licenseId → 不重复登记）；
          // 新受众/新用途仍以本次裁定时刻为起点。
          const existing = store.consumption
            .licenseList(knowledgeId, license.revision)
            .find((row) => row.license.subject === license.subject && row.license.purpose === license.purpose);
          return store.consumption.licenseInsert(knowledgeId, existing ? { ...license, notBefore: existing.license.notBefore } : license, createdAt);
        },
        activate: (id, revision, details) => store.setState(id, revision, 'ACTIVE', details),
        notePending: (id, revision, details) => store.event(id, revision, 'BUSINESS_DECISION_PENDING', details),
        now: () => new Date().toISOString(),
      },
      principal,
      input,
    );
  }
  async validate(
    context: KnowledgeContext,
    id: string,
    revision: number,
    validatorId: string,
    principal?: KnowledgePrincipal,
  ) {
    return validationModule.validate(this.legacyStore, this.validationDeps(), context, id, revision, validatorId, principal);
  }
  /** KA13：为已安装套件签发跨进程验证请求；候选与套件摘要都从 store 读取，不接受模型自报。 */
  createValidationRequestFor(
    context: KnowledgeContext,
    id: string,
    revision: number,
    validatorId: string,
    actor: string,
    executionEpoch = 1,
  ): ValidationRequest {
    return validationModule.createValidationRequestFor(this.legacyStore, this.validationDeps(), context, id, revision, validatorId, actor, executionEpoch);
  }
  validateWithReceipt(
    context: KnowledgeContext,
    id: string,
    revision: number,
    request: ValidationRequest,
    receipt: ValidationReceipt,
    allowedExecutors: readonly string[],
  ): { receiptDigest: string; state: State; reason?: string; validationScope: 'CONTENT_CLAIMS' | 'TOOL_REGRESSION_ONLY'; duplicate: boolean } {
    return validationModule.validateWithReceipt(this.legacyStore, this.validationDeps(), context, id, revision, request, receipt, allowedExecutors);
  }
  /** V-01 issueValidationRequest：中心签发请求并附一次性回执权限。 */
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
  ): ValidationRequestV2 & { duplicate: boolean } {
    return validationModule.issueValidationRequest(this.legacyStore, this.validationDeps(), principal, input);
  }
  /** V-02 applyValidationReceipt：一次性回执核验 + 事务内 CAS 激活。 */
  applyValidationReceipt(
    principal: KnowledgePrincipal,
    input: { requestId: string; executionEpoch: number; permissionId: string; receipt: ValidationReceiptV2 },
  ): {
    receiptDigest: string;
    state: State;
    reason?: string;
    validationScope: 'CONTENT_CLAIMS' | 'TOOL_REGRESSION_ONLY';
    duplicate: boolean;
    supersededReceipts: string[];
  } {
    return validationModule.applyValidationReceipt(this.legacyStore, this.validationDeps(), principal, input);
  }
  /** V-03 queryValidationOutcome：只增不改的结局投影（ANALYSED/NO_OUTPUT/CANDIDATE/RETRY）。 */
  queryValidationOutcome(
    principal: KnowledgePrincipal,
    input: { pluginId: string; knowledgeId: string; revision?: number },
  ): {
    knowledgeId: string;
    revision: number;
    candidateDigest: string;
    outcomes: Array<{ kind: 'ANALYSED' | 'NO_OUTPUT' | 'CANDIDATE' | 'RETRY'; revision: number; at: string; reason?: string; receiptDigest?: string }>;
    lastActivation?: { receiptDigest: string; at: string; executionEpoch?: number };
  } {
    return validationModule.queryValidationOutcome(this.legacyStore, this.validationDeps(), principal, input);
  }


  /** Learning/validation event feed for one knowledge id; visibility is enforced before any row loads. */
  events(
    context: KnowledgeContext,
    knowledgeId: string,
    offset = 0,
    limit = 50,
  ): { items: ReturnType<KnowledgeStore['recentEvents']>; total: number; offset: number } {
    validateContext(context);
    identifier(knowledgeId);
    const record = this.get(context, knowledgeId); // throws KNOWLEDGE_NOT_FOUND when invisible
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('KNOWLEDGE_PAGE_INVALID');
    // K-13：事件读取键取记录自身租户命名空间，与 audit-chain 写入侧（修订行键归一 'default'）同键空间；
    // 可见性已由上一行 get 判定。上下文键（context.orgId ?? ''）会把无租户记录的事件读空。
    const items = this.store.recentEvents(knowledgeId, offset, limit, { orgId: record.orgId ?? 'default', region: record.region ?? 'default' });
    // SQL COUNT keeps total exact past any page size; a fetched-length total would cap paging silently.
    return { items, total: this.store.countEvents(knowledgeId), offset };
  }
  /** KA14：检查运行快照所绑定的知识引用是否已被撤回/冲突/替代，便于工作台如实提示重新评估。
   *  不修改快照、不改写历史；运行事实仍由控制面拥有。 */
  checkSnapshotImpact(
    context: KnowledgeContext,
    snapshot: { records: Array<{ knowledgeId: string; revision: number }> },
  ): { affected: Array<{ knowledgeId: string; boundRevision: number; currentState: string; currentRevision: number }>; unchanged: number } {
    validateContext(context);
    const affected: Array<{ knowledgeId: string; boundRevision: number; currentState: string; currentRevision: number }> = [];
    let unchanged = 0;
    for (const ref of snapshot.records ?? []) {
      if (typeof ref?.knowledgeId !== 'string' || !Number.isSafeInteger(ref.revision)) continue;
      let current: KnowledgeRecord | undefined;
      try {
        current = this.get(context, ref.knowledgeId);
      } catch {
        // 跨租户/项目或已删除的引用不得泄露存在性；不计入受影响（工作台仍可使用原快照）。
        unchanged++;
        continue;
      }
      if (current.state === 'REVOKED' || current.state === 'CONFLICT' || current.revision > ref.revision)
        affected.push({
          knowledgeId: ref.knowledgeId,
          boundRevision: ref.revision,
          currentState: current.state,
          currentRevision: current.revision,
        });
      else unchanged++;
    }
    return { affected, unchanged };
  }
  // ================= L01-B/C 经验反馈 / 评估 / 学习运行时开关 =================
  /** 学习闭环状态：无标志行 = ENABLED（既有部署行为不变）。 */
  learningState(): {
    enabled: boolean;
    code?: LearningFlagCode;
    updatedBy?: string;
    updatedAt?: string;
    events: Array<{ value: string; code?: string; actor: string; createdAt: string }>;
  } {
    const flag = this.store.flags('learning');
    return {
      enabled: flag?.value !== 'DISABLED',
      ...(flag?.code !== undefined ? { code: flag.code as LearningFlagCode } : {}),
      ...(flag ? { updatedBy: flag.updatedBy, updatedAt: flag.updatedAt } : {}),
      events: this.store.flagEvents('learning', 20),
    };
  }
  /** 停用/恢复学习闭环：仅 operator 主体；停用期间 capture/反馈失败关闭（LEARNING_DISABLED），
   *  检索、验证、消费、快照与发布继续工作——停用学习不得阻断普通任务。 */
  setLearningEnabled(principal: KnowledgePrincipal, enabled: boolean, code: LearningFlagCode = 'OPERATOR_REQUEST'): void {
    if (principal.kind !== 'operator') throw new Error('LEARNING_FLAG_PRINCIPAL_INVALID');
    if (typeof enabled !== 'boolean') throw new Error('LEARNING_FLAG_VALUE_INVALID');
    const parsed = validateLearningFlagCode(code);
    this.store.transaction(() =>
      this.store.flagSet('learning', enabled ? 'ENABLED' : 'DISABLED', principal.actorId, new Date().toISOString(), parsed),
    );
  }
  private tenantFlagKey(tenant: { orgId?: string; region?: string }): string {
    if (tenant.orgId !== undefined) identifier(tenant.orgId);
    if (tenant.region !== undefined) identifier(tenant.region);
    if (tenant.orgId === undefined && tenant.region === undefined) throw new Error('LEARNING_FLAG_TENANT_REQUIRED');
    return `learning@${tenant.orgId ?? ''}@${tenant.region ?? ''}`;
  }
  /** 组织级学习开关：租户键优先于全局键；未设置租户键时回落全局。 */
  setTenantLearningEnabled(
    principal: KnowledgePrincipal,
    tenant: { orgId?: string; region?: string },
    enabled: boolean,
    code: LearningFlagCode = 'OPERATOR_REQUEST',
  ): void {
    if (principal.kind !== 'operator') throw new Error('LEARNING_FLAG_PRINCIPAL_INVALID');
    if (typeof enabled !== 'boolean') throw new Error('LEARNING_FLAG_VALUE_INVALID');
    const parsed = validateLearningFlagCode(code);
    const key = this.tenantFlagKey(tenant);
    this.store.transaction(() =>
      this.store.flagSet(key, enabled ? 'ENABLED' : 'DISABLED', principal.actorId, new Date().toISOString(), parsed),
    );
  }
  tenantLearningState(tenant: { orgId?: string; region?: string }): {
    enabled: boolean;
    scope: 'tenant' | 'global';
    code?: string;
    updatedAt?: string;
  } {
    const key = this.tenantFlagKey(tenant);
    const tenantFlag = this.store.flags(key);
    if (tenantFlag) {
      return {
        enabled: tenantFlag.value !== 'DISABLED',
        scope: 'tenant',
        ...(tenantFlag.code !== undefined ? { code: tenantFlag.code } : {}),
        ...(tenantFlag.updatedAt !== undefined ? { updatedAt: tenantFlag.updatedAt } : {}),
      };
    }
    const global = this.store.flags('learning');
    return {
      enabled: global?.value !== 'DISABLED',
      scope: 'global',
      ...(global?.code !== undefined ? { code: global.code } : {}),
      ...(global?.updatedAt !== undefined ? { updatedAt: global.updatedAt } : {}),
    };
  }
  private ensureLearningEnabled(context: KnowledgeContext): void {
    // 租户键优先：该租户被显式停用即拒绝；未设置租户键时回落全局开关。
    if (context.orgId !== undefined || context.region !== undefined) {
      const tenantFlag = this.store.flags(`learning@${context.orgId ?? ''}@${context.region ?? ''}`);
      if (tenantFlag) {
        if (tenantFlag.value === 'DISABLED') throw new Error('LEARNING_DISABLED');
        return;
      }
    }
    if (this.store.flags('learning')?.value === 'DISABLED') throw new Error('LEARNING_DISABLED');
  }
  /** 反馈账本：RETRIEVED/USED 是调用方陈述（必须带 runId 审计引用）；VALIDATED 必须命中该修订
   *  已应用的独立验证回执（ACTIVATED），工具成功或模型自评无法产生；CORRECTED 仅 operator 可记。
   *  账本无自由文本通道，敏感失败样本不能借反馈回灌经验库。 */
  /** KNW-05：成功轮个案预算闸；作用域 = 租户|区域|插件，容量取构造选项。 */
  private learningBudgetGate(context: KnowledgeContext): LearningBudgetGate {
    const scopeId = `${context.orgId ?? ''}|${context.region ?? ''}|${context.pluginId}`;
    return this.store.learningBudgetGate(scopeId, this.learningBudgetTotalCases);
  }
  /** KNW-13：一条知识使用事实入账。给出时间与回执引用才算可观测，否则按未知落库。 */
  private recordUsageFact(input: {
    kind: UsageFactKind;
    runId: string;
    roleId: string;
    knowledge?: { knowledgeId: string; revision: number };
    artifact?: { artifactId: string; revision: number };
    scope?: { scenarioId?: string; edcFamily?: string; purpose?: string };
    observedAt?: string;
    evidenceRef?: string;
  }): boolean {
    const observation =
      input.observedAt !== undefined && input.evidenceRef !== undefined
        ? { observed: true as const, at: input.observedAt, evidenceRef: input.evidenceRef }
        : { observed: false as const };
    const fact = buildUsageFact({
      factId: randomUUID(),
      kind: input.kind,
      runId: input.runId,
      roleId: input.roleId,
      ...(input.knowledge !== undefined ? { knowledge: input.knowledge } : {}),
      ...(input.artifact !== undefined ? { artifact: input.artifact } : {}),
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      observation,
    });
    if (!fact) throw new Error('USAGE_FACT_INVALID');
    return this.store.usageFactRecord(fact);
  }
  /** KNW-23：一次检索调用的账（query/filters、绑定、命中与装入清单）。
   *  只记标识与选项：知识正文不落账；未声明的维度留空，不按默认值补齐。 */
  private recordRetrievalCall(
    runId: string,
    options: SearchOptions,
    result: {
      items: ReadonlyArray<{ knowledgeId: string; revision: number }>;
      resultDigest: string;
      contextAssembly?: { loaded: ReadonlyArray<{ knowledgeId: string; revision: number }> };
    },
    meta: { bindId?: string; snapshotDigest: string },
    tenant: { orgId?: string; region?: string },
  ): void {
    this.store.retrievalCallRecord(
      buildRetrievalCall({
        callId: randomUUID(),
        runId,
        roleId: options.viewerKind ?? 'agent',
        ...(meta.bindId !== undefined ? { bindId: meta.bindId } : {}),
        snapshotDigest: meta.snapshotDigest,
        ...(options.query !== undefined ? { query: options.query } : {}),
        filters: {
          ...(options.topics !== undefined ? { topics: [...options.topics] } : {}),
          ...(options.states !== undefined ? { states: [...options.states] } : {}),
          ...(options.scenarioFamilies !== undefined ? { scenarioFamilies: [...options.scenarioFamilies] } : {}),
          ...(options.viewerKind !== undefined ? { viewerKind: options.viewerKind } : {}),
          ...(options.jurisdiction !== undefined ? { jurisdiction: options.jurisdiction } : {}),
          ...(options.offset !== undefined ? { offset: options.offset } : {}),
          ...(options.limit !== undefined ? { limit: options.limit } : {}),
          ...(options.budget !== undefined ? { budget: options.budget } : {}),
          ...(options.scope !== undefined ? { scope: options.scope } : {}),
        },
        resultDigest: result.resultDigest,
        hits: result.items.map((item) => ({ knowledgeId: item.knowledgeId, revision: item.revision })),
        loaded: (result.contextAssembly?.loaded ?? []).map((item) => ({
          knowledgeId: item.knowledgeId,
          revision: item.revision,
        })),
        at: new Date().toISOString(),
      }),
      tenant,
    );
  }
  /** KNW-23：按 Run 读回检索调用账（只读）。tenant 给出时按租户命名空间精确过滤（K-07）。 */
  retrievalCalls(runId: string, tenant?: { orgId?: string; region?: string }): RetrievalCallRow[] {
    identifier(runId);
    return this.store.retrievalCallsFor(runId, tenant);
  }
  /** KNW-13：固定读命中/装入事实——被检索与装入上下文分开记，命中未使用可从账本拆分。 */
  private recordRetrievalUsageFacts(
    runId: string,
    result: {
      items: ReadonlyArray<{ knowledgeId: string; revision: number }>;
      resultDigest: string;
      contextAssembly?: { loaded: ReadonlyArray<{ knowledgeId: string; revision: number }> };
    },
    options: SearchOptions,
  ): void {
    const roleId = options.viewerKind ?? 'agent';
    const at = new Date().toISOString();
    for (const item of result.items) {
      this.recordUsageFact({
        kind: 'RECALLED',
        runId,
        roleId,
        knowledge: { knowledgeId: item.knowledgeId, revision: item.revision },
        ...(options.scope !== undefined ? { scope: options.scope } : {}),
        observedAt: at,
        evidenceRef: `retrieval:${result.resultDigest}`,
      });
    }
    for (const entry of result.contextAssembly?.loaded ?? []) {
      this.recordUsageFact({
        kind: 'CONTEXT_LOADED',
        runId,
        roleId,
        knowledge: { knowledgeId: entry.knowledgeId, revision: entry.revision },
        ...(options.scope !== undefined ? { scope: options.scope } : {}),
        observedAt: at,
        evidenceRef: `context-assembly:${result.resultDigest}`,
      });
    }
  }
  private feedbackDeps(): feedbackLedgerModule.FeedbackDeps {
    return {
      get: (context, id, revision) => this.get(context, id, revision),
      visible: (context, record) => this.visible(context, record),
      ensureLearningEnabled: (context) => this.ensureLearningEnabled(context),
      autoRecallThreshold: this.autoRecallThreshold,
    };
  }
  recordFeedback(
    context: KnowledgeContext,
    principal: KnowledgePrincipal,
    input: FeedbackInput,
  ): { feedback: FeedbackRecord; duplicate: boolean } {
    const result = feedbackLedgerModule.recordFeedback(this.legacyStore, this.feedbackDeps(), context, principal, input);
    // KNW-13：反馈账按可信事件同步落使用事实账本；事实绑定 Run，无 runId 的反馈不伪造运行归属。
    const usageKind: UsageFactKind | undefined =
      input.kind === 'RETRIEVED' ? 'RECALLED' : input.kind === 'CORRECTED' ? 'HUMAN_CORRECTED' : input.kind === 'VALIDATED' ? 'FINAL_OUTCOME' : undefined;
    if (!result.duplicate && usageKind !== undefined && input.runId !== undefined) {
      this.recordUsageFact({
        kind: usageKind,
        runId: input.runId,
        roleId: principal.kind ?? 'agent',
        knowledge: { knowledgeId: input.knowledgeId, revision: input.revision },
        observedAt: result.feedback.recordedAt,
        evidenceRef: `feedback:${result.feedback.feedbackId}`,
      });
    }
    return result;
  }
  /** 账本分页：先做可见性判定，再加载任何反馈行。 */
  feedback(
    context: KnowledgeContext,
    knowledgeId: string,
    options: { revision?: number; offset?: number; limit?: number } = {},
  ): { items: FeedbackRecord[]; total: number; offset: number } {
    return feedbackLedgerModule.feedback(this.legacyStore, this.feedbackDeps(), context, knowledgeId, options);
  }
  // ── L01-B/C 收口：再验证请求（治理动作） + 运行使用聚合（跨服务读取的显式通道） ─────────
  /** 提出再验证请求：附着到具体修订；同一目标的 OPEN 请求幂等。操作者治理动作，agent 不可发起。 */
  requestRevalidation(
    context: KnowledgeContext,
    principal: KnowledgePrincipal,
    input: { knowledgeId: string; revision?: number; reasonCode: RevalidationRequestRow['reasonCode']; note?: string },
  ): { request: RevalidationRequestRow; duplicate: boolean } {
    return feedbackLedgerModule.requestRevalidation(this.legacyStore, this.feedbackDeps(), context, principal, input);
  }
  /** 再验证请求列表：可见性先于加载；行按租户/插件过滤。 */
  revalidationRequests(
    context: KnowledgeContext,
    options: { knowledgeId?: string; state?: 'OPEN' | 'DONE' } = {},
  ): RevalidationRequestRow[] {
    return feedbackLedgerModule.revalidationRequests(this.legacyStore, this.feedbackDeps(), context, options);
  }
  /** 人工关闭（已人工复核）：仅 operator；目标必须可见。 */
  resolveRevalidation(context: KnowledgeContext, requestId: string, principal: KnowledgePrincipal): void {
    feedbackLedgerModule.resolveRevalidation(this.legacyStore, this.feedbackDeps(), context, requestId, principal);
  }
  /** 控制面在 Run 终态推送的聚合使用账：只有 runId/目标/结局枚举，绝无业务内容或项目标识。
   *  这是评估“失败率/纠后使用”所需的跨服务读取通道（L01-C §7.3），以 L01 允许的审计关系形式存在。 */
  recordRunKnowledgeUsage(
    principal: KnowledgePrincipal,
    input: {
      runId: string;
      usages: Array<{ knowledgeId: string; revision: number; outcome: RunKnowledgeOutcome }>;
      /** KNW-13：运行范围维度（场景/EDC 族/用途）；缺省按 UNKNOWN，不由服务补默认值。 */
      scope?: { scenarioId?: string; edcFamily?: string; purpose?: string };
    },
  ): { recorded: number } {
    identifier(principal.actorId);
    if (principal.kind !== 'service') throw new Error('KNOWLEDGE_RUN_USAGE_NOT_ALLOWED');
    identifier(input.runId);
    if (!Array.isArray(input.usages) || input.usages.length === 0 || input.usages.length > 256)
      throw new Error('KNOWLEDGE_RUN_USAGE_INVALID');
    const rows: RunUsageRow[] = [];
    for (const usage of input.usages) {
      identifier(usage.knowledgeId);
      if (!Number.isSafeInteger(usage.revision) || usage.revision < 1) throw new Error('KNOWLEDGE_RUN_USAGE_INVALID');
      if (!['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(usage.outcome))
        throw new Error('KNOWLEDGE_RUN_USAGE_INVALID');
      const record = this.store.get(usage.knowledgeId, usage.revision);
      if (!record) throw new Error('KNOWLEDGE_NOT_FOUND');
      rows.push({
        runId: input.runId,
        knowledgeId: usage.knowledgeId,
        revision: usage.revision,
        outcome: usage.outcome,
        recordedAt: new Date().toISOString(),
      });
    }
    this.store.runUsageUpsert(rows);
    // KNW-13：运行终态作为 FINAL_OUTCOME 事实入账（只有标识、结局与时刻）。
    for (const row of rows) {
      this.recordUsageFact({
        kind: 'FINAL_OUTCOME',
        runId: row.runId,
        roleId: 'service',
        knowledge: { knowledgeId: row.knowledgeId, revision: row.revision },
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        observedAt: row.recordedAt,
        evidenceRef: `run-usage:${row.runId}:${row.outcome}`,
      });
    }
    return { recorded: rows.length };
  }
  /** KT-3：规则级采用账的受控写入面。只接受服务身份（控制面/评分端），只收标识与摘要：
   *  规则 id、知识目标 + 内容摘要、产物 locator（sha256/page/rowKey）与矩阵摘要；
   *  不接受规则正文、产物内容或模型自报的 used/validated 结论。
   *  引用校验：`knowledgeId@revision` 必须存在且 `contentDigest` 与当前记录一致——越快照/过期修订
   *  一律拒绝（`KNOWLEDGE_REF_NOT_IN_SNAPSHOT` / `KNOWLEDGE_REF_DIGEST_MISMATCH`）。 */
  recordRunRuleUsage(
    principal: KnowledgePrincipal,
    input: {
      runId: string;
      matrixDigest: string;
      rules: Array<{
        ruleId: string;
        artifactRef?: { sha256: string; page: string; rowKey: string } | null;
        knowledgeRefs: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
      }>;
    },
  ): { recorded: number; rules: number } {
    identifier(principal.actorId);
    if (principal.kind !== 'service') throw new Error('KNOWLEDGE_RUN_USAGE_NOT_ALLOWED');
    identifier(input.runId);
    if (typeof input.matrixDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.matrixDigest))
      throw new Error('KNOWLEDGE_RUN_RULE_USAGE_INVALID');
    if (!Array.isArray(input.rules) || input.rules.length === 0 || input.rules.length > 512)
      throw new Error('KNOWLEDGE_RUN_RULE_USAGE_INVALID');
    const at = new Date().toISOString();
    const rows: RunRuleUsageRow[] = [];
    const seenRules = new Set<string>();
    for (const rule of input.rules) {
      identifier(rule.ruleId);
      if (seenRules.has(rule.ruleId)) throw new Error('KNOWLEDGE_RUN_RULE_USAGE_INVALID');
      seenRules.add(rule.ruleId);
      const artifact = rule.artifactRef ?? null;
      if (artifact !== null) {
        if (
          typeof artifact.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(artifact.sha256)
          || typeof artifact.page !== 'string' || !artifact.page
          || typeof artifact.rowKey !== 'string' || !artifact.rowKey
        ) throw new Error('KNOWLEDGE_RUN_RULE_USAGE_INVALID');
      }
      if (!Array.isArray(rule.knowledgeRefs) || rule.knowledgeRefs.length > 64)
        throw new Error('KNOWLEDGE_RUN_RULE_USAGE_INVALID');
      for (const ref of rule.knowledgeRefs) {
        identifier(ref.knowledgeId);
        if (!Number.isSafeInteger(ref.revision) || ref.revision < 1) throw new Error('KNOWLEDGE_RUN_RULE_USAGE_INVALID');
        if (typeof ref.contentDigest !== 'string' || !/^[a-f0-9]{64}$/.test(ref.contentDigest))
          throw new Error('KNOWLEDGE_RUN_RULE_USAGE_INVALID');
        const record = this.store.get(ref.knowledgeId, ref.revision);
        if (!record) throw new Error('KNOWLEDGE_REF_NOT_IN_SNAPSHOT');
        if (record.contentDigest !== ref.contentDigest) throw new Error('KNOWLEDGE_REF_DIGEST_MISMATCH');
        rows.push({
          runId: input.runId,
          ruleId: rule.ruleId,
          matrixDigest: input.matrixDigest,
          artifactSha256: artifact?.sha256 ?? null,
          page: artifact?.page ?? null,
          rowKey: artifact?.rowKey ?? null,
          knowledgeId: ref.knowledgeId,
          revision: ref.revision,
          contentDigest: ref.contentDigest,
          recordedAt: at,
        });
      }
    }
    this.store.runRuleUsageUpsert(rows);
    // KNW-13：有产物 locator 的规则采用记 ARTIFACT_ADOPTED；无产物的规则不伪造工件采用事实。
    for (const row of rows) {
      if (!row.artifactSha256) continue;
      this.recordUsageFact({
        kind: 'ARTIFACT_ADOPTED',
        runId: row.runId,
        roleId: 'service',
        knowledge: { knowledgeId: row.knowledgeId, revision: row.revision },
        artifact: { artifactId: `sha256:${row.artifactSha256}`, revision: 0 },
        observedAt: row.recordedAt,
        evidenceRef: `rule-usage:${row.runId}:${row.ruleId}`,
      });
    }
    return { recorded: rows.length, rules: seenRules.size };
  }
  /** KT-3：规则级采用账读取（评审/评分端）。只读，不改运行事实。 */
  runRuleUsage(principal: KnowledgePrincipal, input: { runId: string }): {
    runId: string;
    rules: Array<{
      ruleId: string;
      matrixDigest: string;
      artifactRef: { sha256: string; page: string; rowKey: string } | null;
      knowledgeRefs: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
    }>;
    recordedAt: string | null;
  } {
    identifier(principal.actorId);
    identifier(input.runId);
    const rows = this.store.runRuleUsageFor(input.runId);
    const byRule = new Map<string, {
      ruleId: string;
      matrixDigest: string;
      artifactRef: { sha256: string; page: string; rowKey: string } | null;
      knowledgeRefs: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
    }>();
    let recordedAt: string | null = null;
    for (const row of rows) {
      const entry = byRule.get(row.ruleId) ?? {
        ruleId: row.ruleId,
        matrixDigest: row.matrixDigest,
        artifactRef:
          row.artifactSha256 && row.page && row.rowKey
            ? { sha256: row.artifactSha256, page: row.page, rowKey: row.rowKey }
            : null,
        knowledgeRefs: [],
      };
      entry.knowledgeRefs.push({ knowledgeId: row.knowledgeId, revision: row.revision, contentDigest: row.contentDigest });
      byRule.set(row.ruleId, entry);
      if (recordedAt === null || row.recordedAt < recordedAt) recordedAt = row.recordedAt;
    }
    return { runId: input.runId, rules: [...byRule.values()], recordedAt };
  }
  /** 评估报告：只报告账本与回执可度量的事实（采用率、纠正率、验证通过率）。
   *  同类失败复发率/回归需要控制面 Run 历史与独立评测，本方法不伪造这些指标。 */
  evaluationReport(principal: KnowledgePrincipal, input: { pluginId: string }): {
    generatedAt: string;
    pluginId: string;
    orgId: string;
    region: string;
    learning: { enabled: boolean; code?: string; updatedAt?: string };
    items: Array<{
      knowledgeId: string;
      revision: number;
      state: State;
      feedback: Record<'RETRIEVED' | 'USED' | 'VALIDATED' | 'CORRECTED', number>;
      adoptionRate: number | null;
      correctionRate: number | null;
      validation: { receipts: number; activated: number; passRate: number | null };
      runUsage: RunUsageSummary;
    }>;
    totals: {
      entries: number;
      feedback: Record<'RETRIEVED' | 'USED' | 'VALIDATED' | 'CORRECTED', number>;
      adoptionRate: number | null;
      correctionRate: number | null;
      validation: { receipts: number; activated: number; passRate: number | null };
      usage: { runs: number; succeeded: number; failed: number; cancelled: number; unknown: number; failureRate: number | null };
    };
    requiresRunHistory: readonly string[];
  } {
    const tenant = this.principalTenant(principal);
    identifier(input.pluginId);
    const records = this.store.scoped(input.pluginId, undefined, tenant);
    const latest = new Map<string, KnowledgeRecord>();
    for (const record of records) if (!latest.has(record.knowledgeId)) latest.set(record.knowledgeId, record);
    const totalsFeedback = { RETRIEVED: 0, USED: 0, VALIDATED: 0, CORRECTED: 0 };
    const totalsUsage = { runs: 0, succeeded: 0, failed: 0, cancelled: 0, unknown: 0 };
    let receipts = 0;
    let activated = 0;
    const items = [...latest.values()].map((record) => {
      // K-08/K-21：反馈计数与已应用回执按记录自身租户命名空间（review-evidence.ts 同式）。
      const namespace = { orgId: record.orgId ?? '', region: record.region ?? '' };
      const feedback = this.store.feedbackCounts(record.knowledgeId, record.revision, namespace);
      const applied = this.store.receiptsFor(record.knowledgeId, record.revision, namespace);
      const targetActivated = applied.filter((receipt) => receipt.outcome === 'ACTIVATED').length;
      for (const kind of ['RETRIEVED', 'USED', 'VALIDATED', 'CORRECTED'] as const) totalsFeedback[kind] += feedback[kind];
      receipts += applied.length;
      activated += targetActivated;
      const usage = this.store.runUsageFor(record.knowledgeId, record.revision);
      totalsUsage.runs += usage.runs;
      totalsUsage.succeeded += usage.succeeded;
      totalsUsage.failed += usage.failed;
      totalsUsage.cancelled += usage.cancelled;
      totalsUsage.unknown += usage.unknown;
      const revalidationOpen = this.store.revalidationOpenTargets([
        { knowledgeId: record.knowledgeId, revision: record.revision },
      ]).size > 0;
      return {
        knowledgeId: record.knowledgeId,
        revision: record.revision,
        state: record.state,
        feedback,
        adoptionRate: feedback.RETRIEVED > 0 ? feedback.USED / feedback.RETRIEVED : null,
        correctionRate: feedback.USED > 0 ? feedback.CORRECTED / feedback.USED : null,
        validation: {
          receipts: applied.length,
          activated: targetActivated,
          passRate: applied.length > 0 ? targetActivated / applied.length : null,
        },
        ...(revalidationOpen ? { revalidationPending: true as const } : {}),
        runUsage: usage,
      };
    });
    const learning = this.store.flags('learning');
    return {
      generatedAt: new Date().toISOString(),
      pluginId: input.pluginId,
      orgId: tenant.orgId ?? '',
      region: tenant.region ?? '',
      learning: {
        enabled: learning?.value !== 'DISABLED',
        ...(learning?.code !== undefined ? { code: learning.code } : {}),
        ...(learning?.updatedAt !== undefined ? { updatedAt: learning.updatedAt } : {}),
      },
      items,
      totals: {
        entries: items.length,
        feedback: totalsFeedback,
        adoptionRate: totalsFeedback.RETRIEVED > 0 ? totalsFeedback.USED / totalsFeedback.RETRIEVED : null,
        correctionRate: totalsFeedback.USED > 0 ? totalsFeedback.CORRECTED / totalsFeedback.USED : null,
        validation: {
          receipts,
          activated,
          passRate: receipts > 0 ? activated / receipts : null,
        },
        usage: {
          ...totalsUsage,
          failureRate: totalsUsage.runs > 0 ? totalsUsage.failed / totalsUsage.runs : null,
        },
      },
      requiresRunHistory: ['recurrenceRate', 'regressionRate'],
    };
  }
  /** 替代关系：旧修订置 SUPERSEDED 并记录替代目标；新目标必须可见且 ACTIVE。 */
  supersede(context: KnowledgeContext, id: string, expectedRevision: number, replacementKnowledgeId: string): void {
    validateContext(context);
    identifier(id);
    identifier(replacementKnowledgeId);
    if (id === replacementKnowledgeId) throw new Error('KNOWLEDGE_SUPERSEDE_INVALID');
    this.store.transaction(() => {
      const record = this.get(context, id);
      if (record.revision !== expectedRevision) throw new Error('KNOWLEDGE_REVISION_STALE');
      const replacement = this.get(context, replacementKnowledgeId);
      if (replacement.state !== 'ACTIVE') throw new Error('KNOWLEDGE_SUPERSEDE_TARGET_NOT_ACTIVE');
      this.store.setState(id, expectedRevision, 'SUPERSEDED', {
        replacementKnowledgeId,
        replacementRevision: replacement.revision,
      });
    });
  }
  setState(
    context: KnowledgeContext,
    id: string,
    expectedRevision: number,
    state: 'CONFLICT' | 'REVOKED' | 'SUPERSEDED',
    reason: string,
    code?: RevocationCode,
  ): void {
    if (!['CONFLICT', 'REVOKED', 'SUPERSEDED'].includes(state) || !reason.trim())
      throw new Error('KNOWLEDGE_TRANSITION_INVALID');
    // 结构化原因码：调用方可选提供；未提供时账本按 OTHER 解释，旧调用保持兼容。
    const parsedCode = code === undefined ? undefined : validateRevocationCode(code);
    this.store.transaction(() => {
      const record = this.get(context, id);
      if (record.revision !== expectedRevision) throw new Error('KNOWLEDGE_REVISION_STALE');
      // Revocation/conflict removes all formerly active revisions from new default retrieval.
      for (const row of this.store
        .scoped(context.pluginId, context.projectId, { orgId: context.orgId, region: context.region })
        .filter((r) => r.knowledgeId === id && (r.state === 'ACTIVE' || r.revision === expectedRevision))) {
        this.store.setState(id, row.revision, state, { reason, ...(parsedCode !== undefined ? { code: parsedCode } : {}) });
      }
    });
  }
  snapshot(context: KnowledgeContext, runId: string) {
    validateContext(context);
    identifier(runId);
    return this.store.transaction(() => this.createSnapshot(context, runId));
  }
  /** 文档语料摄入（KA10）：按文档整体幂等重导；digest 与分片数不变时跳过写入。 */
  ingestDocument(docPath: string, text: string): { docPath: string; docDigest: string; chunks: number; skipped: boolean } {
    this.rejectLegacyExperienceWrite();
    if (
      typeof docPath !== 'string' ||
      !docPath ||
      docPath.length > 512 ||
      docPath.startsWith('/') ||
      /^[A-Za-z]:[\\/]/.test(docPath) ||
      docPath.split(/[\\/]/).some((segment) => segment === '..' || segment === '')
    )
      throw new Error('KNOWLEDGE_DOC_PATH_INVALID');
    if (typeof text !== 'string' || !text.trim()) throw new Error('KNOWLEDGE_DOC_BODY_INVALID');
    if (text.length > 2_000_000) throw new Error('KNOWLEDGE_DOC_BODY_TOO_LARGE');
    const entry = documentEntry(docPath, text);
    const state = this.store.corpusDocState(docPath);
    if (state && state.docDigest === entry.docDigest && state.chunks === entry.chunks.length)
      return { docPath, docDigest: entry.docDigest, chunks: entry.chunks.length, skipped: true };
    const result = this.store.replaceDocChunks(docPath, entry.docDigest, entry.chunks);
    return { ...result, skipped: false };
  }
  /** 文档语料检索：返回可点击引用（doc_path + 行号 + 标题路径），引用不替代原文。 */
  searchCorpus(options: { query: string; offset?: number; limit?: number; docPrefixes?: readonly string[] }) {
    const { offset = 0, limit = 20 } = options;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('KNOWLEDGE_PAGE_INVALID');
    const terms = (options.query ?? '').normalize('NFKC').toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) throw new Error('KNOWLEDGE_QUERY_REQUIRED');
    const mapRow = (row: Record<string, unknown>) => {
      const body = String(row.body ?? '');
      return {
        docPath: String(row.doc_path),
        docDigest: String(row.doc_digest),
        lineStart: Number(row.line_start),
        lineEnd: Number(row.line_end),
        heading: String(row.heading),
        headingPath: String(row.heading_path ?? '').split(' / '),
        locale: String(row.locale),
        bodyChars: body.length,
        excerpt: body.length > 240 ? body.slice(0, 240) + '…' : body,
        citation: `${String(row.doc_path)}#L${Number(row.line_start)}-L${Number(row.line_end)}`,
      };
    };
    const ftsEligible =
      this.store.chunksFtsEnabled && terms.length > 0 && terms.every((term) => [...term].length >= 3 && !term.includes('"'));
    if (ftsEligible) {
      const match = terms.map((term) => `"${term}"`).join(' ');
      const page = this.store.searchChunksFts(match, offset, limit, options.docPrefixes);
      return {
        items: page.items.map(mapRow),
        total: page.total,
        offset,
        nextOffset: offset + limit < page.total ? offset + limit : null,
        searchMode: 'FTS5_TRIGRAM' as const,
      };
    }
    // 短词/含引号降级：SQL LIKE（不折叠 NFKC，语义弱于 FTS 路径）。
    const page = this.store.searchChunksLike(terms, offset, limit, options.docPrefixes);
    return {
      items: page.items.map(mapRow),
      total: page.total,
      offset,
      nextOffset: offset + limit < page.total ? offset + limit : null,
      searchMode: 'SQL_LIKE' as const,
    };
  }
  private createSnapshot(context: KnowledgeContext, runId: string) {
    // 与只读绑定口共用同一实现（snapshot-readonly.readSnapshot）：发布清单/撤回台账语义一处维护，
    // tests/snapshot-readonly.test.mjs 保证两条入口逐字节一致。发布指针存在时快照取清单条目
    // （剔除已撤回/非 ACTIVE/不可见条目）——新 Run 绑定新版，同一旧 Run 不漂移。
    const resolved = this.readOnlySnapshot(context);
    if (!resolved) throw new Error('KNOWLEDGE_SNAPSHOT_UNAVAILABLE');
    const snapshot = { context: resolved.context, records: resolved.records, snapshotDigest: resolved.snapshotDigest };
    // 键包含租户（L1）：不同组织同 runId 的快照不得碰撞。
    this.store.saveSnapshot(this.snapshotKey(context, runId), snapshot);
    return snapshot;
  }
  private snapshotKey(context: KnowledgeContext, runId: string): string {
    return JSON.stringify([context.pluginId, context.projectId ?? null, context.orgId ?? '', context.region ?? '', runId]);
  }
  /** KA16：一致备份（由部署/运维调用；知识服务仍是唯一写者，备份只读源库）。 */
  backup(targetPath: string): void {
    if (typeof targetPath !== 'string' || !targetPath.trim()) throw new Error('KNOWLEDGE_BACKUP_PATH_INVALID');
    this.store.backup(targetPath);
  }
  readSnapshot(context: KnowledgeContext, runId: string): unknown {
    validateContext(context);
    identifier(runId);
    return this.store.snapshot(this.snapshotKey(context, runId));
  }
  /** H02-01：审计写时链——链头（最大 sequence 的 prev_hash；空库 null）。 */
  auditChainHead(): { headSequence: number; headHash: string | null; total: number } {
    return this.store.auditChainHead();
  }
  /** REG-07：锚点面状态（装配期核对结果）。`problem` 非空 = 本进程内审计写入失败关闭。 */
  auditWitnessState(): ReturnType<KnowledgeStore['auditWitnessState']> {
    return this.store.auditWitnessState();
  }
  /** H02-01：审计链校验（只验不造）。从锚点重算，插删改重排/截断 → chainValid=false + breaks；
   *  REG-07：装配了库外锚点面时同时比对库外锚点（`external`），整库替换/回滚到旧副本可检测。 */
  verifyAuditChain(): ReturnType<KnowledgeStore['verifyAuditChain']> {
    return this.store.verifyAuditChain();
  }
  /** H02-01/REG-07：显式落一个审计锚点（库内一行 + 库外一条）。运维/操作者动作。 */
  recordAuditAnchor(reason: string): ReturnType<KnowledgeStore['recordAuditAnchor']> {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_REASON_INVALID');
    return this.store.recordAuditAnchor(reason);
  }
  /** REG-07：经批准的恢复/回退之后重设锚点基线。必须带批准凭据引用；截断事实保留在锚点文件里。 */
  auditAnchorRebaseline(reason: string, ticket: string): ReturnType<KnowledgeStore['auditAnchorRebaseline']> {
    return this.store.auditAnchorRebaseline(reason, ticket);
  }
  /** H02-01：审计导出（只验不造）。逐条 prevHash/computedHash/ok；旧链外历史 legacy 明示。
   *  REG-07：HTTP 入口按 sequence 分页（afterSequence/limit 只做切片，不改校验口径）。 */
  auditExport(options: { afterSequence?: number; limit?: number } = {}): Array<{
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
  }> {
    const afterSequence = options.afterSequence;
    const limit = options.limit;
    if (afterSequence !== undefined && (!Number.isSafeInteger(afterSequence) || afterSequence < 0))
      throw new Error('KNOWLEDGE_AUDIT_EXPORT_RANGE_INVALID');
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100_000))
      throw new Error('KNOWLEDGE_AUDIT_EXPORT_RANGE_INVALID');
    const rows = this.store.auditExport();
    const start = afterSequence === undefined ? 0 : rows.findIndex((row) => row.sequence > afterSequence);
    const sliced = start < 0 ? [] : rows.slice(start);
    return limit === undefined ? sliced : sliced.slice(0, limit);
  }
}
