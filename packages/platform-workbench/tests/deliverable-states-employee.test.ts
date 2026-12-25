import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { PlatformApiError } from '../src/api.js'
import { WORKBENCH_CSS } from '../src/client/styles.js'
import { accessRetryable, accessStateFrom, restoreDecision } from '../src/client/host-hardening.js'
import { hashToView, viewToHash } from '../src/client/view-state.js'
import {
  DELIVERABLE_GLYPHS,
  deliverableState,
  deliveryPackageDeliverable,
  downloadEvidence,
  downloadEvidenceLine,
  runDeliverableEligible,
  type DeliverableKind,
} from '../src/client/deliverable-states.js'

// D28（泳道 W，合成切片）：员工能分清「技术成功 / 业务复核 / 已撤回 / 不可用」四个服务端事实，
// 历史坐标可恢复、不可用状态复用 D22 判定，下载前摘要复验并留下（工件修订 + 核对时间）证据。
// 窄屏 / 刷新 / 重连三场景在纯逻辑与源码断言内复验；真实宿主与浏览器行为 NOT_RUN。

const source = (rel: string): Promise<string> => readFile(new URL(rel, import.meta.url), 'utf8')

const sliceBetween = (text: string, from: string, to: string): string => {
  const start = text.indexOf(from)
  const end = text.indexOf(to, start + from.length)
  assert.ok(start >= 0 && end > start, `missing source region: ${from}`)
  return text.slice(start, end)
}

// ── 1. 四态区分：技术成功 ≠ 业务复核 ≠ 已撤回 ≠ 不可用 ────────────────────────────────────

test('the four conclusion states are distinct in kind, label and icon', () => {
  const technical = deliverableState({ runState: 'SUCCEEDED', review: null })
  const review = deliverableState({ runState: 'SUCCEEDED', review: 'APPROVED' })
  const withdrawn = deliverableState({ delivery: 'WITHDRAWN' })
  const unavailable = deliverableState({ access: accessStateFrom(new PlatformApiError('WORK_FORBIDDEN', 403)) })

  assert.equal(technical.kind, 'technical-success')
  assert.equal(review.kind, 'business-review')
  assert.equal(withdrawn.kind, 'withdrawn')
  assert.equal(unavailable.kind, 'unavailable')

  const kinds: DeliverableKind[] = [technical.kind, review.kind, withdrawn.kind, unavailable.kind]
  assert.equal(new Set(kinds).size, 4, 'four conclusion states never collapse into one another')
  assert.equal(new Set([technical.icon, review.icon, withdrawn.icon, unavailable.icon]).size, 4,
    'each conclusion state keeps its own glyph — colour never carries the meaning alone')

  const labels = [technical.label, review.label, withdrawn.label, unavailable.label]
  assert.equal(new Set(labels).size, 4)
  assert.match(technical.label, /技术成功/)
  assert.doesNotMatch(technical.label, /复核通过|已撤回|不可用/, 'technical success must not read as review/withdrawal/unavailability')
  assert.match(review.label, /业务复核已通过/)
  assert.doesNotMatch(review.label, /技术成功|已撤回|不可用/)
  assert.match(withdrawn.label, /已撤回/)
  assert.doesNotMatch(withdrawn.label, /技术成功|复核通过|不可用/)
  assert.match(unavailable.label, /不可用/)
  assert.doesNotMatch(unavailable.label, /技术成功|复核通过|已撤回/)
  for (const state of [technical, review, withdrawn, unavailable]) {
    assert.ok(state.hint.length > 0, 'every state states what it does not mean')
  }
})

test('a recorded review outranks technical success; a withdrawal outranks an earlier approval', () => {
  assert.equal(deliverableState({ runState: 'SUCCEEDED', review: 'REQUESTED' }).kind, 'business-review')
  assert.equal(deliverableState({ runState: 'SUCCEEDED', review: 'APPROVED' }).kind, 'business-review')
  const rejected = deliverableState({ runState: 'SUCCEEDED', review: 'REJECTED' })
  assert.equal(rejected.kind, 'business-review')
  assert.match(rejected.label, /未通过/, 'a rejected review is not silently called withdrawn')
  assert.equal(deliverableState({ runState: 'SUCCEEDED', review: 'APPROVED', delivery: 'WITHDRAWN' }).kind, 'withdrawn')
  assert.equal(deliverableState({ delivery: 'SUPERSEDED' }).kind, 'withdrawn')
  assert.match(deliverableState({ delivery: 'SUPERSEDED' }).label, /已被替代/)
})

test('review "not read" and review "read and none" are different statements', () => {
  const notRead = deliverableState({ runState: 'SUCCEEDED' })
  const none = deliverableState({ runState: 'SUCCEEDED', review: null })
  assert.equal(notRead.kind, 'technical-success')
  assert.equal(none.kind, 'technical-success')
  assert.notEqual(notRead.label, none.label)
  assert.match(notRead.label, /复核状态未读取/)
  assert.match(none.label, /未发起业务复核/)
  for (const state of [notRead, none]) assert.doesNotMatch(state.label, /已通过|待复核/)
})

test('non-conclusions stay honest: candidate, not produced, unrecorded and interrupted reads', () => {
  const pending = deliverableState({ runState: 'RUNNING' })
  assert.equal(pending.kind, 'pending')
  assert.match(pending.label, /候选/)

  const failed = deliverableState({ runState: 'FAILED' })
  assert.equal(failed.kind, 'not-produced')
  assert.notEqual(failed.kind, 'technical-success', 'a failed run never renders as technical success')
  assert.equal(failed.tone, 'error')
  const cancelled = deliverableState({ runState: 'CANCELLED' })
  assert.equal(cancelled.kind, 'not-produced')
  assert.match(cancelled.label, /已取消/)

  // Nothing recorded is shown as unknown — never guessed into a conclusion.
  for (const facts of [{}, { runState: undefined }, { runState: null }, { runState: 'UNKNOWN' }, { runState: 'NOT_A_STATE' }]) {
    const state = deliverableState(facts)
    assert.equal(state.kind, 'unknown', `${JSON.stringify(facts)} must stay unknown`)
    assert.doesNotMatch(state.label, /成功|通过/)
  }
  // A transient (reconnect) read failure is an interrupted read, not "unavailable" and not "success".
  const transient = deliverableState({ access: accessStateFrom(new Error('fetch failed')) })
  assert.equal(transient.kind, 'unknown')
  assert.match(transient.label, /未读取/)
  assert.doesNotMatch(transient.label, /不可用|成功/)
  // Only the D22 terminal refusals are unavailable.
  assert.equal(deliverableState({ access: accessStateFrom(new PlatformApiError('WORK_NOT_FOUND', 404)) }).kind, 'unavailable')
})

test('every state icon has its own glyph and only concluded runs earn a badge', () => {
  assert.equal(new Set(Object.values(DELIVERABLE_GLYPHS)).size, Object.keys(DELIVERABLE_GLYPHS).length,
    'one glyph per icon token')
  assert.ok(Object.values(DELIVERABLE_GLYPHS).every((glyph) => glyph.length > 0))
  for (const state of ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN']) assert.equal(runDeliverableEligible(state), true)
  for (const state of ['QUEUED', 'STARTING', 'RUNNING', 'WAITING_FOR_USER', 'FINALIZING', 'CANCELLING', undefined, '']) {
    assert.equal(runDeliverableEligible(state), false)
  }
})

test('delivery packages map lifecycle and the review snapshot at seal time', () => {
  const sealed = deliveryPackageDeliverable({ state: 'SEALED', manifest: { review: null } as never })
  assert.equal(sealed.kind, 'pending')
  assert.match(sealed.label, /封存候选/)
  const approved = deliveryPackageDeliverable({
    state: 'DELIVERED',
    manifest: { review: { reviewId: 'r', state: 'APPROVED', updatedAt: '2026-11-26T00:00:00.000Z' } } as never,
  })
  assert.equal(approved.kind, 'business-review')
  assert.match(approved.label, /已通过/)
  const unreviewed = deliveryPackageDeliverable({ state: 'RECEIVED', manifest: { review: null } as never })
  assert.equal(unreviewed.kind, 'technical-success')
  assert.match(unreviewed.label, /未复核/)
  assert.equal(deliveryPackageDeliverable({ state: 'WITHDRAWN', manifest: { review: null } as never }).kind, 'withdrawn')
})

// ── 2. 历史定位：?work=&run= 深链、归档只读恢复、停用不可用（复用 D22） ─────────────────────

test('a ?work=&run= deep link round-trips and restores an archived Work as the read-only detail', () => {
  const coordinate = { sessionWorkId: 'work-1', focusRunId: 'run-9' }
  assert.deepEqual(hashToView('#/work/work-1?run=run-9'), coordinate)
  assert.deepEqual(hashToView(viewToHash(coordinate)), coordinate)
  assert.deepEqual(hashToView('#/detail/work-2?run=run-9'), { detailWorkId: 'work-2', focusRunId: 'run-9' })
  // Archived Works always restore as the read-only detail page, with the focused run preserved.
  assert.deepEqual(restoreDecision({ silent: true, archived: true, hasSession: true }), { open: 'detail' })
  assert.deepEqual(restoreDecision({ silent: true, archived: true, hasSession: false }), { open: 'detail' })
  assert.deepEqual(restoreDecision({ silent: true, archived: false, hasSession: true }), { open: 'session' })
})

test('a disabled/unavailable Work is reported unavailable through the D22 decision, never rebuilt', () => {
  const missing = accessStateFrom(new PlatformApiError('WORK_NOT_FOUND', 404))
  assert.equal(missing.kind, 'missing')
  assert.equal(accessRetryable(missing), false)
  assert.equal(deliverableState({ access: missing }).kind, 'unavailable')
  // A silent restore without a live session is unavailable; it never creates a replacement.
  assert.deepEqual(restoreDecision({ silent: true, archived: false, hasSession: false }), {
    open: 'unavailable',
    notice: '上次打开的会话已不可用（可能已撤权、已归档或会话已不存在）；内容未重建，请从工作列表重新打开。',
  })
  assert.deepEqual(restoreDecision({ silent: false, archived: false, hasSession: false }), { open: 'detail' })
})

test('the page keeps the focused run through the archived detail and the boot restore', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  const open = sliceBetween(
    text,
    'const openWork = useCallback',
    '}, [api, retainKnownSession, watchWorkSession, releaseSession, commitWorkSession])',
  )
  const detail = sliceBetween(open, "if (decision.open === 'detail') {", 'if (!sessionId) return')
  assert.match(detail, /openDetail\(\{/, 'the archived branch opens the read-only detail')
  assert.match(detail, /\}, options\?\.focusRunId\)/, 'the deep-linked run stays focused on the archived detail')
  // Boot restore resolves a saved detail coordinate and reopens it with its focused run.
  assert.match(text, /restoreDetail\(detailWorkId, focusRunId\)/)
  assert.match(text, /const work = await resolveWork\(workId\)/)
  assert.match(text, /if \(intent.current\(\)\) openDetail\(work, runId\)/)
  // Deep links are ids only and the page mirrors the coordinate back to the hash.
  assert.match(text, /const fromHash = hashToView\(globalThis\.location\?\.hash \?\? ''\)\n\s+savedViewRef\.current = fromHash \?\? readPersistedView\(\)/)
  assert.match(text, /if \(view\.sessionWorkId\) void openWork\(view\.sessionWorkId, \{ focusRunId: view\.focusRunId, silent: true \}\)/)
})

// ── 3. 下载证据收口：验签 → 保存 → 工件修订 + 核对时间可见 ───────────────────────────────────

test('a verified download carries the artifact revision and the moment it was checked', () => {
  const digest = 'a'.repeat(64)
  const evidence = downloadEvidence({
    name: 'listing.xlsx',
    revision: 7,
    sealedDigest: digest,
    verifiedDigest: digest.toUpperCase(),
    verifiedAt: '2026-11-26T08:30:00.000Z',
  })
  assert.equal(evidence.matched, true)
  assert.equal(evidence.revision, 7)
  const line = downloadEvidenceLine(evidence, '2026-11-26 16:30')
  assert.match(line, /摘要核对通过/)
  assert.match(line, /工件修订 7/)
  assert.match(line, /已封存摘要 a{12}…/)
  assert.match(line, /核对摘要 a{12}…/)
  assert.match(line, /核对于 2026-11-26 16:30/)
})

test('a digest mismatch is evidence of refusal, and an unrecorded revision is not invented', () => {
  const mismatch = downloadEvidence({
    name: 'listing.xlsx',
    revision: undefined,
    sealedDigest: 'a'.repeat(64),
    verifiedDigest: 'b'.repeat(64),
    verifiedAt: '2026-11-26T08:30:00.000Z',
  })
  assert.equal(mismatch.matched, false)
  assert.equal(mismatch.revision, null)
  const line = downloadEvidenceLine(mismatch, '2026-11-26 16:30')
  assert.match(line, /摘要核对不符/)
  assert.match(line, /工件修订未记录/)
  // The sealed and the recomputed digest stay separately visible — never one shown for the other.
  assert.match(line, /已封存摘要 a{12}…/)
  assert.match(line, /核对摘要 b{12}…/)
  assert.equal(downloadEvidence({ name: 'x', sealedDigest: '', verifiedDigest: '', verifiedAt: '' }).matched, false)
})

test('the page saves only verified bytes and shows the evidence record beside the artifacts', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  const body = sliceBetween(text, 'async function saveArtifact', '/** Freshness line')
  const verify = body.indexOf('verifyArtifactBytes(bytes, digest)')
  const refuse = body.indexOf('if (!verification.ok) throw new Error')
  const save = body.indexOf('URL.createObjectURL')
  assert.ok(verify >= 0 && refuse > verify && save > refuse, 'verify → refuse → save, in order')
  assert.match(body, /const verifiedAt = new Date\(\)\.toISOString\(\)/)
  assert.match(body, /return \{ digest: verification\.digest, verifiedAt \}/)
  // Both artifact lists render the record with the formatted check time.
  assert.match(text, /data-testid="download-evidence">下载记录：\{downloadEvidenceLine\(downloadRecord, formatTime\(downloadRecord\.verifiedAt\)\)\}/)
  // Downloads keep the D22-verified call shape and the evidence reads the selected run's revision.
  assert.match(text, /downloadArtifact\(selectedRun\.runId, artifact\.name, artifact\.digest\)/)
  assert.match(text, /selectedRunRevisionRef\.current = selectedRun\?\.snapshot\?\.revision/)
  assert.match(text, /revision: selectedRunRevisionRef\.current/)
  assert.match(text, /revision: selectedRun\.snapshot\?\.revision/)
  // The failure path keeps the refusal text and never records success evidence.
  assert.match(text, /setDownloadNotice\(`下载失败：\$\{errorText\(reason\)\}`\)/)
})

// ── 4. 四态接入点：复核面板、交付包、运行行与成果卡 ────────────────────────────────────────

test('the review panel waits for the review read before saying anything about review', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  const panel = sliceBetween(text, 'function ReviewPanel', 'function RunInputsCard')
  assert.match(panel, /const \[loaded, setLoaded\] = useState\(false\)/)
  assert.match(panel, /setItems\(\(await api\.runReviews\(run\.runId\)\)\.items\)[\s\S]{0,120}setLoaded\(true\)/)
  assert.match(panel, /const reviewState = loaded \? \(latestDecision\?\.state \?\? open\?\.state \?\? null\) : undefined/)
  assert.match(panel, /deliverableState\(\{ runState: state, review: reviewState \}\)/)
  assert.match(panel, /<DeliverableBadge state=\{deliverable\} \/>/)
  assert.match(panel, /\{!loaded \? '复核状态未读取' : open \? '待复核'/)
  assert.match(panel, /\{!loaded\s*\n\s*\? '复核状态未读取'/)
})

test('run rows, package rows and artifact cards render the mapped state, not a hand-written badge', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  const rail = sliceBetween(text, '<aside className="ec-wb-console-rail"', '</aside>')
  assert.match(rail, /runDeliverableEligible\(run\.snapshot\?\.state\)[\s\S]{0,160}<DeliverableBadge state=\{deliverableState\(\{ runState: run\.snapshot\?\.state \}\)\} \/>/,
    'concluded rail runs render the four-state badge')
  assert.match(rail, /selectedRun && !artifactsError[\s\S]{0,160}<DeliverableBadge state=\{deliverableState\(\{ runState: selectedRun\.snapshot\?\.state \}\)\} \/>/)
  assert.match(text, /<DeliverableBadge state=\{deliveryPackageDeliverable\(pkg\)\} \/>/)
  assert.match(text, /artifactsError \? <DeliverableBadge state=\{deliverableState\(\{ access: artifactsError \}\)\} \/> : null/)
  // The component itself always carries the hint and its own glyph.
  const badge = sliceBetween(text, 'function DeliverableBadge', 'function formatTime')
  assert.match(badge, /data-kind=\{state\.kind\} data-tone=\{state\.tone\} title=\{state\.hint\}/)
  assert.match(badge, /data-icon=\{state\.icon\} aria-hidden="true">\{DELIVERABLE_GLYPHS\[state\.icon\]\}/)
})

// ── 5. 收口回归：窄屏 / 刷新 / 重连 ────────────────────────────────────────────────────────

test('narrow screens: the deliverable badge wraps long labels and never clips them', () => {
  const rule = WORKBENCH_CSS.split('.ec-wb .ec-wb-badge.ec-wb-deliverable {')[1]?.split('}')[0] ?? ''
  assert.match(rule, /white-space:\s*normal/, 'the generic badge nowrap would clip four-state labels on narrow screens')
  assert.match(rule, /overflow-wrap:\s*anywhere/)
  assert.match(rule, /max-width:\s*100%/)
  const strip = WORKBENCH_CSS.split('.ec-wb .ec-wb-badge.ec-wb-deliverable::before')[1]?.split('}')[0] ?? ''
  assert.match(strip, /content:\s*none/, 'the coloured dot and the glyph must not double-mark one state')
  assert.match(WORKBENCH_CSS, /\.ec-wb \.ec-wb-deliverable-icon \{[^}]*flex:\s*none/)
})

test('refresh: the coordinate survives a reload and a dead session reports unavailable', () => {
  // Round-trip is what boot restore and hashchange both rely on; ids only, no content.
  for (const view of [
    { sessionWorkId: 'work-1', focusRunId: 'run-9' },
    { detailWorkId: 'work-2' },
    { historySessionId: 'session-3', historySessionTitle: '标题' },
    { page: 'sessions' },
  ]) {
    const decoded = hashToView(viewToHash(view))
    assert.ok(decoded, `coordinate must decode: ${JSON.stringify(view)}`)
    const expected = { ...view } as unknown as Record<string, string>
    for (const [key, value] of Object.entries(decoded)) assert.equal(value, expected[key])
  }
  assert.deepEqual(restoreDecision({ silent: true, archived: false, hasSession: false }).open, 'unavailable')
})

test('reconnect: a transient read failure keeps a manual retry and claims nothing', () => {
  const transient = accessStateFrom(new Error('network down'))
  assert.equal(transient.kind, 'failed')
  assert.equal(accessRetryable(transient), true)
  assert.equal(deliverableState({ access: transient }).kind, 'unknown')
  const denied = accessStateFrom(new PlatformApiError('WORK_FORBIDDEN', 403))
  assert.equal(accessRetryable(denied), false)
  assert.equal(deliverableState({ access: denied }).kind, 'unavailable')
  // Both are honest, and neither is rendered as a success.
  for (const state of [deliverableState({ access: transient }), deliverableState({ access: denied })]) {
    assert.doesNotMatch(state.label, /成功|通过/)
  }
})

test('the review panel remounts per run so a stale read can never approve the wrong run (W-03)', async () => {
  const text = await source('../src/client/WorkbenchPage.tsx')
  const sites = text.match(/<ReviewPanel\b[\s\S]*?\/>/g) ?? []
  assert.equal(sites.length, 2, '两处 ReviewPanel 渲染点都必须按 run 隔离')
  for (const site of sites) {
    assert.match(site, /key=\{selectedRun\.runId\}/, '每个渲染点都必须带 key={selectedRun.runId}')
  }
})