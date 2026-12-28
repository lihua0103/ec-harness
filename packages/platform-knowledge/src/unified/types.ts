/** 统一知识库（2026-12-25 架构设计 V1.0）公共合同类型。
 *  平台级单一知识库：知识经验无访问授权；本条目的类型与常量只表达业务组织与适用性，
 *  不表达任何权限。 */
import type { RiskTier } from './risk.js';

export type { RiskTier } from './risk.js';

export type RetrievalRequirement = 'REQUIRED' | 'CONDITIONAL' | 'NEVER';
export type KnowledgeType = 'METHOD' | 'BUSINESS_RULE' | 'FORMAL_TEMPLATE' | 'EDC_ADAPTATION';
export type ScopeCategory = 'GENERAL' | 'OPERATIONAL' | 'STATISTICAL' | 'MEDICAL';
export type ConfirmationState = 'UNVERIFIED' | 'VERIFIED' | 'FAILED' | 'EXPERT_CONFIRMED';
/** CANDIDATE：取代有效条目的新修订候选，不进入发布版本，验证/专家确认通过后才切换（M1/D01）。 */
export type EntryStatus = 'ACTIVE' | 'SUPERSEDED' | 'REVOKED' | 'CANDIDATE';
export type IngestTrigger =
  | 'MANUAL'
  | 'REFERENCE'
  | 'ZERO_HIT'
  | 'NO_APPLICABLE_KNOWLEDGE'
  | 'USER_CORRECTION'
  | 'HUMAN_BETTER_PRACTICE'
  | 'LEGACY_MIGRATION';
export type KnowledgeSourceType = 'REFERENCE' | 'HUMAN_EXPERT' | 'AUTO_INGEST' | 'LEGACY_MIGRATION';
export type SkipReasonCategory = 'NO_BUSINESS_JUDGMENT' | 'ALREADY_LOADED' | 'KNOWLEDGE_UNAVAILABLE';
export type DecisionStatus = 'OPEN' | 'CLOSED' | 'INCOMPLETE' | 'PENDING_REDO' | 'DEGRADED';

/** 作用域（AC-19 / D-04）：共享条目对所有 Run 可见；项目条目仅对授权项目可见（SQL 谓词 + 应用层隔离）。 */
export type ScopeKind = 'shared' | 'project';

/** 反馈原因（AC-21 / §4.1）：按原因分流，不按次数全局撤回。 */
export type FeedbackReason =
  | 'NOT_APPLICABLE'
  | 'INSUFFICIENT_EVIDENCE'
  | 'CONDITION_DIFFERENT'
  | 'CONTRADICTION_SAME_CONDITION'
  | 'DISPROVEN';

export interface UnifiedFeedbackRecord {
  orgId: string;
  region: string;
  feedbackId?: number;
  knowledgeId: string;
  revision: number;
  reason: FeedbackReason;
  runId?: string;
  decisionPointId?: string;
  detail?: string;
  actorId?: string;
  createdAt: string;
}

/** 适用维度：未声明的维度记为“未声明”，不当作通用；`any` 仅在显式声明时为通配。 */
export interface ApplicabilityDimensions {
  edcFamilies?: string[];
  scenarioFamilies?: string[];
  pageSets?: string[];
  studyDesigns?: string[];
  analysisApproaches?: string[];
  dataStandardVersions?: string[];
  /** 角色镜头（M5/RoleLens）：`any` 通配，缺省不声明≠通用；只影响检索排序与实践简报，
   *  不授予任何访问权限（权限仍由身份/项目授权决定）。 */
  businessRoles?: string[];
}

export const APPLICABILITY_DIMENSIONS = [
  'edcFamilies', 'scenarioFamilies', 'pageSets', 'studyDesigns', 'analysisApproaches', 'dataStandardVersions',
  'businessRoles',
] as const;

/** 有效期与再验证触发（M5）：到期条目不再注入；revalidateWhen 是再验证触发条件（数据面）。 */
export interface ValidityWindow {
  validFrom?: string;
  validUntil?: string;
  revalidateWhen?: {
    standardVersions?: string[];
    toolVersions?: string[];
    negativeFeedbackThreshold?: number;
  };
}

/** 去项目化/泛化血缘（M5）：共享条目由项目条目派生时保留来源指针，原项目条目不原地提级。 */
export interface KnowledgeLineage {
  derivedFrom?: Array<{ knowledgeId: string; revision: number }>;
  deprojectizedFrom?: { knowledgeId: string; revision: number };
  supersedes?: { knowledgeId: string; revision: number };
}

export type EntryKind = 'experience' | 'rule' | 'exemplar';

/** 单元体验证与检索所需的目标上下文；未知/缺失按未声明处理。 */
export interface ApplicabilityTarget extends ApplicabilityDimensions {
  /** 目标 EDC 族未知时显式给 'UNKNOWN'（不得当通用）。 */
  edcFamilies?: string[];
}

export interface DecisionPointDeclaration {
  id: string;
  scenario: string;
  stage: string;
  retrievalRequirement: RetrievalRequirement;
  /** 统一主题表标识（由 manifest v3 的 topicMap / 平台别名表解析后写入）。 */
  topics: string[];
  applicability?: ApplicabilityDimensions;
  /** 必查决策点的失败策略（设计 7.3：每个必查决策点都有失败策略）。 */
  failurePolicy?: string;
}

export interface KnowledgeRequest {
  taskId: string;
  runId: string;
  decisionPointId: string;
  pluginId: string;
  scenario: string;
  topics: string[];
  applicability: ApplicabilityDimensions;
  edcFamily: string;
  caller: { actorId: string; principalKind: string; businessRole?: string; roleState: 'BOUND' | 'UNVERIFIED' };
  queryIntent: string;
  releaseVersion: number;
  attempt: number;
  targetEdcAdapted?: boolean;
}

export interface FiveElements {
  /** 结论 */
  conclusion: string;
  /** 原因 */
  reason: string;
  /** 做法 */
  method: string;
  /** 适用条件（非空） */
  applicability: string[];
  /** 反例（非空） */
  counterexample: string[];
}

export interface IrreversibleFileReference {
  value: string;
  keyVersion: string;
  fileType?: string;
  version?: string;
}

export interface SourceRecord {
  type: KnowledgeSourceType;
  /** 可核对指针（文档/评审/任务引用），不存原件内容。 */
  pointer: string;
  registeredBy: string;
  registeredAt: string;
  /** 文件来源只记不可逆引用，不记原件内容。 */
  fileRef?: IrreversibleFileReference;
  taskRef?: { runId: string; pluginId: string; scenario?: string };
  /** 归并来源指针（M2 迁移）：内容相同的多条旧修订归并时保留各自的来源指针。 */
  mergedSources?: string[];
}

export interface KnowledgeEntry {
  orgId: string;
  region: string;
  knowledgeId: string;
  revision: number;
  originPluginId: string;
  knowledgeType: KnowledgeType;
  scopeCategory: ScopeCategory;
  /** 显式作用域；缺省 shared（兼容旧数据与旧调用方）。 */
  scope?: ScopeKind;
  /** scope='project' 时必填；仅授权项目可检索。 */
  projectId?: string;
  /** 风险分层；缺省保守 CLINICAL_JUDGMENT（D-06）。 */
  riskTier?: RiskTier;
  /** 有效期（AC-22/AC-45）：到期实时否决；缺省长期有效。 */
  validity?: ValidityWindow;
  /** 语义类型辅助检索/展示（M5）；缺省由 knowledgeType 推导。 */
  entryKind?: EntryKind;
  /** 去项目化/泛化血缘（M5）。 */
  lineage?: KnowledgeLineage;
  topics: string[];
  applicability: ApplicabilityDimensions;
  applicabilityDeclared: boolean;
  content: FiveElements;
  source: SourceRecord;
  trigger: IngestTrigger;
  confirmationState: ConfirmationState;
  confirmationDetail: {
    verifiedAt?: string;
    validationScope?: { suiteId: string; suiteVersion: string; cases: string[] } | string;
    expert?: { id: string; confirmedAt: string };
  };
  status: EntryStatus;
  conflictWith: Array<{ knowledgeId: string; revision: number }>;
  contentDigest: string;
  supersedes?: { knowledgeId: string; revision: number };
  createdAt: string;
  updatedAt: string;
}

/** 命中契约（设计表 14）：标识与版本、四要素、内容。缺失要素如实标注 UNKNOWN。 */
export interface KnowledgeHit {
  knowledgeId: string;
  revision: number;
  releaseVersion: number;
  knowledgeType: KnowledgeType;
  scopeCategory: ScopeCategory;
  scope: ScopeKind;
  projectId?: string;
  riskTier: RiskTier;
  validity?: ValidityWindow;
  entryKind?: EntryKind;
  lineage?: KnowledgeLineage;
  topics: string[];
  applicability: ApplicabilityDimensions;
  content: FiveElements;
  source: SourceRecord;
  confirmationState: ConfirmationState;
  confirmationDetail: KnowledgeEntry['confirmationDetail'];
  /** 四要素：来源、适用性、反例、验证范围；缺失时如实写 "UNKNOWN"。 */
  fourElements: {
    source: string;
    applicability: string;
    counterexample: string;
    validationScope: string;
  };
  conflictWith: Array<{ knowledgeId: string; revision: number }>;
  /** 注入类别：injectable（可注入）、pending_human（待人工判断参考）、conflict。 */
  disposition: 'INJECTABLE' | 'PENDING_HUMAN' | 'CONFLICT';
  annotations: string[];
  score: number;
}

export interface AdoptionDeclaration {
  knowledgeId: string;
  revision: number;
  adopted: boolean;
  reason: string;
}

export interface UsageRecord {
  runId: string;
  decisionPointId: string;
  releaseVersion: number;
  attempt: number;
  request: KnowledgeRequest;
  hits: KnowledgeHit[];
  referenceOnly: Array<KnowledgeHit & { referenceReason: string }>;
  adoptions: AdoptionDeclaration[];
  zeroHit: boolean;
  noApplicable: boolean;
  degraded: boolean;
  artifact: {
    artifactId?: string;
    version?: string;
    contentHash?: string;
    annotations?: string[];
    invalidated?: boolean;
  } | null;
  model: {
    modelId?: string; agentVersion?: string; contextRef?: string; annotations?: string[];
    /** M3 检索五类事实：未收录/未召回（离线评测口径，在线为 null）/被过滤/被截断/未采用。 */
    facts?: {
      notIndexed: number; notRecalled: number | null; filtered: number;
      truncated: boolean; notAdopted: number;
    };
  };
  humanReview: { reviewer?: string; approver?: string };
  createdAt: string;
  updatedAt: string;
}

export interface DecisionRecord {
  orgId: string;
  region: string;
  runId: string;
  decisionPointId: string;
  releaseVersion: number;
  attempt: number;
  pluginId: string;
  scenario: string;
  declaration: DecisionPointDeclaration;
  status: DecisionStatus;
  failureReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SkipDeclaration {
  runId: string;
  decisionPointId: string;
  releaseVersion: number;
  attempt: number;
  reasonCategory: SkipReasonCategory;
  basis: string;
  effectiveScope: string;
  expiryCondition: string;
  active: boolean;
  invalidatedReason?: string;
  actorId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ClosureVerdict {
  closed: boolean;
  status: DecisionStatus;
  failureCode: string | null;
  reason: string;
  required: boolean;
  artifactAnnotation?: string;
}

export interface ChangeCheckResult {
  ok: boolean;
  watermark: number;
  checkedAt: string;
  changes: Array<{
    kind: 'EXPIRED' | 'RELEASE_MOVED' | 'REVOKED' | 'SUPERSEDED' | 'TEMPLATE_INVALIDATED';
    knowledgeId?: string;
    revision?: number;
    detail?: string;
  }>;
}

export interface TenantScope {
  orgId: string;
  region: string;
}

export const DEFAULT_TENANT: TenantScope = Object.freeze({ orgId: 'default', region: 'default' });

export function immutableCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function asStringArray(value: unknown, maxItems = 64): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed === '') continue;
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return [...new Set(out)];
}
