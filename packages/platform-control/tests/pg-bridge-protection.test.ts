/** PG 同步桥保护（ARCH-03）：分档超时、只读有限重试（指数退避+抖动）、写 fail-closed、单飞重建、
 *  可观测指标与 app.org_id 会话核验。全部离线（stub 桥），不依赖本机 PG。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PgConnection,
  backoffWithJitter,
  isIdempotentReadOnlySql,
  type PgCallMetric,
} from '../src/pg/pg-connection.js';
import { DEFAULT_TIMEOUTS_MS, type SyncBridge } from '../src/pg/pg-sync-bridge.js';

const QUERY_OK = { rows: [{ one: 1 }], rowCount: 1 };

const bridgeError = (code: string, message: string): Error & { code?: string } => {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
};

const catchError = (run: () => unknown): Error & { code?: string } => {
  try {
    run();
  } catch (error) {
    return error as Error & { code?: string };
  }
  throw new Error('expected the operation to throw');
};

interface RecordedCall {
  instance: number;
  op: string;
  payload: unknown;
  timeoutMs?: number;
  meta?: Record<string, unknown>;
}

/** 记录型 stub 桥：script(op, instance) 给出返回值或抛错；instance 从 1 起（1=构造器首桥）。 */
function recordingStub(script: (op: string, instance: number) => unknown): {
  createBridge: () => SyncBridge;
  calls: RecordedCall[];
  instanceCount: () => number;
} {
  const calls: RecordedCall[] = [];
  let instances = 0;
  const createBridge = (): SyncBridge => {
    instances++;
    const instance = instances;
    return {
      call: (op: string, payload: unknown, timeoutMs?: number, meta?: Record<string, unknown>): unknown => {
        calls.push({ instance, op, payload, timeoutMs, meta });
        return script(op, instance);
      },
      close: (): void => {},
      terminate: (): void => {},
    } as unknown as SyncBridge;
  };
  return { createBridge, calls, instanceCount: () => instances };
}

test('分档超时：connect/oltp/long 分别透传；callTimeoutMs 兼容统一覆盖三档', () => {
  const stub = recordingStub((op) => (op === 'query' ? QUERY_OK : true));
  const conn = new PgConnection('postgresql://stub/stub', {
    createBridge: stub.createBridge,
    timeouts: { connect: 1111, oltp: 2222, long: 3333 },
  });
  try {
    conn.prepare('SELECT 1 AS one').get();
    conn.prepare('INSERT INTO t(a) VALUES(?)').run(1);
    conn.exec('CREATE TABLE t(a int)');
    conn.transaction(() => conn.prepare('SELECT 1 AS one').get());
  } finally {
    conn.close();
  }
  const connect = stub.calls.find((c) => c.op === 'connect');
  assert.equal(connect?.timeoutMs, 1111);
  assert.equal(connect?.meta?.timeoutClass, 'connect');
  const queries = stub.calls.filter((c) => c.op === 'query');
  assert.equal(queries.length, 4);
  assert.equal(queries[0].timeoutMs, 2222, 'prepare().get() 走 oltp 档');
  assert.equal(queries[0].meta?.timeoutClass, 'oltp');
  assert.equal(queries[1].timeoutMs, 2222, 'prepare().run() 走 oltp 档');
  assert.equal(queries[2].timeoutMs, 3333, 'exec（DDL/迁移）走 long 档');
  assert.equal(queries[2].meta?.timeoutClass, 'long');
  assert.equal(queries[3].timeoutMs, 2222, '事务内查询走 oltp 档');
  assert.equal(stub.calls.find((c) => c.op === 'begin')?.timeoutMs, 2222);
  assert.equal(stub.calls.find((c) => c.op === 'commit')?.timeoutMs, 2222);

  // 兼容旧口径：callTimeoutMs 提供时统一覆盖三档。
  const flat = recordingStub((op) => (op === 'query' ? QUERY_OK : true));
  const legacy = new PgConnection('postgresql://stub/stub', { createBridge: flat.createBridge, callTimeoutMs: 4321 });
  try {
    legacy.prepare('SELECT 1 AS one').get();
    legacy.exec('CREATE TABLE t(a int)');
  } finally {
    legacy.close();
  }
  assert.ok(flat.calls.filter((c) => c.op !== 'close').every((c) => c.timeoutMs === 4321));

  // 默认分档：long 档保留 60s 上限默认，connect/oltp 更短。
  assert.ok(DEFAULT_TIMEOUTS_MS.long >= 60000);
  assert.ok(DEFAULT_TIMEOUTS_MS.oltp < DEFAULT_TIMEOUTS_MS.long);
  assert.ok(DEFAULT_TIMEOUTS_MS.connect < DEFAULT_TIMEOUTS_MS.long);
});

test('幂等只读 SQL 判定保守：仅单条 SELECT/WITH…SELECT，写语句/锁定读/多语句一律不重试', () => {
  assert.equal(isIdempotentReadOnlySql('SELECT 1'), true);
  assert.equal(isIdempotentReadOnlySql('  -- comment\nSELECT * FROM t WHERE id=$1'), true);
  assert.equal(isIdempotentReadOnlySql('/* c */ WITH x AS (SELECT 1) SELECT * FROM x'), true);
  assert.equal(isIdempotentReadOnlySql('INSERT INTO t VALUES(1)'), false);
  assert.equal(isIdempotentReadOnlySql('UPDATE t SET a=1'), false);
  assert.equal(isIdempotentReadOnlySql('DELETE FROM t'), false);
  assert.equal(isIdempotentReadOnlySql('WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x'), false);
  assert.equal(isIdempotentReadOnlySql('SELECT * FROM t FOR UPDATE'), false);
  assert.equal(isIdempotentReadOnlySql('SELECT 1; DROP TABLE t'), false);
  assert.equal(isIdempotentReadOnlySql("SELECT nextval('s')"), false);
  assert.equal(isIdempotentReadOnlySql('SELECT * INTO new_t FROM t'), false);
  assert.equal(isIdempotentReadOnlySql("SELECT set_config('app.org_id','x',false)"), false);
  assert.equal(isIdempotentReadOnlySql('BEGIN'), false);
});

test('backoffWithJitter：指数增长、抖动范围与上限', () => {
  assert.equal(backoffWithJitter(1, 200, 2000, () => 0), 100);
  assert.equal(backoffWithJitter(1, 200, 2000, () => 0.999), 199);
  assert.equal(backoffWithJitter(2, 200, 2000, () => 0), 200);
  assert.equal(backoffWithJitter(2, 200, 2000, () => 1), 400);
  assert.equal(backoffWithJitter(10, 200, 2000, () => 0), 1000);
  assert.equal(backoffWithJitter(10, 200, 2000, () => 1), 2000);
  for (let i = 0; i < 20; i++) {
    const delay = backoffWithJitter(3, 100, 500);
    assert.ok(delay >= 200 && delay <= 400, `delay ${delay} out of [200, 400]`);
  }
});

test('只读超时重试：单飞重建后成功，指标含档位/尝试/退避且不泄露 SQL 与参数', () => {
  const metrics: PgCallMetric[] = [];
  const stub = recordingStub((op, instance) => {
    if (op === 'connect') return true;
    if (instance === 1) throw bridgeError('PG_BRIDGE_TIMEOUT', 'pg bridge timed out on op query');
    return QUERY_OK;
  });
  const conn = new PgConnection('postgresql://stub/stub', {
    createBridge: stub.createBridge,
    readRetry: { maxAttempts: 3, baseDelayMs: 20, maxDelayMs: 40 },
    onCallMetric: (info) => metrics.push(info),
  });
  try {
    const row = conn.prepare('SELECT secret_col FROM secret_tbl WHERE id=?').get('secret-param');
    assert.equal(row?.one, 1);
  } finally {
    conn.close();
  }
  assert.equal(stub.instanceCount(), 2, '首桥 + 一次单飞重建');
  const queries = stub.calls.filter((c) => c.op === 'query');
  assert.equal(queries.length, 2);
  assert.equal(queries[0].instance, 1);
  assert.equal(queries[0].meta?.timeoutClass, 'oltp');
  assert.equal(queries[0].meta?.attempt, 1);
  assert.equal(queries[0].meta?.retried, false);
  assert.equal(queries[0].meta?.rebuilt, false);
  assert.equal(queries[1].instance, 2);
  assert.equal(queries[1].meta?.timeoutClass, 'oltp');
  assert.equal(queries[1].meta?.attempt, 2);
  assert.equal(queries[1].meta?.retried, true);
  assert.equal(queries[1].meta?.rebuilt, true);
  const retry = metrics.find((m) => m.event === 'retry');
  assert.ok(retry);
  assert.equal(retry.timeoutClass, 'oltp');
  assert.equal(retry.attempt, 1);
  assert.equal(retry.maxAttempts, 3);
  assert.equal(retry.retried, true);
  assert.equal(retry.rebuilt, true);
  assert.equal(retry.errorCode, 'PG_BRIDGE_TIMEOUT');
  assert.ok(retry.delayMs !== undefined && retry.delayMs >= 10 && retry.delayMs <= 20, `delayMs=${retry.delayMs}`);
  const serialized = JSON.stringify(metrics);
  assert.equal(serialized.includes('secret_col'), false);
  assert.equal(serialized.includes('secret-param'), false);
  assert.equal(serialized.includes('postgresql://'), false);
});

test('写操作超时不重试（fail-closed）：只尝试一次，重建后原错误抛出并注明已重建', () => {
  const metrics: PgCallMetric[] = [];
  const stub = recordingStub((op, instance) => {
    if (op === 'connect') return true;
    if (instance === 1) throw bridgeError('PG_BRIDGE_TIMEOUT', 'pg bridge timed out on op query');
    return QUERY_OK;
  });
  const conn = new PgConnection('postgresql://stub/stub', {
    createBridge: stub.createBridge,
    readRetry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
    onCallMetric: (info) => metrics.push(info),
  });
  try {
    const error = catchError(() => conn.prepare('INSERT INTO secret_tbl(secret_col) VALUES(?)').run('secret-param'));
    assert.equal(error.code, 'PG_BRIDGE_TIMEOUT');
    assert.match(error.message, /rebuilt/);
  } finally {
    conn.close();
  }
  assert.equal(stub.calls.filter((c) => c.op === 'query').length, 1, '写操作只尝试一次，不重试');
  assert.equal(stub.instanceCount(), 2, '失败后仍单飞重建一次以复活连接');
  assert.equal(metrics.some((m) => m.event === 'retry'), false, '写操作不得产生 retry 指标');
  const failed = metrics.find((m) => m.event === 'fail_closed');
  assert.ok(failed);
  assert.equal(failed.retried, false);
  assert.equal(failed.rebuilt, true);
  assert.equal(failed.errorCode, 'PG_BRIDGE_TIMEOUT');
  assert.equal(failed.maxAttempts, 1);
  assert.equal(JSON.stringify(metrics).includes('secret_tbl'), false);
});

test('exec（DDL/多语句）断桥不重试 fail-closed', () => {
  const stub = recordingStub((op, instance) => {
    if (op === 'connect') return true;
    if (instance === 1) throw bridgeError('PG_BRIDGE_DEAD', 'pg worker is no longer running');
    return QUERY_OK;
  });
  const conn = new PgConnection('postgresql://stub/stub', { createBridge: stub.createBridge });
  try {
    const error = catchError(() => conn.exec('DROP TABLE secret_tbl; CREATE TABLE secret_tbl(a int)'));
    assert.equal(error.code, 'PG_BRIDGE_DEAD');
    assert.match(error.message, /rebuilt/);
  } finally {
    conn.close();
  }
  assert.equal(stub.calls.filter((c) => c.op === 'query').length, 1, 'exec 断桥不重试');
  assert.equal(stub.instanceCount(), 2);
});

test('只读重试达到上限（maxAttempts=3）后 fail-closed，不再重建', () => {
  const metrics: PgCallMetric[] = [];
  const stub = recordingStub((op) => {
    if (op === 'connect') return true;
    throw bridgeError('PG_BRIDGE_DEAD', 'pg worker is no longer running');
  });
  const conn = new PgConnection('postgresql://stub/stub', {
    createBridge: stub.createBridge,
    rebuildCooldownMs: 0,
    readRetry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
    onCallMetric: (info) => metrics.push(info),
  });
  try {
    const error = catchError(() => conn.prepare('SELECT 1 AS one').get());
    assert.equal(error.code, 'PG_BRIDGE_DEAD');
    assert.match(error.message, /rebuilt/);
  } finally {
    conn.close();
  }
  assert.equal(stub.calls.filter((c) => c.op === 'query').length, 3, '最多 3 次尝试');
  assert.equal(stub.instanceCount(), 3, '首桥 + 2 次重建（第 3 次失败不再重建）');
  assert.equal(metrics.filter((m) => m.event === 'retry').length, 2);
  const failed = metrics.find((m) => m.event === 'fail_closed');
  assert.equal(failed?.attempt, 3);
  assert.equal(failed?.retried, true);
  assert.equal(failed?.rebuilt, true);
  assert.equal(failed?.maxAttempts, 3);
});

test('事务内断桥不重试：报 PG_TXN_LOST_AFTER_DISCONNECT，不重建桥', () => {
  const metrics: PgCallMetric[] = [];
  const stub = recordingStub((op, instance) => {
    if (op === 'connect') return true;
    if (op === 'query' && instance === 1) throw bridgeError('PG_BRIDGE_DEAD', 'pg worker is no longer running');
    return op === 'query' ? QUERY_OK : true;
  });
  const conn = new PgConnection('postgresql://stub/stub', {
    createBridge: stub.createBridge,
    readRetry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
    onCallMetric: (info) => metrics.push(info),
  });
  try {
    const error = catchError(() => conn.transaction(() => conn.prepare('SELECT 1 AS one').get()));
    assert.equal(error.code, 'PG_TXN_LOST_AFTER_DISCONNECT');
    assert.equal(conn.isTransaction, false);
  } finally {
    conn.close();
  }
  assert.equal(stub.calls.filter((c) => c.op === 'query').length, 1, '事务内只读也不重试');
  assert.equal(stub.instanceCount(), 1, '事务内断桥不触发重建');
  assert.equal(metrics.some((m) => m.event === 'retry'), false);
  const failed = metrics.find((m) => m.event === 'fail_closed');
  assert.equal(failed?.errorCode, 'PG_TXN_LOST_AFTER_DISCONNECT');
});

test('重建单飞：重建进行中重入的断桥调用不会并发起第二个 worker', () => {
  let conn!: PgConnection;
  let nested: (Error & { code?: string }) | undefined;
  const stub = recordingStub((op, instance) => {
    if (op === 'connect') {
      if (instance === 2) {
        // 重建（createBridge/connect）期间发生重入失败：在途单飞标记必须拦住第二次重建。
        nested = catchError(() => conn.prepare('SELECT 1 AS nested').get());
      }
      return true;
    }
    if (instance === 1) throw bridgeError('PG_BRIDGE_DEAD', 'pg worker is no longer running');
    return QUERY_OK;
  });
  conn = new PgConnection('postgresql://stub/stub', {
    createBridge: stub.createBridge,
    readRetry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
  });
  try {
    assert.equal(conn.prepare('SELECT 1 AS one').get()?.one, 1);
    assert.equal(nested?.code, 'PG_BRIDGE_DEAD', '重入调用被在途单飞标记拦截');
  } finally {
    conn.close();
  }
  assert.equal(stub.instanceCount(), 2, '重入失败不得再建第三个桥');
});

/** 受限控制会话 stub：完整回应 bindControlSession 的核验查询，并可按标记模拟机构漂移。 */
function orgFixture() {
  const state = {
    bound: null as string | null,
    drifted: false,
    driftOnRebuild: false,
    failFirstQuery: false,
    businessQueries: 0,
    binds: 0,
  };
  const target = 'postgresql://example.invalid/control';
  const orgId = 'syn-tenant-1';
  let instances = 0;
  const createBridge = (): SyncBridge => {
    instances++;
    if (instances >= 2 && state.driftOnRebuild) state.drifted = true;
    return {
      call(op: string, input: { sql?: string; params?: string[] }) {
        if (op === 'connect') { state.bound = null; return true; }
        if (op !== 'query') return true;
        const sql = input.sql ?? '';
        const params = input.params ?? [];
        if (sql.includes('AS eligible')) return { rows: [{ eligible: true, existing: state.bound }], rowCount: 1 };
        if (sql.includes('public.store_identity')) return { rows: [{ ready: true }], rowCount: 1 };
        if (sql.includes('app.rls_ledger')) {
          return { rows: [{ registered: 122, present: 122, tenants: 51, secured: 51, missing: null }], rowCount: 1 };
        }
        if (sql.includes('approval_history_install')) return { rows: [{ ready: true }], rowCount: 1 };
        if (sql.includes("set_config('search_path'")) return { rows: [{}], rowCount: 1 };
        if (sql.includes("set_config('app.org_id'")) {
          assert.deepEqual(params, [orgId]);
          state.bound = params[0];
          state.binds++;
          return { rows: [{}], rowCount: 1 };
        }
        if (sql.includes('app.current_tenant() AS org_id')) return { rows: [{ org_id: state.bound }], rowCount: 1 };
        if (sql.includes("current_setting('app.org_id',true) AS org_id")) {
          return { rows: [{ org_id: state.drifted ? 'other-tenant' : state.bound }], rowCount: 1 };
        }
        state.businessQueries++;
        if (state.failFirstQuery) {
          state.failFirstQuery = false;
          throw bridgeError('PG_BRIDGE_TIMEOUT', 'pg bridge timed out on op query');
        }
        return { rows: [{ one: 1 }], rowCount: 1 };
      },
      close() {},
    } as unknown as SyncBridge;
  };
  return { state, orgId, target, createBridge, instanceCount: () => instances };
}

test('app.org_id 会话核验负测：漂移时拒绝业务 SQL；只读重试每次尝试都重新核验', () => {
  const first = orgFixture();
  const conn = new PgConnection(first.target, {
    deploymentOrgId: first.orgId,
    createBridge: first.createBridge,
    readRetry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
  });
  try {
    assert.equal(first.state.binds, 1, '建桥即完成机构绑定');
    first.state.drifted = true;
    const error = catchError(() => conn.prepare('SELECT 1 AS one').get());
    assert.equal(error.code, 'CONTROL_STORE_ORG_MISMATCH');
    assert.equal(first.state.businessQueries, 0, '漂移时业务 SQL 不得执行');
    assert.equal(first.instanceCount(), 1, '机构不匹配不触发重建/重试');
  } finally {
    conn.close();
  }

  // 只读重试：首次超时单飞重建后，第 2 次尝试的核验发现漂移 → 拒绝且不执行业务 SQL。
  const retrying = orgFixture();
  retrying.state.failFirstQuery = true;
  retrying.state.driftOnRebuild = true;
  const conn2 = new PgConnection(retrying.target, {
    deploymentOrgId: retrying.orgId,
    createBridge: retrying.createBridge,
    readRetry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
  });
  try {
    const error = catchError(() => conn2.prepare('SELECT 1 AS one').get());
    assert.equal(error.code, 'CONTROL_STORE_ORG_MISMATCH');
  } finally {
    conn2.close();
  }
  assert.equal(retrying.instanceCount(), 2, '一次重建后第 2 次尝试');
  assert.equal(retrying.state.businessQueries, 1, '仅首次尝试执行业务 SQL；重建后核验漂移拒绝');
});
