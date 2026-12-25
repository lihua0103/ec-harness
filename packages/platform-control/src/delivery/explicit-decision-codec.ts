/** EL-09/DEC1A 普通决策显式账契约与编解码（纯逻辑，无 SQL 拼接/无数据库访问）。
 *  - 作用域四项非空；封闭键校验（未知键/显式 undefined 拒绝）；不信任外部任意 payload。
 *  - 权威 actorId/roleId 只取服务端受信入参（trusted），不取输入记录。
 *  - 固定键序构造与内容指纹（排除 evidenceId，与 PK contentFingerprint 同口径）。
 *  - 行解码坏行显式拒绝（EXPLICIT_DECISION_ROW_INVALID），不跳过、不静默。 */
import { PlatformError } from '../registry.js';

export const EXPLICIT_DECISION_SCHEMA_VERSION = 'decision-evidence/v1';
export const EXPLICIT_DECISION_INVALID = 'EXPLICIT_DECISION_INVALID';
export const EXPLICIT_DECISION_ROW_INVALID = 'EXPLICIT_DECISION_ROW_INVALID';
export const EXPLICIT_DECISION_CONFLICT = 'EXPLICIT_DECISION_CONFLICT';
export const EXPLICIT_DECISION_NOT_FOUND = 'EXPLICIT_DECISION_NOT_FOUND';
export const EXPLICIT_DECISION_NOT_ELIGIBLE = 'EXPLICIT_DECISION_NOT_ELIGIBLE';

export const EXPLICIT_DECISION_VALUES = ['ADOPTED', 'REJECTED', 'DEFERRED', 'NOT_USED'] as const;
export type ExplicitDecisionValue = (typeof EXPLICIT_DECISION_VALUES)[number];
export const EXPLICIT_DECISION_STATES = ['ACTIVE', 'RETRACTED'] as const;
export type ExplicitDecisionState = (typeof EXPLICIT_DECISION_STATES)[number];
export const EXPLICIT_DECISION_OBJECT_TYPES = ['artifact', 'field', 'rule', 'case'] as const;
export type ExplicitDecisionObjectType = (typeof EXPLICIT_DECISION_OBJECT_TYPES)[number];
export const EXPLICIT_DECISION_REASON_CODES = [
  'APPLICABLE', 'CONDITION_MISMATCH', 'PROJECT_SPECIFIC', 'OUT_OF_SCOPE',
  'WRONG_VERSION', 'CONFLICT', 'INSUFFICIENT_EVIDENCE', 'OTHER',
] as const;
export type ExplicitDecisionReasonCode = (typeof EXPLICIT_DECISION_REASON_CODES)[number];
export const EXPLICIT_DECISION_KNOWLEDGE_SCOPES = ['shared', 'plugin', 'project'] as const;
export type ExplicitDecisionKnowledgeScope = (typeof EXPLICIT_DECISION_KNOWLEDGE_SCOPES)[number];
export const EXPLICIT_DECISION_NEXT_ROUND_STATUSES = ['PENDING', 'PASSED', 'FAILED', 'NOT_RUN'] as const;
export type ExplicitDecisionNextRoundStatus = (typeof EXPLICIT_DECISION_NEXT_ROUND_STATUSES)[number];
export const EXPLICIT_DECISION_USAGE_KINDS = ['RETRIEVED', 'USED'] as const;
export type ExplicitDecisionUsageKind = (typeof EXPLICIT_DECISION_USAGE_KINDS)[number];

export const EXPLICIT_DECISION_OUTBOX_EVENT_TYPES = [
  'explicit-decision.recorded.v1',
  'explicit-decision.retracted.v1',
] as const;
export type ExplicitDecisionOutboxEventType = (typeof EXPLICIT_DECISION_OUTBOX_EVENT_TYPES)[number];
export const EXPLICIT_DECISION_EVENT_RECORDED = 'explicit-decision.recorded.v1';
export const EXPLICIT_DECISION_EVENT_RETRACTED = 'explicit-decision.retracted.v1';

/** 决策作用域：四项非空，进入全部读写条件与唯一键。 */
export interface ExplicitDecisionScope {
  tenantId: string;
  projectId: string;
  orgId: string;
  regionId: string;
}

export interface ExplicitDecisionTarget {
  objectType: ExplicitDecisionObjectType;
  businessObjectId: string;
  version: string;
  revision: number;
  sha256: string;
  visitId?: string;
  formId?: string;
  fieldName?: string;
}

export interface ExplicitDecisionKnowledgeRef {
  entryId: string;
  revision: number;
  contentDigest: string;
  scope: ExplicitDecisionKnowledgeScope;
}

export interface ExplicitDecisionNextRoundCheck {
  plannedRoundId: string;
  criterionId: string;
  status: ExplicitDecisionNextRoundStatus;
}

export interface ExplicitDecisionUsageEvent {
  kind: ExplicitDecisionUsageKind;
  eventId: string;
  runId: string;
}

/** 存储与读出的精确决策原件（PK DecisionEvidence v1 字段 + 作用域 + 权威 actor/role + 撤回引用）。 */
export interface ExplicitDecisionRecord {
  schemaVersion: typeof EXPLICIT_DECISION_SCHEMA_VERSION;
  evidenceId: string;
  idempotencyKey: string;
  tenantId: string;
  projectId: string;
  orgId: string;
  regionId: string;
  actorId: string;
  roleId: string;
  runId: string;
  scenarioId: string;
  target: ExplicitDecisionTarget;
  knowledgeRef: ExplicitDecisionKnowledgeRef;
  decision: ExplicitDecisionValue;
  reasonCode: ExplicitDecisionReasonCode;
  rationale: string;
  nextRoundCheck: ExplicitDecisionNextRoundCheck;
  usageEvents: readonly ExplicitDecisionUsageEvent[];
  correctionId?: string;
  retractsEvidenceId?: string;
  observedAt: string;
  sourceEventId: string;
  state: ExplicitDecisionState;
}

/** 新决策输入：形状对齐 PK DecisionEvidence v1（roleId/actorId 不在输入内，只取受信入参）。 */
export interface ExplicitDecisionInput {
  schemaVersion: string;
  evidenceId: string;
  idempotencyKey: string;
  runId: string;
  projectId: string;
  scenarioId: string;
  target: ExplicitDecisionTarget;
  knowledgeRef: ExplicitDecisionKnowledgeRef;
  decision: string;
  reasonCode: string;
  rationale: string;
  nextRoundCheck: ExplicitDecisionNextRoundCheck;
  usageEvents: readonly ExplicitDecisionUsageEvent[];
  correctionId?: string;
  observedAt: string;
  sourceEventId: string;
  state: string;
}

/** 撤回输入：另插新行（新 evidenceId）并以 retractsEvidenceId 引用同域原件。 */
export interface RetractExplicitDecisionInput {
  evidenceId: string;
  idempotencyKey: string;
  retractsEvidenceId: string;
  rationale?: string;
  correctionId?: string;
  observedAt: string;
  sourceEventId: string;
}

/** 服务端受信入参：权威 actor/role 与出站事件创建时刻（缺省取当前 UTC 毫秒时刻）。 */
export interface ExplicitDecisionTrusted {
  actorId: string;
  roleId: string;
  now?: string;
}

export interface ExplicitDecisionOutboxEvent {
  outboxEventId: string;
  tenantId: string;
  projectId: string;
  orgId: string;
  regionId: string;
  evidenceId: string;
  eventType: ExplicitDecisionOutboxEventType;
  idempotencyKey: string;
  payload: string;
  state: 'PENDING' | 'DELIVERED';
  createdAt: string;
  deliveredAt?: string;
}

export const invalid = (detail: string): PlatformError => new PlatformError(EXPLICIT_DECISION_INVALID, detail);
export const rowInvalid = (detail: string): PlatformError => new PlatformError(EXPLICIT_DECISION_ROW_INVALID, detail);
export const conflict = (detail: string): PlatformError => new PlatformError(EXPLICIT_DECISION_CONFLICT, detail);
export const notFound = (detail: string): PlatformError => new PlatformError(EXPLICIT_DECISION_NOT_FOUND, detail);
export const notEligible = (detail: string): PlatformError => new PlatformError(EXPLICIT_DECISION_NOT_ELIGIBLE, detail);

const RATIONALE_MAX = 2000;
const SHA256 = /^[a-f0-9]{64}$/i;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
const ABSOLUTE_PATH = /(?:^|[\s"'`(])(?:[A-Za-z]:\\|\/(?:home|users|var|tmp|etc|opt|mnt|root)\/)/i;
export const SCOPE_FIELDS = ['tenantId', 'projectId', 'orgId', 'regionId'] as const;
const TRUSTED_REQUIRED = ['actorId', 'roleId'] as const;
const DECISION_INPUT_REQUIRED = [
  'schemaVersion', 'evidenceId', 'idempotencyKey', 'runId', 'projectId', 'scenarioId',
  'target', 'knowledgeRef', 'decision', 'reasonCode', 'rationale', 'nextRoundCheck',
  'usageEvents', 'observedAt', 'sourceEventId', 'state',
] as const;
const DECISION_INPUT_OPTIONAL = ['correctionId'] as const;
const RETRACT_INPUT_REQUIRED = [
  'evidenceId', 'idempotencyKey', 'retractsEvidenceId', 'observedAt', 'sourceEventId',
] as const;
const RETRACT_INPUT_OPTIONAL = ['rationale', 'correctionId'] as const;

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

export const nonEmptyText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 300 && value.trim() === value && !CONTROL_CHARS.test(value);

/** 封闭键集合：未知键、缺必填、显式 undefined、访问器属性一律拒绝。 */
export const exactKeys = (
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean => {
  const own = Reflect.ownKeys(value);
  const allowed = new Set<string>([...required, ...optional]);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of own) {
    if (typeof key !== 'string' || !allowed.has(key)) return false;
    const descriptor = descriptors[key];
    if (!descriptor || !('value' in descriptor) || descriptor.value === undefined) return false;
  }
  return required.every((key) => descriptors[key] !== undefined);
};

export const isCanonicalIso = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.trim() !== value) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
};

export const positiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

export const sha256Hex = (value: unknown): value is string => typeof value === 'string' && SHA256.test(value);

const optionalText = (value: unknown, field: string): string => {
  if (!nonEmptyText(value)) throw invalid(field);
  return value;
};

export const safeRationale = (value: unknown): string => {
  if (typeof value !== 'string') throw invalid('rationale');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > RATIONALE_MAX) throw invalid('rationale');
  if (CONTROL_CHARS.test(trimmed) || /\d{12,}/.test(trimmed) || ABSOLUTE_PATH.test(trimmed)) throw invalid('rationale');
  return trimmed;
};

export const checkedScope = (scope: unknown): ExplicitDecisionScope => {
  if (!isPlainRecord(scope)) throw invalid('scope');
  for (const field of SCOPE_FIELDS) {
    if (!nonEmptyText(scope[field])) throw invalid(`scope.${field}`);
  }
  return {
    tenantId: scope.tenantId as string,
    projectId: scope.projectId as string,
    orgId: scope.orgId as string,
    regionId: scope.regionId as string,
  };
};

export const resolveDecisionTrusted = (trusted: unknown): { actorId: string; roleId: string; now: string } => {
  if (!isPlainRecord(trusted)) throw invalid('trusted');
  if (!exactKeys(trusted, TRUSTED_REQUIRED, ['now'])) throw invalid('trusted.keys');
  const actorId = trusted.actorId;
  if (!nonEmptyText(actorId)) throw invalid('trusted.actorId');
  const roleId = trusted.roleId;
  if (!nonEmptyText(roleId)) throw invalid('trusted.roleId');
  const now = trusted.now === undefined ? new Date().toISOString() : trusted.now;
  if (!isCanonicalIso(now)) throw invalid('trusted.now');
  return { actorId, roleId, now };
};

export const resolveActorTrusted = (trusted: unknown): { actorId: string } => {
  if (!isPlainRecord(trusted)) throw invalid('trusted');
  if (!exactKeys(trusted, ['actorId'])) throw invalid('trusted.keys');
  const actorId = trusted.actorId;
  if (!nonEmptyText(actorId)) throw invalid('trusted.actorId');
  return { actorId };
};

const parseTarget = (value: unknown): ExplicitDecisionTarget => {
  if (!isPlainRecord(value)) throw invalid('target');
  if (!exactKeys(value, ['objectType', 'businessObjectId', 'version', 'revision', 'sha256'], ['visitId', 'formId', 'fieldName'])) {
    throw invalid('target.keys');
  }
  if (!(EXPLICIT_DECISION_OBJECT_TYPES as readonly unknown[]).includes(value.objectType)) throw invalid('target.objectType');
  const businessObjectId = value.businessObjectId;
  if (!nonEmptyText(businessObjectId)) throw invalid('target.businessObjectId');
  const version = value.version;
  if (!nonEmptyText(version)) throw invalid('target.version');
  const revision = value.revision;
  if (!positiveInteger(revision)) throw invalid('target.revision');
  const sha = value.sha256;
  if (!sha256Hex(sha)) throw invalid('target.sha256');
  const visitId = value.visitId === undefined ? undefined : optionalText(value.visitId, 'target.visitId');
  const formId = value.formId === undefined ? undefined : optionalText(value.formId, 'target.formId');
  const fieldName = value.fieldName === undefined ? undefined : optionalText(value.fieldName, 'target.fieldName');
  return {
    objectType: value.objectType as ExplicitDecisionObjectType,
    businessObjectId,
    version,
    revision,
    sha256: sha.toLowerCase(),
    ...(visitId !== undefined ? { visitId } : {}),
    ...(formId !== undefined ? { formId } : {}),
    ...(fieldName !== undefined ? { fieldName } : {}),
  };
};

const parseKnowledgeRef = (value: unknown): ExplicitDecisionKnowledgeRef => {
  if (!isPlainRecord(value)) throw invalid('knowledgeRef');
  if (!exactKeys(value, ['entryId', 'revision', 'contentDigest', 'scope'])) throw invalid('knowledgeRef.keys');
  const entryId = value.entryId;
  if (!nonEmptyText(entryId)) throw invalid('knowledgeRef.entryId');
  const revision = value.revision;
  if (!positiveInteger(revision)) throw invalid('knowledgeRef.revision');
  const contentDigest = value.contentDigest;
  if (!sha256Hex(contentDigest)) throw invalid('knowledgeRef.contentDigest');
  if (!(EXPLICIT_DECISION_KNOWLEDGE_SCOPES as readonly unknown[]).includes(value.scope)) throw invalid('knowledgeRef.scope');
  return {
    entryId,
    revision,
    contentDigest: contentDigest.toLowerCase(),
    scope: value.scope as ExplicitDecisionKnowledgeScope,
  };
};

const parseNextRoundCheck = (value: unknown): ExplicitDecisionNextRoundCheck => {
  if (!isPlainRecord(value)) throw invalid('nextRoundCheck');
  if (!exactKeys(value, ['plannedRoundId', 'criterionId', 'status'])) throw invalid('nextRoundCheck.keys');
  const plannedRoundId = value.plannedRoundId;
  if (!nonEmptyText(plannedRoundId)) throw invalid('nextRoundCheck.plannedRoundId');
  const criterionId = value.criterionId;
  if (!nonEmptyText(criterionId)) throw invalid('nextRoundCheck.criterionId');
  if (!(EXPLICIT_DECISION_NEXT_ROUND_STATUSES as readonly unknown[]).includes(value.status)) throw invalid('nextRoundCheck.status');
  return {
    plannedRoundId,
    criterionId,
    status: value.status as ExplicitDecisionNextRoundStatus,
  };
};

const parseUsageEvents = (value: unknown): ExplicitDecisionUsageEvent[] => {
  if (!Array.isArray(value)) throw invalid('usageEvents');
  return value.map((item) => {
    if (!isPlainRecord(item) || !exactKeys(item, ['kind', 'eventId', 'runId'])) throw invalid('usageEvents.item');
    if (!(EXPLICIT_DECISION_USAGE_KINDS as readonly unknown[]).includes(item.kind)) throw invalid('usageEvents.kind');
    const eventId = item.eventId;
    if (!nonEmptyText(eventId)) throw invalid('usageEvents.eventId');
    const runId = item.runId;
    if (!nonEmptyText(runId)) throw invalid('usageEvents.runId');
    return {
      kind: item.kind as ExplicitDecisionUsageKind,
      eventId,
      runId,
    };
  });
};

const parseDecisionValue = (value: unknown): ExplicitDecisionValue => {
  if (!(EXPLICIT_DECISION_VALUES as readonly unknown[]).includes(value)) throw invalid('decision');
  return value as ExplicitDecisionValue;
};

const parseReasonCode = (value: unknown): ExplicitDecisionReasonCode => {
  if (!(EXPLICIT_DECISION_REASON_CODES as readonly unknown[]).includes(value)) throw invalid('reasonCode');
  return value as ExplicitDecisionReasonCode;
};

const parseState = (value: unknown): ExplicitDecisionState => {
  if (!(EXPLICIT_DECISION_STATES as readonly unknown[]).includes(value)) throw invalid('state');
  return value as ExplicitDecisionState;
};

interface RecordParts {
  scope: ExplicitDecisionScope;
  actorId: string;
  roleId: string;
  evidenceId: string;
  idempotencyKey: string;
  runId: string;
  scenarioId: string;
  target: ExplicitDecisionTarget;
  knowledgeRef: ExplicitDecisionKnowledgeRef;
  decision: ExplicitDecisionValue;
  reasonCode: ExplicitDecisionReasonCode;
  rationale: string;
  nextRoundCheck: ExplicitDecisionNextRoundCheck;
  usageEvents: readonly ExplicitDecisionUsageEvent[];
  correctionId?: string;
  retractsEvidenceId?: string;
  observedAt: string;
  sourceEventId: string;
  state: ExplicitDecisionState;
}

/** 固定键序构造：输入校验与行解码共用，保证内容指纹逐字可比。 */
export const recordOf = (parts: RecordParts): ExplicitDecisionRecord => ({
  schemaVersion: EXPLICIT_DECISION_SCHEMA_VERSION,
  evidenceId: parts.evidenceId,
  idempotencyKey: parts.idempotencyKey,
  tenantId: parts.scope.tenantId,
  projectId: parts.scope.projectId,
  orgId: parts.scope.orgId,
  regionId: parts.scope.regionId,
  actorId: parts.actorId,
  roleId: parts.roleId,
  runId: parts.runId,
  scenarioId: parts.scenarioId,
  target: parts.target,
  knowledgeRef: parts.knowledgeRef,
  decision: parts.decision,
  reasonCode: parts.reasonCode,
  rationale: parts.rationale,
  nextRoundCheck: parts.nextRoundCheck,
  usageEvents: parts.usageEvents,
  ...(parts.correctionId !== undefined ? { correctionId: parts.correctionId } : {}),
  ...(parts.retractsEvidenceId !== undefined ? { retractsEvidenceId: parts.retractsEvidenceId } : {}),
  observedAt: parts.observedAt,
  sourceEventId: parts.sourceEventId,
  state: parts.state,
});

/** 幂等比对只看业务内容，evidenceId 由账本分配后不参与比较（与 PK contentFingerprint 同口径）。 */
export function explicitDecisionFingerprint(record: ExplicitDecisionRecord): string {
  const { evidenceId: _evidenceId, ...rest } = record;
  return JSON.stringify(rest);
}

/** 出站事件号确定性派生（同 evidenceId 同事件）：重放不产生新事件，按事件号确认。 */
export const explicitDecisionOutboxIdOf = (evidenceId: string): string =>
  `explicit-decision-outbox:${evidenceId}`;

export const parseDecisionInput = (
  scope: ExplicitDecisionScope,
  input: unknown,
  trusted: { actorId: string; roleId: string; now: string },
): ExplicitDecisionRecord => {
  if (!isPlainRecord(input)) throw invalid('input');
  if (!exactKeys(input, DECISION_INPUT_REQUIRED, DECISION_INPUT_OPTIONAL)) throw invalid('input.keys');
  if (input.schemaVersion !== EXPLICIT_DECISION_SCHEMA_VERSION) throw invalid('schemaVersion');
  const evidenceId = input.evidenceId;
  if (!nonEmptyText(evidenceId)) throw invalid('evidenceId');
  const idempotencyKey = input.idempotencyKey;
  if (!nonEmptyText(idempotencyKey)) throw invalid('idempotencyKey');
  const runId = input.runId;
  if (!nonEmptyText(runId)) throw invalid('runId');
  const projectId = input.projectId;
  if (!nonEmptyText(projectId)) throw invalid('projectId');
  if (projectId !== scope.projectId) throw invalid('projectId.scope');
  const scenarioId = input.scenarioId;
  if (!nonEmptyText(scenarioId)) throw invalid('scenarioId');
  const target = parseTarget(input.target);
  const knowledgeRef = parseKnowledgeRef(input.knowledgeRef);
  const decision = parseDecisionValue(input.decision);
  const reasonCode = parseReasonCode(input.reasonCode);
  const rationale = safeRationale(input.rationale);
  const nextRoundCheck = parseNextRoundCheck(input.nextRoundCheck);
  if (nextRoundCheck.status !== 'PENDING') throw invalid('nextRoundCheck.status');
  const usageEvents = parseUsageEvents(input.usageEvents);
  const correctionId = input.correctionId === undefined ? undefined : optionalText(input.correctionId, 'correctionId');
  const observedAt = input.observedAt;
  if (!isCanonicalIso(observedAt)) throw invalid('observedAt');
  if (Date.parse(observedAt) > Date.parse(trusted.now)) throw invalid('observedAt.future');
  const sourceEventId = input.sourceEventId;
  if (!nonEmptyText(sourceEventId)) throw invalid('sourceEventId');
  const state = parseState(input.state);
  if (state !== 'ACTIVE') throw invalid('state');
  return recordOf({
    scope,
    actorId: trusted.actorId,
    roleId: trusted.roleId,
    evidenceId,
    idempotencyKey,
    runId,
    scenarioId,
    target,
    knowledgeRef,
    decision,
    reasonCode,
    rationale,
    nextRoundCheck,
    usageEvents,
    ...(correctionId !== undefined ? { correctionId } : {}),
    observedAt,
    sourceEventId,
    state: 'ACTIVE',
  });
};

export interface ParsedRetract {
  evidenceId: string;
  idempotencyKey: string;
  retractsEvidenceId: string;
  rationale?: string;
  correctionId?: string;
  observedAt: string;
  sourceEventId: string;
}

export const parseRetractInput = (input: unknown, now: string): ParsedRetract => {
  if (!isPlainRecord(input)) throw invalid('input');
  if (!exactKeys(input, RETRACT_INPUT_REQUIRED, RETRACT_INPUT_OPTIONAL)) throw invalid('input.keys');
  const evidenceId = input.evidenceId;
  if (!nonEmptyText(evidenceId)) throw invalid('evidenceId');
  const idempotencyKey = input.idempotencyKey;
  if (!nonEmptyText(idempotencyKey)) throw invalid('idempotencyKey');
  const retractsEvidenceId = input.retractsEvidenceId;
  if (!nonEmptyText(retractsEvidenceId)) throw invalid('retractsEvidenceId');
  if (evidenceId === retractsEvidenceId) throw invalid('evidenceId.same');
  const observedAt = input.observedAt;
  if (!isCanonicalIso(observedAt)) throw invalid('observedAt');
  if (Date.parse(observedAt) > Date.parse(now)) throw invalid('observedAt.future');
  const sourceEventId = input.sourceEventId;
  if (!nonEmptyText(sourceEventId)) throw invalid('sourceEventId');
  const rationale = input.rationale === undefined ? undefined : safeRationale(input.rationale);
  const correctionId = input.correctionId === undefined ? undefined : optionalText(input.correctionId, 'correctionId');
  return {
    evidenceId,
    idempotencyKey,
    retractsEvidenceId,
    ...(rationale !== undefined ? { rationale } : {}),
    ...(correctionId !== undefined ? { correctionId } : {}),
    observedAt,
    sourceEventId,
  };
};

export const retractionRecordOf = (
  scope: ExplicitDecisionScope,
  original: ExplicitDecisionRecord,
  parsed: ParsedRetract,
  trusted: { actorId: string; roleId: string },
): ExplicitDecisionRecord => recordOf({
  scope,
  actorId: trusted.actorId,
  roleId: trusted.roleId,
  evidenceId: parsed.evidenceId,
  idempotencyKey: parsed.idempotencyKey,
  runId: original.runId,
  scenarioId: original.scenarioId,
  target: original.target,
  knowledgeRef: original.knowledgeRef,
  decision: original.decision,
  reasonCode: original.reasonCode,
  rationale: parsed.rationale ?? original.rationale,
  nextRoundCheck: original.nextRoundCheck,
  usageEvents: original.usageEvents,
  ...(parsed.correctionId !== undefined
    ? { correctionId: parsed.correctionId }
    : original.correctionId !== undefined ? { correctionId: original.correctionId } : {}),
  retractsEvidenceId: original.evidenceId,
  observedAt: parsed.observedAt,
  sourceEventId: parsed.sourceEventId,
  state: 'RETRACTED',
});

// ── 列清单与参数 ──

export const DECISION_COLUMN_LIST = [
  'evidence_id', 'idempotency_key', 'tenant_id', 'project_id', 'org_id', 'region_id', 'actor_id', 'role_id',
  'run_id', 'scenario_id', 'schema_version', 'target_object_type', 'target_business_object_id', 'target_version',
  'target_revision', 'target_sha256', 'target_visit_id', 'target_form_id', 'target_field_name', 'knowledge_entry_id',
  'knowledge_revision', 'knowledge_content_digest', 'knowledge_scope', 'decision', 'reason_code', 'rationale',
  'next_round_planned_round_id', 'next_round_criterion_id', 'next_round_status', 'usage_events', 'correction_id',
  'retracts_evidence_id', 'observed_at', 'source_event_id', 'state',
];

export const OUTBOX_COLUMN_LIST = [
  'outbox_event_id', 'tenant_id', 'project_id', 'org_id', 'region_id', 'evidence_id',
  'event_type', 'idempotency_key', 'payload', 'state', 'created_at', 'delivered_at',
];

export const LINK_COLUMN_LIST = [
  'evidence_id', 'receipt_id', 'tenant_id', 'project_id', 'org_id', 'region_id', 'run_id',
  'artifact_id', 'artifact_version', 'artifact_revision', 'artifact_sha256', 'bound_by', 'bound_at',
];

export const decisionParams = (record: ExplicitDecisionRecord): unknown[] => [
  record.evidenceId, record.idempotencyKey, record.tenantId, record.projectId, record.orgId, record.regionId,
  record.actorId, record.roleId, record.runId, record.scenarioId, record.schemaVersion,
  record.target.objectType, record.target.businessObjectId, record.target.version, record.target.revision, record.target.sha256,
  record.target.visitId ?? null, record.target.formId ?? null, record.target.fieldName ?? null,
  record.knowledgeRef.entryId, record.knowledgeRef.revision, record.knowledgeRef.contentDigest, record.knowledgeRef.scope,
  record.decision, record.reasonCode, record.rationale,
  record.nextRoundCheck.plannedRoundId, record.nextRoundCheck.criterionId, record.nextRoundCheck.status,
  JSON.stringify(record.usageEvents), record.correctionId ?? null, record.retractsEvidenceId ?? null,
  record.observedAt, record.sourceEventId, record.state,
];

// ── 行解码（坏行显式拒绝，不跳过）──

const rowText = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw rowInvalid(`列 ${field} 类型非法`);
  return value;
};

const rowInteger = (value: unknown, field: string): number => {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  throw rowInvalid(`列 ${field} 类型非法`);
};

/** 读行标识必须为非空规范文本（空串/纯空白/控制字符/超长一律拒）。 */
const rowIdent = (value: unknown, field: string): string => {
  if (!nonEmptyText(value)) throw rowInvalid(`列 ${field} 标识非法`);
  return value;
};

export const decodeDecisionRow = (scope: ExplicitDecisionScope, row: Record<string, unknown>): ExplicitDecisionRecord => {
  try {
    if (!isPlainRecord(row)) throw rowInvalid('决策行不是对象');
    const rowScope: ExplicitDecisionScope = {
      tenantId: rowText(row.tenant_id, 'tenant_id'),
      projectId: rowText(row.project_id, 'project_id'),
      orgId: rowText(row.org_id, 'org_id'),
      regionId: rowText(row.region_id, 'region_id'),
    };
    if (rowScope.tenantId !== scope.tenantId || rowScope.projectId !== scope.projectId
      || rowScope.orgId !== scope.orgId || rowScope.regionId !== scope.regionId) {
      throw rowInvalid('决策行作用域与查询不一致');
    }
    if (rowText(row.schema_version, 'schema_version') !== EXPLICIT_DECISION_SCHEMA_VERSION) {
      throw rowInvalid('决策行 schema_version 非法');
    }
    const target = parseTarget({
      objectType: row.target_object_type,
      businessObjectId: row.target_business_object_id,
      version: row.target_version,
      revision: rowInteger(row.target_revision, 'target_revision'),
      sha256: row.target_sha256,
      ...(row.target_visit_id !== null && row.target_visit_id !== undefined ? { visitId: row.target_visit_id } : {}),
      ...(row.target_form_id !== null && row.target_form_id !== undefined ? { formId: row.target_form_id } : {}),
      ...(row.target_field_name !== null && row.target_field_name !== undefined ? { fieldName: row.target_field_name } : {}),
    });
    const knowledgeRef = parseKnowledgeRef({
      entryId: row.knowledge_entry_id,
      revision: rowInteger(row.knowledge_revision, 'knowledge_revision'),
      contentDigest: row.knowledge_content_digest,
      scope: row.knowledge_scope,
    });
    const nextRoundCheck = parseNextRoundCheck({
      plannedRoundId: row.next_round_planned_round_id,
      criterionId: row.next_round_criterion_id,
      status: row.next_round_status,
    });
    let usageParsed: unknown;
    try {
      usageParsed = JSON.parse(rowText(row.usage_events, 'usage_events'));
    } catch {
      throw rowInvalid('决策行 usage_events 不是合法 JSON');
    }
    const usageEvents = parseUsageEvents(usageParsed);
    const state = parseState(row.state);
    const retractsRaw = row.retracts_evidence_id === null || row.retracts_evidence_id === undefined
      ? undefined : rowIdent(row.retracts_evidence_id, 'retracts_evidence_id');
    if (state === 'ACTIVE' && retractsRaw !== undefined) throw rowInvalid('ACTIVE 行不得带 retracts_evidence_id');
    if (state === 'RETRACTED' && retractsRaw === undefined) throw rowInvalid('RETRACTED 行缺 retracts_evidence_id');
    if (state === 'ACTIVE' && nextRoundCheck.status !== 'PENDING') throw rowInvalid('ACTIVE 行初态必须为 PENDING');
    const correctionRaw = row.correction_id === null || row.correction_id === undefined
      ? undefined : rowIdent(row.correction_id, 'correction_id');
    const observedAt = rowText(row.observed_at, 'observed_at');
    if (!isCanonicalIso(observedAt)) throw rowInvalid('决策行 observed_at 非规范时刻');
    const rationale = safeRationale(rowText(row.rationale, 'rationale'));
    return recordOf({
      scope: rowScope,
      actorId: rowIdent(row.actor_id, 'actor_id'),
      roleId: rowIdent(row.role_id, 'role_id'),
      evidenceId: rowIdent(row.evidence_id, 'evidence_id'),
      idempotencyKey: rowIdent(row.idempotency_key, 'idempotency_key'),
      runId: rowIdent(row.run_id, 'run_id'),
      scenarioId: rowIdent(row.scenario_id, 'scenario_id'),
      target,
      knowledgeRef,
      decision: parseDecisionValue(row.decision),
      reasonCode: parseReasonCode(row.reason_code),
      rationale,
      nextRoundCheck,
      usageEvents,
      ...(correctionRaw !== undefined ? { correctionId: correctionRaw } : {}),
      ...(retractsRaw !== undefined ? { retractsEvidenceId: retractsRaw } : {}),
      observedAt,
      sourceEventId: rowIdent(row.source_event_id, 'source_event_id'),
      state,
    });
  } catch (error) {
    if (error instanceof PlatformError && error.code === EXPLICIT_DECISION_ROW_INVALID) throw error;
    throw rowInvalid(`决策行口径不符：${error instanceof Error ? error.message : String(error)}`);
  }
};

export const decodeOutboxRow = (scope: ExplicitDecisionScope, row: Record<string, unknown>): ExplicitDecisionOutboxEvent => {
  try {
    if (!isPlainRecord(row)) throw rowInvalid('出站行不是对象');
    if (row.tenant_id !== scope.tenantId || row.project_id !== scope.projectId
      || row.org_id !== scope.orgId || row.region_id !== scope.regionId) {
      throw rowInvalid('出站行作用域与查询不一致');
    }
    const outboxEventId = rowIdent(row.outbox_event_id, 'outbox_event_id');
    const evidenceId = rowIdent(row.evidence_id, 'evidence_id');
    const eventTypeRaw = rowIdent(row.event_type, 'event_type');
    if (!(EXPLICIT_DECISION_OUTBOX_EVENT_TYPES as readonly unknown[]).includes(eventTypeRaw)) {
      throw rowInvalid('出站行 event_type 非法');
    }
    const eventType = eventTypeRaw as ExplicitDecisionOutboxEventType;
    const idempotencyKey = rowIdent(row.idempotency_key, 'idempotency_key');
    const payload = rowText(row.payload, 'payload');
    const stateRaw = rowText(row.state, 'state');
    if (stateRaw !== 'PENDING' && stateRaw !== 'DELIVERED') throw rowInvalid('出站行 state 非法');
    const createdAt = rowText(row.created_at, 'created_at');
    if (!isCanonicalIso(createdAt)) throw rowInvalid('出站行 created_at 非规范时刻');
    const deliveredAt = row.delivered_at === null || row.delivered_at === undefined
      ? undefined : rowText(row.delivered_at, 'delivered_at');
    if (stateRaw === 'PENDING' && deliveredAt !== undefined) throw rowInvalid('PENDING 行不得带 delivered_at');
    if (stateRaw === 'DELIVERED' && (deliveredAt === undefined || !isCanonicalIso(deliveredAt))) {
      throw rowInvalid('DELIVERED 行缺规范 delivered_at');
    }
    if (outboxEventId.trim() === '' || evidenceId.trim() === '' || idempotencyKey.trim() === '' || payload.trim() === '') {
      throw rowInvalid('出站行关键列为空');
    }
    return {
      outboxEventId,
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      orgId: scope.orgId,
      regionId: scope.regionId,
      evidenceId,
      eventType,
      idempotencyKey,
      payload,
      state: stateRaw,
      createdAt,
      ...(deliveredAt !== undefined ? { deliveredAt } : {}),
    };
  } catch (error) {
    if (error instanceof PlatformError && error.code === EXPLICIT_DECISION_ROW_INVALID) throw error;
    throw rowInvalid(`出站行口径不符：${error instanceof Error ? error.message : String(error)}`);
  }
};
