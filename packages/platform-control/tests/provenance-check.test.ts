import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  canonicalReceiptDigest,
  deriveReceiptIdempotencyKey,
  type FinalReceiptV1,
  type ReceiptScope,
} from '../src/delivery/final-receipt.js';
import {
  InMemoryRevisionAllocator,
  snapshotDigestOf,
  type AllocatableReceipt,
} from '../src/delivery/revision-allocator.js';
import {
  verifyProvenance,
  type ConsumerAuthorization,
  type MigrationRecord,
  type ResolvedProvenance,
} from '../src/delivery/provenance-check.js';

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

/** 构造并签发一条合法回执；返回回执与签发时的分配器。 */
const issue = (options: {
  receiptId: string;
  tenantId?: string;
  projectId?: string;
  artifactId?: string;
  scope?: ReceiptScope;
  idempotencyKey?: string;
  issuanceKey?: string;
  producerRunId?: string;
  formationId?: string;
  reviewAttemptId?: string;
  consumer?: AllocatableReceipt['consumer'];
  artifactSha256?: string;
  artifactPath?: string;
  terminalState?: AllocatableReceipt['terminalState'];
  receiptType?: AllocatableReceipt['receiptType'];
}): { allocator: InMemoryRevisionAllocator; receipt: FinalReceiptV1 } => {
  const tenantId = options.tenantId ?? 'tenant-1';
  const projectId = options.projectId ?? 'proj-1';
  const artifactId = options.artifactId ?? 'artifact-1';
  const scope = options.scope ?? { ...SCOPE, projectId };
  const producerRunId = options.producerRunId ?? 'run-producer';
  const receiptType = options.receiptType ?? 'final';
  const artifactSha256 = options.artifactSha256 ?? SHA_A;
  const allocator = new InMemoryRevisionAllocator({ now: () => '2026-12-22T00:00:00.000Z' });
  const lease = allocator.acquireFence({ tenantId, projectId, artifactId });
  const request: AllocatableReceipt = {
    receiptId: options.receiptId,
    idempotencyKey: options.idempotencyKey ?? deriveReceiptIdempotencyKey({
      scope,
      receiptType,
      revision: 1,
      artifactSha256,
      producerRunId,
    }),
    scope,
    tenantId,
    projectId,
    artifactId,
    producerRunId,
    formationId: options.formationId ?? 'formation-1',
    reviewAttemptId: options.reviewAttemptId ?? 'attempt-1',
    consumer: options.consumer ?? { consumerRunId: 'run-consumer-learn', purpose: 'learning', authorized: true },
    receiptType,
    issuance: { key: options.issuanceKey ?? `submission-${options.receiptId}`, issuedOnce: true },
    eligibility: { state: 'ELIGIBLE', frozenAt: '2026-12-22T00:00:00.000Z', recheckedAt: null, snapshotDigest: SNAPSHOT },
    fenceToken: lease.fenceToken,
    parentReceiptId: null,
    producer: { roleId: 'dm-lead', producerRunId, trustedSource: 'server', modelId: 'model-1' },
    artifact: {
      path: options.artifactPath ?? 'workspace/run-1/revisions/1/final.csv',
      sha256: artifactSha256,
      sizeBytes: 1024,
      mediaType: 'text/csv',
    },
    digests: { guidance: SHA_A, knowledgeManifest: SHA_B, input: SHA_A },
    terminalState: options.terminalState ?? 'COMPLETE',
    supersedes: null,
    outboxEventId: `outbox-${options.receiptId}`,
  };
  const result = allocator.allocate(request);
  return { allocator, receipt: result.receipt };
};

const producerOf = (overrides: Partial<ResolvedProvenance> = {}): ResolvedProvenance => ({
  producerRunId: 'run-producer',
  formationId: 'formation-1',
  reviewAttemptId: 'attempt-1',
  snapshotDigest: SNAPSHOT,
  scope: SCOPE,
  tenantId: 'tenant-1',
  roleId: 'dm-lead',
  artifactId: 'artifact-1',
  revision: 1,
  artifactSha256: SHA_A,
  ...overrides,
});

const authorizationOf = (overrides: Partial<ConsumerAuthorization> = {}): ConsumerAuthorization => ({
  consumerRunId: 'run-consumer-learn',
  allowedConsumerRunIds: ['run-consumer-learn'],
  allowedPurposes: ['learning'],
  authorized: true,
  allowedTenants: ['tenant-1'],
  allowedProjects: ['proj-1'],
  allowedOrgIds: ['org-1'],
  allowedRegionIds: ['region-1'],
  ...overrides,
});

const baseInput = (receipt: FinalReceiptV1) => ({
  receipt,
  expectedIdentity: {
    tenantId: receipt.identity.tenantId,
    projectId: receipt.identity.projectId,
    artifactId: receipt.identity.artifactId,
    revision: receipt.identity.revision,
  },
  purpose: 'learning' as const,
  consumerRunId: 'run-consumer-learn',
  consumerAuthorization: authorizationOf(),
  producerRun: producerOf(),
  actualArtifact: { sha256: SHA_A, sizeBytes: 1024 },
});

test('合法异 run 授权消费通过：consumerRunId ≠ producerRunId 但来源链完整且用途/范围获授权', () => {
  const { receipt } = issue({ receiptId: 'receipt-origin' });
  assert.notEqual(receipt.consumer.consumerRunId, receipt.producerRunId);
  assert.equal(receipt.producerRunId, 'run-producer');
  assert.equal(receipt.consumer.consumerRunId, 'run-consumer-learn');
  const verified = verifyProvenance(baseInput(receipt));
  assert.equal(verified.migrated, false);
  assert.equal(verified.receipt.receiptId, 'receipt-origin');
  assert.equal(verified.receiptDigest, canonicalReceiptDigest(receipt));
  // 同一 producerRunId 自消费且获授权同样通过（不误伤同 run）。
  const selfAuth = authorizationOf({ consumerRunId: 'run-producer', allowedConsumerRunIds: ['run-producer'] });
  const selfReceipt = issue({
    receiptId: 'receipt-self',
    consumer: { consumerRunId: 'run-producer', purpose: 'learning', authorized: true },
  }).receipt;
  assert.doesNotThrow(() => verifyProvenance({
    ...baseInput(selfReceipt),
    consumerRunId: 'run-producer',
    consumerAuthorization: selfAuth,
  }));
});

test('伪造来源/快照失配/摘要被篡改一律拒绝 FINAL_RECEIPT_INVALID', () => {
  const { receipt } = issue({ receiptId: 'receipt-1' });
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), producerRun: null }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), producerRun: producerOf({ producerRunId: 'run-fake' }) }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), producerRun: producerOf({ formationId: 'formation-fake' }) }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), producerRun: producerOf({ reviewAttemptId: 'attempt-fake' }) }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), producerRun: producerOf({ snapshotDigest: SHA_B }) }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), producerRun: producerOf({ roleId: 'fake-role' }) }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), producerRun: producerOf({ artifactSha256: SHA_B }) }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), actualArtifact: { sha256: SHA_B } }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), expected: { formationId: 'formation-fake' } }), isPlatformError('FINAL_RECEIPT_INVALID'));
  // 摘要被篡改：改 artifact.sha256 但保留旧幂等键 → 封闭校验拒绝。
  const tampered = { ...receipt, artifact: { ...receipt.artifact, sha256: SHA_B } } as FinalReceiptV1;
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), receipt: tampered }), isPlatformError('FINAL_RECEIPT_INVALID'));
  // 非法终态只进诊断，不得消费。
  const partial = issue({ receiptId: 'receipt-partial', terminalState: 'PARTIAL' }).receipt;
  assert.throws(() => verifyProvenance(baseInput(partial)), isPlatformError('FINAL_RECEIPT_INVALID'));
});

test('跨租户/跨项目/未授权消费拒绝', () => {
  const { receipt } = issue({ receiptId: 'receipt-1' });
  // 跨租户：来源记录租户不符、授权名单不含本租户。
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), producerRun: producerOf({ tenantId: 'tenant-2' }) }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), consumerAuthorization: authorizationOf({ allowedTenants: ['tenant-2'] }) }), isPlatformError('FINAL_RECEIPT_INVALID'));
  // 跨项目：来源记录项目不符、期望身份项目不符、授权名单不含本项目。
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), producerRun: producerOf({ scope: { ...SCOPE, projectId: 'proj-2' } }) }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), expectedIdentity: { tenantId: 'tenant-1', projectId: 'proj-2', artifactId: 'artifact-1', revision: 1 } }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), consumerAuthorization: authorizationOf({ allowedProjects: ['proj-2'] }) }), isPlatformError('FINAL_RECEIPT_INVALID'));
  // 未授权消费：名单不含消费者、用途不符、上下文缺失或显式拒绝、回执未授权。
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), consumerAuthorization: authorizationOf({ allowedConsumerRunIds: ['run-other'] }) }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), consumerAuthorization: authorizationOf({ consumerRunId: 'run-other' }) }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), consumerAuthorization: authorizationOf({ allowedPurposes: ['scoring'] }) }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), consumerAuthorization: authorizationOf({ authorized: false }) }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), consumerAuthorization: undefined }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), consumerRunId: 'run-unlisted' }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => verifyProvenance({ ...baseInput(receipt), purpose: 'scoring' }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(
    () => verifyProvenance({ ...baseInput(receipt), consumerAuthorization: authorizationOf({ allowedOrgIds: ['org-2'] }) }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  const unauthorizedReceipt = issue({
    receiptId: 'receipt-unauthorized',
    consumer: { consumerRunId: 'run-consumer-learn', purpose: 'learning', authorized: false },
  }).receipt;
  assert.throws(() => verifyProvenance(baseInput(unauthorizedReceipt)), isPlatformError('FINAL_RECEIPT_INVALID'));
});

test('非 final 回执即使 ACTIVE/COMPLETE/ELIGIBLE 也不可被来源链消费', () => {
  for (const receiptType of ['draft', 'contribution', 'integrated', 'revision', 'qc'] as const) {
    const { receipt } = issue({ receiptId: `receipt-${receiptType}`, receiptType });
    assert.equal(receipt.receiptType, receiptType);
    assert.equal(receipt.state, 'ACTIVE');
    assert.equal(receipt.terminalState, 'COMPLETE');
    assert.equal(receipt.eligibility.state, 'ELIGIBLE');
    assert.throws(() => verifyProvenance(baseInput(receipt)), isPlatformError('FINAL_RECEIPT_INVALID'));
  }
});

test('回执已撤回/已替代不可消费', () => {
  const { allocator, receipt } = issue({ receiptId: 'receipt-1' });
  const revoked = allocator.transition(receipt.receiptId, { to: 'REVOKED', actor: 'qc', reason: '不通过', at: '2026-12-22T01:00:00.000Z' });
  assert.throws(() => verifyProvenance(baseInput(revoked)), isPlatformError('FINAL_RECEIPT_CONFLICT'));
  const { allocator: allocator2, receipt: receipt2 } = issue({ receiptId: 'receipt-2' });
  const superseded = allocator2.transition(receipt2.receiptId, { to: 'SUPERSEDED', actor: 'lead', reason: '替代', at: '2026-12-22T01:00:00.000Z' });
  assert.throws(() => verifyProvenance(baseInput(superseded)), isPlatformError('FINAL_RECEIPT_CONFLICT'));
});

test('已批准脱敏知识跨项目迁移：独立迁移记录 + 迁移标记通过且原件保持独立', () => {
  const origin = issue({
    receiptId: 'receipt-origin',
    artifactId: 'artifact-origin',
    consumer: { consumerRunId: 'run-consumer-a', purpose: 'learning', authorized: true },
    artifactPath: 'workspace/run-a/revisions/1/final.csv',
  });
  const originReceipt = origin.receipt;
  const scopeB: ReceiptScope = { ...SCOPE, projectId: 'proj-2' };
  const migrated = issue({
    receiptId: 'receipt-migrated',
    projectId: 'proj-2',
    artifactId: 'artifact-migrated',
    scope: scopeB,
    issuanceKey: 'migration:mig-1',
    producerRunId: 'run-producer-b',
    consumer: { consumerRunId: 'run-consumer-b', purpose: 'learning', authorized: true },
    artifactPath: 'workspace/proj-2/knowledge/1/redacted.csv',
  });
  const migratedReceipt = migrated.receipt;
  const migration: MigrationRecord = {
    migrationId: 'mig-1',
    approved: true,
    approvedBy: 'knowledge-owner',
    approvedAt: '2026-12-22T00:30:00.000Z',
    migrationMarker: 'DESENSITIZED-KNOWLEDGE-MIGRATION/v1:mig-1',
    from: {
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      artifactId: 'artifact-origin',
      revision: 1,
      receiptDigest: canonicalReceiptDigest(originReceipt),
      sha256: originReceipt.artifact.sha256,
    },
    to: { tenantId: 'tenant-1', projectId: 'proj-2', artifactId: 'artifact-migrated' },
    sourceReceipt: originReceipt,
    migratedReceipt,
  };
  const targetInput = {
    receipt: migratedReceipt,
    expectedIdentity: { tenantId: 'tenant-1', projectId: 'proj-2', artifactId: 'artifact-migrated', revision: 1 },
    purpose: 'learning' as const,
    consumerRunId: 'run-consumer-b',
    consumerAuthorization: authorizationOf({
      consumerRunId: 'run-consumer-b',
      allowedConsumerRunIds: ['run-consumer-b'],
      allowedProjects: ['proj-2'],
    }),
    producerRun: producerOf({
      producerRunId: 'run-producer-b',
      scope: scopeB,
      artifactId: 'artifact-migrated',
      revision: 1,
      artifactSha256: SHA_A,
    }),
    actualArtifact: { sha256: SHA_A, sizeBytes: 1024 },
    migration,
  };
  const verified = verifyProvenance(targetInput);
  assert.equal(verified.migrated, true);
  assert.equal(verified.migrationId, 'mig-1');
  assert.equal(verified.originReceiptId, originReceipt.receiptId);
  assert.equal(verified.originIdentity?.projectId, 'proj-1');
  // 原件保持独立、状态与身份未被迁移改写。
  const storedOrigin = origin.allocator.getReceipt(originReceipt.receiptId);
  assert.equal(storedOrigin?.state, 'ACTIVE');
  assert.equal(storedOrigin?.identity.projectId, 'proj-1');
  assert.notEqual(migratedReceipt.receiptId, originReceipt.receiptId);
  assert.notEqual(migratedReceipt.identity.projectId, originReceipt.identity.projectId);

  // 未批准迁移：拒绝。
  assert.throws(
    () => verifyProvenance({ ...targetInput, migration: { ...migration, approved: false } }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  // 迁移标记不符：拒绝。
  assert.throws(
    () => verifyProvenance({ ...targetInput, migration: { ...migration, migrationMarker: 'WRONG' } }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  // 缺少迁移记录时迁移副本不能当原件/共享放行。
  assert.throws(() => verifyProvenance({ ...targetInput, migration: undefined }), isPlatformError('FINAL_RECEIPT_INVALID'));
  // 把迁移副本当原件（迁移目标身份复用原件身份 / 同一回执）：拒绝。
  const sameReceiptMigration: MigrationRecord = {
    ...migration,
    migratedReceipt: originReceipt,
  };
  assert.throws(() => verifyProvenance({ ...targetInput, migration: sameReceiptMigration }), isPlatformError('FINAL_RECEIPT_INVALID'));
  const sameProjectMigration: MigrationRecord = {
    ...migration,
    to: { ...migration.to, projectId: 'proj-1', artifactId: 'artifact-origin' },
  };
  assert.throws(() => verifyProvenance({ ...targetInput, migration: sameProjectMigration }), isPlatformError('FINAL_RECEIPT_INVALID'));
  // 原件不得被迁移扩大授权：用迁移目标的消费者/项目授权去消费原件 → 拒绝。
  assert.throws(() => verifyProvenance({
    ...baseInput(originReceipt),
    consumerRunId: 'run-consumer-b',
    consumerAuthorization: authorizationOf({
      consumerRunId: 'run-consumer-b',
      allowedConsumerRunIds: ['run-consumer-b'],
      allowedProjects: ['proj-2'],
    }),
  }), isPlatformError('FINAL_RECEIPT_INVALID'));
  // 原件合法消费路径仍然有效（仅限其自身项目/消费者/用途）。
  const originVerified = verifyProvenance({
    ...baseInput(originReceipt),
    consumerRunId: 'run-consumer-a',
    consumerAuthorization: authorizationOf({
      consumerRunId: 'run-consumer-a',
      allowedConsumerRunIds: ['run-consumer-a'],
    }),
    producerRun: producerOf({ artifactId: 'artifact-origin' }),
  });
  assert.equal(originVerified.migrated, false);
  assert.equal(originVerified.receipt.receiptId, 'receipt-origin');
});
