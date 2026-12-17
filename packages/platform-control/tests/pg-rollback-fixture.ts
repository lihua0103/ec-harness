/** 回滚式 PG 夹具：复用隔离运行器（scripts/lib/isolated-pg.cjs）本轮唯一实例的同一个库，
 *  不再逐例建临时库——每例在一个外层事务里跑，正常走完后用私有标识异常让
 *  PgConnection.transaction 走 ROLLBACK，例间只回滚写入。私有 schema 按测试文件固定，
 *  进程内预初始化 DDL 一次（自动提交），例间稳定复用预建表。仅允许在隔离运行器内运行：
 *  EC_TEST_PG_RUN 必须是本轮 12 位 hex、PG_TEST_HOST 必须回环、用户/库名必须符合运行器
 *  （ec_dsh_test / ec_clinical_test），缺失或越界一律拒绝并提示隔离启动命令。 */
import type { TestContext } from 'node:test';
import { PgConnection } from '../src/pg/pg-connection.js';

const RUN_ID_PATTERN = /^[0-9a-f]{12}$/;
const RUNNER_USER = 'ec_dsh_test';
const RUNNER_DATABASE = 'ec_clinical_test';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/** 隔离启动命令提示：本夹具只在 scripts/lib/isolated-pg.cjs 包裹的进程里放行。 */
const ISOLATION_HINT = '请在隔离运行器内跑测试：node scripts/lib/isolated-pg.cjs node --import tsx/esm --test <本测试文件>';

/** 校验本轮环境确实是隔离运行器：返回连接配置；缺失/越界直接抛错，绝不连共享实例。 */
export function resolveIsolatedPgConfig(env: NodeJS.ProcessEnv = process.env): {
  host: string; port: string; user: string; password: string; database: string;
} {
  if (!RUN_ID_PATTERN.test(env.EC_TEST_PG_RUN ?? '')) {
    throw new Error(`EC_TEST_PG_RUN 缺失或不是 12 位 hex。${ISOLATION_HINT}`);
  }
  const host = env.PG_TEST_HOST ?? '';
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`PG_TEST_HOST=${host} 不是回环地址，拒绝连接。${ISOLATION_HINT}`);
  }
  const user = env.PG_TEST_USER ?? '';
  if (user !== RUNNER_USER) {
    throw new Error(`PG_TEST_USER=${user} 不是隔离运行器用户 ${RUNNER_USER}。${ISOLATION_HINT}`);
  }
  const database = env.PG_TEST_DATABASE ?? '';
  if (database !== RUNNER_DATABASE) {
    throw new Error(`PG_TEST_DATABASE=${database} 不是隔离运行器库 ${RUNNER_DATABASE}。${ISOLATION_HINT}`);
  }
  const password = env.PG_TEST_PASSWORD ?? '';
  const port = env.PG_TEST_PORT ?? '';
  if (password === '' || port === '') {
    throw new Error(`PG_TEST_PASSWORD/PG_TEST_PORT 缺失。${ISOLATION_HINT}`);
  }
  return { host, port, user, password, database };
}

/** 私有回滚标识：回调正常走完后抛出，让外层 db.transaction 走 ROLLBACK；夹具只捕获这一个值。 */
const ROLLBACK_MARKER = Symbol('withRollbackFixture 例末回滚标识');

const isThenable = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';

/** 已预初始化 DDL 的私有 schema：进程内一次，例间只回滚写入。 */
const initializedSchemas = new Set<string>();

/**
 * 在同一个隔离库的事务内跑一例：正常结束 → 私有标识异常触发整体回滚（写入不落盘，
 * 预建表与 schema 保留）；回调里的断言错误原样透传（事务已回滚）；异步回调直接拒绝。
 */
export function withRollbackFixture(
  t: TestContext,
  schema: string,
  init: ((db: PgConnection) => void) | undefined,
  fn: (db: PgConnection) => unknown,
): void {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`私有 schema 名非法：${schema}`);
  const { host, port, user, password, database } = resolveIsolatedPgConfig();
  const conn = new PgConnection(
    `postgresql://${user}:${encodeURIComponent(password)}@${host}:${port}/${database}`,
  );
  try {
    conn.exec(`CREATE SCHEMA IF NOT EXISTS ${schema}`); // 预初始化（自动提交），例间复用
    conn.exec(`SET search_path TO ${schema}`); // 会话级：供 init 的 DDL 落在私有 schema
    if (init !== undefined && !initializedSchemas.has(schema)) {
      init(conn);
      initializedSchemas.add(schema);
    }
    try {
      conn.transaction(() => {
        conn.exec(`SET LOCAL search_path TO ${schema}`); // 事务内钉死私有 schema，不回落 public
        const result = fn(conn);
        if (isThenable(result)) {
          throw new Error('withRollbackFixture: 回调必须是同步函数，异步回调被拒绝');
        }
        throw ROLLBACK_MARKER;
      });
    } catch (error) {
      if (error !== ROLLBACK_MARKER) throw error; // 断言失败等原样透传（事务已回滚）
    }
  } finally {
    try {
      conn.close();
    } catch {
      // 已断连：例末回滚目标已达成。
    }
  }
}
