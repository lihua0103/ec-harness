/** PostgreSQL 版 EL-11 临床纠错域函数：correction_previews / correction_target_versions /
 *  clinical_corrections / correction_receipts / correction_audit / correction_decision_outbox
 *  六表的读写。DDL 见 pg/migrations/el-11-clinical-corrections.sql（唯一键在库端强制）。
 *  口径同 src/pg/store/delivery-final-receipt.ts：`?` 占位符交给 PgConnection.prepare 的
 *  toPgPlaceholders 转换；BIGINT（target_revision）回读为字符串，统一 Number()；唯一冲突
 *  （23505）翻译成稳定业务码。全部函数收 conn 参数，供 PgPlatformStore 一行委托；
 *  clinicalCorrectionConfirmAtomic 不自带事务——纠错记录 + 唯一幂等回执 + 审计 + 决策证据
 *  outbox（显式 PENDING）四写必须由调用方包在同一事务里（见 PgPlatformStore 委托）。
 *  outbox 投递状态机：PENDING →（认领）CLAIMED →（deliver 成功）DELIVERED；失败退避重试，
 *  attempts ≥ 5 转 DEAD 可人工重放；禁止跨库直连事务。 */
import { randomUUID } from 'node:crypto';
import type { PgConnection, PgRow } from '../pg-connection.js';
import { PlatformError } from '../../registry.js';
import type {
  ClinicalCorrectionRecord,
  CorrectionAuditRecord,
  CorrectionEffectRow,
  CorrectionReceipt,
  CorrectionTargetKey,
  CorrectionTargetVersion,
  RedactedValueType,
} from '../../learning/correction-preview.js';
import type {
  CorrectionAuditAppendInput,
  CorrectionConfirmPgInput,
  CorrectionConfirmPgOutcome,
  CorrectionDecisionOutboxMessage,
  CorrectionPreviewStoredRow,
  CorrectionSlaAlertDedupeInput,
} from '../../learning/correction-pg.js';
import { DEFAULT_CORRECTION_OUTBOX_HOLDER } from '../../learning/correction-outbox.js';

const CORRECTION_EFFECT_LABEL = '操作已确认、未证明改善' as const;

/** 唯一约束名 → 冲突类别：constraint 名来自迁移文件的命名。 */
const CONFIRM_CONSTRAINT_KINDS: Readonly<Record<string, 'preview_confirmed' | 'idempotency_key'>> = {
  clinical_corrections_preview_uq: 'preview_confirmed',
  correction_receipts_idempotency_uq: 'idempotency_key',
};

/** 把 PG 唯一冲突（23505，message 带 constraint 名）翻译成稳定业务码；未识别约束原样上抛。 */
function rethrowUnique(error: unknown): never {
  const code = (error as { code?: string }).code;
  if (code !== '23505') throw error;
  const message = (error as { message?: string }).message ?? '';
  const kind = Object.keys(CONFIRM_CONSTRAINT_KINDS).find((name) => message.includes(name));
  if (kind === undefined) throw error;
  if (CONFIRM_CONSTRAINT_KINDS[kind] === 'idempotency_key') {
    throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `concurrent confirm: ${message.slice(0, 200)}`);
  }
  throw new PlatformError('CORRECTION_CONFLICT', `预览已确认，如需修改请重新预览: ${message.slice(0, 200)}`);
}

const revisionOf = (value: unknown): number => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new PlatformError('CORRECTION_INVALID_ROW', `revision:${String(value)}`);
  return n;
};

const textOf = (value: unknown): string => (value === null || value === undefined ? '' : String(value));
const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

const previewRowOf = (row: PgRow): CorrectionPreviewStoredRow => ({
  previewId: String(row.preview_id),
  runId: textOf(row.run_id),
  projectId: String(row.project_id),
  planVersion: String(row.plan_version),
  edcVersion: String(row.edc_version),
  visitId: String(row.visit_id),
  formId: String(row.form_id),
  fieldName: String(row.field_name),
  condition: String(row.condition_text),
  beforeType: String(row.before_type) as RedactedValueType,
  afterType: String(row.after_type) as RedactedValueType,
  reasonCode: String(row.reason_code),
  artifactId: String(row.artifact_id),
  artifactSha256: String(row.artifact_sha256),
  targetRevision: revisionOf(row.target_revision),
  evidenceDigest: String(row.evidence_digest),
  operatorRef: String(row.operator_ref),
  state: 'PREVIEW',
  createdAt: String(row.created_at),
});

const receiptRowOf = (row: PgRow): CorrectionReceipt => ({
  receiptId: String(row.receipt_id),
  correctionId: String(row.correction_id),
  previewId: String(row.preview_id),
  idempotencyKey: String(row.idempotency_key),
  decisionEvidenceRef: String(row.decision_evidence_ref),
  state: 'CORRECTED',
  effect: 'NOT_PROVEN',
  effectLabel: CORRECTION_EFFECT_LABEL,
  operator: String(row.operator_ref),
  createdAt: String(row.created_at),
});

const correctionRowOf = (row: PgRow): ClinicalCorrectionRecord => ({
  correctionId: String(row.correction_id),
  previewId: String(row.preview_id),
  state: 'CORRECTED',
  effect: 'NOT_PROVEN',
  effectLabel: CORRECTION_EFFECT_LABEL,
  projectId: String(row.project_id),
  planVersion: String(row.plan_version),
  edcVersion: String(row.edc_version),
  visitId: String(row.visit_id),
  formId: String(row.form_id),
  fieldName: String(row.field_name),
  condition: String(row.condition_text),
  before: { type: String(row.before_type) as RedactedValueType, display: 'REDACTED' },
  after: { type: String(row.after_type) as RedactedValueType, display: 'REDACTED' },
  reasonCode: String(row.reason_code) as ClinicalCorrectionRecord['reasonCode'],
  artifactId: String(row.artifact_id),
  artifactSha256: String(row.artifact_sha256),
  targetRevision: revisionOf(row.target_revision),
  evidenceDigest: String(row.evidence_digest),
  decisionEvidenceRef: String(row.decision_evidence_ref),
  operator: String(row.operator_ref),
  confirmedAt: String(row.confirmed_at),
  createdAt: String(row.created_at),
});

const auditRowOf = (row: PgRow): CorrectionAuditRecord => ({
  action: String(row.action) as CorrectionAuditRecord['action'],
  project: String(row.project_id),
  edc: textOf(row.edc_version),
  visit: textOf(row.visit_id),
  form: textOf(row.form_id),
  field: textOf(row.field_name),
  before: textOf(row.before_display),
  after: textOf(row.after_display),
  reasonCode: textOf(row.reason_code) as CorrectionAuditRecord['reasonCode'],
  artifactSha256: textOf(row.artifact_sha256),
  operator: String(row.operator_ref),
  targetRevision: row.target_revision === null || row.target_revision === undefined ? 0 : revisionOf(row.target_revision),
  date: String(row.audit_date),
  previewId: textOf(row.preview_id),
  ...(row.correction_id !== null && row.correction_id !== undefined ? { correctionId: String(row.correction_id) } : {}),
  ...(row.receipt_id !== null && row.receipt_id !== undefined ? { receiptId: String(row.receipt_id) } : {}),
});

const targetKeyColumns = (key: CorrectionTargetKey): unknown[] => [
  key.projectId, key.planVersion, key.edcVersion, key.visitId, key.formId, key.fieldName, key.artifactId,
];

/** 插入一条预览留痕（run/项目/工件/版本绑定锁定）。不自带事务。 */
export function clinicalCorrectionPreviewInsert(conn: PgConnection, row: CorrectionPreviewStoredRow): void {
  conn.prepare(
    `INSERT INTO correction_previews(preview_id,run_id,project_id,plan_version,edc_version,visit_id,form_id,field_name,
       condition_text,before_type,after_type,reason_code,artifact_id,artifact_sha256,target_revision,evidence_digest,
       operator_ref,state,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'PREVIEW',?)`,
  ).run(
    row.previewId, row.runId, row.projectId, row.planVersion, row.edcVersion, row.visitId, row.formId,
    row.fieldName, row.condition, row.beforeType, row.afterType, row.reasonCode, row.artifactId,
    row.artifactSha256, row.targetRevision, row.evidenceDigest, row.operatorRef, row.createdAt,
  );
}

/** 预览留痕读取（确认时据此核对绑定；不存在返回 undefined）。 */
export function clinicalCorrectionPreviewGet(conn: PgConnection, previewId: string): CorrectionPreviewStoredRow | undefined {
  const row = conn.prepare('SELECT * FROM correction_previews WHERE preview_id=?').get(previewId);
  return row === undefined ? undefined : previewRowOf(row);
}

/** 目标业务版本登记读取：缺登记（未预览过的键）返回 undefined。 */
export function clinicalCorrectionTargetVersionGet(conn: PgConnection, key: CorrectionTargetKey): CorrectionTargetVersion | undefined {
  const row = conn.prepare(
    `SELECT target_revision, artifact_sha256 FROM correction_target_versions
      WHERE project_id=? AND plan_version=? AND edc_version=? AND visit_id=? AND form_id=? AND field_name=? AND artifact_id=?`,
  ).get(...targetKeyColumns(key));
  if (row === undefined) return undefined;
  return { revision: revisionOf(row.target_revision), artifactSha256: String(row.artifact_sha256) };
}

/** 目标业务版本登记写入（UPSERT 最终态）：业务提交新版本后由调用方刷新。 */
export function clinicalCorrectionTargetVersionSet(conn: PgConnection, key: CorrectionTargetKey, version: CorrectionTargetVersion, at: string): void {
  conn.prepare(
    `INSERT INTO correction_target_versions(project_id,plan_version,edc_version,visit_id,form_id,field_name,artifact_id,
       target_revision,artifact_sha256,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT (project_id,plan_version,edc_version,visit_id,form_id,field_name,artifact_id)
     DO UPDATE SET target_revision=EXCLUDED.target_revision, artifact_sha256=EXCLUDED.artifact_sha256, updated_at=EXCLUDED.updated_at`,
  ).run(...targetKeyColumns(key), version.revision, version.artifactSha256, at);
}

/** 目标业务版本登记预览时锁定（仅缺才写：不覆盖既有登记，与内存账本同口径）。 */
export function clinicalCorrectionTargetVersionEnsure(conn: PgConnection, key: CorrectionTargetKey, version: CorrectionTargetVersion, at: string): void {
  conn.prepare(
    `INSERT INTO correction_target_versions(project_id,plan_version,edc_version,visit_id,form_id,field_name,artifact_id,
       target_revision,artifact_sha256,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT (project_id,plan_version,edc_version,visit_id,form_id,field_name,artifact_id) DO NOTHING`,
  ).run(...targetKeyColumns(key), version.revision, version.artifactSha256, at);
}

/** 纠错审计追加（脱敏白名单；日期截断到日；detail 只收结构化白名单摘要，不收原文）。 */
export function clinicalCorrectionAuditAppend(conn: PgConnection, row: CorrectionAuditAppendInput): void {
  conn.prepare(
    `INSERT INTO correction_audit(audit_id,action,correction_id,preview_id,project_id,edc_version,visit_id,form_id,
       field_name,before_display,after_display,reason_code,artifact_sha256,operator_ref,target_revision,receipt_id,
       audit_date,detail,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?::jsonb,?)`,
  ).run(
    `corr-audit-${randomUUID()}`, row.action, row.correctionId ?? null, row.previewId ?? null, row.projectId,
    row.edcVersion ?? null, row.visitId ?? null, row.formId ?? null, row.fieldName ?? null,
    row.beforeDisplay ?? null, row.afterDisplay ?? null, row.reasonCode ?? null, row.artifactSha256 ?? null,
    row.operatorRef, row.targetRevision ?? null, row.receiptId ?? null, row.auditDate,
    JSON.stringify(row.detail ?? {}), row.createdAt,
  );
}

export function clinicalCorrectionAuditList(conn: PgConnection): readonly CorrectionAuditRecord[] {
  const rows = conn.prepare('SELECT * FROM correction_audit ORDER BY created_at, audit_id').all() as PgRow[];
  return Object.freeze(rows.map(auditRowOf));
}

/**
 * 确认原子写（调用方必须包在同一事务里）：同一事务内依次
 *  1) 锁定读预览行（FOR UPDATE，防双确认竞态）；
 *  2) 幂等键查重（在「一预览一确认」之前）：同键同预览同操作者 → DUPLICATE（返回原回执
 *     不新增，已确认的预览重放同键也返回原回执）；同键不同预览或不同操作者 →
 *     IDEMPOTENCY_KEY_REUSED（授权不放宽：异人复用同键一律拒）；
 *  3) 一预览一确认（clinical_corrections.preview_id 唯一）：换新键重确认同一预览拒；
 *  4) 版本锁核对：登记版本与预览锁定不一致（撤回/换版）→ CORRECTION_CONFLICT；
 *  5) 写 clinical_corrections + correction_receipts + correction_audit + correction_decision_outbox
 *     （outbox 行显式 PENDING，decisionEvidenceRef=message_id 真实可查，不伪造成功引用）。
 */
export function clinicalCorrectionConfirmAtomic(conn: PgConnection, input: CorrectionConfirmPgInput): CorrectionConfirmPgOutcome {
  const locked = conn.prepare('SELECT * FROM correction_previews WHERE preview_id=? FOR UPDATE').get(input.previewId);
  if (locked === undefined) throw new PlatformError('CORRECTION_PREVIEW_NOT_FOUND');
  const preview = previewRowOf(locked);
  const existing = conn.prepare('SELECT * FROM correction_receipts WHERE idempotency_key=?').get(input.idempotencyKey);
  if (existing !== undefined) {
    const prior = receiptRowOf(existing);
    if (prior.previewId !== preview.previewId || prior.operator !== input.operatorRef) {
      throw new PlatformError('IDEMPOTENCY_KEY_REUSED', '同幂等键对应不同预览或操作者');
    }
    return { kind: 'DUPLICATE', receipt: prior };
  }
  const confirmed = conn.prepare('SELECT 1 AS one FROM clinical_corrections WHERE preview_id=?').get(preview.previewId);
  if (confirmed !== undefined) {
    throw new PlatformError('CORRECTION_CONFLICT', '预览已确认，如需修改请重新预览');
  }
  const current = clinicalCorrectionTargetVersionGet(conn, {
    projectId: preview.projectId,
    planVersion: preview.planVersion,
    edcVersion: preview.edcVersion,
    visitId: preview.visitId,
    formId: preview.formId,
    fieldName: preview.fieldName,
    artifactId: preview.artifactId,
  });
  if (current === undefined || current.revision !== preview.targetRevision || current.artifactSha256 !== preview.artifactSha256) {
    throw new PlatformError('CORRECTION_CONFLICT', '目标版本已变化，请重新预览');
  }
  const correctionId = `corr-${randomUUID()}`;
  const receiptId = `corr-receipt-${randomUUID()}`;
  const messageId = `correx-de:${correctionId}`;
  const payload = {
    schemaVersion: 'decision-evidence/v1',
    outboxMessageId: messageId,
    state: 'PENDING_DELIVERY',
    note: 'correctionId 只证明操作发生，不证明改善',
    idempotencyKey: input.idempotencyKey,
    runId: preview.runId,
    projectId: preview.projectId,
    target: {
      objectType: 'artifact',
      businessObjectId: preview.artifactId,
      version: preview.planVersion,
      revision: preview.targetRevision,
      sha256: preview.artifactSha256,
    },
    scope: {
      edcVersion: preview.edcVersion,
      visitId: preview.visitId,
      formId: preview.formId,
      fieldName: preview.fieldName,
      condition: preview.condition,
    },
    reasonCode: preview.reasonCode,
    evidenceDigest: preview.evidenceDigest,
    operatorRef: preview.operatorRef,
    confirmedAt: input.confirmedAt,
  };
  try {
    conn.prepare(
      `INSERT INTO clinical_corrections(correction_id,preview_id,project_id,plan_version,edc_version,visit_id,form_id,
         field_name,condition_text,before_type,after_type,reason_code,artifact_id,artifact_sha256,target_revision,
         evidence_digest,decision_evidence_ref,operator_ref,state,effect,confirmed_at,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'CORRECTED','NOT_PROVEN',?,?)`,
    ).run(
      correctionId, preview.previewId, preview.projectId, preview.planVersion, preview.edcVersion, preview.visitId,
      preview.formId, preview.fieldName, preview.condition, preview.beforeType, preview.afterType, preview.reasonCode,
      preview.artifactId, preview.artifactSha256, preview.targetRevision, preview.evidenceDigest, messageId,
      input.operatorRef, input.confirmedAt, input.confirmedAt,
    );
    conn.prepare(
      `INSERT INTO correction_receipts(receipt_id,correction_id,preview_id,idempotency_key,operator_ref,
         decision_evidence_ref,receipt_digest,state,effect,created_at)
       VALUES(?,?,?,?,?,?,?,'CORRECTED','NOT_PROVEN',?)`,
    ).run(
      receiptId, correctionId, preview.previewId, input.idempotencyKey, input.operatorRef, messageId,
      preview.evidenceDigest, input.confirmedAt,
    );
    clinicalCorrectionAuditAppend(conn, {
      action: 'correction.confirmed',
      projectId: preview.projectId,
      operatorRef: input.operatorRef,
      auditDate: input.auditDate,
      createdAt: input.confirmedAt,
      previewId: preview.previewId,
      correctionId,
      receiptId,
      edcVersion: preview.edcVersion,
      visitId: preview.visitId,
      formId: preview.formId,
      fieldName: preview.fieldName,
      beforeDisplay: `${preview.beforeType}:REDACTED`,
      afterDisplay: `${preview.afterType}:REDACTED`,
      reasonCode: preview.reasonCode,
      artifactSha256: preview.artifactSha256,
      targetRevision: preview.targetRevision,
    });
    conn.prepare(
      `INSERT INTO correction_decision_outbox(message_id,correction_id,receipt_id,idempotency_key,state,attempts,
         next_attempt_at,payload,created_at,updated_at)
       VALUES(?,?,?,?,'PENDING',0,?,?,?,?)`,
    ).run(messageId, correctionId, receiptId, input.idempotencyKey, input.confirmedAt, JSON.stringify(payload), input.confirmedAt, input.confirmedAt);
  } catch (error) {
    rethrowUnique(error);
  }
  const correction: ClinicalCorrectionRecord = {
    correctionId,
    previewId: preview.previewId,
    state: 'CORRECTED',
    effect: 'NOT_PROVEN',
    effectLabel: CORRECTION_EFFECT_LABEL,
    projectId: preview.projectId,
    planVersion: preview.planVersion,
    edcVersion: preview.edcVersion,
    visitId: preview.visitId,
    formId: preview.formId,
    fieldName: preview.fieldName,
    condition: preview.condition,
    before: { type: preview.beforeType, display: 'REDACTED' },
    after: { type: preview.afterType, display: 'REDACTED' },
    reasonCode: preview.reasonCode as ClinicalCorrectionRecord['reasonCode'],
    artifactId: preview.artifactId,
    artifactSha256: preview.artifactSha256,
    targetRevision: preview.targetRevision,
    evidenceDigest: preview.evidenceDigest,
    decisionEvidenceRef: messageId,
    operator: input.operatorRef,
    confirmedAt: input.confirmedAt,
    createdAt: input.confirmedAt,
  };
  const receipt: CorrectionReceipt = {
    receiptId,
    correctionId,
    previewId: preview.previewId,
    idempotencyKey: input.idempotencyKey,
    decisionEvidenceRef: messageId,
    state: 'CORRECTED',
    effect: 'NOT_PROVEN',
    effectLabel: CORRECTION_EFFECT_LABEL,
    operator: input.operatorRef,
    createdAt: input.confirmedAt,
  };
  return { kind: 'CONFIRMED', correction, receipt };
}

export function clinicalCorrectionGet(conn: PgConnection, correctionId: string): ClinicalCorrectionRecord | undefined {
  const row = conn.prepare('SELECT * FROM clinical_corrections WHERE correction_id=?').get(correctionId);
  return row === undefined ? undefined : correctionRowOf(row);
}

export function clinicalCorrectionList(conn: PgConnection): readonly ClinicalCorrectionRecord[] {
  const rows = conn.prepare('SELECT * FROM clinical_corrections ORDER BY created_at, correction_id').all() as PgRow[];
  return Object.freeze(rows.map(correctionRowOf));
}

export function clinicalCorrectionReceiptGet(conn: PgConnection, receiptId: string): CorrectionReceipt | undefined {
  const row = conn.prepare('SELECT * FROM correction_receipts WHERE receipt_id=?').get(receiptId);
  return row === undefined ? undefined : receiptRowOf(row);
}

export function clinicalCorrectionReceiptGetByIdempotencyKey(conn: PgConnection, idempotencyKey: string): CorrectionReceipt | undefined {
  const row = conn.prepare('SELECT * FROM correction_receipts WHERE idempotency_key=?').get(idempotencyKey);
  return row === undefined ? undefined : receiptRowOf(row);
}

export function clinicalCorrectionReceiptList(conn: PgConnection): readonly CorrectionReceipt[] {
  const rows = conn.prepare('SELECT * FROM correction_receipts ORDER BY created_at, receipt_id').all() as PgRow[];
  return Object.freeze(rows.map(receiptRowOf));
}

/** 效果视图：correctionId 恒标「操作已确认、未证明改善」，不因投递状态改变口径。 */
export function clinicalCorrectionEffectView(conn: PgConnection): readonly CorrectionEffectRow[] {
  const rows = conn.prepare(
    `SELECT c.correction_id, c.project_id, c.decision_evidence_ref, r.receipt_id
       FROM clinical_corrections c
       LEFT JOIN correction_receipts r ON r.correction_id = c.correction_id
      ORDER BY c.created_at, c.correction_id`,
  ).all() as PgRow[];
  return Object.freeze(rows.map((row) => ({
    correctionId: String(row.correction_id),
    projectId: String(row.project_id),
    state: 'CORRECTED' as const,
    effect: 'NOT_PROVEN' as const,
    effectNotProven: true as const,
    effectLabel: CORRECTION_EFFECT_LABEL,
    decisionEvidenceRef: String(row.decision_evidence_ref),
    receiptId: textOf(row.receipt_id),
    provesOperationOnly: true as const,
  })));
}

const outboxRowOf = (row: PgRow): CorrectionDecisionOutboxMessage => ({
  messageId: String(row.message_id),
  correctionId: String(row.correction_id),
  receiptId: String(row.receipt_id),
  idempotencyKey: String(row.idempotency_key),
  state: String(row.state) as CorrectionDecisionOutboxMessage['state'],
  attempts: Number(row.attempts),
  nextAttemptAt: textOrNull(row.next_attempt_at),
  payload: row.payload,
  claimedBy: textOrNull(row.claimed_by),
  claimToken: textOrNull(row.claim_token),
  claimExpiresAt: textOrNull(row.claim_expires_at),
  lastError: textOrNull(row.last_error),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
  deliveredAt: textOrNull(row.delivered_at),
});

/** 原子认领：过期租约回池（清持有者与租约 token，旧 token 作废）后 FOR UPDATE SKIP LOCKED
 *  选出到期 PENDING 行原地转 CLAIMED；每次认领铸新 claim_token——同 owner 续租也换 token，
 *  旧租约的 ack/retry 一律迟到拒绝。认领不计数：attempts 只在实际失败（retry）时递增。
 *  持有者 ownerRef 即 complete/retry 必须原样携带的 claimedBy（缺省服务主体，与排水泵缺省同一值）。 */
export function clinicalCorrectionDecisionOutboxClaim(
  conn: PgConnection, nowIso: string, limit: number, claimTtlMs: number,
  ownerRef: string = DEFAULT_CORRECTION_OUTBOX_HOLDER,
): readonly CorrectionDecisionOutboxMessage[] {
  conn.prepare(
    `UPDATE correction_decision_outbox
        SET state='PENDING', claimed_by=NULL, claim_token=NULL, claim_expires_at=NULL, updated_at=?
      WHERE state='CLAIMED' AND claim_expires_at IS NOT NULL AND claim_expires_at<=?`,
  ).run(nowIso, nowIso);
  const expires = new Date(Date.parse(nowIso) + claimTtlMs).toISOString();
  const rows = conn.prepare(
    `UPDATE correction_decision_outbox
        SET state='CLAIMED', claimed_by=?, claim_token=?, claim_expires_at=?, updated_at=?
      WHERE message_id IN (
        SELECT message_id FROM correction_decision_outbox
         WHERE state='PENDING' AND (next_attempt_at IS NULL OR next_attempt_at<=?)
         ORDER BY next_attempt_at, created_at
         LIMIT ?
         FOR UPDATE SKIP LOCKED
      )
      RETURNING *`,
  ).all(ownerRef, `corr-claim-${randomUUID()}`, expires, nowIso, nowIso, limit) as PgRow[];
  return rows.map(outboxRowOf);
}

/** 完成投递：只完成仍由 claimedBy+claimToken 持有的认领；租约过期被回池或被续租换 token 的
 *  旧持有者（含同 owner 旧租约）按 0 行迟到拒绝，不覆盖新租约。 */
export function clinicalCorrectionDecisionOutboxComplete(conn: PgConnection, messageId: string, claimedBy: string, claimToken: string): void {
  const now = new Date().toISOString();
  const result = conn.prepare(
    `UPDATE correction_decision_outbox SET state='DELIVERED', delivered_at=?, claimed_by=NULL, claim_token=NULL, claim_expires_at=NULL, updated_at=?
      WHERE message_id=? AND state='CLAIMED' AND claimed_by=? AND claim_token=?`,
  ).run(now, now, messageId, claimedBy, claimToken);
  if (Number(result.changes) === 0) {
    throw new PlatformError('CORRECTION_OUTBOX_LATE_RECEIPT', `messageId:${messageId}`);
  }
}

/** 失败退避：attempts+1（只在此计实际失败）；第 5 次失败转 DEAD 留 last_error 可人工重放。
 *  只作用于仍由 claimedBy+claimToken 持有的租约；0 行（过期/被续租）迟到拒绝上抛，不静默丢。 */
export function clinicalCorrectionDecisionOutboxRetry(
  conn: PgConnection, messageId: string, claimedBy: string, claimToken: string, error: string, nextAttemptAt: string,
): void {
  const now = new Date().toISOString();
  const result = conn.prepare(
    `UPDATE correction_decision_outbox
        SET attempts=attempts+1,
            state = CASE WHEN attempts+1 >= 5 THEN 'DEAD' ELSE 'PENDING' END,
            claimed_by=NULL, claim_token=NULL, claim_expires_at=NULL, next_attempt_at=?, last_error=?, updated_at=?
      WHERE message_id=? AND state='CLAIMED' AND claimed_by=? AND claim_token=?`,
  ).run(nextAttemptAt, error.slice(0, 480), now, messageId, claimedBy, claimToken);
  if (Number(result.changes) === 0) {
    throw new PlatformError('CORRECTION_OUTBOX_LATE_RECEIPT', `messageId:${messageId}`);
  }
}

export function clinicalCorrectionDecisionOutboxCounts(conn: PgConnection): { pending: number; delivered: number; dead: number } {
  const rows = conn.prepare('SELECT state, COUNT(*) AS count FROM correction_decision_outbox GROUP BY state').all() as PgRow[];
  const counts = { pending: 0, delivered: 0, dead: 0 };
  for (const row of rows) {
    const state = String(row.state);
    if (state === 'PENDING') counts.pending = Number(row.count);
    else if (state === 'DELIVERED') counts.delivered = Number(row.count);
    else if (state === 'DEAD') counts.dead = Number(row.count);
  }
  return counts;
}

// ── CR04：认领/SLA/重开持久化（correction_claims，旧行只增不覆盖）─────────────────────────

/** 登记原始认领尝试（attempt_no=1 UNCLAIMED）；同 (correction_id, attempt_no) 幂等不覆盖。 */
export function clinicalCorrectionClaimEnsure(conn: PgConnection, correctionId: string, projectId: string, createdAt: string): void {
  conn.prepare(
    `INSERT INTO correction_claims(claim_id,correction_id,attempt_no,claim_state,created_at)
     SELECT ?,?,1, 'UNCLAIMED', ?
      WHERE NOT EXISTS (SELECT 1 FROM correction_claims WHERE correction_id=? AND attempt_no=1)`,
  ).run(`corr-claim-row-${randomUUID()}`, correctionId, createdAt, correctionId);
}

/** 未认领 SLA 视图：纠错 LEFT JOIN 最新认领尝试（attempt_no 最大行）——重启后仍可评、不静默丢。 */
export function clinicalCorrectionUnclaimedView(conn: PgConnection): Array<{
  correctionId: string; projectId: string; createdAt: string; claimedBy: string | null; claimState: string | null;
  reasonCode: string | null; state: string; attemptNo: number | null;
}> {
  const rows = conn.prepare(
    `SELECT c.correction_id, c.project_id, c.confirmed_at, c.reason_code, c.state,
            cl.claimed_by, cl.claim_state, cl.attempt_no
       FROM clinical_corrections c
       LEFT JOIN correction_claims cl ON cl.claim_id = (
         SELECT claim_id FROM correction_claims x
          WHERE x.correction_id = c.correction_id
          ORDER BY x.attempt_no DESC LIMIT 1)
      ORDER BY c.confirmed_at, c.correction_id`,
  ).all() as PgRow[];
  return rows.map((row) => ({
    correctionId: String(row.correction_id),
    projectId: String(row.project_id),
    createdAt: String(row.confirmed_at),
    // claimed_by 在 REOPENED 行上存的是「带理由重开的操作者」，不是认领人：重开后的尝试仍是未认领，
    // 必须继续进 SLA 评估；只有 CLAIMED 行才把它当认领人上报（否则重开后提醒被静默吞掉）。
    claimedBy: String(row.claim_state) === 'CLAIMED' ? textOrNull(row.claimed_by) : null,
    claimState: textOrNull(row.claim_state),
    reasonCode: textOrNull(row.reason_code),
    state: String(row.state),
    attemptNo: row.attempt_no === null || row.attempt_no === undefined ? null : Number(row.attempt_no),
  }));
}

/** 重开（旧记录只增不覆盖）：无尝试先补 attempt_no=1 原始行，再追加 REOPENED 新行；
 *  返回 { attempt, previousAttempt } 与内存台账口径一致（previousAttempt 无原始行时为 1）。 */
export function clinicalCorrectionClaimReopen(conn: PgConnection, input: {
  correctionId: string; operatorRef: string; reason: string; reopenedAt: string;
}): { attempt: number; previousAttempt: number } {
  const maxRow = conn.prepare('SELECT MAX(attempt_no) AS max_attempt FROM correction_claims WHERE correction_id=?').get(input.correctionId) as
    | { max_attempt: string | number | null } | undefined;
  const maxAttempt = maxRow?.max_attempt === null || maxRow?.max_attempt === undefined ? 0 : Number(maxRow.max_attempt);
  const previousAttempt = maxAttempt === 0 ? 1 : maxAttempt;
  const attempt = previousAttempt + 1;
  if (maxAttempt === 0) {
    conn.prepare(
      `INSERT INTO correction_claims(claim_id,correction_id,attempt_no,claim_state,created_at)
       SELECT ?, ?, 1, 'UNCLAIMED', ? WHERE NOT EXISTS (SELECT 1 FROM correction_claims WHERE correction_id=? AND attempt_no=1)`,
    ).run(`corr-claim-row-${randomUUID()}`, input.correctionId, input.reopenedAt, input.correctionId);
  }
  conn.prepare(
    `INSERT INTO correction_claims(claim_id,correction_id,attempt_no,claim_state,claimed_by,claimed_at,reopen_reason,previous_attempt_no,created_at)
     VALUES(?,?,?,'REOPENED',?,?,?,?,?)`,
  ).run(`corr-claim-row-${randomUUID()}`, input.correctionId, attempt, input.operatorRef, input.reopenedAt, input.reason, previousAttempt, input.reopenedAt);
  return { attempt, previousAttempt };
}

/** 历次尝试只读回放（旧行不覆盖）：UNCLAIMED→ORIGINAL，REOPENED→REOPENED。 */
export function clinicalCorrectionAttemptsOf(conn: PgConnection, correctionId: string): Array<{
  correctionId: string; attempt: number; kind: 'ORIGINAL' | 'REOPENED'; openedAt: string;
  openedBy?: string; reason?: string; previousAttempt?: number;
}> {
  const rows = conn.prepare(
    'SELECT * FROM correction_claims WHERE correction_id=? ORDER BY attempt_no',
  ).all(correctionId) as PgRow[];
  return rows.map((row) => {
    const claimState = String(row.claim_state);
    const openedBy = textOrNull(row.claimed_by);
    const reason = textOrNull(row.reopen_reason);
    const previousAttemptNo = row.previous_attempt_no === null || row.previous_attempt_no === undefined
      ? undefined : Number(row.previous_attempt_no);
    return {
      correctionId: String(row.correction_id),
      attempt: Number(row.attempt_no),
      kind: claimState === 'REOPENED' ? 'REOPENED' as const : 'ORIGINAL' as const,
      openedAt: String(row.created_at),
      ...(openedBy !== null && openedBy !== '' ? { openedBy } : {}),
      ...(reason !== null && reason !== '' ? { reason } : {}),
      ...(previousAttemptNo !== undefined ? { previousAttempt: previousAttemptNo } : {}),
    };
  });
}

/** 认领/SLA/重开审计只读回放（correction_audit 的 reminder/escalated/reopened 行）。
 *  rule = SLA 规则标识（reminder/escalation 阈值对），供同 attempt 同规则同周期去重。 */
export function clinicalCorrectionIntakeAuditList(conn: PgConnection): Array<{
  action: 'correction.unclaimed.reminder' | 'correction.unclaimed.escalated' | 'correction.reopened';
  correctionId: string; projectId?: string; operator?: string; reason?: string; attempt?: number; rule?: string;
  date: string; autoAction: 'NONE';
}> {
  const rows = conn.prepare(
    `SELECT * FROM correction_audit
      WHERE action IN ('correction.unclaimed.reminder','correction.unclaimed.escalated','correction.reopened')
      ORDER BY created_at, audit_id`,
  ).all() as PgRow[];
  return rows.map((row) => {
    const detail = typeof row.detail === 'string' ? safeParse(row.detail as string) : (row.detail as Record<string, unknown> | null);
    const action = String(row.action) as 'correction.unclaimed.reminder' | 'correction.unclaimed.escalated' | 'correction.reopened';
    return {
      action,
      correctionId: textOf(row.correction_id),
      ...(textOf(row.project_id) !== '' ? { projectId: String(row.project_id) } : {}),
      ...(detail !== null && typeof detail.operator === 'string' ? { operator: detail.operator } : {}),
      ...(detail !== null && typeof detail.reason === 'string' ? { reason: detail.reason } : {}),
      ...(detail !== null && typeof detail.attempt === 'number' ? { attempt: detail.attempt } : {}),
      ...(detail !== null && typeof detail.rule === 'string' ? { rule: detail.rule } : {}),
      date: String(row.audit_date),
      autoAction: 'NONE' as const,
    };
  });
}

function safeParse(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> | null : null;
  } catch {
    return null;
  }
}

/** SLA 提醒/升级原子去重占位（E5/CR07）：correction_sla_alerts 主键
 *  (correction_id, action, audit_date, attempt_no, rule_id) 库端原子唯一——并发评估的同键
 *  INSERT ... ON CONFLICT 由 PG 唯一索引行锁串行化，只有一个事务实插成功。返回 true=实插
 *  （赢家，调用方随后在同一事务写 correction_audit 并计入返回），false=键已存在（输家，
 *  跳过不重写）。必须在调用方事务内执行：占位与审计同事务，审计失败整体回滚，不留孤儿
 *  占位也不静默丢告警。DDL 与旧库幂等回填见 pg/migrations/el-11-clinical-corrections.sql 第 8 节。 */
export function clinicalCorrectionSlaAlertInsertAtomic(conn: PgConnection, input: CorrectionSlaAlertDedupeInput): boolean {
  const row = conn.prepare(
    `INSERT INTO correction_sla_alerts(correction_id,action,audit_date,attempt_no,rule_id,created_at)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT (correction_id,action,audit_date,attempt_no,rule_id) DO NOTHING
     RETURNING correction_id`,
  ).get(input.correctionId, input.action, input.auditDate, input.attempt, input.rule, input.createdAt);
  return row !== undefined;
}
