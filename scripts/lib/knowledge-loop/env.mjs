// 知识回路验收的环境门与预算：PG 连接串门（绝不回落 5432/SQLite）、隔离环境复用
// scripts/lib/run-live/env.mjs（知识权威 4310 + 控制面 3197）、调用/时钟预算。
// 数据边界：PG 连接串只从进程环境读取并透传给服务子进程，不打印、不写入报告；
// 本模块不创建数据库、不套 schema——预套好 schema 的连接串由外部 PG 包装器注入。
import { readFileSync } from 'node:fs'

// 允许的 PG host 白名单：隔离环境固定回环（scripts/lib/isolated-pg-env.cjs 的 RUNNER_HOST）。
const PG_ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost'])

// 内部：解析连接串为 { host, port, database }；缺省端口按 libpq 默认视为 5432。只回传 host:port
// 与库名，完整 URL 不进任何违规描述；解析失败写入违规项并返回 null。
function parsePgTarget(name, rawUrl, violations) {
  try {
    const parsed = new URL(rawUrl)
    return {
      host: parsed.hostname,
      port: parsed.port === '' ? '5432' : parsed.port,
      database: parsed.pathname.replace(/^\//, ''),
    }
  } catch {
    violations.push(`${name} 不是可解析的 PG 连接串`)
    return null
  }
}

// 内部：硬门逐项核对 host 与端口，违规项只描述 host:port 与库名。
function checkPgTarget(name, target, violations) {
  const label = `${name} host:port ${target.host}:${target.port} 库名 ${target.database}`
  if (!PG_ALLOWED_HOSTS.has(target.host)) {
    violations.push(`${label}：host 不在 127.0.0.1/localhost 白名单`)
  }
  if (target.port === '5432') {
    violations.push(`${label}：端口为 5432（禁用默认端口）`)
  }
  if (process.env.EC_TEST_PG_RUN) {
    const pgPort = process.env.PGPORT
    if (!pgPort) {
      violations.push(`${label}：EC_TEST_PG_RUN 在场但 PGPORT 缺失，端口无从核对`)
    } else if (Number(target.port) !== Number(pgPort)) {
      violations.push(`${label}：端口不等于 PGPORT ${pgPort}`)
    }
  }
}

// 契约：缺一即抛 KNOWLEDGE_LOOP_PG_REQUIRED；两个连接串都必须来自注入环境，绝不构造默认
// localhost:5432 或 SQLite 回落。硬门（违规即抛 KNOWLEDGE_LOOP_PG_UNSAFE，只报 host:port 与
// 库名、不回显完整 URL）：host 仅 127.0.0.1/localhost；端口不得为 5432；EC_TEST_PG_RUN 在场时
// 两条连接串端口必须等于 PGPORT；process.env.DATABASE_URL 在场且 host:port 与 EC_CLINICAL_PG_URL
// 不一致同样拒绝。返回只含两个连接串的封闭对象，供服务子进程透传。
export function requireKnowledgePgEnv(envSource = process.env) {
  const controlPgUrl = envSource.EC_CLINICAL_PG_URL
  const knowledgePgUrl = envSource.KNOWLEDGE_PG_URL
  if (!controlPgUrl || !knowledgePgUrl) {
    throw new Error(
      'KNOWLEDGE_LOOP_PG_REQUIRED: 缺少 PG 连接串环境变量 EC_CLINICAL_PG_URL 与 KNOWLEDGE_PG_URL'
        + '（由外部 PG 只读包装器注入，缺省不回落 5432 或 SQLite）',
    )
  }
  const violations = []
  const controlTarget = parsePgTarget('EC_CLINICAL_PG_URL', controlPgUrl, violations)
  if (controlTarget !== null) {
    checkPgTarget('EC_CLINICAL_PG_URL', controlTarget, violations)
  }
  const knowledgeTarget = parsePgTarget('KNOWLEDGE_PG_URL', knowledgePgUrl, violations)
  if (knowledgeTarget !== null) {
    checkPgTarget('KNOWLEDGE_PG_URL', knowledgeTarget, violations)
  }
  const databaseUrl = process.env.DATABASE_URL
  if (databaseUrl && controlTarget !== null) {
    const databaseTarget = parsePgTarget('DATABASE_URL', databaseUrl, violations)
    if (databaseTarget !== null
      && (databaseTarget.host !== controlTarget.host || databaseTarget.port !== controlTarget.port)) {
      violations.push(
        `DATABASE_URL host:port ${databaseTarget.host}:${databaseTarget.port}`
          + ` 与 EC_CLINICAL_PG_URL host:port ${controlTarget.host}:${controlTarget.port} 不一致`,
      )
    }
  }
  if (violations.length > 0) {
    throw new Error(
      'KNOWLEDGE_LOOP_PG_UNSAFE: PG 连接串未过安全门（只报 host:port 与库名，不回显完整 URL）：\n- '
        + violations.join('\n- '),
    )
  }
  return { controlPgUrl, knowledgePgUrl }
}

// 契约：在隔离环境准备之前断言 PG 门成立，随后完全复用 run-live 的 prepareEnvironment
// （部署生成、临时凭据、双服务拉起、健康等待、默认发布指针）。连接串经 process.env 透传给
// 控制面与知识权威子进程（知识权威缺 PG 即 AUTHORITY_STORE_PG_REQUIRED 拒启，控制面缺 URL
// 会回落 SQLite storePath——本门保证了这一回落不可能发生）。控制面无进展熔断上限按 W5
// 预算显式注入（400 步 / 45 分钟 / 工件停滞 15 分钟，与 createBudget 默认对齐）。
export async function prepareLoopEnvironment(options = {}) {
  const pg = requireKnowledgePgEnv(options.envSource)
  const { prepareEnvironment, CONTROL_NO_PROGRESS_ENV } = await import('../run-live/env.mjs')
  const env = await prepareEnvironment({
    ...options,
    controlExtraEnv: { ...CONTROL_NO_PROGRESS_ENV, ...options.controlExtraEnv },
    log: options.log ?? (() => {}),
  })
  env.pg = pg
  return env
}

// 契约：读取临时凭据文件内容（仅供知识权威 HTTP 调用注入 Authorization 头），不打印、不进报告。
export function readLoopCredential(env) {
  return readFileSync(env.credentialFile, 'utf8').trim()
}

// 契约：调用与时钟预算。动作调用（建项目/发起运行/知识 HTTP 等业务动作）计入 maxCalls；
// 运行状态轮询不计入动作预算、只受时钟预算约束。超预算抛 KNOWLEDGE_LOOP_BUDGET_EXCEEDED。
export function createBudget({ maxCalls = 60, deadlineMs = 2700000, log = () => {} } = {}) {
  const startedAt = Date.now()
  const deadline = startedAt + deadlineMs
  let actionCalls = 0
  return {
    maxCalls,
    deadlineMs,
    startedAt,
    remainingMs() {
      return deadline - Date.now()
    },
    actionCallCount() {
      return actionCalls
    },
    // 契约：登记一次动作调用并核对双预算；what 只用于日志与异常消息（不含业务数据）。
    consumeAction(what) {
      actionCalls += 1
      if (actionCalls > maxCalls) {
        throw new Error(`KNOWLEDGE_LOOP_BUDGET_EXCEEDED: 动作调用超出预算 ${maxCalls}（第 ${actionCalls} 次：${what}）`)
      }
      if (this.remainingMs() <= 0) {
        throw new Error(`KNOWLEDGE_LOOP_BUDGET_EXCEEDED: 时钟预算 ${deadlineMs}ms 已用尽（第 ${actionCalls} 次动作：${what}）`)
      }
      log(`[budget] 动作 ${actionCalls}/${maxCalls}：${what}`)
      return actionCalls
    },
  }
}

// 契约：等待谓词成立的轮询超时取「剩余时钟预算」与「单步轮询上限」的较小者；预算耗尽抛错。
export function pollTimeoutMs(budget, stepCapMs) {
  const remaining = budget.remainingMs()
  if (remaining <= 0) {
    throw new Error('KNOWLEDGE_LOOP_BUDGET_EXCEEDED: 时钟预算已用尽，无法继续轮询')
  }
  return Math.min(remaining, stepCapMs)
}
