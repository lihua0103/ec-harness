import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import type { SubmissionItem } from '../src/api.js'
import {
  anchorBelongsToHostHome,
  associationFromRunDetail,
  classifyRunSessionFailure,
  RUN_SESSION_UNAVAILABLE_TITLE,
} from '../src/client/session-run-association.js'
import { SubmissionCorrelator, type SubmissionIo } from '../src/client/submission-observer.js'

// D16 (lane W, synthetic slice): the Work ↔ native Session ↔ Run association is shown honestly and
// the existing single-slot / observer / server-authoritative behaviours are locked by guards.
// Real-host behaviour is NOT_RUN (S4 / D22); these assertions cover the synthetic contracts only.

const source = (rel: string): Promise<string> =>
  readFile(new URL(rel, import.meta.url), 'utf8')

const sliceBetween = (text: string, from: string, to: string): string => {
  const start = text.indexOf(from)
  const end = text.indexOf(to, start + from.length)
  assert.ok(start >= 0 && end > start, `missing source region: ${from}`)
  return text.slice(start, end)
}

// ── 1. Association honesty: a run without a loadable native session is unavailable, with a reason ──

test('a run with a recorded native session id is bound to that exact session', () => {
  assert.deepEqual(
    associationFromRunDetail({ result: { sessionId: 's-run-1' } }),
    { status: 'bound', sessionId: 's-run-1' },
  )
})

test('an anchored run is projected (never unavailable) and only a current-host-home anchor is retainable', () => {
  const anchor = {
    workId: 'w1',
    bindingId: 'b1',
    sessionId: 's-home',
    source: 'page' as const,
    anchoredAt: '2026-12-21T00:00:00.000Z',
  }
  const local = associationFromRunDetail({ result: null, anchor }, { hostHome: { workSessionId: 's-home' } })
  assert.equal(local.status, 'projected')
  if (local.status === 'projected') {
    assert.equal(local.sessionId, 's-home')
    assert.equal(local.source, 'page')
    assert.equal(local.retainable, true)
    assert.equal(local.reasonKey, 'runSession.projected')
    assert.match(local.reason, /不跨 home 挂载宿主会话/)
  }
  const cross = associationFromRunDetail(
    { result: null, anchor: { ...anchor, sessionId: 's-other', source: 'chat' } },
    { hostHome: { workSessionId: 's-home', knownSessionIds: ['s-home'] } },
  )
  assert.equal(cross.status, 'projected')
  if (cross.status === 'projected') {
    assert.equal(cross.retainable, false)
    assert.equal(cross.source, 'chat')
  }
  assert.equal(anchorBelongsToHostHome(anchor, null), false)
  assert.equal(anchorBelongsToHostHome({ ...anchor, sessionId: 's-cat' }, { knownSessionIds: ['s-cat'] }), true)
  assert.equal(anchorBelongsToHostHome({ ...anchor, sessionId: 's-p' }, { isHostHome: (id) => id === 's-p' }), true)
})

test('a run without a native session id is honestly unavailable — never a blank/fabricated chat', () => {
  const inputs: unknown[] = [{ result: null }, {}, null, undefined, { result: { sessionId: '' } }]
  for (const detail of inputs) {
    const association = associationFromRunDetail(detail as { result: { sessionId?: string | null } | null })
    assert.equal(association.status, 'unavailable')
    if (association.status === 'unavailable') {
      assert.equal(association.code, 'RUN_SESSION_MISSING')
      assert.ok(association.reason.length > 0)
    }
  }
})

test('a failed retain is classified into a stable code (unknown/cross-home, released, other)', () => {
  assert.equal(classifyRunSessionFailure('unknown session: 12ab').code, 'RUN_SESSION_UNKNOWN')
  assert.equal(classifyRunSessionFailure('session/conflict: open in another directory').code, 'RUN_SESSION_UNKNOWN')
  assert.equal(classifyRunSessionFailure('not found').code, 'RUN_SESSION_UNKNOWN')
  assert.equal(classifyRunSessionFailure('SessionReference is released').code, 'RUN_SESSION_RELEASED')
  const other = classifyRunSessionFailure('ETIMEDOUT')
  assert.equal(other.code, 'RUN_SESSION_UNAVAILABLE')
  // CR-02：兜底 reason 走 describeCode 人话，原文留在 technical（脱敏后）。
  assert.match(other.reason, /平台操作未完成/)
  assert.equal(other.reason.includes('ETIMEDOUT'), false)
  assert.equal(other.technical, 'ETIMEDOUT')
  assert.equal(classifyRunSessionFailure('   ').reason, '运行会话暂时不可载入。')
  assert.equal(RUN_SESSION_UNAVAILABLE_TITLE, 'runSession.unavailableTitle')
})

test('the run view projects anchored runs, never retains cross-home and never exposes RUN_SESSION_MISSING', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  const body = sliceBetween(
    text,
    'const openRunView = useCallback',
    '}, [api, onFocusRun, releaseRunReference, retainSessionById, withdrawRunView, workSessionId])',
  )
  // The association is decided from the run detail with the current host home.
  assert.match(body, /const association = associationFromRunDetail\(detail, \{/)
  assert.match(body, /isHostHome: hostHomeRef\.current/)
  // No associated session: read-only fallback, no retain, no RUN_SESSION_MISSING notice.
  const missing = sliceBetween(body, "if (association.status === 'unavailable') {", "if (association.status === 'projected') {")
  assert.match(missing, /setRunMode\(\{ runId: run\.runId, readOnly: true, projected: false, anchor: null \}\)/)
  assert.match(missing, /return/)
  assert.doesNotMatch(missing, /retainSessionById|setRunView\(|adoptWorkReference|setRunUnavailable\(|RUN_SESSION_MISSING|runSession\.missing/)
  // Anchor runs: projection mode; cross-home anchors are never retained.
  const projected = sliceBetween(body, "if (association.status === 'projected') {", 'const sessionId = association.sessionId')
  assert.match(projected, /setRunMode\(\{ runId: run\.runId, readOnly: false, projected: true, anchor: association\.anchor \}\)/)
  const guard = projected.indexOf('if (!association.retainable)')
  const retain = projected.indexOf('retainSessionById(association.sessionId)')
  assert.ok(guard >= 0 && retain > guard, 'the retainable guard precedes any retain of an anchor session')
  assert.doesNotMatch(projected, /setRunUnavailable|RUN_SESSION_MISSING/)
  // Only a successful legacy bound retain commits the run view.
  const success = body.slice(body.indexOf('const reference = await retainSessionById(sessionId)'))
  assert.match(success, /if \(swapSeqRef\.current !== seq\) \{ releaseRunReference\(reference\); return \}/)
  assert.match(success, /setRunView\(/)
  // A failed legacy retain is classified; it sets the honest reason and commits no view.
  const failure = body.slice(body.lastIndexOf('} catch (reason) {'))
  assert.match(failure, /classifyRunSessionFailure\(errorDetail\(reason\)\)/, 'QA-01：分类吃原文（errorDetail），展示层另走人话')
  assert.match(failure, /setRunUnavailable\(failure\)/)
  assert.doesNotMatch(failure, /setRunView\(|adoptWorkReference|retainSessionById/)
  // The center carries the explicit, role=alert notice, gated off the live run view (Work chat stays).
  assert.match(text, /className="ec-wb-run-unavailable" role="alert"/)
  assert.match(text, /\{runUnavailable && !runViewLive/)
})

// ── 2. Single-slot retain recipe: retain must adopt; only the page owns the Work-session slot ──

test('the way back is one synchronous retain → adopt → clear batch; a superseded run swap commits nothing', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  const body = sliceBetween(
    text,
    'const closeRunView = useCallback',
    '}, [adoptWorkReference, onFocusRun, retainWorkSession, workSessionId])',
  )
  const retain = body.indexOf('const reference = retainWorkSession(workSessionId)')
  const adopt = body.indexOf('adoptWorkReference(reference)')
  const clear = body.indexOf('setRunView(null)', adopt)
  assert.ok(retain >= 0 && adopt > retain && clear > adopt, 'retain → adopt → clear, in order')
  // No await / .then between the retain and the clear: the released run reference is never painted.
  assert.doesNotMatch(body.slice(retain, clear), /await|\.then\(/)
  // The single slot: a superseded swap releases only its own reference and commits nothing.
  assert.match(text, /if \(swapSeqRef\.current !== seq\) \{ releaseRunReference\(reference\); return \}/)
  // A run view renders only under the epoch it was opened in, and withdraws when the epoch moves.
  assert.match(text, /const runViewLive = runView !== null && runView\.epoch === workEpoch/)
  assert.match(text, /if \(runView && runView\.epoch !== workEpoch\) setRunView\(null\)/)
  // The way back re-retains through the page helper and adopts in the same batch.
  assert.match(text, /retainWorkSession\(workSessionId\)[\s\S]{0,120}adoptWorkReference\(reference\)[\s\S]{0,80}setRunView\(null\)/)
})

test('the Work session slot has one page-level writer; the run view never writes it (no dual owner)', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  // Epoch is bumped only by the two commit points: adopt-back and open/commit.
  assert.equal([...text.matchAll(/setWorkEpoch\(/g)].length, 2, 'exactly two epoch writers (adopt + commit)')
  const open = sliceBetween(
    text,
    'const openRunView = useCallback',
    '}, [api, onFocusRun, releaseRunReference, retainSessionById, withdrawRunView, workSessionId])',
  )
  assert.doesNotMatch(open, /setSessionWork\(|setWorkEpoch\(/, 'opening a run never writes the Work session slot')
  const close = sliceBetween(
    text,
    'const closeRunView = useCallback',
    '}, [adoptWorkReference, onFocusRun, retainWorkSession, workSessionId])',
  )
  assert.doesNotMatch(close, /setSessionWork\(|setWorkEpoch\(/, 'the way back adopts via the page helper, not a direct slot write')
  assert.match(text, /const closeSessionView = useCallback\(\(\) => \{ setSessionWork\(null\) \}, \[\]\)/)
})

test('the same Work is auto-bound at most once; an existing binding is never silently re-created', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  // The auto-bind effect short-circuits on an existing binding and runs once per Work.
  assert.match(text, /if \(!context \|\| boundSessionId \|\| bindBusy\) return/)
  assert.match(text, /if \(autoBindTried\.current === workId\) return/)
  assert.match(text, /autoBindTried\.current = workId/)
  // An explicit re-bind of an already-bound Work is a deliberate, confirmed action (kept as history),
  // never a silent second owner created by the automatic path.
  assert.match(text, /if \(boundSessionId\) \{[\s\S]{0,200}confirm\(/)
})

// ── 3. Submission observer stays post-hoc reconciliation: never intercepts or replays UNKNOWN ──

type Item = SubmissionItem
const base = (overrides: Partial<Item>): Item => ({
  submissionId: 'sub-1',
  workId: 'w1',
  domainId: 'd1',
  sessionId: 's1',
  requestId: 'req-1',
  inputDigest: 'a'.repeat(64),
  submittedBy: 'session:local',
  state: 'RECORDED',
  createdAt: '2026-11-12T00:00:00.000Z',
  updatedAt: '2026-11-12T00:00:00.000Z',
  ...overrides,
})

const fakeIo = (initial: SubmissionItem[]) => {
  const calls: string[] = []
  let current = [...initial]
  const io: SubmissionIo = {
    async list() { calls.push('list'); return current.map((item) => ({ ...item })) },
    async record(input) {
      calls.push(`record:${input.requestId}`)
      const existing = current.find((item) => item.requestId === input.requestId)
      if (existing) return existing
      const created = base({ requestId: input.requestId })
      current.push(created)
      return created
    },
    async acknowledge(submissionId, admission) {
      calls.push(`acknowledge:${submissionId}:${admission}`)
      current = current.map((item) => item.submissionId === submissionId ? { ...item, state: 'ACCEPTED', admission } : item)
      return current.find((item) => item.submissionId === submissionId)!
    },
    async consume(submissionId) {
      calls.push(`consume:${submissionId}`)
      current = current.map((item) => item.submissionId === submissionId ? { ...item, state: 'CONSUMED' } : item)
      return current.find((item) => item.submissionId === submissionId)!
    },
  }
  return { io, calls }
}

test('UNKNOWN and REJECTED receipts are surfaced honestly and never re-sent', async () => {
  for (const state of ['UNKNOWN', 'REJECTED'] as const) {
    const { io, calls } = fakeIo([base({ state })])
    const outcome = await new SubmissionCorrelator(io).observe({ requestId: 'req-1', seq: 9, text: 'x' })
    assert.deepEqual(outcome, { kind: 'unknown', submissionId: 'sub-1' })
    assert.deepEqual(calls, ['list'], `${state} must not record/acknowledge/consume (no automatic replay)`)
  }
})

test('the observer reconciles durable records idempotently and never blocks or replays a live submit', async () => {
  const consumed = fakeIo([base({ state: 'CONSUMED' })])
  assert.deepEqual(
    await new SubmissionCorrelator(consumed.io).observe({ requestId: 'req-1', seq: 7, text: 'x' }),
    { kind: 'already-consumed', submissionId: 'sub-1' },
  )
  assert.deepEqual(consumed.calls, ['list'])
  // The module documents its post-hoc semantics (not a DOM listener, not a second chat protocol).
  const observer = await source('../src/client/submission-observer.ts')
  assert.match(observer, /not a second chat protocol|nothing is intercepted, blocked or replayed/)
})

// ── 4. Server-authoritative: a cross-project/invisible run or artifact is an honest empty state ──

test('runs and artifacts come only from the server; a withheld (cross-project) result renders empty, never fabricated', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  // The rail list and the artifact list are set verbatim from the server response — no local rows.
  assert.match(text, /setRuns\(page\.items\)/)
  assert.match(text, /setRunsTotal\(page\.total\)/)
  assert.match(text, /setArtifacts\(result\.items\)/)
  // A failed artifact read clears the list and surfaces the server's error; it invents nothing.
  const artifacts = sliceBetween(
    text,
    'const result = await api.runArtifacts(selectedRunId)',
    '}, [api, selectedRunId, token])',
  )
  assert.match(artifacts, /setArtifacts\(result\.items\)/)
  assert.match(artifacts, /setArtifactsError\(errorDetail\(reason\)\)/, 'CR-01：座位持原文，ErrorBox 出人话+折叠详情')
  assert.match(artifacts, /setArtifacts\(\[\]\)/)
  // Empty / unreadable states are explicit and honest (the server withheld the rows; the UI says so).
  assert.match(text, /runs\.length === 0[\s\S]{0,80}t\('runHistory\.empty'\)/)
  assert.match(text, /该运行没有登记成果/)
  assert.match(text, /无法读取运行记录/)
})
