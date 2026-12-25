import { canonical, type KnowledgeDraft, type KnowledgeRecord } from './schema.js';
import type { TriageCategory } from './triage/learning-triage.js';
import type { PersonalDraftRecord, PersonalSettingRecord } from './preferences.js';
import type {
  KnowledgeReleaseEntry,
  KnowledgeReleaseRecord,
  LearningCaseProposal,
  LearningCaseRecord,
  LearningCaseStatus,
} from './learning.js';
import type { CorrectionCode, FeedbackKind, FeedbackRecord, RevocationCode } from './feedback.js';
import { PgKnowledgeStore } from './pg/pg-knowledge-store.js';
import type { NextRoundAuthorityLookup } from './feedback/next-round-authority.js';
import { deriveKnowledgePgDatabase, ensurePgKnowledgeDatabase } from './pg/bootstrap.js';
// 审计链哈希基元移至叶模块 pg/audit-hash.ts（打断 store ↔ pg 初始化环）；公开 API 同名再导出。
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
 *       如实保留，归属不明的 NULL 行进「未声明」隔离命名空间（''），绝不推定成某个租户。
 *  v22: 学习链岗位维度：learning_cases/learning_proposals 补 role_id/scenario/role_version 可空列与
 *       role_id 索引；knowledge_events 不改（角色可查面在个案/提案表，ACCEPT 事件详情 JSON 已留痕）。
 *  v23: CODE-REVIEW-20261221 收口：knowledge_release_withdrawals / knowledge_retrieval_calls 补
 *       org_id/region 列与租户索引（撤回/检索调用账按租户精确归属，存量行按所属发布回填）；
 *       knowledge_tags 主键补 region；learning_budget cap CHECK 上限 100→20（超限存量行钳到 20，
 *       口径「只能调低」）；knowledge_validation_outcomes 序列 setval 对齐既有最大值。
 *  v24: KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1（D2/D5）：embedding 存储地基——
 *       knowledge_chunk_embeddings（租户 org_id/region + chunk + model_id+dim+version 三元组身份 +
 *       content_sha256 + context_text + 主存 vector_json/real[] 文本退路；pgvector 列由
 *       search-indexes.sql 在扩展可用时条件补列）、knowledge_backfill_progress 回填进度表、
 *       knowledge_chunks.context_text 上下文增强分块列。纯加法迁移，词法通路不动。 */
const SCHEMA_VERSION = 24;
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

// ---------- KnowledgeStore：PG 命名空间门面 ----------
/** 知识存储门面：SQLite 文件口已整体退役，`constructor(path)` 的字符串路径按命名契约派生 PostgreSQL
 *  库名（见 pg/bootstrap.ts deriveKnowledgePgDatabase 的契约注释），方法面全部继承自 PgKnowledgeStore；
 *  `path` getter 仍返回构造时的原始路径字符串（service.storePath 透传与 authority-store 用例按它比对）。
 *  `:memory:`（或以 ':memory:' 结尾）映射为「每次构造一个随机临时库」；门面不自动 drop 任何库。 */
export class KnowledgeStore extends PgKnowledgeStore {
  /** 构造时收到的原始路径（store.path 合同不变：原样读回）。 */
  private readonly namespacePath: string;
  constructor(path: string, nextRoundAuthority?: NextRoundAuthorityLookup) {
    super({
      connectionString: ensurePgKnowledgeDatabase(deriveKnowledgePgDatabase(path)),
      ...(nextRoundAuthority !== undefined ? { nextRoundAuthority } : {}),
    });
    this.namespacePath = path;
  }
  /** 库标识：返回构造时的原始路径字符串；派生的 PG 库名是内部实现细节。 */
  get path(): string {
    return this.namespacePath;
  }
}
