// run-live 纯逻辑单元测试：注入假 request 验证场景判定、waitRunState 超时行为、打码与报告汇总退出码。
// 本文件不启动任何服务、不访问网络；除末尾 REPO_ROOT 定位用例的存在性检查外，不读写仓库数据。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bindApi, extractList, maskSensitive, runStateOf, waitRunState, TERMINAL_RUN_STATES } from './lib/run-live/api.mjs'
import { pickAppVersion, REPO_ROOT } from './lib/run-live/env.mjs'
import {
  eventsContainCancel,
  makeResult,
  scenarioQueryInterfaces,
  scenarioRejectConcurrentRun,
  scenarioRelaunchAfterTerminal,
} from './lib/run-live/scenarios.mjs'
import { summarizeResults } from './lib/run-live/report.mjs'

// 契约：把 (method, path, body) 转成单对象交给测试内联 handler 的假 request 工厂。
function fakeRequest(handler) {
  return async function request(method, requestPath, body) {
    return handler({ method, path: requestPath, body })
  }
}

// 契约：构造最小运行响应（runId + snapshot.state/revision），形状与控制面 RunSummary 对齐。
function runSummary(runId, state, revision) {
  return { runId, snapshot: { state, revision } }
}

// 契约：构造 PASS 场景结果样本，用于报告汇总判定测试。
function passResult(id) {
  return makeResult(id, '示例场景', 'PASS', '示例期望', '示例实际')
}

test('S2：首个运行非终态时第二次发起被拒，判 PASS', async () => {
  const request = fakeRequest(({ method, path }) => {
    if (method === 'GET' && path.startsWith('/api/runs/r1')) {
      return { status: 200, json: runSummary('r1', 'RUNNING', 2) }
    }
    if (method === 'POST' && path.startsWith('/api/works/w1/runs')) {
      return { status: 409, json: { error: 'RUN_ALREADY_ACTIVE' } }
    }
    return { status: 404, json: {} }
  })
  const result = await scenarioRejectConcurrentRun(bindApi(request), { workId: 'w1', runId: 'r1' })
  assert.equal(result.status, 'PASS')
})

test('S2：第二个运行被接受，判 FAIL', async () => {
  const request = fakeRequest(({ method, path }) => {
    if (method === 'GET' && path.startsWith('/api/runs/r1')) {
      return { status: 200, json: runSummary('r1', 'RUNNING', 2) }
    }
    if (method === 'POST' && path.startsWith('/api/works/w1/runs')) {
      return { status: 201, json: runSummary('r9', 'QUEUED', 1) }
    }
    return { status: 404, json: {} }
  })
  const result = await scenarioRejectConcurrentRun(bindApi(request), { workId: 'w1', runId: 'r1' })
  assert.equal(result.status, 'FAIL')
  assert.match(result.observed, /HTTP 201/)
})

test('S2：首个运行已终态，前置不满足判 NOT_RUN', async () => {
  const request = fakeRequest(({ method, path }) => {
    if (method === 'GET' && path.startsWith('/api/runs/r1')) {
      return { status: 200, json: runSummary('r1', 'SUCCEEDED', 5) }
    }
    return { status: 404, json: {} }
  })
  const result = await scenarioRejectConcurrentRun(bindApi(request), { workId: 'w1', runId: 'r1' })
  assert.equal(result.status, 'NOT_RUN')
})

test('S2：缺少首个运行记录判 NOT_RUN', async () => {
  const request = fakeRequest(() => ({ status: 404, json: {} }))
  const result = await scenarioRejectConcurrentRun(bindApi(request), { workId: 'w1', runId: null })
  assert.equal(result.status, 'NOT_RUN')
})

test('waitRunState：超时返回 ok=false 并保留状态序列', async () => {
  const getRun = async () => ({ status: 200, json: runSummary('r1', 'QUEUED', 1) })
  const waited = await waitRunState(getRun, 'r1', (run) => TERMINAL_RUN_STATES.has(runStateOf(run)), {
    timeoutMs: 80,
    intervalMs: 10,
  })
  assert.equal(waited.ok, false)
  assert.deepEqual(waited.states, ['QUEUED'])
})

test('waitRunState：状态推进到终态返回 ok=true 且记录变化', async () => {
  const sequence = ['RUNNING', 'SUCCEEDED']
  let calls = 0
  const getRun = async () => {
    const state = sequence[Math.min(calls, sequence.length - 1)]
    calls += 1
    return { status: 200, json: runSummary('r1', state, calls) }
  }
  const waited = await waitRunState(getRun, 'r1', (run) => TERMINAL_RUN_STATES.has(runStateOf(run)), {
    timeoutMs: 2000,
    intervalMs: 5,
  })
  assert.equal(waited.ok, true)
  assert.deepEqual(waited.states, ['RUNNING', 'SUCCEEDED'])
})

test('maskSensitive：键名含敏感词的字段被打码，其余保留', () => {
  const masked = maskSensitive({ apiToken: 'x', nested: { password: 'y', name: 'z' }, list: [{ secretId: 's' }] })
  assert.equal(masked.apiToken, '***MASKED***')
  assert.equal(masked.nested.password, '***MASKED***')
  assert.equal(masked.nested.name, 'z')
  assert.equal(masked.list[0].secretId, '***MASKED***')
})

test('eventsContainCancel：识别取消事件类型', () => {
  assert.equal(eventsContainCancel({ items: [{ event: { type: 'run.cancel.requested' } }] }), true)
  assert.equal(eventsContainCancel({ items: [{ event: { type: 'run.started' } }] }), false)
})

test('S5：产物/发现/事件三个接口都 200 判 PASS', async () => {
  const request = fakeRequest(({ method, path }) => {
    if (method === 'GET' && path.includes('/artifacts')) {
      return { status: 200, json: { items: [] } }
    }
    if (method === 'GET' && path.includes('/findings')) {
      return { status: 200, json: { items: [] } }
    }
    if (method === 'GET' && path.includes('/events')) {
      return { status: 200, json: { total: 1, items: [{ sequence: 1, event: { type: 'run.started' } }] } }
    }
    return { status: 404, json: {} }
  })
  const result = await scenarioQueryInterfaces(bindApi(request), { runId: 'r1' })
  assert.equal(result.status, 'PASS')
})

test('S5：任一接口非 200 判 FAIL 并指明接口', async () => {
  const request = fakeRequest(({ method, path }) => {
    if (method === 'GET' && path.includes('/findings')) {
      return { status: 500, json: {} }
    }
    return { status: 200, json: { items: [] } }
  })
  const result = await scenarioQueryInterfaces(bindApi(request), { runId: 'r1' })
  assert.equal(result.status, 'FAIL')
  assert.match(result.observed, /findings=500/)
})

test('S6：终态后再次发起被接受判 PASS，并记录新 runId', async () => {
  const request = fakeRequest(({ method, path }) => {
    if (method === 'GET' && path.startsWith('/api/runs/r1')) {
      return { status: 200, json: runSummary('r1', 'FAILED', 7) }
    }
    if (method === 'POST' && path.startsWith('/api/works/w1/runs')) {
      return { status: 201, json: runSummary('r2', 'QUEUED', 1) }
    }
    return { status: 404, json: {} }
  })
  const ctx = { workId: 'w1', runId: 'r1' }
  const result = await scenarioRelaunchAfterTerminal(bindApi(request), ctx)
  assert.equal(result.status, 'PASS')
  assert.equal(ctx.followUpRunId, 'r2')
})

test('S6：终态后再次发起被拒判 FAIL', async () => {
  const request = fakeRequest(({ method, path }) => {
    if (method === 'GET' && path.startsWith('/api/runs/r1')) {
      return { status: 200, json: runSummary('r1', 'CANCELLED', 9) }
    }
    if (method === 'POST' && path.startsWith('/api/works/w1/runs')) {
      return { status: 409, json: { error: 'RUN_ALREADY_ACTIVE' } }
    }
    return { status: 404, json: {} }
  })
  const result = await scenarioRelaunchAfterTerminal(bindApi(request), { workId: 'w1', runId: 'r1' })
  assert.equal(result.status, 'FAIL')
})

test('pickAppVersion：条目只有 appVersion 时判定出该版本', () => {
  assert.equal(pickAppVersion({ appId: 'a1', appVersion: '1.2.3', state: 'RELEASED' }), '1.2.3')
})

test('extractList：列表键为 items 时取到应用条目', () => {
  const apps = extractList({ items: [{ appId: 'a1', appVersion: '1.2.3', state: 'RELEASED' }] }, 'items')
  assert.equal(apps.length, 1)
  assert.equal(apps[0].appId, 'a1')
})

test('报告汇总：全部 PASS 退出码 0', () => {
  const summary = summarizeResults([passResult('S1'), passResult('S2')])
  assert.equal(summary.exitCode, 0)
  assert.equal(summary.pass, 2)
})

test('报告汇总：含 FAIL 退出码 1', () => {
  const summary = summarizeResults([
    passResult('S1'),
    makeResult('S2', '示例场景', 'FAIL', '示例期望', '示例实际'),
  ])
  assert.equal(summary.exitCode, 1)
  assert.equal(summary.fail, 1)
})

test('报告汇总：含 NOT_RUN 退出码 1', () => {
  const summary = summarizeResults([makeResult('S1', '示例场景', 'NOT_RUN', '示例期望', '示例实际')])
  assert.equal(summary.exitCode, 1)
  assert.equal(summary.notRun, 1)
})

test('REPO_ROOT：解析到仓库根，部署生成脚本与规范检查脚本存在', () => {
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'workbench-deployment.cjs')), true)
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'check-development-standard.mjs')), true)
})
