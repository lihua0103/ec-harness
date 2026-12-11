/** ENT-07：按 Work 的用量对账纯内核。
 *
 *  只做判定，不读库、不写库、不调外部系统，也没有任何重发输出：
 *  外部回执丢失只对账——期望来源缺报时保留 UNKNOWN，三项合计一律为 null，
 *  不填 0、不猜测；全部到齐才合计并逐来源比对上报用量与实耗。
 */

/** 一条外部来源上报的用量报告；可选字段缺省表示该来源没有给出这项观测。 */
export interface UsageReport {
  /** 来源标识（如外部回执通道名）。 */
  source: string;
  tenantId?: string;
  projectId?: string;
  /** 归集主体：被对账的 Work。 */
  workId: string;
  role?: string;
  modelVersion?: string;
  /** 来源自称的上报用量。 */
  reportedUsage?: number;
  /** 我方实测的实耗。 */
  actualUsage?: number;
  retries?: number;
  queueDelayMs?: number;
  serviceDelayMs?: number;
  /** 报告时间。 */
  at: string;
}

/** 按 Work 的对账结果；status 为 UNKNOWN 时三项合计一律为 null。 */
export interface UsageReconciliation {
  workId: string;
  status: 'RECONCILED' | 'DISCREPANCY' | 'UNKNOWN';
  reportedTotal: number | null;
  actualTotal: number | null;
  retryTotal: number | null;
  /** 到不齐的期望来源，按期望清单顺序排列。 */
  missingSources: readonly string[];
  /** 逐来源的上报/实耗差异说明，含来源名与两个数。 */
  discrepancies: readonly string[];
}

/** 递归冻结对象及其所有子对象。
 *  @param value 待冻结的值。
 *  @returns 同一个值，对象及其嵌套对象（含数组）全部只读。 */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** 按来源归并报告的上报用量、实耗与重试合计；缺省观测按 0 计入合计。 */
function sumBySource(reports: readonly UsageReport[]): Map<string, { reported: number; actual: number; retries: number }> {
  const totals = new Map<string, { reported: number; actual: number; retries: number }>();
  for (const report of reports) {
    const entry = totals.get(report.source) ?? { reported: 0, actual: 0, retries: 0 };
    entry.reported += report.reportedUsage ?? 0;
    entry.actual += report.actualUsage ?? 0;
    entry.retries += report.retries ?? 0;
    totals.set(report.source, entry);
  }
  return totals;
}

/** 按 Work 对账：只取本 Work 的报告，与期望来源清单比对。
 *
 *  任一期望来源缺报（或期望来源为空）→ status UNKNOWN，missingSources 列出缺口，
 *  三项合计一律为 null；全部到齐才合计，并把上报用量与实耗不等的来源各记一条差异说明。
 *
 *  @param input Work ID、期望来源清单、全部来源的原始报告。
 *  @returns 冻结的对账结果。不抛异常。 */
export function reconcileWorkUsage(input: {
  workId: string;
  expectedSources: readonly string[];
  reports: readonly UsageReport[];
}): UsageReconciliation {
  const workReports = input.reports.filter((report) => report.workId === input.workId);
  const missingSources = input.expectedSources.filter(
    (source) => !workReports.some((report) => report.source === source),
  );
  if (input.expectedSources.length === 0 || missingSources.length > 0) {
    return deepFreeze({
      workId: input.workId,
      status: 'UNKNOWN',
      reportedTotal: null,
      actualTotal: null,
      retryTotal: null,
      missingSources,
      discrepancies: [],
    });
  }
  const bySource = sumBySource(workReports);
  const discrepancies: string[] = [];
  let reportedTotal = 0;
  let actualTotal = 0;
  let retryTotal = 0;
  for (const source of input.expectedSources) {
    const entry = bySource.get(source);
    if (!entry) continue;
    reportedTotal += entry.reported;
    actualTotal += entry.actual;
    retryTotal += entry.retries;
    if (entry.reported !== entry.actual) {
      discrepancies.push(`来源 ${source} 上报用量 ${entry.reported} 与实耗 ${entry.actual} 不等`);
    }
  }
  return deepFreeze({
    workId: input.workId,
    status: discrepancies.length > 0 ? 'DISCREPANCY' : 'RECONCILED',
    reportedTotal,
    actualTotal,
    retryTotal,
    missingSources: [],
    discrepancies,
  });
}
