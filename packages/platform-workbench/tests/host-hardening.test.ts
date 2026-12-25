import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PlatformApiError, WorkbenchApi } from '../src/api.js'
import { controlIdentityHeaders, writeOriginAllowed } from '../src/index.js'
import {
  APP_LINK_UNAVAILABLE_NOTICE,
  RESTORE_UNAVAILABLE_NOTICE,
  accessRetryable,
  accessStateFrom,
  answerFailureFrom,
  appDeepLinkVerdict,
  restoreDecision,
  restoreFailureAction,
  restoreFailureTerminal,
  sha256Hex,
  verifyArtifactBytes,
} from '../src/client/host-hardening.js'

// D22 (lane W, synthetic slice): employee-host anti-bypass at the seams a browser can actually
// reach — a control-plane refusal is shown as a refusal (never as data or a silent retry), a
// rejected answer keeps the draft, a refresh restore does not rebuild a revoked conversation, a
// deep link does not silently retarget the create form, and a download is re-hashed before it is
// saved. Real-host behaviour is NOT_RUN (S4 / D22 verifies it against a live host).

const source = (rel: string): Promise<string> =>
  readFile(new URL(rel, import.meta.url), 'utf8')

const sliceBetween = (text: string, from: string, to: string): string => {
  const start = text.indexOf(from)
  const end = text.indexOf(to, start + from.length)
  assert.ok(start >= 0 && end > start, `missing source region: ${from}`)
  return text.slice(start, end)
}

const response = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
})

// ── 1. An over-privilege read is a refusal: stable code, no rows, no silent retry ─────────────

test('a control-plane 403 on a Work read surfaces as a terminal refusal with the server code', async () => {
  const requests: string[] = []
  const api = new WorkbenchApi('/platform-workbench', async (input: string) => {
    requests.push(input)
    return response(403, { ok: false, code: 'WORK_FORBIDDEN', detail: 'another project' })
  })
  let caught: unknown
  try {
    await api.workContext('w-other-project')
  } catch (reason) {
    caught = reason
  }
  assert.ok(caught instanceof PlatformApiError)
  assert.equal(caught.status, 403)
  assert.equal(caught.code, 'WORK_FORBIDDEN')
  const state = accessStateFrom(caught)
  assert.equal(state.kind, 'denied')
  assert.equal(state.retry, false)
  assert.equal(accessRetryable(state), false)
  // QA-01：401/403/404 句式保留，原始 code 不再内嵌进消息（诊断字段 state.code 仍带原文）。
  assert.match(state.message, /该请求被服务端拒绝/)
  assert.equal(state.message.includes('WORK_FORBIDDEN'), false)
  assert.equal(state.code, 'WORK_FORBIDDEN')
  // A refusal is requested once; nothing retries it behind the employee's back.
  assert.equal(requests.length, 1)
})

test('401/403 and 404 are terminal, other failures are a manually retryable transient', () => {
  assert.equal(accessStateFrom(new PlatformApiError('AUTH_REQUIRED', 401)).kind, 'denied')
  assert.equal(accessStateFrom(new PlatformApiError('WORK_FORBIDDEN', 403)).kind, 'denied')
  const missing = accessStateFrom(new PlatformApiError('WORK_NOT_FOUND', 404))
  assert.equal(missing.kind, 'missing')
  assert.equal(accessRetryable(missing), false)
  const transient = accessStateFrom(new PlatformApiError('CONTROL_PLANE_UNREACHABLE', 502))
  assert.equal(transient.kind, 'failed')
  assert.equal(accessRetryable(transient), true)
  const network = accessStateFrom(new Error('fetch failed'))
  assert.equal(network.kind, 'failed')
  assert.equal(network.retry, true)
  assert.equal(accessStateFrom('x').kind, 'failed')
})

test('the Work detail renders the refusal with its code and offers no retry for a terminal read', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  // Load failures are classified instead of flattened into a raw string.
  assert.match(text, /setContextError\(accessStateFrom\(reason\)\)/)
  // The refusal and its code are shown; the rows are only ever the server's.
  assert.match(text, /无法读取工作上下文：\$\{contextError\.message\}/)
  // Retry exists only for the transient class — a 403/404 has no retry control at all.
  assert.match(text, /accessRetryable\(contextError\) \? \{ onRetry: \(\) => void loadContext\(\) \} : \{\}/)
  // A refused artifact read clears the list first (honest empty), then names the refusal.
  const artifacts = sliceBetween(text, 'const loadArtifacts = useCallback', '}, [api])')
  assert.match(artifacts, /setArtifacts\(\[\]\)/)
  assert.match(artifacts, /setArtifactsError\(accessStateFrom\(reason\)\)/)
  assert.match(text, /无法读取成果：\$\{artifactsError\.message\}/)
  assert.match(text, /accessRetryable\(artifactsError\) \? \{ onRetry/)
})

// ── 2. A rejected (non-owner) answer: failure shown, draft kept, never auto-resent ───────────

test('a control-plane 403 on answering is a terminal failure that keeps the draft', async () => {
  const api = new WorkbenchApi('/platform-workbench', async () => response(403, {
    ok: false,
    code: 'INTERACTION_NOT_OWNER',
    detail: 'only the session owner may answer',
  }))
  let caught: unknown
  try {
    await api.answerInteraction('i-1', [{ id: 'q1', selected: ['同意'], custom: '补充说明' }])
  } catch (reason) {
    caught = reason
  }
  assert.ok(caught instanceof PlatformApiError)
  const failure = answerFailureFrom(caught)
  assert.equal(failure.kind, 'forbidden')
  assert.equal(failure.keepDraft, true)
  assert.equal(failure.autoResend, false)
  assert.equal(failure.retry, false)
  // QA-01：拒绝句式保留、草稿保留语义不变；原始 code 只在 failure.code 诊断字段。
  assert.match(failure.message, /答复被服务端拒绝/)
  assert.equal(failure.message.includes('INTERACTION_NOT_OWNER'), false)
  assert.equal(failure.code, 'INTERACTION_NOT_OWNER')
  assert.match(failure.message, /已保留/)
})

test('closed/missing answers are terminal; a transient failure may be retried by hand', () => {
  assert.equal(answerFailureFrom(new PlatformApiError('INTERACTION_CLOSED', 409)).kind, 'closed')
  assert.equal(answerFailureFrom(new PlatformApiError('INTERACTION_CLOSED', 409)).retry, false)
  assert.equal(answerFailureFrom(new PlatformApiError('INTERACTION_NOT_FOUND', 404)).kind, 'missing')
  const transient = answerFailureFrom(new PlatformApiError('CONTROL_PLANE_UNREACHABLE', 502))
  assert.equal(transient.kind, 'failed')
  assert.equal(transient.retry, true)
  for (const failure of [
    answerFailureFrom(new PlatformApiError('X', 403)),
    answerFailureFrom(new PlatformApiError('X', 409)),
    answerFailureFrom(new PlatformApiError('X', 502)),
    answerFailureFrom(new Error('fetch failed')),
  ]) {
    assert.equal(failure.keepDraft, true)
    assert.equal(failure.autoResend, false)
  }
})

test('the interaction panel keeps the draft on failure and disables a terminal question', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  const answer = sliceBetween(text, 'const answer = async (item: InteractionItem) => {', '\n  return (')
  const failure = sliceBetween(answer, '} catch (reason) {', '} finally {')
  assert.match(failure, /answerFailureFrom\(reason\)/)
  // No draft clear, no automatic re-read and no re-send in the failure path.
  assert.doesNotMatch(failure, /setValues|setError|load\(\)|onChanged|answerInteraction/)
  assert.match(text, /\{answerFailure \? <p className="ec-wb-error-text" role="alert">\{answerFailure\.failure\.message\}<\/p> : null\}/)
  assert.match(text, /disabled=\{busy === item\.interactionId \|\| \(answerFailure\?\.interactionId === item\.interactionId && !answerFailure\.failure\.retry\)\}/)
})

// ── 3. Refresh/deep-link restore: a revoked Work is unavailable, never rebuilt ───────────────

test('a silent restore of a Work without a live session is unavailable, not a new conversation', () => {
  assert.deepEqual(restoreDecision({ silent: true, archived: false, hasSession: false }), {
    open: 'unavailable',
    notice: RESTORE_UNAVAILABLE_NOTICE,
  })
  // A session that still exists is reopened; an archived Work stays read-only.
  assert.deepEqual(restoreDecision({ silent: true, archived: false, hasSession: true }), { open: 'session' })
  assert.deepEqual(restoreDecision({ silent: true, archived: true, hasSession: true }), { open: 'detail' })
  // An explicit click may still open the detail page (which explains the binding step).
  assert.deepEqual(restoreDecision({ silent: false, archived: false, hasSession: false }), { open: 'detail' })
  assert.match(RESTORE_UNAVAILABLE_NOTICE, /未重建/)
})

test('openWork routes the restore through the decision and rebuilds nothing on unavailable', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  const open = sliceBetween(
    text,
    'const openWork = useCallback',
    '}, [api, retainKnownSession, watchWorkSession, releaseSession, commitWorkSession])',
  )
  assert.match(open, /const decision = restoreDecision\(\{/)
  // A new navigation always clears the previous status line — an old failure notice can never sit
  // above a view the employee has since reached.
  assert.match(open.slice(0, open.indexOf('try {')), /setNotice\(''\)/)
  const unavailable = sliceBetween(
    open,
    "if (decision.open === 'unavailable') {",
    "if (decision.open === 'detail') {",
  )
  assert.match(unavailable, /setNotice\(\{ copy: 'restore\.unavailable' \}\)/)
  assert.match(unavailable, /invalidateRestore\(\)/)
  assert.match(unavailable, /return/)
  assert.doesNotMatch(unavailable, /openDetail|retainKnownSession|createSession|bindWorkSession/)
  // The detail branch keeps the explicit-click explanation; the session branch is the only one
  // that may retain. The unbound notice states that nothing was created.
  const detail = sliceBetween(open, "if (decision.open === 'detail') {", 'if (!sessionId) return')
  assert.match(detail, /context\.work\.state === 'ARCHIVED'/)
  assert.match(detail, /setNotice\(\{ copy: 'restore\.archived' \}\)/)
  assert.match(detail, /setNotice\(\{ copy: 'restore\.unbound' \}\)/)
  assert.doesNotMatch(detail, /正在为这项工作创建对话/)
  assert.doesNotMatch(detail, /retainKnownSession|createSession/)
  // A restore that throws reports the saved view as unavailable instead of swallowing it; a
  // transient failure retains the TARGET coordinate and returns to the entry.
  const failure = open.slice(open.indexOf('} catch (reason) {'))
  assert.match(failure, /const action = restoreFailureAction\(reason\)/)
  assert.match(failure, /setNotice\(\{ copy: action\.copy \}\)/)
  assert.match(failure, /if \(action\.clear\) invalidateRestore\(\)/)
  assert.match(failure, /writePersistedView\(coordinateFor\(\{/)
  assert.match(failure, /resetView\(\)/)
  assert.match(text, /if \(restoring \|\| preserveRestore\.current\) return/)
  assert.doesNotMatch(open, /!intent.current\(\) && !silent/)
  const missingDomain = sliceBetween(open, 'if (!context.binding?.domainId)', 'const reference = await retainKnownSession')
  assert.match(missingDomain, /setNotice\(\{ copy: 'restore\.domain' \}\)/)
  assert.match(missingDomain, /if \(silent\) invalidateRestore\(\)/)
  assert.doesNotMatch(missingDomain, /createSession|bindWorkSession/)
  const invalidate = sliceBetween(text, 'const resetView =', 'const openWork =')
  assert.match(invalidate, /const invalidateRestore =/)
  assert.match(invalidate, /clearInvalidView\(\)/)
  assert.match(invalidate, /resetView\(\)/)
})

test('a transient silent restore keeps the target coordinate and leaves the entry, never the old view', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  const invalidate = sliceBetween(text, 'const resetView =', 'const openWork =')
  const reset = sliceBetween(invalidate, 'const resetView =', 'const invalidateRestore =')
  assert.match(reset, /setPage\('works'\)/)
  assert.match(reset, /setSessionWork\(null\)/)
  assert.match(reset, /setHistorySession\(null\)/)
  assert.match(reset, /setDetailWork\(null\)/)
  assert.match(reset, /setFocusRunId\(undefined\)/)
  assert.match(reset, /closeCreate\(\)/)
  // The history-session and detail restores classify failures exactly like the Work restore and
  // write the target coordinate the URL names before returning to the entry.
  const history = sliceBetween(
    text,
    'const openHistorySession = useCallback',
    '}, [retainKnownSession, releaseSession, closeCreate])',
  )
  const historyFailure = history.slice(history.indexOf('} catch (reason) {'))
  assert.match(historyFailure, /restoreFailureAction\(reason\)/)
  assert.match(historyFailure, /writePersistedView\(coordinateFor\(\{ historySessionId: sessionId, historySessionTitle: title \}\)\)/)
  assert.match(historyFailure, /resetView\(\)/)
  const detail = sliceBetween(text, 'const restoreDetail = async', '// ── Refresh survival')
  assert.match(detail, /const action = restoreFailureAction\(reason\)/)
  assert.match(detail, /writePersistedView\(coordinateFor\(\{ detailWorkId: workId/)
  assert.match(detail, /resetView\(\)/)
  // The boot restore applies the same rule against the saved coordinate.
  const boot = sliceBetween(text, 'const saved = savedViewRef.current', '})().finally(finish)')
  assert.match(boot, /const action = restoreFailureAction\(reason\)/)
  assert.match(boot, /writePersistedView\(saved\)/)
  assert.match(boot, /resetView\(\)/)
})

test('restore notices are stored as copy keys and translated at render time', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  assert.match(text, /type PageNotice = \{ copy: CopyKey \} \| \{ text: string \}/)
  assert.match(text, /const \[notice, setNoticeState\] = useState<PageNotice \| null>\(null\)/)
  assert.match(text, /const noticeText = notice === null \? '' : \('text' in notice \? notice\.text : t\(notice\.copy, preferences\.locale\)\)/)
  const rendered = text.match(/\{networkHint \|\| noticeText \?/g) ?? []
  assert.equal(rendered.length, 2, 'both shell layouts must render the translated notice')
  assert.match(text, /\{networkHint \|\| noticeText \? <p className="ec-wb-status" role="status" aria-live="polite">\{networkHint \|\| noticeText\}<\/p> : null\}/)
  // No restore notice is authored at raise time any more.
  assert.doesNotMatch(text, /setNotice\(t\('restore\./)
})

test('an archived deep link canonicalises its history entry instead of pushing a dead #/work URL', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  const mirror = sliceBetween(text, 'const hash = viewToHash(view)', '} catch {')
  // The same Work's work→detail rewrite is a canonicalisation of the CURRENT entry: replace it.
  // Only a read-only (archived) target qualifies; an active console→detail stays a push.
  assert.match(mirror, /isCoordinateCanonicalisation\(globalThis\.location\.hash, view, \{/)
  assert.match(mirror, /targetIsReadOnly: detailWork\?\.state === 'ARCHIVED'/)
  assert.match(mirror, /if \(key !== lastKeyRef\.current && !canonical\) globalThis\.history\?\.pushState\(null, '', url\)/)
  assert.match(mirror, /else globalThis\.history\?\.replaceState\(null, '', url\)/)
  assert.match(mirror, /lastKeyRef\.current = key/)
})

test('a failed silent restore decides clear vs keep from the transport class alone', () => {
  assert.deepEqual(restoreFailureAction(new PlatformApiError('WORK_NOT_FOUND', 404)), {
    clear: true, keep: false, copy: 'restore.unavailable',
  })
  assert.deepEqual(restoreFailureAction(new PlatformApiError('WORK_FORBIDDEN', 403)), {
    clear: true, keep: false, copy: 'restore.unavailable',
  })
  assert.deepEqual(restoreFailureAction(new PlatformApiError('AUTH_REQUIRED', 401)), {
    clear: true, keep: false, copy: 'restore.unavailable',
  })
  assert.deepEqual(restoreFailureAction(new Error('unknown session synthetic')), {
    clear: true, keep: false, copy: 'restore.unavailable',
  })
  assert.deepEqual(restoreFailureAction(new Error('fetch failed')), {
    clear: false, keep: true, copy: 'restore.transient',
  })
  assert.deepEqual(restoreFailureAction(new PlatformApiError('UPSTREAM_UNAVAILABLE', 503)), {
    clear: false, keep: true, copy: 'restore.transient',
  })
})

// ── 4. A deep link to an application outside the approved catalogue is stated, not retargeted ─

test('a deep-linked application missing from the catalogue is reported as unavailable', () => {
  assert.deepEqual(appDeepLinkVerdict(['a|1', 'b|2'], 'a|1'), { appKey: 'a|1', unavailable: '' })
  assert.deepEqual(appDeepLinkVerdict(['a|1'], undefined), { appKey: '', unavailable: '' })
  assert.deepEqual(appDeepLinkVerdict(['a|1'], 'revoked|9'), {
    appKey: '',
    unavailable: APP_LINK_UNAVAILABLE_NOTICE,
  })
  assert.match(APP_LINK_UNAVAILABLE_NOTICE, /获准目录/)
})

test('the create form reports the unavailable deep link and does not fall back to another app', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  const effect = sliceBetween(text, 'const keys = catalog.map', '}, [catalog, catalogState, initialAppKey])')
  assert.match(effect, /appDeepLinkVerdict\(keys, initialAppKey\)/)
  assert.match(effect, /setAppUnavailable\(verdict\.unavailable\)/)
  assert.doesNotMatch(effect, /catalog\[0\]/)
  assert.match(text, /\{appUnavailable \? <p className="ec-wb-error-text" role="alert">\{appUnavailable\}<\/p> : null\}/)
})

// ── 5. Downloads and external writes: verified bytes, refused cross-origin writes ────────────

test('a downloaded artifact is refused when it does not match the sealed digest', async () => {
  const bytes = new TextEncoder().encode('sealed artifact bytes')
  const digest = await sha256Hex(bytes)
  assert.deepEqual(await verifyArtifactBytes(bytes, digest), { ok: true, digest })
  const mismatch = await verifyArtifactBytes(bytes, 'f'.repeat(64))
  assert.equal(mismatch.ok, false)
  if (!mismatch.ok) {
    assert.equal(mismatch.code, 'ARTIFACT_DIGEST_MISMATCH')
    assert.match(mismatch.detail, /拒绝保存/)
  }
  const missing = await verifyArtifactBytes(bytes, '')
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.equal(missing.code, 'ARTIFACT_DIGEST_MISSING')
  assert.equal((await verifyArtifactBytes(bytes, null)).ok, false)
})

test('sha256Hex hashes exactly the bytes it is given, including an offset view', async () => {
  // Known vector: SHA-256("abc").
  assert.equal(await sha256Hex(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  // A pooled Buffer view must not hash the unrelated bytes around it.
  const pooled = Buffer.from('xxabc')
  assert.equal(await sha256Hex(pooled.subarray(2)), await sha256Hex(new TextEncoder().encode('abc')))
})

test('saveArtifact verifies the bytes before handing anything to the browser save flow', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  const body = sliceBetween(text, 'async function saveArtifact', '/** Freshness line')
  const verify = body.indexOf('verifyArtifactBytes(bytes, digest)')
  const refuse = body.indexOf('if (!verification.ok) throw new Error')
  const save = body.indexOf('URL.createObjectURL')
  assert.ok(verify >= 0 && refuse > verify && save > refuse, 'verify → refuse → save, in order')
  assert.match(body, /const digest = expectedDigest \?\? await recordedArtifactDigest\(runId, name\)/)
  // Both in-page download buttons pass the digest they already hold; the brief keeps the shared
  // verified path (D28's download re-verification depends on it).
  assert.match(text, /downloadArtifact\(selectedRun\.runId, artifact\.name, artifact\.digest\)/)
  assert.match(text, /saveArtifact\(selectedRun\.runId, artifact\.name, artifact\.digest\)/)
  assert.match(text, /onDownload=\{\(runId, name\) => saveArtifact\(runId, name\)\}/)
})

test('a cross-origin write is refused by the host proxy (the only external-entry guard)', () => {
  assert.equal(writeOriginAllowed({ headers: new Headers({ origin: 'https://evil.example', host: '127.0.0.1:3095' }) }), false)
  assert.equal(writeOriginAllowed({ headers: new Headers({ 'sec-fetch-site': 'cross-site', host: '127.0.0.1:3095' }) }), false)
  assert.equal(writeOriginAllowed({ headers: new Headers({ origin: 'http://127.0.0.1:3095', host: '127.0.0.1:3095' }) }), true)
  assert.equal(writeOriginAllowed({ headers: new Headers({ host: '127.0.0.1:3095' }) }), true)
})

test('restore preserves transport failures but invalidates refused and missing coordinates', () => {
  for (const status of [401, 403, 404]) assert.equal(restoreFailureTerminal(new PlatformApiError('REFUSED', status)), true)
  for (const status of [408, 429, 500, 502, 503]) assert.equal(restoreFailureTerminal(new PlatformApiError('TRANSIENT', status)), false)
  assert.equal(restoreFailureTerminal(new Error('fetch failed')), false)
  assert.equal(restoreFailureTerminal(new Error('unknown session synthetic')), true)
})

test('control identity precheck forwards only credentials and drops forgeable x-dsh-* assertions (W-01)', () => {
  const req = {
    headers: {
      authorization: 'Bearer browser-credential',
      cookie: 'dsh-session=opaque-value',
      'x-dsh-subject': 'forged-admin',
      'x-dsh-org': 'forged-org',
      'x-dsh-region': 'forged-region',
      'x-dsh-roles': 'administrator',
      accept: 'application/json',
    },
  } as never
  assert.deepEqual(controlIdentityHeaders(req), {
    authorization: 'Bearer browser-credential',
    cookie: 'dsh-session=opaque-value',
  })
  // 非字符串值（如重复头）同样不得复制：只有标量凭据原样转发。
  const arrayReq = { headers: { authorization: ['a', 'b'], cookie: undefined } } as never
  assert.deepEqual(controlIdentityHeaders(arrayReq), {})
})
