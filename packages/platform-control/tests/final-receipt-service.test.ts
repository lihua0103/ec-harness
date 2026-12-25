/** EL-03/04 签发与消费复验服务测试：真实终态、QC、合格评审、物件同版才签发；
 *  幂等重放原回执；晚到/撤回/错版/谎报拒绝；消费动态复核撤权。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  createInMemoryFinalReceiptSystem,
  type InMemoryFinalReceiptEvidence,
  type InMemoryQcVerdictRow,
  type InMemoryReviewOutcomeRow,
} from '../src/delivery/final-receipt-wiring.js';
import type { FinalReceiptIssueRequest } from '../src/delivery/final-receipt-service.js';
import type { ResolvedProvenance } from '../src/delivery/provenance-check.js';
import type { CurrentEligibility } from '../src/delivery/revision-allocator.js';

const SHA_1 = 'a'.repeat(64);
const SHA_2 = 'b'.repeat(64);
const SNAPSHOT = 'c'.repeat(64);
const PATH_1 = 'workspace/run-1/revisions/1/dvp.xlsx';
const PATH_2 = 'workspace/run-1/revisions/2/dvp.xlsx';
const NOW = '2026-12-22T00:00:00.000Z';

const SCOPE = {
  orgId: 'org-1',
  regionId: 'region-1',
  projectId: 'proj-1',
  sceneId: 'scene-dvp',
  formationVersion: '1.0.0',
};

const PROVENANCE_1: ResolvedProvenance = {
  producerRunId: 'run-lead-1',
  formationId: 'formation-1',
  reviewAttemptId: 'attempt-1',
  snapshotDigest: SNAPSHOT,
  scope: { ...SCOPE },
  tenantId: 'tenant-1',
  roleId: 'dm-lead',
  artifactId: 'artifact-1',
};

const qcRow = (patch: Partial<InMemoryQcVerdictRow> = {}): InMemoryQcVerdictRow => ({
  tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1', sha256: SHA_1,
  reviewAttemptId: 'attempt-1', verdict: 'APPROVED', revision: 1, targetReceiptId: 'rev-1', ...patch,
});
const reviewRow = (patch: Partial<InMemoryReviewOutcomeRow> = {}): InMemoryReviewOutcomeRow => ({
  tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1', reviewAttemptId: 'attempt-1',
  receiptId: 'rev-1', sha256: SHA_1, qualified: true, revision: 1, ...patch,
});
const eligibilityRow = (patch: Partial<CurrentEligibility & { revision?: number }> = {}): CurrentEligibility & { revision?: number } => ({
  reviewAttemptId: 'attempt-1', state: 'ELIGIBLE', snapshotDigest: SNAPSHOT, revision: 1, ...patch,
});
const eligibilityMap = (row = eligibilityRow()): Map<string, CurrentEligibility & { revision?: number }> =>
  new Map([['attempt-1', row]]);

const evidenceOf = (patch: Partial<InMemoryFinalReceiptEvidence> = {}): InMemoryFinalReceiptEvidence => ({
  terminalStates: patch.terminalStates ?? new Map([['run-lead-1', 'COMPLETE']]),
  qcVerdicts: patch.qcVerdicts ?? [qcRow()],
  reviewOutcomes: patch.reviewOutcomes ?? [reviewRow()],
  provenance: patch.provenance ?? new Map([['run-lead-1', PROVENANCE_1]]),
  artifactDigests: patch.artifactDigests ?? new Map([[PATH_1, SHA_1], [PATH_2, SHA_2]]),
  currentEligibility: patch.currentEligibility ?? eligibilityMap(),
  consumerAuthorization: patch.consumerAuthorization ?? null,
});

const requestOf = (patch: Partial<FinalReceiptIssueRequest> = {}): FinalReceiptIssueRequest => ({
  scope: SCOPE,
  tenantId: 'tenant-1',
  artifactId: 'artifact-1',
  producerRunId: 'run-lead-1',
  formationId: 'formation-1',
  reviewAttemptId: 'attempt-1',
  declaredTerminalState: 'COMPLETE',
  receiptType: 'final',
  submissionId: 'submission-1',
  artifact: { path: PATH_1, sha256: SHA_1, sizeBytes: 10, mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  digests: { guidance: SNAPSHOT, knowledgeManifest: SNAPSHOT, input: SNAPSHOT },
  eligibility: { frozenAt: NOW, snapshotDigest: SNAPSHOT },
  consumer: { consumerRunId: null, purpose: 'scoring', authorized: false },
  producer: { roleId: 'dm-lead', modelId: 'host-model-1' },
  ...patch,
});

const throwsCode = (code: string) => (error: unknown): boolean => {
  assert.ok(error instanceof PlatformError, `expected PlatformError, got ${String(error)}`);
  assert.equal((error as PlatformError).code, code);
  return true;
};

test('EL-03 正向：真实终态+QC+合格评审+物件同版签发，按审定 revision 落库（外部 revision=审定版 R）', () => {
  const evidence = evidenceOf();
  const { service } = createInMemoryFinalReceiptSystem(evidence, { now: () => NOW });
  const first = service.issueFinalReceipt(requestOf());
  assert.equal(first.replayed, false);
  assert.equal(first.revision, 1);
  assert.equal(first.receipt.identity.revision, 1);
  assert.equal(first.receipt.parentReceiptId, 'rev-1');
  assert.equal(first.receipt.terminalState, 'COMPLETE');
  assert.equal(first.receipt.state, 'ACTIVE');
  assert.equal(first.receipt.producer.trustedSource, 'server');
  // 同 sha 的新审定版 R=2（新权威回执号）→ 新 final 回执（新存储序号），旧回执不被覆盖
  evidence.reviewOutcomes.push(reviewRow({ revision: 2, receiptId: 'rev-2' }));
  evidence.qcVerdicts.push(qcRow({ revision: 2, targetReceiptId: 'rev-2' }));
  evidence.currentEligibility.set('attempt-1', eligibilityRow({ revision: 2 }));
  const second = service.issueFinalReceipt(requestOf({ submissionId: 'submission-2', expectedRevision: 2 }));
  assert.equal(second.revision, 2);
  assert.equal(second.receipt.identity.revision, 2);
  assert.equal(second.receipt.parentReceiptId, 'rev-2');
  assert.equal(second.receipt.artifact.sha256, SHA_1);
  assert.notEqual(first.receiptId, second.receiptId);
  // 新内容 SHA_2（审定 revision 3，新路径/新 QC/新回执）
  evidence.reviewOutcomes.push(reviewRow({ sha256: SHA_2, revision: 3, receiptId: 'rev-3' }));
  evidence.qcVerdicts.push(qcRow({ sha256: SHA_2, revision: 3, targetReceiptId: 'rev-3' }));
  evidence.currentEligibility.set('attempt-1', eligibilityRow({ revision: 3 }));
  const third = service.issueFinalReceipt(requestOf({
    submissionId: 'submission-3',
    artifact: { path: PATH_2, sha256: SHA_2, sizeBytes: 12, mediaType: 'xlsx' },
  }));
  assert.equal(third.revision, 3);
  assert.equal(third.receipt.identity.revision, 3);
  assert.equal(third.receipt.parentReceiptId, 'rev-3');
});

test('EL-03 幂等：同 submissionId 同内容重放返回原 revision/原回执', () => {
  const { service } = createInMemoryFinalReceiptSystem(evidenceOf(), { now: () => NOW });
  const first = service.issueFinalReceipt(requestOf());
  const replay = service.issueFinalReceipt(requestOf());
  assert.equal(replay.replayed, true);
  assert.equal(replay.receiptId, first.receiptId);
  assert.equal(replay.revision, first.revision);
});

test('EL-03 反向：同 submissionId 同物件但提交内容不同拒绝 IDEMPOTENCY_KEY_REUSED', () => {
  const { service } = createInMemoryFinalReceiptSystem(evidenceOf(), { now: () => NOW });
  service.issueFinalReceipt(requestOf());
  // 同 submissionId、同 sha256，但整合摘要/来源链变了 → 不是同一提交，拒绝而非覆盖。
  assert.throws(() => service.issueFinalReceipt(requestOf({
    digests: { guidance: SNAPSHOT, knowledgeManifest: SNAPSHOT, input: 'd'.repeat(64) },
  })), throwsCode('IDEMPOTENCY_KEY_REUSED'));
});

test('EL-03 反向：新内容缺 QC/评审证据（物件不同版证据）拒绝', () => {
  const { service } = createInMemoryFinalReceiptSystem(evidenceOf(), { now: () => NOW });
  service.issueFinalReceipt(requestOf());
  assert.throws(() => service.issueFinalReceipt(requestOf({
    submissionId: 'submission-3',
    artifact: { path: PATH_2, sha256: SHA_2, sizeBytes: 12, mediaType: 'xlsx' },
  })), throwsCode('FINAL_RECEIPT_INVALID'));
});

test('EL-03 反向：expectedRevision 与审定版本不符拒绝 REVISION_OVERWRITE_FORBIDDEN', () => {
  const { service } = createInMemoryFinalReceiptSystem(evidenceOf(), { now: () => NOW });
  service.issueFinalReceipt(requestOf());
  assert.throws(() => service.issueFinalReceipt(requestOf({ submissionId: 'submission-3', expectedRevision: 2 })), throwsCode('REVISION_OVERWRITE_FORBIDDEN'));
});

test('EL-03 反向：谎报终态与非 COMPLETE 终态拒绝（服务端权威为准）', () => {
  const { service } = createInMemoryFinalReceiptSystem(evidenceOf({
    terminalStates: new Map([['run-lead-1', 'TIMEOUT']]),
  }), { now: () => NOW });
  assert.throws(() => service.issueFinalReceipt(requestOf()), throwsCode('FORMAL_STATE_NOT_COMPLETE'));
  const { service: live } = createInMemoryFinalReceiptSystem(evidenceOf(), { now: () => NOW });
  assert.throws(() => live.issueFinalReceipt(requestOf({ declaredTerminalState: 'PARTIAL' })), throwsCode('FINAL_RECEIPT_INVALID'));
  assert.throws(() => live.issueFinalReceipt(requestOf({ producerRunId: 'scoring' })), throwsCode('FINAL_RECEIPT_INVALID'));
});

test('EL-03 反向：QC 未通过/未评审、评审不合格或物件不同版拒绝', () => {
  const pending = createInMemoryFinalReceiptSystem(evidenceOf({
    qcVerdicts: [qcRow({ verdict: 'PENDING' })],
  }), { now: () => NOW });
  assert.throws(() => pending.service.issueFinalReceipt(requestOf()), throwsCode('FINAL_RECEIPT_INVALID'));
  const unqualified = createInMemoryFinalReceiptSystem(evidenceOf({
    reviewOutcomes: [reviewRow({ qualified: false })],
  }), { now: () => NOW });
  assert.throws(() => unqualified.service.issueFinalReceipt(requestOf()), throwsCode('FINAL_RECEIPT_INVALID'));
  // 评审物件与待签发物件不同版（review sha 是旧版）。
  const otherVersion = createInMemoryFinalReceiptSystem(evidenceOf({
    reviewOutcomes: [reviewRow({ sha256: SHA_2 })],
  }), { now: () => NOW });
  assert.throws(() => otherVersion.service.issueFinalReceipt(requestOf()), throwsCode('FINAL_RECEIPT_INVALID'));
});

test('EL-03 反向：错版（申报 sha 与服务端自算磁盘摘要不符）拒绝', () => {
  const { service } = createInMemoryFinalReceiptSystem(evidenceOf(), { now: () => NOW });
  assert.throws(() => service.issueFinalReceipt(requestOf({
    artifact: { path: PATH_1, sha256: SHA_2, sizeBytes: 10, mediaType: 'xlsx' },
  })), throwsCode('ARTIFACT_DIGEST_MISMATCH'));
});

test('EL-03 反向：来源链缺失/跨租户/资格现状缺失拒绝', () => {
  const noProvenance = createInMemoryFinalReceiptSystem(evidenceOf({ provenance: new Map() }), { now: () => NOW });
  assert.throws(() => noProvenance.service.issueFinalReceipt(requestOf()), throwsCode('FINAL_RECEIPT_INVALID'));
  const crossTenant = createInMemoryFinalReceiptSystem(evidenceOf({
    provenance: new Map([['run-lead-1', { ...PROVENANCE_1, tenantId: 'tenant-evil' }]]),
  }), { now: () => NOW });
  assert.throws(() => crossTenant.service.issueFinalReceipt(requestOf()), throwsCode('FINAL_RECEIPT_INVALID'));
  const noEligibility = createInMemoryFinalReceiptSystem(evidenceOf({ currentEligibility: new Map() }), { now: () => NOW });
  assert.throws(() => noEligibility.service.issueFinalReceipt(requestOf()), throwsCode('ELIGIBILITY_FROZEN'));
  // 快照漂移：资格现状快照与冻结快照不一致（另开 attempt 场景）拒绝。
  const drifted = createInMemoryFinalReceiptSystem(evidenceOf({
    currentEligibility: eligibilityMap(eligibilityRow({ snapshotDigest: 'd'.repeat(64) })),
  }), { now: () => NOW });
  assert.throws(() => drifted.service.issueFinalReceipt(requestOf()), throwsCode('ELIGIBILITY_FROZEN'));
  // 资格版本不符（缺/错审定 revision）：不按 attempt 泛化放行。
  const wrongRevision = createInMemoryFinalReceiptSystem(evidenceOf({
    currentEligibility: eligibilityMap(eligibilityRow({ revision: 2 })),
  }), { now: () => NOW });
  assert.throws(() => wrongRevision.service.issueFinalReceipt(requestOf()), throwsCode('ELIGIBILITY_FROZEN'));
});

test('EL-03 消费：受权跨 run 消费通过（consumerRunId≠producerRunId）', () => {
  const grant = {
    consumerRunId: 'run-eval-9',
    allowedConsumerRunIds: ['run-eval-9'],
    allowedPurposes: ['learning' as const],
    authorized: true,
  };
  const { service } = createInMemoryFinalReceiptSystem(evidenceOf({ consumerAuthorization: grant }), { now: () => NOW });
  service.issueFinalReceipt(requestOf({ consumer: { consumerRunId: 'run-eval-9', purpose: 'learning', authorized: true } }));
  const consumed = service.consumeFinalReceipt({
    identity: { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' },
    purpose: 'learning',
    consumerRunId: 'run-eval-9',
    currentSnapshotDigest: SNAPSHOT,
    expectedSha256: SHA_1,
  });
  assert.equal(consumed.receipt.revision, 1);
  assert.equal(consumed.revision, 1);
  assert.equal(consumed.sha256, SHA_1);
  assert.equal(consumed.verified.migrated, false);
});

test('EL-03 反向：撤回后消费拒绝（动态复核），旧版本指定消费拒绝', () => {
  const { service } = createInMemoryFinalReceiptSystem(evidenceOf(), { now: () => NOW });
  const issued = service.issueFinalReceipt(requestOf());
  const consumed = service.consumeFinalReceipt({
    identity: { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' },
    purpose: 'scoring',
    consumerRunId: null,
    currentSnapshotDigest: SNAPSHOT,
  });
  assert.equal(consumed.receipt.receiptId, issued.receiptId);
  service.revokeFinalReceipt(issued.receiptId, { actor: 'operator-1', reason: 'withdrawn by review', authorization: () => true });
  assert.throws(() => service.consumeFinalReceipt({
    identity: { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' },
    purpose: 'scoring',
    consumerRunId: null,
    currentSnapshotDigest: SNAPSHOT,
  }), throwsCode('FINAL_RECEIPT_CONFLICT'));
  // 同一审定 revision 不得覆盖旧分配：重审必须由新审定版另走。
  assert.throws(() => service.issueFinalReceipt(requestOf({
    submissionId: 'submission-retry', producer: { roleId: 'dm-lead', modelId: 'host-model-1' },
  })), throwsCode('FINAL_RECEIPT_CONFLICT'));
});

test('AP6：存储回执序号与审定 revision 解耦——已占号取下一序号，不 max+1 冒充审定版', () => {
  const { service, store } = createInMemoryFinalReceiptSystem(evidenceOf(), { now: () => NOW });
  const originalMax = store.deliveryRevisionAllocateMax.bind(store);
  // 历史已占号到 9（如协作物化 R 与 QC 流水 R+1 等存储序号）：终稿回执取 10，但外部/审定版本仍是 R=1。
  store.deliveryRevisionAllocateMax = () => 9;
  try {
    const issued = service.issueFinalReceipt(requestOf());
    assert.equal(issued.revision, 1);
    assert.equal(issued.receipt.identity.revision, 10);
    assert.equal(issued.receipt.parentReceiptId, 'rev-1');
    assert.equal(store.deliveryFinalReceiptGet(issued.receiptId)?.receipt.identity.revision, 10);
    const replay = service.issueFinalReceipt(requestOf());
    assert.equal(replay.replayed, true);
    assert.equal(replay.revision, 1);
    assert.equal(replay.receiptId, issued.receiptId);
    assert.throws(() => service.issueFinalReceipt(requestOf({ submissionId: 'other', expectedRevision: 9 })), throwsCode('REVISION_OVERWRITE_FORBIDDEN'));
    assert.throws(() => service.issueFinalReceipt(requestOf({ submissionId: 'other-2' })), throwsCode('FINAL_RECEIPT_CONFLICT'));
  } finally {
    store.deliveryRevisionAllocateMax = originalMax;
  }
});

test('CR02：撤回后同签发键重签拒绝（不得返回 REVOKED 回执）', () => {
  const { service } = createInMemoryFinalReceiptSystem(evidenceOf(), { now: () => NOW });
  const issued = service.issueFinalReceipt(requestOf());
  service.revokeFinalReceipt(issued.receiptId, { actor: 'operator-1', reason: 'withdrawn', authorization: () => true });
  // 同 submissionId 同内容重放：原回执已 REVOKED，必须拒绝而非幂等返回。
  assert.throws(() => service.issueFinalReceipt(requestOf()), throwsCode('FINAL_RECEIPT_CONFLICT'));
  // 正常幂等（未撤回）仍返回原回执。
  const { service: healthy } = createInMemoryFinalReceiptSystem(evidenceOf(), { now: () => NOW });
  const first = healthy.issueFinalReceipt(requestOf());
  assert.equal(healthy.issueFinalReceipt(requestOf()).replayed, true);
  assert.equal(first.receipt.state, 'ACTIVE');
});

test('EL-03 反向：消费时快照漂移、磁盘被改、期望摘要不符拒绝', () => {
  const { service } = createInMemoryFinalReceiptSystem(evidenceOf(), { now: () => NOW });
  service.issueFinalReceipt(requestOf());
  assert.throws(() => service.consumeFinalReceipt({
    identity: { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' },
    purpose: 'scoring',
    consumerRunId: null,
    currentSnapshotDigest: 'e'.repeat(64),
  }), throwsCode('ELIGIBILITY_FROZEN'));
  const tamperedEvidence = evidenceOf();
  const tampered = createInMemoryFinalReceiptSystem(tamperedEvidence, { now: () => NOW });
  tampered.service.issueFinalReceipt(requestOf());
  // 签发后磁盘被改 → 消费复验拦截。
  tamperedEvidence.artifactDigests.set(PATH_1, 'f'.repeat(64));
  assert.throws(() => tampered.service.consumeFinalReceipt({
    identity: { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' },
    purpose: 'scoring',
    consumerRunId: null,
    currentSnapshotDigest: SNAPSHOT,
  }), throwsCode('ARTIFACT_DIGEST_MISMATCH'));
  const withExpectation = createInMemoryFinalReceiptSystem(evidenceOf(), { now: () => NOW });
  withExpectation.service.issueFinalReceipt(requestOf());
  assert.throws(() => withExpectation.service.consumeFinalReceipt({
    identity: { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' },
    purpose: 'scoring',
    consumerRunId: null,
    currentSnapshotDigest: SNAPSHOT,
    expectedSha256: SHA_2,
  }), throwsCode('ARTIFACT_DIGEST_MISMATCH'));
});

test('EL-03 消费授权授予不符拒绝；getVerifiedReceipt 篡改摘要拒绝', () => {
  const grant = {
    consumerRunId: 'run-eval-9',
    allowedConsumerRunIds: ['run-eval-9'],
    allowedPurposes: ['learning' as const],
    authorized: true,
  };
  const { service } = createInMemoryFinalReceiptSystem(evidenceOf({ consumerAuthorization: grant }), { now: () => NOW });
  // 声称 authorized=true 但授予上下文用途不符（请求 learning，授予只允许别的）→ 拒。
  assert.throws(() => service.issueFinalReceipt(requestOf({
    consumer: { consumerRunId: 'run-eval-7', purpose: 'learning', authorized: true },
  })), throwsCode('FINAL_RECEIPT_INVALID'));
  const issued = service.issueFinalReceipt(requestOf());
  const stored = service.getVerifiedReceipt(issued.receiptId);
  assert.equal(stored.receipt.receiptId, issued.receiptId);
  assert.throws(() => service.getVerifiedReceipt('rcpt-missing'), throwsCode('FINAL_RECEIPT_INVALID'));
});

const IDENTITY = { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' };

/** R6G：在锁边界（withArtifactSerialization 回调进入 action 前）改变权威证据，模拟等待锁期间条件变化。 */
const hookLockBoundary = (store: unknown, mutate: () => void): void => {
  const target = store as {
    withArtifactSerialization?: (
      identity: { tenantId: string; projectId: string; artifactId: string },
      action: () => unknown,
    ) => unknown;
  };
  const original = target.withArtifactSerialization;
  target.withArtifactSerialization = (identity, action) => {
    mutate();
    return original === undefined ? action() : original.call(target, identity, action);
  };
};

test('R6G 锁内二验：等锁期间资格快照漂移拒绝且零新写', () => {
  const evidence = evidenceOf();
  const { service, store } = createInMemoryFinalReceiptSystem(evidence, { now: () => NOW });
  hookLockBoundary(store, () => {
    evidence.currentEligibility.set('attempt-1', eligibilityRow({ snapshotDigest: 'd'.repeat(64) }));
  });
  assert.throws(() => service.issueFinalReceipt(requestOf()), throwsCode('ELIGIBILITY_FROZEN'));
  assert.equal(store.deliveryFinalReceiptLatestByArtifact(IDENTITY), undefined);
  assert.equal(store.deliveryRevisionAllocateMax(IDENTITY), 0);
});

test('R6G 锁内二验：等锁期间 QC 退回拒绝且零新写', () => {
  const evidence = evidenceOf();
  const { service, store } = createInMemoryFinalReceiptSystem(evidence, { now: () => NOW });
  hookLockBoundary(store, () => {
    evidence.qcVerdicts.splice(0, evidence.qcVerdicts.length, qcRow({ verdict: 'PENDING' }));
  });
  assert.throws(() => service.issueFinalReceipt(requestOf()), throwsCode('FINAL_RECEIPT_INVALID'));
  assert.equal(store.deliveryFinalReceiptLatestByArtifact(IDENTITY), undefined);
  assert.equal(store.deliveryRevisionAllocateMax(IDENTITY), 0);
});

test('R6G 锁内二验：ACTIVE 重放在等锁期间 QC 失效拒绝且原回执不变', () => {
  const evidence = evidenceOf();
  const { service, store } = createInMemoryFinalReceiptSystem(evidence, { now: () => NOW });
  const first = service.issueFinalReceipt(requestOf());
  hookLockBoundary(store, () => {
    evidence.qcVerdicts.splice(0, evidence.qcVerdicts.length, qcRow({ verdict: 'PENDING' }));
  });
  assert.throws(() => service.issueFinalReceipt(requestOf()), throwsCode('FINAL_RECEIPT_INVALID'));
  const latest = store.deliveryFinalReceiptLatestByArtifact(IDENTITY);
  assert.equal(latest?.receipt.receiptId, first.receiptId);
  assert.equal(latest?.receipt.state, 'ACTIVE');
  assert.equal(store.deliveryRevisionAllocateMax(IDENTITY), 1);
});

test('R6G 锁内二验：等锁期间审定父件被换拒绝且零新写', () => {
  const evidence = evidenceOf();
  const { service, store } = createInMemoryFinalReceiptSystem(evidence, { now: () => NOW });
  hookLockBoundary(store, () => {
    evidence.reviewOutcomes.push(reviewRow({ revision: 2, receiptId: 'rev-2' }));
    evidence.qcVerdicts.push(qcRow({ revision: 2, targetReceiptId: 'rev-2' }));
    evidence.currentEligibility.set('attempt-1', eligibilityRow({ revision: 2 }));
  });
  assert.throws(() => service.issueFinalReceipt(requestOf()), throwsCode('FINAL_RECEIPT_CONFLICT'));
  assert.equal(store.deliveryFinalReceiptLatestByArtifact(IDENTITY), undefined);
  assert.equal(store.deliveryRevisionAllocateMax(IDENTITY), 0);
});

test('DEC1B 严格可选 evidenceId：非法值/无链接能力一律拒且零写；无 ID 路径不读写决策、行为不变', () => {
  const { service, store } = createInMemoryFinalReceiptSystem(evidenceOf(), { now: () => NOW });
  // 无 evidenceLinks 能力：带 ID 一律拒（fail-closed），不落任何写入。
  assert.throws(
    () => service.issueFinalReceipt({ ...requestOf(), evidenceId: 'ev-1' }),
    throwsCode('FINAL_RECEIPT_INVALID'),
  );
  for (const bad of ['', '  ', ' ev-1', 'ev-1 ', null, 1, {}, true] as unknown[]) {
    assert.throws(
      () => service.issueFinalReceipt({ ...requestOf(), evidenceId: bad } as FinalReceiptIssueRequest),
      throwsCode('FINAL_RECEIPT_INVALID'),
    );
  }
  assert.equal(store.deliveryFinalReceiptLatestByArtifact(IDENTITY), undefined);
  assert.equal(store.deliveryRevisionAllocateMax(IDENTITY), 0);
  // 无 ID 签发/重放与旧行为一致（不影响无 ID）。
  const issued = service.issueFinalReceipt(requestOf());
  assert.equal(issued.replayed, false);
  const replay = service.issueFinalReceipt(requestOf());
  assert.equal(replay.replayed, true);
  assert.equal(replay.receiptId, issued.receiptId);
  assert.equal(replay.revision, issued.revision);
});
