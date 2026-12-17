// TRN-05 摘要与自查：把一轮探针的全部事实装配成固定字段的 run-summary.json 并落盘。
// - modelSelections：以各 Run 记录的 model 快照（provider/model/selectionId）为准；
//   事件流里出现 model/selection 或 request/header 事件时一并记录（child-worker.ts:818-835 同名口径）。
// - usage：GET /api/usage/works/:workId 原始响应（不打码；字段是数值型合计，无凭据）。
//   事件流按 SDK 会话事件口径扫 usage/token/cost——已核实的 SDK 事件类型（start/next-step/
//   next-turn/end/canceled/model/selection/request/header/agent-inbox-spliced）没有用量字段，
//   worker 也不记 token 账（child-worker.ts 无用量采集）；扫不到就写 null 并注明原因。
// - 落盘前自查：拿 ZAI_CODING_CN_API_KEY 的值扫输出目录全部文本文件，命中即删该文件（键值本身
//   不出现在任何输出/日志/异常里）。
import fs from 'node:fs'
import path from 'node:path'
import { rawGetJson } from './artifacts-collect.mjs'

const EVENT_PAGE_LIMIT = 100
const EVENT_PAGE_MAX = 10
const SCAN_FILE_LIMIT_BYTES = 16 * 1024 * 1024

// 契约：翻页取一条 Run 的事件条目（上限 EVENT_PAGE_MAX 页），返回扁平 items 数组；查询失败返回 []。
async function runEventItems(api, runId) {
  const items = []
  for (let offset = 0; offset < EVENT_PAGE_MAX * EVENT_PAGE_LIMIT; offset += EVENT_PAGE_LIMIT) {
    let page = null
    try {
      const response = await api.getEvents(runId, offset, EVENT_PAGE_LIMIT)
      page = response.status >= 300 ? null : response.json
    } catch {
      page = null
    }
    if (!page) {
      break
    }
    const rows = Array.isArray(page.items) ? page.items : (Array.isArray(page) ? page : [])
    items.push(...rows)
    const total = typeof page.total === 'number' ? page.total : null
    if (rows.length < EVENT_PAGE_LIMIT || (total !== null && items.length >= total)) {
      break
    }
  }
  return items
}

// 契约：从 Run 记录（masked JSON）取模型路由标识；model 快照缺失返回 null。
export function modelSelectionOfRun(runJson, source = 'run.model') {
  const model = runJson?.model
  if (!model || typeof model.provider !== 'string' || typeof model.model !== 'string') {
    return null
  }
  return {
    provider: model.provider,
    model: model.model,
    selectionId: typeof model.selectionId === 'string' ? model.selectionId : null,
    source,
  }
}

// 契约：归并去重模型选择（provider+model+selectionId 相同视为一条，source 拼接）。
export function mergeModelSelections(selections) {
  const byKey = new Map()
  for (const item of selections) {
    if (!item) {
      continue
    }
    const key = `${item.provider}\u0000${item.model}\u0000${item.selectionId ?? ''}`
    const held = byKey.get(key)
    if (!held) {
      byKey.set(key, { ...item })
    } else if (!held.source.includes(item.source)) {
      held.source = `${held.source},${item.source}`
    }
  }
  return [...byKey.values()]
}

// 契约：扫一条 Run 的事件流：返回 { modelEvents, usageEvents }。modelEvents 收 model/selection 与
// request/header 事件里能读出的 provider/model；usageEvents 收事件类型/键名含 usage|token|cost 的
// 事件类型名（只记名字，不记正文）。
export async function scanRunEvents(api, runId) {
  const items = await runEventItems(api, runId)
  const modelEvents = []
  const usageEvents = new Set()
  for (const item of items) {
    const type = typeof item?.event?.type === 'string' ? item.event.type : (typeof item?.type === 'string' ? item.type : '')
    if (/usage|token|cost/i.test(type) || /usage|token|cost/i.test(JSON.stringify(item?.event ?? item ?? {}))) {
      usageEvents.add(type || '(未具名事件)')
    }
    if (type === 'model/selection') {
      const data = item?.event?.data ?? item?.data
      if (data && typeof data.provider === 'string' && typeof data.model === 'string') {
        modelEvents.push({ provider: data.provider, model: data.model, source: `event:model/selection@${runId}` })
      }
    }
    if (type === 'request/header') {
      const data = item?.event?.data ?? item?.data
      const config = data?.header?.config ?? data?.config
      if (config && typeof config.provider === 'string' && typeof config.model === 'string') {
        modelEvents.push({ provider: config.provider, model: config.model, source: `event:request/header@${runId}` })
      }
    }
  }
  return { modelEvents, usageEvents: [...usageEvents] }
}

// 契约：取工作用量原始响应；失败时返回 null 并写明原因。响应不加码（数值合计，无凭据字段）。
export async function usageForWork(baseUrl, workId) {
  try {
    const result = await rawGetJson(baseUrl, `/api/usage/works/${encodeURIComponent(workId)}`)
    if (result.status >= 300) {
      return { usage: null, reason: `GET /api/usage/works HTTP ${result.status}` }
    }
    return { usage: result.json, reason: null }
  } catch (error) {
    return { usage: null, reason: `用量查询失败：${error?.message ?? String(error)}` }
  }
}

// 契约：按键值扫输出目录全部文件（上限单文件 16MB），命中即删除该文件并返回被删路径清单；
// 键值本身不进任何消息。
export function scanAndPurgeSecret(outDir, secret) {
  const deleted = []
  if (!secret) {
    return deleted
  }
  const stack = [outDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.isFile()) {
        continue
      }
      let stat = null
      try {
        stat = fs.statSync(full)
      } catch {
        continue
      }
      if (stat.size > SCAN_FILE_LIMIT_BYTES) {
        continue
      }
      try {
        if (fs.readFileSync(full, 'utf8').includes(secret)) {
          fs.rmSync(full, { force: true })
          deleted.push(full)
        }
      } catch {
        // 二进制或不可读文件跳过
      }
    }
  }
  return deleted
}

// 契约：装配 run-summary.json 的固定字段并写入 roundDir/run-summary.json，返回落盘路径。
// 字段（简报口径）：arm / scenarioId / formationId（实际生效）/ workId / formation（GET 原始对象）/
// steps[]（stepId, roleId, runId, outcome, startedAt, endedAt）/ modelSelections / wallMs /
// artifacts[] / usage / env / outcome。附加：notes[]、formationAttempt、roundAt。
export function writeSummary(roundDir, summary) {
  fs.mkdirSync(roundDir, { recursive: true })
  const target = path.join(roundDir, 'run-summary.json')
  fs.writeFileSync(target, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  return target
}
