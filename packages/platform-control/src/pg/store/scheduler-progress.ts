/** EL-06 M1 生产 PG 持久实现（无内存兜底）：调度作业级租约/进展账（scheduler_jobs）、
 *  尝试账（scheduler_job_attempts）、死信账（scheduler_dead_letters）与 outbox 去重账
 *  （scheduler_outbox_dedup）。全表带 tenant_id/project_id 隔离列，语句一律带 scope 谓词；
 *  租约纪元 CAS + 事务内 SELECT … FOR UPDATE 拒旧 worker 迟到写；心跳只写存活字段，
 *  进展只由带可验证变化的上报推进；失败退避有界封顶，超限落死信且重放必须带真实审批人。
 *  DDL：pg/migrations/el-06-scheduler.sql + el-06-scheduler-progress.sql（后者为本票 addendum）；
 *  注册交接见 store.ts CONTROL_PG_MIGRATION_PATHS（AP3）：两文件按先 el-06-scheduler.sql
 *  后 el-06-scheduler-progress.sql 的顺序追加。生产调度接线（scheduler.ts tick）由 L2 完成。
 *  口径与 platform-control/src/pg/store/*.ts 一致：收 PgConnection 参数，? 占位符，
 *  时间列 TEXT ISO 字典序，计数列回读统一 Number()；除标注外不自带事务。
 *  ProgressLeaseStore/InMemory* 内存账本仅供既有单测，生产路径禁止使用。 */
import { createHash } from 'node:crypto';
import {
  type AttemptFailureResult,
  type AttemptRecord,
  type BeginAttemptResult,
  type ClaimLeaseInput,
  type HeartbeatInput,
  type JobProgressSnapshot,
  type LeaseGrant,
  type ProgressInput,
  type ProgressResult,
  type TerminalInput,
} from '../../scheduling/progress-lease.js';
import type {
  DeadLetterStatus,
  OutboxDedupEntry,
  OutboxDedupStore,
  OutboxSuppressionRecord,
} from '../../scheduling/dead-letter.js';
import {
  assertHeartbeatCarriesNoProgress,
  boundedBackoffMs,
  canReplayDeadLetter,
  hasVerifiableProgress,
  isStaleEpoch,
  type DeadLetterReplayApproval,
} from '../../scheduling/progress-runtime.js';
import type { PgConnection, PgRow } from '../pg-connection.js';
import { PlatformError } from '../../registry.js';

/** 租户/项目隔离 scope：所有读写语句强制携带，缺失即拒（fail-closed）。 */
export interface SchedulerScope {
  readonly tenantId: string;
  readonly projectId: string;
}

/** 恢复认领结果（M6）：CLAIMED 才可消费；NOT_RECOVERABLE 为并发败者/不可恢复（不计次、零写）。 */
export type RecoverableClaimResult =
  | {
    readonly outcome: 'CLAIMED';
    readonly jobId: string;
    readonly owner: string;
    readonly leaseEpoch: number;
    readonly leaseExpiresAt: string;
    readonly attemptCount: number;
    readonly unfinishedAttemptKey: string;
  }
  | {
    readonly outcome: 'NOT_RECOVERABLE';
    readonly jobId: string;
    readonly reason: 'NOT_QUEUED' | 'EPOCH_MISMATCH' | 'HELD' | 'NOT_DUE' | 'NO_UNFINISHED_ATTEMPT' | 'CLAIM_LOST';
  };

/** 恢复阶段隔离的明确谱系冲突记录（脱敏：仅阶段/作用域/截断逻辑 jobId 与错误码，不含物理键、
 *  异常消息或堆栈；按 job 可追踪、不静默，不跨域）。 */
export interface RecoveryIsolationRecord {
  readonly stage: 'listRecoverableJobs' | 'listRecoverableScopes' | 'claimRecoverableJob' | 'reclaimExpiredLeases';
  readonly tenantId: string;
  readonly projectId: string;
  readonly jobId: string;
  readonly errorCode: 'SCHEDULER_SCOPE_KEY_CONFLICT';
}

export type RecoveryIsolationSink = (record: RecoveryIsolationRecord) => void;

const ISOLATION_JOB_ID_LIMIT = 200;

/** 构造脱敏隔离记录（逻辑 jobId 截断，不带平台物理键/异常消息）。 */
export const recoveryIsolationRecord = (
  stage: RecoveryIsolationRecord['stage'],
  tenantId: string,
  projectId: string,
  jobId: string,
): RecoveryIsolationRecord => ({
  stage,
  tenantId,
  projectId,
  jobId: jobId.slice(0, ISOLATION_JOB_ID_LIMIT),
  errorCode: 'SCHEDULER_SCOPE_KEY_CONFLICT',
});

/** 只认明确的谱系冲突错误码；数据库等非预期异常绝不按冲突吞掉。 */
export const isSchedulerScopeKeyConflict = (error: unknown): boolean =>
  error instanceof PlatformError && (error as { code?: unknown }).code === 'SCHEDULER_SCOPE_KEY_CONFLICT';

const requireScope = (scope: SchedulerScope): { readonly tenantId: string; readonly projectId: string } => {
  const tenantId = typeof scope?.tenantId === 'string' ? scope.tenantId.trim() : '';
  const projectId = typeof scope?.projectId === 'string' ? scope.projectId.trim() : '';
  if (tenantId === '' || projectId === '') {
    throw new PlatformError('SCHEDULER_SCOPE_INVALID', `tenantId/projectId 缺失：${String(scope?.tenantId ?? '')}/${String(scope?.projectId ?? '')}`);
  }
  return { tenantId, projectId };
};

const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PlatformError('SCHEDULER_INPUT_INVALID', `${field} 必须为非空文本`);
  }
  return value;
};

const isoOf = (ms: number): string => new Date(ms).toISOString();

/** 作业行（列名下划线原样，计数列经 Number() 解码）。 */
interface JobRow {
  readonly tenantId: string;
  readonly projectId: string;
  readonly jobId: string;
  readonly stepId: string | null;
  readonly state: JobStateName;
  readonly leaseOwner: string | null;
  readonly leaseEpoch: number;
  readonly leaseExpiresAtMs: number;
  readonly leaseTtlMs: number;
  readonly leaseTakeoverCount: number;
  readonly heartbeatAt: string | null;
  readonly progressSeq: number;
  readonly progressDigest: string | null;
  readonly artifactDigest: string | null;
  readonly contributionCount: number;
  readonly attemptCount: number;
  readonly nextAttemptAt: string | null;
  readonly deadLetterReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** 作业状态（与 scheduling/progress-lease.ts JobState 同口径，字符串校验在此收口）。 */
type JobStateName = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'DEGRADED' | 'FAILED' | 'TIMEOUT' | 'DEAD_LETTER';

const decodeJobRow = (row: PgRow): JobRow => ({
  tenantId: String(row.tenant_id),
  projectId: String(row.project_id),
  jobId: String(row.job_id),
  stepId: row.step_id === null || row.step_id === undefined ? null : String(row.step_id),
  state: String(row.state) as JobStateName,
  leaseOwner: row.lease_owner === null || row.lease_owner === undefined ? null : String(row.lease_owner),
  leaseEpoch: Number(row.lease_epoch),
  leaseExpiresAtMs: Number(row.lease_expires_at_ms),
  leaseTtlMs: Number(row.lease_ttl_ms),
  leaseTakeoverCount: Number(row.lease_takeover_count),
  heartbeatAt: row.heartbeat_at === null || row.heartbeat_at === undefined ? null : String(row.heartbeat_at),
  progressSeq: Number(row.progress_seq),
  progressDigest: row.progress_digest === null || row.progress_digest === undefined ? null : String(row.progress_digest),
  artifactDigest: row.artifact_digest === null || row.artifact_digest === undefined ? null : String(row.artifact_digest),
  contributionCount: Number(row.contribution_count),
  attemptCount: Number(row.attempt_count),
  nextAttemptAt: row.next_attempt_at === null || row.next_attempt_at === undefined ? null : String(row.next_attempt_at),
  deadLetterReason: row.dead_letter_reason === null || row.dead_letter_reason === undefined ? null : String(row.dead_letter_reason),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const JOB_COLUMNS = `tenant_id,project_id,job_id,step_id,state,lease_owner,lease_epoch,lease_expires_at_ms,lease_ttl_ms,
  lease_takeover_count,heartbeat_at,progress_seq,progress_digest,artifact_digest,contribution_count,attempt_count,
  next_attempt_at,dead_letter_reason,created_at,updated_at`;

const snapshotOf = (row: JobRow): JobProgressSnapshot => ({
  jobId: row.jobId,
  ...(row.stepId !== null ? { stepId: row.stepId } : {}),
  state: row.state,
  leaseOwner: row.leaseOwner,
  leaseEpoch: row.leaseEpoch,
  leaseExpiresAt: row.leaseExpiresAtMs > 0 ? isoOf(row.leaseExpiresAtMs) : null,
  heartbeatAt: row.heartbeatAt,
  progressSeq: row.progressSeq,
  progressDigest: row.progressDigest,
  artifactDigest: row.artifactDigest,
  contributionCount: row.contributionCount,
  attemptCount: row.attemptCount,
  nextAttemptAt: row.nextAttemptAt,
  deadLetterReason: row.deadLetterReason,
  leaseTakeoverCount: row.leaseTakeoverCount,
  updatedAt: row.updatedAt,
});

const decodeAttemptRow = (row: PgRow, jobId: string): AttemptRecord => ({
  jobId,
  attempt: Number(row.attempt),
  idempotencyKey: String(row.idempotency_key),
  startedAt: String(row.started_at),
  failedAt: row.failed_at === null || row.failed_at === undefined ? null : String(row.failed_at),
  reasonCode: row.reason_code === null || row.reason_code === undefined ? null : String(row.reason_code),
  nextAttemptAt: row.next_attempt_at === null || row.next_attempt_at === undefined ? null : String(row.next_attempt_at),
  deadLettered: row.dead_lettered === true || String(row.dead_lettered) === 'true',
});

const attemptFailureResultOf = (
  record: AttemptRecord,
  attempts: number,
  reasonCode: string,
): AttemptFailureResult => (record.deadLettered
  ? {
    outcome: 'DEAD_LETTER', code: 'DEAD_LETTER', jobId: record.jobId, attempt: record.attempt,
    attempts, reasonCode, delayMs: null, nextAttemptAt: null, record,
  }
  : {
    outcome: 'RETRY_SCHEDULED', code: 'RETRY_SCHEDULED', jobId: record.jobId, attempt: record.attempt,
    attempts, reasonCode, delayMs: 0, nextAttemptAt: record.nextAttemptAt ?? '', record,
  });

/** 进展摘要缺省派生：与内存账本同式（jobId+artifactDigest+contributionCount 的 sha256），保证
 *  只带产物/计数变化的上报也有可验证进展指纹。 */
const derivedProgressDigest = (jobId: string, artifactDigest: string | null, contributionCount: number): string =>
  createHash('sha256').update(JSON.stringify({ jobId, artifactDigest, contributionCount })).digest('hex');

/** 生产 PG 作业租约/进展账（生产端口；内存账本仅供既有单测，禁止用于生产路径）。 */
export class PgSchedulerProgressStore {
  private readonly conn: PgConnection;
  private readonly nowMs: () => number;

  constructor(conn: PgConnection, options: { now?: () => number } = {}) {
    this.conn = conn;
    this.nowMs = options.now ?? Date.now;
  }

  private lockJob(scope: SchedulerScope, jobId: string): JobRow {
    const { tenantId, projectId } = requireScope(scope);
    const id = requireText(jobId, 'jobId');
    const row = this.conn.prepare(
      `SELECT ${JOB_COLUMNS} FROM scheduler_jobs WHERE tenant_id=? AND project_id=? AND job_id=? FOR UPDATE`,
    ).get(tenantId, projectId, id);
    if (row === undefined) throw new PlatformError('SCHEDULER_JOB_NOT_FOUND', `${tenantId}/${projectId}/${id}`);
    return decodeJobRow(row);
  }

  /** 事务包装：租约/进展/尝试写全部走显式事务，语句级 FOR UPDATE 串行化同一作业行。 */
  private inTransaction<T>(action: () => T): T {
    return this.conn.transaction(action);
  }

  /** 登记（或取回）作业；同一 scope+jobId 幂等。 */
  registerJob(scope: SchedulerScope, jobId: string, options: { stepId?: string } = {}): JobProgressSnapshot {
    const { tenantId, projectId } = requireScope(scope);
    const id = requireText(jobId, 'jobId');
    const stepId = typeof options.stepId === 'string' && options.stepId.trim() !== '' ? options.stepId.trim() : null;
    const at = isoOf(this.nowMs());
    this.conn.prepare(
      `INSERT INTO scheduler_jobs(tenant_id,project_id,job_id,step_id,created_at,updated_at)
       VALUES(?,?,?,?,?,?) ON CONFLICT(tenant_id,project_id,job_id) DO NOTHING`,
    ).run(tenantId, projectId, id, stepId, at, at);
    return this.get(scope, id) ?? (() => { throw new PlatformError('SCHEDULER_JOB_NOT_FOUND', `${tenantId}/${projectId}/${id}`); })();
  }

  /** 只读快照；不存在返回 undefined。 */
  get(scope: SchedulerScope, jobId: string): JobProgressSnapshot | undefined {
    const { tenantId, projectId } = requireScope(scope);
    const id = requireText(jobId, 'jobId');
    const row = this.conn.prepare(
      `SELECT ${JOB_COLUMNS} FROM scheduler_jobs WHERE tenant_id=? AND project_id=? AND job_id=?`,
    ).get(tenantId, projectId, id);
    return row === undefined ? undefined : snapshotOf(decodeJobRow(row));
  }

  /** 全部作业快照（按 jobId 排序）。 */
  listJobs(scope: SchedulerScope): JobProgressSnapshot[] {
    const { tenantId, projectId } = requireScope(scope);
    return this.conn.prepare(
      `SELECT ${JOB_COLUMNS} FROM scheduler_jobs WHERE tenant_id=? AND project_id=? ORDER BY job_id`,
    ).all(tenantId, projectId).map((row) => snapshotOf(decodeJobRow(row)));
  }

  /** 恢复端口：列出租约已过期且作业未到终态的快照（接管在 claimLease 统一裁决，纪元+1、
   *  同一过期租约只接管一次——接管后新租约立即生效，再次认领因未过期被拒）。 */
  listExpiredLeases(scope: SchedulerScope): JobProgressSnapshot[] {
    const { tenantId, projectId } = requireScope(scope);
    const nowMs = this.nowMs();
    return this.conn.prepare(
      `SELECT ${JOB_COLUMNS} FROM scheduler_jobs
       WHERE tenant_id=? AND project_id=? AND lease_owner IS NOT NULL
         AND lease_expires_at_ms <= ? AND state IN ('QUEUED','RUNNING')
       ORDER BY job_id`,
    ).all(tenantId, projectId, nowMs).map((row) => snapshotOf(decodeJobRow(row)));
  }

  /** 过期租约回收（EL-06 M3，真实接管而非只读扫表）：事务内锁行，持锁后写前逐件核谱系；
   *  只隔离明确谱系冲突并带 jobId 经同一 sink 记录，坏 job 零写跳过，不阻断同域其他正常过期租约；
   *  其他异常原样回滚上抛。仅对待回收行（有主、已过期、未到终态）清空持有者并把纪元 +1
   *  （旧持有者迟到写从此按纪元 CAS 拒，且该拒绝发生在任何新业务副作用之前）、接管计数 +1；
   *  返回未完成尝试的业务幂等键（failed_at IS NULL 且非死信的最新一条），恢复方按同一业务幂等键
   *  beginAttempt 复用尝试，不重复建记录、不双发。死信不在此列——死信重放仅限人工真实审核批准。 */
  reclaimExpiredLeases(scope: SchedulerScope, onIsolation?: RecoveryIsolationSink): Array<{
    readonly jobId: string;
    readonly fromEpoch: number;
    readonly newEpoch: number;
    readonly unfinishedAttemptKey: string | null;
  }> {
    const { tenantId, projectId } = requireScope(scope);
    return this.inTransaction(() => {
      const nowMs = this.nowMs();
      const rows = this.conn.prepare(
        `SELECT ${JOB_COLUMNS} FROM scheduler_jobs
         WHERE tenant_id=? AND project_id=? AND lease_owner IS NOT NULL
           AND lease_expires_at_ms <= ? AND state IN ('QUEUED','RUNNING')
         ORDER BY job_id FOR UPDATE`,
      ).all(tenantId, projectId, nowMs).map(decodeJobRow);
      const reclaimed: Array<{
        jobId: string; fromEpoch: number; newEpoch: number; unfinishedAttemptKey: string | null;
      }> = [];
      for (const row of rows) {
        let attemptLineage: { readonly physicalKey: string; readonly legacy: boolean };
        try {
          // EL06g：持锁后、任何写之前先核谱系；冲突只跳过该 job（零写），不使整域事务回滚。
          attemptLineage = resolveAttemptLineage(this.conn, row.tenantId, row.projectId, row.jobId);
        } catch (error) {
          if (!isSchedulerScopeKeyConflict(error)) throw error;
          onIsolation?.(recoveryIsolationRecord('reclaimExpiredLeases', row.tenantId, row.projectId, row.jobId));
          continue;
        }
        const newEpoch = row.leaseEpoch + 1;
        // 回收同时写耐久待恢复记录：state 归 QUEUED + next_attempt_at=now（未完成尝试行保持
        // failed_at IS NULL），供真实派发端按同业务幂等键续派；不是只清租约后就丢失。
        const updated = this.conn.prepare(
          `UPDATE scheduler_jobs SET lease_owner=NULL, lease_epoch=?, lease_expires_at_ms=0,
             lease_takeover_count=?, state='QUEUED', next_attempt_at=?, updated_at=?
           WHERE tenant_id=? AND project_id=? AND job_id=? AND lease_epoch=?`,
        ).run(newEpoch, row.leaseTakeoverCount + 1, isoOf(nowMs), isoOf(nowMs),
          row.tenantId, row.projectId, row.jobId, row.leaseEpoch);
        if ((updated as { changes?: number }).changes !== 1) {
          // EL06i：写返回非 1 不得假成功；抛错使本拍事务整体回滚（已回收行恢复原状），可追踪。
          throw new PlatformError(
            'SCHEDULER_RECLAIM_WRITE_MISSED',
            `过期租约回收更新未命中唯一行（changes=${String((updated as { changes?: number }).changes)}）：${row.tenantId}/${row.projectId}/${row.jobId}`,
          );
        }
        const unfinished = this.conn.prepare(
          `SELECT idempotency_key FROM scheduler_job_attempts
           WHERE tenant_id=? AND project_id=? AND job_id=? AND failed_at IS NULL AND dead_lettered=FALSE
           ORDER BY attempt DESC LIMIT 1`,
        ).get(row.tenantId, row.projectId, attemptLineage.physicalKey);
        reclaimed.push({
          jobId: row.jobId,
          fromEpoch: row.leaseEpoch,
          newEpoch,
          unfinishedAttemptKey: unfinished === undefined ? null : String(unfinished.idempotency_key),
        });
      }
      return reclaimed;
    });
  }

  /** EL-06 M5：可恢复作业枚举——回收留下的耐久记录（state=QUEUED、无主、到点、且存在未完成尝试
   *  行 failed_at IS NULL）。无未完成尝试的 QUEUED 属普通新作业，不在此列。 */
  listRecoverableJobs(scope: SchedulerScope, onIsolation?: RecoveryIsolationSink): Array<{
    readonly jobId: string;
    readonly attemptCount: number;
    readonly nextAttemptAt: string | null;
    readonly unfinishedAttemptKey: string | null;
  }> {
    const { tenantId, projectId } = requireScope(scope);
    const nowIso = isoOf(this.nowMs());
    const rows = this.conn.prepare(
      `SELECT ${JOB_COLUMNS} FROM scheduler_jobs
       WHERE tenant_id=? AND project_id=? AND state='QUEUED' AND lease_owner IS NULL
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY job_id`,
    ).all(tenantId, projectId, nowIso).map(decodeJobRow);
    if (rows.length === 0) return [];
    // EL06f：枚举阶段批量预取本域尝试账谱系（避免逐 job 2 次查询的 2+2N）；只隔离明确谱系冲突，
    // 冲突 job 跳过不占返回配额（消费者按 limit 切片只数正常项），其余异常原样上抛。
    const lineageIndex = loadAttemptLineages(this.conn, tenantId, projectId, rows.map((row) => row.jobId));
    const recoverable: Array<{
      jobId: string; attemptCount: number; nextAttemptAt: string | null; unfinishedAttemptKey: string | null;
    }> = [];
    for (const row of rows) {
      let attemptLineage: { readonly physicalKey: string; readonly legacy: boolean };
      try {
        attemptLineage = resolveAttemptLineageFromIndex(lineageIndex, row.tenantId, row.projectId, row.jobId);
      } catch (error) {
        if (!isSchedulerScopeKeyConflict(error)) throw error;
        onIsolation?.(recoveryIsolationRecord('listRecoverableJobs', row.tenantId, row.projectId, row.jobId));
        continue;
      }
      const unfinishedKey = lineageIndex.get(attemptLineage.physicalKey)?.latestUnfinishedKey ?? null;
      if (unfinishedKey === null) continue;
      recoverable.push({
        jobId: row.jobId,
        attemptCount: row.attemptCount,
        nextAttemptAt: row.nextAttemptAt,
        unfinishedAttemptKey: unfinishedKey,
      });
    }
    return recoverable;
  }

  /** EL-06 M6：全部需要恢复处理的作用域（跨项目枚举，不依赖单一部署 scope；仅平台服务主体
   *  在恢复消费中使用）。含两类：
   *  - 已回收留下的无主 QUEUED 可恢复行（带未完成尝试行的耐久记录）；
   *  - 仍带持有者但租约已过期的 QUEUED/RUNNING 行（原 worker 已死，需先按 scope 回收；
   *    M5 只枚举无主行，跨项目过期租约因此永远不可见，本批修正）。
   *  枚举只用普通 SELECT，完全遵循当前连接生效的 RLS 可见范围，不切换会话角色、不绕 RLS。 */
  listRecoverableScopes(onIsolation?: RecoveryIsolationSink): SchedulerScope[] {
    const nowIso = isoOf(this.nowMs());
    const nowMs = this.nowMs();
    const dueQueued = this.conn.prepare(
      `SELECT tenant_id, project_id, job_id FROM scheduler_jobs
       WHERE state='QUEUED' AND lease_owner IS NULL
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY tenant_id, project_id, job_id`,
    ).all(nowIso);
    const expired = this.conn.prepare(
      `SELECT DISTINCT tenant_id, project_id FROM scheduler_jobs
       WHERE state IN ('QUEUED','RUNNING') AND lease_owner IS NOT NULL AND lease_expires_at_ms <= ?
       ORDER BY tenant_id, project_id`,
    ).all(nowMs);
    const seen = new Set<string>();
    const scopes: SchedulerScope[] = [];
    const add = (tenantId: string, projectId: string): void => {
      const token = JSON.stringify([tenantId, projectId]);
      if (seen.has(token)) return;
      seen.add(token);
      scopes.push({ tenantId, projectId });
    };
    // EL06f：按域分组批量预取尝试账谱系（避免 2+2N）；单个 job 的明确谱系冲突只跳过该 job，
    // 记脱敏结构化记录，不阻断同域其他 job 或其他域；非预期异常上抛。
    const dueByScope = new Map<string, Array<{ readonly tenantId: string; readonly projectId: string; readonly jobId: string }>>();
    for (const row of dueQueued) {
      const tenantId = String(row.tenant_id);
      const projectId = String(row.project_id);
      if (tenantId === '' || projectId === '') continue;
      const token = JSON.stringify([tenantId, projectId]);
      const entry = { tenantId, projectId, jobId: String(row.job_id) };
      const list = dueByScope.get(token);
      if (list === undefined) dueByScope.set(token, [entry]); else list.push(entry);
    }
    for (const entries of dueByScope.values()) {
      const first = entries[0];
      if (first === undefined) continue;
      const lineageIndex = loadAttemptLineages(
        this.conn, first.tenantId, first.projectId, entries.map((entry) => entry.jobId),
      );
      for (const entry of entries) {
        let attemptLineage: { readonly physicalKey: string; readonly legacy: boolean };
        try {
          attemptLineage = resolveAttemptLineageFromIndex(
            lineageIndex, entry.tenantId, entry.projectId, entry.jobId,
          );
        } catch (error) {
          if (!isSchedulerScopeKeyConflict(error)) throw error;
          onIsolation?.(recoveryIsolationRecord('listRecoverableScopes', entry.tenantId, entry.projectId, entry.jobId));
          continue;
        }
        const unfinished = lineageIndex.get(attemptLineage.physicalKey)?.latestUnfinishedKey ?? null;
        if (unfinished !== null) add(entry.tenantId, entry.projectId);
      }
    }
    for (const row of expired) {
      const tenantId = String(row.tenant_id);
      const projectId = String(row.project_id);
      if (tenantId === '' || projectId === '') continue;
      add(tenantId, projectId);
    }
    return scopes.sort((left, right) => (left.tenantId === right.tenantId
      ? (left.projectId < right.projectId ? -1 : left.projectId > right.projectId ? 1 : 0)
      : (left.tenantId < right.tenantId ? -1 : 1)));
  }

  /** EL-06 M6：恢复消费前的持久 CAS 认领：事务内锁行，仅当作业仍为无主（或持有者租约已过期的
   *  QUEUED）、已到点、纪元匹配且存在未完成尝试时才由恢复方接租（纪元 +1、写认领持有者与短 TTL）。
   *  并发败者/已被 worker 接管/未到点一律返回 NOT_RECOVERABLE（不抛、不计次、不写任何行）；
   *  恢复方崩溃留下的认领租约过期后可被下一拍或真实 worker 接管，不永久阻塞 worker 接管。 */
  claimRecoverableJob(scope: SchedulerScope, jobId: string, input: {
    owner: string; ttlMs?: number; expectedEpoch?: number;
  }): RecoverableClaimResult {
    const owner = requireText(input.owner, 'owner');
    const id = requireText(jobId, 'jobId');
    if (input.ttlMs !== undefined && (!Number.isSafeInteger(input.ttlMs) || input.ttlMs <= 0)) {
      throw new PlatformError('SCHEDULER_INPUT_INVALID', `ttlMs=${String(input.ttlMs)}`);
    }
    return this.inTransaction(() => {
      const row = this.lockJob(scope, id);
      const nowMs = this.nowMs();
      const nowIso = isoOf(nowMs);
      if (row.state !== 'QUEUED') return { outcome: 'NOT_RECOVERABLE', jobId: id, reason: 'NOT_QUEUED' };
      if (isStaleEpoch(row.leaseEpoch, input.expectedEpoch)) {
        return { outcome: 'NOT_RECOVERABLE', jobId: id, reason: 'EPOCH_MISMATCH' };
      }
      const activeOwner = row.leaseOwner !== null && row.leaseExpiresAtMs > nowMs;
      if (activeOwner && row.leaseOwner !== owner) {
        return { outcome: 'NOT_RECOVERABLE', jobId: id, reason: 'HELD' };
      }
      if (row.nextAttemptAt !== null && row.nextAttemptAt > nowIso) {
        return { outcome: 'NOT_RECOVERABLE', jobId: id, reason: 'NOT_DUE' };
      }
      const attemptLineage = resolveAttemptLineage(this.conn, row.tenantId, row.projectId, row.jobId);
      const unfinished = this.conn.prepare(
        `SELECT idempotency_key FROM scheduler_job_attempts
         WHERE tenant_id=? AND project_id=? AND job_id=? AND failed_at IS NULL AND dead_lettered=FALSE
         ORDER BY attempt DESC LIMIT 1`,
      ).get(row.tenantId, row.projectId, attemptLineage.physicalKey);
      if (unfinished === undefined) return { outcome: 'NOT_RECOVERABLE', jobId: id, reason: 'NO_UNFINISHED_ATTEMPT' };
      const ttlMs = input.ttlMs ?? row.leaseTtlMs;
      const newEpoch = row.leaseEpoch + 1;
      const expiresAtMs = nowMs + ttlMs;
      const takeover = row.leaseOwner !== null && row.leaseExpiresAtMs <= nowMs && row.leaseOwner !== owner;
      const updated = this.conn.prepare(
        `UPDATE scheduler_jobs SET lease_owner=?, lease_epoch=?, lease_expires_at_ms=?, lease_ttl_ms=?,
           lease_takeover_count=?, updated_at=?
         WHERE tenant_id=? AND project_id=? AND job_id=? AND state='QUEUED' AND lease_epoch=?
           AND (lease_owner IS NULL OR lease_expires_at_ms <= ?)`,
      ).run(owner, newEpoch, expiresAtMs, ttlMs, row.leaseTakeoverCount + (takeover ? 1 : 0), nowIso,
        row.tenantId, row.projectId, row.jobId, row.leaseEpoch, nowMs);
      if ((updated as { changes?: number }).changes !== 1) {
        return { outcome: 'NOT_RECOVERABLE', jobId: id, reason: 'CLAIM_LOST' };
      }
      return {
        outcome: 'CLAIMED' as const,
        jobId: id,
        owner,
        leaseEpoch: newEpoch,
        leaseExpiresAt: isoOf(expiresAtMs),
        attemptCount: row.attemptCount,
        unfinishedAttemptKey: String(unfinished.idempotency_key),
      };
    });
  }

  /** EL-06 M6：归还恢复认领（park 不消耗尝试次数；派发成功后释放以免妨碍真实 worker 接管）。
   *  只按 owner+leaseEpoch+QUEUED 精确 CAS 清租约；败者返回 false 且不改任何行。 */
  releaseRecoverableClaim(scope: SchedulerScope, jobId: string, input: {
    owner: string; leaseEpoch: number; retainMs?: number;
  }): boolean {
    const { tenantId, projectId } = requireScope(scope);
    const id = requireText(jobId, 'jobId');
    const owner = requireText(input.owner, 'owner');
    if (!Number.isSafeInteger(input.leaseEpoch)) {
      throw new PlatformError('SCHEDULER_INPUT_INVALID', `leaseEpoch=${String(input.leaseEpoch)}`);
    }
    if (input.retainMs !== undefined && (!Number.isSafeInteger(input.retainMs) || input.retainMs < 0)) {
      throw new PlatformError('SCHEDULER_INPUT_INVALID', `retainMs=${String(input.retainMs)}`);
    }
    const nowMs = this.nowMs();
    return this.inTransaction(() => {
      // M9：交接保留窗——用既有 next_attempt_at 列把释放后的行短暂屏蔽在其他恢复者枚举之外
      // （listRecoverableJobs 要求到点），worker claimLease 不看该列即可当场认领；无需 DDL。
      const updated = input.retainMs === undefined
        ? this.conn.prepare(
          `UPDATE scheduler_jobs SET lease_owner=NULL, lease_expires_at_ms=0, updated_at=?
           WHERE tenant_id=? AND project_id=? AND job_id=? AND state='QUEUED'
             AND lease_owner=? AND lease_epoch=?`,
        ).run(isoOf(nowMs), tenantId, projectId, id, owner, input.leaseEpoch)
        : this.conn.prepare(
          `UPDATE scheduler_jobs SET lease_owner=NULL, lease_expires_at_ms=0, updated_at=?,
             next_attempt_at=? 
           WHERE tenant_id=? AND project_id=? AND job_id=? AND state='QUEUED'
             AND lease_owner=? AND lease_epoch=?`,
        ).run(isoOf(nowMs), isoOf(nowMs + input.retainMs), tenantId, projectId, id, owner, input.leaseEpoch);
      return (updated as { changes?: number }).changes === 1;
    });
  }

  /** EL-06 M6：恢复派发失败的有界退避/死信（无主 QUEUED 恢复行；或带恢复认领 claim 时按
   *  owner+leaseEpoch CAS 在同一事务内结算并归还认领，只有认领胜者能计次）。达到 maxAttempts
   *  即耗尽（与内存账本 attempt >= maxAttempts 同口径），落 PENDING_REPLAY 死信（approved_by
   *  为空，禁止自动重放，须人工真实审核批准）；重放后再次耗尽会把既有死信复位为 PENDING_REPLAY。 */
  deferRecoveredJob(
    scope: SchedulerScope,
    jobId: string,
    policy: { maxAttempts: number; baseDelayMs?: number; maxDelayMs?: number },
    claim?: { owner: string; leaseEpoch: number },
  ):
    | {
      readonly outcome: 'RETRY_SCHEDULED'; readonly attempts: number; readonly delayMs: number;
      readonly nextAttemptAt: string; readonly scope: SchedulerScope; readonly leaseEpoch: number;
    }
    | {
      readonly outcome: 'DEAD_LETTER'; readonly attempts: number;
      readonly scope: SchedulerScope; readonly leaseEpoch: number;
    } {
    if (!Number.isSafeInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
      throw new PlatformError('RETRY_POLICY_INVALID', `maxAttempts=${String(policy.maxAttempts)}`);
    }
    const baseDelayMs = policy.baseDelayMs ?? 1_000;
    const maxDelayMs = policy.maxDelayMs ?? 10 * 60_000;
    const { tenantId, projectId } = requireScope(scope);
    return this.inTransaction(() => {
      const row = this.lockJob(scope, jobId);
      if (row.state !== 'QUEUED') {
        throw new PlatformError('SCHEDULER_RESUME_STATE_INVALID', `job=${jobId} state=${row.state} owner=${row.leaseOwner ?? ''}`);
      }
      if (claim !== undefined) {
        if (typeof claim.owner !== 'string' || claim.owner.trim() === '' || !Number.isSafeInteger(claim.leaseEpoch)) {
          throw new PlatformError('SCHEDULER_INPUT_INVALID', `claim owner/leaseEpoch 非法`);
        }
        if (row.leaseOwner !== claim.owner || row.leaseEpoch !== claim.leaseEpoch) {
          throw new PlatformError('SCHEDULER_RESUME_CLAIM_LOST',
            `job=${jobId} owner=${row.leaseOwner ?? ''} epoch=${String(row.leaseEpoch)} claim=${claim.owner}/${String(claim.leaseEpoch)}`);
        }
      } else if (row.leaseOwner !== null) {
        throw new PlatformError('SCHEDULER_RESUME_STATE_INVALID', `job=${jobId} state=${row.state} owner=${row.leaseOwner}`);
      }
      const nowMs = this.nowMs();
      const attempts = row.attemptCount + 1;
      const receiptScope: SchedulerScope = { tenantId, projectId };
      if (attempts >= policy.maxAttempts) {
        this.conn.prepare(
          `UPDATE scheduler_jobs SET state='DEAD_LETTER', dead_letter_reason='RESUME_DISPATCH_FAILED',
             next_attempt_at=NULL, attempt_count=?, lease_owner=NULL, lease_expires_at_ms=0, updated_at=?
           WHERE tenant_id=? AND project_id=? AND job_id=?`,
        ).run(attempts, isoOf(nowMs), row.tenantId, row.projectId, row.jobId);
        upsertPendingDeadLetter(
          this.conn, row.tenantId, row.projectId, row.jobId, attempts, 'RESUME_DISPATCH_FAILED', isoOf(nowMs), isoOf(nowMs),
        );
        return { outcome: 'DEAD_LETTER' as const, attempts, scope: receiptScope, leaseEpoch: row.leaseEpoch };
      }
      const delayMs = boundedBackoffMs(attempts, baseDelayMs, maxDelayMs);
      const nextAttemptAt = isoOf(nowMs + delayMs);
      this.conn.prepare(
        `UPDATE scheduler_jobs SET attempt_count=?, next_attempt_at=?, lease_owner=NULL, lease_expires_at_ms=0, updated_at=?
         WHERE tenant_id=? AND project_id=? AND job_id=?`,
      ).run(attempts, nextAttemptAt, isoOf(nowMs), row.tenantId, row.projectId, row.jobId);
      return { outcome: 'RETRY_SCHEDULED' as const, attempts, delayMs, nextAttemptAt, scope: receiptScope, leaseEpoch: row.leaseEpoch };
    });
  }

  /** 取得或续用租约：无主/已过期可接管（纪元+1）；他人有效租约抛 LEASE_ACTIVE；
   *  expectedEpoch 不符抛 FENCE_STALE_WRITE_REJECTED；死信作业需人工批准重放后才可再认领。 */
  claimLease(scope: SchedulerScope, jobId: string, input: ClaimLeaseInput): LeaseGrant {
    const owner = requireText(input.owner, 'owner');
    return this.inTransaction(() => {
      const row = this.lockJob(scope, jobId);
      if (row.state === 'DEAD_LETTER') {
        throw new PlatformError('DEAD_LETTER', `job=${row.jobId} 已进死信，需人工批准重放`);
      }
      const nowMs = this.nowMs();
      if (isStaleEpoch(row.leaseEpoch, input.expectedEpoch)) {
        throw new PlatformError('FENCE_STALE_WRITE_REJECTED',
          `job=${row.jobId} expectedEpoch=${String(input.expectedEpoch)} current=${String(row.leaseEpoch)}`);
      }
      const ttlMs = input.ttlMs !== undefined && Number.isSafeInteger(input.ttlMs) && input.ttlMs > 0 ? input.ttlMs : row.leaseTtlMs;
      const active = row.leaseOwner !== null && row.leaseExpiresAtMs > nowMs;
      if (active && row.leaseOwner !== owner) {
        throw new PlatformError('LEASE_ACTIVE', `job=${row.jobId} held by ${row.leaseOwner ?? ''}`);
      }
      const takeover = !active && row.leaseOwner !== null && row.leaseOwner !== owner;
      const newOwner = active ? row.leaseOwner : owner;
      const epoch = active ? row.leaseEpoch : row.leaseEpoch + 1;
      const takeoverCount = row.leaseTakeoverCount + (takeover ? 1 : 0);
      const expiresAtMs = nowMs + ttlMs;
      this.conn.prepare(
        `UPDATE scheduler_jobs SET lease_owner=?, lease_epoch=?, lease_expires_at_ms=?, lease_ttl_ms=?,
           lease_takeover_count=?, updated_at=?
         WHERE tenant_id=? AND project_id=? AND job_id=? AND lease_epoch=?`,
      ).run(newOwner, epoch, expiresAtMs, ttlMs, takeoverCount, isoOf(nowMs), row.tenantId, row.projectId, row.jobId, row.leaseEpoch);
      return {
        jobId: row.jobId,
        owner,
        leaseEpoch: epoch,
        leaseExpiresAt: isoOf(expiresAtMs),
        takeover,
        leaseTakeoverCount: takeoverCount,
      };
    });
  }

  /** 心跳：只更新 heartbeat_at 与租约到期，不推进 progress_seq/progress_digest/state；
   *  纪元不符或 owner 不符（迟到回报）按 0 行更新拒为 FENCE_STALE_WRITE_REJECTED。 */
  recordHeartbeat(scope: SchedulerScope, jobId: string, input: HeartbeatInput): JobProgressSnapshot {
    assertHeartbeatCarriesNoProgress(input);
    const { tenantId, projectId } = requireScope(scope);
    const id = requireText(jobId, 'jobId');
    const nowMs = this.nowMs();
    const ttlMs = input.ttlMs !== undefined && Number.isSafeInteger(input.ttlMs) && input.ttlMs > 0 ? input.ttlMs : undefined;
    const updated = this.conn.prepare(
      `UPDATE scheduler_jobs SET heartbeat_at=?, lease_expires_at_ms=COALESCE(?, lease_expires_at_ms),
         lease_ttl_ms=COALESCE(?, lease_ttl_ms), updated_at=?
       WHERE tenant_id=? AND project_id=? AND job_id=? AND lease_epoch=?
         AND (?::text IS NULL OR lease_owner=?::text)`,
    ).run(isoOf(nowMs), ttlMs ?? null, ttlMs ?? null, isoOf(nowMs), tenantId, projectId, id, input.leaseEpoch,
      input.owner ?? null, input.owner ?? null);
    if ((updated as { changes?: number }).changes === 0) return this.rejectStaleWrite(scope, id, input.leaseEpoch);
    const snapshot = this.get(scope, id);
    if (snapshot === undefined) throw new PlatformError('SCHEDULER_JOB_NOT_FOUND', `${tenantId}/${projectId}/${id}`);
    return snapshot;
  }

  /** 心跳别名（显式语义名）。 */
  heartbeat(scope: SchedulerScope, jobId: string, input: HeartbeatInput): JobProgressSnapshot {
    return this.recordHeartbeat(scope, jobId, input);
  }

  /** 上报有效进展：至少一项可验证变化才推进 progress_seq；无变化返回 PROGRESS_UNCHANGED。 */
  recordProgress(scope: SchedulerScope, jobId: string, input: ProgressInput): ProgressResult {
    return this.inTransaction(() => {
      const row = this.lockJob(scope, jobId);
      const nowMs = this.nowMs();
      if (isStaleEpoch(row.leaseEpoch, input.leaseEpoch)) {
        throw new PlatformError('FENCE_STALE_WRITE_REJECTED',
          `job=${row.jobId} epoch=${String(input.leaseEpoch)} current=${String(row.leaseEpoch)}`);
      }
      if (input.progressDigest !== undefined && (typeof input.progressDigest !== 'string' || input.progressDigest.trim() === '')) {
        throw new PlatformError('PROGRESS_DIGEST_INVALID', `job=${row.jobId}`);
      }
      if (input.artifactDigest !== undefined && (typeof input.artifactDigest !== 'string' || input.artifactDigest.trim() === '')) {
        throw new PlatformError('PROGRESS_DIGEST_INVALID', `job=${row.jobId}`);
      }
      if (input.contributionCount !== undefined && (!Number.isSafeInteger(input.contributionCount) || input.contributionCount < 0)) {
        throw new PlatformError('PROGRESS_COUNT_INVALID', `job=${row.jobId}`);
      }
      const claim = {
        ...(input.progressDigest !== undefined ? { progressDigest: input.progressDigest } : {}),
        ...(input.artifactDigest !== undefined ? { artifactDigest: input.artifactDigest } : {}),
        ...(input.contributionCount !== undefined ? { contributionCount: input.contributionCount } : {}),
      };
      if (!hasVerifiableProgress(row, claim)) {
        return {
          advanced: false,
          code: 'PROGRESS_UNCHANGED' as const,
          progressSeq: row.progressSeq,
          progressDigest: row.progressDigest,
          snapshot: snapshotOf(row),
        };
      }
      const artifactDigest = input.artifactDigest ?? row.artifactDigest;
      const contributionCount = input.contributionCount ?? row.contributionCount;
      const progressDigest = input.progressDigest ?? derivedProgressDigest(row.jobId, artifactDigest, contributionCount);
      this.conn.prepare(
        `UPDATE scheduler_jobs SET progress_seq=?, progress_digest=?, artifact_digest=?, contribution_count=?, updated_at=?
         WHERE tenant_id=? AND project_id=? AND job_id=? AND lease_epoch=?`,
      ).run(row.progressSeq + 1, progressDigest, artifactDigest, contributionCount, isoOf(nowMs),
        row.tenantId, row.projectId, row.jobId, row.leaseEpoch);
      const snapshot = this.get(scope, row.jobId);
      if (snapshot === undefined) throw new PlatformError('SCHEDULER_JOB_NOT_FOUND', `${row.tenantId}/${row.projectId}/${row.jobId}`);
      return { advanced: true, progressSeq: snapshot.progressSeq, progressDigest: snapshot.progressDigest, snapshot };
    });
  }

  /** 终态回报：按租约纪元 CAS；DEGRADED（无贡献/贡献全败）为显式终态，不计满足；
   *  进 DEAD_LETTER 时记录原因并清空下次尝试时刻。 */
  reportTerminal(scope: SchedulerScope, jobId: string, input: TerminalInput): JobProgressSnapshot {
    return this.inTransaction(() => {
      const row = this.lockJob(scope, jobId);
      const nowMs = this.nowMs();
      if (isStaleEpoch(row.leaseEpoch, input.leaseEpoch)) {
        throw new PlatformError('FENCE_STALE_WRITE_REJECTED',
          `job=${row.jobId} epoch=${String(input.leaseEpoch)} current=${String(row.leaseEpoch)}`);
      }
      if (row.state === 'DEAD_LETTER') throw new PlatformError('DEAD_LETTER', `job=${row.jobId} 已进死信`);
      this.conn.prepare(
        `UPDATE scheduler_jobs SET state=?, dead_letter_reason=?, next_attempt_at=?, updated_at=?
         WHERE tenant_id=? AND project_id=? AND job_id=? AND lease_epoch=?`,
      ).run(
        input.state,
        input.state === 'DEAD_LETTER' ? (input.reasonCode ?? 'DEAD_LETTER') : row.deadLetterReason,
        input.state === 'DEAD_LETTER' ? null : row.nextAttemptAt,
        isoOf(nowMs), row.tenantId, row.projectId, row.jobId, row.leaseEpoch,
      );
      const snapshot = this.get(scope, row.jobId);
      if (snapshot === undefined) throw new PlatformError('SCHEDULER_JOB_NOT_FOUND', `${row.tenantId}/${row.projectId}/${row.jobId}`);
      return snapshot;
    });
  }

  /** 开始一次尝试（幂等键去重）：同 scope+job+key 已存在直接复用，不重复建尝试；
   *  尝试行与作业行同事务 + FOR UPDATE，并发重启重放按唯一键自然去重。 */
  beginAttempt(scope: SchedulerScope, jobId: string, input: { leaseEpoch: number; owner?: string; idempotencyKey: string }): BeginAttemptResult {
    const key = requireText(input.idempotencyKey, 'idempotencyKey');
    return this.inTransaction(() => {
      const row = this.lockJob(scope, jobId);
      const nowMs = this.nowMs();
      if (isStaleEpoch(row.leaseEpoch, input.leaseEpoch)) {
        throw new PlatformError('FENCE_STALE_WRITE_REJECTED',
          `job=${row.jobId} epoch=${String(input.leaseEpoch)} current=${String(row.leaseEpoch)}`);
      }
      const attemptLineage = resolveAttemptLineage(this.conn, row.tenantId, row.projectId, row.jobId);
      const existing = this.findAttempt(row, attemptLineage.physicalKey, key);
      if (existing !== undefined) return { record: existing, reused: true };
      const attempt = row.attemptCount + 1;
      this.conn.prepare(
        `INSERT INTO scheduler_job_attempts(tenant_id,project_id,job_id,attempt,idempotency_key,lease_owner,lease_epoch,started_at)
         VALUES(?,?,?,?,?,?,?,?)`,
      ).run(row.tenantId, row.projectId, attemptLineage.physicalKey, attempt, key, input.owner ?? null, input.leaseEpoch, isoOf(nowMs));
      this.conn.prepare(
        `UPDATE scheduler_jobs SET attempt_count=?, updated_at=? WHERE tenant_id=? AND project_id=? AND job_id=?`,
      ).run(attempt, isoOf(nowMs), row.tenantId, row.projectId, row.jobId);
      return {
        reused: false,
        record: { jobId: row.jobId, attempt, idempotencyKey: key, startedAt: isoOf(nowMs), failedAt: null, reasonCode: null, nextAttemptAt: null, deadLettered: false },
      };
    });
  }

  private findAttempt(row: JobRow, physicalJobId: string, idempotencyKey: string): AttemptRecord | undefined {
    const found = this.conn.prepare(
      `SELECT attempt,idempotency_key,started_at,failed_at,reason_code,next_attempt_at,dead_lettered
       FROM scheduler_job_attempts WHERE tenant_id=? AND project_id=? AND job_id=? AND idempotency_key=?`,
    ).get(row.tenantId, row.projectId, physicalJobId, idempotencyKey);
    return found === undefined ? undefined : decodeAttemptRow(found, row.jobId);
  }

  /** 记录尝试失败并给出有界退避：同幂等键重复提交返回首次结算（重启恢复重放不新增不重算）；
   *  超过 maxAttempts 落死信（PENDING_REPLAY、approved_by 为空）并把作业置 DEAD_LETTER。 */
  recordAttemptFailure(scope: SchedulerScope, jobId: string, input: {
    leaseEpoch: number; owner?: string; idempotencyKey: string; reasonCode: string;
    maxAttempts: number; baseDelayMs?: number; maxDelayMs?: number;
  }): AttemptFailureResult {
    const key = requireText(input.idempotencyKey, 'idempotencyKey');
    const reasonCode = requireText(input.reasonCode, 'reasonCode');
    if (!Number.isSafeInteger(input.maxAttempts) || input.maxAttempts < 1) {
      throw new PlatformError('RETRY_POLICY_INVALID', `maxAttempts=${String(input.maxAttempts)}`);
    }
    const baseDelayMs = input.baseDelayMs ?? 1_000;
    const maxDelayMs = input.maxDelayMs ?? 10 * 60_000;
    if (!Number.isSafeInteger(baseDelayMs) || baseDelayMs < 0 || !Number.isSafeInteger(maxDelayMs) || maxDelayMs < 0) {
      throw new PlatformError('RETRY_POLICY_INVALID', `baseDelayMs=${String(baseDelayMs)} maxDelayMs=${String(maxDelayMs)}`);
    }
    return this.inTransaction(() => {
      const row = this.lockJob(scope, jobId);
      const nowMs = this.nowMs();
      if (isStaleEpoch(row.leaseEpoch, input.leaseEpoch)) {
        throw new PlatformError('FENCE_STALE_WRITE_REJECTED',
          `job=${row.jobId} epoch=${String(input.leaseEpoch)} current=${String(row.leaseEpoch)}`);
      }
      const attemptLineage = resolveAttemptLineage(this.conn, row.tenantId, row.projectId, row.jobId);
      const existing = this.findAttempt(row, attemptLineage.physicalKey, key);
      if (existing !== undefined && existing.failedAt !== null) {
        // 重启恢复按幂等键重放：返回首次结算结果，不追加尝试、不重算退避。
        return attemptFailureResultOf(existing, row.attemptCount, existing.reasonCode ?? reasonCode);
      }
      if (existing === undefined && row.state === 'DEAD_LETTER') {
        throw new PlatformError('DEAD_LETTER', `job=${row.jobId} 已进死信`);
      }
      const attempt = existing?.attempt ?? row.attemptCount + 1;
      const startedAt = existing?.startedAt ?? isoOf(nowMs);
      // M6：达到 maxAttempts 即耗尽（attempt >= maxAttempts），与内存账本同口径。
      if (attempt >= input.maxAttempts) {
        // 超限：尝试行标 dead_lettered，作业进 DEAD_LETTER，死信账落 PENDING_REPLAY（无审批人）。
        if (existing !== undefined) {
          this.conn.prepare(
            `UPDATE scheduler_job_attempts SET failed_at=?, reason_code=?, dead_lettered=TRUE, next_attempt_at=NULL
             WHERE tenant_id=? AND project_id=? AND job_id=? AND idempotency_key=?`,
          ).run(isoOf(nowMs), reasonCode, row.tenantId, row.projectId, attemptLineage.physicalKey, key);
        } else {
          this.conn.prepare(
            `INSERT INTO scheduler_job_attempts(tenant_id,project_id,job_id,attempt,idempotency_key,lease_owner,lease_epoch,started_at,failed_at,reason_code,dead_lettered)
             VALUES(?,?,?,?,?,?,?,?,?,?,TRUE)`,
          ).run(row.tenantId, row.projectId, attemptLineage.physicalKey, attempt, key, input.owner ?? null, input.leaseEpoch, isoOf(nowMs), isoOf(nowMs), reasonCode);
          this.conn.prepare(
            `UPDATE scheduler_jobs SET attempt_count=?, updated_at=? WHERE tenant_id=? AND project_id=? AND job_id=?`,
          ).run(attempt, isoOf(nowMs), row.tenantId, row.projectId, row.jobId);
        }
        this.conn.prepare(
          `UPDATE scheduler_jobs SET state='DEAD_LETTER', dead_letter_reason=?, next_attempt_at=NULL, updated_at=?
           WHERE tenant_id=? AND project_id=? AND job_id=?`,
        ).run(reasonCode, isoOf(nowMs), row.tenantId, row.projectId, row.jobId);
        upsertPendingDeadLetter(
          this.conn, row.tenantId, row.projectId, row.jobId, attempt, reasonCode, isoOf(nowMs), isoOf(nowMs),
        );
        return {
          outcome: 'DEAD_LETTER' as const, code: 'DEAD_LETTER' as const, jobId: row.jobId,
          attempt, attempts: attempt, reasonCode, delayMs: null, nextAttemptAt: null,
          record: { jobId: row.jobId, attempt, idempotencyKey: key, startedAt, failedAt: isoOf(nowMs), reasonCode, nextAttemptAt: null, deadLettered: true },
        };
      }
      const delayMs = boundedBackoffMs(attempt, baseDelayMs, maxDelayMs);
      const nextAttemptAt = isoOf(nowMs + delayMs);
      if (existing !== undefined) {
        this.conn.prepare(
          `UPDATE scheduler_job_attempts SET failed_at=?, reason_code=?, next_attempt_at=?
           WHERE tenant_id=? AND project_id=? AND job_id=? AND idempotency_key=?`,
        ).run(isoOf(nowMs), reasonCode, nextAttemptAt, row.tenantId, row.projectId, attemptLineage.physicalKey, key);
        // M6：已有未结算尝试记录失败时同样推进作业的尝试计数与下次可尝试时刻。
        this.conn.prepare(
          `UPDATE scheduler_jobs SET attempt_count=?, next_attempt_at=?, updated_at=?
           WHERE tenant_id=? AND project_id=? AND job_id=?`,
        ).run(Math.max(row.attemptCount, attempt), nextAttemptAt, isoOf(nowMs), row.tenantId, row.projectId, row.jobId);
      } else {
        this.conn.prepare(
          `INSERT INTO scheduler_job_attempts(tenant_id,project_id,job_id,attempt,idempotency_key,lease_owner,lease_epoch,started_at,failed_at,reason_code,next_attempt_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(row.tenantId, row.projectId, attemptLineage.physicalKey, attempt, key, input.owner ?? null, input.leaseEpoch, isoOf(nowMs), isoOf(nowMs), reasonCode, nextAttemptAt);
        this.conn.prepare(
          `UPDATE scheduler_jobs SET attempt_count=?, next_attempt_at=?, updated_at=? WHERE tenant_id=? AND project_id=? AND job_id=?`,
        ).run(attempt, nextAttemptAt, isoOf(nowMs), row.tenantId, row.projectId, row.jobId);
      }
      return {
        outcome: 'RETRY_SCHEDULED' as const, code: 'RETRY_SCHEDULED' as const, jobId: row.jobId,
        attempt, attempts: attempt, reasonCode, delayMs, nextAttemptAt,
        record: { jobId: row.jobId, attempt, idempotencyKey: key, startedAt, failedAt: isoOf(nowMs), reasonCode, nextAttemptAt, deadLettered: false },
      };
    });
  }

  /** 迟到写拒绝：0 行更新时回读当前纪元，给出可诊断的 FENCE_STALE_WRITE_REJECTED。 */
  private rejectStaleWrite(scope: SchedulerScope, jobId: string, expectedEpoch: number): never {
    const current = this.get(scope, jobId);
    throw new PlatformError('FENCE_STALE_WRITE_REJECTED',
      `job=${jobId} expectedEpoch=${String(expectedEpoch)} current=${String(current?.leaseEpoch ?? 'GONE')}`);
  }
}

/** 域化物理键（EL-06d）：scheduler_dead_letters.job_id 与 scheduler_outbox_dedup.event_id 两张表
 *  的物理主键仍是单列全局 PK（迁移只读不改），故把租户/项目编入物理键，避免不同域同逻辑 ID
 *  互相占键：`el06d:v1:<enc(tenantId)>:<enc(projectId)>:<enc(logicalId)>`。前缀为版本保留前缀；
 *  各分量用 encodeURIComponent 编码（':' 必被转义），杜绝分隔符碰撞；对外返回的逻辑 ID 与
 *  scheduler_jobs 一致保持原值，读取时解码还原。同域历史非空行（原始 ID 作物理键）兼容复用
 *  不重复插行；空域行与跨域行不在读取谓词内；同域历史行与域化行并存按歧义显式拒绝。 */
export const SCHEDULER_SCOPE_KEY_PREFIX = 'el06d:v1:';

/** 生成域化物理键：版本保留前缀 + 编码后的租户/项目/逻辑 ID。 */
export const schedulerScopedPhysicalKey = (scope: SchedulerScope, logicalId: string): string => {
  const { tenantId, projectId } = requireScope(scope);
  const id = requireText(logicalId, 'logicalId');
  return `${SCHEDULER_SCOPE_KEY_PREFIX}${encodeURIComponent(tenantId)}:${encodeURIComponent(projectId)}:${encodeURIComponent(id)}`;
};

/** 解出的域化物理键分量。 */
export interface DecodedSchedulerScopeKey {
  readonly tenantId: string;
  readonly projectId: string;
  readonly id: string;
}

/** 解码物理键：非保留前缀返回 undefined（历史原始 ID）；命中保留前缀但格式或规范编码非法即抛错，
 *  绝不把畸形物理键当原 ID 使用。 */
export const decodeSchedulerScopedPhysicalKey = (physicalKey: unknown): DecodedSchedulerScopeKey | undefined => {
  if (typeof physicalKey !== 'string' || !physicalKey.startsWith(SCHEDULER_SCOPE_KEY_PREFIX)) return undefined;
  const invalid = (): never => {
    throw new PlatformError('SCHEDULER_SCOPE_KEY_INVALID', `非法的域化物理键：${physicalKey}`);
  };
  const parts = physicalKey.slice(SCHEDULER_SCOPE_KEY_PREFIX.length).split(':');
  if (parts.length !== 3) return invalid();
  const [tenantPart, projectPart, idPart] = parts;
  if (tenantPart === undefined || projectPart === undefined || idPart === undefined
    || tenantPart === '' || projectPart === '' || idPart === '') {
    return invalid();
  }
  let tenantId: string;
  let projectId: string;
  let id: string;
  try {
    tenantId = decodeURIComponent(tenantPart);
    projectId = decodeURIComponent(projectPart);
    id = decodeURIComponent(idPart);
  } catch {
    return invalid();
  }
  if (tenantId === '' || projectId === '' || id.trim() === ''
    || tenantId !== tenantId.trim() || projectId !== projectId.trim()
    || encodeURIComponent(tenantId) !== tenantPart
    || encodeURIComponent(projectId) !== projectPart
    || encodeURIComponent(id) !== idPart) {
    return invalid();
  }
  return { tenantId, projectId, id };
};

/** 域化物理键解码（非抛错版）：非保留前缀或前缀形态非法/非规范一律返回 undefined，
 *  供“历史恰似前缀键”场景按原始 ID 兜底，不阻断合法读取。 */
const tryDecodeSchedulerScopedPhysicalKey = (physicalKey: unknown): DecodedSchedulerScopeKey | undefined => {
  try {
    return decodeSchedulerScopedPhysicalKey(physicalKey);
  } catch {
    return undefined;
  }
};

/** 行内物理键 → 对外逻辑 ID：历史前缀只按“规范编码且同域可证”解码；非保留前缀、畸形前缀与
 *  跨域规范前缀一律不按域化键解释，明确作为合法历史 raw ID 原样保留（不把疑义混用、不读跨域行：
 *  查询谓词始终限定行自身 tenant_id/project_id 为本域且非空）。空域/空键仍 fail-closed 拒绝。 */
export const decodeSchedulerRowLogicalId = (physicalId: unknown, rowTenantId: string, rowProjectId: string): string => {
  const physical = typeof physicalId === 'string' ? physicalId : String(physicalId);
  if (physical.trim() === '' || rowTenantId === '' || rowProjectId === '') {
    throw new PlatformError('SCHEDULER_SCOPE_KEY_INVALID', `空域或空逻辑键行不可读：${rowTenantId}/${rowProjectId}/${physical}`);
  }
  const decoded = tryDecodeSchedulerScopedPhysicalKey(physical);
  if (decoded === undefined) return physical;
  if (decoded.tenantId === rowTenantId && decoded.projectId === rowProjectId) return decoded.id;
  return physical;
};

/** 枚举阶段批量预取的本域尝试账谱系条目：物理 job_id → 最新未完成尝试键（不含未完成则 null）。 */
interface AttemptLineageEntry {
  latestUnfinishedAttempt: number;
  latestUnfinishedKey: string | null;
}

const ATTEMPT_LINEAGE_QUERY_KEYS = 200;

/** 枚举阶段批量预取本域尝试账谱系：按候选逻辑 ID 生成域化键+历史原始键，分块 IN 查询
 *  （避免逐 job 2+2N）；WHERE tenant_id/project_id 始终携带，不跨域。 */
const loadAttemptLineages = (
  conn: PgConnection,
  tenantId: string,
  projectId: string,
  logicalJobIds: readonly string[],
): Map<string, AttemptLineageEntry> => {
  const index = new Map<string, AttemptLineageEntry>();
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const logicalJobId of logicalJobIds) {
    const scopedKey = schedulerScopedPhysicalKey({ tenantId, projectId }, logicalJobId);
    for (const key of [scopedKey, logicalJobId]) {
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
  }
  for (let offset = 0; offset < keys.length; offset += ATTEMPT_LINEAGE_QUERY_KEYS) {
    const chunk = keys.slice(offset, offset + ATTEMPT_LINEAGE_QUERY_KEYS);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = conn.prepare(
      `SELECT job_id, attempt, idempotency_key, failed_at, dead_lettered FROM scheduler_job_attempts
       WHERE tenant_id=? AND project_id=? AND job_id IN (${placeholders})`,
    ).all(tenantId, projectId, ...chunk);
    for (const row of rows) {
      const physicalKey = String(row.job_id);
      let entry = index.get(physicalKey);
      if (entry === undefined) {
        entry = { latestUnfinishedAttempt: 0, latestUnfinishedKey: null };
        index.set(physicalKey, entry);
      }
      const unfinished = (row.failed_at === null || row.failed_at === undefined)
        && !(row.dead_lettered === true || String(row.dead_lettered) === 'true');
      if (!unfinished) continue;
      const attempt = Number(row.attempt);
      if (attempt >= entry.latestUnfinishedAttempt) {
        entry.latestUnfinishedAttempt = attempt;
        entry.latestUnfinishedKey = String(row.idempotency_key);
      }
    }
  }
  return index;
};

/** 由预取索引解析同域尝试账谱系（语义与 resolveAttemptLineage 一致）：同域历史原始键与域化键
 *  并存、或原始键被同域域化解释遮蔽（解码逻辑 ID 与请求不符）按歧义拒绝；无行用域化键。 */
const resolveAttemptLineageFromIndex = (
  index: Map<string, AttemptLineageEntry>,
  tenantId: string,
  projectId: string,
  logicalJobId: string,
): { readonly physicalKey: string; readonly legacy: boolean } => {
  const scopedKey = schedulerScopedPhysicalKey({ tenantId, projectId }, logicalJobId);
  const hasScoped = index.has(scopedKey);
  const hasRaw = logicalJobId !== scopedKey && index.has(logicalJobId);
  if (hasScoped && hasRaw) {
    throw new PlatformError('SCHEDULER_SCOPE_KEY_CONFLICT', `尝试账同域物理键歧义（历史原始键与域化键并存）：${tenantId}/${projectId}/${logicalJobId}`);
  }
  if (hasRaw) {
    if (decodeSchedulerRowLogicalId(logicalJobId, tenantId, projectId) !== logicalJobId) {
      throw new PlatformError('SCHEDULER_SCOPE_KEY_CONFLICT', `尝试账物理键与逻辑 ID 不一致：${logicalJobId}`);
    }
    return { physicalKey: logicalJobId, legacy: true };
  }
  return { physicalKey: scopedKey, legacy: false };
};

/** 同域物理键解析：命中域化键或同域历史原始行；两者并存（或行键解出的逻辑 ID 与请求不符，
 *  含同域规范形态前缀历史键被域化解释遮蔽）按歧义拒绝；空域/跨域行不在查询谓词内，永不读取。 */
const resolveScopedRowPhysicalKey = (
  conn: PgConnection,
  table: 'scheduler_dead_letters' | 'scheduler_outbox_dedup',
  column: 'job_id' | 'event_id',
  tenantId: string,
  projectId: string,
  logicalId: string,
): { readonly physicalKey: string; readonly legacy: boolean } | undefined => {
  const scopedKey = schedulerScopedPhysicalKey({ tenantId, projectId }, logicalId);
  const rows = conn.prepare(
    `SELECT ${column} AS physical_id FROM ${table} WHERE tenant_id=? AND project_id=? AND ${column} IN (?,?)`,
  ).all(tenantId, projectId, scopedKey, logicalId);
  if (rows.length > 1) {
    throw new PlatformError('SCHEDULER_SCOPE_KEY_CONFLICT', `同域键歧义（历史原始键与域化键并存）：${tenantId}/${projectId}/${logicalId}`);
  }
  const row = rows[0];
  if (row === undefined) return undefined;
  const physicalKey = String(row.physical_id);
  if (decodeSchedulerRowLogicalId(physicalKey, tenantId, projectId) !== logicalId) {
    throw new PlatformError('SCHEDULER_SCOPE_KEY_CONFLICT', `行键与逻辑 ID 不一致：${tenantId}/${projectId}/${logicalId}`);
  }
  return { physicalKey, legacy: physicalKey !== scopedKey };
};

/** 尝试账物理键谱系（EL-06e）：scheduler_job_attempts 的 PK(job_id,attempt) 与 UNIQUE(job_id,idempotency_key)
 *  仍是全局列，按同域域化物理键读写避免跨租户/项目同逻辑 job 占键；scheduler_jobs 保持逻辑 ID 不变。
 *  同一逻辑 job 的多次 attempt 是正常多行（DISTINCT job_id 归并，绝不按歧义拒绝）；明确域历史原始行
 *  存在时新行沿用其原始物理键保持 (job_id,attempt) 序列连续；历史原始谱系与域化谱系并存按歧义拒绝；
 *  无任何尝试行时用域化物理键。 */
const resolveAttemptLineage = (
  conn: PgConnection,
  tenantId: string,
  projectId: string,
  logicalJobId: string,
): { readonly physicalKey: string; readonly legacy: boolean } => {
  const scopedKey = schedulerScopedPhysicalKey({ tenantId, projectId }, logicalJobId);
  const rows = conn.prepare(
    `SELECT DISTINCT job_id AS physical_id FROM scheduler_job_attempts
     WHERE tenant_id=? AND project_id=? AND job_id IN (?,?)`,
  ).all(tenantId, projectId, scopedKey, logicalJobId);
  if (rows.length > 1) {
    throw new PlatformError('SCHEDULER_SCOPE_KEY_CONFLICT', `尝试账同域物理键歧义（历史原始键与域化键并存）：${tenantId}/${projectId}/${logicalJobId}`);
  }
  const row = rows[0];
  if (row === undefined) return { physicalKey: scopedKey, legacy: false };
  const physicalKey = String(row.physical_id);
  if (decodeSchedulerRowLogicalId(physicalKey, tenantId, projectId) !== logicalJobId) {
    throw new PlatformError('SCHEDULER_SCOPE_KEY_CONFLICT', `尝试账物理键与逻辑 ID 不一致：${physicalKey}`);
  }
  return { physicalKey, legacy: physicalKey !== scopedKey };
};

/** 死信写入（自动耗尽/恢复失败同口径）：同域历史行复用其原始物理键不重复插行；新行用域化物理键，
 *  并发唯一由 ON CONFLICT(job_id) 保证；已非 PENDING_REPLAY 的行不复位（保留人工审批结果）。 */
const upsertPendingDeadLetter = (
  conn: PgConnection,
  tenantId: string,
  projectId: string,
  logicalJobId: string,
  attempts: number,
  reasonCode: string,
  firstFailedAt: string,
  lastFailedAt: string,
): void => {
  const existing = resolveScopedRowPhysicalKey(conn, 'scheduler_dead_letters', 'job_id', tenantId, projectId, logicalJobId);
  const physicalKey = existing?.physicalKey ?? schedulerScopedPhysicalKey({ tenantId, projectId }, logicalJobId);
  conn.prepare(
    `INSERT INTO scheduler_dead_letters(tenant_id,project_id,job_id,attempts,reason_code,first_failed_at,last_failed_at,status,approved_by,replayed_at)
     VALUES(?,?,?,?,?,?,?,'PENDING_REPLAY',NULL,NULL) ON CONFLICT(job_id) DO UPDATE SET
       attempts=excluded.attempts, reason_code=excluded.reason_code, last_failed_at=excluded.last_failed_at,
       status='PENDING_REPLAY', approved_by=NULL, replayed_at=NULL
     WHERE scheduler_dead_letters.status <> 'PENDING_REPLAY'`,
  ).run(tenantId, projectId, physicalKey, attempts, reasonCode, firstFailedAt, lastFailedAt);
};

/** 死信账一行。 */
export interface SchedulerDeadLetterRow {
  readonly tenantId: string;
  readonly projectId: string;
  readonly jobId: string;
  readonly attempts: number;
  readonly reasonCode: string;
  readonly firstFailedAt: string;
  readonly lastFailedAt: string;
  readonly status: DeadLetterStatus;
  readonly approvedBy: string | null;
  readonly replayedAt: string | null;
}

const decodeDeadLetterRow = (row: PgRow): SchedulerDeadLetterRow => ({
  tenantId: String(row.tenant_id),
  projectId: String(row.project_id),
  jobId: decodeSchedulerRowLogicalId(row.job_id, String(row.tenant_id), String(row.project_id)),
  attempts: Number(row.attempts),
  reasonCode: String(row.reason_code),
  firstFailedAt: String(row.first_failed_at),
  lastFailedAt: String(row.last_failed_at),
  status: String(row.status) as DeadLetterStatus,
  approvedBy: row.approved_by === null || row.approved_by === undefined ? null : String(row.approved_by),
  replayedAt: row.replayed_at === null || row.replayed_at === undefined ? null : String(row.replayed_at),
});

/** 生产 PG 死信账：落库须带原因码；重放仅限 PENDING_REPLAY 且带非空真实审批人（禁止自动重放）。 */
export class PgSchedulerDeadLetterLedger {
  private readonly conn: PgConnection;
  private readonly nowMs: () => number;

  constructor(conn: PgConnection, options: { now?: () => number } = {}) {
    this.conn = conn;
    this.nowMs = options.now ?? Date.now;
  }

  private inTransaction<T>(action: () => T): T {
    return this.conn.transaction(action);
  }

  recordDeadLetter(scope: SchedulerScope, input: {
    jobId: string; attempts: number; reasonCode: string; failedAt?: string;
  }): SchedulerDeadLetterRow {
    const { tenantId, projectId } = requireScope(scope);
    const jobId = requireText(input.jobId, 'jobId');
    const reasonCode = requireText(input.reasonCode, 'reasonCode');
    if (!Number.isSafeInteger(input.attempts) || input.attempts < 1) {
      throw new PlatformError('SCHEDULER_INPUT_INVALID', `attempts=${String(input.attempts)}`);
    }
    const at = isoOf(this.nowMs());
    const existing = resolveScopedRowPhysicalKey(this.conn, 'scheduler_dead_letters', 'job_id', tenantId, projectId, jobId);
    const physicalKey = existing?.physicalKey ?? schedulerScopedPhysicalKey({ tenantId, projectId }, jobId);
    this.conn.prepare(
      `INSERT INTO scheduler_dead_letters(tenant_id,project_id,job_id,attempts,reason_code,first_failed_at,last_failed_at,status,approved_by,replayed_at)
       VALUES(?,?,?,?,?,?,?,'PENDING_REPLAY',NULL,NULL) ON CONFLICT(job_id) DO NOTHING`,
    ).run(tenantId, projectId, physicalKey, input.attempts, reasonCode, input.failedAt ?? at, input.failedAt ?? at);
    const row = this.conn.prepare(
      `SELECT tenant_id,project_id,job_id,attempts,reason_code,first_failed_at,last_failed_at,status,approved_by,replayed_at
       FROM scheduler_dead_letters WHERE tenant_id=? AND project_id=? AND job_id=?`,
    ).get(tenantId, projectId, physicalKey);
    if (row === undefined) throw new PlatformError('SCHEDULER_DEAD_LETTER_NOT_FOUND', `${tenantId}/${projectId}/${jobId}`);
    return decodeDeadLetterRow(row);
  }

  listDeadLetters(scope: SchedulerScope): SchedulerDeadLetterRow[] {
    const { tenantId, projectId } = requireScope(scope);
    const rows = this.conn.prepare(
      `SELECT tenant_id,project_id,job_id,attempts,reason_code,first_failed_at,last_failed_at,status,approved_by,replayed_at
       FROM scheduler_dead_letters WHERE tenant_id=? AND project_id=? ORDER BY first_failed_at, job_id`,
    ).all(tenantId, projectId).map(decodeDeadLetterRow);
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.jobId)) {
        throw new PlatformError('SCHEDULER_SCOPE_KEY_CONFLICT', `同域死信逻辑 ID 歧义：${tenantId}/${projectId}/${row.jobId}`);
      }
      seen.add(row.jobId);
    }
    return rows.sort((left, right) => (left.firstFailedAt === right.firstFailedAt
      ? (left.jobId < right.jobId ? -1 : left.jobId > right.jobId ? 1 : 0)
      : (left.firstFailedAt < right.firstFailedAt ? -1 : 1)));
  }

  /** 人工批准重放（EL-06 M2/M6）：仅 PENDING_REPLAY、带非空审批人+approvalRef、且经调用方注入的
   *  真实授权校验器 authorize 确认（不是只信非空姓名）才执行；否则拒绝且不改动任何行。
   *  M6：同一事务内锁死信行与作业行——死信 CAS 转 REPLAYED 留痕（approved_by/replayed_at 即审计）
   *  并复位作业（state=QUEUED、清死信原因/租约、next_attempt_at=now、纪元 +1 拒旧持有者），
   *  任一步失败整体回滚；同审批键（同 approvedBy+approvalRef 且 authorize 通过）重放幂等返回
   *  原 REPLAYED 行，不重复复位、不改 replayed_at；换审批人/未授权仍拒绝。 */
  replayDeadLetter(
    scope: SchedulerScope,
    input: { jobId: string; approval: DeadLetterReplayApproval },
    authorize: (approval: DeadLetterReplayApproval) => boolean,
  ): SchedulerDeadLetterRow {
    const { tenantId, projectId } = requireScope(scope);
    const jobId = requireText(input.jobId, 'jobId');
    const approval = input.approval;
    const safeAuthorize = (candidate: DeadLetterReplayApproval): boolean => {
      if (typeof authorize !== 'function') return false;
      try {
        return authorize(candidate) === true;
      } catch {
        return false;
      }
    };
    const approvalText = (value: unknown): string | undefined =>
      typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
    return this.inTransaction(() => {
      // 同域候选（域化键 + 历史原始键）一把锁住：两行并存即歧义拒绝，绝不随机挑一行。
      const candidates = this.conn.prepare(
        `SELECT tenant_id,project_id,job_id,attempts,reason_code,first_failed_at,last_failed_at,status,approved_by,replayed_at
         FROM scheduler_dead_letters WHERE tenant_id=? AND project_id=? AND job_id IN (?,?) FOR UPDATE`,
      ).all(tenantId, projectId, schedulerScopedPhysicalKey({ tenantId, projectId }, jobId), jobId);
      if (candidates.length > 1) {
        throw new PlatformError('SCHEDULER_SCOPE_KEY_CONFLICT', `同域死信逻辑 ID 歧义：${tenantId}/${projectId}/${jobId}`);
      }
      const dlRow = candidates[0];
      if (dlRow === undefined) throw new PlatformError('SCHEDULER_DEAD_LETTER_NOT_FOUND', `${tenantId}/${projectId}/${jobId}`);
      const physicalKey = String(dlRow.job_id);
      const current = decodeDeadLetterRow(dlRow);
      if (current.jobId !== jobId) {
        throw new PlatformError('SCHEDULER_SCOPE_KEY_CONFLICT', `死信物理键与逻辑 ID 不一致：${physicalKey}`);
      }
      const approvedBy = approvalText(approval?.approvedBy);
      const approvalRef = approvalText(approval?.approvalRef);
      const sameKeyReplay = current.status === 'REPLAYED'
        && approvedBy !== undefined && approvalRef !== undefined
        && current.approvedBy === approvedBy && safeAuthorize(approval);
      if (sameKeyReplay) return current;
      if (!canReplayDeadLetter(current.status, approval, authorize)) {
        throw new PlatformError(
          'DEAD_LETTER_REPLAY_NOT_PERMITTED',
          `job=${jobId} status=${current.status}（需 PENDING_REPLAY + 非空 approvedBy/approvalRef + 注入的授权校验器 authorize 返回 true，不采信自由文本姓名）`,
        );
      }
      const jobRow = this.conn.prepare(
        `SELECT ${JOB_COLUMNS} FROM scheduler_jobs WHERE tenant_id=? AND project_id=? AND job_id=? FOR UPDATE`,
      ).get(tenantId, projectId, jobId);
      if (jobRow === undefined) {
        throw new PlatformError('SCHEDULER_JOB_NOT_FOUND', `死信重放缺作业行：${tenantId}/${projectId}/${jobId}`);
      }
      const nowIso = isoOf(this.nowMs());
      const updated = this.conn.prepare(
        `UPDATE scheduler_dead_letters SET status='REPLAYED', approved_by=?, replayed_at=?
         WHERE tenant_id=? AND project_id=? AND job_id=? AND status='PENDING_REPLAY'`,
      ).run(approvedBy ?? approval.approvedBy.trim(), nowIso, tenantId, projectId, physicalKey);
      if ((updated as { changes?: number }).changes === 0) {
        throw new PlatformError('DEAD_LETTER_REPLAY_NOT_PERMITTED', `job=${jobId} 并发变更后已非 PENDING_REPLAY`);
      }
      const reset = this.conn.prepare(
        `UPDATE scheduler_jobs SET state='QUEUED', dead_letter_reason=NULL, next_attempt_at=?,
           lease_owner=NULL, lease_expires_at_ms=0, lease_epoch=lease_epoch+1, updated_at=?
         WHERE tenant_id=? AND project_id=? AND job_id=? AND state='DEAD_LETTER'`,
      ).run(nowIso, nowIso, tenantId, projectId, jobId);
      if ((reset as { changes?: number }).changes !== 1) {
        throw new PlatformError('SCHEDULER_JOB_STATE_INVALID', `job=${jobId} 非 DEAD_LETTER，无法复位重放`);
      }
      const row = this.conn.prepare(
        `SELECT tenant_id,project_id,job_id,attempts,reason_code,first_failed_at,last_failed_at,status,approved_by,replayed_at
         FROM scheduler_dead_letters WHERE tenant_id=? AND project_id=? AND job_id=?`,
      ).get(tenantId, projectId, physicalKey);
      if (row === undefined) throw new PlatformError('SCHEDULER_DEAD_LETTER_NOT_FOUND', `${tenantId}/${projectId}/${jobId}`);
      return decodeDeadLetterRow(row);
    });
  }

  /** 人工驳回：仅 PENDING_REPLAY 可驳回；已重放/已驳回不动。 */
  dismissDeadLetter(scope: SchedulerScope, input: { jobId: string }): SchedulerDeadLetterRow {
    const { tenantId, projectId } = requireScope(scope);
    const jobId = requireText(input.jobId, 'jobId');
    const existing = resolveScopedRowPhysicalKey(this.conn, 'scheduler_dead_letters', 'job_id', tenantId, projectId, jobId);
    if (existing === undefined) {
      throw new PlatformError('DEAD_LETTER_REPLAY_NOT_PERMITTED', `job=${jobId} dismiss 仅限 PENDING_REPLAY`);
    }
    const updated = this.conn.prepare(
      `UPDATE scheduler_dead_letters SET status='DISMISSED'
       WHERE tenant_id=? AND project_id=? AND job_id=? AND status='PENDING_REPLAY'`,
    ).run(tenantId, projectId, existing.physicalKey);
    if ((updated as { changes?: number }).changes === 0) {
      throw new PlatformError('DEAD_LETTER_REPLAY_NOT_PERMITTED', `job=${jobId} dismiss 仅限 PENDING_REPLAY`);
    }
    const row = this.conn.prepare(
      `SELECT tenant_id,project_id,job_id,attempts,reason_code,first_failed_at,last_failed_at,status,approved_by,replayed_at
       FROM scheduler_dead_letters WHERE tenant_id=? AND project_id=? AND job_id=?`,
    ).get(tenantId, projectId, existing.physicalKey);
    if (row === undefined) throw new PlatformError('SCHEDULER_DEAD_LETTER_NOT_FOUND', `${tenantId}/${projectId}/${jobId}`);
    return decodeDeadLetterRow(row);
  }
}

/** 同步占位在途行（dispatch_state='HOLD'）的租约时长：持位进程在回调期间崩溃会遗留 HOLD 行，
 *  到期后按「可重新占位」处理（到期前任一进程都不得重入，与在途占位同一口径）。 */
export const PG_OUTBOX_HOLD_TTL_MS = 15 * 60 * 1000;

interface OutboxDedupRow extends PgRow {
  event_id: string;
  event_type: string;
  aggregate_id: string | null;
  recorded_at: string;
  suppression_count: number | string;
  last_suppressed_at: string | null;
  dispatch_state: string;
}

/** 同域去重行解析：正式账行，或（仅在未过期时）他进程/本进程的在途 HOLD 行；
 *  过期 HOLD 行以 staleHold 带回物理键与占位时刻，供占位/记账按 recorded_at CAS 接管。 */
interface ResolvedOutboxRow {
  readonly physicalKey: string;
  readonly row?: OutboxDedupRow;
  readonly staleHold?: { readonly physicalKey: string; readonly recordedAt: string };
}

/** 生产 PG outbox 去重账（实现 scheduling/dead-letter.ts 的 OutboxDedupStore 端口的去重部分）：
 *  find/insert/suppression 三方法映射 scheduler_outbox_dedup 表；同步原子占位端口
 *  （outboxDedupTryHold/ReleaseHold）以唯一键上的 HOLD 行实现——跨进程原子，回调正常返回后
 *  由本实例把 HOLD 行提交为正式账（DISPATCHED/ACCOUNTED/ASYNC_UNKNOWN），回调抛错则删除占位；
 *  事件源表（delivery_outbox）的 outboxEventFind/List/MarkDelivered 由调度器接线（L2）按既有
 *  outbox 表补齐，本票不越界。 */
export class PgSchedulerOutboxDedupStore implements OutboxDedupStore {
  private readonly conn: PgConnection;
  private readonly scope: { readonly tenantId: string; readonly projectId: string };
  private readonly nowIso: () => string;
  /** 本实例当前持有的占位：域化物理键 → 实际持位的行键（接管历史原始键的过期占位时二者不同）；
   *  释放/提交时成对移除。 */
  private readonly holds = new Map<string, string>();

  constructor(conn: PgConnection, scope: SchedulerScope, options: { now?: () => string } = {}) {
    this.conn = conn;
    this.scope = requireScope(scope);
    this.nowIso = options.now ?? (() => new Date().toISOString());
  }

  private selectOutboxRow(physicalKey: string): OutboxDedupRow | undefined {
    return this.conn.prepare(
      `SELECT tenant_id,project_id,event_id,event_type,aggregate_id,recorded_at,suppression_count,last_suppressed_at,dispatch_state
       FROM scheduler_outbox_dedup WHERE tenant_id=? AND project_id=? AND event_id=?`,
    ).get(this.scope.tenantId, this.scope.projectId, physicalKey) as OutboxDedupRow | undefined;
  }

  /** 同域行解析（域化键与历史原始键两种形态）；行键解出的逻辑 ID 与请求不符或两形态并存按歧义拒绝。 */
  private resolveOutboxRow(logicalId: string): ResolvedOutboxRow | undefined {
    const scopedKey = schedulerScopedPhysicalKey(this.scope, logicalId);
    const rows = this.conn.prepare(
      `SELECT event_id, dispatch_state, recorded_at FROM scheduler_outbox_dedup
        WHERE tenant_id=? AND project_id=? AND event_id IN (?,?)`,
    ).all(this.scope.tenantId, this.scope.projectId, scopedKey, logicalId) as Array<Pick<OutboxDedupRow, 'event_id' | 'dispatch_state' | 'recorded_at'>>;
    if (rows.length > 1) {
      throw new PlatformError('SCHEDULER_SCOPE_KEY_CONFLICT', `同域键歧义（历史原始键与域化键并存）：${this.scope.tenantId}/${this.scope.projectId}/${logicalId}`);
    }
    const hit = rows[0];
    if (hit === undefined) return undefined;
    const physicalKey = String(hit.event_id);
    if (decodeSchedulerRowLogicalId(physicalKey, this.scope.tenantId, this.scope.projectId) !== logicalId) {
      throw new PlatformError('SCHEDULER_SCOPE_KEY_CONFLICT', `行键与逻辑 ID 不一致：${this.scope.tenantId}/${this.scope.projectId}/${logicalId}`);
    }
    const row = this.selectOutboxRow(physicalKey);
    if (row === undefined) return undefined;
    if (row.dispatch_state !== 'HOLD') return { physicalKey, row };
    const heldAt = Date.parse(row.recorded_at);
    const holdExpired = Number.isNaN(heldAt) || heldAt + PG_OUTBOX_HOLD_TTL_MS <= Date.parse(this.nowIso());
    return holdExpired ? { physicalKey, staleHold: { physicalKey, recordedAt: String(row.recorded_at) } } : { physicalKey, row };
  }

  /** 按 eventId 查去重账；不存在返 undefined（域化物理键解码还原逻辑 eventId）。
   *  在途 HOLD 行（任一进程、未过期）不算已记账，由 outboxDedupTryHold 仲裁。 */
  outboxDedupFind(eventId: string): OutboxDedupEntry | undefined {
    const id = requireText(eventId, 'eventId');
    const resolved = this.resolveOutboxRow(id);
    const row = resolved?.row;
    if (row === undefined || row.dispatch_state === 'HOLD') return undefined;
    return {
      eventId: id,
      eventType: String(row.event_type),
      ...(row.aggregate_id === null || row.aggregate_id === undefined ? {} : { aggregateId: String(row.aggregate_id) }),
      recordedAt: String(row.recorded_at),
      suppressionCount: Number(row.suppression_count),
      lastSuppressedAt: row.last_suppressed_at === null || row.last_suppressed_at === undefined ? null : String(row.last_suppressed_at),
    };
  }

  /** 同步原子占位：以唯一键插入 HOLD 行（跨进程只会有一个赢家）；已记账、他进程在途或本实例
   *  已持位返回 false；过期 HOLD（持位进程崩溃遗留）按 recorded_at CAS 接管。 */
  outboxDedupTryHold(eventId: string): boolean {
    const id = requireText(eventId, 'eventId');
    const scopedKey = schedulerScopedPhysicalKey(this.scope, id);
    if (this.holds.has(scopedKey)) return false;
    const resolved = this.resolveOutboxRow(id);
    if (resolved?.row !== undefined) return false;
    const at = this.nowIso();
    const taken = resolved?.staleHold === undefined
      ? this.conn.prepare(
        `INSERT INTO scheduler_outbox_dedup(tenant_id,project_id,event_id,event_type,aggregate_id,recorded_at,suppression_count,last_suppressed_at,dispatch_state)
         VALUES(?,?,?,'',NULL,?,0,NULL,'HOLD') ON CONFLICT(event_id) DO NOTHING`,
      ).run(this.scope.tenantId, this.scope.projectId, scopedKey, at)
      : this.conn.prepare(
        `UPDATE scheduler_outbox_dedup SET recorded_at=?
          WHERE tenant_id=? AND project_id=? AND event_id=? AND dispatch_state='HOLD' AND recorded_at=?`,
      ).run(at, this.scope.tenantId, this.scope.projectId, resolved.staleHold.physicalKey, resolved.staleHold.recordedAt);
    if (taken.changes === 0) return false;
    this.holds.set(scopedKey, resolved?.staleHold?.physicalKey ?? scopedKey);
    return true;
  }

  /** 释放未提交的同步占位（同步回调抛错时）：只删仍是 HOLD 的行；已提交为正式账的行不动。 */
  outboxDedupReleaseHold(eventId: string): void {
    const id = requireText(eventId, 'eventId');
    const scopedKey = schedulerScopedPhysicalKey(this.scope, id);
    const heldKey = this.holds.get(scopedKey);
    if (heldKey === undefined || !this.holds.delete(scopedKey)) return;
    this.conn.prepare(
      `DELETE FROM scheduler_outbox_dedup WHERE tenant_id=? AND project_id=? AND event_id=? AND dispatch_state='HOLD'`,
    ).run(this.scope.tenantId, this.scope.projectId, heldKey);
  }

  /** 以 eventId 唯一键抢占插入；同域已有行（含历史原始行）返回 false（并发第二次派发被抑制）。
   *  本实例持位中的行在此提交为正式账（抑制计数保留在行上）；过期 HOLD 行被接管记账。 */
  outboxDedupInsert(entry: OutboxDedupEntry): boolean {
    const id = requireText(entry.eventId, 'eventId');
    const scopedKey = schedulerScopedPhysicalKey(this.scope, id);
    const resolved = this.resolveOutboxRow(id);
    if (resolved?.row !== undefined && !this.holds.has(scopedKey)) return false;
    const heldKey = this.holds.get(scopedKey);
    const physicalKey = heldKey ?? resolved?.staleHold?.physicalKey ?? scopedKey;
    const dispatchState = entry.dispatchState ?? 'ACCOUNTED';
    const committed = this.conn.prepare(
      `INSERT INTO scheduler_outbox_dedup(tenant_id,project_id,event_id,event_type,aggregate_id,recorded_at,suppression_count,last_suppressed_at,dispatch_state)
       VALUES(?,?,?,?,?,?,0,NULL,?)
       ON CONFLICT(event_id) DO UPDATE SET event_type=excluded.event_type, aggregate_id=excluded.aggregate_id,
         recorded_at=excluded.recorded_at, dispatch_state=excluded.dispatch_state
       WHERE scheduler_outbox_dedup.dispatch_state='HOLD'`,
    ).run(this.scope.tenantId, this.scope.projectId, physicalKey,
      entry.eventType ?? '', entry.aggregateId ?? null, entry.recordedAt, dispatchState);
    if (committed.changes === 0) return false;
    this.holds.delete(scopedKey);
    return true;
  }

  /** 记录一次重复抑制（OUTBOX_DUPLICATE_SUPPRESSED）：只累加计数与时刻，不派发不通知。 */
  readonly outboxSuppressionRecord = (record: OutboxSuppressionRecord): void => {
    const id = requireText(record.eventId, 'eventId');
    const resolved = this.resolveOutboxRow(id);
    if (resolved?.row === undefined) return;
    this.conn.prepare(
      `UPDATE scheduler_outbox_dedup SET suppression_count=suppression_count+1, last_suppressed_at=?
       WHERE tenant_id=? AND project_id=? AND event_id=?`,
    ).run(record.recordedAt, this.scope.tenantId, this.scope.projectId, resolved.physicalKey);
  };

  /** 可注入时钟（ISO）；缺省系统时间。 */
  readonly now = (): string => this.nowIso();
}
