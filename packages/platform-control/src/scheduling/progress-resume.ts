/** EL-06 M5/M6 已回收待恢复队列的真实消费：跨重启续真正未完成（scheduler_jobs 耐久记录：
 *  state=QUEUED、到点、带未完成尝试键），逐条先与真实 Run 状态对账再由真实派发端派发：
 *  - 每个可见作用域先回收过期租约（reclaimExpiredLeases，跨项目过期持有者经 M6
 *    listRecoverableScopes 进入视野），再枚举可恢复行；
 *  - 消费前必须持久 CAS 认领（claimRecoverableJob）：并发败者/已到点前/已被 worker 接管一律
 *    NOT_RECOVERABLE，不计次、不写入；恢复方崩溃遗留的认领租约过期后可由下一拍或 worker 接管；
 *  - QUEUED → 真实派发一次（按 outbox/run 状态机业务键只派一次；派发≠完成，不提前记成功），
 *    派发后归还认领，不阻塞 worker 接管；
 *  - RUNNING → 租约仍活动（resumableRuns 未选中）绝不重复派发（SKIPPED_ACTIVE），park 只归还
 *    认领、不消耗尝试次数；
 *  - SUCCEEDED → 才有真实终态结果可回报（按认领纪元 CAS，按贡献数 COMPLETED/DEGRADED）；
 *    FAILED/CANCELLED/UNKNOWN → 终态 FAILED；回执带 scope 与 leaseEpoch；
 *  - MISSING/派发异常 → 带认领 CAS 的有界退避（deferRecoveredJob），达到 maxAttempts 落
 *    PENDING_REPLAY 死信——死信不自动重放，仅限人工真实审核批准；
 *  - 作用域取真实存在可恢复行的全部作用域（listRecoverableScopes，逐项目隔离，遵循 RLS 可见范围）。 */
import { randomUUID } from 'node:crypto';
import {
  isSchedulerScopeKeyConflict,
  recoveryIsolationRecord,
  type RecoveryIsolationRecord,
  type RecoveryIsolationSink,
  type SchedulerScope,
} from '../pg/store/scheduler-progress.js';
import { classifyReconcileError } from './progress-reconciliation.js';
import type { JobProgressSnapshot, TerminalInput } from './progress-lease.js';
import { decideTerminalForContributions } from './progress-runtime.js';

/** 恢复派发对账结果（真实派发端返回）：只有 RUN_SUCCEEDED 是真实终态完成事实。 */
export type ReconcileRedispatchResult =
  | { readonly kind: 'DISPATCHED' }
  | { readonly kind: 'SKIPPED_ACTIVE' }
  | { readonly kind: 'RUN_SUCCEEDED'; readonly contributions: number }
  | { readonly kind: 'RUN_FAILED' }
  | { readonly kind: 'MISSING' }
  /** M7：受控/未知/非本 scope 等需保留现状的状态（park 不计次、不退避、不进死信）。 */
  | { readonly kind: 'PARKED'; readonly reason: string }
  /** M7：永久错误 → 直接落 PENDING_REPLAY 死信（不无限退避）；瞬态错误仍走 MISSING/有界退避。 */
  | { readonly kind: 'PERMANENT_FAILURE'; readonly reasonCode: string }
  /** M8b（CR10）：已对账确定待派发——由消费端先按 claim 做 CAS 归还，再调用 dispatch 真正派发，
   *  避免持恢复租约派发导致 worker 认领 LEASE_ACTIVE；归还失败（失租）则不派发（不双派）。 */
  | { readonly kind: 'DISPATCH_READY'; readonly runId: string; readonly dispatch: () => Promise<void> };

/** CAS 认领结果：仅 CLAIMED 可消费；NOT_RECOVERABLE 为败者/不可恢复（不计次、不写）。 */
export type RecoverableClaimOutcome =
  | {
    readonly outcome: 'CLAIMED';
    readonly jobId: string;
    readonly owner: string;
    readonly leaseEpoch: number;
    readonly leaseExpiresAt?: string;
    readonly attemptCount?: number;
    readonly unfinishedAttemptKey?: string | null;
  }
  | { readonly outcome: 'NOT_RECOVERABLE'; readonly jobId: string; readonly reason?: string };

/** 恢复认领凭据（终态/退避/归还认领均按 owner+leaseEpoch CAS）。 */
export interface RecoverableClaimCredential {
  readonly owner: string;
  readonly leaseEpoch: number;
}

/** 终态回报结算回执：带 scope 与 leaseEpoch，可核对（PG 报告结果经结构断言，不伪造）。 */
export interface ProgressResumeReceipt {
  readonly scope: SchedulerScope;
  readonly jobId: string;
  readonly leaseEpoch: number;
  readonly outcome: 'DISPATCHED' | 'PARKED' | 'SETTLED' | 'DEFERRED' | 'DEAD_LETTER' | 'ERROR';
  readonly state?: string;
}

/** 消费端口所需的最小存储面（生产=PgSchedulerProgressStore 全量实例）。 */
export interface RecoverableProgressStore {
  listRecoverableScopes(onIsolation?: RecoveryIsolationSink): SchedulerScope[];
  /** 作用域内过期租约回收（M6：按可见 scope 先回收再消费）；缺省时跳过（仅兼容测试替身）。
   *  EL06g：接收同一隔离 sink，逐 job 隔离明确谱系冲突并带 jobId 记录。 */
  reclaimExpiredLeases?(scope: SchedulerScope, onIsolation?: RecoveryIsolationSink): readonly unknown[];
  listRecoverableJobs(scope: SchedulerScope, onIsolation?: RecoveryIsolationSink): Array<{
    readonly jobId: string;
    readonly nextAttemptAt: string | null;
  }>;
  /** M6 持久 CAS 认领（必需契约）：仅认领胜者可消费；败者 NOT_RECOVERABLE 不计次。 */
  claimRecoverableJob(scope: SchedulerScope, jobId: string, input: {
    owner: string; ttlMs?: number; expectedEpoch?: number;
  }): RecoverableClaimOutcome;
  releaseRecoverableClaim(scope: SchedulerScope, jobId: string, input: RecoverableClaimCredential & { retainMs?: number }): boolean;
  get?(scope: SchedulerScope, jobId: string): JobProgressSnapshot | undefined;
  reportTerminal(scope: SchedulerScope, jobId: string, input: TerminalInput): unknown;
  deferRecoveredJob(
    scope: SchedulerScope,
    jobId: string,
    policy: { maxAttempts: number; baseDelayMs?: number; maxDelayMs?: number },
    claim?: RecoverableClaimCredential,
  ): { readonly outcome: 'RETRY_SCHEDULED' | 'DEAD_LETTER' };
}

export interface ProgressResumeSummary {
  readonly scopes: number;
  readonly reclaimed: number;
  readonly considered: number;
  readonly claimLost: number;
  readonly dispatched: number;
  readonly skippedActive: number;
  readonly parked: number;
  readonly permanentFailures: number;
  readonly settled: number;
  readonly deferred: number;
  readonly deadLettered: number;
  readonly errors: number;
  /** EL06f：恢复枚举/认领阶段被隔离的明确谱系冲突计数与脱敏结构化记录（按 job 可追踪，不静默）。 */
  readonly isolationErrors: number;
  readonly isolationRecords: readonly RecoveryIsolationRecord[];
  readonly receipts: readonly ProgressResumeReceipt[];
}

/** 消费一拍：跨可见作用域先回收过期租约，逐条持久 CAS 认领 + 对账 + 真实派发，失败有界退避，
 *  死信只落 PENDING_REPLAY 不自动重放；败者不计次；park 不消耗尝试次数。 */
export async function consumeRecoveredProgressJobs(input: {
  store: RecoverableProgressStore;
  reconcileAndRedispatch: (input: { scope: SchedulerScope; jobId: string }) => Promise<ReconcileRedispatchResult>;
  owner?: string;
  maxAttempts?: number;
  leaseTtlMs?: number;
  limitPerScope?: number;
  /** M9：交接保留窗（ms），归还恢复认领后短暂屏蔽其他恢复者再认领，worker 不受阻。缺省 30s。 */
  dispatchRetentionMs?: number;
}): Promise<ProgressResumeSummary> {
  const policy = {
    maxAttempts: input.maxAttempts ?? 3,
    baseDelayMs: 1_000,
    maxDelayMs: 10 * 60_000,
  };
  const owner = typeof input.owner === 'string' && input.owner.trim() !== ''
    ? input.owner.trim()
    : `progress-resume:${randomUUID()}`;
  const ttlMs = input.leaseTtlMs ?? 30_000;
  let scopes = 0;
  let reclaimed = 0;
  let considered = 0;
  let claimLost = 0;
  let dispatched = 0;
  let skippedActive = 0;
  let parked = 0;
  let permanentFailures = 0;
  let settled = 0;
  let deferred = 0;
  let deadLettered = 0;
  let errors = 0;
  let isolationErrors = 0;
  const isolationRecords: RecoveryIsolationRecord[] = [];
  const recordIsolation = (record: RecoveryIsolationRecord): void => {
    isolationErrors += 1;
    isolationRecords.push(record);
  };
  const receipts: ProgressResumeReceipt[] = [];
  const retentionMs = input.dispatchRetentionMs ?? 30_000;
  const release = (scope: SchedulerScope, jobId: string, claim: RecoverableClaimCredential, retainMs?: number): boolean => {
    try {
      return input.store.releaseRecoverableClaim(
        scope, jobId, retainMs === undefined ? claim : { ...claim, retainMs },
      ) === true;
    } catch {
      errors += 1;
      return false;
    }
  };
  const defer = (
    scope: SchedulerScope,
    jobId: string,
    claim: RecoverableClaimCredential,
    forceDeadLetter = false,
  ): void => {
    try {
      const outcome = input.store.deferRecoveredJob(
        scope,
        jobId,
        forceDeadLetter ? { ...policy, maxAttempts: 1 } : policy,
        claim,
      );
      if (outcome.outcome === 'DEAD_LETTER') {
        deadLettered += 1;
        receipts.push({ scope, jobId, leaseEpoch: claim.leaseEpoch, outcome: 'DEAD_LETTER' });
      } else {
        deferred += 1;
        receipts.push({ scope, jobId, leaseEpoch: claim.leaseEpoch, outcome: 'DEFERRED' });
      }
    } catch {
      errors += 1;
      receipts.push({ scope, jobId, leaseEpoch: claim.leaseEpoch, outcome: 'ERROR' });
      // 退避写失败时尽力归还认领，避免租约到期前被阻塞（到期后仍可被接管）。
      release(scope, jobId, claim);
    }
  };
  const settle = (
    scope: SchedulerScope,
    jobId: string,
    claim: RecoverableClaimCredential,
    state: 'COMPLETED' | 'DEGRADED' | 'FAILED',
  ): void => {
    try {
      input.store.reportTerminal(scope, jobId, { leaseEpoch: claim.leaseEpoch, owner: owner, state });
      settled += 1;
      receipts.push({ scope, jobId, leaseEpoch: claim.leaseEpoch, outcome: 'SETTLED', state });
    } catch {
      errors += 1;
      receipts.push({ scope, jobId, leaseEpoch: claim.leaseEpoch, outcome: 'ERROR' });
      release(scope, jobId, claim);
    }
  };
  const scopeList = input.store.listRecoverableScopes(recordIsolation);
  scopes = scopeList.length;
  for (const scope of scopeList) {
    if (typeof input.store.reclaimExpiredLeases === 'function') {
      // EL06g：回收入口透传同一 sink——store 持锁后写前逐件核谱系，只隔离明确冲突并带 jobId 记录；
      // 其他异常原样回滚上抛（不在此吞掉，也不伪造空 jobId 记录）。
      const done = input.store.reclaimExpiredLeases(scope, recordIsolation);
      reclaimed += Array.isArray(done) ? done.length : 0;
    }
    // 枚举阶段已隔离明确谱系冲突并跳过坏 job，返回的仅正常候选；limit 只切正常项，坏 job 不占配额。
    const jobs = input.store.listRecoverableJobs(scope, recordIsolation).slice(0, input.limitPerScope ?? 20);
    for (const job of jobs) {
      let claim: RecoverableClaimOutcome;
      try {
        claim = input.store.claimRecoverableJob(scope, job.jobId, { owner, ttlMs });
      } catch (error) {
        // 单项认领保留严格拒绝（冲突仍抛），这里按 job 计数并记脱敏结构化记录；DB 等异常上抛。
        if (!isSchedulerScopeKeyConflict(error)) throw error;
        errors += 1;
        recordIsolation(recoveryIsolationRecord('claimRecoverableJob', scope.tenantId, scope.projectId, job.jobId));
        continue;
      }
      if (claim.outcome !== 'CLAIMED') {
        // 并发败者/已被 worker 接管/未到点：不计次、不写、不派发。
        claimLost += 1;
        continue;
      }
      considered += 1;
      const credential: RecoverableClaimCredential = { owner: claim.owner, leaseEpoch: claim.leaseEpoch };
      try {
        const outcome = await input.reconcileAndRedispatch({ scope, jobId: job.jobId });
        switch (outcome.kind) {
          case 'DISPATCHED': {
            // 真实派发已发出；完成与否归真实 worker 终态，不在此提前记成功；归还认领不阻塞 worker 接管。
            const released = release(scope, job.jobId, credential);
            dispatched += 1;
            receipts.push({
              scope, jobId: job.jobId, leaseEpoch: credential.leaseEpoch,
              outcome: released ? 'DISPATCHED' : 'ERROR',
            });
            break;
          }
          case 'DISPATCH_READY': {
            // M9（CR10 残项）：先按 owner+epoch CAS 归还认领并写短期 next_attempt_at 保留窗——
            // 其他恢复者到点前枚举不到（不双派），worker claimLease 不看该列可当场接管（不阻 worker）；
            // 失租（CAS 失败）不派发、不计成功；派发时竞态待决/状态变化 → 回退 PARK。
            const released = release(scope, job.jobId, credential, retentionMs);
            if (!released) {
              claimLost += 1;
              receipts.push({ scope, jobId: job.jobId, leaseEpoch: credential.leaseEpoch, outcome: 'ERROR' });
              break;
            }
            try {
              await outcome.dispatch();
              dispatched += 1;
              receipts.push({ scope, jobId: job.jobId, leaseEpoch: credential.leaseEpoch, outcome: 'DISPATCHED' });
            } catch (dispatchError) {
              const code = typeof (dispatchError as { code?: unknown })?.code === 'string'
                ? String((dispatchError as { code: string }).code) : '';
              if (code === 'RUN_DECISION_PENDING' || code === 'DECISION_PACKAGE_PENDING'
                || code === 'RECOVERY_DISPATCH_STATE_CHANGED' || code === 'RECOVERY_DISPATCH_NOT_ADVANCED') {
                parked += 1;
                receipts.push({ scope, jobId: job.jobId, leaseEpoch: credential.leaseEpoch, outcome: 'PARKED' });
                break;
              }
              // 归还后派发失败：无认领退避（状态仍无主 QUEUED，按瞬态有界退避/永久死信）。
              const classified = classifyReconcileError(dispatchError);
              try {
                const fallback = input.store.deferRecoveredJob(
                  scope, job.jobId, classified.kind === 'PERMANENT_FAILURE' ? { ...policy, maxAttempts: 1 } : policy,
                );
                if (fallback.outcome === 'DEAD_LETTER') { deadLettered += 1; permanentFailures += classified.kind === 'PERMANENT_FAILURE' ? 1 : 0; }
                else deferred += 1;
                receipts.push({
                  scope, jobId: job.jobId, leaseEpoch: credential.leaseEpoch,
                  outcome: fallback.outcome === 'DEAD_LETTER' ? 'DEAD_LETTER' : 'DEFERRED',
                });
              } catch {
                errors += 1;
                receipts.push({ scope, jobId: job.jobId, leaseEpoch: credential.leaseEpoch, outcome: 'ERROR' });
              }
            }
            break;
          }
          case 'SKIPPED_ACTIVE': {
            // 真实 Run 仍活动：绝不重复派发；park 只归还认领、不消耗尝试次数。
            const released = release(scope, job.jobId, credential);
            skippedActive += 1;
            receipts.push({
              scope, jobId: job.jobId, leaseEpoch: credential.leaseEpoch,
              outcome: released ? 'PARKED' : 'ERROR',
            });
            break;
          }
          case 'RUN_SUCCEEDED':
            settle(scope, job.jobId, credential, decideTerminalForContributions(outcome.contributions));
            break;
          case 'RUN_FAILED':
            settle(scope, job.jobId, credential, 'FAILED');
            break;
          case 'PARKED': {
            // M7：UNKNOWN/全局停/抽查保留/待决/活动/非本 scope——保留现状，不计次、不退避、不死信。
            const released = release(scope, job.jobId, credential);
            parked += 1;
            receipts.push({
              scope, jobId: job.jobId, leaseEpoch: credential.leaseEpoch,
              outcome: released ? 'PARKED' : 'ERROR',
            });
            break;
          }
          case 'PERMANENT_FAILURE': {
            // M7：永久错误直接落 PENDING_REPLAY 死信（仍须人工真实审批才可重放）。
            permanentFailures += 1;
            defer(scope, job.jobId, credential, true);
            break;
          }
          case 'MISSING':
            defer(scope, job.jobId, credential);
            break;
        }
      } catch (error) {
        // M7：错误按永久/瞬态分开——永久直落死信，瞬态有界退避。
        const classified = classifyReconcileError(error);
        if (classified.kind === 'PERMANENT_FAILURE') {
          permanentFailures += 1;
          defer(scope, job.jobId, credential, true);
        } else {
          defer(scope, job.jobId, credential);
        }
      }
    }
  }
  return {
    scopes, reclaimed, considered, claimLost, dispatched, skippedActive, parked, permanentFailures,
    settled, deferred, deadLettered, errors, isolationErrors, isolationRecords, receipts,
  };
}
