/** PostgreSQL 版 EL-04 协作修订链 / 持久化写预留 / reviewAttempt 域函数。
 *  DDL 见 pg/migrations/el-04-collaboration.sql（主键/唯一索引/CHECK 在库端强制）。
 *  口径同 src/pg/store/delivery-final-receipt.ts：`?` 占位符由 PgConnection.prepare 转 $n；
 *  BIGINT 回读统一 Number()；函数全部收 conn 参数、不自带事务，由调用方包 transaction。
 *  唯一冲突 23505 按约束名翻译为稳定业务码；同幂等键同核心内容=幂等重放，不同=IDEMPOTENCY_KEY_REUSED。
 */
import type { PgConnection, PgRow } from '../pg-connection.js';
import { PlatformError } from '../../registry.js';
import { assertWorkspaceRelativePath } from '../../delivery/final-receipt.js';

const HEX64 = /^[a-f0-9]{64}$/;
const PLAN_PAYLOAD_MAX = 10_000_000;
const HASHED_TERMINAL_STATES = [
  'PENDING', 'RESERVED', 'WRITING', 'WRITTEN', 'COMMITTED', 'DELIVERED',
  'RECONCILED_AFTER_CRASH', 'WRITE_RECONCILE_UNCERTAIN',
] as const;

export const COLLABORATION_REVISION_STAGES = [
  'FROZEN', 'DRAFTED', 'INTEGRATED', 'MATERIALIZED', 'QC_PENDING', 'REVISE',
  'APPROVED', 'RECEIPTED', 'SCORED', 'ESCALATED', 'FAILED_TECH',
] as const;
export type CollaborationRevisionStage = (typeof COLLABORATION_REVISION_STAGES)[number];

export const COLLABORATION_RECEIPT_TYPES = ['draft', 'contribution', 'integrated', 'revision', 'qc', 'final'] as const;
export type CollaborationReceiptType = (typeof COLLABORATION_RECEIPT_TYPES)[number];

export const WRITE_RESERVATION_STATES = [
  'PENDING', 'RESERVED', 'WRITING', 'WRITTEN', 'COMMITTED', 'DELIVERED',
  'FAILED', 'TIMEOUT', 'PARTIAL', 'ORPHAN', 'RECONCILED_AFTER_CRASH',
  'WRITE_RECONCILE_UNCERTAIN', 'REVOKED',
] as const;
export type WriteReservationState = (typeof WRITE_RESERVATION_STATES)[number];

export interface CollaborationRevisionRow {
  planId: string;
  tenantId: string;
  projectId: string;
  artifactId: string;
  revision: number;
  idempotencyKey: string;
  receiptId: string;
  receiptType: CollaborationReceiptType;
  stage: CollaborationRevisionStage;
  attemptId: string;
  artifactPath: string;
  artifactSha256: string;
  parentReceiptId: string | null;
  fenceToken: string;
  payload: string;
  createdAt: string;
}

export interface ReviewAttemptRow {
  attemptId: string;
  planId: string;
  tenantId: string;
  projectId: string;
  artifactId: string;
  formationId: string;
  idempotencyKey: string;
  state: CollaborationRevisionStage;
  stagingDir: string;
  reservationKey: string;
  fenceToken: string;
  fenceEpoch: number;
  supersededByAttemptId: string | null;
  closeReason: string | null;
  createdAt: string;
  closedAt: string | null;
}

export interface WriteReservationDigest {
  sha256: string;
  sizeBytes: number;
}

export interface WriteReservationRow {
  reservationId: string;
  idempotencyKey: string;
  artifactKey: string | null;
  targetKey: string;
  relativePath: string;
  owner: string;
  attemptId: string;
  revision: number;
  leaseExpiresAt: string;
  fenceToken: string;
  fenceEpoch: number;
  expectedDigest: WriteReservationDigest | null;
  actualDigest: WriteReservationDigest | null;
  state: WriteReservationState;
  reason: string | null;
  createdAt: string;
  updatedAt: string;
}

const text = (value: unknown): string => String(value);
const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const revisionOf = (value: unknown): number => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new PlatformError('FINAL_RECEIPT_INVALID', `revision:${String(value)}`);
  return n;
};
const changesOf = (result: unknown): number =>
  Number((result as { changes?: number; rowCount?: number }).changes ?? (result as { rowCount?: number }).rowCount ?? 0);
const nonEmpty = (value: unknown, field: string, maxLength = 4096): string => {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:shape`);
  }
  return value;
};
const shaOrThrow = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !HEX64.test(value)) throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:sha256`);
  return value;
};

const constraintOf = (error: unknown): string => {
  const message = (error as { message?: string }).message ?? '';
  return message;
};
const isUnique = (error: unknown): boolean => (error as { code?: string }).code === '23505';

// ── collaboration_revisions ────────────────────────────────────────────

const REVISION_COLUMNS = 'plan_id,tenant_id,project_id,artifact_id,revision,idempotency_key,receipt_id,receipt_type,stage,attempt_id,artifact_path,artifact_sha256,parent_receipt_id,fence_token,payload,created_at';

const decodeRevisionRow = (row: PgRow): CollaborationRevisionRow => ({
  planId: text(row.plan_id),
  tenantId: text(row.tenant_id),
  projectId: text(row.project_id),
  artifactId: text(row.artifact_id),
  revision: revisionOf(row.revision),
  idempotencyKey: text(row.idempotency_key),
  receiptId: text(row.receipt_id),
  receiptType: text(row.receipt_type) as CollaborationReceiptType,
  stage: text(row.stage) as CollaborationRevisionStage,
  attemptId: text(row.attempt_id),
  artifactPath: text(row.artifact_path),
  artifactSha256: text(row.artifact_sha256),
  parentReceiptId: textOrNull(row.parent_receipt_id),
  fenceToken: text(row.fence_token),
  payload: text(row.payload),
  createdAt: text(row.created_at),
});

const REVISION_SELECT = `SELECT ${REVISION_COLUMNS} FROM collaboration_revisions`;

const sameRevisionCore = (left: CollaborationRevisionRow, right: CollaborationRevisionRow): boolean =>
  left.planId === right.planId
  && left.tenantId === right.tenantId
  && left.projectId === right.projectId
  && left.artifactId === right.artifactId
  && left.revision === right.revision
  && left.receiptId === right.receiptId
  && left.receiptType === right.receiptType
  && left.attemptId === right.attemptId
  && left.artifactPath === right.artifactPath
  && left.artifactSha256 === right.artifactSha256
  && left.parentReceiptId === right.parentReceiptId;

export function collaborationRevisionGetByIdempotencyKey(conn: PgConnection, idempotencyKey: string): CollaborationRevisionRow | undefined {
  const row = conn.prepare(`${REVISION_SELECT} WHERE idempotency_key=?`).get(idempotencyKey) as PgRow | undefined;
  return row === undefined ? undefined : decodeRevisionRow(row);
}

export function collaborationRevisionGetByReceiptId(conn: PgConnection, receiptId: string): CollaborationRevisionRow | undefined {
  const row = conn.prepare(`${REVISION_SELECT} WHERE receipt_id=?`).get(receiptId) as PgRow | undefined;
  return row === undefined ? undefined : decodeRevisionRow(row);
}

export function collaborationRevisionGet(conn: PgConnection, identity: { tenantId: string; projectId: string; artifactId: string }, revision: number): CollaborationRevisionRow | undefined {
  const row = conn.prepare(`${REVISION_SELECT} WHERE tenant_id=? AND project_id=? AND artifact_id=? AND revision=?`)
    .get(identity.tenantId, identity.projectId, identity.artifactId, revision) as PgRow | undefined;
  return row === undefined ? undefined : decodeRevisionRow(row);
}

export function collaborationRevisionLatest(conn: PgConnection, identity: { tenantId: string; projectId: string; artifactId: string }): CollaborationRevisionRow | undefined {
  const row = conn.prepare(`${REVISION_SELECT} WHERE tenant_id=? AND project_id=? AND artifact_id=? ORDER BY revision DESC LIMIT 1`)
    .get(identity.tenantId, identity.projectId, identity.artifactId) as PgRow | undefined;
  return row === undefined ? undefined : decodeRevisionRow(row);
}

export function collaborationRevisionLatestForPlan(conn: PgConnection, planId: string): CollaborationRevisionRow | undefined {
  const row = conn.prepare(`${REVISION_SELECT} WHERE plan_id=? ORDER BY revision DESC, created_at DESC LIMIT 1`)
    .get(planId) as PgRow | undefined;
  return row === undefined ? undefined : decodeRevisionRow(row);
}

export function collaborationRevisionListByIdentity(conn: PgConnection, identity: { tenantId: string; projectId: string; artifactId: string }): CollaborationRevisionRow[] {
  const rows = conn.prepare(`${REVISION_SELECT} WHERE tenant_id=? AND project_id=? AND artifact_id=? ORDER BY revision ASC`)
    .all(identity.tenantId, identity.projectId, identity.artifactId) as PgRow[];
  return rows.map(decodeRevisionRow);
}

export function collaborationRevisionListByPlan(conn: PgConnection, planId: string): CollaborationRevisionRow[] {
  const rows = conn.prepare(`${REVISION_SELECT} WHERE plan_id=? ORDER BY revision ASC`).all(planId) as PgRow[];
  return rows.map(decodeRevisionRow);
}

export function collaborationRevisionListByAttempt(conn: PgConnection, attemptId: string): CollaborationRevisionRow[] {
  const rows = conn.prepare(`${REVISION_SELECT} WHERE attempt_id=? ORDER BY revision ASC`).all(attemptId) as PgRow[];
  return rows.map(decodeRevisionRow);
}

export function collaborationRevisionMaxRevision(conn: PgConnection, identity: { tenantId: string; projectId: string; artifactId: string }): number {
  const row = conn.prepare('SELECT MAX(revision) AS max_revision FROM collaboration_revisions WHERE tenant_id=? AND project_id=? AND artifact_id=?')
    .get(identity.tenantId, identity.projectId, identity.artifactId) as { max_revision?: string | number | null } | undefined;
  const raw = row?.max_revision;
  return raw === null || raw === undefined ? 0 : revisionOf(raw);
}

/** 插入修订行：同幂等键同核心=重放返回原行；不同核心=IDEMPOTENCY_KEY_REUSED；
 *  同身份四列+revision 冲突=REVISION_OVERWRITE_FORBIDDEN（禁止覆盖旧修订）；receipt_id 重复=FINAL_RECEIPT_CONFLICT。 */
export function collaborationRevisionInsert(conn: PgConnection, row: CollaborationRevisionRow): { row: CollaborationRevisionRow; inserted: boolean; replayed: boolean } {
  if (!Number.isSafeInteger(row.revision) || row.revision < 1) throw new PlatformError('FINAL_RECEIPT_INVALID', 'revision:shape');
  nonEmpty(row.planId, 'planId');
  nonEmpty(row.tenantId, 'tenantId');
  nonEmpty(row.projectId, 'projectId');
  nonEmpty(row.artifactId, 'artifactId');
  nonEmpty(row.idempotencyKey, 'idempotencyKey');
  nonEmpty(row.receiptId, 'receiptId');
  nonEmpty(row.attemptId, 'attemptId');
  nonEmpty(row.fenceToken, 'fenceToken');
  if (!COLLABORATION_RECEIPT_TYPES.includes(row.receiptType)) throw new PlatformError('FINAL_RECEIPT_INVALID', `receiptType=${row.receiptType}`);
  if (!COLLABORATION_REVISION_STAGES.includes(row.stage)) throw new PlatformError('FINAL_RECEIPT_INVALID', `stage=${row.stage}`);
  assertWorkspaceRelativePath(row.artifactPath);
  shaOrThrow(row.artifactSha256, 'artifactSha256');
  nonEmpty(row.payload, 'payload', PLAN_PAYLOAD_MAX);
  nonEmpty(row.createdAt, 'createdAt');
  const existingByKey = collaborationRevisionGetByIdempotencyKey(conn, row.idempotencyKey);
  if (existingByKey !== undefined) {
    if (sameRevisionCore(existingByKey, row)) return { row: existingByKey, inserted: false, replayed: true };
    throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `collaboration revision idempotencyKey=${row.idempotencyKey}`);
  }
  try {
    conn.prepare(
      `INSERT INTO collaboration_revisions(${REVISION_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      row.planId, row.tenantId, row.projectId, row.artifactId, row.revision, row.idempotencyKey, row.receiptId,
      row.receiptType, row.stage, row.attemptId, row.artifactPath, row.artifactSha256, row.parentReceiptId,
      row.fenceToken, row.payload, row.createdAt,
    );
  } catch (error) {
    if (!isUnique(error)) throw error;
    const message = constraintOf(error);
    if (message.includes('collaboration_revisions_idempotency_uq')) {
      const existing = collaborationRevisionGetByIdempotencyKey(conn, row.idempotencyKey);
      if (existing !== undefined && sameRevisionCore(existing, row)) {
        return { row: existing, inserted: false, replayed: true };
      }
      throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `collaboration revision idempotencyKey=${row.idempotencyKey}`);
    }
    if (message.includes('collaboration_revisions_pkey')) {
      throw new PlatformError('REVISION_OVERWRITE_FORBIDDEN', `${row.artifactId}@${row.revision} already exists`);
    }
    if (message.includes('collaboration_revisions_receipt_id_key')) {
      throw new PlatformError('FINAL_RECEIPT_CONFLICT', `receiptId=${row.receiptId} already bound`);
    }
    throw error;
  }
  return { row, inserted: true, replayed: false };
}

/** 更新指定回执行的 payload（进行中的计划快照：贡献/QC 绑定等）；其余列保持不可变。 */
export function collaborationRevisionUpdatePayload(conn: PgConnection, receiptId: string, payload: string): CollaborationRevisionRow {
  nonEmpty(receiptId, 'receiptId');
  nonEmpty(payload, 'payload', PLAN_PAYLOAD_MAX);
  const result = conn.prepare('UPDATE collaboration_revisions SET payload=? WHERE receipt_id=?').run(payload, receiptId);
  if (changesOf(result) !== 1) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `collaboration revision not found: ${receiptId}`);
  }
  const row = collaborationRevisionGetByReceiptId(conn, receiptId);
  if (row === undefined) throw new PlatformError('FINAL_RECEIPT_INVALID', `collaboration revision missing: ${receiptId}`);
  return row;
}

/** 证据读取：交付 evidence 的合格评审结论（同 attempt + 同 sha + integrated/revision）。 */
export function collaborationRevisionFindReviewOutcome(conn: PgConnection, query: {
  tenantId: string; projectId: string; artifactId: string; reviewAttemptId: string; sha256: string;
}): { attemptId: string } | undefined {
  const row = conn.prepare(
    "SELECT attempt_id FROM collaboration_revisions WHERE attempt_id=? AND artifact_sha256=? AND tenant_id=? AND project_id=? AND artifact_id=? AND receipt_type IN ('integrated','revision') LIMIT 1",
  ).get(query.reviewAttemptId, query.sha256.toLowerCase(), query.tenantId, query.projectId, query.artifactId) as { attempt_id?: string } | undefined;
  return row?.attempt_id === undefined ? undefined : { attemptId: String(row.attempt_id) };
}

// ── review_attempts ────────────────────────────────────────────────────

const ATTEMPT_COLUMNS = 'attempt_id,plan_id,tenant_id,project_id,artifact_id,formation_id,idempotency_key,state,staging_dir,reservation_key,fence_token,fence_epoch,superseded_by_attempt_id,close_reason,created_at,closed_at';
const ATTEMPT_SELECT = `SELECT ${ATTEMPT_COLUMNS} FROM review_attempts`;

const decodeAttemptRow = (row: PgRow): ReviewAttemptRow => ({
  attemptId: text(row.attempt_id),
  planId: text(row.plan_id),
  tenantId: text(row.tenant_id),
  projectId: text(row.project_id),
  artifactId: text(row.artifact_id),
  formationId: text(row.formation_id),
  idempotencyKey: text(row.idempotency_key),
  state: text(row.state) as CollaborationRevisionStage,
  stagingDir: text(row.staging_dir),
  reservationKey: text(row.reservation_key),
  fenceToken: text(row.fence_token),
  fenceEpoch: revisionOf(row.fence_epoch),
  supersededByAttemptId: textOrNull(row.superseded_by_attempt_id),
  closeReason: textOrNull(row.close_reason),
  createdAt: text(row.created_at),
  closedAt: textOrNull(row.closed_at),
});

const sameAttemptCore = (left: ReviewAttemptRow, right: ReviewAttemptRow): boolean =>
  left.attemptId === right.attemptId
  && left.planId === right.planId
  && left.tenantId === right.tenantId
  && left.projectId === right.projectId
  && left.artifactId === right.artifactId
  && left.formationId === right.formationId
  && left.stagingDir === right.stagingDir
  && left.reservationKey === right.reservationKey
  && left.fenceToken === right.fenceToken
  && left.fenceEpoch === right.fenceEpoch;

export function reviewAttemptGet(conn: PgConnection, attemptId: string): ReviewAttemptRow | undefined {
  const row = conn.prepare(`${ATTEMPT_SELECT} WHERE attempt_id=?`).get(attemptId) as PgRow | undefined;
  return row === undefined ? undefined : decodeAttemptRow(row);
}

export function reviewAttemptGetByPlanId(conn: PgConnection, planId: string): ReviewAttemptRow | undefined {
  const row = conn.prepare(`${ATTEMPT_SELECT} WHERE plan_id=? ORDER BY created_at DESC, attempt_id DESC LIMIT 1`)
    .get(planId) as PgRow | undefined;
  return row === undefined ? undefined : decodeAttemptRow(row);
}

export function reviewAttemptGetByIdempotencyKey(conn: PgConnection, idempotencyKey: string): ReviewAttemptRow | undefined {
  const row = conn.prepare(`${ATTEMPT_SELECT} WHERE idempotency_key=?`).get(idempotencyKey) as PgRow | undefined;
  return row === undefined ? undefined : decodeAttemptRow(row);
}

export function reviewAttemptListByIdentity(conn: PgConnection, query: { artifactId: string; tenantId?: string; projectId?: string }): ReviewAttemptRow[] {
  const clauses = ['artifact_id=?'];
  const params: string[] = [query.artifactId];
  if (query.tenantId !== undefined) { clauses.push('tenant_id=?'); params.push(query.tenantId); }
  if (query.projectId !== undefined) { clauses.push('project_id=?'); params.push(query.projectId); }
  const rows = conn.prepare(`${ATTEMPT_SELECT} WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, attempt_id DESC`)
    .all(...params) as PgRow[];
  return rows.map(decodeAttemptRow);
}

export function reviewAttemptMaxFenceEpoch(conn: PgConnection, identity: { tenantId: string; projectId: string; artifactId: string }): number {
  const row = conn.prepare('SELECT COALESCE(MAX(fence_epoch),0) AS max_epoch FROM review_attempts WHERE tenant_id=? AND project_id=? AND artifact_id=?')
    .get(identity.tenantId, identity.projectId, identity.artifactId) as { max_epoch?: string | number | null } | undefined;
  const raw = row?.max_epoch;
  return raw === null || raw === undefined ? 0 : Number(raw);
}

export function reviewAttemptCurrentFence(conn: PgConnection, identity: { tenantId: string; projectId: string; artifactId: string }): ReviewAttemptRow | undefined {
  const row = conn.prepare(`${ATTEMPT_SELECT} WHERE tenant_id=? AND project_id=? AND artifact_id=? ORDER BY fence_epoch DESC, created_at DESC, attempt_id DESC LIMIT 1`)
    .get(identity.tenantId, identity.projectId, identity.artifactId) as PgRow | undefined;
  return row === undefined ? undefined : decodeAttemptRow(row);
}

export function reviewAttemptInsert(conn: PgConnection, row: ReviewAttemptRow): { row: ReviewAttemptRow; inserted: boolean; replayed: boolean } {
  nonEmpty(row.attemptId, 'attemptId');
  nonEmpty(row.planId, 'planId');
  nonEmpty(row.tenantId, 'tenantId');
  nonEmpty(row.projectId, 'projectId');
  nonEmpty(row.artifactId, 'artifactId');
  nonEmpty(row.formationId, 'formationId');
  nonEmpty(row.idempotencyKey, 'idempotencyKey');
  nonEmpty(row.stagingDir, 'stagingDir');
  nonEmpty(row.reservationKey, 'reservationKey');
  nonEmpty(row.fenceToken, 'fenceToken');
  if (!Number.isSafeInteger(row.fenceEpoch) || row.fenceEpoch < 1) throw new PlatformError('FINAL_RECEIPT_INVALID', 'fenceEpoch:shape');
  if (!COLLABORATION_REVISION_STAGES.includes(row.state)) throw new PlatformError('FINAL_RECEIPT_INVALID', `state=${row.state}`);
  nonEmpty(row.createdAt, 'createdAt');
  const existingByKey = reviewAttemptGetByIdempotencyKey(conn, row.idempotencyKey);
  if (existingByKey !== undefined) {
    if (sameAttemptCore(existingByKey, row)) return { row: existingByKey, inserted: false, replayed: true };
    throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `review attempt idempotencyKey=${row.idempotencyKey}`);
  }
  try {
    conn.prepare(`INSERT INTO review_attempts(${ATTEMPT_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      row.attemptId, row.planId, row.tenantId, row.projectId, row.artifactId, row.formationId, row.idempotencyKey,
      row.state, row.stagingDir, row.reservationKey, row.fenceToken, row.fenceEpoch,
      row.supersededByAttemptId, row.closeReason, row.createdAt, row.closedAt,
    );
  } catch (error) {
    if (!isUnique(error)) throw error;
    const message = constraintOf(error);
    if (message.includes('review_attempts_idempotency_uq')) {
      const existing = reviewAttemptGetByIdempotencyKey(conn, row.idempotencyKey);
      if (existing !== undefined && sameAttemptCore(existing, row)) return { row: existing, inserted: false, replayed: true };
      throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `review attempt idempotencyKey=${row.idempotencyKey}`);
    }
    if (message.includes('review_attempts_pkey')) {
      throw new PlatformError('FINAL_RECEIPT_CONFLICT', `attemptId=${row.attemptId} already exists`);
    }
    throw error;
  }
  return { row, inserted: true, replayed: false };
}

/** 状态流转：已替代的旧 attempt 一律拒绝写（FENCE_STALE_WRITE_REJECTED）。 */
export function reviewAttemptUpdateState(conn: PgConnection, attemptId: string, state: CollaborationRevisionStage): ReviewAttemptRow {
  if (!COLLABORATION_REVISION_STAGES.includes(state)) throw new PlatformError('FINAL_RECEIPT_INVALID', `state=${state}`);
  const result = conn.prepare('UPDATE review_attempts SET state=? WHERE attempt_id=? AND superseded_by_attempt_id IS NULL').run(state, attemptId);
  if (changesOf(result) !== 1) {
    const current = reviewAttemptGet(conn, attemptId);
    if (current === undefined) throw new PlatformError('FINAL_RECEIPT_INVALID', `attempt not found: ${attemptId}`);
    throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `attempt ${attemptId} superseded`);
  }
  const row = reviewAttemptGet(conn, attemptId);
  if (row === undefined) throw new PlatformError('FINAL_RECEIPT_INVALID', `attempt missing: ${attemptId}`);
  return row;
}

/** 受控接管：CAS 标记旧 attempt 已被替代并关闭；二次接管/并发失败拒绝。 */
export function reviewAttemptSupersede(conn: PgConnection, input: {
  attemptId: string;
  supersededByAttemptId: string;
  closeReason: string;
  closedAt: string;
  state?: CollaborationRevisionStage;
}): ReviewAttemptRow {
  nonEmpty(input.attemptId, 'attemptId');
  nonEmpty(input.supersededByAttemptId, 'supersededByAttemptId');
  nonEmpty(input.closeReason, 'closeReason');
  nonEmpty(input.closedAt, 'closedAt');
  const result = conn.prepare(
    'UPDATE review_attempts SET superseded_by_attempt_id=?, close_reason=?, closed_at=?, state=COALESCE(?, state) WHERE attempt_id=? AND superseded_by_attempt_id IS NULL',
  ).run(input.supersededByAttemptId, input.closeReason, input.closedAt, input.state ?? null, input.attemptId);
  if (changesOf(result) !== 1) {
    const current = reviewAttemptGet(conn, input.attemptId);
    if (current === undefined) throw new PlatformError('FINAL_RECEIPT_INVALID', `attempt not found: ${input.attemptId}`);
    throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `attempt ${input.attemptId} already superseded`);
  }
  const row = reviewAttemptGet(conn, input.attemptId);
  if (row === undefined) throw new PlatformError('FINAL_RECEIPT_INVALID', `attempt missing: ${input.attemptId}`);
  return row;
}

// ── write_reservations ────────────────────────────────────────────────

const RESERVATION_COLUMNS = 'reservation_id,idempotency_key,artifact_key,target_key,relative_path,owner,attempt_id,revision,lease_expires_at,fence_token,fence_epoch,expected_sha256,expected_size_bytes,actual_sha256,actual_size_bytes,state,reason,created_at,updated_at';
const RESERVATION_SELECT = `SELECT ${RESERVATION_COLUMNS} FROM write_reservations`;

const digestOf = (sha: unknown, size: unknown): WriteReservationDigest | null => {
  if (sha === null || sha === undefined || size === null || size === undefined) return null;
  return { sha256: String(sha), sizeBytes: Number(size) };
};

const decodeReservationRow = (row: PgRow): WriteReservationRow => ({
  reservationId: text(row.reservation_id),
  idempotencyKey: text(row.idempotency_key),
  artifactKey: textOrNull(row.artifact_key),
  targetKey: text(row.target_key),
  relativePath: text(row.relative_path),
  owner: text(row.owner),
  attemptId: text(row.attempt_id),
  revision: revisionOf(row.revision),
  leaseExpiresAt: text(row.lease_expires_at),
  fenceToken: text(row.fence_token),
  fenceEpoch: revisionOf(row.fence_epoch),
  expectedDigest: digestOf(row.expected_sha256, row.expected_size_bytes),
  actualDigest: digestOf(row.actual_sha256, row.actual_size_bytes),
  state: text(row.state) as WriteReservationState,
  reason: textOrNull(row.reason),
  createdAt: text(row.created_at),
  updatedAt: text(row.updated_at),
});

const sameReservationCore = (left: WriteReservationRow, right: WriteReservationRow): boolean =>
  left.idempotencyKey === right.idempotencyKey
  && left.targetKey === right.targetKey
  && left.relativePath === right.relativePath
  && left.owner === right.owner
  && left.attemptId === right.attemptId
  && left.revision === right.revision
  && JSON.stringify(left.expectedDigest) === JSON.stringify(right.expectedDigest);

export function writeReservationGet(conn: PgConnection, reservationId: string): WriteReservationRow | undefined {
  const row = conn.prepare(`${RESERVATION_SELECT} WHERE reservation_id=?`).get(reservationId) as PgRow | undefined;
  return row === undefined ? undefined : decodeReservationRow(row);
}

export function writeReservationGetByIdempotencyKey(conn: PgConnection, idempotencyKey: string): WriteReservationRow | undefined {
  const row = conn.prepare(`${RESERVATION_SELECT} WHERE idempotency_key=?`).get(idempotencyKey) as PgRow | undefined;
  return row === undefined ? undefined : decodeReservationRow(row);
}

export function writeReservationLatestForTarget(conn: PgConnection, targetKey: string): WriteReservationRow | undefined {
  const row = conn.prepare(`${RESERVATION_SELECT} WHERE target_key=? ORDER BY fence_epoch DESC, created_at DESC, reservation_id DESC LIMIT 1`)
    .get(targetKey) as PgRow | undefined;
  return row === undefined ? undefined : decodeReservationRow(row);
}

export function writeReservationListForTarget(conn: PgConnection, targetKey: string): WriteReservationRow[] {
  const rows = conn.prepare(`${RESERVATION_SELECT} WHERE target_key=? ORDER BY fence_epoch ASC, created_at ASC`)
    .all(targetKey) as PgRow[];
  return rows.map(decodeReservationRow);
}

export function writeReservationListByState(conn: PgConnection, state: WriteReservationState): WriteReservationRow[] {
  const rows = conn.prepare(`${RESERVATION_SELECT} WHERE state=? ORDER BY updated_at ASC`).all(state) as PgRow[];
  return rows.map(decodeReservationRow);
}

export function writeReservationMaxFenceEpoch(conn: PgConnection, targetKey: string): number {
  const row = conn.prepare('SELECT COALESCE(MAX(fence_epoch),0) AS max_epoch FROM write_reservations WHERE target_key=?')
    .get(targetKey) as { max_epoch?: string | number | null } | undefined;
  const raw = row?.max_epoch;
  return raw === null || raw === undefined ? 0 : Number(raw);
}

export function writeReservationInsert(conn: PgConnection, row: WriteReservationRow): { row: WriteReservationRow; inserted: boolean; replayed: boolean } {
  nonEmpty(row.reservationId, 'reservationId');
  nonEmpty(row.idempotencyKey, 'idempotencyKey');
  nonEmpty(row.targetKey, 'targetKey');
  assertWorkspaceRelativePath(row.relativePath);
  nonEmpty(row.owner, 'owner');
  nonEmpty(row.attemptId, 'attemptId');
  if (!Number.isSafeInteger(row.revision) || row.revision < 1) throw new PlatformError('FINAL_RECEIPT_INVALID', 'revision:shape');
  nonEmpty(row.leaseExpiresAt, 'leaseExpiresAt');
  nonEmpty(row.fenceToken, 'fenceToken');
  if (!Number.isSafeInteger(row.fenceEpoch) || row.fenceEpoch < 1) throw new PlatformError('FINAL_RECEIPT_INVALID', 'fenceEpoch:shape');
  if (!WRITE_RESERVATION_STATES.includes(row.state)) throw new PlatformError('FINAL_RECEIPT_INVALID', `state=${row.state}`);
  nonEmpty(row.createdAt, 'createdAt');
  nonEmpty(row.updatedAt, 'updatedAt');
  if (row.expectedDigest !== null) shaOrThrow(row.expectedDigest.sha256, 'expectedDigest.sha256');
  if (row.actualDigest !== null) shaOrThrow(row.actualDigest.sha256, 'actualDigest.sha256');
  const existingByKey = writeReservationGetByIdempotencyKey(conn, row.idempotencyKey);
  if (existingByKey !== undefined) {
    if (sameReservationCore(existingByKey, row)) return { row: existingByKey, inserted: false, replayed: true };
    throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `write reservation idempotencyKey=${row.idempotencyKey}`);
  }
  const latest = writeReservationLatestForTarget(conn, row.targetKey);
  if (latest !== undefined && (HASHED_TERMINAL_STATES as readonly string[]).includes(latest.state)) {
    if (latest.state === 'WRITE_RECONCILE_UNCERTAIN') {
      throw new PlatformError('WRITE_RECONCILE_UNCERTAIN', `target=${row.relativePath}`);
    }
    throw new PlatformError('WRITE_RESERVED', `target=${row.relativePath} held by ${latest.reservationId}`);
  }
  try {
    conn.prepare(
      `INSERT INTO write_reservations(${RESERVATION_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      row.reservationId, row.idempotencyKey, row.artifactKey, row.targetKey, row.relativePath, row.owner,
      row.attemptId, row.revision, row.leaseExpiresAt, row.fenceToken, row.fenceEpoch,
      row.expectedDigest?.sha256 ?? null, row.expectedDigest?.sizeBytes ?? null,
      row.actualDigest?.sha256 ?? null, row.actualDigest?.sizeBytes ?? null,
      row.state, row.reason, row.createdAt, row.updatedAt,
    );
  } catch (error) {
    if (!isUnique(error)) throw error;
    const message = constraintOf(error);
    if (message.includes('write_reservations_idempotency_uq')) {
      const existing = writeReservationGetByIdempotencyKey(conn, row.idempotencyKey);
      if (existing !== undefined && sameReservationCore(existing, row)) return { row: existing, inserted: false, replayed: true };
      throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `write reservation idempotencyKey=${row.idempotencyKey}`);
    }
    if (message.includes('write_reservations_target_active_uq')) {
      const active = writeReservationLatestForTarget(conn, row.targetKey);
      if (active?.state === 'WRITE_RECONCILE_UNCERTAIN') {
        throw new PlatformError('WRITE_RECONCILE_UNCERTAIN', `target=${row.relativePath}`);
      }
      throw new PlatformError('WRITE_RESERVED', `target=${row.relativePath} already occupied`);
    }
    if (message.includes('write_reservations_pkey')) {
      throw new PlatformError('FINAL_RECEIPT_CONFLICT', `reservationId=${row.reservationId} already exists`);
    }
    throw error;
  }
  return { row, inserted: true, replayed: false };
}

/** 预留状态 CAS 迁移：校验当前 fenceToken 与前置状态；命中行数必须为 1。
 *  expectedDigest/actualDigest 等摘要列按补丁写入；reason 传 undefined 保留原值。 */
export function writeReservationTransition(conn: PgConnection, input: {
  reservationId: string;
  from: readonly WriteReservationState[];
  to: WriteReservationState;
  fenceToken?: string;
  reason?: string | null;
  actualDigest?: WriteReservationDigest | null;
  updatedAt: string;
}): WriteReservationRow {
  if (!WRITE_RESERVATION_STATES.includes(input.to)) throw new PlatformError('FINAL_RECEIPT_INVALID', `state=${input.to}`);
  const current = writeReservationGet(conn, input.reservationId);
  if (current === undefined) throw new PlatformError('WRITE_RESERVED', `reservation not found: ${input.reservationId}`);
  if (input.fenceToken !== undefined) {
    const latest = writeReservationLatestForTarget(conn, current.targetKey);
    if (latest === undefined || latest.fenceToken !== input.fenceToken || current.fenceToken !== input.fenceToken) {
      throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `reservation ${current.reservationId}`);
    }
  }
  if (!input.from.includes(current.state)) {
    throw new PlatformError('WRITE_RESERVED', `reservation ${current.reservationId} state=${current.state}`);
  }
  const reason = input.reason === undefined ? null : input.reason;
  const actualSha = input.actualDigest === undefined || input.actualDigest === null ? null : input.actualDigest.sha256;
  const actualSize = input.actualDigest === undefined || input.actualDigest === null ? null : input.actualDigest.sizeBytes;
  const result = conn.prepare(
    `UPDATE write_reservations SET state=?, reason=COALESCE(?, reason),
       actual_sha256=COALESCE(?, actual_sha256), actual_size_bytes=COALESCE(?, actual_size_bytes), updated_at=?
     WHERE reservation_id=? AND state=? AND fence_token=?`,
  ).run(input.to, reason, actualSha, actualSize, input.updatedAt, input.reservationId, current.state, current.fenceToken);
  if (changesOf(result) !== 1) {
    throw new PlatformError('WRITE_RESERVED', `reservation ${input.reservationId} concurrent transition lost`);
  }
  const next = writeReservationGet(conn, input.reservationId);
  if (next === undefined) throw new PlatformError('WRITE_RESERVED', `reservation missing after transition: ${input.reservationId}`);
  return next;
}

// ── CR02/CR03/CR04 补充：快照 CAS 更新、接管前驱查询、QC 明确结论持久化查询 ──

/** 计划快照 payload CAS 更新：仅当该行仍归属期望 plan/attempt/fence 时覆盖；
 *  旧写（旧 attempt / 旧 fence / 已前进的修订）一律 FENCE_STALE_WRITE_REJECTED，绝不覆盖新快照。 */
export function collaborationRevisionUpdatePayloadGuarded(conn: PgConnection, receiptId: string, payload: string, expected: {
  planId: string;
  attemptId: string;
  fenceToken: string;
}): CollaborationRevisionRow {
  nonEmpty(receiptId, 'receiptId');
  nonEmpty(payload, 'payload', PLAN_PAYLOAD_MAX);
  nonEmpty(expected.planId, 'planId');
  nonEmpty(expected.attemptId, 'attemptId');
  nonEmpty(expected.fenceToken, 'fenceToken');
  const current = collaborationRevisionGetByReceiptId(conn, receiptId);
  if (current === undefined) throw new PlatformError('FINAL_RECEIPT_INVALID', `collaboration revision not found: ${receiptId}`);
  if (current.planId !== expected.planId || current.attemptId !== expected.attemptId || current.fenceToken !== expected.fenceToken) {
    throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `collaboration snapshot stale: ${receiptId}`);
  }
  const result = conn.prepare(
    'UPDATE collaboration_revisions SET payload=? WHERE receipt_id=? AND plan_id=? AND attempt_id=? AND fence_token=?',
  ).run(payload, receiptId, expected.planId, expected.attemptId, expected.fenceToken);
  if (changesOf(result) !== 1) {
    throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `collaboration snapshot concurrent write lost: ${receiptId}`);
  }
  const row = collaborationRevisionGetByReceiptId(conn, receiptId);
  if (row === undefined) throw new PlatformError('FINAL_RECEIPT_INVALID', `collaboration revision missing: ${receiptId}`);
  return row;
}

/** 受控接管前驱 attempt：被 nextAttemptId 替代的那一条；多条歧义 fail-closed。 */
export function reviewAttemptGetPredecessor(conn: PgConnection, nextAttemptId: string): ReviewAttemptRow | undefined {
  nonEmpty(nextAttemptId, 'nextAttemptId');
  const rows = conn.prepare(
    `${ATTEMPT_SELECT} WHERE superseded_by_attempt_id=? ORDER BY created_at DESC, attempt_id DESC LIMIT 2`,
  ).all(nextAttemptId) as PgRow[];
  if (rows.length > 1) {
    throw new PlatformError('FINAL_RECEIPT_CONFLICT', `review attempt ambiguous predecessor: ${nextAttemptId}`);
  }
  return rows.length === 0 ? undefined : decodeAttemptRow(rows[0]);
}

/** 计划快照 payload 中的 QC 明确结论（AP 查询契约；缺字段一律 null，不推定批准）。 */
export interface PersistedQcVerdict {
  schemaVersion: 'collaboration-qc-verdict/v1';
  decisionId: string;
  decision: 'approve' | 'request_revision';
  verdict: 'APPROVED' | 'REQUEST_REVISION';
  targetRevision: number;
  targetSha256: string;
  targetReceiptId: string;
  receiptId: string;
  reportDigest: string;
  reviewAttemptId: string;
  planId: string;
  actorId: string;
  roleId: string;
  decidedAt: string;
}

const QC_VERDICT_SCHEMA = 'collaboration-qc-verdict/v1';

const nonEmptyStringField = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' && value.length <= 4096 ? value : null;

/** 严格解析 payload 顶层的 qcVerdict：任一字段缺失/形状不符/结论不一致返回 null（fail-closed）。 */
export function parsePersistedQcVerdict(payload: string): PersistedQcVerdict | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const raw = (parsed as { qcVerdict?: unknown }).qcVerdict;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (v.schemaVersion !== QC_VERDICT_SCHEMA) return null;
  if (v.decision !== 'approve' && v.decision !== 'request_revision') return null;
  if (v.verdict !== 'APPROVED' && v.verdict !== 'REQUEST_REVISION') return null;
  if ((v.decision === 'approve') !== (v.verdict === 'APPROVED')) return null;
  const decisionId = nonEmptyStringField(v.decisionId);
  const targetReceiptId = nonEmptyStringField(v.targetReceiptId);
  const receiptId = nonEmptyStringField(v.receiptId);
  const reviewAttemptId = nonEmptyStringField(v.reviewAttemptId);
  const planId = nonEmptyStringField(v.planId);
  const actorId = nonEmptyStringField(v.actorId);
  const roleId = nonEmptyStringField(v.roleId);
  const decidedAt = nonEmptyStringField(v.decidedAt);
  const targetSha256 = typeof v.targetSha256 === 'string' ? v.targetSha256 : '';
  const reportDigest = typeof v.reportDigest === 'string' ? v.reportDigest : '';
  const targetRevision = typeof v.targetRevision === 'number' && Number.isSafeInteger(v.targetRevision) && v.targetRevision >= 1
    ? v.targetRevision
    : 0;
  if (
    decisionId === null || targetReceiptId === null || receiptId === null || reviewAttemptId === null
    || planId === null || actorId === null || roleId === null || decidedAt === null
    || !HEX64.test(targetSha256) || !HEX64.test(reportDigest) || targetRevision < 1
    || Number.isNaN(Date.parse(decidedAt))
  ) return null;
  return {
    schemaVersion: QC_VERDICT_SCHEMA,
    decisionId,
    decision: v.decision,
    verdict: v.verdict,
    targetRevision,
    targetSha256,
    targetReceiptId,
    receiptId,
    reportDigest,
    reviewAttemptId,
    planId,
    actorId,
    roleId,
    decidedAt,
  };
}

/** 供 AP 查询的 QC 明确结论：只认未替代 attempt 的最新 qc 行 + 显式 qcVerdict 字段，
 *  且目标 revision/sha 与查询一致；任何字段缺失、旧版被后续行覆盖或 attempt 已替代均返回 undefined。 */
export function collaborationRevisionFindQcVerdict(conn: PgConnection, query: {
  tenantId: string;
  projectId: string;
  artifactId: string;
  reviewAttemptId: string;
  targetRevision: number;
  targetSha256: string;
}): PersistedQcVerdict | undefined {
  nonEmpty(query.tenantId, 'tenantId');
  nonEmpty(query.projectId, 'projectId');
  nonEmpty(query.artifactId, 'artifactId');
  nonEmpty(query.reviewAttemptId, 'reviewAttemptId');
  if (!Number.isSafeInteger(query.targetRevision) || query.targetRevision < 1) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', 'targetRevision:shape');
  }
  const targetSha = shaOrThrow(query.targetSha256, 'targetSha256').toLowerCase();
  const attempt = reviewAttemptGet(conn, query.reviewAttemptId);
  if (
    attempt === undefined
    || attempt.tenantId !== query.tenantId
    || attempt.projectId !== query.projectId
    || attempt.artifactId !== query.artifactId
    || attempt.supersededByAttemptId !== null
  ) return undefined;
  const latest = conn.prepare(
    `${REVISION_SELECT} WHERE attempt_id=? AND tenant_id=? AND project_id=? AND artifact_id=? ORDER BY revision DESC, created_at DESC LIMIT 1`,
  ).get(query.reviewAttemptId, query.tenantId, query.projectId, query.artifactId) as PgRow | undefined;
  if (latest === undefined) return undefined;
  const row = decodeRevisionRow(latest);
  if (row.receiptType !== 'qc' || row.artifactSha256.toLowerCase() !== targetSha) return undefined;
  if (row.stage !== 'APPROVED' && row.stage !== 'REVISE' && row.stage !== 'ESCALATED') return undefined;
  const verdict = parsePersistedQcVerdict(row.payload);
  if (verdict === null) return undefined;
  if (
    verdict.planId !== attempt.planId
    || verdict.reviewAttemptId !== query.reviewAttemptId
    || verdict.receiptId !== row.receiptId
    || verdict.targetRevision !== query.targetRevision
    || verdict.targetSha256.toLowerCase() !== targetSha
  ) return undefined;
  if (verdict.decision === 'approve' && row.stage !== 'APPROVED') return undefined;
  if (verdict.decision === 'request_revision' && row.stage === 'APPROVED') return undefined;
  return verdict;
}

// ── K6：按真实物化版读写/失效 delivery_eligibility（唯一键 tenant+project+artifact+revision+attempt 不支持同键再插，生命周期状态原位迁移） ──

export interface StoredEligibilityRow {
  eligibilityId: string;
  tenantId: string;
  projectId: string;
  artifactId: string;
  revision: number;
  reviewAttemptId: string;
  state: 'ELIGIBLE' | 'INELIGIBLE' | 'REVOKED';
  frozenAt: string;
  snapshotDigest: string;
  recheckedAt: string | null;
  validUntil: string | null;
  supersededByAttempt: string | null;
  createdAt: string;
}

const ELIGIBILITY_COLUMNS = 'eligibility_id,tenant_id,project_id,artifact_id,revision,review_attempt_id,state,frozen_at,snapshot_digest,rechecked_at,valid_until,superseded_by_attempt,created_at';
const ELIGIBILITY_SELECT = `SELECT ${ELIGIBILITY_COLUMNS} FROM delivery_eligibility`;

const decodeEligibilityRow = (row: PgRow): StoredEligibilityRow => {
  const state = String(row.state);
  if (state !== 'ELIGIBLE' && state !== 'INELIGIBLE' && state !== 'REVOKED') {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `eligibility state=${state}`);
  }
  return {
    eligibilityId: text(row.eligibility_id),
    tenantId: text(row.tenant_id),
    projectId: text(row.project_id),
    artifactId: text(row.artifact_id),
    revision: revisionOf(row.revision),
    reviewAttemptId: text(row.review_attempt_id),
    state,
    frozenAt: text(row.frozen_at),
    snapshotDigest: text(row.snapshot_digest),
    recheckedAt: textOrNull(row.rechecked_at),
    validUntil: textOrNull(row.valid_until),
    supersededByAttempt: textOrNull(row.superseded_by_attempt),
    createdAt: text(row.created_at),
  };
};

export function deliveryEligibilityGet(conn: PgConnection, query: {
  tenantId: string; projectId: string; artifactId: string; revision: number; reviewAttemptId: string;
}): StoredEligibilityRow | undefined {
  const revision = revisionOf(query.revision);
  const row = conn.prepare(
    `${ELIGIBILITY_SELECT} WHERE tenant_id=? AND project_id=? AND artifact_id=? AND revision=? AND review_attempt_id=? LIMIT 1`,
  ).get(query.tenantId, query.projectId, query.artifactId, revision, query.reviewAttemptId) as PgRow | undefined;
  return row === undefined ? undefined : decodeEligibilityRow(row);
}

export function deliveryEligibilityListForAttempt(conn: PgConnection, query: {
  tenantId: string; projectId: string; artifactId: string; reviewAttemptId: string;
}): StoredEligibilityRow[] {
  const rows = conn.prepare(
    `${ELIGIBILITY_SELECT} WHERE tenant_id=? AND project_id=? AND artifact_id=? AND review_attempt_id=? ORDER BY revision ASC, created_at ASC`,
  ).all(query.tenantId, query.projectId, query.artifactId, query.reviewAttemptId) as PgRow[];
  return rows.map(decodeEligibilityRow);
}

const revokeEligibility = (conn: PgConnection, input: {
  tenantId: string; projectId: string; artifactId: string; reviewAttemptId: string;
  revisions?: readonly number[]; supersededByAttempt: string | null; recheckedAt: string;
}): number => {
  nonEmpty(input.tenantId, 'tenantId'); nonEmpty(input.projectId, 'projectId');
  nonEmpty(input.artifactId, 'artifactId'); nonEmpty(input.reviewAttemptId, 'reviewAttemptId');
  nonEmpty(input.recheckedAt, 'recheckedAt');
  const clauses = ['tenant_id=?', 'project_id=?', 'artifact_id=?', 'review_attempt_id=?', "state='ELIGIBLE'"];
  const params: Array<string | number> = [input.tenantId, input.projectId, input.artifactId, input.reviewAttemptId];
  if (input.revisions !== undefined) {
    if (input.revisions.length === 0) return 0;
    const revisions = input.revisions.map((revision) => revisionOf(revision));
    clauses.push(`revision IN (${revisions.map(() => '?').join(',')})`);
    params.push(...revisions);
  }
  const result = conn.prepare(
    `UPDATE delivery_eligibility SET state='REVOKED', superseded_by_attempt=?, rechecked_at=? WHERE ${clauses.join(' AND ')}`,
  ).run(input.supersededByAttempt, input.recheckedAt, ...params);
  return Number((result as { changes?: number; rowCount?: number }).changes ?? (result as { rowCount?: number }).rowCount ?? 0);
};

export function deliveryEligibilityRevokeForAttempt(conn: PgConnection, input: {
  tenantId: string; projectId: string; artifactId: string; reviewAttemptId: string;
  supersededByAttempt: string | null; recheckedAt: string;
}): number {
  return revokeEligibility(conn, input);
}

export function deliveryEligibilityRevokeRevisions(conn: PgConnection, input: {
  tenantId: string; projectId: string; artifactId: string; reviewAttemptId: string;
  revisions: readonly number[]; supersededByAttempt: string | null; recheckedAt: string;
}): number {
  return revokeEligibility(conn, input);
}
