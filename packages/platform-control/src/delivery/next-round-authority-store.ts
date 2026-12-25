/** EL-09/DEC2B1A 后轮受信独立执行权威账（PC 侧写入与只读查证）：explicit_decision_next_round_authority。
 *  - 写入方为内部受信独立执行工厂：构造时固定四域/受信执行者/服务端时钟/独立执行事实解析器；
 *    调用只持独立执行事件键——receiptId/observedAt/source/run/outcome 一律取自解析出的独立执行事实，
 *    不收请求自报事实，禁止消费方回填；target/knowledgeRef/plannedRoundId/criterionId 以同域原决策
 *    （explicit_decisions）为唯一权威来源逐键复制。
 *  - 写路径要求调用方持有同连接事务（requireActiveTransaction，PgConnection.transactionDepth ≥ 1），
 *    本模块不自开事务；锁同域原决策（FOR UPDATE），并经 explicit-decision-receipt-link 动态核
 *    已签发真实有效关联（真实 ACTIVE 回执、未撤回、目标逐键一致、recorded outbox 时序）。
 *  - 独立执行事实必须：异 run（≠ 决策 run）、异 source（≠ 决策 sourceEventId）、计划判据
 *    （plannedRoundId/criterionId）与决策 nextRoundCheck 精确一致、observedAt 不早于决策且不晚于
 *    服务端时钟；outcome 三态（IMPROVED/NOT_IMPROVED/INCONCLUSIVE）均原样入账，不筛选。
 *  - 14 键闭合 + tenant_id + recorded_at/recorded_by（审计元数据）；receiptId 全局唯一、同域 source
 *    唯一；幂等并发按同源全指纹核（同内容回原件、异内容显式冲突、唯一冲突但本域无行＝错域占用显式拒）；
 *    重放采信原行 recorded_at（时钟前进不破坏幂等），其余逐键必须一致。撤回仅 status VALID→REVOKED
 *    （其余列不动，与库内守卫同口径），REVOKED 行冻结、重放冲突、不可复活。
 *  - 读路径独立只读、绑定构造域：按 receiptId 反查（REVOKED 原样可见）、按 evidence 读六键投影
 *    （receiptId/evidenceId/plannedRoundId/criterionId/outcome/observedAt），四域内至多取 2 条，
 *    0 条或多条一律不投影（不筛有效后择优）；与写路径共用同一组动态真实约束（异 run/异 source、
 *    R1/R2 异号、冻结计划判据、observedAt 不早于决策且不早于真实 R1 绑定时间、不晚于可信 now，
 *    同刻合法，坏时间显式拒），失效一律 undefined，绝不写任何表；坏行与存储异常显式抛出不吞错。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import {
  checkedScope,
  DECISION_COLUMN_LIST,
  decodeDecisionRow,
  exactKeys,
  EXPLICIT_DECISION_KNOWLEDGE_SCOPES,
  EXPLICIT_DECISION_OBJECT_TYPES,
  isCanonicalIso,
  isPlainRecord,
  nonEmptyText,
  positiveInteger,
  sha256Hex,
  type ExplicitDecisionKnowledgeScope,
  type ExplicitDecisionObjectType,
  type ExplicitDecisionScope,
} from './explicit-decision-codec.js';
import {
  getExplicitDecisionReceiptLink,
  requireActiveTransaction,
} from './explicit-decision-receipt-link.js';

export const NEXT_ROUND_AUTHORITY_STORE_INVALID = 'NEXT_ROUND_AUTHORITY_STORE_INVALID';
export const NEXT_ROUND_AUTHORITY_STORE_CONFLICT = 'NEXT_ROUND_AUTHORITY_STORE_CONFLICT';
export const NEXT_ROUND_AUTHORITY_STORE_NOT_FOUND = 'NEXT_ROUND_AUTHORITY_STORE_NOT_FOUND';
export const NEXT_ROUND_AUTHORITY_STORE_NOT_ELIGIBLE = 'NEXT_ROUND_AUTHORITY_STORE_NOT_ELIGIBLE';
export const NEXT_ROUND_AUTHORITY_STORE_ROW_INVALID = 'NEXT_ROUND_AUTHORITY_STORE_ROW_INVALID';

const invalid = (detail: string): PlatformError => new PlatformError(NEXT_ROUND_AUTHORITY_STORE_INVALID, detail);
const rowInvalid = (detail: string): PlatformError => new PlatformError(NEXT_ROUND_AUTHORITY_STORE_ROW_INVALID, detail);
const conflict = (detail: string): PlatformError => new PlatformError(NEXT_ROUND_AUTHORITY_STORE_CONFLICT, detail);
const notFound = (detail: string): PlatformError => new PlatformError(NEXT_ROUND_AUTHORITY_STORE_NOT_FOUND, detail);
const notEligible = (detail: string): PlatformError => new PlatformError(NEXT_ROUND_AUTHORITY_STORE_NOT_ELIGIBLE, detail);

export type NextRoundAuthorityOutcome = 'IMPROVED' | 'NOT_IMPROVED' | 'INCONCLUSIVE';
export type NextRoundAuthorityStatus = 'VALID' | 'REVOKED';

const OUTCOMES = ['IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE'] as const;
const STATUSES = ['VALID', 'REVOKED'] as const;

/** 14 键权威记录（与 PK next-round-authority NextRoundAuthorityRecord 结构一致，装配期按结构接入）。 */
export interface NextRoundAuthorityRecord {
  receiptId: string;
  evidenceId: string;
  projectId: string;
  orgId: string;
  regionId: string;
  target: NextRoundAuthorityTarget;
  knowledgeRef: NextRoundAuthorityKnowledgeRef;
  runId: string;
  plannedRoundId: string;
  criterionId: string;
  outcome: NextRoundAuthorityOutcome;
  observedAt: string;
  source: string;
  status: NextRoundAuthorityStatus;
}

export interface NextRoundAuthorityTarget {
  objectType: ExplicitDecisionObjectType;
  businessObjectId: string;
  version: string;
  revision: number;
  sha256: string;
  visitId?: string;
  formId?: string;
  fieldName?: string;
}

export interface NextRoundAuthorityKnowledgeRef {
  entryId: string;
  revision: number;
  contentDigest: string;
  scope: ExplicitDecisionKnowledgeScope;
}

/** 六键回执投影（el-09 口径）：按 evidence 动态读取，不落第二张表、不回填。 */
export interface NextRoundAuthorityProjection {
  receiptId: string;
  evidenceId: string;
  plannedRoundId: string;
  criterionId: string;
  outcome: NextRoundAuthorityOutcome;
  observedAt: string;
}

/** 审计元数据：入库时由服务端时钟与受信执行者生成，REVOKED 冻结后不变。 */
export interface NextRoundAuthorityMetadata {
  recordedAt: string;
  recordedBy: string;
}

/** 独立执行事实：由构造期注入的可信解析器按独立事件键解析，绝不经请求提交；封闭键校验。 */
export interface NextRoundExecutionFacts {
  receiptId: string;
  evidenceId: string;
  runId: string;
  plannedRoundId: string;
  criterionId: string;
  outcome: NextRoundAuthorityOutcome;
  observedAt: string;
  source: string;
}

const EXECUTION_FACTS_REQUIRED = [
  'receiptId', 'evidenceId', 'runId', 'plannedRoundId', 'criterionId', 'outcome', 'observedAt', 'source',
] as const;

export interface NextRoundAuthorityStoreDeps {
  db: PgConnection;
  /** 构造期固定四域（非空封闭）；全部读写限定该域，无跨域查询。 */
  scope: ExplicitDecisionScope;
  /** 受信独立执行者（recorded_by 审计元数据）。 */
  actorId: string;
  /** 服务端时钟（规范 UTC ISO）。 */
  now: () => string;
  /** 独立执行事实解析器：按独立事件键解析原始执行事实；未解析（未知键）返回 undefined 一律拒写。 */
  resolveExecution: (executionEventKey: string) => NextRoundExecutionFacts | undefined;
}

export interface NextRoundAuthorityStore {
  recordAuthority(executionEventKey: string): { record: NextRoundAuthorityRecord; duplicate: boolean };
  revokeAuthority(receiptId: string): { record: NextRoundAuthorityRecord; duplicate: boolean };
  lookupReceipt(receiptId: string): NextRoundAuthorityRecord | undefined;
  getProjectionByEvidence(evidenceId: string): NextRoundAuthorityProjection | undefined;
}

const AUTHORITY_COLUMN_LIST = [
  'receipt_id', 'evidence_id', 'project_id', 'org_id', 'region_id',
  'target_object_type', 'target_business_object_id', 'target_version', 'target_revision', 'target_sha256',
  'target_visit_id', 'target_form_id', 'target_field_name',
  'knowledge_entry_id', 'knowledge_revision', 'knowledge_content_digest', 'knowledge_scope',
  'run_id', 'planned_round_id', 'criterion_id', 'outcome', 'observed_at', 'source', 'status',
  'tenant_id', 'recorded_at', 'recorded_by',
];

const AUTHORITY_COLUMNS = AUTHORITY_COLUMN_LIST.join(', ');
const placeholders = (count: number): string => Array.from({ length: count }, () => '?').join(',');

const INSERT_AUTHORITY_SQL = `INSERT INTO explicit_decision_next_round_authority(${AUTHORITY_COLUMNS}) VALUES(${placeholders(AUTHORITY_COLUMN_LIST.length)}) ON CONFLICT DO NOTHING RETURNING receipt_id`;
const SELECT_BY_RECEIPT_SQL = `SELECT ${AUTHORITY_COLUMNS} FROM explicit_decision_next_round_authority WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND receipt_id=?`;
const SELECT_BY_RECEIPT_LOCK_SQL = `${SELECT_BY_RECEIPT_SQL} FOR UPDATE`;
const SELECT_BY_SOURCE_SQL = `SELECT ${AUTHORITY_COLUMNS} FROM explicit_decision_next_round_authority WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND source=?`;
/** 投影按 evidence 四域取至多 2 条：两条即可判定歧义，不筛有效后择优。 */
const SELECT_BY_EVIDENCE_SQL = `SELECT ${AUTHORITY_COLUMNS} FROM explicit_decision_next_round_authority WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND evidence_id=? LIMIT 2`;
/** 撤回只改 status 且仅命中 VALID 行（REVOKED 行冻结，与库内守卫同口径，不触碰其余列）。 */
const UPDATE_REVOKE_SQL = `UPDATE explicit_decision_next_round_authority SET status='REVOKED' WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND receipt_id=? AND status='VALID'`;

const SELECT_DECISION_LOCK_SQL = `SELECT ${DECISION_COLUMN_LIST.join(', ')} FROM explicit_decisions WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND evidence_id=? FOR UPDATE`;
const SELECT_DECISION_SQL = `SELECT ${DECISION_COLUMN_LIST.join(', ')} FROM explicit_decisions WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND evidence_id=?`;
const EXISTS_RETRACTION_SQL = `SELECT 1 AS present FROM explicit_decisions WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND retracts_evidence_id=? AND state='RETRACTED'`;

const firstRow = (
  db: PgConnection,
  sql: string,
  params: unknown[],
): Record<string, unknown> | undefined => {
  const row = db.prepare(sql).get(...params);
  if (row === undefined || row === null) return undefined;
  if (typeof row !== 'object' || Array.isArray(row)) throw rowInvalid('查询返回行不是对象');
  return row as Record<string, unknown>;
};

const rowText = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw rowInvalid(`列 ${field} 类型非法`);
  return value;
};

const rowInteger = (value: unknown, field: string): number => {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  throw rowInvalid(`列 ${field} 类型非法`);
};

/** 读行标识必须为非空规范文本（空串/纯空白/控制字符/超长一律拒）。 */
const rowIdent = (value: unknown, field: string): string => {
  if (!nonEmptyText(value)) throw rowInvalid(`列 ${field} 标识非法`);
  return value;
};

const rowSha256 = (value: unknown, field: string): string => {
  const sha = rowText(value, field);
  if (!sha256Hex(sha)) throw rowInvalid(`列 ${field} 非规范摘要`);
  return sha.toLowerCase();
};

const decodeAuthorityRow = (
  scope: ExplicitDecisionScope,
  row: Record<string, unknown>,
): { record: NextRoundAuthorityRecord; metadata: NextRoundAuthorityMetadata } => {
  try {
    if (!isPlainRecord(row)) throw rowInvalid('权威行不是对象');
    if (row.tenant_id !== scope.tenantId || row.project_id !== scope.projectId
      || row.org_id !== scope.orgId || row.region_id !== scope.regionId) {
      throw rowInvalid('权威行作用域与查询不一致');
    }
    const targetRevision = rowInteger(row.target_revision, 'target_revision');
    if (!positiveInteger(targetRevision)) throw rowInvalid('权威行 target_revision 非法');
    const knowledgeRevision = rowInteger(row.knowledge_revision, 'knowledge_revision');
    if (!positiveInteger(knowledgeRevision)) throw rowInvalid('权威行 knowledge_revision 非法');
    const targetObjectTypeRaw = rowText(row.target_object_type, 'target_object_type');
    if (!(EXPLICIT_DECISION_OBJECT_TYPES as readonly unknown[]).includes(targetObjectTypeRaw)) {
      throw rowInvalid('权威行 target_object_type 非法');
    }
    const knowledgeScopeRaw = rowText(row.knowledge_scope, 'knowledge_scope');
    if (!(EXPLICIT_DECISION_KNOWLEDGE_SCOPES as readonly unknown[]).includes(knowledgeScopeRaw)) {
      throw rowInvalid('权威行 knowledge_scope 非法');
    }
    const outcomeRaw = rowText(row.outcome, 'outcome');
    if (!(OUTCOMES as readonly unknown[]).includes(outcomeRaw)) throw rowInvalid('权威行 outcome 非法');
    const statusRaw = rowText(row.status, 'status');
    if (!(STATUSES as readonly unknown[]).includes(statusRaw)) throw rowInvalid('权威行 status 非法');
    const observedAt = rowText(row.observed_at, 'observed_at');
    if (!isCanonicalIso(observedAt)) throw rowInvalid('权威行 observed_at 非规范时刻');
    const recordedAt = rowText(row.recorded_at, 'recorded_at');
    if (!isCanonicalIso(recordedAt)) throw rowInvalid('权威行 recorded_at 非规范时刻');
    const optionalTargetToken = (value: unknown, field: string): string | undefined => {
      if (value === null || value === undefined) return undefined;
      return rowIdent(value, field);
    };
    const record: NextRoundAuthorityRecord = {
      receiptId: rowIdent(row.receipt_id, 'receipt_id'),
      evidenceId: rowIdent(row.evidence_id, 'evidence_id'),
      projectId: scope.projectId,
      orgId: scope.orgId,
      regionId: scope.regionId,
      target: {
        objectType: targetObjectTypeRaw as ExplicitDecisionObjectType,
        businessObjectId: rowIdent(row.target_business_object_id, 'target_business_object_id'),
        version: rowIdent(row.target_version, 'target_version'),
        revision: targetRevision,
        sha256: rowSha256(row.target_sha256, 'target_sha256'),
        ...(optionalTargetToken(row.target_visit_id, 'target_visit_id') !== undefined
          ? { visitId: optionalTargetToken(row.target_visit_id, 'target_visit_id') }
          : {}),
        ...(optionalTargetToken(row.target_form_id, 'target_form_id') !== undefined
          ? { formId: optionalTargetToken(row.target_form_id, 'target_form_id') }
          : {}),
        ...(optionalTargetToken(row.target_field_name, 'target_field_name') !== undefined
          ? { fieldName: optionalTargetToken(row.target_field_name, 'target_field_name') }
          : {}),
      },
      knowledgeRef: {
        entryId: rowIdent(row.knowledge_entry_id, 'knowledge_entry_id'),
        revision: knowledgeRevision,
        contentDigest: rowSha256(row.knowledge_content_digest, 'knowledge_content_digest'),
        scope: knowledgeScopeRaw as ExplicitDecisionKnowledgeScope,
      },
      runId: rowIdent(row.run_id, 'run_id'),
      plannedRoundId: rowIdent(row.planned_round_id, 'planned_round_id'),
      criterionId: rowIdent(row.criterion_id, 'criterion_id'),
      outcome: outcomeRaw as NextRoundAuthorityOutcome,
      observedAt,
      source: rowIdent(row.source, 'source'),
      status: statusRaw as NextRoundAuthorityStatus,
    };
    const metadata: NextRoundAuthorityMetadata = {
      recordedAt,
      recordedBy: rowIdent(row.recorded_by, 'recorded_by'),
    };
    return { record, metadata };
  } catch (error) {
    if (error instanceof PlatformError && error.code === NEXT_ROUND_AUTHORITY_STORE_ROW_INVALID) throw error;
    throw rowInvalid(`权威行口径不符：${error instanceof Error ? error.message : String(error)}`);
  }
};

const sameTarget = (a: NextRoundAuthorityTarget, b: NextRoundAuthorityTarget): boolean =>
  a.objectType === b.objectType
  && a.businessObjectId === b.businessObjectId
  && a.version === b.version
  && a.revision === b.revision
  && a.sha256.toLowerCase() === b.sha256.toLowerCase()
  && (a.visitId ?? '') === (b.visitId ?? '')
  && (a.formId ?? '') === (b.formId ?? '')
  && (a.fieldName ?? '') === (b.fieldName ?? '');

const sameKnowledgeRef = (a: NextRoundAuthorityKnowledgeRef, b: NextRoundAuthorityKnowledgeRef): boolean =>
  a.entryId === b.entryId
  && a.revision === b.revision
  && a.contentDigest.toLowerCase() === b.contentDigest.toLowerCase()
  && a.scope === b.scope;

/** 同源全指纹核：14 键逐键一致 + recorded_by 一致；recorded_at 采信原行（重放时钟前进不破坏幂等）。 */
const sameFingerprint = (
  held: NextRoundAuthorityRecord,
  rebuilt: NextRoundAuthorityRecord,
  heldMetadata: NextRoundAuthorityMetadata,
  rebuiltMetadata: NextRoundAuthorityMetadata,
): boolean =>
  held.receiptId === rebuilt.receiptId
  && held.evidenceId === rebuilt.evidenceId
  && held.projectId === rebuilt.projectId
  && held.orgId === rebuilt.orgId
  && held.regionId === rebuilt.regionId
  && held.runId === rebuilt.runId
  && held.plannedRoundId === rebuilt.plannedRoundId
  && held.criterionId === rebuilt.criterionId
  && held.outcome === rebuilt.outcome
  && held.observedAt === rebuilt.observedAt
  && held.source === rebuilt.source
  && held.status === rebuilt.status
  && heldMetadata.recordedBy === rebuiltMetadata.recordedBy
  && sameTarget(held.target, rebuilt.target)
  && sameKnowledgeRef(held.knowledgeRef, rebuilt.knowledgeRef);

const parseExecutionFacts = (value: unknown): NextRoundExecutionFacts => {
  if (!isPlainRecord(value)) throw invalid('executionFacts');
  if (!exactKeys(value, EXECUTION_FACTS_REQUIRED)) throw invalid('executionFacts.keys');
  for (const field of ['receiptId', 'evidenceId', 'runId', 'plannedRoundId', 'criterionId', 'source'] as const) {
    if (!nonEmptyText(value[field])) throw invalid(`executionFacts.${field}`);
  }
  if (!(OUTCOMES as readonly unknown[]).includes(value.outcome)) throw invalid('executionFacts.outcome');
  if (!isCanonicalIso(value.observedAt)) throw invalid('executionFacts.observedAt');
  return value as unknown as NextRoundExecutionFacts;
};

/** 内部受信独立执行工厂：不新增公开写口；调用方仅持有独立执行事件键。 */
export function createNextRoundAuthorityStore(deps: NextRoundAuthorityStoreDeps): NextRoundAuthorityStore {
  const db = deps.db;
  const scope = checkedScope(deps.scope);
  if (!nonEmptyText(deps.actorId)) throw invalid('actorId');
  if (typeof deps.now !== 'function') throw invalid('now');
  if (typeof deps.resolveExecution !== 'function') throw invalid('resolveExecution');
  const scopeParams = [scope.tenantId, scope.projectId, scope.orgId, scope.regionId];

  const authorityParams = (record: NextRoundAuthorityRecord, metadata: NextRoundAuthorityMetadata): unknown[] => [
    record.receiptId, record.evidenceId, record.projectId, record.orgId, record.regionId,
    record.target.objectType, record.target.businessObjectId, record.target.version, record.target.revision,
    record.target.sha256, record.target.visitId ?? null, record.target.formId ?? null, record.target.fieldName ?? null,
    record.knowledgeRef.entryId, record.knowledgeRef.revision, record.knowledgeRef.contentDigest, record.knowledgeRef.scope,
    record.runId, record.plannedRoundId, record.criterionId, record.outcome, record.observedAt, record.source, record.status,
    scope.tenantId, metadata.recordedAt, metadata.recordedBy,
  ];

  /** 写路径与读路径共用的动态真实约束（§9）：只核当前库态与账内记录本身，返回失效原因，null 为通过。
   *  异 run、异 source、冻结计划判据、observedAt ≥ 决策 observedAt、R1/R2 异号、
   *  observedAt ≥ 真实 R1 绑定时间（link.boundAt）且 ≤ 可信 now（同刻合法）；坏时间显式抛错拒，
   *  库错与坏行原样上抛不吞。 */
  const liveInvalidReason = (
    record: NextRoundAuthorityRecord,
    decision: ReturnType<typeof decodeDecisionRow>,
    now: string,
  ): string | null => {
    if (decision.state !== 'ACTIVE') return 'decision.state';
    if (decision.decision !== 'ADOPTED') return 'decision.value';
    if (firstRow(db, EXISTS_RETRACTION_SQL, [...scopeParams, decision.evidenceId]) !== undefined) return 'decision.retracted';
    if (record.runId === decision.runId) return 'execution.runId.same';
    if (record.source === decision.sourceEventId) return 'execution.source.same';
    if (record.plannedRoundId !== decision.nextRoundCheck.plannedRoundId
      || record.criterionId !== decision.nextRoundCheck.criterionId) return 'plan.criterion.mismatch';
    if (!isCanonicalIso(record.observedAt)) throw rowInvalid('observed_at');
    if (Date.parse(record.observedAt) < Date.parse(decision.observedAt)) return 'observedAt.before.decision';
    const link = getExplicitDecisionReceiptLink(db, scope, record.evidenceId);
    if (link === undefined) return 'decision.link';
    if (link.receiptId === record.receiptId) return 'execution.receiptId.same';
    if (!isCanonicalIso(link.boundAt)) throw invalid('link.boundAt');
    if (Date.parse(record.observedAt) < Date.parse(link.boundAt)) return 'observedAt.before.boundAt';
    if (Date.parse(record.observedAt) > Date.parse(now)) return 'observedAt.future';
    return null;
  };

  /** 可信时钟：必须规范 UTC ISO，坏时间显式拒。 */
  const trustedNow = (): string => {
    const value = deps.now();
    if (!isCanonicalIso(value)) throw invalid('now');
    return value;
  };

  /** 写入：同连接事务内锁同域原决策 → 建候选 14 键记录 → 共用真实约束核（异 run/异 source、
   *  冻结计划判据、R1/R2 异号与真实绑定时间、时序窗）→ 14 键闭合 INSERT；唯一冲突按同源全指纹核，
   *  错域占用显式拒。 */
  const recordAuthority = (executionEventKeyInput: string): { record: NextRoundAuthorityRecord; duplicate: boolean } => {
    if (!nonEmptyText(executionEventKeyInput)) throw invalid('executionEventKey');
    requireActiveTransaction(db, 'recordNextRoundAuthority');
    const resolved: unknown = deps.resolveExecution(executionEventKeyInput);
    if (resolved === undefined) throw invalid('executionEventKey.unresolved');
    const facts = parseExecutionFacts(resolved);
    const decisionRow = firstRow(db, SELECT_DECISION_LOCK_SQL, [...scopeParams, facts.evidenceId]);
    if (decisionRow === undefined) throw notFound(`decision:missing (${facts.evidenceId})`);
    const decision = decodeDecisionRow(scope, decisionRow);
    // 独立执行事实自报的计划判据必须与冻结原决策精确一致（入账字段取原决策，此处先核事实侧）。
    if (facts.plannedRoundId !== decision.nextRoundCheck.plannedRoundId
      || facts.criterionId !== decision.nextRoundCheck.criterionId) {
      throw notEligible('plan.criterion.mismatch');
    }
    const record: NextRoundAuthorityRecord = {
      receiptId: facts.receiptId,
      evidenceId: decision.evidenceId,
      projectId: scope.projectId,
      orgId: scope.orgId,
      regionId: scope.regionId,
      target: { ...decision.target },
      knowledgeRef: { ...decision.knowledgeRef },
      runId: facts.runId,
      plannedRoundId: decision.nextRoundCheck.plannedRoundId,
      criterionId: decision.nextRoundCheck.criterionId,
      outcome: facts.outcome,
      observedAt: facts.observedAt,
      source: facts.source,
      status: 'VALID',
    };
    // R2 只认受信解析事实、不查签发表、不回填：R1/R2 异号为唯一合法口径，同号即拒（对齐 AP17P2）。
    // observedAt.future 保持 INVALID 码，其余真实约束不满足为 NOT_ELIGIBLE。
    const now = trustedNow();
    const invalidReason = liveInvalidReason(record, decision, now);
    if (invalidReason !== null) {
      if (invalidReason === 'observedAt.future') throw invalid(invalidReason);
      throw notEligible(invalidReason);
    }
    const metadata: NextRoundAuthorityMetadata = { recordedAt: now, recordedBy: deps.actorId };
    const inserted = firstRow(db, INSERT_AUTHORITY_SQL, authorityParams(record, metadata));
    if (inserted === undefined) {
      const existingRow = firstRow(db, SELECT_BY_SOURCE_SQL, [...scopeParams, record.source]);
      if (existingRow === undefined) throw conflict(`权威账唯一冲突（receipt 已被占用，含错域）：${record.receiptId}`);
      const held = decodeAuthorityRow(scope, existingRow);
      if (!sameFingerprint(held.record, record, held.metadata, metadata)) {
        throw conflict(`同源执行内容冲突：${record.source}`);
      }
      return { record: held.record, duplicate: true };
    }
    return { record, duplicate: false };
  };

  /** 撤回：仅 VALID→REVOKED；REVOKED 行冻结（不再发 UPDATE，杜绝守卫拒错），审计列不变，不可复活。 */
  const revokeAuthority = (receiptIdInput: string): { record: NextRoundAuthorityRecord; duplicate: boolean } => {
    if (!nonEmptyText(receiptIdInput)) throw invalid('receiptId');
    requireActiveTransaction(db, 'revokeNextRoundAuthority');
    const row = firstRow(db, SELECT_BY_RECEIPT_LOCK_SQL, [...scopeParams, receiptIdInput]);
    if (row === undefined) throw notFound(`authority:missing (${receiptIdInput})`);
    const held = decodeAuthorityRow(scope, row);
    if (held.record.status === 'REVOKED') return { record: held.record, duplicate: true };
    const result = db.prepare(UPDATE_REVOKE_SQL).run(...scopeParams, receiptIdInput);
    const changes = (result as { changes?: unknown }).changes;
    if (changes !== 1) throw conflict(`撤回竞态失败：${receiptIdInput}`);
    const revokedRow = firstRow(db, SELECT_BY_RECEIPT_SQL, [...scopeParams, receiptIdInput]);
    if (revokedRow === undefined) throw rowInvalid(`撤回后行缺失：${receiptIdInput}`);
    return { record: decodeAuthorityRow(scope, revokedRow).record, duplicate: false };
  };

  /** 只读动态核（与写路径共用 liveInvalidReason）：原件 ACTIVE+ADOPTED+未撤回、异 run/异 source、
   *  冻结计划判据仍一致、R1 签发关联（含真实绑定时间）仍有效且与账内 R2 异号、observedAt 不早于决策与
   *  绑定时间且不晚于可信 now；旧同号/脏行一律失效不消费，不改库不复活。 */
  const dynamicVerifyForRead = (record: NextRoundAuthorityRecord): boolean => {
    const decisionRow = firstRow(db, SELECT_DECISION_SQL, [...scopeParams, record.evidenceId]);
    if (decisionRow === undefined) return false;
    const decision = decodeDecisionRow(scope, decisionRow);
    return liveInvalidReason(record, decision, trustedNow()) === null;
  };

  /** 按 receiptId 反查（独立只读、绑定构造域）：REVOKED 原样可见绝不复活为 VALID；其余动态核失效即 undefined。 */
  const lookupReceipt = (receiptIdInput: string): NextRoundAuthorityRecord | undefined => {
    if (!nonEmptyText(receiptIdInput)) throw invalid('receiptId');
    const row = firstRow(db, SELECT_BY_RECEIPT_SQL, [...scopeParams, receiptIdInput]);
    if (row === undefined) return undefined;
    const { record } = decodeAuthorityRow(scope, row);
    if (record.status === 'REVOKED') return record;
    return dynamicVerifyForRead(record) ? record : undefined;
  };

  /** 按 evidence 读六键投影：四域内至多取 2 条，0 条或多条一律 undefined（不筛有效后择优）；
   *  REVOKED 或动态核失效一律 undefined，绝不写任何表；坏行/坏时间/库错显式上抛不吞。 */
  const getProjectionByEvidence = (evidenceIdInput: string): NextRoundAuthorityProjection | undefined => {
    if (!nonEmptyText(evidenceIdInput)) throw invalid('evidenceId');
    const rows: unknown = db.prepare(SELECT_BY_EVIDENCE_SQL).all(...scopeParams, evidenceIdInput);
    if (!Array.isArray(rows)) throw rowInvalid('查询返回行不是数组');
    if (rows.length !== 1) return undefined;
    const row: unknown = rows[0];
    if (typeof row !== 'object' || row === null || Array.isArray(row)) throw rowInvalid('查询返回行不是对象');
    const { record } = decodeAuthorityRow(scope, row as Record<string, unknown>);
    if (record.status !== 'VALID') return undefined;
    if (!dynamicVerifyForRead(record)) return undefined;
    return {
      receiptId: record.receiptId,
      evidenceId: record.evidenceId,
      plannedRoundId: record.plannedRoundId,
      criterionId: record.criterionId,
      outcome: record.outcome,
      observedAt: record.observedAt,
    };
  };

  return { recordAuthority, revokeAuthority, lookupReceipt, getProjectionByEvidence };
}
