// 环境编排：生成隔离部署、生成临时凭据、拉起知识权威服务与控制面、设置默认发布指针，
// 以及按端口停进程与重启控制面。
// 数据边界：全程只用系统临时目录（mkdtemp）；.runtime/worker-home 只作为部署参数透传，
// 本模块不读取 .runtime 下的真实项目目录。
// 凭据处理：随机凭据只写入临时目录文件并注入两个服务进程的 DSH_KNOWLEDGE_HTTP_TOKEN，
// 不打印、不写入报告、不进入异常消息。
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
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
const CREDENTIAL_SNIPPET = "process.stdout.write(require('node:crypto').randomBytes(24).toString('hex'))"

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
function spawnService(env, args, logFile) {
  const logFd = fs.openSync(logFile, 'a')
  const token = readCredential(env)
  const child = spawn(process.execPath, args, {
    cwd: env.repoRoot,
    env: { ...process.env, DSH_KNOWLEDGE_HTTP_TOKEN: token, MSYS_NO_PATHCONV: '1' },
    stdio: ['ignore', logFd, logFd],
  })
  child.on('error', () => {
    // spawn 失败由后续健康检查超时兜底上报，这里只避免未处理 error 事件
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

// 契约：轮询健康地址直到 2xx 或超时；超时抛错并指明日志文件位置。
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
  throw new Error(`健康检查超时（${HEALTH_TIMEOUT_MS}ms）：${url}（日志 ${logFile}）`)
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

// 契约：全新控制面无默认发布指针，这里取第一个应用及其版本并 POST default-release；判定失败时只报键名。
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
  const setResponse = await api.setDefaultRelease(appId, version)
  if (setResponse.status >= 300) {
    throw new Error(`设置默认发布指针失败 HTTP ${setResponse.status}（键名：${describeKeys(setResponse.json)}）`)
  }
  return { appId, version }
}

// 契约：编排隔离环境（端口检查、部署生成、临时凭据、双服务拉起与健康等待、默认发布指针），失败时清理已启动进程后抛错。
export async function prepareEnvironment(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const log = options.log ?? (() => {})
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
    env.processes.control = spawnService(env, controlPlaneArgs(env), env.controlLog)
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

// 契约：只重启控制面（按端口终止后用同一 store 重新拉起并等健康），知识服务与临时目录保持不动。
export async function restartControlPlane(env) {
  await stopProcessOnPort(env.ports.control)
  env.processes.control = spawnService(env, controlPlaneArgs(env), env.controlLog)
  await waitForHealth(`${env.controlBaseUrl}${CONTROL_HEALTH_PATH}`, env.controlLog)
  return env
}
