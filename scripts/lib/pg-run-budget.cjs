'use strict';
// PG 运行预算监视：只服务「本运行器自建」的隔离实例（EC_TEST_PG_RUN 与归属标记一致、仅回环、
// 目录来自本轮 isolated-pg 的 run 目录）。卷增长用 statfs 剩余空间差值监测——是整卷口径，
// 明确不同于 PG 目录精确尺寸；物理库数只轻量统计 data/base 下数字目录（减系统库），不递归扫文件。
// 超限或探测异常都会 abort：先给 callback 发信号并等它结束，再抛错；表在 finally 停掉。
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
// 归属标记常量走独立小模块，不反向 require isolated-pg.cjs（避免与其 CLI 块的 require 成环）
const { MARKER_FILE, MARKER_OWNER } = require('./pg-run-marker.cjs');
// 延迟删库清单消费器（纯逻辑，无 require 环）；PG 适配与装配方在本文件
const {
  createReclaimer, RECLAIM_DEFAULTS, DEFAULT_MANIFEST_PATHS, DEFAULT_PROTECTED_NAMES, DEFAULT_PROTECTED_PREFIXES,
} = require('./pg-reclaim.cjs');

const GIB = 1024 ** 3;
// PostgreSQL FirstNormalObjectId：≥ 16384 的数据库 OID 才是非系统库（1/4/5 等是模板与管理库）
const SYSTEM_DATABASE_OID_FLOOR = 16384;

// 默认值按 2026-12-16 实测单包全量峰值定值：platform-knowledge 387 库 / 4.87GiB、platform-control 120 库 / 4.77GiB
// （evidence/arch-refactor-20261216/test-runs/single-pk-via-gate-r1.log、single-pc-via-gate-r7.log），取 2 倍余量向上取整。
const DEFAULTS = Object.freeze({
  minFreeBytes: 8 * GIB, // 预留：卷剩余低于此值即中止
  maxGrowthBytes: 10 * GIB, // 允许增长：本轮期间卷剩余的下降量上限
  maxNonSystemDatabases: 800, // 非系统物理库上限（峰值口径）
  sampleMs: 1000, // 采样间隔；采样带防重叠守卫
  budgetLogLineMs: 60_000, // [pg-budget] 观测行节奏（EC_PG_BUDGET_LOG_LINE_MS 可覆盖，0=关闭）
});

class PgRunBudgetError extends Error {
  constructor(message, report) {
    super(message);
    this.name = 'PgRunBudgetError';
    this.code = 'PG_RUN_BUDGET_ABORT';
    this.report = report;
  }
}

/** 阈值校验：全部要求安全整数且在合法区间，非法值直接拒绝。 */
function validateBudgetOptions({ minFreeBytes, maxGrowthBytes, maxNonSystemDatabases, sampleMs } = {}) {
  const rules = [
    ['minFreeBytes', minFreeBytes, (v) => Number.isSafeInteger(v) && v > 0, '必须为正整数'],
    ['maxGrowthBytes', maxGrowthBytes, (v) => Number.isSafeInteger(v) && v >= 0, '必须为非负整数'],
    ['maxNonSystemDatabases', maxNonSystemDatabases, (v) => Number.isSafeInteger(v) && v >= 1, '必须为 ≥1 的整数'],
    ['sampleMs', sampleMs, (v) => Number.isSafeInteger(v) && v >= 1, '必须为 ≥1 的整数'],
  ];
  for (const [name, value, ok, why] of rules) {
    if (value !== undefined && !ok(value)) throw new Error(`非法预算阈值 ${name}=${value}：${why}`);
  }
}

/** 范围守卫：不是「本轮隔离实例」的环境一律拒绝监视，绝不碰共享/外部实例。 */
function assertBudgetScope(env) {
  const runId = env?.EC_TEST_PG_RUN;
  if (!/^[0-9a-f]{12}$/.test(String(runId ?? ''))) {
    throw new Error('拒绝监视：env.EC_TEST_PG_RUN 缺失或不是 12 位小写 hex（非本轮隔离实例）');
  }
  const host = String(env?.PGHOST ?? '');
  if (host !== '127.0.0.1' && host !== '::1') {
    throw new Error(`拒绝监视：PGHOST=${host} 不是回环地址（疑似共享实例）`);
  }
  const runDir = path.dirname(path.resolve(String(env?.TMP ?? '')));
  let marker = null;
  try {
    marker = JSON.parse(fs.readFileSync(path.join(runDir, MARKER_FILE), 'utf8'));
  } catch {
    marker = null;
  }
  if (!marker || marker.owner !== MARKER_OWNER || marker.runId !== runId) {
    throw new Error(`拒绝监视：${runDir} 缺少本轮归属标记或 runId 不匹配（${runId}）`);
  }
  const dataDir = path.join(runDir, 'data');
  if (!fs.existsSync(dataDir)) {
    throw new Error(`拒绝监视：本轮数据目录 ${dataDir} 不存在`);
  }
  return { runId, runDir, dataDir };
}

/** 默认物理库统计：只看 data/base 下数字目录名，≥ FirstNormalObjectId 计非系统库；不递归。 */
function countNonSystemDatabases(dataDir, oidFloor = SYSTEM_DATABASE_OID_FLOOR) {
  const baseDir = path.join(dataDir, 'base');
  if (!fs.existsSync(baseDir)) return 0;
  return fs.readdirSync(baseDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name) && Number(entry.name) >= oidFloor)
    .length;
}

/** 开关与节拍解析（接线约定）：默认关闭（运行期零 DROP，整轮实例最后整体销毁）；
 *  EC_PG_RECLAIM=0 强制关闭；EC_PG_RECLAIM_INTERVAL_MS 显式为正整数毫秒才启用，
 *  缺省 / 0 / 非法值都不启用。返回 null = 关闭。 */
function resolveReclaimSwitch(env, warn = () => {}) {
  if (env.EC_PG_RECLAIM === '0') return null;
  const raw = env.EC_PG_RECLAIM_INTERVAL_MS;
  if (raw === undefined || raw === '0') return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    warn(`[pg-budget] EC_PG_RECLAIM_INTERVAL_MS=${raw} 非法（须为 >0 的整数毫秒），运行期回收保持关闭`);
    return null;
  }
  return { intervalMs: value };
}

/** 预算观测行节奏：EC_PG_BUDGET_LOG_LINE_MS 覆盖（毫秒，0=关闭），缺省
 *  DEFAULTS.budgetLogLineMs，非法回默认。观测行与回收器是否启用无关，由预算采样器输出。 */
function resolveBudgetLogLineMs(env, warn = () => {}) {
  const raw = env.EC_PG_BUDGET_LOG_LINE_MS;
  if (raw === undefined || raw === '') return DEFAULTS.budgetLogLineMs;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    warn(`[pg-budget] EC_PG_BUDGET_LOG_LINE_MS=${raw} 非法（须为 ≥0 的整数毫秒），回默认 ${DEFAULTS.budgetLogLineMs}ms`);
    return DEFAULTS.budgetLogLineMs;
  }
  return value;
}

/** 自动启用条件：env 必须带齐本轮隔离实例注入的 psql 与连接键。缺任何一键（如纯测假 env）
 *  就不建回收器，行为与未接线时逐字节一致——绝不向未指明 psql 路径的进程外发探测。 */
function canAutoReclaim(env) {
  return Boolean(env.PG_PSQL_BIN && env.PGPORT && env.PGUSER && env.PGPASSWORD);
}

/** psql 一次调用：收集 stdout/stderr，超时杀进程；可选 input（脚本文本）写入 stdin 并 end
 *  （不传则 stdin 保持 ignore，行为不变），stdin 提前关闭的 EPIPE 吞掉、成败由退出码判定；
 *  spawn 失败/非 0 退出/超时都 reject，由调用方按拍兜底（只记日志）。 */
function spawnPsql(psqlBin, args, { env, timeoutMs, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(psqlBin, args, {
      env,
      windowsHide: true,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill(); // 超时杀进程
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    if (input !== undefined) {
      child.stdin.on('error', () => {}); // psql 提前退出导致 EPIPE：不崩进程，退出码说话
      child.stdin.end(input);
    }
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ stdout, stderr });
    };
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (timedOut) return finish(new Error(`psql 超过 ${timeoutMs}ms 已终止`));
      if (code !== 0) return finish(new Error(`psql 退出码 ${code}：${stderr.trim().slice(0, 400) || '(无 stderr)'}`));
      finish(null);
    });
  });
}

/** PG 适配：psql 路径与连接参数全部取自本轮隔离 env（PG_PSQL_BIN/PG*，管理库取
 *  PG_TEST_ADMIN_DATABASE ?? postgres），绝不另起一套配置解析。
 *  - listExistingDatabases：psql -At -c "SELECT datname FROM pg_database WHERE oid >= 16384"；
 *  - dropDatabases：单个 psql 进程逐条 DROP ... WITH (FORCE)（一条一个 -c，各自 autocommit），
 *    -q、ON_ERROR_STOP=0，超时 dropTimeoutMs 杀进程。清单名已过 NAME_PATTERN 校验
 *    （无双引号字符），双引号包裹即免注入。 */
function createPsqlReclaimAdapters(env, { dropTimeoutMs = RECLAIM_DEFAULTS.dropTimeoutMs } = {}) {
  const psqlBin = env.PG_PSQL_BIN;
  const adminDatabase = env.PG_TEST_ADMIN_DATABASE || 'postgres';
  const listExistingDatabases = async () => {
    const { stdout } = await spawnPsql(psqlBin,
      ['-X', '-At', '-q', '-d', adminDatabase, '-c', `SELECT datname FROM pg_database WHERE oid >= ${SYSTEM_DATABASE_OID_FLOOR}`],
      { env, timeoutMs: 30_000 });
    return stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  };
  const dropDatabases = async (names) => {
    // 一条 DROP 一个 -c：拼进同一 -c 的多语句会被 psql 当一个查询送入隐式事务，而
    // DROP DATABASE 不能在事务块内执行（整批报错）；分开传各自 autocommit，
    // ON_ERROR_STOP=0 保证单条失败不影响后续，仍只起这一个 psql 进程。
    const dropArgs = names.map((name) => ['-c', `DROP DATABASE IF EXISTS "${name}" WITH (FORCE);`]).flat();
    await spawnPsql(psqlBin, ['-X', '-q', '-v', 'ON_ERROR_STOP=0', '-d', adminDatabase, ...dropArgs],
      { env, timeoutMs: dropTimeoutMs });
    return names.length;
  };
  return { listExistingDatabases, dropDatabases };
}

/** 预算层回收器装配：开关/节拍（resolveReclaimSwitch，默认关闭）+ PG 适配。返回 null =
 *  本轮不回收（开关关闭或缺隔离 env 键），行为与未接线时一致；库数/增长观测行由预算
 *  采样器自己输出（见 withPgRunBudget），回收器只负责消费清单、维护 reclaimed/failed 计数。 */
function createBudgetReclaimer(env, { logger, warn }) {
  const reset = resolveReclaimSwitch(env, warn);
  if (!reset) return null;
  if (!canAutoReclaim(env)) return null;
  const adapters = createPsqlReclaimAdapters(env);
  return createReclaimer({
    // 清单路径随本轮 env 的 TMP 派生：测试进程的 tmpdir() 被隔离 env 重定向到 run tmp
    // （buildIsolatedPgEnv 设 TMP/TEMP/TMPDIR），两份清单都写在那里，预算进程不能读自己的
    // 系统临时目录；文件名与各写入方逐字一致。
    manifestPaths: env.TMP
      ? [path.join(env.TMP, 'pc-deferred-drops.txt'), path.join(env.TMP, 'knowledge-deferred-drops.txt')]
      : DEFAULT_MANIFEST_PATHS,
    protectedNames: [...DEFAULT_PROTECTED_NAMES, env.PGDATABASE, env.PG_TEST_DATABASE].filter(Boolean),
    protectedPrefixes: DEFAULT_PROTECTED_PREFIXES,
    intervalMs: reset.intervalMs,
    listExistingDatabases: adapters.listExistingDatabases,
    dropDatabases: adapters.dropDatabases,
    logger,
  });
}

// ---- schema 回收器：运行期把测试 schema 体量收敛到「存活进程的 schema」----

// 测试 schema 名合同：只有这三种形态会进 DROP，合同外名字一律跳过并计数
const SCHEMA_NAME_PATTERN = /^ecctlx_(p_(mem_[0-9a-f]{12}_\d+|[0-9a-f]{24})|r_[0-9a-f]{8}_t_[a-z0-9_]{1,24}_[0-9a-f]{10})$/;

const SCHEMA_REAP_DEFAULT_INTERVAL_MS = 15_000; // EC_PG_SCHEMA_REAP_INTERVAL_MS 缺省值；显式 0 关闭
const SCHEMA_REAP_LIMIT = 400; // 单拍至多提交的回收段数（与 buildSchemaReapScript 缺省 limit 同值）
const SCHEMA_REAP_CONCURRENCY_DEFAULT = 4; // EC_PG_SCHEMA_REAP_CONCURRENCY 缺省值：一拍并发 psql 路数（整数按 1–8 钳制）
const SCHEMA_REAP_CATCHUP_DEFAULT_MS = 1000; // EC_PG_SCHEMA_REAP_CATCHUP_MS 缺省值：有积压/失败时的下一拍快拍间隔
// 登记表尚未创建（首批登记前）的守卫标记：守卫 DO 块抛此异常时按空态处理，不计失败
const SCHEMA_OWNERS_ABSENT_MARKER = 'ECCTLX_SCHEMA_OWNERS_ABSENT';

/** schema 回收节拍：EC_PG_SCHEMA_REAP_INTERVAL_MS 覆盖（毫秒），默认 15000，显式 0 关闭，
 *  非法回默认并 warn。与 EC_PG_RECLAIM（延迟删库清单消费器）互不依赖。 */
function resolveSchemaReapIntervalMs(env, warn = () => {}) {
  const raw = env.EC_PG_SCHEMA_REAP_INTERVAL_MS;
  if (raw === undefined || raw === '') return SCHEMA_REAP_DEFAULT_INTERVAL_MS;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    warn(`[pg-budget] EC_PG_SCHEMA_REAP_INTERVAL_MS=${raw} 非法（须为 ≥0 的整数毫秒），回默认 ${SCHEMA_REAP_DEFAULT_INTERVAL_MS}ms`);
    return SCHEMA_REAP_DEFAULT_INTERVAL_MS;
  }
  return value;
}

/** schema 回收并发路数：EC_PG_SCHEMA_REAP_CONCURRENCY 覆盖，默认 4，整数按 1–8 钳制，
 *  非整数回默认并 warn。只决定一拍拆几路 psql，不改 limit 总段数口径。 */
function resolveSchemaReapConcurrency(env, warn = () => {}) {
  const raw = env.EC_PG_SCHEMA_REAP_CONCURRENCY;
  if (raw === undefined || raw === '') return SCHEMA_REAP_CONCURRENCY_DEFAULT;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    warn(`[pg-budget] EC_PG_SCHEMA_REAP_CONCURRENCY=${raw} 非法（须为 1–8 的整数），回默认 ${SCHEMA_REAP_CONCURRENCY_DEFAULT}`);
    return SCHEMA_REAP_CONCURRENCY_DEFAULT;
  }
  return Math.min(Math.max(value, 1), 8);
}

/** schema 回收快拍间隔：EC_PG_SCHEMA_REAP_CATCHUP_MS 覆盖（毫秒），默认 1000，非法回默认并 warn。
 *  本拍有积压（dead 数 > 提交段数）或失败时，下一拍用这个更短间隔立刻追。 */
function resolveSchemaReapCatchupMs(env, warn = () => {}) {
  const raw = env.EC_PG_SCHEMA_REAP_CATCHUP_MS;
  if (raw === undefined || raw === '') return SCHEMA_REAP_CATCHUP_DEFAULT_MS;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    warn(`[pg-budget] EC_PG_SCHEMA_REAP_CATCHUP_MS=${raw} 非法（须为 >0 的整数毫秒），回默认 ${SCHEMA_REAP_CATCHUP_DEFAULT_MS}ms`);
    return SCHEMA_REAP_CATCHUP_DEFAULT_MS;
  }
  return value;
}

/** 下一拍间隔决策（纯函数，便于单测）：本拍 dead 数 > 提交段数（没收完）或有失败 → 快拍
 *  catchupMs；否则回默认 intervalMs。 */
function resolveSchemaReapNextDelayMs({ dead = 0, submitted = 0, failed = 0 } = {}, { intervalMs, catchupMs }) {
  return dead > submitted || failed > 0 ? catchupMs : intervalMs;
}

/** schema 回收器连的库：登记表与被回收的 schema 都在应用库，优先取本轮隔离 env 的应用库名，
 *  都没有才回落管理库（旧行为兜底）。与「回收数据库」适配器（始终连管理库）互不影响。 */
function resolveSchemaReapDatabase(env) {
  return env.PG_TEST_DATABASE || env.PGDATABASE || env.PG_TEST_ADMIN_DATABASE || 'postgres';
}

/** 解析登记查询的 psql -A -t 输出：每行 `schema_name|pid`；空行/缺分隔/pid 非正整数等脏行直接丢弃。 */
function parseSchemaOwnerRows(stdout) {
  return stdout.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const sep = line.indexOf('|');
      if (sep <= 0) return null;
      const schema = line.slice(0, sep);
      const pid = Number(line.slice(sep + 1));
      if (!Number.isSafeInteger(pid) || pid <= 0) return null;
      return { schema, pid };
    })
    .filter(Boolean);
}

/** 属主进程存活试探：kill(pid, 0) 抛错（进程不存在/已退出）即判死。 */
function isLivePid(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 筛出属主已退出的登记行；isLive 注入便于单测与策略替换。 */
function selectDeadSchemaOwners(rows, isLive = isLivePid) {
  return rows.filter((row) => !isLive(row.pid));
}

/** 解析回收脚本末行的 `remaining:N` 输出（-A -t 单列）：取 N 的数值，解析不到按 0
 *  （调用方据此用提交段数推算 dropped）。 */
function parseSchemaReapRemaining(text) {
  const match = /remaining:(\d+)/.exec(String(text ?? ''));
  return match ? Number(match[1]) : 0;
}

/** 单条属主能否进回收脚本：schema 名过合同正则且 pid 为正整数（拼脚本与 skipped 计数共用）。 */
function isReapableSchemaOwner({ schema, pid } = {}) {
  const pidNum = Number(pid);
  return typeof schema === 'string'
    && SCHEMA_NAME_PATTERN.test(schema)
    && Number.isSafeInteger(pidNum) && pidNum > 0;
}

/** 均分清单：切成至多 parts 份按序连续片，各片大小差不超过 1、互斥且并集等于全集；
 *  空清单返回 []（0 片），片数至多 min(parts, 清单长度)——调用方只为非空片发 psql。 */
function splitSchemaReapOwners(list, parts) {
  const items = Array.isArray(list) ? list : [];
  const count = Number.isSafeInteger(parts) && parts >= 1 ? parts : 1;
  const chunks = [];
  for (let start = 0; start < items.length;) {
    const size = Math.ceil((items.length - start) / Math.max(1, count - chunks.length));
    chunks.push(items.slice(start, start + size));
    start += size;
  }
  return chunks;
}

/** 一批死属主的回收 psql 脚本（经 stdin 送达，不受命令行长度限制）：首行会话级 SET
 *  lock_timeout 后，每个属主一段独立 DO 块语句——不加 BEGIN/COMMIT，psql 自动提交，
 *  一段一个事务、段尾即释放锁，避免旧的单个大 DO 块把整批 DROP 压进同一事务打满锁表；
 *  段内先取会话咨询锁、按 schema 名 + pid 删登记，删到才 DROP SCHEMA。schema 必须过
 *  合同正则、pid 必须为正整数，不过的跳过（调用方按 skipped 计数）；至多 limit 段；末行
 *  SELECT 输出 `remaining:N`（本批名字里仍登记的数量）供推算 dropped。名字只会是合同三
 *  形态（无引号字符，无注入面），单/双引号包裹即免注入；无可用属主返回 null。 */
function buildSchemaReapScript(deadOwners, limit = 400) {
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : 400;
  const owners = (Array.isArray(deadOwners) ? deadOwners : []).filter(isReapableSchemaOwner).slice(0, cap);
  if (owners.length === 0) return null;
  const segment = ({ schema, pid }) => {
    const lockKey = `ec-clinical/control-store-schema:${schema}`;
    return `DO $reap$ BEGIN `
      + `PERFORM pg_advisory_lock(hashtext('${lockKey}')); `
      + `DELETE FROM public.ecctlx_schema_owners WHERE schema_name = '${schema}' AND pid = ${Number(pid)}; `
      + `IF FOUND THEN EXECUTE 'DROP SCHEMA IF EXISTS "${schema}" CASCADE'; END IF; `
      + `PERFORM pg_advisory_unlock(hashtext('${lockKey}')); `
      + `END $reap$;`;
  };
  const remainingLine = `SELECT 'remaining:' || count(*) FROM public.ecctlx_schema_owners`
    + ` WHERE schema_name IN (${owners.map(({ schema }) => `'${schema}'`).join(',')});`;
  return [`SET lock_timeout = '2s';`, ...owners.map(segment), remainingLine].join('\n');
}

/** schema 回收器装配：间隔为 0 或 canAutoReclaim 不满足时返回 null（静默不启动，行为与未接线一致）。
 *  tick 由采样循环按拍调用：内部自带时间守卫（下一次允许执行的时间戳）与在途守卫，到点先查登记
 *  （带 to_regclass 守卫，登记表还不存在按空态处理），筛出死属主再按 EC_PG_SCHEMA_REAP_CONCURRENCY
 *  （默认 4，1–8）均分成多路，每路独立脚本（至多 limit/N 向上取整段）经 stdin 并发送达 psql——
 *  一段一事务、逐段提交、锁随段释放；本拍 dead 数超过提交段数（有积压）或有失败时，下一拍提前到
 *  EC_PG_SCHEMA_REAP_CATCHUP_MS（默认 1000ms），否则回默认间隔；任何失败只记日志，绝不外抛。 */
function createSchemaReaper(env, { logger, warn }) {
  const intervalMs = resolveSchemaReapIntervalMs(env, warn);
  if (!intervalMs) return null; // 0 = 显式关闭
  if (!canAutoReclaim(env)) return null; // 缺隔离 env 键：绝不向进程外发探测
  const psqlBin = env.PG_PSQL_BIN;
  const schemaDatabase = resolveSchemaReapDatabase(env);
  const concurrency = resolveSchemaReapConcurrency(env, warn);
  const catchupMs = resolveSchemaReapCatchupMs(env, warn);
  // 查询前守卫：登记表可能还不存在，而纯 SQL 无法对 FROM 引用做惰性守卫，用 DO 块先探——
  // 表不存在时抛标记异常并借 ON_ERROR_STOP=1 拦下查询（调用方按空态处理，不计失败）。
  const listArgs = [
    '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-d', schemaDatabase,
    '-c', `DO $guard$ BEGIN IF to_regclass('public.ecctlx_schema_owners') IS NULL THEN RAISE EXCEPTION '${SCHEMA_OWNERS_ABSENT_MARKER}'; END IF; END $guard$;`,
    '-c', `SELECT schema_name || '|' || pid FROM public.ecctlx_schema_owners`,
  ];
  const reapArgs = ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=0', '-d', schemaDatabase];

  /** 一拍回收：返回 owners/dead/dropped/failed/skipped/submitted 计数，全部失败路径在本函数内消化。 */
  const reapOnce = async () => {
    let owners = 0;
    let dropped = 0;
    let failed = 0;
    let skipped = 0;
    let submitted = 0;
    let dead = [];
    try {
      const { stdout } = await spawnPsql(psqlBin, listArgs, { env, timeoutMs: 30_000 });
      const rows = parseSchemaOwnerRows(stdout);
      owners = rows.length;
      dead = selectDeadSchemaOwners(rows);
      const reapable = dead.filter(isReapableSchemaOwner); // 合同外名字不入脚本，另计 skipped
      skipped = dead.length - reapable.length;
      // 均分成 concurrency 路并发回收：每路独立脚本、独立 psql（至多 limit/N 向上取整段），
      // 单路慢/超时不再拖住其他路；dropped/failed 按路求和。剩余段数留给下一拍（配合快拍追积压）。
      const perReapLimit = Math.ceil(SCHEMA_REAP_LIMIT / concurrency);
      const jobs = splitSchemaReapOwners(reapable, concurrency)
        .map((part) => part.slice(0, perReapLimit)) // 每份各自截到 limit/N 向上取整
        .map((part) => ({ part, script: buildSchemaReapScript(part) }))
        .filter(({ script }) => script !== null); // 空片不成脚本（reapable 已全过合同，实际不会出现）
      submitted = jobs.reduce((sum, { part }) => sum + part.length, 0);
      await Promise.all(jobs.map(async ({ part, script }) => {
        try {
          const { stdout: reapStdout } = await spawnPsql(psqlBin, reapArgs,
            { env, timeoutMs: 60000, input: script }); // 脚本经 stdin 送达：一段一事务，逐段提交释放锁
          const remaining = parseSchemaReapRemaining(reapStdout); // 末行 remaining:N，解析不到按 0
          dropped += part.length - remaining; // 该路提交段数 − 仍登记数 = 该路实际回收数
        } catch (error) {
          failed += 1; // 该路回收 psql 非零退出/超时：计一次失败，不影响其他路
          logger(`[pg-schema-reap] 回收 psql 失败：${error?.message ?? error}`);
        }
      }));
    } catch (error) {
      if (String(error?.message ?? '').includes(SCHEMA_OWNERS_ABSENT_MARKER)) {
        return { owners: 0, dead: 0, dropped: 0, failed: 0, skipped: 0, submitted: 0 }; // 首批登记前：登记表还没有，安静空态
      }
      failed = 1; // 登记查询 psql 非零/超时
      logger(`[pg-schema-reap] 登记查询失败：${error?.message ?? error}`);
    }
    return { owners, dead: dead.length, dropped, failed, skipped, submitted };
  };

  let nextReapAt = Date.now() + intervalMs; // 下一次允许执行的时间戳：起点即记，满一个间隔才发第一拍
  let reapingNow = false;
  let stopped = false;
  let inflight = null;
  const tick = async () => {
    if (stopped || reapingNow || Date.now() < nextReapAt) return;
    reapingNow = true;
    inflight = (async () => {
      try {
        const { owners, dead, dropped, failed, skipped, submitted } = await reapOnce();
        // 积压驱动：本拍没收完（dead 数 > 提交段数）或有失败 → 下一拍快拍追；否则回默认节拍
        nextReapAt = Date.now() + resolveSchemaReapNextDelayMs({ dead, submitted, failed }, { intervalMs, catchupMs });
        logger(`[pg-schema-reap] db=${schemaDatabase} owners=${owners} dead=${dead} dropped=${dropped} failed=${failed} skipped=${skipped}`);
      } catch (error) {
        nextReapAt = Date.now() + intervalMs; // 异常拍回默认节拍
        logger(`[pg-schema-reap] 回收拍异常（忽略）：${error?.message ?? error}`); // 回收器任何失败都不外抛
      } finally {
        reapingNow = false;
      }
    })();
    await inflight;
  };
  const stop = async () => {
    stopped = true;
    if (inflight) await inflight; // 等在途一拍落地再收尾，不留悬挂 psql
  };
  return { tick, stop };
}

/**
 * withPgRunBudget(env, callback, options)：给回调装上本轮实例的资源预算监视。
 * - callback(signal)：signal 为 AbortSignal，abort 后回调应尽快收尾；本函数等 callback 结束后才抛；
 * - 启动、结束各采一次，期间按 sampleMs 采样（防重叠）；探测异常与超限都 abort；
 * - options 可注入：minFreeBytes/maxGrowthBytes/maxNonSystemDatabases/sampleMs、
 *   statfs(dir)、countDatabases(dataDir)、onReport(report)（测试探针）、log（观测日志的
 *   输出函数）；另按 env 开关自动装配延迟删库清单消费器（默认关闭，EC_PG_RECLAIM=0 强制关，
 *   EC_PG_RECLAIM_INTERVAL_MS 为正整数毫秒才启用），预算启动时 start、finally 里 stop；
 *   还会自动装配测试 schema 回收器（默认开启：EC_PG_SCHEMA_REAP_INTERVAL_MS 覆盖间隔，
 *   缺省 15s，0=关闭；缺隔离 env 键不启动），采样循环里到点按 EC_PG_SCHEMA_REAP_CONCURRENCY
 *   （默认 4 路）并发回收属主已退出的登记 schema，有积压下一拍以 EC_PG_SCHEMA_REAP_CATCHUP_MS
 *   （默认 1s）快拍追，任何失败只记日志。
 * - 观测行 `[pg-budget] databases=<n> growthBytes=<b> reclaimed=<r> failed=<f>` 由预算采样
 *   循环每 budgetLogLineMs 输出（EC_PG_BUDGET_LOG_LINE_MS 覆盖，0=关闭），与回收器是否
 *   启用无关；n/b 用现有 statfs / countDatabases 采样值，r/f 取回收器 stats()（未启用为 0），
 *   finally 收尾必再补一行。
 * 返回 callback 的返回值；预算中止抛 PgRunBudgetError（只含峰值与原因，不含凭据）。
 */
async function withPgRunBudget(env, callback, options = {}) {
  validateBudgetOptions(options);
  const { minFreeBytes, maxGrowthBytes, maxNonSystemDatabases, sampleMs } = { ...DEFAULTS, ...options };
  const statfs = options.statfs ?? ((dir) => fs.statfsSync(dir));
  const countDatabases = options.countDatabases ?? ((dir) => countNonSystemDatabases(dir));
  const onReport = options.onReport ?? (() => {});
  const { runId, runDir, dataDir } = assertBudgetScope(env); // 范围外直接拒绝，不建任何东西
  // 延迟删库清单消费器接线（两条调用路径——pg-owned-command 与 verify-all——共用同一套
  // 开关/默认值/保护名单；开关默认关闭、缺隔离 env 键时也为 null，行为与未接线时逐字节一致）
  const logger = options.log ?? ((line) => { console.log(line); });
  const reclaimer = createBudgetReclaimer(env, {
    logger,
    warn: (line) => { logger(line); },
  });
  if (reclaimer) reclaimer.start();
  // schema 回收器接线：默认开启（间隔 EC_PG_SCHEMA_REAP_INTERVAL_MS，0 关闭），缺隔离 env 键静默不启动；
  // tick 挂在采样循环（时间守卫在 reaper 内部），finally 里停止
  const schemaReaper = createSchemaReaper(env, { logger, warn: (line) => { logger(line); } });

  let startFree = null;
  let peakGrowthBytes = 0;
  let peakDatabases = 0;
  let stopSampling = false;
  let samplingNow = false;
  let abortError = null;
  const controller = new AbortController();

  const reportOf = (reason) => ({ runId, dataDir, aborted: Boolean(reason), reason: reason ?? null, peakGrowthBytes, peakDatabases });

  const abort = (reason) => {
    if (abortError) return;
    abortError = new PgRunBudgetError(
      `PG 资源预算中止（${reason}）；峰值卷增长 ${peakGrowthBytes} 字节，峰值非系统物理库 ${peakDatabases} 个，dataDir=${dataDir}`,
      reportOf(reason),
    );
    stopSampling = true; // 停止后续采样
    controller.abort(abortError.message);
  };

  // 预算观测行（与回收器解耦）：每 budgetLogLineMs 一行、首拍即落；databases/growthBytes
  // 现场采样（失败只省略字段），reclaimed/failed 取回收器累计（未启用为 0）。
  const budgetLogLineMs = resolveBudgetLogLineMs(env, (line) => { logger(line); });
  let lastBudgetLogAt = null;
  const emitBudgetLogLine = async () => {
    if (!budgetLogLineMs) return; // 0 = 观测行关闭：周期行与收尾行都不发
    const parts = ['[pg-budget]'];
    try {
      const stat = await statfs(runDir);
      const free = Number(stat.bavail) * Number(stat.bsize);
      const databases = Number(await countDatabases(dataDir));
      if (Number.isSafeInteger(databases)) parts.push(`databases=${databases}`);
      if (startFree !== null) parts.push(`growthBytes=${Math.max(0, startFree - free)}`);
    } catch {
      // 采样失败只省略库数/增长字段，观测行照发
    }
    const reclaimStats = reclaimer ? reclaimer.stats() : { reclaimed: 0, failed: 0 };
    parts.push(`reclaimed=${reclaimStats.reclaimed}`, `failed=${reclaimStats.failed}`);
    logger(parts.join(' '));
  };
  const maybeEmitBudgetLogLine = async () => {
    if (!budgetLogLineMs) return;
    const at = Date.now();
    if (lastBudgetLogAt !== null && at - lastBudgetLogAt < budgetLogLineMs) return;
    lastBudgetLogAt = at;
    await emitBudgetLogLine();
  };

  /** 单次采样：整卷 statfs 差值 + base 下数字目录轻量统计；探测异常按超限同口径 abort。 */
  const sample = async () => {
    if (stopSampling || samplingNow) return; // 无重叠：上一拍未结束或已叫停就跳过
    samplingNow = true;
    try {
      const stat = await statfs(runDir);
      const free = Number(stat.bavail) * Number(stat.bsize);
      if (startFree === null) {
        startFree = free; // 本轮起点
        if (free < minFreeBytes) abort(`卷剩余空间 ${free} 字节低于预留下限 ${minFreeBytes} 字节`);
      } else {
        const growth = startFree - free; // 正值=卷被吃掉的空间；整卷口径，非 PG 目录精确尺寸
        if (growth > peakGrowthBytes) peakGrowthBytes = growth;
        if (free < minFreeBytes) abort(`卷剩余空间 ${free} 字节低于预留下限 ${minFreeBytes} 字节`);
        else if (growth > maxGrowthBytes) abort(`卷可用空间较本轮起点下降 ${growth} 字节，超过增长上限 ${maxGrowthBytes} 字节`);
      }
      const databases = Number(await countDatabases(dataDir));
      if (databases > peakDatabases) peakDatabases = databases;
      if (!abortError && databases > maxNonSystemDatabases) {
        abort(`非系统物理库 ${databases} 个超过上限 ${maxNonSystemDatabases} 个`);
      }
    } catch (error) {
      abort(`资源探测失败：${error?.code ?? error?.message ?? '未知错误'}`);
    } finally {
      samplingNow = false;
    }
  };

  /** 采样循环单拍：预算采样 + 到点补观测行 + 到点 schema 回收拍；已中止就不再补（收尾行由 finally 负责）。 */
  const sampleAndMaybeLog = async () => {
    await sample();
    if (!stopSampling) {
      await maybeEmitBudgetLogLine();
      if (schemaReaper) await schemaReaper.tick(); // 时间守卫在 reaper 内部，失败只记日志
    }
  };

  await sampleAndMaybeLog(); // 启动采 + 首行观测
  let timer = null;
  let result;
  let callbackError = null;
  try {
    if (!abortError) timer = setInterval(() => { void sampleAndMaybeLog(); }, sampleMs);
    try {
      result = await callback(controller.signal); // abort 时先给信号，并等回调自己收尾
    } catch (error) {
      callbackError = error;
    }
  } finally {
    if (timer !== null) clearInterval(timer); // finally 停表，取消后不留句柄
    if (reclaimer) await reclaimer.stop(); // 回收器最后一拍：先消费最后一批记账，结束采才反映真实库数
    if (schemaReaper) await schemaReaper.stop(); // schema 回收器收尾：等在途一拍落地，不再发新拍
    await sample(); // 结束采（最后一拍）
    await emitBudgetLogLine(); // 收尾必有一行 [pg-budget] 观测点（与回收器是否启用无关）
    onReport(reportOf(abortError?.message ?? null));
  }
  if (abortError) throw abortError;
  if (callbackError) throw callbackError;
  return result;
}

module.exports = { withPgRunBudget, PgRunBudgetError, validateBudgetOptions, assertBudgetScope, countNonSystemDatabases, DEFAULTS, SYSTEM_DATABASE_OID_FLOOR, MARKER_FILE, MARKER_OWNER, resolveReclaimSwitch, resolveBudgetLogLineMs, canAutoReclaim, createBudgetReclaimer, resolveSchemaReapIntervalMs, resolveSchemaReapConcurrency, resolveSchemaReapCatchupMs, resolveSchemaReapNextDelayMs, resolveSchemaReapDatabase, SCHEMA_NAME_PATTERN, parseSchemaOwnerRows, selectDeadSchemaOwners, splitSchemaReapOwners, buildSchemaReapScript, parseSchemaReapRemaining, createSchemaReaper };
