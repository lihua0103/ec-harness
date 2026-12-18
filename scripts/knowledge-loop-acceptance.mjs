// 知识回路验收入口：只做参数与流程接线；PG 门与预算在 scripts/lib/knowledge-loop/env.mjs，
// 知识权威 HTTP 客户端在 knowledge-http.mjs，九个步骤函数在 steps.mjs，只读检索账子进程在
// retrieval-calls-child.mjs。隔离环境完全复用 scripts/lib/run-live/env.mjs（知识权威 4310 +
// 控制面 3197），连接串只经进程环境透传给服务子进程，绝不回落 5432 或 SQLite。
// 数据边界：PG 连接串与临时凭据不打印、不进报告；报告只含标识、摘要、计数与状态，不含业务数据。
// 每步失败即停：后续步骤记 NOT_RUN，保留现场（临时目录与服务进程不清理），报告照常落盘。
//
// 用法：
//   node scripts/knowledge-loop-acceptance.mjs --project <脱敏项目目录> --out <报告json> \
//        [--plugin dm-dvp] [--model <id>] [--acceptance-spec <验收规格json>] \
//        [--max-calls 60] [--budget-ms 2700000] [--step-poll-ms 1800000] [--keep] \
//   node scripts/knowledge-loop-acceptance.mjs --help
//
// 前置：EC_CLINICAL_PG_URL 与 KNOWLEDGE_PG_URL 必须由外部 PG 只读包装器注入（预套 schema 的
// 控制库与知识库）；缺失即 KNOWLEDGE_LOOP_PG_REQUIRED，绝不回落 5432 或 SQLite。
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import { createRequest, bindApi, errorText } from './lib/run-live/api.mjs'
import { removeRootDirBestEffort, stopEnvironment } from './lib/run-live/env.mjs'
import { createBudget, prepareLoopEnvironment, readLoopCredential } from './lib/knowledge-loop/env.mjs'
import { createKnowledgeClient } from './lib/knowledge-loop/knowledge-http.mjs'
import { STEP_ORDER, makeStep } from './lib/knowledge-loop/steps.mjs'

const USAGE = [
  '用法：',
  '  node scripts/knowledge-loop-acceptance.mjs --project <脱敏项目目录> --out <报告json> \\',
  '       [--plugin dm-dvp] [--model <id>] [--max-calls 60] [--budget-ms 2700000] [--step-poll-ms 1800000] [--keep]',
  '  node scripts/knowledge-loop-acceptance.mjs --help             # 打印本用法并退出（无副作用）',
  '',
  '说明：',
  '  - 前置：EC_CLINICAL_PG_URL 与 KNOWLEDGE_PG_URL 由外部 PG 只读包装器注入；缺失即抛',
  '    KNOWLEDGE_LOOP_PG_REQUIRED，绝不回落 5432 或 SQLite。',
  '  - 操作者验收：--acceptance-spec 指向验收规格 JSON（引用的证据文件按规格所在目录解析）；',
  '    提供了才调 /acceptance/operator 激活候选，未提供则 ACCEPT 步如实报未激活（保持 CANDIDATE）。',
  '    规格与证据由操作者准备，脚本不得为候选自动生成。',
  '  - 隔离环境（知识权威 4310 + 控制面 3197）完全位于系统临时目录；临时凭据只写临时文件，不打印。',
  '  - 步骤：环境 → 选应用 → 项目入工作空间（跳过 _原始 开头条目）→ R1 运行 → 差异集 manifest →',
  '    按来源事件开案 → 核实激活及发布凭据 → 新工作 R2 → 核实检索命中与引用。',
  '  - 预算：动作调用（不含运行状态轮询）默认 ≤60 次，时钟默认 2700000ms（45 分钟）；单步运行',
  '    轮询上限 --step-poll-ms 默认 1800000ms（30 分钟）；每步失败即停并保留现场。',
].join('\n')

// 契约：解析参数；未知参数或缺失值抛错（入口打印用法后退出 1）。
export function parseArguments(argv) {
  const parsed = { project: '', plugin: 'dm-dvp', out: '', model: '', acceptanceSpec: '', maxCalls: 60, budgetMs: 2700000, stepPollMs: 1800000, keep: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help') {
      parsed.help = true
    } else if (arg === '--keep') {
      parsed.keep = true
    } else if (arg === '--project' || arg === '--out' || arg === '--plugin' || arg === '--model' || arg === '--acceptance-spec') {
      const value = argv[index + 1]
      if (!value) {
        throw new Error(`${arg} 需要跟一个值`)
      }
      parsed[arg === '--acceptance-spec' ? 'acceptanceSpec' : arg.slice(2)] = value
      index += 1
    } else if (arg === '--max-calls' || arg === '--budget-ms' || arg === '--step-poll-ms') {
      const value = Number(argv[index + 1])
      if (!argv[index + 1] || !Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`${arg} 需要一个正整数`)
      }
      if (arg === '--max-calls') {
        parsed.maxCalls = value
      } else if (arg === '--budget-ms') {
        parsed.budgetMs = value
      } else {
        parsed.stepPollMs = value
      }
      index += 1
    } else {
      throw new Error(`未知参数 ${arg}`)
    }
  }
  return parsed
}

// 契约：未指定 --out 时把 JSON 报告写到系统临时目录，避免写进仓库。
function defaultReportPath() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return path.join(os.tmpdir(), `knowledge-loop-acceptance-report-${stamp}.json`)
}

// 契约：按 STEP_ORDER 执行步骤；失败即停，后续记 NOT_RUN。步骤异常折算为 FAIL（证据留错误短文）。
export async function runSteps(ctx) {
  const results = []
  let stopped = false
  for (const step of STEP_ORDER) {
    if (stopped) {
      results.push(makeStep(step.id, step.title, 'NOT_RUN', {}, '前序步骤失败，按「失败即停」未执行'))
      continue
    }
    try {
      const result = await step.fn(ctx)
      results.push(result)
      ctx.log(`[${step.id}] 判定=${result.status}${result.notes ? `（${result.notes}）` : ''}`)
      if (result.status !== 'PASS') {
        stopped = true
      }
    } catch (error) {
      results.push(makeStep(step.id, step.title, 'FAIL', {}, `步骤异常：${errorText(error)}`))
      stopped = true
    }
  }
  return results
}

// 契约：汇总步骤结果为计数与退出码（全部 PASS 为 0，否则 1）。
function summarizeSteps(results) {
  const pass = results.filter((result) => result.status === 'PASS').length
  const fail = results.filter((result) => result.status === 'FAIL').length
  const notRun = results.filter((result) => result.status === 'NOT_RUN').length
  return { total: results.length, pass, fail, notRun, exitCode: results.length > 0 && fail === 0 && notRun === 0 ? 0 : 1 }
}

// 契约：组装报告（结果、汇总、预算与环境元信息；只含标识/摘要/计数/状态，不含凭据与业务数据）。
function buildReportPayload(results, meta) {
  return {
    generatedAt: new Date().toISOString(),
    script: 'scripts/knowledge-loop-acceptance.mjs',
    summary: summarizeSteps(results),
    budget: {
      maxCalls: meta.maxCalls,
      budgetMs: meta.budgetMs,
      actionCallsUsed: meta.actionCallsUsed,
      elapsedMs: meta.elapsedMs,
      pollingNote: '运行状态轮询不计入动作预算，只受时钟预算约束',
    },
    options: {
      plugin: meta.plugin,
      model: meta.model || null,
      projectDir: meta.projectDir,
      keep: meta.keep,
    },
    environment: {
      rootDir: meta.rootDir,
      deploymentDir: meta.deploymentDir,
      ports: meta.ports,
      defaultRelease: meta.defaultRelease,
      note: 'PG 连接串与临时凭据不进入报告；失败时保留现场（临时目录与日志不清理）',
    },
    ...(meta.logPaths ? { evidence: { logPaths: meta.logPaths } } : {}),
    results,
  }
}

// 契约：尽力停止环境并吞掉停止异常（失败只提示按端口手动处理）。
async function stopEnvironmentBestEffort(env) {
  try {
    await stopEnvironment(env)
  } catch (error) {
    console.log(`清理环境失败，可按端口手动停止（netstat -ano 查 PID 后 taskkill /PID <pid> /T /F）：${errorText(error)}`)
  }
}

// 契约：只停止本轮 spawn 的服务子进程（child.kill 自己拉起的 pid，不做端口扫描、不碰其他进程）；
// 保留现场路径专用：临时目录与日志留着取证，但子进程必须停，否则 node 滞留不退出、
// isolated-pg 包装器等不到子命令 close。进程已退出时静默跳过，返回已停止的描述清单。
function stopSpawnedChildrenBestEffort(env) {
  const stopped = []
  for (const name of ['control', 'knowledge']) {
    const child = env.processes?.[name]
    env.processes[name] = null
    if (!child?.pid) {
      continue
    }
    try {
      child.kill()
      stopped.push(`${name} pid=${child.pid}`)
    } catch {
      // 进程可能已自行退出，忽略
    }
  }
  return stopped
}

// 契约：同步写一行到 stdout；退出路径会用 process.exit，管道异步写会被截断，关键行必须同步落盘。
function emitLine(message) {
  fs.writeSync(1, `${message}\n`)
}

// 契约：主流程：解析参数 → PG 门 → 隔离环境 → 按步骤执行 → 报告落盘 → 按结果清理并返回退出码。
async function main() {
  let options
  try {
    options = parseArguments(process.argv.slice(2))
  } catch (error) {
    console.log(`参数错误：${errorText(error)}`)
    console.log(USAGE)
    return 1
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  if (!options.project || !fs.existsSync(options.project)) {
    console.log('参数错误：--project 需要一个已存在的脱敏项目目录')
    console.log(USAGE)
    return 1
  }
  const outPath = options.out || defaultReportPath()
  const budget = createBudget({ maxCalls: options.maxCalls, deadlineMs: options.budgetMs, log: (message) => console.log(message) })
  const log = (message) => console.log(message)
  const ctx = {
    options: { ...options, out: outPath },
    // 操作者验收规格路径：空串归一为 undefined，ACCEPT 步按「提供了才激活」判定。
    acceptanceSpecPath: options.acceptanceSpec || undefined,
    budget,
    stepPollMs: options.stepPollMs,
    log,
    fetchImpl: globalThis.fetch,
    env: null,
    pollRequest: null,
  }
  let results = []
  try {
    ctx.env = await prepareLoopEnvironment({ keep: true, log })
    ctx.pollRequest = createRequest(ctx.env.controlBaseUrl)
    ctx.api = bindApi(ctx.pollRequest)
    ctx.client = createKnowledgeClient({
      baseUrl: ctx.env.knowledgeBaseUrl,
      token: readLoopCredential(ctx.env),
      subject: 'service:knowledge-loop-acceptance',
      kind: 'service',
      budget,
    })
    results = await runSteps(ctx)
  } catch (error) {
    const message = errorText(error)
    log(`执行失败：${message}`)
    results = STEP_ORDER.map((step) => makeStep(step.id, step.title, 'NOT_RUN', {}, `前置失败，步骤未执行（${message}）`))
  }
  const summary = summarizeSteps(results)
  const elapsedMs = Date.now() - budget.startedAt
  const payload = buildReportPayload(results, {
    maxCalls: options.maxCalls,
    budgetMs: options.budgetMs,
    actionCallsUsed: budget.actionCallCount(),
    elapsedMs,
    plugin: options.plugin,
    model: options.model,
    projectDir: path.resolve(options.project),
    keep: options.keep || summary.exitCode !== 0,
    rootDir: ctx.env?.rootDir ?? null,
    deploymentDir: ctx.env?.deploymentDir ?? null,
    ports: ctx.env?.ports ?? null,
    defaultRelease: ctx.env?.defaultRelease ?? null,
    logPaths: ctx.env && (options.keep || summary.exitCode !== 0) ? [ctx.env.controlLog] : null,
  })
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8')
  emitLine(`汇总：共 ${summary.total} 步，PASS=${summary.pass} FAIL=${summary.fail} NOT_RUN=${summary.notRun}`)
  emitLine(`JSON 报告已写入：${outPath}`)
  // 失败即停保留现场：失败时（或 --keep）不清理临时目录与日志；失败路径必须停掉本轮 spawn 的
  // 服务子进程（只 child.kill 自己拉起的 pid，不做端口扫描），否则 node 滞留不退出、
  // isolated-pg 包装器等不到子命令 close。保留现场时报告 evidence.logPaths 带 control-plane.log 路径。
  if (ctx.env && !options.keep && summary.exitCode === 0) {
    await stopEnvironmentBestEffort(ctx.env)
    const removed = removeRootDirBestEffort(ctx.env.rootDir)
    if (!removed) {
      emitLine(`临时目录未清理（不在系统临时目录下、前缀不符或删除失败），可手动删除：${ctx.env.rootDir}`)
    }
  } else if (ctx.env && summary.exitCode !== 0) {
    const stopped = stopSpawnedChildrenBestEffort(ctx.env)
    emitLine(`现场已保留（临时目录与日志未清理，本轮服务子进程已停止：${stopped.length > 0 ? stopped.join('、') : '无需停止'}）：${ctx.env.rootDir}；失败取证可查 control-plane.log：${ctx.env.controlLog}`)
  } else if (ctx.env) {
    emitLine(`现场已保留（服务进程与临时目录未清理）：${ctx.env.rootDir}；可按端口 4310/3197 停进程后手动删除该目录`)
  }
  return summary.exitCode
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
  .then((code) => {
    // 显式退出：服务子进程已在主流程内停止（成功路径 stopEnvironment、失败路径 child.kill），
    // 这里再强制退出兜底，让 isolated-pg 包装器能看到子命令 close。
    process.exit(code)
  })
  .catch((error) => {
    console.log(`执行失败：${errorText(error)}`)
    process.exitCode = 1
  })
