// TRN-05 等终态：队形视图没有队形级状态字段（FormationView 只有 steps/cancelRequested 等），
// 终态判定 = 全部步骤进入 DONE/FAILED/CANCELLED/SKIPPED/DEGRADED。轮询期间顺带捕捉每步的
// activeRunId 作为该步 Run 号——DONE 会清空 activeRunId（step-claim.ts applyOutcome），终态后
// 再想回查只能靠 runsForWork 里步骤目标文本（「…步骤 <stepId>，岗位为 <roleId>：…」），
// 这里两种口径都实现：先以轮询捕捉为准，收尾用目标文本补漏。
// 普通 Run 臂复用 run-live api.mjs 的 waitRunState（终态口径 SUCCEEDED/FAILED/CANCELLED/UNKNOWN）。
import { TERMINAL_RUN_STATES, runStateOf, waitRunState } from '../run-live/api.mjs'

const TERMINAL_STEP_STATES = new Set(['DONE', 'FAILED', 'CANCELLED', 'SKIPPED', 'DEGRADED'])
const STEP_GOAL_PATTERN = /编排计划中的步骤 ([^，]+)，岗位为 ([^：]+)：/

// 契约：从一条 Run 记录的 goal 文本解析步骤身份；非队形步骤 Run（普通 Run）返回 null。
export function stepIdentityFromGoal(goal) {
  const hit = STEP_GOAL_PATTERN.exec(typeof goal === 'string' ? goal : '')
  if (!hit) {
    return null
  }
  return { stepId: hit[1].trim(), roleId: hit[2].trim() }
}

// 契约：轮询 GET /api/works/{workId}/formation 直到全部步骤终态或超时。返回
// { timedOut, view, steps: [{ stepId, roleId, state, runId, firstSeenAt, terminalAt }] }。
// steps 只含轮询期间观测到的步骤行；单次查询失败不终止轮询（记 lastError 继续），连续失败
// 达 5 次提前按超时返回，避免控制面已停时干等。
export async function waitFormationTerminal(api, workId, options = {}) {
  const timeoutMs = options.timeoutMs ?? 1200000
  const intervalMs = options.intervalMs ?? 5000
  const onPoll = options.onPoll ?? (() => {})
  const deadline = Date.now() + timeoutMs
  const tracked = new Map()
  let view = null
  let lastError = ''
  let queryFailures = 0
  while (Date.now() < deadline) {
    let json = null
    try {
      const response = await api.request('GET', `/api/works/${encodeURIComponent(workId)}/formation`)
      if (response.status >= 300) {
        lastError = `GET formation HTTP ${response.status}`
        queryFailures += 1
      } else {
        json = response.json
        queryFailures = 0
      }
    } catch (error) {
      lastError = error?.message ?? String(error)
      queryFailures += 1
    }
    if (json) {
      view = json
      const at = new Date().toISOString()
      for (const step of Array.isArray(json.steps) ? json.steps : []) {
        const row = tracked.get(step.stepId) ?? {
          stepId: step.stepId,
          roleId: step.roleId ?? null,
          state: 'PENDING',
          runId: null,
          firstSeenAt: null,
          terminalAt: null,
        }
        if (!row.runId && step.activeRunId) {
          row.runId = step.activeRunId
          row.firstSeenAt = row.firstSeenAt ?? at
        }
        if (row.firstSeenAt === null && (step.state !== 'PENDING' || step.attempts > 0)) {
          row.firstSeenAt = at
        }
        if (row.state !== step.state) {
          row.state = step.state
          if (TERMINAL_STEP_STATES.has(step.state)) {
            row.terminalAt = row.terminalAt ?? at
          }
        }
        tracked.set(step.stepId, row)
      }
    }
    const rows = [...tracked.values()]
    const known = view ? (Array.isArray(view.steps) ? view.steps.length : 0) : 0
    const allTerminal = known > 0 && rows.length === known && rows.every((row) => TERMINAL_STEP_STATES.has(row.state))
    onPoll({ view, tracked: rows, allTerminal })
    if (allTerminal) {
      return { timedOut: false, view, steps: rows, lastError }
    }
    if (queryFailures >= 5) {
      break
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return { timedOut: true, view, steps: [...tracked.values()], lastError }
}

// 契约：用 runsForWork 的目标文本补漏：返回 { [stepId]: { runId, roleId, run } }，只补 tracked 里
// 还没有 runId 的步骤；matched 里同时带回每条 Run 的原始投影（masked JSON，含 model/goal/时间）。
export async function fillStepRunIdsFromWorkRuns(api, workId, steps) {
  const missing = new Set(steps.filter((row) => !row.runId).map((row) => row.stepId))
  const matched = []
  if (missing.size === 0) {
    return matched
  }
  const response = await api.request('GET', `/api/works/${encodeURIComponent(workId)}/runs?limit=100`)
  if (response.status >= 300) {
    return matched
  }
  const items = Array.isArray(response.json?.items) ? response.json.items : []
  for (const run of items) {
    const identity = stepIdentityFromGoal(run.goal)
    if (!identity || !missing.has(identity.stepId)) {
      continue
    }
    const row = steps.find((item) => item.stepId === identity.stepId)
    if (row && !row.runId) {
      row.runId = run.runId ?? run.id ?? null
      row.firstSeenAt = row.firstSeenAt ?? run.createdAt ?? null
      matched.push({ ...identity, runId: row.runId })
    }
  }
  return matched
}

// 契约：轮询单条 Run 到终态；返回 { ok, states, last }（超时 ok=false，不抛错）。
export async function waitPlainRunTerminal(api, runId, options = {}) {
  return waitRunState(
    (id) => api.request('GET', `/api/runs/${encodeURIComponent(id)}`),
    runId,
    (runJson) => TERMINAL_RUN_STATES.has(runStateOf(runJson)),
    { timeoutMs: options.timeoutMs ?? 1200000, intervalMs: options.intervalMs ?? 5000 },
  )
}
