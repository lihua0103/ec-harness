/** FinalReceipt v1（EL-03）：权威终稿回执的契约、封闭校验、规范化摘要与状态机。
 *  生产者与消费者共用本模块，禁止各处私自定义；回执只派生引用当前有效版本与摘要，
 *  不成为修订/资格的唯一来源。写账、QC 与资格分别独立存储。
 *
 *  开关 `DELIVERY_FINAL_RECEIPT_V1` 默认关：关闭时不启用签发与消费，本模块只提供契约与
 *  内存/PG 就绪逻辑，不做生产切流。纯函数（除显式传入原语外不读环境、不写盘、不持库），
 *  入参不被修改。
 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';

/** 回执契约版本；未知版本一律按 FINAL_RECEIPT_INVALID 拒绝。 */
export const FINAL_RECEIPT_SCHEMA_VERSION = 'final-receipt/v1';

/** 开关名；默认关，受控打开须在隔离环境完成迁移与负例验证。 */
export const FINAL_RECEIPT_FLAG = 'DELIVERY_FINAL_RECEIPT_V1';

/** 开关判定：未设、空串、'0'、'false'、'off'、'no' 一律视为关闭；其余视为打开。 */
export function isFinalReceiptEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[FINAL_RECEIPT_FLAG];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

/** 回执类型（封闭枚举）。 */
export const RECEIPT_TYPES = ['draft', 'contribution', 'integrated', 'revision', 'qc', 'final'] as const;
export type ReceiptType = (typeof RECEIPT_TYPES)[number];

/** 终态（封闭枚举）：仅 COMPLETE 可进入正式评分与学习，其余只进入诊断。 */
export const TERMINAL_STATES = [
  'COMPLETE',
  'FAILED',
  'TIMEOUT',
  'PARTIAL',
  'MISSING_DIGEST',
  'STALE_ARTIFACT',
] as const;
export type TerminalState = (typeof TERMINAL_STATES)[number];

/** 回执状态：ACTIVE 可消费；REVOKED/SUPERSEDED 为终态历史，不可再放行。 */
export const RECEIPT_STATES = ['ACTIVE', 'REVOKED', 'SUPERSEDED'] as const;
export type ReceiptState = (typeof RECEIPT_STATES)[number];

/** 消费用途（封闭枚举）。 */
export const RECEIPT_PURPOSES = ['evaluation', 'learning', 'scoring'] as const;
export type ReceiptPurpose = (typeof RECEIPT_PURPOSES)[number];

/** 资格状态（封闭枚举）：ELIGIBLE 有效；INELIGIBLE 失效；REVOKED 已撤回。 */
export const ELIGIBILITY_STATES = ['ELIGIBLE', 'INELIGIBLE', 'REVOKED'] as const;
export type EligibilityState = (typeof ELIGIBILITY_STATES)[number];

export interface ReceiptScope {
  orgId: string;
  regionId: string;
  projectId: string;
  sceneId: string;
  formationVersion: string;
}

/** 身份四列：唯一键严格为 (tenantId, projectId, artifactId, revision)。 */
export interface ReceiptIdentity {
  tenantId: string;
  projectId: string;
  artifactId: string;
  revision: number;
}

export interface ReceiptConsumer {
  consumerRunId: string | null;
  purpose: ReceiptPurpose;
  authorized: boolean;
}

/** 修订分配记录：必须与 identity 四列逐项一致，monotonic 恒为 true。 */
export interface ReceiptAllocation {
  tenantId: string;
  projectId: string;
  artifactId: string;
  revision: number;
  monotonic: true;
}

export interface ReceiptIssuance {
  key: string;
  issuedOnce: true;
}

export interface ReceiptEligibility {
  state: EligibilityState;
  frozenAt: string;
  recheckedAt: string | null;
  snapshotDigest: string;
}

/** 受信来源：服务端透传，trustedSource 只能是 'server'，不接受模型自报。 */
export interface ReceiptProducer {
  roleId: string;
  producerRunId: string;
  trustedSource: 'server';
  modelId: string;
}

export interface ReceiptArtifact {
  /** 工作区相对路径；禁止绝对路径与 `..` 越界。 */
  path: string;
  sha256: string;
  sizeBytes: number;
  mediaType: string;
}

export interface ReceiptDigests {
  guidance: string;
  knowledgeManifest: string;
  input: string;
}

/** FinalReceipt v1 完整结构（字段名与开发计划 4.1 一致）。 */
export interface FinalReceiptV1 {
  schemaVersion: typeof FINAL_RECEIPT_SCHEMA_VERSION;
  receiptId: string;
  idempotencyKey: string;
  scope: ReceiptScope;
  identity: ReceiptIdentity;
  producerRunId: string;
  formationId: string;
  reviewAttemptId: string;
  consumer: ReceiptConsumer;
  receiptType: ReceiptType;
  revision: number;
  artifactId: string;
  allocation: ReceiptAllocation;
  issuance: ReceiptIssuance;
  eligibility: ReceiptEligibility;
  fenceToken: string;
  parentReceiptId: string | null;
  producer: ReceiptProducer;
  artifact: ReceiptArtifact;
  digests: ReceiptDigests;
  terminalState: TerminalState;
  state: ReceiptState;
  previousState: ReceiptState | null;
  createdAt: string;
  /** 状态迁移时刻（ACTIVE 为 null；撤回/替代时写入 change.at，可审计）。 */
  stateChangedAt: string | null;
  revokedBy: string | null;
  revokedReason: string | null;
  supersedes: string | null;
  outboxEventId: string;
}

/** 除状态字段外不可变的字段集：状态机只允许改写这些键。 */
export const RECEIPT_MUTABLE_STATE_FIELDS = [
  'state',
  'previousState',
  'stateChangedAt',
  'revokedBy',
  'revokedReason',
] as const;

const invalid = (field: string, detail = 'invalid'): never => {
  throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:${detail}`);
};

/** 规范 JSON：对象键递归排序、数组保序；非 JSON 值（undefined/NaN/函数等）拒绝。
 *  与 registry/store 的 canonical 同口径但独立实现，避免把 undefined 静默写成 null。 */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  throw new PlatformError('FINAL_RECEIPT_INVALID', 'non-json-value');
};

/** 规范化摘要：排序键 JSON 的 sha256（小写 hex），稳定可复算。 */
export const digestCanonical = (value: unknown): string =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');

/** 回执内容摘要：覆盖不可变载荷与资格冻结事实（eligibility.state/frozenAt/snapshotDigest），
 *  仅排除可变状态字段（state/previousState/stateChangedAt/revokedBy/revokedReason）与
 *  资格复验时间 recheckedAt。状态迁移不改变该摘要；篡改 eligibility 冻结事实/内容/身份/
 *  摘要都会改变它。 */
export function canonicalReceiptDigest(receipt: FinalReceiptV1): string {
  const payload: Record<string, unknown> = { ...(receipt as unknown as Record<string, unknown>) };
  for (const key of RECEIPT_MUTABLE_STATE_FIELDS) delete payload[key];
  const eligibility = receipt.eligibility as unknown as Record<string, unknown>;
  payload.eligibility = {
    state: eligibility.state,
    frozenAt: eligibility.frozenAt,
    snapshotDigest: eligibility.snapshotDigest,
  };
  return digestCanonical(payload);
}

/** 校验已存回执的规范化摘要是否被篡改：不一致抛 FINAL_RECEIPT_INVALID。 */
export function verifyReceiptDigest(receipt: FinalReceiptV1, expectedDigest: string): void {
  if (typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) {
    invalid('expectedDigest', 'shape');
  }
  if (canonicalReceiptDigest(receipt) !== expectedDigest) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', 'receiptDigest:mismatch');
  }
}

/** 幂等键规范化源：scope + receiptType + revision + artifact.sha256 + producer.runId（开发计划 4.7）。 */
export interface ReceiptIdempotencySource {
  scope: ReceiptScope;
  receiptType: ReceiptType;
  revision: number;
  artifactSha256: string;
  producerRunId: string;
}

/** 由幂等源计算幂等键：sha256(规范 JSON)。 */
export function deriveReceiptIdempotencyKey(source: ReceiptIdempotencySource): string {
  return digestCanonical({
    scope: source.scope,
    receiptType: source.receiptType,
    revision: source.revision,
    artifactSha256: source.artifactSha256,
    producerRunId: source.producerRunId,
  });
}

/** Windows 盘符形式（C: 等）：绝对路径的另一种写法，同样拒绝。 */
const WINDOWS_DRIVE = /^[A-Za-z]:/;

/** 工件路径校验：必须是工作区相对路径，拒绝绝对路径、`..` 越界、反斜杠与控制字符。
 *  相对路径统一用 `/` 分隔；空段允许 `a//b` 这类冗余但由调用方保证规范，这里仅做安全拒绝。 */
export function assertWorkspaceRelativePath(path: unknown): string {
  if (typeof path !== 'string' || path.trim() === '' || path.length > 4096) invalid('artifact.path', 'shape');
  const value = path as string;
  if (value.includes('\0') || /[\r\n\t]/.test(value)) invalid('artifact.path', 'control-char');
  if (value.includes('\\')) invalid('artifact.path', 'backslash');
  if (value.startsWith('/') || WINDOWS_DRIVE.test(value)) invalid('artifact.path', 'absolute');
  const segments = value.split('/');
  if (segments.some((segment) => segment === '..')) invalid('artifact.path', 'traversal');
  if (segments.every((segment) => segment === '' || segment === '.')) invalid('artifact.path', 'empty');
  return value;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const nonEmpty = (value: unknown, field: string, max = 4096): string => {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) invalid(field, 'shape');
  return value as string;
};

const optionalNonEmpty = (value: unknown, field: string): string | null => {
  if (value === null) return null;
  return nonEmpty(value, field);
};

const hex64 = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) invalid(field, 'shape');
  return value as string;
};

const timestamp = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) invalid(field, 'shape');
  return value as string;
};

const positiveRevision = (value: unknown, field: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) invalid(field, 'shape');
  return value as number;
};

const enumOf = <T extends string>(value: unknown, allowed: readonly T[], field: string): T => {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) invalid(field, 'enum');
  return value as T;
};

const exactKeys = (value: Record<string, unknown>, allowed: readonly string[], field: string): void => {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(`${field}.${key}`, 'unknown');
  }
};

/** 校验 4.1 列出的全部顶层键：缺一即拒，未知键同样拒绝（封闭 schema）。 */
const RECEIPT_KEYS = [
  'schemaVersion', 'receiptId', 'idempotencyKey', 'scope', 'identity', 'producerRunId', 'formationId',
  'reviewAttemptId', 'consumer', 'receiptType', 'revision', 'artifactId', 'allocation', 'issuance',
  'eligibility', 'fenceToken', 'parentReceiptId', 'producer', 'artifact', 'digests', 'terminalState',
  'state', 'previousState', 'createdAt', 'stateChangedAt', 'revokedBy', 'revokedReason', 'supersedes', 'outboxEventId',
] as const;

const SCOPE_KEYS = ['orgId', 'regionId', 'projectId', 'sceneId', 'formationVersion'] as const;
const IDENTITY_KEYS = ['tenantId', 'projectId', 'artifactId', 'revision'] as const;
const CONSUMER_KEYS = ['consumerRunId', 'purpose', 'authorized'] as const;
const ALLOCATION_KEYS = ['tenantId', 'projectId', 'artifactId', 'revision', 'monotonic'] as const;
const ISSUANCE_KEYS = ['key', 'issuedOnce'] as const;
const ELIGIBILITY_KEYS = ['state', 'frozenAt', 'recheckedAt', 'snapshotDigest'] as const;
const PRODUCER_KEYS = ['roleId', 'producerRunId', 'trustedSource', 'modelId'] as const;
const ARTIFACT_KEYS = ['path', 'sha256', 'sizeBytes', 'mediaType'] as const;
const DIGESTS_KEYS = ['guidance', 'knowledgeManifest', 'input'] as const;

/** 封闭 schema 校验：未知 schemaVersion、缺字段、类型不符、未知键、身份/分配不一致、
 *  绝对/越界路径、幂等键与来源不一致、状态字段不一致一律抛 FINAL_RECEIPT_INVALID。
 *  返回原对象引用（不修改入参）。 */
export function validateFinalReceipt(input: unknown): FinalReceiptV1 {
  if (!isRecord(input)) return invalid('receipt', 'object');
  exactKeys(input, RECEIPT_KEYS, 'receipt');
  if (input.schemaVersion !== FINAL_RECEIPT_SCHEMA_VERSION) invalid('schemaVersion', 'unsupported');
  for (const key of RECEIPT_KEYS) {
    if (!(key in input)) invalid(key, 'missing');
  }
  nonEmpty(input.receiptId, 'receiptId', 200);
  hex64(input.idempotencyKey, 'idempotencyKey');
  nonEmpty(input.producerRunId, 'producerRunId', 200);
  nonEmpty(input.formationId, 'formationId', 200);
  nonEmpty(input.reviewAttemptId, 'reviewAttemptId', 200);
  nonEmpty(input.fenceToken, 'fenceToken', 200);
  nonEmpty(input.artifactId, 'artifactId', 200);
  nonEmpty(input.outboxEventId, 'outboxEventId', 200);
  timestamp(input.createdAt, 'createdAt');
  optionalNonEmpty(input.parentReceiptId, 'parentReceiptId');
  optionalNonEmpty(input.supersedes, 'supersedes');
  optionalNonEmpty(input.revokedBy, 'revokedBy');
  optionalNonEmpty(input.revokedReason, 'revokedReason');
  const revision = positiveRevision(input.revision, 'revision');

  if (!isRecord(input.scope)) return invalid('scope', 'object');
  exactKeys(input.scope, SCOPE_KEYS, 'scope');
  for (const key of SCOPE_KEYS) nonEmpty(input.scope[key], `scope.${key}`, 200);

  if (!isRecord(input.identity)) return invalid('identity', 'object');
  exactKeys(input.identity, IDENTITY_KEYS, 'identity');
  nonEmpty(input.identity.tenantId, 'identity.tenantId', 200);
  nonEmpty(input.identity.projectId, 'identity.projectId', 200);
  nonEmpty(input.identity.artifactId, 'identity.artifactId', 200);
  const identityRevision = positiveRevision(input.identity.revision, 'identity.revision');
  if (identityRevision !== revision) invalid('identity.revision', 'mismatch');
  if (input.identity.artifactId !== input.artifactId) invalid('identity.artifactId', 'mismatch');
  if (input.identity.projectId !== (input.scope as Record<string, unknown>).projectId) invalid('identity.projectId', 'scope-mismatch');

  if (!isRecord(input.allocation)) return invalid('allocation', 'object');
  exactKeys(input.allocation, ALLOCATION_KEYS, 'allocation');
  if (input.allocation.monotonic !== true) invalid('allocation.monotonic', 'shape');
  if (input.allocation.tenantId !== input.identity.tenantId) invalid('allocation.tenantId', 'identity-mismatch');
  if (input.allocation.projectId !== input.identity.projectId) invalid('allocation.projectId', 'identity-mismatch');
  if (input.allocation.artifactId !== input.identity.artifactId) invalid('allocation.artifactId', 'identity-mismatch');
  if (positiveRevision(input.allocation.revision, 'allocation.revision') !== identityRevision) {
    invalid('allocation.revision', 'identity-mismatch');
  }

  if (!isRecord(input.consumer)) return invalid('consumer', 'object');
  exactKeys(input.consumer, CONSUMER_KEYS, 'consumer');
  optionalNonEmpty(input.consumer.consumerRunId, 'consumer.consumerRunId');
  enumOf(input.consumer.purpose, RECEIPT_PURPOSES, 'consumer.purpose');
  if (typeof input.consumer.authorized !== 'boolean') invalid('consumer.authorized', 'shape');

  enumOf(input.receiptType, RECEIPT_TYPES, 'receiptType');
  enumOf(input.terminalState, TERMINAL_STATES, 'terminalState');

  if (!isRecord(input.issuance)) return invalid('issuance', 'object');
  exactKeys(input.issuance, ISSUANCE_KEYS, 'issuance');
  nonEmpty(input.issuance.key, 'issuance.key', 4096);
  if (input.issuance.issuedOnce !== true) invalid('issuance.issuedOnce', 'shape');

  if (!isRecord(input.eligibility)) return invalid('eligibility', 'object');
  exactKeys(input.eligibility, ELIGIBILITY_KEYS, 'eligibility');
  enumOf(input.eligibility.state, ELIGIBILITY_STATES, 'eligibility.state');
  timestamp(input.eligibility.frozenAt, 'eligibility.frozenAt');
  if (input.eligibility.recheckedAt !== null) timestamp(input.eligibility.recheckedAt, 'eligibility.recheckedAt');
  hex64(input.eligibility.snapshotDigest, 'eligibility.snapshotDigest');

  if (!isRecord(input.producer)) return invalid('producer', 'object');
  exactKeys(input.producer, PRODUCER_KEYS, 'producer');
  nonEmpty(input.producer.roleId, 'producer.roleId', 200);
  nonEmpty(input.producer.producerRunId, 'producer.producerRunId', 200);
  if (input.producer.producerRunId !== input.producerRunId) invalid('producer.producerRunId', 'mismatch');
  if (input.producer.trustedSource !== 'server') invalid('producer.trustedSource', 'untrusted');
  nonEmpty(input.producer.modelId, 'producer.modelId', 200);

  if (!isRecord(input.artifact)) return invalid('artifact', 'object');
  exactKeys(input.artifact, ARTIFACT_KEYS, 'artifact');
  assertWorkspaceRelativePath(input.artifact.path);
  hex64(input.artifact.sha256, 'artifact.sha256');
  if (typeof input.artifact.sizeBytes !== 'number' || !Number.isSafeInteger(input.artifact.sizeBytes) || input.artifact.sizeBytes < 0) {
    invalid('artifact.sizeBytes', 'shape');
  }
  nonEmpty(input.artifact.mediaType, 'artifact.mediaType', 200);

  if (!isRecord(input.digests)) return invalid('digests', 'object');
  exactKeys(input.digests, DIGESTS_KEYS, 'digests');
  hex64(input.digests.guidance, 'digests.guidance');
  hex64(input.digests.knowledgeManifest, 'digests.knowledgeManifest');
  hex64(input.digests.input, 'digests.input');

  const state = enumOf(input.state, RECEIPT_STATES, 'state');
  if (input.previousState !== null) enumOf(input.previousState, RECEIPT_STATES, 'previousState');
  if (state === 'ACTIVE') {
    if (input.previousState !== null) invalid('previousState', 'active-should-be-null');
    if (input.stateChangedAt !== null) invalid('stateChangedAt', 'active-should-be-null');
    if (input.revokedBy !== null) invalid('revokedBy', 'active-should-be-null');
    if (input.revokedReason !== null) invalid('revokedReason', 'active-should-be-null');
  } else {
    if (!(input.previousState === 'ACTIVE' || input.previousState === 'REVOKED' || input.previousState === 'SUPERSEDED')) {
      invalid('previousState', 'terminal-required');
    }
    timestamp(input.stateChangedAt, 'stateChangedAt');
    nonEmpty(input.revokedBy, 'revokedBy');
    nonEmpty(input.revokedReason, 'revokedReason');
  }

  // 幂等键必须与幂等源一致：篡改 artifact.sha256 / revision / scope / producerRunId 即被拒。
  const expectedKey = deriveReceiptIdempotencyKey({
    scope: input.scope as unknown as ReceiptScope,
    receiptType: input.receiptType as ReceiptType,
    revision,
    artifactSha256: (input.artifact as Record<string, unknown>).sha256 as string,
    producerRunId: input.producerRunId as string,
  });
  if (expectedKey !== input.idempotencyKey) invalid('idempotencyKey', 'digest-mismatch');

  return input as unknown as FinalReceiptV1;
}

/** 回执是否可被正式消费：必须是 final 回执（draft/contribution/integrated/revision/qc 一律不可消费），
 *  且 ACTIVE、终态 COMPLETE、资格 ELIGIBLE。 */
export function isReceiptConsumable(receipt: FinalReceiptV1): boolean {
  return (
    receipt.receiptType === 'final' &&
    receipt.state === 'ACTIVE' &&
    receipt.terminalState === 'COMPLETE' &&
    receipt.eligibility.state === 'ELIGIBLE'
  );
}

/** 放行资格判定：非 final 回执、已撤回/替代、非 COMPLETE、资格非 ELIGIBLE 一律拒绝。
 *  抛 FINAL_RECEIPT_CONFLICT（回执不再 ACTIVE）或 FINAL_RECEIPT_INVALID（非 final/非 COMPLETE/资格失效）。 */
export function assertReceiptReleasable(receipt: FinalReceiptV1, currentSnapshotDigest: string): FinalReceiptV1 {
  validateFinalReceipt(receipt);
  if (receipt.state !== 'ACTIVE') {
    throw new PlatformError('FINAL_RECEIPT_CONFLICT', `receipt ${receipt.receiptId} state=${receipt.state}`);
  }
  if (receipt.receiptType !== 'final') {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `receiptType=${receipt.receiptType}`);
  }
  if (receipt.terminalState !== 'COMPLETE') {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `terminalState=${receipt.terminalState}`);
  }
  if (receipt.eligibility.state !== 'ELIGIBLE') {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `eligibility=${receipt.eligibility.state}`);
  }
  if (receipt.eligibility.snapshotDigest !== currentSnapshotDigest) {
    throw new PlatformError('ELIGIBILITY_FROZEN', 'eligibility snapshot mismatch');
  }
  return receipt;
}

/** 状态迁移请求：只能 ACTIVE → REVOKED / ACTIVE → SUPERSEDED（或已有终态幂等重放同目标？不：终态不可再迁）。 */
export interface ReceiptStateChange {
  to: 'REVOKED' | 'SUPERSEDED';
  actor: string;
  reason: string;
  at: string;
}

/** 状态机：ACTIVE → REVOKED/SUPERSEDED，写入 previousState/stateChangedAt/revokedBy/revokedReason；
 *  除状态字段（state/previousState/stateChangedAt/revokedBy/revokedReason）外不可变，
 *  返回新对象，不修改原回执。对已终态回执再次迁移抛 FINAL_RECEIPT_CONFLICT。 */
export function transitionReceiptState(receipt: FinalReceiptV1, change: ReceiptStateChange): FinalReceiptV1 {
  validateFinalReceipt(receipt);
  if (receipt.state !== 'ACTIVE') {
    throw new PlatformError('FINAL_RECEIPT_CONFLICT', `cannot transition ${receipt.state} → ${change.to}`);
  }
  if (change.to !== 'REVOKED' && change.to !== 'SUPERSEDED') invalid('change.to', 'enum');
  if (typeof change.actor !== 'string' || change.actor.trim() === '') invalid('change.actor', 'shape');
  if (typeof change.reason !== 'string' || change.reason.trim() === '') invalid('change.reason', 'shape');
  if (typeof change.at !== 'string' || Number.isNaN(Date.parse(change.at))) invalid('change.at', 'shape');
  const next: FinalReceiptV1 = {
    ...receipt,
    state: change.to,
    previousState: receipt.state,
    stateChangedAt: change.at,
    revokedBy: change.actor,
    revokedReason: change.reason,
  };
  validateFinalReceipt(next);
  return next;
}

/** 断言回执在状态迁移前后除可变状态字段（含资格复验时间 recheckedAt）外的内容完全一致
 *  （不可变性守卫，含 eligibility.state/frozenAt/snapshotDigest 冻结事实）。
 *  被篡改抛 FINAL_RECEIPT_INVALID。 */
export function assertReceiptImmutable(before: FinalReceiptV1, after: FinalReceiptV1): void {
  if (canonicalReceiptDigest(before) !== canonicalReceiptDigest(after)) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', 'receipt:immutable-field-changed');
  }
}
