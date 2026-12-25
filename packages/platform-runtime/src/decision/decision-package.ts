/** 决定包：把待决事项连同正反证据与可选方案打包到声明的岗位，覆盖构建校验、决定、撤回、到期处置。
 *  纯函数：不改入参、返回新对象；校验或状态不符抛 DecisionPackageError（带 code）；本文件不碰路由算法与存储。 */
import type { WaitPolicy } from './decision-routing.js';

/** 决定包的生命周期状态：PENDING 在第 0 级等待；ESCALATED 已升级到更高层级仍等待；后三个为终态。 */
export type DecisionPackageStatus = 'PENDING' | 'ESCALATED' | 'DECIDED' | 'EXPIRED' | 'WITHDRAWN';

/** 证据引用：ref 必须可定位（knowledge/artifact/run 三种前缀格式之一），label 为可选展示名。 */
export interface EvidenceRef { ref: string; label?: string }

/** 证据引用定位格式：knowledge:<id>@<正整数修订>、artifact:<字母数字摘要>、run:<runId>/<相对路径>。 */
export const EVIDENCE_REF_PATTERN = /^(?:knowledge:[^@\s]+@[1-9]\d*|artifact:[A-Za-z0-9]+|run:[^/\s]+\/\S+)$/;

/** 可选方案：id 为包内唯一标识，summary 为一句话说明。 */
export interface DecisionPackageOption { id: string; summary: string }

/** 人工分派记录：谁在何时因什么原因手工指定了处理人。 */
export interface ManualDispatch { actor: string; at: string; reason: string }

/** 路由对象：包当前所在岗位与层级、当前合格处理人、到各级的时间与人工分派记录。 */
export interface DecisionRoute {
  postId: string;
  level: number;
  assignees: string[];
  escalatedAt: string[];
  manualDispatch?: ManualDispatch;
}

/** 决定结果：谁在当时的层级、何时、以什么结论与备注定案。 */
export interface PackageDecision { outcome: 'approve' | 'reject'; actor: string; note: string; at: string; level: number }

/** 默认动作：打开决定包先看证据，不提供一键通过（AUT-04）。 */
export const DEFAULT_DECISION_ACTION = 'view-evidence' as const;
export type DecisionPackageDefaultAction = typeof DEFAULT_DECISION_ACTION;

/** 决定包本体：evidence 为正方证据，counterEvidence 为反方证据（缺反方证据不能提交）。 */
export interface DecisionPackage {
  packageId: string;
  subject: string;
  scenarioId: string;
  evidence: EvidenceRef[];
  options: DecisionPackageOption[];
  recommendation: string;
  counterEvidence: EvidenceRef[];
  rejectedOptions: string[];
  validUntil: string;
  waitPolicy: WaitPolicy;
  status: DecisionPackageStatus;
  routing: DecisionRoute;
  /** 七要素之一：默认动作固定为查看证据。 */
  defaultAction: DecisionPackageDefaultAction;
  createdAt: string;
  decision?: PackageDecision;
}

/** 构建入参：routing 只需声明岗位与第 0 级处理人，层级固定从 0 起步。 */
export interface BuildDecisionPackageInput {
  packageId: string;
  subject: string;
  scenarioId: string;
  evidence: readonly EvidenceRef[];
  options: readonly DecisionPackageOption[];
  recommendation: string;
  counterEvidence: readonly EvidenceRef[];
  rejectedOptions: readonly string[];
  validUntil: string;
  waitPolicy: WaitPolicy;
  routing: { postId: string; assignees: readonly string[] };
  createdAt: string;
}

/** 决定入参：结论、决定人、备注与决定时间。 */
export interface DecidePackageInput { outcome: 'approve' | 'reject'; actor: string; note: string; at: string }

/** 撤回入参：撤回人与撤回时间。 */
export interface WithdrawPackageInput { actor: string; at: string }

/** 到期处置结论：hold 对应扣住不发，reject 对应视为否决。 */
export type ExpiryDisposition = 'HELD_NOT_RELEASED' | 'REJECTED';

/** 决定包领域错误码全集：构建校验、状态流转与到期判断抛出的全部机器可读错误码。 */
export const DECISION_PACKAGE_ERROR_CODES = [
  'OPTIONS_EMPTY',
  'COUNTER_EVIDENCE_REQUIRED',
  'EVIDENCE_REF_INVALID',
  'RECOMMENDATION_NOT_OPTION',
  'REJECTED_OPTION_UNKNOWN',
  'VALIDITY_INVALID',
  'DECISION_WAIT_POLICY_INVALID',
  'DECISION_PACKAGE_EXPIRED',
  'DECISION_PACKAGE_CLOSED',
  'DECISION_ACTOR_NOT_ROUTED',
] as const;

/** 决定包领域错误码类型。 */
export type DecisionPackageErrorCode = (typeof DECISION_PACKAGE_ERROR_CODES)[number];

/** 决定包领域错误：code 为机器可读的错误码（如 OPTIONS_EMPTY），取自 DECISION_PACKAGE_ERROR_CODES。 */
export class DecisionPackageError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

/** 时间值归一：接受毫秒数或 ISO 时间字符串，统一返回毫秒时间戳；无法解析（NaN/非有限数）抛
 *  VALIDITY_INVALID 失败关闭，到期、超时与过渡映射到期的判断都走这里，避免字符串比较与单位混用。 */
export const toEpochMs = (value: number | string): number => {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw new DecisionPackageError('VALIDITY_INVALID', `无法解析的时间值: ${String(value)}`);
  return ms;
};

/** 包是否已到有效期：now 达到 validUntil 即视为到期（与到期处置同一比较口径）。 */
const reachedValidUntil = (pkg: DecisionPackage, now: number | string): boolean =>
  toEpochMs(now) >= toEpochMs(pkg.validUntil);

/** 逐条检查证据引用是否匹配可定位格式。 */
const evidenceRefsLocatable = (refs: readonly EvidenceRef[]): boolean =>
  refs.every((evidence) => EVIDENCE_REF_PATTERN.test(evidence.ref));

/** 等待策略是否合法：各级超时必须是有限正数秒，且至少声明一级；空数组、0、负数、NaN 与非有限数一律无效。 */
const waitPolicyValid = (policy: WaitPolicy): boolean =>
  policy.levelTimeoutSeconds.length > 0
  && policy.levelTimeoutSeconds.every((seconds) => typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0);

/** 构建决定包：按 OPTIONS_EMPTY → COUNTER_EVIDENCE_REQUIRED → EVIDENCE_REF_INVALID → RECOMMENDATION_NOT_OPTION →
 *  REJECTED_OPTION_UNKNOWN → VALIDITY_INVALID → DECISION_WAIT_POLICY_INVALID 顺序校验，失败即抛对应错误码；
 *  成功返回状态 PENDING、层级 0 的新包。 */
export function buildDecisionPackage(input: BuildDecisionPackageInput): DecisionPackage {
  if (input.options.length === 0) throw new DecisionPackageError('OPTIONS_EMPTY', '决定包至少要有一个可选方案');
  if (input.counterEvidence.length === 0) throw new DecisionPackageError('COUNTER_EVIDENCE_REQUIRED', '缺反方证据的决定包不能提交');
  if (!evidenceRefsLocatable(input.evidence) || !evidenceRefsLocatable(input.counterEvidence)) {
    throw new DecisionPackageError('EVIDENCE_REF_INVALID', '证据引用必须是 knowledge/artifact/run 可定位格式');
  }
  if (!input.options.some((option) => option.id === input.recommendation)) {
    throw new DecisionPackageError('RECOMMENDATION_NOT_OPTION', '推荐结论必须是可选方案之一');
  }
  if (input.rejectedOptions.some((rejected) => !input.options.some((option) => option.id === rejected))) {
    throw new DecisionPackageError('REJECTED_OPTION_UNKNOWN', '被否方案必须出现在可选方案里');
  }
  if (toEpochMs(input.validUntil) <= toEpochMs(input.createdAt)) {
    throw new DecisionPackageError('VALIDITY_INVALID', '有效期必须晚于创建时间');
  }
  if (!waitPolicyValid(input.waitPolicy)) {
    throw new DecisionPackageError('DECISION_WAIT_POLICY_INVALID', '各级等待超时必须是有限正数秒');
  }
  return {
    packageId: input.packageId,
    subject: input.subject,
    scenarioId: input.scenarioId,
    evidence: input.evidence.map((evidence) => ({ ...evidence })),
    options: input.options.map((option) => ({ ...option })),
    recommendation: input.recommendation,
    counterEvidence: input.counterEvidence.map((evidence) => ({ ...evidence })),
    rejectedOptions: [...input.rejectedOptions],
    validUntil: input.validUntil,
    waitPolicy: { levelTimeoutSeconds: [...input.waitPolicy.levelTimeoutSeconds], onExpiry: input.waitPolicy.onExpiry },
    status: 'PENDING',
    routing: {
      postId: input.routing.postId,
      level: 0,
      assignees: [...input.routing.assignees],
      escalatedAt: [input.createdAt],
    },
    defaultAction: DEFAULT_DECISION_ACTION,
    createdAt: input.createdAt,
  };
}

/** 就包作出决定：已到期（状态 EXPIRED 或操作时刻 at 已达 validUntil）抛 DECISION_PACKAGE_EXPIRED（到期绝不产生通过），
 *  其余非 PENDING/ESCALATED 抛 DECISION_PACKAGE_CLOSED，actor 不在当前路由处理人中抛 DECISION_ACTOR_NOT_ROUTED；
 *  成功返回 DECIDED 并写入决定。 */
export function decidePackage(pkg: DecisionPackage, input: DecidePackageInput): DecisionPackage {
  if (pkg.status === 'EXPIRED' || reachedValidUntil(pkg, input.at)) {
    throw new DecisionPackageError('DECISION_PACKAGE_EXPIRED', '已到期的决定包不能再决定');
  }
  if (pkg.status !== 'PENDING' && pkg.status !== 'ESCALATED') {
    throw new DecisionPackageError('DECISION_PACKAGE_CLOSED', '决定包已关闭，不能决定');
  }
  if (!pkg.routing.assignees.includes(input.actor)) {
    throw new DecisionPackageError('DECISION_ACTOR_NOT_ROUTED', '决定人不在当前路由处理人中');
  }
  return {
    ...pkg,
    status: 'DECIDED',
    decision: { outcome: input.outcome, actor: input.actor, note: input.note, at: input.at, level: pkg.routing.level },
  };
}

/** 撤回决定包：已到期（状态 EXPIRED 或操作时刻 at 已达 validUntil）抛 DECISION_PACKAGE_EXPIRED；其余仅 PENDING/ESCALATED
 *  可撤回（否则抛 DECISION_PACKAGE_CLOSED）；成功返回状态 WITHDRAWN 的新包。 */
export function withdrawPackage(pkg: DecisionPackage, input: WithdrawPackageInput): DecisionPackage {
  if (pkg.status === 'EXPIRED' || reachedValidUntil(pkg, input.at)) {
    throw new DecisionPackageError('DECISION_PACKAGE_EXPIRED', '已到期的决定包不能再撤回');
  }
  if (pkg.status !== 'PENDING' && pkg.status !== 'ESCALATED') {
    throw new DecisionPackageError('DECISION_PACKAGE_CLOSED', '决定包已关闭，不能撤回');
  }
  return { ...pkg, status: 'WITHDRAWN' };
}

/** 到期处置：仅 EXPIRED 状态按 waitPolicy.onExpiry 返回处置（hold → HELD_NOT_RELEASED，reject → REJECTED），其余返回 undefined。 */
export function expiryDisposition(pkg: DecisionPackage): ExpiryDisposition | undefined {
  if (pkg.status !== 'EXPIRED') return undefined;
  return pkg.waitPolicy.onExpiry === 'hold' ? 'HELD_NOT_RELEASED' : 'REJECTED';
}
