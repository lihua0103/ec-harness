/** 完整性分母与交付就绪条件（DLV-07，承接 FR-20 / FR-25）：只承载纯判定，不接存储。
 *  应收、已收、已查、未覆盖原因四轴分开读取，不互相推导；分母未知时不产出百分比，
 *  既不当作 100%，也不显示 0%。就绪判定只看带版本的条件与获准例外，不以任务清零或
 *  issue 非零这类机械信号参与判断。
 *
 *  「目标与来源合同」在本仓库没有独立定义文档（架构文档、平台合同、交付类文档均无该
 *  合同字段），因此按 FR-20 原文把它当作分母来源标识处理，不虚构合同结构。
 *
 *  纯函数：不读库、不写库，入参不被修改。
 */

/** 入参非法。 */
export const COMPLETENESS_INVALID = 'COMPLETENESS_INVALID';

/** 分母来源：目标与来源合同、确认规则，或未知。 */
export type DenominatorSource = 'target-and-source-contract' | 'confirmation-rule' | 'unknown';

/** 分母来源的全部合法取值，用于入参校验。 */
const DENOMINATOR_SOURCES: readonly DenominatorSource[] = [
  'target-and-source-contract',
  'confirmation-rule',
  'unknown',
];

/** 四轴计数：各自独立，不得由任一轴推导另一轴。 */
export interface CompletenessAxes {
  /** 应收。 */
  readonly receivable: number;
  /** 已收。 */
  readonly received: number;
  /** 已查。 */
  readonly reviewed: number;
  /** 未覆盖原因 → 条数。 */
  readonly uncoveredReasons: Readonly<Record<string, number>>;
}

/** 完整性摘要：分母未知时 denominator 与 percent 都为 null。 */
export interface CompletenessSummary {
  readonly source: DenominatorSource;
  /** 分母；未知为 null。 */
  readonly denominator: number | null;
  /** 百分比（两位小数）；分母未知为 null，不得填 0 或 100。 */
  readonly percent: number | null;
  /** 未覆盖原因条数之和。 */
  readonly uncoveredTotal: number;
  /** 仅当分母已知且 percent === 100。 */
  readonly complete: boolean;
}

/** 就绪条件：必须带版本。 */
export interface ReadinessCondition {
  readonly id: string;
  readonly version: string;
  readonly met: boolean;
}

/** 获准例外：带版本与批准人。 */
export interface ReadinessException {
  readonly id: string;
  readonly version: string;
  readonly approvedBy: string;
}

/** 就绪摘要：未满足条件、被例外覆盖的条件、缺版本的条件与例外。 */
export interface ReadinessSummary {
  readonly ready: boolean;
  readonly unmetConditionIds: readonly string[];
  readonly coveredByExceptionIds: readonly string[];
  /** version 为空的条件/例外。 */
  readonly missingVersionIds: readonly string[];
}

/** 计数轴合法性：非数字、非有限、非整数或负数一律拒绝。 */
const assertCount = (value: number, field: string): void => {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new Error(`${COMPLETENESS_INVALID}: ${field} 必须是大于等于 0 的整数，实际为 ${String(value)}`);
  }
};

/** 四轴与来源的合法性校验；非法即抛错，不产出任何摘要。 */
const assertAxes = (axes: CompletenessAxes, source: DenominatorSource): void => {
  if (!DENOMINATOR_SOURCES.includes(source)) {
    throw new Error(`${COMPLETENESS_INVALID}: 分母来源不在枚举内，实际为 ${String(source)}`);
  }
  assertCount(axes.receivable, 'receivable');
  assertCount(axes.received, 'received');
  assertCount(axes.reviewed, 'reviewed');
  const reasons = axes.uncoveredReasons;
  if (typeof reasons !== 'object' || reasons === null) {
    throw new Error(`${COMPLETENESS_INVALID}: uncoveredReasons 必须是未覆盖原因到条数的映射`);
  }
  for (const [reason, count] of Object.entries(reasons)) assertCount(count, `uncoveredReasons.${reason}`);
};

/** 未覆盖原因条数之和。 */
const uncoveredTotalOf = (reasons: Readonly<Record<string, number>>): number =>
  Object.values(reasons).reduce((total, count) => total + count, 0);

/** 百分比保留两位小数。 */
const roundPercent = (value: number): number => Math.round(value * 100) / 100;

/** 完整性判定：四轴各自读取，分母未知不产出百分比。 */
export function completenessOf(axes: CompletenessAxes, source: DenominatorSource): CompletenessSummary {
  assertAxes(axes, source);
  const uncoveredTotal = uncoveredTotalOf(axes.uncoveredReasons);
  if (source === 'unknown' || axes.receivable === 0) {
    return Object.freeze({
      source,
      denominator: null,
      percent: null,
      uncoveredTotal,
      complete: false,
    });
  }
  const percent = roundPercent((axes.received / axes.receivable) * 100);
  return Object.freeze({
    source,
    denominator: axes.receivable,
    percent,
    uncoveredTotal,
    complete: percent === 100,
  });
}

/** 版本是否缺失：空串或纯空白都算缺失。 */
const lacksVersion = (version: string): boolean => typeof version !== 'string' || version.trim() === '';

/** 就绪判定：条件须全部满足或被同 id 且带版本的获准例外覆盖，且条件与例外都必须带版本。 */
export function readinessOf(
  conditions: readonly ReadinessCondition[],
  exceptions: readonly ReadinessException[],
): ReadinessSummary {
  const missingVersionIds: string[] = [];
  const coveredByExceptionIds: string[] = [];
  const unmetConditionIds: string[] = [];
  const approvedIds = new Set(
    exceptions.filter((exception) => !lacksVersion(exception.version)).map((exception) => exception.id),
  );
  for (const condition of conditions) {
    if (lacksVersion(condition.version)) missingVersionIds.push(condition.id);
    if (condition.met) continue;
    if (approvedIds.has(condition.id)) coveredByExceptionIds.push(condition.id);
    else unmetConditionIds.push(condition.id);
  }
  for (const exception of exceptions) {
    if (lacksVersion(exception.version)) missingVersionIds.push(exception.id);
  }
  return Object.freeze({
    ready: missingVersionIds.length === 0 && unmetConditionIds.length === 0,
    unmetConditionIds: Object.freeze(unmetConditionIds),
    coveredByExceptionIds: Object.freeze(coveredByExceptionIds),
    missingVersionIds: Object.freeze(missingVersionIds),
  });
}
