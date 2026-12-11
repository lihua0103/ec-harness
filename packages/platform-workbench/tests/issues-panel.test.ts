/** 「问题」面板的合同测试：钉死 A1 待办过滤口径、回答请求的路径/方法/请求体（含
 *  expectedRevision），以及失败错误码到提示文案键的映射。
 *
 *  控制面回答路由由另一路实现，这里只钉客户端按 HTTP 合同发出的请求，不做端到端联调。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { PlatformApiError, WorkbenchApi as Api } from '../src/api.js'
import { answerFailureKey, issueKeyOf, todoOnlyIssues } from '../src/client/issues-panel.js'
import { t } from '../src/client/i18n.js'
import { humanTodoEntries, type WorkbenchIssue } from '../src/view-models/issues.js'

interface Seen {
  method: string
  url: string
  body: unknown
}

/** 捕获型 api：记录每次请求的方法、URL 与解析后的请求体，响应由用例给定。 */
const capturingApi = (seen: Seen[], respond: (seen: Seen) => { status: number; body: unknown } = () => ({ status: 200, body: {} })): Api =>
  new Api('', (async (url: string, init?: { method?: string; body?: string }) => {
    const record: Seen = {
      method: init?.method ?? 'GET',
      url,
      body: init?.body === undefined ? undefined : JSON.parse(init.body),
    }
    seen.push(record)
    const { status, body } = respond(record)
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) }
  }) as never)

const makeIssue = (overrides: Partial<WorkbenchIssue> = {}): WorkbenchIssue => ({
  id: 'run-1:k-1',
  category: 'clarification',
  revision: 0,
  runId: 'run-1',
  ...overrides,
})

test('A1 待办过滤与视图模型同口径：只留业务复核且档位 A1', () => {
  const issues = [
    makeIssue({ id: 'run-1:a1', category: 'business-review', tier: 'A1' }),
    makeIssue({ id: 'run-1:a2', category: 'business-review', tier: 'A2' }),
    makeIssue({ id: 'run-1:no-tier', category: 'business-review' }),
    makeIssue({ id: 'run-1:clarify', category: 'clarification' }),
  ]
  assert.deepEqual(todoOnlyIssues(issues, true).map((issue) => issue.id), humanTodoEntries(issues).map((issue) => issue.id))
  assert.deepEqual(todoOnlyIssues(issues, true).map((issue) => issue.id), ['run-1:a1'])
  assert.equal(todoOnlyIssues(issues, false).length, issues.length)
})

test('发现项业务键从 `<runId>:<key>` 还原，未绑运行的条目原样保留 id', () => {
  assert.equal(issueKeyOf(makeIssue({ id: 'run 1:k/1', runId: 'run 1' })), 'k/1')
  assert.equal(issueKeyOf(makeIssue({ id: 'loose', runId: undefined })), 'loose')
})

test('提交回答走 POST /api/runs/:runId/findings/:key/answer，请求体带 expectedRevision', async () => {
  const seen: Seen[] = []
  const updated = makeIssue({ id: 'run 1:k/1', runId: 'run 1', revision: 1 })
  const api = capturingApi(seen, () => ({ status: 200, body: updated }))
  const result = await api.answerRunFinding('run 1', 'k/1', { answer: '同意放行', expectedRevision: 0 })
  assert.deepEqual(result, updated)
  assert.equal(seen[0]?.method, 'POST')
  assert.equal(seen[0]?.url, '/api/runs/run%201/findings/k%2F1/answer')
  assert.deepEqual(seen[0]?.body, { answer: '同意放行', expectedRevision: 0 })
})

test('回答失败按错误码选文案键：修订号过期单独一条，其余走通用失败', () => {
  const stale = new PlatformApiError('ISSUE_REVISION_STALE', 409, '期望 0，实际 1')
  assert.equal(answerFailureKey(stale), 'panel.issues.answerStale')
  assert.notEqual(t('panel.issues.answerStale', 'zh-CN'), 'panel.issues.answerStale')
  assert.match(t('panel.issues.answerStale', 'zh-CN').replace('{message}', stale.message), /刷新后重试/)

  for (const reason of [new PlatformApiError('ISSUE_NOT_FOUND', 404), new PlatformApiError('ISSUE_ANSWER_INVALID', 400), new Error('boom')]) {
    assert.equal(answerFailureKey(reason), 'panel.issues.answerFailed')
  }
  assert.equal(t('panel.issues.answerFailed', 'en-US').includes('{message}'), true)
})

test('训练臂状态迁移走 POST /api/training/arms/:id/transition，请求体带目标状态与修订号', async () => {
  const seen: Seen[] = []
  const arm = { armId: 'arm 1', roundId: 'tr1', knowledgeMode: 'ON', state: 'BOUND', revision: 'rev-a1' }
  const api = capturingApi(seen, () => ({ status: 200, body: arm }))
  const result = await api.transitionTrainingArm('arm 1', { to: 'DISPATCHED', expectedRevision: 'rev-a1' })
  assert.deepEqual(result, arm)
  assert.equal(seen[0]?.method, 'POST')
  assert.equal(seen[0]?.url, '/api/training/arms/arm%201/transition')
  assert.deepEqual(seen[0]?.body, { to: 'DISPATCHED', expectedRevision: 'rev-a1' })
})
