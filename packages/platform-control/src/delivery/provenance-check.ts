/** 来源链、授权范围/用途与消费者校验（EL-03）：学习/评测消费者只认权威 FinalReceipt 与
 *  确切版本、实际摘要与完整来源链。
 *
 *  要点：
 *  - 身份四列严格为 (tenantId, projectId, artifactId, revision)；consumerRunId 不属于身份。
 *  - 学习/评测的 consumerRunId 可与 producerRunId 不同：必须由消费授权上下文明确允许该
 *    消费者与用途（evaluation|learning|scoring），并沿来源链核对生产者
 *    (producerRunId/formationId/reviewAttemptId)、快照摘要、artifactId+revision+sha256；
 *    不得对合法异 run 一概拒绝，也不得放过伪造来源、跨租户/跨项目或未授权消费。
 *  - 已批准脱敏知识跨项目迁移用独立迁移记录 + 迁移标记校验：迁移副本与原件分开存储、
 *    保留溯源；不得把迁移副本当原件，也不因迁移扩大原件授权范围。
 *
 *  纯函数：不读库、不写盘、不修改入参。
 */
import { PlatformError } from '../registry.js';
import {
  canonicalReceiptDigest,
  validateFinalReceipt,
  type FinalReceiptV1,
  type ReceiptPurpose,
  type ReceiptScope,
} from './final-receipt.js';

const fail = (field: string, detail = 'invalid'): never => {
  throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:${detail}`);
};

/** 权威来源记录（由控制面冻结计划/运行记录解析得到，非模型自报）。 */
export interface ResolvedProvenance {
  producerRunId: string;
  formationId: string;
  reviewAttemptId: string;
  snapshotDigest: string;
  scope: ReceiptScope;
  /** 来源记录所属租户（若给出必须与回执 tenantId 一致，跨租户拒绝）。 */
  tenantId?: string;
  /** 已知时核对角色与确切版本。 */
  roleId?: string;
  artifactId?: string;
  revision?: number;
  artifactSha256?: string;
}

/** 消费者/用途授权上下文（服务端来源）。 */
export interface ConsumerAuthorization {
  consumerRunId: string;
  allowedConsumerRunIds: readonly string[];
  allowedPurposes: readonly ReceiptPurpose[];
  /** 显式为 false 时即使名单命中也不放行。 */
  authorized?: boolean;
  allowedTenants?: readonly string[];
  allowedProjects?: readonly string[];
  allowedOrgIds?: readonly string[];
  allowedRegionIds?: readonly string[];
}

/** 跨项目脱敏知识迁移记录：独立记录、必须已批准并带迁移标记，保留原件溯源。 */
export interface MigrationRecord {
  migrationId: string;
  approved: boolean;
  approvedBy: string;
  approvedAt: string;
  /** 迁移标记必须与规则一致：DESENSITIZED-KNOWLEDGE-MIGRATION/v1:<migrationId> */
  migrationMarker: string;
  from: {
    tenantId: string;
    projectId: string;
    artifactId: string;
    revision: number;
    receiptDigest: string;
    sha256: string;
  };
  to: { tenantId: string; projectId: string; artifactId: string };
  /** 原件（只读溯源；迁移不改写它、不扩大其授权）。 */
  sourceReceipt: FinalReceiptV1;
  /** 迁移副本回执（与原件分开存储；与原件同一 receiptId/identity 即视为把副本当原件）。 */
  migratedReceipt: FinalReceiptV1;
}

export interface VerifyProvenanceInput {
  /** 待消费的回执（未知结构按封闭 schema 拒绝）。 */
  receipt: unknown;
  /** 期望的身份四列（调用方持有，不信任回执自报）。 */
  expectedIdentity: { tenantId: string; projectId: string; artifactId: string; revision: number };
  /** 本次消费用途。 */
  purpose: ReceiptPurpose;
  /** 本次消费的 runId；可为 null（仅签发校验）或与 producerRunId 不同的合法异 run。 */
  consumerRunId: string | null;
  consumerAuthorization?: ConsumerAuthorization;
  /** 被核对的权威来源记录；缺失即伪造来源，拒绝。 */
  producerRun: ResolvedProvenance | null | undefined;
  /** 调用方另行持有的期望值（可只给一部分）。 */
  expected?: {
    formationId?: string;
    reviewAttemptId?: string;
    snapshotDigest?: string;
    artifactSha256?: string;
  };
  /** 磁盘实际工件摘要（若给出必须与回执一致）。 */
  actualArtifact?: { sha256: string; sizeBytes?: number };
  /** 跨项目迁移场景：必须同时给出已批准的迁移记录。 */
  migration?: MigrationRecord | null;
}

export interface VerifiedProvenance {
  receipt: FinalReceiptV1;
  receiptDigest: string;
  migrated: boolean;
  migrationId: string | null;
  originReceiptId: string | null;
  originIdentity: FinalReceiptV1['identity'] | null;
}

const MIGRATION_MARKER_PREFIX = 'DESENSITIZED-KNOWLEDGE-MIGRATION/v1:';

/** 迁移副本的签发键前缀：迁移副本回执必须带 `migration:<migrationId>`，
 *  普通校验路径遇到该前缀一律要求迁移记录；借此拒绝“把迁移副本当原件/共享”。 */
const MIGRATION_ISSUANCE_PREFIX = 'migration:';

const nonEmpty = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim() === '') fail(field, 'shape');
  return value as string;
};

const assertIdentity = (
  receipt: FinalReceiptV1,
  expected: VerifyProvenanceInput['expectedIdentity'],
): void => {
  const identity = receipt.identity;
  if (identity.tenantId !== expected.tenantId) fail('identity.tenantId', 'mismatch');
  if (identity.projectId !== expected.projectId) fail('identity.projectId', 'mismatch');
  if (identity.artifactId !== expected.artifactId) fail('identity.artifactId', 'mismatch');
  if (identity.revision !== expected.revision) fail('identity.revision', 'mismatch');
};

/** 校验消费授权：consumerRunId 可与 producerRunId 不同，但必须被明确授权且用途/范围匹配。
 *  未授权、跨租户/跨项目/越出授权范围一律 FINAL_RECEIPT_INVALID。 */
const assertConsumerAuthorized = (
  receipt: FinalReceiptV1,
  purpose: ReceiptPurpose,
  consumerRunId: string | null,
  authorization: ConsumerAuthorization | undefined,
): void => {
  if (consumerRunId === null) {
    if (receipt.consumer.consumerRunId !== null) {
      fail('consumer.consumerRunId', 'receipt-has-consumer');
    }
    return;
  }
  if (receipt.consumer.consumerRunId !== null && receipt.consumer.consumerRunId !== consumerRunId) {
    fail('consumer.consumerRunId', 'mismatch');
  }
  if (receipt.consumer.authorized !== true) fail('consumer.authorized', 'false');
  if (authorization === undefined) fail('consumer.authorization', 'missing');
  const auth = authorization as ConsumerAuthorization;
  if (auth.authorized === false) fail('consumer.authorization', 'denied');
  if (nonEmpty(auth.consumerRunId, 'consumer.authorization.consumerRunId') !== consumerRunId) {
    fail('consumer.authorization.consumerRunId', 'mismatch');
  }
  if (!Array.isArray(auth.allowedConsumerRunIds) || !auth.allowedConsumerRunIds.includes(consumerRunId)) {
    fail('consumer.authorization.allowedConsumerRunIds', 'not-allowed');
  }
  if (!Array.isArray(auth.allowedPurposes) || !auth.allowedPurposes.includes(purpose)) {
    fail('consumer.authorization.allowedPurposes', 'not-allowed');
  }
  if (auth.allowedTenants !== undefined && !auth.allowedTenants.includes(receipt.identity.tenantId)) {
    fail('consumer.authorization.allowedTenants', 'cross-tenant');
  }
  if (auth.allowedProjects !== undefined && !auth.allowedProjects.includes(receipt.identity.projectId)) {
    fail('consumer.authorization.allowedProjects', 'cross-project');
  }
  if (auth.allowedOrgIds !== undefined && !auth.allowedOrgIds.includes(receipt.scope.orgId)) {
    fail('consumer.authorization.allowedOrgIds', 'out-of-scope');
  }
  if (auth.allowedRegionIds !== undefined && !auth.allowedRegionIds.includes(receipt.scope.regionId)) {
    fail('consumer.authorization.allowedRegionIds', 'out-of-scope');
  }
};

/** 校验生产者来源链：来源记录必须存在、同租户同项目、三标识一致、快照与版本摘要一致。 */
const assertProducerChain = (
  receipt: FinalReceiptV1,
  producerRun: ResolvedProvenance | null | undefined,
  expected: VerifyProvenanceInput['expected'],
  actualArtifact: VerifyProvenanceInput['actualArtifact'],
): void => {
  if (!producerRun) fail('provenance', 'producer-run-missing');
  const source = producerRun as ResolvedProvenance;
  if (typeof source.producerRunId !== 'string' || source.producerRunId !== receipt.producerRunId) {
    fail('provenance.producerRunId', 'mismatch');
  }
  if (typeof source.formationId !== 'string' || source.formationId !== receipt.formationId) {
    fail('provenance.formationId', 'mismatch');
  }
  if (typeof source.reviewAttemptId !== 'string' || source.reviewAttemptId !== receipt.reviewAttemptId) {
    fail('provenance.reviewAttemptId', 'mismatch');
  }
  if (source.producerRunId !== receipt.producer.producerRunId) fail('producer.producerRunId', 'mismatch');
  if (!source.scope || typeof source.scope !== 'object') fail('provenance.scope', 'missing');
  if (source.tenantId !== undefined && source.tenantId !== receipt.identity.tenantId) {
    fail('provenance.tenantId', 'cross-tenant');
  }
  if (source.scope.projectId !== receipt.identity.projectId) fail('provenance.projectId', 'cross-project');
  if (source.scope.projectId !== receipt.scope.projectId) fail('provenance.scope.projectId', 'mismatch');
  if (source.scope.orgId !== undefined && receipt.scope.orgId !== undefined && source.scope.orgId !== receipt.scope.orgId) {
    fail('provenance.scope.orgId', 'mismatch');
  }
  if (source.scope.regionId !== undefined && receipt.scope.regionId !== undefined && source.scope.regionId !== receipt.scope.regionId) {
    fail('provenance.scope.regionId', 'mismatch');
  }
  if (source.scope.formationVersion !== undefined && source.scope.formationVersion !== receipt.scope.formationVersion) {
    fail('provenance.scope.formationVersion', 'mismatch');
  }
  if (source.roleId !== undefined && source.roleId !== receipt.producer.roleId) {
    fail('provenance.roleId', 'mismatch');
  }
  if (typeof source.snapshotDigest !== 'string' || source.snapshotDigest !== receipt.eligibility.snapshotDigest) {
    fail('provenance.snapshotDigest', 'mismatch');
  }
  if (source.artifactId !== undefined && source.artifactId !== receipt.identity.artifactId) {
    fail('provenance.artifactId', 'mismatch');
  }
  if (source.revision !== undefined && source.revision !== receipt.identity.revision) {
    fail('provenance.revision', 'mismatch');
  }
  if (source.artifactSha256 !== undefined && source.artifactSha256 !== receipt.artifact.sha256) {
    fail('provenance.artifactSha256', 'mismatch');
  }
  if (expected?.formationId !== undefined && expected.formationId !== receipt.formationId) {
    fail('expected.formationId', 'mismatch');
  }
  if (expected?.reviewAttemptId !== undefined && expected.reviewAttemptId !== receipt.reviewAttemptId) {
    fail('expected.reviewAttemptId', 'mismatch');
  }
  if (expected?.snapshotDigest !== undefined && expected.snapshotDigest !== receipt.eligibility.snapshotDigest) {
    fail('expected.snapshotDigest', 'mismatch');
  }
  if (expected?.artifactSha256 !== undefined && expected.artifactSha256 !== receipt.artifact.sha256) {
    fail('expected.artifactSha256', 'mismatch');
  }
  if (actualArtifact !== undefined) {
    if (typeof actualArtifact.sha256 !== 'string' || actualArtifact.sha256 !== receipt.artifact.sha256) {
      fail('actualArtifact.sha256', 'mismatch');
    }
    if (actualArtifact.sizeBytes !== undefined && actualArtifact.sizeBytes !== receipt.artifact.sizeBytes) {
      fail('actualArtifact.sizeBytes', 'mismatch');
    }
  }
};

/** 校验已批准脱敏知识跨项目迁移：独立记录 + 迁移标记 + 原件溯源，不把副本当原件。
 *  返回原件回执供上报（原件保持独立、授权不被扩大）。 */
const assertMigration = (
  receipt: FinalReceiptV1,
  expectedIdentity: VerifyProvenanceInput['expectedIdentity'],
  migration: MigrationRecord,
): FinalReceiptV1 => {
  if (!migration || typeof migration !== 'object') fail('migration.record', 'missing');
  nonEmpty(migration.migrationId, 'migration.migrationId');
  if (migration.approved !== true) fail('migration.approved', 'not-approved');
  nonEmpty(migration.approvedBy, 'migration.approvedBy');
  if (typeof migration.approvedAt !== 'string' || Number.isNaN(Date.parse(migration.approvedAt))) {
    fail('migration.approvedAt', 'shape');
  }
  if (migration.migrationMarker !== `${MIGRATION_MARKER_PREFIX}${migration.migrationId}`) {
    fail('migration.migrationMarker', 'mismatch');
  }
  if (receipt.issuance.key !== `${MIGRATION_ISSUANCE_PREFIX}${migration.migrationId}`) {
    fail('migration.issuanceKey', 'mismatch');
  }
  const origin = validateFinalReceipt(migration.sourceReceipt);
  const copy = validateFinalReceipt(migration.migratedReceipt);
  if (canonicalReceiptDigest(copy) !== canonicalReceiptDigest(receipt)) {
    fail('migration.migratedReceipt', 'receipt-mismatch');
  }
  if (origin.receiptId === copy.receiptId) fail('migration.copy', 'same-receipt-as-origin');
  const from = migration.from;
  if (!from || typeof from !== 'object') fail('migration.from', 'missing');
  if (from.tenantId !== origin.identity.tenantId) fail('migration.from.tenantId', 'mismatch');
  if (from.projectId !== origin.identity.projectId) fail('migration.from.projectId', 'mismatch');
  if (from.artifactId !== origin.identity.artifactId) fail('migration.from.artifactId', 'mismatch');
  if (from.revision !== origin.identity.revision) fail('migration.from.revision', 'mismatch');
  if (from.receiptDigest !== canonicalReceiptDigest(origin)) fail('migration.from.receiptDigest', 'mismatch');
  if (from.sha256 !== origin.artifact.sha256) fail('migration.from.sha256', 'mismatch');
  const to = migration.to;
  if (!to || typeof to !== 'object') fail('migration.to', 'missing');
  nonEmpty(to.tenantId, 'migration.to.tenantId');
  nonEmpty(to.projectId, 'migration.to.projectId');
  nonEmpty(to.artifactId, 'migration.to.artifactId');
  if (to.tenantId !== copy.identity.tenantId) fail('migration.to.tenantId', 'mismatch');
  if (to.projectId !== copy.identity.projectId) fail('migration.to.projectId', 'mismatch');
  if (to.projectId !== receipt.identity.projectId) fail('migration.to.projectId', 'receipt-mismatch');
  if (to.tenantId !== expectedIdentity.tenantId) fail('migration.to.tenantId', 'expected-mismatch');
  if (to.projectId !== expectedIdentity.projectId) fail('migration.to.projectId', 'expected-mismatch');
  if (to.artifactId !== expectedIdentity.artifactId) fail('migration.to.artifactId', 'expected-mismatch');
  // 迁移只能是跨项目（或在显式批准下目标与原件不同）；同项目同身份同内容不能冒充迁移。
  if (from.tenantId === to.tenantId && from.projectId === to.projectId) {
    fail('migration', 'not-cross-project');
  }
  // 迁移副本不得复用原件身份（把副本当原件/共享）。
  if (copy.identity.tenantId === origin.identity.tenantId
    && copy.identity.projectId === origin.identity.projectId
    && copy.identity.artifactId === origin.identity.artifactId) {
    fail('migration.copy', 'reuses-origin-identity');
  }
  // 迁移不扩大原件授权：原件自身保持原样（身份/授权/状态不被改写）。
  if (origin.identity.tenantId !== from.tenantId || origin.scope.projectId !== from.projectId) {
    fail('migration.origin', 'tampered');
  }
  return origin;
};

/** 来源链总校验：封闭 schema → 身份四列 → 状态/终态 → 迁移或普通来源链 → 实际摘要 → 用途与消费授权。 */
export function verifyProvenance(input: VerifyProvenanceInput): VerifiedProvenance {
  if (!input || typeof input !== 'object') fail('input', 'missing');
  const receipt = validateFinalReceipt(input.receipt);
  assertIdentity(receipt, input.expectedIdentity);
  if (receipt.state !== 'ACTIVE') {
    throw new PlatformError('FINAL_RECEIPT_CONFLICT', `receipt state=${receipt.state}`);
  }
  if (receipt.terminalState !== 'COMPLETE') {
    fail('terminalState', receipt.terminalState);
  }
  if (receipt.receiptType !== 'final') {
    fail('receiptType', receipt.receiptType);
  }
  if (receipt.eligibility.state !== 'ELIGIBLE') {
    fail('eligibility.state', receipt.eligibility.state);
  }
  if (receipt.consumer.purpose !== input.purpose) {
    fail('consumer.purpose', 'mismatch');
  }
  if (input.actualArtifact !== undefined) {
    if (typeof input.actualArtifact.sha256 !== 'string' || input.actualArtifact.sha256 !== receipt.artifact.sha256) {
      fail('actualArtifact.sha256', 'mismatch');
    }
    if (input.actualArtifact.sizeBytes !== undefined && input.actualArtifact.sizeBytes !== receipt.artifact.sizeBytes) {
      fail('actualArtifact.sizeBytes', 'mismatch');
    }
  }
  let migrated = false;
  let migrationId: string | null = null;
  let originReceipt: FinalReceiptV1 | null = null;
  const receiptProjectMatchesExpected = input.expectedIdentity.projectId === receipt.identity.projectId;
  if (input.migration !== undefined && input.migration !== null) {
    if (!receiptProjectMatchesExpected) fail('identity.projectId', 'mismatch');
    originReceipt = assertMigration(receipt, input.expectedIdentity, input.migration);
    migrated = true;
    migrationId = input.migration.migrationId;
    // 迁移副本仍需核对生产者链、实际摘要与消费授权；但来源记录的 scope 对应迁移后的项目。
    assertProducerChain(receipt, input.producerRun, input.expected, input.actualArtifact);
    assertConsumerAuthorized(receipt, input.purpose, input.consumerRunId, input.consumerAuthorization);
  } else {
    // 普通场景：带迁移前缀的回执必须走已批准迁移记录，不能当原件/共享放行。
    if (receipt.issuance.key.startsWith(MIGRATION_ISSUANCE_PREFIX)) {
      fail('migration', 'approved-record-required');
    }
    // 普通场景：原件跨项目消费一律拒绝；合法异 run 需明确授权。
    assertProducerChain(receipt, input.producerRun, input.expected, input.actualArtifact);
    assertConsumerAuthorized(receipt, input.purpose, input.consumerRunId, input.consumerAuthorization);
  }
  return {
    receipt,
    receiptDigest: canonicalReceiptDigest(receipt),
    migrated,
    migrationId,
    originReceiptId: originReceipt ? originReceipt.receiptId : null,
    originIdentity: originReceipt ? originReceipt.identity : null,
  };
}
