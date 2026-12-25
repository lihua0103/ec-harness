/** 持久化写预留与租约围栏（EL-04）：写账的唯一权威预留记录。
 *
 *  状态机：PENDING -> RESERVED -> WRITING -> WRITTEN -> COMMITTED -> DELIVERED；
 *  异常：FAILED / TIMEOUT / PARTIAL / ORPHAN / RECONCILED_AFTER_CRASH /
 *  WRITE_RECONCILE_UNCERTAIN / REVOKED。
 *
 *  并发与重启口径：
 *  - 同一目标（相对路径 + 可选制品键）同时只允许一个有效预留，第二写者抛 WRITE_RESERVED；
 *  - 目标每次新预留递增 fence epoch，旧 fenceToken 写者抛 FENCE_STALE_WRITE_REJECTED；
 *  - 离线（无有效在线连接）写一律拒绝 OFFLINE_WRITE_REJECTED；
 *  - 崩溃对账只按可信预留摘要补记写账事实（RECONCILED_AFTER_CRASH），不补签回执、不覆盖目标；
 *    目标不存在置 FAILED；摘要不一致或状态不明隔离标 WRITE_RECONCILE_UNCERTAIN，
 *    此后同一路径不得再预留/自动重试。
 *
 *  本模块提供内存实现（PG DDL 见 pg/migrations/el-04-collaboration.sql 的 write_reservations 表），
 *  不自行落盘、不接生产存储。
 */
import { randomUUID } from 'node:crypto';
import { PlatformError } from '../registry.js';
import { assertWorkspaceRelativePath } from '../delivery/final-receipt.js';
import type { PgConnection } from '../pg/pg-connection.js';
import {
  writeReservationGet as pgWriteReservationGet,
  writeReservationGetByIdempotencyKey as pgWriteReservationGetByIdempotencyKey,
  writeReservationInsert as pgWriteReservationInsert,
  writeReservationListByState as pgWriteReservationListByState,
  writeReservationListForTarget as pgWriteReservationListForTarget,
  writeReservationLatestForTarget as pgWriteReservationLatestForTarget,
  writeReservationMaxFenceEpoch as pgWriteReservationMaxFenceEpoch,
  writeReservationTransition as pgWriteReservationTransition,
  type WriteReservationRow,
} from '../pg/store/collaboration-revisions.js';

/** 写预留状态（封闭枚举，与开发计划 4.5 消息状态一致）。 */
export const WRITE_RESERVATION_STATES = [
  'PENDING',
  'RESERVED',
  'WRITING',
  'WRITTEN',
  'COMMITTED',
  'DELIVERED',
  'FAILED',
  'TIMEOUT',
  'PARTIAL',
  'ORPHAN',
  'RECONCILED_AFTER_CRASH',
  'WRITE_RECONCILE_UNCERTAIN',
  'REVOKED',
] as const;
export type WriteReservationState = (typeof WRITE_RESERVATION_STATES)[number];

/** 可释放目标占位的终态：失败/超时/部分/孤儿/撤回后可重新预留（旧 fenceToken 仍失效）。 */
const RELEASING_STATES: readonly WriteReservationState[] = ['FAILED', 'TIMEOUT', 'PARTIAL', 'ORPHAN', 'REVOKED'];

/** 仍占位（阻止第二写者）的状态。 */
const OCCUPYING_STATES: readonly WriteReservationState[] = [
  'PENDING',
  'RESERVED',
  'WRITING',
  'WRITTEN',
  'COMMITTED',
  'DELIVERED',
  'RECONCILED_AFTER_CRASH',
  'WRITE_RECONCILE_UNCERTAIN',
];

export interface WriteDigest {
  sha256: string;
  sizeBytes: number;
}

/** 可注入的磁盘摘要读取器：目标不存在返回 null；无法确定返回 undefined。 */
export type WriteDigestReader = (relativePath: string) => WriteDigest | null | undefined;

export interface WriteReservation {
  reservationId: string;
  idempotencyKey: string;
  /** 可选制品键（如 tenant/project/artifact）；与相对路径共同构成目标键。 */
  artifactKey: string | null;
  targetKey: string;
  relativePath: string;
  owner: string;
  attemptId: string;
  revision: number;
  leaseExpiresAt: string;
  fenceToken: string;
  fenceEpoch: number;
  expectedDigest: WriteDigest | null;
  actualDigest: WriteDigest | null;
  state: WriteReservationState;
  reason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReserveWriteInput {
  idempotencyKey: string;
  relativePath: string;
  owner: string;
  attemptId: string;
  revision: number;
  expectedDigest?: WriteDigest | null;
  /** 预留租约时长（毫秒），缺省 30000。 */
  leaseMs?: number;
  artifactKey?: string;
}

export interface WriteFactRecord {
  kind: 'WRITE_FACT';
  reservationId: string;
  targetKey: string;
  relativePath: string;
  attemptId: string;
  revision: number;
  fenceToken: string;
  sha256: string;
  sizeBytes: number;
  status: 'RECONCILED_AFTER_CRASH';
  /** 恒 false：崩溃对账只补记写账事实，不补签回执/QC 判定。 */
  receiptIssued: false;
  recordedAt: string;
}

export interface WriteUncertaintyRecord {
  status: 'WRITE_RECONCILE_UNCERTAIN';
  reservationId: string;
  targetKey: string;
  relativePath: string;
  reasonCode: 'TRUSTED_DIGEST_MISSING' | 'DISK_TARGET_MISSING' | 'DIGEST_MISMATCH' | 'STATE_UNKNOWN';
  trustedDigest: WriteDigest | null;
  diskDigest: WriteDigest | null;
  recordedAt: string;
  /** 恒 false：隔离不覆盖目标、不自动重试。 */
  targetOverwritten: false;
}

export interface WriteReconcileOutcome {
  status: 'RECONCILED_AFTER_CRASH' | 'FAILED' | 'WRITE_RECONCILE_UNCERTAIN';
  reservation: WriteReservation;
  fact: WriteFactRecord | null;
  uncertainty: WriteUncertaintyRecord | null;
  receiptIssued: false;
  targetOverwritten: false;
  reasonCode?: WriteUncertaintyRecord['reasonCode'];
}

export interface WriteReservationStoreOptions {
  now?: () => string;
  uuid?: () => string;
  /** 是否在线（离线写拒绝）；缺省在线。 */
  online?: boolean;
  leaseMs?: number;
  /** 可选磁盘摘要读取器：reconcile 未显式传 diskDigest 时使用。 */
  readDiskDigest?: WriteDigestReader;
}

const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const nonEmpty = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 4096) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:shape`);
  }
  return value;
};

const validDigest = (value: unknown): value is WriteDigest =>
  typeof value === 'object'
  && value !== null
  && typeof (value as WriteDigest).sha256 === 'string'
  && SHA256.test((value as WriteDigest).sha256)
  && typeof (value as WriteDigest).sizeBytes === 'number'
  && Number.isSafeInteger((value as WriteDigest).sizeBytes)
  && (value as WriteDigest).sizeBytes >= 0;

const requireDigest = (value: unknown, field: string): WriteDigest => {
  if (!validDigest(value)) throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:digest`);
  return { sha256: value.sha256, sizeBytes: value.sizeBytes };
};

const requireSafeSegment = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !SAFE_SEGMENT.test(value)) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:segment`);
  }
  return value;
};

const copyReservation = (reservation: WriteReservation): WriteReservation => ({
  ...reservation,
  expectedDigest: reservation.expectedDigest ? { ...reservation.expectedDigest } : null,
  actualDigest: reservation.actualDigest ? { ...reservation.actualDigest } : null,
});

/** 修订隔离的基础目录（工作区相对路径）：workspace/<runId>/revisions/<rev>。 */
export function revisionIsolatedBaseDir(input: { runId: string; revision: number }): string {
  const runId = requireSafeSegment(input.runId, 'runId');
  const revision = input.revision;
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', 'revision:shape');
  }
  return assertWorkspaceRelativePath(`workspace/${runId}/revisions/${revision}`);
}

/** 修订隔离的工件路径：workspace/<runId>/revisions/<rev>/<fileName>。 */
export function revisionIsolatedArtifactPath(input: { runId: string; revision: number; fileName: string }): string {
  const base = revisionIsolatedBaseDir(input);
  const fileName = requireSafeSegment(input.fileName, 'fileName');
  const path = assertWorkspaceRelativePath(`${base}/${fileName}`);
  if (!path.startsWith(`${base}/`)) throw new PlatformError('FINAL_RECEIPT_INVALID', 'path:escape');
  return path;
}

/** 内存持久化预留存储：可注入时钟/UUID，语义与 PG 唯一约束/fence 列一致。 */
export class InMemoryWriteReservationStore {
  private readonly now: () => string;
  private readonly uuid: () => string;
  private readonly readDiskDigest: WriteDigestReader | undefined;
  private readonly defaultLeaseMs: number;
  private online: boolean;
  private readonly reservations = new Map<string, WriteReservation>();
  private readonly byIdempotencyKey = new Map<string, string>();
  private readonly byTarget = new Map<string, string[]>();
  private readonly fenceTokens = new Map<string, { targetKey: string; epoch: number }>();
  private readonly currentFence = new Map<string, { epoch: number; token: string }>();
  private readonly uncertainTargets = new Set<string>();
  private readonly facts: WriteFactRecord[] = [];
  private readonly uncertaintyRecords: WriteUncertaintyRecord[] = [];
  private epochSeq = 0;

  constructor(options: WriteReservationStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.uuid = options.uuid ?? (() => randomUUID());
    this.readDiskDigest = options.readDiskDigest;
    this.defaultLeaseMs = options.leaseMs ?? 30_000;
    this.online = options.online ?? true;
  }

  /** 在线状态开关：离线写一律拒绝（模拟断连/隔离）。 */
  setOnline(online: boolean): void {
    this.online = online;
  }

  isOnline(): boolean {
    return this.online;
  }

  /** 申请预留：同幂等键同载荷重放返回原预留；同键不同载荷抛 IDEMPOTENCY_KEY_REUSED；
   *  同目标已有占位抛 WRITE_RESERVED；不确定隔离目标抛 WRITE_RECONCILE_UNCERTAIN。 */
  reserve(input: ReserveWriteInput): WriteReservation {
    const idempotencyKey = nonEmpty(input.idempotencyKey, 'idempotencyKey');
    const relativePath = assertWorkspaceRelativePath(input.relativePath);
    const owner = nonEmpty(input.owner, 'owner');
    const attemptId = nonEmpty(input.attemptId, 'attemptId');
    if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'revision:shape');
    }
    const expectedDigest = input.expectedDigest === undefined || input.expectedDigest === null
      ? null
      : requireDigest(input.expectedDigest, 'expectedDigest');
    const artifactKey = input.artifactKey === undefined ? null : nonEmpty(input.artifactKey, 'artifactKey');
    const targetKey = artifactKey === null ? relativePath : `${artifactKey}\u0000${relativePath}`;
    const leaseMs = input.leaseMs ?? this.defaultLeaseMs;
    if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'leaseMs:shape');
    }
    const existingId = this.byIdempotencyKey.get(idempotencyKey);
    if (existingId !== undefined) {
      const existing = this.reservations.get(existingId);
      if (existing) {
        if (existing.targetKey !== targetKey || existing.owner !== owner || existing.attemptId !== attemptId
          || existing.revision !== input.revision || JSON.stringify(existing.expectedDigest) !== JSON.stringify(expectedDigest)) {
          throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `idempotencyKey=${idempotencyKey}`);
        }
        return copyReservation(existing);
      }
    }
    if (!this.online) {
      throw new PlatformError('OFFLINE_WRITE_REJECTED', `target=${relativePath}`);
    }
    if (this.uncertainTargets.has(targetKey)) {
      throw new PlatformError('WRITE_RECONCILE_UNCERTAIN', `target=${relativePath}`);
    }
    const previous = this.latestForTarget(targetKey);
    if (previous && OCCUPYING_STATES.includes(previous.state)) {
      if (previous.state === 'WRITE_RECONCILE_UNCERTAIN') {
        throw new PlatformError('WRITE_RECONCILE_UNCERTAIN', `target=${relativePath}`);
      }
      throw new PlatformError('WRITE_RESERVED', `target=${relativePath} held by ${previous.reservationId}`);
    }
    const now = this.now();
    const epoch = this.epochSeq + 1;
    this.epochSeq = epoch;
    const fenceToken = `fence-${epoch}-${this.uuid()}`;
    this.fenceTokens.set(fenceToken, { targetKey, epoch });
    this.currentFence.set(targetKey, { epoch, token: fenceToken });
    const reservation: WriteReservation = {
      reservationId: this.uuid(),
      idempotencyKey,
      artifactKey,
      targetKey,
      relativePath,
      owner,
      attemptId,
      revision: input.revision,
      leaseExpiresAt: new Date(Date.parse(now) + leaseMs).toISOString(),
      fenceToken,
      fenceEpoch: epoch,
      expectedDigest,
      actualDigest: null,
      state: 'RESERVED',
      reason: null,
      createdAt: now,
      updatedAt: now,
    };
    this.reservations.set(reservation.reservationId, reservation);
    this.byIdempotencyKey.set(idempotencyKey, reservation.reservationId);
    const list = this.byTarget.get(targetKey) ?? [];
    list.push(reservation.reservationId);
    this.byTarget.set(targetKey, list);
    return copyReservation(reservation);
  }

  /** 进入写入态：校验在线、fenceToken 当前有效与预留租约未过期。 */
  beginWrite(reservationId: string, fenceToken: string): WriteReservation {
    const reservation = this.must(reservationId);
    this.assertOnline(reservation.relativePath);
    this.assertFence(reservation, fenceToken);
    if (reservation.state !== 'RESERVED') {
      throw new PlatformError('WRITE_RESERVED', `reservation ${reservationId} state=${reservation.state}`);
    }
    if (Date.parse(this.now()) > Date.parse(reservation.leaseExpiresAt)) {
      this.update(reservation, { state: 'TIMEOUT', reason: 'lease-expired' });
      throw new PlatformError('WRITE_RESERVED', `reservation ${reservationId} lease expired`);
    }
    return this.update(reservation, { state: 'WRITING' });
  }

  /** 写入完成并校验摘要：与预留的预期摘要不一致即拒（不得据此声明写入成功）。 */
  markWritten(reservationId: string, fenceToken: string, digest?: WriteDigest): WriteReservation {
    const reservation = this.must(reservationId);
    this.assertOnline(reservation.relativePath);
    this.assertFence(reservation, fenceToken);
    if (reservation.state !== 'WRITING') {
      throw new PlatformError('WRITE_RESERVED', `reservation ${reservationId} state=${reservation.state}`);
    }
    const actual = digest === undefined ? null : requireDigest(digest, 'digest');
    if (actual && reservation.expectedDigest) {
      if (actual.sha256 !== reservation.expectedDigest.sha256 || actual.sizeBytes !== reservation.expectedDigest.sizeBytes) {
        throw new PlatformError('ARTIFACT_DIGEST_MISMATCH', `reservation ${reservationId}`);
      }
    }
    return this.update(reservation, { state: 'WRITTEN', actualDigest: actual ?? reservation.actualDigest });
  }

  /** 提交预留（CAS）：WRITTEN -> COMMITTED。 */
  commit(reservationId: string, fenceToken: string): WriteReservation {
    const reservation = this.must(reservationId);
    this.assertOnline(reservation.relativePath);
    this.assertFence(reservation, fenceToken);
    if (reservation.state !== 'WRITTEN') {
      throw new PlatformError('WRITE_RESERVED', `reservation ${reservationId} state=${reservation.state}`);
    }
    return this.update(reservation, { state: 'COMMITTED' });
  }

  /** 交付完成：COMMITTED -> DELIVERED。 */
  deliver(reservationId: string): WriteReservation {
    const reservation = this.must(reservationId);
    this.assertOnline(reservation.relativePath);
    if (reservation.state !== 'COMMITTED') {
      throw new PlatformError('WRITE_RESERVED', `reservation ${reservationId} state=${reservation.state}`);
    }
    return this.update(reservation, { state: 'DELIVERED' });
  }

  /** 终态释放（FAILED/TIMEOUT/PARTIAL/ORPHAN/REVOKED）：释放目标占位，旧 fenceToken 失效。 */
  markTerminal(
    reservationId: string,
    state: 'FAILED' | 'TIMEOUT' | 'PARTIAL' | 'ORPHAN' | 'REVOKED',
    reason: string,
  ): WriteReservation {
    if (!RELEASING_STATES.includes(state)) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', `state=${state}`);
    }
    const reservation = this.must(reservationId);
    return this.update(reservation, { state, reason: nonEmpty(reason, 'reason') });
  }

  /** 崩溃对账：同摘要只补记写账事实（不补签、不覆盖）；目标不存在置 FAILED；
   *  摘要不一致或状态不明隔离标 WRITE_RECONCILE_UNCERTAIN，同一路径不再允许预留/自动重试。 */
  reconcile(reservationId: string, diskDigest?: WriteDigest | null): WriteReconcileOutcome {
    const reservation = this.must(reservationId);
    if (reservation.state === 'WRITE_RECONCILE_UNCERTAIN') {
      const existing = this.uncertaintyRecords.find((item) => item.reservationId === reservationId) ?? null;
      return {
        status: 'WRITE_RECONCILE_UNCERTAIN',
        reservation: copyReservation(reservation),
        fact: null,
        uncertainty: existing ? { ...existing } : null,
        receiptIssued: false,
        targetOverwritten: false,
        reasonCode: existing?.reasonCode,
      };
    }
    if (reservation.state === 'RECONCILED_AFTER_CRASH') {
      const existing = this.facts.find((item) => item.reservationId === reservationId) ?? null;
      return {
        status: 'RECONCILED_AFTER_CRASH',
        reservation: copyReservation(reservation),
        fact: existing ? { ...existing } : null,
        uncertainty: null,
        receiptIssued: false,
        targetOverwritten: false,
      };
    }
    const trusted = reservation.expectedDigest;
    if (!validDigest(trusted)) {
      return this.isolate(reservation, 'TRUSTED_DIGEST_MISSING', null, null);
    }
    let disk: WriteDigest | null | undefined;
    if (diskDigest !== undefined) {
      disk = diskDigest;
    } else if (this.readDiskDigest) {
      disk = this.readDiskDigest(reservation.relativePath);
    } else {
      disk = undefined;
    }
    if (disk === null) {
      const updated = this.update(reservation, { state: 'FAILED', reason: 'disk-target-missing' });
      return {
        status: 'FAILED',
        reservation: updated,
        fact: null,
        uncertainty: null,
        receiptIssued: false,
        targetOverwritten: false,
        reasonCode: 'DISK_TARGET_MISSING',
      };
    }
    if (disk === undefined || !validDigest(disk)) {
      return this.isolate(reservation, 'STATE_UNKNOWN', { ...trusted }, null);
    }
    if (disk.sha256 !== trusted.sha256 || disk.sizeBytes !== trusted.sizeBytes) {
      return this.isolate(reservation, 'DIGEST_MISMATCH', { ...trusted }, { ...disk });
    }
    const recordedAt = this.now();
    const updated = this.update(reservation, {
      state: 'RECONCILED_AFTER_CRASH',
      actualDigest: { ...disk },
      reason: 'reconciled-after-crash',
    });
    const fact: WriteFactRecord = {
      kind: 'WRITE_FACT',
      reservationId: reservation.reservationId,
      targetKey: reservation.targetKey,
      relativePath: reservation.relativePath,
      attemptId: reservation.attemptId,
      revision: reservation.revision,
      fenceToken: reservation.fenceToken,
      sha256: trusted.sha256,
      sizeBytes: trusted.sizeBytes,
      status: 'RECONCILED_AFTER_CRASH',
      receiptIssued: false,
      recordedAt,
    };
    this.facts.push(fact);
    return {
      status: 'RECONCILED_AFTER_CRASH',
      reservation: updated,
      fact: { ...fact },
      uncertainty: null,
      receiptIssued: false,
      targetOverwritten: false,
    };
  }

  get(reservationId: string): WriteReservation | undefined {
    const reservation = this.reservations.get(reservationId);
    return reservation ? copyReservation(reservation) : undefined;
  }

  getByIdempotencyKey(idempotencyKey: string): WriteReservation | undefined {
    const id = this.byIdempotencyKey.get(idempotencyKey);
    return id === undefined ? undefined : this.get(id);
  }

  listForTargetKey(targetKey: string): WriteReservation[] {
    return (this.byTarget.get(targetKey) ?? [])
      .map((id) => this.reservations.get(id))
      .filter((item): item is WriteReservation => item !== undefined)
      .map(copyReservation);
  }

  /** 已补记的写账事实（只证明同一写事实已落盘，不含回执/签发）。 */
  writeFacts(): WriteFactRecord[] {
    return this.facts.map((item) => ({ ...item }));
  }

  /** 不确定隔离记录。 */
  uncertainties(): WriteUncertaintyRecord[] {
    return this.uncertaintyRecords.map((item) => ({ ...item }));
  }

  private latestForTarget(targetKey: string): WriteReservation | undefined {
    const ids = this.byTarget.get(targetKey) ?? [];
    const last = ids[ids.length - 1];
    return last === undefined ? undefined : this.reservations.get(last);
  }

  private must(reservationId: string): WriteReservation {
    const id = nonEmpty(reservationId, 'reservationId');
    const reservation = this.reservations.get(id);
    if (!reservation) throw new PlatformError('WRITE_RESERVED', `reservation not found: ${id}`);
    return reservation;
  }

  private assertOnline(relativePath: string): void {
    if (!this.online) throw new PlatformError('OFFLINE_WRITE_REJECTED', `target=${relativePath}`);
  }

  private assertFence(reservation: WriteReservation, fenceToken: string): void {
    const token = typeof fenceToken === 'string' ? this.fenceTokens.get(fenceToken) : undefined;
    const current = this.currentFence.get(reservation.targetKey);
    if (
      !token
      || token.targetKey !== reservation.targetKey
      || !current
      || current.token !== fenceToken
      || reservation.fenceToken !== fenceToken
    ) {
      throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `reservation ${reservation.reservationId}`);
    }
  }

  private update(reservation: WriteReservation, patch: Partial<WriteReservation>): WriteReservation {
    const next: WriteReservation = { ...reservation, ...patch, updatedAt: this.now() };
    this.reservations.set(next.reservationId, next);
    return copyReservation(next);
  }

  private isolate(
    reservation: WriteReservation,
    reasonCode: WriteUncertaintyRecord['reasonCode'],
    trustedDigest: WriteDigest | null,
    diskDigest: WriteDigest | null,
  ): WriteReconcileOutcome {
    const recordedAt = this.now();
    const updated = this.update(reservation, { state: 'WRITE_RECONCILE_UNCERTAIN', reason: reasonCode });
    this.uncertainTargets.add(reservation.targetKey);
    const record: WriteUncertaintyRecord = {
      status: 'WRITE_RECONCILE_UNCERTAIN',
      reservationId: reservation.reservationId,
      targetKey: reservation.targetKey,
      relativePath: reservation.relativePath,
      reasonCode,
      trustedDigest: trustedDigest ? { ...trustedDigest } : null,
      diskDigest: diskDigest ? { ...diskDigest } : null,
      recordedAt,
      targetOverwritten: false,
    };
    this.uncertaintyRecords.push(record);
    return {
      status: 'WRITE_RECONCILE_UNCERTAIN',
      reservation: updated,
      fact: null,
      uncertainty: { ...record },
      receiptIssued: false,
      targetOverwritten: false,
      reasonCode,
    };
  }
}

const copyRowToReservation = (row: WriteReservationRow): WriteReservation => ({
  reservationId: row.reservationId,
  idempotencyKey: row.idempotencyKey,
  artifactKey: row.artifactKey,
  targetKey: row.targetKey,
  relativePath: row.relativePath,
  owner: row.owner,
  attemptId: row.attemptId,
  revision: row.revision,
  leaseExpiresAt: row.leaseExpiresAt,
  fenceToken: row.fenceToken,
  fenceEpoch: row.fenceEpoch,
  expectedDigest: row.expectedDigest ? { ...row.expectedDigest } : null,
  actualDigest: row.actualDigest ? { ...row.actualDigest } : null,
  state: row.state as WriteReservationState,
  reason: row.reason,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

export interface PgWriteReservationStoreOptions {
  db: PgConnection;
  transaction?: <T>(action: () => T) => T;
  now?: () => string;
  uuid?: () => string;
  online?: boolean;
  leaseMs?: number;
  readDiskDigest?: WriteDigestReader;
  audit?: (actor: string, action: string, target: string, details: unknown) => void;
}

/** PG 持久化写预留存储：write_reservations 真实读写（部分唯一索引保证同目标单占位、
 *  fence_epoch 递增围栏、状态 CAS 迁移、崩溃对账仅按可信摘要补记写账事实不补签）。 */
export class PgWriteReservationStore {
  private readonly db: PgConnection;
  private readonly tx: <T>(action: () => T) => T;
  private readonly now: () => string;
  private readonly uuid: () => string;
  private readonly readDiskDigest: WriteDigestReader | undefined;
  private readonly defaultLeaseMs: number;
  private readonly audit: ((actor: string, action: string, target: string, details: unknown) => void) | undefined;
  private online: boolean;

  constructor(options: PgWriteReservationStoreOptions) {
    this.db = options.db;
    this.tx = options.transaction ?? (<T>(action: () => T): T => options.db.transaction<T>(action));
    this.now = options.now ?? (() => new Date().toISOString());
    this.uuid = options.uuid ?? (() => randomUUID());
    this.readDiskDigest = options.readDiskDigest;
    this.defaultLeaseMs = options.leaseMs ?? 30_000;
    this.online = options.online ?? true;
    this.audit = options.audit;
  }

  setOnline(online: boolean): void {
    this.online = online;
  }

  isOnline(): boolean {
    return this.online;
  }

  reserve(input: ReserveWriteInput): WriteReservation {
    const idempotencyKey = nonEmpty(input.idempotencyKey, 'idempotencyKey');
    const relativePath = assertWorkspaceRelativePath(input.relativePath);
    const owner = nonEmpty(input.owner, 'owner');
    const attemptId = nonEmpty(input.attemptId, 'attemptId');
    if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'revision:shape');
    }
    const expectedDigest = input.expectedDigest === undefined || input.expectedDigest === null
      ? null
      : requireDigest(input.expectedDigest, 'expectedDigest');
    const artifactKey = input.artifactKey === undefined ? null : nonEmpty(input.artifactKey, 'artifactKey');
    const targetKey = artifactKey === null ? relativePath : `${artifactKey}\u0000${relativePath}`;
    const leaseMs = input.leaseMs ?? this.defaultLeaseMs;
    if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new PlatformError('FINAL_RECEIPT_INVALID', 'leaseMs:shape');
    const existing = pgWriteReservationGetByIdempotencyKey(this.db, idempotencyKey);
    if (existing !== undefined) {
      const same = existing.targetKey === targetKey && existing.owner === owner && existing.attemptId === attemptId
        && existing.revision === input.revision && JSON.stringify(existing.expectedDigest) === JSON.stringify(expectedDigest);
      if (!same) throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `idempotencyKey=${idempotencyKey}`);
      return copyRowToReservation(existing);
    }
    if (!this.online) throw new PlatformError('OFFLINE_WRITE_REJECTED', `target=${relativePath}`);
    const latest = pgWriteReservationLatestForTarget(this.db, targetKey);
    if (latest !== undefined && OCCUPYING_STATES.includes(latest.state as WriteReservationState)) {
      if (latest.state === 'WRITE_RECONCILE_UNCERTAIN') {
        throw new PlatformError('WRITE_RECONCILE_UNCERTAIN', `target=${relativePath}`);
      }
      throw new PlatformError('WRITE_RESERVED', `target=${relativePath} held by ${latest.reservationId}`);
    }
    const now = this.now();
    const epoch = pgWriteReservationMaxFenceEpoch(this.db, targetKey) + 1;
    const fenceToken = `fence-${epoch}-${this.uuid()}`;
    const row: WriteReservationRow = {
      reservationId: this.uuid(),
      idempotencyKey,
      artifactKey,
      targetKey,
      relativePath,
      owner,
      attemptId,
      revision: input.revision,
      leaseExpiresAt: new Date(Date.parse(now) + leaseMs).toISOString(),
      fenceToken,
      fenceEpoch: epoch,
      expectedDigest,
      actualDigest: null,
      state: 'RESERVED',
      reason: null,
      createdAt: now,
      updatedAt: now,
    };
    const inserted = this.tx(() => pgWriteReservationInsert(this.db, row));
    this.audit?.(owner, 'collaboration.write-reservation.reserve', relativePath, {
      reservationId: inserted.row.reservationId, idempotencyKey, attemptId, revision: input.revision,
      fenceEpoch: epoch, replayed: inserted.replayed,
    });
    return copyRowToReservation(inserted.row);
  }

  beginWrite(reservationId: string, fenceToken: string): WriteReservation {
    return this.tx(() => {
      const row = this.must(reservationId);
      this.assertOnline(row.relativePath);
      this.assertFence(row, fenceToken);
      if (row.state !== 'RESERVED') {
        throw new PlatformError('WRITE_RESERVED', `reservation ${reservationId} state=${row.state}`);
      }
      if (Date.parse(this.now()) > Date.parse(row.leaseExpiresAt)) {
        this.transition(row, ['RESERVED'], 'TIMEOUT', { reason: 'lease-expired' });
        throw new PlatformError('WRITE_RESERVED', `reservation ${reservationId} lease expired`);
      }
      return this.copy(this.transition(row, ['RESERVED'], 'WRITING', { fenceToken }));
    });
  }

  markWritten(reservationId: string, fenceToken: string, digest?: WriteDigest): WriteReservation {
    return this.tx(() => {
      const row = this.must(reservationId);
      this.assertOnline(row.relativePath);
      this.assertFence(row, fenceToken);
      if (row.state !== 'WRITING') {
        throw new PlatformError('WRITE_RESERVED', `reservation ${reservationId} state=${row.state}`);
      }
      const actual = digest === undefined ? null : requireDigest(digest, 'digest');
      if (actual && row.expectedDigest) {
        if (actual.sha256 !== row.expectedDigest.sha256 || actual.sizeBytes !== row.expectedDigest.sizeBytes) {
          throw new PlatformError('ARTIFACT_DIGEST_MISMATCH', `reservation ${reservationId}`);
        }
      }
      return this.copy(this.transition(row, ['WRITING'], 'WRITTEN', {
        fenceToken,
        ...(actual ? { actualDigest: actual } : {}),
      }));
    });
  }

  commit(reservationId: string, fenceToken: string): WriteReservation {
    return this.tx(() => {
      const row = this.must(reservationId);
      this.assertOnline(row.relativePath);
      this.assertFence(row, fenceToken);
      if (row.state !== 'WRITTEN') {
        throw new PlatformError('WRITE_RESERVED', `reservation ${reservationId} state=${row.state}`);
      }
      return this.copy(this.transition(row, ['WRITTEN'], 'COMMITTED', { fenceToken }));
    });
  }

  deliver(reservationId: string): WriteReservation {
    return this.tx(() => {
      const row = this.must(reservationId);
      this.assertOnline(row.relativePath);
      if (row.state !== 'COMMITTED') {
        throw new PlatformError('WRITE_RESERVED', `reservation ${reservationId} state=${row.state}`);
      }
      return this.copy(this.transition(row, ['COMMITTED'], 'DELIVERED', {}));
    });
  }

  markTerminal(reservationId: string, state: 'FAILED' | 'TIMEOUT' | 'PARTIAL' | 'ORPHAN' | 'REVOKED', reason: string): WriteReservation {
    if (!RELEASING_STATES.includes(state)) throw new PlatformError('FINAL_RECEIPT_INVALID', `state=${state}`);
    return this.tx(() => {
      const row = this.must(reservationId);
      return this.copy(this.transition(row, WRITE_RESERVATION_STATES, state, { reason: nonEmpty(reason, 'reason') }));
    });
  }

  reconcile(reservationId: string, diskDigest?: WriteDigest | null): WriteReconcileOutcome {
    return this.tx(() => {
      const row = this.must(reservationId);
      if (row.state === 'WRITE_RECONCILE_UNCERTAIN') {
        return {
          status: 'WRITE_RECONCILE_UNCERTAIN',
          reservation: this.copy(row),
          fact: null,
          uncertainty: this.uncertaintyOf(row),
          receiptIssued: false,
          targetOverwritten: false,
          reasonCode: (row.reason ?? 'STATE_UNKNOWN') as WriteUncertaintyRecord['reasonCode'],
        };
      }
      if (row.state === 'RECONCILED_AFTER_CRASH') {
        return {
          status: 'RECONCILED_AFTER_CRASH',
          reservation: this.copy(row),
          fact: this.factOf(row),
          uncertainty: null,
          receiptIssued: false,
          targetOverwritten: false,
        };
      }
      const trusted = row.expectedDigest;
      if (!validDigest(trusted)) return this.isolate(row, 'TRUSTED_DIGEST_MISSING', null, null);
      let disk: WriteDigest | null | undefined;
      if (diskDigest !== undefined) disk = diskDigest;
      else if (this.readDiskDigest) disk = this.readDiskDigest(row.relativePath);
      else disk = undefined;
      if (disk === null) {
        const updated = this.transition(row, WRITE_RESERVATION_STATES, 'FAILED', { reason: 'disk-target-missing' });
        this.audit?.(row.owner, 'collaboration.write-reservation.reconcile', row.relativePath, {
          reservationId, status: 'FAILED', reasonCode: 'DISK_TARGET_MISSING', receiptIssued: false,
        });
        return {
          status: 'FAILED',
          reservation: this.copy(updated),
          fact: null,
          uncertainty: null,
          receiptIssued: false,
          targetOverwritten: false,
          reasonCode: 'DISK_TARGET_MISSING',
        };
      }
      if (disk === undefined || !validDigest(disk)) {
        return this.isolate(row, 'STATE_UNKNOWN', { ...trusted }, null);
      }
      if (disk.sha256 !== trusted.sha256 || disk.sizeBytes !== trusted.sizeBytes) {
        return this.isolate(row, 'DIGEST_MISMATCH', { ...trusted }, { ...disk });
      }
      const updated = this.transition(row, WRITE_RESERVATION_STATES, 'RECONCILED_AFTER_CRASH', {
        actualDigest: { ...disk },
        reason: 'reconciled-after-crash',
      });
      const fact = this.factOf(updated) as WriteFactRecord;
      this.audit?.(row.owner, 'collaboration.write-reservation.reconcile', row.relativePath, {
        reservationId, status: 'RECONCILED_AFTER_CRASH', sha256: trusted.sha256, receiptIssued: false,
      });
      return {
        status: 'RECONCILED_AFTER_CRASH',
        reservation: this.copy(updated),
        fact,
        uncertainty: null,
        receiptIssued: false,
        targetOverwritten: false,
      };
    });
  }

  get(reservationId: string): WriteReservation | undefined {
    const row = pgWriteReservationGet(this.db, reservationId);
    return row === undefined ? undefined : this.copy(row);
  }

  getByIdempotencyKey(idempotencyKey: string): WriteReservation | undefined {
    const row = pgWriteReservationGetByIdempotencyKey(this.db, idempotencyKey);
    return row === undefined ? undefined : this.copy(row);
  }

  listForTargetKey(targetKey: string): WriteReservation[] {
    return pgWriteReservationListForTarget(this.db, targetKey).map((row) => this.copy(row));
  }

  writeFacts(): WriteFactRecord[] {
    return pgWriteReservationListByState(this.db, 'RECONCILED_AFTER_CRASH')
      .map((row) => this.factOf(row))
      .filter((fact): fact is WriteFactRecord => fact !== null);
  }

  uncertainties(): WriteUncertaintyRecord[] {
    return pgWriteReservationListByState(this.db, 'WRITE_RECONCILE_UNCERTAIN')
      .map((row) => this.uncertaintyOf(row))
      .filter((item): item is WriteUncertaintyRecord => item !== null);
  }

  private copy(row: WriteReservationRow): WriteReservation {
    return copyRowToReservation(row);
  }

  private must(reservationId: string): WriteReservationRow {
    const id = nonEmpty(reservationId, 'reservationId');
    const row = pgWriteReservationGet(this.db, id);
    if (row === undefined) throw new PlatformError('WRITE_RESERVED', `reservation not found: ${id}`);
    return row;
  }

  private assertOnline(relativePath: string): void {
    if (!this.online) throw new PlatformError('OFFLINE_WRITE_REJECTED', `target=${relativePath}`);
  }

  private assertFence(row: WriteReservationRow, fenceToken: string): void {
    const latest = pgWriteReservationLatestForTarget(this.db, row.targetKey);
    if (
      typeof fenceToken !== 'string'
      || latest === undefined
      || latest.fenceToken !== fenceToken
      || row.fenceToken !== fenceToken
    ) {
      throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `reservation ${row.reservationId}`);
    }
  }

  private transition(
    row: WriteReservationRow,
    from: readonly WriteReservationState[],
    to: WriteReservationState,
    patch: { fenceToken?: string; reason?: string; actualDigest?: WriteDigest },
  ): WriteReservationRow {
    const updated = pgWriteReservationTransition(this.db, {
      reservationId: row.reservationId,
      from,
      to,
      ...(patch.fenceToken !== undefined ? { fenceToken: patch.fenceToken } : {}),
      ...(patch.reason !== undefined ? { reason: patch.reason } : {}),
      ...(patch.actualDigest !== undefined ? { actualDigest: patch.actualDigest } : {}),
      updatedAt: this.now(),
    });
    this.audit?.(row.owner, 'collaboration.write-reservation.transition', row.relativePath, {
      reservationId: row.reservationId, from: row.state, to, fenceEpoch: row.fenceEpoch,
    });
    return updated;
  }

  private isolate(
    row: WriteReservationRow,
    reasonCode: WriteUncertaintyRecord['reasonCode'],
    trustedDigest: WriteDigest | null,
    diskDigest: WriteDigest | null,
  ): WriteReconcileOutcome {
    const updated = this.transition(row, WRITE_RESERVATION_STATES, 'WRITE_RECONCILE_UNCERTAIN', {
      reason: reasonCode,
      ...(diskDigest !== null ? { actualDigest: diskDigest } : {}),
    });
    const uncertainty = this.uncertaintyOf(updated) as WriteUncertaintyRecord;
    this.audit?.(row.owner, 'collaboration.write-reservation.isolate', row.relativePath, {
      reservationId: row.reservationId, reasonCode, trustedDigest, diskDigest, targetOverwritten: false,
    });
    return {
      status: 'WRITE_RECONCILE_UNCERTAIN',
      reservation: this.copy(updated),
      fact: null,
      uncertainty,
      receiptIssued: false,
      targetOverwritten: false,
      reasonCode,
    };
  }

  private factOf(row: WriteReservationRow): WriteFactRecord | null {
    const digest = row.actualDigest ?? row.expectedDigest;
    if (row.state !== 'RECONCILED_AFTER_CRASH' || digest === null) return null;
    return {
      kind: 'WRITE_FACT',
      reservationId: row.reservationId,
      targetKey: row.targetKey,
      relativePath: row.relativePath,
      attemptId: row.attemptId,
      revision: row.revision,
      fenceToken: row.fenceToken,
      sha256: digest.sha256,
      sizeBytes: digest.sizeBytes,
      status: 'RECONCILED_AFTER_CRASH',
      receiptIssued: false,
      recordedAt: row.updatedAt,
    };
  }

  private uncertaintyOf(row: WriteReservationRow): WriteUncertaintyRecord | null {
    if (row.state !== 'WRITE_RECONCILE_UNCERTAIN') return null;
    return {
      status: 'WRITE_RECONCILE_UNCERTAIN',
      reservationId: row.reservationId,
      targetKey: row.targetKey,
      relativePath: row.relativePath,
      reasonCode: (row.reason ?? 'STATE_UNKNOWN') as WriteUncertaintyRecord['reasonCode'],
      trustedDigest: row.expectedDigest ? { ...row.expectedDigest } : null,
      diskDigest: row.actualDigest ? { ...row.actualDigest } : null,
      recordedAt: row.updatedAt,
      targetOverwritten: false,
    };
  }
}
