import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import {
  KNOWLEDGE_CARD_GLYPHS,
  knowledgeCardState,
  knowledgeStateLines,
} from '../src/client/knowledge-states.js'
import type { RunKnowledgeBinding } from '../src/api.js'

// KT-4（合成切片）：工作台把「个案 / 候选 / 已验证」三态显式分开，候选（CANDIDATE）不等于
// 已验证（VERIFIED）——候选文案恒带「候选（未验证）」，已退场条目绝不渲染成已验证，
// 没有服务端事实就不贴状态。真实宿主与浏览器行为 NOT_RUN（界面验收待宿主）。

const bindingOf = (over: Partial<RunKnowledgeBinding> = {}): RunKnowledgeBinding => ({
  snapshotDigest: 'a'.repeat(64),
  total: 2,
  pluginId: 'dm-dvp',
  boundAt: '2026-12-03T09:00:00.000Z',
  records: [
    { knowledgeId: 'dm-dvp.synthetic.card-a', revision: 3, contentDigest: 'b'.repeat(64) },
    { knowledgeId: 'dm-dvp.synthetic.card-b', revision: 1, contentDigest: 'c'.repeat(64) },
  ],
  ...over,
})

test('a candidate is always labeled 「候选（未验证）」 and never as verified', () => {
  const view = knowledgeCardState({ lifecycle: 'CANDIDATE' })
  assert.equal(view.kind, 'candidate')
  assert.equal(view.label, '候选（未验证）')
  assert.ok(!view.label.includes('已验证'), 'candidate label must not contain the verified claim')
})

test('a case reference is not knowledge', () => {
  const view = knowledgeCardState({ caseRef: true })
  assert.equal(view.kind, 'case')
  assert.match(view.label, /个案/)
  assert.match(view.hint, /不是知识/)
})

test('only ACTIVE renders as verified', () => {
  assert.equal(knowledgeCardState({ lifecycle: 'ACTIVE' }).kind, 'verified')
})

test('retired lifecycles (REVOKED / SUPERSEDED / CONFLICT) never render as verified', () => {
  for (const state of ['REVOKED', 'SUPERSEDED', 'CONFLICT']) {
    const view = knowledgeCardState({ lifecycle: state })
    assert.equal(view.kind, 'retired', `${state} must be retired`)
    assert.ok(!view.label.includes('已验证'), `${state} label must not carry the verified claim`)
  }
})

test('no recorded facts stay unrecorded — no guessing in either direction', () => {
  const view = knowledgeCardState({})
  assert.equal(view.kind, 'unknown')
  assert.match(view.label, /未记录/)
  assert.equal(knowledgeCardState({ lifecycle: 'SOMETHING-ELSE' }).kind, 'unknown')
})

test('a case that entered the candidate pool shows as candidate; the lifecycle outranks the provenance', () => {
  const view = knowledgeCardState({ caseRef: true, lifecycle: 'CANDIDATE' })
  assert.equal(view.kind, 'candidate')
  assert.equal(view.label, '候选（未验证）')
})

test('every state keeps its own glyph so colour alone never carries the meaning', () => {
  const views = [
    knowledgeCardState({ caseRef: true }),
    knowledgeCardState({ lifecycle: 'CANDIDATE' }),
    knowledgeCardState({ lifecycle: 'ACTIVE' }),
    knowledgeCardState({ lifecycle: 'REVOKED' }),
    knowledgeCardState({}),
  ]
  assert.equal(new Set(views.map((view) => view.icon)).size, views.length)
  for (const view of views) {
    assert.match(KNOWLEDGE_CARD_GLYPHS[view.icon], /\S/)
  }
})

test('the card lines state all three states with the exact candidate wording', () => {
  const lines = knowledgeStateLines(bindingOf({ release: { releaseId: 'r-1', version: 4, manifestDigest: 'd'.repeat(64) } }))
  assert.equal(lines.length, 3)
  assert.match(lines[0], /已验证/)
  assert.match(lines[0], /2 条/)
  assert.match(lines[0], /发布清单 v4/)
  assert.match(lines[0], /ACTIVE/)
  assert.match(lines[1], /候选（未验证）/)
  assert.match(lines[1], /不进快照/)
  assert.match(lines[2], /个案/)
  assert.match(lines[2], /不是知识/)
})

test('a bound snapshot without a returned record list says so instead of counting zero', () => {
  const lines = knowledgeStateLines(bindingOf({ records: undefined }))
  assert.match(lines[0], /清单未随绑定返回/)
  assert.match(lines[0], /声明 2 条/)
})

test('an unbound run says no consumption instead of pretending a verified count', () => {
  const lines = knowledgeStateLines(undefined)
  assert.match(lines[0], /未绑定/)
  assert.match(lines[0], /未消费/)
  assert.match(lines[1], /候选（未验证）/)
})

test('the knowledge card renders the three-state breakdown (source wiring stays in place)', async () => {
  const source = await readFile(new URL('../src/client/run-insights.tsx', import.meta.url), 'utf8')
  assert.match(source, /knowledgeStateLines/)
  assert.match(source, /knowledge-state-breakdown/)
})
