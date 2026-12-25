/** PG 断桥恢复合同（R1）：断桥后单飞重建复活、只读有限重试、事务丢失/提交未知的显式分级，禁止盲重放。
 *  取证前提：全仓不使用会话级状态（无 GUC / search_path），断连重建后无需重放会话级 SQL。
 *  真库用例经统一夹具 openFixtureSchemaUrl 取本例专属 schema 连接串，硬杀 worker 手法照旧；
 *  stub 桥用例经 createBridge 注入，离线跑，不依赖本机 PG。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PgConnection } from '../src/pg/pg-connection.js';
import { openFixtureSchemaUrl } from './pg-fixture.js';
import { requireIsolatedPg } from './isolated-pg-config.js';
import { SyncBridge } from '../src/pg/pg-sync-bridge.js';

const WORKER_URL = new URL('../src/pg/pg-connection-worker.mjs', import.meta.url);
/** 与 pg-connection.ts 的 REBUILD_COOLDOWN_MS 保持一致（测试里加余量）。 */
const COOLDOWN_MS = 2000;

function createSchema(conn: PgConnection): void {
  conn.exec('DROP TABLE IF EXISTS recovery_items');
  conn.exec('CREATE TABLE recovery_items (id integer PRIMARY KEY, label text NOT NULL)');
}

/** 真库可用性（懒探测、进程内一次）：先经统一入口 requireIsolatedPg 校验本轮隔离环境——缺失/不一致
 *  在探测前直接抛错失败（不被 skip 捕获，绝不回落共享实例）；隔离实例不可达才返回 skip 理由。
 *  stub 桥用例不探测、不经此入口，保持离线独立。 */
let pgAvailability: string | false | undefined;
const requireRealPg = (t: TestContext): void => {
  pgAvailability ??= (() => {
    requireIsolatedPg();
    try {
      const probe = new SyncBridge(WORKER_URL);
      try {
        probe.call('connect', { connectionString: requireIsolatedPg().adminUrl }, 5000);
        return false as const;
      } finally {
        probe.close();
      }
    } catch {
      return '隔离实例不可达，跳过真库恢复用例';
    }
  })();
  if (pgAvailability) t.skip(pgAvailability);
};

function catchError(run: () => unknown): Error & { code?: string } {
  try {
    run();
  } catch (error) {
    return error as Error & { code?: string };
  }
  throw new Error('expected the operation to throw');
}

const bridgeError = (code: string, message: string): Error & { code?: string } => {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
};

const QUERY_OK = { rows: [{ one: 1 }], rowCount: 1 };

/** 注入用 stub 桥工厂：script(op, instance) 给出返回值或抛错；instance 从 1 起（1=构造器首桥）。 */
function stubFactory(script: (op: string, instance: number) => unknown): {
  createBridge: () => SyncBridge;
  instanceCount: () => number;
} {
  let instances = 0;
  const createBridge = (): SyncBridge => {
    instances++;
    const n = instances;
    return {
      call: (op: string): unknown => script(op, n),
      close: (): void => {},
      terminate: (): void => {},
    } as unknown as SyncBridge;
  };
  return { createBridge, instanceCount: () => instances };
}

test('断桥后非事务只读单飞重建并重试成功；写调用 fail-closed 不重试', (t) => {
  requireRealPg(t);
  // 分档超时：oltp 2s（connect 另留 15s 余量，兼容并发跑文件时 worker 起线程 + 连库开销）。
  const conn = new PgConnection(openFixtureSchemaUrl(t, 'recovery', { schemaFiles: [] }), {
    timeouts: { oltp: 2000, connect: 15000 },
    readRetry: { maxAttempts: 3, baseDelayMs: 30, maxDelayMs: 60 },
  });
  try {
    createSchema(conn);
    assert.equal(conn.prepare('SELECT 1 AS one').get()?.one, 1);
    // 只读：硬杀 worker → 首次尝试超时 → 单飞重建 → 退避+抖动重试在当次调用内恢复成功。
    void conn.syncBridge.workerThread.terminate();
    const killed = Date.now();
    assert.equal(conn.prepare('SELECT 42 AS answer').get()?.answer, 42);
    assert.ok(Date.now() - killed < 20000, '只读重试 + 单飞重建不得永久卡死');
    // 写：硬杀 worker → 超时后不重试，原错误抛出并注明连接已重建；写入不得被重放。
    void conn.syncBridge.workerThread.terminate();
    const error = catchError(() => conn.prepare('INSERT INTO recovery_items(id,label) VALUES(?,?)').run(9, 'no-retry'));
    assert.equal(error.code, 'PG_BRIDGE_TIMEOUT');
    assert.match(error.message, /rebuilt/);
    assert.deepEqual(conn.prepare('SELECT id FROM recovery_items').all(), [], '写操作超时不得被重放');
  } finally {
    conn.close();
  }
});

test('只读断桥重试成功且单飞只重建一次：instance 2 成功，实例总数 2', () => {
  const stub = stubFactory((op, instance) => {
    if (op === 'connect') return true;
    if (instance === 1) throw bridgeError('PG_BRIDGE_DEAD', 'pg worker is no longer running');
    return QUERY_OK;
  });
  const conn = new PgConnection('postgresql://stub/stub', {
    createBridge: stub.createBridge,
    readRetry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
  });
  try {
    assert.equal(conn.prepare('SELECT 1 AS one').get()?.one, 1);
  } finally {
    conn.close();
  }
  // 首桥 + 恰好一次重建 = 2 个桥实例（单飞去重）。
  assert.equal(stub.instanceCount(), 2);
});

test('写调用断桥不重试：单飞重建后原错误抛出并注明可重试幂等操作，下一调用直接成功', () => {
  const stub = stubFactory((op, instance) => {
    if (op === 'connect') return true;
    if (instance === 1) throw bridgeError('PG_BRIDGE_DEAD', 'pg worker is no longer running');
    return QUERY_OK;
  });
  const conn = new PgConnection('postgresql://stub/stub', { createBridge: stub.createBridge });
  try {
    const error = catchError(() => conn.prepare('INSERT INTO t(id) VALUES(?)').run(1));
    assert.equal(error.code, 'PG_BRIDGE_DEAD');
    assert.match(error.message, /rebuilt/, '写调用触发重建的当次调用注明已重建');
    // 重建已完成：后续（幂等）调用直接成功，不再建桥。
    assert.equal(conn.prepare('SELECT 1 AS one').get()?.one, 1);
    assert.equal(stub.instanceCount(), 2);
  } finally {
    conn.close();
  }
});

test('事务内显式 reconnect 被 fail-closed 拒绝（PG_RECONNECT_IN_TRANSACTION）：桥不重建、深度不清零、finally 真回滚', () => {
  const ops: string[] = [];
  const stub = stubFactory((op) => {
    ops.push(op);
    return QUERY_OK;
  });
  const conn = new PgConnection('postgresql://stub/stub', { createBridge: stub.createBridge });
  try {
    const error = catchError(() => conn.transaction(() => {
      conn.prepare('INSERT INTO t(id) VALUES(?)').run(1);
      const thrown = catchError(() => conn.reconnect());
      assert.equal(thrown.code, 'PG_RECONNECT_IN_TRANSACTION');
      // fail-closed：reconnect 被拒后深度未被清零，仍处于同一事务。
      assert.equal(conn.isTransaction, true);
      throw thrown;
    }));
    assert.equal(error.code, 'PG_RECONNECT_IN_TRANSACTION', 'reconnect 的精确错误原样透传');
    // transaction 的 finally 兜底回滚真实发生：begin → query → rollback，全部落在同一个桥上。
    assert.deepEqual(ops.filter((op) => op !== 'connect'), ['begin', 'query', 'rollback']);
    assert.equal(conn.isTransaction, false);
    assert.equal(stub.instanceCount(), 1, '事务内的 reconnect 不得重建桥');
    // 同一桥上事务外调用照常可用：恢复路径未被破坏。
    assert.equal(conn.prepare('SELECT 1 AS one').get()?.one, 1);
  } finally {
    conn.close();
  }
});

test('事务中断桥显式报 PG_TXN_LOST_AFTER_DISCONNECT，服务端回滚且连接复活', (t) => {
  requireRealPg(t);
  const conn = new PgConnection(openFixtureSchemaUrl(t, 'recovery', { schemaFiles: [] }), {
    timeouts: { oltp: 2000, connect: 15000 },
  });
  try {
    createSchema(conn);
    conn.prepare('INSERT INTO recovery_items(id,label) VALUES(?,?)').run(1, 'keep');
    assert.throws(() => conn.transaction(() => {
      conn.prepare('INSERT INTO recovery_items(id,label) VALUES(?,?)').run(2, 'inside');
      // 事务中硬杀 worker：下一次调用超时 → 桥级断连必须显式报事务丢失，不得重建重放。
      void conn.syncBridge.workerThread.terminate();
      conn.prepare('SELECT 1 AS one').get();
    }), (error: unknown) => (error as { code?: string }).code === 'PG_TXN_LOST_AFTER_DISCONNECT');
    assert.equal(conn.isTransaction, false);
    // 事务外下一次调用按待重建标记单飞重建复活；未提交行已由 PostgreSQL 随断连回滚。
    assert.deepEqual(conn.prepare('SELECT id FROM recovery_items ORDER BY id').all(), [{ id: 1 }]);
  } finally {
    conn.close();
  }
});

test('冷却窗：重建后窗内连续断桥不反复重建，窗过期后才再重建', async () => {
  const stub = stubFactory((op) => {
    if (op === 'connect') return true;
    // 所有查询都断桥：每次失败都想重建，靠单飞 + 冷却窗压制重建频率。
    throw bridgeError('PG_BRIDGE_DEAD', 'pg worker is no longer running');
  });
  const conn = new PgConnection('postgresql://stub/stub', {
    createBridge: stub.createBridge,
    readRetry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
  });
  try {
    for (let i = 0; i < 4; i++) {
      const error = catchError(() => conn.prepare('SELECT 1 AS one').get());
      assert.equal(error.code, 'PG_BRIDGE_DEAD');
      // 首次失败触发重建并重试（注明 rebuilt）；窗内后续失败共享/冷却，原样抛出不再注明。
      if (i > 0) assert.doesNotMatch(error.message, /rebuilt/);
    }
    // 首桥 + 恰好一次重建 = 2，冷却窗内连续失败没有反复建桥。
    assert.equal(stub.instanceCount(), 2);
    await new Promise((resolve) => setTimeout(resolve, COOLDOWN_MS + 150));
    const error = catchError(() => conn.prepare('SELECT 1 AS one').get());
    assert.equal(error.code, 'PG_BRIDGE_DEAD');
    assert.match(error.message, /rebuilt/, '冷却窗过期后允许再次重建');
    assert.equal(stub.instanceCount(), 3);
  } finally {
    conn.close();
  }
});

test('COMMIT 结果未知显式报 PG_COMMIT_OUTCOME_UNKNOWN，须以业务幂等键核实', () => {
  const stub = stubFactory((op, instance) => {
    if (op === 'connect') return true;
    if (instance === 1 && op === 'commit') {
      // 模拟 commit 挂起超时：worker 被终止，事务是否已提交落库未知。
      throw bridgeError('PG_BRIDGE_TIMEOUT', 'pg bridge timed out on op commit');
    }
    if (instance === 1 && op === 'rollback') {
      // commit 超时后连接已死：safeRollback 兜底失败 → 标记待重建。
      throw bridgeError('PG_BRIDGE_DEAD', 'pg worker is no longer running');
    }
    return QUERY_OK;
  });
  const conn = new PgConnection('postgresql://stub/stub', { createBridge: stub.createBridge });
  try {
    const error = catchError(() => conn.transaction(() => {
      conn.prepare('INSERT INTO t(id) VALUES(?)').run(1);
    }));
    assert.equal(error.code, 'PG_COMMIT_OUTCOME_UNKNOWN');
    assert.match(error.message, /idempotency/, '注明须以业务幂等键核实，不得盲目重试');
    assert.equal(conn.isTransaction, false);
    // 待重建标记生效：下一次非事务调用先单飞重建（第 2 个桥）再执行，直接成功。
    assert.equal(conn.prepare('SELECT 1 AS one').get()?.one, 1);
    assert.equal(stub.instanceCount(), 2);
  } finally {
    conn.close();
  }
});
