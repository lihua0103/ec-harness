/** DEC1C4B2A 受控信封与回执核对（PC 内部只读工厂）：把 explicit-decision outbox 持久快照投影为交付信封，
 *  并对 PK 回执做封闭核对。只读、不落库、不实际 ACK、不做网络。
 *  - 唯一事实源是 ExplicitDecisionStore.getOutboxEvent 快照（explicit-decision-store.ts:139-143、602-640，
 *    事件与原件逐字一致才返回，RETRACTED 另附被撤原件与已 DELIVERED 父事件）；绝不接受调用方自带
 *    payload/快照/记录/角色声明。
 *  - 构造期固定受信 getOutboxEvent 端口（闭包固定不可换）；调用面只接精确四域+出站事件键，岗位只取
 *    持久原件 record.roleId（撤回取 retracts.record.roleId，explicit-decision-codec.ts:139-143 受信口径），
 *    不因后续授权变化丢失；actorId 等主体字段绝不转发。
 *  - 按真实契约投影封闭请求：RECORD → PK DecisionEvidence v1 提交全字段（state 须 ACTIVE，
 *    pg/store/decision-evidence.ts:305；feedback/decision-evidence-v1.ts:386-390 必备键）；RETRACT →
 *    { idempotencyKey, sourceEventId, observedAt, rationale?, correctionId? }（pg:364）+ 被撤原件号与
 *    撤回新行号映射；受信元数据（roleId/域/摘要）与业务入参分离。
 *  - 等待与冲突区分：仅 store 结构化等待标记（explicitDecisionWait=retract-parent-not-delivered 且码为
 *    EXPLICIT_DECISION_CONFLICT）的撤回父事件未确认 → wait 可重试；缺父/缺行/错绑/损坏/无库异常及
 *    任何含等待文案的真实错误一律原样上抛，不静默不降级。
 *  - 回执封闭核对（同 learning/correction-outbox-deliver.ts:92-122 先例）：只接受 accepted===true 且事件、
 *    四域、记录与目标、原岗位、幂等键、摘要、撤回新号映射逐字回显；未知键/缺必填/仅ok/仅非空显式拒。
 *    只返回核验结果，绝不调用 acknowledgeOutbox。 */
import { createHash } from 'node:crypto';
import {
  checkedScope,
  conflict,
  exactKeys,
  EXPLICIT_DECISION_CONFLICT,
  EXPLICIT_DECISION_EVENT_RECORDED,
  EXPLICIT_DECISION_EVENT_RETRACTED,
  EXPLICIT_DECISION_SCHEMA_VERSION,
  invalid,
  isPlainRecord,
  nonEmptyText,
  SCOPE_FIELDS,
  sha256Hex,
  type ExplicitDecisionOutboxEvent,
  type ExplicitDecisionOutboxEventType,
  type ExplicitDecisionRecord,
  type ExplicitDecisionScope,
} from './explicit-decision-codec.js';
import {
  EXPLICIT_DECISION_PARENT_WAIT_MARKER,
  type ExplicitDecisionOutboxSnapshot,
} from './explicit-decision-store.js';
import { assertExplicitDecisionDelivery } from './explicit-decision-transport.js';

export const EXPLICIT_DECISION_RECEIPT_INVALID = 'EXPLICIT_DECISION_RECEIPT_INVALID';
export const EXPLICIT_DECISION_ENVELOPE_CHANNEL = 'explicit-decision/v1';
export const EXPLICIT_DECISION_WAIT_PARENT_NOT_DELIVERED = EXPLICIT_DECISION_PARENT_WAIT_MARKER;

/** 固定冲突文案（store 真实父 pending 冲突）：仅用于锚定提取展示字段 parentEvidenceId，不参与分类。 */
const RETRACT_PARENT_PENDING_MARKER = '撤回父事件未确认：';
/** 上游拒绝码后缀的字形约束（同 learning/correction-outbox-deliver.ts:23）。 */
const RECEIPT_ERROR_CODE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
/** 构造期固定的受信出站事件读口（同 ExplicitDecisionStore.getOutboxEvent 签名）。 */
export interface ExplicitDecisionOutboxEventPort {
  getOutboxEvent(scope: ExplicitDecisionScope, outboxEventId: string): ExplicitDecisionOutboxSnapshot;
}
/** 受控交付信封：业务入参（request/retract）与受信元数据（scope/trusted）分离；
 *  contentDigest 为除自身外全信封的 SHA-256，供回执逐字回显核对。 */
export interface ExplicitDecisionDeliveryEnvelope {
  channel: typeof EXPLICIT_DECISION_ENVELOPE_CHANNEL;
  eventId: string;
  eventType: ExplicitDecisionOutboxEventType;
  scope: ExplicitDecisionScope;
  request: Record<string, unknown>;
  retract?: { targetEvidenceId: string; retractEvidenceId: string };
  trusted: { roleId: string };
  contentDigest: string;
}
/** 回执期望：投递前由 ready 投影固定，交给 verifyExplicitDecisionReceipt 核对。 */
export interface ExplicitDecisionReceiptExpectation {
  eventId: string;
  eventType: ExplicitDecisionOutboxEventType;
  scope: ExplicitDecisionScope;
  evidenceId: string;
  idempotencyKey: string;
  roleId: string;
  contentDigest: string;
  targetEvidenceId?: string;
}
/** ready：信封与回执期望；wait：撤回父事件未确认（可重试，非冲突）。 */
export interface ExplicitDecisionEnvelopeReady {
  kind: 'ready';
  envelope: ExplicitDecisionDeliveryEnvelope;
  expectation: ExplicitDecisionReceiptExpectation;
}
export interface ExplicitDecisionEnvelopeWait {
  kind: 'wait';
  reason: typeof EXPLICIT_DECISION_WAIT_PARENT_NOT_DELIVERED;
  outboxEventId: string;
  parentEvidenceId?: string;
}
export type ExplicitDecisionEnvelopeProjection = ExplicitDecisionEnvelopeReady | ExplicitDecisionEnvelopeWait;
/** 核验通过的回执（只读结果；ACK 仍由调用方事务内自行执行）。 */
export interface VerifiedExplicitDecisionReceipt {
  accepted: true;
  eventId: string;
  eventType: ExplicitDecisionOutboxEventType;
  scope: ExplicitDecisionScope;
  evidenceId: string;
  idempotencyKey: string;
  roleId: string;
  contentDigest: string;
  targetEvidenceId?: string;
  duplicate?: true;
}

const RECEIPT_REQUIRED = ['accepted', 'eventId', 'idempotencyKey', 'evidenceId', 'contentDigest', 'roleId', 'scope'] as const;
const RECEIPT_OPTIONAL = ['duplicate', 'targetEvidenceId', 'errorCode'] as const;
const RECEIPT_EXPECTATION_REQUIRED = ['eventId', 'eventType', 'scope', 'evidenceId', 'idempotencyKey', 'roleId', 'contentDigest'] as const;
const RECEIPT_EXPECTATION_OPTIONAL = ['targetEvidenceId'] as const;
type EnvelopeBase = Omit<ExplicitDecisionDeliveryEnvelope, 'contentDigest'>;

const digestOf = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** 仅从 store 真实等待冲突文案锚定提取展示字段 parentEvidenceId（分类不依赖任何文案匹配）。 */
const parentEvidenceOf = (err: unknown): string | undefined => {
  const shaped = err as { detail?: unknown; message?: unknown } | undefined;
  if (shaped === undefined) return undefined;
  for (const field of [shaped.detail, shaped.message]) {
    if (typeof field !== 'string') continue;
    const text = field.startsWith(`${EXPLICIT_DECISION_CONFLICT}: `)
      ? field.slice(EXPLICIT_DECISION_CONFLICT.length + 2)
      : field;
    if (!text.startsWith(RETRACT_PARENT_PENDING_MARKER)) continue;
    const tail = text.slice(RETRACT_PARENT_PENDING_MARKER.length);
    const head = tail.split(/\s/)[0];
    if (head !== undefined && nonEmptyText(head)) return head;
  }
  return undefined;
};

/** 等待分类：仅 store 在真实父 recorded 未 DELIVERED 冲突上打的结构化标记（explicitDecisionWait +
 *  EXPLICIT_DECISION_CONFLICT 码）判 wait；不做文案子串匹配，含标记文案的 notFound/其余冲突原样上抛。 */
const retractWaitOf = (err: unknown, outboxEventId: string): ExplicitDecisionEnvelopeWait | undefined => {
  if (err === null || typeof err !== 'object') return undefined;
  const shaped = err as { explicitDecisionWait?: unknown; code?: unknown };
  if (shaped.explicitDecisionWait !== EXPLICIT_DECISION_PARENT_WAIT_MARKER) return undefined;
  if (shaped.code !== EXPLICIT_DECISION_CONFLICT) return undefined;
  const parentEvidenceId = parentEvidenceOf(err);
  return {
    kind: 'wait', reason: EXPLICIT_DECISION_WAIT_PARENT_NOT_DELIVERED, outboxEventId,
    ...(parentEvidenceId !== undefined ? { parentEvidenceId } : {}),
  };
};

const assertEventIdentity = (event: ExplicitDecisionOutboxEvent, record: ExplicitDecisionRecord): void => {
  if (event.evidenceId !== record.evidenceId || event.idempotencyKey !== record.idempotencyKey) {
    throw conflict(`出站事件与决策原件绑定不一致：${record.evidenceId}`);
  }
  if (record.schemaVersion !== EXPLICIT_DECISION_SCHEMA_VERSION) {
    throw conflict(`决策原件契约版本不符：${record.evidenceId}`);
  }
};

const recordedProjectionOf = (
  scope: ExplicitDecisionScope,
  outboxEventId: string,
  event: ExplicitDecisionOutboxEvent,
  record: ExplicitDecisionRecord,
): ExplicitDecisionEnvelopeReady => {
  if (record.state !== 'ACTIVE') throw conflict(`RECORDED 决策原件状态非 ACTIVE：${record.evidenceId}`);
  if (record.retractsEvidenceId !== undefined) throw conflict(`RECORDED 决策原件带撤回绑定：${record.evidenceId}`);
  const roleId = record.roleId;
  if (!nonEmptyText(roleId)) throw conflict(`决策原件受信岗位缺失：${record.evidenceId}`);
  const request: Record<string, unknown> = {
    schemaVersion: record.schemaVersion, evidenceId: record.evidenceId, idempotencyKey: record.idempotencyKey,
    runId: record.runId, projectId: record.projectId, scenarioId: record.scenarioId,
    target: record.target, knowledgeRef: record.knowledgeRef, decision: record.decision,
    reasonCode: record.reasonCode, rationale: record.rationale, nextRoundCheck: record.nextRoundCheck,
    usageEvents: record.usageEvents,
    ...(record.correctionId !== undefined ? { correctionId: record.correctionId } : {}),
    observedAt: record.observedAt, sourceEventId: record.sourceEventId, state: record.state,
  };
  const base: EnvelopeBase = {
    channel: EXPLICIT_DECISION_ENVELOPE_CHANNEL,
    eventId: outboxEventId,
    eventType: event.eventType,
    scope,
    request,
    trusted: { roleId },
  };
  const envelope: ExplicitDecisionDeliveryEnvelope = { ...base, contentDigest: digestOf(base) };
  return {
    kind: 'ready',
    envelope,
    expectation: {
      eventId: outboxEventId, eventType: event.eventType, scope, evidenceId: record.evidenceId,
      idempotencyKey: record.idempotencyKey, roleId, contentDigest: envelope.contentDigest,
    },
  };
};

const retractedProjectionOf = (
  scope: ExplicitDecisionScope,
  outboxEventId: string,
  event: ExplicitDecisionOutboxEvent,
  record: ExplicitDecisionRecord,
  retracts: ExplicitDecisionOutboxSnapshot['retracts'],
): ExplicitDecisionEnvelopeReady => {
  if (retracts === undefined) throw conflict(`RETRACTED 快照缺撤回引用：${record.evidenceId}`);
  if (record.state !== 'RETRACTED') throw conflict(`撤回决策原件状态非 RETRACTED：${record.evidenceId}`);
  const targetEvidenceId = record.retractsEvidenceId;
  if (targetEvidenceId === undefined) throw conflict(`撤回决策原件缺目标引用：${record.evidenceId}`);
  if (retracts.record.evidenceId !== targetEvidenceId) throw conflict(`撤回目标与被撤原件不一致：${targetEvidenceId}`);
  const parentEvent = retracts.parentEvent;
  if (parentEvent.eventType !== EXPLICIT_DECISION_EVENT_RECORDED || parentEvent.evidenceId !== targetEvidenceId) {
    throw conflict(`撤回父事件与目标不一致：${targetEvidenceId}`);
  }
  const roleId = retracts.record.roleId;
  if (!nonEmptyText(roleId)) throw conflict(`被撤原件受信岗位缺失：${targetEvidenceId}`);
  const request: Record<string, unknown> = {
    idempotencyKey: record.idempotencyKey,
    sourceEventId: record.sourceEventId,
    observedAt: record.observedAt,
    rationale: record.rationale,
    ...(record.correctionId !== undefined ? { correctionId: record.correctionId } : {}),
  };
  const base: EnvelopeBase = {
    channel: EXPLICIT_DECISION_ENVELOPE_CHANNEL,
    eventId: outboxEventId,
    eventType: event.eventType,
    scope,
    request,
    retract: { targetEvidenceId, retractEvidenceId: record.evidenceId },
    trusted: { roleId },
  };
  const envelope: ExplicitDecisionDeliveryEnvelope = { ...base, contentDigest: digestOf(base) };
  return {
    kind: 'ready',
    envelope,
    expectation: {
      eventId: outboxEventId, eventType: event.eventType, scope, evidenceId: record.evidenceId,
      idempotencyKey: record.idempotencyKey, roleId, contentDigest: envelope.contentDigest, targetEvidenceId,
    },
  };
};

const readyProjectionOf = (
  scope: ExplicitDecisionScope,
  outboxEventId: string,
  snapshot: ExplicitDecisionOutboxSnapshot,
): ExplicitDecisionEnvelopeReady => {
  const { event, record } = snapshot;
  if (event.eventType !== EXPLICIT_DECISION_EVENT_RECORDED
    && event.eventType !== EXPLICIT_DECISION_EVENT_RETRACTED) {
    throw conflict(`出站事件型别未知：${String(event.eventType)}`);
  }
  assertEventIdentity(event, record);
  // DEC1C4B2AR：存量不兼容件投影即显式拒（专用错误码、含原 ID）；非 wait（仅 store 固定冲突文案判等待）、
  // 不 ACK、不改原件；不可投递原样暴露给调用方，不静默降级。
  assertExplicitDecisionDelivery(record);
  return event.eventType === EXPLICIT_DECISION_EVENT_RECORDED
    ? recordedProjectionOf(scope, outboxEventId, event, record)
    : retractedProjectionOf(scope, outboxEventId, event, record, snapshot.retracts);
};

/** DEC1C4B2A 受控信封工厂：project 只接精确四域+出站事件键，返回 ready（信封+回执期望）或 wait
 *  （撤回父事件未确认）；其余错误原样上抛。不收任何 payload/角色/授权声明，不实际 ACK。 */
export function createExplicitDecisionEnvelopeProjector(port: unknown): {
  project(scopeInput: unknown, outboxEventIdInput: unknown): ExplicitDecisionEnvelopeProjection;
} {
  if (!isPlainRecord(port) && typeof port !== 'function') throw invalid('envelope.port');
  const candidate = (port as { getOutboxEvent?: unknown }).getOutboxEvent;
  if (typeof candidate !== 'function') throw invalid('envelope.port.getOutboxEvent');
  const getOutboxEvent = candidate as ExplicitDecisionOutboxEventPort['getOutboxEvent'];
  return {
    project(scopeInput: unknown, outboxEventIdInput: unknown): ExplicitDecisionEnvelopeProjection {
      const scope = checkedScope(scopeInput);
      if (!nonEmptyText(outboxEventIdInput)) throw invalid('envelope.outboxEventId');
      const outboxEventId = outboxEventIdInput;
      let snapshot: ExplicitDecisionOutboxSnapshot;
      try {
        snapshot = getOutboxEvent.call(port, scope, outboxEventId);
      } catch (err) {
        const wait = retractWaitOf(err, outboxEventId);
        if (wait !== undefined) return wait;
        throw err;
      }
      return readyProjectionOf(scope, outboxEventId, snapshot);
    },
  };
}

const normalizeExpectation = (expectationInput: unknown): ExplicitDecisionReceiptExpectation => {
  if (!isPlainRecord(expectationInput)) throw invalid('receipt.expectation');
  if (!exactKeys(expectationInput, RECEIPT_EXPECTATION_REQUIRED, RECEIPT_EXPECTATION_OPTIONAL)) throw invalid('receipt.expectation.keys');
  const expectation = expectationInput as unknown as ExplicitDecisionReceiptExpectation;
  if (!nonEmptyText(expectation.eventId) || !nonEmptyText(expectation.evidenceId)
    || !nonEmptyText(expectation.idempotencyKey) || !nonEmptyText(expectation.roleId)) {
    throw invalid('receipt.expectation.fields');
  }
  if (expectation.eventType !== EXPLICIT_DECISION_EVENT_RECORDED
    && expectation.eventType !== EXPLICIT_DECISION_EVENT_RETRACTED) throw invalid('receipt.expectation.eventType');
  if (!sha256Hex(expectation.contentDigest)) throw invalid('receipt.expectation.contentDigest');
  const scope = checkedScope(expectation.scope);
  const targetEvidenceId = expectation.targetEvidenceId;
  if (targetEvidenceId !== undefined && !nonEmptyText(targetEvidenceId)) throw invalid('receipt.expectation.targetEvidenceId');
  if (expectation.eventType === EXPLICIT_DECISION_EVENT_RETRACTED && targetEvidenceId === undefined) throw invalid('receipt.expectation.retract-target');
  if (expectation.eventType === EXPLICIT_DECISION_EVENT_RECORDED && targetEvidenceId !== undefined) throw invalid('receipt.expectation.record-target');
  return {
    eventId: expectation.eventId, eventType: expectation.eventType, scope, evidenceId: expectation.evidenceId,
    idempotencyKey: expectation.idempotencyKey, roleId: expectation.roleId, contentDigest: expectation.contentDigest,
    ...(targetEvidenceId !== undefined ? { targetEvidenceId } : {}),
  };
};

/** 回执封闭核对：只接受 accepted===true 且事件、四域、记录与目标、原岗位、幂等键、摘要、撤回新号
 *  映射逐字回显；未知键/缺必填/仅ok/仅非空/accepted:false（保留 errorCode 后缀）显式拒绝。
 *  只返回核验结果，不执行任何写回。 */
export function verifyExplicitDecisionReceipt(
  ackInput: unknown,
  expectationInput: unknown,
): VerifiedExplicitDecisionReceipt {
  if (!isPlainRecord(ackInput)) throw invalid('receipt');
  const expectation = normalizeExpectation(expectationInput);
  if (!exactKeys(ackInput, RECEIPT_REQUIRED, RECEIPT_OPTIONAL)) throw invalid('receipt.keys');
  if (ackInput.accepted !== true) {
    const errorCode = ackInput.errorCode;
    const suffix = typeof errorCode === 'string' && RECEIPT_ERROR_CODE_TOKEN.test(errorCode) ? `:${errorCode}` : '';
    throw new Error(`${EXPLICIT_DECISION_RECEIPT_INVALID}${suffix}`);
  }
  if (ackInput.errorCode !== undefined) throw invalid('receipt.errorCode');
  if (ackInput.eventId !== expectation.eventId) throw invalid('receipt.eventId');
  if (ackInput.idempotencyKey !== expectation.idempotencyKey) throw invalid('receipt.idempotencyKey');
  if (ackInput.evidenceId !== expectation.evidenceId) throw invalid('receipt.evidenceId');
  if (ackInput.contentDigest !== expectation.contentDigest || !sha256Hex(ackInput.contentDigest)) throw invalid('receipt.contentDigest');
  if (ackInput.roleId !== expectation.roleId) throw invalid('receipt.roleId');
  const ackScope = ackInput.scope;
  if (!isPlainRecord(ackScope) || !exactKeys(ackScope, SCOPE_FIELDS)) throw invalid('receipt.scope');
  for (const field of SCOPE_FIELDS) {
    if (ackScope[field] !== expectation.scope[field]) throw invalid('receipt.scope');
  }
  const targetEvidenceId = ackInput.targetEvidenceId;
  if (expectation.targetEvidenceId === undefined) {
    if (targetEvidenceId !== undefined) throw invalid('receipt.targetEvidenceId');
  } else if (targetEvidenceId !== expectation.targetEvidenceId) {
    throw invalid('receipt.targetEvidenceId');
  }
  const duplicate = ackInput.duplicate;
  if (duplicate !== undefined && duplicate !== true) throw invalid('receipt.duplicate');
  return {
    accepted: true, eventId: expectation.eventId, eventType: expectation.eventType, scope: expectation.scope,
    evidenceId: expectation.evidenceId, idempotencyKey: expectation.idempotencyKey, roleId: expectation.roleId,
    contentDigest: expectation.contentDigest,
    ...(expectation.targetEvidenceId !== undefined ? { targetEvidenceId: expectation.targetEvidenceId } : {}),
    ...(duplicate === true ? { duplicate: true as const } : {}),
  };
}
