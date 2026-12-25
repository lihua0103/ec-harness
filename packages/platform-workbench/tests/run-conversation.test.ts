/** Run conversation projection contracts (pure helpers + source guards).
 *  Covers: unified createRun payloads (source only), conversation target switch and
 *  deep-link coordinate, projected/read-only fallback honesty, follow-up chat creating a new run,
 *  candidate labeling and the conversation projection API contract. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { WorkbenchApi, type RunActivity, type RunConversation } from '../src/api.js'
import { runInput } from '../src/forms.js'
import {
  chatContinueRunRequest,
  conversationArtifactIsCandidate,
  conversationTargetKey,
  createRunRequest,
  loadRunConversationWithActivities,
  mergeRunActivities,
  pageRunRequest,
  runConversationHasSession,
  runConversationSections,
  runConversationTarget,
  workConversationTarget,
} from '../src/client/run-conversation.js'
import { hashToView, viewToHash } from '../src/client/view-state.js'
import { t } from '../src/client/i18n.js'

const source = (rel: string): Promise<string> => readFile(new URL(rel, import.meta.url), 'utf8')

const fakeFetch = (handler: (url: string, init?: unknown) => { status: number; body: unknown }) =>
  (async (url: string, init?: unknown) => {
    const { status, body } = handler(url, init)
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) }
  }) as never

test('page launch and chat follow-up share createRun with source only (CR-04: no continuesRunId)', () => {
  assert.deepEqual(pageRunRequest(runInput('目标'), 'm1'), {
    input: { goal: '目标' },
    modelSelectionId: 'm1',
    source: 'page',
  })
  assert.deepEqual(createRunRequest(runInput('目标'), 'm1', 'page'), {
    input: { goal: '目标' },
    modelSelectionId: 'm1',
    source: 'page',
  })
  // CR-04（主控裁定）：chat 追问只声明发起来源事实；血缘由控制面落库，客户端不再发送
  // continuesRunId 假契约字段。
  assert.deepEqual(chatContinueRunRequest('  继续分析  ', 'm1'), {
    input: { goal: '继续分析' },
    modelSelectionId: 'm1',
    source: 'chat',
  })
  assert.equal('continuesRunId' in chatContinueRunRequest('继续', 'm1'), false)
  assert.throws(() => chatContinueRunRequest('   ', 'm1'), /RUN_GOAL_REQUIRED/)
})

test('conversation target switches between the Work chat and a run projection', () => {
  assert.deepEqual(workConversationTarget('w1'), { kind: 'work', workId: 'w1' })
  assert.deepEqual(runConversationTarget('w1', 'r1'), { kind: 'run', workId: 'w1', runId: 'r1' })
  assert.equal(conversationTargetKey(workConversationTarget('w1')), 'work:w1')
  assert.equal(conversationTargetKey(runConversationTarget('w1', 'r1')), 'run:w1:r1')
  // Deep links / refresh restore keep the run coordinate (`#/work/<id>?run=<runId>`).
  const view = { page: 'works', sessionWorkId: 'w1', focusRunId: 'r1' }
  assert.equal(viewToHash(view), '#/work/w1?run=r1')
  assert.deepEqual(hashToView('#/work/w1?run=r1'), { focusRunId: 'r1', sessionWorkId: 'w1' })
})

test('run conversation sections preserve all item kinds and never treat training outputs as effective', () => {
  const conversation = {
    workId: 'w1',
    runId: 'r1',
    anchor: { workId: 'w1', bindingId: 'b1', sessionId: 's1', source: 'page' as const, anchoredAt: 't' },
    items: [
      { seq: 1, kind: 'input' as const, text: '目标' },
      { seq: 2, kind: 'status' as const, status: 'RUNNING' },
      { seq: 3, kind: 'step' as const, stepId: 'st1', roleId: 'role-1', status: 'DONE', text: '执行步骤' },
      { seq: 4, kind: 'failure' as const, text: '失败说明', errorCode: 'E_DVP' },
      { seq: 5, kind: 'result' as const, text: '结果' },
      { seq: 6, kind: 'artifact' as const, artifact: { name: 'out.xlsx', bytes: 12, digest: 'a'.repeat(64), state: 'CANDIDATE' } },
      { seq: 7, kind: 'artifact' as const, artifact: { name: 'final.xlsx', candidate: true } },
      { seq: 8, kind: 'activity' as const, status: 'tool-call', text: '调用工具 query_cohort' },
    ],
  }
  assert.equal(runConversationHasSession(conversation), true)
  assert.equal(runConversationHasSession({ anchor: null }), false)
  const sections = runConversationSections(conversation)
  assert.equal(sections.items.length, 8)
  assert.deepEqual(sections.items.map((item) => item.seq), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.equal(sections.kinds.artifact.length, 2)
  assert.equal(sections.kinds.failure[0]?.errorCode, 'E_DVP')
  assert.equal(sections.kinds.activity.length, 1)
  assert.equal(sections.kinds.activity[0]?.status, 'tool-call')
  assert.equal(conversationArtifactIsCandidate(conversation.items[5].artifact), true)
  assert.equal(conversationArtifactIsCandidate(conversation.items[6].artifact), true)
  assert.equal(conversationArtifactIsCandidate({ name: 'sealed.xlsx', state: 'SEALED' }), false)
  assert.equal(t('runConversation.empty', 'zh-CN'), '该运行没有对话记录')
  assert.notEqual(t('runConversation.candidate', 'en-US'), t('runConversation.candidate', 'zh-CN'))
  assert.equal(t('runConversation.kind.activity', 'zh-CN'), 'AI 工作过程')
  assert.equal(t('runConversation.kind.activity', 'en-US'), 'AI activity')
})

test('mergeRunActivities appends the live activity window once, skipping blank texts', () => {
  const conversation = {
    workId: 'w1',
    runId: 'r1',
    anchor: null,
    items: [
      { seq: 1, kind: 'input' as const, text: '目标' },
      { seq: 2, kind: 'status' as const, status: 'RUNNING' },
      { seq: 3, kind: 'result' as const, text: '结果' },
    ],
  }
  const merged = mergeRunActivities(conversation, [
    { kind: 'reasoning', text: '正在推理', createdAt: 't' },
    // Empty-string text stays empty under ?? : detail is only the fallback for a missing text.
    { kind: 'tool-call', text: '   ', detail: '调用工具 query_cohort', createdAt: 't' },
    { kind: 'tool-call', detail: '调用工具 list_rows', createdAt: 't' } as RunActivity,
    { kind: 'text', text: 'x'.repeat(4500), createdAt: 't' },
  ])
  assert.equal(merged.items.length, 6, 'blank texts are skipped, the rest are appended in order')
  assert.deepEqual(merged.items.map((item) => item.seq), [1, 2, 3, 4, 5, 6], 'seq stays contiguous')
  assert.equal(merged.items[3]?.kind, 'activity')
  assert.equal(merged.items[3]?.status, 'reasoning')
  assert.equal(merged.items[3]?.text, '正在推理')
  assert.equal(merged.items[4]?.status, 'tool-call')
  assert.equal(merged.items[4]?.text, '调用工具 list_rows', 'missing text falls back to detail')
  assert.equal(merged.items[5]?.text?.length, 4000, 'activity text is truncated to 4000 chars')
  assert.equal(conversation.items.length, 3, 'the input projection is not mutated')
  assert.equal(merged.anchor, null)
})

test('mergeRunActivities never duplicates a server-side activity projection', () => {
  const projected = {
    workId: 'w1',
    runId: 'r1',
    anchor: null,
    items: [
      { seq: 1, kind: 'input' as const, text: '目标' },
      { seq: 2, kind: 'activity' as const, status: 'reasoning', text: '控制面投影' },
    ],
  }
  const merged = mergeRunActivities(projected, [{ kind: 'reasoning', text: '客户端窗口', createdAt: 't' }])
  assert.equal(merged, projected, 'an existing activity item suppresses the client merge entirely')
  assert.deepEqual(merged.items.map((item) => item.kind), ['input', 'activity'])
  assert.equal(merged.items[1]?.text, '控制面投影')
  assert.equal(mergeRunActivities(projected, undefined), projected)
  assert.equal(mergeRunActivities(projected, null), projected)
  assert.equal(mergeRunActivities(projected, []), projected)
})

test('the loader merges runDetail activities and never lets runDetail failures break the projection', async () => {
  const durable: RunConversation = { workId: 'w1', runId: 'r1', anchor: null, items: [{ seq: 1, kind: 'input', text: '目标' }] }
  // Merge path: the conversation endpoint carries no activity items, runDetail does.
  const api = new WorkbenchApi('', fakeFetch((url) => {
    if (url.includes('/conversation')) return { status: 200, body: durable }
    return { status: 200, body: { result: null, activities: [{ kind: 'tool-result', text: '工具完成', createdAt: 't' }] } }
  }))
  const merged = await loadRunConversationWithActivities(api, 'w1', 'r1')
  assert.equal(merged.items.length, 2)
  assert.equal(merged.items[1]?.kind, 'activity')
  assert.equal(merged.items[1]?.status, 'tool-result')
  assert.equal(merged.items[1]?.text, '工具完成')
  // Failure path: a failing runDetail keeps the durable projection as-is.
  const failing = new WorkbenchApi('', fakeFetch((url) => {
    if (url.includes('/conversation')) return { status: 200, body: durable }
    return { status: 500, body: { code: 'RUN_DETAIL_DOWN' } }
  }))
  const kept = await loadRunConversationWithActivities(failing, 'w1', 'r1')
  assert.deepEqual(kept.items.map((item) => item.kind), ['input'])
  // Existence guard: a duck-typed api without runDetail still loads the projection.
  const minimal = { runConversation: async () => durable }
  assert.deepEqual((await loadRunConversationWithActivities(minimal, 'w1', 'r1')).items.length, 1)
  // The conversation endpoint failing still surfaces its error (unchanged load-error behavior).
  const broken = new WorkbenchApi('', fakeFetch(() => ({ status: 200, body: {} })))
  await assert.rejects(() => loadRunConversationWithActivities(broken, 'w1', 'r1'), /RUN_CONVERSATION_INVALID/)
})

test('runConversation reads the projection endpoint and refuses a malformed body', async () => {
  const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = []
  const api = new WorkbenchApi('', fakeFetch((url, init) => {
    const request = init as { method?: string; body?: string } | undefined
    calls.push({
      method: request?.method ?? 'GET',
      url,
      ...(request?.body ? { body: JSON.parse(request.body) as Record<string, unknown> } : {}),
    })
    if (url.includes('/bad/conversation')) return { status: 200, body: {} }
    if (url.includes('/conversation')) {
      return { status: 200, body: { workId: 'w 1', runId: 'r 1', anchor: null, items: [{ seq: 1, kind: 'result', text: 'ok' }] } }
    }
    return { status: 201, body: { runId: 'r2', workId: 'w 1', appId: 'a', appVersion: '1', createdAt: 't', anchor: null } }
  }))
  const conversation = await api.runConversation('w 1', 'r 1')
  assert.equal(conversation.anchor, null)
  assert.equal(conversation.items[0]?.kind, 'result')
  await api.createRun('w 1', { input: { goal: '续跑' }, modelSelectionId: 'm1', source: 'chat' })
  assert.deepEqual(calls.map((call) => `${call.method} ${call.url}`), [
    'GET /api/works/w%201/runs/r%201/conversation',
    'POST /api/works/w%201/runs',
  ])
  // CR-04：请求体带 source:'chat'（服务端据此落库审计），且不再包含 continuesRunId。
  assert.deepEqual(calls[1]?.body, { input: { goal: '续跑' }, modelSelectionId: 'm1', source: 'chat' })
  assert.equal(JSON.stringify(calls[1]?.body).includes('continuesRunId'), false)
  await assert.rejects(() => api.runConversation('w1', 'bad'), /RUN_CONVERSATION_INVALID/)
})

test('the page wires unified createRun, run target entry, deep-link restore and projected fallback', async () => {
  const page = await source('../src/client/WorkbenchPage.tsx')
  const view = await source('../src/client/run-conversation-view.tsx')
  // Page launch (RunLauncher + rerun) and chat follow-up all go through createRun with source.
  assert.equal((page.match(/api\.createRun\(workId, createRunRequest\(/g) ?? []).length, 2, 'two page launch paths use createRunRequest')
  assert.match(page, /const run = await api\.createRun\(workId, createRunRequest\([\s\S]{0,160}?'page',/)
  assert.match(page, /onCreated=\{\(runId\) => \{ enterRunConversation\(runId\) \}\}/)
  assert.match(page, /const enterRunConversation = useCallback\(\(runId: string\): void => \{[\s\S]{0,200}openRunView\(\{ runId \}, \{ explicit: true \}\)/)
  // Page detail launch enters the bound console focused on the new run.
  assert.match(page, /onOpenSession\(workId, binding\.sessionId, binding\.domainId, binding\.createdAt, runId\)/)
  // Deep-link / refresh restore opens the run target and returns to chat when the run coordinate is gone.
  assert.match(page, /if \(decision\.kind === 'none'\) \{[\s\S]{0,120}closeRunView\(\)/)
  assert.match(page, /if \(openRunIdRef\.current === decision\.runId\) return[\s\S]{0,100}void openRunView\(\{ runId: decision\.runId \}, \{ explicit: initialRunExplicit === true \}\)/)
  // The center publishes `{ kind: 'run', workId, runId }` as its target.
  assert.match(page, /data-conversation-target=\{conversationTargetKey\(conversationTarget\)\}/)
  assert.match(page, /runConversationTarget\(workId, runView\.runId\)/)
  // RUN_SESSION_MISSING is never surfaced by the UI.
  assert.equal(page.includes('RUN_SESSION_MISSING'), false, 'the unavailable code stays internal')
  assert.equal(view.includes('RUN_SESSION_MISSING'), false, 'the projection view never exposes the code')
  // Run conversation view (P0 chat-first 2026-12-22): the stream renders through the pure
  // chatStream projection; kind labels moved from the view into chatStream's humanized entries.
  assert.match(view, /chatStream\(view\.items, locale\)/, 'the stream renders through the pure chat form')
  assert.match(view, /data-testid="run-chat-stream"/, 'the chat stream is a named seat')
  // The empty state only shows when the projection really has no items (readOnly no longer
  // forces「该运行没有对话记录」).
  assert.match(view, /entries\.length === 0\s*\?\s*<p className="ec-wb-empty" role="status">\{t\('runConversation\.empty'/)
  // Live activities render as chat (assistant bubbles / collapsed tool strips), loaded client-side via the
  // shared loader (runDetail existence guard + failure-tolerant merge live in run-conversation.ts).
  assert.match(view, /loadRunConversationWithActivities\(api, workId, runId\)/)
  assert.equal(view.includes('await api.runConversation('), false, 'loads go through the shared loader')
  // Follow-up input creates a NEW run with source 'chat' (CR-04: no client-side continuesRunId);
  // the composer stays mounted for projected/read-only runs too (P0: allow follow-ups there).
  assert.match(view, /api\.createRun\(workId, chatContinueRunRequest\(text, modelSelectionId\)\)/)
  assert.match(view, /onContinued\(run\.runId\)/)
  assert.match(view, /\{!error[\s\S]{0,600}onClick=\{\(\) => void send\(\)\}/, 'the composer is the single input, visible without a load error')
  assert.match(view, /if \(busy\) return/, 'sending is gated by busy only — read-only runs may ask follow-ups')
  assert.match(view, /t\('runConversation\.continueHint'/, 'the composer says a follow-up run will be created')
  // Internal fields never render in the stream; failure details stay behind 技术详情.
  assert.match(view, /t\('runConversation\.technicalDetails'/)
  assert.equal(view.includes('stepMeta'), false, 'stepId/roleId no longer render')
  assert.equal(view.includes('roleMeta'), false, 'roleId no longer renders')
  // Candidate artifacts are labeled candidate, never effective.
  assert.match(view, /t\('runConversation\.candidate'/)
  assert.equal(view.includes('已生效'), false, 'training outputs must not be labeled effective')
})
