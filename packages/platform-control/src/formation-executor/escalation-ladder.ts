/** 分歧裁决阶梯（escalation-ladder）：把架构 §4.7 的「发现级别 / 谁处理 / 轮次上限 / 兜底」
 *  四要素落成纯数据与纯函数。模块只做判定，不接存储、不写库、不调运行时：给定级别与已用轮次，
 *  返回继续重试还是转入兜底。接线到运行链还需要发现级别与结构化发现的回流通道，当前尚未接线。 */

/** 发现级别的封闭枚举，顺序与架构表的五级一致。 */
export type FindingLevel =
  | 'blocking'
  | 'important'
  | 'contributor-conflict'
  | 'producer-reviewer-deadlock'
  | 'business-ruling';

/** 处理者的封闭枚举：谁接手该级别。 */
export type EscalationHandler =
  | 'producer-self-fix'
  | 'data-manager'
  | 'data-manager-or-a1'
  | 'cross-model-arbitration'
  | 'incumbent-role';

/** 兜底方式的封闭枚举：轮次用尽后的处置。 */
export type EscalationFallback =
  | 'mark-not-qc-passed'
  | 'adopt-conservative'
  | 'both-opinions-in-package'
  | 'a1-package-with-both-evidence'
  | 'a1-package-timeout-per-wait-policy';

/** 一条级别规则：处理者、轮次上限与兜底。 */
export interface EscalationRule {
  readonly level: FindingLevel;
  readonly handler: EscalationHandler;
  /** 轮次上限；null 表示无上限（业务裁定）。 */
  readonly roundLimit: number | null;
  readonly fallback: EscalationFallback;
}

/** 五级规则表：顺序与架构表一致，轮次上限依次为 2 / 2 / 1 / 1 / null。 */
export const ESCALATION_LADDER: readonly EscalationRule[] = Object.freeze([
  Object.freeze({
    level: 'blocking',
    handler: 'producer-self-fix',
    roundLimit: 2,
    fallback: 'mark-not-qc-passed',
  }),
  Object.freeze({
    level: 'important',
    handler: 'data-manager',
    roundLimit: 2,
    fallback: 'adopt-conservative',
  }),
  Object.freeze({
    level: 'contributor-conflict',
    handler: 'data-manager-or-a1',
    roundLimit: 1,
    fallback: 'both-opinions-in-package',
  }),
  Object.freeze({
    level: 'producer-reviewer-deadlock',
    handler: 'cross-model-arbitration',
    roundLimit: 1,
    fallback: 'a1-package-with-both-evidence',
  }),
  Object.freeze({
    level: 'business-ruling',
    handler: 'incumbent-role',
    roundLimit: null,
    fallback: 'a1-package-timeout-per-wait-policy',
  }),
] as const);

/** 一轮判定的结果：已用轮次、上限、是否用尽与下一步动作。 */
export interface RoundDecision {
  readonly level: FindingLevel;
  readonly attempts: number;
  readonly roundLimit: number | null;
  readonly exhausted: boolean;
  readonly action: 'retry' | 'fallback';
}

/** 用途：按级别文本取规则。
 *  参数：level 为级别文本。
 *  返回：命中规则；未知级别返回 undefined。 */
export function ruleOf(level: string): EscalationRule | undefined {
  return ESCALATION_LADDER.find((rule) => rule.level === level);
}

/** 用途：按级别文本取轮次上限。
 *  参数：level 为级别文本。
 *  返回：上限数值；无上限为 null；未知级别返回 undefined。 */
export function roundLimitOf(level: string): number | null | undefined {
  return ruleOf(level)?.roundLimit;
}

/** 用途：按级别文本取兜底方式。
 *  参数：level 为级别文本。
 *  返回：兜底方式；未知级别返回 undefined。 */
export function fallbackOf(level: string): EscalationFallback | undefined {
  return ruleOf(level)?.fallback;
}

/** 用途：判定当前轮次是否已用尽上限。
 *  参数：level 为级别文本，attempts 为已用轮次。
 *  返回：判定结果；未知级别或 attempts 不是非负整数时返回 undefined。 */
export function decideRound(level: string, attempts: number): RoundDecision | undefined {
  if (!Number.isInteger(attempts) || attempts < 0) return undefined;
  const rule = ruleOf(level);
  if (rule === undefined) return undefined;
  const exhausted = rule.roundLimit !== null && attempts >= rule.roundLimit;
  return {
    level: rule.level,
    attempts,
    roundLimit: rule.roundLimit,
    exhausted,
    action: exhausted ? 'fallback' : 'retry',
  };
}
