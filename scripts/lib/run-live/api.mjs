// 控制面 HTTP 封装：request 注入式设计（测试可注入假实现），所有响应 JSON 先打码敏感字段再返回。
// 运行状态口径：QUEUED/STARTING/RUNNING 为非终态；SUCCEEDED/FAILED/CANCELLED/UNKNOWN 为终态（UNKNOWN 也是终态）。
// 安全边界：凭据不进入任何日志；本模块只做 HTTP 组装与打码，不做任何文件或子进程操作。

const SENSITIVE_KEY_PATTERN = /token|secret|password|credential|api[-_]?key|authorization|cookie/i
const MASK_TEXT = '***MASKED***'
const MAX_MASK_DEPTH = 8
const ERROR_TEXT_LIMIT = 200

// 契约：非终态运行状态集合，供场景判定与前置检查复用。
export const ACTIVE_RUN_STATES = new Set(['QUEUED', 'STARTING', 'RUNNING'])

// 契约：终态运行状态集合（含 UNKNOWN），供场景判定复用。
export const TERMINAL_RUN_STATES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'])

// 契约：递归打码键名含敏感词的字段值，返回新对象且不修改入参，数组与嵌套对象同样处理。
export function maskSensitive(value, depth = 0) {
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (depth > MAX_MASK_DEPTH) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskSensitive(item, depth + 1))
  }
  const masked = {}
  for (const [key, item] of Object.entries(value)) {
    masked[key] = SENSITIVE_KEY_PATTERN.test(key) ? MASK_TEXT : maskSensitive(item, depth + 1)
  }
  return masked
}

// 契约：把异常压成单行短文本（限长），用于写入场景结果备注，避免多行堆栈进入输出。
export function errorText(error) {
  const raw = error?.message ?? String(error)
  return raw.replace(/\s+/g, ' ').slice(0, ERROR_TEXT_LIMIT)
}

// 契约：创建绑定控制面根地址的 request(method, path, body?)，返回 { status, json }（json 已打码）；网络异常向上抛出。
export function createRequest(baseUrl, fetchImpl = globalThis.fetch) {
  return async function request(method, requestPath, body) {
    const headers = body === undefined ? {} : { 'content-type': 'application/json' }
    const init = { method, headers }
    if (body !== undefined) {
      init.body = JSON.stringify(body)
    }
    const response = await fetchImpl(baseUrl + requestPath, init)
    let json = null
    try {
      json = await response.json()
    } catch {
      json = null
    }
    return { status: response.status, json: maskSensitive(json) }
  }
}

// 契约：从运行响应取状态字符串，优先 snapshot.state，兼容顶层 state，缺省 UNKNOWN。
export function runStateOf(runJson) {
  const snapshotState = runJson?.snapshot?.state
  if (typeof snapshotState === 'string' && snapshotState.length > 0) {
    return snapshotState
  }
  const topState = runJson?.state
  if (typeof topState === 'string' && topState.length > 0) {
    return topState
  }
  return 'UNKNOWN'
}

// 契约：从发起运行的响应中提取 runId，兼容 runId/id/snapshot.runId 三种键名，找不到返回 null。
export function runIdFrom(runJson) {
  return runJson?.runId ?? runJson?.id ?? runJson?.snapshot?.runId ?? null
}

// 契约：从列表型响应里取数组：顶层是数组直接用，否则按指定键名取，再回退 items，取不到返回空数组。
export function extractList(json, key) {
  if (Array.isArray(json)) {
    return json
  }
  if (Array.isArray(json?.[key])) {
    return json[key]
  }
  if (Array.isArray(json?.items)) {
    return json.items
  }
  return []
}

// 契约：只描述键名与容器形状、绝不含字段值，用于响应形状未知时的首次排查输出。
export function describeKeys(value, depth = 0) {
  if (value === null || typeof value !== 'object') {
    return `${typeof value}`
  }
  if (depth >= 2) {
    return Array.isArray(value) ? '[…]' : '{…}'
  }
  if (Array.isArray(value)) {
    return value.length > 0 ? `[${describeKeys(value[0], depth + 1)}]` : '[]'
  }
  const entries = Object.keys(value).map((key) => `${key}: ${describeKeys(value[key], depth + 1)}`)
  return `{ ${entries.join(', ')} }`
}

// 契约：从运行响应取 revision 数字（优先 snapshot.revision，兼容顶层 revision），缺省 0，供取消请求体使用。
function revisionOf(runJson) {
  const snapshotRevision = runJson?.snapshot?.revision
  if (typeof snapshotRevision === 'number') {
    return snapshotRevision
  }
  const topRevision = runJson?.revision
  if (typeof topRevision === 'number') {
    return topRevision
  }
  return 0
}

// 契约：发起取消；未显式给 expectedRevision 时先查一次运行取当前 revision（取消请求体要求带它）。
async function cancelRunWithRevision(request, runId, expectedRevision) {
  const cancelPath = `/api/runs/${encodeURIComponent(runId)}/cancel`
  if (expectedRevision !== undefined) {
    return request('POST', cancelPath, { expectedRevision })
  }
  const runResponse = await request('GET', `/api/runs/${encodeURIComponent(runId)}`)
  return request('POST', cancelPath, { expectedRevision: revisionOf(runResponse?.json) })
}

// 契约：Promise 化的定时等待，供轮询循环使用。
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// 契约：轮询 getRun 直到 predicate(runJson) 成立或超时；返回 { ok, states, last }，超时不抛错（ok=false）。
export async function waitRunState(getRun, runId, predicate, options = {}) {
  const timeoutMs = options.timeoutMs ?? 120000
  const intervalMs = options.intervalMs ?? 1000
  const deadline = Date.now() + timeoutMs
  const states = []
  let last = null
  while (Date.now() < deadline) {
    let json = null
    try {
      const response = await getRun(runId)
      json = response?.json ?? null
    } catch {
      json = null
    }
    if (json) {
      last = json
      const state = runStateOf(json)
      if (states[states.length - 1] !== state) {
        states.push(state)
      }
      if (predicate(json)) {
        return { ok: true, states, last }
      }
    }
    await delay(intervalMs)
  }
  return { ok: false, states, last }
}

// 契约：把控制面接口绑定到注入的 request 上，返回 api 对象（request/listApps/setDefaultRelease/createProject/
// registerWorkspace/createWork/listWorks/createRun/getRun/getEvents/getArtifacts/getFindings/cancelRun/waitRunState）。
export function bindApi(request) {
  const getRun = (runId) => request('GET', `/api/runs/${encodeURIComponent(runId)}`)
  const getEvents = (runId, offset = 0, limit = 50) => {
    return request('GET', `/api/runs/${encodeURIComponent(runId)}/events?offset=${offset}&limit=${limit}`)
  }
  return {
    request,
    listApps: () => request('GET', '/api/apps'),
    setDefaultRelease: (appId, version) => {
      return request('POST', `/api/apps/${encodeURIComponent(appId)}/default-release`, { version, expectedRevision: null })
    },
    createProject: (input) => request('POST', '/api/projects', input),
    registerWorkspace: (projectId, input) => {
      return request('POST', `/api/projects/${encodeURIComponent(projectId)}/workspaces`, input)
    },
    createWork: (input) => request('POST', '/api/works', input),
    listWorks: () => request('GET', '/api/works'),
    createRun: (workId, input) => {
      return request('POST', `/api/works/${encodeURIComponent(workId)}/runs`, { input })
    },
    getRun,
    getEvents,
    getArtifacts: (runId) => request('GET', `/api/runs/${encodeURIComponent(runId)}/artifacts`),
    getFindings: (runId) => request('GET', `/api/runs/${encodeURIComponent(runId)}/findings`),
    cancelRun: (runId, expectedRevision) => cancelRunWithRevision(request, runId, expectedRevision),
    waitRunState: (runId, predicate, options) => waitRunState(getRun, runId, predicate, options),
  }
}
