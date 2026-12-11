/** 人工介入质量：按场景聚合 A1 决定包的一次裁决通过率、审阅时长中位数与抽检误判率。
 *  纯函数：不读系统时钟、不改入参；只做事实呈现，不产出「人工介入越少越好」之类的加权总分。 */

/** 一个决定包的人工介入结局：决定数、审阅时长（毫秒）、是否抽检过、抽检是否误判。 */
export interface DecisionPackageOutcome {
  packageId: string;
  scenarioId: string;
  decisionCount: number;
  reviewMs: number;
  spotChecked: boolean;
  misjudged: boolean;
}

/** 一个场景的人工介入质量：包数、一次裁决通过率、审阅中位数、抽检误判率；无样本的指标为 null。 */
export interface ScenarioInterventionQuality {
  scenarioId: string;
  packages: number;
  firstPassRate: number | null;
  medianReviewMs: number | null;
  spotCheckMisjudgeRate: number | null;
}

/** 自动抽检阈值：通过率严格高于 passRate，或中位审阅时长严格短于 medianReviewMs，即入抽检。 */
export interface SpotCheckTrigger {
  passRate: number;
  medianReviewMs: number;
}

/** 缺省抽检阈值：通过率 95%、中位审阅 2 分钟。 */
export const DEFAULT_SPOT_CHECK_TRIGGER: SpotCheckTrigger = { passRate: 0.95, medianReviewMs: 120000 };

/** 中位数：样本为空返回 null；偶数样本取中间两数的均值，不修改入参数组。 */
const median = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** 汇总一个场景：通过率 = decisionCount 为 1 的包占比；误判率只在有抽检样本时计算。 */
const summarize = (
  scenarioId: string,
  packages: readonly DecisionPackageOutcome[],
): ScenarioInterventionQuality => {
  const firstPasses = packages.filter((item) => item.decisionCount === 1).length;
  const spotChecked = packages.filter((item) => item.spotChecked);
  const misjudged = spotChecked.filter((item) => item.misjudged).length;
  return {
    scenarioId,
    packages: packages.length,
    firstPassRate: packages.length === 0 ? null : firstPasses / packages.length,
    medianReviewMs: median(packages.map((item) => item.reviewMs)),
    spotCheckMisjudgeRate: spotChecked.length === 0 ? null : misjudged / spotChecked.length,
  };
};

/** 按场景聚合人工介入质量，结果按 scenarioId 字典序稳定排序；无样本的组合不补零。 */
export function interventionQuality(
  outcomes: readonly DecisionPackageOutcome[],
): ScenarioInterventionQuality[] {
  const buckets = new Map<string, DecisionPackageOutcome[]>();
  for (const outcome of outcomes) {
    const bucket = buckets.get(outcome.scenarioId);
    if (bucket === undefined) buckets.set(outcome.scenarioId, [outcome]);
    else bucket.push(outcome);
  }
  return [...buckets.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([scenarioId, packages]) => summarize(scenarioId, packages));
}

/** 自动抽检判定：通过率严格超线或中位审阅严格过短；quality 为 null 或两项指标皆空返回 false。 */
export function autoSpotCheck(
  quality: ScenarioInterventionQuality | null,
  trigger: SpotCheckTrigger,
): boolean {
  if (quality === null) return false;
  const passRateHit = quality.firstPassRate !== null && quality.firstPassRate > trigger.passRate;
  const shortReviewHit = quality.medianReviewMs !== null && quality.medianReviewMs < trigger.medianReviewMs;
  return passRateHit || shortReviewHit;
}
