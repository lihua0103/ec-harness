/** W2 直跑围栏（真实 bridge 前校验运行归属）：PgConnection 构造即连库，任何绕过隔离运行器的
 *  测试直跑都会在构造瞬间连上别处 PG。本模块供 pg-connection 在创建真实 SyncBridge 之前调用：
 *  - 测试进程信号：NODE_TEST_CONTEXT / argv 含 --test / 入口为 .test/.spec 文件 / EC_TEST_PG_RUN，
 *    任一命中即按测试进程处理；非测试进程直接放行（生产与自定义 mock bridge 行为不变）。
 *  - env 校验复用纯函数单源 requireIsolatedPg（../../tests/isolated-pg-config.ts，契约与
 *    scripts/lib/isolated-pg-env.cjs 逐字对齐），缺本轮标志或不一致在此抛错。
 *  - 实际连接串必须指向本轮隔离实例（同 host:port），且库名属本轮库族：应用库
 *    config.database、管理库 config.adminDatabase、PlatformStore 派生控制库
 *    （CONTROL_DB_PREFIX 前缀：稳定名 ecctlx_<sha24>、:memory: 随机名，与规范串非逐字相等，
 *    见 control-store-target.ts）、控制库模板（TEMPLATE_DB_PREFIX 前缀 ecctl_tmpl_<sha8>，
 *    见 store.ts templateDatabaseName——隔离运行内首建模板要连模板库灌权威 DDL）、或
 *    pg-fixture 夹具库（FIXTURE_DB_PREFIX 前缀 ecpknw_t_<slug>_<10 位 hex>，
 *    见 tests/pg-fixture.ts FIXTURE_DB_NAME_PREFIXES 的 ecpknw_ 族）；
 *    只额外允许单个 options=-c search_path=<命名合同内三种 schema 名之一>查询参数，
 *    其余查询键一律视为连接覆盖并拒绝。
 *  - 运行归属：盘根\ec-isolated-pg\run-<runId>（与 scripts/lib/isolated-pg.cjs
 *    defaultIsolatedPgBaseDir 同布局）下归属标记 / host lease(wx) / 实例身份标记三份必须同轮；
 *    只读取证，不 require 脚本侧模块、不触碰实例进程与目录。
 *  - isIsolatedTestRun / currentRoundPgBaseUrl：隔离运行判定与本轮规范基址，供 store 等构造
 *    入口把缺省基址定向到本轮实例。
 *  fail-closed：测试进程里任何一步对不上都在创建 bridge 之前抛错，绝不回落连共享/普通 PG。
 *  env/argv/标记读取可注入（单测纯注入假件，不读真实盘）；错误消息只含键名/文件名与非敏感值。 */
import { readFileSync } from 'node:fs';
import { join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ISOLATION_HINT, requireIsolatedPg, type IsolatedPgConfig } from '../../tests/isolated-pg-config.js';
import { CONTROL_DB_PREFIX } from './control-store-target.js';

// 与 scripts/lib/{isolated-pg,pg-host-lease,pg-instance-identity}.cjs 逐字对齐的只读常量：
// 本模块只读取证，绝不 require 脚本侧模块（scripts/lib 不进包依赖）。
const OWNER_MARKER_FILE = '.isolated-pg-owner.json';
const IDENTITY_MARKER_FILE = '.isolated-pg-identity.json';
const HOST_LEASE_FILE = 'wx';
const RUNNER_MARKER_OWNER = 'scripts/lib/isolated-pg.cjs';
const HOST_LEASE_OWNER = 'scripts/lib/pg-host-lease.cjs';

// 模板库族前缀：与 src/store.ts templateDatabaseName 的模板名（ecctl_tmpl_<sha8>）逐字对齐。
// 隔离运行内 PlatformStore 首建模板要在本围栏下连模板库灌权威 DDL，模板名不在派生库族里，
// 故单独放行；本地定义常量，不 import store.ts（避免 src 内循环依赖）。
const TEMPLATE_DB_PREFIX = 'ecctl_tmpl_';

// 夹具库族前缀：与 tests/pg-fixture.ts 的 FIXTURE_DB_NAME_PREFIXES 中的 ecpknw_ 族逐字对齐
// （生成的夹具库名形如 ecpknw_t_<slug>_<10 位 hex>）。夹具库要直连本轮实例建表/灌数据，不在
// 派生控制库族与模板库里，故单独放行；本地定义常量，不 import tests/pg-fixture.ts（避免
// src 依赖 tests）。
const FIXTURE_DB_PREFIX = 'ecpknw_';

/** 隔离实例基目录：盘根\ec-isolated-pg（本包与仓库同盘，由本模块自身文件位置取盘根）。 */
export const isolatedPgBaseDir = join(parse(fileURLToPath(import.meta.url)).root, 'ec-isolated-pg');

/** 本轮 run 目录（run-<runId>；runId 已由 requireIsolatedPg 守卫为 12 位小写 hex）。 */
export const isolatedPgRunDir = (runId: string): string => join(isolatedPgBaseDir, `run-${runId}`);

export interface IsolatedTestTargetOptions {
  /** 缺省 process.env；单测注入显式对象。 */
  env?: NodeJS.ProcessEnv;
  /** 缺省 process.argv；单测注入显式数组。 */
  argv?: string[];
  /** 缺省 fs.readFileSync(p, 'utf8')；单测注入假件（路径 → 文本，缺失即抛错）。 */
  readTextFile?: (filePath: string) => string;
}

/** 测试进程信号（fail-closed 方向，宁多勿漏）：node:test 的 NODE_TEST_CONTEXT、--test 参数、
 *  测试文件入口（argv[1] 以 .test/.spec 结尾）、或本轮隔离运行器标志 EC_TEST_PG_RUN。 */
const TEST_ENTRY_PATTERN = /\.(?:test|spec)\.[cm]?[jt]s$/i;
const isTestProcess = (env: NodeJS.ProcessEnv, argv: string[]): boolean =>
  env.EC_TEST_PG_RUN !== undefined
  || env.NODE_TEST_CONTEXT !== undefined
  || argv.includes('--test')
  || (argv.length > 1 && typeof argv[1] === 'string' && TEST_ENTRY_PATTERN.test(argv[1]));

/** 路径等同比较：Windows 不区分大小写与分隔符方向，其余平台 resolve 后精确比较
 *  （与 scripts/lib/pg-instance-identity.cjs 的 samePath 一致）。 */
const samePath = (a: string, b: string): boolean =>
  process.platform === 'win32'
    ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
    : resolve(a) === resolve(b);

/** 读 JSON 标记并守卫为普通对象：缺失/损坏一律抛错（错误只含文件名，不含口令等敏感值）。 */
const requireJsonMarker = (readTextFile: (filePath: string) => string, filePath: string, label: string): Record<string, unknown> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readTextFile(filePath));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'ERR';
    throw new Error(`${label} 缺失或不可读（${code}）：${parse(filePath).base}。${ISOLATION_HINT}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} 不是合法 JSON 对象：${parse(filePath).base}。${ISOLATION_HINT}`);
  }
  return parsed as Record<string, unknown>;
};

/** 运行归属：本轮 run 目录下三份标记必须同轮——归属标记 owner+runId、host lease(wx) 的
 *  owner+runId、实例身份标记的 dataDir 落在本轮 run 目录内且 pid 合法。只读核验，任何
 *  缺失/串轮都在真实 bridge 前抛错（绝不连到别的轮次、残留实例或非隔离目录里的实例）。 */
const assertSameRoundMarkers = (runId: string, readTextFile: (filePath: string) => string): void => {
  const runDir = isolatedPgRunDir(runId);
  const owner = requireJsonMarker(readTextFile, join(runDir, OWNER_MARKER_FILE), '本轮归属标记');
  if (owner.owner !== RUNNER_MARKER_OWNER || owner.runId !== runId) {
    throw new Error(`归属标记不是本轮（owner=${String(owner.owner)} runId=${String(owner.runId)} ≠ ${runId}）。${ISOLATION_HINT}`);
  }
  const lease = requireJsonMarker(readTextFile, join(isolatedPgBaseDir, HOST_LEASE_FILE), 'host lease 锁');
  if (lease.owner !== HOST_LEASE_OWNER || lease.runId !== runId) {
    throw new Error(`host lease 不是本轮（owner=${String(lease.owner)} runId=${String(lease.runId)} ≠ ${runId}）。${ISOLATION_HINT}`);
  }
  const identity = requireJsonMarker(readTextFile, join(runDir, IDENTITY_MARKER_FILE), '实例身份标记');
  const dataDir = typeof identity.dataDir === 'string' ? identity.dataDir : '';
  const pid = identity.pid;
  if (!dataDir || !samePath(parse(dataDir).dir, runDir) || !Number.isInteger(pid) || (pid as number) <= 0) {
    throw new Error(`实例身份标记不属于本轮 run 目录（dataDir=${dataDir || '(缺失)'} pid=${String(pid)}）。${ISOLATION_HINT}`);
  }
};

/** search_path 合法 schema 名的命名合同，三种形状正则各自独立：
 *  门面稳定 schema ecctlx_p_<24 位小写 hex>、门面 :memory: schema
 *  ecctlx_p_mem_<12 位小写 hex>_<pid 十进制>、夹具 schema
 *  ecctlx_r_<8 位小写 hex>_t_<slug>_<10 位小写 hex>（slug 1–24 位 [a-z0-9_]）。 */
const FACADE_SCHEMA = /^ecctlx_p_[0-9a-f]{24}$/;
const FACADE_MEMORY_SCHEMA = /^ecctlx_p_mem_[0-9a-f]{12}_[0-9]+$/;
const FIXTURE_SCHEMA = /^ecctlx_r_[0-9a-f]{8}_t_[a-z0-9_]{1,24}_[0-9a-f]{10}$/;
const isContractSchemaName = (name: string): boolean =>
  FACADE_SCHEMA.test(name) || FACADE_MEMORY_SCHEMA.test(name) || FIXTURE_SCHEMA.test(name);

/** 连接串查询只允许单个 options 键、值形如 `-c search_path=<合同内 schema 名>`（单 schema，
 *  无列表/引号）；其余任何查询键一律视为连接覆盖并拒绝。 */
const SEARCH_PATH_OPTIONS = /^-c search_path=([A-Za-z_][A-Za-z0-9_$]*)$/;
const isAllowedSearchPathOptions = (options: string): boolean => {
  const matched = SEARCH_PATH_OPTIONS.exec(options);
  return matched !== null && isContractSchemaName(matched[1]);
};
/** 无 query 连接串 → {host, port, 库名}：URL 解析（库名段取原文，本轮库名均为纯标识符，不需解码）。 */
const parseTarget = (base: string): { host: string; port: string; database: string } => {
  const url = new URL(base);
  return { host: url.hostname, port: url.port, database: url.pathname.replace(/^\//, '') };
};
const assertUrlTargetsRound = (connectionString: string, config: IsolatedPgConfig): void => {
  const queryIndex = connectionString.indexOf('?');
  const base = queryIndex === -1 ? connectionString : connectionString.slice(0, queryIndex);
  // 本轮合法目标：与本轮同 host:port 实例，且库名属本轮库族——应用库（config.database）、
  // 管理库（config.adminDatabase）、PlatformStore 派生控制库（CONTROL_DB_PREFIX 前缀：
  // 稳定名 ecctlx_<sha24>、:memory: 随机名 ecctlx_mem_*_*，库名与规范串非逐字相等，见
  // control-store-target.ts）、控制库模板（TEMPLATE_DB_PREFIX 前缀，见上）、pg-fixture
  // 夹具库（FIXTURE_DB_PREFIX 前缀，见上）。旧的宽前缀放行已删除：别的实例/端口、或族外
  // 库名一律视为连接覆盖并拒绝。
  let target: { host: string; port: string; database: string };
  try {
    target = parseTarget(base);
  } catch {
    throw new Error(`连接串与本轮规范目标不一致（不是可解析的 postgres URL）。${ISOLATION_HINT}`);
  }
  const inRoundFamily = target.database === config.database
    || target.database === config.adminDatabase
    || target.database.startsWith(CONTROL_DB_PREFIX)
    || target.database.startsWith(TEMPLATE_DB_PREFIX)
    || target.database.startsWith(FIXTURE_DB_PREFIX);
  if (target.host !== config.host || target.port !== config.port || !inRoundFamily) {
    throw new Error(`连接串与本轮规范目标不一致（不得指向别的实例/端口/库）。${ISOLATION_HINT}`);
  }
  if (queryIndex === -1) return;
  const params = new URLSearchParams(connectionString.slice(queryIndex + 1));
  const keys = [...params.keys()];
  const options = params.get('options') ?? '';
  if (keys.length !== 1 || keys[0] !== 'options' || !isAllowedSearchPathOptions(options)) {
    throw new Error(`连接串查询参数超出允许范围（只允许单个 options=-c search_path=<合法标识符>）。${ISOLATION_HINT}`);
  }
};

/**
 * 测试进程真实连接围栏：在创建真实 SyncBridge 之前调用。非测试进程直接放行（返回 undefined）；
 * 测试进程依次校验 env（requireIsolatedPg 单源）→ 实际连接串同本轮目标 → 归属/lease/身份
 * 三标记同轮，任一步失败即抛错（连接根本没有建立）。返回本轮连接配置供诊断。
 */
export function assertIsolatedTestTarget(
  connectionString: string,
  options: IsolatedTestTargetOptions = {},
): IsolatedPgConfig | undefined {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;
  if (!isTestProcess(env, argv)) {
    // 非测试进程：生产直连与自定义 mock bridge 行为不变，不读盘、不校验。
    return undefined;
  }
  const config = requireIsolatedPg(env); // 单源 env 校验：缺本轮标志或不一致在此抛错
  assertUrlTargetsRound(connectionString, config);
  assertSameRoundMarkers(env.EC_TEST_PG_RUN ?? '', options.readTextFile ?? ((filePath) => readFileSync(filePath, 'utf8')));
  return config;
}

/**
 * 隔离运行判定（谓词，绝不抛错）：测试进程信号在场、requireIsolatedPg 能读到本轮规范（env
 * 一致）、且本轮归属标记在场（owner+runId 与本轮一致）——三者齐备才算「本轮隔离运行」。
 * 供 store 等构造入口把缺省基址定向到本轮实例（见 currentRoundPgBaseUrl）；任一条件不满足
 * 返回 false，调用方保持原有非隔离逻辑（生产行为不变）。
 */
export function isIsolatedTestRun(options: IsolatedTestTargetOptions = {}): boolean {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;
  if (!isTestProcess(env, argv)) return false;
  let runId = '';
  try {
    requireIsolatedPg(env); // env 一致性：缺本轮标志或不一致即不算隔离运行
    runId = env.EC_TEST_PG_RUN ?? '';
  } catch {
    return false;
  }
  const readTextFile = options.readTextFile ?? ((filePath: string) => readFileSync(filePath, 'utf8'));
  try {
    const owner = requireJsonMarker(readTextFile, join(isolatedPgRunDir(runId), OWNER_MARKER_FILE), '本轮归属标记');
    return owner.owner === RUNNER_MARKER_OWNER && owner.runId === runId;
  } catch {
    return false;
  }
}

/**
 * 本轮规范基址（config.host:port + 运行器用户/口令/应用库的规范连接串，无 query）：隔离运行
 * 内 PlatformStore 缺省基址的唯一定向来源——派生控制库/管理库/模板库族都在本轮实例上解析。
 * env 不在本轮规范时 requireIsolatedPg 抛错（fail-closed），正常只在 isIsolatedTestRun() 为真后调用。
 */
export function currentRoundPgBaseUrl(options: IsolatedTestTargetOptions = {}): string {
  return requireIsolatedPg(options.env ?? process.env).url;
}
