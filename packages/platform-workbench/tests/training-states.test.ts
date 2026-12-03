/** P1-P2/P2-P2/P3-P1：training-states 展示决策测试——钉死需求书 §7 交互验收判据。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  projectRegistrationReadiness,
  baselineFreezeReadiness,
  roundAdvanceDecision,
  closeRoundDecision,
  knowledgeRefBadge,
  scoreVerdictLabel,
} from '../src/client/training-states.js'

const sha = (c: string) => c.repeat(64)

test('U-01：缺任一必填项不能提交且逐条枚举；齐全可提交', () => {
  const missing = projectRegistrationReadiness({ codeName: '', controlledDir: undefined, inputs: [{ logicalName: 'a', sha256: 'zz', type: '' }] })
  assert.equal(missing.canSubmit, false)
  for (const key of ['controlledDir', 'inputs[0].sha256', 'inputs[0].type']) assert.ok(missing.missing.includes(key), key)
  const ready = projectRegistrationReadiness({
    codeName: 'SYNTH',
    controlledDir: 'D:/synthetic',
    inputs: [{ logicalName: 'protocol', sha256: sha('a'), type: 'protocol.docx' }],
  })
  assert.deepEqual(ready, { canSubmit: true, missing: [] })
})

test('U-02：九项缺一不可冻结；冻结后 onlyEntry=recompute-new-column（无原地改值）', () => {
  const full = Object.fromEntries(['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'].map((k) => [k, { hash: sha('b'), value: k }]))
  assert.equal(baselineFreezeReadiness(full, false).canFreeze, true)
  const partial = Object.fromEntries(Object.entries(full).slice(0, 8))
  const missingVerdict = baselineFreezeReadiness(partial, false)
  assert.equal(missingVerdict.canFreeze, false)
  assert.deepEqual(missingVerdict.missing, ['C-9'])
  const frozen = baselineFreezeReadiness(full, true)
  assert.equal(frozen.canFreeze, false)
  assert.equal(frozen.onlyEntry, 'recompute-new-column')
})

test('U-03：R1 前置闸缺失逐条枚举；R5 需发布+H-06/H-07/H-09；暂停项目禁推进', () => {
  const r1 = roundAdvanceDecision('R1', { R0: 'PENDING' }, {}, false)
  assert.equal(r1.enabled, false)
  assert.deepEqual(r1.missingGates, ['GATE_R0_ACCEPTED', 'H-12'])
  const r1ok = roundAdvanceDecision('R1', { R0: 'ACCEPTED' }, { 'H-12': 'PASS' }, false)
  assert.deepEqual(r1ok, { enabled: true, missingGates: [] })
  const r5 = roundAdvanceDecision('R5', { R4PublishedAcceptance: 'PASS' }, { 'H-06': 'PASS', 'H-07': 'PASS' }, false)
  assert.deepEqual(r5.missingGates, ['H-09'])
  const r5ok = roundAdvanceDecision('R5', { R4PublishedAcceptance: 'PASS' }, { 'H-06': 'PASS', 'H-07': 'PASS', 'H-09': 'PASS' }, false)
  assert.equal(r5ok.enabled, true)
  const suspended = roundAdvanceDecision('R0', {}, { PRE_R0_ENV: 'PASS' }, true)
  assert.equal(suspended.enabled, false)
  assert.deepEqual(suspended.missingGates, ['PROJECT_SUSPENDED'])
})

test('U-03：R4 闸要分类 100%；R3 闸要过程审计先出', () => {
  const r4 = roundAdvanceDecision('R4', { R3ClassificationCoverage: 0.9 }, { 'H-09': 'PASS' }, false)
  assert.deepEqual(r4.missingGates, ['GATE_R3_CLASSIFIED_100'])
  const r4ok = roundAdvanceDecision('R4', { R3ClassificationCoverage: 1 }, { 'H-09': 'PASS' }, false)
  assert.equal(r4ok.enabled, true)
  const r3 = roundAdvanceDecision('R3', { R2ProcessAuditDone: false }, { 'H-05': 'PASS', 'H-03': 'PASS' }, false)
  assert.deepEqual(r3.missingGates, ['GATE_R2_PROCESS_AUDIT'])
})

test('U-04：覆盖率 <100% 关轮禁用；100% 放行', () => {
  assert.deepEqual(closeRoundDecision(0.9), { enabled: false, progress: 0.9 })
  assert.deepEqual(closeRoundDecision(undefined), { enabled: false, progress: 0 })
  assert.equal(closeRoundDecision(1).enabled, true)
})

test('U-05：候选恒「候选（未验证）」；撤回且被 Run 引用显「引用已撤回」', () => {
  assert.equal(knowledgeRefBadge('CANDIDATE', false).view.label, '候选（未验证）')
  assert.equal(knowledgeRefBadge('CANDIDATE', true).view.label, '候选（未验证）', '候选不因被引用而变已验证')
  assert.equal(knowledgeRefBadge('REVOKED', true).view.label, '引用已撤回')
  assert.equal(knowledgeRefBadge('REVOKED', false).kind, 'retired')
  assert.equal(knowledgeRefBadge(undefined, true).view.label, '状态未记录')
})

test('U-06：边界未生效/门未过/阈值未签署任一 → 恒「候选/参考」；全过才到「达标（待签署确认）」', () => {
  assert.equal(scoreVerdictLabel({ gatePassed: true, thresholdSigned: true, boundaryEnforced: false }).label, '候选/参考')
  assert.equal(scoreVerdictLabel({ gatePassed: false, thresholdSigned: true, boundaryEnforced: true }).label, '候选/参考')
  assert.equal(scoreVerdictLabel({ gatePassed: true, thresholdSigned: false, boundaryEnforced: true }).label, '候选/参考')
  assert.equal(scoreVerdictLabel({ gatePassed: true, thresholdSigned: false, boundaryEnforced: true, blindEligible: false }).label, '候选/参考')
  const verdict = scoreVerdictLabel({ gatePassed: true, thresholdSigned: true, boundaryEnforced: true, blindEligible: true })
  assert.equal(verdict.label, '达标（待签署确认）')
  assert.match(verdict.hint, /DEV-D07/)
})
