/** 控制面测试 PG 的统一入口（纯函数，无 IO、不连库）：任何连接/探测前校验「本轮隔离运行器」
 *  标志与环境一致性，缺本轮标志或不一致一律抛错——绝不回落连共享/普通 PG。契约与实际包装器
 *  （node scripts/lib/isolated-pg.cjs + scripts/lib/isolated-pg-env.cjs）逐字对齐：
 *  - EC_TEST_PG_RUN 为本轮 12 位小写 hex（randomHex(12)）；
 *  - PG_TEST_HOST 固定 127.0.0.1（运行器只以该值启动）；
 *  - PG_TEST_PORT 落在运行器临时端口区间 20000-45000（isolated-pg.cjs PORT_RANGE）且绝非 5432；
 *  - 用户/应用库/管理库固定 ec_dsh_test / ec_clinical_test / postgres；
 *  - 口令非空（运行器随机 base64）；
 *  - PG* 五键（PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE）与对应 PG_TEST_* 完全一致；
 *  - 连接发现类覆盖键（PGHOSTADDR、PGSERVICE*、PGPASSFILE、PGSSL*，大小写兼容，同
 *    isolated-pg-env.cjs isInheritedMappingKey）必须不存在；
 *  - 三条连接串（EC_CLINICAL_PG_URL/KNOWLEDGE_PG_URL/DATABASE_URL）必须与本轮无 query 的
 *    规范串（postgres://，用户/口令/库名 URL 编码，同 isolated-pg-env.cjs 的 pgUrl）完全相等。
 *  错误消息只含键名与非敏感期望值，绝不含口令。 */

const RUN_ID_PATTERN = /^[0-9a-f]{12}$/;
const RUNNER_HOST = '127.0.0.1';
const RUNNER_USER = 'ec_dsh_test';
const RUNNER_DATABASE = 'ec_clinical_test';
const RUNNER_ADMIN_DATABASE = 'postgres';
const PORT_MIN = 20000;
const PORT_MAX = 45000;
const SHARED_PORT = 5432;
const DISCOVERY_OVERRIDE_KEY = /^PG(HOSTADDR|SERVICE|PASSFILE|SSL)/i;
const URL_KEYS = ['EC_CLINICAL_PG_URL', 'KNOWLEDGE_PG_URL', 'DATABASE_URL'] as const;
/** 必须成对一致的键：[PG* 键, PG_TEST_* 键, 是否敏感（敏感则错误不回显值）]。 */
const CONSISTENCY_PAIRS: Array<[string, string, boolean]> = [
  ['PGHOST', 'PG_TEST_HOST', false],
  ['PGPORT', 'PG_TEST_PORT', false],
  ['PGUSER', 'PG_TEST_USER', false],
  ['PGPASSWORD', 'PG_TEST_PASSWORD', true],
  ['PGDATABASE', 'PG_TEST_DATABASE', false],
];

/** 隔离启动命令提示：本入口只在 scripts/lib/isolated-pg.cjs 包裹的进程里放行。
 *  导出供 src/pg/isolated-test-target.ts 复用（提示与纯 env 校验保持同源）。 */
export const ISOLATION_HINT = '请在隔离运行器内跑测试：node scripts/lib/isolated-pg.cjs <command> [args...]';

/** 运行器规范连接串（无 query）：与 isolated-pg-env.cjs 的 pgUrl 逐字一致。 */
const canonicalUrl = (host: string, port: string, user: string, password: string, database: string): string =>
  `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`;

/** 本轮隔离 PG 连接配置：全部字符串字段，url/adminUrl 为规范连接串（无 query）。 */
export interface IsolatedPgConfig {
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
  adminDatabase: string;
  url: string;
  adminUrl: string;
}

/** 缺失即抛错：PG_TEST_* 侧取值，undefined 与空串同按缺失处理（修掉只判空漏 undefined）。 */
const required = (key: string, value: string | undefined, label: string): string => {
  const text = value ?? '';
  if (text === '') throw new Error(`${key} 缺失（需为运行器注入的${label}）。${ISOLATION_HINT}`);
  return text;
};

/** 校验本轮环境确实是隔离运行器注入：返回连接配置；缺失/越界/不一致直接抛错，绝不连共享实例。
 *  env 可注入（单测用显式对象），缺省读 process.env。 */
export function requireIsolatedPg(env: NodeJS.ProcessEnv = process.env): IsolatedPgConfig {
  const runId = env.EC_TEST_PG_RUN ?? '';
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new Error(`EC_TEST_PG_RUN 缺失或不是本轮 12 位小写 hex。${ISOLATION_HINT}`);
  }
  const host = required('PG_TEST_HOST', env.PG_TEST_HOST, `回环地址 ${RUNNER_HOST}`);
  if (host !== RUNNER_HOST) {
    throw new Error(`PG_TEST_HOST=${host} 不是隔离运行器主机 ${RUNNER_HOST}。${ISOLATION_HINT}`);
  }
  const port = required('PG_TEST_PORT', env.PG_TEST_PORT, `临时端口（${PORT_MIN}-${PORT_MAX}）`);
  const portNumber = Number(port);
  if (!/^\d+$/.test(port) || !Number.isInteger(portNumber) || portNumber < PORT_MIN || portNumber > PORT_MAX) {
    throw new Error(`PG_TEST_PORT=${port} 不在运行器临时端口区间 ${PORT_MIN}-${PORT_MAX}。${ISOLATION_HINT}`);
  }
  if (portNumber === SHARED_PORT) {
    throw new Error(`PG_TEST_PORT=${port} 是共享端口 ${SHARED_PORT}，绝不连共享实例。${ISOLATION_HINT}`);
  }
  const user = required('PG_TEST_USER', env.PG_TEST_USER, `运行器用户 ${RUNNER_USER}`);
  if (user !== RUNNER_USER) {
    throw new Error(`PG_TEST_USER=${user} 不是隔离运行器用户 ${RUNNER_USER}。${ISOLATION_HINT}`);
  }
  const database = required('PG_TEST_DATABASE', env.PG_TEST_DATABASE, `运行器应用库 ${RUNNER_DATABASE}`);
  if (database !== RUNNER_DATABASE) {
    throw new Error(`PG_TEST_DATABASE=${database} 不是隔离运行器应用库 ${RUNNER_DATABASE}。${ISOLATION_HINT}`);
  }
  const adminDatabase = required('PG_TEST_ADMIN_DATABASE', env.PG_TEST_ADMIN_DATABASE, `管理库 ${RUNNER_ADMIN_DATABASE}`);
  if (adminDatabase !== RUNNER_ADMIN_DATABASE) {
    throw new Error(`PG_TEST_ADMIN_DATABASE=${adminDatabase} 不是隔离运行器管理库 ${RUNNER_ADMIN_DATABASE}。${ISOLATION_HINT}`);
  }
  const password = required('PG_TEST_PASSWORD', env.PG_TEST_PASSWORD, '非空口令');
  for (const [pgKey, testKey, secret] of CONSISTENCY_PAIRS) {
    const actual = env[pgKey] ?? '';
    const expected = env[testKey] ?? '';
    if (actual !== expected) {
      const shown = secret ? '（值不回显）' : `：${pgKey}=${actual || '(缺失)'} ≠ ${testKey}=${expected || '(缺失)'}`;
      throw new Error(`${pgKey} 与 ${testKey} 不一致${shown}。${ISOLATION_HINT}`);
    }
  }
  const overrides = Object.keys(env).filter((key) => DISCOVERY_OVERRIDE_KEY.test(key));
  if (overrides.length > 0) {
    throw new Error(`存在连接发现类覆盖键 ${overrides.join(',')}：必须只认本轮隔离注入值。${ISOLATION_HINT}`);
  }
  const url = canonicalUrl(host, port, user, password, database);
  for (const key of URL_KEYS) {
    const actual = env[key] ?? '';
    if (actual !== url) {
      throw new Error(`${key} 与本轮规范连接串不一致（不得带 query，也不得指向别的实例）。${ISOLATION_HINT}`);
    }
  }
  return { host, port, user, password, database, adminDatabase, url, adminUrl: canonicalUrl(host, port, user, password, adminDatabase) };
}
