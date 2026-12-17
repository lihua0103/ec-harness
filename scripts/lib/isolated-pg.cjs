'use strict';
// 专用测试 PG 运行器：在项目盘唯一临时目录里 initdb 一次性实例，绝不连共享/既有实例。
// 生命周期：磁盘余量守卫 → 取本轮 host lease(pg-host-lease) → 建目录(带归属标记) → initdb(SCRAM，禁 trust，
// pwfile 生命周期收在 initdb 小函数内) → pg_ctl -w 启动(启动前记 attempted/startedAfter，启动后无论成败都
// 捕获实例身份并写标记) → 回调 → finally/信号确认停止(status=3 且身份退出核验)后才删「本轮自建」目录并
// release lease；任何失败保留现场并以非 0 结束，不输出凭据。
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { buildIsolatedPgEnv } = require('./isolated-pg-env.cjs');

// 磁盘预检默认值取自 pg-run-budget 的 DEFAULTS（单一事实来源，避免两处常量漂移）：
// pg-run-budget 不反向 require 本模块，无 require 环。
const { DEFAULTS: PG_RUN_BUDGET_DEFAULTS } = require('./pg-run-budget.cjs');

// 归属标记常量下沉到 pg-run-marker.cjs（pg-run-budget.cjs 共用，切断它对本模块的反向 require 环）
const { MARKER_FILE, MARKER_OWNER } = require('./pg-run-marker.cjs');
// 实例身份标记：本轮 pg_ctl start 后由 pg-instance-identity 捕获的身份快照，stop/清理前必须用它核验
const IDENTITY_MARKER_FILE = '.isolated-pg-identity.json';
// 建 run 前的磁盘余量下限（默认）：minFreeBytes 预留 8GiB + 本轮增长预算 maxGrowthBytes 10GiB = 18GiB；
// 整轮门禁（verify-all）经 withIsolatedPg 传 maxGrowthBytes=24GiB，预检抬到 8+24=32GiB。
const DISK_FREE_REQUIRED_BYTES = PG_RUN_BUDGET_DEFAULTS.minFreeBytes + PG_RUN_BUDGET_DEFAULTS.maxGrowthBytes;
const WINDOWS_DEFAULT_BIN_ROOTS = ['C:\\Program Files\\PostgreSQL'];
const DEFAULT_VERSIONS = ['18', '17', '16', '15', '14'];
const PORT_RANGE = [20000, 45000];
const INITDB_TIMEOUT_MS = 120_000;
const START_TIMEOUT_MS = 120_000;
const CREATE_DB_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 90_000;
const PROBE_TIMEOUT_MS = 30_000;
const RUN_DIR_PATTERN = /^run-([0-9a-f]{12})$/;
/** stale 目录保留期：标记 createdAt 早于该时长的「已验证归属」run 目录才允许 sweep 删除。 */
const STALE_RUN_MAX_AGE_MS = 24 * 60 * 60_000;

// W1 统一 owner：host lease / 实例身份两类依赖走懒 require（依赖未落盘时仅运行到才触发，单测注入假件）
const defaultAcquireLease = (baseDir, runId) => require('./pg-host-lease.cjs').acquireHostLease(baseDir, runId);
const defaultCaptureIdentity = (args) => require('./pg-instance-identity.cjs').capturePgIdentity(args);
const defaultAssertIdentity = (identity) => require('./pg-instance-identity.cjs').assertPgIdentity(identity);
const defaultAssertExited = (identity) => require('./pg-instance-identity.cjs').assertPgExited(identity);

/** 随机小写 hex（默认 12 位）：用作本轮标记与 run-<runId> 目录名（与 RUN_DIR_PATTERN 守卫一致），不含敏感信息。 */
function randomHex(length = 12) {
  return crypto.randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length);
}

/** 随机口令：base64，长度足够对抗猜测；只写进本轮临时口令文件，从不打印。 */
function randomPassword() {
  return crypto.randomBytes(24).toString('base64');
}

/** 防呆：任何参数里出现 trust 认证都直接拒绝启动。 */
function assertNoTrustAuth(args) {
  const joined = args.join(' ').toLowerCase();
  if (/(^|\s|=)(trust)\b/.test(joined.replace(/--auth\s+/g, '--auth='))) {
    throw new Error('拒绝不安全启动：隔离实例只允许 scram-sha-256 认证，禁止 trust');
  }
  return args;
}

/** initdb 参数：固定 SCRAM-SHA-256，口令经临时 pwfile 传入（文件本身不落凭据日志）。 */
function buildInitdbArgs({ dataDir, user, pwfile }) {
  return assertNoTrustAuth([
    '--pgdata', dataDir,
    '--username', user,
    '--auth=scram-sha-256',
    '--pwfile', pwfile,
    '--encoding', 'UTF8',
    '--no-locale',
  ]);
}

/** 建 run 前的磁盘余量守卫：fs.statfsSync 检查目标盘空余 ≥ minFreeBytes + maxGrowthBytes
 *  （默认 = pg-run-budget DEFAULTS：预留 8GiB + 增长预算 10GiB = 18GiB；整轮门禁传 24GiB 增长 → 32GiB）。
 *  生产路径走真实 statfsSync；测试经 options.statfs 注入假件，绝不触碰真实盘。 */
function assertDiskFree(baseDir, { statfs = fs.statfsSync, minFreeBytes = PG_RUN_BUDGET_DEFAULTS.minFreeBytes, maxGrowthBytes = PG_RUN_BUDGET_DEFAULTS.maxGrowthBytes } = {}) {
  let stats;
  try {
    stats = statfs(baseDir);
  } catch (error) {
    throw new Error(`无法检查磁盘余量（${error.code ?? error.message}）：${baseDir}`);
  }
  const freeBytes = Number(stats.bavail) * Number(stats.bsize);
  const requiredBytes = minFreeBytes + maxGrowthBytes;
  if (!Number.isFinite(freeBytes) || freeBytes < requiredBytes) {
    const freeGiB = Number.isFinite(freeBytes) ? (freeBytes / 1024 ** 3).toFixed(2) : '未知';
    const requiredGiB = (requiredBytes / 1024 ** 3).toFixed(2);
    const minFreeGiB = (minFreeBytes / 1024 ** 3).toFixed(2);
    const growthGiB = (maxGrowthBytes / 1024 ** 3).toFixed(2);
    throw new Error(`磁盘余量不足：${baseDir} 可用 ${freeGiB}GiB，至少需要 ${requiredGiB}GiB（minFree ${minFreeGiB}GiB + growth ${growthGiB}GiB）`);
  }
}

/** 定位 PG 工具：显式 PG_BIN 优先，其次 PATH，最后 Windows 默认安装目录（PG18 在 Program Files）。 */
function resolvePgBin(env = process.env, explicitBin) {
  const wanted = ['initdb', 'pg_ctl', 'psql'].map((name) => (process.platform === 'win32' ? `${name}.exe` : name));
  const candidates = [];
  if (explicitBin || env.PG_BIN) candidates.push(explicitBin || env.PG_BIN);
  const sep = process.platform === 'win32' ? path.delimiter : ':';
  for (const dir of (env.PATH || '').split(sep)) {
    if (dir) candidates.push(dir);
  }
  for (const root of WINDOWS_DEFAULT_BIN_ROOTS) {
    for (const version of DEFAULT_VERSIONS) candidates.push(path.join(root, version, 'bin'));
  }
  for (const dir of candidates) {
    if (!path.isAbsolute(dir)) continue; // 相对路径候选一律跳过：生产禁止跨 cwd 调用相对 exe
    const full = wanted.map((name) => path.join(dir, name));
    if (full.every((file) => fs.existsSync(file))) return { binDir: dir, initdb: full[0], pgCtl: full[1], psql: full[2] };
  }
  throw new Error('找不到 initdb/pg_ctl/psql：请设置 PG_BIN 指向 PostgreSQL bin 目录，或将其加入 PATH');
}

/** 端口探测：在给定区间随机挑一个当前空闲的回环端口（绑定成功即释放，留给 postgres 使用）。 */
async function pickFreePort(host, { probePort } = {}) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = PORT_RANGE[0] + crypto.randomInt(PORT_RANGE[1] - PORT_RANGE[0]);
    try {
      if (probePort) { await probePort(host, port); return port; }
      await assertPortFree(host, port);
      return port;
    } catch {
      // 端口被占，换下一个
    }
  }
  throw new Error(`在 ${PORT_RANGE[0]}-${PORT_RANGE[1]} 找不到空闲回环端口`);
}

/** 校验端口当前空闲：能监听成功说明没被共享实例或别的进程占用。 */
function assertPortFree(host, port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ host, port, exclusive: true }, () => {
      server.close(() => resolve());
    });
  });
}

/** 等待回环端口可连通：pg_ctl 返回后仍要确认 TCP 真正就绪才算启动成功。 */
function probeTcpDefault(host, port, timeoutMs = PROBE_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  const tryOnce = () => new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
  });
  return (async () => {
    while (Date.now() < deadline) {
      if (await tryOnce()) return;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error(`等待 ${host}:${port} 就绪超时（${timeoutMs}ms）`);
  })();
}

/** 只删「本轮自建」的目录：归属标记缺失或不符一律拒绝，防止误删现有目录/数据（内部函数，不对外导出）。 */
function removeOwnedDir(runDir, runId) {
  if (!fs.existsSync(runDir)) return; // 已被本轮早前步骤清掉则幂等返回
  const markerPath = path.join(runDir, MARKER_FILE);
  let marker = null;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch {
    marker = null;
  }
  if (!marker || marker.owner !== MARKER_OWNER || marker.runId !== runId) {
    throw new Error(`目录 ${runDir} 缺少本轮归属标记，拒绝删除（请人工排查）`);
  }
  fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** 取子进程输出末尾做排查线索（initdb/pg_ctl 输出不含口令，可安全回显）。 */
function outputTail(result, lines = 10) {
  const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  if (!text) return '(无输出)';
  return text.split('\n').slice(-lines).join('\n');
}

/** 生产基目录固定：项目盘根\ec-isolated-pg（仓库在 D 盘即 D:\ec-isolated-pg，非链接、非临时目录）。 */
function defaultIsolatedPgBaseDir(root) {
  return path.join(path.parse(path.resolve(root)).root, 'ec-isolated-pg');
}

/** 基目录守卫：只认「盘根\ec-isolated-pg」这一种规范布局（如 D:\ec-isolated-pg）。
 *  临时目录、用户目录、嵌套目录一律视为非法 stale 根，拒绝清扫。 */
function isCanonicalIsolatedPgBase(resolvedBase) {
  return path.basename(resolvedBase) === 'ec-isolated-pg'
    && path.dirname(resolvedBase) === path.parse(resolvedBase).root;
}

/** PID 存活探测（0 号信号）：成功=活着；ESRCH=确认已死；EPERM/其它错误=活着或无法确认，
 *  一律按存活处理——保守方向宁可多保留，绝不因探测误判删掉仍在跑的实例。 */
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

/** initdb 小函数：本轮口令文件的生命周期完全收在本函数内——写 → initdb → finally 立即删。
 *  旧实现把 pwfile 删除挂在退出钩子，initdb 之后到退出钩子之间的异常会留下口令残留窗口；
 *  现在任何分支（成功/失败/spawn 抛异常）返回前 pwfile 都已清除，删除只针对本轮已知路径，
 *  未知路径一律不碰。 */
function runInitdb({ spawn, tools, dataDir, user, pwfile, password }) {
  fs.writeFileSync(pwfile, password, { mode: 0o600 });
  let failure = null;
  let result;
  try {
    result = spawn(tools.initdb, buildInitdbArgs({ dataDir, user, pwfile }), { timeout: INITDB_TIMEOUT_MS, encoding: 'utf8', windowsHide: true });
    if (result.error || result.status !== 0) {
      failure = new Error(`initdb 失败（exit ${result.status ?? 'ERR'}）：\n${outputTail(result)}`);
    }
  } catch (error) {
    failure = error;
  } finally {
    try {
      fs.rmSync(pwfile, { force: true, maxRetries: 10, retryDelay: 100 });
    } catch (pwError) {
      const note = `本轮口令文件删除失败（${pwError.code ?? 'ERR'}）：${pwfile}`;
      if (failure) failure.message += `\n另有${note}`;
      else failure = new Error(note);
    }
  }
  if (failure) throw failure;
  return result;
}

/** pg_ctl start 小函数：启动前记 attempted 与 startedAfter（供身份捕获框定「本轮启动之后」的进程），
 *  启动后无论成败都捕获实例身份并写身份标记；捕获失败按「未知身份」处理——后续 stop/清理一律被拒，
 *  保留现场，绝不误停误删。 */
async function startPgInstance({ spawn, tools, dataDir, port, startArgs, captureIdentity, writeIdentityMarker, log, runId }) {
  const startedAfter = Date.now();
  const started = spawn(tools.pgCtl, startArgs, { timeout: START_TIMEOUT_MS, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
  let identity = null;
  try {
    identity = await captureIdentity({ dataDir, port, pgCtl: tools.pgCtl, startedAfter });
  } catch (captureError) {
    identity = null;
    log(`[isolated-pg] 实例身份捕获失败（按未知身份处理）run=${runId}：${captureError.message}`);
  }
  writeIdentityMarker(identity); // identity 为 null 时跳过：未知身份让后续 stop/清理被拒而保留现场
  return { started, startedAfter, identity };
}

/** 启动健康检查小函数：start 成功后跑 pg_ctl status；检查自身抛异常也按「不确定」处理。 */
function probeStartStatus({ spawn, tools, dataDir, startedStatus }) {
  try {
    return startedStatus === 0
      ? spawn(tools.pgCtl, ['status', '-D', dataDir], { timeout: STOP_TIMEOUT_MS, encoding: 'utf8', windowsHide: true })
      : { status: startedStatus ?? 1 };
  } catch (probeError) {
    return { status: null, signal: null, error: probeError }; // 健康检查本身抛异常也按「不确定」处理
  }
}

/** 停止并确认小函数：任一次 stop 前先核验实例身份（身份不符=有人动过实例，拒绝停止），fast→immediate，
 *  只有 status 明确返回 3（未运行）且 assertPgExited 确认本轮 postgres 已退出才算停稳；任何不确定都
 *  抛带 outcome 标签的错误，由调用方保留现场，绝不带删目录。 */
function stopPgInstance({ spawn, tools, dataDir, runDir, identity, assertIdentity, assertExited }) {
  try {
    assertIdentity(identity);
  } catch (error) {
    const wrapped = new Error(`停止前身份核验失败（${error.message}），保留现场供排查：${runDir}`);
    wrapped.outcome = 'kept-identity-mismatch';
    throw wrapped;
  }
  const stop = spawn(tools.pgCtl, ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '30'], { timeout: STOP_TIMEOUT_MS, encoding: 'utf8', windowsHide: true });
  if (stop.status !== 0) {
    spawn(tools.pgCtl, ['stop', '-D', dataDir, '-m', 'immediate', '-w', '-t', '30'], { timeout: STOP_TIMEOUT_MS, encoding: 'utf8', windowsHide: true });
  }
  const status = spawn(tools.pgCtl, ['status', '-D', dataDir], { timeout: STOP_TIMEOUT_MS, encoding: 'utf8', windowsHide: true });
  // 只有 status 明确返回 3（未运行）且无 error/signal 才算确认已停；0/1/2/4/null/异常一律视为不确定：
  // 不确定时绝不删除目录，保留现场并传播失败，防止误删仍在写盘的数据目录
  const confirmedStopped = !status.error && !status.signal && status.status === 3;
  if (!confirmedStopped) {
    const detail = status.error?.code ?? (status.signal ? `signal ${status.signal}` : `exit ${status.status ?? 'ERR'}`);
    const error = new Error(`无法确认隔离实例已停止（pg_ctl status ${detail}），保留现场供排查：${runDir}`);
    error.outcome = `kept-unconfirmed-stop(${detail})`;
    error.detail = detail;
    throw error;
  }
  try {
    assertExited(identity); // status=3 还不够：必须确认本轮 postgres 进程已退出才允许清理
  } catch (error) {
    const wrapped = new Error(`无法确认本轮 postgres 已退出（${error.message}），保留现场供排查：${runDir}`);
    wrapped.outcome = 'kept-exit-unconfirmed';
    throw wrapped;
  }
  return status;
}

/** 安全 stale-sweep：只处理基目录下 run-<runId> 命名的目录及其归属标记文件；目录名、标记
 *  owner、标记 runId 三者互相印证、超过保留期（默认 24h，避免误伤并行在跑的兄弟轮次），
 *  且身份标记经 pg-instance-identity 的退出核验确认本轮 postgres 已退出，四条全过才删除。
 *  W1 起 wrapper（本脚本进程）pid 只作取证、不再作为清理依据：凭「wrapper 已死」清理历史
 *  会误删 wrapper 退出后仍在跑的 postgres。身份标记缺失、身份未知、退出核验失败或无法确认
 *  一律保留或拒绝——年龄只作初筛，绝不据年龄单方面删目录。守卫不满足（非法基目录/标记缺失
 *  或不符/时间不可解析/未过期/删除失败）一律拒绝并逐条回报，绝不递归删除任何未验证路径。
 *  依赖可注入，便于回归测试。仅显式调用：withIsolatedPg 启动路径不自动扫描、不清理任何历史目录。 */
function sweepStaleRuns(baseDir, {
  now = Date.now(),
  maxAgeMs = STALE_RUN_MAX_AGE_MS,
  isCanonicalBase = isCanonicalIsolatedPgBase,
  assertRunExited = defaultAssertExited,
  readdir = fs.readdirSync,
  readFile = fs.readFileSync,
  remove = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
} = {}) {
  const resolved = path.resolve(String(baseDir));
  if (!isCanonicalBase(resolved)) {
    return { swept: [], kept: 0, refused: [{ name: resolved, reason: '非法 stale 根：只认 盘根\\ec-isolated-pg' }] };
  }
  let entries;
  try {
    entries = readdir(resolved, { withFileTypes: true });
  } catch (error) {
    return { swept: [], kept: 0, refused: [{ name: resolved, reason: `readdir 失败: ${error.code ?? error.message}` }] };
  }
  const swept = [];
  const refused = [];
  let kept = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = RUN_DIR_PATTERN.exec(entry.name);
    if (!match) continue; // 非 run-<runId> 命名的一律不看不删
    let marker = null;
    try {
      marker = JSON.parse(readFile(path.join(resolved, entry.name, MARKER_FILE), 'utf8'));
    } catch {
      marker = null;
    }
    if (!marker || marker.owner !== MARKER_OWNER) {
      refused.push({ name: entry.name, reason: '归属标记缺失或不符' });
      continue;
    }
    if (marker.runId !== match[1]) {
      refused.push({ name: entry.name, reason: '标记 runId 与目录名不符' });
      continue;
    }
    const createdAtMs = new Date(marker.createdAt ?? '').getTime();
    if (!Number.isFinite(createdAtMs)) {
      refused.push({ name: entry.name, reason: '标记 createdAt 缺失或不可解析' });
      continue;
    }
    if (now - createdAtMs < maxAgeMs) { kept += 1; continue; } // 未过期：可能是并行兄弟轮次
    let identity = null;
    try {
      identity = JSON.parse(readFile(path.join(resolved, entry.name, IDENTITY_MARKER_FILE), 'utf8'));
    } catch {
      identity = null;
    }
    if (!identity || typeof identity !== 'object') {
      // 仅凭「wrapper pid 已死」不清理历史：实例可能由 wrapper 的子进程继续在跑，必须身份核验
      refused.push({ name: entry.name, reason: '缺身份标记：仅凭 wrapper pid 不清理历史（请人工核实 postgres 是否仍在运行）' });
      continue;
    }
    let exitedConfirmed = false;
    try {
      assertRunExited(identity);
      exitedConfirmed = true;
    } catch {
      exitedConfirmed = false; // 未退出/无法确认：宁可保留
    }
    if (!exitedConfirmed) { kept += 1; continue; }
    try {
      remove(path.join(resolved, entry.name));
      swept.push(entry.name);
    } catch (error) {
      refused.push({ name: entry.name, reason: `删除失败: ${error.code ?? error.message}` });
    }
  }
  return { swept, kept, refused };
}

/**
 * 核心入口：withIsolatedPg(root, async (env) => { ... })。
 * - env 是 buildIsolatedPgEnv 生成的完整新对象，父环境（含 process.env）绝不被改写；
 * - 原样返回 callback 的返回值；callback 抛错或清理失败都会向上抛（CLI 侧转成非 0 退出码）；
 * - callback 抛 retainLease===true 的错误（如 owned 命令失败待排查）时保留锁与现场：不停止、不清理、不释放 lease；
 * - 清理前必须确认实例已停止（身份核验 + status=3 + 退出核验）；停不下来/身份未知则保留目录与锁并把路径写进错误信息供排查。
 */
async function withIsolatedPg(root, callback, options = {}) {
  const {
    spawn = spawnSync,
    probePort = null,
    probeTcp = null, // 测试注入用；缺省真实探测回环 TCP
    log = () => {},
    baseDir = defaultIsolatedPgBaseDir(root),
    pgBin,
    toolsOverride = null, // 测试注入用；缺省按 PG_BIN/PATH/Windows 默认定位
    user = 'ec_dsh_test',
    database = 'ec_clinical_test',
    startTimeoutSec = 60,
    // 磁盘预检阈值：未传用 pg-run-budget DEFAULTS（8GiB 预留 + 10GiB 增长 = 18GiB）；整轮门禁传 24GiB 增长 → 32GiB
    minFreeBytes,
    maxGrowthBytes,
    // W1 统一 owner 注入点：host lease、实例身份、磁盘余量——生产走懒 require/真实 statfs，测试注入假件
    acquireLease = null,
    captureIdentity = null,
    assertIdentity = null,
    assertExited = null,
    statfs = fs.statfsSync,
    exit = (code) => process.exit(code), // 测试注入用：信号处理里的进程退出，缺省真退出
  } = options;
  const resolvedBase = path.resolve(String(baseDir));
  // 生产路径（真实 spawn）基目录固定为项目盘根\ec-isolated-pg（仓库在 D 盘即 D:\ec-isolated-pg）：
  // 拒绝非固定基目录；只有显式注入假 spawn 的测试模式才允许自定义测试 base
  if (spawn === spawnSync) {
    const expected = defaultIsolatedPgBaseDir(root);
    if (resolvedBase !== expected) {
      throw new Error(`生产路径基目录固定为 ${expected}，拒绝自定义 baseDir：${resolvedBase}`);
    }
  }
  const tools = toolsOverride || resolvePgBin(process.env, pgBin); // 先定位工具，找不到就不建任何目录
  const runId = randomHex(12);
  fs.mkdirSync(resolvedBase, { recursive: true });
  assertDiskFree(resolvedBase, { statfs, minFreeBytes, maxGrowthBytes }); // 建 run 前真实盘余量 ≥ minFree + growth（默认 8+10=18GiB），不足即失败
  const lease = await (acquireLease || defaultAcquireLease)(resolvedBase, runId); // 建 run 目录前先取本轮 host lease
  let leaseReleased = false;
  const releaseLease = () => {
    if (!lease || leaseReleased) return;
    leaseReleased = true;
    lease.release();
  };
  // 启动不扫描、不处理任何历史目录：stale-sweep 仅作显式函数保留，是否清理由调用方显式决策
  // 目录名 run-<12hex runId>，与 RUN_DIR_PATTERN 守卫一致：mkdirSync 非递归排他创建（mode 0700），
  // 同名目录已存在即碰撞，立即抛出——绝不复用、绝不清理他人目录；随后先写归属标记确立所有权，再注册信号/退出回收
  const runDir = path.join(resolvedBase, `run-${runId}`);
  fs.mkdirSync(runDir, { mode: 0o700 });
  // 归属标记带 pid 仅作取证：显式 stale-sweep 不再凭 wrapper pid 判死，只认身份标记 + 退出核验。
  // 此时尚未 initdb/启动任何 PG 子进程（首个 PG 子进程是下面 runInitdb 里的 initdb）；
  // 标记写不出来 = removeOwnedDir 永远会拒绝删除，残留锁又因 run 目录在而过不了回收条件：
  // 与其留下永不回收的锁，不如保留 run 目录空壳、照常释放主机锁并明确上抛，交人工看目录。
  try {
    fs.writeFileSync(path.join(runDir, MARKER_FILE), `${JSON.stringify({ owner: MARKER_OWNER, runId, createdAt: new Date().toISOString(), pid: process.pid }, null, 2)}\n`);
  } catch (markerError) {
    let leaseOutcome = '主机锁已释放';
    try {
      releaseLease();
    } catch (releaseError) {
      leaseOutcome = `主机锁释放失败（${releaseError.message}），锁保留待排查`;
    }
    log(`[isolated-pg] 归属标记写入失败，保留 run 目录并释放主机锁 run=${runId} dir=${runDir}：${markerError.message}`);
    throw new Error(`归属标记写入失败（${markerError.code ?? markerError.message}）：run 目录已保留、未启动实例、${leaseOutcome}：${runDir}`);
  }
  const dataDir = path.join(runDir, 'data');
  const tmpDir = path.join(runDir, 'tmp');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(tmpDir);

  const password = randomPassword();
  const pwfile = path.join(tmpDir, `pwfile-${runId}`); // 写入与删除都收在 runInitdb 内，返回即已清除
  let running = false;
  let shutDown = false;
  let startAttempted = false;
  let exitVerified = false;
  let callbackInFlight = false;
  let identity = null;

  /** 写实例身份标记（身份未知时跳过）：后续 stop/清理必须凭它核验，未知身份一律保留现场。 */
  const writeIdentityMarker = (identityValue) => {
    if (!identityValue) return;
    try {
      fs.writeFileSync(path.join(runDir, IDENTITY_MARKER_FILE), `${JSON.stringify(identityValue, null, 2)}\n`, { mode: 0o600 });
    } catch (markerError) {
      log(`[isolated-pg] 身份标记写入失败 run=${runId}：${markerError.message}`);
    }
  };

  /** 停实例（身份核验 → fast→immediate → status=3 + 退出核验）并确认停稳才删本轮目录、释放 lease。
   *  pwfile 已在 runInitdb 内无条件清除，这里不再管口令文件；正常/失败都以一行 cleanup outcome 收尾，
   *  供验收核对。任何不确定（身份未知/身份不符/status 非 3/退出未确认）都保留现场与锁，绝不误停误删；
   *  start 一经尝试，exitVerified 是删除前的硬条件——没有已核实的退出证据绝不删除目录、绝不解锁；
   *  outcome=removed 仅在目录清除且 lease 释放都成功后写，解锁失败明确记 kept-lease 并上抛。 */
  const shutdown = () => {
    if (shutDown) return;
    shutDown = true;
    let outcome = 'kept';
    try {
      if (running) {
        if (!identity) {
          outcome = 'kept-unknown-identity';
          throw new Error(`实例身份未知，拒绝停止并保留现场供排查：${runDir}`);
        }
        try {
          stopPgInstance({ spawn, tools, dataDir, runDir, identity, assertIdentity: assertIdentity || defaultAssertIdentity, assertExited: assertExited || defaultAssertExited });
        } catch (stopError) {
          outcome = stopError.outcome ?? 'kept';
          throw stopError;
        }
        running = false;
        exitVerified = true; // 已核实退出：身份核验 + status=3 + 退出核验全部通过
      }
      if (startAttempted && !exitVerified) {
        // start 已尝试但从未取得已核实的退出证据（如 pg_ctl start 抛异常、身份捕获前失败）：
        // 绝不删除目录、绝不解锁
        outcome = 'kept-start-unverified';
        throw new Error(`start 已尝试但未取得已核实的退出证据，保留现场供排查：${runDir}`);
      }
      removeOwnedDir(runDir, runId); // 只删本轮自建目录；父目录（可能并行兄弟轮次）永不触碰
      try {
        releaseLease(); // 仅本轮身份目录确认清除后释放
        log(`[isolated-pg] host lease released run=${runId}`);
      } catch (releaseError) {
        outcome = 'kept-lease'; // 解锁失败绝不记 removed：明确记 kept-lease 并上抛
        throw new Error(`本轮身份目录已清除但 host lease 释放失败（${releaseError.message}），保留锁记录供排查 run=${runId}`);
      }
      outcome = 'removed'; // 仅在目录清除且 lease 释放都成功后标记
    } finally {
      log(`[isolated-pg] cleanup outcome=${outcome} run=${runId}`);
    }
  };

  const onSignal = (signal) => {
    if (callbackInFlight) {
      // W1：信号到达时回调尚未结束——只保留锁与现场，绝不停止/删除/解锁，记录原因供排查
      log(`[isolated-pg] 收到 ${signal} 时回调未结束，只保留锁与现场（不停止/不删除/不解锁）run=${runId} dir=${runDir}`);
      console.error(`[isolated-pg] 回调未结束收到 ${signal}，锁与现场已保留供排查：${runDir}`);
      process.exitCode = 1;
      exit(signal === 'SIGINT' ? 130 : 143);
      return;
    }
    log(`[isolated-pg] 收到 ${signal}，停止并清理本轮实例 run=${runId}`);
    try { shutdown(); } catch (error) { console.error(`[isolated-pg] ${error.message}`); process.exitCode = 1; }
    exit(signal === 'SIGINT' ? 130 : 143);
  };
  const onExit = () => {
    if (callbackInFlight) {
      // 回调未结束时进程退出：同样只保留锁与现场，不做任何清理动作
      console.error(`[isolated-pg] 进程退出时回调未结束，锁与现场已保留供排查：${runDir}`);
      return;
    }
    try { shutdown(); } catch { /* exit 阶段尽力而为，信号处理器已兜底 */ }
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.once('exit', onExit);

  try {
    const port = await pickFreePort('127.0.0.1', { probePort });
    runInitdb({ spawn, tools, dataDir, user, pwfile, password }); // pwfile 生命周期收在本函数内，返回即已清除
    log(`[isolated-pg] run=${runId} datadir=${dataDir} port=${port}`);
    const startArgs = assertNoTrustAuth([
      'start', '-D', dataDir, '-l', path.join(runDir, 'server.log'), '-w', '-t', String(startTimeoutSec),
      // -l 让 detached 的 postgres 把输出写进文件而非继承本进程管道，否则 spawnSync 会等到超时
      '-o', `-p ${port} -h 127.0.0.1 -k ${tmpDir}`, // 默认路径在盘根、无空格，避免 Windows 引号转义问题
    ]);
    // stdio 全 ignore：Windows 下 postgres 会继承 pg_ctl 的管道写端，走管道会等 EOF 直到超时
    startAttempted = true; // pg_ctl start 前置 attempted/startedAfter：身份捕获要框定「本轮启动之后」的进程
    const { started, identity: capturedIdentity } = await startPgInstance({
      spawn, tools, dataDir, port, startArgs,
      captureIdentity: captureIdentity || defaultCaptureIdentity, writeIdentityMarker, log, runId,
    });
    identity = capturedIdentity; // 启动后即使失败也已捕获身份并写标记；未知身份让 stop/清理被拒而保留现场
    // 启动确认从严：只有 status 明确 0（运行中）才算启动成功；其余走完整停止流程，
    // 期间任何不确定都保留现场，绝不带删目录
    const status = probeStartStatus({ spawn, tools, dataDir, startedStatus: started.status });
    const startConfirmed = !status.error && !status.signal && status.status === 0;
    if (started.error || started.status !== 0 || !startConfirmed) {
      running = true; // 可能已半启动，交给 shutdown 走完整停止流程（身份未知会拒停并保留现场）
      shutdown(); // 确认停止失败会在这里抛错并保留现场
      throw new Error(`pg_ctl 启动失败（exit ${started.status ?? 'ERR'}，status exit ${status.status}，err ${started.error?.code ?? status.error?.code ?? '-'}）：\n${outputTail(started)}\n-- pg_ctl status --\n${outputTail(status, 5)}`);
    }
    running = true;
    await (probeTcp || probeTcpDefault)('127.0.0.1', port); // TCP 就绪才把环境交给回调
    const env = buildIsolatedPgEnv(process.env, {
      host: '127.0.0.1', port, user, password, database, adminDatabase: 'postgres',
      tmpDir, pgBin: tools.binDir, psqlBin: tools.psql, runId,
    });
    // initdb 只有 postgres 模板库：经管理库把本轮应用库建出来（只新建，绝不写清库 SQL）
    const created = spawn(tools.psql, ['-X', '-v', 'ON_ERROR_STOP=1', '-d', 'postgres', '-c', `CREATE DATABASE ${database}`], { timeout: CREATE_DB_TIMEOUT_MS, encoding: 'utf8', env, windowsHide: true });
    if (created.error || created.status !== 0) {
      throw new Error(`建库失败（${database}，exit ${created.status ?? 'ERR'}）：\n${outputTail(created)}`);
    }
    callbackInFlight = true; // 显式跟踪：回调未结束时信号/退出只保留锁与现场，不做任何清理
    let result;
    try {
      result = await callback(env);
    } finally {
      callbackInFlight = false; // 回调已结束（含抛错）：恢复常规清理资格
    }
    shutdown(); // 停不下来会在这里抛错并保留现场
    return result; // 原样返回 callback 的返回值
  } catch (error) {
    if (!shutDown) {
      if (error && error.retainLease === true) {
        // 回调要求保留锁与现场（如 owned 命令失败待排查）：不停止、不清理、不释放 lease
        log(`[isolated-pg] 回调要求保留锁与现场 run=${runId} dir=${runDir}`);
      } else {
        try {
          shutdown();
        } catch (cleanupError) {
          // 以首个错误为主回报；停不下来保留的现场路径已在 cleanupError 里，补记一条线索
          log(`[isolated-pg] 清理失败 run=${runId}：${cleanupError.message}`);
        }
      }
    }
    throw error;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('exit', onExit);
  }
}

/** CLI 回调小函数：owned 命令经 pg-owned-command.cjs 懒加载执行——首次调用才 require，本模块
 *  exports 落定前 CLI 块不再触发反向 require 环；有限超时也在此一并解析与打点。返回
 *  Promise<number>；runOwnedCommand 抛 retainLease===true 的错误时由 withIsolatedPg 保留锁与现场。 */
function runOwnedCliCommand(argv, env) {
  const { runOwnedCommand, resolveCommandTimeoutMs } = require('./pg-owned-command.cjs');
  const timeoutMs = resolveCommandTimeoutMs(process.env);
  console.error(`[isolated-pg] command timeout ${timeoutMs}`);
  return runOwnedCommand(argv, env, { timeoutMs });
}

/** CLI：node scripts/lib/isolated-pg.cjs <command> [args...] —— 无 shell 直跑，继承退出码与 stdio。 */
if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    console.error('用法：node scripts/lib/isolated-pg.cjs <command> [args...]');
    process.exit(2);
  }
  const root = path.resolve(__dirname, '..', '..');
  withIsolatedPg(root, (env) => runOwnedCliCommand(argv, env), { log: console.log }).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(`[isolated-pg] ${error.message}`);
    process.exitCode = 1;
  });
}

// 不导出 removeOwnedDir：目录删除只在本模块生命周期内对「已验证归属」的目录发生，不暴露任意路径删除入口
module.exports = { withIsolatedPg, randomHex, randomPassword, buildInitdbArgs, assertNoTrustAuth, resolvePgBin, sweepStaleRuns, isCanonicalIsolatedPgBase, defaultIsolatedPgBaseDir, isProcessAlive, assertDiskFree, DISK_FREE_REQUIRED_BYTES, IDENTITY_MARKER_FILE, MARKER_FILE, MARKER_OWNER };
