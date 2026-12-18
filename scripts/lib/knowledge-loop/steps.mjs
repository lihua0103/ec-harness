// 知识回路验收的九个步骤函数：每步一个小函数，输入统一 ctx，输出统一的
// { id, title, status, evidence, notes }；status ∈ PASS / FAIL / NOT_RUN。
// 步骤序列即知识回路：环境 → 选应用 → 项目入工作空间 → R1 运行 → 差异集 → 沉淀 →
// 验收激活 → R2 运行（发起时冻结绑定）→ 检索账核对。任一步失败即停，后续步骤记 NOT_RUN。
// 证据只含标识、摘要、计数与状态，不含业务数据（文件正文、个案正文、知识正文不入证据）。
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey, verify, randomUUID } from 'node:crypto'
import {
  TERMINAL_RUN_STATES,
  describeKeys,
  errorText,
  extractList,
  runIdFrom,
  runStateOf,
  waitRunState,
} from '../run-live/api.mjs'
import { pollTimeoutMs } from './env.mjs'
import { loadAcceptanceSpec } from './acceptance-spec.mjs'
import { writeMinimalXlsx } from '../../dvp-round-comparison.mjs'

const POLL_INTERVAL_MS = 3000
const SPAWN_TIMEOUT_MS = 120000
// 失败原因取证的上限：全程 ≤12 次控制面调用、240 秒封顶（超限以已取到的部分收尾）。
const FAILURE_DETAILS_MAX_CALLS = 12
const FAILURE_DETAILS_TIMEOUT_MS = 240000
const PROJECT_WORK_NAME = '知识回路验收项目'
const WORKSPACE_NAME = '知识回路验收工作目录'
const WORK_TITLE = '知识回路验收工作'
const WORK_GOAL = '知识回路验收目标：基于工作空间内项目文件产出 DVP 候选工作簿与规则诊断（本轮为验收运行，输出需业务复核）。'
// 与 dm-dvp 工具合同同形的沉淀正文（全部合成内容、去项目化，通过平台卫生检查的口径撰写）。
const CAPTURE_TITLE = '知识回路验收：差异集驱动的核查方法沉淀（合成内容）'
const CAPTURE_TOPICS = ['data-management', 'review']
const CAPTURE_ABSTRACTION = {
  applicability: ['轮末差异集归因显示模板漂移或覆盖缺失时，先比对已交付母本再修订核查规则（合成验收内容）'],
  method: '按差异集清单的归因维度逐条核对生成件与已交付母本的覆盖差，补齐锚内缺失并说明锚外新增（合成验收内容）',
  validationStrategy: '由已安装验证器对候选正文逐例复现合成用例：给定差异计数与归因分布，输出对应核对清单（合成验收内容）',
  limitations: ['仅适用于 DVP 轮末差异比对场景（合成验收内容）'],
  syntheticCases: [{ input: '差异清单 differingTotal=3，归因全为模板漂移', expected: '逐条核对 3 条并全部归入模板漂移维度' }],
  version: '1.0.0',
}

// 差异集 manifest 的封闭键集（与 plugins/dm-dvp/src/index.ts 的 DIFF_*_KEYS 同口径）。
const DIFF_MANIFEST_KEYS = new Set(['schemaVersion', 'kind', 'roundId', 'runId', 'baseline', 'generated', 'pages', 'attribution', 'rulesRef', 'rulesSha256'])
const DIFF_ARM_KEYS = new Set(['path', 'sha256'])

// 契约：构造统一步骤结果对象。
export function makeStep(id, title, status, evidence = {}, notes = '') {
  return { id, title, status, evidence, notes }
}

// 契约：步骤清单与执行顺序（runner 逐个执行，失败即停）。
export const STEP_ORDER = [
  { id: 'ENV', title: '隔离环境与 PG 门', fn: stepPrepareEnvironment },
  { id: 'APP', title: '选择声明知识插件的应用', fn: stepSelectKnowledgeApp },
  { id: 'WORK', title: '项目文件入工作空间并建工作', fn: stepStageProjectAndWork },
  { id: 'R1', title: 'R1 发起运行并等终态', fn: stepRunRound1 },
  { id: 'DIFF', title: '注册母本并产出差异集 manifest', fn: stepDiffEvidence },
  { id: 'CAPTURE', title: 'PENDING 个案沉淀候选知识', fn: stepCaptureKnowledge },
  { id: 'ACCEPT', title: '证据闸验收激活候选', fn: stepAcceptKnowledge },
  { id: 'R2', title: 'R2 同项目再发起（发起时冻结知识绑定）', fn: stepRunRound2 },
  { id: 'RETRIEVAL', title: '按 R2 run_id 核对检索账命中', fn: stepRetrievalCheck },
]

// 契约：登记一次控制面动作调用后发起请求（轮询不走这里，只受时钟预算约束）。
async function actionRequest(api, budget, method, requestPath, body) {
  budget.consumeAction(`control ${method} ${requestPath}`)
  return api.request(method, requestPath, body)
}

// 契约：按未计数请求轮询运行状态到终态（UNKNOWN 也是终态），返回 { ok, states, last }。
// 单步轮询上限由入口 options 提供（ctx.stepPollMs，--step-poll-ms 默认 1800000ms）。
async function waitRunTerminal(ctx, runId) {
  return waitRunState(
    async (id) => ctx.pollRequest('GET', `/api/runs/${encodeURIComponent(id)}`),
    runId,
    (runJson) => TERMINAL_RUN_STATES.has(runStateOf(runJson)),
    { timeoutMs: pollTimeoutMs(ctx.budget, ctx.stepPollMs), intervalMs: POLL_INTERVAL_MS },
  )
}

// 契约：ENV —— 前置的 PG 门与隔离环境准备在 runner 完成；本步只落证据（端口、根目录、默认发布指针）。
function stepPrepareEnvironment(ctx) {
  return makeStep('ENV', '隔离环境与 PG 门', 'PASS', {
    rootDir: ctx.env.rootDir,
    ports: ctx.env.ports,
    controlBaseUrl: ctx.env.controlBaseUrl,
    knowledgeBaseUrl: ctx.env.knowledgeBaseUrl,
    defaultRelease: ctx.env.defaultRelease,
    pgGate: 'EC_CLINICAL_PG_URL 与 KNOWLEDGE_PG_URL 已由外部包装器注入（值不入报告）',
  })
}

// 契约：APP —— 从 /api/apps 选 descriptor.knowledgePluginId 与 --plugin 一致的应用；找不到列出可选值。
export async function stepSelectKnowledgeApp(ctx) {
  const response = await actionRequest(ctx.api, ctx.budget, 'GET', '/api/apps')
  const apps = extractList(response.json, 'items')
  const candidates = apps.map((app) => ({
    appId: app?.appId ?? null,
    appVersion: app?.appVersion ?? null,
    knowledgePluginId: app?.descriptor?.knowledgePluginId ?? null,
  }))
  const match = candidates.find((app) => app.knowledgePluginId === ctx.options.plugin && app.appId && app.appVersion)
  if (!match) {
    return makeStep('APP', '选择声明知识插件的应用', 'FAIL', { candidates }, `没有 descriptor.knowledgePluginId=${ctx.options.plugin} 的应用`)
  }
  ctx.appId = match.appId
  ctx.appVersion = match.appVersion
  return makeStep('APP', '选择声明知识插件的应用', 'PASS', { appId: match.appId, appVersion: match.appVersion, knowledgePluginId: match.knowledgePluginId })
}

// 契约：递归枚举项目目录下的文件，任何层级名以 _原始 开头的条目整体跳过；返回 { relativePath, size }
// 清单，relativePath 用 POSIX 斜杠（跨平台稳定，便于证据展示与基线匹配）。
export function walkProjectFiles(dir) {
  const files = []
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith('_原始')) {
        continue
      }
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        walk(path.join(current, entry.name), relativePath)
        continue
      }
      if (entry.isFile()) {
        files.push({ relativePath, size: fs.statSync(path.join(current, entry.name)).size })
      }
    }
  }
  walk(dir, '')
  return files
}

// 契约：从相对路径清单挑已交付母本基线：优先含 Data Validation Plan 的 .xlsx，其次 _prepared-input
// 下的 .xlsx，再次任意 .xlsx；同级取首个。没有候选返回 null。
export function pickBaselineWorkbook(relativePaths) {
  const workbooks = relativePaths.filter((relativePath) => relativePath.toLowerCase().endsWith('.xlsx'))
  const tiers = [
    workbooks.filter((relativePath) => relativePath.includes('Data Validation Plan')),
    workbooks.filter((relativePath) => relativePath.includes('_prepared-input')),
    workbooks,
  ]
  return (tiers.find((tier) => tier.length > 0) ?? [])[0] ?? null
}

// 契约：WORK —— 项目目录文件递归复制进隔离工作空间（保留相对路径，跳过 _原始 开头条目与非文件）；
// 基线 .xlsx 按 pickBaselineWorkbook 优先级取首个（多候选记 note，0 个 FAIL）；随后建项目/工作空间/工作。
// 目录不可读或文件缺失即 FAIL。
export async function stepStageProjectAndWork(ctx) {
  const projectDir = path.resolve(ctx.options.project)
  let projectFiles
  try {
    projectFiles = walkProjectFiles(projectDir)
  } catch (error) {
    return makeStep('WORK', '项目文件入工作空间并建工作', 'FAIL', { projectDir }, `项目目录不可读：${errorText(error)}`)
  }
  const workspaceDir = path.join(ctx.env.rootDir, 'workspace')
  fs.mkdirSync(workspaceDir, { recursive: true })
  const copied = []
  for (const file of projectFiles) {
    const targetPath = path.join(workspaceDir, ...file.relativePath.split('/'))
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    fs.copyFileSync(path.join(projectDir, ...file.relativePath.split('/')), targetPath)
    copied.push(file)
  }
  if (copied.length === 0) {
    return makeStep('WORK', '项目文件入工作空间并建工作', 'FAIL', { projectDir }, '项目目录没有可复制的文件')
  }
  const baselineFile = pickBaselineWorkbook(copied.map((file) => file.relativePath))
  if (!baselineFile) {
    return makeStep('WORK', '项目文件入工作空间并建工作', 'FAIL', { copiedCount: copied.length, relativePaths: copied.map((file) => file.relativePath) }, '项目目录没有 .xlsx（已交付 DVP 母本基线）')
  }
  const workbookCount = copied.filter((file) => file.relativePath.toLowerCase().endsWith('.xlsx')).length
  const baselineNote = workbookCount > 1 ? `检出 ${workbookCount} 个 .xlsx，按优先级（Data Validation Plan > _prepared-input > 任意）取基线：${baselineFile}` : ''
  ctx.workspaceDir = workspaceDir
  ctx.baselineFile = baselineFile
  ctx.projectFiles = copied.map((file) => ({ relativePath: file.relativePath, size: file.size }))
  const projectResp = await actionRequest(ctx.api, ctx.budget, 'POST', '/api/projects', { name: PROJECT_WORK_NAME })
  const projectId = projectResp.json?.projectId ?? projectResp.json?.id ?? null
  if (!projectId) {
    return makeStep('WORK', '项目文件入工作空间并建工作', 'FAIL', { copiedCount: copied.length }, `创建项目失败 HTTP ${projectResp.status}（键名：${describeKeys(projectResp.json)}）`)
  }
  const workspaceResp = await actionRequest(ctx.api, ctx.budget, 'POST', `/api/projects/${encodeURIComponent(projectId)}/workspaces`, { name: WORKSPACE_NAME, directory: workspaceDir })
  const workspaceId = workspaceResp.json?.workspaceId ?? workspaceResp.json?.id ?? null
  if (!workspaceId) {
    return makeStep('WORK', '项目文件入工作空间并建工作', 'FAIL', { projectId }, `登记工作空间失败 HTTP ${workspaceResp.status}（键名：${describeKeys(workspaceResp.json)}）`)
  }
  const workResp = await actionRequest(ctx.api, ctx.budget, 'POST', '/api/works', {
    projectId,
    workspaceId,
    appId: ctx.appId,
    appVersion: ctx.appVersion,
    title: WORK_TITLE,
    goal: WORK_GOAL,
  })
  const workId = workResp.json?.workId ?? workResp.json?.id ?? null
  if (!workId) {
    return makeStep('WORK', '项目文件入工作空间并建工作', 'FAIL', { projectId, workspaceId }, `创建工作失败 HTTP ${workResp.status}（键名：${describeKeys(workResp.json)}）`)
  }
  ctx.projectId = projectId
  ctx.workspaceId = workspaceId
  ctx.workId = workId
  return makeStep('WORK', '项目文件入工作空间并建工作', 'PASS', {
    projectId,
    workspaceId,
    workId,
    appId: ctx.appId,
    copiedCount: copied.length,
    baselineFile: ctx.baselineFile,
    workbookCount,
  }, baselineNote)
}

// 契约：发起一次运行（--model 缺省不带 modelSelectionId，交给部署目录默认解析）。
async function launchRun(ctx, log, workId = ctx.workId) {
  const body = {
    input: { goal: WORK_GOAL },
    ...(ctx.options.model ? { modelSelectionId: ctx.options.model } : {}),
  }
  const launch = await actionRequest(ctx.api, ctx.budget, 'POST', `/api/works/${encodeURIComponent(workId)}/runs`, body)
  const runId = runIdFrom(launch.json)
  if (launch.status >= 300 || !runId) {
    throw new Error(`发起运行失败 HTTP ${launch.status}（键名：${describeKeys(launch.json)}）`)
  }
  log(`运行已发起 runId=${runId}${ctx.options.model ? ` model=${ctx.options.model}` : ''}`)
  return runId
}

// 契约：R1/R2 到终态非 SUCCEEDED 时的失败原因取证：照 run-live S5 的 api 口径调控制面
// GET /api/runs/:runId/findings、/events 与 /attempts（鉴权与现有轮询同路）。findings 只取
// category/code/message/severity/key（message 截 200 字，≤10 条），events 只取 type 含 fail/error/unknown
// 的事件（≤10 条），attempts 只取 state/endedAt/detail（detail 截 1800 字，取最近 ≤10 条），
// 只含错误码类字段，不含业务数据。全程 ≤12 次调用、240 秒封顶，任何失败只记
// note 不抛错（取证失败不改变 FAIL 判定，报告以取到的部分自证失败原因）。
async function collectFailureDetails(ctx, runId) {
  const details = { findings: [], events: [], attempts: [], notes: [] }
  const deadline = Date.now() + FAILURE_DETAILS_TIMEOUT_MS
  let calls = 0
  const callApi = async (what, call) => {
    if (calls >= FAILURE_DETAILS_MAX_CALLS || Date.now() >= deadline) {
      return null
    }
    calls += 1
    try {
      ctx.budget.consumeAction(`control 失败原因取证：${what}`)
      return await call()
    } catch (error) {
      details.notes.push(`${what}：${errorText(error)}`)
      return null
    }
  }
  const findings = extractList((await callApi('findings', () => ctx.api.getFindings(runId)))?.json, 'items')
  for (const finding of findings.slice(0, 10)) {
    // RunFinding 真实字段是 kind/severity/summary/fields.code/key，不是 category/code/message。
    const findingCode = finding?.fields?.code
    details.findings.push({
      category: typeof finding?.kind === 'string' ? finding.kind : null,
      code: typeof findingCode === 'string' || typeof findingCode === 'number' || typeof findingCode === 'boolean'
        ? String(findingCode)
        : null,
      message: typeof finding?.summary === 'string' ? finding.summary.slice(0, 200) : null,
      severity: typeof finding?.severity === 'string' ? finding.severity : null,
      key: typeof finding?.key === 'string' ? finding.key : null,
    })
  }
  const events = extractList((await callApi('events', () => ctx.api.getEvents(runId, 0, 50)))?.json, 'items')
  for (const event of events) {
    const type = typeof event?.type === 'string' ? event.type : ''
    if (!/fail|error|unknown/i.test(type)) {
      continue
    }
    details.events.push({
      type,
      ...(typeof event?.code === 'string' ? { code: event.code.slice(0, 200) } : {}),
      ...(typeof event?.message === 'string' ? { message: event.message.slice(0, 200) } : {}),
    })
    if (details.events.length >= 10) {
      break
    }
  }
  const attempts = extractList(
    (await callApi('attempts', () =>
      ctx.api.request('GET', `/api/runs/${encodeURIComponent(runId)}/attempts`)))?.json,
    'items',
  )
  for (const attempt of attempts.slice(-10)) {
    details.attempts.push({
      state: typeof attempt?.state === 'string' ? attempt.state : null,
      ...(typeof attempt?.endedAt === 'string' ? { endedAt: attempt.endedAt } : {}),
      ...(typeof attempt?.detail === 'string' ? { detail: attempt.detail.slice(0, 1800) } : {}),
    })
  }
  if (calls >= FAILURE_DETAILS_MAX_CALLS) {
    details.notes.push(`已达取证调用上限 ${FAILURE_DETAILS_MAX_CALLS} 次`)
  }
  if (Date.now() >= deadline) {
    details.notes.push(`已达取证时限 ${FAILURE_DETAILS_TIMEOUT_MS}ms`)
  }
  return details
}

// 契约：R1 —— 发起运行、轮询到终态；终态必须是 SUCCEEDED（失败运行没有可对比产物）。
export async function stepRunRound1(ctx) {
  const runId = await launchRun(ctx, ctx.log)
  const waited = await waitRunTerminal(ctx, runId)
  const finalState = waited.last ? runStateOf(waited.last) : 'UNKNOWN'
  if (!waited.ok || finalState !== 'SUCCEEDED') {
    // 到终态非 SUCCEEDED 时追加失败原因取证（时限内未到终态的不取），写进 evidence.failureDetails。
    const failureDetails = waited.ok ? await collectFailureDetails(ctx, runId) : null
    return makeStep('R1', 'R1 发起运行并等终态', 'FAIL', {
      runId,
      finalState,
      states: waited.states,
      ...(failureDetails ? { failureDetails } : {}),
    }, waited.ok ? '运行未成功（无可对比产物）' : '时限内未到终态')
  }
  const initial = await actionRequest(ctx.api, ctx.budget, 'GET', `/api/runs/${encodeURIComponent(runId)}`)
  if (initial.status !== 200 || !validDigest(initial.json?.knowledge?.snapshotDigest))
    return makeStep('R1', 'R1 核实固定基线', 'FAIL', { runId }, 'R1 缺少可核验的知识快照')
  ctx.run1Snapshot = initial.json.knowledge.snapshotDigest
  ctx.run1Id = runId
  return makeStep('R1', 'R1 发起运行并等终态', 'PASS', { runId, finalState, stateTransitions: waited.states.length })
}

// 契约：DIFF —— 注册母本（对比基线必须=平台模板注册表最新版）、下载产物 xlsx、spawn
// dvp-round-comparison 产出 dvp-round-diff capture manifest，并核验基线/产物摘要一致。
export async function stepDiffEvidence(ctx) {
  const workspaceDir = ctx.workspaceDir
  const baselinePath = path.join(workspaceDir, ctx.baselineFile)
  const baselineBytes = fs.readFileSync(baselinePath)
  const baselineSha256 = createHash('sha256').update(baselineBytes).digest('hex')
  const registered = await ctx.client.registerTemplate({
    pluginId: ctx.options.plugin,
    assetBase64: baselineBytes.toString('base64'),
    sha256: baselineSha256,
    note: 'knowledge-loop-acceptance 基线注册',
  })
  if (registered.status >= 300) {
    return makeStep('DIFF', '注册母本并产出差异集 manifest', 'FAIL', { baselineSha256 }, `模板注册失败 HTTP ${registered.status}（${JSON.stringify(registered.json)}）`)
  }
  const latest = await ctx.client.templateLatest(ctx.options.plugin)
  const latestSha256 = latest.json?.result?.sha256 ?? latest.json?.sha256 ?? null
  if (latestSha256 !== baselineSha256) {
    return makeStep('DIFF', '注册母本并产出差异集 manifest', 'FAIL', { baselineSha256, latestSha256 }, '注册后 templateLatest 摘要与基线不一致')
  }
  ctx.templateSha256 = baselineSha256

  const artifactsResp = await actionRequest(ctx.api, ctx.budget, 'GET', `/api/runs/${encodeURIComponent(ctx.run1Id)}/artifacts`)
  const artifacts = extractList(artifactsResp.json, 'items')
  const workbookNames = artifacts.map((item) => item?.name).filter((name) => typeof name === 'string' && name.toLowerCase().endsWith('.xlsx'))
  const csvNames = artifacts.map((item) => item?.name)
    .filter((name) => typeof name === 'string' && /^dvp-candidate-.*\.csv$/i.test(name))
    .sort()
  if (workbookNames.length === 0 && csvNames.length === 0) {
    return makeStep('DIFF', '注册母本并产出差异集 manifest', 'FAIL', { artifactNames: artifacts.map((item) => item?.name ?? null) }, 'R1 产物中没有 .xlsx 工作簿')
  }
  const diffOutDir = path.join(workspaceDir, 'diff-out')
  fs.mkdirSync(diffOutDir, { recursive: true })
  // 无 .xlsx 时（dm-dvp 本轮真实产物是 dvp-candidate-*.csv）：按文件名顺序把每个 csv 转成
  // 一个多 sheet 工作簿（readWorkbookGrids 全读所有 sheet，compareWorkbooks 按 pageOfSheet
  // 逐页取第一个命中 sheet），落盘 diff-out 后作 --generated；有 .xlsx 时维持原直下路径。
  const csvConverted = workbookNames.length === 0
  const generatedName = csvConverted ? csvNames[0].replace(/\.csv$/i, '.xlsx') : workbookNames[0]
  const generatedPath = csvConverted ? path.join(diffOutDir, generatedName) : path.join(workspaceDir, generatedName)
  let generatedBytes
  let generatedSha256
  if (!csvConverted) {
    ctx.budget.consumeAction(`control GET /api/runs/${ctx.run1Id}/artifacts/${generatedName}/download`)
    const download = await ctx.fetchImpl(`${ctx.env.controlBaseUrl}/api/runs/${encodeURIComponent(ctx.run1Id)}/artifacts/${encodeURIComponent(generatedName)}/download`)
    if (!download.ok) {
      return makeStep('DIFF', '注册母本并产出差异集 manifest', 'FAIL', { generatedName }, `产物下载失败 HTTP ${download.status}`)
    }
    generatedBytes = Buffer.from(await download.arrayBuffer())
    fs.writeFileSync(generatedPath, generatedBytes)
    generatedSha256 = createHash('sha256').update(generatedBytes).digest('hex')
  } else {
    const sheets = []
    for (const name of csvNames) {
      ctx.budget.consumeAction(`control GET /api/runs/${ctx.run1Id}/artifacts/${name}/download`)
      const download = await ctx.fetchImpl(`${ctx.env.controlBaseUrl}/api/runs/${encodeURIComponent(ctx.run1Id)}/artifacts/${encodeURIComponent(name)}/download`)
      if (!download.ok) {
        return makeStep('DIFF', '注册母本并产出差异集 manifest', 'FAIL', { generatedName: name }, `产物下载失败 HTTP ${download.status}`)
      }
      const text = Buffer.from(await download.arrayBuffer()).toString('utf8')
      sheets.push({ name: sheetNameOf(name), rows: parseCsvGrid(text) })
    }
    generatedBytes = writeMinimalXlsx(sheets)
    fs.writeFileSync(generatedPath, generatedBytes)
    generatedSha256 = createHash('sha256').update(generatedBytes).digest('hex')
  }
  const comparisonScript = path.join(ctx.env.repoRoot, 'scripts', 'dvp-round-comparison.mjs')
  const spawned = spawnSync(process.execPath, [
    comparisonScript,
    '--baseline', baselinePath,
    '--generated', generatedPath,
    '--round-id', 'R1',
    '--run-id', ctx.run1Id,
    '--out', diffOutDir,
    '--target', '0',
  ], { cwd: ctx.env.repoRoot, encoding: 'utf8', timeout: Math.min(pollTimeoutMs(ctx.budget, SPAWN_TIMEOUT_MS), 2147483647), windowsHide: true })
  const captureManifestPath = path.join(diffOutDir, 'round-R1-capture.json')
  if (!fs.existsSync(captureManifestPath)) {
    return makeStep('DIFF', '注册母本并产出差异集 manifest', 'FAIL', { generatedName, comparisonExitCode: spawned.status, comparisonStderr: (spawned.stderr ?? '').slice(0, 200) }, 'dvp-round-comparison 未产出 capture manifest')
  }
  const manifest = JSON.parse(fs.readFileSync(captureManifestPath, 'utf8'))
  const shapeProblem = validateDiffManifestShape(manifest, { baselineSha256, generatedSha256 })
  if (shapeProblem !== null) {
    return makeStep('DIFF', '注册母本并产出差异集 manifest', 'FAIL', { generatedName, manifestKind: manifest?.kind ?? null }, shapeProblem)
  }
  const differingTotal = manifest.pages.reduce((sum, page) => sum + page.differing, 0)
  // 差异为 0 说明候选与母本一致：manifest 已如实产出并通过形状核验，本步判 PASS 并记
  // 「无差异」note，不在此拦死（后续 capture 侧契约是否接受无差异由对应步骤自行判定）。
  const diffStepNotes = differingTotal === 0 ? '无差异' : ''
  ctx.diffManifestPath = captureManifestPath
  ctx.diffManifestRelPath = path.relative(workspaceDir, captureManifestPath).split(path.sep).join('/')
  ctx.diffManifestSha256 = createHash('sha256').update(fs.readFileSync(captureManifestPath)).digest('hex')
  ctx.baselineSha256 = baselineSha256
  ctx.generatedName = generatedName
  ctx.generatedSha256 = generatedSha256
  return makeStep('DIFF', '注册母本并产出差异集 manifest', 'PASS', {
    templateVersion: registered.json?.result?.version ?? registered.json?.version ?? null,
    templateSha256: baselineSha256,
    generatedName,
    generatedSha256,
    manifestPath: ctx.diffManifestRelPath,
    manifestSha256: ctx.diffManifestSha256,
    differingTotal,
    comparisonExitCode: spawned.status,
    ...(csvConverted ? { csvSources: csvNames, generatedWorkbookPath: path.relative(workspaceDir, generatedPath).split(path.sep).join('/') } : {}),
  }, diffStepNotes)
}

// 契约：dvp-candidate-*.csv → 行数组（RFC4180 子集：引号内逗号/换行/成对双引号转义，
// 无引号按逗号切；\r\n 与 \n 都认）。插件真实产物无 xlsx 时，转 xlsx 前用它解 csv。
export function parseCsvGrid(text) {
  const rows = []
  let row = []
  let cell = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 1 } else { inQuotes = false }
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"') { inQuotes = true } else if (ch === ',') { row.push(cell); cell = '' } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1
      row.push(cell); rows.push(row); row = []; cell = ''
    } else {
      cell += ch
    }
  }
  if (cell !== '' || row.length > 0) { row.push(cell); rows.push(row) }
  return rows
}

// Excel sheet 名约束：≤31 字符、不含 []:*?/\。csv 文件名（去扩展名）直接作 sheet 名，非法字符替换为下划线。
function sheetNameOf(csvName) {
  return csvName.replace(/\.csv$/i, '').replace(/[\[\]:*?/\\]/g, '_').slice(0, 31)
}

// 契约：capture manifest 形状核验（与插件 validateDiffEvidence 同口径的子集）：键封闭、
// kind/schemaVersion、基线摘要=注册母本、产物摘要=盘上文件。不符返回问题文本，符合返回 null。
function validateDiffManifestShape(manifest, { baselineSha256, generatedSha256 }) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return 'manifest 必须是对象'
  }
  for (const key of Object.keys(manifest)) {
    if (!DIFF_MANIFEST_KEYS.has(key)) {
      return `manifest 未识别键：${key}`
    }
  }
  if (manifest.schemaVersion !== 1 || manifest.kind !== 'dvp-round-diff') {
    return 'manifest kind/schemaVersion 不符（必须由 dvp-round-comparison.mjs 产出）'
  }
  for (const arm of ['baseline', 'generated']) {
    const value = manifest[arm]
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return `manifest ${arm} 必须是对象`
    }
    for (const key of Object.keys(value)) {
      if (!DIFF_ARM_KEYS.has(key)) {
        return `manifest ${arm} 未识别键：${key}`
      }
    }
  }
  if (String(manifest.baseline.sha256).toLowerCase() !== baselineSha256) {
    return 'manifest 基线摘要与注册母本不一致'
  }
  if (String(manifest.generated.sha256).toLowerCase() !== generatedSha256) {
    return 'manifest 产物摘要与下载文件不一致'
  }
  if (!Array.isArray(manifest.pages) || manifest.pages.length === 0) {
    return 'manifest pages 必须是非空数组'
  }
  return null
}

const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

// 机械比对只产出待分类的差异。受控复核端按原始清单摘要出具独立分类回执。
// 验收程序没有签发权限。既不能把未分类自动改成 T2，也不能用清单自报替代回执。
async function reviewedT2(ctx, manifest) {
  const dir = process.env.EC_CLINICAL_TRIAGE_RECEIPTS
  const keyPath = process.env.EC_CLINICAL_TRIAGE_PUBLIC_KEY
  if (!dir || !keyPath || !validDigest(ctx.diffManifestSha256) || !validDigest(ctx.baselineSha256) ||
      !validDigest(ctx.generatedSha256) || validateDiffManifestShape(manifest, ctx)) return undefined
  let total = 0
  for (const page of manifest.pages) {
    if (!Number.isSafeInteger(page?.differing) || page.differing < 0) return undefined
    total += page.differing
  }
  const allowed = new Set(['t1', 't2', 't3', 'templateDrift', 'pluginDefect', 'unclassified'])
  const original = Object.entries(manifest.attribution ?? {})
  if (!Number.isSafeInteger(total) || total < 1 ||
      original.some(([k, v]) => !allowed.has(k) || !Number.isSafeInteger(v) || v < 0 ||
        (!['unclassified', 't2'].includes(k) && v > 0)) ||
      original.reduce((sum, [, v]) => sum + v, 0) !== total) return undefined
  const file = path.join(dir, ctx.diffManifestSha256 + '.json')
  const deadline = Date.now() + Math.min(ctx.stepPollMs ?? 0, ctx.budget?.remainingMs() ?? 0)
  while (!fs.existsSync(file) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, Math.min(500, Math.max(0, deadline - Date.now()))))
  }
  try {
    const key = createPublicKey(fs.readFileSync(keyPath))
    if (key.asymmetricKeyType !== 'ed25519') return undefined
    const bytes = fs.readFileSync(file)
    const signed = JSON.parse(bytes.toString('utf8'))
    const body = Buffer.from(signed.payload, 'base64')
    if (!verify(null, body, key, Buffer.from(signed.signature, 'base64'))) return undefined
    const r = JSON.parse(body.toString('utf8'))
    if (r.kind !== 'dvp-triage/v1' || r.runId !== ctx.run1Id || r.projectId !== ctx.projectId ||
        r.manifestSha256 !== ctx.diffManifestSha256 || !r.reviewerId?.trim() ||
        !Array.isArray(r.classifications) || r.classifications.length !== total ||
        r.classifications.some(value => value !== 't2')) return undefined
    return createHash('sha256').update(bytes).digest('hex')
  } catch { return undefined }
}

// Open by the complete event key. This is idempotent at the authority, independent of
// the pending list's order, pagination and other corrections in this run.
export async function stepCaptureKnowledge(ctx) {
  const context = { pluginId: ctx.options.plugin, projectId: ctx.projectId }
  let triageDigest
  if (context.pluginId === 'dm-dvp' && !ctx.diffManifestPath)
    return makeStep('CAPTURE', '核验差异归因', 'FAIL', {}, '缺少本轮 DVP 差异清单')
  if (ctx.diffManifestPath) {
    const bytes = fs.readFileSync(ctx.diffManifestPath)
    const evidence = JSON.parse(bytes.toString('utf8'))
    if (createHash('sha256').update(bytes).digest('hex') !== ctx.diffManifestSha256 ||
        evidence?.runId !== ctx.run1Id || evidence?.generated?.sha256 !== ctx.generatedSha256 ||
        !evidence.pages?.some(page => page.differing > 0))
      return makeStep('CAPTURE', '核验来源事件', 'FAIL', {}, '差异集为空、摘要或运行标识不符')
    if (context.pluginId === 'dm-dvp') {
      triageDigest = await reviewedT2(ctx, evidence)
      if (!triageDigest) return makeStep('CAPTURE', '核验差异归因', 'FAIL',
        { manifestSha256: ctx.diffManifestSha256 }, '等待独立归因或存在非 T2 差异，未创建候选')
    }
  }
  if (!ctx.run1Id || !ctx.projectId || !context.pluginId)
    return makeStep('CAPTURE', '核验来源事件', 'FAIL', {}, '缺少本次运行或项目标识')
  const sourceEvent = {
    eventId: `kl-r1-${ctx.run1Id}`,
    contributor: 'knowledge-loop-acceptance',
    projectionVersion: '1',
    kind: 'run.succeeded',
    runId: ctx.run1Id,
  }
  const opened = await ctx.client.openLearningCase(context, sourceEvent, 'PENDING_ANALYSIS')
  const response = opened.json?.result ?? opened.json
  const record = response?.case
  const caseId = record?.caseId
  const caseOpened = !response?.duplicate
  if (!Number.isInteger(opened.status) || opened.status < 200 || opened.status >= 300
      || typeof caseId !== 'string' || !caseId.trim()
      || [response, opened.json].some(body => Object.hasOwn(body, 'caseId') && body.caseId !== caseId)
      || record.status !== 'PENDING' || record.projectId !== ctx.projectId
        || record.pluginId !== context.pluginId || record.hypothesisKey !== 'PENDING_ANALYSIS'
        || Object.entries(sourceEvent).some(([key, value]) => record.sourceEvent?.[key] !== value))
    return makeStep('CAPTURE', '核验来源事件', 'FAIL', { projectId: ctx.projectId }, '来源个案与本轮事件不符或无法开案')
  ctx.caseId = caseId
  // 沉淀输入按工具合同形状组装（schemaVersion/幂等键/安全六字段/标题/主题 + sourceCaseId）；
  // 差异集证据已在上一步产出并存盘（插件工具层在真实链路里先核验它，这里如实带路径证据）。
  const input = {
    schemaVersion: 1,
    idempotencyKey: randomUUID(),
    sourceCaseId: caseId,
    title: CAPTURE_TITLE,
    topics: CAPTURE_TOPICS,
    abstraction: CAPTURE_ABSTRACTION,
  }
  const capture = await ctx.client.captureSafeAbstract(context, input, ctx.run1Id)
  const result = capture.json?.result ?? capture.json
  if (capture.status < 200 || capture.status >= 300) {
    return makeStep('CAPTURE', 'PENDING 个案沉淀候选知识', 'FAIL', { caseId, caseOpened, projectId: ctx.projectId }, `capture-safe HTTP ${capture.status}（${JSON.stringify(capture.json)}）`)
  }
  if (result?.status !== 'DELIVERED' || !result.knowledgeId || !Number.isSafeInteger(result.revision)
      || result.revision <= 0 || !validDigest(result.contentDigest)) {
    return makeStep('CAPTURE', 'PENDING 个案沉淀候选知识', 'FAIL', { caseId, caseOpened, captureStatus: result?.status ?? null, captureCode: result?.code ?? null }, 'capture-safe 未交付候选')
  }
  ctx.knowledgeId = result.knowledgeId
  ctx.knowledgeRevision = result.revision
  ctx.knowledgeDigest = result.contentDigest
  return makeStep('CAPTURE', 'PENDING 个案沉淀候选知识', 'PASS', {
    caseId,
    caseOpened,
    knowledgeId: result.knowledgeId,
    revision: result.revision,
    duplicate: result.duplicate === true,
    contentDigest: ctx.knowledgeDigest,
    diffManifestPath: ctx.diffManifestRelPath,
    ...(triageDigest ? { triageDigest } : {}),
    hygieneHits: result.hits ?? undefined,
  })
}

function sameCandidate(ctx, row) {
  return row?.candidateId === ctx.knowledgeId && row.revision === ctx.knowledgeRevision &&
    validDigest(ctx.knowledgeDigest) && row.contentDigest === ctx.knowledgeDigest &&
    !!ctx.caseId && row.sourceCaseId === ctx.caseId && row.pluginId === ctx.options.plugin &&
    (!row.projectId || row.projectId === ctx.projectId) && (!row.runId || row.runId === ctx.run1Id)
}

function verifyActivation(ctx, row) {
  if (!sameCandidate(ctx, row) || row.lifecycle !== 'ACTIVE' ||
      row.validation?.outcome !== 'PASSED' || row.validation.scope !== 'CONTENT_CLAIMS' ||
      row.validation.candidateDigest !== ctx.knowledgeDigest || !validDigest(row.validation.receiptDigest) ||
      !['in-process', 'cross-process'].includes(row.validation.source) ||
      !row.validation.requestId || row.release?.state !== 'CURRENT' || row.release.stage !== 'ACTIVE' || !row.release.releaseId ||
      !Number.isSafeInteger(row.release.pointerVersion) || row.release.pointerVersion <= 0 ||
      !validDigest(row.release.manifestDigest)) return false
  const now = Date.now()
  const { recordedAt, expiresAt } = row.validation
  if ((recordedAt !== undefined && !(Date.parse(recordedAt) <= now)) ||
      (expiresAt !== undefined && !(Date.parse(expiresAt) > now))) return false
  if (row.validation.source === 'cross-process' && (!Array.isArray(row.receipts) || !row.receipts.length))
    return false
  if (row.receipts?.length && !row.receipts.some(receipt =>
    receipt.revision === row.revision && receipt.pluginId === row.pluginId &&
    receipt.receiptDigest === row.validation.receiptDigest && receipt.requestId === row.validation.requestId &&
    receipt.outcome === 'ACTIVATED')) return false
  ctx.activatedRevision = row.revision
  ctx.verifiedRelease = { releaseId: row.release.releaseId, version: row.release.pointerVersion,
    manifestDigest: row.release.manifestDigest }
  return true
}

// 契约：ACCEPT —— 先跑平台候选验证泵（有已安装套件即由平台事务激活），再走操作者验收：
// 提供了验收规格（--acceptance-spec，ctx.acceptanceSpecPath）才调 /acceptance/operator 临时构建
// 套件激活，再 accept 幂等核对；没有规格则该步如实报未激活（按既有治理候选保持 CANDIDATE，
// 不自动激活，也不得为候选自造规格或证据；证据闸在平台服务内，本脚本不自造回执）。
export async function stepAcceptKnowledge(ctx) {
  const context = { pluginId: ctx.options.plugin, projectId: ctx.projectId }
  delete ctx.activatedRevision
  delete ctx.verifiedRelease
  const drain = await ctx.client.drainValidationTasks(20)
  if (drain.status < 200 || drain.status >= 300)
    return makeStep('ACCEPT', '证据闸验收激活候选', 'FAIL', {}, '验证泵不可用')
  const drainSummary = extractList(drain.json?.result ?? drain.json, 'items').length
  const listResp = await ctx.client.listReviewCandidates(context)
  if (listResp.status !== 200) {
    return makeStep('ACCEPT', '证据闸验收激活候选', 'FAIL', { knowledgeId: ctx.knowledgeId }, `候选清单失败 HTTP ${listResp.status}（${JSON.stringify(listResp.json)}）`)
  }
  const candidates = extractList(listResp.json?.result ?? listResp.json, 'items')
  const matches = candidates.filter(item => item?.candidateId === ctx.knowledgeId)
  const [target] = matches
  if (matches.length !== 1 || !sameCandidate(ctx, target)) {
    return makeStep('ACCEPT', '证据闸验收激活候选', 'FAIL', { knowledgeId: ctx.knowledgeId, candidateIds: candidates.map((item) => item?.candidateId ?? null) }, '候选清单里没有本轮沉淀的候选')
  }
  if (target.lifecycle === 'ACTIVE') {
    if (!verifyActivation(ctx, target))
      return makeStep('ACCEPT', '证据闸验收激活候选', 'FAIL', { candidateId: target.candidateId }, '缺少本修订验证及当前发布凭据')
    return makeStep('ACCEPT', '证据闸验收激活候选', 'PASS', { candidateId: target.candidateId, revision: target.revision, lifecycle: 'ACTIVE', drainCandidates: drainSummary, release: ctx.verifiedRelease, receiptDigest: target.validation.receiptDigest }, '验证泵已激活（幂等核对）')
  }
  if (!ctx.acceptanceSpecPath) {
    return makeStep('ACCEPT', '证据闸验收激活候选', 'FAIL', {
      candidateId: target.candidateId,
      revision: target.revision,
      lifecycleBefore: target.lifecycle,
      validationOutcome: target.validation?.outcome ?? null,
      drainCandidates: drainSummary,
      code: 'KNOWLEDGE_OPERATOR_ACCEPTANCE_SPEC_REQUIRED',
    }, '未提供操作者验收规格（--acceptance-spec），按既有治理候选保持 CANDIDATE，不自动激活')
  }
  const { spec, evidence } = loadAcceptanceSpec(ctx.acceptanceSpecPath)
  const acceptance = await ctx.client.operatorAcceptance({
    pluginId: ctx.options.plugin,
    knowledgeId: ctx.knowledgeId,
    revision: target.revision,
    spec,
    evidence,
  })
  const acceptanceView = acceptance.json?.result ?? acceptance.json
  if (acceptance.status >= 300 || acceptanceView?.outcome !== 'ACTIVATED' || acceptanceView.candidateDigest !== ctx.knowledgeDigest) {
    return makeStep('ACCEPT', '证据闸验收激活候选', 'FAIL', {
      candidateId: target.candidateId,
      revision: target.revision,
      lifecycleBefore: target.lifecycle,
      operatorAcceptanceOutcome: acceptanceView?.outcome ?? null,
      operatorAcceptanceCode: acceptance.json?.error ?? null,
      drainCandidates: drainSummary,
    }, `操作者验收未激活 HTTP ${acceptance.status}（${JSON.stringify(acceptance.json)}）`)
  }
  // 操作者验收已激活（回执与事件在权威侧落库）；accept 走幂等核对（已是 ACTIVE 原样返回）。
  const accepted = await ctx.client.acceptReviewCandidate(ctx.knowledgeId, target.revision, context)
  const view = accepted.json?.result ?? accepted.json
  if (accepted.status >= 300 || !verifyActivation(ctx, view)) {
    return makeStep('ACCEPT', '证据闸验收激活候选', 'FAIL', {
      candidateId: target.candidateId,
      revision: target.revision,
      lifecycleBefore: target.lifecycle,
      operatorAcceptanceOutcome: acceptanceView.outcome,
      validationOutcome: target.validation?.outcome ?? null,
      drainCandidates: drainSummary,
    }, `验收未通过 HTTP ${accepted.status}（${JSON.stringify(accepted.json)}；证据闸要求已安装套件或既有回执）`)
  }
  return makeStep('ACCEPT', '证据闸验收激活候选', 'PASS', {
    candidateId: target.candidateId,
    revision: view.revision,
    release: ctx.verifiedRelease,
    receiptDigest: view.validation.receiptDigest,
    lifecycle: 'ACTIVE',
    drainCandidates: drainSummary,
    operatorAcceptance: { outcome: acceptanceView.outcome, suiteId: acceptanceView.suiteId, candidateDigest: acceptanceView.candidateDigest },
  })
}

// R2 must consume a freshly pinned Work. R1 remains immutable.
export async function stepRunRound2(ctx) {
  if (!ctx.verifiedRelease || !validDigest(ctx.run1Snapshot) || !ctx.workspaceId || !ctx.appId)
    return makeStep('R2', '核实知识基线', 'FAIL', {}, '缺少首轮快照、新发布凭据或工作空间')
  const work = await actionRequest(ctx.api, ctx.budget, 'POST', '/api/works', {
    projectId: ctx.projectId, workspaceId: ctx.workspaceId, appId: ctx.appId,
    appVersion: ctx.appVersion, title: WORK_TITLE + ' R2', goal: WORK_GOAL,
  })
  const workId = work.json?.workId ?? work.json?.id
  if (work.status >= 300 || !workId || workId === ctx.workId)
    return makeStep('R2', '创建新基线工作', 'FAIL', {}, '未获得独立的新工作')
  const runId = await launchRun(ctx, ctx.log, workId)
  if (runId === ctx.run1Id) return makeStep('R2', '创建新运行', 'FAIL', {}, '运行号重复')
  const waited = await waitRunTerminal(ctx, runId)
  const finalState = waited.last ? runStateOf(waited.last) : 'UNKNOWN'
  if (!waited.ok || finalState !== 'SUCCEEDED') {
    // 到终态非 SUCCEEDED 时追加失败原因取证（时限内未到终态的不取），写进 evidence.failureDetails。
    const failureDetails = waited.ok ? await collectFailureDetails(ctx, runId) : null
    return makeStep('R2', 'R2 同项目再发起（发起时冻结知识绑定）', 'FAIL', {
      runId,
      finalState,
      states: waited.states,
      ...(failureDetails ? { failureDetails } : {}),
    }, waited.ok ? '运行未成功' : '时限内未到终态')
  }
  const runResp = await actionRequest(ctx.api, ctx.budget, 'GET', `/api/runs/${encodeURIComponent(runId)}`)
  const original = await actionRequest(ctx.api, ctx.budget, 'GET', `/api/runs/${encodeURIComponent(ctx.run1Id)}`)
  if (original.status !== 200 || original.json?.knowledge?.snapshotDigest !== ctx.run1Snapshot)
    return makeStep('R2', '核实首轮快照', 'FAIL', { runId }, '首轮知识基线发生变化')
  const knowledge = runResp.json?.knowledge ?? null
  if (runResp.status !== 200 || !validDigest(knowledge?.snapshotDigest) || knowledge.snapshotDigest === ctx.run1Snapshot ||
      knowledge.projectId !== ctx.projectId || knowledge.pluginId !== ctx.options.plugin ||
      Object.entries(ctx.verifiedRelease).some(([key, value]) => knowledge.release?.[key] !== value))
    return makeStep('R2', '核实知识发布', 'FAIL', { runId }, '新工作绑定与已验收发布不一致')
  const boundRecords = Array.isArray(knowledge?.records) ? knowledge.records : []
  const boundMatch = boundRecords.some((record) => record?.knowledgeId === ctx.knowledgeId && record?.revision === ctx.activatedRevision && record.contentDigest === ctx.knowledgeDigest)
  if (!boundMatch) {
    return makeStep('R2', 'R2 同项目再发起（发起时冻结知识绑定）', 'FAIL', { runId, finalState, boundRecords: boundRecords.map((record) => ({ knowledgeId: record?.knowledgeId ?? null, revision: record?.revision ?? null })) }, 'R2 绑定记录不含新激活知识')
  }
  ctx.run2Id = runId
  ctx.run2Snapshot = knowledge.snapshotDigest
  ctx.work2Id = workId
  return makeStep('R2', 'R2 同项目再发起（发起时冻结知识绑定）', 'PASS', {
    runId,
    finalState,
    workId, originalWorkId: ctx.workId, originalSnapshot: ctx.run1Snapshot,
    snapshotDigest: knowledge.snapshotDigest,
    boundKnowledge: { knowledgeId: ctx.knowledgeId, revision: ctx.activatedRevision },
    boundTotal: knowledge?.total ?? null,
  })
}

// 契约：RETRIEVAL —— 按知识包 PG 存储类只读子进程读 knowledge_retrieval_calls（KNW-23），
// 判定 hits 是否含新激活 knowledgeId+revision；并要求知识权威 /citations 同一运行的精确引用事实。
export async function stepRetrievalCheck(ctx) {
  const citationsResp = await ctx.client.runCitationFacts(ctx.run2Id)
  const citationFacts = citationsResp.status < 300
    ? extractList(citationsResp.json?.result ?? citationsResp.json, 'items')
    : []
  const citationMatch = citationsResp.status === 200 && validDigest(ctx.knowledgeDigest) && validDigest(ctx.run2Snapshot) &&
    citationFacts.some(fact => fact?.runId === ctx.run2Id && fact.snapshotDigest === ctx.run2Snapshot &&
      fact.knowledgeId === ctx.knowledgeId && fact.revision === ctx.activatedRevision && fact.contentDigest === ctx.knowledgeDigest)
  const childPath = path.join(ctx.env.repoRoot, 'scripts', 'lib', 'knowledge-loop', 'retrieval-calls-child.mjs')
  const spawned = spawnSync(process.execPath, [childPath, ctx.run2Id], {
    cwd: ctx.env.repoRoot,
    encoding: 'utf8',
    timeout: Math.min(pollTimeoutMs(ctx.budget, SPAWN_TIMEOUT_MS), 2147483647),
    windowsHide: true,
  })
  if (spawned.status !== 0) {
    return makeStep('RETRIEVAL', '按 R2 run_id 核对检索账命中', 'FAIL', { runId: ctx.run2Id, citationFacts: citationFacts.length, citationMatch, childExitCode: spawned.status, childStderr: (spawned.stderr ?? '').slice(0, 200) }, '检索账只读子进程失败')
  }
  let payload
  try {
    payload = JSON.parse((spawned.stdout ?? '').trim().split(/\r?\n/).pop() ?? '{}')
  } catch {
    return makeStep('RETRIEVAL', '按 R2 run_id 核对检索账命中', 'FAIL', { runId: ctx.run2Id, childExitCode: spawned.status }, '子进程输出不是合法 JSON')
  }
  if (!payload.ok) {
    return makeStep('RETRIEVAL', '按 R2 run_id 核对检索账命中', 'FAIL', { runId: ctx.run2Id, citationMatch, childCode: payload.code ?? null }, `子进程失败：${payload.message ?? '未知'}`)
  }
  const rows = Array.isArray(payload.rows) ? payload.rows : []
  const hitRefs = rows.filter(row => row?.runId === ctx.run2Id).flatMap((row) => (Array.isArray(row.hits) ? row.hits : []))
  const matched = hitRefs.some((ref) => ref?.knowledgeId === ctx.knowledgeId && ref?.revision === ctx.activatedRevision && (!ref.contentDigest || ref.contentDigest === ctx.knowledgeDigest))
  if (!matched || !citationMatch) {
    return makeStep('RETRIEVAL', '按 R2 run_id 核对检索账命中', 'FAIL', {
      runId: ctx.run2Id,
      retrievalCalls: rows.length,
      hitCount: hitRefs.length,
      wanted: { knowledgeId: ctx.knowledgeId, revision: ctx.activatedRevision },
      citationFacts: citationFacts.length,
      citationMatch,
    }, !matched ? '检索账 hits 未含新激活知识' : '缺少同运行、同快照、同修订的引用事实')
  }
  return makeStep('RETRIEVAL', '按 R2 run_id 核对检索账命中', 'PASS', {
    runId: ctx.run2Id,
    retrievalCalls: rows.length,
    hitCount: hitRefs.length,
    matched: { knowledgeId: ctx.knowledgeId, revision: ctx.activatedRevision },
    citationFacts: citationFacts.length,
    citationMatch,
  })
}
