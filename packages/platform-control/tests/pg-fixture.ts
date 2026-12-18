/** PG 时代的存储测试夹具：连隔离器本轮实例的应用库，每例独立 schema，不再每例建库。
 *  两种语义显式分流，绝不互相偷换：
 *  - openFixtureDb（事务型，默认）：本例专属 schema（安全随机名）与后续 DDL/DML 全部在同一个
 *    显式事务里，SET LOCAL search_path 指向它；closeFixtureDb ROLLBACK 整体丢弃，嵌套
 *    transaction()/SAVEPOINT 照常可用；失败回滚、异常原样上抛、不跨例积累。
 *  - openFixtureDbCommitted + reopenFixtureDb（提交型，「重开同一库仍能读到」类用例显式选用）：
 *    同物理库建持久 schema 并会话级持久 search_path，语句即提交，跨连接贯穿；
 *    closeFixtureDb 只校验归属、断开连接并把 schema 记入本轮回收候选，不在测试进程里删除
 *    schema（隔离实例停止时随自建数据目录统一回收）。事务型连接重开被拒绝。
 *  只认隔离器（node scripts/lib/isolated-pg.cjs <命令>）本轮标记：任何连接/探测前经统一入口
 *  requireIsolatedPg（./isolated-pg-config.ts）按包装器实际契约严格校验本轮环境，缺失或不一致
 *  清晰拒绝并提示包装启动命令，绝不回落连共享/普通库。隔离实例不可用时先 t.skip：skip 已定结论，后续构造抛错只留诊断，
 *  不改判测试结果（node:test 的 skip 状态吞掉其后的断言失败，进程退出码仍为 0）。 */
import type { TestContext } from 'node:test';
import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { requireIsolatedPg, type IsolatedPgConfig } from './isolated-pg-config.js';


/** 延迟删库清单（系统临时目录）：批处理脚本按行读取并逐个 DROP。夹具本身不再建库，
 *  但显式物理库用例（如 cluster 验收用 psql 建库）仍靠它记账清理。 */
export const DEFERRED_DROP_MANIFEST = join(tmpdir(), 'pc-deferred-drops.txt');

/** 只记账不删库：断连后把库名追加进清单，批量脚本在套件结束后统一处理。append 可注入供单测。
 *  写清单失败必须上抛：记账丢了库名=该库永远没人回收（资源泄漏），宁可让当前用例失败并
 *  保留已生成的测试资源供人工回收，也绝不静默漏记。 */
export function deferDatabaseDrop(database: string, append: typeof appendFileSync = appendFileSync): void {
  try {
    append(DEFERRED_DROP_MANIFEST, `${database}\n`);
  } catch (error) {
    throw new Error(`deferDatabaseDrop: 延迟删库清单 ${DEFERRED_DROP_MANIFEST} 写入失败，库 ${database} 未记账（保留现场人工回收）：${(error as Error).message}`);
  }
}

/** 本地合成演练（LOCAL_SYNTHETIC_ONLY）的物理库建库动作：没有隔离器本轮标志，统一建库入口
 *  会拒绝，由调用方注入 psql 执行器在演练管理库上建库并 deferDatabaseDrop 记账；建库语句
 *  字面只留在本文件（no-inline-create-database 不变量的豁免供给方）。 */
export function createDrillDatabase(exec: (db: string, sql: string) => void, adminDb: string, database: string): void {
  exec(adminDb, `CREATE DATABASE ${database};`);
  deferDatabaseDrop(database);
}

/** 探测结果缓存：undefined=未探测，null=可用，其余=不可用原因。按已验证连接串记忆，
 *  目标一变即失效重探（缓存不可跨目标复用）。 */
let probedUrl: string | undefined;
let probeResult: string | null | undefined;

const pgUnavailable = (url: string): string | null => {
  if (probedUrl === url && probeResult !== undefined) return probeResult;
  probedUrl = url;
  try {
    const conn = new PgConnection(url);
    conn.close();
    probeResult = null;
  } catch (error) {
    probeResult = `隔离实例应用库连接失败：${(error as Error).message}`;
  }
  return probeResult;
};

/** 守卫 + 可用性探测：requireIsolatedPg（统一入口）在任何连接/探测前按「当前环境」现取现验，
 *  返回已验证配置交实际连接使用——绝不捕获模块级旧值（防止验新连旧）；缺本轮标志或不一致
 *  直接抛错（拒绝连普通库），实例不可用 t.skip。 */
const assertUsable = (t: TestContext): IsolatedPgConfig => {
  const config = requireIsolatedPg();
  const unavailable = pgUnavailable(config.url);
  if (unavailable) t.skip(unavailable);
  return config;
};

/** 连接 → 本例 schema 记账：closeFixtureDb 收尾与 reopenFixtureDb 换连接用。 */
const schemaNames = new WeakMap<PgConnection, string>();

/** 本轮唯一 schema 前缀：一个测试进程一轮随机。提交型收尾不再删除 schema，回收候选靠
 *  此前缀圈定本轮归属，隔离实例停止时随自建数据目录整目录回收。 */
const RUN_SCHEMA_PREFIX = `ecctlx_r_${randomBytes(4).toString('hex')}`;

/** 是否属于本轮夹具创建的 schema（回收候选的归属口径；固定哨兵名不属于本轮）。 */
export const isRunOwnedSchema = (name: string): boolean => name.startsWith(RUN_SCHEMA_PREFIX);

/** 本轮回收候选（进程内记账）：提交型 schema 在 close 时入账，测试进程不做任何删除；
 *  真正的回收是隔离实例停止——isolated-pg 的 finally 停实例后删除带归属标记的自建数据
 *  目录，候选清单只用于断言与诊断（谁该被下一站回收）。 */
const pendingRecycleCandidates: string[] = [];

/** 只读快照：套件断言「提交型 close 已把本例 schema 记入回收候选」用。 */
export const recycleCandidates = (): readonly string[] => [...pendingRecycleCandidates];

const nextSchemaName = (prefix: string): string => {
  const slug = prefix.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 24) || 'fx';
  return `${RUN_SCHEMA_PREFIX}_t_${slug}_${randomBytes(5).toString('hex')}`;
};

/** 事务型夹具（默认）：schema 与本例全部 DDL/DML 在同一显式事务里，收尾回滚即整体丢弃。 */
export function openFixtureDb(t: TestContext, prefix = 'fx'): PgConnection {
  const schema = nextSchemaName(prefix);
  const conn = new PgConnection(assertUsable(t).url);
  // schema 本身也要建在事务里：BEGIN 之前的 DDL 会被自动提交，回滚就丢不掉它了。
  conn.exec('BEGIN');
  conn.exec(`CREATE SCHEMA ${schema}`);
  conn.exec(`SET LOCAL search_path TO ${schema}`);
  schemaNames.set(conn, schema);
  return conn;
}

/** 提交型夹具：「重开同一库仍能读到」类用例显式选用——独立持久 schema + 会话级持久
 *  search_path，语句即提交，跨连接贯穿；收尾由 closeFixtureDb 校验归属并记入回收候选，
 *  不在测试进程删除 schema。 */
export function openFixtureDbCommitted(t: TestContext, prefix = 'fx'): PgConnection {
  const schema = nextSchemaName(prefix);
  const conn = new PgConnection(assertUsable(t).url);
  conn.exec(`CREATE SCHEMA ${schema}`);
  conn.exec(`SET search_path TO ${schema}`);
  schemaNames.set(conn, schema);
  return conn;
}

/** 断连：记账外的连接（含重复 close）幂等成纯断连，断连失败不阻塞收尾。 */
const detachConn = (conn: PgConnection): void => {
  schemaNames.delete(conn);
  try {
    conn.close();
  } catch {
    // 已关闭或桥已断：断连目标已达成。
  }
};

/** 提交型归属校验 + 回收候选记账（不删除任何对象）：健康连接用 current_schema 复核归属，
 *  桥已断则按创建时的 WeakMap 记账兜底照常入候选。返回归属漂移（current_schema ≠ 记账
 *  schema）给 close 在脱离连接后上抛——记账先落、异常不吞，测试进程不做任何删除。 */
const recordRecycleCandidate = (conn: PgConnection, schema: string): string | null => {
  let drift: string | null = null;
  try {
    const current = conn.prepare('SELECT current_schema()::text AS s').get()?.s;
    if (current !== undefined && current !== schema) drift = String(current);
  } catch {
    // 连接已不可用：归属以 openFixtureDbCommitted 的创建记录为准，照常入候选。
  }
  if (!pendingRecycleCandidates.includes(schema)) pendingRecycleCandidates.push(schema);
  return drift;
};

/** 关闭连接并按夹具语义收尾：事务型 ROLLBACK 丢弃全部本例痕迹；提交型只校验归属、把
 *  schema 记入本轮回收候选，绝不在测试进程删除 schema（隔离实例停止时整目录统一回收）。
 *  幂等（finally 与 t.after 双调用安全）；桥已断时事务已由 PostgreSQL 随断连回滚，
 *  终止 worker 防悬挂；归属漂移在断连后上抛，收尾异常不吞、也不顶掉用例自身的失败。 */
export function closeFixtureDb(conn: PgConnection): void {
  const schema = schemaNames.get(conn);
  schemaNames.delete(conn);
  let drift: string | null = null;
  if (schema !== undefined) {
    if (conn.isTransaction) {
      try {
        conn.exec('ROLLBACK');
      } catch {
        conn.terminate();
      }
    } else {
      drift = recordRecycleCandidate(conn, schema);
    }
  }
  detachConn(conn);
  if (drift !== null) {
    throw new Error(`closeFixtureDb: 提交型连接 search_path 已漂移到 ${drift}，与本夹具 schema=${schema} 不一致`);
  }
}

/** 提交型重开：断开旧连接，另起一条应用库新连接并把持久 search_path 指回同一 schema，
 *  保持 SQLite 时代「重开同一文件」的跨连接持久化语义。事务型连接重开被拒绝：
 *  未提交数据重开后必然读不到，悄悄放行只会把提交语义偷换进事务型夹具。 */
export function reopenFixtureDb(conn: PgConnection): PgConnection {
  const schema = schemaNames.get(conn);
  if (schema === undefined) throw new Error('reopenFixtureDb: 连接不是 openFixtureDbCommitted 创建的提交型连接');
  if (conn.isTransaction) throw new Error('reopenFixtureDb: 事务型夹具连接不支持重开，请显式改用 openFixtureDbCommitted');
  detachConn(conn);
  const reopened = new PgConnection(requireIsolatedPg().url);
  reopened.exec(`SET search_path TO ${schema}`);
  schemaNames.set(reopened, schema);
  return reopened;
}

/** 统一入口共用的可用性分流：带 t 沿用 assertUsable（不可用 skip），不带 t 不可用直接抛错。 */
const requireUsableConfig = (t?: TestContext): IsolatedPgConfig => {
  if (t === undefined) {
    const config = requireIsolatedPg();
    const unavailable = pgUnavailable(config.url);
    if (unavailable) throw new Error(unavailable);
    return config;
  }
  return assertUsable(t);
};

/** 统一入口的 DDL 文件位置：元素为绝对路径或含路径分隔符的显式路径时按该路径原样读
 *  （知识包/插件测试的外部 schema 文件，如 platform-knowledge/pg/knowledge-schema.sql）；
 *  否则按 pg-fixture.ts 所在目录的 ../pg/<file> 解析（control-schema.sql 等同源）。 */
const loadSchemaDdl = (file: string): string => {
  const explicitPath = isAbsolute(file) || file.includes('/') || file.includes('\\');
  return readFileSync(explicitPath ? file : new URL(`../pg/${file}`, import.meta.url), 'utf8');
};

/** 统一 schema 入口的默认 DDL：传 schemaFiles: [] 显式建空 schema 覆盖此默认。 */
const DEFAULT_SCHEMA_FILES = ['control-schema.sql'];

/** 统一 schema 作用域连接串：应用库规范串 + 单个 options=-c search_path=<schema> 查询
 *  （W2 围栏唯一放行的 query 形态，node-postgres 会透传到服务端生效）。 */
const schemaScopedUrl = (base: string, schema: string): string =>
  `${base}?options=${encodeURIComponent(`-c search_path=${schema}`)}`;

/** 登记表锁键：与运行器回收器共用同一合同，多进程并发登记时串行化登记表创建与写入。 */
const SCHEMA_OWNER_REGISTRY_LOCK_KEY = 'ec-clinical/control-store-schema-registry';

/** 登记属主（schema 名 → 建它进程 pid）到应用库 public.ecctlx_schema_owners，供运行器在属主
 *  进程退出后回收：先取登记表级会话咨询锁，再确保登记表存在并 upsert，解锁放 finally；
 *  任何一步失败都上抛。所在连接 search_path 已指向本例 schema，故表名显式带 public.。 */
const registerSchemaOwner = (conn: PgConnection, schema: string): void => {
  conn.prepare('SELECT pg_advisory_lock(hashtext(?)) AS locked').get(SCHEMA_OWNER_REGISTRY_LOCK_KEY);
  try {
    conn.exec('CREATE TABLE IF NOT EXISTS public.ecctlx_schema_owners(schema_name text primary key, pid integer not null, created_at timestamptz not null default now())');
    conn.prepare('INSERT INTO public.ecctlx_schema_owners(schema_name, pid) VALUES ($1, $2) ON CONFLICT (schema_name) DO UPDATE SET pid = excluded.pid, created_at = now()').get(schema, process.pid);
  } finally {
    conn.prepare('SELECT pg_advisory_unlock(hashtext(?)) AS unlocked').get(SCHEMA_OWNER_REGISTRY_LOCK_KEY);
  }
};

/** 统一 schema 入口内核：独立持久 schema + 按序灌 DDL，灌完后登记属主 pid（registerSchemaOwner，
 *  供运行器在属主进程退出后回收），引导连接用完即关；无论 DDL 成败都把 schema 记入本轮回收
 *  候选（沿用提交型夹具机制，测试进程不做任何删除，停实例统一回收）。 */
const openFixtureSchemaCore = (
  t: TestContext | undefined,
  prefix: string,
  schemaFiles: readonly string[],
): { url: string; schema: string } => {
  const config = requireUsableConfig(t);
  const schema = nextSchemaName(prefix);
  const conn = new PgConnection(config.url);
  try {
    conn.exec(`CREATE SCHEMA ${schema}`);
    conn.exec(`SET search_path TO ${schema}`);
    for (const file of schemaFiles) conn.exec(loadSchemaDdl(file));
    registerSchemaOwner(conn, schema);
    return { url: schemaScopedUrl(config.url, schema), schema };
  } finally {
    recordRecycleCandidate(conn, schema);
    detachConn(conn);
  }
};

/** 统一入口（schema 作用域连接串）：测试与存储合同适配器由此拿「已指向本例 schema」的连接串，
 *  用 new PgConnection(url) 直连，不再自己建 schema/灌 DDL。默认灌 control-schema.sql。 */
export function openFixtureSchemaUrl(
  t: TestContext | undefined,
  prefix = 'fx',
  options: { schemaFiles?: string[] } = {},
): string {
  return openFixtureSchemaCore(t, prefix, options.schemaFiles ?? DEFAULT_SCHEMA_FILES).url;
}

/** 统一入口（连接串 + schema 名）：同 openFixtureSchemaUrl，另返回 schema 名供按 schema 名
 *  断言（pg_tables.schemaname 等）。 */
export function openFixtureSchema(
  t: TestContext | undefined,
  prefix = 'fx',
  options: { schemaFiles?: string[] } = {},
): { url: string; schema: string } {
  return openFixtureSchemaCore(t, prefix, options.schemaFiles ?? DEFAULT_SCHEMA_FILES);
}

/** 统一建库入口允许的库名前缀：ecctlx_ 为本轮隔离库族（与 W2 围栏放行的库名族一致），
 *  ecpknw_ 为知识包派生库名（resolveKnowledgeStoreTarget 的稳定 sha24 / 旧 sha8_PID 族，
 *  fixture 需按解析名原样建库模拟知识服务供给面）。 */
const FIXTURE_DB_NAME_PREFIXES = ['ecctlx_', 'ecpknw_'] as const;
/** 统一建库入口随机生成库名用的默认前缀（允许前缀表首项，本轮隔离库族）。 */
const FIXTURE_DB_NAME_PREFIX = FIXTURE_DB_NAME_PREFIXES[0];

/** 统一建库入口的默认库名：<前缀>t_<slug>_<10 位 hex 随机>，slug 规则同 nextSchemaName；
 *  prefix 本身是允许前缀（ecctlx_ / ecpknw_）时直接作库名前缀（如 ecpknw_t_<slug>_<hex>），
 *  其余只作 slug 并回落到默认前缀（本轮隔离库族，ecctlx_ 既有行为不变）。 */
const nextFixtureDatabaseName = (prefix: string): string => {
  const namePrefix = (FIXTURE_DB_NAME_PREFIXES as readonly string[]).includes(prefix) ? prefix : FIXTURE_DB_NAME_PREFIX;
  const slug = prefix.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 24) || 'fx';
  return `${namePrefix}t_${slug}_${randomBytes(5).toString('hex')}`;
};

/** 应用库规范串（无 query）换 pathname 库名段：本轮 host/port/用户口令不变。 */
const appUrlForDatabase = (config: IsolatedPgConfig, database: string): string => {
  const base = new URL(config.url);
  base.pathname = `/${database}`;
  return base.toString();
};

/** 统一建库入口：在本轮隔离实例的管理库上建专用物理库（默认随机名 ecctlx_t_*；传 name 必须
 *  仍在本轮库族内），可选 template 克隆与按序灌 DDL；deferDatabaseDrop 先记账再灌 DDL
 *  （灌失败也不丢库名），运行期不做任何删除。返回应用库规范串换库名的连接串（无 query），
 *  可直接交给 PgConnection（本轮库族在 W2 围栏放行）。 */
export function createFixtureDatabase(opts: {
  prefix: string;
  name?: string;
  schemaFiles?: string[];
  template?: string;
}): { database: string; url: string } {
  const database = opts.name ?? nextFixtureDatabaseName(opts.prefix);
  if (!FIXTURE_DB_NAME_PREFIXES.some((prefix) => database.startsWith(prefix))) {
    throw new Error(`createFixtureDatabase: 库名 ${database} 不以 ${FIXTURE_DB_NAME_PREFIXES.join(' 或 ')} 开头，不在本轮隔离库族内`);
  }
  const config = requireUsableConfig();
  const adminConn = new PgConnection(config.adminUrl);
  try {
    adminConn.exec(opts.template === undefined
      ? `CREATE DATABASE ${database}`
      : `CREATE DATABASE ${database} TEMPLATE ${opts.template}`);
  } finally {
    detachConn(adminConn);
  }
  deferDatabaseDrop(database);
  const url = appUrlForDatabase(config, database);
  if (opts.schemaFiles !== undefined && opts.schemaFiles.length > 0) {
    const conn = new PgConnection(url);
    try {
      for (const file of opts.schemaFiles) conn.exec(loadSchemaDdl(file));
    } finally {
      detachConn(conn);
    }
  }
  return { database, url };
}
