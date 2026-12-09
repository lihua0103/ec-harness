import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CHAT_VIEW_ID,
  CONVERSATION_STORE_KEY,
  embeddedViewTabs,
  initialEmbeddedView,
  initialEmbeddedViewForSession,
  persistedConversationView,
} from '../src/client/embedded-views.js'

/** Minimal Storage stand-in: the helper only reads one key. */
function fakeStorage(entries: Record<string, string>): Pick<Storage, 'getItem'> {
  return { getItem: (key: string) => entries[key] ?? null }
}

test('view tabs keep registration order, drop duplicates, and label known views', () => {
  assert.deepEqual(embeddedViewTabs([CHAT_VIEW_ID, 'trajectory', 'trajectory', 'custom']), [
    { id: 'chat', label: '对话' },
    { id: 'trajectory', label: '轨迹' },
    { id: 'custom', label: 'custom' },
  ])
  assert.deepEqual(embeddedViewTabs(['chat', 'trajectory'], 'en-US'), [
    { id: 'chat', label: 'Chat' },
    { id: 'trajectory', label: 'Trajectory' },
  ])
  assert.deepEqual(embeddedViewTabs(['', 'chat']), [{ id: 'chat', label: '对话' }])
})

test('initial election prefers chat and falls back to the first registered view', () => {
  assert.equal(initialEmbeddedView(embeddedViewTabs(['trajectory', 'chat'])), 'chat')
  assert.equal(initialEmbeddedView(embeddedViewTabs(['trajectory'])), 'trajectory')
  assert.equal(initialEmbeddedView([]), undefined)
})

test('persisted view reads the store preference without creating it', () => {
  const key = `${CONVERSATION_STORE_KEY}.session-1`
  assert.equal(persistedConversationView('session-1', fakeStorage({ [key]: JSON.stringify({ draft: '', view: 'trajectory' }) })), 'trajectory')
  assert.equal(persistedConversationView('session-1', fakeStorage({ [key]: JSON.stringify({ draft: '' }) })), undefined)
  assert.equal(persistedConversationView('session-1', fakeStorage({ [key]: JSON.stringify({ view: null }) })), undefined)
  assert.equal(persistedConversationView('session-1', fakeStorage({ [key]: 'not json' })), undefined)
  assert.equal(persistedConversationView('session-1', fakeStorage({})), undefined)
  assert.equal(persistedConversationView('session-1', null), undefined)
})
// 2026-12-04 缺陷回归：嵌入会话无论这个会话上次停在哪个视图（例如工具调用「查看」打开的轨迹），
// 重新进入时都应从"对话"开始——否则 AI 回复不在屏上，看起来像"只看得到自己发的消息"。
test('an embedded session opens on chat even when the persisted view says trajectory', () => {
  assert.equal(initialEmbeddedViewForSession(['chat', 'trajectory']), 'chat')
  assert.equal(initialEmbeddedViewForSession(['trajectory', 'chat'], 'chat'), 'chat', 'registration order does not matter')
  // A composer-supplied chat id wins over the default name.
  assert.equal(initialEmbeddedViewForSession(['chat', 'conversation'], 'conversation'), 'conversation')
  // No chat view registered: fall back to the first registered view (never a blank area).
  assert.equal(initialEmbeddedViewForSession(['trajectory']), 'trajectory')
  assert.equal(initialEmbeddedViewForSession([], 'chat'), undefined)
});
