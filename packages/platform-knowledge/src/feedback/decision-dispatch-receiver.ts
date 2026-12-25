/** DECOUT2：知识端原始事件受信接收与持久 ACK。
 *  仅按服务端受信服务主体 + 四域 + 出站事件ID，从固定可信 PC 原件读取端口重建交付信封；
 *  不接受调用方自报 payload/角色/信封，不接受 operator 主体。普通提交与撤回均走固定 PK 真写端，
 *  用 PK 返回 record 与可信原件逐项核对（持久域/岗位/证据ID或撤回目标ID/请求内容/PK 指纹）后，
 *  才构造符合 PC verifyExplicitDecisionReceipt 契约的最小 ACK；同键重放保留 duplicate 语义。
 *  PC 信封 contentDigest 与 PK contentFingerprint 是两套摘要，PK 随机撤回ID 与 PC 证据ID 亦不混用。 */
import { createHash } from 'node:crypto';
import {
  DECISION_EVIDENCE_SCHEMA_VERSION,
  contentFingerprint,
  validateDecisionEvidence,
  type DecisionEvidence,
  type DecisionEvidenceOptions,
} from './decision-evidence-v1.js';

export const DECISION_DISPATCH_CHANNEL = 'explicit-decision/v1';
export const DECISION_DISPATCH_EVENT_RECORDED = 'RECORDED';
export const DECISION_DISPATCH_EVENT_RETRACTED = 'RETRACTED';
export const DECISION_DISPATCH_INVALID = 'DECISION_DISPATCH_INVALID';
export const DECISION_DISPATCH_FORBIDDEN = 'DECISION_DISPATCH_FORBIDDEN';
export const DECISION_DISPATCH_MISMATCH = 'DECISION_DISPATCH_MISMATCH';

const SCOPE_FIELDS = ['tenantId', 'projectId', 'orgId', 'regionId'] as const;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

export interface DecisionDispatchScope {
  tenantId: string;
  projectId: string;
  orgId: string;
  regionId: string;
}
export interface DecisionDispatchServicePrincipal {
  kind: 'service';
  actorId: string;
  orgId: string;
  region: string;
  tenantId?: string;
}
export interface DecisionDispatchRequest {
  scope: DecisionDispatchScope;
  outboxEventId: string;
}
export interface DecisionDispatchAck {
  accepted: true;
  eventId: string;
  idempotencyKey: string;
  evidenceId: string;
  contentDigest: string;
  roleId: string;
  scope: DecisionDispatchScope;
  targetEvidenceId?: string;
  duplicate?: true;
}
export interface DecisionDispatchOriginalReader {
  getOutboxEvent(scope: DecisionDispatchScope, outboxEventId: string): unknown;
}
export interface DecisionDispatchWriteResult {
  record: DecisionEvidence;
  duplicate: boolean;
  retractsEvidenceId?: string;
}
export interface DecisionDispatchWritePort {
  submit(input: Record<string, unknown>, options: DecisionEvidenceOptions): DecisionDispatchWriteResult;
  retract(
    evidenceId: string,
    input: Record<string, unknown>,
    options: DecisionEvidenceOptions,
  ): DecisionDispatchWriteResult;
}
export interface DecisionDispatchReceiverPorts {
  originalReader: DecisionDispatchOriginalReader;
  write: DecisionDispatchWritePort;
}
export interface DecisionDispatchReceiver {
  receive(principal: unknown, request: unknown): DecisionDispatchAck;
}

function reject(code: string, detail?: string): never {
  throw new Error(detail === undefined ? code : `${code}: ${detail}`);
}
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function token(value: unknown): value is string {
  return typeof value === 'string' && TOKEN.test(value);
}
function hasExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(value);
  if (keys.length < required.length || keys.some((key) => !allowed.has(key))) return false;
  return required.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}
function digestOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function normalizeScope(input: unknown): DecisionDispatchScope {
  if (!isPlainRecord(input) || !hasExactKeys(input, SCOPE_FIELDS)) reject(DECISION_DISPATCH_INVALID, 'scope');
  const { tenantId, projectId, orgId, regionId } = input;
  if (!token(tenantId) || !token(projectId) || !token(orgId) || !token(regionId)) {
    reject(DECISION_DISPATCH_INVALID, 'scope.fields');
  }
  return { tenantId, projectId, orgId, regionId };
}
function normalizeRequest(input: unknown): { scope: DecisionDispatchScope; outboxEventId: string } {
  if (!isPlainRecord(input) || !hasExactKeys(input, ['scope', 'outboxEventId'])) {
    reject(DECISION_DISPATCH_INVALID, 'request');
  }
  if (!token(input.outboxEventId)) reject(DECISION_DISPATCH_INVALID, 'request.outboxEventId');
  return { scope: normalizeScope(input.scope), outboxEventId: input.outboxEventId };
}
function authorizeService(principal: unknown, scope: DecisionDispatchScope): void {
  if (!isPlainRecord(principal)) reject(DECISION_DISPATCH_FORBIDDEN, 'principal');
  if (!hasExactKeys(principal, ['kind', 'actorId', 'orgId'], ['region', 'regionId', 'tenantId'])) {
    reject(DECISION_DISPATCH_FORBIDDEN, 'principal.keys');
  }
  if (principal.kind !== 'service') reject(DECISION_DISPATCH_FORBIDDEN, 'principal.kind');
  if (!token(principal.actorId)) reject(DECISION_DISPATCH_FORBIDDEN, 'principal.actorId');
  if (!token(principal.orgId) || principal.orgId !== scope.orgId) reject(DECISION_DISPATCH_FORBIDDEN, 'principal.orgId');
  if (principal.region !== undefined && principal.regionId !== undefined && principal.region !== principal.regionId) {
    reject(DECISION_DISPATCH_FORBIDDEN, 'principal.region');
  }
  const region = principal.region !== undefined ? principal.region : principal.regionId;
  if (!token(region) || region !== scope.regionId) reject(DECISION_DISPATCH_FORBIDDEN, 'principal.region');
  if (principal.tenantId !== undefined && (!token(principal.tenantId) || principal.tenantId !== scope.tenantId)) {
    reject(DECISION_DISPATCH_FORBIDDEN, 'principal.tenantId');
  }
}
interface TrustedEvent {
  raw: Record<string, unknown>;
  outboxEventId: string;
  evidenceId: string;
  idempotencyKey: string;
  eventType: string;
}
interface TrustedRecord {
  raw: Record<string, unknown>;
  evidenceId: string;
  idempotencyKey: string;
  roleId: string;
  state: 'ACTIVE' | 'RETRACTED';
  retractsEvidenceId?: string;
}
function parseEvent(input: unknown, scope: DecisionDispatchScope): TrustedEvent {
  if (!isPlainRecord(input)) reject(DECISION_DISPATCH_INVALID, 'event');
  const { outboxEventId, tenantId, projectId, orgId, regionId, evidenceId, eventType, idempotencyKey } = input;
  if (!token(outboxEventId) || !token(evidenceId) || !token(idempotencyKey)
    || typeof eventType !== 'string' || eventType.length === 0 || eventType.length > 200) {
    reject(DECISION_DISPATCH_INVALID, 'event.fields');
  }
  if (tenantId !== scope.tenantId || projectId !== scope.projectId
    || orgId !== scope.orgId || regionId !== scope.regionId) reject(DECISION_DISPATCH_MISMATCH, 'event.domain');
  return { raw: input, outboxEventId, evidenceId, idempotencyKey, eventType };
}
function parseRecord(input: unknown, scope: DecisionDispatchScope): TrustedRecord {
  if (!isPlainRecord(input)) reject(DECISION_DISPATCH_INVALID, 'record');
  if (input.schemaVersion !== DECISION_EVIDENCE_SCHEMA_VERSION) reject(DECISION_DISPATCH_MISMATCH, 'record.schemaVersion');
  const { evidenceId, idempotencyKey, tenantId, projectId, orgId, regionId, roleId, state } = input;
  if (!token(evidenceId) || !token(idempotencyKey) || !token(roleId)) reject(DECISION_DISPATCH_INVALID, 'record.identity');
  if (tenantId !== scope.tenantId || projectId !== scope.projectId
    || orgId !== scope.orgId || regionId !== scope.regionId) reject(DECISION_DISPATCH_MISMATCH, 'record.domain');
  if (state !== 'ACTIVE' && state !== 'RETRACTED') reject(DECISION_DISPATCH_INVALID, 'record.state');
  if (input.retractsEvidenceId !== undefined && !token(input.retractsEvidenceId)) {
    reject(DECISION_DISPATCH_INVALID, 'record.retractsEvidenceId');
  }
  return {
    raw: input, evidenceId, idempotencyKey, roleId, state,
    ...(input.retractsEvidenceId !== undefined ? { retractsEvidenceId: input.retractsEvidenceId as string } : {}),
  };
}

function buildRecordRequest(record: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: record.schemaVersion,
    evidenceId: record.evidenceId,
    idempotencyKey: record.idempotencyKey,
    runId: record.runId,
    projectId: record.projectId,
    scenarioId: record.scenarioId,
    target: record.target,
    knowledgeRef: record.knowledgeRef,
    decision: record.decision,
    reasonCode: record.reasonCode,
    rationale: record.rationale,
    nextRoundCheck: record.nextRoundCheck,
    usageEvents: record.usageEvents,
    ...(record.correctionId !== undefined ? { correctionId: record.correctionId } : {}),
    observedAt: record.observedAt,
    sourceEventId: record.sourceEventId,
    state: record.state,
  };
}

interface BaseProjection {
  eventId: string;
  eventType: string;
  scope: DecisionDispatchScope;
  evidenceId: string;
  idempotencyKey: string;
  roleId: string;
  contentDigest: string;
  request: Record<string, unknown>;
  options: DecisionEvidenceOptions;
  expected: DecisionEvidence;
}
interface RecordProjection extends BaseProjection {
  kind: 'record';
}
interface RetractProjection extends BaseProjection {
  kind: 'retract';
  targetEvidenceId: string;
}
type Projection = RecordProjection | RetractProjection;

function projectRecord(
  scope: DecisionDispatchScope,
  outboxEventId: string,
  event: TrustedEvent,
  record: TrustedRecord,
  snapshot: Record<string, unknown>,
): RecordProjection {
  if (event.eventType !== DECISION_DISPATCH_EVENT_RECORDED) reject(DECISION_DISPATCH_MISMATCH, 'record.eventType');
  if (snapshot.retracts !== undefined) reject(DECISION_DISPATCH_MISMATCH, 'record.retracts');
  if (record.state !== 'ACTIVE' || record.retractsEvidenceId !== undefined) reject(DECISION_DISPATCH_MISMATCH, 'record.state');
  if (event.evidenceId !== record.evidenceId || event.idempotencyKey !== record.idempotencyKey) {
    reject(DECISION_DISPATCH_MISMATCH, 'event.record');
  }
  const request = buildRecordRequest(record.raw);
  const options: DecisionEvidenceOptions = {
    trustedRole: record.roleId,
    trustedProjectId: scope.projectId,
    trustedRegion: scope.regionId,
  };
  const expected = validateDecisionEvidence(request, options);
  if (expected.evidenceId !== record.evidenceId || expected.roleId !== record.roleId) {
    reject(DECISION_DISPATCH_MISMATCH, 'record.expected');
  }
  const base = {
    channel: DECISION_DISPATCH_CHANNEL,
    eventId: outboxEventId,
    eventType: event.eventType,
    scope,
    request,
    trusted: { roleId: record.roleId },
  };
  return {
    kind: 'record', eventId: outboxEventId, eventType: event.eventType, scope,
    evidenceId: record.evidenceId, idempotencyKey: record.idempotencyKey, roleId: record.roleId,
    contentDigest: digestOf(base), request, options, expected,
  };
}

function projectRetract(
  scope: DecisionDispatchScope,
  outboxEventId: string,
  event: TrustedEvent,
  record: TrustedRecord,
  snapshot: Record<string, unknown>,
): RetractProjection {
  if (event.eventType !== DECISION_DISPATCH_EVENT_RETRACTED) reject(DECISION_DISPATCH_MISMATCH, 'retract.eventType');
  if (record.state !== 'RETRACTED') reject(DECISION_DISPATCH_MISMATCH, 'retract.state');
  const targetEvidenceId = record.retractsEvidenceId;
  if (targetEvidenceId === undefined) reject(DECISION_DISPATCH_MISMATCH, 'retract.target');
  if (!isPlainRecord(snapshot.retracts)) reject(DECISION_DISPATCH_INVALID, 'retracts');
  const { record: originalInput, parentEvent: parentInput } = snapshot.retracts;
  if (!isPlainRecord(originalInput) || !isPlainRecord(parentInput)) reject(DECISION_DISPATCH_INVALID, 'retracts.shape');
  const original = parseRecord(originalInput, scope);
  const parentEvent = parseEvent(parentInput, scope);
  if (original.state !== 'ACTIVE' || original.retractsEvidenceId !== undefined) {
    reject(DECISION_DISPATCH_MISMATCH, 'retracts.originalState');
  }
  if (original.evidenceId !== targetEvidenceId) reject(DECISION_DISPATCH_MISMATCH, 'retracts.target');
  if (parentEvent.eventType !== DECISION_DISPATCH_EVENT_RECORDED
    || parentEvent.evidenceId !== targetEvidenceId
    || parentEvent.idempotencyKey !== original.idempotencyKey) {
    reject(DECISION_DISPATCH_MISMATCH, 'retracts.parentEvent');
  }
  if (event.evidenceId !== record.evidenceId || event.idempotencyKey !== record.idempotencyKey) {
    reject(DECISION_DISPATCH_MISMATCH, 'event.record');
  }
  for (const field of ['runId', 'projectId', 'scenarioId', 'decision', 'reasonCode'] as const) {
    if (record.raw[field] !== original.raw[field]) reject(DECISION_DISPATCH_MISMATCH, `retract.${field}`);
  }
  for (const field of ['target', 'knowledgeRef', 'nextRoundCheck', 'usageEvents'] as const) {
    if (JSON.stringify(record.raw[field]) !== JSON.stringify(original.raw[field])) {
      reject(DECISION_DISPATCH_MISMATCH, `retract.${field}`);
    }
  }
  const roleId = original.roleId;
  const request: Record<string, unknown> = {
    idempotencyKey: record.idempotencyKey,
    sourceEventId: record.raw.sourceEventId,
    observedAt: record.raw.observedAt,
    rationale: record.raw.rationale,
    ...(record.raw.correctionId !== undefined ? { correctionId: record.raw.correctionId } : {}),
  };
  const options: DecisionEvidenceOptions = {
    trustedRole: roleId,
    trustedProjectId: scope.projectId,
    trustedRegion: scope.regionId,
  };
  validateDecisionEvidence(buildRecordRequest(original.raw), {
    trustedRole: original.roleId,
    trustedProjectId: scope.projectId,
    trustedRegion: scope.regionId,
  });
  const correctionId = request.correctionId !== undefined ? request.correctionId : original.raw.correctionId;
  const copy: Record<string, unknown> = {
    schemaVersion: original.raw.schemaVersion,
    evidenceId: record.evidenceId,
    idempotencyKey: request.idempotencyKey,
    runId: original.raw.runId,
    projectId: original.raw.projectId,
    scenarioId: original.raw.scenarioId,
    target: original.raw.target,
    knowledgeRef: original.raw.knowledgeRef,
    decision: original.raw.decision,
    reasonCode: original.raw.reasonCode,
    rationale: request.rationale ?? original.raw.rationale,
    nextRoundCheck: original.raw.nextRoundCheck,
    usageEvents: original.raw.usageEvents,
    ...(correctionId !== undefined ? { correctionId } : {}),
    observedAt: request.observedAt,
    sourceEventId: request.sourceEventId,
    state: 'RETRACTED',
  };
  const expected = validateDecisionEvidence(copy, options);
  const base = {
    channel: DECISION_DISPATCH_CHANNEL,
    eventId: outboxEventId,
    eventType: event.eventType,
    scope,
    request,
    retract: { targetEvidenceId, retractEvidenceId: record.evidenceId },
    trusted: { roleId },
  };
  return {
    kind: 'retract', eventId: outboxEventId, eventType: event.eventType, scope,
    evidenceId: record.evidenceId, idempotencyKey: record.idempotencyKey, roleId,
    contentDigest: digestOf(base), request, options, expected, targetEvidenceId,
  };
}

function parseSnapshot(
  input: unknown,
  scope: DecisionDispatchScope,
  outboxEventId: string,
):
  | { kind: 'record'; event: TrustedEvent; record: TrustedRecord; snapshot: Record<string, unknown> }
  | { kind: 'retract'; event: TrustedEvent; record: TrustedRecord; snapshot: Record<string, unknown> } {
  if (!isPlainRecord(input)) reject(DECISION_DISPATCH_INVALID, 'snapshot');
  const event = parseEvent(input.event, scope);
  if (event.outboxEventId !== outboxEventId) reject(DECISION_DISPATCH_MISMATCH, 'event.outboxEventId');
  const record = parseRecord(input.record, scope);
  if (event.evidenceId !== record.evidenceId || event.idempotencyKey !== record.idempotencyKey) {
    reject(DECISION_DISPATCH_MISMATCH, 'event.record');
  }
  if (event.eventType === DECISION_DISPATCH_EVENT_RECORDED) {
    return { kind: 'record', event, record, snapshot: input };
  }
  if (event.eventType === DECISION_DISPATCH_EVENT_RETRACTED) {
    if (!isPlainRecord(input.retracts)) reject(DECISION_DISPATCH_INVALID, 'retracts');
    return { kind: 'retract', event, record, snapshot: input };
  }
  reject(DECISION_DISPATCH_INVALID, 'event.eventType');
}

function verifyPersistedResult(result: unknown, projection: Projection, scope: DecisionDispatchScope): boolean {
  if (!isPlainRecord(result)) reject(DECISION_DISPATCH_INVALID, 'write.result');
  if (typeof result.duplicate !== 'boolean') reject(DECISION_DISPATCH_INVALID, 'write.duplicate');
  if (!isPlainRecord(result.record)) reject(DECISION_DISPATCH_INVALID, 'write.record');
  const record = result.record as unknown as DecisionEvidence;
  if (record.projectId !== scope.projectId || record.roleId !== projection.roleId
    || record.idempotencyKey !== projection.idempotencyKey || record.state !== projection.expected.state) {
    reject(DECISION_DISPATCH_MISMATCH, 'write.fields');
  }
  if (contentFingerprint(record) !== contentFingerprint(projection.expected)) {
    reject(DECISION_DISPATCH_MISMATCH, 'write.fingerprint');
  }
  if (projection.kind === 'record') {
    if (result.retractsEvidenceId !== undefined) reject(DECISION_DISPATCH_MISMATCH, 'write.retractsEvidenceId');
    if (record.evidenceId !== projection.evidenceId) reject(DECISION_DISPATCH_MISMATCH, 'write.evidenceId');
  } else {
    if (result.retractsEvidenceId !== projection.targetEvidenceId) {
      reject(DECISION_DISPATCH_MISMATCH, 'write.retractsEvidenceId');
    }
    if (!token(record.evidenceId)) reject(DECISION_DISPATCH_MISMATCH, 'write.retractEvidenceId');
    if (record.evidenceId === projection.targetEvidenceId) reject(DECISION_DISPATCH_MISMATCH, 'write.retractEvidenceId');
  }
  return result.duplicate;
}

function buildAck(projection: Projection, duplicate: boolean): DecisionDispatchAck {
  return {
    accepted: true,
    eventId: projection.eventId,
    idempotencyKey: projection.idempotencyKey,
    evidenceId: projection.evidenceId,
    contentDigest: projection.contentDigest,
    roleId: projection.roleId,
    scope: { ...projection.scope },
    ...(projection.kind === 'retract' ? { targetEvidenceId: projection.targetEvidenceId } : {}),
    ...(duplicate ? { duplicate: true as const } : {}),
  };
}

/** 受信接收工厂：构造期固定可信原件读取端口与 PK 真写端口；调用面只收受信服务主体、四域与事件ID。 */
export function createDecisionDispatchReceiver(ports: unknown): DecisionDispatchReceiver {
  if (!isPlainRecord(ports)) reject(DECISION_DISPATCH_INVALID, 'ports');
  const reader = ports.originalReader;
  const write = ports.write;
  if (!isPlainRecord(reader) || typeof reader.getOutboxEvent !== 'function') {
    reject(DECISION_DISPATCH_INVALID, 'ports.originalReader');
  }
  if (!isPlainRecord(write) || typeof write.submit !== 'function' || typeof write.retract !== 'function') {
    reject(DECISION_DISPATCH_INVALID, 'ports.write');
  }
  const getOutboxEvent = reader.getOutboxEvent as DecisionDispatchOriginalReader['getOutboxEvent'];
  const submit = write.submit as DecisionDispatchWritePort['submit'];
  const retract = write.retract as DecisionDispatchWritePort['retract'];
  return {
    receive(principalInput: unknown, requestInput: unknown): DecisionDispatchAck {
      const { scope, outboxEventId } = normalizeRequest(requestInput);
      authorizeService(principalInput, scope);
      const snapshot = getOutboxEvent.call(reader, { ...scope }, outboxEventId);
      const parsed = parseSnapshot(snapshot, scope, outboxEventId);
      const projection = parsed.kind === 'record'
        ? projectRecord(scope, outboxEventId, parsed.event, parsed.record, parsed.snapshot)
        : projectRetract(scope, outboxEventId, parsed.event, parsed.record, parsed.snapshot);
      const result = projection.kind === 'record'
        ? submit.call(write, projection.request, projection.options)
        : retract.call(write, projection.targetEvidenceId, projection.request, projection.options);
      const duplicate = verifyPersistedResult(result, projection, scope);
      return buildAck(projection, duplicate);
    },
  };
}
