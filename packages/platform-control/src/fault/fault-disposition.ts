/** 异常处置决策器（FAL-05）：步骤失败后的三分支决策与等待点超时判定，全部为纯函数，
 *  不读存储、不碰时钟（时间由调用方传入）。
 *  FAL-05 原文：「重试一次；仍失败按可降级角色表处理；独立复核失败则候选不放行」。
 *  本文件把「重试一次」与 formation-mapping 的 degradable 列、escalation-ladder 的
 *  fallback='mark-not-qc-passed' 串成一条判定链。 */

/** 失败后的处置动作：再试一次、降级到补位角色、或标记未过 QC。 */
export type StepFailureAction = 'retry' | 'degrade' | 'mark-not-qc-passed';

/** 一次失败判定的入参：已用尝试次数、步骤号、失败角色与降级表（步骤号→补位角色号）。 */
export interface StepFailureInput {
  /** 该步骤已完成的尝试次数；第一次失败后为 1，尚未尝试为 0。 */
  attempts: number;
  stepId: string;
  failedRole: string;
  /** 可降级角色表；缺省视为无补位角色。 */
  degradableMap?: Readonly<Record<string, string>>;
}

/** 判定结果：动作 + 降级时的补位角色号；非降级分支不带 role。 */
export interface StepFailureDecision {
  readonly action: StepFailureAction;
  readonly role?: string;
}

/** 用途：按 FAL-05 决定步骤失败后的去向。
 *  规则：attempts < 1 → retry；attempts >= 1 且有降级角色 → degrade；否则 → mark-not-qc-passed。
 *  参数：input 见 StepFailureInput。
 *  返回：动作与（降级时的）补位角色号。 */
export function decideStepFailure(input: StepFailureInput): StepFailureDecision {
  const { attempts, stepId, degradableMap } = input;
  if (attempts < 1) return { action: 'retry' };
  const role = degradableMap?.[stepId];
  if (typeof role === 'string' && role !== '') return { action: 'degrade', role };
  return { action: 'mark-not-qc-passed' };
}

/** 用途：判定步骤是否已超出给定超时。
 *  规则：timeoutMs <= 0 视为无超时约束，返回 false；否则 now - startedAt >= timeoutMs 即超时。
 *  参数：startedAt 为步骤开始时刻的毫秒数，now 为当前毫秒数，timeoutMs 为超时阈值。
 *  返回：超时返回 true。 */
export function isStepTimedOut(startedAt: number, now: number, timeoutMs: number): boolean {
  if (!(timeoutMs > 0)) return false;
  return now - startedAt >= timeoutMs;
}

/** 等待点的一条出口定义：等待什么、超时多久、到期后由谁按什么方式打破。 */
export interface WaitExit {
  readonly waitPoint: string;
  readonly timeoutMs: number | null;
  readonly exit: string;
  readonly breakMechanism: string;
}

/** 已知等待点目录（FAL-01：任何等待有超时出口）。超时取自既有常量或业务的整数取值。 */
export const WAIT_EXITS: readonly WaitExit[] = Object.freeze([
  Object.freeze({
    waitPoint: 'run.decision-parked',
    timeoutMs: 15_000,
    exit: '超时后升级 A1 决定包或按决定包策略放行/终止',
    breakMechanism: 'decision-wait.DECISION_PARK_MS',
  }),
  Object.freeze({
    waitPoint: 'decision-package.pending',
    timeoutMs: 15_000,
    exit: '到期后按超时策略升级 A1 包',
    breakMechanism: 'decision-wait.DECISION_PARK_MS',
  }),
  Object.freeze({
    waitPoint: 'spot-check.hold',
    timeoutMs: null,
    exit: '样本裁决后整体解除挂起',
    breakMechanism: 'spot_check_holds.RELEASED',
  }),
  Object.freeze({
    waitPoint: 'escalation.business-ruling',
    timeoutMs: null,
    exit: '无轮次上限，按 wait-policy 的超时出口出包',
    breakMechanism: 'a1-package-timeout-per-wait-policy',
  }),
  Object.freeze({
    waitPoint: 'formation.step-attempt',
    timeoutMs: 60_000,
    exit: '超时判定后走 decideStepFailure 的三分支',
    breakMechanism: 'isStepTimedOut',
  }),
]);

/** 用途：按等待点名取出口定义。
 *  参数：waitPoint 为等待点名。
 *  返回：命中出口；未编目返回 undefined。 */
export function waitExitOf(waitPoint: string): WaitExit | undefined {
  return WAIT_EXITS.find((item) => item.waitPoint === waitPoint);
}
