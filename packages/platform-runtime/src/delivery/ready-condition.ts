/** 完整性分母与就绪条件（DLV-07）：应收、已收、已查、未覆盖原因分开，分母来自目标与来源合同；
 *  分母未知不显示百分比；交付就绪基于带版本的条件与获准例外。全部纯函数，不改入参。 */

/** 未覆盖项：一个条目与其未覆盖原因。 */
export interface UncoveredEntry {
  item: string;
  reason: string;
}

/** 完整性计数：expected 为 null 表示分母未知（目标与来源合同未给出应收总数）。 */
export interface ReadinessCounts {
  expected: number | null;
  received: number;
  checked: number;
  uncovered: ReadonlyArray<UncoveredEntry>;
}

/** 就绪条件：带版本；required 为必须满足的条目名；approvedExceptions 为获准例外条目名。 */
export interface ReadyCondition {
  version: string;
  required: readonly string[];
  approvedExceptions?: readonly string[];
}

/** 就绪评估报告：分母未知（或非正数）时 showPercentage 为 false 且两个比例为 null；
 *  unmet 为必需项中既未满足也无获准例外的条目（带未覆盖原因）。 */
export interface ReadinessReport {
  conditionVersion: string;
  denominatorKnown: boolean;
  showPercentage: boolean;
  expectedRate: number | null;
  checkedRate: number | null;
  ready: boolean;
  unmet: UncoveredEntry[];
}

/** 评估交付就绪：输入完整性计数与带版本条件；返回 ReadinessReport。
 *  必需项未出现在 uncovered 即满足，出现则查获准例外；ready = 分母已知且必需项全部满足或有获准例外。
 *  expected 已知但非正数时比例置 null（避免除零伪值），但分母视为已知。 */
export function assessReadiness(counts: ReadinessCounts, condition: ReadyCondition): ReadinessReport {
  const expected = counts.expected;
  const denominatorKnown = expected !== null;
  const expectedUsable = expected !== null && expected > 0;
  const expectedRate = expectedUsable ? counts.received / expected : null;
  const checkedRate = expectedUsable ? counts.checked / expected : null;
  const exceptions = new Set(condition.approvedExceptions ?? []);
  const uncoveredReason = new Map(counts.uncovered.map((entry) => [entry.item, entry.reason]));
  const unmet: UncoveredEntry[] = [];
  for (const item of condition.required) {
    const reason = uncoveredReason.get(item);
    if (reason === undefined || exceptions.has(item)) continue;
    unmet.push({ item, reason });
  }
  return {
    conditionVersion: condition.version,
    denominatorKnown,
    showPercentage: expectedUsable,
    expectedRate,
    checkedRate,
    ready: denominatorKnown && unmet.length === 0,
    unmet,
  };
}
