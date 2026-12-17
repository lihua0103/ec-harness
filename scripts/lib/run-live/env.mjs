// 环境编排：生成隔离部署、生成临时凭据、拉起知识权威服务与控制面、设置默认发布指针，
// 以及按端口停进程与重启控制面。
// 数据边界：全程只用系统临时目录（mkdtemp）；.runtime/worker-home 只作为部署参数透传，
// 本模块不读取 .runtime 下的真实项目目录。
// 凭据处理：随机凭据只写入临时目录文件并注入两个服务进程的 DSH_KNOWLEDGE_HTTP_TOKEN，
// 不打印、不写入报告、不进入异常消息。
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bindApi, createRequest, describeKeys, extractList } from './api.mjs'

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const PORT_KNOWLEDGE = 4310
const PORT_CONTROL = 3197
const KNOWLEDGE_HEALTH_PATH = '/health'
const CONTROL_HEALTH_PATH = '/api/health'
const DEPLOYMENT_TIMEOUT_MS = 240000
const HEALTH_TIMEOUT_MS = 120000
const HEALTH_INTERVAL_MS = 500
const NETSTAT_TIMEOUT_MS = 15000
const TASKKILL_TIMEOUT_MS = 15000
const PORT_FREE_TIMEOUT_MS = 15000
const WRITER_LEASE_FALLBACK_WAIT_MS = 32000
const CREDENTIAL_SNIPPET = "process.stdout.write(require('node:crypto').randomBytes(24).toString('hex'))"

// 契约：控制面子进程的无进展熔断上限（默认 40 步对真实 DVP 项目不够）：放宽到 400 步、
// 45 分钟时钟预算（与 knowledge-loop createBudget 默认对齐）、工件停滞 15 分钟；
// 随控制面 spawn 的 env 注入，调用方可用 options.controlExtraEnv 覆盖。
export const CONTROL_NO_PROGRESS_ENV = {
  DSH_NO_PROGRESS_MAX_STEPS: '400',
  DSH_NO_PROGRESS_MAX_DURATION_MS: '2700000',
  DSH_NO_PROGRESS_ARTIFACT_STALL_MS: '900000',
}

// 契约：解析 netstat -ano 输出，返回监听指定 TCP 端口的 PID 列表（去重）。
function findListeningPids(port) {
  const output = execFileSync('netstat', ['-ano'], {
    encoding: 'utf8',
    timeout: NETSTAT_TIMEOUT_MS,
    windowsHide: true,
  })
  const pids = new Set()
  for (const line of output.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 5 || parts[0] !== 'TCP') {
      continue
    }
    if (!parts[1].endsWith(`:${port}`) || parts[3] !== 'LISTENING') {
      continue
    }
    pids.add(parts[4])
  }
  return [...pids]
}

// 契约：轮询等待端口不再有监听进程，超时返回 false。
async function waitPortFree(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (findListeningPids(port).length === 0) {
      return true
    }
    await new Promise((resolve) => setTimeout(resolve, HEALTH_INTERVAL_MS))
  }
  return false
}

// 契约：端口占用检查，任一端口已被监听即抛错，避免误连到非本脚本拉起的服务。
function assertPortsFree(ports) {
  for (const port of ports) {
    if (findListeningPids(port).length > 0) {
      throw new Error(`端口 ${port} 已被占用，请先用 netstat -ano 查监听 PID 并释放后再运行`)
    }
  }
}

// 契约：按端口查监听 PID 并以 taskkill /T /F 终止（不用子进程 pid），随后等待端口释放。
async function stopProcessOnPort(port) {
  const pids = findListeningPids(port)
  for (const pid of pids) {
    execFileSync('taskkill', ['/PID', pid, '/T', '/F'], {
      timeout: TASKKILL_TIMEOUT_MS,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env, MSYS_NO_PATHCONV: '1' },
    })
  }
  const freed = await waitPortFree(port, PORT_FREE_TIMEOUT_MS)
  return { killed: pids, freed }
}

// 契约：组装环境句柄（各临时路径、健康地址、端口、进程槽位与默认发布指针）。
function createEnvSkeleton(repoRoot, rootDir) {
  const deploymentDir = path.join(rootDir, 'deployment')
  return {
    repoRoot,
    rootDir,
    deploymentDir,
    deploymentJsonPath: path.join(deploymentDir, 'deployment.json'),
    knowledgeConfigPath: path.join(deploymentDir, 'knowledge-service.json'),
    credentialFile: path.join(rootDir, 'credential.txt'),
    controlStorePath: path.join(rootDir, 'control-3197.sqlite'),
    knowledgeLog: path.join(rootDir, 'knowledge-service.log'),
    controlLog: path.join(rootDir, 'control-plane.log'),
    knowledgeBaseUrl: `http://127.0.0.1:${PORT_KNOWLEDGE}`,
    controlBaseUrl: `http://127.0.0.1:${PORT_CONTROL}`,
    ports: { knowledge: PORT_KNOWLEDGE, control: PORT_CONTROL },
    processes: { knowledge: null, control: null },
    defaultRelease: null,
  }
}

// 契约：调用 workbench-deployment.cjs 生成受管开发双服务部署（只写临时目录，凭据不落这份产物）。
function generateDeployment(env) {
  const scriptPath = path.join(env.repoRoot, 'scripts', 'workbench-deployment.cjs')
  execFileSync(process.execPath, [
    scriptPath,
    '--managed',
    '--development-double',
    '--out',
    env.deploymentDir,
    '--worker-home',
    '.runtime/worker-home',
  ], {
    cwd: env.repoRoot,
    encoding: 'utf8',
    timeout: DEPLOYMENT_TIMEOUT_MS,
    windowsHide: true,
  })
}

// 契约：生成随机临时凭据并只写入临时目录文件（0o600），凭据值不进入日志与异常消息。
function writeCredential(env) {
  const token = execFileSync(process.execPath, ['-e', CREDENTIAL_SNIPPET], {
    encoding: 'utf8',
    timeout: NETSTAT_TIMEOUT_MS,
    windowsHide: true,
  }).trim()
  if (!token) {
    throw new Error('临时凭据生成失败（随机输出为空）')
  }
  fs.writeFileSync(env.credentialFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
}

// 契约：从临时凭据文件读取凭据值（仅供注入服务进程环境变量，不打印）。
function readCredential(env) {
  return fs.readFileSync(env.credentialFile, 'utf8').trim()
}

// 契约：以临时凭据注入 DSH_KNOWLEDGE_HTTP_TOKEN 后拉起一个服务进程，stdout/stderr 重定向到日志文件。
// extraEnv 仅控制面调用方传入（W6：DSH_DEVELOPMENT_DOUBLE='1'，与 --development-double 同语义）。
function spawnService(env, args, logFile, extraEnv) {
  const logFd = fs.openSync(logFile, 'a')
  const token = readCredential(env)
  const child = spawn(process.execPath, args, {
    cwd: env.repoRoot,
    env: { ...process.env, DSH_KNOWLEDGE_HTTP_TOKEN: token, MSYS_NO_PATHCONV: '1', ...extraEnv },
    stdio: ['ignore', logFd, logFd],
  })
  child.on('error', (error) => {
    // spawn 失败时把原因写入同一日志文件并向 stderr 输出一行，不再静默吞掉
    const message = `spawn 失败（${new Date().toISOString()}）code=${error?.code ?? 'UNKNOWN'} ${error?.message ?? String(error)}`
    fs.appendFileSync(logFile, `${message}\n`, { encoding: 'utf8' })
    process.stderr.write(`${message}（日志 ${logFile}）\n`)
  })
  return child
}

// 契约：知识权威服务进程的启动参数。
function knowledgeArgs(env) {
  return [
    path.join(env.repoRoot, 'packages', 'platform-knowledge', 'lib', 'authority-cli.js'),
    '--config',
    env.knowledgeConfigPath,
  ]
}

// 契约：控制面进程的启动参数（固定端口 3197 与临时 store 路径）。
function controlPlaneArgs(env) {
  return [
    path.join(env.repoRoot, 'packages', 'platform-control', 'lib', 'api-cli.js'),
    '--deployment',
    env.deploymentJsonPath,
    '--port',
    String(PORT_CONTROL),
    '--store',
    env.controlStorePath,
  ]
}

// 契约：读日志文件末尾若干行（剔除含 key/token/password 的行，避免凭据进入异常消息），供健康超时附进 throw。
function logTailForMessage(logFile, maxLines = 30) {
  try {
    const lines = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter((line) => line.length > 0)
    const tail = lines.filter((line) => !/(key|token|password)/i.test(line)).slice(-maxLines)
    return tail.length > 0 ? tail.join('\n') : '（日志无行，或相关行均含敏感关键词已剔除）'
  } catch {
    return '（日志文件读取失败）'
  }
}

// 契约：轮询健康地址直到 2xx 或超时；超时抛错并指明日志文件位置，附日志末 30 行（已剔除敏感行）。
async function waitForHealth(url, logFile) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url)
      if (response.ok) {
        return true
      }
    } catch {
      // 服务未就绪，继续轮询
    }
    await new Promise((resolve) => setTimeout(resolve, HEALTH_INTERVAL_MS))
  }
  throw new Error(`健康检查超时（${HEALTH_TIMEOUT_MS}ms）：${url}（日志 ${logFile}）\n${logTailForMessage(logFile)}`)
}

// 契约：从应用条目判定可用的发布版本：控制面应用条目自带 appVersion 字段（GET /api/apps 的 items 条目），首选它；
// 无 appVersion 的条目回退 activeVersion/defaultVersion/latestVersion/version/versions[0]。
export function pickAppVersion(app) {
  const direct = app?.appVersion ?? app?.activeVersion ?? app?.defaultVersion ?? app?.latestVersion ?? app?.version ?? null
  if (typeof direct === 'string' && direct.length > 0) {
    return direct
  }
  const versions = app?.versions
  if (Array.isArray(versions) && versions.length > 0) {
    if (typeof versions[0] === 'string') {
      return versions[0]
    }
    return versions[0]?.version ?? null
  }
  return null
}

// 契约：取第一个应用及其版本设置默认发布指针；先查现指针（GET /api/apps/:appId/default-release），
// 已存在且指向同一版本则跳过 POST（重启复跑幂等：已存在指针再 POST 会被 HTTP 409 拒绝），
// 不存在或指向别的版本才设置；判定失败时只报键名。
async function ensureDefaultRelease(env, log) {
  const api = bindApi(createRequest(env.controlBaseUrl))
  const response = await api.listApps()
  if (response.status >= 300) {
    throw new Error(`查询应用列表失败 HTTP ${response.status}`)
  }
  // 控制面 GET /api/apps 的响应体是 { items: [...] }，列表键为 items。
  const apps = extractList(response.json, 'items')
  if (apps.length === 0) {
    throw new Error(`应用列表为空，无法设置默认发布指针（键名：${describeKeys(response.json)}）`)
  }
  const app = apps[0]
  log(`apps[0] 键名：${describeKeys(app)}`)
  const appId = app?.appId ?? app?.id ?? app?.applicationId ?? null
  const version = pickAppVersion(app)
  if (!appId || !version) {
    throw new Error(`无法从 /api/apps 判定应用与版本（键名：${describeKeys(app)}）`)
  }
  // 幂等前置：GET 默认发布指针（响应体 { default: 指针|null }，指针版本字段为 appVersion），
  // 查询失败不阻断——按不存在处理，仍走 POST（全新控制面即此路径）。
  const currentResponse = await api.request('GET', `/api/apps/${encodeURIComponent(appId)}/default-release`)
  if (currentResponse.status < 300) {
    const pointer = currentResponse.json?.default ?? null
    if (pointer && pointer.appVersion === version) {
      return { appId, version }
    }
  }
  const setResponse = await api.setDefaultRelease(appId, version)
  if (setResponse.status >= 300) {
    throw new Error(`设置默认发布指针失败 HTTP ${setResponse.status}（键名：${describeKeys(setResponse.json)}）`)
  }
  return { appId, version }
}

// 契约：真实场景前置校验：process.env 需已继承非空的模型凭据 ZAI_CODING_CN_API_KEY（与 workbench-deployment.cjs 同键名），
// 且 .runtime/worker-home/profiles/worker/package.json 需存在（worker home 根 + profiles/worker，同 workbench-deployment.cjs 的布局）；
// 缺项以 RUN_LIVE_PREREQUISITE_MISSING 抛出并列出缺项，只报键名与路径，绝不打印凭据值。
function assertRunLivePrerequisites(repoRoot) {
  const missing = []
  const keyValue = process.env.ZAI_CODING_CN_API_KEY?.trim() ?? ''
  if (!keyValue) {
    missing.push('缺少模型凭据 ZAI_CODING_CN_API_KEY（需经 process.env 继承）')
  }
  const workerHomePackagePath = path.join(repoRoot, '.runtime', 'worker-home', 'profiles', 'worker', 'package.json')
  if (!fs.existsSync(workerHomePackagePath)) {
    missing.push(`缺少 ${workerHomePackagePath}`)
  }
  if (missing.length > 0) {
    throw new Error(`RUN_LIVE_PREREQUISITE_MISSING：${missing.join('；')}`)
  }
}

// 契约：编排隔离环境（前置校验、端口检查、部署生成、临时凭据、双服务拉起与健康等待、默认发布指针），失败时清理已启动进程后抛错。
export async function prepareEnvironment(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const log = options.log ?? (() => {})
  assertRunLivePrerequisites(repoRoot)
  assertPortsFree([PORT_KNOWLEDGE, PORT_CONTROL])
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-run-live-'))
  const env = createEnvSkeleton(repoRoot, rootDir)
  try {
    log(`生成隔离部署到临时目录 ${rootDir}`)
    generateDeployment(env)
    writeCredential(env)
    env.processes.knowledge = spawnService(env, knowledgeArgs(env), env.knowledgeLog)
    log(`等待知识权威服务健康 ${env.knowledgeBaseUrl}${KNOWLEDGE_HEALTH_PATH}`)
    await waitForHealth(`${env.knowledgeBaseUrl}${KNOWLEDGE_HEALTH_PATH}`, env.knowledgeLog)
    env.processes.control = spawnService(env, controlPlaneArgs(env), env.controlLog, {
      DSH_DEVELOPMENT_DOUBLE: '1',
      ...CONTROL_NO_PROGRESS_ENV,
      ...options.controlExtraEnv,
    })
    log(`等待控制面健康 ${env.controlBaseUrl}${CONTROL_HEALTH_PATH}`)
    await waitForHealth(`${env.controlBaseUrl}${CONTROL_HEALTH_PATH}`, env.controlLog)
    env.defaultRelease = await ensureDefaultRelease(env, log)
    log(`默认发布指针已设置 appId=${env.defaultRelease.appId} version=${env.defaultRelease.version}`)
    return env
  } catch (error) {
    await stopEnvironment(env)
    if (options.keep !== true) {
      removeRootDirBestEffort(rootDir)
    }
    throw error
  }
}

// 契约：按端口停止控制面与知识服务（幂等，可对未启动完成的环境调用），不删除任何临时文件。
export async function stopEnvironment(env) {
  const control = await stopProcessOnPort(env.ports.control)
  const knowledge = await stopProcessOnPort(env.ports.knowledge)
  env.processes.control = null
  env.processes.knowledge = null
  return { control, knowledge }
}

// 契约：只删除本模块 mkdtemp 出来的隔离环境根目录；删除前确认路径位于系统临时目录下且
// 目录名以 dsh-run-live- 开头，不满足直接跳过；删除失败不抛错，返回是否已删除。
export function removeRootDirBestEffort(rootDir) {
  const resolved = path.resolve(rootDir)
  const relative = path.relative(path.resolve(os.tmpdir()), resolved)
  const guarded = relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative)
    && path.basename(resolved).startsWith('dsh-run-live-')
  if (!guarded) {
    return false
  }
  try {
    fs.rmSync(resolved, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

// 契约：重启前轮询确认给定端口均已无监听（最多 PORT_FREE_TIMEOUT_MS），超时抛 RUN_LIVE_PORT_NOT_RELEASED 并列出占用端口与 PID。
async function waitPortsFreeOrThrow(ports) {
  const deadline = Date.now() + PORT_FREE_TIMEOUT_MS
  const isOccupied = (port) => findListeningPids(port).length > 0
  while (Date.now() < deadline) {
    if (!ports.some(isOccupied)) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, HEALTH_INTERVAL_MS))
  }
  const detail = ports.filter(isOccupied).map((port) => `${port}:${findListeningPids(port).join(',')}`).join('；')
  throw new Error(`RUN_LIVE_PORT_NOT_RELEASED：端口未在 ${PORT_FREE_TIMEOUT_MS}ms 内释放（端口:监听PID）${detail}`)
}

// 契约：把 PG 路径的失败原因压成单行文本（error.code 与 message，截断到 300 字符），passwords 里出现的
// 口令值一律替换为 *，绝不输出凭据。
function describePgFailure(error, passwords) {
  const parts = [error?.code ?? '', error?.message ?? ''].filter(Boolean).join(' ')
  let masked = parts
  for (const password of passwords) {
    if (password) {
      masked = masked.split(password).join('*')
    }
  }
  return masked.replace(/\s+/g, ' ').slice(0, 300)
}

// 契约：读文本文件全文，读取失败返回空串（调用方按无内容处理）。
function readTextFileOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

// 契约：本轮 PG 基址连接串（只取其用户/口令，目标库以控制面启动行为准）：EC_CLINICAL_PG_URL 优先，
// 缺失且 PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE 五键齐全时按 isolated-pg-env.cjs 同口径拼等价串
// （不读默认 5432），两者都不满足返回空串。
function baseControlPgConnectionString() {
  const explicit = process.env.EC_CLINICAL_PG_URL?.trim() ?? ''
  if (explicit) {
    return explicit
  }
  if (process.env.PGHOST?.trim() && process.env.PGPORT?.trim() && process.env.PGUSER?.trim()
    && process.env.PGPASSWORD && process.env.PGDATABASE?.trim()) {
    return `postgres://${encodeURIComponent(process.env.PGUSER)}:${encodeURIComponent(process.env.PGPASSWORD)}`
      + `@${process.env.PGHOST.trim()}:${process.env.PGPORT.trim()}/${encodeURIComponent(process.env.PGDATABASE)}`
  }
  return ''
}

// 契约：从控制面启动日志解析它自己打印的 PG 目标（packages/platform-control/src/api-cli.ts:375 启动行
// 「Workbench ready: <url> (store: <host>:<port>/<db>, app: …)」，store 值由同文件 ：368-374 以
// `${url.host}${url.pathname}` 生成、不含口令），多条启动行取最后一条。目标为占位符
// (pg-target-unresolved)、缺 host/库名或端口不是正整数时返回 null。纯函数，供单测。
export function parseControlPgTarget(logText) {
  const lines = String(logText).split(/\r?\n/)
  let target = null
  for (const line of lines) {
    const match = line.match(/^Workbench ready: \S+ \(store: ([^,]+), app:/)
    if (match) {
      target = match[1]
    }
  }
  if (!target || target === '(pg-target-unresolved)') {
    return null
  }
  const slashIndex = target.indexOf('/')
  if (slashIndex <= 0) {
    return null
  }
  const hostPort = target.slice(0, slashIndex)
  const lastColon = hostPort.lastIndexOf(':')
  const host = lastColon > 0 ? hostPort.slice(0, lastColon) : hostPort
  const port = lastColon > 0 ? Number(hostPort.slice(lastColon + 1)) : null
  let database = ''
  try {
    database = decodeURIComponent(target.slice(slashIndex + 1))
  } catch {
    return null
  }
  if (!host || !database || (port !== null && (!Number.isInteger(port) || port <= 0))) {
    return null
  }
  return { host, port, database }
}

// 契约：重启前等待旧控制面的 writer 租约过期（租约 TTL 30s，未过期立即拉起会以 WRITER_LEASE_HELD 启动
// 即退出）。控制面实际落库是派生 PG 库：从控制面启动日志（env.controlLog）解析它自己打印的 store 目标
// （host:port/ecctlx_*，见 parseControlPgTarget），连这个库轮询 writer_lease（单行 lease_id=1，无行、
// 无 owner 或 expires_at<=now 视为已释放，同 WRITER_LEASE_HELD 判定口径）；连接凭据取本轮基址连接串。
// 总上限 WRITER_LEASE_FALLBACK_WAIT_MS（32s，略大于 TTL 30s）：轮询到上限即返回；取不到目标行、连接串
// 缺失或连接/查询失败时回落固定等待同一上限。各输出一行 writer-lease-wait:<mode>:<elapsed>ms
// （mode=pg|fallback）到 stderr，fallback 行附 reason=<原因>（已脱敏口令，不含凭据，不断言表是否存在）。
async function waitWriterLeaseExpired(env) {
  const startedAt = Date.now()
  const deadline = startedAt + WRITER_LEASE_FALLBACK_WAIT_MS
  const fallback = async (reason) => {
    const remaining = Math.max(0, deadline - Date.now())
    if (remaining > 0) {
      await new Promise((resolve) => setTimeout(resolve, remaining))
    }
    process.stderr.write(`writer-lease-wait:fallback:${Date.now() - startedAt}ms reason=${reason}\n`)
  }
  const target = parseControlPgTarget(readTextFileOrNull(env.controlLog))
  if (!target) {
    await fallback('未取到控制面库目标')
    return
  }
  const connectionString = baseControlPgConnectionString()
  if (!connectionString) {
    await fallback('连接串缺失（EC_CLINICAL_PG_URL 与 PG* 五键均未注入）')
    return
  }
  try {
    const require = createRequire(path.join(REPO_ROOT, 'packages', 'platform-control', 'package.json'))
    const { Client } = require('pg')
    const url = new URL(connectionString)
    url.host = target.port !== null ? `${target.host}:${target.port}` : target.host
    url.pathname = `/${encodeURIComponent(target.database)}`
    const client = new Client({ connectionString: url.toString() })
    await client.connect()
    try {
      while (Date.now() < deadline) {
        const result = await client.query('SELECT owner, expires_at FROM writer_lease WHERE lease_id=1')
        const row = result.rows[0]
        if (!row?.owner || Number(row.expires_at) <= Date.now()) {
          process.stderr.write(`writer-lease-wait:pg:${Date.now() - startedAt}ms\n`)
          return
        }
        await new Promise((resolve) => setTimeout(resolve, HEALTH_INTERVAL_MS))
      }
      process.stderr.write(`writer-lease-wait:pg:${Date.now() - startedAt}ms reason=到上限租约未释放\n`)
    } finally {
      await client.end().catch(() => {})
    }
  } catch (error) {
    // PG 路径不可用（驱动缺失、连接或查询失败），退化为固定等待，不阻断重启流程
    const urlPassword = (() => {
      try {
        return decodeURIComponent(new URL(connectionString).password)
      } catch {
        return ''
      }
    })()
    await fallback(`查询失败:${describePgFailure(error, [process.env.PGPASSWORD ?? '', urlPassword])}`)
  }
}

// 契约：只终止本模块 spawn 返回的子进程（child.pid），不触碰其他进程；进程已退出时静默跳过。
function killSpawnedChildBestEffort(child) {
  if (!child?.pid) {
    return
  }
  try {
    child.kill()
  } catch {
    // 进程可能已自行退出，忽略
  }
}

// 契约：只重启控制面（按端口终止、确认控制面端口释放后用同一 store 重新拉起并等健康，健康超时终止本次拉起的子进程），
// 知识服务与临时目录保持不动；就绪后复查知识服务仍健康（S4 查询依赖它），再复跑启动路径的默认发布指针设置
// （同 prepareEnvironment；ensureDefaultRelease 幂等：指针已存在且同版本时跳过，不会 409），避免重启后指针缺失。
export async function restartControlPlane(env) {
  await stopProcessOnPort(env.ports.control)
  // 只等控制面端口释放：知识服务 4310 本轮不重启、保持运行，不能纳入释放检查。
  await waitPortsFreeOrThrow([env.ports.control])
  // 端口已释放但旧控制面的 writer 租约（TTL 30s）可能未过期，立即拉起会因 WRITER_LEASE_HELD 启动即退出，
  // 导致父脚本空等健康超时；先等租约过期再拉起。
  await waitWriterLeaseExpired(env)
  const child = spawnService(env, controlPlaneArgs(env), env.controlLog, {
    DSH_DEVELOPMENT_DOUBLE: '1',
    ...CONTROL_NO_PROGRESS_ENV,
  })
  env.processes.control = child
  try {
    await waitForHealth(`${env.controlBaseUrl}${CONTROL_HEALTH_PATH}`, env.controlLog)
  } catch (error) {
    killSpawnedChildBestEffort(child)
    throw error
  }
  await waitForHealth(`${env.knowledgeBaseUrl}${KNOWLEDGE_HEALTH_PATH}`, env.knowledgeLog)
  env.defaultRelease = await ensureDefaultRelease(env, () => {})
  return env
}
