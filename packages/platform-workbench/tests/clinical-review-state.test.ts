import test from 'node:test'
import assert from 'node:assert/strict'
import type { KnowledgeLensReadResult, KnowledgeReviewCandidate } from '../src/api.js'
import { canSubmitClinicalReview, clinicalMethod, isClinicalReview, readReviewRevision, reviewIdentity } from '../src/client/clinical-review-state.js'

const contentDigest = 'a'.repeat(64)
const candidateId = 'SYN-CANDIDATE'
const revision = 4
const row: KnowledgeReviewCandidate = {
  candidateId, revision, contentDigest, projectId: 'SYN-PROJECT-A', clinicalRoleId: 'clinical.dm', lifecycle: 'VALIDATED',
  validation: { outcome: 'PASSED', candidateDigest: contentDigest, receiptDigest: 'b'.repeat(64) },
}
const lens: KnowledgeLensReadResult = {
  finding: { knowledgeId: candidateId, revision, locator: 'synthetic', description: 'Synthetic field' },
  evidence: { knowledgeId: candidateId, revision, viewerRole: 'qc', viewerSubject: 'user:qc1',
    channel: 'validation-lens', allowed: true, at: '2026-12-17T00:00:00.000Z' },
  reviewDetail: { method: 'Review the visit-specific lab unit.', contentDigest },
}
const attempt = (result: KnowledgeLensReadResult) => readReviewRevision({ knowledgeLensRead: async () => result }, row)

test('临床复核固定请求修订，技术验证通过且独立查看证据一致才可确认', async () => {
  assert.equal(isClinicalReview(row), true)
  assert.equal(canSubmitClinicalReview(row), false)
  const result = await readReviewRevision({ knowledgeLensRead: async (id, version) => {
    assert.equal(id, candidateId)
    assert.equal(version, revision)
    return lens
  } }, row)
  assert.equal(clinicalMethod(row, result), lens.reviewDetail?.method)
  assert.equal(canSubmitClinicalReview(row, result), true)
})

test('方法缺失、摘要不一致、跨修订、查看者或渠道不符时丢弃详情', async () => {
  for (const mismatch of [
    { ...lens, reviewDetail: undefined },
    { ...lens, reviewDetail: { ...lens.reviewDetail!, method: ' ' } },
    { ...lens, reviewDetail: { ...lens.reviewDetail!, contentDigest: 'c'.repeat(64) } },
    { ...lens, finding: { ...lens.finding, knowledgeId: 'SYN-OTHER' } },
    { ...lens, finding: { ...lens.finding, revision: revision + 1 } },
    { ...lens, evidence: { ...lens.evidence, knowledgeId: 'SYN-OTHER' } },
    { ...lens, evidence: { ...lens.evidence, revision: revision + 1 } },
    { ...lens, evidence: { ...lens.evidence, channel: 'export' as const } },
    { ...lens, evidence: { ...lens.evidence, viewerRole: 'employee' } },
  ]) {
    assert.equal(await attempt(mismatch), undefined)
    assert.equal(canSubmitClinicalReview(row, mismatch), false)
  }
})

test('读取拒绝不保留方法，网络拒绝不启用命令，普通候选保留原证据', async () => {
  const denied = await attempt({ ...lens, evidence: { ...lens.evidence, allowed: false, code: 'KNOWLEDGE_LENS_ROLE_DENIED' } })
  assert.equal(denied?.evidence.code, 'KNOWLEDGE_LENS_ROLE_DENIED')
  assert.ok(denied && !('reviewDetail' in denied))
  assert.equal(canSubmitClinicalReview(row, denied), false)
  await assert.rejects(readReviewRevision({ knowledgeLensRead: async () => { throw new Error('Denied') } }, row), /Denied/)
  const ordinary = { ...row, clinicalRoleId: undefined }
  assert.equal(isClinicalReview(ordinary), false)
  assert.deepEqual(await readReviewRevision({ knowledgeLensRead: async () => lens }, ordinary),
    { evidence: lens.evidence, finding: lens.finding })
})

test('新修订、岗位、项目或回执不能继承旧读态，空缺或已失效的回执不能提交', () => {
  for (const update of [
    { ...row, revision: 5 }, { ...row, contentDigest: 'c'.repeat(64) }, { ...row, clinicalRoleId: 'clinical.qc' },
    { ...row, projectId: 'SYN-PROJECT-B' }, { ...row, validation: { ...row.validation!, receiptDigest: 'd'.repeat(64) } },
  ]) assert.notEqual(reviewIdentity(update), reviewIdentity(row))
  for (const invalid of [
    { ...row, lifecycle: 'ACTIVE' as const }, { ...row, lifecycle: 'CANDIDATE' as const },
    { ...row, projectId: undefined }, { ...row, clinicalRoleId: '' }, { ...row, validation: undefined },
    { ...row, validation: { ...row.validation!, receiptDigest: '' } },
    { ...row, validation: { ...row.validation!, outcome: 'STALE' as const } },
    { ...row, validation: { ...row.validation!, candidateDigest: 'c'.repeat(64) } },
    { ...row, validation: { ...row.validation!, expiresAt: '2026-12-16T12:00:00Z' } },
  ]) assert.equal(canSubmitClinicalReview(invalid, lens, Date.parse('2026-12-17T00:00:00Z')), false)
})
