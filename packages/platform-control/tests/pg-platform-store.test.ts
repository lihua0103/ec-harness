/** PgPlatformStore 合同测试：连真实 PostgreSQL（测试库 ecpgstore_test），覆盖 16 个方法里的核心用例。
 *  每个用例前重建库并应用 control-schema.sql；并发 claim / audit 用子进程制造真并发。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PgConnection } from '../src/pg/pg-connection.js';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import { PlatformError } from '../src/registry.js';
import type { RunRecord } from '../src/store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = 'ecpgstore_test';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);

const NOW = '2026-01-01T00:00:00.000Z';
const BARRIER = { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false };
const NODE = process.execPath;
const TSX = join(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
const SRC = (file: string): string => pathToFileURL(join(process.cwd(), 'src/pg', file)).href;

let store: PgPlatformStore;
let tmp: string;

const runRecord = (runId: string, appId: string, idempotencyKey?: string): RunRecord => ({
  runId,
  workId: null,
  ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
  appId,
  appVersion: '1.0.0',
  releaseDigest: 'digest',
  planDigest: 'plan',
  inputDigest: 'input',
  input: { goal: runId },
  model: null,
  dispatchedThrough: null,
  result: null,
  snapshot: { runId, state: 'QUEUED', revision: 1, cancelRequested: false, fencingToken: 0, barrier: BARRIER },
  createdAt: NOW,
  updatedAt: NOW,
});

const resetDatabase = (): void => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    admin.exec(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    admin.close();
  }
  const conn = new PgConnection(DB_URL);
  try {
    conn.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
  } finally {
    conn.close();
  }
};

/** 同步小睡：测试主线程用（子进程真并发，主线程只需轮询）。 */
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms: number): void => { Atomics.wait(sleepBuffer, 0, 0, ms); };

const runChild = (scriptPath: string, args: string[]): Promise<{ stdout: string; code: number | null }> =>
  new Promise((resolve) => {
    execFile(NODE, ['--import', 'tsx', scriptPath, ...args], { cwd: process.cwd() }, (error, stdout) => {
      resolve({ stdout: String(stdout).trim(), code: error ? (error.code as number ?? 1) : 0 });
    });
  });

before(() => {
  resetDatabase();
  store = new PgPlatformStore(DB_URL);
  tmp = mkdtempSync(join(tmpdir(), 'pg-store-'));
});

after(() => {
  store?.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('① 实例化成功：构造函数连库并可用', () => {
  const row = store.auditList(0, 1);
  assert.equal(row.total, 0);
  assert.equal(store.writerLeaseStatus(), null);
});

test('② runInsert + runByIdempotencyKey 回读', () => {
  const run = runRecord('run-idem', 'app-a', 'idem-1');
  store.runInsert(run);
  const found = store.runByIdempotencyKey('app-a', 'idem-1');
  assert.ok(found);
  assert.equal(found!.runId, 'run-idem');
  assert.equal(found!.idempotencyKey, 'idem-1');
  assert.equal(store.runByIdempotencyKey('app-b', 'idem-1'), undefined);
});

test('③ transaction 提交与回滚', () => {
  store.transaction(() => store.runInsert(runRecord('run-commit', 'app-tx')));
  assert.ok(store.runGet('run-commit'));
  assert.throws(() => store.transaction(() => {
    store.runInsert(runRecord('run-rollback', 'app-tx'));
    throw new Error('boom');
  }), /boom/);
  assert.equal(store.runGet('run-rollback'), undefined);
});

test('④ 嵌套 savepoint 内层回滚外层保留', () => {
  store.transaction(() => {
    store.runInsert(runRecord('run-outer', 'app-nest'));
    assert.throws(() => store.transaction(() => {
      store.runInsert(runRecord('run-inner', 'app-nest'));
      throw new Error('inner-fail');
    }), /inner-fail/);
  });
  assert.ok(store.runGet('run-outer'));
  assert.equal(store.runGet('run-inner'), undefined);
});

test('⑤ outboxEnqueue + outboxClaim + outboxComplete 全流程', () => {
  store.outboxEnqueue('run-outbox', NOW);
  const claimed = store.outboxClaim('owner-1', NOW, 10, 30_000);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].state, 'CLAIMED');
  assert.equal(claimed[0].claimedBy, 'owner-1');
  store.outboxComplete(claimed[0].messageId, 'owner-1');
  const done = store.outboxGet(claimed[0].messageId);
  assert.equal(done!.state, 'DONE');
  assert.equal(done!.claimedBy, undefined);
});

test('⑥ outboxClaim 并发：SKIP LOCKED 跳过他人未提交行锁，多进程不重复认领', async () => {
  // 6a：另一个连接持有未提交行锁时，本连接 claim 立即跳过（SKIP LOCKED），不阻塞、不认领。
  store.outboxEnqueue('run-locked', NOW);
  const holder = join(tmp, 'holder.mjs');
  const ready = join(tmp, 'holder.ready');
  writeFileSync(holder, `
import { writeFileSync } from 'node:fs';
import { PgConnection } from ${JSON.stringify(SRC('pg-connection.js'))};
const conn = new PgConnection(${JSON.stringify(DB_URL)});
conn.transaction(() => {
  conn.prepare("SELECT * FROM outbox_messages WHERE state='PENDING' FOR UPDATE").all();
  writeFileSync(${JSON.stringify(ready)}, 'locked');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
});
conn.close();
`);
  const holderDone = runChild(holder, []);
  for (let i = 0; i < 100 && !existsSync(ready); i++) sleepSync(50);
  assert.ok(existsSync(ready), 'holder 未按时取得行锁');
  const started = Date.now();
  const skipped = store.outboxClaim('owner-lock', NOW, 10, 30_000);
  const elapsed = Date.now() - started;
  assert.equal(skipped.length, 0, '被锁行不应被认领');
  assert.ok(elapsed < 1500, `应跳过而非等待行锁，实测 ${elapsed}ms`);
  await holderDone;
  assert.equal(store.outboxClaim('owner-after', NOW, 10, 30_000).length, 1, '释放后应可认领');

  // 6b：三个子进程同时 claim 4 条消息，并集恰为 4 且无重复。
  for (let i = 0; i < 4; i++) store.outboxEnqueue(`run-race-${i}`, NOW);
  const claimer = join(tmp, 'claimer.mjs');
  const go = join(tmp, 'go');
  writeFileSync(claimer, `
import { existsSync } from 'node:fs';
import { PgPlatformStore } from ${JSON.stringify(SRC('pg-platform-store.js'))};
const store = new PgPlatformStore(${JSON.stringify(DB_URL)});
while (!existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
const claimed = store.outboxClaim('race-' + process.pid, ${JSON.stringify(NOW)}, 10, 30000);
store.close();
process.stdout.write(JSON.stringify(claimed.map((m) => m.messageId)));
`);
  const runs = [runChild(claimer, []), runChild(claimer, []), runChild(claimer, [])];
  sleepSync(300);
  writeFileSync(go, 'go');
  const results = await Promise.all(runs);
  const ids = results.flatMap((r) => JSON.parse(r.stdout || '[]') as string[]);
  assert.equal(new Set(ids).size, ids.length, '不应重复认领');
  assert.equal(ids.length, 4, `并集应覆盖全部 4 条，实测 ${ids.length}`);
});

test('⑦ audit 写入后可读；并发 audit 不产生 sequence 冲突', async () => {
  store.audit('actor-a', 'test.action', 'target-1', { n: 1 });
  const listed = store.auditList(0, 10);
  assert.equal(listed.total, 1);
  assert.equal(listed.items[0].action, 'test.action');
  assert.deepEqual(listed.items[0].details, { n: 1 });

  const writer = join(tmp, 'audit-writer.mjs');
  writeFileSync(writer, `
import { PgPlatformStore } from ${JSON.stringify(SRC('pg-platform-store.js'))};
const store = new PgPlatformStore(${JSON.stringify(DB_URL)});
const start = Number(process.argv[2]);
for (let i = 0; i < 20; i++) store.audit('conc', 'conc.append', 'target-conc', { i: start + i });
store.close();
`);
  const results = await Promise.all([runChild(writer, ['0']), runChild(writer, ['100']), runChild(writer, ['200'])]);
  assert.deepEqual(results.map((r) => r.code), [0, 0, 0]);
  const all = store.auditList(0, 1000);
  assert.equal(all.total, 61, '1 条基线 + 60 条并发');
  const sequences = all.items.map((row) => row.sequence);
  assert.equal(new Set(sequences).size, sequences.length, 'sequence 不应重复');
});

test('⑧ dispatchClaimAcquire 同 runId 第二次失败', () => {
  assert.equal(store.dispatchClaimAcquire('run-claim', 'launch-1', 1, NOW, 60_000), true);
  assert.equal(store.dispatchClaimAcquire('run-claim', 'launch-2', 2, NOW, 60_000), false);
});

test('⑨ projectLedgerOpenIdempotent 同键异体抛 IDEMPOTENCY_KEY_CONFLICT', () => {
  const base = {
    ledgerId: 'ledger-1',
    projectId: 'proj-1',
    runId: 'run-ledger',
    inputRevision: 'rev-1',
    entries: [{
      entryId: 'entry-1',
      kind: 'METHOD_APPLIED' as const,
      situationFingerprint: 'fp-1',
      evidenceRefs: [],
      outcome: 'APPLIED' as const,
    }],
    createdBy: 'actor-1',
    at: NOW,
  };
  const first = store.projectLedgerOpenIdempotent(base);
  assert.equal(first.created, true);
  const again = store.projectLedgerOpenIdempotent(base);
  assert.equal(again.created, false);
  assert.throws(
    () => store.projectLedgerOpenIdempotent({ ...base, ledgerId: 'ledger-2' }),
    (error: unknown) => error instanceof PlatformError && error.code === 'IDEMPOTENCY_KEY_CONFLICT',
  );
});

/** 租约用例前清空两张租约表：用例之间互不影响。 */
const clearLease = (): void => {
  const conn = new PgConnection(DB_URL);
  try {
    conn.exec('DELETE FROM writer_handoffs; DELETE FROM writer_lease;');
  } finally {
    conn.close();
  }
};

const readHandoffs = (): Array<{ from_owner: string | null; to_owner: string; epoch: string | number; reason: string }> => {
  const conn = new PgConnection(DB_URL);
  try {
    return conn.prepare('SELECT from_owner, to_owner, epoch, reason FROM writer_handoffs ORDER BY sequence').all() as Array<{
      from_owner: string | null; to_owner: string; epoch: string | number; reason: string;
    }>;
  } finally {
    conn.close();
  }
};

test('⑩ 带 writerLease 构造不再抛 WRITER_LEASE_LOST', () => {
  clearLease();
  const leased = new PgPlatformStore({ connectionString: DB_URL, writerLease: { ttlMs: 30_000, heartbeatMs: 10_000 } });
  try {
    const status = leased.writerLeaseStatus();
    assert.ok(status, '启用租约后 writerLeaseStatus 不应为 null');
    assert.equal(status!.epoch, 1);
    assert.equal(readHandoffs().length, 0, '首次取租约不写 handoff');
  } finally {
    leased.close();
  }
});

test('⑪ 租约被持期间第二实例开库抛 WRITER_LEASE_HELD，交接不新增', () => {
  clearLease();
  const holder = new PgPlatformStore({ connectionString: DB_URL, writerLease: { ttlMs: 30_000, heartbeatMs: 10_000 } });
  try {
    assert.throws(
      () => new PgPlatformStore({ connectionString: DB_URL, writerLease: { ttlMs: 30_000, heartbeatMs: 10_000 } }),
      (error: unknown) => error instanceof PlatformError && error.code === 'WRITER_LEASE_HELD',
    );
    assert.equal(readHandoffs().length, 0);
  } finally {
    holder.close();
  }
});

test('⑫ TTL 过期后新实例接管：epoch+1，handoff reason=owner_dead', () => {
  clearLease();
  const dying = new PgPlatformStore({ connectionString: DB_URL, writerLease: { ttlMs: 400, heartbeatMs: 0 } });
  const dyingStatus = dying.writerLeaseStatus();
  try {
    sleepSync(550);
    const taker = new PgPlatformStore({ connectionString: DB_URL, writerLease: { ttlMs: 30_000, heartbeatMs: 10_000 } });
    try {
      assert.equal(taker.writerLeaseStatus()!.epoch, 2);
      const last = readHandoffs().at(-1);
      assert.equal(last?.reason, 'owner_dead');
      assert.equal(last?.from_owner, dyingStatus!.owner);
    } finally {
      taker.close();
    }
  } finally {
    dying.close();
  }
});

test('⑬ close 释放租约：owner 清空、released_at 落库、handoff reason=released', () => {
  clearLease();
  const first = new PgPlatformStore({ connectionString: DB_URL, writerLease: { ttlMs: 30_000, heartbeatMs: 10_000 } });
  const firstStatus = first.writerLeaseStatus();
  first.close();
  const conn = new PgConnection(DB_URL);
  try {
    const row = conn.prepare('SELECT owner, released_at FROM writer_lease WHERE lease_id=1').get() as
      { owner: string | null; released_at: string | null } | undefined;
    assert.equal(row?.owner, null);
    assert.ok(row?.released_at);
  } finally {
    conn.close();
  }
  const last = readHandoffs().at(-1);
  assert.equal(last?.reason, 'released');
  assert.equal(last?.from_owner, firstStatus!.owner);
});

test('⑭ 过期被接管后旧实例事务写抛 WRITER_LEASE_LOST', () => {
  clearLease();
  const old = new PgPlatformStore({ connectionString: DB_URL, writerLease: { ttlMs: 400, heartbeatMs: 0 } });
  try {
    sleepSync(550);
    const taker = new PgPlatformStore({ connectionString: DB_URL, writerLease: { ttlMs: 30_000, heartbeatMs: 10_000 } });
    try {
      assert.throws(
        () => old.transaction(() => old.modelCatalogPut({
          catalogId: 'catalog-wr04', runtimeBundleDigest: 'd'.repeat(64), entries: [],
          catalogDigest: 'd'.repeat(64), createdAt: NOW, updatedAt: NOW,
        })),
        (error: unknown) => error instanceof PlatformError && error.code === 'WRITER_LEASE_LOST',
      );
      assert.equal(old.modelCatalogGet(), undefined, '旧写者不应写入 model_catalog');
    } finally {
      taker.close();
    }
  } finally {
    old.close();
  }
});
