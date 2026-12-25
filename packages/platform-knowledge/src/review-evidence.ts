import { CLINICAL_REVIEW_REQUIRED, reviewSource } from './learning/clinical-review.js';
import type { KnowledgeStore, ReceiptRecord } from './store.js';
import { digest, type KnowledgeRecord } from './schema.js';
import { belongsToRevision, type ValidationEvidence } from './read-facts/citation-facts.js';
import { requestDigest, type ValidationRequestV2 } from './validation-protocol.js';

export interface ReviewEvidence {
  outcome: 'PASSED' | 'FAILED' | 'UNKNOWN' | 'STALE';
  scope?: string;
  source?: 'in-process' | 'cross-process';
  requestId?: string;
  candidateDigest?: string;
  receiptDigest?: string;
  recordedAt?: string;
  expiresAt?: string;
}

/** 只向复核人披露与本租户、修订、摘要及验证执行者一致的回执。V1 可展示但无中心请求不能放行。 */
function receiptMatches(receipt: ReceiptRecord, row: ValidationEvidence, record: KnowledgeRecord): boolean {
  return row.source === 'cross-process' && receipt.receiptDigest === row.id && receipt.requestId === row.requestId
    && receipt.knowledgeId === record.knowledgeId && receipt.revision === record.revision
    && receipt.pluginId === record.pluginId && receipt.executorId === row.executorId
    && receipt.validationScope === row.scope;
}

/** V2：服务端签发请求、指定执行者、消费的权限和实际应用的回执必须同源。 */
function applied(store: KnowledgeStore, record: KnowledgeRecord, row: ValidationEvidence, receipt: ReceiptRecord, now: number): boolean {
  if (!row.requestId || !row.permissionId || !row.requestDigest ||
      (receipt.outcome !== 'ACTIVATED' &&
        (receipt.outcome !== CLINICAL_REVIEW_REQUIRED || !reviewSource(store, record).clinical))) return false;
  const request = store.validationRequest(row.requestId);
  const permission = store.receiptPermission(row.permissionId);
  const body = request?.body as ValidationRequestV2 | undefined;
  const at = Date.parse(receipt.appliedAt);
  return !!request && !!permission && !!body && at <= now && at >= Date.parse(request.issuedAt)
    && at >= Date.parse(permission.issuedAt) && at < Date.parse(permission.expiresAt)
    && request.orgId === (record.orgId ?? '') && request.region === (record.region ?? '')
    && request.pluginId === record.pluginId && (!record.projectId || request.projectId === record.projectId)
    && request.knowledgeId === record.knowledgeId && request.revision === record.revision
    && request.candidateDigest === record.contentDigest && request.executionEpoch === row.executionEpoch
    && body.requestId === row.requestId && body.candidateDigest === record.contentDigest
    && body.knowledgeId === record.knowledgeId && body.revision === record.revision
    && body.pluginId === record.pluginId && body.executionEpoch === row.executionEpoch
    && body.receiptPermission?.permissionId === row.permissionId && requestDigest(body) === row.requestDigest
    && permission.requestId === row.requestId && permission.executionEpoch === row.executionEpoch
    && permission.issuedTo === row.executorId && permission.consumedBy === receipt.receiptDigest
    && permission.consumedAt === receipt.appliedAt;
}

/** 查询目标本身，避免在整个组织的分页结果中漏过待办。 */
export function openRevalidation(store: KnowledgeStore, record: KnowledgeRecord): string | undefined {
  const db = store.getConnection?.();
  if (!db) {
    const row = store.revalidationList(record.knowledgeId, 'OPEN')
      .find(r => r.revision === record.revision && (r.orgId ?? '') === (record.orgId ?? '') && (r.region ?? '') === (record.region ?? ''));
    return row ? row.requestId ?? 'OPEN' : undefined;
  }
  const rows = db.query(
    "SELECT request_id FROM knowledge_revalidation_requests WHERE org_id=? AND region=? AND knowledge_id=? AND revision=? AND state='OPEN' ORDER BY created_at DESC LIMIT 1",
    [record.orgId ?? '', record.region ?? '', record.knowledgeId, record.revision],
  );
  return rows.length ? String(rows[0].request_id) : undefined;
}

function pending(store: KnowledgeStore, record: KnowledgeRecord): boolean {
  const db = store.getConnection?.();
  if (!db) return false;
  const keys = [record.orgId ?? '', record.region ?? '', record.knowledgeId, record.revision];
  return db.query(
    `SELECT 1 FROM knowledge_validation_requests q WHERE q.org_id=? AND q.region=? AND q.knowledge_id=? AND q.revision=?
     AND q.candidate_digest=? AND NOT EXISTS (SELECT 1 FROM knowledge_receipts r WHERE r.request_id=q.request_id
       AND r.knowledge_id=q.knowledge_id AND r.revision=q.revision AND r.plugin_id=q.plugin_id) LIMIT 1`,
    [...keys, record.contentDigest],
  ).length > 0;
}

/** 展示、复核和关闭再验证共用准入。只判定当前修订最后一次尝试，禁止回退旧的成功记录。 */
export function reviewEvidence(store: KnowledgeStore, record: KnowledgeRecord, revalidationRequestId?: string): {
  validation: ReviewEvidence;
  executorId?: string;
  receipts: ReceiptRecord[];
} {
  const now = Date.now();
  // K-08：验证证据与回执按修订行租户命名空间校验（记录自身 orgId/region，'' 为无租户口径）。
  const namespace = { orgId: record.orgId ?? '', region: record.region ?? '' };
  const rows = store.validationsFor(record.knowledgeId, record.revision, namespace).filter(row => belongsToRevision(row, record));
  const receipts = store.receiptsFor(record.knowledgeId, record.revision, namespace)
    .filter(receipt => rows.some(row => receiptMatches(receipt, row, record)));
  const outcome = (value: ReviewEvidence['outcome']) => ({ validation: { outcome: value }, receipts });
  if (openRevalidation(store, record) !== revalidationRequestId || pending(store, record) || store.releaseWithdrawal(record.knowledgeId, record.revision, { orgId: record.orgId ?? '', region: record.region ?? '' }))
    return outcome('STALE');
  if (!rows.length) return outcome('UNKNOWN');
  const time = (row: ValidationEvidence) => row.recordedAt === undefined ? -Infinity : Date.parse(row.recordedAt);
  if (rows.some(row => !(time(row) <= now) || (row.finishedAt !== undefined && !(Date.parse(row.finishedAt) <= now))))
    return outcome('STALE');
  rows.sort((a, b) => time(b) - time(a) || Number(a.passed) - Number(b.passed) || (a.id < b.id ? 1 : -1));
  const row = rows[0];
  if (revalidationRequestId && row.revalidationRequestId !== revalidationRequestId) return outcome('STALE');
  if (row.expiresAt !== undefined && !(Date.parse(row.expiresAt) > now)) return outcome('STALE');
  if (!row.passed || row.scope !== 'CONTENT_CLAIMS' || record.kind === 'project_decision') return outcome('FAILED');
  const cross = row.source === 'cross-process';
  if (cross && !receipts.some(r => receiptMatches(r, row, record) && applied(store, record, row, r, now)))
    return outcome('FAILED');
  return {
    executorId: row.executorId,
    validation: {
      outcome: 'PASSED', scope: row.scope, source: cross ? 'cross-process' : 'in-process',
      requestId: cross ? row.requestId : row.id, candidateDigest: record.contentDigest,
      receiptDigest: cross ? row.id : row.receiptDigest ?? digest(row),
      ...(row.recordedAt ? { recordedAt: row.recordedAt } : {}),
      ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
    },
    receipts,
  };
}
