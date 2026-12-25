/** EL-03 消费授权账本 delivery_consumer_grants 的 PG 读写（DDL 见
 *  pg/migrations/el-03-consumer-grants.sql，expand-only 幂等可重放）。
 *  只做存储与形状解码；授权判定/幂等/审计在 consumer-grant-service 与 final-receipt-production。
 *  全部函数收 db 参数，使用与现有 PG 域相同的 `?` 占位符约定。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import { collaborationRevisionFindQcVerdict } from '../pg/store/collaboration-revisions.js';
import { RECEIPT_PURPOSES, type ReceiptPurpose } from './final-receipt.js';

export type ConsumerGrantState = 'ACTIVE' | 'REVOKED';

export interface ConsumerGrantRow {
  grantId: string;
  tenantId: string;
  projectId: string;
  artifactId: string;
  revision: number;
  artifactSha256: string;
  consumerRunId: string;
  purpose: ReceiptPurpose;
  state: ConsumerGrantState;
  idempotencyKey: string;
  authorizedBy: string;
  authorizedAt: string;
  expiresAt: string;
  revokedBy: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConsumerGrantLookup {
  tenantId: string;
  projectId: string;
  consumerRunId: string;
  purpose: ReceiptPurpose;
}

export interface ConsumerGrantExactLookup extends ConsumerGrantLookup {
  artifactId: string;
  revision: number;
  artifactSha256: string;
}

const HEX64 = /^[a-f0-9]{64}$/;
const GRANT_COLUMNS = `grant_id,tenant_id,project_id,artifact_id,revision,artifact_sha256,consumer_run_id,purpose,
  state,idempotency_key,authorized_by,authorized_at,expires_at,revoked_by,revoked_at,revoke_reason,created_at,updated_at`;

const nullableText = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const textOf = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim() === '') throw new PlatformError('FINAL_RECEIPT_INVALID', `consumer-grant.${field}:shape`);
  return value;
};
const purposeOf = (value: unknown): ReceiptPurpose => {
  const raw = String(value);
  if (!(RECEIPT_PURPOSES as readonly string[]).includes(raw)) throw new PlatformError('FINAL_RECEIPT_INVALID', `consumer-grant.purpose:${raw}`);
  return raw as ReceiptPurpose;
};

const decodeRow = (row: Record<string, unknown>): ConsumerGrantRow => ({
  grantId: textOf(row.grant_id, 'grantId'),
  tenantId: textOf(row.tenant_id, 'tenantId'),
  projectId: textOf(row.project_id, 'projectId'),
  artifactId: textOf(row.artifact_id, 'artifactId'),
  revision: Number(row.revision),
  artifactSha256: textOf(row.artifact_sha256, 'artifactSha256').toLowerCase(),
  consumerRunId: textOf(row.consumer_run_id, 'consumerRunId'),
  purpose: purposeOf(row.purpose),
  state: row.state === 'REVOKED' ? 'REVOKED' : 'ACTIVE',
  idempotencyKey: textOf(row.idempotency_key, 'idempotencyKey'),
  authorizedBy: textOf(row.authorized_by, 'authorizedBy'),
  authorizedAt: textOf(row.authorized_at, 'authorizedAt'),
  expiresAt: textOf(row.expires_at, 'expiresAt'),
  revokedBy: nullableText(row.revoked_by),
  revokedAt: nullableText(row.revoked_at),
  revokeReason: nullableText(row.revoke_reason),
  createdAt: textOf(row.created_at, 'createdAt'),
  updatedAt: textOf(row.updated_at, 'updatedAt'),
});

/** 授权现行有效：ACTIVE 且 expires_at 是合法时刻且晚于 now（过期即失效，不靠调用者判断）。 */
export function consumerGrantIsLive(row: ConsumerGrantRow, now: string): boolean {
  if (row.state !== 'ACTIVE') return false;
  const expires = Date.parse(row.expiresAt);
  const current = Date.parse(now);
  if (Number.isNaN(expires) || Number.isNaN(current)) return false;
  return expires > current;
}

/** 按 grantId 取账本行（只读）；不存在返回 undefined。 */
export function consumerGrantGet(db: PgConnection, grantId: string): ConsumerGrantRow | undefined {
  const row = db.prepare(`SELECT ${GRANT_COLUMNS} FROM delivery_consumer_grants WHERE grant_id=? LIMIT 1`).get(grantId) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : decodeRow(row);
}

/** 按 (tenantId, idempotencyKey) 取既有授权（幂等重放/冲突判定）。 */
export function consumerGrantFindByIdempotencyKey(
  db: PgConnection,
  tenantId: string,
  idempotencyKey: string,
): ConsumerGrantRow | undefined {
  const row = db.prepare(
    `SELECT ${GRANT_COLUMNS} FROM delivery_consumer_grants WHERE tenant_id=? AND idempotency_key=? LIMIT 1`,
  ).get(tenantId, idempotencyKey) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : decodeRow(row);
}

const isUniqueViolation = (error: unknown): boolean => {
  const code = (error as { code?: unknown }).code;
  const message = String((error as { message?: unknown }).message ?? '');
  return code === '23505' || /duplicate key|unique constraint|UNIQUE/i.test(message);
};

/** 插入授权行；唯一冲突（并发同幂等键）抛 FINAL_RECEIPT_CONFLICT 由服务重读判定重放/冲突。 */
export function consumerGrantInsert(db: PgConnection, row: ConsumerGrantRow): void {
  try {
    db.prepare(
      `INSERT INTO delivery_consumer_grants(${GRANT_COLUMNS})
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      row.grantId, row.tenantId, row.projectId, row.artifactId, row.revision, row.artifactSha256,
      row.consumerRunId, row.purpose, row.state, row.idempotencyKey, row.authorizedBy, row.authorizedAt,
      row.expiresAt, row.revokedBy, row.revokedAt, row.revokeReason, row.createdAt, row.updatedAt,
    );
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new PlatformError('FINAL_RECEIPT_CONFLICT', `consumer-grant:idempotency-race ${row.idempotencyKey}`);
    }
    throw error;
  }
}

/** 撤回：只允许 ACTIVE→REVOKED 一次，写撤回人/时刻/原因；返回更新后行（不存在返回 undefined）。 */
export function consumerGrantRevoke(
  db: PgConnection,
  grantId: string,
  change: { revokedBy: string; revokedAt: string; revokeReason: string },
): ConsumerGrantRow | undefined {
  db.prepare(
    "UPDATE delivery_consumer_grants SET state='REVOKED', revoked_by=?, revoked_at=?, revoke_reason=?, updated_at=? WHERE grant_id=? AND state='ACTIVE'",
  ).run(change.revokedBy, change.revokedAt, change.revokeReason, change.revokedAt, grantId);
  return consumerGrantGet(db, grantId);
}

/** 消费读取：按 tenant/project/consumer/purpose 取现行 ACTIVE 授权行（调用方再按有效期过滤）。 */
export function consumerGrantFindActive(db: PgConnection, lookup: ConsumerGrantLookup): ConsumerGrantRow[] {
  const rows = db.prepare(
    `SELECT ${GRANT_COLUMNS} FROM delivery_consumer_grants
     WHERE tenant_id=? AND project_id=? AND consumer_run_id=? AND purpose=? AND state='ACTIVE'
     ORDER BY authorized_at DESC, grant_id DESC`,
  ).all(lookup.tenantId, lookup.projectId, lookup.consumerRunId, lookup.purpose) as Array<Record<string, unknown>>;
  return rows.map(decodeRow);
}

/** 精确绑定查询：tenant/project/artifact/revision/sha256/consumer/purpose 全等且 ACTIVE。 */
export function consumerGrantFindExactActive(db: PgConnection, lookup: ConsumerGrantExactLookup): ConsumerGrantRow[] {
  const rows = db.prepare(
    `SELECT ${GRANT_COLUMNS} FROM delivery_consumer_grants
     WHERE tenant_id=? AND project_id=? AND artifact_id=? AND revision=? AND artifact_sha256=?
       AND consumer_run_id=? AND purpose=? AND state='ACTIVE'
     ORDER BY authorized_at DESC, grant_id DESC`,
  ).all(
    lookup.tenantId, lookup.projectId, lookup.artifactId, lookup.revision,
    lookup.artifactSha256.toLowerCase(), lookup.consumerRunId, lookup.purpose,
  ) as Array<Record<string, unknown>>;
  return rows.map(decodeRow);
}

/** 真实项目存在（服务端 records；不接受目录名/调用者自报）。 */
export function consumerGrantProjectExists(db: PgConnection, projectId: string): boolean {
  return db.prepare('SELECT project_id FROM projects WHERE project_id=? LIMIT 1').get(projectId) !== undefined;
}

/** 消费 run 的真实范围绑定：run 存在、非 'scoring' 占位、其 work 属于同项目、知识快照租户/项目一致。 */
export function consumerRunBoundToProject(
  db: PgConnection,
  query: { tenantId: string; projectId: string; consumerRunId: string },
): boolean {
  const { tenantId, projectId, consumerRunId } = query;
  if (consumerRunId === '' || consumerRunId === 'scoring') return false;
  const runRow = db.prepare('SELECT body FROM runs WHERE run_id=? LIMIT 1').get(consumerRunId) as Record<string, unknown> | undefined;
  if (runRow === undefined) return false;
  let run: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(String(runRow.body));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    run = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  if (typeof run.workId !== 'string' || run.workId.trim() === '') return false;
  const workRow = db.prepare('SELECT body FROM works WHERE work_id=? LIMIT 1').get(run.workId) as Record<string, unknown> | undefined;
  if (workRow === undefined) return false;
  try {
    const work = JSON.parse(String(workRow.body)) as Record<string, unknown>;
    if (work.projectId !== projectId) return false;
  } catch {
    return false;
  }
  const knowledge = run.knowledge;
  if (knowledge !== null && typeof knowledge === 'object' && !Array.isArray(knowledge)) {
    const record = knowledge as Record<string, unknown>;
    if (typeof record.orgId === 'string' && record.orgId !== '' && record.orgId !== tenantId) return false;
    if (typeof record.projectId === 'string' && record.projectId !== '' && record.projectId !== projectId) return false;
  }
  return true;
}

/** 当前有效评审尝试（同一身份仅允许一条未替代 attempt）：缺失或多条歧义一律 null（fail-closed）。 */
export function resolveCurrentReviewAttempt(
  db: PgConnection,
  identity: { tenantId: string; projectId: string; artifactId: string },
): { attemptId: string } | null {
  if (typeof identity.tenantId !== 'string' || identity.tenantId.trim() === ''
    || typeof identity.projectId !== 'string' || identity.projectId.trim() === ''
    || typeof identity.artifactId !== 'string' || identity.artifactId.trim() === '') return null;
  const rows = db.prepare(
    'SELECT attempt_id FROM review_attempts WHERE tenant_id=? AND project_id=? AND artifact_id=? AND superseded_by_attempt_id IS NULL ORDER BY created_at DESC, attempt_id DESC LIMIT 2',
  ).all(identity.tenantId, identity.projectId, identity.artifactId) as Array<Record<string, unknown>>;
  if (rows.length !== 1) return null;
  const attemptId = rows[0].attempt_id;
  return typeof attemptId === 'string' && attemptId.trim() !== '' ? { attemptId } : null;
}

/** 指定 attempt 必须是当前有效（同身份、未被替代）；缺失/跨身份/已替代一律 false。 */
export function reviewAttemptIsCurrent(
  db: PgConnection,
  query: { tenantId: string; projectId: string; artifactId: string; reviewAttemptId: string },
): boolean {
  if (typeof query.reviewAttemptId !== 'string' || query.reviewAttemptId.trim() === '') return false;
  const row = db.prepare(
    'SELECT tenant_id, project_id, artifact_id, superseded_by_attempt_id FROM review_attempts WHERE attempt_id=? AND tenant_id=? AND project_id=? AND artifact_id=? LIMIT 1',
  ).get(query.reviewAttemptId, query.tenantId, query.projectId, query.artifactId) as Record<string, unknown> | undefined;
  if (row === undefined) return false;
  if (row.superseded_by_attempt_id !== null && row.superseded_by_attempt_id !== undefined) return false;
  return row.tenant_id === query.tenantId && row.project_id === query.projectId && row.artifact_id === query.artifactId;
}

/** 审定制品版本：只取当前有效 attempt 在协作修订链中最新已物化（integrated/revision）的确切
 *  revision+sha+权威回执号，显式绑定权威材料；不再回退终稿回执、不以 max+1 冒充。 */
export function resolveAuditedArtifactRevision(
  db: PgConnection,
  query: { tenantId: string; projectId: string; artifactId: string; reviewAttemptId: string; sha256: string },
): { revision: number; sha256: string; receiptId: string } | null {
  const sha = query.sha256.toLowerCase();
  if (!HEX64.test(sha)) return null;
  if (typeof query.reviewAttemptId !== 'string' || query.reviewAttemptId.trim() === '') return null;
  const current = resolveCurrentReviewAttempt(db, query);
  if (current === null || current.attemptId !== query.reviewAttemptId) return null;
  const row = db.prepare(
    "SELECT revision, artifact_sha256, receipt_id FROM collaboration_revisions WHERE tenant_id=? AND project_id=? AND artifact_id=? AND attempt_id=? AND artifact_sha256=? AND receipt_type IN ('integrated','revision') ORDER BY revision DESC LIMIT 1",
  ).get(query.tenantId, query.projectId, query.artifactId, query.reviewAttemptId, sha) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  const revision = Number(row.revision);
  const sealed = String(row.artifact_sha256 ?? '').toLowerCase();
  const receiptId = typeof row.receipt_id === 'string' ? row.receipt_id.trim() : '';
  if (!Number.isSafeInteger(revision) || revision < 1 || !HEX64.test(sealed) || sealed !== sha || receiptId === '') return null;
  return { revision, sha256: sealed, receiptId };
}

/** 独立 QC 明确批准：复用 K3 权威查询（未替代 attempt 的最新 qc 行 + payload 显式 qcVerdict +
 *  目标 revision/sha 一致），退回/升级/旧批准被后续行覆盖/缺字段一律不批准（不信 ACTIVE 存在性）。 */
export function consumerGrantQcSealExists(
  db: PgConnection,
  query: {
    tenantId: string; projectId: string; artifactId: string;
    reviewAttemptId: string; revision: number; artifactSha256: string;
  },
): boolean {
  const sha = query.artifactSha256.toLowerCase();
  if (!HEX64.test(sha) || !Number.isSafeInteger(query.revision) || query.revision < 1) return false;
  if (typeof query.reviewAttemptId !== 'string' || query.reviewAttemptId.trim() === '') return false;
  const verdict = collaborationRevisionFindQcVerdict(db, {
    tenantId: query.tenantId,
    projectId: query.projectId,
    artifactId: query.artifactId,
    reviewAttemptId: query.reviewAttemptId,
    targetRevision: query.revision,
    targetSha256: sha,
  });
  if (verdict === undefined) return false;
  return verdict.verdict === 'APPROVED'
    && verdict.decision === 'approve'
    && verdict.reviewAttemptId === query.reviewAttemptId
    && verdict.targetRevision === query.revision
    && verdict.targetSha256.toLowerCase() === sha;
}

/** 所有入口共享的批准判据：当前有效 attempt 的最新已物化版本 R 显式绑定权威回执号，
 *  且最新 qc 行明确批准同一目标（targetRevision/targetSha256/targetReceiptId 全等）。 */
export function resolveApprovedAuditedVersion(
  db: PgConnection,
  query: {
    tenantId: string; projectId: string; artifactId: string;
    reviewAttemptId: string; revision: number; artifactSha256: string;
  },
): { attemptId: string; revision: number; sha256: string; materializedReceiptId: string; qcReceiptId: string; decisionId: string } | null {
  const sha = query.artifactSha256.toLowerCase();
  if (!HEX64.test(sha) || !Number.isSafeInteger(query.revision) || query.revision < 1) return null;
  const audited = resolveAuditedArtifactRevision(db, {
    tenantId: query.tenantId, projectId: query.projectId, artifactId: query.artifactId,
    reviewAttemptId: query.reviewAttemptId, sha256: sha,
  });
  if (audited === null || audited.revision !== query.revision || audited.sha256 !== sha) return null;
  const verdict = collaborationRevisionFindQcVerdict(db, {
    tenantId: query.tenantId, projectId: query.projectId, artifactId: query.artifactId,
    reviewAttemptId: query.reviewAttemptId, targetRevision: query.revision, targetSha256: sha,
  });
  if (verdict === undefined || verdict.verdict !== 'APPROVED' || verdict.decision !== 'approve') return null;
  if (verdict.targetReceiptId !== audited.receiptId) return null;
  if (verdict.reviewAttemptId !== query.reviewAttemptId) return null;
  return {
    attemptId: query.reviewAttemptId,
    revision: audited.revision,
    sha256: audited.sha256,
    materializedReceiptId: audited.receiptId,
    qcReceiptId: verdict.receiptId,
    decisionId: verdict.decisionId,
  };
}

/** 有效制品版本：当前有效 attempt 的审定已物化版本必须与 (revision, sha) 全等。 */
export function consumerGrantArtifactVersionExists(
  db: PgConnection,
  query: { tenantId: string; projectId: string; artifactId: string; revision: number; artifactSha256: string },
): boolean {
  const sha = query.artifactSha256.toLowerCase();
  if (!HEX64.test(sha) || !Number.isSafeInteger(query.revision) || query.revision < 1) return false;
  const current = resolveCurrentReviewAttempt(db, query);
  if (current === null) return false;
  const audited = resolveAuditedArtifactRevision(db, {
    tenantId: query.tenantId, projectId: query.projectId, artifactId: query.artifactId,
    reviewAttemptId: current.attemptId, sha256: sha,
  });
  return audited !== null && audited.revision === query.revision && audited.sha256 === sha;
}

/** 资格现状行（绑定真实未替代 attempt + 确切 revision）：确定最新资格，不靠回填/推迟时间。 */
export interface CurrentEligibilityRow {
  revision: number;
  state: 'ELIGIBLE' | 'INELIGIBLE' | 'REVOKED';
  snapshotDigest: string;
  validUntil: string | null;
  createdAt: string;
}

/** 当前有效资格：必须先关联真实未替代 attempt（歧义/缺失/已替代一律 null），再按
 *  (revision DESC, created_at DESC) 取最新；若最高位出现同时间同版本但结论不一致的并列行，
 *  视为歧义拒绝（fail-closed），不靠推迟时间或先筛有效态跳过撤销。 */
export function resolveCurrentEligibilityRow(
  db: PgConnection,
  query: { tenantId: string; projectId: string; artifactId: string; reviewAttemptId: string; revision?: number },
): CurrentEligibilityRow | null {
  if (typeof query.reviewAttemptId !== 'string' || query.reviewAttemptId.trim() === '') return null;
  const current = resolveCurrentReviewAttempt(db, query);
  if (current === null || current.attemptId !== query.reviewAttemptId) return null;
  const params: Array<string | number> = [query.reviewAttemptId, query.tenantId, query.projectId, query.artifactId];
  let sql = 'SELECT revision, state, snapshot_digest, valid_until, created_at FROM delivery_eligibility WHERE review_attempt_id=? AND tenant_id=? AND project_id=? AND artifact_id=?';
  if (query.revision !== undefined) {
    if (!Number.isSafeInteger(query.revision) || query.revision < 1) return null;
    sql += ' AND revision=?';
    params.push(query.revision);
  }
  sql += ' ORDER BY revision DESC, created_at DESC LIMIT 2';
  const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  if (rows.length === 0) return null;
  const decode = (row: Record<string, unknown>): CurrentEligibilityRow | null => {
    const revision = Number(row.revision);
    const state = String(row.state);
    const snapshotDigest = String(row.snapshot_digest ?? '').toLowerCase();
    const validUntil = row.valid_until === null || row.valid_until === undefined ? null : String(row.valid_until);
    const createdAt = typeof row.created_at === 'string' ? row.created_at : '';
    if (!Number.isSafeInteger(revision) || revision < 1) return null;
    if (state !== 'ELIGIBLE' && state !== 'INELIGIBLE' && state !== 'REVOKED') return null;
    if (!HEX64.test(snapshotDigest)) return null;
    if (createdAt === '') return null;
    if (validUntil !== null && Number.isNaN(Date.parse(validUntil))) return null;
    return { revision, state, snapshotDigest, validUntil, createdAt };
  };
  const top = decode(rows[0]);
  if (top === null) return null;
  if (rows.length > 1) {
    const next = decode(rows[1]);
    if (next !== null && next.revision === top.revision && next.createdAt === top.createdAt
      && (next.state !== top.state || next.snapshotDigest !== top.snapshotDigest || next.validUntil !== top.validUntil)) {
      return null;
    }
  }
  return top;
}
