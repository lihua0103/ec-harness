/** EL-06 M7 恢复对账纯决策层（无 I/O）：把真实世界事实（launchId→run 持久映射、scope 归属、
 *  全局停/抽查保留/待决、真实 Run 状态与真实贡献数、错误分类）映射为恢复动作，供 bootstrap 的
 *  真实实现与单测共用，禁止把未知/受控/非本 scope 的作业擅自结算或误判死信。
 *  - 区分 run/launch：runId 直查命中；否则按持久幂等键（review/curation launchId）查真实 Run；
 *  - 查不到且非已知 job 前缀 → MISSING（瞬态）；已知 review/curation launch 前缀查无 Run → 永久失败；
 *  - scope：Run 的 tenant/project 与作业 scope 不一致 → PARKED SCOPE_MISMATCH（不接管、不退避）；
 *  - 全局停 / 抽查保留 / 待决 → PARKED（不计次、不派发、不进死信）；
 *  - UNKNOWN → PARKED UNKNOWN（不擅结算）；RUNNING 活动 → PARKED ACTIVE；
 *  - SUCCEEDED → 真实贡献数（实物 artifacts 计数；0 即降级）；FAILED/CANCELLED → 失败终态；
 *  - QUEUED → DISPATCH（调用方按真实 scope 派发一次）；
 *  - 错误分类：永久错误直接死信（PERMANENT_FAILURE），瞬态错误有界退避（TRANSIENT_FAILURE）。 */
import type { SchedulerScope } from '../pg/store/scheduler-progress.js';
import { trustedCaseBindingOfRun } from '../learning/trusted-case-binding.js';
import type { ReconcileRedispatchResult } from './progress-resume.js';

export const PERMANENT_RECOVERY_ERROR_CODES: readonly string[] = [
  'SCHEDULER_SCOPE_INVALID',
  'RECOVERY_SCOPE_MISMATCH',
  'RECOVERY_RUN_NOT_OWNED',
  'KNOWLEDGE_REVIEW_RUNNER_UNCONFIGURED',
  'KNOWLEDGE_CURATION_RUNNER_UNCONFIGURED',
  'RUN_NOT_FOUND',
  'KNOWLEDGE_REVIEW_SCOPE_MISMATCH',
  'KNOWLEDGE_CURATION_SCOPE_MISMATCH',
  'RECOVERY_DISPATCH_STATE_CHANGED',
  'RECOVERY_DISPATCH_NOT_ADVANCED',
];

export const KNOWN_LAUNCH_PREFIXES = ['kreview:', 'kcurate:'] as const;

export const isPermanentRecoveryError = (code: string | undefined): boolean =>
  typeof code === 'string' && PERMANENT_RECOVERY_ERROR_CODES.includes(code);

export const isKnownLaunchJob = (jobId: string): boolean =>
  KNOWN_LAUNCH_PREFIXES.some((prefix) => jobId.startsWith(prefix));

/** 持久映射所需的最小 Run 视图（结构兼容 RunRecord）。 */
export interface RecoveryRunView {
  readonly runId: string;
  readonly idempotencyKey?: string;
  readonly input?: unknown;
  readonly snapshot: { readonly state: string; readonly launchId?: string };
  readonly knowledge?: { readonly orgId?: string };
  readonly workspace?: { readonly projectId?: string };
  /** M12：真实 Run 顶层内部受信绑定（只经 trustedCaseBindingOfRun 校结构/摘要/冲突后使用）。 */
  readonly internalTrustedCaseBinding?: unknown;
  readonly artifacts?: readonly unknown[];
  readonly result?: { readonly artifacts?: readonly unknown[] } | null;
}

export interface RecoveryFacts {
  readonly jobId: string;
  readonly scope: SchedulerScope;
  readonly run?: RecoveryRunView;
  /** 按持久键（runId / 幂等键 / launchId）命中的真实 runId（缺省取 run.runId）。 */
  readonly resolvedRunId?: string;
  readonly globalStopActive?: boolean;
  readonly spotCheckHold?: boolean;
  readonly pendingDecision?: boolean;
  readonly runActive?: boolean;
}

/** 终态动作：真实终态才结算；贡献数来自真实 artifacts 计数（0 即降级由调用方 decideTerminalForContributions 决定）。 */
export type RecoveryAction =
  | { readonly kind: 'DISPATCH'; readonly runId: string; readonly scope: SchedulerScope }
  | { readonly kind: 'PARKED'; readonly reason: 'UNKNOWN' | 'GLOBAL_STOP' | 'SPOT_CHECK_HOLD' | 'PENDING_DECISION' | 'ACTIVE' | 'SCOPE_MISMATCH' }
  | { readonly kind: 'SETTLED'; readonly runId: string; readonly state: 'COMPLETED' | 'DEGRADED' | 'FAILED'; readonly contributions: number }
  | { readonly kind: 'PERMANENT_FAILURE'; readonly reasonCode: string }
  | { readonly kind: 'TRANSIENT_FAILURE'; readonly reasonCode: string };

/** 真实贡献数：只数真实落盘的 artifacts（snapshot/result 内可核对事实），无事实即 0（→ DEGRADED）。 */
export function realContributionsOfRun(run: RecoveryRunView): number {
  const nested = Array.isArray(run.result?.artifacts) ? run.result.artifacts.length : 0;
  const direct = Array.isArray(run.artifacts) ? run.artifacts.length : 0;
  return Math.max(nested, direct);
}

/** 受信绑定读取状态：VALID=结构/摘要/冲突均通过；ABSENT=无绑定（普通/旧记录）；INVALID=在场但不可信。 */
type TrustedScopeState =
  | { readonly kind: 'VALID'; readonly scope: SchedulerScope }
  | { readonly kind: 'ABSENT' }
  | { readonly kind: 'INVALID' };

function trustedScopeStateOf(run: RecoveryRunView): TrustedScopeState {
  if (run.internalTrustedCaseBinding === undefined) return { kind: 'ABSENT' };
  const binding = trustedCaseBindingOfRun(run);
  if (binding === undefined) return { kind: 'INVALID' };
  return { kind: 'VALID', scope: { tenantId: binding.orgId, projectId: binding.projectId } };
}

const legacyScopeOf = (run: RecoveryRunView): SchedulerScope | undefined => {
  const tenantId = typeof run.knowledge?.orgId === 'string' ? run.knowledge.orgId.trim() : '';
  const projectId = typeof run.workspace?.projectId === 'string' ? run.workspace.projectId.trim() : '';
  if (tenantId === '' || projectId === '') return undefined;
  return { tenantId, projectId };
};

/** Run 的可信归属 scope：受信绑定通过结构/摘要/冲突核对时以绑定为准；绑定在场但不可信时不回退
 *  （fail-closed）；无绑定的普通 Run 沿用 knowledge/workspace（普通任务不误伤）。 */
export function runScopeOf(run: RecoveryRunView): SchedulerScope | undefined {
  const trusted = trustedScopeStateOf(run);
  if (trusted.kind === 'VALID') return trusted.scope;
  if (trusted.kind === 'INVALID') return undefined;
  return legacyScopeOf(run);
}

/** scope 归属核对：requireTrusted=true（受管 review/curation 作业）时只认通过核对的可信绑定，
 *  旧记录无绑定/摘要不符/冲突一律不匹配（明确隔离，不信 knowledge/workspace 或自报）。 */
export const scopeMatches = (run: RecoveryRunView, scope: SchedulerScope, requireTrusted = false): boolean => {
  const tenantId = scope.tenantId.trim();
  const projectId = scope.projectId.trim();
  if (requireTrusted) {
    const trusted = trustedScopeStateOf(run);
    return trusted.kind === 'VALID' && trusted.scope.tenantId === tenantId && trusted.scope.projectId === projectId;
  }
  const actual = runScopeOf(run);
  return actual !== undefined && actual.tenantId === tenantId && actual.projectId === projectId;
};

/** 核心决策：不擅自结算 UNKNOWN、不误派受控/非本 scope 作业、不把缺失可重试前缀误判死信。 */
export function resolveRecoveryAction(facts: RecoveryFacts): RecoveryAction {
  const run = facts.run;
  if (run === undefined) {
    return isKnownLaunchJob(facts.jobId)
      ? { kind: 'PERMANENT_FAILURE', reasonCode: 'RECOVERY_RUN_NOT_FOUND' }
      : { kind: 'TRANSIENT_FAILURE', reasonCode: 'RECOVERY_RUN_MISSING' };
  }
  if (facts.globalStopActive === true) return { kind: 'PARKED', reason: 'GLOBAL_STOP' };
  if (facts.spotCheckHold === true) return { kind: 'PARKED', reason: 'SPOT_CHECK_HOLD' };
  if (facts.pendingDecision === true) return { kind: 'PARKED', reason: 'PENDING_DECISION' };
  const state = run.snapshot.state;
  if (state === 'UNKNOWN') return { kind: 'PARKED', reason: 'UNKNOWN' };
  if (state === 'RUNNING' || state === 'STARTING' || facts.runActive === true) {
    return { kind: 'PARKED', reason: 'ACTIVE' };
  }
  // 受管 review/curation 作业（已知 launch 前缀）只认受信绑定：旧记录无绑定/摘要不符/冲突
  // 一律 PARK SCOPE_MISMATCH 明确隔离，不派发、不结算、不重复创建；普通 job 沿用既有 scope。
  if (!scopeMatches(run, facts.scope, isKnownLaunchJob(facts.jobId))) {
    return { kind: 'PARKED', reason: 'SCOPE_MISMATCH' };
  }
  const runId = facts.resolvedRunId ?? run.runId;
  if (state === 'SUCCEEDED') {
    const contributions = realContributionsOfRun(run);
    return { kind: 'SETTLED', runId, state: contributions > 0 ? 'COMPLETED' : 'DEGRADED', contributions };
  }
  if (state === 'FAILED' || state === 'CANCELLED') {
    return { kind: 'SETTLED', runId, state: 'FAILED', contributions: 0 };
  }
  if (state === 'QUEUED') return { kind: 'DISPATCH', runId, scope: { ...facts.scope } };
  return { kind: 'TRANSIENT_FAILURE', reasonCode: `RECOVERY_RUN_STATE_${state}` };
}

/** 把恢复动作转成恢复消费端的对账结果（PARK 与瞬态/永久失败分开）。 */
export function toReconcileResult(action: RecoveryAction): ReconcileRedispatchResult {
  switch (action.kind) {
    case 'DISPATCH': return { kind: 'DISPATCHED' };
    case 'PARKED': return { kind: 'PARKED', reason: action.reason };
    case 'SETTLED':
      return action.state === 'FAILED'
        ? { kind: 'RUN_FAILED' }
        : { kind: 'RUN_SUCCEEDED', contributions: action.contributions };
    case 'PERMANENT_FAILURE': return { kind: 'PERMANENT_FAILURE', reasonCode: action.reasonCode };
    case 'TRANSIENT_FAILURE': return { kind: 'MISSING' };
  }
}

/** 错误分类收敛：永久错误 → PERMANENT_FAILURE；其余一律瞬态（有界退避）。 */
export function classifyReconcileError(error: unknown): ReconcileRedispatchResult {
  const code = typeof (error as { code?: unknown })?.code === 'string' ? String((error as { code: string }).code) : undefined;
  if (isPermanentRecoveryError(code)) return { kind: 'PERMANENT_FAILURE', reasonCode: code as string };
  return { kind: 'MISSING' };
}
