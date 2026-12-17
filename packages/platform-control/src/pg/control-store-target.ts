/** 控制库稳定寻址（PG 门面的名字解析）：持久存储路径 → 稳定库名 / 隔离运行内的专属 schema。
 *
 *  旧派生（ecctlx_<sha8>_<pid>）把 pid 织进库名：控制进程重启即换库，生产持久库跨 PID
 *  漂移。新派生去掉 pid：`ecctlx_<sha256(绝对路径) 前 24>`，同一持久路径跨进程/重启命中
 *  同一库；`:memory:` 仍每次随机（进程内隔离，永不重开）。
 *
 *  旧库不猜测迁移：首次以新名建库前探测同路径旧 PID 候选，发现即明确报错，要求部署经
 *  `EC_CLINICAL_PG_DB_MAP`（绝对路径 → 旧库名）显式绑定；绑定名必须是合法旧库名且库必须
 *  在场（缺库拒绝）。发现/校验需要连目录的步骤在 store.ts 的 ensureControlDatabase 里做，
 *  本模块只做纯解析。 */
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { isIsolatedTestRun } from './isolated-test-target.js';

export const CONTROL_DB_PREFIX = 'ecctlx_';

/** 隔离运行内 schema 策略的专属命名空间前缀（与库派生同源，多一段 p 区分库名与 schema 名）。 */
export const CONTROL_SCHEMA_PREFIX = 'ecctlx_p_';

const CONTROL_DB_MAP_ENV = 'EC_CLINICAL_PG_DB_MAP';

/** 门面供给策略开关：显式设 `EC_TEST_CONTROL_FACADE=clone` 强制回到逐路径克隆库（对照用）。 */
const CONTROL_FACADE_ENV = 'EC_TEST_CONTROL_FACADE';

/** 合法旧库名：ecctlx_<sha8>_<pid>（旧派生）或 ecctlx_<sha24>（新派生）。 */
const LEGACY_DB_NAME_RE = new RegExp(`^${CONTROL_DB_PREFIX}[0-9a-f]{8}_[0-9]+$|^${CONTROL_DB_PREFIX}[0-9a-f]{24}$`);

export interface ControlStoreTarget {
  /** 解析出的库名（已可放进连接串的库段；schema 策略下为应用库名）。 */
  database: string;
  /** 基址库段替换为本库名后的完整连接串；schema 策略下带唯一 options search_path query。 */
  connectionString: string;
  /** true = EC_CLINICAL_PG_DB_MAP 显式绑定：缺库拒绝、不做旧候选探测。 */
  explicit: boolean;
  /** 同路径旧 PID 候选的 LIKE 模式（仅派生名携带；显式绑定与 :memory: 为 undefined）。 */
  legacyPattern?: string;
  /** schema 策略下控制面在应用库内的专属 schema 名（undefined = clone 策略或显式绑定）。 */
  schema?: string;
}

/** win32 下同一物理路径存在 D:\x 与 d:\x 两种大小写写法（盘符与目录），查表与哈希前统一
 *  小写，保证跨进程/重启（子进程可能以不同大小写传入同一路径）命中同一库；
 *  非 win32 路径大小写敏感，原样保留。 */
function normalizeStorePath(absPath: string): string {
  return process.platform === 'win32' ? absPath.toLocaleLowerCase('en-US') : absPath;
}

/** 把连接串的数据库段替换为指定库（用户/主机/端口/口令保持解析结果）。 */
function withDatabaseName(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
}

/** 连接串里的库名段（withDatabaseName 的逆操作；schema 策略下控制面就落在应用库）。 */
function databaseNameOfUrl(connectionString: string): string {
  return decodeURIComponent(new URL(connectionString).pathname.replace(/^\//, ''));
}

/** path → 稳定库名（不含连接信息，诊断与 deferDatabaseDrop 之类的调用方用）。 */
export function controlStoreDatabaseName(path: string, env: NodeJS.ProcessEnv = process.env): string {
  if (path === ':memory:') return `${CONTROL_DB_PREFIX}mem_${randomUUID().replaceAll('-', '').slice(0, 12)}_${process.pid}`;
  const absPath = normalizeStorePath(resolve(path));
  const mapped = readDbMap(env)[absPath];
  if (mapped !== undefined) {
    if (!LEGACY_DB_NAME_RE.test(mapped)) {
      throw new Error(`EC_CLINICAL_PG_DB_MAP 里 ${absPath} 映射的库名「${mapped}」不是合法控制库旧名（${CONTROL_DB_PREFIX}<sha8>_<pid> 或 ${CONTROL_DB_PREFIX}<sha24>），拒绝绑定。`);
    }
    return mapped;
  }
  const pathDigest = createHash('sha256').update(absPath).digest('hex');
  return `${CONTROL_DB_PREFIX}${pathDigest.slice(0, 24)}`;
}

/** path → 门面专属 schema 名（schema 策略下控制面在应用库内的命名空间）：真实路径
 *  `ecctlx_p_<sha256(绝对路径) 前 24>`，同一持久路径跨进程/重启命中同一 schema；`:memory:`
 *  仍每次随机（`ecctlx_p_mem_<uuid 前 12>_<pid>`，进程内隔离，永不重开）。 */
export function controlStoreSchemaName(path: string): string {
  if (path === ':memory:') return `${CONTROL_SCHEMA_PREFIX}mem_${randomUUID().replaceAll('-', '').slice(0, 12)}_${process.pid}`;
  const absPath = normalizeStorePath(resolve(path));
  return `${CONTROL_SCHEMA_PREFIX}${createHash('sha256').update(absPath).digest('hex').slice(0, 24)}`;
}

/** 门面供给策略（隔离测试运行内不再逐路径克隆库，改用应用库内专属 schema，库不增、不触发
 *  checkpoint）：隔离运行且显式设 EC_TEST_CONTROL_FACADE=clone → clone（对照旧行为）；隔离
 *  运行内其余取值（未设/非法）→ schema（宁可少建库，不抛错）；非隔离运行恒 clone（生产
 *  行为逐字不变）。隔离判定读本轮盘上标记，故本模块不再是纯无 IO。 */
function controlFacadePolicy(env: NodeJS.ProcessEnv): 'clone' | 'schema' {
  if (!isIsolatedTestRun()) return 'clone';
  return env[CONTROL_FACADE_ENV] === 'clone' ? 'clone' : 'schema';
}

/** 基址 + 存储路径 → 控制库寻址目标。基址由调用方解析（显式传入优先，见 facadeBaseUrl），
 *  本函数只负责名字：map 显式绑定 > 稳定派生（:memory: 随机）；隔离运行内派生名改走应用库
 *  专属 schema（连接串 = 应用库连接串 + 唯一 query `options=-c search_path=<schema>`）。 */
export function resolveControlStoreTarget(baseUrl: string, path: string, env: NodeJS.ProcessEnv = process.env): ControlStoreTarget {
  const absPath = path === ':memory:' ? undefined : normalizeStorePath(resolve(path));
  const explicit = absPath !== undefined && readDbMap(env)[absPath] !== undefined;
  if (explicit || controlFacadePolicy(env) === 'clone') {
    const database = controlStoreDatabaseName(path, env);
    return {
      database,
      connectionString: withDatabaseName(baseUrl, database),
      explicit,
      // 旧候选：同一路径旧派生的库名族（sha8 相同 + _pid 结尾）；显式绑定不探测。
      // 新派生 sha24 段全为 hex，不会撞上要求 sha8 后紧跟下划线的本模式。
      ...(absPath === undefined || explicit ? {} : { legacyPattern: `${CONTROL_DB_PREFIX}${createHash('sha256').update(absPath).digest('hex').slice(0, 8)}_%` }),
    };
  }
  const schema = controlStoreSchemaName(path);
  return {
    database: databaseNameOfUrl(baseUrl),
    schema,
    connectionString: `${baseUrl}?options=${encodeURIComponent(`-c search_path=${schema}`)}`,
    explicit: false,
  };
}

/** 读 EC_CLINICAL_PG_DB_MAP（JSON：绝对路径 → 旧库名）。畸形 JSON 按部署错误直接抛出——
 *  显式绑定面宁可拒绝启动，不静默当作没配。 */
function readDbMap(env: NodeJS.ProcessEnv): Record<string, string> {
  const raw = env[CONTROL_DB_MAP_ENV];
  if (raw === undefined || raw === '') return {};
  const parsed = JSON.parse(raw) as unknown;
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`${CONTROL_DB_MAP_ENV} 必须是 JSON 对象（绝对路径 → 旧库名）。`);
  }
  const map: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') throw new Error(`${CONTROL_DB_MAP_ENV} 的 ${key} 映射值必须是字符串库名。`);
    map[normalizeStorePath(resolve(key))] = value;
  }
  return map;
}
