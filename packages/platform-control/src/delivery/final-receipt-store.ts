/** EL-03 权威 FinalReceipt v1 存储端口（架构基础层）：行类型、编解码、冲突分类与内存实现。
 *  SQL 实现在 src/pg/store/delivery-final-receipt.ts（同列名同语义，函数不自带事务）；
 *  原子签发（allocation + receipt + outbox 同一事务）由 PgPlatformStore.issueDeliveryFinalReceipt
 *  用 this.transaction 提供，内存等价物在本文件（单线程顺序写，天然原子）。
 *
 *  合同来源：pg/migrations/el-03-final-receipt.sql（唯一键/write-once 触发器）与
 *  delivery/final-receipt.ts（validateFinalReceipt / canonicalReceiptDigest / transitionReceiptState）。
 *  读路径一律 validateFinalReceipt + verifyReceiptDigest 复算（伪造历史回执在此拒绝）；
 *  latestByArtifact 含 REVOKED/SUPERSEDED——撤回后最新状态必须可查，不得静默跳过。
 */
import { PlatformError } from '../registry.js';
import {
  canonicalJson,
  canonicalReceiptDigest,
  validateFinalReceipt,
  verifyReceiptDigest,
  type EligibilityState,
  type FinalReceiptV1,
  type ReceiptStateChange,
  transitionReceiptState,
} from './final-receipt.js';

/** delivery_revision_allocations 一行：身份四列主键，跨撤回/替代/失败严格递增、永不复用。 */
export interface DeliveryRevisionAllocationRow {
  tenantId: string;
  projectId: string;
  artifactId: string;
  revision: number;
  idempotencyKey: string;
  issuanceKey: string;
  receiptId: string | null;
  /** 签发时制品内容指纹（artifact.sha256）。 */
  contentSha256: string;
  allocatedAt: string;
  fenceToken: string;
}

/** 已存回执：载荷 JSON（签发时的完整 v1 结构）+ 派生摘要（状态迁移不改变）。 */
export interface StoredDeliveryFinalReceipt {
  receipt: FinalReceiptV1;
  receiptDigest: string;
}

/** delivery_eligibility 一行：资格冻结留痕；同 (tenant,project,artifact,revision,reviewAttempt) 幂等追加。 */
export interface DeliveryEligibilityRow {
  eligibilityId: string;
  tenantId: string;
  projectId: string;
  artifactId: string;
  revision: number;
  reviewAttemptId: string;
  state: EligibilityState;
  frozenAt: string;
  snapshotDigest: string;
  recheckedAt: string | null;
  validUntil: string | null;
  supersededByAttempt: string | null;
  createdAt: string;
}

/** delivery_outbox 一行：与回执同事务写入的投递意图；(idempotencyKey, eventType) 唯一。 */
export interface DeliveryOutboxRow {
  outboxEventId: string;
  aggregateId: string;
  eventType: string;
  idempotencyKey: string;
  payload: string;
  state: 'PENDING' | 'DELIVERED' | 'DEAD_LETTER';
  createdAt: string;
  deliveredAt: string | null;
}

/** 原子签发入参：allocation / receipt / outbox 三行必须互相一致（identity 四列、幂等键、事件号）。 */
export interface DeliveryFinalReceiptIssueInput {
  allocation: DeliveryRevisionAllocationRow;
  receipt: FinalReceiptV1;
  outbox: DeliveryOutboxRow;
}

export interface DeliveryFinalReceiptIssueOutput {
  receiptId: string;
  revision: number;
  replayed: boolean;
  receiptDigest: string;
}

export interface DeliveryFinalReceiptIdentity {
  tenantId: string;
  projectId: string;
  artifactId: string;
}

/** 存储端口：PgPlatformStore 与内存实现共同满足；service 后续只依赖本接口签名。 */
export interface DeliveryFinalReceiptStorePort {
  /** 该制品已分配的最大修订号（无历史为 0）。 */
  deliveryRevisionAllocateMax(identity: DeliveryFinalReceiptIdentity): number;
  /** 原子签发：同一事务写 allocation + receipt + outbox；幂等重放返回原行；冲突抛稳定码。 */
  deliveryFinalReceiptIssue(input: DeliveryFinalReceiptIssueInput): DeliveryFinalReceiptIssueOutput;
  deliveryFinalReceiptGet(receiptId: string): StoredDeliveryFinalReceipt | undefined;
  deliveryFinalReceiptGetByIdempotencyKey(idempotencyKey: string): StoredDeliveryFinalReceipt | undefined;
  /** 最新一条 final 回执（revision 最大，任意状态）：撤回/替代后最新状态仍可查；
   *  协作/QC 流水分录（draft/contribution/integrated/revision/qc）不混入终稿最新。 */
  deliveryFinalReceiptLatestByArtifact(identity: DeliveryFinalReceiptIdentity): StoredDeliveryFinalReceipt | undefined;
  /** ACTIVE → REVOKED/SUPERSEDED 一次；对终态再迁移抛 FINAL_RECEIPT_CONFLICT。 */
  deliveryFinalReceiptTransition(receiptId: string, change: ReceiptStateChange): StoredDeliveryFinalReceipt;
  /** 资格冻结留痕：同身份+尝试幂等追加，绝不覆写旧判定。 */
  deliveryEligibilityAppend(row: DeliveryEligibilityRow): { appended: boolean };
  /** 投递意图：(idempotencyKey, eventType) 幂等，重复追加为 no-op。 */
  deliveryOutboxAppend(row: DeliveryOutboxRow): { appended: boolean };
  /** 可选：制品级事务串行化（PG 在生产装配层用咨询锁实现；内存实现单线程同步天然串行）。 */
  withArtifactSerialization?<T>(identity: DeliveryFinalReceiptIdentity, action: () => T): T;
}

/** 身份四列一致性：签发入参三方的 tenant/project/artifact/revision 必须逐项一致（跨租户/项目不符在此拒绝）。 */
export function assertIssueIdentityAligned(input: DeliveryFinalReceiptIssueInput): void {
  const { allocation, receipt } = input;
  const expected = {
    tenantId: allocation.tenantId,
    projectId: allocation.projectId,
    artifactId: allocation.artifactId,
    revision: allocation.revision,
  };
  const actual = {
    tenantId: receipt.identity.tenantId,
    projectId: receipt.identity.projectId,
    artifactId: receipt.identity.artifactId,
    revision: receipt.identity.revision,
  };
  for (const key of ['tenantId', 'projectId', 'artifactId', 'revision'] as const) {
    if (actual[key] !== expected[key]) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', `identity:${key} mismatch allocation vs receipt`);
    }
  }
  if (receipt.allocation.tenantId !== expected.tenantId
    || receipt.allocation.projectId !== expected.projectId
    || receipt.allocation.artifactId !== expected.artifactId
    || receipt.allocation.revision !== expected.revision) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', 'allocation:receipt-allocation-mismatch');
  }
  if (receipt.idempotencyKey !== allocation.idempotencyKey || receipt.issuance.key !== allocation.issuanceKey) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', 'keys:allocation-vs-receipt-mismatch');
  }
  if (receipt.artifact.sha256 !== allocation.contentSha256) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', 'contentSha256:allocation-vs-artifact-mismatch');
  }
  if (receipt.outboxEventId !== input.outbox.outboxEventId) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', 'outboxEventId:receipt-vs-outbox-mismatch');
  }
}

/** 签发前的封闭校验与派生：validate + 摘要复算；返回供写入的载荷与摘要。 */
export function issueDigestOf(receipt: FinalReceiptV1): { payload: string; receiptDigest: string } {
  const validated = validateFinalReceipt(receipt);
  if (validated.state !== 'ACTIVE' || validated.previousState !== null) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', 'issue:only-ACTIVE-state-issuable');
  }
  return { payload: canonicalJson(validated), receiptDigest: canonicalReceiptDigest(validated) };
}

/** 读路径重建：载荷 JSON（签发时快照）叠加当前状态列，复算摘要（篡改即 FINAL_RECEIPT_INVALID）。 */
export function storedReceiptOf(payload: string, state: string, previousState: string | null, stateChangedAt: string | null, revokedBy: string | null, revokedReason: string | null, receiptDigest: string): StoredDeliveryFinalReceipt {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new PlatformError('FINAL_RECEIPT_INVALID', 'payload:not-json');
  }
  const base = parsed as Record<string, unknown>;
  const receipt = validateFinalReceipt({
    ...base,
    state,
    previousState,
    stateChangedAt,
    revokedBy,
    revokedReason,
  });
  verifyReceiptDigest(receipt, receiptDigest);
  return { receipt, receiptDigest };
}

/** 唯一约束冲突分类：幂等键换内容=ISSUANCE_CONFLICT；签发键被他人占用=IDEMPOTENCY_KEY_REUSED；
 *  身份四列/回执号重复=FINAL_RECEIPT_CONFLICT（该修订已签发，跨重启不得复用，重审须新修订）。 */
export function issueConflictOf(constraint: 'idempotency_key' | 'issuance_key' | 'identity' | 'receipt_id', detail: string): PlatformError {
  if (constraint === 'idempotency_key') return new PlatformError('ISSUANCE_CONFLICT', detail);
  if (constraint === 'issuance_key') return new PlatformError('IDEMPOTENCY_KEY_REUSED', detail);
  return new PlatformError('FINAL_RECEIPT_CONFLICT', detail);
}

/** 内存实现：Map 结构与 PG 表一一对应，供无 PG 单测与随后的独立签发服务在内存态复用。 */
export class InMemoryDeliveryFinalReceiptStore implements DeliveryFinalReceiptStorePort {
  private readonly allocations = new Map<string, DeliveryRevisionAllocationRow>();
  private readonly receipts = new Map<string, StoredDeliveryFinalReceipt>();
  private readonly byIdempotencyKey = new Map<string, string>();
  private readonly byIssuanceKey = new Map<string, string>();
  private readonly maxRevisions = new Map<string, number>();
  private readonly eligibility: DeliveryEligibilityRow[] = [];
  private readonly eligibilityKeys = new Set<string>();
  private readonly outbox = new Map<string, DeliveryOutboxRow>();

  private static artifactKeyOf(identity: DeliveryFinalReceiptIdentity): string {
    return `${identity.tenantId}\u0000${identity.projectId}\u0000${identity.artifactId}`;
  }

  deliveryRevisionAllocateMax(identity: DeliveryFinalReceiptIdentity): number {
    return this.maxRevisions.get(InMemoryDeliveryFinalReceiptStore.artifactKeyOf(identity)) ?? 0;
  }

  deliveryFinalReceiptIssue(input: DeliveryFinalReceiptIssueInput): DeliveryFinalReceiptIssueOutput {
    assertIssueIdentityAligned(input);
    const { allocation, receipt, outbox } = input;
    const existingId = this.byIdempotencyKey.get(receipt.idempotencyKey);
    if (existingId !== undefined) {
      const existing = this.receipts.get(existingId);
      if (existing === undefined) throw new PlatformError('FINAL_RECEIPT_INVALID', 'index:missing-receipt');
      // CR03：与 pg/store/delivery-final-receipt.ts:91 同口径——复检摘要经 issueDigestOf
      //（validate + ACTIVE-only），非法状态输入两侧抛同一 FINAL_RECEIPT_INVALID，不再静默按摘要比对。
      if (existing.receiptDigest !== issueDigestOf(receipt).receiptDigest) {
        throw issueConflictOf('idempotency_key', `idempotencyKey=${receipt.idempotencyKey} reused with different content`);
      }
      if (existing.receipt.issuance.key !== allocation.issuanceKey) {
        throw issueConflictOf('issuance_key', `issuanceKey=${allocation.issuanceKey} bound to another idempotency key`);
      }
      return { receiptId: existing.receipt.receiptId, revision: existing.receipt.identity.revision, replayed: true, receiptDigest: existing.receiptDigest };
    }
    const boundKey = this.byIssuanceKey.get(allocation.issuanceKey);
    if (boundKey !== undefined && boundKey !== receipt.idempotencyKey) {
      throw issueConflictOf('issuance_key', `issuanceKey=${allocation.issuanceKey} reused`);
    }
    const artifactKey = InMemoryDeliveryFinalReceiptStore.artifactKeyOf(allocation);
    const allocationKey = `${artifactKey}\u0000${allocation.revision}`;
    if (this.allocations.has(allocationKey)) {
      throw issueConflictOf('identity', `${allocation.artifactId}@${allocation.revision} already receipted`);
    }
    if (this.receipts.has(receipt.receiptId)) {
      throw issueConflictOf('receipt_id', `receiptId=${receipt.receiptId} already exists`);
    }
    // 审定版落库：签发/重放使用审定 revision（可 <= 当前 max），不再强制 max+1；
    // 但已有分配（allocationKey）已在上面拒绝，绝不复用/覆盖旧分配。
    if (!Number.isSafeInteger(allocation.revision) || allocation.revision < 1) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', `revision:${String(allocation.revision)}`);
    }
    const { payload, receiptDigest } = issueDigestOf(receipt);
    if (payload.length === 0 || receiptDigest.length !== 64) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'digest:derive-failed');
    }
    this.allocations.set(allocationKey, { ...allocation });
    this.receipts.set(receipt.receiptId, { receipt: { ...receipt }, receiptDigest });
    this.byIdempotencyKey.set(receipt.idempotencyKey, receipt.receiptId);
    this.byIssuanceKey.set(allocation.issuanceKey, receipt.idempotencyKey);
    this.maxRevisions.set(artifactKey, Math.max(this.maxRevisions.get(artifactKey) ?? 0, allocation.revision));
    this.deliveryOutboxAppend(outbox);
    return { receiptId: receipt.receiptId, revision: allocation.revision, replayed: false, receiptDigest };
  }

  deliveryFinalReceiptGet(receiptId: string): StoredDeliveryFinalReceipt | undefined {
    const hit = this.receipts.get(receiptId);
    return hit === undefined ? undefined : { receipt: { ...hit.receipt }, receiptDigest: hit.receiptDigest };
  }

  deliveryFinalReceiptGetByIdempotencyKey(idempotencyKey: string): StoredDeliveryFinalReceipt | undefined {
    const receiptId = this.byIdempotencyKey.get(idempotencyKey);
    return receiptId === undefined ? undefined : this.deliveryFinalReceiptGet(receiptId);
  }

  deliveryFinalReceiptLatestByArtifact(identity: DeliveryFinalReceiptIdentity): StoredDeliveryFinalReceipt | undefined {
    // 只取 final 型回执（协作/QC 流水号占位不冒充终稿最新）；任意状态（含 REVOKED/SUPERSEDED）。
    let latest: StoredDeliveryFinalReceipt | undefined;
    let latestRevision = 0;
    for (const row of this.allocations.values()) {
      if (row.tenantId !== identity.tenantId || row.projectId !== identity.projectId
        || row.artifactId !== identity.artifactId || row.receiptId === null) continue;
      if (row.revision <= latestRevision) continue;
      const stored = this.receipts.get(row.receiptId);
      if (stored === undefined || stored.receipt.receiptType !== 'final') continue;
      latest = stored;
      latestRevision = row.revision;
    }
    return latest === undefined ? undefined : { receipt: { ...latest.receipt }, receiptDigest: latest.receiptDigest };
  }

  deliveryFinalReceiptTransition(receiptId: string, change: ReceiptStateChange): StoredDeliveryFinalReceipt {
    const current = this.receipts.get(receiptId);
    if (current === undefined) throw new PlatformError('FINAL_RECEIPT_INVALID', `receipt not found: ${receiptId}`);
    const next = transitionReceiptState(current.receipt, change);
    const stored: StoredDeliveryFinalReceipt = { receipt: next, receiptDigest: current.receiptDigest };
    this.receipts.set(receiptId, stored);
    return { ...stored, receipt: { ...next } };
  }

  deliveryEligibilityAppend(row: DeliveryEligibilityRow): { appended: boolean } {
    const key = `${row.tenantId}\u0000${row.projectId}\u0000${row.artifactId}\u0000${row.revision}\u0000${row.reviewAttemptId}`;
    if (this.eligibilityKeys.has(key)) return { appended: false };
    this.eligibilityKeys.add(key);
    this.eligibility.push({ ...row });
    return { appended: true };
  }

  deliveryOutboxAppend(row: DeliveryOutboxRow): { appended: boolean } {
    const key = `${row.idempotencyKey}\u0000${row.eventType}`;
    if (this.outbox.has(key)) return { appended: false };
    this.outbox.set(key, { ...row });
    return { appended: true };
  }
}
