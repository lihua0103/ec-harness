/** OPS-01：告警投递通道——把判定出的告警真正发出去，并留下可核对的投递记录。
 *
 *  通道由部署配置给出，二选一或同时：
 *  - `PLATFORM_ALERT_LOG`：本地 NDJSON 追加（供采集器/值班脚本消费）；
 *  - `PLATFORM_ALERT_WEBHOOK`：HTTP POST 一条 JSON。
 *  未配置任何通道时如实返回 `NO_CHANNEL`，不假装已送达；投递失败只记 `FAILED` 与原因，
 *  不重试、不吞错——重试属部署侧告警系统职责，本模块只保证「发过/没发成」可核对。 */
import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { PlatformError } from '../registry.js';
import type { AlertSignal } from './alerts.js';

/** 一条告警的投递记录（也写入审计的字段来源）。 */
export interface AlertDeliveryRecord {
  deliveryId: string;
  at: string;
  rule: string;
  level: string;
  message: string;
  observed: number;
  threshold: number;
  channel: 'log' | 'webhook' | 'log+webhook';
  status: 'DELIVERED' | 'FAILED' | 'NO_CHANNEL';
  detail?: string;
}

/** 投递通道配置：空串按未配置处理。 */
export interface AlertDeliveryOptions {
  logPath?: string;
  webhookUrl?: string;
  at?: string;
}

const WEBHOOK = /^https?:\/\/[^\s]+$/;

/** webhook 投递超时（C-10）：对端挂起不再串行卡死后续告警；超时按 FAILED 如实记账，不重试。 */
const WEBHOOK_TIMEOUT_MS = 10_000;

const channelOf = (options: AlertDeliveryOptions): AlertDeliveryRecord['channel'] | undefined => {
  const hasLog = typeof options.logPath === 'string' && options.logPath.trim() !== '';
  const hasWebhook = typeof options.webhookUrl === 'string' && options.webhookUrl.trim() !== '';
  if (hasLog && hasWebhook) return 'log+webhook';
  if (hasLog) return 'log';
  if (hasWebhook) return 'webhook';
  return undefined;
};

/** 投递一组告警；返回逐条记录（顺序与入参一致）。webhook 地址非法时由调用方按配置拒绝。 */
export async function deliverAlerts(
  signals: readonly AlertSignal[],
  options: AlertDeliveryOptions = {},
): Promise<AlertDeliveryRecord[]> {
  const channel = channelOf(options);
  const at = options.at ?? new Date().toISOString();
  const records: AlertDeliveryRecord[] = [];
  for (const signal of signals) {
    const base = {
      deliveryId: `alert-${randomUUID()}`,
      at,
      rule: signal.rule,
      level: signal.level,
      message: signal.message,
      observed: signal.observed,
      threshold: signal.threshold,
    };
    if (channel === undefined) {
      records.push({ ...base, channel: 'log', status: 'NO_CHANNEL', detail: 'no channel configured' });
      continue;
    }
    let failed: string | undefined;
    if (options.logPath !== undefined && options.logPath.trim() !== '') {
      try {
        await appendFile(options.logPath, `${JSON.stringify(base)}\n`, 'utf8');
      } catch (error) {
        failed = `log: ${(error as Error).message}`;
      }
    }
    if (options.webhookUrl !== undefined && options.webhookUrl.trim() !== '') {
      try {
        // C-10：非法 scheme 先本地拒绝（fail-closed），再限时投递——对端挂起/慢响应不会
        // 串行卡死后续告警；失败只记 FAILED 与原因，不重试。
        assertWebhookUrl(options.webhookUrl);
        const response = await fetch(options.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(base),
          signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        });
        if (!response.ok) failed = `webhook: HTTP ${response.status}`;
      } catch (error) {
        failed = `webhook: ${(error as Error).message}`;
      }
    }
    records.push(failed === undefined
      ? { ...base, channel, status: 'DELIVERED' }
      : { ...base, channel, status: 'FAILED', detail: failed });
  }
  return records;
}

/** 校验 webhook 地址形状：非 http(s) 一律拒绝（避免把告警发到 file:// 等本地协议）。 */
export function assertWebhookUrl(url: string): void {
  if (!WEBHOOK.test(url)) throw new PlatformError('ALERT_CHANNEL_INVALID', url);
}
