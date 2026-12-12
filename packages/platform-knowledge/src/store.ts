import { DatabaseSync, type StatementSync, type SQLInputValue } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonical, digest, normalizeDraft, type KnowledgeDraft, type KnowledgeRecord, type State } from './schema.js';
import type { TriageCategory } from './triage/learning-triage.js';
import { registerSource, type SourceChangeImpactSink, type SourceRegistration, type SourceRegistrationResult } from './sources/registry.js';
import {
  listTaxonomyTerms as listTerms,
  registerTaxonomyTerm as registerTerm,
  resolveTerm as resolveTaxonomyTermValue,
  type ListTermsQuery,
  type ResolveTermQuery,
  type TaxonomyTermInput,
  type TaxonomyTermView,
  type TermResolution,
} from './taxonomy/terms.js';
import {
  applyCorrection as applyProfileCorrectionValue,
  profileAudit as profileAuditValue,
  type ProfileAuditRow,
  type ProfileCorrectionInput,
  type ProfileCorrectionResult,
} from './profile/correction.js';
import { applyGovernanceSchema } from './schema-governance.js';
import { applyProfileSchema } from './schema-profile.js';
import { applyConsumptionSchema } from './schema-consumption.js';
import { createConsumptionStore, type ConsumptionStore } from './consumption/consumption-store.js';
import { applyBusinessOwnerSchema } from './schema-business-owners.js';
import { createBusinessOwnerBindingStore, type BusinessOwnerBindingStore } from './consumption/business-owners.js';
import { applyUsageFactLedgerSchema, createUsageFactLedger } from './usage/usage-fact-ledger.js';
import { createRetrievalCallLedger, type RetrievalCallRow } from './retrieval/retrieval-call-ledger.js';
import { regionWatermarkRecord, regionWatermarkState, type RegionWatermarkState } from './revocation/watermark.js';
import type { UsageFact } from './usage/usage-facts.js';
import { applyLearningBudgetSchema, createLearningBudgetGate, type LearningBudgetGate } from './learning/learning-budget-schema.js';
import { confirmProfile, resolveRetrievalProfile, type ProfileConfirmInput, type RetrievalProfile } from './profile/confirm.js';
import { sameApplicabilityBoundary } from './applicability/boundary.js';
import type { ProfileRevisionRecord } from './profile/register.js';
import type { PersonalDraftRecord, PersonalSettingRecord } from './preferences.js';
import type {
  KnowledgeReleaseEntry,
  KnowledgeReleasePointer,
  KnowledgeReleaseRecord,
  LearningCaseProposal,
  LearningCaseRecord,
  LearningCaseStatus,
} from './learning.js';
import type { CorrectionCode, FeedbackKind, FeedbackRecord, RevocationCode } from './feedback.js';
const APPLICATION_ID = 1162038091;
/** H02-01 审计链创世锚点：首条链内事件 prev_hash 必须等于该值（旧链外历史 prev_hash=NULL 明示）。 */
export const AUDIT_GENESIS = createHash('sha256').update('knowledge-audit-genesis-v12').digest('hex');
/** H02-01：审计事件写时链 hash = sha256(prevHash|id|revision|operation|details|created_at)。 */
export function auditEventHash(prevHash: string, id: string, revision: number, operation: string, details: string, createdAt: string): string {
  return createHash('sha256').update(`${prevHash}|${id}|${revision}|${operation}|${details}|${createdAt}`).digest('hex');
}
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
  head?: { headSequence: number; headHash: string | null; total: number };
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
export const AUDIT_ANCHOR_INTERVAL = 128;
/** 库外锚点记录的指纹（库内记忆「最后写出的是哪一条」的比较口径；只取不可变字段）。 */
const entryFingerprint = (entry: ExternalAuditAnchorEntry): string =>
  JSON.stringify([entry.kind, entry.storeId, entry.at, entry.kind === 'anchor' && entry.anchor ? entry.anchor.anchorId : null, entry.ticket ?? null, entry.reason]);
/** REG-07 错误码归一：锚点面的已知故障保留原码（调用方与 HTTP 状态映射据此区分），其余写入故障一律 UNWRITABLE。 */
const ANCHOR_FAULT_CODES = new Set([
  'KNOWLEDGE_AUDIT_ANCHOR_FILE_UNREADABLE',
  'KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN',
  'KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH',
  'KNOWLEDGE_AUDIT_ANCHOR_REPLAY',
  'KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED',
  'KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN',
]);
const anchorFaultCode = (error: unknown): string => {
  const code = error instanceof Error ? error.message : '';
  return ANCHOR_FAULT_CODES.has(code) ? code : 'KNOWLEDGE_AUDIT_ANCHOR_UNWRITABLE';
};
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
/** v1: 修订/事件/验证/种子/快照表。v2: 作用域索引、FTS5 trigram 全文索引与标签表。v3: 文档语料分片表。
 *  v4: 租户 org/region 列与索引（KA07/08）。
 *  v5: 事件投影去重（M2-02）、一次性验证回执（M2-03）与引用对账（M1-03）。
 *  v6: 学习平台数据面（L2/L3）：个人偏好、私人草稿、学习个案、提案幂等台账、
 *      不可变发布清单 + 当前指针 + 撤回台账（ADR-0004）。
 *  v8: 独立验证回执链路（D23/D05 V 族）：中心签发请求、一次性回执权限、结局持久投影。
 *  v9: L01-B/C 经验反馈账本、学习运行时开关（停用/恢复）与撤回原因码。
 *  v10: 再验证请求台账 + 运行→知识版本聚合使用账（评估失败率）。
 *  v11: DVP 母本模板注册表（跨轮资产，版本化托管，随已交付项目晋升；缺陷 c：插件默认跟随最新）。
 *  v12: 审计写时链（H02-01）：knowledge_events 增加 prev_hash 列，event() 同事务写
 *       hash=sha256(prevHash|id|revision|operation|details|created_at)，序号连续；
 *       导出只验不造（verifyAuditChain 从锚点重算，插删改重排/截断可检测）；旧链外历史 prev_hash NULL 明示。
 *  v13: 审计链硬化（P0-5a/5b/5c）：event() 读写链头同一 BEGIN IMMEDIATE 事务 + prev_hash 唯一索引；
 *       knowledge_audit_meta 固化迁移水位线（水位线之后 NULL 即断链）与链头缓存；
 *       knowledge_audit_anchors 只增持久锚点（截断/复用可检测）；sequence 改 AUTOINCREMENT 防复用。
 *  v14: REG-12/REG-03③ 模板资产迁出 BLOB：知识库只存通用不可变资产引用（sha256/大小/相对路径），
 *       字节落在库外内容寻址资产库（<库目录>/knowledge-assets/<sha256>.bin），纳入备份覆盖。
 *       旧 `dvp_templates` 表只读保留（清退需保留期限/备份复验/另行批准，见计划 §6）。
 *  v15: 候选自动验证任务台账：幂等入队、租约/epoch、退避重试与终态恢复。
 *  v16: 治理数据面（KNW-19/20）：通用 taxonomy（taxonomy_terms/taxonomy_bindings）与
 *       来源登记（knowledge_sources/knowledge_source_links）。只新增表，不改既有表的结构与数据。
 *  v17: 项目档案数据面（PRJ-01..05）：project_profiles 修订表与 profile_audit 更正审计表。
 *       只新增表，不改既有表的结构与数据。
 *  v18: 消费数据面（KNW-22）：revision_lifecycles 修订裁定表与 consumption_licenses 消费许可表。
 *       只新增表，不改既有表的结构与数据。
 *  v19: STG-08 派生对象租户键：knowledge_events/knowledge_citations/knowledge_tags/
 *       knowledge_impact_index 补 org_id/region（NOT NULL DEFAULT 'default'），主键前置 org_id；
 *       旧行按所属修订回填租户（无法归属的落 'default'），审计链哈希输入不变。
 *  v20: KNW-30 分诊决定持久化：knowledge_triage_decisions 记录个案分诊类别、分诊主体与独立性、
 *       批准计划、依据及采用四项前提（去项目化/去重/独立检验/受众发布）。只新增表，不改既有表。
 *  v21: STG-08 修订主键补租户命名空间：knowledge_revisions 主键改为 (org_id,region,id,revision)，
 *       两个租户写同名知识 ID 且同修订号各自成行、互不撞键；全文索引行同步带租户键。旧行按原列
 *       如实保留，归属不明的 NULL 行进「未声明」隔离命名空间（''），绝不推定成某个租户。 */
const SCHEMA_VERSION = 21;
/** FTS 正文：覆盖 canonical 记录的全部字段值（不含 JSON 键名）；与查询侧同样做 NFKC + 小写折叠。 */
export function searchText(record: KnowledgeRecord | KnowledgeDraft): string {
  const parts = [
    record.knowledgeId,
    record.scope,
    record.kind,
    record.pluginId,
    record.projectId,
    record.title,
    record.problemSignal,
    record.cause,
    record.method,
    ...record.scenarios,
    ...record.edc,
    ...record.topics,
    ...record.preconditions,
    ...record.notApplicable,
    ...record.counterexamples,
    ...record.sources,
    ...(record.claims ?? []),
    // 多语言面（KA09）：别名、语言标记进入全文索引，使跨语言查询可召回同一条方法。
    record.i18n?.primaryLocale,
    ...(record.i18n?.locales ?? []),
    ...Object.values(record.i18n?.aliases ?? {}).flat(),
  ];
  return parts
    .filter((value) => typeof value === 'string' && value.length > 0)
    .join('\n')
    .normalize('NFKC')
    .toLocaleLowerCase();
}
/** 标签面：供 SQL 侧过滤（scenario/edc/topic）。值为空的数组不写入标签行，检索时按“无该面标签即通过”处理。 */
const TAG_FACETS = ['scenarios', 'edc', 'topics'] as const;
type TagFacet = (typeof TAG_FACETS)[number];
/** 语料入口前缀约束（M1-01）：在 SQL 内过滤，保证分页与总数一致。 */
function prefixClause(prefixes?: readonly string[]): { clause: string; args: string[] } {
  if (!prefixes?.length) return { clause: '', args: [] };
  return {
    clause: ` AND (${prefixes.map(() => "doc_path LIKE ? ESCAPE '\\'").join(' OR ')})`,
    args: prefixes.map((prefix) => `${prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`),
  };
}
/** v19（STG-08）：标签行带租户键——写入者签名同步携带 org/region（主键前置 org_id）。 */
type TagWriter = (orgId: string, region: string, id: string, revision: number, facet: string, value: string) => unknown;
function insertTags(write: TagWriter, id: string, revision: number, body: KnowledgeRecord | KnowledgeDraft): void {
  const orgId = body.orgId ?? 'default', region = body.region ?? 'default';
  for (const facet of TAG_FACETS) for (const value of body[facet]) write(orgId, region, id, revision, facet, value);
}
/** KNW-26：翻译版本身份——i18n.translation 的规范编码；缺省与显式空区分，用于判定版本是否变化。 */
function translationIdentity(value: KnowledgeDraft): string {
  return value.i18n?.translation === undefined ? '' : canonical(value.i18n.translation);
}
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
export type ImpactChangeKind =
  | 'RELEASE_WITHDRAWN'
  | 'RELEASE_PUBLISHED'
  | 'SOURCE_CHANGED'
  | 'SUITE_CHANGED'
  | 'ROUTE_CHANGED'
  | 'INPUT_PROTOCOL_CHANGED'
  | 'RIGHTS_EXPIRED'
  | 'TRANSLATION_CHANGED';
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
  inFlightBlocks: { runBlocking: 'UNAVAILABLE'; releaseEntryCount: number; releaseEntries: Array<{ knowledgeId: string; revision: number }> };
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
  decidedBy: { subject: string; independent: boolean };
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
function decodeValidationTask(row: Record<string, unknown>): ValidationTaskRow {
  return {
    taskId: String(row.task_id), idempotencyKey: String(row.idempotency_key), pluginId: String(row.plugin_id),
    orgId: String(row.org_id), region: String(row.region),
    ...(row.project_id !== null ? { projectId: String(row.project_id) } : {}),
    knowledgeId: String(row.knowledge_id), revision: Number(row.revision), candidateDigest: String(row.candidate_digest),
    validatorId: String(row.validator_id), state: String(row.state) as ValidationTaskRow['state'], attempt: Number(row.attempt),
    executionEpoch: Number(row.execution_epoch), ...(row.executor_id !== null ? { executorId: String(row.executor_id) } : {}),
    ...(row.lease_expires_at !== null ? { leaseExpiresAt: String(row.lease_expires_at) } : {}),
    ...(row.request_id !== null ? { requestId: String(row.request_id) } : {}), nextAttemptAt: String(row.next_attempt_at),
    ...(row.outcome !== null ? { outcome: String(row.outcome) } : {}), ...(row.reason !== null ? { reason: String(row.reason) } : {}),
    ...(row.detail !== null ? { detail: JSON.parse(String(row.detail)) } : {}), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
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
function decodeProjection(row: Record<string, unknown>): ProjectionRecord {
  return {
    projectionKey: String(row.projection_key),
    pluginId: String(row.plugin_id),
    eventId: String(row.event_id),
    contributor: String(row.contributor),
    projectionVersion: String(row.projection_version),
    outcome: String(row.outcome) as ProjectionOutcome,
    ...(row.knowledge_id === null ? {} : { knowledgeId: String(row.knowledge_id) }),
    detail: JSON.parse(String(row.detail)),
    createdAt: String(row.created_at),
    ...(row.claimed_at !== null && row.claimed_at !== undefined ? { claimedAt: String(row.claimed_at) } : {}),
    ...(row.claimant !== null && row.claimant !== undefined ? { claimant: String(row.claimant) } : {}),
  };
}
function decodeReceipt(row: Record<string, unknown>): ReceiptRecord {
  return {
    receiptDigest: String(row.receipt_digest),
    requestId: String(row.request_id),
    pluginId: String(row.plugin_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    executorId: String(row.executor_id),
    outcome: String(row.outcome),
    validationScope: String(row.validation_scope),
    detail: JSON.parse(String(row.detail)),
    appliedAt: String(row.applied_at),
  };
}
function decodeFeedback(row: Record<string, unknown>): FeedbackRecord {
  return {
    feedbackId: String(row.feedback_id),
    orgId: String(row.org_id),
    region: String(row.region),
    pluginId: String(row.plugin_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    kind: String(row.kind) as FeedbackKind,
    ...(row.run_id !== null ? { runId: String(row.run_id) } : {}),
    ...(row.correction_code !== null ? { correctionCode: String(row.correction_code) as CorrectionCode } : {}),
    recordedBy: String(row.recorded_by),
    recordedAt: String(row.recorded_at),
  };
}
function decodeRevalidation(row: Record<string, unknown>): RevalidationRequestRow {
  return {
    requestId: String(row.request_id),
    orgId: String(row.org_id),
    region: String(row.region),
    pluginId: String(row.plugin_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    reasonCode: String(row.reason_code) as RevalidationRequestRow['reasonCode'],
    ...(row.note !== null && row.note !== undefined ? { note: String(row.note) } : {}),
    requestedBy: String(row.requested_by),
    state: String(row.state) as RevalidationState,
    createdAt: String(row.created_at),
    ...(row.closed_at !== null && row.closed_at !== undefined ? { closedAt: String(row.closed_at) } : {}),
  };
}
function decodeImpactIndex(row: Record<string, unknown>): ImpactIndexRow {
  return {
    orgId: String(row.org_id),
    region: String(row.region),
    impactId: String(row.impact_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    changeKind: String(row.change_kind) as ImpactChangeKind,
    scope: JSON.parse(String(row.scope)) as ImpactIndexScope,
    affectedReleaseIds: JSON.parse(String(row.affected_release_ids)) as string[],
    status: String(row.status) as ImpactIndexStatus,
    createdAt: String(row.created_at),
  };
}
function decodeReleaseTombstone(row: Record<string, unknown>): ReleaseTombstoneRow {
  return {
    tombstoneId: String(row.tombstone_id),
    releaseId: String(row.release_id),
    orgId: String(row.org_id),
    region: String(row.region),
    audience: String(row.audience),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    watermark: Number(row.watermark),
    recipients: JSON.parse(String(row.recipients)) as string[],
    inFlightBlocks: JSON.parse(String(row.in_flight_blocks)) as ReleaseTombstoneRow['inFlightBlocks'],
    cacheInvalidated: Number(row.cache_invalidated) === 1,
    reason: String(row.reason),
    code: String(row.code) as RevocationCode,
    createdAt: String(row.created_at),
  };
}
function decodeTriageDecision(row: Record<string, unknown>): TriageDecisionRow {
  return {
    caseId: String(row.case_id),
    category: String(row.category) as TriageCategory,
    decidedBy: { subject: String(row.decided_by_subject), independent: Number(row.decided_by_independent) === 1 },
    planId: String(row.plan_id),
    reasons: JSON.parse(String(row.reasons_json)) as string[],
    deprojected: Number(row.deprojected) === 1,
    deduplicated: Number(row.deduplicated) === 1,
    independentlyVerified: Number(row.independently_verified) === 1,
    audiencePublished: Number(row.audience_published) === 1,
    at: String(row.decided_at),
    createdAt: String(row.created_at),
  };
}
function decodeValidationRequest(row: Record<string, unknown>): ValidationRequestRow {
  return {
    requestId: String(row.request_id),
    idempotencyKey: String(row.idempotency_key),
    pluginId: String(row.plugin_id),
    orgId: String(row.org_id),
    region: String(row.region),
    ...(row.project_id !== null ? { projectId: String(row.project_id) } : {}),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    candidateDigest: String(row.candidate_digest),
    validatorId: String(row.validator_id),
    validatorVersion: String(row.validator_version),
    validatorDigest: String(row.validator_digest),
    caseSetDigest: String(row.case_set_digest),
    executionEpoch: Number(row.execution_epoch),
    issuedAt: String(row.issued_at),
    body: JSON.parse(String(row.body)),
  };
}
function decodeReceiptPermission(row: Record<string, unknown>): ReceiptPermissionRow {
  return {
    permissionId: String(row.permission_id),
    requestId: String(row.request_id),
    issuedTo: String(row.issued_to),
    executionEpoch: Number(row.execution_epoch),
    nonce: String(row.nonce),
    issuedAt: String(row.issued_at),
    expiresAt: String(row.expires_at),
    ...(row.consumed_by !== null ? { consumedBy: String(row.consumed_by) } : {}),
    ...(row.consumed_at !== null ? { consumedAt: String(row.consumed_at) } : {}),
  };
}
function decodeSetting(row: Record<string, unknown>): PersonalSettingRecord {
  return {
    orgId: String(row.org_id),
    region: String(row.region),
    owner: String(row.owner),
    pluginKey: String(row.plugin_key),
    key: String(row.key),
    revision: Number(row.revision),
    value: row.value_json === null ? null : (JSON.parse(String(row.value_json)) as string | boolean),
    state: String(row.state) as PersonalSettingRecord['state'],
    updatedAt: String(row.updated_at),
  };
}
function decodeDraft(row: Record<string, unknown>): PersonalDraftRecord {
  const body = JSON.parse(String(row.body)) as { title: string; body: string; pluginId?: string };
  return {
    draftId: String(row.draft_id),
    orgId: String(row.org_id),
    region: String(row.region),
    owner: String(row.owner),
    ...(body.pluginId !== undefined ? { pluginId: body.pluginId } : {}),
    revision: Number(row.revision),
    title: body.title,
    body: body.body,
    digest: String(row.digest),
    state: String(row.state) as PersonalDraftRecord['state'],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
function decodeCase(row: Record<string, unknown>): LearningCaseRecord {
  return {
    caseId: String(row.case_id),
    orgId: String(row.org_id),
    region: String(row.region),
    pluginId: String(row.plugin_id),
    ...(row.project_id === null ? {} : { projectId: String(row.project_id) }),
    sourceEvent: JSON.parse(String(row.source_event)) as LearningCaseRecord['sourceEvent'],
    hypothesisKey: String(row.hypothesis_key),
    ...(row.category === null || row.category === undefined ? {} : { category: String(row.category) }),
    status: String(row.status) as LearningCaseStatus,
    ...(row.proposal === null ? {} : { proposal: JSON.parse(String(row.proposal)) as LearningCaseProposal }),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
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
/** 模板资产媒体类型（xlsx）；资产本体在库外内容寻址目录，库内只存引用。 */
const TEMPLATE_MEDIA_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
function decodeAssetVersion(row: Record<string, unknown>, asset: Buffer): TemplateRegistryRecord & { asset: Buffer } {
  return {
    pluginId: String(row.owner_plugin_id),
    orgId: String(row.org_id),
    region: String(row.region),
    version: Number(row.version),
    sha256: String(row.asset_id),
    asset,
    ...(row.source_project === null || row.source_project === undefined ? {} : { sourceProject: String(row.source_project) }),
    ...(row.note === null || row.note === undefined ? {} : { note: String(row.note) }),
    registeredBy: row.registered_by === null || row.registered_by === undefined ? '' : String(row.registered_by),
    registeredAt: String(row.registered_at),
    pinned: Number(row.pinned) === 1,
  };
}
function decodeRelease(row: Record<string, unknown>): KnowledgeReleaseRecord {
  return {
    releaseId: String(row.release_id),
    pluginId: String(row.plugin_id),
    orgId: String(row.org_id),
    region: String(row.region),
    audience: String(row.audience),
    entries: JSON.parse(String(row.entries)) as KnowledgeReleaseEntry[],
    manifestDigest: String(row.manifest_digest),
    ...(row.eval_report_ref === null || row.eval_report_ref === undefined ? {} : { evalReportRef: String(row.eval_report_ref) }),
    approver: String(row.approver),
    ...(row.prev_release_id === null ? {} : { prevReleaseId: String(row.prev_release_id) }),
    state: String(row.state) as KnowledgeReleaseRecord['state'],
    stage: (String(row.stage ?? 'STAGED')) as 'STAGED' | 'SHADOW' | 'CANARY' | 'ACTIVE',
    createdAt: String(row.created_at),
  };
}
export class KnowledgeStore {
  private readonly db: DatabaseSync;
  private readonly dbPath: string;
  private closed = false;
  /** REG-12：库外内容寻址资产库（模板字节等不可变资产），与库同目录、随备份一起覆盖。 */
  private readonly assetsDir: string;
  /** FTS5 + trigram 是否可用（运行时探测；不可用时检索降级为作用域子串扫描并如实上报）。 */
  readonly ftsEnabled: boolean;
  /** 文档语料 FTS 是否可用。 */
  readonly chunksFtsEnabled: boolean;
  /** v18（KNW-22）：消费数据面读写面——修订生命周期与消费许可。 */
  readonly consumption: ConsumptionStore;
  /** KNW-11：具名业务负责人绑定通道（项目 × 用途）。 */
  readonly businessOwners: BusinessOwnerBindingStore;
  constructor(path: string) {
    this.dbPath = path;
    this.assetsDir = join(dirname(path), 'knowledge-assets');
    mkdirSync(dirname(path), { recursive: true });
    let existing = false;
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('KNOWLEDGE_STORE_PATH_INVALID');
      existing = true;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    const identity = (db: DatabaseSync) => {
      const version = Number(db.prepare('PRAGMA user_version').get()!.user_version),
        id = Number(db.prepare('PRAGMA application_id').get()!.application_id);
      if (version === 0 && id === 0 && db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all().length === 0)
        return;
      if (id !== APPLICATION_ID || version < 1 || version > SCHEMA_VERSION) throw new Error('KNOWLEDGE_STORE_IDENTITY_MISMATCH');
    };
    if (existing) {
      const probe = new DatabaseSync(path, { readOnly: true, allowExtension: false });
      try {
        identity(probe);
      } finally {
        probe.close();
      }
    }
    this.db = new DatabaseSync(path, { allowExtension: false });
    try {
      this.db.exec('PRAGMA busy_timeout=5000');
      identity(this.db);
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
      identity(this.db);
      this.db.exec(`CREATE TABLE IF NOT EXISTS knowledge_revisions(
        org_id TEXT NOT NULL DEFAULT '',region TEXT NOT NULL DEFAULT '',
        id TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,
        scope TEXT NOT NULL,plugin_id TEXT,project_id TEXT,body TEXT NOT NULL,created_at TEXT NOT NULL,
        edc_family TEXT,phase TEXT,study_type TEXT,
        PRIMARY KEY(org_id,region,id,revision),CHECK(state IN ('CANDIDATE','ACTIVE','CONFLICT','SUPERSEDED','REVOKED'))
      ) STRICT;
      -- v19（STG-08）：事件带租户键；sequence 仍全局唯一（审计链按它排序），主键前置 org_id。
      CREATE TABLE IF NOT EXISTS knowledge_events(org_id TEXT NOT NULL DEFAULT 'default',region TEXT NOT NULL DEFAULT 'default',sequence INTEGER NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,operation TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL,prev_hash TEXT,PRIMARY KEY(org_id,sequence)) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS knowledge_events_sequence ON knowledge_events(sequence);
      -- P0-5b/5c：审计链元数据（迁移水位线/序号高水位）与只增持久锚点。
      CREATE TABLE IF NOT EXISTS knowledge_audit_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_audit_anchors(
        anchor_id INTEGER PRIMARY KEY AUTOINCREMENT,
        head_sequence INTEGER NOT NULL,
        head_hash TEXT,
        total INTEGER NOT NULL,
        recorded_at TEXT NOT NULL,
        reason TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_validations(id TEXT PRIMARY KEY,knowledge_id TEXT NOT NULL,revision INTEGER NOT NULL,candidate_digest TEXT NOT NULL,body TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_seed_imports(plugin_id TEXT NOT NULL,package_version TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(plugin_id,package_version)) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_seed_states(plugin_id TEXT NOT NULL,knowledge_id TEXT NOT NULL,digest TEXT NOT NULL,package_version TEXT NOT NULL,PRIMARY KEY(plugin_id,knowledge_id)) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_snapshots(id TEXT PRIMARY KEY,body TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_projections(
        projection_key TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        contributor TEXT NOT NULL,
        projection_version TEXT NOT NULL,
        outcome TEXT NOT NULL,
        knowledge_id TEXT,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS kp_event ON knowledge_projections(plugin_id,event_id,contributor,projection_version);
      CREATE TABLE IF NOT EXISTS knowledge_receipts(
        receipt_digest TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        executor_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        validation_scope TEXT NOT NULL,
        detail TEXT NOT NULL,
        applied_at TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS krq_request ON knowledge_receipts(request_id);
      CREATE TABLE IF NOT EXISTS knowledge_validation_requests(
        request_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        region TEXT NOT NULL,
        project_id TEXT,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        candidate_digest TEXT NOT NULL,
        validator_id TEXT NOT NULL,
        validator_version TEXT NOT NULL,
        validator_digest TEXT NOT NULL,
        case_set_digest TEXT NOT NULL,
        execution_epoch INTEGER NOT NULL,
        issued_at TEXT NOT NULL,
        body TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS kvrq_idempotency ON knowledge_validation_requests(idempotency_key);
      CREATE TABLE IF NOT EXISTS knowledge_receipt_permissions(
        permission_id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        issued_to TEXT NOT NULL,
        execution_epoch INTEGER NOT NULL,
        nonce TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_by TEXT,
        consumed_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS krp_request ON knowledge_receipt_permissions(request_id,execution_epoch);
      CREATE TABLE IF NOT EXISTS knowledge_validation_outcomes(
        sequence INTEGER PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        plugin_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        candidate_digest TEXT NOT NULL,
        kind TEXT NOT NULL,
        receipt_digest TEXT,
        reason TEXT,
        detail TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS kvo_target ON knowledge_validation_outcomes(knowledge_id,revision);
      CREATE TABLE IF NOT EXISTS knowledge_validation_tasks(
        task_id TEXT PRIMARY KEY,idempotency_key TEXT NOT NULL UNIQUE,plugin_id TEXT NOT NULL,org_id TEXT NOT NULL,
        region TEXT NOT NULL,project_id TEXT,knowledge_id TEXT NOT NULL,revision INTEGER NOT NULL,candidate_digest TEXT NOT NULL,
        validator_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('QUEUED','LEASED','RETRY','COMPLETED','DEAD')),
        attempt INTEGER NOT NULL,execution_epoch INTEGER NOT NULL,executor_id TEXT,lease_expires_at TEXT,request_id TEXT,
        next_attempt_at TEXT NOT NULL,outcome TEXT,reason TEXT,detail TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_validation_task_requests(
        request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS kvt_ready ON knowledge_validation_tasks(state,next_attempt_at);
      CREATE INDEX IF NOT EXISTS kvt_target ON knowledge_validation_tasks(knowledge_id,revision);
      CREATE TABLE IF NOT EXISTS knowledge_citations(
        org_id TEXT NOT NULL DEFAULT 'default',
        region TEXT NOT NULL DEFAULT 'default',
        run_id TEXT NOT NULL,
        snapshot_digest TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        digest TEXT NOT NULL,
        cited_by TEXT NOT NULL,
        cited_at TEXT NOT NULL,
        PRIMARY KEY(org_id,run_id,knowledge_id,revision,digest)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_tags(
        org_id TEXT NOT NULL DEFAULT 'default',region TEXT NOT NULL DEFAULT 'default',
        id TEXT NOT NULL,revision INTEGER NOT NULL,facet TEXT NOT NULL,value TEXT NOT NULL,
        PRIMARY KEY(org_id,id,revision,facet,value)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS kr_scope ON knowledge_revisions(scope);
      CREATE INDEX IF NOT EXISTS kr_plugin ON knowledge_revisions(plugin_id,scope);
      CREATE INDEX IF NOT EXISTS kr_project ON knowledge_revisions(plugin_id,project_id,scope);
      CREATE INDEX IF NOT EXISTS kt_lookup ON knowledge_tags(facet,value);`);
      // 文档语料分片（KA10）：按文档整体重导；FTS rowid 与 chunk_id 对齐。
      this.db.exec(`CREATE TABLE IF NOT EXISTS knowledge_chunks(
        chunk_id INTEGER PRIMARY KEY,
        doc_path TEXT NOT NULL,
        doc_digest TEXT NOT NULL,
        line_start INTEGER NOT NULL,
        line_end INTEGER NOT NULL,
        heading TEXT NOT NULL,
        heading_path TEXT NOT NULL,
        body TEXT NOT NULL,
        locale TEXT NOT NULL,
        indexed_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS kc_doc ON knowledge_chunks(doc_path);`);
      // v4：为存量修订增加租户/区域列。ALTER TABLE 幂等失败仅在列已存在时允许；旧行保持 NULL，
      // 迁移不会猜测租户归属。未显式提供 org/region 的旧记录只能在本地兼容上下文中检索。
      const revisionColumns = new Set(
        (this.db.prepare('PRAGMA table_info(knowledge_revisions)').all() as Array<{ name: string }>).map((row) => row.name),
      );
      if (!revisionColumns.has('org_id')) this.db.exec('ALTER TABLE knowledge_revisions ADD COLUMN org_id TEXT');
      if (!revisionColumns.has('region')) this.db.exec('ALTER TABLE knowledge_revisions ADD COLUMN region TEXT');
      this.db.exec('CREATE INDEX IF NOT EXISTS kr_tenant ON knowledge_revisions(org_id,region,plugin_id,scope);');
      // KNW-15：修订侧去项目化属性列（EDC 族/分期/研究类型）。旧行保持 NULL；记录体仍是权威来源，
      // 列只作按属性区分的投影。
      if (!revisionColumns.has('edc_family')) this.db.exec('ALTER TABLE knowledge_revisions ADD COLUMN edc_family TEXT');
      if (!revisionColumns.has('phase')) this.db.exec('ALTER TABLE knowledge_revisions ADD COLUMN phase TEXT');
      if (!revisionColumns.has('study_type')) this.db.exec('ALTER TABLE knowledge_revisions ADD COLUMN study_type TEXT');
      this.db.exec('CREATE INDEX IF NOT EXISTS kr_applicability ON knowledge_revisions(edc_family,phase,study_type);');
      // v7（R5 学习台账）：投影台账增加认领/老化字段。旧行 claimed_at/claimant 为 NULL = 待认领；
      // 老化与候选产出率按 created_at 计算，不把 outbox delivered 当学习完成。
      const projectionColumns = new Set(
        (this.db.prepare('PRAGMA table_info(knowledge_projections)').all() as Array<{ name: string }>).map((row) => row.name),
      );
      if (!projectionColumns.has('claimed_at')) this.db.exec('ALTER TABLE knowledge_projections ADD COLUMN claimed_at TEXT');
      if (!projectionColumns.has('claimant')) this.db.exec('ALTER TABLE knowledge_projections ADD COLUMN claimant TEXT');
      // v12（H02-01 审计写时链）：旧库 knowledge_events 增加 prev_hash 列；旧行 prev_hash 为 NULL =
      // 旧链外历史（导出时明示，不重签、不伪造 prevHash）。新事件由 event() 同事务写链。
      const eventColumns = new Set(
        (this.db.prepare('PRAGMA table_info(knowledge_events)').all() as Array<{ name: string }>).map((row) => row.name),
      );
      if (!eventColumns.has('prev_hash')) this.db.exec('ALTER TABLE knowledge_events ADD COLUMN prev_hash TEXT');
      // P0-5c：sequence 改 AUTOINCREMENT，防止 INTEGER PRIMARY KEY 在删除尾行后复用序号。
      // 旧库需要重建表（SQLite 不能改 PK 语义）；AUTOINCREMENT 的 sqlite_sequence 由显式序号插入自动推到最大值。
      const eventTableSql = String(
        (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='knowledge_events'").get() as { sql?: string } | undefined)?.sql ?? '',
      );
      if (!eventColumns.has('org_id') && !/AUTOINCREMENT/i.test(eventTableSql)) {
        this.db.exec(`DROP TABLE IF EXISTS knowledge_events_old;
          ALTER TABLE knowledge_events RENAME TO knowledge_events_old;
          CREATE TABLE knowledge_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL,revision INTEGER NOT NULL,operation TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL,prev_hash TEXT) STRICT;
          INSERT INTO knowledge_events(sequence,id,revision,operation,details,created_at,prev_hash)
            SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events_old;
          DROP TABLE knowledge_events_old;`);
      }
      // v19（STG-08）：派生对象表补租户键并重建主键（SQLite 不能改 PK 组合）。
      // 旧行按所属修订回填 org/region；修订本身无租户（共享种子 org_id NULL）时落 'default'。
      // 事件表 sequence 仍全局唯一（审计链按它排序与哈希，哈希输入不变），因此单列唯一索引保留。
      const tableColumns = (table: string) =>
        new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name));
      if (!eventColumns.has('org_id')) {
        this.db.exec(`DROP TABLE IF EXISTS knowledge_events_v18;
          ALTER TABLE knowledge_events RENAME TO knowledge_events_v18;
          CREATE TABLE knowledge_events(org_id TEXT NOT NULL DEFAULT 'default',region TEXT NOT NULL DEFAULT 'default',sequence INTEGER NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,operation TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL,prev_hash TEXT,PRIMARY KEY(org_id,sequence)) STRICT;
          INSERT INTO knowledge_events(org_id,region,sequence,id,revision,operation,details,created_at,prev_hash)
            SELECT COALESCE(NULLIF(r.org_id,''),'default'),COALESCE(NULLIF(r.region,''),'default'),e.sequence,e.id,e.revision,e.operation,e.details,e.created_at,e.prev_hash
            FROM knowledge_events_v18 e LEFT JOIN knowledge_revisions r ON r.id=e.id AND r.revision=e.revision;
          DROP TABLE knowledge_events_v18;
          CREATE UNIQUE INDEX IF NOT EXISTS knowledge_events_sequence ON knowledge_events(sequence);`);
      }
      if (!tableColumns('knowledge_tags').has('org_id')) {
        this.db.exec(`DROP TABLE IF EXISTS knowledge_tags_v18;
          ALTER TABLE knowledge_tags RENAME TO knowledge_tags_v18;
          CREATE TABLE knowledge_tags(org_id TEXT NOT NULL DEFAULT 'default',region TEXT NOT NULL DEFAULT 'default',id TEXT NOT NULL,revision INTEGER NOT NULL,facet TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(org_id,id,revision,facet,value)) STRICT;
          INSERT INTO knowledge_tags(org_id,region,id,revision,facet,value)
            SELECT COALESCE(NULLIF(r.org_id,''),'default'),COALESCE(NULLIF(r.region,''),'default'),t.id,t.revision,t.facet,t.value
            FROM knowledge_tags_v18 t LEFT JOIN knowledge_revisions r ON r.id=t.id AND r.revision=t.revision;
          DROP TABLE knowledge_tags_v18;
          CREATE INDEX IF NOT EXISTS kt_lookup ON knowledge_tags(facet,value);`);
      }
      if (!tableColumns('knowledge_citations').has('org_id')) {
        this.db.exec(`DROP TABLE IF EXISTS knowledge_citations_v18;
          ALTER TABLE knowledge_citations RENAME TO knowledge_citations_v18;
          CREATE TABLE knowledge_citations(org_id TEXT NOT NULL DEFAULT 'default',region TEXT NOT NULL DEFAULT 'default',run_id TEXT NOT NULL,snapshot_digest TEXT NOT NULL,knowledge_id TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,cited_by TEXT NOT NULL,cited_at TEXT NOT NULL,PRIMARY KEY(org_id,run_id,knowledge_id,revision,digest)) STRICT;
          INSERT INTO knowledge_citations(org_id,region,run_id,snapshot_digest,knowledge_id,revision,digest,cited_by,cited_at)
            SELECT COALESCE(NULLIF(r.org_id,''),'default'),COALESCE(NULLIF(r.region,''),'default'),c.run_id,c.snapshot_digest,c.knowledge_id,c.revision,c.digest,c.cited_by,c.cited_at
            FROM knowledge_citations_v18 c LEFT JOIN knowledge_revisions r ON r.id=c.knowledge_id AND r.revision=c.revision;
          DROP TABLE knowledge_citations_v18;`);
      }
      // v21（STG-08）：修订主键补租户命名空间（SQLite 不能改 PK 组合，只能重建表）。
      // 升级无损：旧行列值原样搬过去——org_id/region 已有非空值直接沿用，绝不改写；
      // 归属不明的 NULL 行落「未声明」隔离命名空间 ''（与库内 v6 学习面同口径），
      // 不推定成任何租户（尤其不用 'default' 冒充），落库计数写入审计元数据供运维处置。
      // 顺序：派生表迁移（v19）先跑——它们按 NULL 归属回填 'default' 的既有口径不变。
      const revisionPkColumns = (this.db.prepare('PRAGMA table_info(knowledge_revisions)').all() as Array<{ name: string; pk: number }>)
        .filter((row) => Number(row.pk) > 0)
        .sort((a, b) => Number(a.pk) - Number(b.pk))
        .map((row) => row.name);
      if (revisionPkColumns.join(',') !== 'org_id,region,id,revision') {
        const unscoped = Number(
          (
            this.db
              .prepare('SELECT COUNT(*) AS n FROM knowledge_revisions WHERE org_id IS NULL OR region IS NULL')
              .get() as { n: number }
          ).n,
        );
        this.db.exec(`DROP TABLE IF EXISTS knowledge_revisions_v20;
          ALTER TABLE knowledge_revisions RENAME TO knowledge_revisions_v20;
          CREATE TABLE knowledge_revisions(
            org_id TEXT NOT NULL DEFAULT '',region TEXT NOT NULL DEFAULT '',
            id TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,
            scope TEXT NOT NULL,plugin_id TEXT,project_id TEXT,body TEXT NOT NULL,created_at TEXT NOT NULL,
            edc_family TEXT,phase TEXT,study_type TEXT,
            PRIMARY KEY(org_id,region,id,revision),CHECK(state IN ('CANDIDATE','ACTIVE','CONFLICT','SUPERSEDED','REVOKED'))
          ) STRICT;
          INSERT INTO knowledge_revisions(org_id,region,id,revision,digest,state,scope,plugin_id,project_id,body,created_at,edc_family,phase,study_type)
            SELECT COALESCE(org_id,''),COALESCE(region,''),id,revision,digest,state,scope,plugin_id,project_id,body,created_at,edc_family,phase,study_type
            FROM knowledge_revisions_v20;
          DROP TABLE knowledge_revisions_v20;
          CREATE INDEX IF NOT EXISTS kr_scope ON knowledge_revisions(scope);
          CREATE INDEX IF NOT EXISTS kr_plugin ON knowledge_revisions(plugin_id,scope);
          CREATE INDEX IF NOT EXISTS kr_project ON knowledge_revisions(plugin_id,project_id,scope);
          CREATE INDEX IF NOT EXISTS kr_tenant ON knowledge_revisions(org_id,region,plugin_id,scope);
          CREATE INDEX IF NOT EXISTS kr_applicability ON knowledge_revisions(edc_family,phase,study_type);`);
        this.db
          .prepare(
            `INSERT INTO knowledge_audit_meta(key,value) VALUES('knowledge_revisions_unscoped_isolated',?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
          )
          .run(String(unscoped));
      }
      // P0-5a：prev_hash 唯一索引——并发读-写链头即便绕过事务也会被写失败拦住（SQLite 唯一索引允许多个 NULL，
      // 因此旧链外历史行不受影响）。已有分叉的历史库无法建索引：记入元数据，由 verifyAuditChain 报出。
      // 已确认重复的历史库不每次启动都全表重试（运维清理重复行后可删除 audit_prev_hash_unique 元数据键重启）。
      let prevHashUnique = 'ok';
      const prevHashIndex = this.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='knowledge_events_prev_hash'")
        .get();
      const prevHashState = this.db
        .prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_prev_hash_unique'")
        .get() as { value: string } | undefined;
      if (prevHashIndex === undefined && prevHashState?.value !== 'duplicates') {
        try {
          this.db.exec('CREATE UNIQUE INDEX knowledge_events_prev_hash ON knowledge_events(prev_hash)');
        } catch {
          prevHashUnique = 'duplicates';
        }
      } else if (prevHashIndex === undefined) {
        prevHashUnique = 'duplicates';
      }
      this.db
        .prepare("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_prev_hash_unique',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(prevHashUnique);
      // P0-5b：迁移水位线只在首次升级时固化（此后不再重算，否则伪造的 NULL 会被吸收进边界）：
      //  - 已存在链式事件（prev_hash NOT NULL）：水位线 = 首条链式事件之前 NULL 行的最大 sequence；
      //  - 表中还没有链式事件：整张表都是旧链外历史，水位线 = 当前最大 sequence。
      //  水位线之后任何 NULL 锚点都是伪造，必须断链。
      if (this.db.prepare("SELECT 1 FROM knowledge_audit_meta WHERE key='audit_legacy_watermark'").get() === undefined) {
        const firstChained = this.db
          .prepare('SELECT MIN(sequence) AS n FROM knowledge_events WHERE prev_hash IS NOT NULL')
          .get() as { n: number | null };
        const watermark = Number(
          firstChained.n === null
            ? (this.db.prepare('SELECT COALESCE(MAX(sequence),0) AS n FROM knowledge_events').get() as { n: number }).n
            : (
                this.db
                  .prepare('SELECT COALESCE(MAX(sequence),0) AS n FROM knowledge_events WHERE prev_hash IS NULL AND sequence<?')
                  .get(Number(firstChained.n)) as { n: number }
              ).n,
        );
        this.db.prepare("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_legacy_watermark',?)").run(String(watermark));
      }
      // P0-5c：序号高水位（只增）。event() 事务内推进；verifyAuditChain 用它检测尾部截断/序号复用。
      if (this.db.prepare("SELECT 1 FROM knowledge_audit_meta WHERE key='audit_max_sequence'").get() === undefined) {
        const highWater = Number((this.db.prepare('SELECT COALESCE(MAX(sequence),0) AS n FROM knowledge_events').get() as { n: number }).n);
        this.db.prepare("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_max_sequence',?)").run(String(highWater));
      }
      // v6（学习平台数据面）：租户列统一 NOT NULL DEFAULT ''（''=未声明，避免 NULL 主键歧义）。
      // 个人偏好：唯一 (tenant, owner, plugin-or-global, key)；删除=墓碑（state DELETED 且值清空），
      // 备份恢复不复活（T03）。值 schema 由 preferences.ts 封闭注册表校验，库里只存已通过校验的标量。
      this.db.exec(`CREATE TABLE IF NOT EXISTS personal_settings(
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        owner TEXT NOT NULL,
        plugin_key TEXT NOT NULL DEFAULT '',
        key TEXT NOT NULL,
        revision INTEGER NOT NULL,
        value_json TEXT,
        state TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(org_id,region,owner,plugin_key,key),
        CHECK(state IN ('ACTIVE','PAUSED','DELETED'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ps_owner ON personal_settings(org_id,region,owner);
      -- 私人方法草稿：仅本人可读写；不入 knowledge_fts、不进快照，不当作事实或组织标准。
      CREATE TABLE IF NOT EXISTS personal_drafts(
        draft_id TEXT NOT NULL,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        owner TEXT NOT NULL,
        plugin_id TEXT,
        revision INTEGER NOT NULL,
        body TEXT NOT NULL,
        digest TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(draft_id,revision),
        CHECK(state IN ('ACTIVE','DELETED'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pd_owner ON personal_drafts(org_id,region,owner,state);
      -- 学习个案：同 (tenant, pluginId, eventId, hypothesisKey) 唯一；来源事件与投影台账同标识。
      CREATE TABLE IF NOT EXISTS learning_cases(
        case_id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        plugin_id TEXT NOT NULL,
        project_id TEXT,
        event_id TEXT NOT NULL,
        source_event TEXT NOT NULL,
        hypothesis_key TEXT NOT NULL,
        category TEXT,
        status TEXT NOT NULL,
        proposal TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK(status IN ('PENDING','NO_REUSABLE','PROPOSED','CONFLICT'))
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS lc_event ON learning_cases(org_id,region,plugin_id,event_id,hypothesis_key);
      -- 学习提案幂等台账（§5：同幂等键同内容→原回执；不同内容→冲突，不用最后写入覆盖）。
      CREATE TABLE IF NOT EXISTS learning_proposals(
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        idempotency_key TEXT NOT NULL,
        case_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        content_digest TEXT NOT NULL,
        draft_digest TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(org_id,region,idempotency_key)
      ) STRICT;
      -- 不可变发布清单：行内容一经写入不可改（manifest 内容寻址）。
      CREATE TABLE IF NOT EXISTS knowledge_releases(
        release_id TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        audience TEXT NOT NULL,
        entries TEXT NOT NULL,
        manifest_digest TEXT NOT NULL,
        eval_report_ref TEXT,
        approver TEXT NOT NULL,
        prev_release_id TEXT,
        state TEXT NOT NULL DEFAULT 'CURRENT',
        stage TEXT NOT NULL DEFAULT 'STAGED',
        created_at TEXT NOT NULL,
        CHECK(state IN ('CURRENT','WITHDRAWN'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS krl_plugin ON knowledge_releases(plugin_id,org_id,region,state);
      -- 当前指针：expectedVersion 原子切换（RELEASE_VERSION_STALE）。
      CREATE TABLE IF NOT EXISTS knowledge_release_pointers(
        plugin_id TEXT NOT NULL,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        release_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(plugin_id,org_id,region)
      ) STRICT;
      -- 撤回台账：撤回是逐 (release, knowledgeId, revision) 的显式失效；回滚切换指针也不复活这些条目。
      CREATE TABLE IF NOT EXISTS knowledge_release_withdrawals(
        release_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        reason TEXT NOT NULL,
        withdrawn_at TEXT NOT NULL,
        PRIMARY KEY(release_id,knowledge_id,revision)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS krw_entry ON knowledge_release_withdrawals(knowledge_id,revision);
      -- L01-B/C：经验反馈账本只存枚举与标识（无自由文本通道）；同 (tenant,plugin,目标,kind,run)
      -- 幂等，重复记录返回原行。VALIDATED 只能由已应用的 ACTIVE 回执派生。
      CREATE TABLE IF NOT EXISTS knowledge_feedback(
        feedback_id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        plugin_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('RETRIEVED','USED','VALIDATED','CORRECTED')),
        run_id TEXT,
        correction_code TEXT,
        recorded_by TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      ) STRICT;
      -- 幂等键包含记录者：不同操作者对同一目标的独立纠正各自成行（阈值召回语义依赖这一点）；
      -- 同一记录者的重复提交仍幂等返回原行。
      CREATE UNIQUE INDEX IF NOT EXISTS kfb_idempotency ON knowledge_feedback(
        org_id,region,plugin_id,knowledge_id,revision,kind,COALESCE(run_id,''),recorded_by);
      CREATE INDEX IF NOT EXISTS kfb_target ON knowledge_feedback(knowledge_id,revision,kind);
      -- 学习运行时开关（默认开启；行不存在=ENABLED）。停用只关学习写入，不阻断检索/验证/消费。
      CREATE TABLE IF NOT EXISTS knowledge_runtime_flags(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL CHECK(value IN ('ENABLED','DISABLED')),
        code TEXT,
        updated_by TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_runtime_flag_events(
        sequence INTEGER PRIMARY KEY,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        code TEXT,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      -- L01-B/C 收口：再验证请求（治理动作，附着到具体修订；新修订激活时旧请求自动关闭）。
      CREATE TABLE IF NOT EXISTS knowledge_revalidation_requests(
        request_id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        plugin_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        reason_code TEXT NOT NULL CHECK(reason_code IN ('INCORRECT','MISAPPLIED','OUTDATED','SCOPE_MISMATCH','OTHER')),
        note TEXT,
        requested_by TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('OPEN','DONE')),
        created_at TEXT NOT NULL,
        closed_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS krr_target ON knowledge_revalidation_requests(knowledge_id,revision,state);
      -- KNW-26：变更事件的影响索引——有范围重评的持久化依据；受影响知识以 PENDING_VALIDATION 待验证。
      CREATE TABLE IF NOT EXISTS knowledge_impact_index(
        org_id TEXT NOT NULL DEFAULT 'default',
        region TEXT NOT NULL DEFAULT 'default',
        impact_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        change_kind TEXT NOT NULL,
        scope TEXT NOT NULL,
        affected_release_ids TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('PENDING_VALIDATION','REVALIDATED','DISMISSED')),
        created_at TEXT NOT NULL,
        PRIMARY KEY(org_id,impact_id)
      ) STRICT;
      -- v19：kii_natural 在下方租户键迁移后重建（旧库此刻可能还是无 org_id 的旧结构）。
      CREATE INDEX IF NOT EXISTS kii_status ON knowledge_impact_index(status);
      -- KNW-28：撤回墓碑——撤回后该发布不可再读的审计事实。一行对应一条被失效的发布条目，
      -- (release_id,knowledge_id,revision) 唯一，重复撤回幂等；watermark=撤回时刻库内该知识最高修订；
      -- recipients=发布受众+租户标识；in_flight_blocks=本次失效的发布条目清单（库内看不到 Run）；
      -- cache_invalidated=0：库内无发布指针/条目缓存，也无按发布建立的检索索引，撤回靠台账读取期失效。
      CREATE TABLE IF NOT EXISTS knowledge_release_tombstones(
        tombstone_id TEXT PRIMARY KEY,
        release_id TEXT NOT NULL,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        audience TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        watermark INTEGER NOT NULL,
        recipients TEXT NOT NULL,
        in_flight_blocks TEXT NOT NULL,
        cache_invalidated INTEGER NOT NULL,
        reason TEXT NOT NULL,
        code TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS krt_natural ON knowledge_release_tombstones(release_id,knowledge_id,revision);
      CREATE INDEX IF NOT EXISTS krt_release ON knowledge_release_tombstones(release_id);
      -- v20（KNW-30）：分诊决定持久化——个案分诊类别、分诊主体与独立性、批准计划、依据，
      -- 以及采用四项前提（缺省 0=未满足）。case_id 唯一：重复登记覆盖最新决定，created_at 保留首次。
      CREATE TABLE IF NOT EXISTS knowledge_triage_decisions(
        case_id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        decided_by_subject TEXT NOT NULL,
        decided_by_independent INTEGER NOT NULL,
        plan_id TEXT NOT NULL,
        reasons_json TEXT NOT NULL,
        deprojected INTEGER NOT NULL DEFAULT 0,
        deduplicated INTEGER NOT NULL DEFAULT 0,
        independently_verified INTEGER NOT NULL DEFAULT 0,
        audience_published INTEGER NOT NULL DEFAULT 0,
        decided_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      -- KNW-26：文控源↔知识记录映射——导入/发布路径登记引用，来源换版时据此反查受影响 knowledge@revision。
      -- 与 knowledge_source_links（分片回链）分表：本表按知识修订挂来源，主键天然幂等。
      CREATE TABLE IF NOT EXISTS knowledge_source_record_links(
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        source_id TEXT NOT NULL,
        source_revision INTEGER NOT NULL,
        linked_at TEXT NOT NULL,
        PRIMARY KEY(knowledge_id, revision, source_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ksrl_source ON knowledge_source_record_links(source_id);
      -- 运行→知识版本的聚合使用账（只有 runId/目标/结局枚举；无业务内容、无项目标识）。
      -- 控制面在 Run 终态时推送，评估报告据此计算失败率，不再谎称需要“未读的历史”。
      CREATE TABLE IF NOT EXISTS knowledge_run_usage(
        run_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('SUCCEEDED','FAILED','CANCELLED','UNKNOWN')),
        recorded_at TEXT NOT NULL,
        PRIMARY KEY(run_id,knowledge_id,revision)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS kru_target ON knowledge_run_usage(knowledge_id,revision);
      -- KT-3：规则级采用账（对账四元组的落账面）。仅标识 + 摘要：规则 id、知识目标与内容摘要、
      -- 产物 sha256/page/rowKey、矩阵摘要。不存规则正文、不存产物内容、不做模型自报入口。
      CREATE TABLE IF NOT EXISTS knowledge_run_rule_usage(
        run_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        matrix_digest TEXT NOT NULL,
        artifact_sha256 TEXT,
        page TEXT,
        row_key TEXT,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        content_digest TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY(run_id,rule_id,knowledge_id,revision)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS krru_target ON knowledge_run_rule_usage(knowledge_id,revision);
      CREATE INDEX IF NOT EXISTS krru_run ON knowledge_run_rule_usage(run_id);
      -- v14/REG-12：通用不可变资产引用（不再把模板字节作为 BLOB 存进公共库）。
      -- 资产按 sha256 内容寻址落在库外 knowledge-assets/，库内只记归属、大小与相对路径；
      -- 模板的版本/固定只是该通用资产的一种绑定（owner_plugin_id 不参与公共知识分支）。
      CREATE TABLE IF NOT EXISTS knowledge_assets(
        asset_id TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        media_type TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_asset_versions(
        owner_plugin_id TEXT NOT NULL,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL,
        asset_id TEXT NOT NULL,
        source_project TEXT,
        note TEXT,
        registered_by TEXT,
        registered_at TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(owner_plugin_id,org_id,region,version)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS knowledge_asset_versions_digest
        ON knowledge_asset_versions(owner_plugin_id,org_id,region,asset_id);`);
      // v19（STG-08）：影响索引补租户键并重建主键/自然键（旧行按所属修订回填）。
      if (!tableColumns('knowledge_impact_index').has('org_id')) {
        this.db.exec(`DROP TABLE IF EXISTS knowledge_impact_index_v18;
          ALTER TABLE knowledge_impact_index RENAME TO knowledge_impact_index_v18;
          CREATE TABLE knowledge_impact_index(org_id TEXT NOT NULL DEFAULT 'default',region TEXT NOT NULL DEFAULT 'default',impact_id TEXT NOT NULL,knowledge_id TEXT NOT NULL,revision INTEGER NOT NULL,change_kind TEXT NOT NULL,scope TEXT NOT NULL,affected_release_ids TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('PENDING_VALIDATION','REVALIDATED','DISMISSED')),created_at TEXT NOT NULL,PRIMARY KEY(org_id,impact_id)) STRICT;
          INSERT INTO knowledge_impact_index(org_id,region,impact_id,knowledge_id,revision,change_kind,scope,affected_release_ids,status,created_at)
            SELECT COALESCE(NULLIF(r.org_id,''),'default'),COALESCE(NULLIF(r.region,''),'default'),i.impact_id,i.knowledge_id,i.revision,i.change_kind,i.scope,i.affected_release_ids,i.status,i.created_at
            FROM knowledge_impact_index_v18 i LEFT JOIN knowledge_revisions r ON r.id=i.knowledge_id AND r.revision=i.revision;
          DROP TABLE knowledge_impact_index_v18;
          CREATE INDEX IF NOT EXISTS kii_status ON knowledge_impact_index(status);`);
      }
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS kii_natural ON knowledge_impact_index(org_id,knowledge_id,revision,change_kind);');
      // KNW-13：七类知识使用事实账本（只新增表，不改既有表）。
      applyUsageFactLedgerSchema(this.db);
      // KNW-05：学习预算表（只新增表，不改既有表）；与懒加载路径同一建表函数。
      applyLearningBudgetSchema(this.db);
      // v9：撤回台账补结构化原因码；旧行为 NULL，读取按 OTHER 解释。
      const withdrawalColumns = new Set(
        (this.db.prepare('PRAGMA table_info(knowledge_release_withdrawals)').all() as Array<{ name: string }>).map((row) => row.name),
      );
      if (!withdrawalColumns.has('code')) this.db.exec('ALTER TABLE knowledge_release_withdrawals ADD COLUMN code TEXT');
      // FTS5/trigram 在部分构建中不可用；建表失败不阻断存储，只降级检索路径。
      const ftsExisted = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='knowledge_fts'").get() !== undefined;
      // v21（STG-08）：全文索引行带租户键（与修订主键同口径）——两个租户的同名同修订正文不再靠
      // (id,revision) 猜想归属。旧索引没有租户列时整体重建：FTS 是派生索引，可从修订表无损重建。
      const ftsHasTenantColumns =
        ftsExisted && (this.db.prepare('PRAGMA table_info(knowledge_fts)').all() as Array<{ name: string }>).some((row) => row.name === 'org_id');
      // 需要（重）建索引行：新库（还没有索引）或旧索引缺租户列。
      const ftsNeedsBuild = !ftsHasTenantColumns;
      let fts = true;
      try {
        if (ftsExisted && ftsNeedsBuild) this.db.exec('DROP TABLE knowledge_fts');
        this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
          id UNINDEXED,revision UNINDEXED,org_id UNINDEXED,region UNINDEXED,text,tokenize = 'trigram')`);
      } catch {
        fts = false;
      }
      this.ftsEnabled = fts;
      let chunksFts = true;
      try {
        this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_chunks_fts USING fts5(text, tokenize = 'trigram')`);
      } catch {
        chunksFts = false;
      }
      this.chunksFtsEnabled = chunksFts;
      const tagsExisted = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='knowledge_tags'").get() !== undefined;
      if ((fts && ftsNeedsBuild) || !tagsExisted) {
        // v1 → v2 迁移，或 v2 库首次在支持 FTS 的环境打开：为全部存量修订补建全文索引与标签行，不修改既有行。
        const rows = this.db.prepare('SELECT org_id,region,id,revision,body FROM knowledge_revisions').all() as Array<{
          org_id: string;
          region: string;
          id: string;
          revision: number;
          body: string;
        }>;
        const insertFts = this.db.prepare('INSERT INTO knowledge_fts(id,revision,org_id,region,text) VALUES(?,?,?,?,?)');
        const tagStmt = this.db.prepare('INSERT OR IGNORE INTO knowledge_tags(org_id,region,id,revision,facet,value) VALUES(?,?,?,?,?,?)');
        const insertTag: TagWriter = (orgId, region, id, revision, facet, value) => tagStmt.run(orgId, region, id, revision, facet, value);
        for (const row of rows) {
          const body = normalizeDraft(JSON.parse(String(row.body)));
          if (fts && ftsNeedsBuild) insertFts.run(row.id, Number(row.revision), String(row.org_id ?? ''), String(row.region ?? ''), searchText(body));
          if (!tagsExisted) insertTags(insertTag, row.id, Number(row.revision), body);
        }
      }
      // REG-12：v11 `dvp_templates`（asset BLOB）→ 通用资产引用 + 库外资产文件。
      // 旧表只读保留；迁移幂等（已存在版本不覆盖）。
      this.migrateLegacyTemplates();
      // v16（KNW-19/20 治理数据面）：通用 taxonomy 与来源登记表，只新增，不动既有表。
      applyGovernanceSchema(this.db);
      // v17（PRJ 项目档案）：project_profiles 修订表与 profile_audit 更正审计表，只新增，不动既有表。
      applyProfileSchema(this.db);
      // v18（KNW-22 消费数据面）：revision_lifecycles 与 consumption_licenses 表，只新增，不动既有表。
      applyConsumptionSchema(this.db);
      this.consumption = createConsumptionStore(this.db);
      // KNW-11：具名业务负责人绑定表，只新增，不动既有表。
      applyBusinessOwnerSchema(this.db);
      this.businessOwners = createBusinessOwnerBindingStore(this.db);
      // KNW-03 / PLT-01：Work 权威基线与角色上下文登记（与 baseline/work-baseline-schema.ts 的
      // 懒建 DDL 同口径）；CREATE TABLE/INDEX IF NOT EXISTS，重复执行无副作用。
      this.db.exec(`CREATE TABLE IF NOT EXISTS work_baselines(
        work_id TEXT NOT NULL,
        baseline_version INTEGER NOT NULL,
        source_run_id TEXT NOT NULL,
        edc_declaration TEXT,
        projection_digest TEXT NOT NULL,
        created_at TEXT NOT NULL,
        baseline_extra TEXT,
        PRIMARY KEY(work_id, baseline_version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS work_baseline_bindings(
        work_id TEXT NOT NULL,
        baseline_version INTEGER NOT NULL,
        role_id TEXT NOT NULL,
        binding_ref TEXT NOT NULL,
        context_digest TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(work_id, baseline_version, role_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS work_baselines_lookup
        ON work_baselines(work_id, baseline_version);`);
      this.db.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${SCHEMA_VERSION}; COMMIT;`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
  /** 库文件路径：快照公式共用（service.createSnapshot 委托 snapshot-readonly.readSnapshot 保证逐字节一致）。 */
  get path(): string {
    return this.dbPath;
  }
  /** 事务（可重入）：外层 BEGIN IMMEDIATE，内层 SAVEPOINT——嵌套失败只回滚到保存点，外层仍可选择继续或整体回滚。
   *  （ADR-0005 D3：候选落库与个案推进 PROPOSED 必须同事务，而 learningCaseUpdateStatus 自带事务。） */
  private txDepth = 0;
  transaction<T>(action: () => T): T {
    if (this.txDepth > 0) {
      this.db.exec('SAVEPOINT nested');
      const anchorMark = this.pendingExternalAnchors.length;
      try {
        const r = action();
        this.db.exec('RELEASE nested');
        return r;
      } catch (error) {
        // 保存点回滚：嵌套作用域内排队的库外锚点一并作废——它们指向的链头没有落库。
        this.pendingExternalAnchors.length = anchorMark;
        this.db.exec('ROLLBACK TO nested');
        throw error;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth++;
    try {
      const r = action();
      // REG-07：库外锚点**先于提交**落盘（写前见证）。顺序反过来（先提交再写锚点）时，锚点写失败会留下
      // 「库内有锚点、库外无见证」的不可检测缺口；写前见证最坏只留下「库外有、库内无」的可检测不一致
      // （EXTERNAL_ANCHOR_MISSING_IN_DB），由校验报出并须经批准重设基线。锚点写不出去 = 本事务整体回滚。
      this.flushExternalAnchors();
      this.db.exec('COMMIT');
      return r;
    } catch (error) {
      this.pendingExternalAnchors = [];
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 提交已失败时 SQLite 可能已自动回滚；原始错误照常上抛。
      }
      throw error;
    } finally {
      this.txDepth--;
    }
  }
  // ---------- REG-07：独立受控锚点（库外只增写入面） ----------
  private externalAnchorSink?: AuditAnchorSink;
  private pendingExternalAnchors: ExternalAuditAnchorEntry[] = [];
  private auditStoreIdValue?: string;
  /** 装配时发现的锚点面问题（不可读 / 损坏 / 不属于本库 / 被截短或改写）。置位后本进程内全部审计写入
   *  失败关闭，直到重新装配（换新锚点文件或恢复正确的库）；读与校验照常，便于运维取证。 */
  private anchorStartProblem?: string;
  /** 重设基线自身的追加不受「截短/改写」守卫拦截（它正是对这两种状态的经批准处置）。 */
  private anchorRebaselinePending = false;
  /** 装配库外锚点写入面（运维提供的受控位置）。未装配 = 只有库内锚点（独立审计指出的缺口仍在）。
   *  有排队中的锚点时不得更换写入面。装配即固化库标识并核对锚点文件：库外第一条记录之前库里就有
   *  storeId，任何一份之后的库副本都带同一标识（否则恢复出的旧副本会被误判为「别的库」）。 */
  setExternalAuditAnchorSink(sink: AuditAnchorSink | undefined): void {
    if (this.pendingExternalAnchors.length > 0) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_PENDING');
    this.externalAnchorSink = sink;
    this.anchorStartProblem = undefined;
    this.anchorRebaselinePending = false;
    if (!sink) return;
    this.auditStoreId();
    try {
      const state = this.anchorFileState(sink.list(), this.auditStoreId());
      this.anchorStartProblem = state.foreign
        ? 'KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH'
        : state.truncated
          ? 'KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED'
          : state.rewritten
            ? 'KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN'
            : undefined;
    } catch (error) {
      this.anchorStartProblem = anchorFaultCode(error);
    }
  }
  /** 锚点面状态（装配期核对结果；只读）。部署装配据此决定是否拒绝启动。 */
  auditWitnessState(): { configured: boolean; problem?: string } {
    return this.externalAnchorSink === undefined
      ? { configured: false }
      : { configured: true, ...(this.anchorStartProblem ? { problem: this.anchorStartProblem } : {}) };
  }
  private assertAuditWritable(): void {
    if (this.anchorStartProblem) throw new Error(this.anchorStartProblem);
  }
  /** 库标识的只读窥视（校验路径不借机创建标识）。 */
  private peekAuditStoreId(): string | null {
    return this.auditStoreIdValue
      ?? (this.db.prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_store_id'").get() as { value: string } | undefined)?.value
      ?? null;
  }
  /** 库外见证的尾巴：库里记住「在锚点文件写到了第几条、最后一条是什么」。锚点文件被整个清空或换成
   *  空文件时，文件自身的哈希链读回是「零条记录」——没有这份库内记忆，外部见证会被静默关掉而校验照样通过。
   *  元数据缺失 = 从未写出过；元数据损坏 → n=NaN（按不可信处理）。 */
  private readExternalTail(): { n: number; last: string | null } {
    const row = this.db.prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_external_tail'").get() as { value: string } | undefined;
    if (!row) return { n: 0, last: null };
    try {
      const parsed = JSON.parse(row.value) as { n?: unknown; last?: unknown };
      if (parsed && Number.isSafeInteger(parsed.n) && (parsed.n as number) >= 0) {
        return { n: parsed.n as number, last: typeof parsed.last === 'string' ? parsed.last : null };
      }
    } catch {
      // 元数据损坏：按不可信处理
    }
    return { n: Number.NaN, last: null };
  }
  private writeExternalTail(n: number, last: string): void {
    this.db
      .prepare(
        `INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_external_tail',?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      )
      .run(JSON.stringify({ n, last }));
  }
  /** 锚点文件 vs 库内记忆（只读）。调用方保证 sink.list() 已校验文件自身哈希链（损坏即抛）。
   *  foreign：文件里有别的库的记录（文件被挪用，或本库被换成了另一个库）；
   *  truncated：文件比库里记的短（被清空/截短/换了新路径的空文件）；
   *  rewritten：文件不短于库里记的，但第 n 条不是库里记的那条（清空后重长/中段改写），或库内记忆不可读。 */
  private anchorFileState(
    entries: ExternalAuditAnchorEntry[],
    storeId: string | null,
  ): { foreign: boolean; truncated: boolean; rewritten: boolean; maxAnchorId: number } {
    const tail = this.readExternalTail();
    const intactMeta = Number.isSafeInteger(tail.n) && tail.n >= 0;
    const truncated = intactMeta && entries.length < tail.n;
    const rewritten = !intactMeta
      || (tail.n > 0 && !truncated && (tail.last === null || entryFingerprint(entries[tail.n - 1]) !== tail.last));
    return {
      foreign: entries.some((entry) => entry.storeId !== storeId),
      truncated,
      rewritten,
      maxAnchorId: entries.reduce((max, entry) => (entry.kind === 'anchor' && entry.anchor ? Math.max(max, entry.anchor.anchorId) : max), 0),
    };
  }
  /** 每个库一个不可变标识（首开时生成并固化）：库外锚点记录都带上它，使一份锚点文件无法被
   *  挪去给另一个库背书——库被换成别的库 → storeId 对不上 → 校验失败。 */
  auditStoreId(): string {
    if (this.auditStoreIdValue) return this.auditStoreIdValue;
    const row = this.db.prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_store_id'").get() as { value: string } | undefined;
    if (row?.value) {
      this.auditStoreIdValue = row.value;
      return row.value;
    }
    const id = randomUUID();
    this.db.prepare("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_store_id',?)").run(id);
    this.auditStoreIdValue = id;
    return id;
  }
  private emitExternalAnchor(entry: ExternalAuditAnchorEntry): void {
    if (!this.externalAnchorSink) return;
    this.pendingExternalAnchors.push(entry);
    if (this.txDepth === 0) this.flushExternalAnchors();
  }
  private flushExternalAnchors(): void {
    if (this.pendingExternalAnchors.length === 0) return;
    const sink = this.externalAnchorSink!;
    const pending = this.pendingExternalAnchors;
    const rebaselining = this.anchorRebaselinePending;
    this.anchorRebaselinePending = false;
    this.pendingExternalAnchors = [];
    try {
      // 每次锚点写出前读回整份锚点文件并逐项核对（sink.list 内校验文件自身哈希链；本段处于库写事务内，
      // 与其他写者串行，读回—追加—记忆为一个不可分割的步骤）：
      //  - 归属：文件里有别的库的记录 = 文件被挪用，或本库被换成了另一个库。只增文件一旦被污染无法清除，绝不追加。
      //  - 截短/改写：文件比库里记的短，或第 n 条不是库里记的那条（清空后重长/中段改写）——写入失败关闭，
      //    直到经批准重设基线（重设基线自身的追加不受此拦截）。
      //  - 回放：库内新锚点 id 不大于文件里已有的最大 id = 本库落后于库外见证（被回滚/换成旧副本，或上一次
      //    写出中途失败后事务已回滚）。AUTOINCREMENT 的 id 在同一库内严格递增，出现回放即失败关闭。
      const entries = sink.list();
      const state = this.anchorFileState(entries, this.auditStoreId());
      if (state.foreign) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH');
      if (!rebaselining) {
        if (state.truncated) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED');
        if (state.rewritten) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN');
      }
      for (const entry of pending) {
        if (entry.kind === 'anchor' && entry.anchor && entry.anchor.anchorId <= state.maxAnchorId) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_REPLAY');
        sink.append(entry);
        if (entry.kind === 'anchor' && entry.anchor) state.maxAnchorId = Math.max(state.maxAnchorId, entry.anchor.anchorId);
      }
      // 库内记忆与锚点行同一事务提交：记住写到了第几条、最后一条是什么。
      this.writeExternalTail(entries.length + pending.length, entryFingerprint(pending[pending.length - 1]));
    } catch (error) {
      // 锚点写不出去 = 审计链失去独立见证：本事务失败关闭，绝不静默降级为「只写库内」。
      // 已写出的前几条留在锚点文件里成为「库外有、库内无」的可检测记录（须经批准重设基线）。
      throw new Error(anchorFaultCode(error));
    }
  }
  /** 在已有事务内落一个锚点（库内一行 + 库外一条）。 */
  private insertAuditAnchor(reason: string): AuditAnchorRecord {
    this.assertAuditWritable();
    const head = this.readAuditChainHead();
    const recordedAt = new Date().toISOString();
    const inserted = this.db
      .prepare('INSERT INTO knowledge_audit_anchors(head_sequence,head_hash,total,recorded_at,reason) VALUES(?,?,?,?,?)')
      .run(head.headSequence, head.headHash, head.total, recordedAt, reason);
    const record: AuditAnchorRecord = {
      storeId: this.auditStoreId(),
      anchorId: Number(inserted.lastInsertRowid),
      ...head,
      recordedAt,
      reason,
    };
    const { storeId: _storeId, ...anchor } = record;
    this.emitExternalAnchor({ kind: 'anchor', storeId: record.storeId, at: recordedAt, reason, anchor });
    return record;
  }
  /** H02-01/P0-5a：写时审计链。**读链头与追加在同一事务内**（外层调用已有事务时走 SAVEPOINT），
   *  因此并发写者不会读到同一链头；prev_hash 唯一索引让任何事务外分叉写入直接失败。
   *  首条链式事件 = GENESIS；旧链外历史（迁移前写入、prev_hash NULL 且 ≤ 水位线）在导出时明示，不重签、不伪造。 */
  event(id: string, revision: number, operation: string, details: unknown, tenant?: { orgId?: string; region?: string }): void {
    // REG-07：锚点面不可信（装配时发现不可读/损坏/不属于本库）或库外锚点写不出时，本事件写入失败关闭
    // （锚点先于提交落盘，见 transaction）。
    this.assertAuditWritable();
    const encoded = canonical(details);
    this.transaction(() => {
      // v19（STG-08）：事件带租户键——租户取所属修订。v21 起主键含租户，写入方（insert/setState）
      // 显式传命名空间；未传时按 (id,revision) 唯一确定，两个租户都存在同修订则失败关闭（不猜）。
      // 归属不明的行仍落 'default'（v19 派生行既有口径）；去重键与写入键都含 org_id。
      const namespace = this.revisionNamespace(id, revision, tenant);
      const orgId = namespace.orgId || 'default', region = namespace.region || 'default';
      // KNW-OOO-01：事件按来源+逻辑序号去重——(org,id,revision,operation,details) 已落库时直接返回，
      // 不追加行、不推进链头。details 按写入时的 canonical 编码比较（与下面 INSERT 用同一表达式）。
      const duplicate = this.db
        .prepare('SELECT 1 FROM knowledge_events WHERE org_id=? AND id=? AND revision=? AND operation=? AND details=? LIMIT 1')
        .get(orgId, id, revision, operation, encoded);
      if (duplicate !== undefined) return;
      const prev = this.db
        .prepare('SELECT id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence DESC LIMIT 1')
        .get() as { id: string; revision: number; operation: string; details: string; created_at: string; prev_hash: string | null } | undefined;
      // 链头 = 上一条事件的计算 hash（由其字段 + 其 prev_hash 重算）；空库/旧链外历史 → GENESIS。
      const prevHash = prev
        ? auditEventHash(prev.prev_hash ?? AUDIT_GENESIS, prev.id, prev.revision, prev.operation, prev.details, prev.created_at)
        : AUDIT_GENESIS;
      // 单调时钟：两条相邻事件若字段完全一致且落在同一毫秒，后一条的计算 hash 会等于前一条（自环），
      // 再下一条的 prev_hash 就会与它相同而撞唯一索引。把 created_at 严格递增到 prev+1ms，
      // 既保持 hash 口径不变（校验仍按库里字段重算），也不把正常重复写入变成写失败。
      let now = new Date().toISOString();
      if (prev && now <= prev.created_at) {
        const bumped = Date.parse(prev.created_at);
        if (Number.isFinite(bumped)) now = new Date(bumped + 1).toISOString();
      }
      // v19：sequence 不再是 SQLite rowid 自增列（主键改为 (org_id,sequence)），改为显式分配：
      // 取「表内最大序号」与「只增高水位」的较大者 +1。BEGIN IMMEDIATE 保证单写者；删尾行后
      // 高水位仍挡住序号复用（与 AUTOINCREMENT 同一语义，校验口径不变）。
      const highWater = Number(
        (this.db.prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_max_sequence'").get() as { value: string } | undefined)?.value ?? 0,
      );
      const maxSequence = Number((this.db.prepare('SELECT COALESCE(MAX(sequence),0) AS n FROM knowledge_events').get() as { n: number }).n);
      const sequence = Math.max(highWater, maxSequence) + 1;
      this.db
        .prepare('INSERT INTO knowledge_events(org_id,region,sequence,id,revision,operation,details,created_at,prev_hash) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(orgId, region, sequence, id, revision, operation, encoded, now, prevHash);
      // P0-5c：序号高水位只增。锚点/校验以它判定尾部是否被删或序号是否被复用。
      this.db
        .prepare(
          `INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_max_sequence',?)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value
           WHERE CAST(knowledge_audit_meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
        )
        .run(String(sequence));
      // REG-07 周期锚点：不依赖任何外部调用方，链每前进 AUDIT_ANCHOR_INTERVAL 步落一个锚点。
      if (sequence % AUDIT_ANCHOR_INTERVAL === 0) this.insertAuditAnchor('interval');
    });
  }
  /** H02-01/P0-5b：迁移水位线——只有 sequence ≤ 水位线的行允许 prev_hash IS NULL（旧链外历史）。
   *  水位线在库首次以 v13 打开时固化：有链式事件则取首条链式事件之前的 NULL 行上界，否则取当前最大 sequence；
   *  固化后不再重算（否则伪造的 NULL 会被吸收进边界），水位线之后的 NULL 锚点一律判伪造。 */
  private auditLegacyWatermark(): number {
    const row = this.db
      .prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_legacy_watermark'")
      .get() as { value: string } | undefined;
    return row ? Number(row.value) : 0;
  }
  /** P0-5c：已提交过的最大 sequence（只增）。当前最大 sequence 低于它 = 尾部被删或序号被复用。 */
  private auditHighWater(): number {
    const row = this.db
      .prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_max_sequence'")
      .get() as { value: string } | undefined;
    return row ? Number(row.value) : 0;
  }
  /** 从当前库读出链头（只读）。链头 hash 与导出/锚点同口径：sha256(prev_hash ?? GENESIS | 行字段)。 */
  private readAuditChainHead(): { headSequence: number; headHash: string | null; total: number } {
    const row = this.db
      .prepare('SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence DESC LIMIT 1')
      .get() as { sequence: number; id: string; revision: number; operation: string; details: string; created_at: string; prev_hash: string | null } | undefined;
    const total = Number((this.db.prepare('SELECT COUNT(*) AS n FROM knowledge_events').get() as { n: number }).n);
    const headHash = row
      ? auditEventHash(row.prev_hash ?? AUDIT_GENESIS, row.id, row.revision, row.operation, row.details, row.created_at)
      : null;
    return { headSequence: row?.sequence ?? 0, headHash, total };
  }
  /** P0-5c：持久锚点（只增）。每次链头被读取或显式记录时追加一行；
   *  锚点一旦记录不会被删除或改写，verifyAuditChain 以最严格锚点判定尾部截断/锚点行改写。 */
  recordAuditAnchor(reason: string): { anchorId: number; headSequence: number; headHash: string | null; total: number; recordedAt: string } {
    if (typeof reason !== 'string' || !reason.trim()) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_REASON_INVALID');
    return this.transaction(() => this.insertAuditAnchor(reason.trim()));
  }
  /** H02-01：审计链头（最大 sequence 事件的计算 hash；空库返回 null）。P0-5c：读取即追加持久锚点。 */
  auditChainHead(): { headSequence: number; headHash: string | null; total: number } {
    return this.transaction(() => this.insertAuditAnchor('chain_head'));
  }
  /** REG-07：库外锚点比对（只读）。返回库外锚点里库内缺失/不一致的锚点 id，供校验与重设基线共用。 */
  private externalAnchorDiff(): {
    entries: number;
    live: number;
    missing: number[];
    mismatched: number[];
    superseded: number[];
    foreignStore: boolean;
    fileTruncated: boolean;
    fileRewritten: boolean;
    maxSequence: number;
    maxTotal: number;
    maxAnchorIdInFile: number;
  } {
    const empty = { entries: 0, live: 0, missing: [] as number[], mismatched: [] as number[], superseded: [], foreignStore: false, fileTruncated: false, fileRewritten: false, maxSequence: 0, maxTotal: 0, maxAnchorIdInFile: 0 };
    if (!this.externalAnchorSink) return empty;
    const entries = this.externalAnchorSink.list();
    const storeId = this.peekAuditStoreId();
    const state = this.anchorFileState(entries, storeId);
    const superseded = new Set<number>();
    for (const entry of entries) {
      if (entry.kind === 'rebaseline') for (const anchorId of entry.superseded ?? []) superseded.add(anchorId);
    }
    const byId = this.db.prepare('SELECT head_sequence,head_hash,total FROM knowledge_audit_anchors WHERE anchor_id=?');
    const result = { ...empty, entries: entries.length, superseded: [...superseded], foreignStore: state.foreign, fileTruncated: state.truncated, fileRewritten: state.rewritten, maxAnchorIdInFile: state.maxAnchorId };
    for (const entry of entries) {
      // 别的库的锚点记录出现在这里 = 锚点文件被挪用，或库被换成了另一个库。
      if (entry.storeId !== storeId) continue;
      if (entry.kind !== 'anchor' || !entry.anchor) continue;
      const { anchorId, headSequence, headHash, total } = entry.anchor;
      if (superseded.has(anchorId)) continue;
      result.maxSequence = Math.max(result.maxSequence, headSequence);
      result.maxTotal = Math.max(result.maxTotal, total);
      const row = byId.get(anchorId) as { head_sequence: number; head_hash: string | null; total: number } | undefined;
      // live = 库内外一致、仍被追认的锚点数；库外有库内无的进 missing，不算 live。
      if (!row) result.missing.push(anchorId);
      else if (Number(row.head_sequence) !== headSequence || row.head_hash !== headHash || Number(row.total) !== total) result.mismatched.push(anchorId);
      else result.live += 1;
    }
    return result;
  }
  private externalAnchorProblems(diff: ReturnType<KnowledgeStore['externalAnchorDiff']>, headSequence: number, total: number): string[] {
    const problems: string[] = [];
    if (diff.foreignStore) problems.push('EXTERNAL_ANCHOR_STORE_MISMATCH');
    // 文件被清空/截短/改写：仅凭文件自身读回是「零条或另一套记录」，必须靠库内记忆才能发现。
    if (diff.fileTruncated) problems.push('EXTERNAL_ANCHOR_FILE_TRUNCATED');
    if (diff.fileRewritten) problems.push('EXTERNAL_ANCHOR_FILE_REWRITTEN');
    if (diff.missing.length) problems.push('EXTERNAL_ANCHOR_MISSING_IN_DB');
    if (diff.mismatched.length) problems.push('EXTERNAL_ANCHOR_MISMATCH');
    // 库内链头低于库外已见证的链头 = 库被回滚/替换成旧副本（整库替换时库内锚点自身是一致的）。
    if (headSequence < diff.maxSequence || total < diff.maxTotal) problems.push('TRUNCATED_BELOW_EXTERNAL_ANCHOR');
    return problems;
  }
  /** REG-07：经批准的恢复/回退之后重设基线。把「库外已见证、库内确认不存在」的锚点登记为不再追认
   *  （只增一条 rebaseline 记录，带批准凭据引用与当时库内链头）——截断事实保留在锚点文件里，
   *  后续校验不再把它们当问题。锚点文件曾被清空/截短/改写时同样在此经批准接受其现状（当时的文件条数记入
   *  rebaseline 记录）。没有非空的批准凭据引用不得重设基线；锚点文件不属于本库时不得借重设基线追认。 */
  auditAnchorRebaseline(reason: string, ticket: string): { superseded: number[]; head: { headSequence: number; headHash: string | null; total: number }; fileEntries: number } {
    if (!this.externalAnchorSink) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_NOT_CONFIGURED');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_REASON_INVALID');
    if (typeof ticket !== 'string' || !ticket.trim() || ticket.length > 160) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_TICKET_REQUIRED');
    return this.transaction(() => {
      const diff = this.externalAnchorDiff();
      // 锚点文件不属于本库：不能借重设基线把「别的库的见证」追认掉。换新锚点文件或恢复正确的库。
      if (diff.foreignStore) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH');
      const head = this.readAuditChainHead();
      const superseded = [...new Set([...diff.missing, ...diff.mismatched])];
      const at = new Date().toISOString();
      this.anchorRebaselinePending = true;
      this.emitExternalAnchor({
        kind: 'rebaseline',
        storeId: this.auditStoreId(),
        at,
        reason: reason.trim(),
        ticket: ticket.trim(),
        superseded,
        head,
        fileEntries: diff.entries,
      });
      // 重设基线后库内锚点 id 必须越过锚点文件里已有的最大 id，否则下一个锚点会触发回放守卫。
      const beyond = diff.maxAnchorIdInFile + 1;
      const bumped = this.db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='knowledge_audit_anchors' AND seq<?").run(beyond, beyond);
      if (Number(bumped.changes) === 0) {
        const current = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='knowledge_audit_anchors'").get() as { seq: number } | undefined;
        if (!current) this.db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES('knowledge_audit_anchors',?)").run(beyond);
      }
      // 装配期记下的「截短/改写」问题至此解除（本进程后续写入恢复）；其它写入失败关闭的原因不受影响。
      if (this.anchorStartProblem === 'KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED' || this.anchorStartProblem === 'KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN') {
        this.anchorStartProblem = undefined;
      }
      return { superseded, head, fileEntries: diff.entries };
    });
  }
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
    breaks: Array<{ sequence: number; id: string; expectedPrevHash: string; actualPrevHash: string | null }>;
    problems: string[];
    genesis: string;
    legacyRows: number;
    watermark: number;
    headSequence: number;
    anchor: { anchorId: number; headSequence: number; headHash: string | null; total: number } | null;
    external: AuditChainExternalReport;
  } {
    const rows = this.db
      .prepare('SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence ASC')
      .all() as Array<{ sequence: number; id: string; revision: number; operation: string; details: string; created_at: string; prev_hash: string | null }>;
    const watermark = this.auditLegacyWatermark();
    const breaks: Array<{ sequence: number; id: string; expectedPrevHash: string; actualPrevHash: string | null }> = [];
    const problems: string[] = [];
    const computedBySequence = new Map<number, string>();
    let runningHash = AUDIT_GENESIS;
    let legacyRows = 0;
    for (const row of rows) {
      // 写者口径：hash 由本条 prev_hash（NULL 视作 GENESIS）+ 本条字段决定；跨条承接用 runningHash 校验。
      const computedHash = auditEventHash(row.prev_hash ?? AUDIT_GENESIS, row.id, row.revision, row.operation, row.details, row.created_at);
      computedBySequence.set(Number(row.sequence), computedHash);
      if (row.prev_hash === null) {
        if (Number(row.sequence) <= watermark) {
          // 迁移前旧链外历史：自锚定，不校验 prev_hash；后续条必须承接本条 hash。
          legacyRows++;
        } else {
          // 水位线之后重设 NULL 锚点 = 伪造逃生门。
          problems.push('NULL_ANCHOR_AFTER_WATERMARK');
          breaks.push({ sequence: row.sequence, id: row.id, expectedPrevHash: runningHash, actualPrevHash: null });
        }
      } else if (row.prev_hash !== runningHash) {
        breaks.push({ sequence: row.sequence, id: row.id, expectedPrevHash: runningHash, actualPrevHash: row.prev_hash });
      }
      runningHash = computedHash;
    }
    const headSequence = rows.length ? Number(rows[rows.length - 1].sequence) : 0;
    const total = rows.length;
    // P0-5c：以最严格的持久锚点（最大 headSequence、最大 total）比对。
    const aggregate = this.db
      .prepare('SELECT MAX(head_sequence) AS max_sequence, MAX(total) AS max_total, COUNT(*) AS n FROM knowledge_audit_anchors')
      .get() as { max_sequence: number | null; max_total: number | null; n: number };
    let anchor: { anchorId: number; headSequence: number; headHash: string | null; total: number } | null = null;
    if (Number(aggregate.n) > 0) {
      const strictest = this.db
        .prepare(
          `SELECT anchor_id,head_sequence,head_hash,total FROM knowledge_audit_anchors
           WHERE head_sequence=(SELECT MAX(head_sequence) FROM knowledge_audit_anchors)
           ORDER BY total DESC, anchor_id DESC LIMIT 1`,
        )
        .get() as { anchor_id: number; head_sequence: number; head_hash: string | null; total: number };
      anchor = {
        anchorId: Number(strictest.anchor_id),
        headSequence: Number(strictest.head_sequence),
        headHash: strictest.head_hash === null ? null : String(strictest.head_hash),
        total: Number(strictest.total),
      };
      if (headSequence < Number(aggregate.max_sequence ?? 0) || total < Number(aggregate.max_total ?? 0))
        problems.push('TRUNCATED_BELOW_ANCHOR');
      // 锚点行若仍在，其内容必须仍产生锚点记录的 hash（抓尾部行被改写/同序号顶替）。
      if (anchor.headSequence > 0 && anchor.headHash !== null) {
        const current = computedBySequence.get(anchor.headSequence);
        if (current === undefined) {
          if (!problems.includes('TRUNCATED_BELOW_ANCHOR')) problems.push('TRUNCATED_BELOW_ANCHOR');
        } else if (current !== anchor.headHash) {
          problems.push('ANCHOR_HEAD_HASH_MISMATCH');
        }
      }
    }
    if (headSequence < this.auditHighWater()) problems.push('TRUNCATED_BELOW_HIGH_WATER');
    // REG-07：库外锚点比对。库外不可读/损坏 = 锚点面不可信，一律判失败（绝不当成「没有锚点」）。
    const external: AuditChainExternalReport = {
      configured: this.externalAnchorSink !== undefined,
      entries: 0, live: 0, missing: [], mismatched: [], superseded: [], problems: [],
    };
    if (this.externalAnchorSink) {
      try {
        const diff = this.externalAnchorDiff();
        const externalProblems = this.externalAnchorProblems(diff, headSequence, total);
        problems.push(...externalProblems);
        external.entries = diff.entries;
        external.live = diff.live;
        external.missing = diff.missing;
        external.mismatched = diff.mismatched;
        external.superseded = diff.superseded;
        external.problems = externalProblems;
      } catch (error) {
        const code = error instanceof Error && error.message === 'KNOWLEDGE_AUDIT_ANCHOR_FILE_UNREADABLE'
          ? 'EXTERNAL_ANCHOR_UNREADABLE'
          : 'EXTERNAL_ANCHOR_FILE_BROKEN';
        problems.push(code);
        external.problems.push(code);
      }
    }
    const uniqueState = this.db
      .prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_prev_hash_unique'")
      .get() as { value: string } | undefined;
    if (uniqueState?.value !== 'ok') problems.push('PREV_HASH_UNIQUE_INDEX_UNAVAILABLE');
    return {
      chainValid: breaks.length === 0 && problems.length === 0,
      total,
      breaks,
      problems,
      genesis: AUDIT_GENESIS,
      legacyRows,
      watermark,
      headSequence,
      anchor,
      external,
    };
  }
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
  }> {
    const rows = this.db
      .prepare('SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence ASC')
      .all() as Array<{ sequence: number; id: string; revision: number; operation: string; details: string; created_at: string; prev_hash: string | null }>;
    const watermark = this.auditLegacyWatermark();
    let runningHash = AUDIT_GENESIS;
    const out: Array<{ sequence: number; id: string; revision: number; operation: string; details: unknown; createdAt: string; prevHash: string | null; computedHash: string; ok: boolean; legacy: boolean }> = [];
    for (const row of rows) {
      const computedHash = auditEventHash(row.prev_hash ?? AUDIT_GENESIS, row.id, row.revision, row.operation, row.details, row.created_at);
      const legacy = row.prev_hash === null && Number(row.sequence) <= watermark;
      const ok = row.prev_hash === null ? legacy : row.prev_hash === runningHash;
      out.push({
        sequence: row.sequence,
        id: row.id,
        revision: row.revision,
        operation: row.operation,
        details: JSON.parse(row.details),
        createdAt: row.created_at,
        prevHash: row.prev_hash,
        computedHash,
        ok,
        legacy,
      });
      runningHash = computedHash;
    }
    return out;
  }
  private decode(row: Record<string, unknown>): KnowledgeRecord {
    const body = normalizeDraft(JSON.parse(String(row.body)));
    // v21（STG-08）：归属不明的旧行落「未声明」隔离命名空间 ''，读回时按“未声明”还原（不冒充任何租户）。
    const rowOrgId = row.org_id === null || row.org_id === undefined || row.org_id === '' ? null : row.org_id;
    const rowRegion = row.region === null || row.region === undefined || row.region === '' ? null : row.region;
    if (
      digest(body) !== row.digest ||
      body.knowledgeId !== row.id ||
      body.scope !== row.scope ||
      (body.pluginId ?? null) !== row.plugin_id ||
      (body.projectId ?? null) !== row.project_id ||
      (body.orgId ?? null) !== rowOrgId ||
      (body.region ?? null) !== rowRegion ||
      (body.evidenceAttributes?.edcFamily ?? null) !== (row.edc_family ?? null) ||
      (body.evidenceAttributes?.phase ?? null) !== (row.phase ?? null) ||
      (body.evidenceAttributes?.studyType ?? null) !== (row.study_type ?? null)
    )
      throw new Error('KNOWLEDGE_RECORD_CHANGED');
    return {
      ...body,
      revision: Number(row.revision),
      contentDigest: String(row.digest),
      state: String(row.state) as State,
      createdAt: String(row.created_at),
    };
  }
  /** 读取修订。v21（STG-08）：给定租户时只在该租户命名空间内取（外加归属不明的旧行，
   *  与 scoped() 的 NULL 旧行可见性同口径），两个租户的同名同修订互不可见。 */
  get(id: string, revision?: number, tenant?: { orgId?: string; region?: string }): KnowledgeRecord | undefined {
    const clauses = ['id=?'];
    const args: SQLInputValue[] = [id];
    if (tenant?.orgId !== undefined) {
      clauses.push("(org_id=? OR org_id IS NULL OR org_id='')");
      args.push(tenant.orgId);
    }
    if (tenant?.region !== undefined) {
      clauses.push("(region=? OR region IS NULL OR region='')");
      args.push(tenant.region);
    }
    if (revision !== undefined) {
      clauses.push('revision=?');
      args.push(revision);
    }
    const where = clauses.join(' AND ');
    const row =
      revision === undefined
        ? this.db.prepare(`SELECT * FROM knowledge_revisions WHERE ${where} ORDER BY revision DESC LIMIT 1`).get(...args)
        : this.db.prepare(`SELECT * FROM knowledge_revisions WHERE ${where}`).get(...args);
    return row ? this.decode(row) : undefined;
  }
  /** Scope filtering occurs in SQL before bodies are loaded or text searched. */
  scoped(
    pluginId: string,
    projectId?: string,
    tenant?: { orgId?: string; region?: string },
  ): KnowledgeRecord[] {
    // 租户/区域来自可信上下文；NULL 旧行仅在未提供对应过滤值时可见（不猜测迁移归属）。
    const orgClause = tenant?.orgId !== undefined ? "AND (r.org_id=? OR r.org_id IS NULL OR r.org_id='')" : '';
    const regionClause = tenant?.region !== undefined ? "AND (r.region=? OR r.region IS NULL OR r.region='')" : '';
    const args: SQLInputValue[] = [pluginId, pluginId, projectId ?? ''];
    if (tenant?.orgId !== undefined) args.push(tenant.orgId);
    if (tenant?.region !== undefined) args.push(tenant.region);
    return (
      this.db
        .prepare(
          `SELECT r.* FROM knowledge_revisions r WHERE (r.scope='shared' OR
      (r.plugin_id=? AND r.scope='plugin') OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))
      ${orgClause} ${regionClause} ORDER BY r.id,r.revision DESC`,
        )
        .all(...args)
        .map((row) => this.decode(row))
    );
  }
  /**
   * 审核面（H03-04）：租户可见范围内指定状态的记录（跨插件；只读）。
   * 与 scoped() 的区别：不按插件收窄——审核面是租户级「独立有权评审」视图；
   * NULL 旧行仅在未提供对应过滤值时可见（与 scoped() 同口径，不猜测迁移归属）。
   */
  listByStates(
    states: readonly State[],
    tenant?: { orgId?: string; region?: string },
    limit = 500,
  ): KnowledgeRecord[] {
    const stateList = [...new Set(states)];
    if (stateList.length === 0) return [];
    // 租户/区域来自可信上下文；NULL 旧行与 v21 的「未声明」隔离行 '' 仅在对应过滤值提供时按旧口径可见。
    const orgClause = tenant?.orgId !== undefined ? "AND (r.org_id=? OR r.org_id IS NULL OR r.org_id='')" : '';
    const regionClause = tenant?.region !== undefined ? "AND (r.region=? OR r.region IS NULL OR r.region='')" : '';
    const args: SQLInputValue[] = [...stateList];
    if (tenant?.orgId !== undefined) args.push(tenant.orgId);
    if (tenant?.region !== undefined) args.push(tenant.region);
    args.push(limit);
    return (
      this.db
        .prepare(
          `SELECT r.* FROM knowledge_revisions r WHERE r.state IN (${stateList.map(() => '?').join(',')})
      ${orgClause} ${regionClause} ORDER BY r.id,r.revision DESC LIMIT ?`,
        )
        .all(...args)
        .map((row) => this.decode(row))
    );
  }
  /**
   * 覆盖矩阵供数（只读精简行）：指定状态的全部记录，不分页（不受 listByStates 的 500 条上限截断）；
   * 只取展开事实行所需的列，cardMeta 用 json_extract 从 body 内取切片，不整行解码。
   * 租户口径与 listByStates 相同：带归属的行必须一致，NULL 旧行在未提供对应过滤值时可见。
   */
  listStatesLean(
    states: readonly State[],
    tenant?: { orgId?: string; region?: string },
  ): Array<{ pluginId: string; knowledgeId: string; revision: number; state: State; cardMeta: unknown }> {
    const stateList = [...new Set(states)];
    if (stateList.length === 0) return [];
    // 租户/区域来自可信上下文；NULL 旧行与 v21 的「未声明」隔离行 '' 仅在对应过滤值提供时按旧口径可见。
    const orgClause = tenant?.orgId !== undefined ? "AND (r.org_id=? OR r.org_id IS NULL OR r.org_id='')" : '';
    const regionClause = tenant?.region !== undefined ? "AND (r.region=? OR r.region IS NULL OR r.region='')" : '';
    const args: SQLInputValue[] = [...stateList];
    if (tenant?.orgId !== undefined) args.push(tenant.orgId);
    if (tenant?.region !== undefined) args.push(tenant.region);
    return (
      this.db
        .prepare(
          `SELECT r.id,r.revision,r.state,r.plugin_id,json_extract(r.body,'$.cardMeta') AS card_meta
      FROM knowledge_revisions r WHERE r.state IN (${stateList.map(() => '?').join(',')})
      ${orgClause} ${regionClause} ORDER BY r.id,r.revision DESC`,
        )
        .all(...args)
        .map((row) => ({
          pluginId: String(row.plugin_id ?? ''),
          knowledgeId: String(row.id),
          revision: Number(row.revision),
          state: String(row.state) as State,
          cardMeta: row.card_meta === null ? null : JSON.parse(String(row.card_meta)),
        }))
    );
  }
  /**
   * 全文检索：匹配、作用域、状态、标签过滤、按 id 取最新命中修订、排序（作用域级别 → bm25 → id）
   * 与分页全部在 SQL 内完成；只解码当前页正文。命中语义 = trigram 短语包含于记录字段值
   * （searchText 覆盖全部字段值，不含 JSON 结构记号）；降级路径保持 v1 的 canonical 子串语义。
   */
  ftsPage(
    match: string,
    states: readonly State[],
    pluginId: string,
    projectId: string | undefined,
    facets: Partial<Record<TagFacet, string[]>>,
    offset: number,
    limit: number,
    tenant?: { orgId?: string; region?: string },
  ): { items: KnowledgeRecord[]; total: number; refs: Array<{ id: string; revision: number; digest: string; state: string }> } {
    if (!this.ftsEnabled) return { items: [], total: 0, refs: [] };
    const stateList = [...new Set(states)];
    const args: SQLInputValue[] = [match, ...stateList, pluginId, pluginId, projectId ?? ''];
    const tenantClause =
      (tenant?.orgId !== undefined ? " AND (r.org_id=? OR r.org_id IS NULL OR r.org_id='')" : '') +
      (tenant?.region !== undefined ? " AND (r.region=? OR r.region IS NULL OR r.region='')" : '');
    if (tenant?.orgId !== undefined) args.push(tenant.orgId);
    if (tenant?.region !== undefined) args.push(tenant.region);
    const statePlaceholders = stateList.map(() => '?').join(',');
    const facetClauses: string[] = [];
    for (const facet of TAG_FACETS) {
      const values = facets[facet];
      if (!values?.length) continue;
      const inList = values.map(() => '?').join(',');
      // 无该面标签（字段为空数组）的记录按 v1 语义直接通过过滤。
      facetClauses.push(
        `AND (NOT EXISTS(SELECT 1 FROM knowledge_tags t WHERE t.id=f.id AND t.revision=f.revision AND t.facet='${facet}')
          OR EXISTS(SELECT 1 FROM knowledge_tags t WHERE t.id=f.id AND t.revision=f.revision AND t.facet='${facet}' AND t.value IN (${inList})))`,
      );
      args.push(...values);
    }
    const cte = `WITH matched AS (
        SELECT f.id AS id, f.revision AS revision, f.org_id AS org_id, f.region AS region, bm25(knowledge_fts) AS rank
        FROM knowledge_fts f JOIN knowledge_revisions r
          ON r.id=f.id AND r.revision=f.revision AND r.org_id=f.org_id AND r.region=f.region
        WHERE knowledge_fts MATCH ? AND r.state IN (${statePlaceholders}) AND (
          r.scope='shared' OR (r.plugin_id=? AND r.scope='plugin')
          OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))${tenantClause}
        ${facetClauses.join('\n')}
      ),
      newest AS (SELECT org_id, region, id, MAX(revision) AS revision FROM matched GROUP BY org_id, region, id)`;
    const order = `ORDER BY CASE r.scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, x.rank, r.id`;
    // matched 只计算一次：轻量列（id/revision/digest/state）取全量命中，正文按 PK 只取当前页。
    // v21（STG-08）：匹配、最新修订与正文回读都按 (org_id,region) 命名空间对齐——两个租户的同名同修订
    // 不再互相串行命中（否则 A 租户的正文会把 B 租户的修订带进结果）。
    const refRows = this.db
      .prepare(
        `${cte}
        SELECT r.id AS id, r.revision AS revision, r.digest AS digest, r.state AS state, r.org_id AS org_id, r.region AS region
        FROM matched x JOIN newest n ON x.id=n.id AND x.revision=n.revision AND x.org_id=n.org_id AND x.region=n.region
        JOIN knowledge_revisions r ON r.id=x.id AND r.revision=n.revision AND r.org_id=x.org_id AND r.region=x.region
        ${order}`,
      )
      .all(...args) as Array<{ id: string; revision: number; digest: string; state: string; org_id: string; region: string }>;
    const refs = refRows.map((row) => ({
      id: String(row.id),
      revision: Number(row.revision),
      digest: String(row.digest),
      state: String(row.state),
    }));
    const items = refRows
      .slice(offset, offset + limit)
      .map((row) => this.get(String(row.id), Number(row.revision), { orgId: String(row.org_id ?? ''), region: String(row.region ?? '') }))
      .filter((record): record is KnowledgeRecord => record !== undefined);
    return { items, total: refs.length, refs };
  }
  /** 文档语料：按文档整体替换分片（幂等重导）。FTS rowid 与 chunk_id 对齐。 */
  replaceDocChunks(
    docPath: string,
    docDigest: string,
    chunks: ReadonlyArray<import('./corpus.js').CorpusChunk>,
  ): { docPath: string; docDigest: string; chunks: number } {
    return this.transaction(() => {
      this.db
        .prepare(
          'DELETE FROM knowledge_chunks_fts WHERE rowid IN (SELECT chunk_id FROM knowledge_chunks WHERE doc_path=?)',
        )
        .run(docPath);
      this.db.prepare('DELETE FROM knowledge_chunks WHERE doc_path=?').run(docPath);
      const insertChunk = this.db.prepare(
        'INSERT INTO knowledge_chunks(chunk_id,doc_path,doc_digest,line_start,line_end,heading,heading_path,body,locale,indexed_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      );
      const insertFts = this.db.prepare('INSERT INTO knowledge_chunks_fts(rowid,text) VALUES(?,?)');
      let chunkId = 1 + Number(
        (this.db.prepare('SELECT COALESCE(MAX(chunk_id),0) AS max FROM knowledge_chunks').get() as { max: number }).max,
      );
      const indexedAt = new Date().toISOString();
      for (const chunk of chunks) {
        insertChunk.run(
          chunkId, docPath, docDigest, chunk.lineStart, chunk.lineEnd,
          chunk.heading, chunk.headingPath.join(' / '), chunk.body, chunk.locale, indexedAt,
        );
        if (this.chunksFtsEnabled)
          insertFts.run(chunkId, `${chunk.heading}\n${chunk.body}`.normalize('NFKC').toLocaleLowerCase());
        chunkId++;
      }
      return { docPath, docDigest, chunks: chunks.length };
    });
  }
  /** 语料当前状态：每文档 digest 与分片数（重导前比对，避免无谓重写）。 */
  corpusDocState(docPath: string): { docDigest: string; chunks: number } | undefined {
    const row = this.db
      .prepare('SELECT doc_digest, COUNT(*) AS chunks FROM knowledge_chunks WHERE doc_path=? GROUP BY doc_digest')
      .get(docPath) as { doc_digest: string; chunks: number } | undefined;
    return row ? { docDigest: String(row.doc_digest), chunks: Number(row.chunks) } : undefined;
  }
  /** 语料检索：bm25 排序，引用（doc_path/行号/标题路径/digest）随行返回。 */
  searchChunksFts(
    match: string,
    offset: number,
    limit: number,
    docPrefixes?: readonly string[],
  ): { items: Array<Record<string, unknown>>; total: number } {
    if (!this.chunksFtsEnabled) return { items: [], total: 0 };
    const prefix = prefixClause(docPrefixes);
    const rows = this.db
      .prepare(
        `SELECT c.*, f.rank AS fts_rank FROM knowledge_chunks_fts f
        JOIN knowledge_chunks c ON c.chunk_id = f.rowid
        WHERE knowledge_chunks_fts MATCH ?${prefix.clause}
        ORDER BY f.rank, c.doc_path, c.line_start LIMIT ? OFFSET ?`,
      )
      .all(match, ...prefix.args, limit, offset) as Array<Record<string, unknown>>;
    const total = Number(
      (
        this.db
          .prepare(
            `SELECT COUNT(*) AS total FROM knowledge_chunks_fts f
            JOIN knowledge_chunks c ON c.chunk_id = f.rowid WHERE knowledge_chunks_fts MATCH ?${prefix.clause}`,
          )
          .get(match, ...prefix.args) as { total: number }
      ).total,
    );
    return { items: rows, total };
  }
  /** 短词降级：SQL LIKE 扫描语料正文（不折叠 NFKC，语义弱于 FTS 路径，searchMode 如实区分）。多词按 AND 组合。 */
  searchChunksLike(
    terms: readonly string[],
    offset: number,
    limit: number,
    docPrefixes?: readonly string[],
  ): { items: Array<Record<string, unknown>>; total: number } {
    if (!terms.length) return { items: [], total: 0 };
    const clauses = terms.map(() => `lower(body) LIKE ? ESCAPE '\\'`);
    const args = terms.map((term) => `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
    const prefix = prefixClause(docPrefixes);
    const where = `WHERE ${clauses.join(' AND ')}${prefix.clause}`;
    const all = [...args, ...prefix.args];
    const rows = this.db
      .prepare(`SELECT * FROM knowledge_chunks ${where} ORDER BY doc_path, line_start LIMIT ? OFFSET ?`)
      .all(...all, limit, offset) as Array<Record<string, unknown>>;
    const total = Number(
      (this.db.prepare(`SELECT COUNT(*) AS total FROM knowledge_chunks ${where}`).get(...all) as { total: number }).total,
    );
    return { items: rows, total };
  }
  insert(value: KnowledgeDraft, expectedRevision: number): KnowledgeRecord {
    const body = normalizeDraft(value);
    // v21（STG-08）：主键含租户命名空间，前一条同 ID 修订只在同一 (org,region) 命名空间内查找——
    // 两个租户写同名知识 ID 且同修订号各自成行。跨命名空间的直接覆盖因此结构上不可能发生；
    // 归属不明的旧行（未声明命名空间）仍参与比较，不猜测它属于哪个租户。
    const namespace = { orgId: body.orgId ?? '', region: body.region ?? '' };
    const previous = this.get(body.knowledgeId, undefined, namespace);
    if (previous?.orgId !== undefined && body.orgId !== undefined && previous.orgId !== body.orgId)
      throw new Error('KNOWLEDGE_TENANT_CONFLICT');
    if ((previous?.revision ?? 0) !== expectedRevision) throw new Error('KNOWLEDGE_REVISION_STALE');
    if (
      previous &&
      (previous.scope !== body.scope || previous.pluginId !== body.pluginId || previous.projectId !== body.projectId ||
        previous.orgId !== body.orgId || previous.region !== body.region)
    )
      throw new Error('KNOWLEDGE_PROMOTION_REQUIRES_NEW_ID');
    // KNW-27：同一方法同 ID 更新只能建新修订；适用边界（appliesTo）不同必须另建变体/新 ID，
    // 不得用同一 ID 的新修订覆盖原适用面（比较口径见 applicability/boundary）。
    if (previous && !sameApplicabilityBoundary(previous, body)) throw new Error('KNOWLEDGE_VARIANT_REQUIRES_NEW_ID');
    const hash = digest(body);
    if (previous?.contentDigest === hash) return previous;
    const revision = expectedRevision + 1,
      createdAt = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO knowledge_revisions(org_id,region,id,revision,digest,state,scope,plugin_id,project_id,body,created_at,edc_family,phase,study_type) VALUES(?,?,?,?,?,'CANDIDATE',?,?,?,?,?,?,?,?)",
      )
      .run(
        namespace.orgId,
        namespace.region,
        body.knowledgeId,
        revision,
        hash,
        body.scope,
        body.pluginId ?? null,
        body.projectId ?? null,
        canonical(body),
        createdAt,
        body.evidenceAttributes?.edcFamily ?? null,
        body.evidenceAttributes?.phase ?? null,
        body.evidenceAttributes?.studyType ?? null,
      );
    if (this.ftsEnabled)
      this.db
        .prepare('INSERT INTO knowledge_fts(id,revision,org_id,region,text) VALUES(?,?,?,?,?)')
        .run(body.knowledgeId, revision, namespace.orgId, namespace.region, searchText(body));
    const tagStmt = this.db.prepare('INSERT OR IGNORE INTO knowledge_tags(org_id,region,id,revision,facet,value) VALUES(?,?,?,?,?,?)');
    insertTags((orgId, region, id, revision, facet, value) => tagStmt.run(orgId, region, id, revision, facet, value), body.knowledgeId, revision, body);
    this.event(body.knowledgeId, revision, 'CANDIDATE_CAPTURED', { contentDigest: hash }, namespace);
    // KNW-26：翻译版本变更（i18n.translation 变化）是变更事件——落影响索引并复用重评队列。
    if (previous !== undefined && translationIdentity(previous) !== translationIdentity(body))
      this.recordChangeImpact({
        knowledgeId: body.knowledgeId,
        revision,
        changeKind: 'TRANSLATION_CHANGED',
        actor: 'system:knowledge-write',
        affectedRevision: previous.revision,
      });
    return { ...body, revision, contentDigest: hash, state: 'CANDIDATE', createdAt };
  }
  setState(id: string, revision: number, state: State, details: unknown, tenant?: { orgId?: string; region?: string }): void {
    const namespace = this.revisionNamespace(id, revision, tenant);
    const record = this.get(id, revision, namespace);
    if (!record) throw new Error('KNOWLEDGE_NOT_FOUND');
    this.db
      .prepare('UPDATE knowledge_revisions SET state=? WHERE org_id=? AND region=? AND id=? AND revision=?')
      .run(state, namespace.orgId, namespace.region, id, revision);
    this.event(id, revision, state, details, namespace);
  }
  supersedeActive(id: string, exceptRevision: number, tenant?: { orgId?: string; region?: string }): void {
    // v21（STG-08）：只替代同一租户命名空间内的 ACTIVE 修订，绝不跨租户改别人家的状态。
    const namespace = this.revisionNamespace(id, exceptRevision, tenant);
    for (const row of this.db
      .prepare("SELECT revision FROM knowledge_revisions WHERE org_id=? AND region=? AND id=? AND state='ACTIVE' AND revision!=?")
      .all(namespace.orgId, namespace.region, id, exceptRevision)) {
      this.setState(id, Number(row.revision), 'SUPERSEDED', { replacement: exceptRevision }, namespace);
    }
    // 新修订激活后，针对旧修订的 OPEN 再验证请求已被“替代”这一事实回答，自动关闭。
    this.db
      .prepare("UPDATE knowledge_revalidation_requests SET state='DONE', closed_at=? WHERE knowledge_id=? AND state='OPEN' AND revision<?")
      .run(new Date().toISOString(), id, exceptRevision);
  }
  /** v21（STG-08）：修订行的租户命名空间（org_id,region）。
   *  显式给定（两个分量都给了）时直接用：写入方已知自己盖章的租户。
   *  否则按 (id,revision) 唯一确定；命中多个命名空间 = 该修订在两个租户都存在，此时无租户上下文的
   *  状态/事件写入会误改别人家的行，故失败关闭 KNOWLEDGE_TENANT_AMBIGUOUS，要求调用方带租户。
   *  零命中按旧口径回 'default'（历史上事件/派生行的归属回退，不用于修订行本身）。 */
  private revisionNamespace(id: string, revision: number, tenant?: { orgId?: string; region?: string }): { orgId: string; region: string } {
    if (tenant?.orgId !== undefined && tenant?.region !== undefined) return { orgId: tenant.orgId, region: tenant.region };
    const rows = this.db
      .prepare('SELECT DISTINCT org_id,region FROM knowledge_revisions WHERE id=? AND revision=?')
      .all(id, revision) as Array<{ org_id: string | null; region: string | null }>;
    if (rows.length > 1) throw new Error('KNOWLEDGE_TENANT_AMBIGUOUS');
    const base =
      rows.length === 1
        ? { orgId: String(rows[0].org_id ?? ''), region: String(rows[0].region ?? '') }
        : { orgId: 'default', region: 'default' };
    return { orgId: tenant?.orgId ?? base.orgId, region: tenant?.region ?? base.region };
  }
  /** 某修订的全部验证证据（in-process 与 cross-process 两条路径都落在这里或 receipts 表）。
   *  QA P0-7 的重验清除需要「有合格验证证据」而不是「operator 点一下」。 */
  validationsFor(knowledgeId: string, revision: number): Array<{ id: string; digest: string; passed: boolean; scope: string }> {
    const rows = this.db
      .prepare('SELECT id, body, candidate_digest FROM knowledge_validations WHERE knowledge_id=? AND revision=?')
      .all(knowledgeId, revision) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(String(row.body)) as Record<string, unknown>; } catch { body = {}; }
      return {
        id: String(row.id),
        digest: String(row.candidate_digest),
        passed: body.passed === true,
        scope: String(body.validationScope ?? 'TOOL_REGRESSION_ONLY'),
      };
    });
  }
  validation(id: string, record: KnowledgeRecord, body: unknown): void {
    this.db
      .prepare('INSERT INTO knowledge_validations(id,knowledge_id,revision,candidate_digest,body) VALUES(?,?,?,?,?)')
      .run(id, record.knowledgeId, record.revision, record.contentDigest, canonical(body));
  }
  countEvents(id: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS total FROM knowledge_events WHERE id=?').get(id);
    return Number(row?.total ?? 0);
  }
  /** Newest-first event feed for one knowledge id; the caller owns visibility checks. */
  recentEvents(
    id: string,
    offset: number,
    limit: number,
  ): Array<{ sequence: number; id: string; revision: number; operation: string; details: unknown; createdAt: string }> {
    return (
      this.db
        .prepare('SELECT * FROM knowledge_events WHERE id=? ORDER BY sequence DESC LIMIT ? OFFSET ?')
        .all(id, limit, offset) as Array<Record<string, unknown>>
    ).map((row) => ({
      sequence: Number(row.sequence),
      id: String(row.id),
      revision: Number(row.revision),
      operation: String(row.operation),
      details: JSON.parse(String(row.details)),
      createdAt: String(row.created_at),
    }));
  }
  /** L01-B/C：反馈账本幂等写入；重复 (tenant,plugin,目标,kind,run) 返回原行，不追加第二条事实。 */
  feedbackInsert(value: FeedbackRecord): { record: FeedbackRecord; duplicate: boolean } {
    const result = this.db
      .prepare(
        'INSERT OR IGNORE INTO knowledge_feedback(feedback_id,org_id,region,plugin_id,knowledge_id,revision,kind,run_id,correction_code,recorded_by,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        value.feedbackId,
        value.orgId,
        value.region,
        value.pluginId,
        value.knowledgeId,
        value.revision,
        value.kind,
        value.runId ?? null,
        value.correctionCode ?? null,
        value.recordedBy,
        value.recordedAt,
      );
    if (Number(result.changes) === 1) return { record: value, duplicate: false };
    const row = this.db
      .prepare(
        "SELECT * FROM knowledge_feedback WHERE org_id=? AND region=? AND plugin_id=? AND knowledge_id=? AND revision=? AND kind=? AND COALESCE(run_id,'')=? AND recorded_by=?",
      )
      .get(
        value.orgId,
        value.region,
        value.pluginId,
        value.knowledgeId,
        value.revision,
        value.kind,
        value.runId ?? '',
        value.recordedBy,
      );
    if (!row) throw new Error('KNOWLEDGE_FEEDBACK_CONFLICT');
    return { record: decodeFeedback(row as Record<string, unknown>), duplicate: true };
  }
  /** Newest-first feedback feed; callers own visibility checks. */
  feedbackList(
    knowledgeId: string,
    options: { revision?: number; offset?: number; limit?: number } = {},
  ): { items: FeedbackRecord[]; total: number } {
    const { revision, offset = 0, limit = 50 } = options;
    const total = Number(
      (revision === undefined
        ? this.db.prepare('SELECT COUNT(*) AS total FROM knowledge_feedback WHERE knowledge_id=?').get(knowledgeId)
        : this.db.prepare('SELECT COUNT(*) AS total FROM knowledge_feedback WHERE knowledge_id=? AND revision=?').get(knowledgeId, revision)
      )?.total ?? 0,
    );
    const rows = revision === undefined
      ? this.db
          .prepare('SELECT * FROM knowledge_feedback WHERE knowledge_id=? ORDER BY recorded_at DESC, feedback_id DESC LIMIT ? OFFSET ?')
          .all(knowledgeId, limit, offset)
      : this.db
          .prepare('SELECT * FROM knowledge_feedback WHERE knowledge_id=? AND revision=? ORDER BY recorded_at DESC, feedback_id DESC LIMIT ? OFFSET ?')
          .all(knowledgeId, revision, limit, offset);
    return { items: rows.map((row) => decodeFeedback(row as Record<string, unknown>)), total };
  }
  feedbackCounts(knowledgeId: string, revision: number): Record<FeedbackKind, number> {
    const counts: Record<FeedbackKind, number> = { RETRIEVED: 0, USED: 0, VALIDATED: 0, CORRECTED: 0 };
    for (const row of this.db
      .prepare('SELECT kind, COUNT(*) AS total FROM knowledge_feedback WHERE knowledge_id=? AND revision=? GROUP BY kind')
      .all(knowledgeId, revision)) {
      const kind = String(row.kind) as FeedbackKind;
      if (kind in counts) counts[kind] = Number(row.total);
    }
    return counts;
  }
  flags(key: string): { value: string; code?: string; updatedBy: string; updatedAt: string } | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_runtime_flags WHERE key=?').get(key);
    return row
      ? {
          value: String(row.value),
          ...(row.code !== null ? { code: String(row.code) } : {}),
          updatedBy: String(row.updated_by),
          updatedAt: String(row.updated_at),
        }
      : undefined;
  }
  flagSet(key: string, value: 'ENABLED' | 'DISABLED', actor: string, at: string, code?: string): void {
    this.db
      .prepare(
        'INSERT INTO knowledge_runtime_flags(key,value,code,updated_by,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,code=excluded.code,updated_by=excluded.updated_by,updated_at=excluded.updated_at',
      )
      .run(key, value, code ?? null, actor, at);
    this.db
      .prepare('INSERT INTO knowledge_runtime_flag_events(key,value,code,actor,created_at) VALUES(?,?,?,?,?)')
      .run(key, value, code ?? null, actor, at);
  }
  flagEvents(key: string, limit = 50): Array<{ value: string; code?: string; actor: string; createdAt: string }> {
    return (
      this.db
        .prepare('SELECT * FROM knowledge_runtime_flag_events WHERE key=? ORDER BY sequence DESC LIMIT ?')
        .all(key, limit) as Array<Record<string, unknown>>
    ).map((row) => ({
      value: String(row.value),
      ...(row.code !== null ? { code: String(row.code) } : {}),
      actor: String(row.actor),
      createdAt: String(row.created_at),
    }));
  }
  // ── L01-B/C 收口：再验证请求 + 运行使用聚合 ──────────────────────────────
  revalidationInsert(value: RevalidationRequestRow): { record: RevalidationRequestRow; duplicate: boolean } {
    const existing = this.db
      .prepare("SELECT * FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND state='OPEN'")
      .get(value.knowledgeId, value.revision);
    if (existing) return { record: decodeRevalidation(existing as Record<string, unknown>), duplicate: true };
    this.db
      .prepare('INSERT INTO knowledge_revalidation_requests(request_id,org_id,region,plugin_id,knowledge_id,revision,reason_code,note,requested_by,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(value.requestId, value.orgId, value.region, value.pluginId, value.knowledgeId, value.revision,
        value.reasonCode, value.note ?? null, value.requestedBy, value.state, value.createdAt);
    return { record: value, duplicate: false };
  }
  revalidationList(knowledgeId: string | undefined, state: 'OPEN' | 'DONE' | undefined, limit = 100): RevalidationRequestRow[] {
    const clauses: string[] = [];
    const args: SQLInputValue[] = [];
    if (knowledgeId !== undefined) { clauses.push('knowledge_id=?'); args.push(knowledgeId); }
    if (state !== undefined) { clauses.push('state=?'); args.push(state); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM knowledge_revalidation_requests ${where} ORDER BY created_at DESC, request_id DESC LIMIT ?`)
      .all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map(decodeRevalidation);
  }
  /** 'id@rev' keys among the given targets that still have an OPEN request. */
  revalidationOpenTargets(keys: ReadonlyArray<{ knowledgeId: string; revision: number }>): Set<string> {
    const open = new Set<string>();
    const stmt = this.db.prepare("SELECT 1 FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND state='OPEN'");
    for (const key of keys) {
      if (stmt.get(key.knowledgeId, key.revision)) open.add(`${key.knowledgeId}@${key.revision}`);
    }
    return open;
  }
  revalidationClose(requestId: string, at: string): void {
    const result = this.db
      .prepare("UPDATE knowledge_revalidation_requests SET state='DONE', closed_at=? WHERE request_id=? AND state='OPEN'")
      .run(at, requestId);
    if (Number(result.changes) !== 1) throw new Error('KNOWLEDGE_REVALIDATION_NOT_OPEN');
  }
  // ── KNW-26：影响索引（有范围重评） ────────────────────────────────────────
  /** 同一 (tenant, knowledge, revision, changeKind) 只记一条影响；重复变更事件返回原行，不追加第二条事实。 */
  impactIndexInsert(value: ImpactIndexRow): { record: ImpactIndexRow; duplicate: boolean } {
    // 调用方未显式给租户时，按所属修订回填（发布撤回等路径只带 knowledge@revision）。
    // v21（STG-08）：回填值来自修订行自身的 (org_id,region)；归属不明行（''）按 v19 派生行口径落 'default'。
    const revisionTenant = value.orgId === undefined || value.region === undefined
      ? (this.db.prepare('SELECT org_id,region FROM knowledge_revisions WHERE id=? AND revision=? ORDER BY org_id,region LIMIT 1').get(value.knowledgeId, value.revision) as
          | { org_id: string | null; region: string | null }
          | undefined)
      : undefined;
    const orgId = value.orgId ?? (revisionTenant?.org_id || 'default'), region = value.region ?? (revisionTenant?.region || 'default');
    const existing = this.db
      .prepare('SELECT * FROM knowledge_impact_index WHERE org_id=? AND knowledge_id=? AND revision=? AND change_kind=?')
      .get(orgId, value.knowledgeId, value.revision, value.changeKind);
    if (existing) return { record: decodeImpactIndex(existing as Record<string, unknown>), duplicate: true };
    this.db
      .prepare('INSERT INTO knowledge_impact_index(org_id,region,impact_id,knowledge_id,revision,change_kind,scope,affected_release_ids,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(
        orgId,
        region,
        value.impactId,
        value.knowledgeId,
        value.revision,
        value.changeKind,
        canonical(value.scope),
        canonical(value.affectedReleaseIds),
        value.status,
        value.createdAt,
      );
    return { record: value, duplicate: false };
  }
  /** KNW-26：文控源登记——复用 registry 同口径校验与去重，直接写本库连接（不另开 SQLite 文件）。
   *  换版影响经 impact 交给本 store 的影响索引；未装配时只登记。 */
  registerSource(source: SourceRegistration, actor: string, impact?: SourceChangeImpactSink): SourceRegistrationResult {
    return registerSource(this.db, source, actor, impact);
  }
  /** KNW-19：通用 taxonomy 写入面（登记/读取/解析）——直接写本库连接，命名空间隔离在 terms.ts。 */
  registerTaxonomyTerm(term: TaxonomyTermInput, actor: string): void {
    registerTerm(this.db, term, actor);
  }
  listTaxonomyTerms(query: ListTermsQuery): TaxonomyTermView[] {
    return listTerms(this.db, query);
  }
  resolveTaxonomyTerm(query: ResolveTermQuery): TermResolution {
    return resolveTaxonomyTermValue(this.db, query);
  }
  /** PRJ-05：项目档案人工更正——新修订 + profile_audit 留痕 + 学习信号同事务写入。 */
  applyProfileCorrection(input: ProfileCorrectionInput): ProfileCorrectionResult {
    return applyProfileCorrectionValue(this.db, input);
  }
  profileAuditRows(projectId: string, options: { limit?: number } = {}): ProfileAuditRow[] {
    return profileAuditValue(this.db, projectId, options);
  }
  /** KNW-26：文控源↔知识记录映射（KNW-20 来源登记的换版接入点）——导入/发布路径登记引用；
   *  换版时 registry.registerSource 按 sourceId 反查受影响 knowledge@revision 再落影响索引。
   *  同一 (knowledge_id, revision, source_id) 幂等 upsert，只更新 source_revision 与登记时刻。 */
  linkKnowledgeSource(input: { knowledgeId: string; revision: number; sourceId: string; sourceRevision: number }): void {
    this.db
      .prepare(`INSERT INTO knowledge_source_record_links(knowledge_id,revision,source_id,source_revision,linked_at) VALUES(?,?,?,?,?)
        ON CONFLICT(knowledge_id,revision,source_id) DO UPDATE SET source_revision=excluded.source_revision, linked_at=excluded.linked_at`)
      .run(input.knowledgeId, input.revision, input.sourceId, input.sourceRevision, new Date().toISOString());
  }
  /** 读取引用某来源的全部知识修订（来源换版的影响范围）；调用方负责租户范围判定。 */
  knowledgeLinkedToSource(sourceId: string): Array<{ knowledgeId: string; revision: number }> {
    const rows = this.db
      .prepare('SELECT knowledge_id, revision FROM knowledge_source_record_links WHERE source_id=? ORDER BY knowledge_id, revision')
      .all(sourceId);
    const links: Array<{ knowledgeId: string; revision: number }> = [];
    for (const row of rows) {
      const revision = row.revision;
      if (typeof revision === 'number') links.push({ knowledgeId: String(row.knowledge_id), revision });
    }
    return links;
  }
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
  }): boolean {
    const record = this.get(input.knowledgeId, input.revision);
    if (!record) return false;
    const tenant = { orgId: record.orgId, region: record.region };
    const affectedReleaseIds = record.pluginId === undefined
      ? []
      : this.releasesList(tenant, record.pluginId, { state: 'CURRENT' })
          .filter((other) => other.entries.some((entry) => entry.knowledgeId === input.knowledgeId
            && entry.revision === (input.affectedRevision ?? input.revision)))
          .map((other) => other.releaseId);
    const written = this.impactIndexInsert({
      orgId: record.orgId ?? 'default',
      region: record.region ?? 'default',
      impactId: randomUUID(),
      knowledgeId: input.knowledgeId,
      revision: input.revision,
      changeKind: input.changeKind,
      scope: {
        audiences: [],
        regions: record.region !== undefined ? [record.region] : [],
        projects: record.projectId !== undefined && record.projectId !== '' ? [record.projectId] : [],
      },
      affectedReleaseIds,
      status: 'PENDING_VALIDATION',
      createdAt: new Date().toISOString(),
    });
    // 共享记录没有插件归属，重评队列按插件+租户过滤，因此只记影响索引、不发插件域请求。
    if (record.pluginId !== undefined) {
      const request = this.revalidationInsert({
        requestId: randomUUID(),
        orgId: record.orgId ?? '',
        region: record.region ?? '',
        pluginId: record.pluginId,
        knowledgeId: input.knowledgeId,
        revision: input.revision,
        reasonCode: 'OUTDATED',
        note: input.changeKind,
        requestedBy: input.actor,
        state: 'OPEN',
        createdAt: new Date().toISOString(),
      });
      if (!request.duplicate) {
        this.event(input.knowledgeId, input.revision, 'REVALIDATION_REQUESTED', {
          requestId: request.record.requestId,
          reasonCode: 'OUTDATED',
          requestedBy: input.actor,
        });
      }
    }
    return !written.duplicate;
  }
  /** 影响索引查询：按租户/知识/修订/状态过滤；未给租户时保持全局视图（调用方负责租户范围判定）。 */
  impactIndexList(
    options: { orgId?: string; region?: string; knowledgeId?: string; revision?: number; status?: ImpactIndexStatus; limit?: number } = {},
  ): ImpactIndexRow[] {
    const clauses: string[] = [];
    const args: SQLInputValue[] = [];
    if (options.orgId !== undefined) { clauses.push('org_id=?'); args.push(options.orgId); }
    if (options.region !== undefined) { clauses.push('region=?'); args.push(options.region); }
    if (options.knowledgeId !== undefined) { clauses.push('knowledge_id=?'); args.push(options.knowledgeId); }
    if (options.revision !== undefined) { clauses.push('revision=?'); args.push(options.revision); }
    if (options.status !== undefined) { clauses.push('status=?'); args.push(options.status); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM knowledge_impact_index ${where} ORDER BY created_at DESC, impact_id DESC LIMIT ?`)
      .all(...args, options.limit ?? 100) as Array<Record<string, unknown>>;
    return rows.map(decodeImpactIndex);
  }
  runUsageUpsert(rows: ReadonlyArray<RunUsageRow>): void {
    const stmt = this.db.prepare(
      'INSERT INTO knowledge_run_usage(run_id,knowledge_id,revision,outcome,recorded_at) VALUES(?,?,?,?,?) ' +
      'ON CONFLICT(run_id,knowledge_id,revision) DO UPDATE SET outcome=excluded.outcome, recorded_at=excluded.recorded_at',
    );
    for (const row of rows) {
      stmt.run(row.runId, row.knowledgeId, row.revision, row.outcome, row.recordedAt);
    }
  }
  runUsageFor(knowledgeId: string, revision: number): RunUsageSummary {    const counts = { runs: 0, succeeded: 0, failed: 0, cancelled: 0, unknown: 0 } as RunUsageSummary & { cancelled: number; unknown: number };
    for (const item of this.db
      .prepare('SELECT outcome, COUNT(*) AS total FROM knowledge_run_usage WHERE knowledge_id=? AND revision=? GROUP BY outcome')
      .all(knowledgeId, revision) as Array<{ outcome: string; total: number }>) {
      counts.runs += Number(item.total);
      if (item.outcome === 'SUCCEEDED') counts.succeeded = Number(item.total);
      else if (item.outcome === 'FAILED') counts.failed = Number(item.total);
      else if (item.outcome === 'CANCELLED') counts.cancelled = Number(item.total);
      else if (item.outcome === 'UNKNOWN') counts.unknown = Number(item.total);
    }
    counts.failureRate = counts.runs > 0 ? counts.failed / counts.runs : null;
    return counts;
  }
  /** KNW-05：学习预算闸（作用域 = 租户|区域|插件）。表按需自建；CAS 扣减见 learning-budget-schema.ts。 */
  learningBudgetGate(scopeId: string, totalCases: number, capPct = 20): LearningBudgetGate {
    applyLearningBudgetSchema(this.db);
    return createLearningBudgetGate(this.db, { scopeId, totalCases, capPct });
  }
  /** KNW-13：一条知识使用事实入账（幂等：fact_id 主键 + 自然键唯一索引，重复写返回 false）。 */
  usageFactRecord(fact: UsageFact): boolean {
    return createUsageFactLedger(this.db).record(fact);
  }
  /** KNW-13：按 Run 读回使用事实（只读，含缺观测的未知事实）。 */
  usageFactsFor(runId: string): UsageFact[] {
    return createUsageFactLedger(this.db).list(runId);
  }
  /** KNW-23：检索调用事实入账（幂等：同 call_id 重复写返回 false）。 */
  retrievalCallRecord(call: RetrievalCallRow): boolean {
    return createRetrievalCallLedger(this.db).record(call);
  }
  /** KNW-23：按 Run 读回检索调用账（query/filters/版本/绑定/命中/装入）。 */
  retrievalCallsFor(runId: string): RetrievalCallRow[] {
    return createRetrievalCallLedger(this.db).list(runId);
  }
  /** KT-3：规则级采用账写入（幂等：同一 run×rule×目标 重复写只更新矩阵/产物 locator 与时刻）。 */
  runRuleUsageUpsert(rows: ReadonlyArray<RunRuleUsageRow>): void {
    const stmt = this.db.prepare(
      'INSERT INTO knowledge_run_rule_usage(run_id,rule_id,matrix_digest,artifact_sha256,page,row_key,knowledge_id,revision,content_digest,recorded_at) ' +
        'VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,rule_id,knowledge_id,revision) DO UPDATE SET ' +
        'matrix_digest=excluded.matrix_digest, artifact_sha256=excluded.artifact_sha256, page=excluded.page, ' +
        'row_key=excluded.row_key, content_digest=excluded.content_digest, recorded_at=excluded.recorded_at',
    );
    for (const row of rows) {
      stmt.run(
        row.runId,
        row.ruleId,
        row.matrixDigest,
        row.artifactSha256,
        row.page,
        row.rowKey,
        row.knowledgeId,
        row.revision,
        row.contentDigest,
        row.recordedAt,
      );
    }
  }
  /** KT-3：某 Run 的规则级采用账（评审者从规则行回查"用了哪版知识、落在哪个文件哪一格"）。 */
  runRuleUsageFor(runId: string): RunRuleUsageRow[] {
    return (
      this.db
        .prepare(
          'SELECT run_id,rule_id,matrix_digest,artifact_sha256,page,row_key,knowledge_id,revision,content_digest,recorded_at ' +
            'FROM knowledge_run_rule_usage WHERE run_id=? ORDER BY rule_id,knowledge_id,revision',
        )
        .all(runId) as Array<Record<string, unknown>>
    ).map((row) => ({
      runId: String(row.run_id),
      ruleId: String(row.rule_id),
      matrixDigest: String(row.matrix_digest),
      artifactSha256: row.artifact_sha256 === null ? null : String(row.artifact_sha256),
      page: row.page === null ? null : String(row.page),
      rowKey: row.row_key === null ? null : String(row.row_key),
      knowledgeId: String(row.knowledge_id),
      revision: Number(row.revision),
      contentDigest: String(row.content_digest),
      recordedAt: String(row.recorded_at),
    }));
  }
  /** Applied receipts for one target; VALIDATED feedback derives from an ACTIVATED row here. */
  receiptsFor(knowledgeId: string, revision?: number): ReceiptRecord[] {
    const rows = revision === undefined
      ? this.db.prepare('SELECT * FROM knowledge_receipts WHERE knowledge_id=? ORDER BY applied_at').all(knowledgeId)
      : this.db.prepare('SELECT * FROM knowledge_receipts WHERE knowledge_id=? AND revision=? ORDER BY applied_at').all(knowledgeId, revision);
    return rows.map((row) => decodeReceipt(row as Record<string, unknown>));
  }
  seedImport(pluginId: string, version: string, hash: string): 'new' | 'existing' {
    const row = this.db
      .prepare('SELECT digest FROM knowledge_seed_imports WHERE plugin_id=? AND package_version=?')
      .get(pluginId, version);
    if (row) {
      if (row.digest !== hash) throw new Error('KNOWLEDGE_SEED_VERSION_CHANGED');
      return 'existing';
    }
    this.db
      .prepare('INSERT INTO knowledge_seed_imports(plugin_id,package_version,digest) VALUES(?,?,?)')
      .run(pluginId, version, hash);
    return 'new';
  }
  seedState(pluginId: string, knowledgeId: string): { digest: string; packageVersion: string } | undefined {
    const row = this.db
      .prepare('SELECT digest,package_version FROM knowledge_seed_states WHERE plugin_id=? AND knowledge_id=?')
      .get(pluginId, knowledgeId);
    return row ? { digest: String(row.digest), packageVersion: String(row.packageVersion) } : undefined;
  }
  setSeedState(pluginId: string, knowledgeId: string, digest: string, packageVersion: string): void {
    this.db
      .prepare(
        'INSERT INTO knowledge_seed_states(plugin_id,knowledge_id,digest,package_version) VALUES(?,?,?,?) ON CONFLICT(plugin_id,knowledge_id) DO UPDATE SET digest=excluded.digest,package_version=excluded.package_version',
      )
      .run(pluginId, knowledgeId, digest, packageVersion);
  }
  saveSnapshot(id: string, body: unknown): void {
    const json = canonical(body),
      previous = this.db.prepare('SELECT body FROM knowledge_snapshots WHERE id=?').get(id);
    if (previous && previous.body !== json) throw new Error('KNOWLEDGE_SNAPSHOT_IMMUTABLE');
    if (!previous) this.db.prepare('INSERT INTO knowledge_snapshots(id,body) VALUES(?,?)').run(id, json);
  }
  /** Optional lookup distinguishes absence from storage/JSON failures. */
  optionalSnapshot(id: string): unknown | undefined {
    const row = this.db.prepare('SELECT body FROM knowledge_snapshots WHERE id=?').get(id);
    return row ? JSON.parse(String(row.body)) : undefined;
  }
  /** Called under BEGIN IMMEDIATE; persisted epochs remain unique across instances/restarts. */
  nextBindingEpoch(releaseVersion: number): number {
    const row = this.db.prepare(
      "SELECT MAX(json_extract(body, '$.bindingEpoch')) AS epoch FROM knowledge_snapshots WHERE id LIKE 'binding:%'",
    ).get();
    const epoch = Math.max(Number(row?.epoch ?? 0) + 1, releaseVersion * 100000 + 1);
    if (!Number.isSafeInteger(epoch)) throw new Error('KNOWLEDGE_BIND_REQUEST_INVALID');
    return epoch;
  }
  snapshot(id: string): unknown {
    const row = this.db.prepare('SELECT body FROM knowledge_snapshots WHERE id=?').get(id);
    if (!row) throw new Error('KNOWLEDGE_SNAPSHOT_NOT_FOUND');
    return JSON.parse(String(row.body));
  }
  /** 事件投影台账：同一 (eventId, contributor, projectionVersion) 只产生一个结局。 */
  projection(key: string): ProjectionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_projections WHERE projection_key=?').get(key);
    return row ? decodeProjection(row) : undefined;
  }
  /** 按插件的投影台账（M2-02 智能体侧读取）：最近在前，可按结局过滤。 */
  projectionsFor(pluginId: string, limit: number, outcome?: ProjectionOutcome): ProjectionRecord[] {
    const rows = outcome
      ? this.db
          .prepare('SELECT * FROM knowledge_projections WHERE plugin_id=? AND outcome=? ORDER BY created_at DESC, projection_key DESC LIMIT ?')
          .all(pluginId, outcome, limit)
      : this.db
          .prepare('SELECT * FROM knowledge_projections WHERE plugin_id=? ORDER BY created_at DESC, projection_key DESC LIMIT ?')
          .all(pluginId, limit);
    return rows.map((row) => decodeProjection(row as Record<string, unknown>));
  }
  recordProjection(value: ProjectionRecord): void {
    this.db
      .prepare(
        'INSERT INTO knowledge_projections(projection_key,plugin_id,event_id,contributor,projection_version,outcome,knowledge_id,detail,created_at,claimed_at,claimant) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        value.projectionKey,
        value.pluginId,
        value.eventId,
        value.contributor,
        value.projectionVersion,
        value.outcome,
        value.knowledgeId ?? null,
        canonical(value.detail),
        value.createdAt,
        value.claimedAt ?? null,
        value.claimant ?? null,
      );
  }
  /** R5：认领一条待分析投影（幂等：已认领返回原认领，不覆盖）。 */
  claimProjection(projectionKey: string, claimant: string, claimedAt: string): boolean {
    const row = this.db.prepare('SELECT claimant FROM knowledge_projections WHERE projection_key=?').get(projectionKey);
    if (!row) return false;
    if (row.claimant !== null && row.claimant !== undefined) return true;
    this.db.prepare('UPDATE knowledge_projections SET claimant=?, claimed_at=? WHERE projection_key=? AND claimant IS NULL')
      .run(claimant, claimedAt, projectionKey);
    return true;
  }
  /** R5 指标：按插件聚合投影台账的投递/待分析/已认领/候选产出/明确不产出计数。 */
  projectionMetrics(pluginId: string): { delivered: number; pendingAnalysis: number; claimed: number; candidate: number; noReusable: number } {
    const row = this.db.prepare(
      `SELECT
         COUNT(*) AS delivered,
         SUM(CASE WHEN outcome='PENDING_ANALYSIS' AND claimant IS NULL THEN 1 ELSE 0 END) AS pending_analysis,
         SUM(CASE WHEN claimant IS NOT NULL THEN 1 ELSE 0 END) AS claimed,
         SUM(CASE WHEN outcome='CANDIDATE' THEN 1 ELSE 0 END) AS candidate,
         SUM(CASE WHEN outcome='NO_REUSABLE_CONCLUSION' THEN 1 ELSE 0 END) AS no_reusable
       FROM knowledge_projections WHERE plugin_id=?`,
    ).get(pluginId) as Record<string, number>;
    return {
      delivered: Number(row.delivered ?? 0),
      pendingAnalysis: Number(row.pending_analysis ?? 0),
      claimed: Number(row.claimed ?? 0),
      candidate: Number(row.candidate ?? 0),
      noReusable: Number(row.no_reusable ?? 0),
    };
  }
  receiptByDigest(receipt: string): ReceiptRecord | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_receipts WHERE receipt_digest=?').get(receipt);
    return row ? decodeReceipt(row) : undefined;
  }
  receiptByRequest(requestId: string): ReceiptRecord | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_receipts WHERE request_id=?').get(requestId);
    return row ? decodeReceipt(row) : undefined;
  }
  recordReceipt(value: ReceiptRecord): void {
    this.db
      .prepare(
        'INSERT INTO knowledge_receipts(receipt_digest,request_id,plugin_id,knowledge_id,revision,executor_id,outcome,validation_scope,detail,applied_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        value.receiptDigest,
        value.requestId,
        value.pluginId,
        value.knowledgeId,
        value.revision,
        value.executorId,
        value.outcome,
        value.validationScope,
        canonical(value.detail),
        value.appliedAt,
      );
  }
  validationTaskInsert(value: ValidationTaskRow): boolean {
    const result = this.db.prepare(`INSERT OR IGNORE INTO knowledge_validation_tasks
      (task_id,idempotency_key,plugin_id,org_id,region,project_id,knowledge_id,revision,candidate_digest,validator_id,state,attempt,execution_epoch,next_attempt_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?)`).run(value.taskId,value.idempotencyKey,value.pluginId,value.orgId,value.region,value.projectId ?? null,value.knowledgeId,value.revision,value.candidateDigest,value.validatorId,value.state,value.executionEpoch,value.nextAttemptAt,value.createdAt,value.updatedAt);
    return Number(result.changes) === 1;
  }
  validationTask(taskId: string): ValidationTaskRow | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_validation_tasks WHERE task_id=?').get(taskId);
    return row ? decodeValidationTask(row) : undefined;
  }
  validationTaskByKey(idempotencyKey: string): ValidationTaskRow | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_validation_tasks WHERE idempotency_key=?').get(idempotencyKey);
    return row ? decodeValidationTask(row) : undefined;
  }
  validationTaskClaim(executorId: string, now: string, leaseExpiresAt: string): ValidationTaskRow | undefined {
    const row = this.db.prepare(`UPDATE knowledge_validation_tasks
      SET state='LEASED',attempt=attempt+1,execution_epoch=execution_epoch+1,executor_id=?,lease_expires_at=?,updated_at=?
      WHERE task_id=(SELECT task_id FROM knowledge_validation_tasks
        WHERE (state IN ('QUEUED','RETRY') AND next_attempt_at<=?) OR (state='LEASED' AND lease_expires_at<=?)
        ORDER BY next_attempt_at,created_at,task_id LIMIT 1)
      RETURNING *`).get(executorId, leaseExpiresAt, now, now, now);
    return row ? decodeValidationTask(row) : undefined;
  }
  validationTaskUpdateLease(taskId: string, executorId: string, epoch: number, leaseExpiresAt: string, updatedAt: string): boolean {
    const result = this.db.prepare(`UPDATE knowledge_validation_tasks SET lease_expires_at=?,updated_at=? WHERE task_id=? AND state='LEASED' AND executor_id=? AND execution_epoch=?`).run(leaseExpiresAt,updatedAt,taskId,executorId,epoch);
    return Number(result.changes) === 1;
  }
  validationTaskComplete(taskId: string, executorId: string, epoch: number, requestId: string, outcome: string, detail: unknown, updatedAt: string): boolean {
    const result = this.db.prepare(`UPDATE knowledge_validation_tasks SET state='COMPLETED',request_id=?,outcome=?,detail=?,lease_expires_at=NULL,updated_at=? WHERE task_id=? AND state='LEASED' AND executor_id=? AND execution_epoch=?`).run(requestId,outcome,canonical(detail),updatedAt,taskId,executorId,epoch);
    return Number(result.changes) === 1;
  }
  validationTaskRetry(taskId: string, executorId: string, epoch: number, nextAttemptAt: string, reason: string, dead: boolean, updatedAt: string): boolean {
    const result = this.db.prepare(`UPDATE knowledge_validation_tasks SET state=?,reason=?,next_attempt_at=?,lease_expires_at=NULL,updated_at=? WHERE task_id=? AND state='LEASED' AND executor_id=? AND execution_epoch=?`).run(dead ? 'DEAD' : 'RETRY',reason,nextAttemptAt,updatedAt,taskId,executorId,epoch);
    return Number(result.changes) === 1;
  }
  validationTasks(limit = 100): ValidationTaskRow[] {
    return (this.db.prepare('SELECT * FROM knowledge_validation_tasks ORDER BY created_at LIMIT ?').all(limit) as Array<Record<string, unknown>>).map(decodeValidationTask);
  }
  /** V-01：请求签发记录（唯一写者是中心服务；body 为 canonical 的 ValidationRequestV2）。 */
  validationRequestInsert(value: ValidationRequestRow): void {
    this.db
      .prepare(
        'INSERT INTO knowledge_validation_requests(request_id,idempotency_key,plugin_id,org_id,region,project_id,knowledge_id,revision,candidate_digest,validator_id,validator_version,validator_digest,case_set_digest,execution_epoch,issued_at,body) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        value.requestId,
        value.idempotencyKey,
        value.pluginId,
        value.orgId,
        value.region,
        value.projectId ?? null,
        value.knowledgeId,
        value.revision,
        value.candidateDigest,
        value.validatorId,
        value.validatorVersion,
        value.validatorDigest,
        value.caseSetDigest,
        value.executionEpoch,
        value.issuedAt,
        canonical(value.body),
      );
  }
  validationRequest(requestId: string): ValidationRequestRow | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_validation_requests WHERE request_id=?').get(requestId);
    return row ? decodeValidationRequest(row) : undefined;
  }
  validationRequestByKey(idempotencyKey: string): ValidationRequestRow | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_validation_requests WHERE idempotency_key=?').get(idempotencyKey);
    return row ? decodeValidationRequest(row) : undefined;
  }
  /** 一次性回执权限：服务端签发、绑定请求与执行实例；consume 只成功一次（UPDATE ... WHERE consumed_by IS NULL）。 */
  receiptPermissionInsert(value: ReceiptPermissionRow): void {
    this.db
      .prepare(
        'INSERT INTO knowledge_receipt_permissions(permission_id,request_id,issued_to,execution_epoch,nonce,issued_at,expires_at) VALUES(?,?,?,?,?,?,?)',
      )
      .run(value.permissionId, value.requestId, value.issuedTo, value.executionEpoch, value.nonce, value.issuedAt, value.expiresAt);
  }
  receiptPermission(permissionId: string): ReceiptPermissionRow | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_receipt_permissions WHERE permission_id=?').get(permissionId);
    return row ? decodeReceiptPermission(row) : undefined;
  }
  receiptPermissionByRequest(requestId: string, executionEpoch: number): ReceiptPermissionRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM knowledge_receipt_permissions WHERE request_id=? AND execution_epoch=?')
      .get(requestId, executionEpoch);
    return row ? decodeReceiptPermission(row) : undefined;
  }
  consumeReceiptPermission(permissionId: string, receiptDigestValue: string, at: string): boolean {
    const result = this.db
      .prepare('UPDATE knowledge_receipt_permissions SET consumed_by=?,consumed_at=? WHERE permission_id=? AND consumed_by IS NULL')
      .run(receiptDigestValue, at, permissionId);
    return Number(result.changes) === 1;
  }
  /** 结局投影：幂等键唯一，只追加不改写（D05 §3.4）。 */
  validationOutcomeAppend(value: ValidationOutcomeRow): boolean {
    const result = this.db
      .prepare(
        'INSERT OR IGNORE INTO knowledge_validation_outcomes(idempotency_key,plugin_id,knowledge_id,revision,candidate_digest,kind,receipt_digest,reason,detail,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        value.idempotencyKey,
        value.pluginId,
        value.knowledgeId,
        value.revision,
        value.candidateDigest,
        value.kind,
        value.receiptDigest ?? null,
        value.reason ?? null,
        canonical(value.detail),
        value.recordedAt,
      );
    return Number(result.changes) === 1;
  }
  validationOutcomes(knowledgeId: string, revision?: number): ValidationOutcomeRow[] {
    const rows =
      revision === undefined
        ? this.db.prepare('SELECT * FROM knowledge_validation_outcomes WHERE knowledge_id=? ORDER BY sequence').all(knowledgeId)
        : this.db
            .prepare('SELECT * FROM knowledge_validation_outcomes WHERE knowledge_id=? AND revision=? ORDER BY sequence')
            .all(knowledgeId, revision);
    return (rows as Array<Record<string, unknown>>).map((row) => ({
      sequence: Number(row.sequence),
      idempotencyKey: String(row.idempotency_key),
      pluginId: String(row.plugin_id),
      knowledgeId: String(row.knowledge_id),
      revision: Number(row.revision),
      candidateDigest: String(row.candidate_digest),
      kind: String(row.kind) as ValidationOutcomeKind,
      ...(row.receipt_digest !== null ? { receiptDigest: String(row.receipt_digest) } : {}),
      ...(row.reason !== null ? { reason: String(row.reason) } : {}),
      detail: JSON.parse(String(row.detail)),
      recordedAt: String(row.recorded_at),
    }));
  }
  /** 引用台账：同一 (tenant, Run, 修订) 的引用幂等。 */
  recordCitation(value: CitationRecord, tenant: { orgId?: string; region?: string } = {}): 'new' | 'existing' {
    const result = this.db
      .prepare(
        'INSERT OR IGNORE INTO knowledge_citations(org_id,region,run_id,snapshot_digest,knowledge_id,revision,digest,cited_by,cited_at) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(
        tenant.orgId ?? 'default',
        tenant.region ?? 'default',
        value.runId,
        value.snapshotDigest,
        value.knowledgeId,
        value.revision,
        value.contentDigest,
        value.citedBy,
        value.citedAt,
      );
    return Number(result.changes) ? 'new' : 'existing';
  }
  citationsForRun(runId: string, tenant: { orgId?: string; region?: string } = {}): CitationRecord[] {
    const clauses = ['run_id=?'];
    const args: SQLInputValue[] = [runId];
    if (tenant.orgId !== undefined) { clauses.push('org_id=?'); args.push(tenant.orgId); }
    if (tenant.region !== undefined) { clauses.push('region=?'); args.push(tenant.region); }
    return (this.db.prepare(`SELECT * FROM knowledge_citations WHERE ${clauses.join(' AND ')} ORDER BY knowledge_id,revision`).all(...args) as Array<
      Record<string, unknown>
    >).map((row) => ({
      runId: String(row.run_id),
      snapshotDigest: String(row.snapshot_digest),
      knowledgeId: String(row.knowledge_id),
      revision: Number(row.revision),
      contentDigest: String(row.digest),
      citedBy: String(row.cited_by),
      citedAt: String(row.cited_at),
    }));
  }
  // ---------- L2 个人偏好：owner 由服务层从可信身份派生；唯一 (tenant, owner, plugin-or-global, key) ----------
  personalSetting(
    tenant: { orgId?: string; region?: string },
    owner: string,
    pluginKey: string,
    key: string,
  ): PersonalSettingRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM personal_settings WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?')
      .get(tenant.orgId ?? '', tenant.region ?? '', owner, pluginKey, key);
    return row ? decodeSetting(row as Record<string, unknown>) : undefined;
  }
  /** 未删除（ACTIVE/PAUSED）的全部本人偏好；墓碑不出现。 */
  personalSettingsForOwner(tenant: { orgId?: string; region?: string }, owner: string): PersonalSettingRecord[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM personal_settings WHERE org_id=? AND region=? AND owner=? AND state!='DELETED' ORDER BY plugin_key,key",
        )
        .all(tenant.orgId ?? '', tenant.region ?? '', owner) as Array<Record<string, unknown>>
    ).map(decodeSetting);
  }
  /** 版本比较更新（§5）：同键不同 expectedRevision 拒绝，不用最后写入覆盖。
   *  墓碑上的重写是一次显式新选择，必须 expectedRevision=0 从修订 1 重新开始。 */
  personalSettingUpsert(
    input: { orgId?: string; region?: string; owner: string; pluginKey: string; key: string; value: string | boolean },
    expectedRevision: number,
  ): PersonalSettingRecord {
    return this.transaction(() => {
      const now = new Date().toISOString();
      const existing = this.personalSetting(input, input.owner, input.pluginKey, input.key);
      if (existing) {
        if (existing.state === 'DELETED') {
          if (expectedRevision !== 0) throw new Error('PREFERENCE_REVISION_STALE');
        } else if (existing.revision !== expectedRevision) throw new Error('PREFERENCE_REVISION_STALE');
        const revision = existing.state === 'DELETED' ? 1 : existing.revision + 1;
        this.db
          .prepare(
            "UPDATE personal_settings SET revision=?, value_json=?, state='ACTIVE', updated_at=? WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?",
          )
          .run(
            revision, canonical(input.value), now,
            input.orgId ?? '', input.region ?? '', input.owner, input.pluginKey, input.key,
          );
        return {
          orgId: input.orgId ?? '', region: input.region ?? '', owner: input.owner,
          pluginKey: input.pluginKey, key: input.key, revision, value: input.value, state: 'ACTIVE' as const, updatedAt: now,
        };
      }
      if (expectedRevision !== 0) throw new Error('PREFERENCE_REVISION_STALE');
      this.db
        .prepare(
          "INSERT INTO personal_settings(org_id,region,owner,plugin_key,key,revision,value_json,state,updated_at) VALUES(?,?,?,?,?,1,?,'ACTIVE',?)",
        )
        .run(input.orgId ?? '', input.region ?? '', input.owner, input.pluginKey, input.key, canonical(input.value), now);
      return {
        orgId: input.orgId ?? '', region: input.region ?? '', owner: input.owner,
        pluginKey: input.pluginKey, key: input.key, revision: 1, value: input.value, state: 'ACTIVE' as const, updatedAt: now,
      };
    });
  }
  /** 暂停/恢复保留值与修订；删除写墓碑（state DELETED、值清空、修订+1）。重复同状态幂等返回原记录。 */
  personalSettingSetState(
    tenant: { orgId?: string; region?: string },
    owner: string,
    pluginKey: string,
    key: string,
    state: 'PAUSED' | 'ACTIVE' | 'DELETED',
  ): PersonalSettingRecord {
    return this.transaction(() => {
      const existing = this.personalSetting(tenant, owner, pluginKey, key);
      if (!existing) throw new Error('PREFERENCE_NOT_FOUND');
      if (existing.state === state) return existing;
      const now = new Date().toISOString();
      if (state === 'DELETED') {
        this.db
          .prepare(
            "UPDATE personal_settings SET state='DELETED', value_json=NULL, revision=revision+1, updated_at=? WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?",
          )
          .run(now, tenant.orgId ?? '', tenant.region ?? '', owner, pluginKey, key);
      } else {
        this.db
          .prepare(
            'UPDATE personal_settings SET state=?, updated_at=? WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?',
          )
          .run(state, now, tenant.orgId ?? '', tenant.region ?? '', owner, pluginKey, key);
      }
      return this.personalSetting(tenant, owner, pluginKey, key)!;
    });
  }
  // ---------- L2 私人方法草稿：仅本人可见；不入检索面、不进快照 ----------
  personalDraftInsert(input: {
    draftId: string; orgId?: string; region?: string; owner: string; pluginId?: string; title: string; body: string; digest: string;
  }): PersonalDraftRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO personal_drafts(draft_id,org_id,region,owner,plugin_id,revision,body,digest,state,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?,'ACTIVE',?,?)",
      )
      .run(
        input.draftId, input.orgId ?? '', input.region ?? '', input.owner, input.pluginId ?? null,
        canonical({ title: input.title, body: input.body, ...(input.pluginId !== undefined ? { pluginId: input.pluginId } : {}) }),
        input.digest, now, now,
      );
    return this.personalDraftGet(input.draftId)!;
  }
  personalDraftGet(draftId: string): PersonalDraftRecord | undefined {
    const row = this.db.prepare('SELECT * FROM personal_drafts WHERE draft_id=?').get(draftId);
    return row ? decodeDraft(row as Record<string, unknown>) : undefined;
  }
  personalDraftsForOwner(tenant: { orgId?: string; region?: string }, owner: string): PersonalDraftRecord[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM personal_drafts WHERE org_id=? AND region=? AND owner=? AND state='ACTIVE' ORDER BY updated_at DESC,draft_id",
        )
        .all(tenant.orgId ?? '', tenant.region ?? '', owner) as Array<Record<string, unknown>>
    ).map(decodeDraft);
  }
  personalDraftUpdate(
    tenant: { orgId?: string; region?: string },
    draftId: string,
    owner: string,
    expectedRevision: number,
    patch: { title: string; body: string; digest: string },
  ): PersonalDraftRecord {
    return this.transaction(() => {
      const existing = this.personalDraftGet(draftId);
      if (!existing || existing.owner !== owner || existing.state !== 'ACTIVE' || existing.orgId !== (tenant.orgId ?? '') || existing.region !== (tenant.region ?? '')) throw new Error('PERSONAL_DRAFT_NOT_FOUND');
      if (existing.revision !== expectedRevision) throw new Error('PERSONAL_DRAFT_REVISION_STALE');
      const now = new Date().toISOString();
      const body = canonical({
        title: patch.title,
        body: patch.body,
        ...(existing.pluginId !== undefined ? { pluginId: existing.pluginId } : {}),
      });
      this.db
        .prepare('UPDATE personal_drafts SET revision=revision+1, body=?, digest=?, updated_at=? WHERE draft_id=?')
        .run(body, patch.digest, now, draftId);
      return this.personalDraftGet(draftId)!;
    });
  }
  /** 删除=墓碑（state DELETED）；重复删除幂等。备份恢复先重放墓碑（T03）。 */
  personalDraftDelete(tenant: { orgId?: string; region?: string }, draftId: string, owner: string): PersonalDraftRecord {
    return this.transaction(() => {
      const existing = this.personalDraftGet(draftId);
      if (!existing || existing.owner !== owner || existing.orgId !== (tenant.orgId ?? '') || existing.region !== (tenant.region ?? '')) throw new Error('PERSONAL_DRAFT_NOT_FOUND');
      if (existing.state === 'DELETED') return existing;
      this.db
        .prepare("UPDATE personal_drafts SET state='DELETED', updated_at=? WHERE draft_id=?")
        .run(new Date().toISOString(), draftId);
      return this.personalDraftGet(draftId)!;
    });
  }
  // ---------- L3 学习个案：幂等键 (tenant, pluginId, eventId, hypothesisKey) ----------
  learningCaseInsert(record: LearningCaseRecord): void {
    this.db
      .prepare(
        'INSERT INTO learning_cases(case_id,org_id,region,plugin_id,project_id,event_id,source_event,hypothesis_key,category,status,proposal,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        record.caseId, record.orgId, record.region, record.pluginId, record.projectId ?? null,
        record.sourceEvent.eventId, canonical(record.sourceEvent), record.hypothesisKey, record.category ?? null,
        record.status, record.proposal ? canonical(record.proposal) : null, record.createdAt, record.updatedAt,
      );
  }
  learningCaseByEventKey(
    tenant: { orgId?: string; region?: string },
    pluginId: string,
    eventId: string,
    hypothesisKey: string,
  ): LearningCaseRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND event_id=? AND hypothesis_key=?')
      .get(tenant.orgId ?? '', tenant.region ?? '', pluginId, eventId, hypothesisKey);
    return row ? decodeCase(row as Record<string, unknown>) : undefined;
  }
  learningCaseGet(caseId: string): LearningCaseRecord | undefined {
    const row = this.db.prepare('SELECT * FROM learning_cases WHERE case_id=?').get(caseId);
    return row ? decodeCase(row as Record<string, unknown>) : undefined;
  }
  /** U-05：按候选 knowledgeId 反查来源个案（提案 JSON 内的绑定，无新列/新 schema 版本）。 */
  learningCaseByKnowledgeId(knowledgeId: string): LearningCaseRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM learning_cases WHERE json_extract(proposal,'$.knowledgeId')=? LIMIT 1")
      .get(knowledgeId);
    return row ? decodeCase(row as Record<string, unknown>) : undefined;
  }
  learningCasesList(
    tenant: { orgId?: string; region?: string; projectId?: string },
    pluginId: string,
    options: { status?: LearningCaseStatus; limit?: number } = {},
  ): LearningCaseRecord[] {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    // Absent project means project-less records, never an all-project wildcard.
    // Scope filtering precedes LIMIT so other projects cannot consume the page.
    const rows = options.status
      ? this.db
          .prepare(
            'SELECT * FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND project_id IS ? AND status=? ORDER BY created_at DESC,case_id LIMIT ?',
          )
          .all(tenant.orgId ?? '', tenant.region ?? '', pluginId, tenant.projectId ?? null, options.status, limit)
      : this.db
          .prepare(
            'SELECT * FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND project_id IS ? ORDER BY created_at DESC,case_id LIMIT ?',
          )
          .all(tenant.orgId ?? '', tenant.region ?? '', pluginId, tenant.projectId ?? null, limit);
    return (rows as Array<Record<string, unknown>>).map(decodeCase);
  }
  learningCaseUpdateStatus(caseId: string, status: LearningCaseStatus, proposal?: LearningCaseProposal): LearningCaseRecord {
    return this.transaction(() => {
      const existing = this.learningCaseGet(caseId);
      if (!existing) throw new Error('LEARNING_CASE_NOT_FOUND');
      this.db
        .prepare('UPDATE learning_cases SET status=?, proposal=?, updated_at=? WHERE case_id=?')
        .run(status, proposal ? canonical(proposal) : existing.proposal ? canonical(existing.proposal) : null, new Date().toISOString(), caseId);
      return this.learningCaseGet(caseId)!;
    });
  }
  // ---------- L3 提案幂等台账：同幂等键同内容返回原回执，不同内容冲突 ----------
  learningProposalGet(
    tenant: { orgId?: string; region?: string },
    idempotencyKey: string,
  ): { caseId: string; knowledgeId: string; revision: number; contentDigest: string; draftDigest: string } | undefined {
    const row = this.db
      .prepare('SELECT * FROM learning_proposals WHERE org_id=? AND region=? AND idempotency_key=?')
      .get(tenant.orgId ?? '', tenant.region ?? '', idempotencyKey);
    if (!row) return undefined;
    return {
      caseId: String(row.case_id),
      knowledgeId: String(row.knowledge_id),
      revision: Number(row.revision),
      contentDigest: String(row.content_digest),
      draftDigest: String(row.draft_digest),
    };
  }
  learningProposalInsert(input: {
    orgId?: string; region?: string; idempotencyKey: string; caseId: string; knowledgeId: string;
    revision: number; contentDigest: string; draftDigest: string;
  }): void {
    this.db
      .prepare(
        'INSERT INTO learning_proposals(org_id,region,idempotency_key,case_id,knowledge_id,revision,content_digest,draft_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(
        input.orgId ?? '', input.region ?? '', input.idempotencyKey, input.caseId,
        input.knowledgeId, input.revision, input.contentDigest, input.draftDigest, new Date().toISOString(),
      );
  }
  // ---------- L3 个案项目枚举（缺陷 b：capture 报错提示可用 projectId；只回标识与计数，不回个案正文） ----------
  learningCaseProjectStats(
    tenant: { orgId?: string; region?: string },
    pluginId: string,
    status?: LearningCaseStatus,
    projectId?: string,
  ): Array<{ projectId: string; total: number; pending: number }> {
    // H02-04：授权后聚合——context.projectId 存在时只聚合该项目（原项目遮蔽），
    // 跨域直接查/分页/计数/项目枚举为零；缺省按租户+插件聚合。
    const projectClause = projectId !== undefined ? ' AND project_id=?' : '';
    const projectArgs = projectId !== undefined ? [projectId] : [];
    const rows = status
      ? this.db
          .prepare(
            `SELECT project_id, COUNT(*) AS total,
                    SUM(CASE WHEN status='PENDING' THEN 1 ELSE 0 END) AS pending
             FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND status=? AND project_id IS NOT NULL${projectClause}
             GROUP BY project_id ORDER BY project_id`,
          )
          .all(tenant.orgId ?? '', tenant.region ?? '', pluginId, status, ...projectArgs)
      : this.db
          .prepare(
            `SELECT project_id, COUNT(*) AS total,
                    SUM(CASE WHEN status='PENDING' THEN 1 ELSE 0 END) AS pending
             FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND project_id IS NOT NULL${projectClause}
             GROUP BY project_id ORDER BY project_id`,
          )
          .all(tenant.orgId ?? '', tenant.region ?? '', pluginId, ...projectArgs);
    return (rows as Array<{ project_id: unknown; total: unknown; pending: unknown }>).map((row) => ({
      projectId: String(row.project_id),
      total: Number(row.total),
      pending: Number(row.pending),
    }));
  }
  // ---------- v14 通用模板资产：版本化绑定 + 库外内容寻址资产（REG-12/REG-03③） ----------
  /** 旧 `dvp_templates`（asset BLOB）→ 通用资产引用 + 资产文件。幂等；旧表只读保留。 */
  private migrateLegacyTemplates(): void {
    const legacy = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='dvp_templates'").get();
    if (!legacy) return;
    const rows = this.db
      .prepare('SELECT plugin_id,org_id,region,version,sha256,asset,source_project,note,registered_by,registered_at,pinned FROM dvp_templates')
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const sha256 = String(row.sha256);
      const bytes = Buffer.from(row.asset as Uint8Array);
      if (!/^[a-f0-9]{64}$/.test(sha256) || !bytes.length) continue; // 坏行隔离：不迁移、不猜测
      const createdAt = String(row.registered_at);
      this.writeAsset(sha256, bytes);
      this.db
        .prepare('INSERT OR IGNORE INTO knowledge_assets(asset_id,sha256,byte_size,media_type,relative_path,created_at) VALUES(?,?,?,?,?,?)')
        .run(sha256, sha256, bytes.length, TEMPLATE_MEDIA_TYPE, `knowledge-assets/${sha256}.bin`, createdAt);
      this.db
        .prepare('INSERT OR IGNORE INTO knowledge_asset_versions(owner_plugin_id,org_id,region,version,asset_id,source_project,note,registered_by,registered_at,pinned) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(
          String(row.plugin_id), String(row.org_id), String(row.region), Number(row.version), sha256,
          row.source_project === null || row.source_project === undefined ? null : String(row.source_project),
          row.note === null || row.note === undefined ? null : String(row.note),
          row.registered_by === null || row.registered_by === undefined ? null : String(row.registered_by),
          createdAt, Number(row.pinned),
        );
    }
  }
  private writeAsset(sha256: string, bytes: Buffer): void {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('ASSET_ID_INVALID');
    const target = join(this.assetsDir, `${sha256}.bin`);
    if (existsSync(target)) return;
    mkdirSync(this.assetsDir, { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${randomUUID()}`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, target);
  }
  private readAsset(sha256: string): Buffer | undefined {
    if (!/^[a-f0-9]{64}$/.test(sha256)) return undefined;
    try {
      return readFileSync(join(this.assetsDir, `${sha256}.bin`));
    } catch {
      return undefined;
    }
  }
  templateInsert(record: Omit<TemplateRegistryRecord, 'version' | 'pinned' | 'orgId' | 'region'> & { orgId: string; region: string; asset: Buffer }): { version: number; duplicate: boolean } {
    // 字节先落库外资产库（内容寻址、不可变）；数据库只写引用与版本绑定。
    this.writeAsset(record.sha256, record.asset);
    return this.transaction(() => {
      const existing = this.db
        .prepare('SELECT version FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? AND asset_id=?')
        .get(record.pluginId, record.orgId, record.region, record.sha256) as { version: unknown } | undefined;
      if (existing) return { version: Number(existing.version), duplicate: true };
      const head = this.db
        .prepare('SELECT MAX(version) AS head FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=?')
        .get(record.pluginId, record.orgId, record.region) as { head: unknown };
      const version = Number(head.head ?? 0) + 1;
      this.db
        .prepare('INSERT OR IGNORE INTO knowledge_assets(asset_id,sha256,byte_size,media_type,relative_path,created_at) VALUES(?,?,?,?,?,?)')
        .run(
          record.sha256, record.sha256, record.asset.length, TEMPLATE_MEDIA_TYPE,
          `knowledge-assets/${record.sha256}.bin`, record.registeredAt,
        );
      this.db
        .prepare(
          'INSERT INTO knowledge_asset_versions(owner_plugin_id,org_id,region,version,asset_id,source_project,note,registered_by,registered_at,pinned) VALUES(?,?,?,?,?,?,?,?,?,0)',
        )
        .run(
          record.pluginId, record.orgId, record.region, version, record.sha256,
          record.sourceProject ?? null, record.note ?? null, record.registeredBy ?? null, record.registeredAt,
        );
      return { version, duplicate: false };
    });
  }
  private assetVersionRow(
    tenant: { orgId?: string; region?: string },
    pluginId: string,
    where: string,
    value: string | number,
  ): (TemplateRegistryRecord & { asset: Buffer }) | undefined {
    const row = this.db
      .prepare(
        `SELECT v.*, a.sha256 AS asset_sha256 FROM knowledge_asset_versions v JOIN knowledge_assets a ON a.asset_id=v.asset_id
         WHERE v.owner_plugin_id=? AND v.org_id=? AND v.region=? AND ${where}`,
      )
      .get(pluginId, tenant.orgId ?? '', tenant.region ?? '', value) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    // 资产文件缺失/损坏：失败关闭（消费者显式报错），不静默退回默认版。
    const asset = this.readAsset(String(row.asset_id));
    if (!asset) return undefined;
    return decodeAssetVersion(row, asset);
  }
  templateByDigest(tenant: { orgId?: string; region?: string }, pluginId: string, sha256: string): (TemplateRegistryRecord & { asset: Buffer }) | undefined {
    return this.assetVersionRow(tenant, pluginId, 'v.asset_id=?', sha256);
  }
  templateGetVersion(tenant: { orgId?: string; region?: string }, pluginId: string, version: number): (TemplateRegistryRecord & { asset: Buffer }) | undefined {
    return this.assetVersionRow(tenant, pluginId, 'v.version=?', version);
  }
  /** 解析生效版本：有 pin 用 pin（pin 指向的版本被删/不存在时回退最新并如实返回 pinnedVersion），否则最新版。 */
  templateResolveLatest(
    tenant: { orgId?: string; region?: string },
    pluginId: string,
  ): { record: TemplateRegistryRecord & { asset: Buffer }; pinnedVersion: number | null } | undefined {
    const pinned = this.db
      .prepare('SELECT version FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? AND pinned=1')
      .get(pluginId, tenant.orgId ?? '', tenant.region ?? '') as { version: unknown } | undefined;
    const byPin = pinned ? this.templateGetVersion(tenant, pluginId, Number(pinned.version)) : undefined;
    if (byPin) return { record: byPin, pinnedVersion: Number(pinned!.version) };
    const head = this.db
      .prepare('SELECT MAX(version) AS head FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=?')
      .get(pluginId, tenant.orgId ?? '', tenant.region ?? '') as { head: unknown };
    if (head.head === null || head.head === undefined) return undefined;
    const record = this.templateGetVersion(tenant, pluginId, Number(head.head));
    return record ? { record, pinnedVersion: null } : undefined;
  }
  templateList(tenant: { orgId?: string; region?: string }, pluginId: string): TemplateRegistrySummary[] {
    const rows = this.db
      .prepare(
        'SELECT version,asset_id,source_project,note,registered_by,registered_at,pinned FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? ORDER BY version',
      )
      .all(pluginId, tenant.orgId ?? '', tenant.region ?? '') as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      pluginId,
      version: Number(row.version),
      sha256: String(row.asset_id),
      ...(row.source_project !== null && row.source_project !== undefined ? { sourceProject: String(row.source_project) } : {}),
      ...(row.note !== null && row.note !== undefined ? { note: String(row.note) } : {}),
      registeredBy: row.registered_by === null || row.registered_by === undefined ? '' : String(row.registered_by),
      registeredAt: String(row.registered_at),
      pinned: Number(row.pinned) === 1,
    }));
  }
  templateSetPin(tenant: { orgId?: string; region?: string }, pluginId: string, version: number | null): void {
    this.transaction(() => {
      this.db
        .prepare('UPDATE knowledge_asset_versions SET pinned=0 WHERE owner_plugin_id=? AND org_id=? AND region=? AND pinned=1')
        .run(pluginId, tenant.orgId ?? '', tenant.region ?? '');
      if (version !== null) {
        const exists = this.db
          .prepare('SELECT 1 FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? AND version=?')
          .get(pluginId, tenant.orgId ?? '', tenant.region ?? '', version);
        if (!exists) throw new Error('TEMPLATE_VERSION_NOT_FOUND');
        this.db
          .prepare('UPDATE knowledge_asset_versions SET pinned=1 WHERE owner_plugin_id=? AND org_id=? AND region=? AND version=?')
          .run(pluginId, tenant.orgId ?? '', tenant.region ?? '', version);
      }
      return true;
    });
  }
  // ---------- L3 发布清单：不可变清单 + expectedVersion 指针 + 撤回台账 ----------
  releaseInsert(record: KnowledgeReleaseRecord): void {
    this.db
      .prepare(
        "INSERT INTO knowledge_releases(release_id,plugin_id,org_id,region,audience,entries,manifest_digest,eval_report_ref,approver,prev_release_id,state,stage,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'CURRENT','STAGED',?)",
      )
      .run(
        record.releaseId, record.pluginId, record.orgId, record.region, record.audience,
        canonical(record.entries), record.manifestDigest, record.evalReportRef ?? null,
        record.approver, record.prevReleaseId ?? null, record.createdAt,
      );
  }
  /** QA P0-4：把阶段推进持久化，并与库内当前阶段比对（调用方的 from 只是「它以为的当前阶段」）。 */
  releaseSetStage(releaseId: string, from: string, to: string): boolean {
    const result = this.db
      .prepare('UPDATE knowledge_releases SET stage=? WHERE release_id=? AND stage=?')
      .run(to, releaseId, from);
    return Number(result.changes) === 1;
  }
  releaseGet(releaseId: string): KnowledgeReleaseRecord | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_releases WHERE release_id=?').get(releaseId);
    return row ? decodeRelease(row as Record<string, unknown>) : undefined;
  }
  releasesList(
    tenant: { orgId?: string; region?: string },
    pluginId: string,
    options: { state?: KnowledgeReleaseRecord['state']; limit?: number } = {},
  ): KnowledgeReleaseRecord[] {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    const rows = options.state
      ? this.db
          .prepare(
            'SELECT * FROM knowledge_releases WHERE org_id=? AND region=? AND plugin_id=? AND state=? ORDER BY created_at DESC,release_id LIMIT ?',
          )
          .all(tenant.orgId ?? '', tenant.region ?? '', pluginId, options.state, limit)
      : this.db
          .prepare(
            'SELECT * FROM knowledge_releases WHERE org_id=? AND region=? AND plugin_id=? ORDER BY created_at DESC,release_id LIMIT ?',
          )
          .all(tenant.orgId ?? '', tenant.region ?? '', pluginId, limit);
    return (rows as Array<Record<string, unknown>>).map(decodeRelease);
  }
  releasePointer(pluginId: string, tenant: { orgId?: string; region?: string }): KnowledgeReleasePointer | undefined {
    const row = this.db
      .prepare(
        `SELECT p.release_id AS release_id, p.version AS version, r.manifest_digest AS manifest_digest
         FROM knowledge_release_pointers p JOIN knowledge_releases r ON r.release_id=p.release_id
         WHERE p.plugin_id=? AND p.org_id=? AND p.region=?`,
      )
      .get(pluginId, tenant.orgId ?? '', tenant.region ?? '');
    if (!row) return undefined;
    return { releaseId: String(row.release_id), version: Number(row.version), manifestDigest: String(row.manifest_digest) };
  }
  /** expectedVersion 原子切换（§4：当前版本指针带 expectedVersion）。无指针时 expectedVersion 必须 0。
   *  不自开事务：publishRelease 在外层事务内调用；CAS 由 UPDATE ... WHERE version=? 单语句保证。 */
  releasePointerSwitch(
    pluginId: string,
    tenant: { orgId?: string; region?: string },
    releaseId: string,
    manifestDigest: string,
    expectedVersion: number,
  ): KnowledgeReleasePointer {
    const now = new Date().toISOString();
    if (expectedVersion === 0) {
      const existing = this.releasePointer(pluginId, tenant);
      if (existing) throw new Error('RELEASE_VERSION_STALE');
      this.db
        .prepare('INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at) VALUES(?,?,?,?,1,?)')
        .run(pluginId, tenant.orgId ?? '', tenant.region ?? '', releaseId, now);
      return { releaseId, version: 1, manifestDigest };
    }
    const result = this.db
      .prepare(
        'UPDATE knowledge_release_pointers SET release_id=?, version=version+1, updated_at=? WHERE plugin_id=? AND org_id=? AND region=? AND version=?',
      )
      .run(releaseId, now, pluginId, tenant.orgId ?? '', tenant.region ?? '', expectedVersion);
    if (Number(result.changes) !== 1) throw new Error('RELEASE_VERSION_STALE');
    return { releaseId, version: expectedVersion + 1, manifestDigest };
  }
  /** 撤回：发布置 WITHDRAWN，条目逐条入台账（先阻止新取用，T06/§5 release.withdraw）；
   *  同一事务内写 KNW-28 墓碑，记录水位、在途阻断（发布条目清单）与接收者。 */
  releaseWithdraw(releaseId: string, entries: KnowledgeReleaseEntry[], reason: string, code: RevocationCode = 'OTHER'): void {
    this.transaction(() => {
      const withdrawnAt = new Date().toISOString();
      this.db.prepare("UPDATE knowledge_releases SET state='WITHDRAWN' WHERE release_id=? AND state='CURRENT'").run(releaseId);
      const row = this.db
        .prepare('SELECT state,org_id,region,audience FROM knowledge_releases WHERE release_id=?')
        .get(releaseId) as { state: unknown; org_id: unknown; region: unknown; audience: unknown } | undefined;
      if (!row || String(row.state) !== 'WITHDRAWN') throw new Error('RELEASE_WITHDRAW_CONFLICT');
      const insert = this.db.prepare(
        'INSERT OR IGNORE INTO knowledge_release_withdrawals(release_id,knowledge_id,revision,reason,code,withdrawn_at) VALUES(?,?,?,?,?,?)',
      );
      const insertTombstone = this.db.prepare(
        'INSERT OR IGNORE INTO knowledge_release_tombstones(tombstone_id,release_id,org_id,region,audience,knowledge_id,revision,watermark,recipients,in_flight_blocks,cache_invalidated,reason,code,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      );
      const watermarkStmt = this.db.prepare('SELECT MAX(revision) AS rev FROM knowledge_revisions WHERE id=?');
      const orgId = String(row.org_id ?? '');
      const region = String(row.region ?? '');
      const audience = String(row.audience);
      // entries 不带受众字段：接收者取发布受众 + 租户标识，去重后落 JSON，不伪造 per-entry 接收者。
      const recipients = Array.from(new Set([
        audience,
        ...(orgId ? [`org:${orgId}`] : []),
        ...(region ? [`region:${region}`] : []),
      ]));
      // 知识库看不到 Run：在途阻断如实记为本次失效的发布条目数与 id，不谎称已阻断具体 Run。
      const inFlightBlocks = canonical({
        runBlocking: 'UNAVAILABLE',
        releaseEntryCount: entries.length,
        releaseEntries: entries.map((entry) => ({ knowledgeId: entry.knowledgeId, revision: entry.revision })),
      });
      for (const entry of entries) {
        insert.run(releaseId, entry.knowledgeId, entry.revision, reason, code, withdrawnAt);
        const maxRev = watermarkStmt.get(entry.knowledgeId) as { rev: unknown } | undefined;
        const watermark = maxRev?.rev === null || maxRev?.rev === undefined ? entry.revision : Number(maxRev.rev);
        // cache_invalidated=0：库内没有发布指针/条目缓存，也没有按发布建立的检索索引；
        // 撤回由台账在读取期失效（service.searchPinned/bind），因此没有可清理的缓存行。
        insertTombstone.run(
          randomUUID(), releaseId, orgId, region, audience, entry.knowledgeId, entry.revision, watermark,
          canonical(recipients), inFlightBlocks, 0, reason, code, withdrawnAt,
        );
      }
    });
  }
  /** FAL-10：区域撤回台账与可信水位现状（读侧守卫用；只读）。 */
  regionRevocationState(orgId: string, region: string): RegionWatermarkState {
    return regionWatermarkState(this.db, orgId, region);
  }
  /** FAL-10：登记区域可信撤回水位（只升不降）。 */
  regionWatermarkRecord(orgId: string, region: string, watermark: number, recordedAt: string): { watermark: number; raised: boolean } {
    return regionWatermarkRecord(this.db, orgId, region, watermark, recordedAt);
  }
  /** KNW-28：撤回墓碑查询；不传 releaseId 时返回全部（按撤回时间倒序）。 */
  releaseTombstones(releaseId?: string): ReleaseTombstoneRow[] {
    const rows = releaseId === undefined
      ? this.db.prepare('SELECT * FROM knowledge_release_tombstones ORDER BY created_at DESC,tombstone_id').all()
      : this.db.prepare('SELECT * FROM knowledge_release_tombstones WHERE release_id=? ORDER BY tombstone_id').all(releaseId);
    return (rows as Array<Record<string, unknown>>).map(decodeReleaseTombstone);
  }
  /** KNW-30：分诊决定登记（UPSERT）——同一 caseId 重复登记覆盖为最新决定；created_at 保留首次落库时刻。 */
  triageDecisionUpsert(record: TriageDecisionRow): void {
    this.db
      .prepare(
        `INSERT INTO knowledge_triage_decisions(case_id,category,decided_by_subject,decided_by_independent,plan_id,reasons_json,deprojected,deduplicated,independently_verified,audience_published,decided_at,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(case_id) DO UPDATE SET
           category=excluded.category,
           decided_by_subject=excluded.decided_by_subject,
           decided_by_independent=excluded.decided_by_independent,
           plan_id=excluded.plan_id,
           reasons_json=excluded.reasons_json,
           deprojected=excluded.deprojected,
           deduplicated=excluded.deduplicated,
           independently_verified=excluded.independently_verified,
           audience_published=excluded.audience_published,
           decided_at=excluded.decided_at`,
      )
      .run(
        record.caseId,
        record.category,
        record.decidedBy.subject,
        record.decidedBy.independent ? 1 : 0,
        record.planId,
        canonical(record.reasons),
        record.deprojected ? 1 : 0,
        record.deduplicated ? 1 : 0,
        record.independentlyVerified ? 1 : 0,
        record.audiencePublished ? 1 : 0,
        record.at,
        record.createdAt,
      );
  }
  /** KNW-30：按个案读分诊决定；无记录时返回 undefined（调用方保持既有行为，不猜）。 */
  triageDecisionGet(caseId: string): TriageDecisionRow | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_triage_decisions WHERE case_id=?').get(caseId);
    return row ? decodeTriageDecision(row as Record<string, unknown>) : undefined;
  }
  /** 撤回台账查询：任何发布撤回过该 (knowledgeId, revision) 即失效——同一记录在同一租户内是同一事实。 */
  releaseWithdrawal(knowledgeId: string, revision: number): { releaseId: string; reason: string; code: RevocationCode } | undefined {
    const row = this.db
      .prepare('SELECT release_id,reason,code FROM knowledge_release_withdrawals WHERE knowledge_id=? AND revision=? LIMIT 1')
      .get(knowledgeId, revision);
    return row
      ? { releaseId: String(row.release_id), reason: String(row.reason), code: (row.code === null ? 'OTHER' : String(row.code)) as RevocationCode }
      : undefined;
  }
  /** KA16：事务一致备份到新文件（SQLite VACUUM INTO），不修改源库。 */
  backup(targetPath: string): void {
    this.db.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
  }
  // ---------- 项目档案（PRJ-07）：确认与检索用档案的薄转发 ----------
  /** 项目档案确认（PRJ-07）：转发 confirmProfile——规则校验与 confirm 审计同一事务。 */
  confirmProjectProfile(input: ProfileConfirmInput): ProfileRevisionRecord {
    return confirmProfile(this.db, input);
  }
  /** 检索用档案（PRJ-07）：转发 resolveRetrievalProfile——最新 confirmed 修订，无则最新 draft。 */
  profileForRetrieval(projectId: string): RetrievalProfile | undefined {
    return resolveRetrievalProfile(this.db, projectId);
  }
}
