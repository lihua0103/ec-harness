/** EL-06 M3 生产注入装配：给定真实 PgConnection 与真实部署 tenant/project，构造
 *  SchedulerProgressBridge（PgSchedulerProgressStore + PgSchedulerDeadLetterLedger + scope），
 *  供 WorkerConfig / learning job ports / SchedulerOptions 注入；不得用固定项目覆盖不同 run
 *  （每个 run 的可信 scope 来自 Run 记录自身的 knowledge.orgId + workspace.projectId，缺则回落
 *  部署注入的 bridge.scope，两者都缺显式阻断）。
 *  - 开关 SCHEDULER_PROGRESS_V2 关闭（默认）：resolveSchedulerProgressWiring 返回 undefined，
 *    生产不写任何账本，旧路径保留；
 *  - 启用：缺真实 PG 连接或真实 scope 显式抛 SCHEDULER_PROGRESS_NOT_WIRED / SCHEDULER_SCOPE_INVALID；
 *  - 过期恢复为真实接管（清持有者 + 纪元 +1 + 接管计数 +1 + 返回未完成尝试业务幂等键），
 *    不是只读扫表；绝不自动重放死信（死信仅限注入的 authorize 校验器确认真实审批后人工重放）。 */
import type { PgConnection } from '../pg/pg-connection.js';
import {
  PgSchedulerDeadLetterLedger,
  PgSchedulerProgressStore,
  type RecoveryIsolationSink,
  type SchedulerScope,
} from '../pg/store/scheduler-progress.js';
import { schedulerProgressV2Enabled } from './progress-lease.js';
import type { SchedulerProgressBridge } from './progress-dispatch.js';
import { assertProgressRecoveryStore, createProgressRecoveryRunner } from './progress-recovery-store.js';
import type {
  ProgressResumeSummary,
  RecoverableProgressStore,
  ReconcileRedispatchResult,
} from './progress-resume.js';
import { PlatformError } from '../registry.js';

/** 生产注入件三件套：bridge 传给 WorkerConfig.schedulerProgress / job ports.schedulerProgress /
 *  SchedulerOptions.schedulerProgress；store/ledger/scope 供装配与核对。 */
export interface SchedulerProgressWiring {
  readonly bridge: SchedulerProgressBridge;
  readonly store: PgSchedulerProgressStore;
  readonly ledger: PgSchedulerDeadLetterLedger;
  readonly scope: SchedulerScope;
}

const requireScopeText = (scope: SchedulerScope | undefined): SchedulerScope => {
  const tenantId = typeof scope?.tenantId === 'string' ? scope.tenantId.trim() : '';
  const projectId = typeof scope?.projectId === 'string' ? scope.projectId.trim() : '';
  if (tenantId === '' || projectId === '') {
    throw new PlatformError(
      'SCHEDULER_SCOPE_INVALID',
      `需要真实部署 tenant/project（不得用固定项目覆盖不同 run）：tenant=${tenantId || '(空)'} project=${projectId || '(空)'}`,
    );
  }
  return { tenantId, projectId };
};

/** 由真实 PG 连接 + 真实部署 scope 构造生产注入件（bootstrap 装配点调用）。 */
export function createSchedulerProgressWiring(input: {
  conn: PgConnection;
  scope: SchedulerScope;
  maxAttempts?: number;
  leaseTtlMs?: number;
  now?: () => number;
}): SchedulerProgressWiring {
  const scope = requireScopeText(input.scope);
  const options = input.now !== undefined ? { now: input.now } : {};
  const store = new PgSchedulerProgressStore(input.conn, options);
  const ledger = new PgSchedulerDeadLetterLedger(input.conn, options);
  const bridge: SchedulerProgressBridge = {
    store,
    ledger,
    scope,
    ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
    ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
  };
  return { bridge, store, ledger, scope };
}

/** 开关解析：V2 关闭返回 undefined（旧路径，无新写）；开启且连接/scope 缺失显式阻断。 */
export function resolveSchedulerProgressWiring(
  env: Readonly<Record<string, string | undefined>>,
  input: {
    conn?: PgConnection;
    scope?: SchedulerScope;
    maxAttempts?: number;
    leaseTtlMs?: number;
    now?: () => number;
  },
): SchedulerProgressWiring | undefined {
  if (!schedulerProgressV2Enabled(env)) return undefined;
  if (input.conn === undefined) {
    throw new PlatformError(
      'SCHEDULER_PROGRESS_NOT_WIRED',
      'SCHEDULER_PROGRESS_V2 已启用但生产装配未提供真实 PG 连接：bootstrap 需传 createSchedulerProgressWiring({ conn: PgConnection, scope: {tenantId, projectId} })',
    );
  }
  if (input.scope === undefined) {
    throw new PlatformError(
      'SCHEDULER_SCOPE_INVALID',
      'SCHEDULER_PROGRESS_V2 已启用但生产装配未提供真实部署 scope（tenantId/projectId）',
    );
  }
  return createSchedulerProgressWiring({
    conn: input.conn,
    scope: input.scope,
    ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
    ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
}

/** 已回收租约一条：fromEpoch → newEpoch（旧持有者迟到写在任何新副作用前被纪元 CAS 拒），
 *  unfinishedAttemptKey 为可续跑尝试的业务幂等键（同键 beginAttempt 复用不重复建记录）。 */
export interface ReclaimedProgressLease {
  readonly jobId: string;
  readonly fromEpoch: number;
  readonly newEpoch: number;
  readonly unfinishedAttemptKey: string | null;
}

/** 调度拍真实恢复动作：调用 store.reclaimExpiredLeases 执行接管（写），不是只读扫表；
 *  缺端口且 V2 启用时显式阻断（SCHEDULER_PROGRESS_NOT_WIRED）；绝不放行死信。
 *  EL06i：显式透传隔离 sink——持锁后核谱系冲突的坏 job 零写跳过并经 sink 带 jobId 可追踪
 *  （沿用 RecoveryIsolationRecord 脱敏字段）；非谱系冲突异常原样回滚上抛，不在此吞掉。 */
export function reclaimExpiredProgressLeases(
  bridge: SchedulerProgressBridge | undefined,
  onIsolation?: RecoveryIsolationSink,
): { readonly scope: SchedulerScope; readonly reclaimed: readonly ReclaimedProgressLease[] } {
  if (bridge === undefined) {
    throw new PlatformError(
      'SCHEDULER_PROGRESS_NOT_WIRED',
      'SCHEDULER_PROGRESS_V2 已启用但调度器未注入 PG 账本端口：需要 SchedulerOptions.schedulerProgress = createSchedulerProgressWiring(...).bridge（store: PgSchedulerProgressStore + scope）',
    );
  }
  const reclaimed = bridge.store.reclaimExpiredLeases(bridge.scope, onIsolation);
  return { scope: bridge.scope, reclaimed };
}

/** 同键续派一次：用回收返回的未完成尝试业务幂等键在新纪元 claim + beginAttempt（尝试复用，
 *  不重复建记录、不双发）；重复调用在有效租约期内抛 LEASE_ACTIVE（只续派一次）。 */
export interface ResumedProgressJob {
  readonly jobId: string;
  readonly owner: string;
  readonly leaseEpoch: number;
  readonly takeover: boolean;
  readonly reusedAttempt: boolean;
  readonly attemptKey: string;
}

export function resumeReclaimedJob(
  bridge: SchedulerProgressBridge,
  reclaimed: ReclaimedProgressLease,
  owner: string,
): ResumedProgressJob {
  if (typeof owner !== 'string' || owner.trim() === '') {
    throw new PlatformError('SCHEDULER_INPUT_INVALID', 'resume owner 必须为非空真实标识');
  }
  const attemptKey = reclaimed.unfinishedAttemptKey ?? `resume:${reclaimed.jobId}`;
  const grant = bridge.store.claimLease(bridge.scope, reclaimed.jobId, { owner, ttlMs: bridge.leaseTtlMs ?? 30_000 });
  const attempt = bridge.store.beginAttempt(bridge.scope, reclaimed.jobId, {
    leaseEpoch: grant.leaseEpoch,
    owner,
    idempotencyKey: attemptKey,
  });
  return {
    jobId: reclaimed.jobId,
    owner,
    leaseEpoch: grant.leaseEpoch,
    takeover: grant.takeover,
    reusedAttempt: attempt.reused,
    attemptKey,
  };
}

/** EL-06 M6 恢复消费装配（供 M7 调用端使用）：
 *  - 开关 SCHEDULER_PROGRESS_V2 关闭（默认）→ 返回 undefined（旧路径零查询零写入）；
 *  - 开启但缺恢复端口 → 显式抛 SCHEDULER_PROGRESS_NOT_WIRED（fail-closed）；
 *  - 开启且端口齐全 → 返回 { store, recoverOnce }：recoverOnce 按可见 scope 先回收过期租约
 *    再持久 CAS 认领消费（见 progress-recovery-store.ts / progress-resume.ts）。 */
export interface ProgressRecoveryWiring {
  readonly store: RecoverableProgressStore;
  readonly recoverOnce: (
    reconcileAndRedispatch: (input: { scope: SchedulerScope; jobId: string }) => Promise<ReconcileRedispatchResult>,
  ) => Promise<ProgressResumeSummary>;
}

export function resolveProgressRecoveryWiring(
  env: Readonly<Record<string, string | undefined>>,
  input: {
    store?: RecoverableProgressStore;
    owner?: string;
    maxAttempts?: number;
    leaseTtlMs?: number;
    limitPerScope?: number;
  },
): ProgressRecoveryWiring | undefined {
  if (!schedulerProgressV2Enabled(env)) return undefined;
  if (input.store === undefined) {
    throw new PlatformError(
      'SCHEDULER_PROGRESS_NOT_WIRED',
      'SCHEDULER_PROGRESS_V2 已启用但恢复消费未提供 store：需要 createSchedulerProgressWiring(...).store（PgSchedulerProgressStore）或同形 RecoverableProgressStore',
    );
  }
  const store = input.store;
  assertProgressRecoveryStore(store);
  return {
    store,
    recoverOnce: (reconcileAndRedispatch) => createProgressRecoveryRunner({
      store,
      reconcileAndRedispatch,
      env,
      ...(input.owner === undefined ? {} : { owner: input.owner }),
      ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
      ...(input.leaseTtlMs === undefined ? {} : { leaseTtlMs: input.leaseTtlMs }),
      ...(input.limitPerScope === undefined ? {} : { limitPerScope: input.limitPerScope }),
    }).recoverOnce(),
  };
}
