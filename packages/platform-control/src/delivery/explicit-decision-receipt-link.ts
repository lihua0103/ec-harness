/** EL-09/DEC1A 签发回执与普通决策原件的唯一精确绑定（绑定/读取，纯存储适配）。
 *  - 绑定必须在调用方既有的签发事务内调用（要求连接处于活动事务：PgConnection.transactionDepth ≥ 1）；
 *    本模块不开事务、不写其它队列，禁止脱离签发围栏独立提交。
 *  - 绑定前核真实 receipt 行（delivery_final_receipts，同连接同域）：ACTIVE、同域、同物、同 run、同 sha、
 *    final 类型；再锁决策原件（ACTIVE+ADOPTED+未撤回）并逐键核对 run/物/版本/sha。
 *  - 查重/重放全部限定四域；唯一冲突用 INSERT ON CONFLICT DO NOTHING RETURNING，不在 23505 后重读。
 *  - 按 evidence 读链接时动态复核原件当前状态与撤回行。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import {
  checkedScope,
  conflict,
  decodeDecisionRow,
  decodeOutboxRow,
  exactKeys,
  EXPLICIT_DECISION_EVENT_RECORDED,
  EXPLICIT_DECISION_INVALID,
  EXPLICIT_DECISION_NOT_ELIGIBLE,
  EXPLICIT_DECISION_NOT_FOUND,
  EXPLICIT_DECISION_ROW_INVALID,
  invalid,
  isCanonicalIso,
  isPlainRecord,
  LINK_COLUMN_LIST,
  nonEmptyText,
  notEligible,
  notFound,
  OUTBOX_COLUMN_LIST,
  positiveInteger,
  resolveActorTrusted,
  rowInvalid,
  sha256Hex,
  type ExplicitDecisionScope,
} from './explicit-decision-codec.js';

export interface BindExplicitDecisionReceiptInput {
  evidenceId: string;
  receiptId: string;
  runId: string;
  artifactId: string;
  version: string;
  revision: number;
  sha256: string;
  boundAt: string;
}

export interface ExplicitDecisionReceiptLink {
  evidenceId: string;
  receiptId: string;
  tenantId: string;
  projectId: string;
  orgId: string;
  regionId: string;
  runId: string;
  artifactId: string;
  version: string;
  revision: number;
  sha256: string;
  boundBy: string;
  boundAt: string;
}

const BIND_INPUT_REQUIRED = [
  'evidenceId', 'receiptId', 'runId', 'artifactId', 'version', 'revision', 'sha256', 'boundAt',
] as const;

const placeholders = (columns: readonly string[]): string => columns.map(() => '?').join(',');
const DECISION_COLUMNS = `evidence_id, idempotency_key, tenant_id, project_id, org_id, region_id, actor_id, role_id,
  run_id, scenario_id, schema_version, target_object_type, target_business_object_id, target_version,
  target_revision, target_sha256, target_visit_id, target_form_id, target_field_name, knowledge_entry_id,
  knowledge_revision, knowledge_content_digest, knowledge_scope, decision, reason_code, rationale,
  next_round_planned_round_id, next_round_criterion_id, next_round_status, usage_events, correction_id,
  retracts_evidence_id, observed_at, source_event_id, state`.split(',').map((column) => column.trim()).join(', ');

const SELECT_DECISION_LOCK_SQL = `SELECT ${DECISION_COLUMNS} FROM explicit_decisions WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND evidence_id=? FOR UPDATE`;
const SELECT_DECISION_SQL = `SELECT ${DECISION_COLUMNS} FROM explicit_decisions WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND evidence_id=?`;
const EXISTS_RETRACTION_SQL = `SELECT 1 AS present FROM explicit_decisions WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND retracts_evidence_id=? AND state='RETRACTED'`;
const SELECT_FINAL_RECEIPT_SQL = 'SELECT receipt_id, tenant_id, project_id, artifact_id, revision, state, producer_run_id, artifact_sha256, created_at, payload FROM delivery_final_receipts WHERE receipt_id=? AND tenant_id=? AND project_id=?';
const SELECT_RECORDED_OUTBOX_SQL = `SELECT ${OUTBOX_COLUMN_LIST.join(', ')} FROM explicit_decision_outbox WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND evidence_id=? AND event_type=?`;
const INSERT_LINK_SQL = `INSERT INTO explicit_decision_receipt_links(${LINK_COLUMN_LIST.join(', ')}) VALUES(${placeholders(LINK_COLUMN_LIST)}) ON CONFLICT DO NOTHING RETURNING evidence_id`;
const SELECT_LINK_BY_EVIDENCE_SQL = `SELECT ${LINK_COLUMN_LIST.join(', ')} FROM explicit_decision_receipt_links WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND evidence_id=?`;
const SELECT_LINK_BY_RECEIPT_SQL = `SELECT ${LINK_COLUMN_LIST.join(', ')} FROM explicit_decision_receipt_links WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND receipt_id=?`;

/** 事务保护：要求调用方已开启事务（PgConnection.transactionDepth，见 pg-connection.ts:245）。 */
export const requireActiveTransaction = (db: PgConnection, operation: string): void => {
  const depth = (db as unknown as { transactionDepth?: unknown }).transactionDepth;
  if (typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < 1) {
    throw invalid(`transaction:required (${operation})`);
  }
};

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

const decodeLinkRow = (scope: ExplicitDecisionScope, row: Record<string, unknown>): ExplicitDecisionReceiptLink => {
  try {
    if (!isPlainRecord(row)) throw rowInvalid('绑定行不是对象');
    if (row.tenant_id !== scope.tenantId || row.project_id !== scope.projectId
      || row.org_id !== scope.orgId || row.region_id !== scope.regionId) {
      throw rowInvalid('绑定行作用域与查询不一致');
    }
    const revision = rowInteger(row.artifact_revision, 'artifact_revision');
    if (!positiveInteger(revision)) throw rowInvalid('绑定行 artifact_revision 非法');
    const sha = rowText(row.artifact_sha256, 'artifact_sha256');
    if (!/^[a-f0-9]{64}$/.test(sha)) throw rowInvalid('绑定行 artifact_sha256 非规范摘要');
    const boundAt = rowText(row.bound_at, 'bound_at');
    if (!isCanonicalIso(boundAt)) throw rowInvalid('绑定行 bound_at 非规范时刻');
    const link: ExplicitDecisionReceiptLink = {
      evidenceId: rowText(row.evidence_id, 'evidence_id'),
      receiptId: rowText(row.receipt_id, 'receipt_id'),
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      orgId: scope.orgId,
      regionId: scope.regionId,
      runId: rowText(row.run_id, 'run_id'),
      artifactId: rowText(row.artifact_id, 'artifact_id'),
      version: rowText(row.artifact_version, 'artifact_version'),
      revision,
      sha256: sha,
      boundBy: rowText(row.bound_by, 'bound_by'),
      boundAt,
    };
    if (link.evidenceId.trim() === '' || link.receiptId.trim() === '' || link.runId.trim() === ''
      || link.artifactId.trim() === '' || link.version.trim() === '' || link.boundBy.trim() === '') {
      throw rowInvalid('绑定行关键列为空');
    }
    return link;
  } catch (error) {
    if (error instanceof PlatformError && error.code === EXPLICIT_DECISION_ROW_INVALID) throw error;
    throw rowInvalid(`绑定行口径不符：${error instanceof Error ? error.message : String(error)}`);
  }
};

const payloadRecordOf = (raw: unknown): Record<string, unknown> | undefined => {
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/** 回执流水号（BIGINT 回读可能为字符串）：正整数才合法。 */
const receiptRevisionOf = (value: unknown): number | undefined => {
  if (typeof value === 'number' && positiveInteger(value)) return value;
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) {
    const revision = Number(value);
    if (positiveInteger(revision)) return revision;
  }
  return undefined;
};

const verifyRealReceipt = (
  scope: ExplicitDecisionScope,
  parsed: {
    evidenceId: string; receiptId: string; runId: string; artifactId: string;
    version: string; revision: number; sha256: string; boundAt: string;
  },
  db: PgConnection,
): string => {
  const row = firstRow(db, SELECT_FINAL_RECEIPT_SQL, [parsed.receiptId, scope.tenantId, scope.projectId]);
  if (row === undefined) throw notFound(`receipt:missing (${parsed.receiptId})`);
  if (row.receipt_id !== parsed.receiptId || row.tenant_id !== scope.tenantId || row.project_id !== scope.projectId) {
    throw notEligible('receipt.identity');
  }
  if (row.state !== 'ACTIVE') throw notEligible('receipt.state');
  if (row.artifact_id !== parsed.artifactId) throw notEligible('receipt.artifactId');
  if (String(row.producer_run_id) !== parsed.runId) throw notEligible('receipt.runId');
  if (String(row.artifact_sha256).toLowerCase() !== parsed.sha256) throw notEligible('receipt.sha256');
  const payload = payloadRecordOf(row.payload);
  if (payload === undefined) throw notEligible('receipt.payload');
  const artifact = payload.artifact;
  const scopeObj = payload.scope;
  const identity = payload.identity;
  if (!isPlainRecord(artifact) || !isPlainRecord(scopeObj) || !isPlainRecord(identity)) throw notEligible('receipt.payload.shape');
  if (payload.receiptId !== parsed.receiptId || payload.receiptType !== 'final' || payload.state !== 'ACTIVE') {
    throw notEligible('receipt.payload.identity');
  }
  if (payload.artifactId !== parsed.artifactId || payload.producerRunId !== parsed.runId) throw notEligible('receipt.payload.target');
  if (typeof artifact.sha256 !== 'string' || artifact.sha256.toLowerCase() !== parsed.sha256) throw notEligible('receipt.payload.sha256');
  if (scopeObj.projectId !== scope.projectId || scopeObj.orgId !== scope.orgId || scopeObj.regionId !== scope.regionId) {
    throw notEligible('receipt.payload.domain');
  }
  if (identity.tenantId !== scope.tenantId || identity.projectId !== scope.projectId || identity.artifactId !== parsed.artifactId) {
    throw notEligible('receipt.payload.scope');
  }
  // 真实签发合同：SQL revision 列、payload 顶层 revision、payload.identity.revision 为同一正整数流水；
  // 它与审定制品修订（decision.target.revision）、知识修订各自独立，不得硬等同。
  const receiptRevision = receiptRevisionOf(row.revision);
  if (receiptRevision === undefined) throw notEligible('receipt.revision');
  const payloadRevision = payload.revision;
  if (!positiveInteger(payloadRevision)) throw notEligible('receipt.payload.revision');
  const identityRevision = identity.revision;
  if (!positiveInteger(identityRevision)) throw notEligible('receipt.payload.identity.revision');
  if (payloadRevision !== receiptRevision || identityRevision !== receiptRevision) {
    throw notEligible('receipt.revision');
  }
  // 可信签发时刻：SQL created_at 必须与 payload.createdAt 一致，入参 boundAt 只能是该时刻（拒伪造）。
  const issuedAt = row.created_at;
  if (typeof issuedAt !== 'string' || !isCanonicalIso(issuedAt)) throw notEligible('receipt.createdAt');
  if (payload.createdAt !== issuedAt) throw notEligible('receipt.payload.createdAt');
  if (parsed.boundAt !== issuedAt) throw invalid('boundAt.issuedAt');
  return issuedAt;
};

/** DEC1B2：三入口（首签/重放/读取）共用的记录时序校验——决策 observedAt 不得晚于真实签发时刻
 *  （同毫秒允许）；同域 recorded outbox 是服务端入账时刻（trusted.now）唯一可信来源，必须存在、
 *  事件型别正确且入账时刻不晚于签发时刻（缺失/迟到/错型一律拒，客户端 observedAt 不可替代）。
 *  只读查询不筛 state：已 ACK（DELIVERED）仍可读；不写任何表。 */
const verifyRecordedOutboxTiming = (
  db: PgConnection,
  scope: ExplicitDecisionScope,
  scopeParams: readonly string[],
  evidenceId: string,
  issuedAt: string,
  observedAt: string,
): void => {
  if (Date.parse(issuedAt) < Date.parse(observedAt)) throw invalid('boundAt.before');
  const outboxRow = firstRow(db, SELECT_RECORDED_OUTBOX_SQL, [
    ...scopeParams, evidenceId, EXPLICIT_DECISION_EVENT_RECORDED,
  ]);
  if (outboxRow === undefined) throw notEligible('decision.outbox.missing');
  const recorded = decodeOutboxRow(scope, outboxRow);
  if (recorded.eventType !== EXPLICIT_DECISION_EVENT_RECORDED) throw notEligible('decision.outbox.eventType');
  if (Date.parse(recorded.createdAt) > Date.parse(issuedAt)) throw notEligible('decision.outbox.createdAt');
};

/** 在签发同一连接同一事务内绑定回执与决策原件（issue 之后、提交之前调用）。 */
export function bindExplicitDecisionReceipt(
  db: PgConnection,
  scopeInput: unknown,
  input: unknown,
  trustedInput: unknown,
): { link: ExplicitDecisionReceiptLink; duplicate: boolean } {
  requireActiveTransaction(db, 'bindReceipt');
  const scope = checkedScope(scopeInput);
  const trusted = resolveActorTrusted(trustedInput);
  if (!isPlainRecord(input)) throw invalid('input');
  if (!exactKeys(input, BIND_INPUT_REQUIRED)) throw invalid('input.keys');
  const evidenceId = input.evidenceId;
  if (!nonEmptyText(evidenceId)) throw invalid('evidenceId');
  const receiptId = input.receiptId;
  if (!nonEmptyText(receiptId)) throw invalid('receiptId');
  const runId = input.runId;
  if (!nonEmptyText(runId)) throw invalid('runId');
  const artifactId = input.artifactId;
  if (!nonEmptyText(artifactId)) throw invalid('artifactId');
  const version = input.version;
  if (!nonEmptyText(version)) throw invalid('version');
  const revision = input.revision;
  if (!positiveInteger(revision)) throw invalid('revision');
  const sha256 = input.sha256;
  if (!sha256Hex(sha256)) throw invalid('sha256');
  const boundAt = input.boundAt;
  if (!isCanonicalIso(boundAt)) throw invalid('boundAt');
  const parsed = {
    evidenceId,
    receiptId,
    runId,
    artifactId,
    version,
    revision,
    sha256: sha256.toLowerCase(),
    boundAt,
  };

  const issuedAt = verifyRealReceipt(scope, parsed, db);

  const scopeParams = [scope.tenantId, scope.projectId, scope.orgId, scope.regionId];
  const decisionRow = firstRow(db, SELECT_DECISION_LOCK_SQL, [...scopeParams, parsed.evidenceId]);
  if (decisionRow === undefined) throw notFound(`decision:missing (${parsed.evidenceId})`);
  const decision = decodeDecisionRow(scope, decisionRow);
  if (decision.state !== 'ACTIVE') throw notEligible('decision.state');
  if (decision.decision !== 'ADOPTED') throw notEligible('decision.value');
  if (firstRow(db, EXISTS_RETRACTION_SQL, [...scopeParams, parsed.evidenceId]) !== undefined) {
    throw notEligible('decision.retracted');
  }
  if (decision.runId !== parsed.runId) throw notEligible('runId');
  if (decision.target.businessObjectId !== parsed.artifactId) throw notEligible('artifactId');
  if (decision.target.version !== parsed.version) throw notEligible('version');
  if (decision.target.revision !== parsed.revision) throw notEligible('revision');
  if (decision.target.sha256 !== parsed.sha256) throw notEligible('sha256');
  verifyRecordedOutboxTiming(db, scope, scopeParams, parsed.evidenceId, issuedAt, decision.observedAt);

  const byReceiptRow = firstRow(db, SELECT_LINK_BY_RECEIPT_SQL, [...scopeParams, parsed.receiptId]);
  if (byReceiptRow !== undefined) {
    if (byReceiptRow.evidence_id !== parsed.evidenceId) throw conflict(`receipt 已绑定其他 evidence：${parsed.receiptId}`);
    const existing = decodeLinkRow(scope, byReceiptRow);
    if (existing.runId !== parsed.runId || existing.artifactId !== parsed.artifactId
      || existing.version !== parsed.version || existing.revision !== parsed.revision
      || existing.sha256 !== parsed.sha256 || existing.boundAt !== issuedAt) {
      throw conflict(`receipt 重放绑定不一致：${parsed.receiptId}`);
    }
    return { link: existing, duplicate: true };
  }
  if (firstRow(db, SELECT_LINK_BY_EVIDENCE_SQL, [...scopeParams, parsed.evidenceId]) !== undefined) {
    throw conflict(`evidence 已绑定其他 receipt：${parsed.evidenceId}`);
  }
  const link: ExplicitDecisionReceiptLink = {
    evidenceId: parsed.evidenceId,
    receiptId: parsed.receiptId,
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    orgId: scope.orgId,
    regionId: scope.regionId,
    runId: parsed.runId,
    artifactId: parsed.artifactId,
    version: parsed.version,
    revision: parsed.revision,
    sha256: parsed.sha256,
    boundBy: trusted.actorId,
    boundAt: issuedAt,
  };
  const inserted = firstRow(db, INSERT_LINK_SQL, [
    link.evidenceId, link.receiptId, link.tenantId, link.projectId, link.orgId, link.regionId, link.runId,
    link.artifactId, link.version, link.revision, link.sha256, link.boundBy, link.boundAt,
  ]);
  if (inserted === undefined) throw conflict(`签发绑定唯一冲突：${parsed.evidenceId}`);
  return { link, duplicate: false };
}

/** 按 evidence 读绑定：与首签同口径动态复核——事务内锁决策原件（FOR UPDATE），事务外兼容只读无锁、
 *  失效返回 undefined；只读核回执仍真实有效、动态撤回、决策目标与链接逐键一致，并共用 recorded
 *  outbox 与 observedAt≤真实签发时刻时序（缺/迟到/错型/倒挂返回 undefined；坏行与存储错误显式抛出）。
 *  已撤回/非 ADOPTED/已撤回回执均返回 undefined。绝不写链接。 */
export function getExplicitDecisionReceiptLink(
  db: PgConnection,
  scopeInput: unknown,
  evidenceIdInput: unknown,
): ExplicitDecisionReceiptLink | undefined {
  const scope = checkedScope(scopeInput);
  if (!nonEmptyText(evidenceIdInput)) throw invalid('evidenceId');
  const scopeParams = [scope.tenantId, scope.projectId, scope.orgId, scope.regionId];
  const linkRow = firstRow(db, SELECT_LINK_BY_EVIDENCE_SQL, [...scopeParams, evidenceIdInput]);
  if (linkRow === undefined) return undefined;
  const link = decodeLinkRow(scope, linkRow);
  // 顺序与首签一致：先只读核回执真实有效（verifyRealReceipt），再锁决策原件并核状态/撤回/目标。
  let issuedAt: string;
  try {
    issuedAt = verifyRealReceipt(scope, {
      evidenceId: link.evidenceId,
      receiptId: link.receiptId,
      runId: link.runId,
      artifactId: link.artifactId,
      version: link.version,
      revision: link.revision,
      sha256: link.sha256,
      boundAt: link.boundAt,
    }, db);
  } catch (error) {
    if (error instanceof PlatformError
      && (error.code === EXPLICIT_DECISION_NOT_ELIGIBLE || error.code === EXPLICIT_DECISION_NOT_FOUND)) {
      return undefined;
    }
    throw error;
  }
  const depth = (db as unknown as { transactionDepth?: unknown }).transactionDepth;
  const inTransaction = typeof depth === 'number' && Number.isSafeInteger(depth) && depth >= 1;
  const decisionRow = firstRow(
    db,
    inTransaction ? SELECT_DECISION_LOCK_SQL : SELECT_DECISION_SQL,
    [...scopeParams, evidenceIdInput],
  );
  if (decisionRow === undefined) return undefined;
  const decision = decodeDecisionRow(scope, decisionRow);
  if (decision.state !== 'ACTIVE' || decision.decision !== 'ADOPTED') return undefined;
  if (firstRow(db, EXISTS_RETRACTION_SQL, [...scopeParams, evidenceIdInput]) !== undefined) return undefined;
  if (decision.runId !== link.runId || decision.target.businessObjectId !== link.artifactId
    || decision.target.version !== link.version || decision.target.revision !== link.revision
    || decision.target.sha256 !== link.sha256) {
    return undefined;
  }
  // DEC1B2：与首签/重放共用 recorded outbox 与 observedAt≤真实签发时刻校验；缺失/迟到/错型/倒挂
  // 按受控失效返回 undefined（事务外只读无锁同样成立），坏行与存储异常原样上抛不吞错。
  try {
    verifyRecordedOutboxTiming(db, scope, scopeParams, evidenceIdInput, issuedAt, decision.observedAt);
  } catch (error) {
    if (error instanceof PlatformError
      && (error.code === EXPLICIT_DECISION_NOT_ELIGIBLE || error.code === EXPLICIT_DECISION_INVALID)) {
      return undefined;
    }
    throw error;
  }
  return link;
}

/** 重放只核（只读、不得插链接）：要求同事务，先只读核回执真实有效、再锁决策原件核 ACTIVE+ADOPTED+
 *  未撤回且与回执同 run/物/版/sha，最后只核既有链接原挂同证据同回执同绑定内容（缺挂/异挂/改挂一律拒）。 */
export function verifyExplicitDecisionReceiptLinkReplay(
  db: PgConnection,
  scopeInput: unknown,
  input: unknown,
): ExplicitDecisionReceiptLink {
  requireActiveTransaction(db, 'verifyReplayLink');
  const scope = checkedScope(scopeInput);
  if (!isPlainRecord(input)) throw invalid('input');
  if (!exactKeys(input, BIND_INPUT_REQUIRED)) throw invalid('input.keys');
  const evidenceId = input.evidenceId;
  if (!nonEmptyText(evidenceId)) throw invalid('evidenceId');
  const receiptId = input.receiptId;
  if (!nonEmptyText(receiptId)) throw invalid('receiptId');
  const runId = input.runId;
  if (!nonEmptyText(runId)) throw invalid('runId');
  const artifactId = input.artifactId;
  if (!nonEmptyText(artifactId)) throw invalid('artifactId');
  const version = input.version;
  if (!nonEmptyText(version)) throw invalid('version');
  const revision = input.revision;
  if (!positiveInteger(revision)) throw invalid('revision');
  const rawSha = input.sha256;
  if (!sha256Hex(rawSha)) throw invalid('sha256');
  const boundAt = input.boundAt;
  if (!isCanonicalIso(boundAt)) throw invalid('boundAt');
  const parsed = {
    evidenceId,
    receiptId,
    runId,
    artifactId,
    version,
    revision,
    sha256: rawSha.toLowerCase(),
    boundAt,
  };
  const issuedAt = verifyRealReceipt(scope, parsed, db);
  const scopeParams = [scope.tenantId, scope.projectId, scope.orgId, scope.regionId];
  const decisionRow = firstRow(db, SELECT_DECISION_LOCK_SQL, [...scopeParams, parsed.evidenceId]);
  if (decisionRow === undefined) throw notFound(`decision:missing (${parsed.evidenceId})`);
  const decision = decodeDecisionRow(scope, decisionRow);
  if (decision.state !== 'ACTIVE') throw notEligible('decision.state');
  if (decision.decision !== 'ADOPTED') throw notEligible('decision.value');
  if (firstRow(db, EXISTS_RETRACTION_SQL, [...scopeParams, parsed.evidenceId]) !== undefined) {
    throw notEligible('decision.retracted');
  }
  if (decision.runId !== parsed.runId) throw notEligible('runId');
  if (decision.target.businessObjectId !== parsed.artifactId) throw notEligible('artifactId');
  if (decision.target.version !== parsed.version) throw notEligible('version');
  if (decision.target.revision !== parsed.revision) throw notEligible('revision');
  if (decision.target.sha256 !== parsed.sha256) throw notEligible('sha256');
  // DEC1B2：与首签共用 recorded outbox 与 observedAt≤真实签发时刻校验（缺/迟到/错型拒）。
  verifyRecordedOutboxTiming(db, scope, scopeParams, parsed.evidenceId, issuedAt, decision.observedAt);
  // 原挂只核：不得补挂、改挂，不调用任何可插入 bind。
  const byReceiptRow = firstRow(db, SELECT_LINK_BY_RECEIPT_SQL, [...scopeParams, parsed.receiptId]);
  if (byReceiptRow === undefined) throw conflict(`replay:link-missing (${parsed.receiptId})`);
  if (byReceiptRow.evidence_id !== parsed.evidenceId) throw conflict(`receipt 已绑定其他 evidence：${parsed.receiptId}`);
  const existing = decodeLinkRow(scope, byReceiptRow);
  if (existing.runId !== parsed.runId || existing.artifactId !== parsed.artifactId
    || existing.version !== parsed.version || existing.revision !== parsed.revision
    || existing.sha256 !== parsed.sha256 || existing.boundAt !== issuedAt) {
    throw conflict(`receipt 重放绑定不一致：${parsed.receiptId}`);
  }
  const byEvidenceRow = firstRow(db, SELECT_LINK_BY_EVIDENCE_SQL, [...scopeParams, parsed.evidenceId]);
  if (byEvidenceRow === undefined || byEvidenceRow.receipt_id !== parsed.receiptId) {
    throw conflict(`evidence 已绑定其他 receipt：${parsed.evidenceId}`);
  }
  return existing;
}
