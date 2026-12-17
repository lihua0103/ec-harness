#!/usr/bin/env node
// ENT-07 演练：真实 PG 临时库上起控制面（3298），把计量代理 NDJSON 导入一个 Work，
// 验证对账三态（等额 RECONCILED / 不等额 DISCREPANCY / 缺来源 UNKNOWN），再把 SIEM
// 连接器指向本机回环收集器做导出。全部结果落 evidence/s6/ent-07-usage-siem-<日期>[-<tag>]/。
// 环境编排照 scripts/lib/trn-05-real/ 的现成办法（端口不落 4310/3197，见 lib/ent-07-drill/）；
// 导入用 scripts/llm-metering-import.mjs（显式 --work）；SIEM 段被连接器台账列面拒绝时如实记
// BLOCKED（退出码 0），其他失败才退出码 1。凭据与连接串只进子进程环境变量，不打印、不入报告。
// 用法：node scripts/ent-07-usage-siem-drill.mjs [--keep] [--skip-siem] [--tag <名>]
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bindApi, createRequest, describeKeys } from './lib/run-live/api.mjs'
import {
  assertPortsFree,
  findListeningPids,
  generateCredential,
  startControlPlane,
  startKnowledgeService,
  stopService,
  waitForPortRelease,
  writeCredentialFile,
} from './lib/ent-07-drill/control-plane.mjs'
import { createEnt07ControlDb, createEnt07KnowledgeDb, dropEnt07Db, listEnt07dDatabases } from './lib/ent-07-drill/pg-scratch.mjs'
import { startCollector } from './lib/ent-07-drill/collector.mjs'
import { runReconcileCases } from './lib/ent-07-drill/reconcile-cases.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT_CONTROL = 3298
const CONTROL_BASE_URL = `http://127.0.0.1:${PORT_CONTROL}`
const NDJSON_PATH = path.join(REPO, 'evidence', 's6', 'llm-metering-proxy-selftest-20261213.ndjson')
const DEPLOYMENT_TIMEOUT_MS = 240_000
const COMMAND_TIMEOUT_MS = 120_000
// 连接器台账已知缺口（kind/approved_targets 列缺失，另一工单在补列）：这些码按 BLOCKED 记，
// 不算脚本失败；列面 SQL 报错同样按 BLOCKED 记。
const BLOCKED_CODES = new Set([
  'INTEGRATION_CONNECTOR_STORE_UNAVAILABLE',
  'INTEGRATION_CONNECTOR_INVALID',
  'INTEGRATION_CONNECTOR_NOT_FOUND',
  'INTEGRATION_TARGET_NOT_APPROVED',
])

// 契约：readOption('--name') 取紧随其后的参数值；布尔开关用 hasFlag。
const args = process.argv.slice(2)
const readOption = (name) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] ? args[index + 1] : undefined
}
const hasFlag = (name) => args.includes(name)
const keep = hasFlag('--keep')
const skipSiem = hasFlag('--skip-siem')
const tag = readOption('--tag')

const dateStamp = new Date().toISOString().slice(0, 10).replaceAll('-', '')
const evidenceDir = path.join(REPO, 'evidence', 's6', `ent-07-usage-siem-${dateStamp}${tag ? `-${tag}` : ''}`)
fs.mkdirSync(evidenceDir, { recursive: true })
const logDir = path.join(evidenceDir, 'logs')
fs.mkdirSync(logDir, { recursive: true })

const request = async (method, requestPath, body) => {
  const init = { method, headers: body === undefined ? {} : { 'content-type': 'application/json' } }
  if (body !== undefined) init.body = JSON.stringify(body)
  const response = await fetch(`${CONTROL_BASE_URL}${requestPath}`, init)
  let json = null
  try {
    json = await response.json()
  } catch {
    json = null
  }
  return { status: response.status, json }
}
const api = bindApi(request)

const summary = {
  generatedAt: new Date().toISOString(),
  script: 'scripts/ent-07-usage-siem-drill.mjs',
  controlPort: PORT_CONTROL,
  flags: { keep, skipSiem, tag: tag ?? null },
  phases: { env: null, import: null, reconcile: null, siem: null },
  verdict: 'FAIL',
  blockedReasons: [],
  cleanup: null,
}
const writeSummary = () => {
  fs.writeFileSync(path.join(evidenceDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
}
const fail = (message) => {
  console.error(message)
  writeSummary()
  process.exit(1)
}

// 契约：挑一个当前无监听的知识权威服务端口（3320..3369 里找，不碰固定端口清单）。
function pickKnowledgePort() {
  for (const port of [...Array(50).keys()].map((offset) => 3320 + offset)) {
    if (findListeningPids(port).length === 0) return port
  }
  throw new Error('3320..3369 里找不到空闲端口给知识权威服务')
}

// 契约：从 /api/apps 选演练应用：优先 ec.dvp，没有就取第一个条目（trn-05 work-setup 同口径）；
// 版本取 appVersion/activeVersion 等第一个非空字段。返回 { appId, appVersion } 或抛错。
function pickApp(apps) {
  const app = apps.find((item) => item?.appId === 'ec.dvp') ?? apps[0]
  const appId = app?.appId ?? app?.id ?? null
  const appVersion = app?.appVersion ?? app?.activeVersion ?? app?.defaultVersion ?? app?.latestVersion
    ?? app?.version ?? (Array.isArray(app?.versions) ? (typeof app.versions[0] === 'string' ? app.versions[0] : app.versions[0]?.version) : null)
  if (!appId || !appVersion) {
    throw new Error(`无法从 /api/apps 判定应用与版本（键名：${describeKeys(app)}）`)
  }
  return { appId, appVersion }
}

// 契约：建演练 Work：建项目 → 登记工作空间（临时目录）→ 建工单（trn-05 work-setup 同口径，
// 不带夹具）。任一步非 2xx 或缺 id 即抛错，错误消息只含键名与状态码。
async function createWork(defaultRelease, rootDir) {
  const projectResp = await api.createProject({ name: 'ENT-07 用量与 SIEM 演练项目' })
  const projectId = projectResp.json?.projectId ?? projectResp.json?.id ?? null
  if (!projectId) throw new Error(`创建项目失败 HTTP ${projectResp.status}（键名：${describeKeys(projectResp.json)}）`)
  const workspaceDirectory = path.join(rootDir, 'workspace')
  fs.mkdirSync(workspaceDirectory, { recursive: true })
  const workspaceResp = await api.registerWorkspace(projectId, { name: 'ENT-07 演练工作目录', directory: workspaceDirectory })
  const workspaceId = workspaceResp.json?.workspaceId ?? workspaceResp.json?.id ?? null
  if (!workspaceId) throw new Error(`登记工作空间失败 HTTP ${workspaceResp.status}（键名：${describeKeys(workspaceResp.json)}）`)
  const workResp = await api.createWork({
    projectId,
    workspaceId,
    appId: defaultRelease.appId,
    appVersion: defaultRelease.appVersion,
    title: 'ENT-07 用量与 SIEM 演练工单',
    goal: '合成演练目标：把计量代理 NDJSON 用量导入本工单并验证对账三态与 SIEM 导出，全部为合成数据。',
  })
  const workId = workResp.json?.workId ?? workResp.json?.id ?? null
  if (!workId) throw new Error(`创建工作失败 HTTP ${workResp.status}（键名：${describeKeys(workResp.json)}）`)
  return { projectId, workspaceId, workId }
}

const run = async () => {
  // ===== env 阶段：临时库 → 部署 → 知识权威服务 → 控制面 3298 → 默认发布指针 =====
  assertPortsFree([PORT_CONTROL])
  const knowledgePort = pickKnowledgePort()
  const controlDb = (await createEnt07ControlDb()).db
  const knowledgeDb = (await createEnt07KnowledgeDb()).db
  const controlDbUrl = `postgresql://postgres:123456@localhost:5432/${controlDb}`
  const knowledgeDbUrl = `postgresql://postgres:123456@localhost:5432/${knowledgeDb}`
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ent07-'))
  const deploymentDir = path.join(rootDir, 'deployment')
  let knowledgeChild = null
  let controlChild = null
  let collector = null
  try {
    execFileSync(process.execPath, [
      path.join(REPO, 'scripts', 'workbench-deployment.cjs'),
      '--managed', '--development-double',
      '--out', deploymentDir,
      '--worker-home', '.runtime/worker-home',
      '--knowledge-http-port', String(knowledgePort),
    ], { cwd: REPO, encoding: 'utf8', timeout: DEPLOYMENT_TIMEOUT_MS, windowsHide: true })
    const credential = generateCredential()
    writeCredentialFile(rootDir, credential)
    const knowledge = startKnowledgeService({
      configPath: path.join(deploymentDir, 'knowledge-service.json'),
      token: credential,
      logDir,
    })
    knowledgeChild = knowledge.child
    await knowledge.waitReady()
    const control = startControlPlane({
      port: PORT_CONTROL,
      deploymentJsonPath: path.join(deploymentDir, 'deployment.json'),
      storePath: path.join(rootDir, 'control-3298.sqlite'),
      homeDir: rootDir,
      controlDbUrl,
      knowledgeDbUrl,
      knowledgeToken: credential,
      logDir,
    })
    controlChild = control.child
    await control.waitReady()
    const appsResp = await api.listApps()
    if (appsResp.status >= 300) throw new Error(`查询应用列表失败 HTTP ${appsResp.status}`)
    const defaultRelease = pickApp(Array.isArray(appsResp.json) ? appsResp.json : (appsResp.json?.items ?? []))
    const releaseResp = await api.setDefaultRelease(defaultRelease.appId, defaultRelease.appVersion)
    if (releaseResp.status >= 300) throw new Error(`设置默认发布指针失败 HTTP ${releaseResp.status}（键名：${describeKeys(releaseResp.json)}）`)
    summary.phases.env = {
      ok: true,
      controlDb,
      knowledgeDb,
      knowledgePort,
      defaultRelease,
      evidence: { deploymentDir, rootDir },
    }
    writeSummary()
    console.log(`[env] ok control=3298 knowledge=${knowledgePort} app=${defaultRelease.appId}@${defaultRelease.appVersion}`)

    // ===== import 阶段：建 Work → 导入计量 NDJSON → 台账读回 =====
    const { workId } = await createWork(defaultRelease, rootDir)
    const importRun = spawnSync(process.execPath, [
      path.join(REPO, 'scripts', 'llm-metering-import.mjs'),
      '--ndjson', NDJSON_PATH,
      '--base-url', CONTROL_BASE_URL,
      '--work', workId,
      '--out', path.join(evidenceDir, 'import-summary.json'),
    ], { cwd: REPO, encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, windowsHide: true })
    let importSummary = null
    const stdoutLines = (importRun.stdout ?? '').split('\n').filter((line) => line.trim().length > 0)
    if (stdoutLines.length > 0) {
      try {
        importSummary = JSON.parse(stdoutLines[stdoutLines.length - 1])
      } catch {
        importSummary = null
      }
    }
    const ledger = await request('GET', `/api/usage/works/${encodeURIComponent(workId)}`)
    const importOk = importRun.status === 0 && importSummary?.counts?.inserted >= 1 && ledger.status === 200
    summary.phases.import = {
      ok: importOk,
      workId,
      importExitCode: importRun.status,
      counts: importSummary?.counts ?? null,
      ledgerReadBack: ledger.status === 200
        ? { status: ledger.json?.status, reportCount: ledger.json?.reportCount, totals: ledger.json?.totals }
        : { httpStatus: ledger.status, body: ledger.json },
      stderrTail: (importRun.stderr ?? '').split('\n').slice(-5).join('\n'),
    }
    writeSummary()
    if (!importOk) throw new Error(`import 阶段失败：exit=${importRun.status} stderr=${(importRun.stderr ?? '').slice(-400)}`)
    console.log(`[import] ok work=${workId} inserted=${importSummary.counts.inserted} ledger=${ledger.json?.status} totals=${JSON.stringify(ledger.json?.totals)}`)

    // ===== reconcile 阶段：三态用例 =====
    const reconcile = await runReconcileCases({ request, workId })
    fs.writeFileSync(path.join(evidenceDir, 'reconcile-cases.json'), `${JSON.stringify({ workId, ...reconcile }, null, 2)}\n`, 'utf8')
    summary.phases.reconcile = {
      ok: reconcile.allMatched,
      cases: reconcile.cases.map(({ name, expectedStatus, actualStatus, httpStatus, matched }) => ({ name, expectedStatus, actualStatus, httpStatus, matched })),
    }
    writeSummary()
    for (const item of reconcile.cases) {
      console.log(`[reconcile] ${item.name} expected=${item.expectedStatus} actual=${item.actualStatus} matched=${item.matched}`)
    }
    if (!reconcile.allMatched) throw new Error('reconcile 阶段有三态与期望不符（详见 reconcile-cases.json）')

    // ===== siem 阶段：回环收集器 → 登记连接器 → 导出 =====
    if (!skipSiem) {
      collector = await startCollector()
      const target = collector.url
      const connectorDescriptor = {
        id: 'connector.ent07-siem-drill',
        kind: 'siem',
        direction: 'outbound',
        purpose: 'ENT-07 演练：把审计事件推送至本机回环收集器',
        dataBoundary: '仅审计元数据，不含报告原文',
        idempotencyKey: 'audit-event-id',
        schemaVersion: 1,
        externalConfirmation: 'receipt',
        compensation: '对端按幂等键去重，误推事件由演练收尾丢弃',
        approvedTargets: [target],
        clinicalWriteApproved: false,
      }
      const registered = await request('POST', '/api/integration/connectors', connectorDescriptor)
      const exported = await request('POST', '/api/integration/siem/export', { connectorId: connectorDescriptor.id, target })
      const exportCode = exported.json?.code ?? null
      const exportMessage = exported.json?.message ?? exported.json?.error ?? null
      const blocked = (registered.status >= 300 || exported.status >= 300)
        && (BLOCKED_CODES.has(registered.json?.code) || BLOCKED_CODES.has(exportCode)
          || /column|relation|不存在/i.test(String(exportMessage ?? '')))
      let siemResult = null
      if (exported.status === 200) {
        siemResult = exported.json
        fs.writeFileSync(path.join(evidenceDir, 'siem-events.ndjson'), collector.lines.length > 0 ? `${collector.lines.join('\n')}\n` : '', 'utf8')
      }
      summary.phases.siem = {
        ok: exported.status === 200,
        blocked,
        target,
        register: { httpStatus: registered.status, body: registered.json },
        export: { httpStatus: exported.status, code: exportCode, message: exportMessage, body: exported.json },
        collectorLines: collector.lines.length,
        firstLine: collector.lines[0] ?? null,
        result: siemResult,
      }
      if (blocked) {
        summary.blockedReasons.push(
          `SIEM 段被拒绝：register HTTP ${registered.status} ${registered.json?.code ?? ''}；export HTTP ${exported.status} ${exportCode ?? ''} ${exportMessage ?? ''}。连接器台账缺 kind/approved_targets 列，补列后重跑本脚本即可过。`,
        )
      }
      summary.phases.siem.verdict = exported.status === 200 ? 'PASS' : (blocked ? 'BLOCKED' : 'FAIL')
      writeSummary()
      console.log(`[siem] export HTTP ${exported.status}${exportCode ? ` code=${exportCode}` : ''} delivered=${exported.json?.delivered ?? '-'} collectorLines=${collector.lines.length}`)
    } else {
      summary.phases.siem = { ok: null, skipped: true }
      writeSummary()
      console.log('[siem] skipped (--skip-siem)')
    }

    // ===== 结论 =====
    const phases = summary.phases
    const hardFail = phases.env?.ok !== true || phases.import?.ok !== true || phases.reconcile?.ok !== true
      || (skipSiem ? false : phases.siem?.verdict === 'FAIL')
    summary.verdict = hardFail ? 'FAIL' : (skipSiem || phases.siem?.verdict === 'PASS' ? 'PASS' : 'BLOCKED')
  } finally {
    // ===== 清理：停服务、DROP 临时库、关收集器（--keep 才保留现场）=====
    if (keep) {
      summary.cleanup = {
        kept: true,
        controlDb,
        knowledgeDb,
        tmpRoot: rootDir,
        note: '--keep：控制面 3298 与知识权威服务仍在运行，临时库未删，诊断后手动收尾',
      }
    } else {
      const cleanupErrors = []
      await stopService(controlChild)
      await stopService(knowledgeChild)
      if (collector) await collector.close()
      for (const port of [PORT_CONTROL, summary.phases.env?.knowledgePort].filter((port) => typeof port === 'number')) {
        try {
          await waitForPortRelease(port)
        } catch (error) {
          cleanupErrors.push(`端口 ${port} 未释放：${error?.message}`)
        }
      }
      dropEnt07Db(controlDb)
      dropEnt07Db(knowledgeDb)
      let residual = null
      try {
        residual = listEnt07dDatabases()
      } catch {
        residual = null
      }
      try {
        fs.rmSync(rootDir, { recursive: true, force: true })
      } catch {
        cleanupErrors.push(`临时目录 ${rootDir} 删除失败`)
      }
      const listeners3298 = findListeningPids(PORT_CONTROL)
      summary.cleanup = {
        kept: false,
        portsReleased: cleanupErrors.length === 0,
        listeners3298,
        ent07dResidual: residual,
        errors: cleanupErrors,
      }
      if (listeners3298.length > 0 || (Array.isArray(residual) && residual.length > 0)) {
        console.error(`[cleanup] 残留：3298 监听 PID=${listeners3298.join(',')} ent07d 残留库=${JSON.stringify(residual)}`)
      }
    }
    writeSummary()
    console.log(`[verdict] ${summary.verdict}${summary.blockedReasons.length > 0 ? `（${summary.blockedReasons.length} 条阻断）` : ''}`)
    console.log(`[evidence] ${evidenceDir}`)
    process.exit(summary.verdict === 'FAIL' ? 1 : 0)
  }
}

run().catch((error) => {
  fail(`演练失败：${error?.stack ?? error?.message ?? error}`)
})
