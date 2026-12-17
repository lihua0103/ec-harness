'use strict';
// 隔离 PG 的环境映射（纯函数）：从父环境派生一份「完整的新对象」，绝不改写父环境。
// 只做键的删/设，不做任何子进程或文件操作；凭据只进返回值，不落日志。
const path = require('node:path');

/** 清掉继承环境的测试库映射/连接池相关键：统一交给本模块重新设定，避免漏网连到共享实例。
 *  连接发现类键（PGHOSTADDR、PGSERVICE*、PGPASSFILE、PGSSL*，大小写兼容）一并清除：
 *  它们都能绕过或改写 PGHOST/PGPORT/口令/证书的解析路径，必须只认本轮隔离值。 */
function isInheritedMappingKey(key) {
  return /DATABASE_URL$/i.test(key) || /^PG_TEST_/i.test(key) || /_POOL_|^PG_POOL/i.test(key)
    || /^PG(HOSTADDR|SERVICE|PASSFILE|SSL)/i.test(key);
}

/** 拼 PostgreSQL 连接串：用户与口令做 URL 编码，主机固定仅回环。 */
function pgUrl({ host, port, user, password, database }) {
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`;
}

/**
 * 构建隔离实例的完整环境：
 * - PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE 与 PG_TEST_* 一致，管理库固定 postgres；
 * - EC_CLINICAL_PG_URL / KNOWLEDGE_PG_URL / DATABASE_URL 三条连接串一致；
 * - TMP/TEMP/TMPDIR 全部指向本轮临时目录；EC_TEST_PG_RUN 为本轮 12 位小写 hex 标记。
 */
function buildIsolatedPgEnv(parentEnv, spec) {
  const {
    host, port, user, password, database, adminDatabase = 'postgres',
    tmpDir, pgBin, psqlBin, runId,
  } = spec;
  const env = { ...parentEnv }; // 完整新对象：父环境只读复制，之后所有增删都发生在副本上
  for (const key of Object.keys(env)) {
    if (isInheritedMappingKey(key)) delete env[key];
  }
  const url = pgUrl({ host, port, user, password, database });
  Object.assign(env, {
    PGHOST: host,
    PGPORT: String(port),
    PGUSER: user,
    PGPASSWORD: password,
    PGDATABASE: database,
    PG_TEST_HOST: host,
    PG_TEST_PORT: String(port),
    PG_TEST_USER: user,
    PG_TEST_PASSWORD: password,
    PG_TEST_DATABASE: database,
    PG_TEST_ADMIN_DATABASE: adminDatabase,
    PG_PSQL_BIN: psqlBin,
    EC_CLINICAL_PG_URL: url,
    KNOWLEDGE_PG_URL: url,
    DATABASE_URL: url,
    EC_TEST_PG_RUN: runId,
    TMP: path.resolve(tmpDir),
    TEMP: path.resolve(tmpDir),
    TMPDIR: path.resolve(tmpDir),
  });
  if (pgBin) env.PG_BIN = pgBin; // 透传本轮实际使用的 bin 目录，便于子脚本复用同一套工具
  return env;
}

// ── 隔离环境纯断言 ──────────────────────────────────────────────────────────────
// 契约与 packages/platform-control/tests/isolated-pg-config.ts 的 requireIsolatedPg 逐字对齐，
// 规范连接串直接复用上面的 pgUrl（同一处逻辑，不另写一份）。纯函数：只读 env、只抛错/返回值。
const RUN_ID_PATTERN = /^[0-9a-f]{12}$/;
const RUNNER_HOST = '127.0.0.1';
const RUNNER_USER = 'ec_dsh_test';
const RUNNER_DATABASE = 'ec_clinical_test';
const RUNNER_ADMIN_DATABASE = 'postgres';
const PORT_MIN = 20000;
const PORT_MAX = 45000;
const SHARED_PORT = 5432;
const DISCOVERY_OVERRIDE_KEY = /^PG(HOSTADDR|SERVICE|PASSFILE|SSL)/i;
const URL_KEYS = ['EC_CLINICAL_PG_URL', 'KNOWLEDGE_PG_URL', 'DATABASE_URL'];
/** 必须成对一致的键：[PG* 键, PG_TEST_* 键, 是否敏感（敏感则错误不回显值）]。 */
const CONSISTENCY_PAIRS = [
  ['PGHOST', 'PG_TEST_HOST', false],
  ['PGPORT', 'PG_TEST_PORT', false],
  ['PGUSER', 'PG_TEST_USER', false],
  ['PGPASSWORD', 'PG_TEST_PASSWORD', true],
  ['PGDATABASE', 'PG_TEST_DATABASE', false],
];

/** 隔离启动命令提示：本入口只在 scripts/lib/isolated-pg.cjs 包裹的进程里放行。 */
const ISOLATION_HINT = '请在隔离运行器内跑测试：node scripts/lib/isolated-pg.cjs <command> [args...]';

/** 缺失即抛错：PG_TEST_* 侧取值，undefined 与空串同按缺失处理。 */
function required(key, value, label) {
  const text = value ?? '';
  if (text === '') throw new Error(`${key} 缺失（需为运行器注入的${label}）。${ISOLATION_HINT}`);
  return text;
}

/** 校验 env 确实是本轮隔离运行器注入的完整环境（契约同 requireIsolatedPg）：
 *  本轮 12 位 hex 标记、固定回环/用户/库、临时端口且非共享端口、口令非空、PG* 与 PG_TEST_*
 *  五对一致、无连接发现类覆盖键、三条连接串与本轮规范串完全一致。缺失/不一致直接抛错，
 *  绝不回落连共享实例；错误消息只含键名与非敏感期望值，绝不含口令。
 *  合法时返回连接配置（url/adminUrl 为规范连接串，无 query）。 */
function requireIsolatedPgEnv(env) {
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
  const url = pgUrl({ host, port, user, password, database });
  for (const key of URL_KEYS) {
    const actual = env[key] ?? '';
    if (actual !== url) {
      throw new Error(`${key} 与本轮规范连接串不一致（不得带 query，也不得指向别的实例）。${ISOLATION_HINT}`);
    }
  }
  return { host, port, user, password, database, adminDatabase, url, adminUrl: pgUrl({ host, port, user, password, database: adminDatabase }) };
}

module.exports = { buildIsolatedPgEnv, pgUrl, isInheritedMappingKey, requireIsolatedPgEnv };
