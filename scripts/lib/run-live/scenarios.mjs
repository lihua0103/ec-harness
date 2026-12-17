// 六个真实场景的判定逻辑：每个场景一个小函数，输入 api 与 ctx，输出统一的 { id, title, status, expected, observed, notes }。
// 状态口径：PASS / FAIL / NOT_RUN；前置不满足（缺少运行记录、无法建立在途运行、环境句柄缺失）一律记 NOT_RUN，不误判成 FAIL。
// 请求体口径：建项目 { name }；登记工作空间 { name, directory }（outputDirectory 为可选，见 platform-workbench api.ts）；
// 建工作 { projectId, workspaceId, appId, appVersion, title, goal? }；发起运行 { input } 且不带 modelSelectionId。
import fs from 'node:fs'
import {
  ACTIVE_RUN_STATES,
  TERMINAL_RUN_STATES,
  describeKeys,
  errorText,
  extractList,
  runIdFrom,
  runStateOf,
} from './api.mjs'

const RUN_TIMEOUT_MS = 600000
const POLL_INTERVAL_MS = 1000
const PROJECT_NAME = 'RUN-LIVE 场景项目'
const WORKSPACE_NAME = 'RUN-LIVE 合成工作目录'
const WORK_TITLE = 'RUN-LIVE 场景工作'
const WORK_GOAL = '合成目标：验证控制面运行的关键真实行为（全部为合成内容，不含真实业务数据）。'

// 发起运行请求体只放 input；input 与工作台 UI 发起运行同形同值（{ goal }，goal 为合成目标文案，不含真实项目内容）。
export const RUN_INPUT = { goal: '合成验证目标：按方案与模板生成 DVP 候选规则清单，全部为合成数据。' }

const S1_META = {
  id: 'S1',
  title: 'S1 发起并观察运行状态推进',
  expected: 'POST /runs 被接受，且在时限内到达真实终态',
}
const S2_META = {
  id: 'S2',
  title: 'S2 同一工作不能并发第二个运行',
  expected: '存在非终态运行时再次发起被控制面拒绝（非 2xx）',
}
const S3_META = {
  id: 'S3',
  title: 'S3 中途取消运行',
  expected: '取消被接受，终态为 CANCELLED 或 UNKNOWN，且事件流含取消记录',
}
const S4_META = {
  id: 'S4',
  title: 'S4 控制面重启后记录仍在',
  expected: '重启后工作仍列出、运行记录仍在且状态与重启前一致',
}
const S5_META = {
  id: 'S5',
  title: 'S5 产物/发现/事件接口可用',
  expected: 'artifacts、findings、events 三个接口均返回 HTTP 200',
}
const S6_META = {
  id: 'S6',
  title: 'S6 终态后同一工作可再发起',
  expected: '当前无非终态运行时再次发起返回 2xx',
}

// 契约：构造统一的场景结果对象，字段固定为 id/title/status/expected/observed/notes。
export function makeResult(id, title, status, expected, observed, notes = '') {
  return { id, title, status, expected, observed, notes }
}

// 契约：按场景元信息构造 NOT_RUN 结果。
function notRun(meta, observed, notes = '') {
  return makeResult(meta.id, meta.title, 'NOT_RUN', meta.expected, observed, notes)
}

// 契约：按场景元信息构造 FAIL 结果。
function fail(meta, observed, notes = '') {
  return makeResult(meta.id, meta.title, 'FAIL', meta.expected, observed, notes)
}

// 契约：按场景元信息构造 PASS 结果。
function pass(meta, observed, notes = '') {
  return makeResult(meta.id, meta.title, 'PASS', meta.expected, observed, notes)
}

// 契约：写日志时容忍 ctx 无 log 字段（单测注入最小上下文），有则输出。
function logCtx(ctx, message) {
  if (typeof ctx?.log === 'function') {
    ctx.log(message)
  }
}

// 契约：取运行轮询超时（ctx.runTimeoutMs 优先，缺省 600s）。
function runTimeout(ctx) {
  return ctx?.runTimeoutMs ?? RUN_TIMEOUT_MS
}

// 契约：判断运行响应是否已到终态（UNKNOWN 也算终态）。
function isTerminal(runJson) {
  return TERMINAL_RUN_STATES.has(runStateOf(runJson))
}

// 契约：查询当前运行状态字符串；查询失败返回 null（由调用方决定 NOT_RUN/FAIL）。
async function currentState(api, ctx) {
  try {
    const response = await api.getRun(ctx.runId)
    return runStateOf(response.json)
  } catch {
    return null
  }
}

// 契约：确保 S2 有一个在途首个运行：ctx.runId 仍在途时复用；已终态时同一工作重新发起（回写 ctx.runId）；
// 无法建立在途运行时带回 NOT_RUN 结果（前置不满足）。
async function ensureInFlightRun(api, ctx) {
  if (!ctx.workId || !ctx.runId) {
    return { result: notRun(S2_META, '缺少 workId/runId（前置未建立）') }
  }
  const state = await currentState(api, ctx)
  if (state === null) {
    return { result: notRun(S2_META, '查询运行状态失败') }
  }
  if (ACTIVE_RUN_STATES.has(state)) {
    return { runId: ctx.runId }
  }
  const relaunch = await api.createRun(ctx.workId, RUN_INPUT)
  if (relaunch.status >= 300) {
    return { result: notRun(S2_META, `旧运行已终态 ${state}，重新发起被拒 HTTP ${relaunch.status}，无法建立在途运行`) }
  }
  const runId = runIdFrom(relaunch.json)
  if (!runId) {
    return { result: notRun(S2_META, '重新发起未返回 runId', `键名：${describeKeys(relaunch.json)}`) }
  }
  ctx.runId = runId
  logCtx(ctx, `S2 首个运行已重新发起 runId=${runId}（原运行终态 ${state}）`)
  return { runId }
}

// 契约：拿到一个非终态运行用于取消；当前运行已终态时重新发起一个，失败时带回 NOT_RUN 结果。
async function acquireCancellableRun(api, ctx) {
  if (!ctx.workId || !ctx.runId) {
    return { result: notRun(S3_META, '缺少 workId/runId（前置未建立）') }
  }
  const state = await currentState(api, ctx)
  if (state === null) {
    return { result: notRun(S3_META, '查询运行状态失败') }
  }
  if (ACTIVE_RUN_STATES.has(state)) {
    return { runId: ctx.runId }
  }
  const relaunch = await api.createRun(ctx.workId, RUN_INPUT)
  if (relaunch.status >= 300) {
    return { result: notRun(S3_META, `旧运行已终态 ${state}，重新发起失败 HTTP ${relaunch.status}`) }
  }
  const runId = runIdFrom(relaunch.json)
  if (!runId) {
    return { result: notRun(S3_META, '重新发起未返回 runId', `键名：${describeKeys(relaunch.json)}`) }
  }
  ctx.runId = runId
  return { runId }
}

// 契约：把当前运行推到终态（取消并等待），返回终态字符串；失败返回 null。
async function settleToTerminal(api, ctx) {
  try {
    await api.cancelRun(ctx.runId)
    const waited = await api.waitRunState(ctx.runId, isTerminal, { timeoutMs: runTimeout(ctx), intervalMs: POLL_INTERVAL_MS })
    return waited.last ? runStateOf(waited.last) : null
  } catch {
    return null
  }
}

// 契约：读取工作列表与运行状态，返回 { workListed, state }；任一请求失败返回 null。
async function snapshotRecords(api, ctx) {
  try {
    const works = await api.listWorks()
    const items = extractList(works.json, 'items')
    const workListed = items.some((item) => (item?.workId ?? item?.id) === ctx.workId)
    const run = await api.getRun(ctx.runId)
    const worksText = String(JSON.stringify(works.json)).slice(0, 300)
    return { workListed, state: runStateOf(run.json), worksText }
  } catch (error) {
    logCtx(ctx, `S4 记录查询失败：${errorText(error)}`)
    return null
  }
}

// 契约：判断事件列表响应里是否存在取消相关事件（按 event.type 与整个 event 对象文本判断）。
export function eventsContainCancel(eventsJson) {
  const items = extractList(eventsJson, 'items')
  return items.some((item) => {
    const text = [item?.event?.type, JSON.stringify(item?.event ?? {})].filter(Boolean).join(' ')
    return /cancel/i.test(text)
  })
}

// 契约：S1 发起运行并观察状态变化：在时限内到达真实终态判 PASS，否则 FAIL；前置缺失判 NOT_RUN。
export async function scenarioStartAndObserve(api, ctx) {
  if (!ctx.workId) {
    return notRun(S1_META, '缺少 workId（前置建立失败）')
  }
  const launch = await api.createRun(ctx.workId, RUN_INPUT)
  if (launch.status >= 300) {
    return fail(S1_META, `HTTP ${launch.status}`, `键名：${describeKeys(launch.json)}`)
  }
  const runId = runIdFrom(launch.json)
  if (!runId) {
    return fail(S1_META, '响应中未找到 runId', `键名：${describeKeys(launch.json)}`)
  }
  ctx.runId = runId
  logCtx(ctx, `S1 运行已发起 runId=${runId}，首次响应键名：${describeKeys(launch.json)}`)
  const waited = await api.waitRunState(runId, isTerminal, { timeoutMs: runTimeout(ctx), intervalMs: POLL_INTERVAL_MS })
  ctx.runStates = waited.states
  const trace = waited.states.join(' -> ') || '(无采样)'
  logCtx(ctx, `S1 状态序列：${trace}`)
  if (!waited.ok) {
    return fail(S1_META, `状态序列 ${trace}`, '时限内未到达终态')
  }
  return pass(S1_META, `状态序列 ${trace}`, `末态 ${runStateOf(waited.last)}`)
}

// 契约：S2 在首个运行仍在途时再次发起应被拒（产品约束自受理即生效，无需等到运行态）：被拒 PASS、
// 被接受 FAIL、前置不满足 NOT_RUN。发出第二条指令前首个运行已到终态时判 FAIL，诊断写明首个运行过早到终态。
export async function scenarioRejectConcurrentRun(api, ctx) {
  const prepared = await ensureInFlightRun(api, ctx)
  if (prepared.result) {
    return prepared.result
  }
  const state = await currentState(api, ctx)
  if (state !== null && !ACTIVE_RUN_STATES.has(state)) {
    return fail(S2_META, `首个运行过早到终态 ${state}`, '发出第二条指令前首个运行已不在途，无法验证并发约束')
  }
  const second = await api.createRun(ctx.workId, RUN_INPUT)
  if (second.status >= 200 && second.status < 300) {
    const firstState = await currentState(api, ctx)
    const notes = firstState !== null && !ACTIVE_RUN_STATES.has(firstState)
      ? `首个运行过早到终态 ${firstState}，第二个运行因此被接受`
      : `新 runId=${runIdFrom(second.json) ?? '未知'}`
    return fail(S2_META, `HTTP ${second.status}（第二个运行被接受）`, notes)
  }
  return pass(S2_META, `HTTP ${second.status}（被拒绝）`, `拒绝响应键名：${describeKeys(second.json)}`)
}

// 契约：S3 运行中取消：终态为 CANCELLED 或 UNKNOWN 且事件流含取消记录判 PASS；无法取得可取消运行判 NOT_RUN。
export async function scenarioCancelMidRun(api, ctx) {
  const prepared = await acquireCancellableRun(api, ctx)
  if (prepared.result) {
    return prepared.result
  }
  const cancel = await api.cancelRun(prepared.runId)
  if (cancel.status >= 300) {
    return fail(S3_META, `取消请求 HTTP ${cancel.status}`, `键名：${describeKeys(cancel.json)}`)
  }
  const waited = await api.waitRunState(prepared.runId, isTerminal, { timeoutMs: runTimeout(ctx), intervalMs: POLL_INTERVAL_MS })
  const finalState = waited.last ? runStateOf(waited.last) : 'UNKNOWN'
  if (!waited.ok || (finalState !== 'CANCELLED' && finalState !== 'UNKNOWN')) {
    return fail(S3_META, `取消后末态=${finalState}`, `状态序列 ${waited.states.join(' -> ') || '(无采样)'}`)
  }
  const events = await api.getEvents(prepared.runId, 0, 50)
  if (!eventsContainCancel(events.json)) {
    return fail(S3_META, `终态 ${finalState}，但事件流未见取消记录`, `事件键名：${describeKeys(events.json)}`)
  }
  return pass(S3_META, `终态 ${finalState}，事件流含取消记录`, `状态序列 ${waited.states.join(' -> ') || '(无采样)'}`)
}

// 契约：读控制面启动日志中 store/PG 相关关键行（grep -n 语义，最多 10 行），文件缺失或读取失败返回空串。
function controlPlaneStoreLogLines(controlLog) {
  if (!controlLog) {
    return ''
  }
  try {
    const lines = fs.readFileSync(controlLog, 'utf8').split(/\r?\n/)
    const hits = []
    for (let index = 0; index < lines.length; index += 1) {
      if (/store|postgres|ecctlx|sqlite|allowedProjects|principal/i.test(lines[index])) {
        hits.push(`${index + 1}: ${lines[index].trim()}`)
        if (hits.length >= 10) {
          break
        }
      }
    }
    return hits.join('\n')
  } catch {
    return ''
  }
}

// 契约：S4 重启控制面后工作与运行记录仍在且状态不变判 PASS；需要 workId/runId 与重启回调，缺失判 NOT_RUN。
export async function scenarioRestartControlPlane(api, ctx) {
  if (!ctx.workId || !ctx.runId || typeof ctx.restartControlPlane !== 'function') {
    return notRun(S4_META, '缺少 workId/runId 或重启回调')
  }
  let before = await snapshotRecords(api, ctx)
  if (!before) {
    return notRun(S4_META, '重启前查询工作/运行记录失败')
  }
  if (!TERMINAL_RUN_STATES.has(before.state)) {
    const settled = await settleToTerminal(api, ctx)
    if (!settled) {
      return notRun(S4_META, `重启前运行未到终态（当前 ${before.state}），为避免重启期间状态自然推进不执行重启`)
    }
    before = await snapshotRecords(api, ctx)
    if (!before) {
      return notRun(S4_META, '重查重启前记录失败')
    }
  }
  let restartEnv = null
  try {
    restartEnv = await ctx.restartControlPlane()
  } catch (error) {
    // errorText 会折叠换行并截断，丢掉健康超时 throw 附带的日志末尾（logTail）；完整 error.message 进 notes 不截断。
    const fullMessage = error instanceof Error ? error.message : String(error)
    return fail(S4_META, `控制面重启失败：${errorText(error)}`, fullMessage)
  }
  const after = await snapshotRecords(api, ctx)
  if (!after) {
    return fail(S4_META, '重启后查询工作/运行记录失败')
  }
  if (!after.workListed) {
    const diagnostics = [
      `重启前运行状态 ${before.state}`,
      `重启前 GET /api/works：${before.worksText}`,
      `重启后 GET /api/works：${after.worksText}`,
    ]
    const logLines = controlPlaneStoreLogLines(restartEnv?.controlLog ?? null)
    if (logLines) {
      diagnostics.push(`控制面日志关键行：\n${logLines}`)
    }
    return fail(S4_META, `重启后工作列表不再包含 ${ctx.workId}`, diagnostics.join('；'))
  }
  if (after.state !== before.state) {
    return fail(S4_META, `运行状态变化：${before.state} -> ${after.state}`)
  }
  return pass(S4_META, `工作仍在列表中，运行状态保持 ${after.state}`, `重启前状态 ${before.state}`)
}

// 契约：S5 产物、发现、事件三个接口均返回 200 判 PASS；无运行记录判 NOT_RUN。
export async function scenarioQueryInterfaces(api, ctx) {
  if (!ctx.runId) {
    return notRun(S5_META, '无运行记录')
  }
  const artifacts = await api.getArtifacts(ctx.runId)
  const findings = await api.getFindings(ctx.runId)
  const events = await api.getEvents(ctx.runId, 0, 50)
  const checks = [
    ['artifacts', artifacts.status],
    ['findings', findings.status],
    ['events', events.status],
  ]
  const bad = checks.filter(([, status]) => status !== 200)
  if (bad.length > 0) {
    return fail(S5_META, `非 200 接口：${bad.map(([name, status]) => `${name}=${status}`).join(', ')}`)
  }
  return pass(S5_META, `artifacts=${artifacts.status} findings=${findings.status} events=${events.status}`, `事件条数=${extractList(events.json, 'items').length}`)
}

// 契约：S6 运行到终态后同一工作再次发起应被接受：2xx PASS、被拒 FAIL、前置缺失或无法到终态判 NOT_RUN。
export async function scenarioRelaunchAfterTerminal(api, ctx) {
  if (!ctx.workId || !ctx.runId) {
    return notRun(S6_META, '缺少 workId/runId')
  }
  const state = await currentState(api, ctx)
  if (state === null) {
    return notRun(S6_META, '查询运行状态失败')
  }
  if (!TERMINAL_RUN_STATES.has(state)) {
    const settled = await settleToTerminal(api, ctx)
    if (!settled) {
      return notRun(S6_META, `运行未到终态（当前 ${state}）`)
    }
  }
  const relaunch = await api.createRun(ctx.workId, RUN_INPUT)
  if (relaunch.status >= 200 && relaunch.status < 300) {
    ctx.followUpRunId = runIdFrom(relaunch.json)
    return pass(S6_META, `HTTP ${relaunch.status}，新 runId=${ctx.followUpRunId ?? '未知'}`, '新运行交由环境清理处理')
  }
  return fail(S6_META, `HTTP ${relaunch.status}（被拒绝）`, `键名：${describeKeys(relaunch.json)}`)
}

// 契约：场景清单与执行顺序（S1..S6），runScenarios 以它为准逐个执行。
export const SCENARIO_ORDER = [
  { ...S1_META, fn: scenarioStartAndObserve },
  { ...S2_META, fn: scenarioRejectConcurrentRun },
  { ...S3_META, fn: scenarioCancelMidRun },
  { ...S4_META, fn: scenarioRestartControlPlane },
  { ...S5_META, fn: scenarioQueryInterfaces },
  { ...S6_META, fn: scenarioRelaunchAfterTerminal },
]

// 契约：建立场景共用数据：建项目、登记临时工作空间、建工作，并把三个 id 写回 ctx；任一步失败抛错。
export async function setupWork(api, ctx) {
  if (!ctx.workspaceDirectory || !ctx.appId || !ctx.appVersion) {
    throw new Error('场景上下文不完整（需要 workspaceDirectory/appId/appVersion）')
  }
  fs.mkdirSync(ctx.workspaceDirectory, { recursive: true })
  if (ctx.outputDirectory) {
    fs.mkdirSync(ctx.outputDirectory, { recursive: true })
  }
  const projectResp = await api.createProject({ name: PROJECT_NAME })
  const projectId = projectResp.json?.projectId ?? projectResp.json?.id ?? null
  if (!projectId) {
    throw new Error(`创建项目失败 HTTP ${projectResp.status}（键名：${describeKeys(projectResp.json)}）`)
  }
  const workspaceResp = await api.registerWorkspace(projectId, { name: WORKSPACE_NAME, directory: ctx.workspaceDirectory })
  const workspaceId = workspaceResp.json?.workspaceId ?? workspaceResp.json?.id ?? null
  if (!workspaceId) {
    throw new Error(`登记工作空间失败 HTTP ${workspaceResp.status}（键名：${describeKeys(workspaceResp.json)}）`)
  }
  const workResp = await api.createWork({
    projectId,
    workspaceId,
    appId: ctx.appId,
    appVersion: ctx.appVersion,
    title: WORK_TITLE,
    goal: WORK_GOAL,
  })
  const workId = workResp.json?.workId ?? workResp.json?.id ?? null
  if (!workId) {
    throw new Error(`创建工作失败 HTTP ${workResp.status}（键名：${describeKeys(workResp.json)}）`)
  }
  ctx.projectId = projectId
  ctx.workspaceId = workspaceId
  ctx.workId = workId
  logCtx(ctx, `前置建立完成 projectId=${projectId} workspaceId=${workspaceId} workId=${workId}`)
  return ctx
}

// 契约：按 SCENARIO_ORDER 顺序执行全部场景，单场景异常转为 FAIL 结果并继续后续场景。
export async function runScenarios(api, ctx) {
  const results = []
  for (const scenario of SCENARIO_ORDER) {
    try {
      results.push(await scenario.fn(api, ctx))
    } catch (error) {
      results.push(makeResult(scenario.id, scenario.title, 'FAIL', scenario.expected, `场景执行异常：${errorText(error)}`))
    }
    logCtx(ctx, `[${scenario.id}] 判定=${results[results.length - 1].status}`)
  }
  return results
}
