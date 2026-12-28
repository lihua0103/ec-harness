// TRN-05 真实臂探针入口：在隔离环境里拉起真实控制面（真实模型），对同一个合成 DVP 工单按
// 「合著」或「单 Run」队形各真实跑 1 轮，把每步 Run 结果、产物、耗时、模型选择与能取到的用量
// 落盘到 <out>/round-<n>/run-summary.json。只做探针（默认 1 轮），不做批量评测。
// 数据边界：环境全部位于 mkdtemp 临时目录；夹具只读 fixtures/s1-pilot/dvp/（绝不读 blind/）；
// 凭据不打印、不进摘要；落盘前对输出目录做一次键值泄漏自查（run-summary.mjs）。
// 模块划分：环境 scripts/lib/trn-05-real/environment.mjs，建工单 work-setup.mjs，
// 发队形 formation-launch.mjs，等终态 formation-wait.mjs，取产物 artifacts-collect.mjs，
// 摘要 run-summary.mjs——入口只接线。
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { errorText } from './lib/run-live/api.mjs'
import { confirmPortsReleased, prepareFormationEnvironment, releaseFormationEnvironment } from './lib/trn-05-real/environment.mjs'
import { bindControlApi, createSyntheticWork } from './lib/trn-05-real/work-setup.mjs'
import { launchArm } from './lib/trn-05-real/formation-launch.mjs'
import { fillStepRunIdsFromWorkRuns, waitFormationTerminal, waitPlainRunTerminal } from './lib/trn-05-real/formation-wait.mjs'
import { collectRunArtifacts } from './lib/trn-05-real/artifacts-collect.mjs'
import {
  mergeModelSelections,
  modelSelectionOfRun,
  scanAndPurgeSecret,
  scanRunEvents,
  usageForWork,
  writeSummary,
} from './lib/trn-05-real/run-summary.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures', 's1-pilot', 'dvp')
const SECRET_ENV_NAME = 'ZAI_CODING_CN_API_KEY'
const DECLARED_PROVIDER = 'zai-coding-cn'
const DECLARED_MODEL = 'glm-5.3-flash'
const POLL_INTERVAL_MS = 5000

const USAGE = [
  '用法：',
  `  node scripts/trn-05-real-arm-driver.mjs --arm coauthor --out <目录>   # 合著队形 1 轮`,
  `  node scripts/trn-05-real-arm-driver.mjs --arm single --out <目录>     # 单 Run 臂 1 轮（single-direct 计划按代码口径先发、被拒后回落普通单 Run）`,
  '  --rounds <n>        轮数（默认 1，每轮一个新工单）',
  '  --timeout-min <n>   单轮超时分钟数（默认 20，超时记 timeout 并继续下一轮）',
  '  --help              打印本用法并退出（无副作用）',
].join('\n')

// 契约：解析 --arm（必填 coauthor|single）/ --rounds / --out（必填）/ --timeout-min / --help；未知参数抛错。
function parseArguments(argv) {
  const parsed = { arm: '', rounds: 1, out: '', timeoutMin: 20, help: false, keep: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help') {
      parsed.help = true
    } else if (arg === '--keep') {
      parsed.keep = true
    } else if (arg === '--arm') {
      const value = argv[index + 1]
      if (value !== 'coauthor' && value !== 'single') {
        throw new Error('--arm 只接受 coauthor 或 single')
      }
      parsed.arm = value
      index += 1
    } else if (arg === '--rounds') {
      const value = Number(argv[index + 1])
      if (!Number.isSafeInteger(value) || value < 1 || value > 4) {
        throw new Error('--rounds 需要一个 1..4 的整数')
      }
      parsed.rounds = value
      index += 1
    } else if (arg === '--out') {
      const value = argv[index + 1]
      if (!value) {
        throw new Error('--out 需要跟一个输出目录')
      }
      parsed.out = value
      index += 1
    } else if (arg === '--timeout-min') {
      const value = Number(argv[index + 1])
      if (!Number.isSafeInteger(value) || value < 1 || value > 120) {
        throw new Error('--timeout-min 需要一个 1..120 的整数')
      }
      parsed.timeoutMin = value
      index += 1
    } else {
      throw new Error(`未知参数 ${arg}`)
    }
  }
  if (!parsed.help && (!parsed.arm || !parsed.out)) {
    throw new Error('--arm 与 --out 必填')
  }
  return parsed
}

// 契约：从队形视图推导队形种类：步骤号含 contribute-* 即合著；仅一个 execute 步即单直达；否则 unknown。
function formationKindOf(view) {
  const stepIds = (Array.isArray(view?.steps) ? view.steps : []).map((step) => step.stepId)
  if (stepIds.some((stepId) => String(stepId).startsWith('contribute-'))) {
    return 'coauthor'
  }
  if (stepIds.length === 1 && stepIds[0] === 'execute') {
    return 'single-direct'
  }
  return 'unknown'
}

// 契约：逐个 Run 取记录与事件，产出摘要所需的 steps[] / modelSelections / usageEvents / artifacts[]。
async function collectRunFacts(api, baseUrl, runIds, artifactsDir, log) {
  const steps = []
  const artifacts = []
  const selections = []
  const usageEvents = new Set()
  for (const runId of runIds) {
    let runJson = null
    try {
      const response = await api.request('GET', `/api/runs/${encodeURIComponent(runId)}`)
      runJson = response.status >= 300 ? null : response.json
    } catch {
      runJson = null
    }
    if (runJson) {
      selections.push(modelSelectionOfRun(runJson))
    }
    const scan = await scanRunEvents(api, runId)
    for (const event of scan.modelEvents) {
      selections.push(event)
    }
    for (const name of scan.usageEvents) {
      usageEvents.add(name)
    }
    const collected = await collectRunArtifacts(api, baseUrl, runId, artifactsDir, log)
    artifacts.push(...collected.manifest)
    steps.push({
      runId,
      runState: runJson ? (runJson?.snapshot?.state ?? runJson?.state ?? 'UNKNOWN') : 'UNKNOWN',
      model: runJson?.model ? { provider: runJson.model.provider, model: runJson.model.model, selectionId: runJson.model.selectionId } : null,
      startedAt: runJson?.createdAt ?? null,
      endedAt: runJson?.updatedAt ?? null,
      finalResponsePreview: typeof runJson?.result?.finalResponse === 'string' ? runJson.result.finalResponse.slice(0, 200) : null,
      artifactCount: collected.itemCount,
    })
  }
  return { steps, artifacts, selections, usageEvents: [...usageEvents] }
}

// 契约：跑一轮：建工单 → 发队形/单 Run → 等终态 → 收事实 → 写 run-summary.json。返回 outcome 状态串。
async function runRound(api, env, options, round, roundDir, log) {
  const roundStartMs = Date.now()
  const deadlineMs = roundStartMs + options.timeoutMin * 60000
  const remainingMs = () => Math.max(1000, deadlineMs - Date.now())
  let work = null
  let launch = null
  try {
    work = await createSyntheticWork(api, env, FIXTURES_DIR, log)
    log(`round-${round} 工单就绪 workId=${work.workId} appId=${work.appId} appVersion=${work.appVersion}`)
    launch = await launchArm(api, work.workId, options.arm, work.goal, `${Date.now()}-r${round}`)
    for (const note of launch.notes) {
      log(`round-${round} ${note}`)
    }
    let formationView = launch.kind === 'formation' ? launch.formationView : null
    let timedOut = false
    if (launch.kind === 'formation') {
      let lastProgressAt = 0
      const waited = await waitFormationTerminal(api, work.workId, {
        timeoutMs: remainingMs(),
        intervalMs: POLL_INTERVAL_MS,
        onPoll: ({ tracked, allTerminal }) => {
          const now = Date.now()
          if (!allTerminal && now - lastProgressAt >= 30000) {
            lastProgressAt = now
            const running = tracked.filter((row) => row.state === 'RUNNING').length
            const done = tracked.filter((row) => ['DONE', 'FAILED', 'CANCELLED', 'SKIPPED', 'DEGRADED'].includes(row.state)).length
            log(`round-${round} 队形进度：已知步骤 ${tracked.length}/${formationView?.steps?.length ?? '?'}，终态 ${done}，RUNNING=${running}`)
          }
        },
      })
      formationView = waited.queryFailed ? null : (waited.view ?? formationView)
      timedOut = waited.timedOut
      const filled = await fillStepRunIdsFromWorkRuns(api, work.workId, waited.steps)
      if (filled.length > 0) {
        log(`round-${round} 目标文本补漏步骤 Run：${filled.map((row) => `${row.stepId}=${row.runId}`).join(', ')}`)
      }
      const runIds = waited.steps.map((row) => row.runId).filter(Boolean)
      const facts = await collectRunFacts(api, env.controlBaseUrl, runIds, path.join(roundDir, 'artifacts'), log)
      const usage = await usageForWork(env.controlBaseUrl, work.workId)
      const summary = {
        arm: options.arm,
        armLabel: options.arm,
        scenarioId: 'dvp.produce',
        formationId: formationView?.planId ? String(formationView.planId).replace(/^plan-/, '') : null,
        formationKind: formationKindOf(formationView),
        workId: work.workId,
        formation: formationView,
        steps: waited.steps.map((row) => {
          const fact = facts.steps.find((item) => item.runId === row.runId) ?? null
          return {
            stepId: row.stepId,
            roleId: row.roleId,
            runId: row.runId,
            outcome: row.state,
            startedAt: row.firstSeenAt,
            endedAt: row.terminalAt,
            runStartedAt: fact?.startedAt ?? null,
            runEndedAt: fact?.endedAt ?? null,
            runState: fact?.runState ?? null,
            finalResponsePreview: fact?.finalResponsePreview ?? null,
          }
        }),
        modelSelections: mergeModelSelections(facts.selections),
        wallMs: Date.now() - roundStartMs,
        artifacts: facts.artifacts,
        usage: usage.usage,
        usageNote: usage.reason ?? (usage.usage === null ? '控制面未返回用量（worker 不记 token 账）' : null),
        usageEvents: facts.usageEvents,
        env: {
          knowledgePort: env.ports.knowledge,
          controlPort: env.ports.control,
          controlBaseUrl: env.controlBaseUrl,
          providerDeclared: DECLARED_PROVIDER,
          modelDeclared: DECLARED_MODEL,
          providerEnvVar: SECRET_ENV_NAME,
          appId: work.appId,
          appVersion: work.appVersion,
        },
        outcome: waited.queryFailed
          ? { status: 'FORMATION_QUERY_FAILED', reason: '未到截止连续5次队形查询失败，受控失败（非超时）' }
          : timedOut
            ? { status: 'timeout', reason: `队形在 ${options.timeoutMin} 分钟内未到全步骤终态` }
            : { status: 'completed', reason: '队形到达全步骤终态' },
        notes: launch.notes,
        formationAttempt: launch.attempts,
        roundAt: new Date(roundStartMs).toISOString(),
      }
      const written = writeSummary(roundDir, summary)
      log(`round-${round} 摘要已写入 ${written}`)
      return summary.outcome.status
    }
    // plain-run 臂：等单条 Run 到终态，再按单步记录。
    const waited = await waitPlainRunTerminal(api, launch.runId, { timeoutMs: remainingMs(), intervalMs: POLL_INTERVAL_MS })
    log(`round-${round} 单 Run 终态序列：${waited.states.join(' -> ') || '(无采样)'}`)
    const facts = await collectRunFacts(api, env.controlBaseUrl, [launch.runId], path.join(roundDir, 'artifacts'), log)
    const usage = await usageForWork(env.controlBaseUrl, work.workId)
    const fact = facts.steps[0] ?? null
    const finalState = fact?.runState ?? (waited.last ? (waited.last?.snapshot?.state ?? waited.last?.state ?? 'UNKNOWN') : 'UNKNOWN')
    const summary = {
      arm: options.arm,
      armLabel: 'single-run-plain',
      scenarioId: 'dvp.produce',
      formationId: null,
      formationKind: 'plain-run',
      workId: work.workId,
      formation: null,
      steps: [{
        stepId: 'single-run',
        roleId: null,
        runId: launch.runId,
        outcome: finalState,
        startedAt: fact?.startedAt ?? null,
        endedAt: fact?.endedAt ?? null,
        runState: finalState,
        finalResponsePreview: fact?.finalResponsePreview ?? null,
      }],
      modelSelections: mergeModelSelections(facts.selections),
      wallMs: Date.now() - roundStartMs,
      artifacts: facts.artifacts,
      usage: usage.usage,
      usageNote: usage.reason ?? (usage.usage === null ? '控制面未返回用量（worker 不记 token 账）' : null),
      usageEvents: facts.usageEvents,
      env: {
        knowledgePort: env.ports.knowledge,
        controlPort: env.ports.control,
        controlBaseUrl: env.controlBaseUrl,
        providerDeclared: DECLARED_PROVIDER,
        modelDeclared: DECLARED_MODEL,
        providerEnvVar: SECRET_ENV_NAME,
        appId: work.appId,
        appVersion: work.appVersion,
      },
      outcome: !waited.ok && waited.queryFailed
        ? { status: 'FORMATION_QUERY_FAILED', reason: '未到截止连续5次 Run 查询失败，受控失败（非超时）' }
        : !waited.ok
          ? { status: 'timeout', reason: `单 Run 在 ${options.timeoutMin} 分钟内未到终态（状态序列 ${waited.states.join(' -> ')}）` }
          : finalState === 'SUCCEEDED'
            ? { status: 'completed', reason: '单 Run 到达 SUCCEEDED' }
            : { status: 'failed', reason: `单 Run 终态 ${finalState}` },
      notes: launch.notes,
      formationAttempt: launch.attempts,
      roundAt: new Date(roundStartMs).toISOString(),
    }
    const written = writeSummary(roundDir, summary)
    log(`round-${round} 摘要已写入 ${written}`)
    return summary.outcome.status
  } catch (error) {
    const message = errorText(error)
    log(`round-${round} 失败：${message}`)
    try {
      writeSummary(roundDir, {
        arm: options.arm,
        armLabel: options.arm === 'single' ? 'single-run-plain' : options.arm,
        scenarioId: 'dvp.produce',
        formationId: null,
        formationKind: null,
        workId: work?.workId ?? null,
        formation: null,
        steps: launch?.kind === 'plain-run' ? [{ stepId: 'single-run', roleId: null, runId: launch.runId, outcome: 'UNKNOWN', startedAt: null, endedAt: null }] : [],
        modelSelections: [],
        wallMs: Date.now() - roundStartMs,
        artifacts: [],
        usage: null,
        usageNote: '本轮未走到用量采集',
        usageEvents: [],
        env: {
          knowledgePort: env.ports.knowledge,
          controlPort: env.ports.control,
          controlBaseUrl: env.controlBaseUrl,
          providerDeclared: DECLARED_PROVIDER,
          modelDeclared: DECLARED_MODEL,
          providerEnvVar: SECRET_ENV_NAME,
        },
        outcome: { status: 'failed', reason: message },
        notes: launch?.notes ?? [],
        formationAttempt: launch?.attempts ?? [],
        roundAt: new Date(roundStartMs).toISOString(),
      })
    } catch (writeError) {
      log(`round-${round} 失败摘要写入失败：${errorText(writeError)}`)
    }
    return 'failed'
  }
}

// 契约：主流程：解析参数 → 每轮（起环境〔仅首轮〕、建工单、发队形/单 Run、等终态、收产物、写摘要）
// → 全轮结束后停环境并复核端口 → 键值泄漏自查 → 返回退出码。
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
  const log = (message) => console.log(message)
  let env = null
  let api = null
  const outcomes = []
  try {
    for (let round = 1; round <= options.rounds; round += 1) {
      const roundDir = path.resolve(options.out, `round-${round}`)
      if (!api) {
        log(`[round-${round}] 拉起隔离环境（真实模型 ${DECLARED_PROVIDER}/${DECLARED_MODEL}，键经环境变量 ${SECRET_ENV_NAME} 注入，不打印）`)
        env = await prepareFormationEnvironment({ keep: options.keep, log })
        api = bindControlApi(env.controlBaseUrl)
        log(`[round-${round}] 环境就绪 ${env.controlBaseUrl}（队形开关已开启并重启控制面）`)
      }
      outcomes.push(await runRound(api, env, options, round, roundDir, log))
    }
  } finally {
    if (env) {
      try {
        const released = await releaseFormationEnvironment(env, { keep: options.keep })
        const listeners = confirmPortsReleased([env.ports.knowledge, env.ports.control])
        const leaked = Object.keys(listeners)
        log(`环境已停止；PG 临时库已删（trn05% 残留=${released.trn05Residual === null ? '查询失败' : released.trn05Residual}）；临时目录${released.removed ? '已删除' : '未删除（不在护栏内或删除失败）'}；4310/3197 监听：${leaked.length === 0 ? '无' : `仍被 PID 占用 ${JSON.stringify(listeners)}`}`)
      } catch (error) {
        log(`环境停止失败，可按端口手动处理（netstat -ano 查 PID 后 taskkill /PID <pid> /T /F）：${errorText(error)}`)
      }
    }
  }
  const secret = process.env[SECRET_ENV_NAME] ?? ''
  const deleted = scanAndPurgeSecret(path.resolve(options.out), secret)
  if (deleted.length > 0) {
    log(`键值泄漏自查：${deleted.length} 个文件含 ${SECRET_ENV_NAME} 的值，已删除；以非 0 退出`)
    return 2
  }
  log(`键值泄漏自查：输出目录未发现 ${SECRET_ENV_NAME} 的值`)
  const failed = outcomes.filter((status) => status !== 'completed').length
  log(`轮次结果：${outcomes.join(', ')}（completed=${outcomes.length - failed}，非 completed=${failed}）`)
  return failed === 0 ? 0 : 1
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.log(`执行失败：${errorText(error)}`)
    process.exitCode = 1
  })
