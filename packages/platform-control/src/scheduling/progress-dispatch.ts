/** EL-06 M2 生产作业桥：把真实作业（worker run / learning review & curation 派发尝试）接到
 *  M1 的 PG 持久租约端口（PgSchedulerProgressStore / PgSchedulerDeadLetterLedger）。
 *  - 只接受真实的 tenant/project、真实 job 标识（runId / launchId）与真实的 PG store 端口；
 *  - SCHEDULER_PROGRESS_V2 关闭（默认）：不写任何账本，返回 no-op 会话，旧路径原样保留；
 *  - V2 启用而缺 store 端口、缺 scope 或 job 标识：显式抛 GUIDANCE 同级的可诊断阻断
 *    （SCHEDULER_PROGRESS_NOT_WIRED / SCHEDULER_JOB_IDENTITY_MISSING / SCHEDULER_SCOPE_INVALID），
 *    绝不回落内存账本，也不接受伪进展字段；
 *  - 心跳只续租（progress-runtime.assertHeartbeatCarriesNoProgress），进展只接受可验证变化，
 *    终态零贡献记 DEGRADED（不计满足），失败走有界退避/死信（不自动重放）。 */
import { PlatformError } from '../registry.js';
import { schedulerProgressV2Enabled } from './progress-lease.js';
import type { AttemptFailureResult, ClaimLeaseInput, ProgressInput, TerminalInput } from './progress-lease.js';
import { assertHeartbeatCarriesNoProgress, decideTerminalForContributions } from './progress-runtime.js';
import type {
  PgSchedulerDeadLetterLedger,
  PgSchedulerProgressStore,
  SchedulerScope,
} from '../pg/store/scheduler-progress.js';

/** 生产注入的作业账本端口：WorkerConfig.schedulerProgress / learning job ports.schedulerProgress 的
 *  精确形状。PgSchedulerProgressStore 结构满足该接口（非 PG 单测可注入同形状测试替身）。 */
export interface SchedulerProgressBridge {
  readonly store: Pick<PgSchedulerProgressStore,
    'registerJob' | 'claimLease' | 'beginAttempt' | 'recordHeartbeat' | 'recordProgress'
    | 'reportTerminal' | 'recordAttemptFailure' | 'get' | 'listExpiredLeases' | 'reclaimExpiredLeases'>;
  readonly ledger?: Pick<PgSchedulerDeadLetterLedger, 'recordDeadLetter' | 'listDeadLetters' | 'replayDeadLetter' | 'dismissDeadLetter'>;
  readonly scope: SchedulerScope;
  /** 失败重试上限（超过即落死信）；缺省 3。 */
  readonly maxAttempts?: number;
  /** 租约时长（毫秒），心跳间隔取其 1/3；缺省 30_000。 */
  readonly leaseTtlMs?: number;
}

/** 一次真实作业尝试的进度会话：heartbeat=只续租；progress=只接受真实可验证进展；
 *  succeed=按真实贡献数决定 COMPLETED/DEGRADED；fail=有界退避或落死信；
 *  abandon=终态 FAILED（登记失败事实但不调度重试/死信，重试由作业自身既有退避推进，不双发）。 */
export interface JobProgressSession {
  readonly enabled: boolean;
  readonly jobId: string;
  readonly leaseEpoch?: number;
  heartbeat(): void;
  progress(input: { artifactDigest?: string; contributionCount?: number; progressDigest?: string }): boolean;
  succeed(contributions: number): void;
  fail(reasonCode: string): AttemptFailureResult | undefined;
  abandon(reasonCode: string): void;
}

const NOOP_SESSION: JobProgressSession = {
  enabled: false,
  jobId: '',
  heartbeat: () => {},
  progress: () => false,
  succeed: () => {},
  fail: () => undefined,
  abandon: () => {},
};

const requireIdentifier = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PlatformError(
      'SCHEDULER_JOB_IDENTITY_MISSING',
      `${field} 缺失：V2 启用时必须提供真实 job 标识（run.runId / launchId）与真实 tenant/project scope；所缺接口=WorkerConfig.schedulerProgress 或 learning job ports.schedulerProgress（SchedulerProgressBridge）`,
    );
  }
  return value.trim();
};

/** 打开一次真实作业尝试的进度会话。
 *  关闭：no-op（旧路径）；启用：校验 bridge+scope+jobId+attemptKey 全齐后
 *  registerJob → claimLease → beginAttempt（幂等键去重，重启重放同键复用不重复建尝试）。 */
export function createJobProgressSession(input: {
  env?: Readonly<Record<string, string | undefined>>;
  bridge?: SchedulerProgressBridge;
  scope?: SchedulerScope;
  jobId: string;
  attemptKey: string;
  owner: string;
}): JobProgressSession {
  const env = input.env ?? process.env;
  if (!schedulerProgressV2Enabled(env)) return NOOP_SESSION;
  const bridge = input.bridge;
  if (bridge === undefined) {
    throw new PlatformError(
      'SCHEDULER_PROGRESS_NOT_WIRED',
      'SCHEDULER_PROGRESS_V2 已启用但未注入 PG 账本端口：需要 SchedulerProgressBridge = { store: PgSchedulerProgressStore, ledger?, scope: {tenantId, projectId}, maxAttempts?, leaseTtlMs? }（WorkerConfig.schedulerProgress / learning job ports.schedulerProgress）',
    );
  }
  const scope = input.scope ?? bridge.scope;
  const tenantId = typeof scope?.tenantId === 'string' ? scope.tenantId.trim() : '';
  const projectId = typeof scope?.projectId === 'string' ? scope.projectId.trim() : '';
  if (tenantId === '' || projectId === '') {
    throw new PlatformError(
      'SCHEDULER_SCOPE_INVALID',
      `V2 启用时必须提供真实 tenant/project（记录内 run.knowledge.orgId + run.workspace.projectId，或注入 bridge.scope）；当前 tenant=${tenantId || '(空)'} project=${projectId || '(空)'}`,
    );
  }
  const jobId = requireIdentifier(input.jobId, 'jobId');
  const attemptKey = requireIdentifier(input.attemptKey, 'attemptKey');
  const owner = requireIdentifier(input.owner, 'owner');
  const resolvedScope: SchedulerScope = { tenantId, projectId };
  const leaseTtlMs = bridge.leaseTtlMs ?? 30_000;
  bridge.store.registerJob(resolvedScope, jobId);
  const grant = bridge.store.claimLease(resolvedScope, jobId, { owner, ttlMs: leaseTtlMs } satisfies ClaimLeaseInput);
  bridge.store.beginAttempt(resolvedScope, jobId, { leaseEpoch: grant.leaseEpoch, owner, idempotencyKey: attemptKey });
  const leaseEpoch = grant.leaseEpoch;

  return {
    enabled: true,
    jobId,
    leaseEpoch,
    heartbeat(): void {
      // 心跳只表示存活：先 fail-closed 拒掉任何进展字段混入，再只续租。
      assertHeartbeatCarriesNoProgress({});
      bridge.store.recordHeartbeat(resolvedScope, jobId, { leaseEpoch, owner, ttlMs: leaseTtlMs });
    },
    progress(claim): boolean {
      const input: ProgressInput = {
        leaseEpoch,
        owner,
        ...(claim.progressDigest !== undefined ? { progressDigest: claim.progressDigest } : {}),
        ...(claim.artifactDigest !== undefined ? { artifactDigest: claim.artifactDigest } : {}),
        ...(claim.contributionCount !== undefined ? { contributionCount: claim.contributionCount } : {}),
      };
      return bridge.store.recordProgress(resolvedScope, jobId, input).advanced;
    },
    succeed(contributions: number): void {
      const terminal: TerminalInput = {
        leaseEpoch,
        owner,
        state: decideTerminalForContributions(contributions),
      };
      bridge.store.reportTerminal(resolvedScope, jobId, terminal);
    },
    fail(reasonCode: string): AttemptFailureResult {
      return bridge.store.recordAttemptFailure(resolvedScope, jobId, {
        leaseEpoch,
        owner,
        idempotencyKey: attemptKey,
        reasonCode: reasonCode.trim() === '' ? 'WORKER_FAILED' : reasonCode,
        maxAttempts: bridge.maxAttempts ?? 3,
        baseDelayMs: 1_000,
        maxDelayMs: 10 * 60_000,
      });
    },
    abandon(reasonCode: string): void {
      // 终态 FAILED：只登记失败事实，不调度重试也不落死信（重试由作业自身既有退避推进，避免双发；
      // 死信只由有界退避超限产生，重放仍需人工真实审批）。
      const terminal: TerminalInput = { leaseEpoch, owner, state: 'FAILED' };
      bridge.store.reportTerminal(resolvedScope, jobId, terminal);
      void reasonCode;
    },
  };
}

/** 租约保活：异步等待真实终态回调期间按 ttl/3 续租（心跳只续租不推进进展）；
 *  返回停止函数，终态回调内必须先停止。关闭态返回 no-op。 */
export function startLeaseKeepalive(session: JobProgressSession, leaseTtlMs = 30_000): () => void {
  if (!session.enabled) return () => {};
  const timer = setInterval(() => {
    try {
      session.heartbeat();
    } catch {
      // 纪元失效（被接管）：停止伪续租；终态写将由纪元 CAS 拒，恢复方按同业务幂等键续派。
    }
  }, Math.max(500, Math.floor(leaseTtlMs / 3)));
  timer.unref?.();
  return () => clearInterval(timer);
}

/** 作业尝试的 owner 标识：真实进程 + 真实 launch/run 标识，禁匿名。 */
export const progressOwnerOf = (kind: 'worker' | 'review' | 'curation', launchId: string): string =>
  `${kind}:${process.pid}:${launchId}`;

/** 调度拍恢复端口（EL-06 M2 scheduler 拍用）：列出本 scope 已过期租约的未完成作业候选——
 *  接管由下一任 worker 的 claimLease 按纪元 CAS 统一执行（同一过期只接管一次），
 *  本函数只读不写、绝不放行死信（死信重放仅限人工批准）。缺端口且 V2 启用时显式阻断。 */
export function sweepExpiredProgressLeases(bridge: SchedulerProgressBridge | undefined): {
  readonly scope: SchedulerScope;
  readonly expired: ReadonlyArray<{ jobId: string; leaseEpoch: number; leaseOwner: string | null; leaseExpiresAt: string | null }>;
} {
  if (bridge === undefined) {
    throw new PlatformError(
      'SCHEDULER_PROGRESS_NOT_WIRED',
      'SCHEDULER_PROGRESS_V2 已启用但调度器未注入 PG 账本端口：需要 SchedulerOptions.schedulerProgress = SchedulerProgressBridge（store: PgSchedulerProgressStore + scope）',
    );
  }
  const expired = bridge.store.listExpiredLeases(bridge.scope);
  return {
    scope: bridge.scope,
    expired: expired.map((snapshot) => ({
      jobId: snapshot.jobId,
      leaseEpoch: snapshot.leaseEpoch,
      leaseOwner: snapshot.leaseOwner,
      leaseExpiresAt: snapshot.leaseExpiresAt,
    })),
  };
}
