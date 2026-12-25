/** EL-06 M7 受管 child-process 模式的控制进程进度接续（进度只留在控制进程，绝不把会话/活对象
 *  传进子进程或写进 job 文件）：
 *  - 围绕真实 child 生命周期：spawn 确认后开一次会话（registerJob→claimLease→beginAttempt，
 *    幂等键=launchId，不重复建记录）；子进程存活期间由控制进程心跳保活（只续租、不推进进展）；
 *  - 进展只来自真实可验证变化（活动计数/产物摘要），无变化不上报；
 *  - 心跳 CAS 失败（纪元失效被接管）→ 立即标记租约丢失并回调 onLeaseLost 中止子进程，终态不再写；
 *  - 子进程退出只结算一次（幂等）：成功且有产物贡献→COMPLETED；成功但零贡献→DEGRADED（不计满足）；
 *    失败/取消→FAILED（abandon，由既有作业退避续派，不双写调度）；
 *  - 开关关闭：no-op（零写）。 */
import { schedulerProgressV2Enabled } from './progress-lease.js';
import type { JobProgressSession } from './progress-dispatch.js';
import { createJobProgressSession } from './progress-dispatch.js';

export interface ChildProgressOptions {
  env?: Readonly<Record<string, string | undefined>>;
  jobId: string;
  attemptKey: string;
  owner: string;
  session?: JobProgressSession;
  bridge?: Parameters<typeof createJobProgressSession>[0]['bridge'];
  scope?: Parameters<typeof createJobProgressSession>[0]['scope'];
  /** 心跳 CAS 失败（租约被接管）时回调：调用方应立即中止真实子进程。 */
  onLeaseLost?: (error: unknown) => void;
}

export interface ChildProgressLifecycle {
  readonly enabled: boolean;
  readonly jobId: string;
  readonly attemptKey: string;
  readonly leaseEpoch?: number;
  /** 控制进程心跳一拍（只表示存活；CAS 失败触发 onLeaseLost 并标记）。 */
  heartbeat(): boolean;
  /** 真实通知/活动计数：仅当活动数变化才上报可验证进展（返回是否推进）。 */
  onActivity(notification?: unknown): boolean;
  /** 子进程真实退出：只结算一次；ok 且贡献>0 → COMPLETED，ok 且贡献=0 → DEGRADED，否则 FAILED。 */
  onExit(input: { ok: boolean; contributions: number; artifactDigest?: string }): void;
  /** 释放定时器等资源（不写账本）。 */
  dispose(): void;
  readonly settled: boolean;
  readonly leaseLost: boolean;
  readonly activityCount: number;
}

export function createChildProgressLifecycle(options: ChildProgressOptions): ChildProgressLifecycle {
  const enabled = options.env === undefined ? true : schedulerProgressV2Enabled(options.env);
  if (!enabled) {
    return {
      enabled: false, jobId: options.jobId, attemptKey: options.attemptKey,
      heartbeat: () => false, onActivity: () => false, onExit: () => undefined, dispose: () => undefined,
      settled: true, leaseLost: false, activityCount: 0,
    };
  }
  const session = options.session ?? createJobProgressSession({
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.bridge !== undefined ? { bridge: options.bridge } : {}),
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
    jobId: options.jobId,
    attemptKey: options.attemptKey,
    owner: options.owner,
  });
  let settled = false;
  let leaseLost = false;
  let activityCount = 0;
  return {
    enabled: session.enabled,
    jobId: options.jobId,
    attemptKey: options.attemptKey,
    ...(session.leaseEpoch !== undefined ? { leaseEpoch: session.leaseEpoch } : {}),
    get settled() { return settled; },
    get leaseLost() { return leaseLost; },
    get activityCount() { return activityCount; },
    heartbeat(): boolean {
      if (settled || leaseLost || !session.enabled) return false;
      try {
        session.heartbeat();
        return true;
      } catch (error) {
        // 租约纪元 CAS 失败：停止伪续租并通知调用方中止真实子进程。
        leaseLost = true;
        try { options.onLeaseLost?.(error); } catch { /* 回调异常不掩盖租约丢失事实 */ }
        return false;
      }
    },
    onActivity(notification?: unknown): boolean {
      if (settled || leaseLost || !session.enabled) return false;
      // M8b（CR14）：纯心跳/保活/状态通知不是有效进展，不得推进 progress（只有真实工具/消息/产物活动才算）。
      const method = typeof (notification as { method?: unknown } | undefined)?.method === 'string'
        ? String((notification as { method: string }).method)
        : '';
      if (method === '' || /heartbeat|keepalive|keep-alive|ping|status|lifecycle/i.test(method)) return false;
      activityCount += 1;
      try {
        // 只上报可验证变化（贡献计数=真实活动计数；不变时 progress 返回 false 不推进）。
        return session.progress({ contributionCount: activityCount });
      } catch {
        return false;
      }
    },
    onExit(input): void {
      if (settled || leaseLost || !session.enabled) { settled = true; return; }
      settled = true;
      try {
        if (!input.ok) {
          session.abandon('CHILD_WORKER_FAILED');
          return;
        }
        const contributions = Number.isSafeInteger(input.contributions) && input.contributions >= 0 ? input.contributions : 0;
        // succeed(0) → DEGRADED（无贡献不计满足）；有产物摘要时先上报一次可验证进展。
        if (input.artifactDigest !== undefined) {
          try { session.progress({ artifactDigest: input.artifactDigest, contributionCount: contributions }); } catch { /* 终态仍按 CAS 结算 */ }
        }
        session.succeed(contributions);
      } catch {
        // 终态 CAS 被拒（迟到/纪要不符）：不重试、不伪造完成。
        leaseLost = true;
      }
    },
    dispose(): void { /* 调用方负责清除定时器；本对象不持有定时器 */ },
  };
}

/** 控制进程心跳间隔：取租约 TTL 的 1/3（下限 1s）。 */
export const childProgressHeartbeatMs = (leaseTtlMs: number | undefined): number =>
  Math.max(1_000, Math.floor((leaseTtlMs ?? 30_000) / 3));
