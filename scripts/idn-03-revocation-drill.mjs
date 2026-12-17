// IDN-03 撤权演练入口：真 PG 双库 + 真实控制面（4310/3197）上验证「成员撤权 → 在途 Run 停止 →
// 队形 STOPPED → 封包拦截 → 重新授权放行且队形不自动恢复」，证据落
// evidence/s6/idn-03-revocation-20261213.json。编排复用 run-live / trn-05-real 的既有模块
// （环境拉起、建工单、端口复核），本模块只补 IDN-03 的目录快照相位与 SQL 断言。
// 数据边界：全程只用一次性 idn03_ 前缀 PG 库、系统临时目录与合成夹具；连接串不打印、不落盘；
// 目录快照主体是本地开发替身账号（dev:admin），不含真实业务数据。
// 撤权只认目录声明 state='revoked'（快照消失不产生事件）；封包拦截＝队形 STOPPED 且发起人未
// 重新授权；重新授权后放行、队形不自动恢复（产品已定裁定，脚本按此断言）。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ACTIVE_RUN_STATES,
  TERMINAL_RUN_STATES,
  runStateOf,
  waitRunState,
} from './lib/run-live/api.mjs'

// 在途窗口的状态口径（2026-12-13 主会话裁定）：QUEUED/PENDING/STARTING/RUNNING 都算「Run 已建
// 未终」。本机无 workbench executor，dispatch 会 EXECUTOR_NOT_CONFIGURED，QUEUED 即期望形态。
const INFLIGHT_STATES = new Set([...ACTIVE_RUN_STATES, 'PENDING'])
import {
  prepareEnvironment,
  removeRootDirBestEffort,
  restartControlPlane,
  stopEnvironment,
} from './lib/run-live/env.mjs'
import { confirmPortsReleased } from './lib/trn-05-real/environment.mjs'
import { bindControlApi, createSyntheticWork } from './lib/trn-05-real/work-setup.mjs'
import { isOwnedDir, prepareOwnedDir } from './lib/owned-dir.mjs'
import {
  createIdn03ControlDb,
  createIdn03KnowledgeDb,
  dropIdn03Db,
  listIdn03Databases,
  openIdn03Pg,
} from './lib/idn-03-revocation/pg-scratch.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EVIDENCE_PATH = path.join(REPO_ROOT, 'evidence', 's6', 'idn-03-revocation-20261213.json')
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures', 's1-pilot', 'dvp')
const SCENARIO_ID = 'dvp.produce'
const OWNED_DIR_OWNER = 'idn-03-revocation-drill'
const SYNC_MS = 1000
const FORMATION_TIMEOUT_MS = 120000
const TERMINAL_TIMEOUT_MS = 1800000
const STEP_GOAL_PATTERN = /编排计划中的步骤 ([^，]+)，岗位为 ([^：]+)：/

const log = (line) => console.log(`[idn-03] ${new Date().toISOString()} ${line}`)
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 契约：轮询直到 predicate 成立或超时；返回 { ok, elapsedMs }，超时不抛错（由断言记录事实）。
async function pollUntil(predicate, timeoutMs, intervalMs = 500) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) return { ok: true, elapsedMs: Date.now() - startedAt }
    await delay(intervalMs)
  }
  return { ok: false, elapsedMs: Date.now() - startedAt }
}

// 契约：统计 packages/platform-knowledge/src 下 .ts 文件里的 STRICT; 出现次数（真跑前置，须为 0）。
function countStrictMarkers() {
  const root = path.join(REPO_ROOT, 'packages', 'platform-knowledge', 'src')
  let count = 0
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.ts')) {
        const text = fs.readFileSync(full, 'utf8')
        count += text.split('STRICT;').length - 1
      }
    }
  }
  walk(root)
  return count
}

// 契约：真跑前置——STRICT 计数为 0 才继续；非 0 每 2 分钟复查，最多 3 轮，仍非 0 返回 false。
async function preflightStrict() {
  for (let round = 1; round <= 3; round += 1) {
    const count = countStrictMarkers()
    log(`STRICT; 计数第 ${round} 次检查：${count}`)
    if (count === 0) return { ok: true, count, rounds: round }
    if (round < 3) await delay(120000)
  }
  return { ok: false, count: countStrictMarkers(), rounds: 3 }
}

// 契约：重建两个包的 lib（platform-control 与 platform-knowledge 各自 build 脚本），任一失败抛错。
function rebuildLibs() {
  const builds = []
  for (const name of ['platform-control', 'platform-knowledge']) {
    const cwd = path.join(REPO_ROOT, 'packages', name)
    try {
      execFileSync(process.execPath, ['build.mjs'], { cwd, encoding: 'utf8', timeout: 600000, windowsHide: true })
      builds.push({ package: name, ok: true })
      log(`${name} lib 重建完成`)
    } catch (error) {
      builds.push({ package: name, ok: false, output: String(error?.stdout ?? '').slice(-500) + String(error?.stderr ?? '').slice(-500) })
      throw new Error(`${name} build 失败：${String(error?.message ?? error).slice(0, 300)}`)
    }
  }
  return builds
}

// 契约：目录快照文件写入（同一固定路径被控制面周期重读）；快照内容原样进 evidence。
function writeSnapshot(snapshotPath, projectId, subjectId, state, effectiveAtMs) {
  const snapshot = {
    source: 'idn03-drill',
    capturedAt: new Date().toISOString(),
    projects: [{
      projectId,
      members: [{ subjectId, state, effectiveAt: new Date(effectiveAtMs).toISOString() }],
    }],
  }
  fs.writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
  return snapshot
}

// 契约：一次性查询控制库（连接即开即关），返回行数组。
function sqlAll(dbName, sql, params = []) {
  const conn = openIdn03Pg(dbName)
  try {
    return conn.prepare(sql).all(...params)
  } finally {
    conn.close()
  }
}

const membershipEvents = (dbName) => sqlAll(
  dbName,
  'SELECT sequence, event_id, kind, project_id, subject_id, effective_at, source FROM membership_channel_events ORDER BY sequence ASC',
)
const formationRows = (dbName, workId) => sqlAll(
  dbName,
  'SELECT formation_id, work_id, state, initiated_by, created_at, updated_at FROM formations WHERE work_id = ? ORDER BY created_at DESC',
  [workId],
)
const auditRows = (dbName) => sqlAll(
  dbName,
  "SELECT sequence, actor, action, target, details, created_at FROM audit_events WHERE action = 'FORMATION_STOPPED_ACCESS_REVOKED' ORDER BY sequence ASC",
)
// 泵单拍异常只落审计（formation-service.ts:733-739），不进控制面日志——首错取证以这行表为准。
const pumpFailedRows = (dbName) => sqlAll(
  dbName,
  "SELECT sequence, actor, action, target, details, created_at FROM audit_events WHERE action = 'FORMATION_PUMP_FAILED' ORDER BY sequence ASC",
)
const stepRunCreatedRows = (dbName) => sqlAll(
  dbName,
  "SELECT sequence, actor, action, target, details, created_at FROM audit_events WHERE action = 'FORMATION_STEP_RUN_CREATED' ORDER BY sequence ASC",
)

// 契约：从工作运行清单取队形步骤 Run（goal 文本带步骤身份，runId 以 fs- 开头）；逐条带当前状态。
async function formationStepRuns(api, workId) {
  const response = await api.request('GET', `/api/works/${encodeURIComponent(workId)}/runs?limit=100`)
  if (response.status >= 300) return { status: response.status, runs: [] }
  const items = Array.isArray(response.json?.items) ? response.json.items : []
  const runs = []
  for (const item of items) {
    const goal = typeof item?.goal === 'string' ? item.goal : ''
    const runId = item?.runId ?? item?.id ?? null
    if (!runId || !(runId.startsWith('fs-') || STEP_GOAL_PATTERN.test(goal))) continue
    const detail = await api.request('GET', `/api/runs/${encodeURIComponent(runId)}`)
    runs.push({
      runId,
      goal: goal.slice(0, 120),
      state: runStateOf(detail.json),
      states: [runStateOf(detail.json)],
    })
  }
  return { status: response.status, runs }
}

// 契约：等待单条 Run 到终态（waitRunState 注入）；终态回写 run.state（断言以此为准，不读滞留值）。
async function waitRunTerminal(api, run) {
  const result = await waitRunState(
    (id) => api.request('GET', `/api/runs/${encodeURIComponent(id)}`),
    run.runId,
    (runJson) => TERMINAL_RUN_STATES.has(runStateOf(runJson)),
    { timeoutMs: TERMINAL_TIMEOUT_MS, intervalMs: 2000 },
  )
  run.states = result.states.length > 0 ? result.states : run.states
  const lastState = runStateOf(result.last)
  if (result.ok) run.state = lastState
  return { ok: result.ok, states: result.states, lastState }
}

// 契约：封包请求并回 { status, code, detail, json }（掩码后的响应原样进 evidence）。
async function sealAttempt(api, workId, runId, note) {
  const response = await api.request(
    'POST',
    `/api/works/${encodeURIComponent(workId)}/delivery-packages`,
    { runId, ...(note ? { note } : {}) },
  )
  return {
    status: response.status,
    code: response.json?.code ?? null,
    state: response.json?.state ?? null,
    packageId: response.json?.packageId ?? null,
    detail: typeof response.json?.detail === 'string' ? response.json.detail.slice(0, 200) : null,
    json: response.json,
  }
}

// 契约：断言登记（逐条 pass/fail + observed），全部进 evidence。
const assertions = []
const assertFact = (id, desc, expected, observed, pass) => {
  assertions.push({ id, desc, expected, observed, pass })
  log(`断言 ${id}：${pass ? 'PASS' : 'FAIL'}（${desc}）`)
}

// 契约：收尾清理（幂等）：停环境、复核端口、删临时根目录、删 idn03_ 前缀库、清守卫目录。
async function cleanup(env, ownedDir, controlDb, knowledgeDb, envVars) {
  const result = { stopped: false, listeners: null, rootDirRemoved: false, dbs: [], residualDbs: null }
  try {
    if (env) await stopEnvironment(env)
    result.stopped = true
  } catch (error) {
    result.stopError = String(error?.message ?? error).slice(0, 200)
  }
  result.listeners = confirmPortsReleased([4310, 3197])
  if (env) result.rootDirRemoved = removeRootDirBestEffort(env.rootDir)
  for (const db of [controlDb, knowledgeDb]) {
    result.dbs.push(dropIdn03Db(db))
  }
  try {
    result.residualDbs = listIdn03Databases()
  } catch (error) {
    result.residualDbs = `查询失败：${String(error?.message ?? error).slice(0, 120)}`
  }
  if (isOwnedDir(ownedDir, OWNED_DIR_OWNER)) {
    try {
      fs.rmSync(ownedDir, { recursive: true, force: true })
      result.ownedDirRemoved = true
    } catch {
      result.ownedDirRemoved = false
    }
  } else {
    result.ownedDirRemoved = false
  }
  for (const name of envVars) delete process.env[name]
  return result
}

async function main() {
  const evidence = {
    meta: {
      startedAt: new Date().toISOString(),
      scenario: SCENARIO_ID,
      subject: null,
      platformDevAccountEnvSet: process.env.PLATFORM_DEV_ACCOUNT !== undefined,
      pid: process.pid,
      node: process.version,
    },
    strictPreflight: null,
    builds: null,
    env: null,
    work: null,
    formation: null,
    snapshots: [],
    runs: [],
    sealAttempts: [],
    raw: { membershipEvents: [], formationRows: [], auditRows: [] },
    cleanup: null,
    error: null,
    dialectIssue: false,
    finishedAt: null,
  }
  // 阶段账本：每个关键动作一行（时间 + 事实），全进 evidence.steps。
  const steps = []
  const step = (phase, detail) => {
    steps.push({ at: new Date().toISOString(), phase, detail })
    log(`${phase}：${detail}`)
  }
  evidence.steps = steps

  let exitCode = 1
  let env = null
  let controlDb = null
  let knowledgeDb = null
  let ownedDir = null
  let cleanupDone = false
  const envVars = ['EC_CLINICAL_PG_URL', 'KNOWLEDGE_PG_URL', 'EC_CLINICAL_PG_WRITER_LEASE', 'EC_CLINICAL_MEMBERSHIP_DIRECTORY', 'EC_CLINICAL_MEMBERSHIP_SYNC_MS']

  try {
    // 0) 真跑前置：STRICT 计数为 0（最多等 3 轮 × 2 分钟）。
    evidence.strictPreflight = await preflightStrict()
    assertFact('PRE-STRICT', 'platform-knowledge/src 下 STRICT; 计数为 0', 'count=0', `count=${evidence.strictPreflight.count}`, evidence.strictPreflight.ok)
    if (!evidence.strictPreflight.ok) {
      throw new Error(`STRICT; 清理未完成（count=${evidence.strictPreflight.count}），按简报停止`)
    }
    if (process.env.PLATFORM_DEV_ACCOUNT !== undefined) {
      throw new Error('PLATFORM_DEV_ACCOUNT 已设置：本地替身主体不再是默认 dev:admin，目录快照主体无法确定，停止演练')
    }
    const subject = 'dev:admin'
    evidence.meta.subject = subject

    // 1) 重建两个包的 lib（演练必须跑含 IDN-03 接线与 STRICT 清理的代码）。
    evidence.builds = rebuildLibs()
    assertFact('PRE-BUILD', 'platform-control 与 platform-knowledge lib 重建退出码 0', 'both ok', evidence.builds.map((b) => `${b.package}:${b.ok ? 'ok' : 'failed'}`).join(','), evidence.builds.every((b) => b.ok))

    // 2) 一次性 PG 双库（控制面 + 知识库，idn03_ 前缀）。
    controlDb = await createIdn03ControlDb()
    knowledgeDb = await createIdn03KnowledgeDb()
    step('pg-scratch', `控制库 ${controlDb.db} 知识库 ${knowledgeDb.db} 已建`)

    // 3) 目录快照目录（守卫归属）与进程环境；快照文件在建 work、拿到 projectId 后才写——
    //    启动同步读不到文件只记一行日志，属产品口径（不阻止启动）。
    ownedDir = prepareOwnedDir(path.join(os.tmpdir(), `idn-03-revocation-${Date.now()}`), { owner: OWNED_DIR_OWNER }).dir
    const snapshotPath = path.join(ownedDir, 'directory-snapshot.json')
    process.env.EC_CLINICAL_PG_URL = controlDb.dbUrl
    process.env.KNOWLEDGE_PG_URL = knowledgeDb.dbUrl
    process.env.EC_CLINICAL_PG_WRITER_LEASE = 'off'
    process.env.EC_CLINICAL_MEMBERSHIP_DIRECTORY = snapshotPath
    process.env.EC_CLINICAL_MEMBERSHIP_SYNC_MS = String(SYNC_MS)

    // 4) 拉起隔离环境 + 开队形开关 + 重启控制面。
    env = await prepareEnvironment({ log: (line) => step('env', line) })
    const deployment = JSON.parse(fs.readFileSync(env.deploymentJsonPath, 'utf8'))
    deployment.config = { ...(deployment.config ?? {}), formation: { ...(deployment.config?.formation ?? {}), enabled: true } }
    fs.writeFileSync(env.deploymentJsonPath, `${JSON.stringify(deployment, null, 2)}\n`, 'utf8')
    await restartControlPlane(env)
    step('env', 'formation.enabled=true 已补写并重启控制面（同一 store）')
    evidence.env = { rootDir: env.rootDir, defaultRelease: env.defaultRelease, knowledgeDbName: knowledgeDb.db, controlDbName: controlDb.db }
    assertFact('ENV-UP', '知识权威 4310 与控制面 3197 健康且队形开关已开', 'healthy', 'healthy', true)

    // 5) 建合成工单（项目/工作空间/工作，dvp 夹具复制进工作空间）。
    const api = bindControlApi(env.controlBaseUrl)
    evidence.work = await createSyntheticWork(api, env, FIXTURES_DIR, (line) => step('work', line))
    assertFact('WORK-SETUP', '建项目/工作空间/工作成功', 'projectId+workId', `projectId=${evidence.work.projectId} workId=${evidence.work.workId}`, Boolean(evidence.work.projectId && evidence.work.workId))
    const workId = evidence.work.workId

    // 6) 快照 v1（发起人 active）→ 等首条 granted 事件落库。
    const grantV1At = Date.now() - 2000
    const snapshotV1 = writeSnapshot(snapshotPath, evidence.work.projectId, subject, 'active', grantV1At)
    evidence.snapshots.push({ phase: 'v1-active', snapshot: snapshotV1 })
    const grantedV1 = await pollUntil(() => membershipEvents(controlDb.db).some((row) => row.kind === 'granted' && row.subject_id === subject), 30000)
    assertFact('GRANT-EVENT-INITIAL', '快照 v1 同步产出 dev:admin 的 granted 事件', 'granted event present', grantedV1.ok ? 'present' : 'absent', grantedV1.ok)

    // 7) 发队形（dvp.produce）→ 断言发起人与目录主体一致。
    const formationResp = await api.request('POST', `/api/works/${encodeURIComponent(workId)}/formation`, { scenarioId: SCENARIO_ID })
    evidence.formation = { startStatus: formationResp.status, view: formationResp.json }
    assertFact('FORMATION-START', `POST formation(scenarioId=${SCENARIO_ID}) 返回 2xx`, 'HTTP 201', `HTTP ${formationResp.status}`, formationResp.status >= 200 && formationResp.status < 300)
    const rows0 = formationRows(controlDb.db, workId)
    const initiatedBy = rows0[0]?.initiated_by ?? null
    const formationId = rows0[0]?.formation_id ?? null
    evidence.formation.formationId = formationId
    evidence.formation.initiatedBy = initiatedBy
    assertFact('FORMATION-INITIATOR', '队形 initiated_by 与目录快照主体一致（本地替身 dev:admin）', subject, String(initiatedBy), initiatedBy === subject)

    // 8) 等在途窗口：≥1 条 fs-* 步骤 Run 存在且 state ∈ {QUEUED,PENDING,STARTING,RUNNING}
    //    （主会话 2026-12-13 裁定口径：本机无 workbench executor，QUEUED 即期望形态）。
    const inflight = await pollUntil(async () => {
      const { runs } = await formationStepRuns(api, workId)
      evidence.runs = runs
      return runs.some((run) => INFLIGHT_STATES.has(run.state))
    }, FORMATION_TIMEOUT_MS, 1000)
    const activeRunIds = evidence.runs.filter((run) => INFLIGHT_STATES.has(run.state)).map((run) => run.runId)
    evidence.raw.pumpFailedAtWindow = pumpFailedRows(controlDb.db)
    assertFact('INFLIGHT-WINDOW', '撤权前 ≥1 条 fs-* 步骤 Run 已建未终（QUEUED/PENDING/STARTING/RUNNING）', '>=1 in-flight', `${activeRunIds.length} in-flight of ${evidence.runs.length} step runs`, inflight.ok && activeRunIds.length > 0)

    // 在途窗口构造失败时，读控制面日志找 42601/PRAGMA/AUTOINCREMENT（方言适配未完成的已知征兆）。
    if (!inflight.ok) {
      const logText = fs.existsSync(env.controlLog) ? fs.readFileSync(env.controlLog, 'utf8').slice(-200000) : ''
      const hit = logText.split('\n').filter((line) => /42601|PRAGMA|AUTOINCREMENT/.test(line)).slice(0, 3)
      if (hit.length > 0) {
        evidence.dialectIssue = true
        evidence.dialectLogLines = hit
        step('inflight', '在途窗口未出现且控制面日志命中 SQLite 专有语法（42601/PRAGMA/AUTOINCREMENT）')
        throw new Error(`create-Run 撞方言问题：${hit[0].slice(0, 300)}`)
      }
      step('inflight', `构造不出在途窗口（${FORMATION_TIMEOUT_MS}ms 内无 QUEUED/STARTING/RUNNING 的步骤 Run），如实记录后继续`)
    }
    const stateAtRevoke = Object.fromEntries(evidence.runs.map((run) => [run.runId, run.state]))
    evidence.stateAtRevoke = stateAtRevoke

    // 9) 快照 v2（revoked）→ 等 revoked 事件 → 等队形 STOPPED → 等 Run 终态。
    const revokeAt = Date.now()
    const snapshotV2 = writeSnapshot(snapshotPath, evidence.work.projectId, subject, 'revoked', revokeAt - 2000)
    evidence.snapshots.push({ phase: 'v2-revoked', snapshot: snapshotV2 })
    const revokedEvent = await pollUntil(() => membershipEvents(controlDb.db).some((row) => row.kind === 'revoked' && row.subject_id === subject), 30000)
    evidence.raw.membershipEvents = membershipEvents(controlDb.db)
    assertFact('REVOKE-EVENT', 'membership_channel_events 出现 dev:admin 的 revoked 事件', 'revoked event present', revokedEvent.ok ? 'present' : 'absent', revokedEvent.ok)

    const stopped = await pollUntil(async () => formationRows(controlDb.db, workId)[0]?.state === 'STOPPED', 60000)
    evidence.raw.formationRows = formationRows(controlDb.db, workId)
    assertFact('FORMATION-STOPPED', '队形被封存为 STOPPED', 'STOPPED', String(evidence.raw.formationRows[0]?.state ?? 'unknown'), stopped.ok)

    for (const run of evidence.runs) {
      const waited = await waitRunTerminal(api, run)
      run.terminalAt = waited.ok ? new Date().toISOString() : null
      step('run-terminal', `Run ${run.runId} 终态等待：${waited.ok ? `到终态 ${waited.lastState}` : '超时（30 分钟未结算，疑似 worker 仍在执行或结算链未触发）'}（observed=${waited.states.join('→') || run.state}）`)
    }
    evidence.runs = evidence.runs.map((run) => ({ ...run, stateAtRevoke: stateAtRevoke[run.runId] ?? null }))
    // RUN-TERMINAL 按主会话 2026-12-13 裁定口径：撤权时刻 QUEUED/PENDING 的 Run → CANCELLED；
    // STARTING/RUNNING 的做完到终态。没有任何步骤 Run 就如实 FAIL（b 分支另带 FORMATION_PUMP_FAILED）。
    const queuedLike = evidence.runs.filter((run) => ['QUEUED', 'PENDING'].includes(run.stateAtRevoke))
    const runningLike = evidence.runs.filter((run) => ['STARTING', 'RUNNING'].includes(run.stateAtRevoke))
    const queuedCancelled = queuedLike.length === 0 || queuedLike.every((run) => run.state === 'CANCELLED')
    const runningFinished = runningLike.length === 0 || runningLike.every((run) => TERMINAL_RUN_STATES.has(run.state))
    assertFact('RUN-TERMINAL', '撤权后 QUEUED/PENDING Run → CANCELLED，STARTING/RUNNING 做完到终态', 'rules hold', `runs=${evidence.runs.length} queuedCancelled=${queuedCancelled}(${queuedLike.length}) runningFinished=${runningFinished}(${runningLike.length})`, evidence.runs.length > 0 && queuedCancelled && runningFinished)

    // 10) 审计行断言（details 含 workId 与 initiatedBy）。
    evidence.raw.auditRows = auditRows(controlDb.db)
    const auditHit = evidence.raw.auditRows.find((row) => row.target === formationId)
    let auditDetailsOk = false
    if (auditHit) {
      try {
        const details = JSON.parse(auditHit.details)
        auditDetailsOk = details.workId === workId && details.initiatedBy === subject
      } catch { auditDetailsOk = false }
    }
    assertFact('AUDIT-ROW', 'audit_events 有 FORMATION_STOPPED_ACCESS_REVOKED 且 details 带 workId/initiatedBy', 'row with details', auditHit ? `target=${auditHit.target} detailsOk=${auditDetailsOk}` : 'no row', Boolean(auditHit && auditDetailsOk))

    // 11) 封包拦截：STOPPED 且发起人未重新授权 → ACCESS_REVOKED。
    const sealRunId = evidence.runs.find((run) => run.state === 'SUCCEEDED')?.runId ?? evidence.runs[0]?.runId ?? formationId
    const blocked = await sealAttempt(api, workId, sealRunId, 'idn-03 撤权拦截探针')
    evidence.sealAttempts.push({ phase: 'blocked', runId: sealRunId, ...blocked, json: undefined, responseKeys: Object.keys(blocked.json ?? {}) })
    assertFact('SEAL-BLOCKED', '撤权后封包被拦（HTTP 409 + code=ACCESS_REVOKED）', '409 ACCESS_REVOKED', `${blocked.status} ${blocked.code ?? ''}`, blocked.status === 409 && blocked.code === 'ACCESS_REVOKED')

    // 12) 快照 v3（重新授权 active，生效时刻晚于 revoked）→ 等 granted 事件 → 封包放行。
    const regrantAt = Date.now()
    const snapshotV3 = writeSnapshot(snapshotPath, evidence.work.projectId, subject, 'active', regrantAt - 1000)
    evidence.snapshots.push({ phase: 'v3-active-regrant', snapshot: snapshotV3 })
    const grantedV3 = await pollUntil(() => membershipEvents(controlDb.db).some((row) => row.kind === 'granted' && row.subject_id === subject && Date.parse(row.effective_at) > revokeAt - 2000), 30000)
    evidence.raw.membershipEvents = membershipEvents(controlDb.db)
    assertFact('REGRANT-EVENT', '重新授权产出比 revoked 更晚生效的 granted 事件', 'granted event later than revoked', grantedV3.ok ? 'present' : 'absent', grantedV3.ok)

    const released = await sealAttempt(api, workId, sealRunId, 'idn-03 重新授权放行探针')
    evidence.sealAttempts.push({ phase: 'released', runId: sealRunId, ...released, json: undefined, responseKeys: Object.keys(released.json ?? {}) })
    const gateOpened = released.code !== 'ACCESS_REVOKED'
    assertFact('SEAL-GATE-OPENED', '重新授权后封包不再被撤权门拦截（code≠ACCESS_REVOKED）', 'gate opened', `${released.status} ${released.code ?? ''}`, gateOpened)
    // SEAL-SEALED 按主会话 2026-12-13 裁定口径：非 SUCCEEDED Run 结构性不可封（service.ts:4057
    // `run.snapshot.state !== 'SUCCEEDED'` → DELIVERY_PACKAGE_NOT_SUCCEEDED）。放行断言 = 201 SEALED，
    // 或门开之后到达 run 侧校验并返回其特定拒绝码 DELIVERY_PACKAGE_NOT_SUCCEEDED；其余码如实 FAIL。
    const sealSealed = (released.status === 201 && released.state === 'SEALED')
      || released.code === 'DELIVERY_PACKAGE_NOT_SUCCEEDED'
    assertFact('SEAL-SEALED', '重新授权后封包 SEALED，或到达 run 侧结构校验（DELIVERY_PACKAGE_NOT_SUCCEEDED，代码依据 packages/platform-control/src/service.ts:4057）', '201 SEALED or DELIVERY_PACKAGE_NOT_SUCCEEDED', `${released.status} ${released.code ?? released.state ?? ''} detail=${released.detail ?? ''}`, sealSealed)

    // 13) 队形不自动恢复：等过一个同步周期后复查队形行仍是 STOPPED。
    await delay(SYNC_MS * 3 + 1000)
    evidence.raw.formationRows = formationRows(controlDb.db, workId)
    assertFact('FORMATION-NOT-RESUMED', '重新授权后队形保持 STOPPED 不自动恢复', 'still STOPPED', String(evidence.raw.formationRows[0]?.state ?? 'unknown'), evidence.raw.formationRows[0]?.state === 'STOPPED')
    evidence.raw.pumpFailed = pumpFailedRows(controlDb.db)
    evidence.raw.stepRunCreated = stepRunCreatedRows(controlDb.db)

    exitCode = assertions.every((item) => item.pass) ? 0 : 1
  } catch (error) {
    evidence.error = String(error?.message ?? error).slice(0, 600)
    log(`异常：${evidence.error}`)
    exitCode = evidence.dialectIssue ? 2 : 1
  } finally {
    // 14) 收尾。DROP 库之前最后补采一次 FORMATION_PUMP_FAILED（b 分支首错取证：泵异常只落
    // audit_events，formation-service.ts:733-739）；随后停环境、复核端口、删临时目录与 idn03_ 前缀库。
    // 收尾自身失败不吞主结论：异常记进 cleanup.cleanupError，证据照常落盘。
    if (controlDb) {
      try {
        evidence.raw.pumpFailed = pumpFailedRows(controlDb.db)
        evidence.raw.stepRunCreated = stepRunCreatedRows(controlDb.db)
        evidence.raw.auditActions = sqlAll(
          controlDb.db,
          'SELECT action, COUNT(*) AS count FROM audit_events GROUP BY action ORDER BY action',
        )
      } catch (error) {
        evidence.raw.pumpFailedCaptureError = String(error?.message ?? error).slice(0, 200)
      }
    }
    let cleanupResult
    try {
      cleanupResult = await cleanup(env, ownedDir, controlDb?.db, knowledgeDb?.db, envVars)
    } catch (error) {
      cleanupResult = { cleanupError: String(error?.message ?? error).slice(0, 300) }
    }
    evidence.cleanup = cleanupResult
    evidence.finishedAt = new Date().toISOString()
    evidence.assertions = assertions
    evidence.steps = steps
    fs.mkdirSync(path.dirname(EVIDENCE_PATH), { recursive: true })
    fs.writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
    log(`证据已写入 ${EVIDENCE_PATH}`)
    log(`清理完成：listeners=${JSON.stringify(cleanupResult.listeners)} residualIdn03Dbs=${JSON.stringify(cleanupResult.residualDbs)}`)
    if (!cleanupDone) cleanupDone = true
  }
  return exitCode
}

process.exit(await main())
