/** OPS-01：告警投递通道与真实触发记录。
 *  - 判定出的告警真正发到配置通道（NDJSON / webhook），逐条留投递记录与审计；
 *  - 未配置通道如实回 NO_CHANNEL，不假装送达；webhook 地址非法按配置错误拒绝。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import type { Principal } from '../src/policy.js';
import { PlatformError } from '../src/registry.js';
import { metrics } from '../src/observability.js';
import { assertWebhookUrl, deliverAlerts } from '../src/ops/alert-delivery.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const operator: Principal = { actorId: 'session:ops01', kind: 'operator' };

const signal = (rule: 'error-rate' | 'latency' | 'queue-backlog') => ({
  rule,
  level: 'warning' as const,
  message: `${rule} 超阈`,
  observed: 2,
  threshold: 1,
});

test('OPS-01：告警写入 NDJSON 通道并回 DELIVERED', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ops01-alert-'));
  try {
    const logPath = join(root, 'alerts.ndjson');
    const records = await deliverAlerts([signal('error-rate'), signal('latency')], { logPath, at: '2026-12-12T00:00:00.000Z' });
    assert.deepEqual(records.map((record) => record.status), ['DELIVERED', 'DELIVERED']);
    assert.deepEqual(records.map((record) => record.channel), ['log', 'log']);
    const lines = (await readFile(logPath, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]!).rule, 'error-rate');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('OPS-01：未配置通道如实回 NO_CHANNEL，不假装送达', async () => {
  const records = await deliverAlerts([signal('queue-backlog')]);
  assert.equal(records.length, 1);
  assert.equal(records[0]!.status, 'NO_CHANNEL');
});

test('OPS-01：webhook 地址非法按配置错误拒绝', () => {
  assert.throws(() => assertWebhookUrl('file:///etc/passwd'), (error: unknown) =>
    error instanceof PlatformError && error.code === 'ALERT_CHANNEL_INVALID');
  assert.doesNotThrow(() => assertWebhookUrl('https://alerts.example.com/hook'));
});

test('OPS-01：真实触发一条告警——投递记录、审计与指标一致', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ops01-trigger-'));
  const logPath = join(root, 'alerts.ndjson');
  process.env.PLATFORM_ALERT_LOG = logPath;
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    requireArtifacts: false,
  });
  try {
    // 造出真实的超阈样本：错误率 2/2=100%，p95 5000ms。
    metrics.counter('platform_http_requests', { route: '/ops01' }, 2);
    metrics.counter('platform_http_failures', { route: '/ops01' }, 2);
    metrics.observe('platform_http_duration_ms', 5000);
    const report = await service.notifyAlerts(operator, { errorRate: 0.5, latencyP95Ms: 2000, queueBacklog: 100 });
    assert.ok(report.alerts.length >= 2, '至少错误率与延迟两条真实告警');
    assert.ok(report.deliveries.every((delivery) => delivery.status === 'DELIVERED'));
    const lines = (await readFile(logPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.length, report.deliveries.length, '每条告警都落一条通道记录');
    const audits = (service as unknown as { store: { db: PgConnection } }).store.db
      .prepare("SELECT target FROM audit_events WHERE action='ALERT_NOTIFIED'").all();
    assert.equal(audits.length, report.deliveries.length, '每条投递都留审计');
  } finally {
    delete process.env.PLATFORM_ALERT_LOG;
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
