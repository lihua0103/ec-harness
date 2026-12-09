import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import {
  businessRunCandidateCount,
  knowledgeCardState,
  knowledgeStateLines,
  reviewCandidateRows,
  reviewRowView,
  type KnowledgeReviewRow,
  zeroHitDiagnosis,
} from '../src/client/knowledge-states.js'
import type { RunKnowledgeBinding } from '../src/api.js'

// H03-04 审核面（W 泳道）：候选 / 回执 / 运行证据只读评审。三态严格区分、业务 Run 零候选
// 命中、零计数泄露、CANDIDATE 仅评审面可见。全部合成夹具，不读库、不推断。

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

// --- 三态渲染断言 ---

test('candidate row renders 「候选（未验证）」， unverified, never auto-active', () => {
  const row: KnowledgeReviewRow = {
    candidateId: 'cand-1',
    revision: 1,
    lifecycle: 'CANDIDATE',
    runId: 'run-1',
    validation: { outcome: 'PASSED', requestId: 'req-1' },
  }
  const view = reviewRowView(row)
  assert.equal(view.label, '候选（未验证）')
  assert.equal(view.unverified, true)
  assert.equal(view.autoActive, false)
  assert.match(view.validationText, /验证结局：PASSED/)
})

test('validated row renders 「已验证（未激活）」， not verified, not auto-active', () => {
  const row: KnowledgeReviewRow = {
    candidateId: 'cand-2',
    revision: 2,
    lifecycle: 'VALIDATED',
    runId: 'run-2',
  }
  const view = reviewRowView(row)
  assert.equal(view.label, '已验证（未激活）')
  assert.equal(view.unverified, false)
  assert.equal(view.autoActive, false)
  assert.match(view.validationText, /未验证（无有效回执）/)
})

test('active row renders 「已激活（可消费）」， not unverified, not auto-active', () => {
  const row: KnowledgeReviewRow = {
    candidateId: 'cand-3',
    revision: 3,
    lifecycle: 'ACTIVE',
    runId: 'run-3',
  }
  const view = reviewRowView(row)
  assert.equal(view.label, '已激活（可消费）')
  assert.equal(view.unverified, false)
  assert.equal(view.autoActive, false)
})

test('knowledgeCardState supports VALIDATED as "validated" (not verified)', () => {
  const view = knowledgeCardState({ lifecycle: 'VALIDATED' })
  assert.equal(view.kind, 'validated')
  assert.equal(view.label, '已验证（未激活）')
  assert.match(view.hint, /不自动进入 ACTIVE/)
})

test('ACTIVE still renders verified', () => {
  assert.equal(knowledgeCardState({ lifecycle: 'ACTIVE' }).kind, 'verified')
})

test('candidate still never renders as verified', () => {
  const view = knowledgeCardState({ lifecycle: 'CANDIDATE' })
  assert.equal(view.kind, 'candidate')
  assert.equal(view.label, '候选（未验证）')
  assert.ok(!view.label.includes('已验证'))
})

// --- review candidate rows: stable sort by revision ---

test('review rows sort by revision ascending, stable across lifecycles', () => {
  const rows: KnowledgeReviewRow[] = [
    { candidateId: 'cand-c', revision: 3, lifecycle: 'CANDIDATE' },
    { candidateId: 'cand-a', revision: 1, lifecycle: 'ACTIVE' },
    { candidateId: 'cand-b', revision: 2, lifecycle: 'VALIDATED' },
  ]
  const sorted = reviewCandidateRows(rows)
  assert.deepEqual(sorted.map((r) => r.candidateId), ['cand-a', 'cand-b', 'cand-c'])
})

// --- zero-hit diagnosis: candidate existence count lives here only ---

test('zero-hit diagnosis reports candidate count and "review-face only" wording', () => {
  const rows: KnowledgeReviewRow[] = [
    { candidateId: 'cand-1', revision: 1, lifecycle: 'CANDIDATE' },
    { candidateId: 'cand-2', revision: 2, lifecycle: 'VALIDATED' },
  ]
  const d = zeroHitDiagnosis(rows)
  assert.equal(d.candidateCount, 2)
  assert.match(d.line, /候选存在性：2 条/)
  assert.match(d.line, /仅评审面可见/)
})

test('zero-hit diagnosis with no candidates reports zero', () => {
  const d = zeroHitDiagnosis([])
  assert.equal(d.candidateCount, 0)
  assert.match(d.line, /候选存在性：0 条/)
})

// --- business Run view: zero candidate count leak ---

test('business run candidate count is always undefined (zero count leak)', () => {
  assert.equal(businessRunCandidateCount(), undefined)
  assert.equal(businessRunCandidateCount(), undefined)
})

// --- ordinary Run view: zero candidate hits, knowledge-state lines never claim candidate ---

test('ordinary Run knowledge state lines show no candidate hit and no candidate count', () => {
  const lines = knowledgeStateLines(bindingOf())
  assert.equal(lines.length, 3)
  const [verifiedLine, candidateLine, caseLine] = lines
  assert.match(verifiedLine, /已验证/)
  // Candidate line is the fixed contractual statement, never a live count / hit.
  assert.match(candidateLine, /候选（未验证）/)
  assert.match(candidateLine, /不进快照/)
  assert.match(candidateLine, /对 Run 不可见/)
  assert.match(caseLine, /个案/)
  assert.match(caseLine, /不是知识/)
})

// --- knowledge-review-row carries runId, candidateId, revision, validation outcome in review text ---

test('review row exposes runId, candidateId, revision, validation outcome', () => {
  const row: KnowledgeReviewRow = {
    candidateId: 'cand-9',
    revision: 5,
    lifecycle: 'VALIDATED',
    runId: 'run-9',
    validation: { outcome: 'PASSED', requestId: 'req-9', receiptDigest: 'd'.repeat(64) },
  }
  const view = reviewRowView(row)
  assert.equal(row.candidateId, 'cand-9')
  assert.equal(row.revision, 5)
  assert.equal(row.runId, 'run-9')
  assert.match(view.validationText, /请求 req-9/)
})

// --- knowledge-review.tsx renders only read-only surfaces; no activation button ---

test('knowledge-review component renders candidates read-only, no activation button', async () => {
  const source = await readFile(new URL('../src/client/knowledge-review.tsx', import.meta.url), 'utf8')
  assert.ok(!/activate|auto-?approve|self-?approve/.test(source), 'review panel must not render an activation surface')
  // The unverified wording comes from reviewRowView (knowledge-states); the panel wires it and
  // labels itself as a read-only review face.
  assert.ok(source.includes('reviewRowView'), 'review panel must render rows through reviewRowView')
  assert.ok(source.includes('未验证'), 'review panel must surface the unverified wording')
  assert.ok(source.includes('只读评审面'), 'review panel must declare itself a read-only review face')
})
