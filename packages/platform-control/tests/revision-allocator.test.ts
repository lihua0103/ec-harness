import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { DeliveryManifest, DeliveryPackageRecord, DeliveryPackageState } from '../src/store.js';
import {
  deriveReceiptIdempotencyKey,
  type ReceiptScope,
} from '../src/delivery/final-receipt.js';
import {
  freezeEligibility,
  InMemoryRevisionAllocator,
  openReviewAttempt,
  recheckEligibility,
  snapshotDigestOf,
  type AllocatableReceipt,
} from '../src/delivery/revision-allocator.js';
import { planSeal } from '../src/delivery/versioned-delivery-adapter.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SNAPSHOT = snapshotDigestOf({ snapshot: 'frozen-v1' });
const SCOPE: ReceiptScope = {
  orgId: 'org-1',
  regionId: 'region-1',
  projectId: 'proj-1',
  sceneId: 'scene-1',
  formationVersion: '1.0.0',
};

let seq = 0;
/** 构造签发请求：默认最终回执、COMPLETE、ELIGIBLE，幂等键/签发键/回执号由调用方或序号区分。 */
const requestOf = (overrides: Partial<AllocatableReceipt> = {}): AllocatableReceipt => {
  seq += 1;
  const revisionForKey = overrides.expectedRevision ?? 1;
  const artifactSha256 = overrides.artifact?.sha256 ?? SHA_A;
  const receiptType = overrides.receiptType ?? 'final';
  const producerRunId = overrides.producerRunId ?? 'run-producer';
  const idempotencyKey = overrides.idempotencyKey ?? deriveReceiptIdempotencyKey({
    scope: SCOPE,
    receiptType,
    revision: revisionForKey,
    artifactSha256,
    producerRunId,
  });
  return {
    receiptId: `receipt-${seq}`,
    idempotencyKey,
    scope: SCOPE,
    tenantId: 'tenant-1',
    projectId: 'proj-1',
    artifactId: 'artifact-1',
    producerRunId,
    formationId: 'formation-1',
    reviewAttemptId: 'attempt-1',
    consumer: { consumerRunId: null, purpose: 'scoring', authorized: false },
    receiptType,
    issuance: { key: `submission-${seq}`, issuedOnce: true },
    eligibility: { state: 'ELIGIBLE', frozenAt: '2026-12-22T00:00:00.000Z', recheckedAt: null, snapshotDigest: SNAPSHOT },
    fenceToken: '',
    parentReceiptId: null,
    producer: overrides.producer ?? { roleId: 'dm-lead', producerRunId, trustedSource: 'server', modelId: 'model-1' },
    artifact: { path: 'workspace/run-1/revisions/1/draft.csv', sha256: artifactSha256, sizeBytes: 1024, mediaType: 'text/csv' },
    digests: { guidance: SHA_A, knowledgeManifest: SHA_B, input: SHA_A },
    terminalState: 'COMPLETE',
    supersedes: null,
    outboxEventId: `outbox-${seq}`,
    ...overrides,
  };
};

const allocatorWithFence = () => {
  const allocator = new InMemoryRevisionAllocator({ now: () => '2026-12-22T00:00:00.000Z' });
  const lease = allocator.acquireFence({ tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' });
  return { allocator, lease };
};

test('同幂等键重复调用返回同一 revision 与同一回执，存储仅一行', () => {
  const { allocator, lease } = allocatorWithFence();
  const request = requestOf({ fenceToken: lease.fenceToken });
  const first = allocator.allocate(request);
  assert.equal(first.replayed, false);
  assert.equal(first.revision, 1);
  const replay = allocator.allocate({ ...request, receiptId: 'receipt-replay', outboxEventId: 'outbox-replay' });
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 1);
  assert.equal(replay.receipt.receiptId, first.receipt.receiptId);
  assert.equal(replay.receiptDigest, first.receiptDigest);
  assert.equal(allocator.receiptCount(), 1);
  assert.equal(allocator.receiptsOf({ tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' }).length, 1);
  assert.equal(allocator.maxRevision({ tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' }), 1);
});

test('新整合提交即使内容字节相同也分配新 revision（可同 sha256）与独立路径/回执', () => {
  const { allocator, lease } = allocatorWithFence();
  const first = allocator.allocate(requestOf({ fenceToken: lease.fenceToken }));
  const second = allocator.allocate(requestOf({
    fenceToken: lease.fenceToken,
    expectedRevision: 2,
    artifact: { path: 'workspace/run-1/revisions/2/draft.csv', sha256: SHA_A, sizeBytes: 1024, mediaType: 'text/csv' },
  }));
  assert.equal(second.replayed, false);
  assert.equal(second.revision, 2);
  assert.notEqual(second.receipt.receiptId, first.receipt.receiptId);
  assert.equal(second.receipt.artifact.sha256, first.receipt.artifact.sha256);
  assert.notEqual(second.receipt.artifact.path, first.receipt.artifact.path);
  assert.equal(second.receipt.identity.revision, 2);
  assert.equal(allocator.receiptCount(), 2);
});

test('同幂等键不同内容抛 ISSUANCE_CONFLICT；签发键/幂等键被另一提交复用抛 IDEMPOTENCY_KEY_REUSED', () => {
  const { allocator, lease } = allocatorWithFence();
  const first = requestOf({ fenceToken: lease.fenceToken });
  allocator.allocate(first);
  // 同幂等键 + 不同 artifact 摘要 → ISSUANCE_CONFLICT。
  assert.throws(
    () => allocator.allocate({ ...first, artifact: { ...first.artifact, sha256: SHA_B }, receiptId: 'receipt-conflict' }),
    isPlatformError('ISSUANCE_CONFLICT'),
  );
  // 同幂等键 + 不同签发键 → IDEMPOTENCY_KEY_REUSED。
  assert.throws(
    () => allocator.allocate({ ...first, issuance: { key: 'submission-other', issuedOnce: true } }),
    isPlatformError('IDEMPOTENCY_KEY_REUSED'),
  );
  // 同签发键 + 不同幂等键（另一提交复用签发键）→ IDEMPOTENCY_KEY_REUSED。
  const another = requestOf({ fenceToken: lease.fenceToken, artifact: { ...first.artifact, sha256: SHA_B } });
  assert.throws(
    () => allocator.allocate({ ...another, issuance: first.issuance }),
    isPlatformError('IDEMPOTENCY_KEY_REUSED'),
  );
  assert.equal(allocator.receiptCount(), 1);
});

test('跨撤回/替代/失败连续分配严格单调递增、不复用、不回退到 1', () => {
  const { allocator, lease } = allocatorWithFence();
  const target = { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' };
  const first = allocator.allocate(requestOf({ fenceToken: lease.fenceToken }));
  allocator.transition(first.receipt.receiptId, { to: 'REVOKED', actor: 'qc', reason: '撤回', at: '2026-12-22T01:00:00.000Z' });
  const second = allocator.allocate(requestOf({ fenceToken: lease.fenceToken, expectedRevision: 2, terminalState: 'FAILED' }));
  allocator.transition(second.receipt.receiptId, { to: 'SUPERSEDED', actor: 'lead', reason: '被替代', at: '2026-12-22T02:00:00.000Z' });
  const third = allocator.allocate(requestOf({ fenceToken: lease.fenceToken, expectedRevision: 3, terminalState: 'TIMEOUT' }));
  const fourth = allocator.allocate(requestOf({ fenceToken: lease.fenceToken, expectedRevision: 4, terminalState: 'PARTIAL' }));
  assert.deepEqual([first.revision, second.revision, third.revision, fourth.revision], [1, 2, 3, 4]);
  assert.equal(allocator.maxRevision(target), 4);
  assert.deepEqual(
    allocator.receiptsOf(target).map((receipt) => receipt.revision),
    [1, 2, 3, 4],
  );
  // 已撤回/替代的回执不可再放行，也不能被复用为当前版本。
  assert.equal(allocator.stateOf(first.receipt.receiptId), 'REVOKED');
  assert.equal(allocator.stateOf(second.receipt.receiptId), 'SUPERSEDED');
  // 已发回执的旧件不得再次申请放行，只能新建 revision。
  assert.throws(
    () => allocator.assertFreshReleaseTarget({ ...target, revision: 1 }),
    isPlatformError('FINAL_RECEIPT_CONFLICT'),
  );
  assert.doesNotThrow(() => allocator.assertFreshReleaseTarget({ ...target, revision: 5 }));
});

test('并发两个写者争同一版本仅一个成功，旧 fenceToken 与离线写被拒', () => {
  const allocator = new InMemoryRevisionAllocator();
  const target = { tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' };
  const writerA = allocator.acquireFence(target);
  const writerB = allocator.acquireFence(target);
  // A 拿到旧 fenceToken，B 的获取使 A 失效：A 写入被拒。
  assert.throws(
    () => allocator.allocate(requestOf({ fenceToken: writerA.fenceToken, expectedRevision: 1 })),
    isPlatformError('FENCE_STALE_WRITE_REJECTED'),
  );
  // B 争同一版本成功。
  const won = allocator.allocate(requestOf({ fenceToken: writerB.fenceToken, expectedRevision: 1 }));
  assert.equal(won.revision, 1);
  // 第三个写者（另一提交）再争版本 1：已被占用，拒绝覆盖。
  const writerC = allocator.acquireFence(target);
  assert.throws(
    () => allocator.allocate(requestOf({ fenceToken: writerC.fenceToken, expectedRevision: 1, producerRunId: 'run-producer-c' })),
    isPlatformError('REVISION_OVERWRITE_FORBIDDEN'),
  );
  // 离线写拒绝。
  allocator.setOnline(false);
  assert.throws(
    () => allocator.allocate(requestOf({ fenceToken: writerC.fenceToken, expectedRevision: 2, producerRunId: 'run-producer-c' })),
    isPlatformError('OFFLINE_WRITE_REJECTED'),
  );
  allocator.setOnline(true);
  const afterOnline = allocator.allocate(requestOf({ fenceToken: writerC.fenceToken, expectedRevision: 2, producerRunId: 'run-producer-c' }));
  assert.equal(afterOnline.revision, 2);
  assert.equal(allocator.receiptCount(), 2);
});

test('资格开始冻结、提交/放行复验：失配/过期/换 attempt 抛 ELIGIBILITY_FROZEN，旧判定留痕另开 attempt', () => {
  const frozen = freezeEligibility({ reviewAttemptId: 'attempt-1', snapshotDigest: SNAPSHOT }, '2026-12-22T00:00:00.000Z');
  assert.equal(frozen.state, 'ELIGIBLE');
  assert.equal(frozen.frozenAt, '2026-12-22T00:00:00.000Z');
  const rechecked = recheckEligibility(frozen, {
    reviewAttemptId: 'attempt-1',
    state: 'ELIGIBLE',
    snapshotDigest: SNAPSHOT,
    validUntil: '2026-12-22T02:00:00.000Z',
  }, '2026-12-22T01:00:00.000Z');
  assert.equal(rechecked.recheckedAt, '2026-12-22T01:00:00.000Z');
  assert.equal(rechecked.frozenAt, frozen.frozenAt);
  // 快照失配。
  assert.throws(
    () => recheckEligibility(frozen, { reviewAttemptId: 'attempt-1', state: 'ELIGIBLE', snapshotDigest: SHA_A }, '2026-12-22T01:00:00.000Z'),
    isPlatformError('ELIGIBILITY_FROZEN'),
  );
  // 当前失效。
  assert.throws(
    () => recheckEligibility(frozen, { reviewAttemptId: 'attempt-1', state: 'INELIGIBLE', snapshotDigest: SNAPSHOT }, '2026-12-22T01:00:00.000Z'),
    isPlatformError('ELIGIBILITY_FROZEN'),
  );
  // 换 attempt（旧判定不再有效）。
  assert.throws(
    () => recheckEligibility(frozen, { reviewAttemptId: 'attempt-2', state: 'ELIGIBLE', snapshotDigest: SNAPSHOT }, '2026-12-22T01:00:00.000Z'),
    isPlatformError('ELIGIBILITY_FROZEN'),
  );
  // 过期。
  assert.throws(
    () => recheckEligibility(frozen, {
      reviewAttemptId: 'attempt-1', state: 'ELIGIBLE', snapshotDigest: SNAPSHOT, validUntil: '2026-12-22T00:30:00.000Z',
    }, '2026-12-22T01:00:00.000Z'),
    isPlatformError('ELIGIBILITY_FROZEN'),
  );
  // 旧判定只留痕并另开 reviewAttempt。
  const nextAttempt = openReviewAttempt(frozen, { reviewAttemptId: 'attempt-2', snapshotDigest: SHA_B }, '2026-12-22T01:00:00.000Z');
  assert.equal(nextAttempt.reviewAttemptId, 'attempt-2');
  assert.equal(frozen.reviewAttemptId, 'attempt-1');
  assert.equal(frozen.snapshotDigest, SNAPSHOT);
  // 提交时资格失效：分配即拒。
  const { allocator, lease } = allocatorWithFence();
  assert.throws(
    () => allocator.allocate(requestOf({
      fenceToken: lease.fenceToken,
      eligibility: { state: 'INELIGIBLE', frozenAt: frozen.frozenAt, recheckedAt: null, snapshotDigest: SNAPSHOT },
    })),
    isPlatformError('ELIGIBILITY_FROZEN'),
  );
});

test('planSeal 传入历史（含撤回/替代/终态包）版本按历史最大版本 +1 且不回退到 1；不传历史保持原行为', () => {
  const manifestOf = (names: readonly string[]): DeliveryManifest => ({
    runId: 'run-1',
    appId: 'app-1',
    appVersion: '1.0.0',
    artifacts: names.map((name, index) => ({ name, digest: `abcdef0${index}`, bytes: 100 + index })),
    review: null,
  });
  const recordOf = (packageId: string, names: readonly string[], patch: Partial<DeliveryPackageRecord> = {}): DeliveryPackageRecord => ({
    packageId,
    workId: 'work-1',
    runId: 'run-1',
    appId: 'app-1',
    state: 'SEALED' as DeliveryPackageState,
    manifest: manifestOf(names),
    packageDigest: `digest-${packageId}`,
    sealedBy: 'alice',
    revision: 1,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...patch,
  });
  const sealInput = { packageId: 'pkg-next', now: '2026-12-10T01:00:00.000Z', actor: 'alice' };

  // 不传历史：既有语义不变（无存活前驱即版本 1）。
  const withdrawnOnly = recordOf('pkg-1', ['a.txt'], { state: 'WITHDRAWN', withdrawReason: '错版', version: 5 });
  assert.deepEqual(planSeal([withdrawnOnly], manifestOf(['a.txt']), sealInput), { version: 1, supersedes: null, superseded: null });
  // 传入历史：撤回包 version 5 仍是历史最大版本 → 新版本 6，且没有可替代的存活包。
  const afterWithdraw = planSeal([], manifestOf(['a.txt']), sealInput, { history: [withdrawnOnly] });
  assert.equal(afterWithdraw.version, 6);
  assert.equal(afterWithdraw.supersedes, null);
  assert.equal(afterWithdraw.historyMaxVersion, 5);
  // 传入历史含已替代/终态包：取同名最大版本 +1，绝不到 1。
  const superseded = recordOf('pkg-2', ['a.txt'], { state: 'SUPERSEDED', supersededBy: 'pkg-3', version: 7 });
  const failed = recordOf('pkg-3', ['a.txt'], { state: 'WITHDRAWN', withdrawReason: '失败撤回', version: 9 });
  const otherName = recordOf('pkg-4', ['other.txt'], { state: 'WITHDRAWN', withdrawReason: 'r', version: 99 });
  const afterHistory = planSeal([], manifestOf(['a.txt']), sealInput, { history: [superseded, failed, otherName] });
  assert.equal(afterHistory.version, 10);
  assert.equal(afterHistory.historyMaxVersion, 9);
  // 历史 + 存活前驱：取两者较大者 +1。
  const live = recordOf('pkg-5', ['a.txt'], { version: 2 });
  const withLive = planSeal([live], manifestOf(['a.txt']), sealInput, { history: [superseded, failed] });
  assert.equal(withLive.version, 10);
  assert.equal(withLive.supersedes, 'pkg-5');
  assert.equal(withLive.superseded?.revision, 2);
  // 传入空历史且没有任何包：仍落版本 1。
  const firstEver = planSeal([], manifestOf(['a.txt']), sealInput, { history: [] });
  assert.equal(firstEver.version, 1);
  assert.equal(firstEver.historyMaxVersion, 0);
  // 历史只有其他交付名：版本仍为 1。
  const otherOnly = planSeal([], manifestOf(['a.txt']), sealInput, { history: [otherName] });
  assert.equal(otherOnly.version, 1);
});
