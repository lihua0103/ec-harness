// EL-12 G15/AP10 自检：重评三轴（知识修订 / 审定版本 R / 回执存储流水）各核其源、互不冒充，
// 显式审定/流水/权威制品/摘要/身份/父关联/时间字段缺任一即拒（无 fallback），
// 并按真实 FinalReceipt v1 合同强制 schemaVersion/terminalState/receiptType/ACTIVE/eligibility.ELIGIBLE。
// 只加载源码 TS（../src/feedback/*.ts），不读旧 lib、不连 PG、不发外网；合成数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { reEvaluationPathOf, REVOCATION_BLOCKERS } from '../src/feedback/withdrawal-audit.ts';

const SHA = 'a'.repeat(64);
const WITHDRAWN_AT = '2026-12-22T00:01:00.000Z';
const CREATED_AT = '2026-12-22T02:00:00.000Z';
const PARENT = 'rcpt-qc-parent';

// 真实 FinalReceipt v1（final-receipt-service.ts:400-430）+ AP9C 审定绑定（verify-evidence.mjs:165-174）：
// 知识修订 candidate=3、审定 R=2、回执流水=7 三轴互不相等且各自自洽。
const formalInput = (overrides = {}) => ({
  mode: 'authoritative',
  receiptId: 'rcpt-new',
  revision: 2,
  auditedRevision: 2,
  serialRevision: 7,
  parentReceiptId: PARENT,
  sha256: SHA,
  auditedSha256: SHA,
  verifiedArtifact: { sha256: SHA, artifactId: 'artifact-1', revision: 2 },
  receipt: {
    schemaVersion: 'final-receipt/v1',
    receiptId: 'rcpt-new',
    state: 'ACTIVE',
    terminalState: 'COMPLETE',
    receiptType: 'final',
    revision: 7,
    artifactId: 'artifact-1',
    parentReceiptId: PARENT,
    identity: { tenantId: 't-1', projectId: 'proj-1', artifactId: 'artifact-1', revision: 7 },
    scope: { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', sceneId: 'scene-1', formationVersion: 'v1' },
    eligibility: { state: 'ELIGIBLE' },
    artifact: { sha256: SHA, path: '4-DVP/final.xlsx' },
    createdAt: CREATED_AT,
  },
  ...overrides,
});

const content = (overrides = {}) => ({
  knowledgeId: 'knw-1',
  revision: 3,
  state: 'CANDIDATE',
  pattern: { scope: { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1' } },
  ...overrides,
});

const fact = (overrides = {}) => ({
  knowledgeId: 'knw-1', revision: 1, state: 'REVOKED', auditSequence: 5, withdrawnAt: WITHDRAWN_AT, ...overrides,
});

const input = (overrides = {}) => ({
  candidateKnowledgeId: 'knw-1',
  candidateRevision: 3,
  candidateContent: content(),
  revokedHistory: [fact()],
  formalInput: formalInput(),
  ...overrides,
});

test('G13 正向：真实三版不等（知识修订 3 / 审定 R 2 / 流水 7）各自自洽即放行重评，三轴分列输出', () => {
  const decision = reEvaluationPathOf(input());
  assert.equal(decision.ok, true);
  assert.equal(decision.path, 'REEVALUATION_WITH_REVERIFICATION');
  assert.deepEqual(decision.blockers, []);
  assert.deepEqual(decision.withdrawalHistory, [fact()]);
  assert.deepEqual(decision.reVerification, {
    kind: 're-verification', mode: 'authoritative', receiptId: 'rcpt-new', revision: 3,
    auditedRevision: 2, serialRevision: 7, sha256: SHA, issuedAt: CREATED_AT,
  });
  // 审定 R 与旧知识撤回修订同值（2）：不同轴，不当作同版；知识修订 3 > 撤回 2 即可重评。
  const sameValueDifferentAxis = reEvaluationPathOf(input({
    revokedHistory: [fact({ revision: 2 })],
    formalInput: formalInput(),
  }));
  assert.equal(sameValueDifferentAxis.ok, true);
  // 撤销历史大小写/空白归一后仍按撤回事实识别。
  const normalized = reEvaluationPathOf(input({ revokedHistory: [fact({ state: ' revoked ' })] }));
  assert.equal(normalized.ok, true);
  assert.equal(normalized.withdrawalHistory[0].state, 'REVOKED');
});

test('G13 反例：合同字段/精确 parent-ID-摘要-时间/三轴各自核对，任一不符即拒（缺 eligibility 不得放行）', () => {
  const receipt = () => formalInput().receipt;
  const cases = [
    ['缺 auditedRevision（不得用 formal.revision 回退）', { formalInput: formalInput({ auditedRevision: undefined }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['auditedRevision 非正整数', { formalInput: formalInput({ auditedRevision: 0 }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['缺 formalInput.revision', { formalInput: formalInput({ revision: undefined }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['缺 serialRevision（流水）', { formalInput: formalInput({ serialRevision: undefined }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['缺 parentReceiptId（formal）', { formalInput: formalInput({ parentReceiptId: undefined }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['缺 parentReceiptId（回执）', { formalInput: formalInput({ receipt: { ...receipt(), parentReceiptId: undefined } }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['缺 verifiedArtifact（权威制品）', { formalInput: formalInput({ verifiedArtifact: undefined }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['缺 verifiedArtifact.revision', { formalInput: formalInput({ verifiedArtifact: { sha256: SHA, artifactId: 'artifact-1' } }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['缺 verifiedArtifact.artifactId', { formalInput: formalInput({ verifiedArtifact: { sha256: SHA, revision: 2 } }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['缺 verifiedArtifact.sha256', { formalInput: formalInput({ verifiedArtifact: { artifactId: 'artifact-1', revision: 2 } }) }, REVOCATION_BLOCKERS.digestMissing],
    ['缺 auditedSha256（审定摘要）', { formalInput: formalInput({ auditedSha256: undefined }) }, REVOCATION_BLOCKERS.digestMissing],
    ['缺 formal.sha256', { formalInput: formalInput({ sha256: undefined }) }, REVOCATION_BLOCKERS.digestMissing],
    ['缺 receipt.artifact.sha256', { formalInput: formalInput({ receipt: { ...receipt(), artifact: {} } }) }, REVOCATION_BLOCKERS.digestMissing],
    ['缺 receipt.revision（流水）', { formalInput: formalInput({ receipt: { ...receipt(), revision: undefined } }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['缺 identity.revision（身份流水）', { formalInput: formalInput({ receipt: { ...receipt(), identity: { ...receipt().identity, revision: undefined } } }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['缺 identity 整个', { formalInput: formalInput({ receipt: { ...receipt(), identity: undefined } }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['缺 receipt.artifactId', { formalInput: formalInput({ receipt: { ...receipt(), artifactId: undefined } }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['receipt.artifactId 与 identity.artifactId 不一致', { formalInput: formalInput({ receipt: { ...receipt(), artifactId: 'artifact-other' } }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['缺 receipt.schemaVersion', { formalInput: formalInput({ receipt: { ...receipt(), schemaVersion: undefined } }) }, REVOCATION_BLOCKERS.receiptMismatch],
    ['缺 receipt.terminalState', { formalInput: formalInput({ receipt: { ...receipt(), terminalState: undefined } }) }, REVOCATION_BLOCKERS.receiptMismatch],
    ['缺 receipt.receiptType', { formalInput: formalInput({ receipt: { ...receipt(), receiptType: undefined } }) }, REVOCATION_BLOCKERS.receiptMismatch],
    ['缺 receipt.createdAt（时间）', { formalInput: formalInput({ receipt: { ...receipt(), createdAt: undefined } }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['缺 eligibility（旧漏洞：缺失仍放）', { formalInput: formalInput({ receipt: { ...receipt(), eligibility: undefined } }) }, REVOCATION_BLOCKERS.receiptNotActive],
    ['eligibility 非 ELIGIBLE', { formalInput: formalInput({ receipt: { ...receipt(), eligibility: { state: 'INELIGIBLE' } } }) }, REVOCATION_BLOCKERS.receiptNotActive],
    ['eligibility 非对象', { formalInput: formalInput({ receipt: { ...receipt(), eligibility: 'ELIGIBLE' } }) }, REVOCATION_BLOCKERS.receiptNotActive],
    ['state 非 ACTIVE', { formalInput: formalInput({ receipt: { ...receipt(), state: 'REVOKED' } }) }, REVOCATION_BLOCKERS.receiptNotActive],
    ['schemaVersion 非 final-receipt/v1', { formalInput: formalInput({ receipt: { ...receipt(), schemaVersion: 'final-receipt/v2' } }) }, REVOCATION_BLOCKERS.receiptMismatch],
    ['terminalState 非 COMPLETE', { formalInput: formalInput({ receipt: { ...receipt(), terminalState: 'PARTIAL' } }) }, REVOCATION_BLOCKERS.receiptMismatch],
    ['receiptType 非 final', { formalInput: formalInput({ receipt: { ...receipt(), receiptType: 'collaboration' } }) }, REVOCATION_BLOCKERS.receiptMismatch],
    ['回执 ID 不一致', { formalInput: formalInput({ receiptId: 'rcpt-other' }) }, REVOCATION_BLOCKERS.receiptMismatch],
    ['parent 不一致', { formalInput: formalInput({ receipt: { ...receipt(), parentReceiptId: 'rcpt-other-parent' } }) }, REVOCATION_BLOCKERS.receiptMismatch],
    ['parent 缺失', { formalInput: formalInput({ parentReceiptId: undefined }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['identity 缺 artifactId', { formalInput: formalInput({ receipt: { ...receipt(), identity: { tenantId: 't-1', projectId: 'proj-1', revision: 7 } } }) }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['审定 R 与 formalInput.revision 不一致', { formalInput: formalInput({ revision: 5 }) }, REVOCATION_BLOCKERS.versionMismatch],
    ['审定 R 与 verifiedArtifact.revision 不一致', { formalInput: formalInput({ verifiedArtifact: { sha256: SHA, artifactId: 'artifact-1', revision: 9 } }) }, REVOCATION_BLOCKERS.versionMismatch],
    ['流水与 receipt.revision 不一致', { formalInput: formalInput({ serialRevision: 8 }) }, REVOCATION_BLOCKERS.versionMismatch],
    ['流水与 identity.revision 不一致', { formalInput: formalInput({ receipt: { ...receipt(), identity: { ...receipt().identity, revision: 9 } } }) }, REVOCATION_BLOCKERS.versionMismatch],
    ['审定摘要不一致', { formalInput: formalInput({ auditedSha256: 'b'.repeat(64) }) }, REVOCATION_BLOCKERS.digestMismatch],
    ['verifiedArtifact 摘要不一致', { formalInput: formalInput({ verifiedArtifact: { sha256: 'b'.repeat(64), artifactId: 'artifact-1', revision: 2 } }) }, REVOCATION_BLOCKERS.digestMismatch],
    ['verifiedArtifact artifactId 不一致', { formalInput: formalInput({ verifiedArtifact: { sha256: SHA, artifactId: 'artifact-other', revision: 2 } }) }, REVOCATION_BLOCKERS.receiptMismatch],
    ['知识修订同于撤回修订（版本不复用）', { revokedHistory: [fact({ revision: 3 })] }, REVOCATION_BLOCKERS.recordRevoked],
    ['时间先后颠倒', { formalInput: formalInput({ receipt: { ...receipt(), createdAt: WITHDRAWN_AT } }) }, REVOCATION_BLOCKERS.orderInvalid],
  ];
  for (const [label, patch, expected] of cases) {
    const decision = reEvaluationPathOf({ ...input(), ...patch });
    assert.equal(decision.ok, false, label);
    assert.ok(decision.blockers.includes(expected), `${label} 期望 ${expected}，实际 ${decision.blockers}`);
    assert.equal(decision.reVerification, null, label);
  }
});
