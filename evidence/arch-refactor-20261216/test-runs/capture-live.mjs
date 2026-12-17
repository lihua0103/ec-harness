// 证据留存 wrapper：带 --keep 重跑 run-live，把控制面完整日志等隔离环境保留到证据目录后清理残留。
// 数据边界：只读隔离环境的临时目录与 JSON 报告，不读取 .runtime 下真实项目数据；凭据内容不打印。
// 用法（经 isolated-pg 调起）：
//   TMP=D:/tmp TEMP=D:/tmp TMPDIR=D:/tmp EC_ISOLATED_PG_COMMAND_TIMEOUT_MS=3600000 \
//   node scripts/lib/isolated-pg.cjs node evidence/arch-refactor-20261216/test-runs/capture-live.mjs
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const REPO_ROOT = process.cwd()
const EVIDENCE_ROOT = path.join(REPO_ROOT, 'evidence', 'arch-refactor-20261216')
const OUT_PATH = path.join(EVIDENCE_ROOT, 'reports', 'final', 'run-live-final.json')
const FULL_LOG = path.join(EVIDENCE_ROOT, 'test-runs', 'run-live-stderr-full.log')
const KEEP_DEST = path.join(EVIDENCE_ROOT, 'test-runs', 'run-live-kept')
const CLEANUP_PORTS = [':4310', ':3197']

// 契约：同步逐块 tee 一路 stdout/stderr 到完整日志，不截断（spawn stdio 为管道）。
function teeToLog(stream, logFd) {
  stream.on('data', (chunk) => {
    fs.appendFileSync(logFd, chunk)
  })
}

// 契约：报告未写入 rootDir 时的兜底：先从完整日志解析「生成隔离部署到临时目录 <路径>」，再退回扫描系统临时目录下最新的 dsh-run-live-* 目录。
function fallbackRootDir(logFd) {
  const text = fs.readFileSync(FULL_LOG, 'utf8')
  const match = /^生成隔离部署到临时目录 (.+)$/m.exec(text)
  if (match && fs.existsSync(match[1])) return match[1]
  const tmpRoot = os.tmpdir()
  const candidates = fs
    .readdirSync(tmpRoot)
    .filter((name) => name.startsWith('dsh-run-live-'))
    .map((name) => path.join(tmpRoot, name))
    .filter((entry) => fs.statSync(entry).isDirectory())
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
  console.log(`报告 rootDir 为空，日志与临时目录兜底${candidates.length ? `：${candidates[0]}` : ' 未找到 dsh-run-live-* 目录'}`)
  return candidates[0] ?? null
}

// 契约：按 netstat -ano 解析 LISTENING 且本地地址以指定端口结尾的 PID，逐个强杀（忽略已不存在的进程）。
function killPortListeners() {
  const result = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', shell: false })
  const pids = new Set()
  for (const line of (result.stdout ?? '').split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/)
    if (columns.length < 5 || columns[3] !== 'LISTENING') continue
    const localAddress = columns[1]
    if (CLEANUP_PORTS.some((port) => localAddress.endsWith(port))) pids.add(columns[4])
  }
  for (const pid of pids) {
    spawnSync('taskkill', ['/PID', pid, '/T', '/F'], { shell: false })
    console.log(`已按端口清理残留进程 PID=${pid}`)
  }
}

async function main() {
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true })
  fs.mkdirSync(path.dirname(FULL_LOG), { recursive: true })
  const logFd = fs.openSync(FULL_LOG, 'w')
  const child = spawn(process.execPath, ['scripts/run-live-scenarios.mjs', '--keep', '--out', OUT_PATH], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  teeToLog(child.stdout, logFd)
  teeToLog(child.stderr, logFd)
  const exitCode = await new Promise((resolveExit) => {
    child.on('close', (code) => resolveExit(code))
    child.on('error', (error) => {
      console.log(`子进程启动失败：${error.message}`)
      resolveExit(1)
    })
  })
  fs.closeSync(logFd)

  let rootDir = null
  try {
    rootDir = JSON.parse(fs.readFileSync(OUT_PATH, 'utf8'))?.environment?.rootDir ?? null
  } catch (error) {
    console.log(`读取报告失败（${OUT_PATH}）：${error.message}`)
  }
  if (!rootDir) rootDir = fallbackRootDir(logFd)
  if (rootDir && fs.existsSync(rootDir)) {
    fs.rmSync(KEEP_DEST, { recursive: true, force: true })
    fs.cpSync(rootDir, KEEP_DEST, { recursive: true })
    console.log(`隔离环境已保留到证据目录：${KEEP_DEST}`)
  } else {
    console.log(`未找到可保留的隔离环境目录：${rootDir ?? '报告与日志兜底均未取得 rootDir'}`)
  }

  killPortListeners()
  if (rootDir) {
    try {
      fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch (error) {
      console.log(`临时目录清理失败（可手动删除）：${rootDir}：${error.message}`)
    }
  }
  console.log('done')
  process.exit(exitCode ?? 1)
}

main()
