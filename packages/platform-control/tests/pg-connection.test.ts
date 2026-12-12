import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PgConnection, toPgPlaceholders } from '../src/pg/pg-connection.js';
import { SyncBridge } from '../src/pg/pg-sync-bridge.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
/** 库名每次运行唯一：固定库名在并发跑文件或上一次残留时会撞 pg_database_datname_index，
 *  或建库后被别的进程删掉。后缀带 pid 便于清理核对。 */
const randomSuffix = (): string => Math.random().toString(36).slice(2, 8);
const TEST_DB = `ecpg_sync_test_${process.pid}_${randomSuffix()}`;
const WORKER_URL = new URL('../src/pg/pg-connection-worker.mjs', import.meta.url);

function connectionString(database: string): string {
  return `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
}

/** DROP/CREATE DATABASE 的残留容错：目标库仍有会话（55006）、同名库已存在（42P04）、
 *  并发建同名库（23505）各重试一次；其余错误原样抛出。 */
const TRANSIENT_DDL_CODES = new Set(['55006', '42P04', '23505']);

function recreateDatabase(): void {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
        admin.exec(`CREATE DATABASE ${TEST_DB}`);
        return;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (attempt > 0 || code === undefined || !TRANSIENT_DDL_CODES.has(code)) throw error;
      }
    }
  } finally {
    admin.close();
  }
}

function dropDatabase(): void {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  } catch {
    // 清理容错：残留会话让 DROP 失败时留库不影响下次运行（库名每次唯一）。
  } finally {
    admin.close();
  }
}

function resetDatabase(): void {
  recreateDatabase();
}

after(() => {
  dropDatabase();
});

function createSchema(conn: PgConnection): void {
  conn.exec('DROP TABLE IF EXISTS sync_items');
  conn.exec(`CREATE TABLE sync_items (
    id integer PRIMARY KEY,
    label text NOT NULL,
    code text NOT NULL,
    CONSTRAINT sync_items_code_key UNIQUE (code)
  )`);
}

test('toPgPlaceholders 纯函数', () => {
  assert.equal(toPgPlaceholders('SELECT * FROM t WHERE a=? AND b=?'), 'SELECT * FROM t WHERE a=$1 AND b=$2');
  assert.equal(toPgPlaceholders('SELECT ?'), 'SELECT $1');
  assert.equal(toPgPlaceholders("SELECT '?' AS q, ? AS v"), "SELECT '?' AS q, $1 AS v");
  assert.equal(toPgPlaceholders('SELECT "a?" FROM t WHERE b=?'), 'SELECT "a?" FROM t WHERE b=$1');
  assert.equal(toPgPlaceholders("SELECT 'it''s ?' || ?"), "SELECT 'it''s ?' || $1");
  assert.equal(toPgPlaceholders('SELECT ? -- ? comment\n, ?'), 'SELECT $1 -- ? comment\n, $2');
  assert.equal(toPgPlaceholders('SELECT /* ? */ ?'), 'SELECT /* ? */ $1');
  assert.equal(toPgPlaceholders('SELECT $$?$$, ?'), 'SELECT $$?$$, $1');
  assert.equal(toPgPlaceholders('SELECT $tag$?$tag$, ?'), 'SELECT $tag$?$tag$, $1');
});

test('建表 / insert / select 回读', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    conn.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(1, 'alpha', 'A1');
    const row = conn.prepare('SELECT id,label,code FROM sync_items WHERE id=?').get(1);
    assert.deepEqual(row, { id: 1, label: 'alpha', code: 'A1' });
    const all = conn.prepare('SELECT code FROM sync_items ORDER BY id').all();
    assert.deepEqual(all, [{ code: 'A1' }]);
    const changed = conn.prepare('UPDATE sync_items SET label=? WHERE id=?').run('beta', 1);
    assert.equal(changed.changes, 1);
  } finally {
    conn.close();
  }
});

test('transaction 内抛错全部回滚（事务泄漏防护）', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    assert.throws(() => conn.transaction(() => {
      conn.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(2, 'inside', 'B1');
      throw new Error('boom');
    }), /boom/);
    assert.equal(conn.prepare('SELECT count(*)::int AS n FROM sync_items').get()?.n, 0);
    // 抛错后连接仍可用，可继续开启新事务。
    conn.transaction(() => conn.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(3, 'after', 'C1'));
    assert.equal(conn.prepare('SELECT count(*)::int AS n FROM sync_items').get()?.n, 1);
  } finally {
    conn.close();
  }
});

test('嵌套 transaction 内层 savepoint 回滚、外层保留', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    conn.transaction(() => {
      conn.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(4, 'outer', 'D1');
      assert.throws(() => conn.transaction(() => {
        conn.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(5, 'inner', 'E1');
        throw new Error('inner-fail');
      }), /inner-fail/);
    });
    assert.deepEqual(conn.prepare('SELECT code FROM sync_items ORDER BY id').all(), [{ code: 'D1' }]);
  } finally {
    conn.close();
  }
});

test('唯一冲突抛错带 code=23505 与 constraint 名', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    conn.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(6, 'one', 'F1');
    const error = (() => {
      try {
        conn.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(7, 'two', 'F1');
        return undefined;
      } catch (caught) {
        return caught as Error & { code?: string; constraint?: string };
      }
    })();
    assert.ok(error);
    assert.equal(error.code, '23505');
    assert.equal(error.constraint, 'sync_items_code_key');
  } finally {
    conn.close();
  }
});

test('事务中 SELECT ... FOR UPDATE 可用', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    conn.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(8, 'locked', 'G1');
    const row = conn.transaction(() => conn.prepare('SELECT id FROM sync_items WHERE id=? FOR UPDATE').get(8));
    assert.deepEqual(row, { id: 8 });
  } finally {
    conn.close();
  }
});

test('桥接连续 60 次同步调用无 not-equal / 正确性回归', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    for (let i = 0; i < 60; i++) {
      const row = conn.prepare('SELECT ?::int AS n').get(i);
      assert.equal(row?.n, i);
    }
    // 交替读写，压 stale notify 场景。
    for (let i = 100; i < 130; i++) {
      conn.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(i, `row-${i}`, `R${i}`);
      assert.equal(conn.prepare('SELECT label FROM sync_items WHERE id=?').get(i)?.label, `row-${i}`);
    }
    assert.equal(conn.prepare('SELECT count(*)::int AS n FROM sync_items').get()?.n, 30);
  } finally {
    conn.close();
  }
});

test('worker 崩溃恢复：未捕获异常抛 PG_BRIDGE_DEAD，reconnect 后可用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pg-bridge-crash-'));
  try {
    // 真崩溃：先加载真 worker（装上 process.on('exit') 死亡钩子），再在顶层抛未捕获异常。
    const realWorker = new URL('../src/pg/pg-connection-worker.mjs', import.meta.url).href;
    const crash = join(dir, 'crash.mjs');
    await writeFile(crash, `await import(${JSON.stringify(realWorker)});\nthrow new Error('worker-boom');\n`);
    const bridge = new SyncBridge(pathToFileURL(crash));
    try {
      const started = Date.now();
      assert.throws(() => bridge.call('query', {}, 5000), (error: unknown) => {
        return (error as { code?: string }).code === 'PG_BRIDGE_DEAD';
      });
      // 崩溃由 worker 自己写死亡标记，主线程在阻塞中立即醒来，不应耗尽 5s 超时。
      assert.ok(Date.now() - started < 4000, 'crash detection must not wait for the full timeout');
      assert.equal(bridge.isDead, true);
    } finally {
      bridge.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('硬杀 worker：超时兜底不永久卡死，reconnect 后恢复', () => {
  resetDatabase();
  // 缩短超时，验证「硬杀（worker 侧无任何钩子）→ 超时兜底 → 重建」这条路径。
  // 同一参数也作用于构造期的 connect：并发跑文件时 worker 起线程 + 连库会超过 1.5s，故取 10s。
  const conn = new PgConnection(connectionString(TEST_DB), { callTimeoutMs: 10000 });
  try {
    createSchema(conn);
    assert.equal(conn.prepare('SELECT 1 AS one').get()?.one, 1);
    const killed = Date.now();
    void conn.syncBridge.workerThread.terminate();
    assert.throws(() => conn.prepare('SELECT 1 AS one').get(), (error: unknown) => {
      return (error as { code?: string }).code === 'PG_BRIDGE_TIMEOUT';
    });
    // 兜底上限 = 超时参数 10s 再加余量。
    assert.ok(Date.now() - killed < 20000, 'hard-killed worker must fail instead of hanging forever');
    // 已死的桥后续调用立即失败，不再次阻塞。
    const again = Date.now();
    assert.throws(() => conn.prepare('SELECT 1 AS one').get(), (error: unknown) => {
      return (error as { code?: string }).code === 'PG_BRIDGE_DEAD';
    });
    assert.ok(Date.now() - again < 1000);
    conn.reconnect();
    assert.equal(conn.prepare('SELECT 42 AS answer').get()?.answer, 42);
  } finally {
    conn.close();
  }
});

test('事务内约束冲突（桥查询失败）同样回滚，无残留行', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    conn.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(20, 'seed', 'S1');
    // 事务里先写一行，再触发唯一冲突；查询失败从桥抛出，必须整事务回滚。
    assert.throws(() => conn.transaction(() => {
      conn.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(21, 'dup', 'S2');
      conn.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(22, 'dup', 'S1');
    }), (error: unknown) => (error as { code?: string }).code === '23505');
    assert.deepEqual(conn.prepare('SELECT code FROM sync_items ORDER BY id').all(), [{ code: 'S1' }]);
    // 连接仍可用：失败后能开新事务。
    conn.transaction(() => conn.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(23, 'ok', 'S3'));
    assert.equal(conn.prepare('SELECT count(*)::int AS n FROM sync_items').get()?.n, 2);
  } finally {
    conn.close();
  }
});

test('超时语义：抛 PG_BRIDGE_TIMEOUT 且半开事务被数据库回滚', () => {
  resetDatabase();
  // 先用正常连接建表。
  const setup = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(setup);
    setup.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(9, 'keep', 'K1');
  } finally {
    setup.close();
  }
  // 用裸桥开事务、写入，再发一条会阻塞的查询并以 300ms 超时放弃。
  const bridge = new SyncBridge(WORKER_URL);
  try {
    bridge.call('connect', { connectionString: connectionString(TEST_DB) }, 10000);
    bridge.call('begin', {}, 5000);
    bridge.call('query', { sql: 'INSERT INTO sync_items(id,label,code) VALUES($1,$2,$3)', params: [10, 'ghost', 'L1'] }, 5000);
    assert.throws(() => bridge.call('query', { sql: 'SELECT pg_sleep(5)' }, 300), (error: unknown) => {
      return (error as { code?: string }).code === 'PG_BRIDGE_TIMEOUT';
    });
    // 超时后桥已终止，后续调用必须立即失败而不是永久卡死。
    assert.throws(() => bridge.call('query', { sql: 'SELECT 1' }, 1000), (error: unknown) => {
      return (error as { code?: string }).code === 'PG_BRIDGE_DEAD';
    });
  } finally {
    bridge.close();
  }
  // 新连接上应看不到未提交的 ghost 行 —— 说明超时连接断开后 PG 已回滚。
  const verify = new PgConnection(connectionString(TEST_DB));
  try {
    assert.deepEqual(verify.prepare('SELECT code FROM sync_items ORDER BY id').all(), [{ code: 'K1' }]);
  } finally {
    verify.close();
  }
});

test('性能实测：往返 / 100 次查询 / 事务内 10 次操作', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    conn.prepare('SELECT 1').get();
    conn.prepare('SELECT 1').get();
    const singleStart = performance.now();
    conn.prepare('SELECT 1 AS one').get();
    const singleMs = performance.now() - singleStart;
    const hundredStart = performance.now();
    for (let i = 0; i < 100; i++) conn.prepare('SELECT ?::int AS n').get(i);
    const hundredMs = performance.now() - hundredStart;
    const txnStart = performance.now();
    conn.transaction(() => {
      for (let i = 0; i < 10; i++) conn.prepare('INSERT INTO sync_items(id,label,code) VALUES(?,?,?)').run(200 + i, `p-${i}`, `P${i}`);
    });
    const txnMs = performance.now() - txnStart;
    console.log(`[pg-bridge perf] single=${singleMs.toFixed(2)}ms 100x=${hundredMs.toFixed(2)}ms txn10=${txnMs.toFixed(2)}ms`);
    assert.ok(hundredMs < 5000);
  } finally {
    conn.close();
  }
});
