// ENT-07 演练的服务子进程管理：照 scripts/lib/trn-05-real/environment.mjs + scripts/lib/iso-02-pilot/
// control-plane.mjs 的现成办法，端口不落 4310/3197（别会话在用），控制面固定 3298、知识权威服务用
// 传入的随机空闲端口。spawn api-cli（tsx 直跑 src，无需构建）、轮询健康、Windows taskkill 杀整棵树。
// 连接串与凭据只进子进程环境变量，不打印、不落盘（临时凭据文件除外，收尾随临时根目录删除）。
import { execFileSync, spawn } from 'node:child_process'
import { createWriteStream, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { platform } from 'node:os'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const CONTROL_DIR = join(REPO, 'packages', 'platform-control')
const KNOWLEDGE_DIR = join(REPO, 'packages', 'platform-knowledge')
const READY_TIMEOUT_MS = 120_000
const HEALTH_INTERVAL_MS = 500
const STOP_GRACE_MS = 10_000
const NETSTAT_TIMEOUT_MS = 15_000

// 契约：getHealth(port, path, timeoutMs) → Promise<{ status }>；连不上或超时 reject，应答 resolve。
export function getHealth(port, path = '/health', timeoutMs = 2_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const request = http.get({ host: '127.0.0.1', port, path, timeout: timeoutMs }, (response) => {
      response.resume()
      resolvePromise({ status: response.statusCode })
    })
    request.on('timeout', () => request.destroy(new Error('health 请求超时')))
    request.on('error', rejectPromise)
  })
}

// 契约：解析 netstat -ano 输出，返回监听指定 TCP 端口的 PID 列表（去重）。
export function findListeningPids(port) {
  const output = execFileSync('netstat', ['-ano'], {
    encoding: 'utf8',
    timeout: NETSTAT_TIMEOUT_MS,
    windowsHide: true,
  })
  const pids = new Set()
  for (const line of output.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 5 || parts[0] !== 'TCP') continue
    if (!parts[1].endsWith(`:${port}`) || parts[3] !== 'LISTENING') continue
    pids.add(parts[4])
  }
  return [...pids]
}

// 契约：任一端口已有监听即抛错，避免误连到别的会话拉起的服务。
export function assertPortsFree(ports) {
  for (const port of ports) {
    const pids = findListeningPids(port)
    if (pids.length > 0) {
      throw new Error(`端口 ${port} 已被占用（PID ${pids.join(',')}），请先释放后再运行演练`)
    }
  }
}

// 契约：spawn 一个服务子进程，stdout/stderr 落日志文件；返回 child。env 注入只影响子进程。
function spawnService(args, cwd, env, logDir, name) {
  const stdoutLog = createWriteStream(join(logDir, `${name}-stdout.log`))
  const stderrLog = createWriteStream(join(logDir, `${name}-stderr.log`))
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env, MSYS_NO_PATHCONV: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.pipe(stdoutLog)
  child.stderr.pipe(stderrLog)
  child.on('error', () => {
    // spawn 失败由后续健康检查超时兜底上报，这里只避免未处理 error 事件
  })
  return child
}

// 契约：生成随机临时凭据（node -e），返回 hex 字符串；只给服务进程环境变量用，不打印。
export function generateCredential() {
  const snippet = "process.stdout.write(require('node:crypto').randomBytes(24).toString('hex'))"
  const token = execFileSync(process.execPath, ['-e', snippet], {
    encoding: 'utf8',
    timeout: NETSTAT_TIMEOUT_MS,
    windowsHide: true,
  }).trim()
  if (!token) throw new Error('临时凭据生成失败（随机输出为空）')
  return token
}

// 契约：startKnowledgeService({ configPath, token, logDir }) → { child, waitReady() }。
// 照 trn-05 environment.mjs：node lib/authority-cli.js --config knowledge-service.json，
// DSH_KNOWLEDGE_HTTP_TOKEN 注入子进程；waitReady 轮询 /health 到 200，最多 120 秒。
export function startKnowledgeService({ configPath, token, logDir }) {
  const child = spawnService(
    [join(KNOWLEDGE_DIR, 'lib', 'authority-cli.js'), '--config', configPath],
    KNOWLEDGE_DIR,
    { DSH_KNOWLEDGE_HTTP_TOKEN: token },
    logDir,
    'knowledge-service',
  )
  const waitReady = async () => {
    const deadline = Date.now() + READY_TIMEOUT_MS
    let lastError = null
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`知识权威服务进程已退出（code=${child.exitCode} signal=${child.signalCode}），日志 ${logDir}`)
      }
      try {
        const { status } = await getHealth(knowledgePortOf(configPath))
        if (status === 200) return
        lastError = new Error(`/health 返回 ${status}`)
      } catch (error) {
        lastError = error
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, HEALTH_INTERVAL_MS))
    }
    throw new Error(`知识权威服务 120 秒内未就绪：${lastError?.message}（日志 ${logDir}）`)
  }
  return { child, waitReady }
}

// 契约：从 knowledge-service.json 读端口（生成部署时已写进配置）。
function knowledgePortOf(configPath) {
  return JSON.parse(readFileSync(configPath, 'utf8')).port
}

// 契约：startControlPlane({ port, deploymentJsonPath, storePath, homeDir, controlDbUrl,
// knowledgeDbUrl, knowledgeToken, logDir }) → { child, waitReady() }。照 iso-02 试点：tsx 直跑
// src/api-cli.ts，EC_CLINICAL_PG_URL / KNOWLEDGE_PG_URL / EC_CLINICAL_PG_WRITER_LEASE=off 注入
// 子进程；DSH_KNOWLEDGE_HTTP_TOKEN 同 trn-05 environment.mjs 一起注入（deployment.json 的知识
// 服务凭据是 env:DSH_KNOWLEDGE_HTTP_TOKEN secretRef，配置校验期要求进程环境里有它，config.ts
// resolveKnowledgeSecret）。waitReady 轮询 /api/health 与 /health 任一到 2xx，最多 120 秒。
export function startControlPlane({ port, deploymentJsonPath, storePath, homeDir, controlDbUrl, knowledgeDbUrl, knowledgeToken, logDir }) {
  const child = spawnService(
    ['node_modules/tsx/dist/cli.mjs', 'src/api-cli.ts', '--deployment', deploymentJsonPath, '--port', String(port), '--store', storePath],
    CONTROL_DIR,
    {
      DSH_HOME: homeDir,
      EC_CLINICAL_PG_URL: controlDbUrl,
      KNOWLEDGE_PG_URL: knowledgeDbUrl,
      EC_CLINICAL_PG_WRITER_LEASE: 'off',
      DSH_KNOWLEDGE_HTTP_TOKEN: knowledgeToken,
      PORT: String(port),
    },
    logDir,
    'control-plane',
  )
  const waitReady = async () => {
    const deadline = Date.now() + READY_TIMEOUT_MS
    let lastError = null
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`控制面进程已退出（code=${child.exitCode} signal=${child.signalCode}），日志 ${logDir}`)
      }
      for (const path of ['/api/health', '/health']) {
        try {
          const { status } = await getHealth(port, path)
          if (status >= 200 && status < 300) return
          lastError = new Error(`${path} 返回 ${status}`)
        } catch (error) {
          lastError = error
        }
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, HEALTH_INTERVAL_MS))
    }
    throw new Error(`控制面 120 秒内未就绪：${lastError?.message}（日志 ${logDir}）`)
  }
  return { child, waitReady }
}

// 契约：stopService(child) → 停服务进程并等退出。Windows 用 taskkill /PID <pid> /T /F
// （tsx 会派子进程，必须杀整棵树）；其他平台先 SIGTERM，宽限 10 秒后 SIGKILL。
export function stopService(child) {
  return new Promise((resolvePromise) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolvePromise()
      return
    }
    const onExit = () => resolvePromise()
    child.once('exit', onExit)
    if (platform() === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      child.kill('SIGTERM')
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, STOP_GRACE_MS).unref()
    }
    setTimeout(onExit, STOP_GRACE_MS + 5_000).unref()
  })
}

// 契约：waitForPortRelease(port, timeoutMs?) → 轮询到健康检查连不上（端口已释放）为止，超时抛错。
export async function waitForPortRelease(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await getHealth(port, '/health', 1_000)
    } catch {
      return
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300))
  }
  throw new Error(`端口 ${port} 在 ${timeoutMs}ms 内未释放`)
}

// 契约：把凭据写进临时根目录下的 0o600 文件（服务进程读不到它，部署目录约定；值不打印）。
export function writeCredentialFile(rootDir, token) {
  const credentialFile = join(rootDir, 'credential.txt')
  writeFileSync(credentialFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
  return credentialFile
}
