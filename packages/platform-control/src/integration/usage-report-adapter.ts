/** ENT-07 用量上报的入站适配层：纯函数，不读库、不写库、不发网络请求。
 *
 *  normalizeUsageReportInput 把控制面外部（HTTP 请求体）带来的未知入参校验并规范化成
 *  可入库的上报输入；toReconciliationReports 把 usage_reports 已入库记录换算成对账内核
 *  （usage-reconciliation.ts）的 UsageReport[]。内核只按 source 聚合、不限定来源命名，
 *  这里定下换算契约：
 *  - source 为 'metering-proxy' 或以 '-metering' 结尾的记录是我方计量实测，上报口径与
 *    实耗口径都取它（自身即实测，两侧同值）；其余来源视为外部上报，只给 reportedUsage，
 *    实耗侧按内核缺省 0 计，差异由对账如实暴露。
 *  - 用量 = payload.metrics.tokens.input + output；retries 取 failures；
 *    queueDelayMs / serviceDelayMs 取 queueMs / serviceMs；at 取 reported_at；
 *    tenantId / projectId / role / modelVersion 如实带上（库列为 null 时省略）。
 */
import type { UsageReportRecord } from './usage-report-store.js';
import type { UsageCompleteness, UsagePayload } from './usage-report-service.js';
import type { UsageReport } from './usage-reconciliation.js';

/** 规范化后的上报输入：reportId 缺省时由调用方用幂等键或自动生成补齐。 */
export interface NormalizedUsageReportInput {
  reportId?: string;
  runId?: string | null;
  source: string;
  roleId: string;
  modelId: string;
  modelVersion?: string | null;
  completeness: UsageCompleteness;
  payload: UsagePayload;
}

/** 普通对象判定（非 null、非数组）：入参与 payload 各层的容器检查。 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 非空字符串判定。 */
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** 非负安全整数判定：token 计数的口径。 */
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** 非负有限数判定：可缺省计量的口径（平均值等允许小数）。 */
const isNonNegativeNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** reportId 字符集：字母数字与 . _ : -，长度 1..128。 */
const REPORT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** source 字符集：小写字母数字开头，之后可带 . _ -，长度 1..64。 */
const SOURCE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** 可缺省的计量键（tokens 之外）：出现即必须是非负数。 */
const OPTIONAL_METRIC_KEYS = ['toolCalls', 'queueMs', 'serviceMs', 'validationCost', 'failures', 'recalls'] as const;

/** 入参校验的拒绝码；语义对齐 validateConnector 的 codes 风格。 */
export type UsageReportInputCode =
  | 'USAGE_REPORT_BODY_INVALID'
  | 'USAGE_REPORT_KEY_UNKNOWN'
  | 'USAGE_REPORT_ID_INVALID'
  | 'USAGE_RUN_ID_INVALID'
  | 'USAGE_SOURCE_INVALID'
  | 'USAGE_ROLE_ID_INVALID'
  | 'USAGE_MODEL_ID_INVALID'
  | 'USAGE_MODEL_VERSION_INVALID'
  | 'USAGE_COMPLETENESS_INVALID'
  | 'USAGE_PAYLOAD_INVALID'
  | 'USAGE_METRIC_INVALID'
  | 'USAGE_TOKENS_INVALID';

/** 校验并规范化一次上报入参；不抛异常，逐条给出拒绝码。
 *
 *  顶层只认 reportId / runId / source / roleId / modelId / modelVersion /
 *  completeness / payload 八个键；payload 只认 metrics，metrics 只认 tokens 与
 *  六个可缺省计量，tokens 只认 input / output——出现不认识的键一律拒绝。
 *  可选字段的 null 与缺省同义（来源没给）。 */
export function normalizeUsageReportInput(input: unknown): { ok: true; value: NormalizedUsageReportInput } | { ok: false; codes: UsageReportInputCode[] } {
  const codes: UsageReportInputCode[] = [];
  const push = (code: UsageReportInputCode): void => {
    if (!codes.includes(code)) codes.push(code);
  };
  if (!isRecord(input)) return { ok: false, codes: ['USAGE_REPORT_BODY_INVALID'] };

  const allowedKeys = ['reportId', 'runId', 'source', 'roleId', 'modelId', 'modelVersion', 'completeness', 'payload'];
  for (const key of Object.keys(input)) {
    if (!allowedKeys.includes(key)) push('USAGE_REPORT_KEY_UNKNOWN');
  }
  const absent = (value: unknown): boolean => value === undefined || value === null;

  const reportId = input.reportId;
  if (!absent(reportId) && !(isText(reportId) && REPORT_ID_PATTERN.test(reportId))) push('USAGE_REPORT_ID_INVALID');
  if (!absent(input.runId) && !(isText(input.runId) && input.runId.length <= 128)) push('USAGE_RUN_ID_INVALID');
  if (!(isText(input.source) && SOURCE_PATTERN.test(input.source))) push('USAGE_SOURCE_INVALID');
  if (!(isText(input.roleId) && input.roleId.length <= 128)) push('USAGE_ROLE_ID_INVALID');
  if (!(isText(input.modelId) && input.modelId.length <= 128)) push('USAGE_MODEL_ID_INVALID');
  if (!absent(input.modelVersion) && !(isText(input.modelVersion) && input.modelVersion.length <= 64)) push('USAGE_MODEL_VERSION_INVALID');

  let completeness: UsageCompleteness = 'COMPLETE';
  if (input.completeness !== undefined && input.completeness !== null) {
    if (input.completeness === 'COMPLETE' || input.completeness === 'PARTIAL') completeness = input.completeness;
    else push('USAGE_COMPLETENESS_INVALID');
  }

  if (!isRecord(input.payload)) {
    push('USAGE_PAYLOAD_INVALID');
    return { ok: false, codes };
  }
  for (const key of Object.keys(input.payload)) {
    if (key !== 'metrics') push('USAGE_REPORT_KEY_UNKNOWN');
  }
  const metrics = input.payload.metrics;
  if (!isRecord(metrics)) {
    push('USAGE_PAYLOAD_INVALID');
    return { ok: false, codes };
  }
  for (const key of Object.keys(metrics)) {
    if (key !== 'tokens' && !(OPTIONAL_METRIC_KEYS as readonly string[]).includes(key)) push('USAGE_REPORT_KEY_UNKNOWN');
  }
  for (const key of OPTIONAL_METRIC_KEYS) {
    if (metrics[key] !== undefined && metrics[key] !== null && !isNonNegativeNumber(metrics[key])) push('USAGE_METRIC_INVALID');
  }
  const tokens = metrics.tokens;
  if (!isRecord(tokens)) {
    push('USAGE_TOKENS_INVALID');
    return { ok: false, codes };
  }
  for (const key of Object.keys(tokens)) {
    if (key !== 'input' && key !== 'output') push('USAGE_REPORT_KEY_UNKNOWN');
  }
  if (!isCount(tokens.input) || !isCount(tokens.output)) push('USAGE_TOKENS_INVALID');

  if (codes.length > 0) return { ok: false, codes };
  // 可缺省计量出现即如实带上（规范化只丢弃 null），token 计数必带。
  const payloadMetrics: UsagePayload['metrics'] = {
    tokens: { input: tokens.input as number, output: tokens.output as number },
  };
  for (const key of OPTIONAL_METRIC_KEYS) {
    const value = metrics[key];
    if (typeof value !== 'number') continue;
    if (key === 'toolCalls') payloadMetrics.toolCalls = value;
    else if (key === 'queueMs') payloadMetrics.queueMs = value;
    else if (key === 'serviceMs') payloadMetrics.serviceMs = value;
    else if (key === 'validationCost') payloadMetrics.validationCost = value;
    else if (key === 'failures') payloadMetrics.failures = value;
    else if (key === 'recalls') payloadMetrics.recalls = value;
  }
  return {
    ok: true,
    value: {
      ...(absent(reportId) ? {} : { reportId: reportId as string }),
      ...(absent(input.runId) ? {} : { runId: input.runId as string }),
      source: input.source as string,
      roleId: input.roleId as string,
      modelId: input.modelId as string,
      ...(absent(input.modelVersion) ? {} : { modelVersion: input.modelVersion as string }),
      completeness,
      payload: { metrics: payloadMetrics },
    },
  };
}

/** 计量来源判定：计量代理与我方其他计量通道是实耗口径，其余来源是外部上报口径。 */
export const isMeteringSource = (source: string): boolean =>
  source === 'metering-proxy' || source.endsWith('-metering');

/** 从入库 payload 原文取出计量；payload 损坏或缺项按 0 计，不让单条坏记录中断换算。 */
const metricsOf = (payload: string): { input: number; output: number; failures?: number; queueMs?: number; serviceMs?: number } => {
  const zero = { input: 0, output: 0 };
  try {
    const metrics = (JSON.parse(payload) as { metrics?: Record<string, unknown> }).metrics;
    if (!metrics) return zero;
    const tokens = metrics.tokens as Record<string, unknown> | undefined;
    const count = (value: unknown): number | undefined => (isCount(value) ? value : undefined);
    return {
      input: count(tokens?.input) ?? 0,
      output: count(tokens?.output) ?? 0,
      ...(count(metrics.failures) !== undefined ? { failures: count(metrics.failures) } : {}),
      ...(count(metrics.queueMs) !== undefined ? { queueMs: count(metrics.queueMs) } : {}),
      ...(count(metrics.serviceMs) !== undefined ? { serviceMs: count(metrics.serviceMs) } : {}),
    };
  } catch {
    return zero;
  }
};

/** 把 usage_reports 已入库记录换算成对账内核的 UsageReport[]；换算契约见文件头。 */
export function toReconciliationReports(records: readonly UsageReportRecord[]): UsageReport[] {
  return records.map((record) => {
    const metrics = metricsOf(record.payload);
    const usage = metrics.input + metrics.output;
    const report: UsageReport = {
      source: record.source,
      workId: record.workId,
      at: record.reportedAt,
    };
    // 可空列如实省略；内核对缺省观测按 0 计入合计。
    if (record.tenantId !== null) report.tenantId = record.tenantId;
    if (record.projectId !== null) report.projectId = record.projectId;
    if (record.roleId !== null) report.role = record.roleId;
    if (record.modelVersion !== null) report.modelVersion = record.modelVersion;
    if (isMeteringSource(record.source)) {
      report.reportedUsage = usage;
      report.actualUsage = usage;
    } else {
      report.reportedUsage = usage;
    }
    if (metrics.failures !== undefined) report.retries = metrics.failures;
    if (metrics.queueMs !== undefined) report.queueDelayMs = metrics.queueMs;
    if (metrics.serviceMs !== undefined) report.serviceDelayMs = metrics.serviceMs;
    return report;
  });
}
