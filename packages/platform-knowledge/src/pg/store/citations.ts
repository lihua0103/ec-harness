/** 引用与凭证域：recordCitation / citationsForRun / validationsFor / receiptsFor / validationRequest。
 *
 *  从 store.ts 的同名方法搬移（store.ts:1926-1935、2176-2180、2459-2477、2385-2388），SQL 未改
 *  语义：`INSERT OR IGNORE` → `ON CONFLICT DO NOTHING`，ORDER BY 与列名不变。body/detail 保持
 *  TEXT 原字节，读时 JSON.parse（ADR-0007 D7）；BIGINT 列用 Number 归一。
 */
import type { CitationRecord, ReceiptRecord, ValidationRequestRow } from '../../store.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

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
      tenant.orgId ?? 'default', tenant.region ?? 'default', value.runId, value.snapshotDigest, value.knowledgeId,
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
  if (tenant.orgId !== undefined) { clauses.push('org_id=?'); args.push(tenant.orgId); }
  if (tenant.region !== undefined) { clauses.push('region=?'); args.push(tenant.region); }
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

/** 某修订的全部验证证据；body 解析失败按空对象处理（与 SQLite 同口径）。 */
export function validationsFor(
  conn: PgKnowledgeConn,
  knowledgeId: string,
  revision: number,
): Array<{ id: string; digest: string; passed: boolean; scope: string }> {
  return conn.query('SELECT id, body, candidate_digest FROM knowledge_validations WHERE knowledge_id=? AND revision=?', [
    knowledgeId, revision,
  ]).map((row) => {
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(String(row.body)) as Record<string, unknown> } catch { body = {} }
    return {
      id: String(row.id),
      digest: String(row.candidate_digest),
      passed: body.passed === true,
      scope: String(body.validationScope ?? 'TOOL_REGRESSION_ONLY'),
    };
  });
}

/** 某目标的已应用回执；revision 缺省时取全部修订。 */
export function receiptsFor(conn: PgKnowledgeConn, knowledgeId: string, revision?: number): ReceiptRecord[] {
  const rows = revision === undefined
    ? conn.query('SELECT * FROM knowledge_receipts WHERE knowledge_id=? ORDER BY applied_at', [knowledgeId])
    : conn.query('SELECT * FROM knowledge_receipts WHERE knowledge_id=? AND revision=? ORDER BY applied_at', [knowledgeId, revision]);
  return rows.map(decodeReceipt);
}

/** 请求签发记录（唯一写者是中心服务；body 为 canonical 的 ValidationRequestV2）。 */
export function validationRequest(conn: PgKnowledgeConn, requestId: string): ValidationRequestRow | undefined {
  const row = conn.query('SELECT * FROM knowledge_validation_requests WHERE request_id=?', [requestId])[0];
  return row ? decodeValidationRequest(row) : undefined;
}
