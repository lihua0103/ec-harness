/** 决定包裁决结果回写：把决定包的「批准 / 拒绝 / 到期」结论落到对应 Run 上。
 *
 *  批准 → 追加一条 run.create 的放行依据（basis 含 HUMAN_APPROVED 与包号，correlation_id 为包号），
 *  既有派发门按「最新一条未拒绝 run.create 的 basis 是否含 HUMAN_APPROVED」放行；拒绝或到期按
 *  等待策略 → 取消仍在 QUEUED 的 Run 并留操作审计（Run 已在执行中时只留一条执行中拒绝审计）。
 *  本模块只经注入端口读写，不持 PlatformStore、不碰 db、不读系统时钟（时刻由入参或 ports.now()
 *  给出）；重复通知不重复写依据、不重复取消。 */
import type { RunState, WaitPolicy } from '@ec-clinical/platform-runtime';
import type { DecisionAuditRecord } from '../decision-store.js';
import { PlatformError } from '../registry.js';

/** 决定包归属的最小视图：与决定包服务视图的同名字段对齐；runId 为空表示包没有对应 Run。 */
export interface DecisionOutcomePackage {
  packageId: string;
  runId?: string | null;
  workId?: string | null;
  scenarioId: string;
  /** 包当前所在路由层级；只进操作审计，不进放行依据。 */
  level: number;
}

/** 已裁决的包：decision 取决定包内核的结论、决定人与决定时刻（note 与 level 不参与回写）。 */
export interface DecidedOutcomePackage extends DecisionOutcomePackage {
  decision: { outcome: 'approve' | 'reject'; actor: string; at: string };
}

/** 到期的包：actor 可选，缺省记系统主体（到期由调度推进，没有人工主体）。 */
export interface ExpiredOutcomePackage extends DecisionOutcomePackage {
  actor?: string;
}

/** Run 的最小读口结果：状态、归属 Work 与快照修订号（取消要带 expectedRevision）。 */
export interface DecisionOutcomeRun {
  state: RunState;
  workId: string | null;
  revision: number;
}

/** 取消排队 Run 的入参；expectedRevision 取取消前读到的快照修订号，避免覆盖并发流转。 */
export interface DecisionOutcomeCancel {
  runId: string;
  reason: string;
  actor: string;
  at: string;
  expectedRevision: number;
}

/** 回写端口：Run 读口、决策审计写口与查重读口、取消写口、操作审计与时钟都由调用方注入。 */
export interface DecisionOutcomePorts {
  /** 按 Run 读状态；Run 不存在返回 undefined。只读。 */
  runOf(runId: string): DecisionOutcomeRun | undefined;
  /** 追加一条决策审计事实，返回库内分配的 sequence。副作用：插入一行。 */
  appendDecisionAudit(record: DecisionAuditRecord): number;
  /** 按包号查已写的放行依据（correlation_id = packageId、action = run.create 且 rejected = 0）；
   *  没有返回 undefined。被拒行不是放行依据，不得参与查重。只读。 */
  findApproval(packageId: string): { sequence: number } | undefined;
  /** 取消 Run；Run 已不在 QUEUED（或并发流转抢先）返回 false，成功返回 true。 */
  cancelRun(input: DecisionOutcomeCancel): boolean;
  /** 普通操作审计（audit_events），target 记 Run 号。副作用：插入一行。 */
  audit(actor: string, action: string, target: string, details: unknown): void;
  /** 可选：把多步写入包进同一事务；不提供时按写入顺序逐笔提交。 */
  transaction?<T>(action: () => T): T;
  /** 当前时刻（ISO 字符串）；到期回写没有入参时刻时用它。 */
  now(): string;
}

/** 回写入参：包对象 + 归属租户（缺省按单租户 'default'，只进操作审计，不进放行依据）。 */
interface OutcomeInput {
  tenantId?: string;
}

/** 回写结果：写了放行依据 / 取消了 Run / 什么都没做（可带 Run 当前状态）。 */
export type DecisionOutcomeResult =
  | { action: 'APPROVAL_RECORDED'; sequence: number }
  | { action: 'RUN_CANCELLED' }
  | { action: 'NONE'; runState?: RunState };

/** 放行依据写入的动作名：派发门回查的就是这个动作。 */
const APPROVAL_ACTION = 'run.create';

/** 放行依据里的固定码：派发门只认 basis 里出现 HUMAN_APPROVED。 */
export const HUMAN_APPROVED_CODE = 'HUMAN_APPROVED';

/** 到期包没有带主体时的系统主体。 */
export const DECISION_EXPIRY_ACTOR = 'system:decision-expiry';

/** 包号 → 放行依据里的关联码。 */
export const decisionPackageCode = (packageId: string): string => `DECISION_PACKAGE:${packageId}`;

/** 取消原因：包被拒。 */
export const DECISION_PACKAGE_REJECTED_REASON = 'DECISION_PACKAGE_REJECTED';

/** 取消原因：包到期且等待策略为 reject。 */
export const DECISION_EXPIRED_REASON = 'DECISION_EXPIRED';

/** 操作审计动作：写了放行依据。 */
export const APPROVAL_RECORDED_AUDIT = 'DECISION_PACKAGE_APPROVAL_RECORDED';

/** 操作审计动作：包被拒后取消 Run。 */
export const REJECTED_RUN_CANCELLED_AUDIT = 'DECISION_PACKAGE_REJECTED_RUN_CANCELLED';

/** 操作审计动作：包到期后取消 Run。 */
export const EXPIRED_RUN_CANCELLED_AUDIT = 'DECISION_EXPIRED_RUN_CANCELLED';

/** 操作审计动作：包被拒但 Run 已在执行中（不取消，只留一条拒绝事实）。 */
export const REJECTED_IN_FLIGHT_AUDIT = 'DECISION_REJECTED_IN_FLIGHT';

/** 单租户缺省租户号：入参与 ports 都没给时用它，避免审计里出现空租户。 */
const DEFAULT_TENANT_ID = 'default';

/** 包上的 runId 归一：缺省或空串视为没有对应 Run。 */
const runIdOf = (pkg: DecisionOutcomePackage): string | null =>
  pkg.runId === undefined || pkg.runId === null || pkg.runId === '' ? null : pkg.runId;

/** 操作审计的归属 Work：包上优先，缺省回退 Run 的归属。 */
const workIdOf = (pkg: DecisionOutcomePackage, run: DecisionOutcomeRun | undefined): string | undefined =>
  pkg.workId ?? run?.workId ?? undefined;

/** 批准：写一条放行依据。同一包已写过（按包号查重，只认 rejected=0 的行）直接返回 NONE，不写第二条。
 *  入参：ports、已裁决的包与归属租户；返回 APPROVAL_RECORDED（带 sequence）或 NONE。
 *  失败：端口异常原样抛出；端口给了 transaction 时两步写入同成同败，没有则按顺序逐笔提交。
 *  副作用：插入一条 decision_audit 与一条 audit_events。
 *  持久化：decision_audit（action=run.create、rejected=0、basis 为 JSON 数组字符串）。 */
const recordApproval = (
  ports: DecisionOutcomePorts,
  pkg: DecidedOutcomePackage,
  runId: string,
  tenantId: string,
): DecisionOutcomeResult => {
  if (ports.findApproval(pkg.packageId) !== undefined) return { action: 'NONE' };
  const workId = workIdOf(pkg, ports.runOf(runId));
  const write = (): DecisionOutcomeResult => {
    const sequence = ports.appendDecisionAudit({
      runId,
      ...(workId !== undefined ? { workId } : {}),
      action: APPROVAL_ACTION,
      scenarioId: pkg.scenarioId,
      autonomyLevel: 'A1',
      rejected: false,
      reason: HUMAN_APPROVED_CODE,
      basis: JSON.stringify([HUMAN_APPROVED_CODE, decisionPackageCode(pkg.packageId)]),
      correlationId: pkg.packageId,
      createdAt: pkg.decision.at,
    });
    ports.audit(pkg.decision.actor, APPROVAL_RECORDED_AUDIT, runId, {
      packageId: pkg.packageId,
      scenarioId: pkg.scenarioId,
      level: pkg.level,
      tenantId,
      sequence,
    });
    return { action: 'APPROVAL_RECORDED', sequence };
  };
  return ports.transaction === undefined ? write() : ports.transaction(write);
};

/** 执行中的状态集合：只有这两态算「拒绝发生在执行中」，终态与被取消不算。 */
const IN_FLIGHT_STATES: readonly RunState[] = ['STARTING', 'RUNNING'];

/** 取消仍在排队的 Run：先读状态，非 QUEUED 返回 NONE（带 runState）；Run 仍在执行中
 *  （STARTING/RUNNING）且调用方要求留痕时补一条「拒绝发生在执行中」的操作审计（不取消、不改状态）。
 *  cancelRun 返回 false（并发流转抢先）时重读状态再回 NONE。
 *  入参：ports、Run 号、取消原因、主体、时刻、操作审计动作与执行中留痕开关。
 *  返回：RUN_CANCELLED 或 NONE。
 *  失败：端口异常原样抛出。
 *  副作用：取消 Run，并插入一条 audit_events。
 *  持久化：Run 状态流转由 ports.cancelRun 负责，本模块只传原因与修订号。 */
const cancelQueued = (
  ports: DecisionOutcomePorts,
  input: {
    packageId: string;
    runId: string;
    reason: string;
    actor: string;
    at: string;
    auditAction: string;
    auditInFlight?: boolean;
    /** 归属租户，只进操作审计；缺省按单租户 'default'。 */
    tenantId?: string;
  },
): DecisionOutcomeResult => {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  const run = ports.runOf(input.runId);
  if (run === undefined || run.state !== 'QUEUED') {
    // 重复通知（Run 已取消/终态）不重复留痕：只有仍在执行的 Run 才补执行中拒绝审计。
    if (input.auditInFlight === true && run !== undefined && IN_FLIGHT_STATES.includes(run.state)) {
      ports.audit(input.actor, REJECTED_IN_FLIGHT_AUDIT, input.runId, {
        runId: input.runId,
        packageId: input.packageId,
        runState: run.state,
        tenantId,
      });
    }
    return { action: 'NONE', ...(run !== undefined ? { runState: run.state } : {}) };
  }
  const cancelled = ports.cancelRun({
    runId: input.runId,
    reason: input.reason,
    actor: input.actor,
    at: input.at,
    expectedRevision: run.revision,
  });
  if (!cancelled) {
    const latest = ports.runOf(input.runId);
    return { action: 'NONE', ...(latest !== undefined ? { runState: latest.state } : {}) };
  }
  ports.audit(input.actor, input.auditAction, input.runId, {
    packageId: input.packageId,
    reason: input.reason,
    tenantId,
  });
  return { action: 'RUN_CANCELLED' };
};

/** 决定包裁决回写：包没有 runId 时什么都不做；批准写放行依据（幂等），拒绝取消排队中的 Run；
 *  拒绝时 Run 已在执行中则不取消，只留一条执行中拒绝审计。
 *  入参：ports 与 { package, tenantId }，package.decision 取内核结论（outcome/actor/at）。
 *  返回：APPROVAL_RECORDED / RUN_CANCELLED / NONE（Run 已不在 QUEUED 时带 runState）。
 *  失败：端口异常原样抛出；拒绝路径上 Run 不在 QUEUED 不算失败。
 *  副作用：至多一条 decision_audit、一条 audit_events，或一次 Run 取消 + 一条 audit_events。
 *  持久化：decision_audit 只追加；取消的 Run 状态由 cancelRun 端口落库。 */
export function onPackageDecided(
  ports: DecisionOutcomePorts,
  input: { package: DecidedOutcomePackage } & OutcomeInput,
): DecisionOutcomeResult {
  const pkg = input.package;
  const runId = runIdOf(pkg);
  if (runId === null) return { action: 'NONE' };
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  if (pkg.decision.outcome === 'approve') return recordApproval(ports, pkg, runId, tenantId);
  return cancelQueued(ports, {
    packageId: pkg.packageId,
    runId,
    reason: DECISION_PACKAGE_REJECTED_REASON,
    actor: pkg.decision.actor,
    at: pkg.decision.at,
    auditAction: REJECTED_RUN_CANCELLED_AUDIT,
    auditInFlight: true,
  });
}

/** 决定包到期回写：等待策略 onExpiry='reject' 且 Run 仍在 QUEUED 时取消（原因 DECISION_EXPIRED），
 *  'hold' 或 Run 已离开队列时什么都不做。
 *  入参：ports 与 { package, waitPolicy }；actor 缺省记 DECISION_EXPIRY_ACTOR，时刻取 ports.now()。
 *  返回：RUN_CANCELLED 或 NONE（Run 已离开队列时带 runState）。
 *  失败：端口异常原样抛出；Run 不在 QUEUED 不算失败。
 *  副作用：至多一次 Run 取消 + 一条 audit_events；hold 时零写入。
 *  持久化：Run 状态由 cancelRun 端口落库，操作审计进 audit_events。 */
export function onPackageExpired(
  ports: DecisionOutcomePorts,
  input: { package: ExpiredOutcomePackage; waitPolicy: WaitPolicy } & OutcomeInput,
): DecisionOutcomeResult {
  const pkg = input.package;
  const runId = runIdOf(pkg);
  if (runId === null || input.waitPolicy.onExpiry !== 'reject') return { action: 'NONE' };
  return cancelQueued(ports, {
    packageId: pkg.packageId,
    runId,
    reason: DECISION_EXPIRED_REASON,
    actor: pkg.actor ?? DECISION_EXPIRY_ACTOR,
    at: ports.now(),
    auditAction: EXPIRED_RUN_CANCELLED_AUDIT,
    tenantId: input.tenantId ?? DEFAULT_TENANT_ID,
  });
}

/** 旧放行依据失效的六类语义（FAL-08 / R08）：取消、改派、来源新版、显式替换、改范围、强制失效。
 *  前两类沿用既有取消/改派路径，后四类对应输入变更；每类都写一条可检索的失效审计。 */
export type BasisInvalidationEvent =
  | 'CANCELLED'
  | 'REASSIGNED'
  | 'SOURCE_NEW_VERSION'
  | 'EXPLICIT_REPLACE'
  | 'SCOPE_CHANGE'
  | 'FORCE_INVALIDATE';

/** 失效事件 → 失效行 reason 码（冻结清单，清单外一律入参非法）。
 *  显式替换与改范围共用 EXPLICIT_REPLACEMENT（两者都建立新基线代次，旧签署同样作废）。 */
export const BASIS_INVALIDATION_REASON: Readonly<Record<BasisInvalidationEvent, string>> = {
  CANCELLED: 'SIGNATURE_INVALIDATED_CANCELLED',
  REASSIGNED: 'SIGNATURE_INVALIDATED_REASSIGNED',
  SOURCE_NEW_VERSION: 'SIGNATURE_INVALIDATED_SOURCE_NEW_VERSION',
  EXPLICIT_REPLACE: 'SIGNATURE_INVALIDATED_EXPLICIT_REPLACEMENT',
  SCOPE_CHANGE: 'SIGNATURE_INVALIDATED_EXPLICIT_REPLACEMENT',
  FORCE_INVALIDATE: 'SIGNATURE_INVALIDATED_FORCED',
};

/** 每个失效事件对应的操作审计动作名。 */
export const BASIS_INVALIDATION_AUDIT: Readonly<Record<BasisInvalidationEvent, string>> = {
  CANCELLED: 'RUN_BASIS_INVALIDATED_CANCELLED',
  REASSIGNED: 'RUN_BASIS_INVALIDATED_REASSIGNED',
  SOURCE_NEW_VERSION: 'RUN_BASIS_INVALIDATED_SOURCE_NEW_VERSION',
  EXPLICIT_REPLACE: 'RUN_BASIS_INVALIDATED_EXPLICIT_REPLACE',
  SCOPE_CHANGE: 'RUN_BASIS_INVALIDATED_SCOPE_CHANGE',
  FORCE_INVALIDATE: 'RUN_BASIS_INVALIDATED_FORCE_INVALIDATE',
};

/** 失效写入的入参：Run 与动作定位最新放行依据，事件决定 reason 码；其余字段只进 basis。 */
export interface BasisInvalidationInput {
  runId: string;
  action: string;
  event: BasisInvalidationEvent;
  actor: string;
  at: string;
  sourceRevision?: number;
  targetWorkId?: string;
  generation?: number;
  effectiveSequence?: number;
  correlationId?: string;
  tenantId?: string;
}

/** 失效端口：写失效行（返回 sequence，已失效返回 null）与操作审计。由调用方注入，本模块不碰 db。 */
export interface BasisInvalidationPorts {
  /** 追加失效行；最新一条已失效返回 null，没有可失效的依据时抛 DECISION_BASIS_NOT_FOUND。 */
  invalidateBasis(input: {
    runId: string;
    action: string;
    event: BasisInvalidationEvent;
    sourceRevision?: number;
    targetWorkId?: string;
    generation?: number;
    effectiveSequence?: number;
    actor: string;
    at: string;
    correlationId?: string;
  }): number | null;
  audit(actor: string, action: string, target: string, details: unknown): void;
}

/** 失效结果：写了失效行 / 先前已失效 / 被端口拒绝（带稳定码）。 */
export type BasisInvalidationResult =
  | { action: 'INVALIDATED'; sequence: number }
  | { action: 'ALREADY_INVALIDATED' }
  | { action: 'REJECTED'; code: string };

/** 校验事件是否在冻结清单内；清单外抛 DECISION_INVALIDATION_EVENT_UNKNOWN。 */
function assertEvent(event: string): BasisInvalidationEvent {
  if (!Object.prototype.hasOwnProperty.call(BASIS_INVALIDATION_REASON, event)) {
    throw new PlatformError('DECISION_INVALIDATION_EVENT_UNKNOWN', String(event));
  }
  return event as BasisInvalidationEvent;
}

/** 应用一条失效语义：写失效行（或如实返回已失效），并写一条操作审计。
 *  入参：ports 与失效入参；返回 INVALIDATED / ALREADY_INVALIDATED / REJECTED。
 *  失败：事件不在清单内抛 DECISION_INVALIDATION_EVENT_UNKNOWN；端口异常原样抛出。
 *  副作用：至多一条 decision_audit 与一条 audit_events。 */
export function onBasisInvalidated(
  ports: BasisInvalidationPorts,
  input: BasisInvalidationInput,
): BasisInvalidationResult {
  const event = assertEvent(input.event);
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  let sequence: number | null;
  try {
    sequence = ports.invalidateBasis({
      runId: input.runId,
      action: input.action,
      event,
      ...(input.sourceRevision !== undefined ? { sourceRevision: input.sourceRevision } : {}),
      ...(input.targetWorkId !== undefined ? { targetWorkId: input.targetWorkId } : {}),
      ...(input.generation !== undefined ? { generation: input.generation } : {}),
      ...(input.effectiveSequence !== undefined ? { effectiveSequence: input.effectiveSequence } : {}),
      actor: input.actor,
      at: input.at,
      ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
    });
  } catch (error) {
    if (error instanceof PlatformError) return { action: 'REJECTED', code: error.code };
    throw error;
  }
  const action = BASIS_INVALIDATION_AUDIT[event];
  if (sequence === null) {
    ports.audit(input.actor, action, input.runId, {
      action: input.action,
      event,
      reason: BASIS_INVALIDATION_REASON[event],
      alreadyInvalidated: true,
      tenantId,
    });
    return { action: 'ALREADY_INVALIDATED' };
  }
  ports.audit(input.actor, action, input.runId, {
    action: input.action,
    event,
    reason: BASIS_INVALIDATION_REASON[event],
    sequence,
    ...(input.sourceRevision !== undefined ? { sourceRevision: input.sourceRevision } : {}),
    ...(input.targetWorkId !== undefined ? { targetWorkId: input.targetWorkId } : {}),
    ...(input.generation !== undefined ? { generation: input.generation } : {}),
    ...(input.effectiveSequence !== undefined ? { effectiveSequence: input.effectiveSequence } : {}),
    tenantId,
  });
  return { action: 'INVALIDATED', sequence };
}
