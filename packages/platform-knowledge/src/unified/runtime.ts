/** 统一知识库运行时（设计 V1.0）：把发布版本绑定、决策点闭合、按需检索、采用声明、
 *  依赖边账本、变更传播、自动录入、卫生闸、验证标注、撤回/取代与正式模板授权
 *  组织成平台裁决的完整闭环。模型只提供脱敏查询意图与采用/免查声明；是否检索、
 *  是否闭合、是否被撤回阻断都由平台判定。 */
import { createHash, randomUUID } from 'node:crypto';
import type { PgKnowledgeConn } from '../pg/store/connection.js';
import {
  decisionPointsForScenario,
  decisionPointsOfManifest,
  type KnowledgeManifest,
} from '../manifest.js';
import {
  evaluateDecisionClosure,
  evaluateDecisionTrigger,
  isSkipInvalidated,
  validateSkipDeclaration,
  type TriggerContext,
  type TriggerPlan,
} from './decision.js';
import {
  runUnifiedHygieneGate,
  type HygieneDictionary,
  type UnifiedHygieneCategory,
  type UnifiedHygieneResult,
} from './hygiene-gate.js';
import {
  assertSanitizedQueryIntent,
  hasDeclaredApplicability,
  partitionHits,
  summaryFingerprint,
  toIndexEntry,
  type IndexEntry,
} from './retrieval.js';
import { UnifiedKnowledgeStore, newId, type UnifiedEdgeRow } from './store.js';
import { tokenizeKnowledgeQuery } from './tokenize.js';
import { DEFAULT_RISK_TIER, applyRiskTier, initialRiskTier } from './risk.js';
import {
  bindTemplateFromRelease,
  validateTemplateAuthorization,
  type FrozenTemplateBinding,
  type TemplateAuthorizationInput,
  type TemplateAuthorizationRecord,
} from './template-authorization.js';
import { normalizeRequestTopics, resolveUnifiedTopic } from './topics.js';
import {
  APPLICABILITY_DIMENSIONS,
  asStringArray,
  immutableCopy,
  nonEmpty,
  type AdoptionDeclaration,
  type ApplicabilityDimensions,
  type ChangeCheckResult,
  type ClosureVerdict,
  type ConfirmationState,
  type DecisionPointDeclaration,
  type DecisionRecord,
  type DecisionStatus,
  type EntryKind,
  type EntryStatus,
  type FeedbackReason,
  type FiveElements,
  type KnowledgeLineage,
  type ValidityWindow,
  type IngestTrigger,
  type KnowledgeEntry,
  type KnowledgeHit,
  type KnowledgeRequest,
  type KnowledgeSourceType,
  type KnowledgeType,
  type ScopeCategory,
  type SkipDeclaration,
  type SkipReasonCategory,
  type SourceRecord,
  type TenantScope,
  type UsageRecord,
} from './types.js';

export class UnifiedRuntimeError extends Error {
  constructor(readonly code: string, message: string, readonly details?: unknown) {
    super(`${code}: ${message}`);
    this.name = 'UnifiedRuntimeError';
  }
}

export interface ValidationCaseResult { id: string; group: 'positive' | 'negative' | 'boundary' | string; passed: boolean }
/** 既有 claims/coverage 验证回执（M2）：回执摘要必填；声明 claims 时每条主张须被用例覆盖。 */
export interface UnifiedValidationReceipt {
  receiptDigest: string;
  claims?: string[];
  coverage?: Array<{ claim: string; caseIds: string[] }>;
  executorId?: string;
}
export interface ValidationOutcome {
  suiteId: string;
  suiteVersion: string;
  cases: ValidationCaseResult[];
  exitCode: number;
  exitEvidence: string;
  actor: { actorId: string; kind: string };
  contradictsExistingCase?: boolean;
  receipt?: UnifiedValidationReceipt;
}

export interface UnifiedRuntimeOptions {
  tenant?: TenantScope;
  clock?: () => string;
  hygieneDictionary?: HygieneDictionary;
  /** 依赖边写入器（默认 store.insertEdge）；用于故障注入与恢复验证。 */
  edgeWriter?: (edge: UnifiedEdgeRow) => boolean | void;
  edgeRetry?: { attempts?: number };
  /** 知识服务可用性（D06 断连降级）。 */
  availability?: () => boolean;
  /** 自动验证套件执行器（录入后自动运行；无套件返回 undefined → 保持未验证，不伪造）。 */
  validator?: (entry: KnowledgeEntry) => ValidationOutcome | undefined;
  /** D08 测试钩子：外层核对后、登记提交事务再核对前调用（模拟核对与登记之间发生撤回）。 */
  beforeRegisterCommit?: () => void;
  /** 自动录入最多送检次数，默认 2。 */
  maxHygieneAttempts?: number;
}

export interface TaskBinding {
  runId: string;
  pluginId: string;
  scenario: string;
  releaseVersion: number;
  index: IndexEntry[];
  templates: FrozenTemplateBinding[];
}

interface TaskState {
  runId: string;
  pluginId: string;
  scenario: string;
  releaseVersion: number;
  indexEntries: Map<string, IndexEntry>;
  allKeys: Set<string>;
  loaded: Map<string, KnowledgeEntry>;
  templates: FrozenTemplateBinding[];
  decisions: Map<string, DecisionRecord>;
  watermarkKnown: number;
  releaseMoved: boolean;
  templateInvalidations: string[];
  pendingChanges: ChangeCheckResult['changes'];
  usageKeys: Set<string>;
  targetEdc?: string;
  /** 本任务可见的项目作用域（AC-19 / D-04）：冻结于绑定时刻，缺省仅 shared。 */
  authorizedProjectIds: string[];
}

const keyOf = (knowledgeId: string, revision: number): string => `${knowledgeId}@${revision}`;

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/** 条目内容摘要（M2 迁移归并/幂等判重共用）：只覆盖内容与分类字段，不含来源与时间。 */
export function unifiedContentDigest(input: {
  topics: string[];
  applicability: ApplicabilityDimensions;
  fiveElements: FiveElements;
  knowledgeType: KnowledgeType;
  scopeCategory: ScopeCategory;
}): string {
  return sha256(stable({
    topics: input.topics, applicability: input.applicability, fiveElements: input.fiveElements,
    knowledgeType: input.knowledgeType, scopeCategory: input.scopeCategory,
  }));
}

function normalizeApplicability(value: unknown): ApplicabilityDimensions {
  const out: ApplicabilityDimensions = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const dimension of APPLICABILITY_DIMENSIONS) {
    const raw = (value as Record<string, unknown>)[dimension];
    if (raw === undefined) continue;
    const list = asStringArray(raw);
    if (list.length > 0) out[dimension] = list;
  }
  return out;
}

function normalizeElements(value: unknown): FiveElements {
  const record = (value ?? {}) as Record<string, unknown>;
  return {
    conclusion: typeof record.conclusion === 'string' ? record.conclusion.trim() : '',
    reason: typeof record.reason === 'string' ? record.reason.trim() : '',
    method: typeof record.method === 'string' ? record.method.trim() : '',
    applicability: asStringArray(record.applicability),
    counterexample: asStringArray(record.counterexample),
  };
}

function ensureString(value: unknown, code: string, label: string): string {
  if (!nonEmpty(value)) throw new UnifiedRuntimeError(code, `${label} 不能为空`);
  return value.trim();
}

export interface StartDecisionInput {
  runId: string;
  decisionPointId: string;
  pluginId: string;
  scenario: string;
  declaration?: DecisionPointDeclaration;
  releaseVersion?: number;
  attempt?: number;
  targetEdc?: string;
}

export interface RetrieveInput {
  runId: string;
  decisionPointId: string;
  queryIntent: string;
  releaseVersion?: number;
  attempt?: number;
  targetEdc?: string;
  applicability?: ApplicabilityDimensions;
  extraTopics?: string[];
  /** 本次请求已授权可见的项目（AC-19 / D-04）：缺省只可见 shared，项目条目必须命中授权列表。 */
  authorizedProjectIds?: string[];
  caller?: { actorId?: string; principalKind?: string; businessRole?: string };
  model?: { modelId?: string; agentVersion?: string; contextRef?: string };
  fresh?: boolean;
}

export interface RetrieveOutcome {
  usage: UsageRecord;
  cached: boolean;
  zeroHit: boolean;
  noApplicable: boolean;
  degraded: boolean;
  edcUnadapted: boolean;
  /** 候选超过上限被截断（AC-31）：截断不得记为零命中。 */
  truncated: boolean;
  annotations: string[];
  queryCount: number;
}

export interface IngestExperienceInput {
  trigger: IngestTrigger;
  originPluginId: string;
  knowledgeType: KnowledgeType;
  scopeCategory: ScopeCategory;
  knowledgeId?: string;
  topics: string[];
  applicability?: ApplicabilityDimensions;
  fiveElements: FiveElements;
  source: Partial<SourceRecord> & { pointer?: string; type?: KnowledgeSourceType; registeredBy?: string; registeredAt?: string };
  supersedes?: { knowledgeId: string; revision: number };
  conflictWith?: Array<{ knowledgeId: string; revision: number }>;
  detectConflicts?: boolean;
  /** 作用域（AC-19）：缺省 shared；project 须带 projectId。 */
  scope?: 'shared' | 'project';
  projectId?: string;
  /** 风险分层（AC-21/D-06）：缺省保守 CLINICAL_JUDGMENT，LOW 不被自动采纳。 */
  riskTier?: 'LOW' | 'CLINICAL_JUDGMENT' | 'HIGH';
  /** 有效期（AC-22/AC-45）：到期实时否决；revalidateWhen 为再验证触发数据（M5）。 */
  validity?: ValidityWindow;
  /** 语义类型（M5）；缺省由 knowledgeType 推导。 */
  entryKind?: EntryKind;
  /** 去项目化/泛化血缘（M5）。 */
  lineage?: KnowledgeLineage;
  /** @deprecated 调用方注入卫生字典一律忽略（AC-20：仅允许 runtime 构造参数）。 */
  dictionary?: HygieneDictionary;
  sourceText?: string;
  rewrittenVariants?: string[];
  runId?: string;
  decisionPointId?: string;
  attempt?: number;
  taskRef?: { runId: string; pluginId: string; scenario?: string };
  fileRef?: SourceRecord['fileRef'];
  finalAttempt?: boolean;
}

export interface IngestOutcome {
  status: 'INGESTED' | 'REJECTED';
  entry?: KnowledgeEntry;
  releaseVersion?: number;
  /** 幂等重投：同标识同内容摘要命中既有条目，本次未写入新修订（M2）。 */
  duplicate?: boolean;
  conflicts?: Array<{ knowledgeId: string; revision: number }>;
  validation?: { state: ConfirmationState; revoked?: boolean };
  categories?: UnifiedHygieneCategory[];
  counts?: UnifiedHygieneResult['counts'];
  attempts?: number;
  gapRecorded?: boolean;
}

export interface AdoptInput {
  runId: string;
  decisionPointId: string;
  releaseVersion?: number;
  attempt?: number;
  adoptions: AdoptionDeclaration[];
  sourceTaskId?: string;
}

export interface RegisterArtifactInput {
  runId: string;
  decisionPointId: string;
  releaseVersion?: number;
  attempt?: number;
  artifact: {
    artifactId: string;
    version?: string;
    contentHash?: string;
    state?: 'DRAFT' | 'FINAL' | string;
  };
  humanReview?: { reviewer?: string; approver?: string };
}

const SELF_ASSERT_CONFIRMATION_KEYS = [
  'confirmationState', 'confirmation', 'confirmationDetail', 'validated', 'verified', 'expertConfirmed', 'confirmedBy',
];

const FEEDBACK_REASONS: readonly FeedbackReason[] = [
  'NOT_APPLICABLE', 'INSUFFICIENT_EVIDENCE', 'CONDITION_DIFFERENT', 'CONTRADICTION_SAME_CONDITION', 'DISPROVEN',
];

const POLARITY_NEGATIVE = /(?:不得|禁止|不应|不可|不要|不能|严禁|must\s+not|never|do\s+not|not\s+allowed|prohibited)/i;
const POLARITY_POSITIVE = /(?:应当|必须|应该|可以|应|must|should|always|required|allowed)/i;

function polarityOf(text: string): 'neg' | 'pos' | 'none' {
  const negative = POLARITY_NEGATIVE.test(text);
  const positive = POLARITY_POSITIVE.test(text);
  // 否定词优先：如“不应”同时含肯定字“应”，不得被误判为无极性。
  if (negative) return 'neg';
  if (positive) return 'pos';
  return 'none';
}

function cjkBigrams(text: string): Set<string> {
  const normalized = text.normalize('NFKC').toLowerCase().replace(/[^一-鿿a-z0-9]/g, '');
  const set = new Set<string>();
  for (let i = 0; i + 2 <= normalized.length; i += 1) set.add(normalized.slice(i, i + 2));
  return set;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const item of a) if (b.has(item)) overlap += 1;
  return overlap / (a.size + b.size - overlap);
}

/** 结论矛盾的保守自动识别：主题/适用相同、结论相似度较高且极性相反。 */
function conclusionsConflict(a: FiveElements, b: FiveElements): boolean {
  const pa = polarityOf(a.conclusion);
  const pb = polarityOf(b.conclusion);
  if (pa === 'none' || pb === 'none' || pa === pb) return false;
  return jaccard(cjkBigrams(a.conclusion), cjkBigrams(b.conclusion)) >= 0.45;
}

export class UnifiedKnowledgeRuntime {
  readonly store: UnifiedKnowledgeStore;
  readonly tenant: TenantScope;
  private readonly now: () => string;
  private readonly options: UnifiedRuntimeOptions;
  private readonly manifests = new Map<string, KnowledgeManifest>();
  private readonly tasks = new Map<string, TaskState>();
  private readonly usageCache = new Map<string, UsageRecord>();
  private readonly skipCache = new Map<string, SkipDeclaration>();
  private readonly releasedTemplates = new Map<string, FrozenTemplateBinding[]>();
  private topicsSeeded = false;
  private latestReleaseByTenant = new Map<string, number>();

  constructor(store: UnifiedKnowledgeStore, options: UnifiedRuntimeOptions = {}) {
    this.store = store;
    this.tenant = options.tenant ?? { orgId: 'default', region: 'default' };
    this.now = options.clock ?? (() => new Date().toISOString());
    this.options = options;
  }

  ensureTopics(): void {
    if (this.topicsSeeded) return;
    this.store.seedTopics(this.now());
    this.topicsSeeded = true;
  }

  unifiedTopics(): Array<Record<string, unknown>> {
    this.ensureTopics();
    return this.store.listTopics();
  }

  registerManifest(manifest: KnowledgeManifest): void {
    this.manifests.set(manifest.pluginId, manifest);
  }

  /** 列出某插件场景声明的决策点（供 Worker 步骤钩子与外部接入使用）。 */
  declaredDecisionPoints(pluginId: string, scenario: string): DecisionPointDeclaration[] {
    const manifest = this.manifests.get(pluginId);
    if (!manifest) return [];
    return decisionPointsForScenario(manifest, scenario).map((point) => immutableCopy(point));
  }

  decisionPointDeclaration(pluginId: string, scenario: string, decisionPointId: string): DecisionPointDeclaration | undefined {
    const manifest = this.manifests.get(pluginId);
    if (!manifest) return undefined;
    return decisionPointsForScenario(manifest, scenario).find((point) => point.id === decisionPointId)
      ?? decisionPointsOfManifest(manifest).find((point) => point.id === decisionPointId);
  }

  // ---------------- 发布与任务绑定 ----------------
  publishRelease(input: { templates?: FrozenTemplateBinding[] } = {}): { version: number; watermark: number; entries: number; templates: number } {
    const entries = this.store.listActiveEntries(this.tenant).map((entry) => ({ knowledgeId: entry.knowledgeId, revision: entry.revision }));
    const templateRecords = input.templates ?? this.store.listTemplates(this.tenant)
      .filter((record) => record.status === 'ACTIVE')
      .map((record) => ({
        pluginId: record.pluginId, templateId: record.templateId, version: record.version,
        scenarioFamilies: record.scenarioFamilies, edcFamilies: record.edcFamilies, pageSets: record.pageSets,
      }));
    const published = this.store.publishRelease({ entries, templates: templateRecords, createdAt: this.now() }, this.tenant);
    this.latestReleaseByTenant.set(`${this.tenant.orgId}|${this.tenant.region}`, published.version);
    this.releasedTemplates.set(`${this.tenant.orgId}|${this.tenant.region}|${published.version}`, templateRecords);
    for (const task of this.tasks.values()) {
      if (task.releaseVersion < published.version) task.releaseMoved = true;
    }
    return { ...published, entries: entries.length, templates: templateRecords.length };
  }

  /** 只读检查（迁移对账用）：按 knowledgeId 取当前租户最新统一条目。 */
  inspectEntry(knowledgeId: string): KnowledgeEntry | undefined {
    return this.store.getEntry(knowledgeId, undefined, this.tenant);
  }

  /** 当前租户 ACTIVE 条目总数（迁移对账用）。 */
  activeEntryCount(): number {
    return this.store.countActiveEntries(this.tenant);
  }

  /** 供稿回执反查：同一来源 Run 自动录入的条目摘要（只含标识与状态，不含正文）。 */
  capturesByRun(runId: string): Array<{
    knowledgeId: string; revision: number; status: EntryStatus; confirmationState: ConfirmationState;
    originPluginId: string; trigger: IngestTrigger; runId: string;
  }> {
    const id = ensureString(runId, 'UNIFIED_RUN_INVALID', 'runId');
    return this.store.entriesBySourceRun(id, this.tenant)
      .filter((entry) => entry.source.taskRef?.runId === id)
      .map((entry) => ({
        knowledgeId: entry.knowledgeId, revision: entry.revision, status: entry.status,
        confirmationState: entry.confirmationState, originPluginId: entry.originPluginId,
        trigger: entry.trigger, runId: id,
      }));
  }

  bindTask(input: { runId: string; pluginId: string; scenario: string; releaseVersion?: number; targetEdc?: string; authorizedProjectIds?: string[] }): TaskBinding {
    this.ensureTopics();
    const runId = ensureString(input.runId, 'UNIFIED_RUN_INVALID', 'runId');
    const pluginId = ensureString(input.pluginId, 'UNIFIED_RUN_INVALID', 'pluginId');
    const scenario = ensureString(input.scenario, 'UNIFIED_RUN_INVALID', 'scenario');
    const releaseVersion = input.releaseVersion ?? this.store.currentReleaseVersion(this.tenant);
    const authorizedProjectIds = [...new Set((input.authorizedProjectIds ?? [])
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map((id) => id.trim()))];
    const scope = { authorizedProjectIds };
    const released = this.store.getRelease(releaseVersion, this.tenant);
    const refs = released ? released.entries : this.store.releaseIndex(releaseVersion, this.tenant);
    const entries = refs.length > 0 ? this.store.batchGetEntries(refs, this.tenant, scope) : [];
    const active = entries.filter((entry) => entry.status === 'ACTIVE');
    const indexEntries = new Map<string, IndexEntry>();
    for (const entry of active) indexEntries.set(keyOf(entry.knowledgeId, entry.revision), toIndexEntry(entry));
    const templates = (released?.templates ?? this.releasedTemplates.get(`${this.tenant.orgId}|${this.tenant.region}|${releaseVersion}`) ?? [])
      .filter((item): item is FrozenTemplateBinding => Boolean(item && typeof item === 'object' && 'templateId' in item));
    const releaseKey = `${this.tenant.orgId}|${this.tenant.region}`;
    const currentRelease = this.store.currentReleaseVersion(this.tenant);
    const latestRelease = Math.max(currentRelease, this.latestReleaseByTenant.get(releaseKey) ?? 0, releaseVersion);
    const task: TaskState = {
      runId, pluginId, scenario, releaseVersion, indexEntries, allKeys: new Set(indexEntries.keys()),
      loaded: new Map(), templates, decisions: new Map(), watermarkKnown: this.store.revocationWatermark(this.tenant),
      releaseMoved: releaseVersion < latestRelease, templateInvalidations: [], pendingChanges: [], usageKeys: new Set(),
      authorizedProjectIds,
      ...(input.targetEdc ? { targetEdc: input.targetEdc } : {}),
    };
    this.tasks.set(runId, task);
    this.latestReleaseByTenant.set(releaseKey, latestRelease);
    return {
      runId, pluginId, scenario, releaseVersion,
      index: [...indexEntries.values()].map((entry) => immutableCopy(entry)),
      templates: immutableCopy(templates),
    };
  }

  private taskOf(runId: string): TaskState {
    const task = this.tasks.get(runId);
    if (!task) throw new UnifiedRuntimeError('UNIFIED_TASK_NOT_BOUND', `任务 ${runId} 尚未绑定发布版本`);
    return task;
  }

  private decisionOf(runId: string, decisionPointId: string, releaseVersion?: number, attempt?: number): DecisionRecord | undefined {
    const task = this.tasks.get(runId);
    const cached = task?.decisions.get(decisionPointId);
    if (cached && (releaseVersion === undefined || cached.releaseVersion === releaseVersion)
        && (attempt === undefined || cached.attempt === attempt)) return cached;
    if (attempt !== undefined) {
      if (releaseVersion !== undefined) return this.store.getDecision(this.tenant, runId, decisionPointId, releaseVersion, attempt);
      const latest = this.store.latestDecision(this.tenant, runId, decisionPointId);
      return latest?.attempt === attempt ? latest : undefined;
    }
    return this.store.latestDecision(this.tenant, runId, decisionPointId);
  }

  // ---------------- 决策点 ----------------
  startDecisionPoint(input: StartDecisionInput): DecisionRecord {
    const runId = ensureString(input.runId, 'UNIFIED_RUN_INVALID', 'runId');
    const decisionPointId = ensureString(input.decisionPointId, 'UNIFIED_DECISION_POINT_INVALID', 'decisionPointId');
    let task = this.tasks.get(runId);
    const declaration = input.declaration ?? this.decisionPointDeclaration(input.pluginId, input.scenario, decisionPointId);
    if (!declaration) throw new UnifiedRuntimeError('UNIFIED_DECISION_POINT_NOT_DECLARED', `决策点 ${decisionPointId} 未在插件清单声明`);
    if (!['REQUIRED', 'CONDITIONAL', 'NEVER'].includes(declaration.retrievalRequirement)) {
      throw new UnifiedRuntimeError('UNIFIED_DECISION_POINT_INVALID', '决策点检索要求非法');
    }
    if (!Array.isArray(declaration.topics) || declaration.topics.length === 0) {
      throw new UnifiedRuntimeError('UNIFIED_DECISION_POINT_INVALID', '决策点必须声明主题路由');
    }
    if (declaration.retrievalRequirement === 'REQUIRED' && !nonEmpty(declaration.failurePolicy)) {
      throw new UnifiedRuntimeError('UNIFIED_DECISION_POINT_INVALID', '必查决策点必须声明失败策略');
    }
    if (!task) {
      this.bindTask({ runId, pluginId: input.pluginId, scenario: input.scenario,
        ...(input.releaseVersion !== undefined ? { releaseVersion: input.releaseVersion } : {}),
        ...(input.targetEdc !== undefined ? { targetEdc: input.targetEdc } : {}) });
      task = this.taskOf(runId);
    }
    if (task.pluginId !== input.pluginId || task.scenario !== input.scenario) {
      throw new UnifiedRuntimeError('UNIFIED_DECISION_POINT_CONTEXT_MISMATCH', '决策点上下文与任务绑定不一致');
    }
    if (input.releaseVersion !== undefined && input.releaseVersion !== task.releaseVersion) {
      throw new UnifiedRuntimeError('UNIFIED_RELEASE_BINDING_MISMATCH', '决策点发布版本与任务绑定不一致');
    }
    const existing = task.decisions.get(decisionPointId)
      ?? (input.releaseVersion !== undefined || input.attempt !== undefined
        ? undefined
        : this.store.latestDecision(this.tenant, runId, decisionPointId));
    let attempt: number;
    if (input.attempt !== undefined) {
      if (!Number.isSafeInteger(input.attempt) || input.attempt < 1) throw new UnifiedRuntimeError('UNIFIED_ATTEMPT_INVALID', 'attempt 必须为正整数');
      attempt = input.attempt;
    } else if (!existing) {
      attempt = 1;
    } else if (existing.status === 'OPEN' || existing.status === 'CLOSED') {
      attempt = existing.attempt;
    } else {
      attempt = existing.attempt + 1;
    }
    const releaseVersion = input.releaseVersion ?? task.releaseVersion;
    const at = this.now();
    const record: DecisionRecord = {
      orgId: this.tenant.orgId, region: this.tenant.region, runId, decisionPointId, releaseVersion, attempt,
      pluginId: task.pluginId, scenario: task.scenario || input.scenario, declaration: immutableCopy(declaration),
      status: 'OPEN', createdAt: existing?.attempt === attempt && existing.releaseVersion === releaseVersion ? existing.createdAt : at,
      updatedAt: at,
    };
    this.store.upsertDecision(record);
    task.decisions.set(decisionPointId, record);
    if (input.targetEdc) task.targetEdc = input.targetEdc;
    return record;
  }

  /** 纯触发判定（不访问数据库，D25 ≤50ms）：基于已声明决策点与上下文。 */
  planDecisionTrigger(decisionPoint: DecisionPointDeclaration, context: TriggerContext = {}): TriggerPlan {
    return evaluateDecisionTrigger(decisionPoint, context);
  }

  declareSkip(input: {
    runId: string; decisionPointId: string; releaseVersion?: number; attempt?: number;
    declaration: { reasonCategory: unknown; basis: unknown; effectiveScope: unknown; expiryCondition: unknown };
    actorId?: string;
  }): { skip: SkipDeclaration; verdict: ClosureVerdict } {
    const decision = this.decisionOf(input.runId, input.decisionPointId, input.releaseVersion, input.attempt);
    if (!decision) throw new UnifiedRuntimeError('UNIFIED_DECISION_POINT_NOT_STARTED', '决策点尚未开始');
    const checked = validateSkipDeclaration(decision.declaration, { ...input.declaration, decisionPointId: input.decisionPointId });
    if (decision.declaration.retrievalRequirement === 'REQUIRED' && decision.status !== 'DEGRADED') {
      throw new UnifiedRuntimeError('KNOWLEDGE_REQUIRED_DECISION_POINT_CANNOT_SKIP', '必查决策点仅在知识服务不可用降级时才可留第三类免查声明');
    }
    const at = this.now();
    const skip: SkipDeclaration = {
      runId: decision.runId, decisionPointId: decision.decisionPointId, releaseVersion: decision.releaseVersion,
      attempt: decision.attempt, ...checked, active: true, ...(input.actorId ? { actorId: input.actorId } : {}),
      createdAt: at, updatedAt: at,
    };
    this.store.upsertSkip(skip, this.tenant);
    this.skipCache.set(`${decision.runId}|${decision.decisionPointId}|${decision.releaseVersion}|${decision.attempt}`, skip);
    const verdict = evaluateDecisionClosure({ point: decision.declaration, hasUsage: false, skip });
    const status: DecisionStatus = verdict.status;
    const updated = { ...decision, status, ...(verdict.failureCode ? { failureReason: verdict.failureCode } : {}), updatedAt: at };
    this.store.setDecisionStatus(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion,
      decision.attempt, status, verdict.failureCode, at);
    this.tasks.get(decision.runId)?.decisions.set(decision.decisionPointId, updated);
    return { skip, verdict };
  }

  // ---------------- 检索 ----------------
  retrieve(input: RetrieveInput): RetrieveOutcome {
    const task = this.taskOf(input.runId);
    const decision = this.decisionOf(input.runId, input.decisionPointId, input.releaseVersion, input.attempt);
    if (!decision) throw new UnifiedRuntimeError('UNIFIED_DECISION_POINT_NOT_STARTED', '决策点尚未开始');
    const usageKey = `${decision.runId}|${decision.decisionPointId}|${decision.releaseVersion}|${decision.attempt}`;
    const cachedUsage = this.usageCache.get(usageKey)
      ?? (task.usageKeys.has(usageKey)
        ? this.store.getUsage(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion, decision.attempt)
        : undefined);
    let cachedHasInvalidatedHit = false;
    if (cachedUsage && input.fresh !== true) {
      const cachedCheck = this.checkChanges(decision.runId);
      const invalidKeys = new Set(cachedCheck.changes
        .filter((change) => (change.kind === 'REVOKED' || change.kind === 'SUPERSEDED' || change.kind === 'EXPIRED')
          && change.knowledgeId !== undefined && change.revision !== undefined)
        .map((change) => keyOf(change.knowledgeId!, change.revision!)));
      cachedHasInvalidatedHit = invalidKeys.size > 0 && [...cachedUsage.hits, ...cachedUsage.referenceOnly]
        .some((hit) => invalidKeys.has(keyOf(hit.knowledgeId, hit.revision)));
      if (!cachedHasInvalidatedHit) {
        this.usageCache.set(usageKey, cachedUsage);
        const annotations = cachedUsage.model.annotations ?? [];
        return {
          usage: cachedUsage, cached: true, zeroHit: cachedUsage.zeroHit, noApplicable: cachedUsage.noApplicable,
          degraded: cachedUsage.degraded, edcUnadapted: annotations.includes('目标 EDC 未适配，需人工确认'),
          truncated: false, annotations: [...annotations], queryCount: 0,
        };
      }
    }
    const replacingInvalidatedEvaluation = cachedHasInvalidatedHit;
    const at = this.now();
    const targetEdc = (input.targetEdc ?? task.targetEdc ?? 'unknown').normalize('NFKC').trim().toLowerCase() || 'unknown';
    const request: KnowledgeRequest = {
      taskId: decision.runId,
      runId: decision.runId,
      decisionPointId: decision.decisionPointId,
      pluginId: decision.pluginId,
      scenario: decision.scenario,
      topics: [...new Set([
        ...decision.declaration.topics.map((topic) => resolveUnifiedTopic(topic, decision.pluginId)),
        ...normalizeRequestTopics(decision.pluginId, input.extraTopics ?? []),
      ])],
      applicability: {
        ...normalizeApplicability(decision.declaration.applicability),
        ...normalizeApplicability(input.applicability),
        edcFamilies: [targetEdc],
        scenarioFamilies: [decision.scenario],
      },
      edcFamily: targetEdc,
      caller: {
        actorId: input.caller?.actorId ?? 'model',
        principalKind: input.caller?.principalKind ?? 'agent',
        ...(input.caller?.businessRole ? { businessRole: input.caller.businessRole } : {}),
        roleState: input.caller?.businessRole ? 'BOUND' : 'UNVERIFIED',
      },
      queryIntent: assertSanitizedQueryIntent(input.queryIntent, this.options.hygieneDictionary),
      releaseVersion: decision.releaseVersion,
      attempt: decision.attempt,
      targetEdcAdapted: undefined,
    };

    // D06 知识服务不可用：降级为第三类免查声明，继续可完成部分。
    const available = this.options.availability === undefined ? true : this.options.availability();
    if (!available) {
      const usage: UsageRecord = {
        runId: decision.runId, decisionPointId: decision.decisionPointId, releaseVersion: decision.releaseVersion,
        attempt: decision.attempt, request, hits: [], referenceOnly: [], adoptions: [], zeroHit: false,
        noApplicable: false, degraded: true, artifact: null, model: { ...(input.model ?? {}), annotations: ['知识不可用'] },
        humanReview: {}, createdAt: at, updatedAt: at,
      };
      const inserted = this.store.insertUsage(usage, this.tenant);
      this.usageCache.set(usageKey, inserted.record);
      const updated: DecisionRecord = { ...decision, status: 'DEGRADED', failureReason: 'KNOWLEDGE_SERVICE_UNAVAILABLE', updatedAt: at };
      this.store.setDecisionStatus(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion,
        decision.attempt, 'DEGRADED', 'KNOWLEDGE_SERVICE_UNAVAILABLE', at);
      task.decisions.set(decision.decisionPointId, updated);
      return { usage: inserted.record, cached: false, zeroHit: false, noApplicable: false, degraded: true, edcUnadapted: false, truncated: false, annotations: ['知识不可用'], queryCount: 0 };
    }

    // 检索前核对（D07）：失效条目先从索引移除，再按剩余条目重新检索；台账水位未变时不产生数据库查询。
    const preCheck = this.checkChanges(decision.runId);
    const preCheckInvalid = preCheck.changes.filter((change) => change.kind === 'REVOKED' || change.kind === 'SUPERSEDED' || change.kind === 'EXPIRED');
    for (const change of preCheckInvalid) {
      if (change.knowledgeId !== undefined && change.revision !== undefined) {
        const key = keyOf(change.knowledgeId, change.revision);
        task.indexEntries.delete(key);
        task.loaded.delete(key);
      }
    }
    let queries = preCheck.queryCount ?? 0;

    // 第 1 次查询：主题与标签路由（主题只作召回提示，不是硬边界，D-05；作用域按授权项目过滤，AC-19）。
    // 授权项目以任务绑定冻结值为上限，请求列表只能进一步收窄，不能扩大。
    const authorizedProjectIds = input.authorizedProjectIds === undefined
      ? task.authorizedProjectIds
      : task.authorizedProjectIds.filter((id) => input.authorizedProjectIds!.includes(id));
    const scope = { authorizedProjectIds };
    const routed = this.store.routeRefs(request.topics, this.tenant, scope);
    queries += 1;
    // 第 2 次查询：词法检索（中文 2-gram 词元，AC-28；不再以主题作硬过滤）。
    const terms = tokenizeKnowledgeQuery(request.queryIntent);
    const lexical = terms.length > 0
      ? this.store.lexicalRefs(terms, this.tenant, scope)
      : { refs: [], truncated: false };
    if (terms.length > 0) queries += 1;
    const truncated = routed.truncated || lexical.truncated;
    // 只允许任务启动时冻结的知识范围（在途任务不中途追加自动录入新条目，D35）。
    const refMap = new Map<string, { knowledgeId: string; revision: number }>();
    const notIndexedRefs = new Set<string>();
    for (const ref of [...routed.refs, ...lexical.refs]) {
      const key = keyOf(ref.knowledgeId, ref.revision);
      if (!task.indexEntries.has(key)) { notIndexedRefs.add(key); continue; }
      refMap.set(key, { knowledgeId: ref.knowledgeId, revision: ref.revision });
    }
    const notIndexed = notIndexedRefs.size;
    // 第 3 次查询：批量取条目（一次取回全部候选正文与状态；作用域谓词防越权）。
    const entries = refMap.size > 0 ? this.store.batchGetEntries([...refMap.values()], this.tenant, scope) : [];
    if (refMap.size > 0) queries += 1;
    const activeEntries = entries.filter((entry) => entry.status === 'ACTIVE');
    const partitioned = partitionHits(activeEntries, request, at);
    const hits = partitioned.hits;
    const referenceOnly = partitioned.referenceOnly;
    // 截断不得记为零命中（AC-31）。
    const zeroHit = activeEntries.length === 0 && !truncated;
    const noApplicable = !zeroHit && hits.length === 0 && !truncated;
    const annotations: string[] = [];
    if (truncated) annotations.push('检索结果已截断');
    if (partitioned.edcUnadapted) annotations.push('目标 EDC 未适配，需人工确认');
    for (const hit of hits) task.allKeys.add(keyOf(hit.knowledgeId, hit.revision));
    for (const ref of referenceOnly) task.allKeys.add(keyOf(ref.knowledgeId, ref.revision));
    const usage: UsageRecord = {
      runId: decision.runId, decisionPointId: decision.decisionPointId, releaseVersion: decision.releaseVersion,
      attempt: decision.attempt, request, hits, referenceOnly, adoptions: [], zeroHit, noApplicable, degraded: false,
      artifact: null,
      model: {
        ...(input.model ?? {}),
        ...(annotations.length ? { annotations } : {}),
        // M3 五类检索事实：未收录（冻结范围外）/未召回（在线不判定，交离线评测）/被过滤（不适用）/被截断/未采用（声明前按命中数）。
        facts: {
          notIndexed, notRecalled: null, filtered: partitioned.notApplicable,
          truncated, notAdopted: hits.length,
        },
      },
      humanReview: {}, createdAt: at, updatedAt: at,
    };
    const inserted = this.store.insertUsage(usage, this.tenant);
    let finalUsage = inserted.record;
    if (!inserted.created) {
      const hitsChanged = replacingInvalidatedEvaluation || input.fresh === true
        || stable(inserted.record.hits) !== stable(hits)
        || stable(inserted.record.referenceOnly) !== stable(referenceOnly)
        || inserted.record.zeroHit !== zeroHit || inserted.record.noApplicable !== noApplicable;
      if (hitsChanged) {
        const adoptions = replacingInvalidatedEvaluation || stable(inserted.record.hits) !== stable(hits) ? [] : inserted.record.adoptions;
        this.store.updateUsageEvaluation(this.tenant, inserted.record, {
          request, hits, referenceOnly, adoptions, zeroHit, noApplicable, model: usage.model, at,
        });
        finalUsage = {
          ...inserted.record, request, hits, referenceOnly, adoptions, zeroHit, noApplicable, degraded: false,
          model: usage.model, updatedAt: at,
        };
      }
    }
    this.usageCache.set(usageKey, finalUsage);
    task.usageKeys.add(usageKey);
    // M3/D06：零命中/无适用不使决策点或 Run 失败——如实记录在检索使用账，由闭合账本与缺口队列消费。
    const updatedDecision: DecisionRecord = { ...decision, updatedAt: at };
    task.decisions.set(decision.decisionPointId, updatedDecision);
    return {
      usage: finalUsage, cached: !inserted.created ? true : false, zeroHit, noApplicable, degraded: false,
      edcUnadapted: partitioned.edcUnadapted, truncated,
      annotations: [...(finalUsage.model.annotations ?? annotations)], queryCount: queries,
    };
  }

  recordAdoptions(input: AdoptInput): { usage: UsageRecord; edgesWritten: number } {
    const decision = this.decisionOf(input.runId, input.decisionPointId, input.releaseVersion, input.attempt);
    if (!decision) throw new UnifiedRuntimeError('UNIFIED_DECISION_POINT_NOT_STARTED', '决策点尚未开始');
    const usageKey = `${decision.runId}|${decision.decisionPointId}|${decision.releaseVersion}|${decision.attempt}`;
    const usage = this.usageCache.get(usageKey)
      ?? this.store.getUsage(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion, decision.attempt);
    if (!usage) throw new UnifiedRuntimeError('UNIFIED_USAGE_MISSING', '决策点尚无检索使用记录');
    if (!Array.isArray(input.adoptions)) throw new UnifiedRuntimeError('UNIFIED_ADOPTION_INVALID', '采用声明必须是数组');
    const hitByKey = new Map<string, KnowledgeHit>();
    for (const hit of usage.hits) hitByKey.set(keyOf(hit.knowledgeId, hit.revision), hit);
    const referenceByKey = new Map<string, KnowledgeHit & { referenceReason: string }>();
    for (const hit of usage.referenceOnly) referenceByKey.set(keyOf(hit.knowledgeId, hit.revision), hit);
    const seen = new Set<string>();
    if (usage.hits.length === 0 && input.adoptions.length > 0) {
      throw new UnifiedRuntimeError('UNIFIED_ADOPTION_INVALID', '零命中时不得声明采用任何知识');
    }
    for (const adoption of input.adoptions) {
      if (!adoption || typeof adoption !== 'object' || typeof adoption.knowledgeId !== 'string'
          || !Number.isSafeInteger(adoption.revision) || adoption.revision < 1) {
        throw new UnifiedRuntimeError('UNIFIED_ADOPTION_INVALID', '采用声明形状非法');
      }
      const key = keyOf(adoption.knowledgeId, adoption.revision);
      if (seen.has(key)) throw new UnifiedRuntimeError('UNIFIED_ADOPTION_DUPLICATE', '采用声明重复');
      seen.add(key);
      if (referenceByKey.has(key) && !hitByKey.has(key)) {
        throw new UnifiedRuntimeError('UNIFIED_ADOPTION_NOT_INJECTABLE', '验证未通过或适用条件缺失的知识只能作为参考信息，不采用');
      }
      if (!hitByKey.has(key)) throw new UnifiedRuntimeError('UNIFIED_ADOPTION_UNKNOWN', '采用声明引用了不在命中列表中的知识');
      if (typeof adoption.adopted !== 'boolean' || !nonEmpty(adoption.reason)) {
        throw new UnifiedRuntimeError('UNIFIED_ADOPTION_INVALID', '每条命中都必须声明采用或不采用并给出理由');
      }
    }
    for (const key of hitByKey.keys()) {
      if (!seen.has(key)) throw new UnifiedRuntimeError('UNIFIED_ADOPTION_INCOMPLETE', '模型必须逐条声明每条命中的采用或不采用');
    }
    const at = this.now();
    const edgeWriter = this.options.edgeWriter ?? ((edge: UnifiedEdgeRow) => { this.store.insertEdge(edge); return true; });
    const attemptsLimit = Math.max(1, this.options.edgeRetry?.attempts ?? 3);
    const adopted = input.adoptions.filter((adoption) => adoption.adopted);
    let edgesWritten = 0;
    for (const adoption of adopted) {
      const edge: UnifiedEdgeRow = {
        orgId: this.tenant.orgId, region: this.tenant.region, runId: decision.runId,
        decisionPointId: decision.decisionPointId, releaseVersion: decision.releaseVersion, attempt: decision.attempt,
        knowledgeId: adoption.knowledgeId, revision: adoption.revision, pluginId: decision.pluginId,
        scenarioId: decision.scenario, artifact: {}, decision: { adopted: true, reason: adoption.reason },
        ...(input.sourceTaskId ? { sourceTaskId: input.sourceTaskId } : {}), createdAt: at,
      };
      let lastError: unknown;
      let written = false;
      for (let attempt = 1; attempt <= attemptsLimit; attempt += 1) {
        try {
          edgeWriter(edge);
          written = true;
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!written) {
        this.store.setDecisionStatus(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion,
          decision.attempt, 'INCOMPLETE', 'DEPENDENCY_EDGE_WRITE_FAILED', at);
        const updatedDecision: DecisionRecord = { ...decision, status: 'INCOMPLETE', failureReason: 'DEPENDENCY_EDGE_WRITE_FAILED', updatedAt: at };
        this.tasks.get(decision.runId)?.decisions.set(decision.decisionPointId, updatedDecision);
        throw new UnifiedRuntimeError('DEPENDENCY_EDGE_WRITE_FAILED', '依赖边写入失败，超过重试预算：不得登记产物，决策点标为证据不完整',
          { attempts: attemptsLimit, error: lastError instanceof Error ? lastError.message : String(lastError) });
      }
      edgesWritten += 1;
    }
    const adoptions = input.adoptions.map((adoption) => ({ knowledgeId: adoption.knowledgeId, revision: adoption.revision,
      adopted: adoption.adopted, reason: adoption.reason.trim() }));
    this.store.updateUsageAdoptions(this.tenant, usage, adoptions, at);
    const updatedUsage: UsageRecord = { ...usage, adoptions, updatedAt: at };
    this.usageCache.set(usageKey, updatedUsage);
    return { usage: updatedUsage, edgesWritten };
  }

  closeDecisionPoint(input: { runId: string; decisionPointId: string; releaseVersion?: number; attempt?: number }): ClosureVerdict & {
    annotations: string[]; edcUnadapted: boolean;
  } {
    const task = this.taskOf(input.runId);
    const decision = this.decisionOf(input.runId, input.decisionPointId, input.releaseVersion, input.attempt);
    if (!decision) throw new UnifiedRuntimeError('UNIFIED_DECISION_POINT_NOT_STARTED', '决策点尚未开始');
    const usageKey = `${decision.runId}|${decision.decisionPointId}|${decision.releaseVersion}|${decision.attempt}`;
    const usage = this.usageCache.get(usageKey)
      ?? this.store.getUsage(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion, decision.attempt);
    let skip = this.skipCache.get(usageKey)
      ?? this.store.getSkip(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion, decision.attempt);
    let skipInvalidatedReason: string | undefined;
    const changeCheck = this.checkChanges(decision.runId);
    if (skip && skip.active && isSkipInvalidated(skip, changeCheck.changes)) {
      skipInvalidatedReason = 'knowledge-binding-or-release-change';
      const at = this.now();
      this.store.invalidateSkip(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion,
        decision.attempt, skipInvalidatedReason, at);
      skip = { ...skip, active: false, invalidatedReason: skipInvalidatedReason, updatedAt: at };
      this.skipCache.set(usageKey, skip);
    }
    const verdict = evaluateDecisionClosure({
      point: decision.declaration,
      hasUsage: usage !== undefined,
      ...(usage ? {
        usage: {
          zeroHit: usage.zeroHit, noApplicable: usage.noApplicable, degraded: usage.degraded,
          hitCount: usage.hits.length, adoptionsDeclared: usage.adoptions.length === usage.hits.length,
        },
      } : {}),
      ...(skip ? { skip } : {}),
      ...(skipInvalidatedReason ? { skipInvalidatedReason } : {}),
    });
    const at = this.now();
    const status: DecisionStatus = verdict.closed ? 'CLOSED' : verdict.status;
    const updated: DecisionRecord = {
      ...decision, status, ...(verdict.failureCode ? { failureReason: verdict.failureCode } : {}), updatedAt: at,
    };
    this.store.setDecisionStatus(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion,
      decision.attempt, status, verdict.failureCode, at);
    task.decisions.set(decision.decisionPointId, updated);
    const annotations = [...(usage?.model.annotations ?? [])];
    if (verdict.artifactAnnotation && !annotations.includes(verdict.artifactAnnotation)) annotations.push(verdict.artifactAnnotation);
    return { ...verdict, annotations, edcUnadapted: annotations.includes('目标 EDC 未适配，需人工确认') };
  }

  // ---------------- 变更核对与撤回 ----------------
  private pendingChangeFor(runId: string, kind: ChangeCheckResult['changes'][number]['kind'], knowledgeId: string, revision: number, detail: string, watermark?: number): void {
    const task = this.tasks.get(runId);
    if (!task) return;
    const key = keyOf(knowledgeId, revision);
    if (!task.allKeys.has(key) && !task.indexEntries.has(key)) return;
    if (!task.pendingChanges.some((change) => change.kind === kind && change.knowledgeId === knowledgeId && change.revision === revision)) {
      task.pendingChanges.push({ kind, knowledgeId, revision, detail });
    }
    if (watermark !== undefined && watermark > task.watermarkKnown) task.watermarkKnown = watermark;
  }

  private pushEntryTerminalizedToTasks(kind: 'REVOKED' | 'SUPERSEDED', knowledgeId: string, revision: number, detail: string, watermark?: number): void {
    for (const runId of this.tasks.keys()) this.pendingChangeFor(runId, kind, knowledgeId, revision, detail, watermark);
  }

  checkChanges(runId: string, options: { force?: boolean } = {}): ChangeCheckResult & { queryCount?: number } {
    const task = this.taskOf(runId);
    let queryCount = 0;
    const changes: ChangeCheckResult['changes'] = [];
    const releaseKey = `${this.tenant.orgId}|${this.tenant.region}`;
    const latestRelease = this.latestReleaseByTenant.get(releaseKey);
    if (latestRelease !== undefined && task.releaseVersion < latestRelease) task.releaseMoved = true;
    if (task.releaseMoved) {
      changes.push({ kind: 'RELEASE_MOVED', detail: `任务冻结版本 v${task.releaseVersion}，当前发布已前进` });
    }
    for (const invalidated of task.templateInvalidations) {
      changes.push({ kind: 'TEMPLATE_INVALIDATED', detail: invalidated });
    }
    for (const change of task.pendingChanges) {
      changes.push({ ...change });
    }
    if (options.force === true) {
      const current = this.store.revocationWatermark(this.tenant);
      queryCount += 1;
      if (current !== task.watermarkKnown) {
        const ledger = this.store.revocationLedger(task.watermarkKnown, this.tenant);
        queryCount += 1;
        for (const row of ledger) {
          if (row.watermark > task.watermarkKnown) task.watermarkKnown = row.watermark;
          const key = keyOf(row.knowledgeId, row.revision);
          if (!task.allKeys.has(key) && !task.indexEntries.has(key)) continue;
          const kind: ChangeCheckResult['changes'][number]['kind'] = row.action === 'REVOKED' ? 'REVOKED'
            : row.action === 'SUPERSEDED' ? 'SUPERSEDED' : 'EXPIRED';
          if (!task.pendingChanges.some((change) => change.kind === kind && change.knowledgeId === row.knowledgeId && change.revision === row.revision)) {
            task.pendingChanges.push({ kind, knowledgeId: row.knowledgeId, revision: row.revision, detail: row.reason });
          }
          changes.push({ kind, knowledgeId: row.knowledgeId, revision: row.revision, detail: row.reason });
        }
        task.watermarkKnown = Math.max(task.watermarkKnown, current);
      }
    }
    const deduped: ChangeCheckResult['changes'] = [];
    for (const change of changes) {
      if (deduped.some((item) => item.kind === change.kind && item.knowledgeId === change.knowledgeId
          && item.revision === change.revision && item.detail === change.detail)) continue;
      deduped.push(change);
    }
    const invalidChanges = deduped.filter((change) => change.kind !== 'RELEASE_MOVED');
    return { ok: invalidChanges.length === 0, watermark: task.watermarkKnown, checkedAt: this.now(), changes: deduped, queryCount };
  }

  private invalidateSkipsFor(knowledgeId: string, revision: number, reason: string, at: string): number {
    let invalidated = 0;
    const skips = this.store.listSkips(undefined, this.tenant);
    for (const skip of skips) {
      if (!skip.active) continue;
      const key = keyOf(knowledgeId, revision);
      if (skip.basis.includes(key) || skip.basis.includes(knowledgeId) || skip.effectiveScope.includes(knowledgeId)) {
        this.store.invalidateSkip(this.tenant, skip.runId, skip.decisionPointId, skip.releaseVersion, skip.attempt, reason, at);
        this.skipCache.set(`${skip.runId}|${skip.decisionPointId}|${skip.releaseVersion}|${skip.attempt}`,
          { ...skip, active: false, invalidatedReason: reason, updatedAt: at });
        this.store.setDecisionStatus(this.tenant, skip.runId, skip.decisionPointId, skip.releaseVersion, skip.attempt,
          'PENDING_REDO', 'SKIP_DECLARATION_INVALIDATED', at);
        const task = this.tasks.get(skip.runId);
        const cached = task?.decisions.get(skip.decisionPointId);
        if (task && cached) task.decisions.set(skip.decisionPointId, { ...cached, status: 'PENDING_REDO', failureReason: 'SKIP_DECLARATION_INVALIDATED', updatedAt: at });
        invalidated += 1;
      }
    }
    return invalidated;
  }

  private markAffectedArtifacts(knowledgeId: string, revision: number, at: string): Array<{ runId: string; decisionPointId: string; artifactId?: string }> {
    const edges = this.store.affectedBy(knowledgeId, revision, this.tenant);
    const affected: Array<{ runId: string; decisionPointId: string; artifactId?: string }> = [];
    const seenUsage = new Set<string>();
    for (const edge of edges) {
      affected.push({
        runId: edge.runId, decisionPointId: edge.decisionPointId,
        ...(edge.artifact.artifactId ? { artifactId: edge.artifact.artifactId } : {}),
      });
      const usageKey = `${edge.runId}|${edge.decisionPointId}|${edge.releaseVersion}|${edge.attempt}`;
      if (seenUsage.has(usageKey)) continue;
      seenUsage.add(usageKey);
      const usage = this.store.getUsage(this.tenant, edge.runId, edge.decisionPointId, edge.releaseVersion, edge.attempt);
      if (!usage) continue;
      const current = usage.artifact ?? {};
      const annotations = [...new Set([...(current.annotations ?? []), '依赖已失效知识，待人工确认'])];
      this.store.updateUsageArtifact(this.tenant, usage, { ...current, annotations, invalidated: true }, usage.humanReview, at);
      this.usageCache.set(usageKey, { ...usage, artifact: { ...current, annotations, invalidated: true }, updatedAt: at });
    }
    return affected;
  }

  revokeEntry(input: { knowledgeId: string; revision: number; reason: string; code?: string }):
    { changed: boolean; code?: string; affected: Array<{ runId: string; decisionPointId: string; artifactId?: string }>; invalidatedSkips: number } {
    const entry = this.store.getEntry(input.knowledgeId, input.revision, this.tenant);
    if (!entry) throw new UnifiedRuntimeError('UNIFIED_ENTRY_NOT_FOUND', '知识条目不存在');
    const at = this.now();
    const result = this.store.terminalizeEntry(entry, 'REVOKED', input.reason, at, input.code);
    if (!result.changed) {
      return { changed: false, affected: this.store.affectedBy(entry.knowledgeId, entry.revision, this.tenant)
        .map((edge) => ({ runId: edge.runId, decisionPointId: edge.decisionPointId, ...(edge.artifact.artifactId ? { artifactId: edge.artifact.artifactId } : {}) })),
      invalidatedSkips: 0 };
    }
    this.pushEntryTerminalizedToTasks('REVOKED', entry.knowledgeId, entry.revision, input.reason, result.watermark);
    const invalidatedSkips = this.invalidateSkipsFor(entry.knowledgeId, entry.revision, `REVOKED:${input.reason}`, at);
    const affected = this.markAffectedArtifacts(entry.knowledgeId, entry.revision, at);
    return { changed: true, affected, invalidatedSkips };
  }

  affectedBy(knowledgeId: string, revision: number): Array<{ runId: string; decisionPointId: string; artifactId?: string; scenario?: string }> {
    return this.store.affectedBy(knowledgeId, revision, this.tenant).map((edge) => ({
      runId: edge.runId, decisionPointId: edge.decisionPointId,
      ...(edge.artifact.artifactId ? { artifactId: edge.artifact.artifactId } : {}),
      ...(edge.scenarioId ? { scenario: edge.scenarioId } : {}),
    }));
  }

  // ---------------- 引用与产物登记 ----------------
  citeForDecision(input: { runId: string; decisionPointId: string; releaseVersion?: number; attempt?: number; knowledgeId: string; revision: number }):
    { ok: true; knowledgeId: string; revision: number; contentDigest: string } | { ok: false; code: string; detail: string } {
    const decision = this.decisionOf(input.runId, input.decisionPointId, input.releaseVersion, input.attempt);
    if (!decision) return { ok: false, code: 'UNIFIED_DECISION_POINT_NOT_STARTED', detail: '决策点未开始' };
    const usageKey = `${decision.runId}|${decision.decisionPointId}|${decision.releaseVersion}|${decision.attempt}`;
    const usage = this.usageCache.get(usageKey)
      ?? this.store.getUsage(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion, decision.attempt);
    if (!usage) return { ok: false, code: 'UNIFIED_USAGE_MISSING', detail: '尚无检索记录' };
    const adopted = usage.adoptions.some((item) => item.knowledgeId === input.knowledgeId && item.revision === input.revision && item.adopted);
    if (!adopted) return { ok: false, code: 'UNIFIED_NOT_ADOPTED', detail: '只能引用已声明采用的知识' };
    const changes = this.checkChanges(input.runId, { force: true });
    const invalid = changes.changes.find((change) =>
      (change.kind === 'REVOKED' || change.kind === 'SUPERSEDED' || change.kind === 'EXPIRED')
      && change.knowledgeId === input.knowledgeId && change.revision === input.revision);
    const entry = this.store.getEntry(input.knowledgeId, input.revision, this.tenant);
    if (invalid || entry?.status === 'REVOKED' || entry?.status === 'SUPERSEDED') {
      return { ok: false, code: 'UNIFIED_ENTRY_INVALIDATED', detail: `知识条目已失效（${invalid?.kind ?? entry?.status}），拒绝引用` };
    }
    if (!entry || entry.status !== 'ACTIVE') return { ok: false, code: 'UNIFIED_ENTRY_NOT_ACTIVE', detail: '知识条目非生效状态' };
    return { ok: true, knowledgeId: entry.knowledgeId, revision: entry.revision, contentDigest: entry.contentDigest };
  }

  registerArtifact(input: RegisterArtifactInput): {
    registered: boolean; status: 'REGISTERED' | 'DRAFT' | 'REJECTED'; code?: string; annotations: string[];
    verdict?: ClosureVerdict; affected?: Array<{ knowledgeId: string; revision: number; kind: string }>;
  } {
    const task = this.taskOf(input.runId);
    const decision = this.decisionOf(input.runId, input.decisionPointId, input.releaseVersion, input.attempt);
    if (!decision) return { registered: false, status: 'REJECTED', code: 'UNIFIED_DECISION_POINT_NOT_STARTED', annotations: [] };
    const usageKey = `${decision.runId}|${decision.decisionPointId}|${decision.releaseVersion}|${decision.attempt}`;
    const usage = this.usageCache.get(usageKey)
      ?? this.store.getUsage(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion, decision.attempt);
    const at = this.now();
    if (!nonEmpty(input.artifact?.artifactId)) {
      return { registered: false, status: 'REJECTED', code: 'UNIFIED_ARTIFACT_INVALID', annotations: [] };
    }
    const state = input.artifact.state ?? 'FINAL';
    // 模板版本失效：受影响任务产物暂停登记并标注待确认（设计 6.6 / 5.6）。
    if (task.templateInvalidations.length > 0) {
      this.store.setDecisionStatus(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion,
        decision.attempt, 'PENDING_REDO', 'KNOWLEDGE_TEMPLATE_INVALIDATED', at);
      task.decisions.set(decision.decisionPointId, { ...decision, status: 'PENDING_REDO', failureReason: 'KNOWLEDGE_TEMPLATE_INVALIDATED', updatedAt: at });
      return {
        registered: false, status: 'REJECTED', code: 'KNOWLEDGE_TEMPLATE_INVALIDATED',
        annotations: ['模板版本已失效，待人工确认'],
        verdict: {
          closed: false, status: 'PENDING_REDO', failureCode: 'KNOWLEDGE_TEMPLATE_INVALIDATED',
          reason: '所用模板版本已失效，暂停登记；按场景策略重做或标记待人工确认',
          required: decision.declaration.retrievalRequirement === 'REQUIRED',
          artifactAnnotation: '模板版本已失效，待人工确认',
        },
      };
    }
    // 情境判定决策点合规免查时可能没有检索记录，但产品仍可登记（标注按闭合结论）。
    if (!usage) {
      const skip = this.skipCache.get(usageKey)
        ?? this.store.getSkip(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion, decision.attempt);
      const verdict = evaluateDecisionClosure({ point: decision.declaration, hasUsage: false, ...(skip ? { skip } : {}) });
      if (!verdict.closed) {
        return { registered: false, status: 'REJECTED', code: verdict.failureCode ?? 'UNIFIED_DECISION_NOT_CLOSED', annotations: verdict.artifactAnnotation ? [verdict.artifactAnnotation] : [], verdict };
      }
      const status = state === 'DRAFT' ? 'DRAFT' : 'REGISTERED';
      this.store.setDecisionStatus(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion, decision.attempt, 'CLOSED', null, at);
      task.decisions.set(decision.decisionPointId, { ...decision, status: 'CLOSED', updatedAt: at });
      return { registered: true, status, annotations: verdict.artifactAnnotation ? [verdict.artifactAnnotation] : [], verdict };
    }
    const adoptedKeys = new Set(usage.adoptions.filter((item) => item.adopted).map((item) => keyOf(item.knowledgeId, item.revision)));
    // 闭合校验先于任何写入：必查零命中只能作为草稿并标注待人工确认，不得标记完成；被拒的登记不得污染使用账。
    const skip = this.skipCache.get(usageKey)
      ?? this.store.getSkip(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion, decision.attempt);
    const verdict = evaluateDecisionClosure({
      point: decision.declaration, hasUsage: true,
      usage: {
        zeroHit: usage.zeroHit, noApplicable: usage.noApplicable, degraded: usage.degraded,
        hitCount: usage.hits.length, adoptionsDeclared: usage.adoptions.length === usage.hits.length,
      },
      ...(skip ? { skip } : {}),
    });
    const annotations = [...new Set([
      ...(usage.model.annotations ?? []),
      ...(verdict.artifactAnnotation ? [verdict.artifactAnnotation] : []),
    ])];
    if (!verdict.closed && state !== 'DRAFT') {
      return { registered: false, status: 'REJECTED', code: verdict.failureCode ?? 'UNIFIED_DECISION_NOT_CLOSED', annotations, verdict };
    }
    if (!verdict.closed && state === 'DRAFT' && !annotations.includes('待人工确认')) annotations.push('待人工确认');
    // 外层核对
    const firstCheck = this.checkChanges(input.runId, { force: true });
    const invalidFromFirst = firstCheck.changes.filter((change) =>
      (change.kind === 'REVOKED' || change.kind === 'SUPERSEDED' || change.kind === 'EXPIRED')
      && change.knowledgeId !== undefined && change.revision !== undefined && adoptedKeys.has(keyOf(change.knowledgeId, change.revision)));
    if (invalidFromFirst.length > 0) {
      return { registered: false, status: 'REJECTED', code: 'KNOWLEDGE_DEPENDENCY_INVALIDATED', annotations: ['依赖已失效知识，待人工确认'],
        verdict: { closed: false, status: 'PENDING_REDO', failureCode: 'KNOWLEDGE_DEPENDENCY_INVALIDATED', reason: '产物依赖的条目已失效，暂停登记', required: decision.declaration.retrievalRequirement === 'REQUIRED', artifactAnnotation: '依赖已失效知识，待人工确认' },
        affected: invalidFromFirst.map((change) => ({ knowledgeId: change.knowledgeId!, revision: change.revision!, kind: change.kind })) };
    }
    // D08 钩子（仅测试/受控部署注入）：模拟核对与登记之间发生撤回。
    if (this.options.beforeRegisterCommit !== undefined) this.options.beforeRegisterCommit();
    // 事务内提交时再次核对撤回台账水位、条目当前状态与依赖边；核对不通过即拒绝登记。
    const recheckInvalid: Array<{ knowledgeId: string; revision: number; kind: string }> = [];
    this.store.transaction(() => {
      recheckInvalid.length = 0;
      const current = this.store.revocationWatermark(this.tenant);
      if (current !== task.watermarkKnown) {
        const ledger = this.store.revocationLedger(task.watermarkKnown, this.tenant);
        for (const row of ledger) {
          if (row.watermark > task.watermarkKnown) task.watermarkKnown = row.watermark;
          const key = keyOf(row.knowledgeId, row.revision);
          if (adoptedKeys.has(key)) recheckInvalid.push({ knowledgeId: row.knowledgeId, revision: row.revision, kind: row.action === 'REVOKED' ? 'REVOKED' : row.action === 'SUPERSEDED' ? 'SUPERSEDED' : 'EXPIRED' });
        }
        task.watermarkKnown = Math.max(task.watermarkKnown, current);
      }
      if (recheckInvalid.length > 0) return;
      const adoptedRefs = [...adoptedKeys].map((key) => {
        const index = key.lastIndexOf('@');
        return { knowledgeId: key.slice(0, index), revision: Number(key.slice(index + 1)) };
      });
      if (adoptedRefs.length > 0) {
        const currentEntries = this.store.batchGetEntries(adoptedRefs, this.tenant, { authorizedProjectIds: task.authorizedProjectIds });
        for (const entry of currentEntries) {
          if (entry.status !== 'ACTIVE') {
            recheckInvalid.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, kind: entry.status === 'REVOKED' ? 'REVOKED' : 'SUPERSEDED' });
          }
        }
      }
      if (recheckInvalid.length > 0) return;
      const edges = this.store.edgesForDecision(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion, decision.attempt);
      const edgeKeys = new Set(edges.map((edge) => keyOf(edge.knowledgeId, edge.revision)));
      for (const key of adoptedKeys) {
        if (!edgeKeys.has(key)) {
          const [knowledgeId, revision] = key.split('@');
          recheckInvalid.push({ knowledgeId, revision: Number(revision), kind: 'DEPENDENCY_EDGE_MISSING' });
        }
      }
      if (recheckInvalid.length > 0) return;
      this.store.updateUsageArtifact(this.tenant, usage, {
        artifactId: input.artifact.artifactId,
        ...(input.artifact.version !== undefined ? { version: input.artifact.version } : {}),
        ...(input.artifact.contentHash !== undefined ? { contentHash: input.artifact.contentHash } : {}),
        ...(annotations.length ? { annotations } : {}),
      }, input.humanReview ?? {}, at);
      this.store.updateEdgesArtifact(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion, decision.attempt, {
        artifactId: input.artifact.artifactId,
        ...(input.artifact.version !== undefined ? { version: input.artifact.version } : {}),
        ...(input.artifact.contentHash !== undefined ? { contentHash: input.artifact.contentHash } : {}),
      });
      if (verdict.closed) {
        this.store.setDecisionStatus(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion,
          decision.attempt, 'CLOSED', null, at);
        task.decisions.set(decision.decisionPointId, { ...decision, status: 'CLOSED', updatedAt: at });
      }
    });
    if (recheckInvalid.length > 0) {
      const edgeMissing = recheckInvalid.some((item) => item.kind === 'DEPENDENCY_EDGE_MISSING');
      const code = edgeMissing ? 'DEPENDENCY_EDGE_MISSING' : 'KNOWLEDGE_DEPENDENCY_INVALIDATED';
      this.store.setDecisionStatus(this.tenant, decision.runId, decision.decisionPointId, decision.releaseVersion,
        decision.attempt, edgeMissing ? 'INCOMPLETE' : 'PENDING_REDO', code, at);
      const updated: DecisionRecord = { ...decision, status: edgeMissing ? 'INCOMPLETE' : 'PENDING_REDO', failureReason: code, updatedAt: at };
      task.decisions.set(decision.decisionPointId, updated);
      return { registered: false, status: 'REJECTED', code, annotations: edgeMissing ? ['依赖边缺失，证据不完整，待人工确认'] : ['依赖已失效知识，待人工确认'], affected: recheckInvalid };
    }
    const status = state === 'DRAFT' ? 'DRAFT' : 'REGISTERED';
    this.usageCache.set(usageKey, { ...usage, artifact: { artifactId: input.artifact.artifactId, annotations },
      humanReview: input.humanReview ?? {}, updatedAt: at });
    return { registered: true, status, annotations, verdict };
  }

  // ---------------- 自动录入、验证标注与反馈 ----------------
  ingestExperience(input: IngestExperienceInput): IngestOutcome {
    this.ensureTopics();
    const raw = input as unknown as Record<string, unknown>;
    for (const key of SELF_ASSERT_CONFIRMATION_KEYS) {
      if (raw[key] !== undefined) {
        throw new UnifiedRuntimeError('KNOWLEDGE_CONFIRMATION_FORBIDDEN', '模型或工具不得自行标注“验证通过”或“专家确认”');
      }
    }
    const now = this.now();
    const originalPlugin = ensureString(input.originPluginId, 'UNIFIED_INGEST_INVALID', 'originPluginId');
    const TRIGGERS: readonly string[] = ['MANUAL', 'REFERENCE', 'ZERO_HIT', 'NO_APPLICABLE_KNOWLEDGE', 'USER_CORRECTION', 'HUMAN_BETTER_PRACTICE', 'LEGACY_MIGRATION'];
    if (!TRIGGERS.includes(input.trigger)) throw new UnifiedRuntimeError('UNIFIED_INGEST_INVALID', '自动录入触发情形非法');
    if (!['METHOD', 'BUSINESS_RULE', 'EDC_ADAPTATION'].includes(input.knowledgeType)) {
      throw new UnifiedRuntimeError('UNIFIED_TEMPLATE_REQUIRES_AUTHORIZATION', '知识类型非法：正式模板须独立授权，其余为方法/业务口径/EDC 适配');
    }
    if (!['GENERAL', 'OPERATIONAL', 'STATISTICAL', 'MEDICAL'].includes(input.scopeCategory)) {
      throw new UnifiedRuntimeError('UNIFIED_INGEST_INVALID', '口径类别非法');
    }
    if (!input.source || typeof input.source !== 'object' || Array.isArray(input.source)) {
      throw new UnifiedRuntimeError('UNIFIED_INGEST_SOURCE_REQUIRED', '必须登记知识来源');
    }
    if (input.knowledgeId !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(input.knowledgeId)) {
      throw new UnifiedRuntimeError('UNIFIED_INGEST_INVALID', '知识标识非法');
    }
    if (input.fileRef !== undefined) {
      if (typeof input.fileRef !== 'object' || !nonEmpty(input.fileRef.value) || !/^[a-f0-9]{64}$/i.test(input.fileRef.value)
          || !nonEmpty(input.fileRef.keyVersion)) {
        throw new UnifiedRuntimeError('UNIFIED_INGEST_INVALID', '文件来源只接受带密钥版本的不可逆引用');
      }
    }
    if (!Array.isArray(input.topics) || input.topics.length === 0) {
      throw new UnifiedRuntimeError('UNIFIED_INGEST_INVALID', '知识主题不能为空');
    }
    const topics = input.topics.map((topic) => resolveUnifiedTopic(topic, originalPlugin));
    if (topics.length === 0) throw new UnifiedRuntimeError('UNIFIED_INGEST_INVALID', '知识主题不能为空');
    const applicability = normalizeApplicability(input.applicability);
    const fiveElements = normalizeElements(input.fiveElements);
    // AC-20：调用方注入卫生字典一律忽略，只使用 runtime 构造期字典，防止经请求体夹带白名单/词典。
    const dictionary: HygieneDictionary = { ...(this.options.hygieneDictionary ?? {}) };
    // 作用域与项目隔离（AC-19 / D-04）：project 必须带非空 projectId；缺省 shared。
    const scope = input.scope === 'project' ? 'project' : 'shared';
    const projectId = scope === 'project' ? (typeof input.projectId === 'string' ? input.projectId.trim() : '') : undefined;
    if (scope === 'project' && (projectId === undefined || projectId.length === 0)) {
      throw new UnifiedRuntimeError('UNIFIED_SCOPE_PROJECT_REQUIRED', '项目作用域知识必须声明 projectId');
    }
    const riskTier = initialRiskTier(input.riskTier);
    if (input.entryKind !== undefined && !['experience', 'rule', 'exemplar'].includes(input.entryKind)) {
      throw new UnifiedRuntimeError('UNIFIED_INGEST_INVALID', 'entryKind 非法');
    }
    let validity: ValidityWindow | undefined;
    if (input.validity !== undefined) {
      const { validFrom, validUntil, revalidateWhen } = input.validity ?? {};
      for (const [label, value] of [['validFrom', validFrom], ['validUntil', validUntil]] as const) {
        if (value !== undefined && !Number.isFinite(Date.parse(value))) {
          throw new UnifiedRuntimeError('UNIFIED_VALIDITY_INVALID', `${label} 必须是可解析的时间`);
        }
      }
      if (validFrom !== undefined && validUntil !== undefined && Date.parse(validFrom) >= Date.parse(validUntil)) {
        throw new UnifiedRuntimeError('UNIFIED_VALIDITY_INVALID', 'validFrom 必须早于 validUntil');
      }
      let normalizedRevalidate: ValidityWindow['revalidateWhen'];
      if (revalidateWhen !== undefined) {
        if (!revalidateWhen || typeof revalidateWhen !== 'object' || Array.isArray(revalidateWhen)) {
          throw new UnifiedRuntimeError('UNIFIED_VALIDITY_INVALID', 'revalidateWhen 形状非法');
        }
        const threshold = revalidateWhen.negativeFeedbackThreshold;
        if (threshold !== undefined && (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > 64)) {
          throw new UnifiedRuntimeError('UNIFIED_VALIDITY_INVALID', 'negativeFeedbackThreshold 非法');
        }
        normalizedRevalidate = {
          ...(Array.isArray(revalidateWhen.standardVersions) ? { standardVersions: asStringArray(revalidateWhen.standardVersions) } : {}),
          ...(Array.isArray(revalidateWhen.toolVersions) ? { toolVersions: asStringArray(revalidateWhen.toolVersions) } : {}),
          ...(threshold !== undefined ? { negativeFeedbackThreshold: threshold } : {}),
        };
      }
      if (validFrom !== undefined || validUntil !== undefined || normalizedRevalidate !== undefined) {
        validity = {
          ...(validFrom !== undefined ? { validFrom } : {}),
          ...(validUntil !== undefined ? { validUntil } : {}),
          ...(normalizedRevalidate !== undefined ? { revalidateWhen: normalizedRevalidate } : {}),
        };
      }
    }
    // 条目记录的全部标识字段（含来源指针/任务引用/文件引用/主题/取代关系）统一纳入卫生扫描。
    const hygieneMetadata = {
      source: input.source,
      ...(input.fileRef ? { fileRef: input.fileRef } : {}),
      ...(input.taskRef ? { taskRef: input.taskRef } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.decisionPointId ? { decisionPointId: input.decisionPointId } : {}),
      ...(input.knowledgeId !== undefined ? { knowledgeId: input.knowledgeId } : {}),
      ...(input.supersedes ? { supersedesId: input.supersedes.knowledgeId, supersedesRevision: input.supersedes.revision } : {}),
      topics,
    };
    const hygiene = runUnifiedHygieneGate({
      fiveElements, metadata: hygieneMetadata as Record<string, unknown>, dictionary,
      ...(input.sourceText ? { sourceText: input.sourceText } : {}),
      ...(input.rewrittenVariants ? { rewrittenVariants: input.rewrittenVariants } : {}),
    });
    const attempt = Number.isSafeInteger(input.attempt) && (input.attempt ?? 0) >= 1 ? input.attempt! : 1;
    if (hygiene.decision === 'REJECT') {
      this.store.recordRejection(this.tenant, {
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.decisionPointId ? { decisionPointId: input.decisionPointId } : {}),
        trigger: input.trigger, attempt, categories: hygiene.rejectedCategories, createdAt: now,
      });
      const maxAttempts = this.options.maxHygieneAttempts ?? 2;
      if (attempt >= maxAttempts || input.finalAttempt === true) {
        const gapId = newId('gap');
        this.store.recordGap(this.tenant, {
          gapId, ...(input.runId ? { runId: input.runId } : {}),
          ...(input.decisionPointId ? { decisionPointId: input.decisionPointId } : {}),
          trigger: input.trigger, attempts: attempt, categories: hygiene.rejectedCategories,
          payloadDigest: sha256(stable(input.fiveElements)), createdAt: now,
        });
        return { status: 'REJECTED', categories: hygiene.rejectedCategories, counts: hygiene.counts, attempts: attempt, gapRecorded: true };
      }
      return { status: 'REJECTED', categories: hygiene.rejectedCategories, counts: hygiene.counts, attempts: attempt, gapRecorded: false };
    }
    if (!['AUTO_INGEST', 'HUMAN_EXPERT', 'REFERENCE', 'LEGACY_MIGRATION'].includes(input.source.type ?? 'AUTO_INGEST')) {
      throw new UnifiedRuntimeError('UNIFIED_INGEST_INVALID', '来源类型非法');
    }
    const source: SourceRecord = {
      type: (input.source.type ?? (input.trigger === 'MANUAL' || input.trigger === 'REFERENCE' ? 'REFERENCE' : 'AUTO_INGEST')) as KnowledgeSourceType,
      pointer: ensureString(input.source.pointer, 'UNIFIED_INGEST_SOURCE_REQUIRED', '来源可核对指针'),
      registeredBy: ensureString(input.source.registeredBy, 'UNIFIED_INGEST_SOURCE_REQUIRED', '登记人'),
      registeredAt: input.source.registeredAt ?? now,
      ...(input.fileRef ? { fileRef: input.fileRef } : {}),
      ...(input.taskRef ?? (input.runId ? { runId: input.runId, pluginId: originalPlugin } : undefined)
        ? { taskRef: input.taskRef ?? { runId: input.runId!, pluginId: originalPlugin } } : {}),
    };
    const contentDigest = unifiedContentDigest({ topics, applicability, fiveElements, knowledgeType: input.knowledgeType, scopeCategory: input.scopeCategory });
    let knowledgeId: string;
    let revision: number;
    let supersedes: { knowledgeId: string; revision: number } | undefined;
    if (input.supersedes) {
      const old = this.store.getEntry(input.supersedes.knowledgeId, input.supersedes.revision, this.tenant);
      if (!old) throw new UnifiedRuntimeError('UNIFIED_SUPERSEDES_NOT_FOUND', '被取代的旧条目不存');
      const latest = this.store.latestRevisionNumber(old.knowledgeId, this.tenant);
      if (latest > old.revision) {
        // 幂等重投（M2）：同一取代内容重复投递返回既有候选/修订（含已晋升），不产生新修订、不覆盖新修订。
        const latestEntry = this.store.getEntry(old.knowledgeId, latest, this.tenant);
        if (latestEntry && latestEntry.supersedes?.revision === old.revision && latestEntry.contentDigest === contentDigest) {
          return { status: 'INGESTED', entry: latestEntry, duplicate: true };
        }
      }
      if (old.status !== 'ACTIVE') throw new UnifiedRuntimeError('UNIFIED_SUPERSEDES_TERMINAL', '旧条目已处于终态，不能再次取代');
      if (latest !== old.revision) throw new UnifiedRuntimeError('UNIFIED_SUPERSEDES_NOT_LATEST', '只能取代当前最新修订');
      if (input.knowledgeId !== undefined && input.knowledgeId !== old.knowledgeId) {
        throw new UnifiedRuntimeError('UNIFIED_SUPERSEDES_ID_MISMATCH', '取代旧条目必须沿用同一条目标识生成新修订');
      }
      knowledgeId = old.knowledgeId;
      revision = old.revision + 1;
      supersedes = { knowledgeId: old.knowledgeId, revision: old.revision };
    } else {
      knowledgeId = input.knowledgeId ?? newId('uk');
      const existingLatest = this.store.getEntry(knowledgeId, undefined, this.tenant);
      if (existingLatest) {
        // 幂等重投（M2）：同标识同内容摘要返回既有条目，不产生新修订、不覆盖新修订。
        if (existingLatest.contentDigest === contentDigest) {
          return { status: 'INGESTED', entry: existingLatest, duplicate: true };
        }
        throw new UnifiedRuntimeError('UNIFIED_REVISION_REQUIRES_SUPERSEDES', '修订不可修改；更正须声明 supersedes 生成新修订');
      }
      revision = 1;
    }
    const entry: KnowledgeEntry = {
      orgId: this.tenant.orgId, region: this.tenant.region, knowledgeId, revision,
      originPluginId: originalPlugin, knowledgeType: input.knowledgeType, scopeCategory: input.scopeCategory,
      scope, ...(projectId !== undefined ? { projectId } : {}), riskTier, ...(validity !== undefined ? { validity } : {}),
      ...(input.entryKind !== undefined ? { entryKind: input.entryKind } : {}),
      ...(input.lineage !== undefined ? { lineage: JSON.parse(JSON.stringify(input.lineage)) as KnowledgeLineage } : {}),
      topics, applicability, applicabilityDeclared: hasDeclaredApplicability(applicability),
      content: fiveElements, source, trigger: input.trigger, confirmationState: 'UNVERIFIED', confirmationDetail: {},
      // 取代有效条目的新修订先作为候选写入，不进入发布版本；验证/专家确认通过后才切换（M1/D01）。
      status: supersedes ? 'CANDIDATE' : 'ACTIVE', conflictWith: [], contentDigest, ...(supersedes ? { supersedes } : {}),
      createdAt: now, updatedAt: now,
    };
    let releaseVersion: number | undefined;
    this.store.transaction(() => {
      this.store.insertEntry(entry);
      if (!supersedes) releaseVersion = this.store.appendEntryToCurrentRelease(entry, now, this.tenant);
    });
    const conflicts = supersedes ? [] : this.recordConflictsFor(entry, input.conflictWith, input.trigger !== 'LEGACY_MIGRATION' && input.detectConflicts !== false, now);
    let finalEntry = this.store.getEntry(knowledgeId, revision, this.tenant) ?? entry;
    let validation: IngestOutcome['validation'];
    if (this.options.validator) {
      let outcome: ValidationOutcome | undefined;
      try { outcome = this.options.validator(finalEntry); } catch { outcome = undefined; }
      if (outcome) {
        validation = this.applyValidationResult({ ...outcome, knowledgeId, revision });
        finalEntry = this.store.getEntry(knowledgeId, revision, this.tenant) ?? finalEntry;
      }
    }
    return { status: 'INGESTED', entry: finalEntry, releaseVersion, conflicts, ...(validation ? { validation } : {}) };
  }

  /** 候选修订通过验证或专家确认后原子切换（M1/D01）：旧版入台账为 SUPERSEDED，候选转 ACTIVE 并追加当前发布版本。 */
  private promoteCandidate(candidate: KnowledgeEntry, at: string): number | undefined {
    const ref = candidate.supersedes;
    if (!ref) return undefined;
    const old = this.store.getEntry(ref.knowledgeId, ref.revision, this.tenant);
    if (!old) throw new UnifiedRuntimeError('UNIFIED_SUPERSEDES_NOT_FOUND', '被取代的旧条目不存');
    if (old.status !== 'ACTIVE') throw new UnifiedRuntimeError('UNIFIED_SUPERSEDES_TERMINAL', '旧条目已处于终态，不能再次取代');
    let releaseVersion: number | undefined;
    let watermark: number | undefined;
    this.store.transaction(() => {
      const terminal = this.store.terminalizeEntry(old, 'SUPERSEDED', `SUPERSEDED_BY:${candidate.knowledgeId}@${candidate.revision}`, at, 'CORRECTION_SUPERSEDED');
      watermark = terminal.watermark;
      this.store.activateCandidate(candidate, at);
      const active = this.store.getEntry(candidate.knowledgeId, candidate.revision, this.tenant) ?? { ...candidate, status: 'ACTIVE' as const };
      releaseVersion = this.store.appendEntryToCurrentRelease(active, at, this.tenant);
    });
    const detail = `SUPERSEDED_BY:${candidate.knowledgeId}@${candidate.revision}`;
    this.pushEntryTerminalizedToTasks('SUPERSEDED', ref.knowledgeId, ref.revision, detail, watermark);
    this.invalidateSkipsFor(ref.knowledgeId, ref.revision, `SUPERSEDED:${candidate.knowledgeId}@${candidate.revision}`, at);
    this.markAffectedArtifacts(ref.knowledgeId, ref.revision, at);
    return releaseVersion;
  }

  private recordConflictsFor(entry: KnowledgeEntry, explicit: Array<{ knowledgeId: string; revision: number }> | undefined,
    detect: boolean, at: string): Array<{ knowledgeId: string; revision: number }> {
    const conflicts: Array<{ knowledgeId: string; revision: number }> = [];
    const addConflict = (other: KnowledgeEntry): void => {
      if (other.knowledgeId === entry.knowledgeId && other.revision === entry.revision) return;
      if (conflicts.some((item) => item.knowledgeId === other.knowledgeId && item.revision === other.revision)) return;
      conflicts.push({ knowledgeId: other.knowledgeId, revision: other.revision });
      this.store.recordConflict({ knowledgeId: entry.knowledgeId, revision: entry.revision }, { knowledgeId: other.knowledgeId, revision: other.revision }, at, this.tenant);
      const entryConflicts = [...entry.conflictWith, { knowledgeId: other.knowledgeId, revision: other.revision }];
      entry.conflictWith = entryConflicts;
      this.store.updateConflictWith(entry, entryConflicts, at);
      const otherConflicts = [...other.conflictWith, { knowledgeId: entry.knowledgeId, revision: entry.revision }];
      this.store.updateConflictWith(other, otherConflicts, at);
    };
    for (const ref of explicit ?? []) {
      const other = this.store.getEntry(ref.knowledgeId, ref.revision, this.tenant);
      if (other && other.status === 'ACTIVE') addConflict(other);
    }
    if (detect && entry.topics.length > 0) {
      // 冲突检测只在同可见作用域内比较（AC-19）：项目条目只见 shared + 本项目，共享条目只见 shared。
      const scopeFilter = entry.scope === 'project' && entry.projectId
        ? { authorizedProjectIds: [entry.projectId] }
        : { authorizedProjectIds: [] };
      const refs = this.store.routeRefs([entry.topics[0]], this.tenant, scopeFilter).refs.slice(0, 200);
      const others = this.store.batchGetEntries(refs, this.tenant, scopeFilter)
        .filter((other) => other.status === 'ACTIVE' && other.knowledgeId !== entry.knowledgeId)
        .filter((other) => other.topics.some((topic) => entry.topics.includes(topic)))
        .filter((other) => stable(other.applicability) === stable(entry.applicability));
      for (const other of others) {
        if (conclusionsConflict(entry.content, other.content)) addConflict(other);
      }
    }
    return conflicts;
  }

  /** 验证套件录入后自动运行的结果标注（D34/D22）：只认真实进程退出证据与齐全用例；
   *  空覆盖/重放/漂移不记为通过。与既有用例结论相反时立即撤回。 */
  applyValidationResult(input: ValidationOutcome & { knowledgeId: string; revision: number }):
    { state: ConfirmationState; revoked?: boolean; outcome: 'PASSED' | 'FAILED' } {
    if (!input.actor || (input.actor.kind !== 'service' && input.actor.kind !== 'validator') || !nonEmpty(input.actor.actorId)) {
      throw new UnifiedRuntimeError('KNOWLEDGE_VALIDATION_ACTOR_FORBIDDEN', '只有服务身份可以运行验证并标注验证结果');
    }
    const entry = this.store.getEntry(input.knowledgeId, input.revision, this.tenant);
    if (!entry) throw new UnifiedRuntimeError('UNIFIED_ENTRY_NOT_FOUND', '知识条目不存在');
    if (entry.status !== 'ACTIVE' && entry.status !== 'CANDIDATE') return { state: entry.confirmationState, outcome: 'FAILED', revoked: true };
    const at = this.now();
    const suiteId = ensureString(input.suiteId, 'UNIFIED_VALIDATION_INVALID', 'suiteId');
    const suiteVersion = ensureString(input.suiteVersion, 'UNIFIED_VALIDATION_INVALID', 'suiteVersion');
    const cases = Array.isArray(input.cases) ? input.cases : [];
    const groups = new Set(cases.map((item) => item.group));
    const caseIds = cases.map((item) => item.id);
    const complete = groups.has('positive') && groups.has('negative') && groups.has('boundary')
      && cases.every((item) => typeof item.id === 'string' && item.id.trim() !== '' && typeof item.passed === 'boolean')
      && new Set(caseIds).size === caseIds.length;
    const evidenceOk = Number.isSafeInteger(input.exitCode) && nonEmpty(input.exitEvidence);
    const passed = complete && evidenceOk && input.exitCode === 0 && cases.every((item) => item.passed);
    const outcome: 'PASSED' | 'FAILED' = passed ? 'PASSED' : 'FAILED';
    // 既有 claims/coverage 验证回执接入（M2）：摘要必填，声明主张须全部被真实用例覆盖，否则拒收回执。
    const normalizedCases = cases.map((item) => ({ id: item.id, group: item.group, passed: item.passed }));
    let receiptScope: Record<string, unknown> | undefined;
    if (input.receipt !== undefined) {
      const receipt = input.receipt;
      if (!receipt || typeof receipt.receiptDigest !== 'string' || !/^[a-f0-9]{64}$/i.test(receipt.receiptDigest)) {
        throw new UnifiedRuntimeError('UNIFIED_VALIDATION_RECEIPT_INVALID', '验证回执必须带 64 位十六进制摘要');
      }
      const claims = Array.isArray(receipt.claims)
        ? [...new Set(receipt.claims.filter((claim): claim is string => typeof claim === 'string' && claim.trim() !== ''))]
        : [];
      const coverage = Array.isArray(receipt.coverage)
        ? receipt.coverage.filter((item) => item && typeof item.claim === 'string' && Array.isArray(item.caseIds))
        : [];
      const caseSet = new Set(caseIds);
      for (const claim of claims) {
        const covered = coverage.find((item) => item.claim === claim
          && item.caseIds.some((id) => typeof id === 'string' && caseSet.has(id)));
        if (!covered) throw new UnifiedRuntimeError('UNIFIED_VALIDATION_RECEIPT_INCOMPLETE', '验证回执未覆盖全部声明主张');
      }
      receiptScope = {
        receiptDigest: receipt.receiptDigest.toLowerCase(), claims,
        coverage: coverage.map((item) => ({ claim: item.claim, caseIds: [...item.caseIds] })),
        ...(receipt.executorId ? { executorId: receipt.executorId } : {}),
      };
    }
    // 重复投递幂等（M2）：同套件/同结果/同用例/同回执摘要不重复记录、不重复晋升。
    const duplicate = this.store.listValidations(entry.knowledgeId, entry.revision, this.tenant).find((record) =>
      record.suiteId === suiteId && record.suiteVersion === suiteVersion && record.outcome === outcome
      && record.actorId === input.actor.actorId && stable(record.cases) === stable(normalizedCases)
      && stable((record.validationScope as Record<string, unknown>).receiptDigest ?? null) === stable(receiptScope?.receiptDigest ?? null));
    if (duplicate) return { state: entry.confirmationState, outcome };
    this.store.recordValidation({
      orgId: this.tenant.orgId, region: this.tenant.region, knowledgeId: entry.knowledgeId, revision: entry.revision,
      suiteId, suiteVersion, outcome,
      validationScope: { groups: [...groups], complete, evidenceOk, ...(receiptScope ?? {}) },
      cases: normalizedCases,
      exitCode: Number.isSafeInteger(input.exitCode) ? input.exitCode : -1,
      exitEvidence: String(input.exitEvidence ?? '').slice(0, 2000), actorId: input.actor.actorId, createdAt: at,
    });
    const detail = {
      verifiedAt: at,
      validationScope: { suiteId, suiteVersion, cases: cases.map((item) => item.id) },
    };
    if (outcome === 'PASSED') {
      this.store.updateConfirmation(entry, 'VERIFIED', detail, at);
      // 候选修订验证通过后才切换生效（M1/D01）；未通过时旧版继续有效。
      if (entry.status === 'CANDIDATE') {
        this.promoteCandidate({ ...entry, status: 'ACTIVE', confirmationState: 'VERIFIED', confirmationDetail: detail }, at);
      }
      const currentTier = entry.riskTier ?? DEFAULT_RISK_TIER;
      const nextTier = applyRiskTier(currentTier, { next: 'LOW', channel: 'validator', validationPassed: true });
      if (nextTier !== currentTier) this.store.updateRiskTier(entry, nextTier, at);
      return { state: 'VERIFIED', outcome };
    }
    this.store.updateConfirmation(entry, 'FAILED', detail, at);
    this.store.recordCorrection(this.tenant, {
      knowledgeId: entry.knowledgeId, revision: entry.revision, kind: 'VALIDATION_FAILED',
      detail: `suite=${suiteId}@${suiteVersion}`, createdAt: at,
    });
    if (input.contradictsExistingCase === true && entry.status === 'ACTIVE') {
      this.revokeEntry({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: 'VALIDATION_CONTRADICTS_EXISTING_CASE', code: 'VALIDATION_FAILED' });
      return { state: 'FAILED', revoked: true, outcome };
    }
    return { state: 'FAILED', outcome };
  }

  confirmExpert(input: { knowledgeId: string; revision: number; expert: { id: string; confirmedAt?: string };
    actor: { actorId: string; kind: string } }): KnowledgeEntry {
    if (!input.actor || input.actor.kind !== 'expert' || !nonEmpty(input.actor.actorId)) {
      throw new UnifiedRuntimeError('KNOWLEDGE_EXPERT_CONFIRMATION_FORBIDDEN', '专家确认只能由具名专家事后作出，模型与工具不得自行标注');
    }
    const expertId = ensureString(input.expert?.id, 'UNIFIED_EXPERT_CONFIRMATION_INVALID', '专家标识');
    const entry = this.store.getEntry(input.knowledgeId, input.revision, this.tenant);
    if (!entry) throw new UnifiedRuntimeError('UNIFIED_ENTRY_NOT_FOUND', '知识条目不存在');
    if (entry.status !== 'ACTIVE' && entry.status !== 'CANDIDATE') throw new UnifiedRuntimeError('UNIFIED_ENTRY_NOT_ACTIVE', '仅生效或候选条目可专家确认');
    const at = input.expert.confirmedAt ?? this.now();
    const detail = { ...entry.confirmationDetail, expert: { id: expertId, confirmedAt: at } };
    this.store.updateConfirmation(entry, 'EXPERT_CONFIRMED', detail, this.now());
    // 候选修订经专家确认后才切换生效（M1/D01）。
    if (entry.status === 'CANDIDATE') {
      this.promoteCandidate({ ...entry, status: 'ACTIVE', confirmationState: 'EXPERT_CONFIRMED', confirmationDetail: detail }, at);
    }
    return this.store.getEntry(entry.knowledgeId, entry.revision, this.tenant) ?? { ...entry, confirmationState: 'EXPERT_CONFIRMED', confirmationDetail: detail };
  }

  /** 用户纠正按原因分流（AC-21 / §4.1）：不再按次数全局撤回；仅“已证伪”单次确证即停用并追踪影响。 */
  recordUserCorrection(input: {
    knowledgeId: string; revision: number; runId?: string; detail?: string;
    reason?: FeedbackReason; decisionPointId?: string; actorId?: string;
  }): { corrections: number; revoked: boolean; reason: FeedbackReason } {
    const at = this.now();
    const reason = (input.reason ?? 'NOT_APPLICABLE') as FeedbackReason;
    if (!FEEDBACK_REASONS.includes(reason)) {
      throw new UnifiedRuntimeError('UNIFIED_FEEDBACK_REASON_INVALID', '反馈原因不在允许范围');
    }
    const entry = this.store.getEntry(input.knowledgeId, input.revision, this.tenant);
    if (!entry) throw new UnifiedRuntimeError('UNIFIED_ENTRY_NOT_FOUND', '知识条目不存在');
    this.store.insertFeedback({
      orgId: this.tenant.orgId, region: this.tenant.region, knowledgeId: input.knowledgeId, revision: input.revision,
      reason,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.decisionPointId ? { decisionPointId: input.decisionPointId } : {}),
      ...(input.detail ? { detail: input.detail } : {}),
      ...(input.actorId ? { actorId: input.actorId } : {}),
      createdAt: at,
    });
    // 保留纠正台账用于归因与重复纠正触发归因，但不以累计次数触发全局撤回。
    const count = this.store.recordCorrection(this.tenant, {
      knowledgeId: input.knowledgeId, revision: input.revision, kind: 'USER_CORRECTION',
      ...(input.runId ? { runId: input.runId } : {}),
      detail: input.detail ? `${reason}:${input.detail}` : reason, createdAt: at,
    });
    let revoked = false;
    if (reason === 'DISPROVEN' && entry.status === 'ACTIVE') {
      this.revokeEntry({ knowledgeId: input.knowledgeId, revision: input.revision, reason: 'USER_FEEDBACK_DISPROVEN', code: 'USER_FEEDBACK_DISPROVEN' });
      revoked = true;
    }
    return { corrections: count, revoked, reason };
  }

  /** 任务/轮次结束：对零命中/无适用知识的必查或情境决策点自动录入本次经验并登记缺口（D31）。 */
  ingestAtTaskEnd(input: {
    trigger: IngestTrigger; originPluginId: string; knowledgeType: KnowledgeType; scopeCategory: ScopeCategory;
    knowledgeId?: string; topics: string[]; applicability?: ApplicabilityDimensions; fiveElements: FiveElements;
    source: IngestExperienceInput['source']; runId?: string; decisionPointId?: string;
    sourceText?: string; rewrittenVariants?: string[];
  }): IngestOutcome {
    return this.ingestExperience({ ...input, trigger: input.trigger });
  }

  // ---------------- 正式模板 ----------------
  authorizeTemplate(input: Omit<TemplateAuthorizationInput, 'pluginId' | 'templateId' | 'version' | 'sha256' | 'signedBy' | 'authorizedAt' | 'origin' | 'bytes'> & TemplateAuthorizationInput):
    TemplateAuthorizationRecord & { orgId: string; region: string } {
    const record = validateTemplateAuthorization(input);
    const stored = this.store.insertTemplate({
      orgId: this.tenant.orgId, region: this.tenant.region,
      pluginId: record.pluginId, templateId: record.templateId, version: record.version, sha256: record.sha256,
      signedBy: record.signedBy, authorizedAt: record.authorizedAt, origin: record.origin, hygiene: record.hygiene,
      scenarioFamilies: record.scenarioFamilies, edcFamilies: record.edcFamilies, pageSets: record.pageSets,
      status: 'ACTIVE', createdAt: this.now(),
    });
    this.store.supersedeOtherTemplates(record.pluginId, record.templateId, record.version, this.tenant);
    return { ...record, orgId: stored.orgId, region: stored.region };
  }

  bindTemplateForTask(runId: string, context: { pluginId: string; scenarioFamilies?: string[]; edcFamilies?: string[]; pageSets?: string[]; templateSelector?: unknown }): FrozenTemplateBinding | undefined {
    const task = this.taskOf(runId);
    return bindTemplateFromRelease(task.templates, context);
  }

  revokeTemplate(input: { pluginId: string; templateId: string; version: number }): { revoked: boolean } {
    const existing = this.store.getTemplate(input.pluginId, input.templateId, input.version, this.tenant);
    if (!existing) return { revoked: false };
    this.store.revokeTemplate(this.tenant, input.pluginId, input.templateId, input.version);
    for (const task of this.tasks.values()) {
      const marker = `template:${input.pluginId}/${input.templateId}@${input.version}`;
      if (task.templates.some((template) => template.pluginId === input.pluginId && template.templateId === input.templateId && template.version === input.version)
          && !task.templateInvalidations.includes(marker)) {
        task.templateInvalidations.push(marker);
      }
    }
    return { revoked: true };
  }

  // ---------------- 免查抽样、挑战与恢复 ----------------
  auditSkips(input: { samplePct?: number; min?: number; seed?: string } = {}): SkipDeclaration[] {
    const active = this.store.listSkips(undefined, this.tenant).filter((skip) => skip.active
      && skip.reasonCategory === 'NO_BUSINESS_JUDGMENT');
    const pct = input.samplePct ?? 5;
    const min = input.min ?? 20;
    const size = Math.min(active.length, Math.max(min, Math.ceil(active.length * pct / 100)));
    const seed = input.seed ?? this.now().slice(0, 10);
    return [...active]
      .sort((a, b) => sha256(`${seed}|${a.runId}|${a.decisionPointId}|${a.attempt}`)
        .localeCompare(sha256(`${seed}|${b.runId}|${b.decisionPointId}|${b.attempt}`)))
      .slice(0, size);
  }

  challengeSkip(input: { runId: string; decisionPointId: string; releaseVersion: number; attempt: number; reason: string; actorId?: string }):
    { invalidated: boolean; modelEvaluations: number } {
    const skip = this.store.getSkip(this.tenant, input.runId, input.decisionPointId, input.releaseVersion, input.attempt);
    if (!skip) throw new UnifiedRuntimeError('UNIFIED_SKIP_NOT_FOUND', '免查声明不存在');
    const at = this.now();
    if (skip.active) {
      this.store.invalidateSkip(this.tenant, input.runId, input.decisionPointId, input.releaseVersion, input.attempt,
        `UNFOUNDED:${input.reason}`, at);
      this.skipCache.set(`${input.runId}|${input.decisionPointId}|${input.releaseVersion}|${input.attempt}`,
        { ...skip, active: false, invalidatedReason: `UNFOUNDED:${input.reason}`, updatedAt: at });
      this.store.setDecisionStatus(this.tenant, input.runId, input.decisionPointId, input.releaseVersion, input.attempt,
        'PENDING_REDO', 'SKIP_DECLARATION_UNFOUNDED', at);
      const task = this.tasks.get(input.runId);
      const cached = task?.decisions.get(input.decisionPointId);
      if (task && cached) task.decisions.set(input.decisionPointId, { ...cached, status: 'PENDING_REDO', failureReason: 'SKIP_DECLARATION_UNFOUNDED', updatedAt: at });
    }
    const usage = this.store.getUsage(this.tenant, input.runId, input.decisionPointId, input.releaseVersion, input.attempt);
    const modelId = usage?.model.modelId;
    const evaluations = this.store.recordModelEvaluation(this.tenant, {
      ...(modelId ? { modelId } : {}), runId: input.runId, decisionPointId: input.decisionPointId,
      kind: 'SKIP_DECLARATION_UNFOUNDED', detail: input.reason, createdAt: at,
    });
    return { invalidated: skip.active, modelEvaluations: evaluations };
  }

  /** 平台闭合事实汇总（供控制面终态门禁读取）：每个决策点最新尝试的检索/免查事实。 */
  evaluateRunClosure(runId: string): {
    runId: string;
    releaseVersion: number | null;
    decisions: Array<{
      decisionPointId: string;
      retrievalRequirement: DecisionPointDeclaration['retrievalRequirement'];
      hasRetrievalRecord: boolean;
      zeroHit: boolean;
      noApplicable: boolean;
      degraded: boolean;
      skip?: { reasonCategory: SkipReasonCategory; active: boolean; complete: boolean };
    }>;
  } {
    const decisions = this.store.listDecisions(runId, this.tenant);
    const latest = new Map<string, DecisionRecord>();
    for (const decision of decisions) {
      const current = latest.get(decision.decisionPointId);
      if (!current || decision.attempt > current.attempt || (decision.attempt === current.attempt && decision.releaseVersion > current.releaseVersion)) {
        latest.set(decision.decisionPointId, decision);
      }
    }
    const usages = this.store.listUsageByRun(runId, this.tenant);
    const skips = this.store.listSkips(runId, this.tenant);
    let releaseVersion: number | null = null;
    const facts = [...latest.values()].sort((a, b) => a.decisionPointId.localeCompare(b.decisionPointId)).map((decision) => {
      if (releaseVersion === null || decision.releaseVersion > releaseVersion) releaseVersion = decision.releaseVersion;
      const usage = usages.find((item) => item.decisionPointId === decision.decisionPointId
        && item.releaseVersion === decision.releaseVersion && item.attempt === decision.attempt);
      const skip = skips.find((item) => item.decisionPointId === decision.decisionPointId
        && item.releaseVersion === decision.releaseVersion && item.attempt === decision.attempt);
      return {
        decisionPointId: decision.decisionPointId,
        retrievalRequirement: decision.declaration.retrievalRequirement,
        hasRetrievalRecord: usage !== undefined,
        zeroHit: usage?.zeroHit === true,
        noApplicable: usage?.noApplicable === true,
        degraded: usage?.degraded === true,
        ...(skip ? { skip: { reasonCategory: skip.reasonCategory, active: skip.active, complete: true } } : {}),
      };
    });
    return { runId, releaseVersion, decisions: facts };
  }

  /** 服务重启恢复（D11）：依据已登记的使用记录与依赖边恢复决策点状态，未闭合的重新判定。 */
  recoverRun(runId: string): { runId: string; releaseVersion?: number; unclosed: DecisionRecord[]; pendingRedo: DecisionRecord[]; usageCount: number } {
    const decisions = this.store.listDecisions(runId, this.tenant);
    const latest = new Map<string, DecisionRecord>();
    for (const decision of decisions) {
      const current = latest.get(decision.decisionPointId);
      if (!current || decision.attempt > current.attempt || (decision.attempt === current.attempt && decision.releaseVersion > current.releaseVersion)) {
        latest.set(decision.decisionPointId, decision);
      }
    }
    const usage = this.store.listUsageByRun(runId, this.tenant);
    const unclosed: DecisionRecord[] = [];
    const pendingRedo: DecisionRecord[] = [];
    for (const decision of latest.values()) {
      if (decision.status === 'PENDING_REDO') { pendingRedo.push(decision); continue; }
      if (decision.status === 'CLOSED') continue;
      let verdict: ClosureVerdict;
      const record = usage.find((item) => item.decisionPointId === decision.decisionPointId
        && item.releaseVersion === decision.releaseVersion && item.attempt === decision.attempt);
      const skip = record ? undefined : this.store.getSkip(this.tenant, runId, decision.decisionPointId, decision.releaseVersion, decision.attempt);
      if (record) {
        verdict = evaluateDecisionClosure({
          point: decision.declaration, hasUsage: true,
          usage: { zeroHit: record.zeroHit, noApplicable: record.noApplicable, degraded: record.degraded,
            hitCount: record.hits.length, adoptionsDeclared: record.adoptions.length === record.hits.length },
        });
      } else {
        verdict = evaluateDecisionClosure({ point: decision.declaration, hasUsage: false, ...(skip ? { skip } : {}) });
      }
      if (verdict.closed) {
        this.store.setDecisionStatus(this.tenant, runId, decision.decisionPointId, decision.releaseVersion,
          decision.attempt, 'CLOSED', null, this.now());
      } else {
        unclosed.push(decision);
        this.store.setDecisionStatus(this.tenant, runId, decision.decisionPointId, decision.releaseVersion,
          decision.attempt, verdict.status, verdict.failureCode, this.now());
      }
    }
    return { runId, unclosed, pendingRedo, usageCount: usage.length };
  }

  // ---------------- 反馈闭环辅助 ----------------
  listConflicts(): Array<Record<string, unknown>> {
    return this.store.listConflicts(this.tenant);
  }

  resolveConflict(input: { winner: { knowledgeId: string; revision: number }; loser: { knowledgeId: string; revision: number };
    rationale: string; actorId: string }): { resolved: boolean; loserRevoked: boolean } {
    const at = this.now();
    this.store.resolveConflict(input.winner, input.loser, input.rationale, at, this.tenant);
    const winner = this.store.getEntry(input.winner.knowledgeId, input.winner.revision, this.tenant);
    if (winner) {
      const remaining = winner.conflictWith.filter((item) => !(item.knowledgeId === input.loser.knowledgeId && item.revision === input.loser.revision));
      this.store.updateConflictWith(winner, remaining, at);
    }
    const loser = this.store.getEntry(input.loser.knowledgeId, input.loser.revision, this.tenant);
    let loserRevoked = false;
    if (loser && loser.status === 'ACTIVE') {
      this.revokeEntry({ knowledgeId: loser.knowledgeId, revision: loser.revision, reason: `CONFLICT_RESOLVED_AGAINST:${input.rationale}`, code: 'CONFLICT_LOSER' });
      loserRevoked = true;
    }
    return { resolved: true, loserRevoked };
  }

  /** 存储接口透传：读取单条（供调试/测试）。 */
  getEntry(knowledgeId: string, revision?: number): KnowledgeEntry | undefined {
    return this.store.getEntry(knowledgeId, revision, this.tenant);
  }

  listValidations(knowledgeId: string, revision: number) {
    return this.store.listValidations(knowledgeId, revision, this.tenant);
  }

  listRejections(runId?: string) {
    return this.store.listRejections(runId, this.tenant);
  }

  listGaps() {
    return this.store.listGaps(this.tenant);
  }

  /** 只读任务绑定事实（诊断、插件统一适配与钩子回归用）：无绑定返回 undefined。 */
  taskBinding(runId: string): {
    runId: string; pluginId: string; scenario: string; releaseVersion: number; indexCount: number; releaseMoved: boolean;
    index: IndexEntry[]; authorizedProjectIds: string[]; targetEdc?: string;
  } | undefined {
    const task = this.tasks.get(runId);
    if (!task) return undefined;
    return {
      runId, pluginId: task.pluginId, scenario: task.scenario, releaseVersion: task.releaseVersion,
      indexCount: task.indexEntries.size, releaseMoved: task.releaseMoved,
      index: [...task.indexEntries.values()].map((entry) => immutableCopy(entry)),
      authorizedProjectIds: [...task.authorizedProjectIds],
      ...(task.targetEdc ? { targetEdc: task.targetEdc } : {}),
    };
  }

  /** 当前统一运行时租户范围（只读；适配层/简报缓存键用）。 */
  tenantScope(): TenantScope {
    return { orgId: this.tenant.orgId, region: this.tenant.region };
  }

  /** 按标识读取条目（M3 统一 read 工具）：项目作用域须在授权项目内，未知授权默认不可见。 */
  readEntry(input: { knowledgeId: string; revision?: number; authorizedProjectIds?: string[] }): KnowledgeEntry | undefined {
    const entry = this.store.getEntry(input.knowledgeId, input.revision, this.tenant);
    if (!entry) return undefined;
    if (entry.scope === 'project') {
      const authorized = input.authorizedProjectIds ?? [];
      if (!entry.projectId || !authorized.includes(entry.projectId)) return undefined;
    }
    return entry;
  }

  /** 统一学习信号/缺口接收（M2/D03）：零命中/无适用/纠正/QC/评审/决定信号统一登记到待学习队列，
   *  只建记录、不凭空生成规则；同一 eventId 或同 run/决策点/触发幂等。 */
  reportGap(input: {
    runId?: string; decisionPointId?: string; eventId?: string;
    trigger: string;
    attempts?: number; categories?: string[]; payloadDigest?: string;
    consequence?: 'CRITICAL' | 'HIGH' | 'NORMAL' | 'LOW'; owner?: string;
  }): { gapId: string; duplicate: boolean } {
    const triggers: readonly string[] = ['ZERO_HIT', 'NO_APPLICABLE_KNOWLEDGE', 'USER_CORRECTION',
      'QC_COMPLETED', 'DECISION_APPROVED', 'REVIEW_COMMENTED', 'REVISION_MANUAL_EDITED'];
    if (!triggers.includes(input.trigger)) {
      throw new UnifiedRuntimeError('UNIFIED_GAP_TRIGGER_INVALID', '学习信号/缺口触发不在允许范围');
    }
    if (!nonEmpty(input.runId ?? '') && !nonEmpty(input.decisionPointId ?? '') && !nonEmpty(input.eventId ?? '')) {
      throw new UnifiedRuntimeError('UNIFIED_GAP_TARGET_REQUIRED', '缺口必须关联运行、决策点或事件');
    }
    const existing = this.store.listGaps(this.tenant).find((gap) => (input.eventId
      ? gap.eventId === input.eventId && gap.trigger === input.trigger
      : gap.trigger === input.trigger
        && (gap.runId ?? undefined) === input.runId
        && (gap.decisionPointId ?? undefined) === input.decisionPointId));
    if (existing) return { gapId: existing.gapId, duplicate: true };
    const gapId = newId('gap');
    this.store.recordGap(this.tenant, {
      gapId,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.decisionPointId ? { decisionPointId: input.decisionPointId } : {}),
      ...(input.eventId ? { eventId: input.eventId } : {}),
      trigger: input.trigger,
      attempts: Number.isSafeInteger(input.attempts) && (input.attempts ?? 0) > 0 ? input.attempts! : 1,
      categories: Array.isArray(input.categories) ? input.categories.filter((item): item is string => typeof item === 'string') : [],
      ...(input.payloadDigest ? { payloadDigest: input.payloadDigest } : {}),
      createdAt: this.now(),
      status: 'OPEN',
      ...(input.consequence ? { consequence: input.consequence } : {}),
      ...(input.owner ? { owner: input.owner } : {}),
    });
    return { gapId, duplicate: false };
  }

  // ---------------- M5 跨项目复用：有效期/再验证/补盲队列/去项目化 ----------------
  /** 当前租户 ACTIVE 条目清单（只读；Practice Brief / 再验证队列/补盲统计用）。 */
  listActiveEntries(): KnowledgeEntry[] {
    return this.store.listActiveEntries(this.tenant);
  }

  currentReleaseVersion(): number {
    return this.store.currentReleaseVersion(this.tenant);
  }

  revocationWatermark(): number {
    return this.store.revocationWatermark(this.tenant);
  }

  /** 再验证队列（M5）：到期/即将到期/连续负反馈达阈值/标准或工具版本变更触发。未评估的条目不自动放行。 */
  revalidationQueue(input: { now?: string; currentStandardVersion?: string; currentToolVersion?: string } = {}): Array<{
    knowledgeId: string; revision: number; validUntil?: string; confirmationState: ConfirmationState;
    reasons: Array<{ type: 'EXPIRED' | 'EXPIRING' | 'NEGATIVE_FEEDBACK' | 'STANDARD_VERSION' | 'TOOL_VERSION'; detail?: string }>;
  }> {
    const now = input.now ?? this.now();
    const nowMs = Date.parse(now);
    const out: Array<{
      knowledgeId: string; revision: number; validUntil?: string; confirmationState: ConfirmationState;
      reasons: Array<{ type: 'EXPIRED' | 'EXPIRING' | 'NEGATIVE_FEEDBACK' | 'STANDARD_VERSION' | 'TOOL_VERSION'; detail?: string }>;
    }> = [];
    for (const entry of this.store.listActiveEntries(this.tenant)) {
      const reasons: Array<{ type: 'EXPIRED' | 'EXPIRING' | 'NEGATIVE_FEEDBACK' | 'STANDARD_VERSION' | 'TOOL_VERSION'; detail?: string }> = [];
      const validUntil = entry.validity?.validUntil;
      if (validUntil !== undefined && Number.isFinite(Date.parse(validUntil)) && Number.isFinite(nowMs)) {
        const untilMs = Date.parse(validUntil);
        if (untilMs <= nowMs) reasons.push({ type: 'EXPIRED', detail: validUntil });
        else if (untilMs - nowMs <= 30 * 86_400_000) reasons.push({ type: 'EXPIRING', detail: validUntil });
      }
      const revalidate = entry.validity?.revalidateWhen;
      const negative = this.store.countNegativeFeedback(entry.knowledgeId, entry.revision, this.tenant);
      const threshold = revalidate?.negativeFeedbackThreshold;
      if (threshold !== undefined && negative >= threshold) {
        reasons.push({ type: 'NEGATIVE_FEEDBACK', detail: `negative=${negative}>=threshold=${threshold}` });
      }
      if (input.currentStandardVersion && revalidate?.standardVersions?.length
          && !revalidate.standardVersions.includes(input.currentStandardVersion)) {
        reasons.push({ type: 'STANDARD_VERSION', detail: input.currentStandardVersion });
      }
      if (input.currentToolVersion && revalidate?.toolVersions?.length
          && !revalidate.toolVersions.includes(input.currentToolVersion)) {
        reasons.push({ type: 'TOOL_VERSION', detail: input.currentToolVersion });
      }
      if (reasons.length > 0) {
        out.push({
          knowledgeId: entry.knowledgeId, revision: entry.revision,
          ...(validUntil !== undefined ? { validUntil } : {}),
          confirmationState: entry.confirmationState, reasons,
        });
      }
    }
    return out.sort((a, b) => a.knowledgeId.localeCompare(b.knowledgeId) || a.revision - b.revision);
  }

  /** 再验证通过后续期（M5）：仅已确认（VERIFIED/EXPERT_CONFIRMED）条目可由验证者/专家/服务身份续期；
   *  到期的 ACTIVE 条目续期后恢复可注入（不改变内容摘要与状态）。 */
  renewValidity(input: {
    knowledgeId: string; revision: number; validUntil?: string | null;
    renewalBasis: 'VALIDATION' | 'EXPERT';
    actor: { actorId: string; kind: string };
    revalidateWhen?: ValidityWindow['revalidateWhen'];
  }): KnowledgeEntry {
    if (!input.actor || !nonEmpty(input.actor.actorId)) {
      throw new UnifiedRuntimeError('UNIFIED_REVALIDATION_FORBIDDEN', '续期必须有明确执行者');
    }
    if (input.renewalBasis === 'EXPERT' && input.actor.kind !== 'expert') {
      throw new UnifiedRuntimeError('UNIFIED_REVALIDATION_FORBIDDEN', '专家续期只能由专家身份执行');
    }
    if (input.renewalBasis === 'VALIDATION' && input.actor.kind !== 'validator' && input.actor.kind !== 'service') {
      throw new UnifiedRuntimeError('UNIFIED_REVALIDATION_FORBIDDEN', '验证续期只能由验证者或服务身份执行');
    }
    const entry = this.store.getEntry(input.knowledgeId, input.revision, this.tenant);
    if (!entry) throw new UnifiedRuntimeError('UNIFIED_ENTRY_NOT_FOUND', '知识条目不存在');
    if (entry.status !== 'ACTIVE') throw new UnifiedRuntimeError('UNIFIED_ENTRY_NOT_ACTIVE', '仅生效条目可续期');
    if (entry.confirmationState !== 'VERIFIED' && entry.confirmationState !== 'EXPERT_CONFIRMED') {
      throw new UnifiedRuntimeError('UNIFIED_REVALIDATION_REQUIRES_CONFIRMATION', '未确认条目不得续期：须先通过验证或专家确认');
    }
    const now = this.now();
    let validUntil: string | undefined;
    if (input.validUntil !== undefined && input.validUntil !== null) {
      if (!Number.isFinite(Date.parse(input.validUntil))) {
        throw new UnifiedRuntimeError('UNIFIED_VALIDITY_INVALID', 'validUntil 必须是可解析的时间');
      }
      const nowMs = Date.parse(now);
      if (Number.isFinite(nowMs) && Date.parse(input.validUntil) <= nowMs) {
        throw new UnifiedRuntimeError('UNIFIED_VALIDITY_INVALID', '续期后的 validUntil 必须晚于当前时间');
      }
      validUntil = input.validUntil;
    }
    const nextValidity: ValidityWindow = {
      ...(entry.validity?.validFrom !== undefined ? { validFrom: entry.validity.validFrom } : {}),
      ...(validUntil !== undefined ? { validUntil } : {}),
      ...((input.revalidateWhen ?? entry.validity?.revalidateWhen) !== undefined
        ? { revalidateWhen: input.revalidateWhen ?? entry.validity?.revalidateWhen } : {}),
    };
    this.store.updateValidity(entry, nextValidity, now);
    return this.store.getEntry(entry.knowledgeId, entry.revision, this.tenant) ?? { ...entry, validity: nextValidity, updatedAt: now };
  }

  /** 补盲队列（M5）：未解决缺口按业务后果权重与未覆盖程度（重复出现次数）排序，带责任人。 */
  priorityGapQueue(input: { consequenceWeights?: Partial<Record<'CRITICAL' | 'HIGH' | 'NORMAL' | 'LOW', number>> } = {}): Array<{
    gapId: string; trigger: string; attempts: number; categories: string[];
    consequence: 'CRITICAL' | 'HIGH' | 'NORMAL' | 'LOW'; owner?: string; priority: number;
  }> {
    const weights = { CRITICAL: 40, HIGH: 30, NORMAL: 20, LOW: 10, ...(input.consequenceWeights ?? {}) };
    return this.store.listGaps(this.tenant)
      .filter((gap) => (gap.status ?? 'OPEN') === 'OPEN')
      .map((gap) => {
        const consequence = gap.consequence ?? 'NORMAL';
        const priority = weights[consequence] + Math.min(gap.attempts, 10) * 2 + (gap.decisionPointId ? 1 : 0);
        return {
          gapId: gap.gapId, trigger: gap.trigger, attempts: gap.attempts, categories: [...gap.categories],
          consequence, ...(gap.owner ? { owner: gap.owner } : {}), priority,
        };
      })
      .sort((a, b) => b.priority - a.priority || a.gapId.localeCompare(b.gapId));
  }

  /** 补盲处置结果（M5）：RESOLVED 必须关联已确认的新经验（独立样例验证通过才关闭缺口）；
   *  DISMISSED（确认不适用）必须给出依据。重复处置幂等返回既有结果。 */
  resolveGap(input: {
    gapId: string; outcome: 'RESOLVED' | 'DISMISSED'; resolution: string; owner?: string;
    consequence?: 'CRITICAL' | 'HIGH' | 'NORMAL' | 'LOW'; actorId?: string;
    verifiedBy?: { knowledgeId: string; revision: number };
  }): { gapId: string; status: 'RESOLVED' | 'DISMISSED'; resolvedAt: string; duplicate: boolean } {
    const gap = this.store.listGaps(this.tenant).find((item) => item.gapId === input.gapId);
    if (!gap) throw new UnifiedRuntimeError('UNIFIED_GAP_NOT_FOUND', '缺口不存在');
    if ((gap.status ?? 'OPEN') !== 'OPEN') {
      return { gapId: gap.gapId, status: gap.status === 'DISMISSED' ? 'DISMISSED' : 'RESOLVED',
        resolvedAt: gap.resolvedAt ?? this.now(), duplicate: true };
    }
    if (!nonEmpty(input.resolution)) {
      throw new UnifiedRuntimeError('UNIFIED_GAP_RESOLUTION_REQUIRED', '关闭缺口必须给处置结果或依据');
    }
    if (input.outcome === 'RESOLVED') {
      if (!input.verifiedBy) {
        throw new UnifiedRuntimeError('UNIFIED_GAP_VERIFICATION_REQUIRED', '缺口关闭须关联通过独立验证的新经验');
      }
      const entry = this.store.getEntry(input.verifiedBy.knowledgeId, input.verifiedBy.revision, this.tenant);
      if (!entry || entry.status !== 'ACTIVE'
          || (entry.confirmationState !== 'VERIFIED' && entry.confirmationState !== 'EXPERT_CONFIRMED')) {
        throw new UnifiedRuntimeError('UNIFIED_GAP_VERIFICATION_REQUIRED', '缺口关闭须关联已确认（VERIFIED/EXPERT_CONFIRMED）的经验条目');
      }
    }
    const at = this.now();
    this.store.updateGap(this.tenant, input.gapId, {
      status: input.outcome,
      resolution: input.resolution,
      resolvedAt: at,
      ...(input.owner !== undefined ? { owner: input.owner } : {}),
      ...(input.consequence !== undefined ? { consequence: input.consequence } : {}),
    });
    return { gapId: input.gapId, status: input.outcome, resolvedAt: at, duplicate: false };
  }

  /** 去项目化泛化（M5）：项目条目改写为参数化共享内容后新建共享条目并保留血缘；
   *  原项目条目原地不变（不自动提级）；卫生闸复检不通过按拒绝处理。 */
  deprojectizeEntry(input: {
    knowledgeId: string; revision: number; newKnowledgeId: string;
    fiveElements?: FiveElements; topics?: string[]; applicability?: ApplicabilityDimensions;
    source: IngestExperienceInput['source'];
    trigger?: IngestTrigger;
  }): IngestOutcome {
    const original = this.store.getEntry(input.knowledgeId, input.revision, this.tenant);
    if (!original || original.scope !== 'project') {
      throw new UnifiedRuntimeError('UNIFIED_DEPROJECTIZE_SOURCE_INVALID', '仅项目作用域条目可去项目化泛化');
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(input.newKnowledgeId) || input.newKnowledgeId === original.knowledgeId) {
      throw new UnifiedRuntimeError('UNIFIED_DEPROJECTIZE_ID_INVALID', '新共享条目必须使用新的知识标识');
    }
    const trigger = input.trigger ?? 'HUMAN_BETTER_PRACTICE';
    if (!['HUMAN_BETTER_PRACTICE', 'MANUAL', 'REFERENCE', 'LEGACY_MIGRATION'].includes(trigger)) {
      throw new UnifiedRuntimeError('UNIFIED_INGEST_INVALID', '去项目化触发情形非法');
    }
    return this.ingestExperience({
      trigger,
      originPluginId: original.originPluginId,
      knowledgeType: original.knowledgeType,
      scopeCategory: original.scopeCategory,
      knowledgeId: input.newKnowledgeId,
      topics: input.topics ?? original.topics,
      applicability: input.applicability ?? original.applicability,
      fiveElements: input.fiveElements ?? original.content,
      source: { type: 'HUMAN_EXPERT', ...input.source },
      scope: 'shared',
      riskTier: original.riskTier,
      ...(original.validity ? { validity: original.validity } : {}),
      ...(original.entryKind ? { entryKind: original.entryKind } : {}),
      lineage: { deprojectizedFrom: { knowledgeId: original.knowledgeId, revision: original.revision } },
    });
  }

  summaryFingerprintOf(entry: KnowledgeEntry): string {
    return summaryFingerprint(entry);
  }
}

export function createUnifiedRuntime(conn: PgKnowledgeConn, options: UnifiedRuntimeOptions = {}): UnifiedKnowledgeRuntime {
  const tenant = options.tenant ?? { orgId: 'default', region: 'default' };
  return new UnifiedKnowledgeRuntime(new UnifiedKnowledgeStore(conn, tenant), options);
}

export { resolveUnifiedTopic };
