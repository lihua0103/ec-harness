/** EL-06 M6 恢复消费端口的精确入口（供 M7 调用端装配；本模块不自行开启开关、不新增自动整理/
 *  自动学习触发）：
 *  - 开关 SCHEDULER_PROGRESS_V2 关闭（默认）：recoverOnce 直接返回零计数摘要，不调用 store
 *    任何方法（零查询、零写入）；
 *  - 启用：先校验 store 具备 M6 端口方法（缺即显式抛 SCHEDULER_PROGRESS_NOT_WIRED，fail-closed），
 *    再按可见作用域先回收过期租约、再持久 CAS 认领消费（败者不计次、park 不消耗次数、崩溃遗留
 *    认领租约到期后可被下一拍或 worker 接管）；
 *  - 端口形状 = scheduling/progress-resume.ts 的 RecoverableProgressStore；
 *    PgSchedulerProgressStore 结构满足。M7 调用方式：
 *      const runner = createProgressRecoveryRunner({ store, reconcileAndRedispatch, env });
 *      const summary = await runner.recoverOnce();
 *    或调度注入：SchedulerOptions.progressRecovery = { store, reconcileAndRedispatch }。 */
import { PlatformError } from '../registry.js';
import { schedulerProgressV2Enabled } from './progress-lease.js';
import {
  consumeRecoveredProgressJobs,
  type ProgressResumeSummary,
  type RecoverableProgressStore,
  type ReconcileRedispatchResult,
} from './progress-resume.js';
import type { RecoveryIsolationSink, SchedulerScope } from '../pg/store/scheduler-progress.js';

/** M6 恢复端口方法清单（运行时 fail-closed 校验；不信任鸭子类型缺方法）。 */
export const RECOVERABLE_PROGRESS_STORE_METHODS = [
  'listRecoverableScopes',
  'listRecoverableJobs',
  'claimRecoverableJob',
  'releaseRecoverableClaim',
  'reportTerminal',
  'deferRecoveredJob',
] as const;

/** 端口校验：缺任一必需方法即抛 SCHEDULER_PROGRESS_NOT_WIRED（列出缺失方法名）。 */
export function assertProgressRecoveryStore(store: unknown): asserts store is RecoverableProgressStore {
  const record = store as Record<string, unknown> | null | undefined;
  const missing = RECOVERABLE_PROGRESS_STORE_METHODS.filter((name) => typeof record?.[name] !== 'function');
  if (missing.length > 0) {
    throw new PlatformError(
      'SCHEDULER_PROGRESS_NOT_WIRED',
      `恢复端口缺方法：${missing.join(',')}（需 RecoverableProgressStore：PgSchedulerProgressStore 全量实例或同形测试替身；claim/release 为 M6 新增的持久 CAS 认领）`,
    );
  }
}

/** 终态/退避/归还回执摘要（零写摘要：开关关闭时原样返回）。 */
export const EMPTY_PROGRESS_RESUME_SUMMARY: ProgressResumeSummary = Object.freeze({
  scopes: 0, reclaimed: 0, considered: 0, claimLost: 0, dispatched: 0, skippedActive: 0,
  parked: 0, permanentFailures: 0, settled: 0, deferred: 0, deadLettered: 0, errors: 0,
  isolationErrors: 0, isolationRecords: Object.freeze([]), receipts: Object.freeze([]),
});

export interface ProgressRecoveryRunnerInput {
  store: RecoverableProgressStore;
  reconcileAndRedispatch: (input: { scope: SchedulerScope; jobId: string }) => Promise<ReconcileRedispatchResult>;
  env?: Readonly<Record<string, string | undefined>>;
  owner?: string;
  maxAttempts?: number;
  leaseTtlMs?: number;
  limitPerScope?: number;
}

export interface ProgressRecoveryRunner {
  /** 开关是否启用（关闭时为 false，recoverOnce 零调用零写）。 */
  readonly enabled: boolean;
  recoverOnce(): Promise<ProgressResumeSummary>;
}

/** 构造恢复 runner：开关关闭返回零写 runner；开启校验端口后按可见 scope 回收+CAS 认领消费。 */
export function createProgressRecoveryRunner(input: ProgressRecoveryRunnerInput): ProgressRecoveryRunner {
  const enabled = input.env === undefined ? true : schedulerProgressV2Enabled(input.env);
  if (!enabled) {
    return { enabled: false, recoverOnce: async () => EMPTY_PROGRESS_RESUME_SUMMARY };
  }
  assertProgressRecoveryStore(input.store);
  return {
    enabled: true,
    recoverOnce: async () => consumeRecoveredProgressJobs({
      store: input.store,
      reconcileAndRedispatch: input.reconcileAndRedispatch,
      ...(input.owner === undefined ? {} : { owner: input.owner }),
      ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
      ...(input.leaseTtlMs === undefined ? {} : { leaseTtlMs: input.leaseTtlMs }),
      ...(input.limitPerScope === undefined ? {} : { limitPerScope: input.limitPerScope }),
    }),
  };
}

/** 跨可见 scope 回收过期租约（M7 可在消费拍前单独调用；返回各 scope 回收明细）。 */
export function reclaimExpiredLeasesAcrossScopes(
  store: RecoverableProgressStore,
  onIsolation?: RecoveryIsolationSink,
): Array<{ readonly scope: SchedulerScope; readonly reclaimed: readonly unknown[] }> {
  assertProgressRecoveryStore(store);
  const results: Array<{ readonly scope: SchedulerScope; readonly reclaimed: readonly unknown[] }> = [];
  for (const scope of store.listRecoverableScopes(onIsolation)) {
    if (typeof store.reclaimExpiredLeases !== 'function') break;
    results.push({ scope, reclaimed: store.reclaimExpiredLeases(scope, onIsolation) });
  }
  return results;
}
