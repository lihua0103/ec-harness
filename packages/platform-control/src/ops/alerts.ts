/** OPS-01：可配置告警规则（错误率 / 延迟 / 队列积压）与判定的纯函数。
 *
 * 指标来自 observability 的进程内快照；阈值由配置或环境变量给出，缺省值只作运维起点：
 *  - 错误率：失败请求数 / 总请求数 > 阈值（默认 0.05，`PLATFORM_ALERT_ERROR_RATE`）；
 *  - 延迟：duration 直方图 p95 > 阈值毫秒（默认 2000，`PLATFORM_ALERT_LATENCY_P95_MS`）；
 *  - 队列积压：PENDING 消息数 > 阈值（默认 100，`PLATFORM_ALERT_QUEUE_BACKLOG`）。
 *  只判定「是否超阈」并给出证据数字，不声称告警已发送；投递由部署的告警通道负责。 */

export type AlertRule = 'error-rate' | 'latency' | 'queue-backlog';

export interface AlertThresholds {
  errorRate: number;
  latencyP95Ms: number;
  queueBacklog: number;
}

export interface AlertSignal {
  rule: AlertRule;
  level: 'warning' | 'critical';
  message: string;
  observed: number;
  threshold: number;
}

const envNumber = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

/** 读取部署阈值；显式入参优先于环境变量，非法值回落缺省。 */
export function alertThresholds(overrides: Partial<AlertThresholds> = {}): AlertThresholds {
  return {
    errorRate: overrides.errorRate ?? envNumber('PLATFORM_ALERT_ERROR_RATE', 0.05),
    latencyP95Ms: overrides.latencyP95Ms ?? envNumber('PLATFORM_ALERT_LATENCY_P95_MS', 2000),
    queueBacklog: overrides.queueBacklog ?? envNumber('PLATFORM_ALERT_QUEUE_BACKLOG', 100),
  };
}

/** 指标快照里本模块要读的最小形状（与 Metrics.snapshot() 兼容）。 */
export interface AlertMetricsSnapshot {
  counters?: Record<string, number>;
  histograms?: Record<string, { count: number; p95: number }>;
}

const sumMatching = (counters: Record<string, number> | undefined, prefix: string): number => {
  if (counters === undefined) return 0;
  return Object.entries(counters)
    .filter(([key]) => key.startsWith(prefix))
    .reduce((sum, [, value]) => sum + value, 0);
};

const p95For = (snapshot: AlertMetricsSnapshot, name: string): number => {
  const histograms = snapshot.histograms ?? {};
  const exact = histograms[name]?.p95;
  if (exact !== undefined) return exact;
  const matching = Object.entries(histograms).filter(([key]) => key.startsWith(`${name}{`));
  return matching.reduce((max, [, stats]) => Math.max(max, stats.p95), 0);
};

/** 判定三类告警；未超阈返回空数组。纯函数，不读时钟，不抛异常。 */
export function evaluateAlerts(input: {
  metrics: AlertMetricsSnapshot;
  queueBacklog: number;
  thresholds: AlertThresholds;
}): AlertSignal[] {
  const { metrics, queueBacklog, thresholds } = input;
  const signals: AlertSignal[] = [];
  const requests = sumMatching(metrics.counters, 'platform_http_requests');
  const failed = sumMatching(metrics.counters, 'platform_http_failures');
  const errorRate = requests > 0 ? failed / requests : 0;
  if (errorRate > thresholds.errorRate) {
    signals.push({
      rule: 'error-rate',
      level: 'critical',
      message: `错误率 ${(errorRate * 100).toFixed(1)}% 超过阈值 ${(thresholds.errorRate * 100).toFixed(1)}%`,
      observed: errorRate,
      threshold: thresholds.errorRate,
    });
  }
  const p95 = p95For(metrics, 'platform_http_duration_ms');
  if (p95 > thresholds.latencyP95Ms) {
    signals.push({
      rule: 'latency',
      level: 'warning',
      message: `HTTP 延迟 p95 ${p95}ms 超过阈值 ${thresholds.latencyP95Ms}ms`,
      observed: p95,
      threshold: thresholds.latencyP95Ms,
    });
  }
  if (queueBacklog > thresholds.queueBacklog) {
    signals.push({
      rule: 'queue-backlog',
      level: 'warning',
      message: `队列积压 ${queueBacklog} 条超过阈值 ${thresholds.queueBacklog}`,
      observed: queueBacklog,
      threshold: thresholds.queueBacklog,
    });
  }
  return signals;
}
