/** 原子单调修订分配与资格（EL-03）：按 (tenantId, projectId, artifactId) 维度分配唯一 revision，
 *  跨撤回/替代/失败历史严格递增且永不复用；不依赖 isLivePackage、文件名或目录名。
 *  sha256 只是不可变属性，不替代修订号。
 *
 *  幂等语义：相同提交（同 idempotencyKey 且同内容指纹）的幂等重放返回原 revision 与原回执；
 *  同幂等键不同内容抛 ISSUANCE_CONFLICT；幂等键/签发键被不同提交复用抛 IDEMPOTENCY_KEY_REUSED；
 *  新的整合提交即使字节完全相同也分配新 revision（可同 sha256）。
 *
 *  写入带 fenceToken 租约围栏：每个写入目标（租户+项目+制品）持有递增 epoch 的当前 fence，
 *  旧 fenceToken 写者抛 FENCE_STALE_WRITE_REJECTED；离线写抛 OFFLINE_WRITE_REJECTED。
 *
 *  PG 对应关系（DDL 见 pg/migrations/el-03-final-receipt.sql）：
 *  - delivery_revision_allocations(tenant_id, project_id, artifact_id, revision) 唯一键即本模块
 *    的内存 maxRevision；分配时在同一事务内对制品行 `SELECT ... FOR UPDATE` 锁行（或
 *    `INSERT ... ON CONFLICT DO NOTHING` 抢占唯一键）后取 `MAX(revision) + 1`，旧写者/冲突由
 *    唯一约束拒绝；行永不删除，故跨撤回/替代/失败仍严格递增。
 *  - delivery_final_receipts.idempotency_key 唯一 + issuance_key 唯一：先查既有行，同键同指纹
 *    返回原行，同键不同指纹 ISSUANCE_CONFLICT，键被另一提交占用 IDEMPOTENCY_KEY_REUSED。
 *  - 租约围栏：写事务带 `SELECT fence_token, fence_epoch FROM delivery_write_leases WHERE
 *    target_key = $1 FOR UPDATE` 校验 fenceToken 等于当前 epoch，否则 FENCE_STALE_WRITE_REJECTED；
 *    无连接（离线）直接拒绝。本文件只提供内存实现供测试与接线，SQL 在迁移文件中。
 */
import { PlatformError } from '../registry.js';
import {
  canonicalReceiptDigest,
  digestCanonical,
  validateFinalReceipt,
  type EligibilityState,
  type FinalReceiptV1,
  type ReceiptArtifact,
  type ReceiptConsumer,
  type ReceiptDigests,
  type ReceiptEligibility,
  type ReceiptProducer,
  type ReceiptScope,
  type ReceiptState,
  type ReceiptType,
  type TerminalState,
  transitionReceiptState,
  type ReceiptStateChange,
} from './final-receipt.js';

/** 分配器返回：回执、revision 与是否幂等重放。 */
export interface IssuanceResult {
  receipt: FinalReceiptV1;
  revision: number;
  replayed: boolean;
  /** 规范化回执摘要（stable 可复算）。 */
  receiptDigest: string;
}

/** 签发请求：携带调用方构造的回执字段；身份、revision、allocation、状态列由分配器独占填写。 */
export interface AllocatableReceipt {
  receiptId: string;
  idempotencyKey: string;
  scope: ReceiptScope;
  tenantId: string;
  projectId: string;
  artifactId: string;
  producerRunId: string;
  formationId: string;
  reviewAttemptId: string;
  consumer: ReceiptConsumer;
  receiptType: ReceiptType;
  issuance: { key: string; issuedOnce: true };
  eligibility: ReceiptEligibility;
  fenceToken: string;
  parentReceiptId: string | null;
  producer: ReceiptProducer;
  artifact: ReceiptArtifact;
  digests: ReceiptDigests;
  terminalState: TerminalState;
  supersedes: string | null;
  outboxEventId: string;
  /** 可显式要求“必须落在下一个版本”；与已占用的版本竞争失败抛 REVISION_OVERWRITE_FORBIDDEN。 */
  expectedRevision?: number;
}

/** 租约围栏句柄：同一目标的 epoch 递增，旧 epoch 的 fenceToken 即失效。 */
export interface FenceLease {
  artifactKey: string;
  epoch: number;
  fenceToken: string;
  issuedAt: string;
}

export interface InMemoryRevisionAllocatorOptions {
  /** 可注入时钟；缺省使用真实时间。 */
  now?: () => string;
  /** 是否在线（离线写拒绝）；缺省在线。 */
  online?: boolean;
}

/** 制品维度的内部键：租户+项目+制品，不含对外可见的路径/文件名。 */
const artifactKeyOf = (target: { tenantId: string; projectId: string; artifactId: string }): string =>
  `${target.tenantId}\u0000${target.projectId}\u0000${target.artifactId}`;

/** 内容指纹：决定“同一提交”是否同一内容的稳定序列（不含时间/状态/自动 revision）。
 *  它与 idempotencyKey 一起判定重放或冲突；artifact.sha256 不同必然指纹不同。 */
const fingerprintOf = (request: AllocatableReceipt): string =>
  digestCanonical({
    scope: request.scope,
    tenantId: request.tenantId,
    projectId: request.projectId,
    artifactId: request.artifactId,
    producerRunId: request.producerRunId,
    formationId: request.formationId,
    reviewAttemptId: request.reviewAttemptId,
    consumer: request.consumer,
    receiptType: request.receiptType,
    eligibilitySnapshotDigest: request.eligibility.snapshotDigest,
    eligibilityFrozenAt: request.eligibility.frozenAt,
    parentReceiptId: request.parentReceiptId,
    producer: request.producer,
    artifact: request.artifact,
    digests: request.digests,
    terminalState: request.terminalState,
    supersedes: request.supersedes,
  });

/** 资格冻结（开始时）：冻结时刻 + 快照摘要 + 当前 reviewAttempt；旧判定只留痕不改写。 */
export interface EligibilityFreezeInput {
  reviewAttemptId: string;
  snapshotDigest: string;
  state?: EligibilityState;
  frozenAt?: string;
}

/** 冻结后的资格记录（含 reviewAttempt，用于复验时拒绝旧判定）。 */
export interface FrozenEligibility extends ReceiptEligibility {
  reviewAttemptId: string;
}

/** 快照摘要工具：把任意快照对象规范化后取 sha256，稳定可复算。 */
export const snapshotDigestOf = (snapshot: unknown): string => digestCanonical(snapshot);

/** 冻结资格：默认 ELIGIBLE，frozenAt 缺省取当前时刻（用注入时钟的调用方传 frozenAt）。 */
export function freezeEligibility(
  input: EligibilityFreezeInput,
  now: string = new Date().toISOString(),
): FrozenEligibility {
  if (typeof input.reviewAttemptId !== 'string' || input.reviewAttemptId.trim() === '') {
    throw new PlatformError('ELIGIBILITY_FROZEN', 'reviewAttemptId required');
  }
  if (typeof input.snapshotDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.snapshotDigest)) {
    throw new PlatformError('ELIGIBILITY_FROZEN', 'snapshotDigest shape');
  }
  const state = input.state ?? 'ELIGIBLE';
  if (state !== 'ELIGIBLE' && state !== 'INELIGIBLE' && state !== 'REVOKED') {
    throw new PlatformError('ELIGIBILITY_FROZEN', `state=${String(state)}`);
  }
  const frozenAt = input.frozenAt ?? now;
  if (typeof frozenAt !== 'string' || Number.isNaN(Date.parse(frozenAt))) {
    throw new PlatformError('ELIGIBILITY_FROZEN', 'frozenAt shape');
  }
  return Object.freeze({
    state,
    frozenAt,
    recheckedAt: null,
    snapshotDigest: input.snapshotDigest,
    reviewAttemptId: input.reviewAttemptId,
  });
}

/** 当前有效资格（提交/放行时读取的现状）：必须与冻结快照逐项一致才可复验通过。 */
export interface CurrentEligibility {
  reviewAttemptId: string;
  state: EligibilityState;
  snapshotDigest: string;
  /** 可选失效时刻：now 晚于该时刻视为失效（过期）。 */
  validUntil?: string;
}

/** 复验当前资格：当前必须 ELIGIBLE、快照摘要一致、reviewAttempt 一致且未过期，否则抛
 *  ELIGIBILITY_FROZEN。旧判定只留痕并另开 reviewAttempt（调用方另冻结新快照）。 */
export function recheckEligibility(
  frozen: EligibilityFreezeInput,
  current: CurrentEligibility,
  now: string = new Date().toISOString(),
): ReceiptEligibility {
  const frozenState = frozen.state ?? 'ELIGIBLE';
  if (frozenState !== 'ELIGIBLE') {
    throw new PlatformError('ELIGIBILITY_FROZEN', `frozen state=${frozenState}`);
  }
  if (current.state !== 'ELIGIBLE') {
    throw new PlatformError('ELIGIBILITY_FROZEN', `current state=${current.state}`);
  }
  if (current.snapshotDigest !== frozen.snapshotDigest) {
    throw new PlatformError('ELIGIBILITY_FROZEN', 'snapshot mismatch');
  }
  if (current.reviewAttemptId !== frozen.reviewAttemptId) {
    throw new PlatformError('ELIGIBILITY_FROZEN', 'reviewAttempt mismatch');
  }
  if (current.validUntil !== undefined) {
    if (typeof current.validUntil !== 'string' || Number.isNaN(Date.parse(current.validUntil))) {
      throw new PlatformError('ELIGIBILITY_FROZEN', 'validUntil shape');
    }
    if (Date.parse(now) > Date.parse(current.validUntil)) {
      throw new PlatformError('ELIGIBILITY_FROZEN', 'expired');
    }
  }
  if (typeof now !== 'string' || Number.isNaN(Date.parse(now))) {
    throw new PlatformError('ELIGIBILITY_FROZEN', 'now shape');
  }
  return Object.freeze({
    state: 'ELIGIBLE' as const,
    frozenAt: frozen.frozenAt ?? now,
    recheckedAt: now,
    snapshotDigest: frozen.snapshotDigest,
  });
}

/** 另开新 reviewAttempt：旧冻结判定原样保留（留痕只读），返回新尝试的冻结记录。 */
export function openReviewAttempt(
  _previous: FrozenEligibility,
  next: EligibilityFreezeInput,
  now: string = new Date().toISOString(),
): FrozenEligibility {
  return freezeEligibility(next, now);
}

interface AllocationEntry {
  idempotencyKey: string;
  issuanceKey: string;
  fingerprint: string;
  revision: number;
  receipt: FinalReceiptV1;
  receiptDigest: string;
}

/** 内存实现：可注入时钟；语义与 PG 表/事务一一对应（见文件头注释）。 */
export class InMemoryRevisionAllocator {
  private readonly now: () => string;
  private online: boolean;
  private readonly allocations = new Map<string, AllocationEntry>();
  private readonly byIssuanceKey = new Map<string, string>();
  private readonly maxRevisions = new Map<string, number>();
  private readonly leases = new Map<string, { epoch: number; token: string }>();
  private readonly tokens = new Map<string, { artifactKey: string; epoch: number }>();
  private tokenSeq = 0;

  constructor(options: InMemoryRevisionAllocatorOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.online = options.online ?? true;
  }

  /** 在线状态开关：离线写一律拒绝（模拟断连/隔离）。 */
  setOnline(online: boolean): void {
    this.online = online;
  }

  isOnline(): boolean {
    return this.online;
  }

  /** 获取写租约围栏：epoch 递增，旧 fenceToken 立即失效。 */
  acquireFence(target: { tenantId: string; projectId: string; artifactId: string }): FenceLease {
    const artifactKey = artifactKeyOf(target);
    const previous = this.leases.get(artifactKey);
    const epoch = (previous?.epoch ?? 0) + 1;
    this.tokenSeq += 1;
    const fenceToken = `fence-${artifactKey.length}-${epoch}-${this.tokenSeq}-${digestCanonical({ artifactKey, epoch, seq: this.tokenSeq }).slice(0, 16)}`;
    this.leases.set(artifactKey, { epoch, token: fenceToken });
    this.tokens.set(fenceToken, { artifactKey, epoch });
    return { artifactKey, epoch, fenceToken, issuedAt: this.now() };
  }

  /** 校验 fenceToken 是否仍为该目标当前 epoch；失效抛 FENCE_STALE_WRITE_REJECTED。 */
  private assertFence(target: { tenantId: string; projectId: string; artifactId: string }, fenceToken: string): void {
    const artifactKey = artifactKeyOf(target);
    const lease = this.leases.get(artifactKey);
    const token = this.tokens.get(fenceToken);
    if (!lease || !token || token.artifactKey !== artifactKey || token.epoch !== lease.epoch || lease.token !== fenceToken) {
      throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `artifact=${target.artifactId}`);
    }
  }

  /** 当前制品已分配的最大修订号（无历史为 0）。 */
  maxRevision(identity: { tenantId: string; projectId: string; artifactId: string }): number {
    return this.maxRevisions.get(artifactKeyOf(identity)) ?? 0;
  }

  /** 回执查询。 */
  getReceipt(receiptId: string): FinalReceiptV1 | undefined {
    for (const entry of this.allocations.values()) {
      if (entry.receipt.receiptId === receiptId) return entry.receipt;
    }
    return undefined;
  }

  /** 已签发回执总数（存储仅一行/幂等键）。 */
  receiptCount(): number {
    return this.allocations.size;
  }

  /** 某制品的全部回执（跨撤回/替代/失败历史）。 */
  receiptsOf(identity: { tenantId: string; projectId: string; artifactId: string }): FinalReceiptV1[] {
    const prefix = `${artifactKeyOf(identity)}\u0000`;
    const result: FinalReceiptV1[] = [];
    for (const [key, entry] of this.allocations) {
      if (key.startsWith(prefix)) result.push(entry.receipt);
    }
    return result.sort((left, right) => left.revision - right.revision);
  }

  /** 已发回执的旧件不得再次申请放行：该确切身份 (tenantId, projectId, artifactId, revision)
   *  一旦签发过回执，再次申请放行抛 FINAL_RECEIPT_CONFLICT；如需重审只能新建 revision。 */
  assertFreshReleaseTarget(identity: {
    tenantId: string;
    projectId: string;
    artifactId: string;
    revision: number;
  }): void {
    const key = `${artifactKeyOf(identity)}\u0000${identity.revision}`;
    if (this.allocations.has(key)) {
      throw new PlatformError(
        'FINAL_RECEIPT_CONFLICT',
        `already receipted ${identity.artifactId}@${identity.revision}; create a new revision to re-review`,
      );
    }
  }

  /** 分配或幂等重放。校验顺序：幂等键/签发键 → 在线 → fenceToken → 资格 → 版本单调 → 封闭校验。 */
  allocate(request: AllocatableReceipt): IssuanceResult {
    const target = { tenantId: request.tenantId, projectId: request.projectId, artifactId: request.artifactId };
    const fingerprint = fingerprintOf(request);
    const artifactKey = artifactKeyOf(target);
    const allocationKey = (revision: number): string => `${artifactKey}\u0000${revision}`;
    const existing = this.findByIdempotencyKey(request.idempotencyKey);

    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        throw new PlatformError('ISSUANCE_CONFLICT', `idempotencyKey=${request.idempotencyKey}`);
      }
      if (existing.issuanceKey !== request.issuance.key) {
        throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `issuanceKey reused for ${request.idempotencyKey}`);
      }
      return { receipt: existing.receipt, revision: existing.revision, replayed: true, receiptDigest: existing.receiptDigest };
    }
    const boundKey = this.byIssuanceKey.get(request.issuance.key);
    if (boundKey !== undefined && boundKey !== request.idempotencyKey) {
      throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `issuanceKey=${request.issuance.key}`);
    }
    if (!this.online) {
      throw new PlatformError('OFFLINE_WRITE_REJECTED', `artifact=${request.artifactId}`);
    }
    this.assertFence(target, request.fenceToken);
    if (request.eligibility.state !== 'ELIGIBLE') {
      throw new PlatformError('ELIGIBILITY_FROZEN', `eligibility state=${request.eligibility.state}`);
    }
    const currentMax = this.maxRevisions.get(artifactKey) ?? 0;
    if (request.expectedRevision !== undefined) {
      if (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision !== currentMax + 1) {
        throw new PlatformError(
          'REVISION_OVERWRITE_FORBIDDEN',
          `expected revision ${String(request.expectedRevision)} but next is ${currentMax + 1}`,
        );
      }
    }
    const revision = currentMax + 1;
    const receipt: FinalReceiptV1 = validateFinalReceipt({
      schemaVersion: 'final-receipt/v1',
      receiptId: request.receiptId,
      idempotencyKey: request.idempotencyKey,
      scope: request.scope,
      identity: {
        tenantId: request.tenantId,
        projectId: request.projectId,
        artifactId: request.artifactId,
        revision,
      },
      producerRunId: request.producerRunId,
      formationId: request.formationId,
      reviewAttemptId: request.reviewAttemptId,
      consumer: request.consumer,
      receiptType: request.receiptType,
      revision,
      artifactId: request.artifactId,
      allocation: {
        tenantId: request.tenantId,
        projectId: request.projectId,
        artifactId: request.artifactId,
        revision,
        monotonic: true,
      },
      issuance: { key: request.issuance.key, issuedOnce: true },
      eligibility: request.eligibility,
      fenceToken: request.fenceToken,
      parentReceiptId: request.parentReceiptId,
      producer: request.producer,
      artifact: request.artifact,
      digests: request.digests,
      terminalState: request.terminalState,
      state: 'ACTIVE',
      previousState: null,
      createdAt: this.now(),
      stateChangedAt: null,
      revokedBy: null,
      revokedReason: null,
      supersedes: request.supersedes,
      outboxEventId: request.outboxEventId,
    });
    const receiptDigest = canonicalReceiptDigest(receipt);
    const entry: AllocationEntry = {
      idempotencyKey: request.idempotencyKey,
      issuanceKey: request.issuance.key,
      fingerprint,
      revision,
      receipt,
      receiptDigest,
    };
    this.allocations.set(allocationKey(revision), entry);
    this.byIssuanceKey.set(request.issuance.key, request.idempotencyKey);
    this.idempotencyIndex.set(request.idempotencyKey, entry);
    this.maxRevisions.set(artifactKey, revision);
    return { receipt, revision, replayed: false, receiptDigest };
  }

  private readonly idempotencyIndex = new Map<string, AllocationEntry>();

  private findByIdempotencyKey(idempotencyKey: string): AllocationEntry | undefined {
    return this.idempotencyIndex.get(idempotencyKey);
  }

  /** 撤回/替代：只写新状态事件（previousState/操作者/原因/时间），不物理删除；
   *  返回迁移后的回执并替换内存中该键对应记录（修订号与派生摘要不变）。 */
  transition(receiptId: string, change: ReceiptStateChange): FinalReceiptV1 {
    for (const [key, entry] of this.allocations) {
      if (entry.receipt.receiptId !== receiptId) continue;
      const next = transitionReceiptState(entry.receipt, change);
      const nextEntry: AllocationEntry = { ...entry, receipt: next };
      this.allocations.set(key, nextEntry);
      this.idempotencyIndex.set(entry.idempotencyKey, nextEntry);
      return next;
    }
    throw new PlatformError('FINAL_RECEIPT_INVALID', `receipt not found: ${receiptId}`);
  }

  /** 回执当前状态快照（深拷贝由调用方按不可变约定使用）。 */
  stateOf(receiptId: string): ReceiptState {
    const receipt = this.getReceipt(receiptId);
    if (!receipt) throw new PlatformError('FINAL_RECEIPT_INVALID', `receipt not found: ${receiptId}`);
    return receipt.state;
  }
}


