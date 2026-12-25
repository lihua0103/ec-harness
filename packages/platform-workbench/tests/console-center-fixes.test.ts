/** 2026-12-22 工作台中心列与右栏窄栏两处 UI 缺陷的源码合同回归（改源码不重建等于没修）。
 *
 *  A) 中心列：运行总览限高+内部滚动，会话流 (.ec-wb-console-thread) 保底高度；运行会话
 *     自动滚到最新活动（首载总滚、翻历史不强拉）。
 *  B) 右栏窄栏：通用 .ec-wb-row 行允许换行、row-main 可伸缩、actions 可收缩且其中的
 *     输入框不再占满整行；「工作协作」摘要行的 goal 全文限 4 行折叠。
 *  bundle 断言：修复必须真的进 lib/client.js。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const read = (relative: string): string => readFileSync(here + relative, 'utf8')

const styleSource = read('../src/client/styles.ts')
const deskStyleSource = read('../src/client/desk-styles.ts')
const conversationSource = read('../src/client/run-conversation-view.tsx')
const collabSource = read('../src/client/work-collab-panel.tsx')

test('the run overview caps its height and scrolls inside, so the thread survives', () => {
  assert.match(
    styleSource,
    /\.ec-wb \.ec-wb-run-overview \{[^}]*flex: 0 1 auto[^}]*max-height:[^}]*overflow: auto/,
    'overview is capped, shrinkable and internally scrollable',
  )
})

test('the console thread keeps a usable minimum height in the center column', () => {
  assert.match(
    styleSource,
    /\.ec-wb-console-center > \.ec-wb-console-thread \{[^}]*min-height: 260px/,
    'the thread never collapses to 0 under the overview',
  )
})

test('generic rows wrap and shrink in the narrow rail instead of stacking characters vertically', () => {
  assert.match(styleSource, /\.ec-wb \.ec-wb-row \{[^}]*flex-wrap: wrap/, 'rows may wrap')
  assert.match(styleSource, /\.ec-wb \.ec-wb-row-main \{[^}]*min-width: 0[^}]*flex: 1 1 140px/, 'row-main flexes with a floor')
  assert.match(styleSource, /\.ec-wb \.ec-wb-row-actions \{[^}]*flex: 0 1 auto; max-width: 100%/, 'actions shrink, never overflow the rail')
  assert.match(styleSource, /\.ec-wb-row-actions \.ec-wb-input, [^{]*\.ec-wb-row-actions \.ec-wb-select \{ width: auto; flex: 1 1 110px; min-width: 0/, 'inputs stop demanding 100% width')
})

test('the collab summary clamps the goal task book to four lines', () => {
  assert.match(styleSource, /\.ec-wb \.ec-wb-collab-goal-text \{[^}]*-webkit-line-clamp: 4[^}]*overflow: hidden/)
  assert.match(collabSource, /ec-wb-collab-goal-text/, 'the summary row opts into the clamp')
})

test('the work brief goal wraps long tokens and keeps recorded line breaks', () => {
  assert.match(deskStyleSource, /\.ec-wb \.ec-wb-brief-goal \{[^}]*overflow-wrap: anywhere; white-space: pre-wrap/)
})

test('the run conversation follows the latest activity without yanking history readers', () => {
  assert.match(conversationSource, /sectionRef/, 'the scrollable section is refed')
  assert.match(conversationSource, /firstLoad = itemCountRef\.current === 0 && count > 0/, 'first load always scrolls')
  assert.match(conversationSource, /distance > 120\) return/, 'near-bottom threshold guards the follow')
  assert.match(conversationSource, /node\.scrollTop = node\.scrollHeight/, 'follow lands on the newest activity')
})

test('the rebuilt bundle carries these fixes (stale lib/client.js is a real failure)', () => {
  const bundlePath = here + '../lib/client.js'
  assert.equal(existsSync(bundlePath), true, 'lib/client.js must be built (npm run build)')
  const text = readFileSync(bundlePath, 'utf8')
  assert.match(text, /\.ec-wb-run-overview \{ flex: 0 1 auto[^}]*max-height/, 'overview cap ships in the bundle')
  assert.match(text, /ec-wb-console-center > \.ec-wb-console-thread \{ flex: 1; min-height: 260px/, 'thread floor ships in the bundle')
  assert.match(text, /\.ec-wb-row-main \{[^}]*flex: 1 1 140px/, 'generic row fix ships in the bundle')
  assert.match(text, /ec-wb-collab-goal-text/, 'goal clamp ships in the bundle')
})
