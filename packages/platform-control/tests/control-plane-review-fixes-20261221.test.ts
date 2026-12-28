// 控制面 2026-12-21 复核缺陷修复（C-07/08/09/10/11/27/28 + DEV-01）的 PG-free 定向回归。
// 需要真 PG 的部分（C-29/C-30/C-31/32/33/34 服务与 HTTP 层）由隔离 PG 门禁覆盖，见回报说明。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertWebhookUrl, deliverAlerts } from '../src/ops/alert-delivery.js';
import { findIdempotent, idempotencyScope, recordIdempotent } from '../src/api-data/idempotency-store.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { assertEgressAllowlist } from '../src/child-worker.js';
import { validateModelCatalog } from '../src/models.js';
import { isSourceRevisionAhead, isSourceRevisionStale } from '../src/delivery/handoff-validation.js';
import { PlatformError } from '../src/registry.js';

const code = (expected: string) => (error: unknown): boolean => {
  assert.ok(error instanceof PlatformError, `expected PlatformError, got ${String(error)}`);
  assert.equal((error as PlatformError).code, expected);
  return true;
};


// ── C-10：webhook 投递先本地校验地址，再限时投递 ──

test('C-10：非法 scheme 本地拒绝计 FAILED；合法投递带 AbortSignal 超时', async () => {
  const records = await deliverAlerts([
    { rule: 'error-rate', level: 'warning', message: 'bad url', observed: 1, threshold: 1 },
    { rule: 'latency', level: 'critical', message: 'good url', observed: 1, threshold: 1 },
  ], { webhookUrl: 'ftp://alerts.example.com/hook' });
  assert.equal(records[1]?.status, 'FAILED', '非法地址不投递');
  assert.ok((records[1]?.detail ?? '').includes('ftp://'), `detail 记原因，实际 ${String(records[1]?.detail)}`);
  const originalFetch = globalThis.fetch;
  let seenSignal: AbortSignal | undefined;
  globalThis.fetch = (async (_url: unknown, init?: { signal?: AbortSignal }) => {
    seenSignal = init?.signal;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    const okRecords = await deliverAlerts([
      { rule: 'queue-backlog', level: 'warning', message: 'ok', observed: 1, threshold: 1 },
    ], { webhookUrl: 'https://alerts.example.com/hook' });
    assert.equal(okRecords[0]?.status, 'DELIVERED');
    assert.ok(seenSignal instanceof AbortSignal, '投递必须带超时 signal');
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.throws(() => assertWebhookUrl('file:///etc/passwd'), code('ALERT_CHANNEL_INVALID'));
});

// ── C-11：幂等记录按策略写 expires_at 并节流清理，读取忽略过期行 ──

test('C-11：recordIdempotent 写非空 expires_at（TTL 24h）并触发过期清理；findIdempotent 过滤过期行', () => {
  const calls: Array<{ sql: string; args: unknown[] }> = [];
  const conn = {
    migratedControlSchema: true,
    exec: (sql: string) => { calls.push({ sql, args: [] }); },
    prepare: (sql: string) => ({
      get: (...args: unknown[]) => { calls.push({ sql, args }); return undefined; },
      all: (...args: unknown[]) => { calls.push({ sql, args }); return []; },
      run: (...args: unknown[]) => { calls.push({ sql, args }); return { changes: 1 }; },
    }),
  } as unknown as PgConnection;
  const scope = idempotencyScope({ key: 'k1', tenant: 't', subject: 's' }, 'run.create', 'work');
  recordIdempotent(conn, scope, 'digest', 'ref-1');
  const insert = calls.find((call) => call.sql.includes('INSERT INTO idempotency_records'));
  assert.ok(insert, '登记必须执行 INSERT');
  const createdAt = String(insert?.args[7]);
  const expiresAt = String(insert?.args[8]);
  assert.notEqual(expiresAt, 'null', 'expires_at 不再恒为 NULL');
  const ttl = Date.parse(expiresAt) - Date.parse(createdAt);
  assert.ok(Math.abs(ttl - 24 * 60 * 60 * 1000) < 1000, `expires_at = created_at + 24h，实际 ${String(ttl)}ms`);
  const purge = calls.find((call) => call.sql.startsWith('DELETE FROM idempotency_records'));
  assert.ok(purge, '登记路径必须顺带清理过期行');
  assert.ok(purge?.sql.includes('expires_at') && purge?.sql.includes('created_at'), '清理覆盖显式过期与存量 NULL 行');
  const read = findIdempotent(conn, scope);
  assert.equal(read, null, '合成连接无行时返回 null');
  const select = calls.find((call) => call.sql.includes('SELECT request_digest'));
  assert.ok(select?.sql.includes('expires_at > ?') && select?.sql.includes('created_at > ?'), '读取必须过滤过期行');
});

// ── C-27：出网白名单 fail-closed（无条件校验的函数契约回归） ──

test('C-27：声明出网主机而 allowlist 未配置必须拒绝；空声明或显式 * 放行', () => {
  const patch = '- id: bundle\n  config:\n    baseURL: https://api.example.com/v1\n';
  assert.throws(() => assertEgressAllowlist([patch], []), code('WORKER_EGRESS_NOT_ALLOWLISTED'));
  assert.throws(() => assertEgressAllowlist([patch], ['other.example.com']), code('WORKER_EGRESS_NOT_ALLOWLISTED'));
  assert.doesNotThrow(() => assertEgressAllowlist([patch], ['api.example.com']));
  assert.doesNotThrow(() => assertEgressAllowlist([patch], ['*']));
  assert.doesNotThrow(() => assertEgressAllowlist([], []));
});

// ── C-28：模型目录 region 进封闭键白名单并校验回填 ──

const catalogWithRegion = (region: unknown) => validateModelCatalog({
  catalogId: 'catalog-1',
  runtimeBundleDigest: 'a'.repeat(64),
  entries: [
    {
      selectionId: 'route-1',
      provider: 'provider-1',
      model: 'model-1',
      displayName: 'Synthetic Route',
      adapter: 'adapter-1',
      enabled: true,
      verification: 'unverified',
      ...(region !== undefined ? { region } : {}),
    },
  ],
});

test('C-28：region 声明被接受并回填；非法 region 拒绝；未声明不回填', () => {
  const entry = catalogWithRegion('cn-north').entries[0];
  assert.equal(entry.region, 'cn-north', 'I18-02 消费端必须拿到部署声明的 region');
  assert.equal(catalogWithRegion(undefined).entries[0]?.region, undefined);
  assert.throws(() => catalogWithRegion(''), code('MODEL_CATALOG_INVALID'));
  assert.throws(() => catalogWithRegion(42), code('MODEL_CATALOG_INVALID'));
});

// ── DEV-01：来源修订超前方向必须判为错配 ──

test('DEV-01：sourceRevision 落后判 STALE、超前判 AHEAD、相等两者皆否', () => {
  const view = (sourceRevision: number) => ({ schemaVersion: 1, sourceRevision });
  assert.equal(isSourceRevisionStale(view(1), 2), true);
  assert.equal(isSourceRevisionStale(view(2), 2), false);
  assert.equal(isSourceRevisionAhead(view(3), 2), true, '超前修订不再放行');
  assert.equal(isSourceRevisionAhead(view(2), 2), false);
  assert.equal(isSourceRevisionStale(view(3), 2), false);
  assert.equal(isSourceRevisionAhead(view(1), 2), false);
  assert.throws(() => isSourceRevisionAhead(view(1), 0), code('HANDOFF_INPUT_INVALID'));
});
