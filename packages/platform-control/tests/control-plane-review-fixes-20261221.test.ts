// 控制面 2026-12-21 复核缺陷修复（C-07/08/09/10/11/27/28 + DEV-01）的 PG-free 定向回归。
// 需要真 PG 的部分（C-29/C-30/C-31/32/33/34 服务与 HTTP 层）由隔离 PG 门禁覆盖，见回报说明。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isKnowledgeCurationRun } from '../src/scenarios/knowledge-curation.js';
import {
  createKnowledgeCurationJob,
  isValidCurationCaseId,
  type CurationCaseRef,
  type KnowledgeCurationDispatchPort,
} from '../src/learning/knowledge-curation-job.js';
import { isValidReviewCaseId } from '../src/learning/review-job.js';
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

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
};

const caseRef = (caseId: string, orgId = 'org-a'): CurationCaseRef => ({
  caseId,
  pluginId: 'dm-dvp',
  orgId,
});

// ── C-07：caseId 白名单（两个编排任务同口径） ──

test('C-07：isValidCurationCaseId/isValidReviewCaseId 拒绝路径穿越与分隔符，接受安全字符', () => {
  assert.equal(isValidCurationCaseId('case-1_2.3'), true);
  assert.equal(isValidCurationCaseId('../evil'), false);
  assert.equal(isValidCurationCaseId('a/b'), false);
  assert.equal(isValidCurationCaseId('a\\b'), false);
  assert.equal(isValidCurationCaseId('a..b'), false);
  assert.equal(isValidCurationCaseId('..'), false);
  assert.equal(isValidReviewCaseId('case-1'), true);
  assert.equal(isValidReviewCaseId('kcurate:case:1'), false);
});

test('C-07：非法 caseId 个案死信，不落盘不派发；合法个案才写上下文文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kcurate-c07-'));
  try {
    const dispatches: unknown[] = [];
    const job = createKnowledgeCurationJob({
      access: { pendingCases: async () => [] },
      dispatchRun: (async (request) => {
        dispatches.push(request);
        return {};
      }) as KnowledgeCurationDispatchPort,
      config: { enabled: true, contextDirectory: dir },
    });
    await job.handleCaseOpened(caseRef('kcurate-case/../evil'));
    await job.handleCaseOpened(caseRef('..'));
    const evilFile = join(dir, 'kcurate-case-..%2F..%2Fevil.json');
    await assert.rejects(readFile(evilFile));
    await assert.rejects(readFile(join(dir, '..', 'evil.json')));
    assert.equal(dispatches.length, 0);
    assert.ok((job.stats().case_id_rejected ?? 0) >= 2, '非法 id 必须计数可见');
    const ok = await job.handleCaseOpened(caseRef('case-ok'));
    assert.equal(ok.dispatched, 1);
    const written = JSON.parse(await readFile(join(dir, 'kcurate-case-case-ok.json'), 'utf8')) as { caseId: string };
    assert.equal(written.caseId, 'case-ok');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── C-08：curation Run 识别改严格形状 ──

test('C-08：isKnowledgeCurationRun 只认 kcurate:<caseId>:<attempt> 严格形状，前缀伪造不再放行', () => {
  assert.equal(isKnowledgeCurationRun({ input: { kind: 'knowledge-curation', launchId: 'kcurate:case-1:1' } }), true);
  assert.equal(isKnowledgeCurationRun({ input: { kind: 'knowledge-curation', launchId: 'kcurate:x' } }), false);
  assert.equal(isKnowledgeCurationRun({ input: { kind: 'knowledge-curation', launchId: 'kcurate:case-1:1:2' } }), false);
  assert.equal(isKnowledgeCurationRun({ input: { kind: 'knowledge-curation', launchId: 'xkcurate:case-1:1' } }), false);
  assert.equal(isKnowledgeCurationRun({ input: { kind: 'knowledge-curation', launchId: 'kcurate:' } }), false);
});

// ── C-09：同步占用预算/状态 + poll 串行互斥 ──

test('C-09：派发在飞时同 org 预算占满不超额；并发 poll 复用同一拍；派发失败回滚预算', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kcurate-c09-'));
  try {
    const outcomes = [deferred<{ ok: boolean }>(), deferred<{ ok: boolean }>()];
    let calls = 0;
    const failures: number[] = [];
    const job = createKnowledgeCurationJob({
      access: { pendingCases: async () => (calls === 0 ? [caseRef('case-a'), caseRef('case-b')] : []) },
      dispatchRun: (async (request) => {
        calls += 1;
        const index = request.case.caseId === 'case-a' ? 0 : 1;
        if (request.case.caseId === 'case-b' && failures.length === 0) {
          failures.push(1);
          throw new PlatformError('WORKER_UNAVAILABLE', 'synthetic dispatch refusal');
        }
        return { runId: `run-${request.case.caseId}`, outcome: outcomes[index].promise };
      }) as KnowledgeCurationDispatchPort,
      config: { enabled: true, contextDirectory: dir, maxConcurrentPerOrg: 1 },
    });
    // 第一拍：case-a 派发在飞（预算 o1=1），case-b 应被预算挡下（budget_deferred，不超额）。
    const first = await job.poll();
    assert.equal(first.dispatched, 1);
    assert.equal(job.stats().budget_deferred, 1, 'case-b 同 org 预算占满被暂存');
    // 并发第二拍不重入：两拍同值且不重复扫描/派发。
    const p1 = job.poll();
    const p2 = job.poll();
    assert.deepEqual(await p1, await p2);
    assert.equal(job.stats().dispatched, 1, '互斥期间不重复派发');
    // case-a 结算失败：预算回滚后 case-b 下一拍可派发（先失败一次进退避，再由失败回滚证明预算可用）。
    outcomes[0].resolve({ ok: false });
    await new Promise((resolveWait) => setTimeout(resolveWait, 0));
    assert.equal(job.stats().run_failed, 1);
    const next = await job.poll();
    assert.equal(next.dispatched, 0, 'case-b 派发合成失败，本拍计退避不计数');
    assert.equal(job.stats().retry_scheduled, 1, 'case-b 派发失败进退避');
    // 预算回滚证明：派发失败后，同 org 新个案可立即派发（占用已回滚，不再被失败占用卡死）。
    const after = await job.handleCaseOpened(caseRef('case-c'));
    assert.equal(after.dispatched, 1, '派发失败必须回滚预算占用');
    assert.equal(job.stats().dispatched, 2, '总派发数：case-a 与 case-c 各一次');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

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
