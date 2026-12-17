'use strict';
// W1：pg_ctl start 之后 postgres 是 detached 进程，wrapper 拿不到子进程句柄，只能把「这轮
// 隔离实例」锚定成可序列化身份，供启动后与清理前复核。做法：读（非符号链接的）postmaster.pid
// 取 PID/绝对数据目录/启动秒/端口 → pwsh CIM 精确核对该 PID 是 pgCtl 同工具目录的 postgres.exe
// 且进程创建时间落在启动窗口（秒精度，防 PID 复用）→ capture/assert/exited 三个入口。
// 只读取证：绝不 stop/kill 任何进程；pid 文件缺失、进程失联、任何字段对不上都抛错。
// inspect 注入约定：queryProcess(pid) 返回 { executablePath, createdAtMs }（进程在）或
// null（确定已退出）；超时/无权限等无法确认的情况必须 throw，绝不静默按退出处理。
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const PID_FILE = 'postmaster.pid';
const POSTGRES_IMAGE = 'postgres.exe';
const CIM_TIMEOUT_MS = 15_000;
// 秒精度容差：pid 文件第 3 行（秒）与进程创建时间（毫秒）各自取整比较，窗口判定用同一余量
const SECOND_TOLERANCE_SEC = 2;
const WINDOW_TOLERANCE_MS = SECOND_TOLERANCE_SEC * 1000;
const PID_FILE_MIN_LINES = 4; // PID / 数据目录 / 启动秒 / 端口

/** 路径等同比较：Windows 不区分大小写与分隔符方向，其余平台按 resolve 后精确比较。 */
function samePath(a, b) {
  if (process.platform === 'win32') {
    return path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();
  }
  return path.resolve(String(a)) === path.resolve(String(b));
}

function floorSec(ms) {
  return Math.floor(ms / 1000);
}

/** 解析 postmaster.pid 前 4 行：PID / 绝对数据目录 / 启动秒 / 端口；残缺或非法一律抛错。 */
function parsePidFile(text) {
  const lines = String(text).split(/\r?\n/);
  if (lines.length < PID_FILE_MIN_LINES) {
    throw new Error(`postmaster.pid 不足 ${PID_FILE_MIN_LINES} 行（PID/数据目录/启动秒/端口），拒绝采信`);
  }
  const pid = Number(lines[0]);
  const dataDir = String(lines[1]).trim();
  const startSec = Number(lines[2]);
  const port = Number(lines[3]);
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`postmaster.pid 第 1 行 PID 非法：${lines[0]}`);
  if (!dataDir) throw new Error('postmaster.pid 第 2 行数据目录为空');
  if (!Number.isInteger(startSec) || startSec <= 0) throw new Error(`postmaster.pid 第 3 行启动秒非法：${lines[2]}`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`postmaster.pid 第 4 行端口非法：${lines[3]}`);
  return { pid, dataDir, startSec, port };
}

/** 读（非符号链接的）postmaster.pid；文件不存在返回 null，符号链接/非常规文件抛错。 */
function readPidFile(pidFile, io) {
  let stat;
  try {
    stat = io.lstat(pidFile);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new Error(`读取 postmaster.pid 失败（${error?.code ?? error?.message ?? 'ERR'}）：${pidFile}`);
  }
  if (stat.isSymbolicLink()) throw new Error(`postmaster.pid 是符号链接，拒绝采信：${pidFile}`);
  if (!stat.isFile()) throw new Error(`postmaster.pid 不是常规文件，拒绝采信：${pidFile}`);
  return parsePidFile(io.readFile(pidFile));
}

/** capture/assert 路径上 pid 文件必须存在并解析成功；assertPgExited 另用 readPidFile 判消失。 */
function requirePidFile(pidFile, io) {
  const parsed = readPidFile(pidFile, io);
  if (!parsed) throw new Error(`postmaster.pid 不存在（实例未运行或目录被动过）：${pidFile}`);
  return parsed;
}

const CIM_SCRIPT_PREFIX = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
].join('; ');

/** pwsh CIM 查单进程：命中返回 { executablePath, createdAtMs }，查无此 PID 返回 null（确定
 *  已退出）；超时/退出非 0/输出不可解析一律 throw（无法确认，绝不冒充「已退出」）。仅 Windows。 */
function queryProcessByCim(pid, { timeoutMs = CIM_TIMEOUT_MS } = {}) {
  if (process.platform !== 'win32') throw new Error('CIM 进程查询仅支持 Windows');
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`CIM 查询 PID 非法：${pid}`);
  const script = [
    CIM_SCRIPT_PREFIX,
    `$p = Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId=${pid}' | Select-Object -First 1`,
    "if ($null -eq $p) { Write-Output 'NULL' } else {",
    '  $ms = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()', // 显式转 UTC epoch 毫秒
    '  Write-Output ("{0}`t{1}" -f $p.ExecutablePath, $ms)',
    '}',
  ].join('; ');
  const options = { timeout: timeoutMs, encoding: 'utf8', windowsHide: true };
  const run = (pwsh) => spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', script], options);
  let result = run('pwsh');
  if (result.error && result.error.code === 'ENOENT') result = run('powershell.exe'); // 未装 pwsh 时回退
  if (result.error) {
    throw new Error(`CIM 查询进程 ${pid} 失败（${result.error.code ?? result.error.message}）：无法确认实例身份`);
  }
  if (result.status !== 0) {
    const tail = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim().split('\n').slice(-5).join('\\n');
    throw new Error(`CIM 查询进程 ${pid} 失败（exit ${result.status}）：${tail}`);
  }
  const text = String(result.stdout ?? '').trim();
  if (!text || text === 'NULL') return null;
  const [executablePath, msText] = text.split('\t');
  const createdAtMs = Number(msText);
  if (!Number.isInteger(createdAtMs)) {
    throw new Error(`CIM 查询进程 ${pid} 返回不可解析：${text.slice(0, 120)}`);
  }
  return { executablePath: executablePath ? String(executablePath) : null, createdAtMs };
}

/** 取证原语默认实现：真实 lstat/readFile + pwsh CIM + 系统时钟；测试可逐项注入替身。 */
function defaultInspect() {
  return {
    lstat: (p) => fs.lstatSync(p),
    readFile: (p) => fs.readFileSync(p, 'utf8'),
    queryProcess: (pid) => queryProcessByCim(pid),
    now: () => Date.now(),
  };
}

function mergeInspect(inspect) {
  return { ...defaultInspect(), ...inspect };
}

/** 进程侧全核：可执行文件名是 postgres.exe、所在目录与 pgCtl 同工具目录、创建时间同时落
 *  在 [startedAfter, now] 窗口且与 pid 文件第 3 行启动秒一致（秒精度）；任一不符都按
 *  PID 复用/串实例抛错。 */
function verifyProcess(proc, { pid, toolDir, startedAfterMs, startSec, nowMs }) {
  if (!proc || typeof proc !== 'object' || !proc.createdAtMs) {
    throw new Error(`PID ${pid} 进程证据缺失或不可解析：拒绝采信`);
  }
  if (!proc.executablePath) throw new Error(`PID ${pid} 的可执行文件路径缺失，无法核实工具目录`);
  // 严格比完整绝对路径（Windows 按大小写与分隔符规范化），防同名不同目录
  const expectedExe = path.join(toolDir, POSTGRES_IMAGE);
  if (!samePath(proc.executablePath, expectedExe)) {
    throw new Error(`PID ${pid} 的可执行文件（${proc.executablePath}）不是期望的 ${expectedExe}：疑似 PID 复用或串实例`);
  }
  const lowerMs = startedAfterMs - WINDOW_TOLERANCE_MS;
  const upperMs = nowMs + WINDOW_TOLERANCE_MS;
  if (proc.createdAtMs < lowerMs || proc.createdAtMs > upperMs) {
    throw new Error(`PID ${pid} 进程创建时间（${proc.createdAtMs}）不在启动窗口 [${lowerMs}, ${upperMs}]：疑似 PID 复用`);
  }
  if (Math.abs(floorSec(proc.createdAtMs) - startSec) > SECOND_TOLERANCE_SEC) {
    throw new Error(`PID ${pid} 进程创建秒（${floorSec(proc.createdAtMs)}）与 pid 文件启动秒（${startSec}）偏差超过 ${SECOND_TOLERANCE_SEC}s`);
  }
}

/** 捕获实例身份：读 pid 文件 → 核对数据目录/端口 → inspect(pid) 核进程（镜像名/工具目录/
 *  创建窗口）。返回纯 JSON 可序列化对象；任何对不上都抛错，绝不触碰进程本身。 */
function capturePgIdentity({ dataDir, port, pgCtl, startedAfter } = {}, inspect = null) {
  const io = mergeInspect(inspect);
  if (!dataDir) throw new Error('缺少 dataDir');
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) throw new Error(`端口非法：${port}`);
  if (!pgCtl) throw new Error('缺少 pgCtl');
  const startedAfterMs = typeof startedAfter === 'number' ? startedAfter : new Date(startedAfter).getTime();
  if (!Number.isFinite(startedAfterMs)) throw new Error(`startedAfter 不可解析（应为 Date.now() 毫秒）：${startedAfter}`);
  const expectedDataDir = path.resolve(String(dataDir));
  const pgCtlPath = path.resolve(String(pgCtl));
  const toolDir = path.dirname(pgCtlPath);
  const pidFile = path.join(expectedDataDir, PID_FILE);
  const parsed = requirePidFile(pidFile, io);
  if (!samePath(parsed.dataDir, expectedDataDir)) {
    throw new Error(`postmaster.pid 数据目录（${parsed.dataDir}）与期望（${expectedDataDir}）不符：疑似串目录`);
  }
  if (parsed.port !== portNum) {
    throw new Error(`postmaster.pid 端口（${parsed.port}）与期望（${portNum}）不符：疑似串端口`);
  }
  const proc = io.queryProcess(parsed.pid); // 超时/无权限等在 queryProcess 里 throw，向上传「无法确认」
  if (!proc) {
    throw new Error(`PID ${parsed.pid} 失联：postmaster.pid 在，但系统里确定无此进程（实例已退出或 PID 已复用）`);
  }
  verifyProcess(proc, { pid: parsed.pid, toolDir, startedAfterMs, startSec: parsed.startSec, nowMs: io.now() });
  return {
    pid: parsed.pid,
    dataDir: expectedDataDir,
    port: parsed.port,
    startSec: parsed.startSec,
    startedAfterMs,
    pidFile,
    pgCtl: pgCtlPath,
    toolDir,
    process: { executablePath: proc.executablePath, createdAtMs: proc.createdAtMs },
    capturedAt: new Date(io.now()).toISOString(),
  };
}

/** 复核身份：按 expected 自带的 dataDir/port/pgCtl/startedAfterMs 原样重读重核，再逐字段
 *  比对；任何漂移（PID 复用、目录/端口被换、实例被替换）抛错。只读，不动进程。 */
function assertPgIdentity(expected, inspect = null) {
  if (!expected || typeof expected !== 'object') throw new Error('expected 身份缺失');
  // 身份里存的是 startedAfterMs，回放 capture 时映射回 startedAfter 形参
  const fresh = capturePgIdentity({ ...expected, startedAfter: expected.startedAfterMs }, inspect);
  // 路径型字段按 Windows 大小写/分隔符不敏感比较，其余精确比较
  const pathFields = new Set(['dataDir', 'toolDir', 'process.executablePath']);
  const checks = [
    ['pid', fresh.pid, expected.pid],
    ['dataDir', fresh.dataDir, expected.dataDir],
    ['port', fresh.port, expected.port],
    ['startSec', fresh.startSec, expected.startSec],
    ['toolDir', fresh.toolDir, expected.toolDir],
    ['process.executablePath', fresh.process.executablePath, expected.process?.executablePath],
    ['process.createdAtMs', fresh.process.createdAtMs, expected.process?.createdAtMs],
  ];
  for (const [field, actual, want] of checks) {
    const ok = pathFields.has(field)
      ? samePath(String(actual ?? ''), String(want ?? ''))
      : actual === want;
    if (!ok) {
      throw new Error(`实例身份漂移：${field} 现为 ${actual}，捕获时为 ${want}（疑似 PID 复用或实例已被替换）`);
    }
  }
  return { ok: true, recheckedAt: fresh.capturedAt, identity: fresh };
}

/** 确认实例已退出：postmaster.pid 已消失且 queryProcess(pid) 返回 null（确定查无）才通过；
 *  pid 文件还在、进程还在（含 PID 被复用）、或超时/无权限等无法确认（throw）一律抛错。
 *  只读，绝不 stop/kill。 */
function assertPgExited(expected, inspect = null) {
  const io = mergeInspect(inspect);
  if (!expected || !Number.isInteger(expected.pid)) throw new Error('expected.pid 缺失，无法复核退出');
  const pidFile = expected.pidFile || path.join(path.resolve(String(expected.dataDir ?? '')), PID_FILE);
  const stillThere = readPidFile(pidFile, io);
  if (stillThere) throw new Error(`实例未退出：${pidFile} 仍在（pid=${stillThere.pid}）`);
  let proc;
  try {
    proc = io.queryProcess(expected.pid);
  } catch (error) {
    throw new Error(`无法确认进程 ${expected.pid} 已退出（${error.message}）：保守按未退出处理`);
  }
  if (proc) {
    throw new Error(`实例未退出：PID ${expected.pid} 仍存活（${proc.executablePath ?? proc}）；PID 若已被复用同样按未退出处理`);
  }
  return { exited: true, checkedAt: new Date(io.now()).toISOString() };
}

// 不导出任何 stop/kill 入口：本模块只读取证，进程终止只属于 isolated-pg 的 pg_ctl stop 流程
module.exports = { capturePgIdentity, assertPgIdentity, assertPgExited, queryProcessByCim, parsePidFile, PID_FILE, POSTGRES_IMAGE, SECOND_TOLERANCE_SEC };
