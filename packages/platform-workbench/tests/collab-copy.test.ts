import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  COLLAB_COPY_MISSING_PLACEHOLDER,
  collabCopy,
  collabCopyKeys,
  formatCollabSummary,
  visibleActions,
  type CollabViewLike,
} from '../src/client/collaboration/collab-copy.js'

// EL-13 工作台协作视图文案：中文无英文残留或裸键、多语言键完整、权限隐藏按钮、
// 无回执/撤回/诊断/部分草稿态文案正确。全部为合成夹具。

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)

const fullView = (patch: Partial<CollabViewLike> = {}): CollabViewLike => ({
  allowed: true,
  runId: 'run-1',
  projectedAt: '2026-12-22T03:00:00.000Z',
  versionTag: SHA_B,
  opinions: [
    {
      opinionId: 'opi-1',
      roleId: 'clinical.dm',
      trustedSource: 'server',
      citedRevision: 1,
      citedSha256: SHA_A,
      citedRevisionExists: true,
      citationMatches: true,
      at: '2026-12-22T00:10:00.000Z',
      disposition: 'accept',
      dispositionReason: '采纳',
    },
    {
      opinionId: 'opi-2',
      roleId: 'clinical.dbd',
      trustedSource: 'server',
      citedRevision: 1,
      citedSha256: SHA_A,
      citedRevisionExists: true,
      citationMatches: true,
      at: '2026-12-22T00:20:00.000Z',
      disposition: 'reject',
      dispositionReason: '口径不符',
    },
  ],
  integration: { total: 2, accepted: 1, rejected: 1, deferred: 0 },
  chain: [
    { stage: 'opinions', present: true, status: 'count:2' },
    { stage: 'revision', present: true, status: '1:ACTIVE' },
    { stage: 'integration', present: true, status: 'accept:1,reject:1,defer:0' },
    { stage: 'qc', present: true, status: 'APPROVED' },
    { stage: 'finalReceipt', present: true, status: 'ACTIVE' },
    { stage: 'learning', present: true, status: 'ACTIVE' },
  ],
  final: {
    artifactId: 'artifact-1',
    revision: 1,
    sha256: SHA_A,
    revisionState: 'ACTIVE',
    revoked: false,
    revokedReason: null,
    finalReceipt: {
      receiptId: 'receipt-final-1',
      state: 'ACTIVE',
      terminalState: 'COMPLETE',
      revision: 1,
      artifactId: 'artifact-1',
      sha256: SHA_A,
      createdAt: '2026-12-22T01:00:00.000Z',
      roleId: 'clinical.qc',
      trustedSource: 'server',
      revokedReason: null,
      matchesRevision: true,
    },
    receiptStatus: 'ACTIVE',
    receiptMatchesRevision: true,
    status: 'PASSED',
    passed: true,
    releasable: true,
    diagnosticOnly: false,
    reasons: [],
  },
  qc: {
    qcId: 'qc-1',
    revision: 1,
    sha256: SHA_A,
    outcome: 'APPROVED',
    approved: true,
    at: '2026-12-22T00:40:00.000Z',
    reviewerRoleId: 'clinical.qc',
    trustedSource: 'server',
  },
  learning: {
    status: 'ACTIVE',
    entryId: 'learning-entry-1',
    revision: 1,
    sha256: SHA_A,
    receiptId: 'receipt-final-1',
    at: '2026-12-22T02:00:00.000Z',
    rawState: 'ACTIVE',
    withheld: false,
    reason: null,
  },
  partialDraft: null,
  actions: ['correct', 'takeover', 'release'],
  ...patch,
})

const BANNED_ENUM = /\b(ACCEPT|REJECT|DEFER|APPROVED|REJECTED|REVISE|PENDING|PASSED|NOT_PASSED|CANDIDATE|VALIDATING|ACTIVE|REVOKED|SUPERSEDED|DIAGNOSTIC|NO_RECEIPT|MISSING|MISMATCH|PARTIAL_DRAFT|accept|reject|defer|collab\.|section\.|final\.status\.)\b/

test('文案表键在 zh-CN 与 en-US 均完整，缺失键返回显式中文占位而不是键名', () => {
  const keys = collabCopyKeys()
  assert.ok(keys.length > 20)
  for (const key of keys) {
    const zh = collabCopy(key, 'zh-CN')
    const en = collabCopy(key, 'en-US')
    assert.notEqual(zh, key, `zh copy must not be the key itself: ${key}`)
    assert.notEqual(en, key, `en copy must not be the key itself: ${key}`)
    assert.ok(zh.trim().length > 0, `zh copy must not be empty: ${key}`)
    assert.ok(en.trim().length > 0, `en copy must not be empty: ${key}`)
    assert.match(zh, /[\u4e00-\u9fff]/, `zh copy must contain Chinese: ${key}`)
    assert.notEqual(zh, en, `en copy must differ from zh: ${key}`)
  }
  const missing = collabCopy('collab.unknown.key')
  assert.equal(missing, COLLAB_COPY_MISSING_PLACEHOLDER)
  assert.ok(missing.length > 0)
  assert.ok(!missing.includes('collab.unknown.key'), 'missing key never renders the key name')
  assert.equal(collabCopy('collab.unknown.key', 'en-US'), COLLAB_COPY_MISSING_PLACEHOLDER)
})

test('formatCollabSummary 中文界面字段按链序输出，无英文残留或裸键', () => {
  const summary = formatCollabSummary(fullView(), 'zh-CN')
  assert.equal(summary.allowed, true)
  assert.equal(summary.title, '协作信息')
  assert.equal(summary.notice, null)
  assert.deepEqual(summary.fields.map((field) => field.key), [
    'opinions', 'revision', 'integration', 'qc', 'finalReceipt', 'learning',
  ])
  assert.deepEqual(summary.fields.map((field) => field.label), [
    '专家意见', '确切版本', '整合处置', 'QC 结果', '终稿回执', '学习状态',
  ])
  assert.deepEqual(summary.chain.map((stage) => stage.stage), [
    'opinions', 'revision', 'integration', 'qc', 'finalReceipt', 'learning',
  ])
  assert.deepEqual(summary.chain.map((stage) => stage.label), [
    '专家意见', '确切版本', '整合处置', 'QC 结果', '终稿回执', '学习状态',
  ])
  const opinions = summary.fields.find((field) => field.key === 'opinions')
  assert.ok(opinions)
  assert.match(opinions.label, /专家意见/)
  assert.match(opinions.value, /数据管理员/)
  assert.match(opinions.value, /服务端受信来源/)
  assert.match(opinions.value, /采纳/)
  assert.match(opinions.value, /驳回/)
  const finalReceipt = summary.fields.find((field) => field.key === 'finalReceipt')
  assert.ok(finalReceipt)
  assert.match(finalReceipt.value, /已通过/)
  assert.match(finalReceipt.value, /receipt-final-1/)
  assert.deepEqual(summary.actions.map((action) => action.label), ['纠错', '受控接管', '放行'])

  for (const field of summary.fields) {
    assert.match(field.label, /[\u4e00-\u9fff]/, `label must be Chinese: ${field.key}`)
    assert.doesNotMatch(field.label, BANNED_ENUM)
    assert.doesNotMatch(field.value, BANNED_ENUM, `value must not leak enum/key: ${field.key}=${field.value}`)
  }
  for (const stage of summary.chain) {
    assert.match(stage.label, /[\u4e00-\u9fff]/)
    assert.doesNotMatch(stage.status, BANNED_ENUM)
  }
  for (const action of summary.actions) assert.doesNotMatch(action.label, BANNED_ENUM)

  const en = formatCollabSummary(fullView(), 'en-US')
  assert.equal(en.title, 'Collaboration')
  assert.deepEqual(en.fields.map((field) => field.label), [
    'Expert opinions', 'Exact revision', 'Integration disposition', 'QC result', 'Final receipt', 'Learning status',
  ])
})

test('权限不同隐藏操作按钮；未放行或无 server 操作时放行按钮不显示', () => {
  const view = fullView()
  assert.deepEqual(visibleActions(view, { canView: true }), [])
  assert.deepEqual(visibleActions(view, { canView: true, canCorrect: true }), ['correct'])
  assert.deepEqual(visibleActions(view, { canView: true, canTakeOver: true }), ['takeover'])
  assert.deepEqual(visibleActions(view, { canView: true, canRelease: true }), ['release'])
  assert.deepEqual(visibleActions(view, { canView: true, canCorrect: true, canTakeOver: true, canRelease: true }), [
    'correct', 'takeover', 'release',
  ])
  assert.deepEqual(visibleActions(view, { canView: false, canCorrect: true, canTakeOver: true, canRelease: true }), [])
  assert.deepEqual(visibleActions({ ...view, allowed: false }, {
    canView: true, canCorrect: true, canTakeOver: true, canRelease: true,
  }), [])
  const notReleasable = fullView({
    final: { ...view.final!, passed: false, status: 'NOT_PASSED', releasable: false },
  })
  assert.deepEqual(visibleActions(notReleasable, { canView: true, canRelease: true }), [])
  const partialOnly = fullView({ actions: ['correct', 'takeover'] })
  assert.deepEqual(visibleActions(partialOnly, { canView: true, canRelease: true }), [])
})

test('无回执、失败/终止、撤回与部分草稿的文案正确且不显示已通过/已激活', () => {
  const noReceipt = fullView({
    final: {
      ...fullView().final!,
      finalReceipt: null,
      receiptStatus: 'NO_FINAL_RECEIPT',
      status: 'NO_RECEIPT',
      passed: false,
      releasable: false,
      reasons: ['NO_FINAL_RECEIPT'],
    },
    learning: {
      ...fullView().learning!,
      status: 'NOT_PASSED',
      withheld: true,
      reason: 'FINAL_RECEIPT_REQUIRED',
    },
    actions: ['correct', 'takeover'],
  })
  const noReceiptSummary = formatCollabSummary(noReceipt, 'zh-CN')
  assert.equal(noReceiptSummary.notice, '尚无终稿回执，未通过。')
  const noReceiptFinal = noReceiptSummary.fields.find((field) => field.key === 'finalReceipt')!
  assert.match(noReceiptFinal.value, /未通过/)
  assert.match(noReceiptFinal.value, /尚无终稿回执/)
  assert.doesNotMatch(noReceiptFinal.value, /已通过/)
  const noReceiptLearning = noReceiptSummary.fields.find((field) => field.key === 'learning')!
  assert.match(noReceiptLearning.value, /未通过/)
  assert.match(noReceiptLearning.value, /不显示为已激活|扣留/)
  assert.doesNotMatch(noReceiptLearning.value, /^已激活/)

  const diagnostic = fullView({
    final: {
      ...fullView().final!,
      status: 'DIAGNOSTIC',
      passed: false,
      releasable: false,
      diagnosticOnly: true,
    },
    partialDraft: {
      state: 'PARTIAL_DRAFT',
      derived: true,
      readonly: true,
      releasable: false,
      nonQc: true,
      missingItems: ['整合未完成', 'QC 未开始'],
    },
    actions: ['correct', 'takeover'],
  })
  const diagSummary = formatCollabSummary(diagnostic, 'zh-CN')
  assert.match(diagSummary.notice ?? '', /部分草稿/)
  assert.match(diagSummary.notice ?? '', /不可放行/)
  assert.equal(diagSummary.partial?.visible, true)
  assert.equal(diagSummary.partial?.nonQc, '非 QC 标识')
  assert.deepEqual(diagSummary.partial?.missingItems, ['整合未完成', 'QC 未开始'])
  const diagPartialField = diagSummary.fields.find((field) => field.key === 'partialDraft')!
  assert.match(diagPartialField.value, /非 QC 标识/)
  assert.match(diagPartialField.value, /整合未完成/)
  assert.doesNotMatch(diagPartialField.value, /已通过/)
  const diagFinalField = diagSummary.fields.find((field) => field.key === 'finalReceipt')!
  assert.match(diagFinalField.value, /诊断态，未通过/)
  assert.doesNotMatch(diagFinalField.value, /已通过/)

  const revoked = fullView({
    final: {
      ...fullView().final!,
      revision: 2,
      sha256: SHA_B,
      revisionState: 'REVOKED',
      revoked: true,
      revokedReason: '口径缺陷',
      status: 'REVOKED',
      passed: false,
      releasable: false,
    },
    learning: { ...fullView().learning!, status: 'NOT_PASSED', withheld: true },
    actions: ['correct'],
  })
  const revokedSummary = formatCollabSummary(revoked, 'zh-CN')
  assert.equal(revokedSummary.notice, '当前版本已撤回，不可作为终稿。')
  const revokedRevision = revokedSummary.fields.find((field) => field.key === 'revision')!
  assert.match(revokedRevision.value, /已撤回/)
  assert.match(revokedRevision.value, /不可作为终稿/)
  const revokedFinal = revokedSummary.fields.find((field) => field.key === 'finalReceipt')!
  assert.match(revokedFinal.value, /已撤回/)
  assert.doesNotMatch(revokedFinal.value, /已通过/)
})

test('越权视图返回拒绝文案，不泄露任何字段或操作', () => {
  const denied = formatCollabSummary({ allowed: false, actions: ['release'], fields: [] } as CollabViewLike, 'zh-CN')
  assert.equal(denied.allowed, false)
  assert.equal(denied.notice, '当前账号无权查看该任务的协作信息。')
  assert.deepEqual(denied.fields, [])
  assert.deepEqual(denied.actions, [])
  assert.equal(denied.partial, null)
  assert.equal(formatCollabSummary(null, 'zh-CN').allowed, false)
  assert.equal(formatCollabSummary(null, 'en-US').notice, 'This account may not view collaboration details for this task.')
})
