import test from 'node:test';
import assert from 'node:assert/strict';
import {
  projectCollabView,
  type CollabLearningRecord,
  type CollabOpinionRecord,
  type CollabPermissions,
  type CollabQcReport,
  type CollabReceiptRecord,
  type CollabRevisionRecord,
  type CollabRunRecord,
  type CollabTrustedContext,
} from '../src/collaboration/collab-view.js';

// EL13S3C4B3A：终稿回执生产角色缺失/空/空白/非字符串不得放行（PASSED/ACTIVE）；
// EL13S3C4B3ARX2：eligibility 仅字段缺省（undefined）兼容旧签发，显式 null/{} /缺 state/非串/
// 数组/其他非对象（含字符串 'INELIGIBLE'）一律拒绝，拒因与放行同条件、不透传、不修改原件。

const SHA_A = 'a'.repeat(64);
const ARTIFACT = 'artifact-1';

const runOf = (patch: Partial<CollabRunRecord> = {}): CollabRunRecord => ({
  runId: 'run-1',
  state: 'SUCCEEDED',
  artifactId: ARTIFACT,
  ...patch,
});

const revisionOf = (patch: Partial<CollabRevisionRecord> = {}): CollabRevisionRecord => ({
  revision: 1,
  artifactId: ARTIFACT,
  sha256: SHA_A,
  state: 'ACTIVE',
  createdAt: '2026-12-22T00:00:00.000Z',
  ...patch,
});

const receiptOf = (patch: Partial<CollabReceiptRecord> = {}): CollabReceiptRecord => ({
  receiptId: 'receipt-final-1',
  receiptType: 'final',
  revision: 1,
  artifactId: ARTIFACT,
  state: 'ACTIVE',
  terminalState: 'COMPLETE',
  createdAt: '2026-12-22T01:00:00.000Z',
  artifact: { sha256: SHA_A },
  producer: { roleId: 'clinical.qc', trustedSource: 'server' },
  eligibility: { state: 'ELIGIBLE' },
  ...patch,
});

const receiptWithoutProducer = (): CollabReceiptRecord => {
  const { producer: _omitted, ...rest } = receiptOf();
  return rest;
};

const receiptWithRole = (roleId: unknown): CollabReceiptRecord => ({
  ...receiptOf(),
  producer: { roleId: roleId as string, trustedSource: 'server' },
});

const qcFixture: CollabQcReport[] = [{
  qcId: 'qc-1',
  revision: 1,
  sha256: SHA_A,
  outcome: 'APPROVED',
  at: '2026-12-22T00:40:00.000Z',
  reviewerRoleId: 'clinical.qc',
  trustedSource: 'server',
}];

const opinionsFixture: CollabOpinionRecord[] = [{
  opinionId: 'opi-1',
  roleId: 'clinical.dm',
  trustedSource: 'server',
  citedRevision: 1,
  citedSha256: SHA_A,
  at: '2026-12-22T00:10:00.000Z',
  disposition: 'accept',
  dispositionReason: '采纳',
}];

const learningFixture: CollabLearningRecord[] = [{
  entryId: 'learning-entry-1',
  revision: 1,
  sha256: SHA_A,
  state: 'ACTIVE',
  at: '2026-12-22T02:00:00.000Z',
  receiptId: 'receipt-final-1',
  orgId: 'org-1',
  regionId: 'region-1',
  projectId: 'project-1',
  runId: 'run-1',
  artifactId: ARTIFACT,
  decisionId: null,
}];

const fullPermissions: CollabPermissions = {
  canView: true,
  canViewPartialDraft: true,
  canCorrect: true,
  canTakeOver: true,
  canRelease: true,
};

const contextOf = (patch: Partial<CollabTrustedContext> = {}): CollabTrustedContext => ({
  orgId: 'org-1',
  regionId: 'region-1',
  projectId: 'project-1',
  runId: 'run-1',
  artifactId: ARTIFACT,
  revision: 1,
  sha256: SHA_A,
  selectedReceiptId: 'receipt-final-1',
  ...patch,
});

const project = (overrides: Partial<Parameters<typeof projectCollabView>[0]> = {}) => projectCollabView({
  run: runOf(),
  revisions: [revisionOf()],
  receipts: [receiptOf()],
  qcReports: qcFixture,
  learningStates: learningFixture,
  context: contextOf(),
  permissions: fullPermissions,
  now: '2026-12-22T03:00:00.000Z',
  opinions: opinionsFixture,
  ...overrides,
});

const SYNTHETIC_ROLE_MARKER = 'SYNTHETIC-ROLE-MARKER-EL13';

test('规范非空角色放行：PASSED 且可放行、学习态 ACTIVE', () => {
  const view = project();
  assert.equal(view.allowed, true);
  assert.equal(view.final?.status, 'PASSED');
  assert.equal(view.final?.passed, true);
  assert.equal(view.final?.releasable, true);
  assert.equal(view.final?.finalReceipt?.roleId, 'clinical.qc');
  assert.equal(view.final?.reasons.includes('FINAL_RECEIPT_PRODUCER_MISSING'), false);
  assert.equal(view.learning?.status, 'ACTIVE');
  assert.equal(view.learning?.withheld, false);
});

test('角色缺失/空/空白/非字符串：不得 PASSED，拒因与放行同条件，伪 ACTIVE 降级', () => {
  const invalidRoles: Array<[string, CollabReceiptRecord, unknown]> = [
    ['producer 缺失', receiptWithoutProducer(), undefined],
    ['roleId undefined', receiptWithRole(undefined), undefined],
    ['roleId null', receiptWithRole(null), null],
    ['roleId 空串', receiptWithRole(''), ''],
    ['roleId 全空白', receiptWithRole('   '), '   '],
    ['roleId 前导空白', receiptWithRole(' clinical.qc'), ' clinical.qc'],
    ['roleId 尾随空白', receiptWithRole('clinical.qc '), 'clinical.qc '],
    ['roleId 非字符串', receiptWithRole(123), 123],
    ['roleId 对象', receiptWithRole({ marker: SYNTHETIC_ROLE_MARKER }), { marker: SYNTHETIC_ROLE_MARKER }],
  ];
  for (const [label, receipt, expectedOriginal] of invalidRoles) {
    const view = project({ receipts: [receipt] });
    assert.equal(view.allowed, true, label);
    assert.equal(view.final?.status, 'NOT_PASSED', label);
    assert.equal(view.final?.passed, false, label);
    assert.equal(view.final?.releasable, false, label);
    assert.equal(view.final?.reasons.includes('FINAL_RECEIPT_PRODUCER_MISSING'), true, label);
    assert.equal(view.actions.includes('release'), false, label);
    // 公开投影统一输出 null：非串/空白/首尾空白/缺失均不外泄原值。
    assert.equal(view.final?.finalReceipt?.roleId, null, label);
    assert.equal(JSON.stringify(view).includes(SYNTHETIC_ROLE_MARKER), false, label);
    // 不修改签发原件：回执上的原始角色保持原样。
    assert.deepEqual(receipt.producer?.roleId, expectedOriginal, label);
    // 伪 ACTIVE：学习行自报 ACTIVE 且绑定回执一致，仍不得投影为 ACTIVE。
    assert.equal(view.learning?.status, 'NOT_PASSED', label);
    assert.equal(view.learning?.withheld, true, label);
    assert.notEqual(view.learning?.status, 'ACTIVE', label);
  }
});

test('eligibility 显式拒绝保持原有拒绝，即使角色规范', () => {
  const view = project({
    receipts: [receiptOf({ eligibility: { state: 'INELIGIBLE' } })],
  });
  assert.equal(view.final?.status, 'NOT_PASSED');
  assert.equal(view.final?.passed, false);
  assert.equal(view.final?.releasable, false);
  assert.equal(view.final?.reasons.includes('FINAL_RECEIPT_NOT_ELIGIBLE'), true);
  assert.equal(view.final?.reasons.includes('FINAL_RECEIPT_PRODUCER_MISSING'), false);
  assert.equal(view.learning?.status, 'NOT_PASSED');
  assert.equal(view.learning?.withheld, true);
});

test('eligibility 缺省保持旧兼容：角色规范时仍放行', () => {
  const { eligibility: _omitted, ...legacy } = receiptOf();
  const view = project({ receipts: [legacy] });
  assert.equal(view.final?.status, 'PASSED');
  assert.equal(view.final?.passed, true);
  assert.equal(view.final?.releasable, true);
  assert.equal(view.final?.reasons.includes('FINAL_RECEIPT_NOT_ELIGIBLE'), false);
  assert.equal(view.learning?.status, 'ACTIVE');
});

test('eligibility 畸形值一律拒绝：显式 null/{} /缺 state/非串/数组/非对象（含 INELIGIBLE）不放行', () => {
  const malformed: Array<[string, unknown]> = [
    ['显式 null', null],
    ['空对象缺 state', {}],
    ['state undefined', { state: undefined }],
    ['state null', { state: null }],
    ['state 非字符串数字', { state: 123 }],
    ['state 非字符串布尔', { state: true }],
    ['state 空串', { state: '' }],
    ['state 大小写不符', { state: 'eligible' }],
    ['state 首尾空白', { state: ' ELIGIBLE ' }],
    ['字符串 INELIGIBLE', 'INELIGIBLE'],
    ['字符串 ELIGIBLE', 'ELIGIBLE'],
    ['空数组', []],
    ['数组含 ELIGIBLE', ['ELIGIBLE']],
    ['布尔 true', true],
    ['数字 1', 1],
  ];
  for (const [label, eligibility] of malformed) {
    const receipt = receiptOf({ eligibility: eligibility as never });
    const snapshot = JSON.stringify(eligibility);
    const view = project({ receipts: [receipt] });
    assert.equal(view.allowed, true, label);
    assert.equal(view.final?.status, 'NOT_PASSED', label);
    assert.equal(view.final?.passed, false, label);
    assert.equal(view.final?.releasable, false, label);
    assert.equal(view.final?.reasons.includes('FINAL_RECEIPT_NOT_ELIGIBLE'), true, label);
    assert.equal(view.final?.reasons.includes('FINAL_RECEIPT_PRODUCER_MISSING'), false, label);
    assert.equal(view.actions.includes('release'), false, label);
    // 伪 ACTIVE 同样不得生效。
    assert.equal(view.learning?.status, 'NOT_PASSED', label);
    assert.equal(view.learning?.withheld, true, label);
    assert.notEqual(view.learning?.status, 'ACTIVE', label);
    // 不修改签发原件：畸形资格原样保留在传入回执上。
    assert.equal(JSON.stringify(receipt.eligibility), snapshot, label);
  }
});
