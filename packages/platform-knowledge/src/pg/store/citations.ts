/** 引用与凭证域：recordCitation / citationsForRun / validationsFor / receiptsFor / validationRequest。
 *
 *  从 store.ts 的同名方法搬移（store.ts:1926-1935、2176-2180、2459-2477、2385-2388），SQL 未改
 *  语义：`INSERT OR IGNORE` → `ON CONFLICT DO NOTHING`，ORDER BY 与列名不变。body/detail 保持
 *  TEXT 原字节，读时 JSON.parse（ADR-0007 D7）；BIGINT 列用 Number 归一。
 */
import { validationBinding, type ValidationEvidence } from '../../read-facts/citation-facts.js';
import { canonical, digest } from '../../schema.js';
import type { KnowledgeRecord } from '../../schema.js';
import type { CitationRecord, ReceiptPermissionRow, ReceiptRecord, ValidationRequestRow } from '../../store.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';
import { normalizeTenantKey } from './tenant.js';

/** K-08：验证证据/回执读取按修订表租户命名空间校验（EXISTS），跨租户同 id+revision 不得复用证据。 */
function revisionTenantClause(alias: string, tenant: { orgId: string; region: string }): string {
  return `AND EXISTS (SELECT 1 FROM knowledge_revisions kr WHERE kr.id=${alias}.knowledge_id AND kr.revision=${alias}.revision AND COALESCE(kr.org_id,'')=? AND COALESCE(kr.region,'')=?)`;
}

function decodeReceipt(row: PgRow): ReceiptRecord {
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

function decodeValidationRequest(row: PgRow): ValidationRequestRow {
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

/** 引用台账：同一 (tenant, Run, 修订, digest) 的引用幂等。v19（STG-08）：主键前置 org_id。 */
export function recordCitation(
  conn: PgKnowledgeConn,
  value: CitationRecord,
  tenant: { orgId?: string; region?: string } = {},
): 'new' | 'existing' {
  const changes = conn.execute(
    'INSERT INTO knowledge_citations(org_id,region,run_id,snapshot_digest,knowledge_id,revision,digest,cited_by,cited_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',
    [
      normalizeTenantKey(tenant.orgId), normalizeTenantKey(tenant.region), value.runId, value.snapshotDigest, value.knowledgeId,
      value.revision, value.contentDigest, value.citedBy, value.citedAt,
    ],
  );
  return changes ? 'new' : 'existing';
}

export function citationsForRun(
  conn: PgKnowledgeConn,
  runId: string,
  tenant: { orgId?: string; region?: string } = {},
): CitationRecord[] {
  const clauses = ['run_id=?'];
  const args: unknown[] = [runId];
  // K-13：读取侧与写入侧共用 normalizeTenantKey，'' 旧口径不再与 'default' 落库口径分叉。
  if (tenant.orgId !== undefined) { clauses.push('org_id=?'); args.push(normalizeTenantKey(tenant.orgId)); }
  if (tenant.region !== undefined) { clauses.push('region=?'); args.push(normalizeTenantKey(tenant.region)); }
  return conn.query(`SELECT * FROM knowledge_citations WHERE ${clauses.join(' AND ')} ORDER BY knowledge_id,revision`, args).map((row) => ({
    runId: String(row.run_id),
    snapshotDigest: String(row.snapshot_digest),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    contentDigest: String(row.digest),
    citedBy: String(row.cited_by),
    citedAt: String(row.cited_at),
  }));
}

/** V-02 验证回执落库（store.ts validation 同契约；body 存 canonical 原字节，读侧 validationsFor 解析）。 */
export function validation(
  conn: PgKnowledgeConn,
  id: string,
  record: KnowledgeRecord,
  body: unknown,
): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('KNOWLEDGE_VALIDATION_INVALID');
  const evidence = { recordedAt: new Date().toISOString(), ...body, reviewBinding: validationBinding(record) };
  conn.execute(
    'INSERT INTO knowledge_validations(id,knowledge_id,revision,candidate_digest,body) VALUES(?,?,?,?,?)',
    [id, record.knowledgeId, record.revision, record.contentDigest, canonical(evidence)],
  );
}

/** 某修订的全部验证证据；body 解析失败按空对象处理（与 SQLite 同口径）。
 *  K-08：带命名空间时按修订表租户校验（EXISTS），跨租户同 id+revision 不复用证据；
 *  未提供时保持旧全局口径（仅无租户上下文的系统调用方使用）。 */
export function validationsFor(
  conn: PgKnowledgeConn,
  knowledgeId: string,
  revision: number,
  namespace?: { orgId: string; region: string },
): ValidationEvidence[] {
  const tenantClause = namespace ? revisionTenantClause('v', namespace) : '';
  const tenantArgs = namespace ? [namespace.orgId, namespace.region] : [];
  return conn.query(`SELECT v.id, v.body, v.candidate_digest, r.applied_at
    FROM knowledge_validations v LEFT JOIN knowledge_receipts r ON r.receipt_digest=v.id
    AND r.knowledge_id=v.knowledge_id AND r.revision=v.revision
    WHERE v.knowledge_id=? AND v.revision=? ${tenantClause} ORDER BY v.id`, [
    knowledgeId, revision, ...tenantArgs,
  ]).map((row) => {
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(String(row.body)) as Record<string, unknown> } catch { body = {} }
    if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
    const recordedAt = body.recordedAt ?? row.applied_at ?? body.finishedAt;
    const crossProcess = body.source === 'cross-process' || row.applied_at != null;
    const binding = typeof body.reviewBinding === 'string' ? body.reviewBinding : '';
    const consistent = (body.candidateDigest === undefined || body.candidateDigest === row.candidate_digest)
      && (body.candidateId === undefined || body.candidateId === knowledgeId)
      && (body.revision === undefined || body.revision === revision)
      && (body.source === undefined || body.source === 'in-process' || body.source === 'cross-process');
    const expiresAt = body.expiresAt ?? body.validUntil;
    return {
      ...(recordedAt !== undefined ? { recordedAt: String(recordedAt) } : {}),
      ...(expiresAt !== undefined ? { expiresAt: String(expiresAt) } : {}),
      id: String(row.id),
      digest: String(row.candidate_digest),
      binding: consistent ? binding : '',
      passed: body.passed === true && consistent,
      source: crossProcess ? 'cross-process' : 'in-process',
      receiptDigest: crossProcess ? String(row.id) : digest({ id: String(row.id), body }),
      ...(typeof body.requestId === 'string' ? { requestId: body.requestId } : {}),
      ...(typeof body.requestDigest === 'string' ? { requestDigest: body.requestDigest } : {}),
      ...(typeof body.executorId === 'string' ? { executorId: body.executorId } : {}),
      ...(typeof body.executionEpoch === 'number' ? { executionEpoch: body.executionEpoch } : {}),
      ...(typeof body.revalidationRequestId === 'string' ? { revalidationRequestId: body.revalidationRequestId } : {}),
      ...(typeof body.permissionId === 'string' ? { permissionId: body.permissionId } : {}),
      ...(body.finishedAt !== undefined ? { finishedAt: String(body.finishedAt) } : {}),
      scope: String(body.validationScope ?? ''),
    };
  });
}

/** 某目标的已应用回执；revision 缺省时取全部修订。
 *  K-08：带命名空间时按修订表租户校验（EXISTS），跨租户同 id 不复用回执。 */
export function receiptsFor(
  conn: PgKnowledgeConn,
  knowledgeId: string,
  revision?: number,
  namespace?: { orgId: string; region: string },
): ReceiptRecord[] {
  const tenantClause = namespace ? revisionTenantClause('k', namespace) : '';
  const tenantArgs = namespace ? [namespace.orgId, namespace.region] : [];
  const rows = revision === undefined
    ? conn.query(`SELECT * FROM knowledge_receipts k WHERE k.knowledge_id=? ${tenantClause} ORDER BY k.applied_at`, [knowledgeId, ...tenantArgs])
    : conn.query(`SELECT * FROM knowledge_receipts k WHERE k.knowledge_id=? AND k.revision=? ${tenantClause} ORDER BY k.applied_at`, [knowledgeId, revision, ...tenantArgs]);
  return rows.map(decodeReceipt);
}

/** 请求签发记录（唯一写者是中心服务；body 为 canonical 的 ValidationRequestV2）。 */
export function validationRequest(conn: PgKnowledgeConn, requestId: string): ValidationRequestRow | undefined {
  const row = conn.query('SELECT * FROM knowledge_validation_requests WHERE request_id=?', [requestId])[0];
  return row ? decodeValidationRequest(row) : undefined;
}

/** V-01 请求签发写入（store.ts validationRequestInsert 同契约）；幂等键唯一索引 kvrq_idempotency 兜底并发。 */
export function validationRequestInsert(conn: PgKnowledgeConn, value: ValidationRequestRow): void {
  conn.execute(
    'INSERT INTO knowledge_validation_requests(request_id,idempotency_key,plugin_id,org_id,region,project_id,knowledge_id,revision,candidate_digest,validator_id,validator_version,validator_digest,case_set_digest,execution_epoch,issued_at,body) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      value.requestId, value.idempotencyKey, value.pluginId, value.orgId, value.region, value.projectId ?? null,
      value.knowledgeId, value.revision, value.candidateDigest, value.validatorId, value.validatorVersion,
      value.validatorDigest, value.caseSetDigest, value.executionEpoch, value.issuedAt, canonical(value.body),
    ],
  );
}

export function validationRequestByKey(conn: PgKnowledgeConn, idempotencyKey: string): ValidationRequestRow | undefined {
  const row = conn.query('SELECT * FROM knowledge_validation_requests WHERE idempotency_key=?', [idempotencyKey])[0];
  return row ? decodeValidationRequest(row) : undefined;
}

/** 一次性回执权限：服务端签发、绑定请求与执行实例；consume 只成功一次（UPDATE ... WHERE consumed_by IS NULL）。 */
export function receiptPermissionInsert(conn: PgKnowledgeConn, value: ReceiptPermissionRow): void {
  conn.execute(
    'INSERT INTO knowledge_receipt_permissions(permission_id,request_id,issued_to,execution_epoch,nonce,issued_at,expires_at) VALUES(?,?,?,?,?,?,?)',
    [value.permissionId, value.requestId, value.issuedTo, value.executionEpoch, value.nonce, value.issuedAt, value.expiresAt],
  );
}

function decodeReceiptPermission(row: PgRow): ReceiptPermissionRow {
  return {
    permissionId: String(row.permission_id),
    requestId: String(row.request_id),
    issuedTo: String(row.issued_to),
    executionEpoch: Number(row.execution_epoch),
    nonce: String(row.nonce),
    issuedAt: String(row.issued_at),
    expiresAt: String(row.expires_at),
    ...(row.consumed_by !== null && row.consumed_by !== undefined ? { consumedBy: String(row.consumed_by) } : {}),
    ...(row.consumed_at !== null && row.consumed_at !== undefined ? { consumedAt: String(row.consumed_at) } : {}),
  };
}

export function receiptPermission(conn: PgKnowledgeConn, permissionId: string): ReceiptPermissionRow | undefined {
  const row = conn.query('SELECT * FROM knowledge_receipt_permissions WHERE permission_id=?', [permissionId])[0];
  return row ? decodeReceiptPermission(row) : undefined;
}

/** 按请求+执行代读回许可（store.ts receiptPermissionByRequest 同契约）：V-02 重复投递的定位入口。 */
export function receiptPermissionByRequest(conn: PgKnowledgeConn, requestId: string, executionEpoch: number): ReceiptPermissionRow | undefined {
  const row = conn.query('SELECT * FROM knowledge_receipt_permissions WHERE request_id=? AND execution_epoch=?', [requestId, executionEpoch])[0];
  return row ? decodeReceiptPermission(row) : undefined;
}

export function consumeReceiptPermission(conn: PgKnowledgeConn, permissionId: string, receiptDigestValue: string, at: string): boolean {
  return (
    conn.execute(
      'UPDATE knowledge_receipt_permissions SET consumed_by=?,consumed_at=? WHERE permission_id=? AND consumed_by IS NULL',
      [receiptDigestValue, at, permissionId],
    ) === 1
  );
}

/** 已应用回执读回：同一回执摘要重复投递幂等返回原结局；同请求第二份回执拒绝（V-02 CAS 前置）。 */
export function receiptByDigest(conn: PgKnowledgeConn, receiptDigestValue: string): ReceiptRecord | undefined {
  const row = conn.query('SELECT * FROM knowledge_receipts WHERE receipt_digest=?', [receiptDigestValue])[0];
  return row ? decodeReceipt(row) : undefined;
}

export function receiptByRequest(conn: PgKnowledgeConn, requestId: string): ReceiptRecord | undefined {
  const row = conn.query('SELECT * FROM knowledge_receipts WHERE request_id=?', [requestId])[0];
  return row ? decodeReceipt(row) : undefined;
}

export function recordReceipt(conn: PgKnowledgeConn, value: ReceiptRecord): void {
  conn.execute(
    'INSERT INTO knowledge_receipts(receipt_digest,request_id,plugin_id,knowledge_id,revision,executor_id,outcome,validation_scope,detail,applied_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    [
      value.receiptDigest, value.requestId, value.pluginId, value.knowledgeId, value.revision,
      value.executorId, value.outcome, value.validationScope, canonical(value.detail), value.appliedAt,
    ],
  );
}
