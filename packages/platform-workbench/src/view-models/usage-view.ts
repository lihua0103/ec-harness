/** WB-07「用量与成本」「运行诊断」的视图模型（纯数据，不依赖 React）。
 *
 *  控制面只报告它真正收到的用量：`totals` 为 null（未报告）或状态为 UNKNOWN 时，展示行
 *  的 value 一律为 null，由界面显示「未知」，绝不把没有报告画成 0。按角色、按模型只给
 *  报告份数，不折算金额；诊断把状态、角色、项目三个维度各自映射成 [{ key, count }]。
 */
import type { RunDiagnosisView, UsageTotalsView } from '../api.js';

/** 用量数值行的文案键；与 i18n 的 panel.usage.* 键一致。 */
export type UsageValueKey =
  | 'panel.usage.inputTokens'
  | 'panel.usage.outputTokens'
  | 'panel.usage.toolCalls'
  | 'panel.usage.queueMs'
  | 'panel.usage.serviceMs'
  | 'panel.usage.validationCost'
  | 'panel.usage.failures'
  | 'panel.usage.recalls';

/** 报告状态的文案键；未知 / 部分报告 / 已报告 三态各自成句，不合并。 */
export type UsageStatusKey =
  | 'panel.usage.status.REPORTED'
  | 'panel.usage.status.PARTIAL'
  | 'panel.usage.status.UNKNOWN';

/** 诊断三个维度的标题文案键。 */
export type DiagnosisLabelKey =
  | 'panel.diagnosis.byState'
  | 'panel.diagnosis.byRole'
  | 'panel.diagnosis.byProject';

/** 一条数值展示行：value 为 null 表示控制面没有报告，界面显示「未知」而不是 0。 */
export interface UsageRow {
  labelKey: UsageValueKey;
  value: number | null;
}

/** 一条计数行：按角色 / 按模型的报告份数。 */
export interface UsageCountRow {
  key: string;
  count: number;
}

/** 一条模型计数行：附带模型版本；未记录版本为 null。 */
export interface UsageModelCountRow extends UsageCountRow {
  version: string | null;
}

/** 用量展示视图：状态、八条数值行与两个计数列表。 */
export interface UsageRows {
  statusKey: UsageStatusKey;
  reportCount: number;
  rows: UsageRow[];
  byRole: UsageCountRow[];
  byModel: UsageModelCountRow[];
}

/** 一个诊断维度的标题与计数行。 */
export interface DiagnosisRows {
  labelKey: DiagnosisLabelKey;
  rows: UsageCountRow[];
}

/** 数值行的固定顺序与取值字段：界面顺序不随报文顺序变化。 */
const VALUE_ROWS: ReadonlyArray<{ labelKey: UsageValueKey; field: keyof NonNullable<UsageTotalsView['totals']> }> = [
  { labelKey: 'panel.usage.inputTokens', field: 'inputTokens' },
  { labelKey: 'panel.usage.outputTokens', field: 'outputTokens' },
  { labelKey: 'panel.usage.toolCalls', field: 'toolCalls' },
  { labelKey: 'panel.usage.queueMs', field: 'queueMs' },
  { labelKey: 'panel.usage.serviceMs', field: 'serviceMs' },
  { labelKey: 'panel.usage.validationCost', field: 'validationCost' },
  { labelKey: 'panel.usage.failures', field: 'failures' },
  { labelKey: 'panel.usage.recalls', field: 'recalls' },
];

/** 状态 → 文案键；三个取值都有一份文案，未知取值不出现。 */
const STATUS_KEYS: Record<UsageTotalsView['status'], UsageStatusKey> = {
  REPORTED: 'panel.usage.status.REPORTED',
  PARTIAL: 'panel.usage.status.PARTIAL',
  UNKNOWN: 'panel.usage.status.UNKNOWN',
};

/** 把用量报文变成展示行：totals 为 null 时每行 value 为 null（界面显示未知，不填 0）；
 *  按角色、按模型各自保留报告份数，模型版本缺失记为 null。纯函数，不改入参。 */
export function usageRows(view: UsageTotalsView): UsageRows {
  const totals = view.totals;
  return {
    statusKey: STATUS_KEYS[view.status],
    reportCount: view.reportCount,
    rows: VALUE_ROWS.map((row) => ({
      labelKey: row.labelKey,
      value: totals === null ? null : totals[row.field],
    })),
    byRole: view.byRole.map((item) => ({ key: item.roleId, count: item.reportCount })),
    byModel: view.byModel.map((item) => ({
      key: item.modelId,
      count: item.reportCount,
      version: item.modelVersion,
    })),
  };
}

/** 把诊断报文映射成三个维度（状态 / 角色 / 项目）：每维都是 [{ key, count }]，顺序与报文一致；
 *  最近失败不在此列，由界面直接读 view.recentFailures。纯函数，不改入参。 */
export function diagnosisRows(view: RunDiagnosisView): DiagnosisRows[] {
  return [
    { labelKey: 'panel.diagnosis.byState', rows: view.byState.map((item) => ({ key: item.key, count: item.count })) },
    { labelKey: 'panel.diagnosis.byRole', rows: view.byRole.map((item) => ({ key: item.key, count: item.count })) },
    { labelKey: 'panel.diagnosis.byProject', rows: view.byProject.map((item) => ({ key: item.key, count: item.count })) },
  ];
}
