/** 调度进展与心跳分离、租约接管与有界重试（EL-06）。
 *
 *  语义约束：
 *  - 心跳（heartbeatAt）只表示 worker 存活，不推进步骤、不改 progressSeq/progressDigest；
 *  - 有效进展必须带可验证变化：progressDigest/产物摘要/贡献计数任一发生变化才递增 progressSeq；
 *  - 写入与回报携带 leaseEpoch 做 CAS，旧租约持有者（epoch 不匹配、已过期或已换主）迟到写入
 *    抛 FENCE_STALE_WRITE_REJECTED；过期租约可被新 worker 接管且同一过期只接管一次；
 *  - 有界重试：最大次数 + 指数退避（时钟可注入），每次尝试留记录；超过上限返回 DEAD_LETTER，
 *    尝试按幂等键去重，重启恢复重复提交同一幂等键不产生新记录。
 *
 *  PG 对应表 scheduler_job_attempts 见 pg/migrations/el-06-scheduler.sql；本模块只提供内存实现与
 *  纯判定，不接生产存储，也不在开关 SCHEDULER_PROGRESS_V2 关闭时启用。
 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';

/** 调度进展 v2 开关名；默认关。 */
export const SCHEDULER_PROGRESS_V2_FLAG = 'SCHEDULER_PROGRESS_V2';

/** 开关判定：未设、空串、'0'、'false'、'off'、'no' 视为关闭，其余视为打开。 */
export function schedulerProgressV2Enabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env[SCHEDULER_PROGRESS_V2_FLAG];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

/** 作业状态（与 EL-06 消息状态口径一致）。 */
export type JobState =
  | 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'DEGRADED' | 'FAILED' | 'TIMEOUT' | 'DEAD_LETTER';

/** 作业进展快照：租约、心跳与进展分字段保存。 */
export interface JobProgressSnapshot {
  readonly jobId: string;
  readonly stepId?: string;
  readonly state: JobState;
  readonly leaseOwner: string | null;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt: string | null;
  readonly heartbeatAt: string | null;
  readonly progressSeq: number;
  readonly progressDigest: string | null;
  readonly artifactDigest: string | null;
  readonly contributionCount: number;
  readonly attemptCount: number;
  readonly nextAttemptAt: string | null;
  readonly deadLetterReason: string | null;
  readonly leaseTakeoverCount: number;
  readonly updatedAt: string;
}

/** 一次租约授予结果：takeover 表示接管了已过期租约；同一过期只接管一次。 */
export interface LeaseGrant {
  readonly jobId: string;
  readonly owner: string;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt: string;
  readonly takeover: boolean;
  readonly leaseTakeoverCount: number;
}

/** 一次尝试的记录：按幂等键唯一，重启恢复重放同一键不新增。 */
export interface AttemptRecord {
  jobId: string;
  attempt: number;
  idempotencyKey: string;
  startedAt: string;
  failedAt: string | null;
  reasonCode: string | null;
  nextAttemptAt: string | null;
  deadLettered: boolean;
}

/** 进展上报结果：无可验证变化时拒绝推进，返回 PROGRESS_UNCHANGED。 */
export interface ProgressResult {
  readonly advanced: boolean;
  readonly code?: 'PROGRESS_UNCHANGED';
  readonly progressSeq: number;
  readonly progressDigest: string | null;
  readonly snapshot: JobProgressSnapshot;
}

/** 开始一次尝试的结果：reused 表示同一幂等键已存在，未重复建记录。 */
export interface BeginAttemptResult {
  readonly record: AttemptRecord;
  readonly reused: boolean;
}

/** 失败退避结果：RETRY_SCHEDULED 给出下次尝试时刻；DEAD_LETTER 表示超过上限。 */
export type AttemptFailureResult =
  | {
    readonly outcome: 'RETRY_SCHEDULED';
    readonly code: 'RETRY_SCHEDULED';
    readonly jobId: string;
    readonly attempt: number;
    readonly attempts: number;
    readonly reasonCode: string;
    readonly delayMs: number;
    readonly nextAttemptAt: string;
    readonly record: AttemptRecord;
  }
  | {
    readonly outcome: 'DEAD_LETTER';
    readonly code: 'DEAD_LETTER';
    readonly jobId: string;
    readonly attempt: number;
    readonly attempts: number;
    readonly reasonCode: string;
    readonly delayMs: null;
    readonly nextAttemptAt: null;
    readonly record: AttemptRecord;
  };

export interface ProgressLeaseStoreOptions {
  /** 可注入时钟（毫秒）；缺省 Date.now。 */
  now?: () => number;
  /** 缺省租约时长（毫秒）；缺省 30 秒。 */
  leaseTtlMs?: number;
  /** 缺省最大退避（毫秒）；缺省 10 分钟。 */
  maxDelayMs?: number;
}

/** 心跳入参：只续租与记存活时刻，不携带进展字段。 */
export interface HeartbeatInput {
  readonly leaseEpoch: number;
  readonly owner?: string;
  readonly ttlMs?: number;
}

/** 进展入参：至少携带一个与现值不同、可验证的进展证据。 */
export interface ProgressInput {
  readonly leaseEpoch: number;
  readonly owner?: string;
  readonly progressDigest?: string;
  readonly artifactDigest?: string;
  readonly contributionCount?: number;
}

/** 终态回报入参：按租约纪元 CAS，旧 epoch 迟到回报被拒。 */
export interface TerminalInput {
  readonly leaseEpoch: number;
  readonly owner?: string;
  readonly state: 'COMPLETED' | 'DEGRADED' | 'FAILED' | 'TIMEOUT' | 'DEAD_LETTER';
  readonly reasonCode?: string;
}

export interface ClaimLeaseInput {
  readonly owner: string;
  readonly ttlMs?: number;
  /** 期望的租约纪元（CAS）；不匹配时抛 FENCE_STALE_WRITE_REJECTED。 */
  readonly expectedEpoch?: number;
}

export interface AttemptFailureInput {
  readonly leaseEpoch: number;
  readonly owner?: string;
  readonly idempotencyKey: string;
  readonly reasonCode: string;
  readonly maxAttempts: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
}

interface JobRecord {
  jobId: string;
  stepId?: string;
  state: JobState;
  leaseOwner: string | null;
  leaseEpoch: number;
  leaseExpiresAtMs: number | null;
  heartbeatAt: string | null;
  progressSeq: number;
  progressDigest: string | null;
  artifactDigest: string | null;
  contributionCount: number;
  attemptCount: number;
  attempts: AttemptRecord[];
  nextAttemptAt: string | null;
  deadLetterReason: string | null;
  leaseTakeoverCount: number;
  leaseTtlMs: number;
  updatedAt: string;
}

const DEFAULT_LEASE_TTL_MS = 30_000;
const DEFAULT_MAX_DELAY_MS = 10 * 60_000;

const digestOf = (jobId: string, artifactDigest: string | null, contributionCount: number): string =>
  createHash('sha256')
    .update(JSON.stringify({ jobId, artifactDigest, contributionCount }))
    .digest('hex');

/** 进展/租约内存账本：可注入时钟；语义与 scheduler_job_attempts 表一致。 */
export class ProgressLeaseStore {
  private readonly now: () => number;
  private readonly defaultTtlMs: number;
  private readonly maxDelayMs: number;
  private readonly jobs = new Map<string, JobRecord>();

  constructor(options: ProgressLeaseStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.defaultTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  }

  /** 登记（或取回）作业；同一 jobId 幂等。 */
  registerJob(jobId: string, options: { stepId?: string } = {}): JobProgressSnapshot {
    return this.snapshotOf(this.ensureJob(jobId, options.stepId));
  }

  /** 只读快照；不存在返回 undefined。 */
  get(jobId: string): JobProgressSnapshot | undefined {
    const job = this.jobs.get(jobId);
    return job === undefined ? undefined : this.snapshotOf(job);
  }

  /** 全部作业快照（按 jobId 排序）。 */
  listJobs(): JobProgressSnapshot[] {
    return [...this.jobs.values()]
      .sort((left, right) => (left.jobId < right.jobId ? -1 : left.jobId > right.jobId ? 1 : 0))
      .map((job) => this.snapshotOf(job));
  }

  /** 取得或续用租约：无主/已过期可接管（epoch+1）；他人在有效租约内抛 LEASE_ACTIVE。
   *  同一过期租约第一次接管后新租约立即生效，第二次接管因未过期被拒，故只接管一次。 */
  claimLease(jobId: string, input: ClaimLeaseInput): LeaseGrant {
    const owner = this.requireText(input.owner, 'owner');
    const job = this.ensureJob(jobId);
    if (job.state === 'DEAD_LETTER') {
      throw new PlatformError('DEAD_LETTER', `job=${jobId} 已进死信，需人工批准重放`);
    }
    const nowMs = this.now();
    if (input.expectedEpoch !== undefined && input.expectedEpoch !== job.leaseEpoch) {
      throw new PlatformError(
        'FENCE_STALE_WRITE_REJECTED',
        `job=${jobId} expectedEpoch=${input.expectedEpoch} current=${job.leaseEpoch}`,
      );
    }
    const ttlMs = this.positiveTtl(input.ttlMs ?? job.leaseTtlMs);
    const active = job.leaseOwner !== null && job.leaseExpiresAtMs !== null && job.leaseExpiresAtMs > nowMs;
    if (active && job.leaseOwner !== owner) {
      throw new PlatformError('LEASE_ACTIVE', `job=${jobId} held by ${job.leaseOwner}`);
    }
    const takeover = !active && job.leaseOwner !== null && job.leaseOwner !== owner;
    if (!active) {
      if (takeover) job.leaseTakeoverCount += 1;
      job.leaseEpoch += 1;
      job.leaseOwner = owner;
      // 接管/新认领刷新租约；心跳字段只在 recordHeartbeat 时写入。
      job.leaseExpiresAtMs = nowMs + ttlMs;
      job.leaseTtlMs = ttlMs;
      job.updatedAt = this.iso(nowMs);
    } else {
      job.leaseExpiresAtMs = nowMs + ttlMs;
      job.leaseTtlMs = ttlMs;
    }
    return {
      jobId,
      owner,
      leaseEpoch: job.leaseEpoch,
      leaseExpiresAt: this.iso(job.leaseExpiresAtMs ?? nowMs + ttlMs),
      takeover,
      leaseTakeoverCount: job.leaseTakeoverCount,
    };
  }

  /** 心跳：只更新 heartbeatAt 与租约到期时间，不推进 progressSeq/progressDigest/状态。 */
  recordHeartbeat(jobId: string, input: HeartbeatInput): JobProgressSnapshot {
    const job = this.requireJob(jobId);
    const nowMs = this.now();
    this.assertLease(job, input.leaseEpoch, input.owner, nowMs);
    const ttlMs = this.positiveTtl(input.ttlMs ?? job.leaseTtlMs);
    job.heartbeatAt = this.iso(nowMs);
    job.leaseExpiresAtMs = nowMs + ttlMs;
    job.leaseTtlMs = ttlMs;
    job.updatedAt = this.iso(nowMs);
    return this.snapshotOf(job);
  }

  /** 心跳别名（显式语义名）。 */
  heartbeat(jobId: string, input: HeartbeatInput): JobProgressSnapshot {
    return this.recordHeartbeat(jobId, input);
  }

  /** 上报有效进展：必须带可验证变化（progressDigest/产物摘要/贡献计数之一变化），否则
   *  返回 PROGRESS_UNCHANGED 且不递增 progressSeq。 */
  recordProgress(jobId: string, input: ProgressInput): ProgressResult {
    const job = this.requireJob(jobId);
    const nowMs = this.now();
    this.assertLease(job, input.leaseEpoch, input.owner, nowMs);
    if (input.progressDigest !== undefined && (typeof input.progressDigest !== 'string' || input.progressDigest.trim() === '')) {
      throw new PlatformError('PROGRESS_DIGEST_INVALID', `job=${jobId}`);
    }
    if (input.artifactDigest !== undefined && (typeof input.artifactDigest !== 'string' || input.artifactDigest.trim() === '')) {
      throw new PlatformError('PROGRESS_DIGEST_INVALID', `job=${jobId}`);
    }
    if (
      input.contributionCount !== undefined
      && (!Number.isSafeInteger(input.contributionCount) || input.contributionCount < 0)
    ) {
      throw new PlatformError('PROGRESS_COUNT_INVALID', `job=${jobId}`);
    }
    const digestChanged = input.progressDigest !== undefined && input.progressDigest !== job.progressDigest;
    const artifactChanged = input.artifactDigest !== undefined && input.artifactDigest !== job.artifactDigest;
    const countChanged = input.contributionCount !== undefined && input.contributionCount !== job.contributionCount;
    if (!digestChanged && !artifactChanged && !countChanged) {
      return {
        advanced: false,
        code: 'PROGRESS_UNCHANGED',
        progressSeq: job.progressSeq,
        progressDigest: job.progressDigest,
        snapshot: this.snapshotOf(job),
      };
    }
    if (input.artifactDigest !== undefined) job.artifactDigest = input.artifactDigest;
    if (input.contributionCount !== undefined) job.contributionCount = input.contributionCount;
    job.progressSeq += 1;
    job.progressDigest = input.progressDigest ?? digestOf(job.jobId, job.artifactDigest, job.contributionCount);
    job.updatedAt = this.iso(nowMs);
    return {
      advanced: true,
      progressSeq: job.progressSeq,
      progressDigest: job.progressDigest,
      snapshot: this.snapshotOf(job),
    };
  }

  /** 终态回报：按 leaseEpoch CAS，旧租约持有者迟到回报抛 FENCE_STALE_WRITE_REJECTED。
   *  终态变更不改 progressSeq/progressDigest（进展只由 recordProgress 推进）。 */
  reportTerminal(jobId: string, input: TerminalInput): JobProgressSnapshot {
    const job = this.requireJob(jobId);
    const nowMs = this.now();
    this.assertLease(job, input.leaseEpoch, input.owner, nowMs);
    if (job.state === 'DEAD_LETTER') {
      throw new PlatformError('DEAD_LETTER', `job=${jobId} 已进死信`);
    }
    job.state = input.state;
    if (input.state === 'DEAD_LETTER') {
      job.deadLetterReason = input.reasonCode ?? 'DEAD_LETTER';
      job.nextAttemptAt = null;
    }
    job.updatedAt = this.iso(nowMs);
    return this.snapshotOf(job);
  }

  /** 开始一次尝试（按幂等键去重）：同 jobId+idempotencyKey 已存在时直接复用，不重复建尝试。 */
  beginAttempt(jobId: string, input: { leaseEpoch: number; owner?: string; idempotencyKey: string }): BeginAttemptResult {
    const job = this.requireJob(jobId);
    const nowMs = this.now();
    this.assertLease(job, input.leaseEpoch, input.owner, nowMs);
    const key = this.requireText(input.idempotencyKey, 'idempotencyKey');
    const existing = job.attempts.find((item) => item.idempotencyKey === key);
    if (existing !== undefined) return { record: { ...existing }, reused: true };
    const record: AttemptRecord = {
      jobId,
      attempt: job.attemptCount + 1,
      idempotencyKey: key,
      startedAt: this.iso(nowMs),
      failedAt: null,
      reasonCode: null,
      nextAttemptAt: null,
      deadLettered: false,
    };
    job.attemptCount = record.attempt;
    job.attempts.push(record);
    job.updatedAt = this.iso(nowMs);
    return { record: { ...record }, reused: false };
  }

  /** 记录一次尝试失败并计算有界退避：超过 maxAttempts 返回 DEAD_LETTER 并落死信状态；
   *  同一幂等键重复提交返回首次结果，不新增尝试记录。 */
  recordAttemptFailure(jobId: string, input: AttemptFailureInput): AttemptFailureResult {
    const job = this.requireJob(jobId);
    const nowMs = this.now();
    this.assertLease(job, input.leaseEpoch, input.owner, nowMs);
    if (!Number.isSafeInteger(input.maxAttempts) || input.maxAttempts < 1) {
      throw new PlatformError('RETRY_POLICY_INVALID', `maxAttempts=${String(input.maxAttempts)}`);
    }
    const key = this.requireText(input.idempotencyKey, 'idempotencyKey');
    const reasonCode = this.requireText(input.reasonCode, 'reasonCode');
    const baseDelayMs = input.baseDelayMs ?? 1_000;
    if (!Number.isSafeInteger(baseDelayMs) || baseDelayMs < 0) {
      throw new PlatformError('RETRY_POLICY_INVALID', `baseDelayMs=${String(input.baseDelayMs)}`);
    }
    const maxDelayMs = input.maxDelayMs ?? this.maxDelayMs;
    if (!Number.isSafeInteger(maxDelayMs) || maxDelayMs < 0) {
      throw new PlatformError('RETRY_POLICY_INVALID', `maxDelayMs=${String(input.maxDelayMs)}`);
    }
    const existing = job.attempts.find((item) => item.idempotencyKey === key);
    if (existing !== undefined && existing.failedAt !== null) {
      // 重启恢复按幂等键重放：返回首次结算结果，不追加尝试、不重算退避。
      return this.failureResultOf(job, existing);
    }
    if (existing === undefined && job.state === 'DEAD_LETTER') {
      throw new PlatformError('DEAD_LETTER', `job=${jobId} 已进死信`);
    }
    let record: AttemptRecord;
    if (existing !== undefined) {
      record = existing;
    } else {
      record = {
        jobId,
        attempt: job.attemptCount + 1,
        idempotencyKey: key,
        startedAt: this.iso(nowMs),
        failedAt: null,
        reasonCode: null,
        nextAttemptAt: null,
        deadLettered: false,
      };
      job.attemptCount = record.attempt;
      job.attempts.push(record);
    }
    record.failedAt = this.iso(nowMs);
    record.reasonCode = reasonCode;
    const exhausted = record.attempt >= input.maxAttempts;
    if (exhausted) {
      record.deadLettered = true;
      job.state = 'DEAD_LETTER';
      job.deadLetterReason = reasonCode;
      job.nextAttemptAt = null;
    } else {
      const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** (record.attempt - 1));
      const nextAttemptAt = this.iso(nowMs + delayMs);
      record.nextAttemptAt = nextAttemptAt;
      job.nextAttemptAt = nextAttemptAt;
      if (job.state !== 'RUNNING') job.state = 'RUNNING';
    }
    job.updatedAt = this.iso(nowMs);
    return this.failureResultOf(job, record);
  }

  /** 某作业全部尝试记录（按 attempt 升序，只读拷贝）。 */
  attemptsOf(jobId: string): AttemptRecord[] {
    const job = this.jobs.get(jobId);
    return job === undefined ? [] : job.attempts.map((item) => ({ ...item }));
  }

  private failureResultOf(job: JobRecord, record: AttemptRecord): AttemptFailureResult {
    const attempts = job.attempts.length;
    if (record.deadLettered) {
      return {
        outcome: 'DEAD_LETTER',
        code: 'DEAD_LETTER',
        jobId: job.jobId,
        attempt: record.attempt,
        attempts,
        reasonCode: record.reasonCode ?? 'DEAD_LETTER',
        delayMs: null,
        nextAttemptAt: null,
        record: { ...record },
      };
    }
    const nextAttemptAt = record.nextAttemptAt ?? this.iso(this.now());
    const delayMs = Math.max(0, Date.parse(nextAttemptAt) - Date.parse(record.failedAt ?? this.iso(this.now())));
    return {
      outcome: 'RETRY_SCHEDULED',
      code: 'RETRY_SCHEDULED',
      jobId: job.jobId,
      attempt: record.attempt,
      attempts,
      reasonCode: record.reasonCode ?? 'RETRY_SCHEDULED',
      delayMs,
      nextAttemptAt,
      record: { ...record },
    };
  }

  private ensureJob(jobId: string, stepId?: string): JobRecord {
    const id = this.requireText(jobId, 'jobId');
    const existing = this.jobs.get(id);
    if (existing !== undefined) return existing;
    const nowIso = this.iso(this.now());
    const job: JobRecord = {
      jobId: id,
      ...(stepId === undefined ? {} : { stepId }),
      state: 'QUEUED',
      leaseOwner: null,
      leaseEpoch: 0,
      leaseExpiresAtMs: null,
      heartbeatAt: null,
      progressSeq: 0,
      progressDigest: null,
      artifactDigest: null,
      contributionCount: 0,
      attemptCount: 0,
      attempts: [],
      nextAttemptAt: null,
      deadLetterReason: null,
      leaseTakeoverCount: 0,
      leaseTtlMs: this.defaultTtlMs,
      updatedAt: nowIso,
    };
    this.jobs.set(id, job);
    return job;
  }

  private requireJob(jobId: string): JobRecord {
    const id = this.requireText(jobId, 'jobId');
    const job = this.jobs.get(id);
    if (job === undefined) throw new PlatformError('JOB_NOT_FOUND', id);
    return job;
  }

  private requireText(value: unknown, field: string): string {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new PlatformError('PROGRESS_LEASE_INPUT_INVALID', field);
    }
    return value.trim();
  }

  private positiveTtl(ttlMs: number): number {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
      throw new PlatformError('PROGRESS_LEASE_INPUT_INVALID', `ttlMs=${String(ttlMs)}`);
    }
    return ttlMs;
  }

  /** 租约 CAS：epoch 必须等于当前值、owner 匹配（给出时）、租约未过期；否则旧持者迟到写入被拒。 */
  private assertLease(job: JobRecord, leaseEpoch: number, owner: string | undefined, nowMs: number): void {
    if (!Number.isSafeInteger(leaseEpoch) || leaseEpoch !== job.leaseEpoch) {
      throw new PlatformError(
        'FENCE_STALE_WRITE_REJECTED',
        `job=${job.jobId} leaseEpoch=${String(leaseEpoch)} current=${job.leaseEpoch}`,
      );
    }
    if (job.leaseOwner === null) {
      throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `job=${job.jobId} 无有效租约`);
    }
    if (owner !== undefined && owner !== job.leaseOwner) {
      throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `job=${job.jobId} owner=${owner} current=${job.leaseOwner}`);
    }
    if (job.leaseExpiresAtMs === null || job.leaseExpiresAtMs <= nowMs) {
      throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `job=${job.jobId} 租约已过期`);
    }
  }

  private snapshotOf(job: JobRecord): JobProgressSnapshot {
    return {
      jobId: job.jobId,
      ...(job.stepId === undefined ? {} : { stepId: job.stepId }),
      state: job.state,
      leaseOwner: job.leaseOwner,
      leaseEpoch: job.leaseEpoch,
      leaseExpiresAt: job.leaseExpiresAtMs === null ? null : this.iso(job.leaseExpiresAtMs),
      heartbeatAt: job.heartbeatAt,
      progressSeq: job.progressSeq,
      progressDigest: job.progressDigest,
      artifactDigest: job.artifactDigest,
      contributionCount: job.contributionCount,
      attemptCount: job.attemptCount,
      nextAttemptAt: job.nextAttemptAt,
      deadLetterReason: job.deadLetterReason,
      leaseTakeoverCount: job.leaseTakeoverCount,
      updatedAt: job.updatedAt,
    };
  }

  private iso(ms: number): string {
    return new Date(ms).toISOString();
  }
}

/** 函数式入口：在指定账本上记录心跳（不推进进展）。 */
export function recordHeartbeat(store: ProgressLeaseStore, jobId: string, input: HeartbeatInput): JobProgressSnapshot {
  return store.recordHeartbeat(jobId, input);
}

/** 函数式入口：在指定账本上上报进展（需可验证变化）。 */
export function recordProgress(store: ProgressLeaseStore, jobId: string, input: ProgressInput): ProgressResult {
  return store.recordProgress(jobId, input);
}
