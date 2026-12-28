/** SIEM 出口模块测试（ENT-05）：文件/HTTP 两种出口与导出编排。
 *  覆盖：文件出口逐行落盘且字段最小化、目标不在获准清单、连接器类别/方向边界、限流截断、
 *  坏行跳过、HTTP 回环服务收行与非 2xx 抛错、未知 scheme 拒绝、文件父目录缺失不代建。
 *  全部合成数据与临时目录，不做任何真实对外推送。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { PlatformError } from '../src/registry.js';
import type { ConnectorDescriptor } from '../src/integration/connector-contract.js';
import { createOutboundThrottle } from '../src/integration/outbound-throttle.js';
import { exportAuditToSiem } from '../src/integration/siem-export.js';
import { resolveSiemSink } from '../src/integration/siem-sinks.js';

const connector = (patch: Partial<ConnectorDescriptor> = {}): ConnectorDescriptor => ({
  id: 'connector.siem-export',
  kind: 'siem',
  direction: 'outbound',
  purpose: '把审计事件推送至运维 SIEM',
  dataBoundary: '仅审计元数据，不含报告原文',
  idempotencyKey: 'audit-event-id',
  schemaVersion: 1,
  externalConfirmation: 'receipt',
  compensation: '对端按幂等键去重，误推事件由运维撤回',
  approvedTargets: ['siem.ops.internal'],
  clinicalWriteApproved: false,
  ...patch,
});

/** 单连接器目录：exportAuditToSiem 的连接器查询端口最小实现。 */
const directoryOf = (descriptor: ConnectorDescriptor) => ({
  get: (connectorId: string) => (connectorId === descriptor.id ? descriptor : undefined),
});

/** 合成审计导出行：带链摘要（prevDigest/digest），它们不得出现在信封里。 */
const auditLine = (sequence: number, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    sequence,
    actor: 'actor:siem-test',
    action: 'SYNTH_ACTION',
    target: `work-siem-${sequence}`,
    details: { note: `synthetic event ${sequence}` },
    created_at: '2026-01-01T00:00:00.000Z',
    correlation_id: `corr-${sequence}`,
    prevDigest: 'f'.repeat(64),
    digest: 'e'.repeat(64),
    ...extra,
  });

const generousThrottle = () => createOutboundThrottle({ limitPerWindow: 100, windowMs: 60_000, burst: 100 });

/** 抛出 PlatformError 的错误码；未抛或抛错类型时让测试显式失败。 */
const codeOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error) {
    if (error instanceof PlatformError) return error.code;
    throw error;
  }
  throw new Error('expected PlatformError but nothing was thrown');
};

test('文件出口送 3 行：文件恰有 3 行，信封只带白名单字段与幂等键，按 sequence 升序', async () => {
  const root = await mkdtemp(join(tmpdir(), 'siem-export-file-'));
  try {
    const target = `file:${join(root, 'audit.ndjson')}`;
    const connectors = directoryOf(connector({ approvedTargets: [target] }));
    const result = await exportAuditToSiem({
      connectors,
      connectorId: 'connector.siem-export',
      target,
      lines: [auditLine(2), auditLine(1), auditLine(3)],
      throttle: generousThrottle(),
    });
    assert.deepEqual(result, {
      connectorId: 'connector.siem-export',
      target,
      delivered: 3,
      skipped: 0,
      throttled: false,
      lastSequence: 3,
      headDigest: 'e'.repeat(64),
    });
    const text = await readFile(join(root, 'audit.ndjson'), 'utf8');
    const rows = text.split('\n').filter((row) => row !== '');
    assert.equal(rows.length, 3);
    const parsed = rows.map((row) => JSON.parse(row) as Record<string, unknown>);
    assert.deepEqual(
      parsed.map((row) => (row.event as Record<string, unknown>).sequence),
      [1, 2, 3],
    );
    for (const row of parsed) {
      assert.deepEqual(Object.keys(row).sort(), ['connectorId', 'emittedAt', 'event', 'idempotencyKey', 'schemaVersion']);
      assert.equal(row.schemaVersion, 1);
      assert.equal(row.idempotencyKey, `audit-event-id:${(row.event as Record<string, unknown>).sequence}`);
      assert.ok(typeof row.emittedAt === 'string' && !Number.isNaN(Date.parse(String(row.emittedAt))));
      const event = row.event as Record<string, unknown>;
      for (const key of Object.keys(event)) {
        assert.ok(
          ['sequence', 'created_at', 'action', 'actor', 'target', 'correlation_id', 'details'].includes(key),
          `unexpected event key ${key}`,
        );
      }
      // 链摘要属于导出完整性，不外送。
      assert.ok(!('prevDigest' in event) && !('digest' in event));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('目标不在获准清单内抛 INTEGRATION_TARGET_NOT_APPROVED', async () => {
  const connectors = directoryOf(connector());
  assert.equal(
    await codeOf(() => exportAuditToSiem({
      connectors,
      connectorId: 'connector.siem-export',
      target: 'file:/tmp/synthetic-other.ndjson',
      lines: [auditLine(1)],
      throttle: generousThrottle(),
    })),
    'INTEGRATION_TARGET_NOT_APPROVED',
  );
});

test('kind 不是 siem 或方向是 inbound 抛 INTEGRATION_CONNECTOR_INVALID', async () => {
  const identity = directoryOf(connector({ id: 'connector.identity-sync', kind: 'identity', direction: 'inbound', externalConfirmation: 'none' }));
  assert.equal(
    await codeOf(() => exportAuditToSiem({
      connectors: identity,
      connectorId: 'connector.identity-sync',
      target: 'siem.ops.internal',
      lines: [auditLine(1)],
      throttle: generousThrottle(),
    })),
    'INTEGRATION_CONNECTOR_INVALID',
  );
  const inboundSiem = directoryOf(connector({ direction: 'inbound' }));
  assert.equal(
    await codeOf(() => exportAuditToSiem({
      connectors: inboundSiem,
      connectorId: 'connector.siem-export',
      target: 'siem.ops.internal',
      lines: [auditLine(1)],
      throttle: generousThrottle(),
    })),
    'INTEGRATION_CONNECTOR_INVALID',
  );
  const unknown = directoryOf(connector());
  assert.equal(
    await codeOf(() => exportAuditToSiem({
      connectors: unknown,
      connectorId: 'connector.absent',
      target: 'siem.ops.internal',
      lines: [auditLine(1)],
      throttle: generousThrottle(),
    })),
    'INTEGRATION_CONNECTOR_NOT_FOUND',
  );
});

test('限流器上限 2 送 3 行：delivered 2、throttled true、lastSequence 等于第 2 行的 sequence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'siem-export-throttle-'));
  try {
    const target = `file:${join(root, 'audit.ndjson')}`;
    const connectors = directoryOf(connector({ approvedTargets: [target] }));
    let at = 0;
    const result = await exportAuditToSiem({
      connectors,
      connectorId: 'connector.siem-export',
      target,
      lines: [auditLine(1), auditLine(2), auditLine(3)],
      now: () => at,
      throttle: createOutboundThrottle({ limitPerWindow: 2, windowMs: 60_000, burst: 2 }),
    });
    assert.deepEqual(result, {
      connectorId: 'connector.siem-export',
      target,
      delivered: 2,
      skipped: 0,
      throttled: true,
      lastSequence: 2,
      headDigest: 'e'.repeat(64),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('坏行计入 skipped，不阻断后续行', async () => {
  const root = await mkdtemp(join(tmpdir(), 'siem-export-skip-'));
  try {
    const target = `file:${join(root, 'audit.ndjson')}`;
    const connectors = directoryOf(connector({ approvedTargets: [target] }));
    const result = await exportAuditToSiem({
      connectors,
      connectorId: 'connector.siem-export',
      target,
      lines: [auditLine(1), '{oops', '"plain"', auditLine(2)],
      throttle: generousThrottle(),
    });
    assert.equal(result.delivered, 2);
    assert.equal(result.skipped, 2);
    assert.equal(result.lastSequence, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('HTTP 出口：回环服务按行收 POST，头为 application/x-ndjson；非 2xx 抛错并带进度', async () => {
  const received: Array<{ method: string | undefined; contentType: string | undefined; body: string }> = [];
  let status = 200;
  const server: Server = createServer((req: IncomingMessage, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      received.push({ method: req.method, contentType: req.headers['content-type'], body });
      res.statusCode = status;
      res.end(status === 200 ? 'ok' : 'synthetic rejection');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const target = `http://127.0.0.1:${port}/ingest`;
  try {
    const connectors = directoryOf(connector({ approvedTargets: [target] }));
    const result = await exportAuditToSiem({
      connectors,
      connectorId: 'connector.siem-export',
      target,
      lines: [auditLine(1), auditLine(2)],
      throttle: generousThrottle(),
    });
    assert.equal(result.delivered, 2);
    assert.equal(received.length, 2);
    for (const [index, call] of received.entries()) {
      assert.equal(call.method, 'POST');
      assert.equal(call.contentType, 'application/x-ndjson');
      // 一次 POST 一行：正文不带换行，可整体解析成信封。
      assert.ok(!call.body.includes('\n'));
      const envelope = JSON.parse(call.body) as Record<string, unknown>;
      assert.equal(envelope.idempotencyKey, `audit-event-id:${index + 1}`);
      assert.equal(envelope.schemaVersion, 1);
    }
    // 非 2xx：第一行即失败，错误信息带上进度（已送出 0 条，最后序列 0）。
    status = 500;
    await assert.rejects(
      () => exportAuditToSiem({
        connectors,
        connectorId: 'connector.siem-export',
        target,
        lines: [auditLine(1)],
        throttle: generousThrottle(),
      }),
      (error: unknown) => error instanceof Error
        && error.message.includes('非 2xx')
        && error.message.includes('已送出 0 条')
        && error.message.includes('最后序列 0'),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('不支持的 scheme 抛 INTEGRATION_SINK_UNSUPPORTED，出口解析与编排两层都拒', async () => {
  assert.throws(
    () => resolveSiemSink('syslog://collector.internal:514'),
    (error: unknown) => error instanceof PlatformError && error.code === 'INTEGRATION_SINK_UNSUPPORTED',
  );
  const target = 'syslog://collector.internal:514';
  const connectors = directoryOf(connector({ approvedTargets: [target] }));
  assert.equal(
    await codeOf(() => exportAuditToSiem({
      connectors,
      connectorId: 'connector.siem-export',
      target,
      lines: [auditLine(1)],
      throttle: generousThrottle(),
    })),
    'INTEGRATION_SINK_UNSUPPORTED',
  );
});

test('文件出口的父目录不存在时抛错，不代建目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'siem-export-mkdir-'));
  try {
    const missing = join(root, 'not-created', 'audit.ndjson');
    assert.throws(() => resolveSiemSink(`file:${missing}`), /父目录不存在/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
