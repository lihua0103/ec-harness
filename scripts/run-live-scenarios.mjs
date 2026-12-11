// 真实场景自测入口：只做参数与流程接线；环境编排在 scripts/lib/run-live/env.mjs，
// 场景判定在 scripts/lib/run-live/scenarios.mjs，结果打印与落盘在 scripts/lib/run-live/report.mjs。
// 数据边界：环境全部位于系统临时目录；不读取 .runtime 下真实项目目录，.runtime/worker-home 只作部署参数。
// 凭据处理：临时凭据只写临时文件并注入服务进程环境变量，任何输出不打印；接口响应中的密钥字段先打码再进入结果。
//
// 用法：
//   node scripts/run-live-scenarios.mjs                    # 运行六个真实场景，结束后清理隔离环境
//   node scripts/run-live-scenarios.mjs --keep             # 结束后保留隔离环境（临时目录见输出）
//   node scripts/run-live-scenarios.mjs --out <报告路径>    # 指定 JSON 报告输出路径
//   node scripts/run-live-scenarios.mjs --help             # 打印本用法并退出（无副作用）
import os from 'node:os'
import path from 'node:path'
import { errorText } from './lib/run-live/api.mjs'
import { bindApi, createRequest } from './lib/run-live/api.mjs'
import { prepareEnvironment, removeRootDirBestEffort, restartControlPlane, stopEnvironment } from './lib/run-live/env.mjs'
import { RUN_INPUT, SCENARIO_ORDER, makeResult, runScenarios, setupWork } from './lib/run-live/scenarios.mjs'
import { buildReportPayload, printResults, writeReport } from './lib/run-live/report.mjs'

const USAGE = [
  '用法：',
  '  node scripts/run-live-scenarios.mjs                    # 运行六个真实场景，结束后清理隔离环境',
  '  node scripts/run-live-scenarios.mjs --keep             # 结束后保留隔离环境（临时目录见输出）',
  '  node scripts/run-live-scenarios.mjs --out <报告路径>    # 指定 JSON 报告输出路径',
  '  node scripts/run-live-scenarios.mjs --help             # 打印本用法并退出（无副作用）',
  '',
  '说明：',
  '  - 隔离环境完全位于系统临时目录；临时凭据只写临时文件，不打印、不进入报告。',
  '  - 接口响应中的密钥字段先打码，再进入结果与报告。',
  '  - 场景：S1 发起并观察 / S2 并发第二个运行被拒 / S3 中途取消 / S4 控制面重启后记录仍在 / S5 产物发现事件接口 / S6 终态后再发起。',
].join('\n')

// 契约：解析 --keep / --out <路径> / --help；未知参数抛错（由入口打印用法后退出 1）。
function parseArguments(argv) {
  const parsed = { keep: false, out: '', help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--keep') {
      parsed.keep = true
    } else if (arg === '--help') {
      parsed.help = true
    } else if (arg === '--out') {
      const value = argv[index + 1]
      if (!value) {
        throw new Error('--out 需要跟一个报告路径')
      }
      parsed.out = value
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
  return path.join(os.tmpdir(), `run-live-scenarios-report-${stamp}.json`)
}

// 契约：组装场景上下文：临时目录路径、默认发布指针、重启回调与日志函数。
function buildContext(env) {
  return {
    rootDir: env.rootDir,
    workspaceDirectory: path.join(env.rootDir, 'workspace'),
    outputDirectory: path.join(env.rootDir, 'output'),
    appId: env.defaultRelease?.appId ?? null,
    appVersion: env.defaultRelease?.version ?? null,
    restartControlPlane: () => restartControlPlane(env),
    log: (message) => console.log(message),
  }
}

// 契约：挑选进入报告的环境元信息字段（只有路径与默认发布指针，绝不含凭据内容）。
function reportMeta(env, keep) {
  if (!env) {
    return { keep }
  }
  return {
    keep,
    rootDir: env.rootDir,
    deploymentDir: env.deploymentDir,
    controlStore: env.controlStorePath,
    defaultRelease: env.defaultRelease,
  }
}

// 契约：尽力停止环境并吞掉停止异常（停止失败只提示按端口手动处理，不改变场景结论）。
async function stopEnvironmentBestEffort(env) {
  try {
    await stopEnvironment(env)
  } catch (error) {
    console.log(`清理环境失败，可按端口手动停止（netstat -ano 查 PID 后 taskkill /PID <pid> /T /F）：${errorText(error)}`)
  }
}

// 契约：主流程：解析参数 -> 准备环境 -> 建立前置 -> 顺序跑场景 -> 打印与落盘报告 -> 清理环境并返回退出码。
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
  const outPath = options.out || defaultReportPath()
  let env = null
  let results = []
  try {
    env = await prepareEnvironment({ keep: options.keep, log: (message) => console.log(message) })
    const api = bindApi(createRequest(env.controlBaseUrl))
    const ctx = buildContext(env)
    await setupWork(api, ctx)
    console.log(`RUN_INPUT（发起运行请求体的业务口径，集中定义在 scripts/lib/run-live/scenarios.mjs）：${JSON.stringify(RUN_INPUT)}`)
    results = await runScenarios(api, ctx)
  } catch (error) {
    const message = errorText(error)
    results = SCENARIO_ORDER.map((scenario) => {
      return makeResult(scenario.id, scenario.title, 'NOT_RUN', scenario.expected, '前置失败，场景未执行', message)
    })
  } finally {
    if (env && !options.keep) {
      await stopEnvironmentBestEffort(env)
      const removed = removeRootDirBestEffort(env.rootDir)
      if (!removed) {
        console.log(`临时目录未清理（不在系统临时目录下、前缀不符或删除失败），可手动删除：${env.rootDir}`)
      }
    }
  }
  const summary = printResults(results)
  const written = writeReport(outPath, buildReportPayload(results, reportMeta(env, options.keep)))
  console.log(`JSON 报告已写入：${written}`)
  if (env && options.keep) {
    console.log(`环境已保留（未清理）：${env.rootDir}`)
  }
  return summary.exitCode
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.log(`执行失败：${errorText(error)}`)
    process.exitCode = 1
  })
