// TRN-05 隔离环境编排：复用 scripts/lib/run-live/env.mjs 的拉起/重启/停止，本模块只补两件事。
// 1) 队形执行开关：workbench-deployment.cjs 生成的部署不含 config.formation，控制面按默认关闭装配
//    （bootstrap.ts: setFormationEnabled(config.formation?.enabled === true)）。这里在首次健康通过后
//    就地补写临时 deployment.json 的 formation.enabled=true 并重启控制面（同一 store，进程按端口终止）。
// 2) 收尾确认：停止环境后用 netstat 复核 4310/3197 不再 LISTENING，把结果返回给入口写入摘要。
// 数据边界：全程只用 mkdtemp 出来的系统临时目录；凭据只存在于临时文件与服务进程环境，不打印。
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import {
  prepareEnvironment,
  removeRootDirBestEffort,
  restartControlPlane,
  stopEnvironment,
} from '../run-live/env.mjs'
import { countTrn05Databases, createControlScratchDb, createKnowledgeScratchDb, dropControlScratchDb } from './pg-scratch.mjs'

const NETSTAT_TIMEOUT_MS = 15000

// 契约：解析 netstat -ano 输出，返回监听任一给定端口的 { 端口: [PID] }（无监听则键缺省）。
function listeningByPort(ports) {
  const output = execFileSync('netstat', ['-ano'], {
    encoding: 'utf8',
    timeout: NETSTAT_TIMEOUT_MS,
    windowsHide: true,
  })
  const found = {}
  for (const line of output.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 5 || parts[0] !== 'TCP' || parts[3] !== 'LISTENING') {
      continue
    }
    for (const port of ports) {
      if (parts[1].endsWith(`:${port}`)) {
        found[port] = [...(found[port] ?? []), parts[4]]
      }
    }
  }
  return found
}

// 契约：读临时 deployment.json，把 config.formation.enabled 置 true 后写回（只动这一个键）。
// 文件不存在或 config 缺失时按结构补齐；任何读写失败都抛错，由调用方决定终止本轮。
function enableFormationInDeployment(deploymentJsonPath) {
  const deployment = JSON.parse(fs.readFileSync(deploymentJsonPath, 'utf8'))
  deployment.config = { ...(deployment.config ?? {}), formation: { ...(deployment.config?.formation ?? {}), enabled: true } }
  fs.writeFileSync(deploymentJsonPath, `${JSON.stringify(deployment, null, 2)}\n`, 'utf8')
}

// 契约：拉起隔离环境并确保队形执行开启。流程：建一次性 PG 控制库（部署装配按产品口径只认 PG，
// 见 bootstrap.ts CONTROL_STORE_PG_REQUIRED）与一次性知识快照库（控制面把 EC_CLINICAL_PG_URL 同时
// 当知识库回退，见 bootstrap.ts resolveKnowledgePgUrl）→ 连接串分别写进本进程 EC_CLINICAL_PG_URL 与
// KNOWLEDGE_PG_URL（env.mjs 的 spawnService 以 process.env 展开注入服务子进程，连接串都不打印）→
// prepareEnvironment（端口检查、部署生成、临时凭据、双服务健康、默认发布指针）→ 补 formation.enabled →
// restartControlPlane → 二次健康。返回环境句柄（含 scratchDb/scratchKnowledgeDb 库名）；任一步失败：
// 停环境、删两个临时库、清掉本进程的两个环境变量后抛错。
export async function prepareFormationEnvironment(options = {}) {
  const scratch = await createControlScratchDb()
  process.env.EC_CLINICAL_PG_URL = scratch.dbUrl
  const knowledge = await createKnowledgeScratchDb()
  process.env.KNOWLEDGE_PG_URL = knowledge.dbUrl
  // 探针同一时刻只有一个控制面进程，但 formation.enabled 补丁要求重启控制面；PG 写者租约
  // （PLT-02/NFR-03）默认开启会让被杀进程的租约残留到 TTL 才放行重启，探针显式关闭
  // （pg-platform-store.ts: EC_CLINICAL_PG_WRITER_LEASE=off）。
  process.env.EC_CLINICAL_PG_WRITER_LEASE = 'off'
  let env = null
  try {
    env = await prepareEnvironment(options)
    enableFormationInDeployment(env.deploymentJsonPath)
    await restartControlPlane(env)
    return { ...env, scratchDb: scratch.db, scratchKnowledgeDb: knowledge.db }
  } catch (error) {
    if (env) {
      await stopEnvironment(env)
      if (options.keep !== true) {
        removeRootDirBestEffort(env.rootDir)
      }
    }
    dropControlScratchDb(scratch.db)
    dropControlScratchDb(knowledge.db)
    delete process.env.EC_CLINICAL_PG_URL
    delete process.env.KNOWLEDGE_PG_URL
    throw error
  }
}

// 契约：按端口停止环境（幂等）、删两个一次性 PG 库并用 netstat 复核 4310/3197 已无监听；
// 删除临时根目录遵循 env.mjs 的护栏（仅在系统临时目录下且前缀匹配才删）。
// 返回 { stopped, removed, listeners, scratchDropped, trn05Residual }（连接串不出现）。
export async function releaseFormationEnvironment(env, options = {}) {
  await stopEnvironment(env)
  const listeners = listeningByPort([env.ports.knowledge, env.ports.control])
  const removed = options.keep === true ? false : removeRootDirBestEffort(env.rootDir)
  dropControlScratchDb(env.scratchDb)
  dropControlScratchDb(env.scratchKnowledgeDb)
  delete process.env.EC_CLINICAL_PG_URL
  delete process.env.KNOWLEDGE_PG_URL
  let trn05Residual = null
  try {
    trn05Residual = countTrn05Databases()
  } catch {
    trn05Residual = null
  }
  return { stopped: true, removed, listeners, scratchDropped: true, trn05Residual }
}

// 契约：netstat 复核给定端口无监听；有监听时返回 PID 列表供入口提示手动处理。
export function confirmPortsReleased(ports) {
  return listeningByPort(ports)
}
