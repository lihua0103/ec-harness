import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  assertReceiptImmutable,
  assertReceiptReleasable,
  assertWorkspaceRelativePath,
  canonicalReceiptDigest,
  deriveReceiptIdempotencyKey,
  FINAL_RECEIPT_FLAG,
  FINAL_RECEIPT_SCHEMA_VERSION,
  isFinalReceiptEnabled,
  isReceiptConsumable,
  transitionReceiptState,
  validateFinalReceipt,
  verifyReceiptDigest,
  type FinalReceiptV1,
  type ReceiptScope,
} from '../src/delivery/final-receipt.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SNAPSHOT = 'c'.repeat(64);
const SCOPE: ReceiptScope = {
  orgId: 'org-1',
  regionId: 'region-1',
  projectId: 'proj-1',
  sceneId: 'scene-1',
  formationVersion: '1.0.0',
};

/** 合法回执：所有字段显式给出，幂等键按约定从幂等源推导。 */
const receiptOf = (patch: Record<string, unknown> = {}): FinalReceiptV1 => {
  const receiptType = (patch.receiptType ?? 'final') as FinalReceiptV1['receiptType'];
  const revision = (patch.revision ?? 1) as number;
  const artifactSha256 = SHA_A;
  const idempotencyKey = (patch.idempotencyKey ?? deriveReceiptIdempotencyKey({
    scope: SCOPE,
    receiptType,
    revision,
    artifactSha256,
    producerRunId: 'run-producer',
  })) as string;
  return {
    schemaVersion: FINAL_RECEIPT_SCHEMA_VERSION,
    receiptId: 'receipt-1',
    idempotencyKey,
    scope: SCOPE,
    identity: { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1', revision },
    producerRunId: 'run-producer',
    formationId: 'formation-1',
    reviewAttemptId: 'attempt-1',
    consumer: { consumerRunId: null, purpose: 'scoring', authorized: false },
    receiptType,
    revision,
    artifactId: 'artifact-1',
    allocation: { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1', revision, monotonic: true },
    issuance: { key: 'submission-1', issuedOnce: true },
    eligibility: { state: 'ELIGIBLE', frozenAt: '2026-12-22T00:00:00.000Z', recheckedAt: null, snapshotDigest: SNAPSHOT },
    fenceToken: 'fence-1',
    parentReceiptId: null,
    producer: { roleId: 'dm-lead', producerRunId: 'run-producer', trustedSource: 'server', modelId: 'model-1' },
    artifact: { path: 'workspace/run-1/revisions/1/draft.csv', sha256: SHA_A, sizeBytes: 1024, mediaType: 'text/csv' },
    digests: { guidance: SHA_A, knowledgeManifest: SHA_B, input: SHA_A },
    terminalState: 'COMPLETE',
    state: 'ACTIVE',
    previousState: null,
    createdAt: '2026-12-22T00:00:00.000Z',
    stateChangedAt: null,
    revokedBy: null,
    revokedReason: null,
    supersedes: null,
    outboxEventId: 'outbox-1',
    ...patch,
  } as FinalReceiptV1;
};

test('开关 DELIVERY_FINAL_RECEIPT_V1 默认关，仅显式真值视为打开', () => {
  assert.equal(FINAL_RECEIPT_FLAG, 'DELIVERY_FINAL_RECEIPT_V1');
  assert.equal(isFinalReceiptEnabled({}), false);
  assert.equal(isFinalReceiptEnabled({ DELIVERY_FINAL_RECEIPT_V1: '' }), false);
  assert.equal(isFinalReceiptEnabled({ DELIVERY_FINAL_RECEIPT_V1: '0' }), false);
  assert.equal(isFinalReceiptEnabled({ DELIVERY_FINAL_RECEIPT_V1: 'false' }), false);
  assert.equal(isFinalReceiptEnabled({ DELIVERY_FINAL_RECEIPT_V1: 'off' }), false);
  assert.equal(isFinalReceiptEnabled({ DELIVERY_FINAL_RECEIPT_V1: 'no' }), false);
  assert.equal(isFinalReceiptEnabled({ DELIVERY_FINAL_RECEIPT_V1: '1' }), true);
  assert.equal(isFinalReceiptEnabled({ DELIVERY_FINAL_RECEIPT_V1: 'TRUE' }), true);
  assert.equal(isFinalReceiptEnabled({ DELIVERY_FINAL_RECEIPT_V1: 'on' }), true);
});

test('封闭 schema：合法回执通过，未知 schemaVersion、缺字段、类型不符、未知键一律拒绝', () => {
  assert.doesNotThrow(() => validateFinalReceipt(receiptOf()));
  assert.throws(() => validateFinalReceipt(receiptOf({ schemaVersion: 'final-receipt/v2' })), isPlatformError('FINAL_RECEIPT_INVALID'));
  const missing = receiptOf();
  delete (missing as unknown as Record<string, unknown>).artifactId;
  assert.throws(() => validateFinalReceipt(missing), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => validateFinalReceipt(receiptOf({ revision: '1' })), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => validateFinalReceipt(receiptOf({ receiptType: 'unknown' })), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => validateFinalReceipt(receiptOf({ terminalState: 'DONE' })), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(
    () => validateFinalReceipt(receiptOf({ producer: { roleId: 'dm-lead', producerRunId: 'run-producer', trustedSource: 'model', modelId: 'm' } })),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  assert.throws(() => validateFinalReceipt(receiptOf({ extraField: true })), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => validateFinalReceipt(receiptOf({ allocation: { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1', revision: 2, monotonic: true } })), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => validateFinalReceipt(receiptOf({ allocation: { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1', revision: 1, monotonic: false } })), isPlatformError('FINAL_RECEIPT_INVALID'));
});

test('工件路径必须工作区相对：拒绝绝对路径、驱动器、反斜杠与 .. 越界', () => {
  assert.doesNotThrow(() => assertWorkspaceRelativePath('workspace/run-1/revisions/1/draft.csv'));
  assert.throws(() => assertWorkspaceRelativePath('/etc/passwd'), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => assertWorkspaceRelativePath('C:/data/output.csv'), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => assertWorkspaceRelativePath('C:\\data\\output.csv'), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => assertWorkspaceRelativePath('workspace\\run-1\\draft.csv'), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => assertWorkspaceRelativePath('../outside.csv'), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => assertWorkspaceRelativePath('workspace/../../outside.csv'), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => assertWorkspaceRelativePath(''), isPlatformError('FINAL_RECEIPT_INVALID'));
  const badPath = receiptOf({ artifact: { path: '/abs/file.csv', sha256: SHA_A, sizeBytes: 10, mediaType: 'text/csv' } });
  assert.throws(() => validateFinalReceipt(badPath), isPlatformError('FINAL_RECEIPT_INVALID'));
});

test('规范化摘要稳定可复算：键序无关，篡改内容或摘要被拒', () => {
  const receipt = validateFinalReceipt(receiptOf());
  const digest = canonicalReceiptDigest(receipt);
  assert.match(digest, /^[a-f0-9]{64}$/);
  // 同一内容不同键序（重建对象）仍得同一摘要。
  const reordered = Object.fromEntries(Object.entries(receipt).reverse()) as unknown as FinalReceiptV1;
  assert.equal(canonicalReceiptDigest(reordered), digest);
  assert.doesNotThrow(() => verifyReceiptDigest(receipt, digest));
  // 篡改载荷：规范化摘要变化，旧摘要校验失败。
  const tampered = { ...receipt, artifact: { ...receipt.artifact, sizeBytes: 2048 } };
  assert.notEqual(canonicalReceiptDigest(tampered), digest);
  assert.throws(() => verifyReceiptDigest(tampered, digest), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyReceiptDigest(receipt, 'not-a-digest'), isPlatformError('FINAL_RECEIPT_INVALID'));
  // 篡改资格冻结事实（state/frozenAt/snapshotDigest）必须改变摘要并被摘要校验发现。
  for (const mutatedEligibility of [
    { ...receipt.eligibility, state: 'INELIGIBLE' as const },
    { ...receipt.eligibility, frozenAt: '2026-12-21T00:00:00.000Z' },
    { ...receipt.eligibility, snapshotDigest: SHA_B },
  ]) {
    const mutated = { ...receipt, eligibility: mutatedEligibility };
    assert.notEqual(canonicalReceiptDigest(mutated), digest);
    assert.throws(() => verifyReceiptDigest(mutated, digest), isPlatformError('FINAL_RECEIPT_INVALID'));
  }
  // 仅资格复验时间 recheckedAt 可变，不改变规范化摘要。
  const rechecked = { ...receipt, eligibility: { ...receipt.eligibility, recheckedAt: '2026-12-22T05:00:00.000Z' } };
  assert.equal(canonicalReceiptDigest(rechecked), digest);
  assert.doesNotThrow(() => verifyReceiptDigest(rechecked, digest));
  // 篡改 artifact.sha256 但保留旧幂等键：封闭校验按幂等键摘要不一致拒绝。
  const forged = { ...receipt, artifact: { ...receipt.artifact, sha256: SHA_B } } as FinalReceiptV1;
  assert.throws(() => validateFinalReceipt(forged), isPlatformError('FINAL_RECEIPT_INVALID'));
});

test('状态机：ACTIVE→REVOKED/SUPERSEDED 写 previousState/操作者/原因/摘要不变，终态不可再迁', () => {
  const active = validateFinalReceipt(receiptOf());
  const revoked = transitionReceiptState(active, {
    to: 'REVOKED',
    actor: 'qc-lead',
    reason: 'QC 不通过',
    at: '2026-12-22T01:00:00.000Z',
  });
  assert.equal(revoked.state, 'REVOKED');
  assert.equal(revoked.previousState, 'ACTIVE');
  assert.equal(revoked.stateChangedAt, '2026-12-22T01:00:00.000Z');
  assert.equal(revoked.revokedBy, 'qc-lead');
  assert.equal(revoked.revokedReason, 'QC 不通过');
  assert.equal(active.stateChangedAt, null);
  // 状态变更时间必须合法且已持久化到状态字段；终态缺 stateChangedAt 被封闭校验拒绝。
  assert.throws(
    () => validateFinalReceipt({ ...revoked, stateChangedAt: null }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  assert.throws(
    () => transitionReceiptState(active, { to: 'REVOKED', actor: 'qc', reason: 'r', at: 'not-a-time' }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  assert.equal(canonicalReceiptDigest(revoked), canonicalReceiptDigest(active));
  assert.doesNotThrow(() => assertReceiptImmutable(active, revoked));
  // 已终态不能再迁。
  assert.throws(
    () => transitionReceiptState(revoked, { to: 'SUPERSEDED', actor: 'a', reason: 'b', at: '2026-12-22T02:00:00.000Z' }),
    isPlatformError('FINAL_RECEIPT_CONFLICT'),
  );
  // 除状态字段外不可变守卫。
  const mutated = { ...revoked, artifact: { ...revoked.artifact, sizeBytes: 9 } };
  assert.throws(() => assertReceiptImmutable(active, mutated), isPlatformError('FINAL_RECEIPT_INVALID'));
  // SUPERSEDED 路径可用。
  const superseded = transitionReceiptState(active, { to: 'SUPERSEDED', actor: 'a', reason: 'r', at: '2026-12-22T03:00:00.000Z' });
  assert.equal(superseded.state, 'SUPERSEDED');
  assert.equal(superseded.previousState, 'ACTIVE');
  assert.equal(superseded.stateChangedAt, '2026-12-22T03:00:00.000Z');
});

test('仅 final 回执可消费/放行：非 final 即使 ACTIVE/COMPLETE/ELIGIBLE 一律拒绝', () => {
  const allowed = validateFinalReceipt(receiptOf({ receiptType: 'final' }));
  assert.equal(isReceiptConsumable(allowed), true);
  assert.doesNotThrow(() => assertReceiptReleasable(allowed, SNAPSHOT));
  for (const receiptType of ['draft', 'contribution', 'integrated', 'revision', 'qc'] as const) {
    const receipt = validateFinalReceipt(receiptOf({ receiptType }));
    assert.equal(receipt.state, 'ACTIVE');
    assert.equal(receipt.terminalState, 'COMPLETE');
    assert.equal(receipt.eligibility.state, 'ELIGIBLE');
    assert.equal(isReceiptConsumable(receipt), false, `${receiptType} 不得可消费`);
    assert.throws(
      () => assertReceiptReleasable(receipt, SNAPSHOT),
      isPlatformError('FINAL_RECEIPT_INVALID'),
      `${receiptType} 不得放行`,
    );
  }
});

test('放行判定：ACTIVE+COMPLETE+ELIGIBLE 且快照一致才放行，撤回/替代/非 COMPLETE/快照失配全拒', () => {
  const active = validateFinalReceipt(receiptOf());
  assert.doesNotThrow(() => assertReceiptReleasable(active, SNAPSHOT));
  assert.throws(() => assertReceiptReleasable(active, SHA_B), isPlatformError('ELIGIBILITY_FROZEN'));
  const revoked = transitionReceiptState(active, { to: 'REVOKED', actor: 'qc', reason: 'r', at: '2026-12-22T01:00:00.000Z' });
  assert.throws(() => assertReceiptReleasable(revoked, SNAPSHOT), isPlatformError('FINAL_RECEIPT_CONFLICT'));
  const superseded = transitionReceiptState(active, { to: 'SUPERSEDED', actor: 'qc', reason: 'r', at: '2026-12-22T01:00:00.000Z' });
  assert.throws(() => assertReceiptReleasable(superseded, SNAPSHOT), isPlatformError('FINAL_RECEIPT_CONFLICT'));
  const partial = validateFinalReceipt(receiptOf({ terminalState: 'PARTIAL' }));
  assert.throws(() => assertReceiptReleasable(partial, SNAPSHOT), isPlatformError('FINAL_RECEIPT_INVALID'));
  const ineligible = validateFinalReceipt(receiptOf({
    eligibility: { state: 'INELIGIBLE', frozenAt: '2026-12-22T00:00:00.000Z', recheckedAt: null, snapshotDigest: SNAPSHOT },
  }));
  assert.throws(() => assertReceiptReleasable(ineligible, SNAPSHOT), isPlatformError('FINAL_RECEIPT_INVALID'));
});
