import { randomUUID } from 'node:crypto';
import { parseSafeCapture, parseSafeSeed, checkSafeAbstraction, KNOWLEDGE_CARD_META_INVALID, type SafeSeed, type SafetyChecker, type SafeAbstraction, type SafeCaptureInput, type SafeCaptureResult, type CardMeta } from './safety.js';
import { abstractionText, createSensitiveContentHygieneChecker, type HygieneChecker } from './hygiene.js';
import { KnowledgeStore } from './store.js';
import type {
  CitationRecord,
  ProjectionOutcome,
  ProjectionRecord,
  RevalidationRequestRow,
  RunKnowledgeOutcome,
  RunUsageRow,
  RunUsageSummary,
  RunRuleUsageRow,
} from './store.js';
import { documentEntry } from './corpus.js';
import { readSnapshot, verifySnapshotDigest, type KnowledgeSnapshot } from './snapshot-readonly.js';
import {
  parseRunInputManifest,
  rankPinnedRecords,
  zeroMatchReason,
  type RunInputManifest,
} from './retrieval.js';
import {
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
import type { ExclusionReason, KnowledgeEvidence, KnowledgeRef } from './evidence.js';
import {
  type PersonalDraftRecord,
  type PersonalSettingRecord,
  type PreferenceRef,
} from './preferences.js';
import {
  type KnowledgeReleaseEntry,
  type KnowledgeReleasePointer,
  type KnowledgeReleaseRecord,
  type LearningCaseRecord,
  type LearningCaseSourceEvent,
  type LearningCaseStatus,
} from './learning.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import {
  validateLearningFlagCode,
  validateRevocationCode,
  type FeedbackInput,
  type FeedbackRecord,
  type LearningFlagCode,
  type RevocationCode,
} from './feedback.js';
import {
  receiptDigest,
  type ValidationReceipt,
  type ValidationReceiptV2,
  type ValidationRequest,
  type ValidationRequestV2,
} from './validation-protocol.js';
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
import * as personalModule from './personal.js';
import * as learningCasesModule from './learning-cases.js';
import * as feedbackLedgerModule from './feedback-ledger.js';
import * as validationModule from './validation.js';
export interface SearchOptions {
  query?: string;
  topics?: string[];
  states?: State[];
  offset?: number;
  limit?: number;
}
/** Freeze copied JSON metadata recursively; execution receives its own mutable clone. */
function freezeMetadata<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeMetadata(child);
    Object.freeze(value);
  }
  return value;
}
/** V-02 结构核验失败 → D05 登记码；未登记的形态错误统一以 KNOWLEDGE_RECEIPT_REJECTED:<reason> 拒绝（400）。 */
export class KnowledgeService {
  private readonly store: KnowledgeStore;
  private readonly contributions = new Map<string, PluginContribution>();
  private readonly suites = new Map<string, ValidationSuite>();
  /** M2-01：已注册的插件知识智能体定义（按插件与版本解析）。 */
  private readonly agentRegistry = new KnowledgeAgentRegistry();
  private readonly safetyChecker?: SafetyChecker;
  /** ADR-0005 D4：学习候选走独立卫生检查（默认平台实现；显式传 null 表示部署未装配 → 候选写入失败关闭）。
   *  种子导入（importSeeds）与 capture 仍走精确目录 safetyChecker，不受本检查器影响。 */
  private readonly hygieneChecker: HygieneChecker | null;
  /** L01-C：纠正阈值自动召回是**显式 opt-in** 的部署策略；未配置时纠正只记账，绝不自动撤回。 */
  private readonly autoRecallThreshold?: number;
  constructor(
    path: string,
    options: {
      safetyChecker?: SafetyChecker;
      hygieneChecker?: HygieneChecker | null;
      feedbackPolicy?: { autoRecall?: { correctionsThreshold: number } };
    } = {},
  ) {
    this.store = new KnowledgeStore(path);
    this.safetyChecker = options.safetyChecker;
    this.hygieneChecker = options.hygieneChecker === undefined ? createSensitiveContentHygieneChecker() : options.hygieneChecker;
    const autoRecall = options.feedbackPolicy?.autoRecall;
    if (autoRecall !== undefined) {
      const threshold = autoRecall.correctionsThreshold;
      if (!Number.isSafeInteger(threshold) || threshold < 2 || threshold > 64)
        throw new Error('KNOWLEDGE_FEEDBACK_POLICY_INVALID');
      this.autoRecallThreshold = threshold;
    }
  }
  /** Only restricted, independently checked abstractions may enter experience storage.
   * The checker is trusted installed code, never a request/model-supplied approval.
   * ADR-0005 D3/D4：学习候选必须带 PENDING 来源个案（sourceCaseId），经平台卫生检查器放行后
   * 止于 CANDIDATE，并把个案推进到 PROPOSED（回写提案人/修订）；种子导入不受本方法影响。 */
  captureSafeAbstract(
    context: Pick<KnowledgeContext, 'pluginId' | 'orgId' | 'region' | 'projectId'>,
    input: SafeCaptureInput,
    proposedBy?: string,
  ): SafeCaptureResult {
    const invalid = { status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFE_SHAPE_INVALID' } as const;
    let parsed: SafeCaptureInput | undefined;
    try {
      if (!context || Object.keys(context).some(key => !['pluginId', 'orgId', 'region', 'projectId'].includes(key))) return invalid;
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
    // 个案可见性（租户/插件/项目掩蔽）先行：找不到对上下文不可见的一律 LEARNING_CASE_NOT_FOUND。
    const source = learningCasesModule.learningCaseVisible(this.store, context, parsed.sourceCaseId);
    const actor = proposedBy ?? 'tool:platform_knowledge_capture_safe';
    identifier(actor);
    const a = parsed.abstraction;
    const fingerprint = digest(a);
    const key = 'safe-capture:' + digest({ pluginId: context.pluginId, orgId: context.orgId ?? '', region: context.region ?? '', key: parsed.idempotencyKey });
    if (source.status !== 'PENDING') {
      // 已提案个案：同一幂等键的重放返回原回执（duplicate）；其余一律显式冲突，不用最后写入覆盖。
      const existing = this.store.optionalSnapshot(key) as { fingerprint: string; knowledgeId: string; revision: number } | undefined;
      if (existing && existing.fingerprint === fingerprint) {
        return { status: 'DELIVERED', knowledgeId: existing.knowledgeId, revision: existing.revision, duplicate: true };
      }
      throw new Error('LEARNING_CASE_ALREADY_PROPOSED');
    }
    if (!this.hygieneChecker) return { status: 'UNAVAILABLE', code: 'KNOWLEDGE_SAFETY_UNAVAILABLE' };
    // 卫生检查：只回类别计数，绝不携带命中原文；候选 ID 参与项目代号分段扫描。
    // 检查器抛错 / 返回 Promise / decision 不在 ALLOW|REJECT 之内 → 一律失败关闭（UNAVAILABLE），不放行。
    const knowledgeId = randomUUID();
    let hygiene: ReturnType<HygieneChecker>;
    try {
      hygiene = this.hygieneChecker({ knowledgeId, text: abstractionText(a), scope: 'plugin' });
      if (hygiene instanceof Promise) {
        void (hygiene as Promise<unknown>).catch(() => undefined);
        return { status: 'UNAVAILABLE', code: 'KNOWLEDGE_SAFETY_UNAVAILABLE' };
      }
    } catch {
      return { status: 'UNAVAILABLE', code: 'KNOWLEDGE_SAFETY_UNAVAILABLE' };
    }
    if (hygiene.decision === 'REJECT') {
      return { status: 'NO_OUTPUT', code: 'HYGIENE_REJECTED', ...(Object.keys(hygiene.hits).length ? { hits: hygiene.hits } : {}) };
    }
    if (hygiene.decision !== 'ALLOW') return { status: 'UNAVAILABLE', code: 'KNOWLEDGE_SAFETY_UNAVAILABLE' };
    // P0-P4/AF-2 受控 topics：请求可声明 topics，但只有已安装目录检查器核准的 (abstraction, topics)
    // 对才落库（与种子同一 checkSafeAbstraction 白名单）；未装检查器或对未审定 → 显式拒绝候选写入，
    // 绝不静默降级为空 topics（那会让调用方误以为元数据已记录）。不带 topics 时行为与既有合同逐字节一致。
    let topics: readonly string[] = [];
    if (parsed.topics?.length) {
      const decision = checkSafeAbstraction(a, this.safetyChecker, parsed.topics);
      if (decision !== 'ALLOW') return { status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFETY_REJECTED' };
      topics = parsed.topics;
    }
    try {
      return this.store.transaction(() => {
        const existing = this.store.optionalSnapshot(key) as { fingerprint: string; knowledgeId: string; revision: number } | undefined;
        if (existing) {
          if (existing.fingerprint !== fingerprint) return invalid;
          return { status: 'DELIVERED', knowledgeId: existing.knowledgeId, revision: existing.revision, duplicate: true };
        }
        // 竞态兜底：事务内复查个案仍为 PENDING（并发提案同一个个案时只允许一个胜出）。
        const current = this.store.learningCaseGet(source.caseId);
        if (!current || current.status !== 'PENDING') throw new Error('LEARNING_CASE_ALREADY_PROPOSED');
        const body = this.safeDraft(context, knowledgeId, a, topics, parsed.cardMeta);
        this.assertCardConflictTargets(body);
        const record = this.store.insert(body, 0);
        this.store.saveSnapshot(key, { fingerprint, knowledgeId: record.knowledgeId, revision: record.revision });
        this.store.learningCaseUpdateStatus(source.caseId, 'PROPOSED', {
          knowledgeId: record.knowledgeId,
          revision: record.revision,
          proposedAt: new Date().toISOString(),
          proposedBy: actor,
        });
        return { status: 'DELIVERED', knowledgeId: record.knowledgeId, revision: record.revision, duplicate: false };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message === 'LEARNING_CASE_ALREADY_PROPOSED' || message === 'LEARNING_CASE_NOT_FOUND') throw error;
      return { status: 'RETRY', code: 'KNOWLEDGE_CAPTURE_RETRY' };
    }
  }
  private safeDraft(
    context: Pick<KnowledgeContext, 'pluginId' | 'orgId' | 'region'>,
    knowledgeId: string,
    a: SafeAbstraction,
    topics: readonly string[] = [],
    cardMeta?: CardMeta | null,
  ): KnowledgeDraft {
    // 候选按 ADR-0005 D3 去项目化：plugin scope 草稿不得携带 projectId（schema 也拒绝该组合）。
    const { pluginId, orgId, region } = context;
    return normalizeDraft({
      knowledgeId, scope: 'plugin', pluginId,
      ...(orgId !== undefined ? { orgId } : {}),
      ...(region !== undefined ? { region } : {}), kind: 'technical_method',
      title: `Safe abstraction ${a.version}`, problemSignal: a.applicability.join('\n'),
      cause: 'Checked reusable abstraction; not a source incident record.', method: a.method,
      scenarios: [], edc: [], topics: [...topics], preconditions: a.applicability,
      notApplicable: a.limitations, counterexamples: a.syntheticCases.map(c => JSON.stringify(c)),
      // Source category only: never copy incident identifiers or source fragments.
      // Independent content-bound validation is still required for activation.
      sources: ['safe-abstraction/synthetic-cases'], claims: [a.validationStrategy],
      // KT-1：卡元数据随草稿落盘（封闭键已在 parseCardMeta/normalizeDraft 校验）；null = 非卡，不写入。
      ...(cardMeta ? { cardMeta } : {}),
    });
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
  /** Only installed plugin code supplies executable validation. Never accept a validator from capture JSON. */
  registerValidator(pluginId: string, suite: ValidationSuite): () => void {
    identifier(pluginId);
    identifier(suite.id);
    identifier(suite.version);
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
      return Object.freeze({
        knowledgeId: entry.knowledgeId,
        candidateDigest: entry.candidateDigest,
        claims: Object.freeze(claims),
        evidence: Object.freeze(evidence),
      });
    });
    if (new Set(coverage.map((entry) => entry.knowledgeId)).size !== coverage.length)
      throw new Error('KNOWLEDGE_COVERAGE_DUPLICATE');
    const registered = freezeMetadata({ ...suite, knowledgeIds, cases, coverage });
    this.suites.set(key, registered);
    return () => {
      if (this.suites.get(key) === registered) this.suites.delete(key);
    };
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
    const record = this.store.get(id, revision);
    if (!record || !this.visible(context, record)) throw new Error('KNOWLEDGE_NOT_FOUND');
    return record;
  }
  private rejectLegacyExperienceWrite(): void {
    throw new Error('KNOWLEDGE_SAFE_ABSTRACT_REQUIRED');
  }
  capture(context: KnowledgeContext, value: KnowledgeDraft | SafeSeed, expectedRevision = 0): KnowledgeRecord {
    // L01-C：学习闭环可被运行时停用；停用只关经验写入，插件种子导入（importSeeds 自有路径）
    // 与普通检索/验证/消费不受影响。
    this.ensureLearningEnabled(context);
    const seed = parseSafeSeed(value);
    if (!seed) throw new Error('KNOWLEDGE_SAFE_ABSTRACT_REQUIRED');
    if (Object.keys(context).some(key => !['pluginId', 'orgId', 'region'].includes(key)))
      throw new Error('KNOWLEDGE_SAFE_SHAPE_INVALID');
    validateContext(context);
    const decision = checkSafeAbstraction(seed.abstraction, this.safetyChecker, seed.topics);
    if (decision === 'UNAVAILABLE') throw new Error('KNOWLEDGE_SAFETY_UNAVAILABLE');
    if (decision !== 'ALLOW') throw new Error('KNOWLEDGE_SAFETY_REJECTED');
    const body = this.safeDraft(context, seed.knowledgeId, seed.abstraction, seed.topics, seed.cardMeta);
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
    const projectionKey = digest({
      eventId: input.event.eventId,
      contributor: input.event.contributor,
      projectionVersion: input.event.projectionVersion,
    });
    const existing = this.store.projection(projectionKey);
    if (existing) {
      return {
        projectionKey,
        outcome: existing.outcome,
        duplicate: true,
        ...(existing.knowledgeId !== undefined ? { knowledgeId: existing.knowledgeId } : {}),
      };
    }
    const createdAt = new Date().toISOString();
    const record = (outcome: ProjectionOutcome, detail: unknown, knowledgeId?: string) =>
      this.store.recordProjection({
        projectionKey,
        pluginId: context.pluginId,
        eventId: input.event.eventId,
        contributor: input.event.contributor,
        projectionVersion: input.event.projectionVersion,
        outcome,
        ...(knowledgeId !== undefined ? { knowledgeId } : {}),
        detail,
        createdAt,
      });
    const outcome: ProjectionOutcome = input.disposition ?? 'NO_REUSABLE_CONCLUSION';
    record(outcome, { reason: 'NO_DRAFT_SUPPLIED', runId: input.event.runId });
    if (input.disposition === 'PENDING_ANALYSIS') {
      // 个案开案自带幂等（(tenant, pluginId, eventId, hypothesisKey) 唯一索引兜底）；
      // 来源事件只有标识与摘要，不含正文、路径或工具输出（ADR-0005 D2）。
      learningCasesModule.learningCaseOpen(this.store, context, {
        sourceEvent: {
          eventId: input.event.eventId,
          contributor: input.event.contributor,
          projectionVersion: input.event.projectionVersion,
          kind: input.event.kind,
          runId: input.event.runId,
          ...(input.event.inputDigest !== undefined ? { inputDigest: input.event.inputDigest } : {}),
        },
        hypothesisKey: 'PENDING_ANALYSIS',
      });
    }
    return { projectionKey, outcome, duplicate: false };
  }
  /** M2-02 智能体侧链路：按插件读取最近的投影台账，供智能体把 PENDING_ANALYSIS 事故
   *  提炼为候选（候选仍走 capture/validate，不可由模型自报通过）。只读，按上下文插件过滤。 */
  listProjections(
    context: KnowledgeContext,
    options: { outcome?: ProjectionOutcome; limit?: number } = {},
  ): ProjectionRecord[] {
    validateContext(context);
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    return this.store.projectionsFor(context.pluginId, limit, options.outcome);
  }
  /** R5：分析主体认领一条待分析投影（经认证的 principal 派生 claimant，不接受请求体自报）。
   *  认领后仍需产出候选或显式 NO_REUSABLE_CONCLUSION；outbox delivered 不等于学习完成。 */
  claimProjection(context: KnowledgeContext, projectionKey: string, principal: KnowledgePrincipal): ProjectionRecord | undefined {
    validateContext(context);
    identifier(projectionKey);
    identifier(principal.actorId);
    const existing = this.store.projection(projectionKey);
    if (!existing || existing.pluginId !== context.pluginId) return undefined;
    this.store.claimProjection(projectionKey, principal.actorId, new Date().toISOString());
    return this.store.projection(projectionKey);
  }
  /** R5 指标：投递数、待分析（未认领）、已认领、候选产出、明确不产出。不把 delivered 当完成。 */
  projectionMetrics(context: KnowledgeContext): { delivered: number; pendingAnalysis: number; claimed: number; candidate: number; noReusable: number } {
    validateContext(context);
    return this.store.projectionMetrics(context.pluginId);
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
  search(context: KnowledgeContext, options: SearchOptions = {}) {
    validateContext(context);
    const { offset = 0, limit = 20 } = options;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('KNOWLEDGE_PAGE_INVALID');
    const states = options.states ?? ['ACTIVE'];
    if (!states.length || states.some((s) => !['CANDIDATE', 'ACTIVE', 'CONFLICT', 'SUPERSEDED', 'REVOKED'].includes(s)))
      throw new Error('KNOWLEDGE_STATE_INVALID');
    const aliases = this.contributions.get(context.pluginId)?.scenarioAliases ?? {};
    const scenarios = context.scenario ? new Set([context.scenario, ...(aliases[context.scenario] ?? [])]) : undefined;
    const terms = (options.query ?? '').normalize('NFKC').toLocaleLowerCase().split(/\s+/).filter(Boolean);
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
      if (context.edc) facets.edc = [context.edc];
      if (options.topics?.length) facets.topics = [...new Set(options.topics)];
      const page = this.store.ftsPage(
        match,
        states,
        context.pluginId,
        context.projectId,
        facets,
        offset,
        limit,
        { orgId: context.orgId, region: context.region },
      );
      return {
        items: this.withRevalidationFlags(page.items),
        total: page.total,
        offset,
        nextOffset: offset + limit < page.total ? offset + limit : null,
        resultDigest: digest(
          page.refs.map((r) => ({ id: r.id, revision: r.revision, digest: r.digest, state: r.state })),
        ),
        searchMode: 'FTS5_TRIGRAM' as const,
        // 活库检索没有 Run 输入工件清单，排序只能按作用域/主题：如实标注，不假称场景排序。
        matched: page.total,
        ranking: 'topics-only' as const,
        ...(page.total === 0 ? { reason: 'FILTERS_EXCLUDED_ALL' as const } : {}),
      };
    }
    const rows = this.store.scoped(context.pluginId, context.projectId, {
      orgId: context.orgId,
      region: context.region,
    });
    // Keep the newest eligible revision per id: a new CANDIDATE never silently masks an old ACTIVE.
    const seen = new Set<string>(),
      matching: KnowledgeRecord[] = [];
    for (const row of rows) {
      if (!states.includes(row.state) || seen.has(row.knowledgeId)) continue;
      if (scenarios && row.scenarios.length && !row.scenarios.some((s) => scenarios.has(s))) continue;
      if (context.edc && row.edc.length && !row.edc.includes(context.edc)) continue;
      if (options.topics?.length && !options.topics.some((t) => row.topics.includes(t))) continue;
      const text = canonical(row).normalize('NFKC').toLocaleLowerCase();
      if (!terms.every((term) => text.includes(term))) continue;
      seen.add(row.knowledgeId);
      matching.push(row);
    }
    matching.sort((a, b) => {
      const rank = (r: KnowledgeRecord) => (r.scope === 'project' ? 0 : r.scope === 'plugin' ? 1 : 2);
      return rank(a) - rank(b) || a.knowledgeId.localeCompare(b.knowledgeId);
    });
    return {
      items: this.withRevalidationFlags(matching.slice(offset, offset + limit)),
      total: matching.length,
      offset,
      nextOffset: offset + limit < matching.length ? offset + limit : null,
      resultDigest: digest(
        matching.map((r) => ({ id: r.knowledgeId, revision: r.revision, digest: r.contentDigest, state: r.state })),
      ),
      searchMode: 'SCOPED_UNICODE_SUBSTRING' as const,
      // 活库检索无 Run 输入工件清单：排序只按作用域/主题，如实标注。
      matched: matching.length,
      ranking: 'topics-only' as const,
      ...(matching.length === 0
        ? { reason: rows.length === 0 ? ('NO_RECORD_IN_SCOPE' as const) : ('FILTERS_EXCLUDED_ALL' as const) }
        : {}),
    };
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
  /** M1-02：在 Run 创建时绑定的固定修订集合内检索。
   *  新修订/升级不改变原 Run（原修订照常读取）；撤权（不可见）与撤回（REVOKED/CONFLICT）失败关闭，
   *  逐条进入 evidence.excluded，绝不改读活库或暗换新版。
   *  KT-2：槽位可满足性只按 Run 输入工件清单评估（`retrieval.inputManifest`）；未声明时降级排序并
   *  如实标注 ranking，缺证/冲突只披露、不丢卡、不回落。 */
  searchPinned(
    context: KnowledgeContext,
    snapshot: KnowledgeSnapshot,
    options: SearchOptions = {},
    retrieval: { inputManifest?: RunInputManifest } = {},
  ) {
    validateContext(context);
    this.boundSnapshot(context, snapshot);
    const { offset = 0, limit = 20 } = options;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('KNOWLEDGE_PAGE_INVALID');
    const states = options.states;
    if (states && (!states.length || states.some((s) => !['CANDIDATE', 'ACTIVE', 'CONFLICT', 'SUPERSEDED', 'REVOKED'].includes(s))))
      throw new Error('KNOWLEDGE_STATE_INVALID');
    const aliases = this.contributions.get(context.pluginId)?.scenarioAliases ?? {};
    const scenarios = context.scenario ? new Set([context.scenario, ...(aliases[context.scenario] ?? [])]) : undefined;
    const terms = (options.query ?? '').normalize('NFKC').toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const matching: KnowledgeRecord[] = [];
    const excluded: Array<KnowledgeRef & { reason: ExclusionReason }> = [];
    for (const ref of snapshot.records) {
      const record = this.store.get(ref.knowledgeId, ref.revision);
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
      // 撤回/冲突是显式失效：保留审计事实，但不再返回失效正文。
      const latest = this.store.get(ref.knowledgeId);
      if (latest && (latest.state === 'REVOKED' || latest.state === 'CONFLICT')) {
        excluded.push({ ...ref, reason: latest.state });
        continue;
      }
      // 发布撤回（T06）：台账中的 (id, rev) 对新旧 Run 都失效——撤回后不能重取失效正文。
      const withdrawal = this.store.releaseWithdrawal(ref.knowledgeId, ref.revision);
      if (withdrawal) {
        excluded.push({ ...ref, reason: 'WITHDRAWN' });
        continue;
      }
      if (states && !states.includes(record.state)) continue;
      if (scenarios && record.scenarios.length && !record.scenarios.some((s) => scenarios.has(s))) continue;
      if (context.edc && record.edc.length && !record.edc.includes(context.edc)) continue;
      if (options.topics?.length && !options.topics.some((t) => record.topics.includes(t))) continue;
      if (terms.length) {
        const text = canonical(record).normalize('NFKC').toLocaleLowerCase();
        if (!terms.every((term) => text.includes(term))) continue;
      }
      matching.push(record);
    }
    // KT-2：过滤链第 3/4 级——快照内按场景排序，并把缺证槽位与冲突声明显式披露。
    const ranked = rankPinnedRecords(matching, {
      ...(retrieval.inputManifest ? { manifest: parseRunInputManifest(retrieval.inputManifest) } : {}),
      ...(scenarios ? { scenarios } : {}),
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
    return {
      items: ordered.slice(offset, offset + limit),
      total: ordered.length,
      offset,
      nextOffset: offset + limit < ordered.length ? offset + limit : null,
      resultDigest: digest(returned.map((ref) => ({ id: ref.knowledgeId, revision: ref.revision, digest: ref.contentDigest, state: ref.state }))),
      searchMode: 'PINNED_SNAPSHOT' as const,
      evidence,
      // 五级过滤链第 4/5 级：零命中给结构化原因，不回落活库、不读候选。
      matched: ordered.length,
      ranking: ranked.ranking,
      inputManifest: retrieval.inputManifest
        ? { digest: retrieval.inputManifest.digest, artifacts: [...retrieval.inputManifest.artifacts] }
        : null,
      missingSlots: ranked.missingSlots,
      conflicts: ranked.conflicts,
      ...(ordered.length === 0 ? { reason: zeroMatchReason(snapshot.records.length, excluded.length) } : {}),
    };
  }
  /** 服务端按 runRef 解析关联的接缝（§5：不信任客户端自带快照）。由控制面装配注入。
   *  既支持旧式内嵌快照（{snapshot,context}），也支持引用中心绑定（{bindId,context,...}）。
   *  未注入或 Run 无关联 → 调用失败，绝不回落到客户端快照或本地文件。 */
  private runBindingResolver?: (runId: string) => RunBindingResolution | undefined;
  setRunSnapshotResolver(resolver: ((runId: string) => RunBindingResolution | undefined) | undefined): void {
    this.runBindingResolver = resolver;
  }
  /** D11 更明确的别名：注入的是按 runId 返回 Run→绑定关联的解析器（readPinned 使用）。 */
  setRunBindingResolver(resolver: ((runId: string) => RunBindingResolution | undefined) | undefined): void {
    this.runBindingResolver = resolver;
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
    return raw as KnowledgeBind;
  }
  /** 发布感知快照中被剔除的条目（逐条给理由）：与 snapshot-readonly 的过滤规则保持一致。 */
  private computeBindExcluded(context: KnowledgeContext, releaseId: string): BindExcluded[] {
    const release = this.store.releaseGet(releaseId);
    if (!release) return [];
    const out: BindExcluded[] = [];
    for (const entry of release.entries) {
      if (this.store.releaseWithdrawal(entry.knowledgeId, entry.revision)) {
        out.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: 'WITHDRAWN' });
        continue;
      }
      const record = this.store.get(entry.knowledgeId, entry.revision);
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
  /** 在服务端还原的 Run 绑定快照内检索（legacy 内嵌快照路径）。调用方上下文只能收窄。 */
  searchPinnedForRun(context: KnowledgeContext, runId: string, options: SearchOptions & { topics?: string[] } = {}) {
    validateContext(context);
    identifier(runId);
    const resolved = this.runBindingResolver?.(runId);
    if (!resolved || !('snapshot' in resolved)) throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
    const bound = resolved.context;
    if (
      bound.pluginId !== context.pluginId ||
      (bound.orgId ?? undefined) !== (context.orgId ?? undefined) ||
      (bound.region ?? undefined) !== (context.region ?? undefined) ||
      (bound.projectId ?? undefined) !== (context.projectId ?? undefined)
    )
      throw new Error('KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH');
    // KT-2：Run 的输入工件清单随绑定关联一起由服务端还原（不信任客户端自带）。
    return this.searchPinned(
      bound,
      resolved.snapshot,
      options,
      resolved.inputManifest ? { inputManifest: resolved.inputManifest } : {},
    );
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
    const merged: SearchOptions & { topics?: string[] } = {
      ...(options.query !== undefined ? { query: options.query } : input.query !== undefined ? { query: input.query } : {}),
      ...(options.topics !== undefined ? { topics: options.topics } : input.topics !== undefined ? { topics: input.topics } : {}),
      ...(options.offset !== undefined ? { offset: options.offset } : input.offset !== undefined ? { offset: input.offset } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : input.limit !== undefined ? { limit: input.limit } : {}),
    };
    if (!('snapshot' in resolved)) {
      const bind = this.resolveBinding(resolved.bindId);
      if (!bind) throw new Error('KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED');
      const boundContext = scopeToContext(bind.scope);
      // 关联处记录的 Run scope 必须与该绑定一致（防跨 Run 串味）。
      this.assertContextMatches(resolved.context, boundContext, 'KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH', 'KNOWLEDGE_BIND_PLUGIN_MISMATCH');
      // 调用方只能收窄到绑定范围内。
      this.assertContextMatches(context, boundContext, 'KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH', 'KNOWLEDGE_BIND_PLUGIN_MISMATCH');
      if (isExpired(bind)) throw new Error('KNOWLEDGE_BIND_EXPIRED');
      if (resolved.snapshotDigest !== undefined && resolved.snapshotDigest !== bind.snapshot.snapshotDigest) {
        throw new Error('KNOWLEDGE_BIND_STALE');
      }
      if (resolved.bindDigest !== undefined && resolved.bindDigest !== bind.bindDigest) {
        throw new Error('KNOWLEDGE_BIND_STALE');
      }
      const snapshot: KnowledgeSnapshot = {
        context: boundContext,
        records: bind.snapshot.records,
        snapshotDigest: bind.snapshot.snapshotDigest,
      };
      const result = this.searchPinned(
        boundContext,
        snapshot,
        merged,
        resolved.inputManifest ? { inputManifest: resolved.inputManifest } : {},
      );
      return this.frameReadPinned(
        {
          bindId: bind.bindId,
          bindingEpoch: bind.bindingEpoch,
          bindDigest: bind.bindDigest,
          snapshotDigest: bind.snapshot.snapshotDigest,
          total: bind.snapshot.total,
        },
        result,
      );
    }
    // legacy：内嵌快照，无中心绑定可核对。
    const bound = resolved.context;
    this.assertContextMatches(context, bound, 'KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH', 'KNOWLEDGE_BIND_PLUGIN_MISMATCH');
    const result = this.searchPinned(
      bound,
      resolved.snapshot,
      merged,
      resolved.inputManifest ? { inputManifest: resolved.inputManifest } : {},
    );
    return this.frameReadPinned(
      { bindId: null, bindingEpoch: 0, bindDigest: null, snapshotDigest: resolved.snapshot.snapshotDigest, total: resolved.snapshot.records.length },
      result,
    );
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
      : readSnapshot(this.store.path, context);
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
    const bind = buildBind({
      bindId: randomUUID(),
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
    this.store.saveSnapshot(`binding:${bind.bindId}`, bind);
    if (requestKey !== undefined) this.store.saveSnapshot(requestKey, { contentDigest, bindId: bind.bindId });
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
      if (this.store.releaseWithdrawal(ref.knowledgeId, ref.revision)) {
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
  ): { recorded: KnowledgeRef[]; existing: KnowledgeRef[]; rejected: Array<{ knowledgeId: string; revision: number; reason: string }> } {
    validateContext(context);
    identifier(runId);
    this.boundSnapshot(context, snapshot);
    const actor = citedBy ?? `plugin:${context.pluginId}`;
    identifier(actor);
    if (!Array.isArray(refs) || refs.length > 256) throw new Error('KNOWLEDGE_CITATION_INVALID');
    const byKey = new Map(snapshot.records.map((ref) => [`${ref.knowledgeId}@${ref.revision}`, ref]));
    const recorded: KnowledgeRef[] = [];
    const existing: KnowledgeRef[] = [];
    const rejected: Array<{ knowledgeId: string; revision: number; reason: string }> = [];
    for (const ref of refs) {
      if (!ref || typeof ref.knowledgeId !== 'string' || !Number.isSafeInteger(ref.revision))
        throw new Error('KNOWLEDGE_CITATION_INVALID');
      identifier(ref.knowledgeId);
      const bound = byKey.get(`${ref.knowledgeId}@${ref.revision}`);
      if (!bound) {
        rejected.push({ knowledgeId: ref.knowledgeId, revision: ref.revision, reason: 'NOT_IN_SNAPSHOT' });
        continue;
      }
      if (ref.contentDigest !== undefined && ref.contentDigest !== bound.contentDigest) {
        rejected.push({ knowledgeId: ref.knowledgeId, revision: ref.revision, reason: 'DIGEST_MISMATCH' });
        continue;
      }
      const key = this.store.recordCitation({
        runId,
        snapshotDigest: snapshot.snapshotDigest,
        knowledgeId: bound.knowledgeId,
        revision: bound.revision,
        contentDigest: bound.contentDigest,
        citedBy: actor,
        citedAt: new Date().toISOString(),
      });
      if (key === 'new') recorded.push(bound);
      else existing.push(bound);
    }
    return { recorded, existing, rejected };
  }
  citations(context: KnowledgeContext, runId: string): CitationRecord[] {
    validateContext(context);
    identifier(runId);
    return this.store.citationsForRun(runId);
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
    return personalModule.preferencesGetMine(this.store, principal, options);
  }
  /** 保存偏好：值按封闭注册表 schema 校验；版本比较更新（同键过期修订拒绝，不用最后写入覆盖）。
   *  暂停中的键再次保存即恢复 ACTIVE（本人明确选择）。 */
  preferencesSetMine(
    principal: KnowledgePrincipal,
    input: { key: string; value: unknown; pluginId?: string; expectedRevision: number },
  ): PersonalSettingRecord {
    return personalModule.preferencesSetMine(this.store, principal, input);
  }
  preferencesPauseMine(principal: KnowledgePrincipal, key: string, pluginId?: string): PersonalSettingRecord {
    return personalModule.preferencesPauseMine(this.store, principal, key, pluginId);
  }
  /** 删除=墓碑（值清理、备份恢复先重放墓碑）；重复删除幂等返回原墓碑。 */
  preferencesDeleteMine(principal: KnowledgePrincipal, key: string, pluginId?: string): PersonalSettingRecord {
    return personalModule.preferencesDeleteMine(this.store, principal, key, pluginId);
  }
  /** 注入 Run 的受限引用：只含 key/pluginKey/revision，永不携带值（LearningBinding §4）。
   *  仅 ACTIVE 参与（PAUSED/DELETED 不注入）；全局键与插件覆盖都适用。 */
  preferencesForRunBinding(principal: KnowledgePrincipal, pluginId: string): PreferenceRef[] {
    return personalModule.preferencesForRunBinding(this.store, principal, pluginId);
  }
  // ================= L2 私人方法草稿：私有记录，不当作事实或组织标准 =================
  personalDraftCreate(
    principal: KnowledgePrincipal,
    input: { pluginId?: string; title: string; body: string },
  ): PersonalDraftRecord {
    return personalModule.personalDraftCreate(this.store, principal, input);
  }
  personalDraftsListMine(principal: KnowledgePrincipal): PersonalDraftRecord[] {
    return personalModule.personalDraftsListMine(this.store, principal);
  }
  personalDraftUpdateMine(
    principal: KnowledgePrincipal,
    draftId: string,
    expectedRevision: number,
    patch: { title?: string; body?: string },
  ): PersonalDraftRecord {
    return personalModule.personalDraftUpdateMine(this.store, principal, draftId, expectedRevision, patch);
  }
  personalDraftDeleteMine(principal: KnowledgePrincipal, draftId: string): PersonalDraftRecord {
    return personalModule.personalDraftDeleteMine(this.store, principal, draftId);
  }
  // ================= L3 学习个案与提案（§5 learning.proposeFromCase 行为合同） =================
  /** 打开个案：幂等键 (tenant, pluginId, eventId, hypothesisKey)；重复打开返回原个案（duplicate=true）。 */
  learningCaseOpen(
    context: KnowledgeContext,
    input: { sourceEvent: LearningCaseSourceEvent; hypothesisKey: string; category?: string },
  ): { case: LearningCaseRecord; duplicate: boolean } {
    return learningCasesModule.learningCaseOpen(this.store, context, input);
  }
  /** 个案清单：按上下文插件与租户过滤；PENDING/NO_REUSABLE 都是有效结局，不隐瞒。 */
  learningCases(context: KnowledgeContext, options: { status?: LearningCaseStatus; limit?: number } = {}): LearningCaseRecord[] {
    return learningCasesModule.learningCases(this.store, context, options);
  }
  /** 个案处置：无需复用（NO_REUSABLE）与暂挂（PENDING）都是有效结局；已提案个案不可改判。 */
  learningCaseDispose(
    context: KnowledgeContext,
    caseId: string,
    disposition: 'NO_REUSABLE' | 'PENDING' | 'CONFLICT',
    reason?: string,
  ): LearningCaseRecord {
    return learningCasesModule.learningCaseDispose(this.store, context, caseId, disposition, reason);
  }
  private learningCaseVisible(context: KnowledgeContext, caseId: string): LearningCaseRecord {
    return learningCasesModule.learningCaseVisible(this.store, context, caseId);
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
    return learningCasesModule.proposeFromCase(this.store, (context, draft) => this.capture(context, draft), context, principal, input);
  }
  // ================= L3 发布清单（§4 KnowledgeRelease / §5 release.* 行为合同） =================
  /** 发布：entries 必须是本插件、本租户、当前 ACTIVE 的修订；清单不可变（内容寻址），
   *  当前指针按 expectedVersion 原子切换。发布角色（授权在控制面）决定目标受众，不凭模型评分放行。 */
  publishRelease(
    principal: KnowledgePrincipal,
    input: {
      pluginId: string;
      audience: string;
      entries: Array<{ knowledgeId: string; revision: number }>;
      evalReportRef?: string;
      expectedVersion: number;
    },
  ): { release: KnowledgeReleaseRecord; pointer: KnowledgeReleasePointer } {
    return releaseModule.publishRelease(this.store, principal, input);
  }
  /** 撤回：先阻止新取用（台账逐条失效），返回影响范围供控制面列出待复核 Run；不改写历史事实。 */
  withdrawRelease(principal: KnowledgePrincipal, releaseId: string, reason: string, code: RevocationCode = 'OTHER'): {
    releaseId: string;
    entries: KnowledgeReleaseEntry[];
    affectedReleases: string[];
    code: RevocationCode;
  } {
    return releaseModule.withdrawRelease(this.store, principal, releaseId, reason, code);
  }
  /** 回滚：只切换到仍获准（CURRENT）的清单；撤回条目不因回滚复活（台账继续生效）。 */
  rollbackRelease(
    principal: KnowledgePrincipal,
    input: { pluginId: string; expectedVersion: number; toReleaseId?: string; reason: string },
  ): { pointer: KnowledgeReleasePointer; release: KnowledgeReleaseRecord } {
    return releaseModule.rollbackRelease(this.store, principal, input);
  }
  releasesList(
    principal: KnowledgePrincipal,
    input: { pluginId: string; state?: KnowledgeReleaseRecord['state']; limit?: number },
  ): KnowledgeReleaseRecord[] {
    return releaseModule.releasesList(this.store, principal, input);
  }
  releasePointerInfo(principal: KnowledgePrincipal, pluginId: string): KnowledgeReleasePointer | undefined {
    return releaseModule.releasePointerInfo(this.store, principal, pluginId);
  }
  /** 读取单个发布（租户掩蔽：跨租户与不存在对无权限方不可区分）。 */
  getRelease(principal: KnowledgePrincipal, releaseId: string): KnowledgeReleaseRecord | undefined {
    return releaseModule.getRelease(this.store, principal, releaseId);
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
    return { get: (context, id, revision) => this.get(context, id, revision), suites: this.suites };
  }
  async validate(
    context: KnowledgeContext,
    id: string,
    revision: number,
    validatorId: string,
    principal?: KnowledgePrincipal,
  ) {
    return validationModule.validate(this.store, this.validationDeps(), context, id, revision, validatorId, principal);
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
    return validationModule.createValidationRequestFor(this.store, this.validationDeps(), context, id, revision, validatorId, actor, executionEpoch);
  }
  validateWithReceipt(
    context: KnowledgeContext,
    id: string,
    revision: number,
    request: ValidationRequest,
    receipt: ValidationReceipt,
    allowedExecutors: readonly string[],
  ): { receiptDigest: string; state: State; reason?: string; validationScope: 'CONTENT_CLAIMS' | 'TOOL_REGRESSION_ONLY'; duplicate: boolean } {
    return validationModule.validateWithReceipt(this.store, this.validationDeps(), context, id, revision, request, receipt, allowedExecutors);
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
    return validationModule.issueValidationRequest(this.store, this.validationDeps(), principal, input);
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
    return validationModule.applyValidationReceipt(this.store, this.validationDeps(), principal, input);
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
    return validationModule.queryValidationOutcome(this.store, this.validationDeps(), principal, input);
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
    this.get(context, knowledgeId); // throws KNOWLEDGE_NOT_FOUND when invisible
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('KNOWLEDGE_PAGE_INVALID');
    const items = this.store.recentEvents(knowledgeId, offset, limit);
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
    return feedbackLedgerModule.recordFeedback(this.store, this.feedbackDeps(), context, principal, input);
  }
  /** 账本分页：先做可见性判定，再加载任何反馈行。 */
  feedback(
    context: KnowledgeContext,
    knowledgeId: string,
    options: { revision?: number; offset?: number; limit?: number } = {},
  ): { items: FeedbackRecord[]; total: number; offset: number } {
    return feedbackLedgerModule.feedback(this.store, this.feedbackDeps(), context, knowledgeId, options);
  }
  // ── L01-B/C 收口：再验证请求（治理动作） + 运行使用聚合（跨服务读取的显式通道） ─────────
  /** 提出再验证请求：附着到具体修订；同一目标的 OPEN 请求幂等。操作者治理动作，agent 不可发起。 */
  requestRevalidation(
    context: KnowledgeContext,
    principal: KnowledgePrincipal,
    input: { knowledgeId: string; revision?: number; reasonCode: RevalidationRequestRow['reasonCode']; note?: string },
  ): { request: RevalidationRequestRow; duplicate: boolean } {
    return feedbackLedgerModule.requestRevalidation(this.store, this.feedbackDeps(), context, principal, input);
  }
  /** 再验证请求列表：可见性先于加载；行按租户/插件过滤。 */
  revalidationRequests(
    context: KnowledgeContext,
    options: { knowledgeId?: string; state?: 'OPEN' | 'DONE' } = {},
  ): RevalidationRequestRow[] {
    return feedbackLedgerModule.revalidationRequests(this.store, this.feedbackDeps(), context, options);
  }
  /** 人工关闭（已人工复核）：仅 operator；目标必须可见。 */
  resolveRevalidation(context: KnowledgeContext, requestId: string, principal: KnowledgePrincipal): void {
    feedbackLedgerModule.resolveRevalidation(this.store, this.feedbackDeps(), context, requestId, principal);
  }
  /** 控制面在 Run 终态推送的聚合使用账：只有 runId/目标/结局枚举，绝无业务内容或项目标识。
   *  这是评估“失败率/纠后使用”所需的跨服务读取通道（L01-C §7.3），以 L01 允许的审计关系形式存在。 */
  recordRunKnowledgeUsage(
    principal: KnowledgePrincipal,
    input: { runId: string; usages: Array<{ knowledgeId: string; revision: number; outcome: RunKnowledgeOutcome }> },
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
      const feedback = this.store.feedbackCounts(record.knowledgeId, record.revision);
      const applied = this.store.receiptsFor(record.knowledgeId, record.revision);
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
    const resolved = readSnapshot(this.store.path, context);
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
}
