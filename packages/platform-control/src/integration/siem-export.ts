/** ENT-05 SIEM 出口编排：把审计导出行按连接器声明的获准目标最小化字段后送出。
 *
 *  顺序不含糊：先看连接器（存在、siem 类、出站/双向），再按目标放行（assertOpenForTarget），
 *  然后逐行解析 → 白名单 → 按 sequence 升序 → 组装信封 → 限流 → 投递。三件事是合同：
 *  - 字段最小化：信封 event 只带白名单字段，导出行的链摘要（prevDigest/digest）不外送；
 *  - 幂等键：audit-event-id:<sequence>，对端对重复推送按它去重；
 *  - 限流：每送一行前过出站令牌桶；超限就地停下（throttled=true，不抛错），已送出的保留，
 *    未送的留给调用方从 lastSequence+1 继续，而不是把对端打满。
 */
import { PlatformError } from '../registry.js';
import { assertOpenForTarget, type ConnectorDescriptor } from './connector-contract.js';
import { assertWithinOutboundLimit, createOutboundThrottle, type OutboundThrottle } from './outbound-throttle.js';
import { resolveSiemSink } from './siem-sinks.js';

/** 连接器查询端口：只需要按 ID 取一条；登记台账 ConnectorStore 同形满足，
 *  声明目录（get 直接返回 ConnectorDescriptor）也满足——SIEM 出口按声明裁决类别与获准目标。 */
export interface SiemConnectorDirectory {
  get(connectorId: string): unknown;
}

/** 一次导出的结论：delivered 是已送出行数；throttled=true 表示被限流截断，未送行从
 *  lastSequence+1 续传；skipped 是解析失败或缺少 sequence 的坏行数（不算失败）。
 *  headDigest（C-31）是本页链尾摘要：翻页续传时调用方原样回传，导出端校验后作下一页链初值。 */
export interface SiemExportResult {
  connectorId: string;
  target: string;
  delivered: number;
  skipped: number;
  throttled: boolean;
  lastSequence: number;
  headDigest?: string;
}

export interface SiemExportInput {
  connectors: SiemConnectorDirectory;
  connectorId: string;
  target: string;
  lines: readonly string[];
  /** 时钟（毫秒），供限流与 emittedAt；缺省取真实时间。 */
  now?: () => number;
  /** 出站令牌桶；缺省用模块级默认实例。 */
  throttle?: OutboundThrottle;
  /** 注入 fetch 便于测试 HTTP 出口；缺省用全局 fetch。 */
  fetchImpl?: typeof fetch;
}

// 信封 event 的白名单是下面 eventOf 里的显式字段集：sequence、created_at、action、actor、
// target、correlation_id、details；created_at/correlation_id 兼容导出行的驼峰拼写。
// 模块级默认限流器：路由每次调用复用同一个实例，按连接器的令牌桶跨请求才有限流意义；
// 若每次调用新建实例，等于不限速。
const defaultThrottle = createOutboundThrottle();

/** 解析一行导出为白名单 event；坏行（解析失败、非对象、缺 sequence）返回 undefined 计入 skipped。 */
const eventOf = (line: string): Record<string, unknown> | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const row = parsed as Record<string, unknown>;
  const sequence = Number(row.sequence);
  if (!Number.isSafeInteger(sequence)) return undefined;
  const event: Record<string, unknown> = {
    sequence,
    action: row.action,
    actor: row.actor,
    target: row.target,
    details: row.details,
  };
  const createdAt = row.created_at ?? row.createdAt;
  if (createdAt !== undefined) event.created_at = createdAt;
  const correlationId = row.correlation_id ?? row.correlationId;
  if (correlationId !== undefined) event.correlation_id = correlationId;
  return event;
};

/** 把审计导出行送进 SIEM。输入见 SiemExportInput；返回 SiemExportResult；
 *  副作用：按目标写文件或发 HTTP。连接器/目标校验失败抛 PlatformError；sink.send 抛错时
 *  把已送出条数与 lastSequence 写进错误信息后抛出；限流截断不抛错。 */
export async function exportAuditToSiem(input: SiemExportInput): Promise<SiemExportResult> {
  const { connectors, connectorId, target, lines } = input;
  const now = input.now ?? (() => Date.now());
  const throttle = input.throttle ?? defaultThrottle;
  const record = connectors.get(connectorId);
  if (record === undefined || record === null) {
    throw new PlatformError('INTEGRATION_CONNECTOR_NOT_FOUND', connectorId);
  }
  const descriptor = record as Partial<ConnectorDescriptor>;
  const outboundLike = descriptor.direction === 'outbound' || descriptor.direction === 'bidirectional';
  if (descriptor.kind !== 'siem' || !outboundLike) {
    throw new PlatformError('INTEGRATION_CONNECTOR_INVALID', `${connectorId}: SIEM 出口只接受出站/双向的 siem 连接器`);
  }
  assertOpenForTarget(record as ConnectorDescriptor, target, 'write');
  const sink = resolveSiemSink(target, { fetchImpl: input.fetchImpl });
  const events: Array<Record<string, unknown>> = [];
  let skipped = 0;
  for (const line of lines) {
    const event = eventOf(line);
    if (event === undefined) skipped += 1;
    else events.push(event);
  }
  // C-31：从导出行取本页链尾摘要（最后一行携带的 digest，64 位 hex 才可信）；调用方翻页
  // 续传时把它原样回传 headDigest，导出端校验后作下一页哈希链初值，跨页篡改才可发现。
  let headDigest: string | undefined;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const row = JSON.parse(lines[i] ?? '') as { digest?: unknown };
      if (typeof row.digest === 'string' && /^[0-9a-f]{64}$/.test(row.digest)) {
        headDigest = row.digest;
        break;
      }
    } catch { /* 坏行：继续向前找，不影响发送 */ }
  }
  // 导出侧已按 sequence 升序，这里再排一次：坏行剔除后仍保证单调，续传游标才可信。
  events.sort((a, b) => (a.sequence as number) - (b.sequence as number));
  let delivered = 0;
  let lastSequence = 0;
  let throttled = false;
  try {
    for (const event of events) {
      const at = now();
      try {
        assertWithinOutboundLimit(throttle, connectorId, at);
      } catch (error) {
        // 限流不是失败：就地停下，把进度留给调用方续传，而不是重试打满对端。
        if (error instanceof PlatformError && error.code === 'INTEGRATION_RATE_LIMITED') {
          throttled = true;
          break;
        }
        throw error;
      }
      const envelope = {
        schemaVersion: 1,
        connectorId,
        emittedAt: new Date(at).toISOString(),
        idempotencyKey: `audit-event-id:${String(event.sequence)}`,
        event,
      };
      try {
        await sink.send(JSON.stringify(envelope));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`SIEM 出口发送失败（已送出 ${delivered} 条，最后序列 ${lastSequence}）：${reason}`);
      }
      delivered += 1;
      lastSequence = event.sequence as number;
    }
  } finally {
    await sink.close();
  }
  return {
    connectorId,
    target,
    delivered,
    skipped,
    throttled,
    lastSequence,
    ...(headDigest !== undefined ? { headDigest } : {}),
  };
}
