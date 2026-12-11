/** 岗位档位内核（ROL-07）：同一岗位区分初阶 / 资深 / 专家三档，档位决定自治档位上限、
 *  队形并发上限与是否必须有独立复核。纯判定：不读库、不写库、无副作用，返回对象深冻结，
 *  供派发前留档位记录；证据不足（档位未知）按最保守的初阶处理并在记录中如实标未知。 */

import type { AutonomyLevel } from '../decision/decision-policy.js';
import { LEVEL_ORDER } from '../decision/four-questions.js';

/** 岗位档位：junior 初阶、senior 资深、expert 专家。 */
export type PostTier = 'junior' | 'senior' | 'expert';

/** 档位顺序表：下标越大越资深，默认策略按此从保守到自主排列。 */
export const POST_TIER_ORDER: readonly PostTier[] = ['junior', 'senior', 'expert'];

/** 档位调整：autonomyCap 为自治档位上限（按 LEVEL_ORDER 封顶）；
 *  maxConcurrencyCap 为队形并发上限（null 表示不限，沿用场景值）；
 *  independentReviewRequired 为是否必须有独立复核（缺复核即缺口，由调用方转人工门）。 */
export interface TierAdjustment {
  autonomyCap: AutonomyLevel;
  maxConcurrencyCap: number | null;
  independentReviewRequired: boolean;
}

/** 默认档位策略（可被部署配置覆盖的默认值，越低档越保守）：初阶封 A1、并发 2、须独立复核；
 *  资深封 A2、不额外限并发；专家封 A3。导出为深冻结常量，仅供读取与按档覆盖。 */
export const DEFAULT_TIER_POLICY: Readonly<Record<PostTier, TierAdjustment>> = deepFreeze({
  junior: { autonomyCap: 'A1', maxConcurrencyCap: 2, independentReviewRequired: true },
  senior: { autonomyCap: 'A2', maxConcurrencyCap: null, independentReviewRequired: false },
  expert: { autonomyCap: 'A3', maxConcurrencyCap: null, independentReviewRequired: false },
});

/** 档位策略版本：默认策略与覆盖合并后产出记录的版本标记。 */
const POLICY_VERSION = 'dsh.post-tier-policy/1';

/** 档位判定输入：tier 为 undefined 表示档位证据不足（按最保守处理）；
 *  policy 为按档覆盖的部署配置，逐档并入默认策略。 */
export interface TierDecisionInput {
  scenarioId: string;
  roleId: string;
  tier: PostTier | undefined;
  scenarioMaxConcurrency: number;
  scenarioHasIndependentReview: boolean;
  policy?: Partial<Record<PostTier, TierAdjustment>>;
}

/** 档位判定记录：tier/tierKnown 如实记录证据状态；appliedTier 为实际生效档位；
 *  reviewGap 为档位要求独立复核而场景没有独立复核的缺口（内核只标记，不自动补步骤）。 */
export interface TierDecisionRecord {
  scenarioId: string;
  roleId: string;
  tier: PostTier | undefined;
  tierKnown: boolean;
  appliedTier: PostTier;
  autonomyCap: AutonomyLevel;
  maxConcurrency: number;
  independentReviewRequired: boolean;
  reviewGap: boolean;
  policyVersion: 'dsh.post-tier-policy/1';
}

/** 岗位档位错误：输入非法（POST_TIER_INPUT_INVALID）等以 code 区分，供调用方分支处理。 */
export class PostTierError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

/** 深冻结返回对象：数组与嵌套对象一并冻结，保证结论不可变。 */
function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
  }
  return Object.freeze(value) as T;
};

/** 档位判定：并入部署覆盖后按生效档位取调整，并发上限取档位上限与场景值的较小值且不小于 1
 *  （档位上限为 null 时沿用场景值）；独立复核缺口只标记。场景并发不是不小于 1 的整数时抛
 *  PostTierError（POST_TIER_INPUT_INVALID）。未知档位按初阶执行并标 tierKnown=false。 */
export function decideTier(input: TierDecisionInput): TierDecisionRecord {
  if (!Number.isInteger(input.scenarioMaxConcurrency) || input.scenarioMaxConcurrency < 1) {
    throw new PostTierError('POST_TIER_INPUT_INVALID', `场景并发上限非法: ${String(input.scenarioMaxConcurrency)}`);
  }
  const tierKnown = input.tier !== undefined;
  const appliedTier: PostTier = input.tier ?? 'junior';
  const adjustment: TierAdjustment = { ...DEFAULT_TIER_POLICY[appliedTier], ...input.policy?.[appliedTier] };
  const maxConcurrency = Math.max(1, adjustment.maxConcurrencyCap === null
    ? input.scenarioMaxConcurrency
    : Math.min(adjustment.maxConcurrencyCap, input.scenarioMaxConcurrency));
  return deepFreeze({
    scenarioId: input.scenarioId,
    roleId: input.roleId,
    tier: input.tier,
    tierKnown,
    appliedTier,
    autonomyCap: adjustment.autonomyCap,
    maxConcurrency,
    independentReviewRequired: adjustment.independentReviewRequired,
    reviewGap: adjustment.independentReviewRequired && !input.scenarioHasIndependentReview,
    policyVersion: POLICY_VERSION,
  });
}

/** 自治档位封顶：按 LEVEL_ORDER（A0<A1<A2<A3）下标取较小者，档位即自主程度封顶；
 *  两个输入都必须是顺序表内的档位。 */
export function capAutonomyLevel(level: AutonomyLevel, cap: AutonomyLevel): AutonomyLevel {
  return LEVEL_ORDER.indexOf(level) <= LEVEL_ORDER.indexOf(cap) ? level : cap;
}
