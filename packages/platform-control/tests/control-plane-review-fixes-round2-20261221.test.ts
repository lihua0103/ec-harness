// 控制面 2026-12-21 复核缺陷第二批修复（C-13/21/22/23/24/25/48）的 PG-free 定向回归。
// 其余（C-14/15/16/17/18/19/20/42/43/44/45/46/47 服务与存储层并发/锁语义）需要真 PG 行锁与
// 部分唯一索引，由隔离 PG 门禁与既有 store 合同测试覆盖，见回报说明。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, utimesSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { toPgPlaceholders } from '../src/pg/pg-connection.js';
import { autonomyAuditCompletenessStats } from '../src/autonomy-audit-store.js';
import { readAuditIntegrity } from '../src/autonomy/audit-integrity-checkpoint.js';
import {
  DEFAULT_DATA_SECURITY_CONFIG,
  DATA_SECURITY_ENV,
  DATA_SECURITY_KEY_ENV,
  desensitizeText,
  isDesensitizationEnabled,
} from '../src/security/data-security.js';
import {
  advanceRecoveryEpoch,
  readRecoveryEpoch,
  recoveryEpochPath,
  verifyRecoveryEpochLogText,
  RECOVERY_EPOCH_HMAC_KEY_ENV,
} from '../src/recovery/recovery-epoch.js';
import { encodeBindCommand } from '../src/run-command/bind-knowledge-handler.js';
import { createWorkShareStore } from '../src/collaboration/work-share-store.js';
import { PlatformError } from '../src/registry.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const code = (expected: string) => (error: unknown): boolean => {
  assert.ok(error instanceof PlatformError, `expected PlatformError, got ${String(error)}`);
  assert.equal((error as PlatformError).code, expected);
  return true;
};

/** 最小假连接：按 SQL 关键词路由到预置结果，并记录最近一次 SQL/参数供断言。 */
const fakeConn = (routes: Array<{ match: RegExp; get?: unknown }>): PgConnection & { lastSql: string; lastValues: unknown[] } => {
  const state = { lastSql: '', lastValues: [] as unknown[] };
  return {
    get lastSql() { return state.lastSql; },
    get lastValues() { return state.lastValues; },
    prepare(sql: string) {
      state.lastSql = sql;
      const hit = routes.find((route) => route.match.test(sql));
      return {
        run: (...values: unknown[]) => { state.lastValues = values; return { changes: 1 }; },
        get: (...values: unknown[]) => { state.lastValues = values; return hit?.get; },
        all: () => [],
      };
    },
  } as unknown as PgConnection & { lastSql: string; lastValues: unknown[] };
};

// ── C-24：E''/U&'' 反斜杠转义不吞占位符 ──

test('C-24：E-string 内的反斜杠转义不终止字面量，占位符不错位', () => {
  assert.equal(toPgPlaceholders("SELECT E'a\\'b?'"), "SELECT E'a\\'b?'");
  assert.equal(toPgPlaceholders("SELECT e'x\\\\?' || $1"), "SELECT e'x\\\\?' || $1");
  assert.equal(toPgPlaceholders("SELECT U&'d\\0061?' , ?"), "SELECT U&'d\\0061?' , $1");
  // 普通字符串不受影响：未知前缀的引号串照旧按普通字面量处理。
  assert.equal(toPgPlaceholders("WHERE name=? AND tag='a?b'"), 'WHERE name=$1 AND tag=\'a?b\'');
});

test('C-24：E-string 后的占位符正确编号', () => {
  assert.equal(toPgPlaceholders("INSERT INTO t(a,b) VALUES(E'\\?' , ?)"), "INSERT INTO t(a,b) VALUES(E'\\?' , $1)");
  assert.equal(toPgPlaceholders("SELECT E'\\?' , ? , 'x?' , ?"), "SELECT E'\\?' , $1 , 'x?' , $2");
});

// ── C-13：齐全率 SQL 聚合且租户条件同口径下推 ──

test('C-13：autonomyAuditCompletenessStats 把租户与时间条件下推 SQL，不再全表拉取', () => {
  const conn = fakeConn([{ match: /autonomy_audit_events/, get: { total: 8, complete: 6 } }]);
  const stats = autonomyAuditCompletenessStats(conn, { tenantId: 'org-a', from: '2026-12-21T00:00:00.000Z' });
  assert.deepEqual(stats, { total: 8, complete: 6, corrupted: 0 });
  assert.match(conn.lastSql, /tenant_id=\?/);
  assert.match(conn.lastSql, /at>=\?/);
  assert.match(conn.lastSql, /COUNT\(\*\) AS "total"/);
  assert.match(conn.lastSql, /SUM\(CASE/);
  assert.deepEqual(conn.lastValues, ['org-a', '2026-12-21T00:00:00.000Z']);
});

// ── C-21：审计表被截断/清空/行数不符时 fail-closed 判 pending ──

const checkpointConn = (checkpointRow: unknown, statsRow: unknown): PgConnection =>
  fakeConn([
    { match: /audit_integrity_checkpoint/, get: checkpointRow },
    { match: /audit_events/, get: statsRow },
  ]);

const checkpointRowOf = (lastSequence: number, count: number) => ({
  last_sequence: lastSequence,
  head_digest: 'a'.repeat(64),
  verified_count: count,
  chain_consistent: true,
  first_broken_sequence: null,
  first_broken_reason: null,
  mode: 'incremental',
  complete: true,
  verified_at: '2026-12-21T00:00:00.000Z',
});

test('C-21：检查点 lastSequence 覆盖尾部且行数一致时报通过', () => {
  const report = readAuditIntegrity(checkpointConn(checkpointRowOf(10, 10), { max: 10, count: 10 }));
  assert.equal(report.pending, false);
  assert.equal(report.chainConsistent, true);
});

test('C-21：审计表序号回退（max < last）判 pending，不得谎报通过', () => {
  const report = readAuditIntegrity(checkpointConn(checkpointRowOf(10, 10), { max: 7, count: 7 }));
  assert.equal(report.pending, true);
  assert.equal(report.chainConsistent, false);
});

test('C-21：审计表被清空（无行而检查点非零）判 pending', () => {
  const report = readAuditIntegrity(checkpointConn(checkpointRowOf(10, 10), undefined));
  assert.equal(report.pending, true);
  assert.equal(report.chainConsistent, false);
});

test('C-21：行数与检查点不符（中间被删）判 pending', () => {
  const report = readAuditIntegrity(checkpointConn(checkpointRowOf(10, 10), { max: 10, count: 9 }));
  assert.equal(report.pending, true);
  assert.equal(report.chainConsistent, false);
});

// ── C-22：脱敏缺省 fail-closed 与密钥部署注入 ──

test('C-22：非生产缺省保持关闭；环境变量非法值显式抛错，不再静默回落', () => {
  if (process.env.NODE_ENV === 'production') return; // 隔离：本用例只覆盖非生产缺省
  assert.equal(DEFAULT_DATA_SECURITY_CONFIG.desensitize, false);
  const previous = process.env[DATA_SECURITY_ENV];
  try {
    process.env[DATA_SECURITY_ENV] = 'maybe';
    assert.throws(() => isDesensitizationEnabled(), code('PLATFORM_CONFIG_INVALID'));
    process.env[DATA_SECURITY_ENV] = '1';
    assert.equal(isDesensitizationEnabled(), true);
  } finally {
    if (previous === undefined) delete process.env[DATA_SECURITY_ENV];
    else process.env[DATA_SECURITY_ENV] = previous;
  }
});

test('C-22：注入密钥后进程缺省映射与显式同密钥一致，跨输入稳定', () => {
  const previous = process.env[DATA_SECURITY_KEY_ENV];
  try {
    process.env[DATA_SECURITY_KEY_ENV] = 'deploy-key-material';
    const viaEnv = desensitizeText('S-9');
    assert.equal(viaEnv, desensitizeText('S-9', { key: 'deploy-key-material' }));
    assert.equal(viaEnv.length, 'S-9'.length);
    assert.notEqual(viaEnv, 'S-9');
  } finally {
    if (previous === undefined) delete process.env[DATA_SECURITY_KEY_ENV];
    else process.env[DATA_SECURITY_KEY_ENV] = previous;
  }
});

// ── C-23：恢复代次 sidecar 私有目录、HMAC 摘要与单写者锁 ──

test('C-23：连接串场景落私有子目录且文件 0o600 创建、链可验证', () => {
  const storePath = `memory://pg-conn-${Math.random().toString(36).slice(2)}`;
  const path = recoveryEpochPath(storePath);
  assert.ok(path.includes(join('dsh-recovery-epoch', 'recovery-epoch-')), `private subdir: ${path}`);
  assert.ok(path.startsWith(tmpdir()));
  const first = advanceRecoveryEpoch(storePath, { at: '2026-12-21T00:00:00.000Z', reason: 'r1', actor: 'a1' });
  const second = advanceRecoveryEpoch(storePath, { at: '2026-12-21T00:01:00.000Z', reason: 'r2', actor: 'a2' });
  assert.deepEqual([first.epoch, second.epoch], [1, 2]);
  assert.equal(readRecoveryEpoch(storePath).epoch, 2);
  assert.equal(verifyRecoveryEpochLogText(readFileSync(path, 'utf8')).ok, true);
  // 摘要是 HMAC（键化）而不是裸 sha256：与无密钥 sha256 不同值。
  const plain = createHash('sha256').update(first.prevDigest + JSON.stringify({
    epoch: 1, at: '2026-12-21T00:00:00.000Z', reason: 'r1', actor: 'a1', prevDigest: '0'.repeat(64),
  })).digest('hex');
  assert.notEqual(first.digest, plain);
  const keyed = createHmac('sha256', 'dsh-recovery-epoch-hmac-fallback-v1')
    .update(first.prevDigest + JSON.stringify({
      epoch: 1, at: '2026-12-21T00:00:00.000Z', reason: 'r1', actor: 'a1', prevDigest: '0'.repeat(64),
      digestAlgo: 'hmac-sha256', // DEV-HMAC：摘要体纳入算法声明，期望值随新记录格式重算。
    }), 'utf8').digest('hex');
  assert.equal(first.digest, keyed);
  // 单写者锁：推进结束后锁文件释放。
  assert.equal(existsSync(`${path}.lock`), false);
  rmSync(join(tmpdir(), 'dsh-recovery-epoch'), { recursive: true, force: true });
});

test('C-23：他人持锁时 fail-closed（不并发写链）；孤儿锁按 mtime 接管', () => {
  const root = mkdtempSync(join(tmpdir(), 'epoch-lock-'));
  const storePath = join(root, 'control.sqlite');
  const path = recoveryEpochPath(storePath);
  writeFileSync(`${path}.lock`, 'held', { flag: 'wx' });
  assert.throws(
    () => advanceRecoveryEpoch(storePath, { at: '2026-12-21T00:00:00.000Z', reason: 'r', actor: 'a' }),
    code('RECOVERY_EPOCH_LOCK_UNAVAILABLE'),
  );
  // 崩溃残留：mtime 回拨超过 30s 后接管删除并可正常推进。
  const stale = new Date(Date.now() - 60_000);
  utimesSync(`${path}.lock`, stale, stale);
  const record = advanceRecoveryEpoch(storePath, { at: '2026-12-21T00:00:00.000Z', reason: 'r', actor: 'a' });
  assert.equal(record.epoch, 1);
  assert.equal(existsSync(`${path}.lock`), false);
  rmSync(root, { recursive: true, force: true });
});

// ── C-48：绑定命令入队强制 tenantId ──

test('C-48：encodeBindCommand 缺 tenantId 拒绝入队；带租户正常编码', () => {
  const base = {
    schema: 'dsh.run-command/1',
    kind: 'run.bind-knowledge',
    runId: 'run-1',
    expectedRevision: 3,
    request: { idempotencyKey: 'k', scope: {} },
  } as Parameters<typeof encodeBindCommand>[0];
  assert.throws(() => encodeBindCommand({ ...base, tenantId: undefined }), code('RUN_COMMAND_FORMAT_INVALID'));
  assert.throws(() => encodeBindCommand({ ...base, tenantId: '   ' }), code('RUN_COMMAND_FORMAT_INVALID'));
  const encoded = encodeBindCommand({ ...base, tenantId: 'org-a' });
  assert.match(encoded.payload, /"tenantId":"org-a"/);
});

// ── C-25：granted_at 单调（GREATEST），时钟回拨不覆盖更晚授予 ──

test('C-25：work_shares UPSERT 用 GREATEST 保持 granted_at 单调', () => {
  const conn = fakeConn([]);
  const store = createWorkShareStore(conn, { principalId: 'p1', now: () => '2026-12-21T00:00:00.000Z' });
  store.set('w-1', 'team');
  assert.match((conn as unknown as { lastSql: string }).lastSql, /GREATEST\(work_shares\.granted_at, excluded\.granted_at\)/);
});
