/** PostgreSQL 版 EL-03 权威 FinalReceipt v1 域函数：delivery_revision_allocations /
 *  delivery_final_receipts / delivery_eligibility / delivery_outbox 四表的读写。
 *  DDL 见 pg/migrations/el-03-final-receipt.sql（唯一键与 write-once 触发器在库端强制）。
 *  口径同 src/pg/store/release-receipt.ts：`?` 占位符交给 PgConnection.prepare 的
 *  toPgPlaceholders 转换；BIGINT（revision）回读为字符串，统一 Number()；冲突码由
 *  src/delivery/final-receipt-store.ts.issueConflictOf 分类。
 *  全部函数收 conn 参数，供 PgPlatformStore 一行委托；deliveryFinalReceiptIssueAtomic
 *  不自带事务——allocation + receipt + outbox 三写必须由调用方包在同一事务里。
 */
import type { PgConnection, PgRow } from '../pg-connection.js';
import { PlatformError } from '../../registry.js';
import {
  issueConflictOf,
  storedReceiptOf,
  issueDigestOf,
  assertIssueIdentityAligned,
  type DeliveryEligibilityRow,
  type DeliveryFinalReceiptIdentity,
  type DeliveryFinalReceiptIssueInput,
  type DeliveryFinalReceiptIssueOutput,
  type DeliveryOutboxRow,
  type DeliveryRevisionAllocationRow,
  type StoredDeliveryFinalReceipt,
} from '../../delivery/final-receipt-store.js';
import { transitionReceiptState, type ReceiptStateChange } from '../../delivery/final-receipt.js';
import { assertFinalReceiptWriteFence } from '../../delivery/final-receipt-fence.js';

/** 唯一约束名 → 冲突类别：constraint 名来自迁移文件的命名。 */
const CONSTRAINT_KINDS: Readonly<Record<string, 'idempotency_key' | 'issuance_key' | 'identity' | 'receipt_id'>> = {
  delivery_final_receipts_idempotency_key_key: 'idempotency_key',
  delivery_final_receipts_issuance_key_key: 'issuance_key',
  delivery_final_receipts_identity_uq: 'identity',
  delivery_revision_allocations_pkey: 'identity',
  delivery_revision_allocations_idempotency_uq: 'idempotency_key',
  delivery_revision_allocations_issuance_key_key: 'issuance_key',
  delivery_revision_allocations_receipt_id_key: 'receipt_id',
};

/** 把 PG 唯一冲突（23505，message 带 constraint 名）翻译成稳定业务码；未识别约束按身份冲突。 */
function rethrowUnique(error: unknown, fallbackDetail: string): never {
  const code = (error as { code?: string }).code;
  if (code !== '23505') throw error;
  const message = (error as { message?: string }).message ?? '';
  const kind = Object.keys(CONSTRAINT_KINDS).find((name) => message.includes(name)) ?? 'delivery_final_receipts_identity_uq';
  throw issueConflictOf(CONSTRAINT_KINDS[kind], `${fallbackDetail}: ${message.slice(0, 200)}`);
}

const revisionOf = (value: unknown): number => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new PlatformError('FINAL_RECEIPT_INVALID', `revision:${String(value)}`);
  return n;
};

const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

/** 插入一条修订分配（身份四列/幂等键/签发键/receipt_id 唯一，行永不删除）。不自带事务。 */
export function deliveryRevisionAllocationInsert(conn: PgConnection, row: DeliveryRevisionAllocationRow): void {
  try {
    conn.prepare(
      `INSERT INTO delivery_revision_allocations(tenant_id,project_id,artifact_id,revision,idempotency_key,issuance_key,receipt_id,content_sha256,allocated_at,fence_token)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ).run(row.tenantId, row.projectId, row.artifactId, row.revision, row.idempotencyKey, row.issuanceKey,
      row.receiptId, row.contentSha256, row.allocatedAt, row.fenceToken);
  } catch (error) {
    rethrowUnique(error, `allocation ${row.artifactId}@${row.revision}`);
  }
}

/** 该制品当前最大已分配修订号（无历史为 0）。 */
export function deliveryRevisionAllocateMax(conn: PgConnection, identity: DeliveryFinalReceiptIdentity): number {
  const row = conn.prepare(
    'SELECT MAX(revision) AS max_revision FROM delivery_revision_allocations WHERE tenant_id=? AND project_id=? AND artifact_id=?',
  ).get(identity.tenantId, identity.projectId, identity.artifactId) as { max_revision?: string | number | null } | undefined;
  const raw = row?.max_revision;
  return raw === null || raw === undefined ? 0 : revisionOf(raw);
}

const RECEIPT_COLUMNS = `receipt_id,schema_version,idempotency_key,issuance_key,tenant_id,project_id,artifact_id,revision,
  receipt_type,terminal_state,state,previous_state,state_changed_at,producer_run_id,formation_id,review_attempt_id,
  consumer_run_id,consumer_purpose,consumer_authorized,eligibility_state,eligibility_frozen_at,eligibility_snapshot_digest,
  fence_token,parent_receipt_id,artifact_path,artifact_sha256,artifact_size_bytes,artifact_media_type,
  receipt_digest,payload,created_at,updated_at,revoked_by,revoked_reason,supersedes,outbox_event_id`;

/** 签发写入：先派生载荷与摘要（含 ACTIVE-only 校验），再单条 INSERT；
 *  幂等预检（同键同摘要=重放、同键不同摘要=ISSUANCE_CONFLICT、签发键被占=IDEMPOTENCY_KEY_REUSED）
 *  之后仍由唯一约束兜底（并发双写跨重启同样被拒）。不自带事务。 */
export function deliveryFinalReceiptInsert(conn: PgConnection, input: DeliveryFinalReceiptIssueInput): DeliveryFinalReceiptIssueOutput {
  const { allocation, receipt, outbox } = input;
  assertIssueIdentityAligned(input);
  const existing = deliveryFinalReceiptGetByIdempotencyKey(conn, receipt.idempotencyKey);
  if (existing !== undefined) {
    const digest = issueDigestOf(receipt).receiptDigest;
    if (existing.receiptDigest !== digest) {
      throw issueConflictOf('idempotency_key', `idempotencyKey=${receipt.idempotencyKey} reused with different content`);
    }
    if (existing.receipt.issuance.key !== allocation.issuanceKey) {
      throw issueConflictOf('issuance_key', `issuanceKey=${allocation.issuanceKey} bound to another idempotency key`);
    }
    return { receiptId: existing.receipt.receiptId, revision: existing.receipt.identity.revision, replayed: true, receiptDigest: existing.receiptDigest };
  }
  const issuanceBound = conn.prepare('SELECT idempotency_key FROM delivery_final_receipts WHERE issuance_key=?')
    .get(allocation.issuanceKey) as { idempotency_key?: string } | undefined;
  if (issuanceBound !== undefined && issuanceBound.idempotency_key !== receipt.idempotencyKey) {
    throw issueConflictOf('issuance_key', `issuanceKey=${allocation.issuanceKey} reused`);
  }
  const identityRow = conn.prepare(
    'SELECT receipt_id FROM delivery_final_receipts WHERE tenant_id=? AND project_id=? AND artifact_id=? AND revision=?',
  ).get(allocation.tenantId, allocation.projectId, allocation.artifactId, allocation.revision) as { receipt_id?: string } | undefined;
  if (identityRow !== undefined) {
    throw issueConflictOf('identity', `${allocation.artifactId}@${allocation.revision} already receipted`);
  }
  const { payload, receiptDigest } = issueDigestOf(receipt);
  try {
    conn.prepare(
      `INSERT INTO delivery_final_receipts(${RECEIPT_COLUMNS})
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      receipt.receiptId, receipt.schemaVersion, receipt.idempotencyKey, receipt.issuance.key,
      allocation.tenantId, allocation.projectId, allocation.artifactId, allocation.revision,
      receipt.receiptType, receipt.terminalState, 'ACTIVE', null, null,
      receipt.producerRunId, receipt.formationId, receipt.reviewAttemptId,
      receipt.consumer.consumerRunId, receipt.consumer.purpose, receipt.consumer.authorized,
      receipt.eligibility.state, receipt.eligibility.frozenAt, receipt.eligibility.snapshotDigest,
      receipt.fenceToken, receipt.parentReceiptId, receipt.artifact.path, receipt.artifact.sha256,
      receipt.artifact.sizeBytes, receipt.artifact.mediaType,
      receiptDigest, payload, receipt.createdAt, receipt.createdAt, null, null, receipt.supersedes, receipt.outboxEventId,
    );
  } catch (error) {
    rethrowUnique(error, `receipt ${receipt.receiptId}`);
  }
  return { receiptId: receipt.receiptId, revision: allocation.revision, replayed: false, receiptDigest };
}

const decodeReceiptRow = (row: PgRow): StoredDeliveryFinalReceipt =>
  storedReceiptOf(
    String(row.payload), String(row.state), textOrNull(row.previous_state), textOrNull(row.state_changed_at),
    textOrNull(row.revoked_by), textOrNull(row.revoked_reason), String(row.receipt_digest),
  );

const RECEIPT_SELECT = `SELECT ${RECEIPT_COLUMNS.replaceAll('\n', ' ')} FROM delivery_final_receipts`;

export function deliveryFinalReceiptGet(conn: PgConnection, receiptId: string): StoredDeliveryFinalReceipt | undefined {
  const row = conn.prepare(`${RECEIPT_SELECT} WHERE receipt_id=?`).get(receiptId) as PgRow | undefined;
  return row === undefined ? undefined : decodeReceiptRow(row);
}

export function deliveryFinalReceiptGetByIdempotencyKey(conn: PgConnection, idempotencyKey: string): StoredDeliveryFinalReceipt | undefined {
  const row = conn.prepare(`${RECEIPT_SELECT} WHERE idempotency_key=?`).get(idempotencyKey) as PgRow | undefined;
  return row === undefined ? undefined : decodeReceiptRow(row);
}

/** 最新一条 final 回执（revision 最大，任意状态）：撤回/替代后最新状态仍可查，不按 ACTIVE 过滤；
 *  协作/QC 流水行（draft/contribution/integrated/revision/qc 的存储序号占位）不混入终稿最新。 */
export function deliveryFinalReceiptLatestByArtifact(conn: PgConnection, identity: DeliveryFinalReceiptIdentity): StoredDeliveryFinalReceipt | undefined {
  const row = conn.prepare(
    `${RECEIPT_SELECT} WHERE tenant_id=? AND project_id=? AND artifact_id=? AND receipt_type='final' ORDER BY revision DESC LIMIT 1`,
  ).get(identity.tenantId, identity.projectId, identity.artifactId) as PgRow | undefined;
  return row === undefined ? undefined : decodeReceiptRow(row);
}

/** ACTIVE → REVOKED/SUPERSEDED：只更新可变状态五列 + updated_at；状态机校验复用
 *  transitionReceiptState（对终态再迁移先在契约层抛 FINAL_RECEIPT_CONFLICT），UPDATE 带命中
 *  行数核验（并发双迁移只有一条生效，落后者按冲突拒绝，触发器再兜底）。不自带事务。 */
export function deliveryFinalReceiptTransition(conn: PgConnection, receiptId: string, change: ReceiptStateChange): StoredDeliveryFinalReceipt {
  const current = deliveryFinalReceiptGet(conn, receiptId);
  if (current === undefined) throw new PlatformError('FINAL_RECEIPT_INVALID', `receipt not found: ${receiptId}`);
  transitionReceiptState(current.receipt, change);
  const result = conn.prepare(
    `UPDATE delivery_final_receipts SET state=?, previous_state=?, state_changed_at=?, revoked_by=?, revoked_reason=?, updated_at=?
     WHERE receipt_id=? AND state='ACTIVE'`,
  ).run(change.to, 'ACTIVE', change.at, change.actor, change.reason, change.at, receiptId);
  const updated = (result as { changes?: number; rowCount?: number }).changes ?? (result as { rowCount?: number }).rowCount ?? 0;
  if (updated !== 1) {
    throw new PlatformError('FINAL_RECEIPT_CONFLICT', `receipt ${receiptId} not ACTIVE (concurrent transition lost)`);
  }
  const next = deliveryFinalReceiptGet(conn, receiptId);
  if (next === undefined) throw new PlatformError('FINAL_RECEIPT_INVALID', `receipt missing after transition: ${receiptId}`);
  return next;
}

/** 资格冻结留痕：同 (tenant,project,artifact,revision,reviewAttempt) 幂等追加，旧判定不覆写。 */
export function deliveryEligibilityAppend(conn: PgConnection, row: DeliveryEligibilityRow): { appended: boolean } {
  const result = conn.prepare(
    `INSERT INTO delivery_eligibility(eligibility_id,tenant_id,project_id,artifact_id,revision,review_attempt_id,state,frozen_at,snapshot_digest,rechecked_at,valid_until,superseded_by_attempt,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT (tenant_id,project_id,artifact_id,revision,review_attempt_id) DO NOTHING`,
  ).run(row.eligibilityId, row.tenantId, row.projectId, row.artifactId, row.revision, row.reviewAttemptId,
    row.state, row.frozenAt, row.snapshotDigest, row.recheckedAt, row.validUntil, row.supersededByAttempt, row.createdAt);
  const inserted = (result as { changes?: number; rowCount?: number }).changes ?? (result as { rowCount?: number }).rowCount ?? 0;
  return { appended: inserted > 0 };
}

/** 投递意图：(idempotency_key,event_type) 唯一，重复追加为 no-op。 */
export function deliveryOutboxAppend(conn: PgConnection, row: DeliveryOutboxRow): { appended: boolean } {
  const result = conn.prepare(
    `INSERT INTO delivery_outbox(outbox_event_id,aggregate_id,event_type,idempotency_key,payload,state,created_at,delivered_at)
     VALUES(?,?,?,?,?,?,?,?)
     ON CONFLICT (idempotency_key,event_type) DO NOTHING`,
  ).run(row.outboxEventId, row.aggregateId, row.eventType, row.idempotencyKey, row.payload, row.state, row.createdAt, row.deliveredAt);
  const inserted = (result as { changes?: number; rowCount?: number }).changes ?? (result as { rowCount?: number }).rowCount ?? 0;
  return { appended: inserted > 0 };
}

/** 原子签发（无事务版）：allocation + receipt + outbox 三写顺序执行；调用方必须包在同一事务。
 *  outbox 幂等键与回执幂等键解耦：outbox 冲突视为投递去重（appended=false），不影响回执写入。
 *  三写之前必须在同连接事务围栏内核对一次性登记 token、当前 max+1 与身份/分配一致，
 *  过期/缺失/错连接/重复一律 FENCE_STALE_WRITE_REJECTED（不只看 token 格式）。 */
export function deliveryFinalReceiptIssueAtomic(conn: PgConnection, input: DeliveryFinalReceiptIssueInput): DeliveryFinalReceiptIssueOutput {
  assertFinalReceiptWriteFence(conn, input);
  const issue = deliveryFinalReceiptInsert(conn, input);
  if (!issue.replayed) deliveryRevisionAllocationInsert(conn, input.allocation);
  deliveryOutboxAppend(conn, input.outbox);
  return issue;
}

