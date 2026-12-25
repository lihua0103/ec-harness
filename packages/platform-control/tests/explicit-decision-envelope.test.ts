/** DEC1C4B2A 受控信封与回执核对测试：普通/撤回投影、等待与冲突区分、错域错绑、同内容异原件、
 *  回执回显不全/未知键/仅ok/失败异常/无库端口反例；全程假端口，无数据库、无网络、不实际 ACK。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  conflict,
  invalid,
  notFound,
  EXPLICIT_DECISION_CONFLICT,
  EXPLICIT_DECISION_EVENT_RECORDED,
  EXPLICIT_DECISION_EVENT_RETRACTED,
  EXPLICIT_DECISION_NOT_FOUND,
  EXPLICIT_DECISION_SCHEMA_VERSION,
  type ExplicitDecisionOutboxEvent,
  type ExplicitDecisionRecord,
  type ExplicitDecisionScope,
} from '../src/delivery/explicit-decision-codec.js';
import {
  EXPLICIT_DECISION_PARENT_WAIT_MARKER,
  type ExplicitDecisionOutboxSnapshot,
} from '../src/delivery/explicit-decision-store.js';
import {
  createExplicitDecisionEnvelopeProjector,
  verifyExplicitDecisionReceipt,
  EXPLICIT_DECISION_ENVELOPE_CHANNEL,
  EXPLICIT_DECISION_RECEIPT_INVALID,
  EXPLICIT_DECISION_WAIT_PARENT_NOT_DELIVERED,
  type ExplicitDecisionEnvelopeReady,
} from '../src/delivery/explicit-decision-envelope.js';
import { EXPLICIT_DECISION_DELIVERY_INVALID } from '../src/delivery/explicit-decision-transport.js';

const SCOPE: ExplicitDecisionScope = { tenantId: 't-1', projectId: 'p-1', orgId: 'o-1', regionId: 'r-1' };
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const target = {
  objectType: 'field' as const,
  businessObjectId: 'bo-1',
  version: 'v1.0.0',
  revision: 2,
  sha256: SHA_A,
  formId: 'form-1',
  fieldName: 'lab-value',
};
const knowledgeRef = {
  entryId: 'entry-1',
  revision: 3,
  contentDigest: SHA_B,
  scope: 'shared' as const,
};
const nextRoundCheck = { plannedRoundId: 'round-1', criterionId: 'crit-1', status: 'PENDING' as const };
const usageEvents = [{ kind: 'RETRIEVED' as const, eventId: 'usage-1', runId: 'run-1' }];

const recordedRecord: ExplicitDecisionRecord = {
  schemaVersion: EXPLICIT_DECISION_SCHEMA_VERSION,
  evidenceId: 'evidence-original-1',
  idempotencyKey: 'idem-original-1',
  tenantId: SCOPE.tenantId,
  projectId: SCOPE.projectId,
  orgId: SCOPE.orgId,
  regionId: SCOPE.regionId,
  actorId: 'actor-7',
  roleId: 'clinical-role-a',
  runId: 'run-1',
  scenarioId: 'scenario-1',
  target,
  knowledgeRef,
  decision: 'ADOPTED',
  reasonCode: 'APPLICABLE',
  rationale: 'reason-1',
  nextRoundCheck,
  usageEvents,
  observedAt: '2026-01-01T00:00:00.000Z',
  sourceEventId: 'source-1',
  state: 'ACTIVE',
};

const recordedEvent: ExplicitDecisionOutboxEvent = {
  outboxEventId: 'outbox-1',
  tenantId: SCOPE.tenantId,
  projectId: SCOPE.projectId,
  orgId: SCOPE.orgId,
  regionId: SCOPE.regionId,
  evidenceId: 'evidence-original-1',
  eventType: EXPLICIT_DECISION_EVENT_RECORDED,
  idempotencyKey: 'idem-original-1',
  payload: JSON.stringify(recordedRecord),
  state: 'PENDING' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const retractedRecord: ExplicitDecisionRecord = {
  ...recordedRecord,
  evidenceId: 'evidence-retract-1',
  idempotencyKey: 'idem-retract-1',
  correctionId: 'corr-1',
  retractsEvidenceId: 'evidence-original-1',
  state: 'RETRACTED',
};

const retractedEvent: ExplicitDecisionOutboxEvent = {
  ...recordedEvent,
  outboxEventId: 'outbox-2',
  evidenceId: 'evidence-retract-1',
  eventType: EXPLICIT_DECISION_EVENT_RETRACTED,
  idempotencyKey: 'idem-retract-1',
  payload: JSON.stringify(retractedRecord),
};

const retractSnapshot: ExplicitDecisionOutboxSnapshot = {
  event: retractedEvent,
  record: retractedRecord,
  retracts: {
    record: recordedRecord,
    parentEvent: {
      ...recordedEvent,
      state: 'DELIVERED' as const,
      deliveredAt: '2026-01-01T01:00:00.000Z',
    },
  },
};

const fixedPort = (snapshot: ExplicitDecisionOutboxSnapshot): { getOutboxEvent: () => ExplicitDecisionOutboxSnapshot } => ({
  getOutboxEvent: () => snapshot,
});

const throwingPort = (err: unknown): { getOutboxEvent: () => never } => ({
  getOutboxEvent: () => {
    throw err;
  },
});

/** 与 store 真实等待冲突同形：EXPLICIT_DECISION_CONFLICT 码 + 结构化 explicitDecisionWait 标记。 */
const realParentWait = (parentId: string): Error => Object.assign(
  conflict(`撤回父事件未确认：${parentId}`),
  { explicitDecisionWait: EXPLICIT_DECISION_PARENT_WAIT_MARKER },
);

const rethrowOf = (err: unknown, outboxEventId: string): unknown => {
  let caught: unknown;
  try {
    createExplicitDecisionEnvelopeProjector(throwingPort(err)).project({ ...SCOPE }, outboxEventId);
  } catch (thrown) {
    caught = thrown;
  }
  return caught;
};

const projectReady = (snapshot: ExplicitDecisionOutboxSnapshot): ExplicitDecisionEnvelopeReady => {
  const projector = createExplicitDecisionEnvelopeProjector(fixedPort(snapshot));
  const projection = projector.project({ ...SCOPE }, snapshot.event.outboxEventId);
  assert.equal(projection.kind, 'ready');
  return projection as ExplicitDecisionEnvelopeReady;
};

const ackOf = (ready: ExplicitDecisionEnvelopeReady, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  accepted: true,
  eventId: ready.expectation.eventId,
  idempotencyKey: ready.expectation.idempotencyKey,
  evidenceId: ready.expectation.evidenceId,
  contentDigest: ready.expectation.contentDigest,
  roleId: ready.expectation.roleId,
  scope: { ...ready.expectation.scope },
  ...(ready.expectation.targetEvidenceId !== undefined
    ? { targetEvidenceId: ready.expectation.targetEvidenceId }
    : {}),
  ...extra,
});

test('RECORDED 快照投影封闭信封：全字段 ACTIVE、岗位取持久原件、不转发主体', () => {
  const ready = projectReady({ event: recordedEvent, record: recordedRecord });
  const envelope = ready.envelope;
  assert.equal(envelope.channel, EXPLICIT_DECISION_ENVELOPE_CHANNEL);
  assert.equal(envelope.eventId, 'outbox-1');
  assert.equal(envelope.eventType, EXPLICIT_DECISION_EVENT_RECORDED);
  assert.deepEqual(envelope.scope, SCOPE);
  assert.equal(envelope.trusted.roleId, 'clinical-role-a');
  assert.equal(envelope.retract, undefined);
  assert.deepEqual(Object.keys(envelope.request), [
    'schemaVersion', 'evidenceId', 'idempotencyKey', 'runId', 'projectId', 'scenarioId',
    'target', 'knowledgeRef', 'decision', 'reasonCode', 'rationale', 'nextRoundCheck',
    'usageEvents', 'observedAt', 'sourceEventId', 'state',
  ]);
  assert.equal(envelope.request.state, 'ACTIVE');
  assert.equal(envelope.request.evidenceId, 'evidence-original-1');
  const envelopeText = JSON.stringify(envelope);
  assert.ok(!envelopeText.includes('actorId'));
  assert.ok(!envelopeText.includes('actor-7'));
  assert.equal(ready.expectation.targetEvidenceId, undefined);
  assert.match(envelope.contentDigest, /^[a-f0-9]{64}$/);
});

test('RETRACT 快照投影撤回封闭请求与目标/新号映射，岗位取被撤原件', () => {
  const ready = projectReady(retractSnapshot);
  const envelope = ready.envelope;
  assert.equal(envelope.eventType, EXPLICIT_DECISION_EVENT_RETRACTED);
  assert.deepEqual(envelope.retract, {
    targetEvidenceId: 'evidence-original-1',
    retractEvidenceId: 'evidence-retract-1',
  });
  assert.equal(envelope.trusted.roleId, 'clinical-role-a');
  assert.deepEqual(Object.keys(envelope.request).sort(), [
    'correctionId', 'idempotencyKey', 'observedAt', 'rationale', 'sourceEventId',
  ]);
  assert.equal(envelope.request.idempotencyKey, 'idem-retract-1');
  assert.equal(envelope.request.correctionId, 'corr-1');
  assert.equal(ready.expectation.targetEvidenceId, 'evidence-original-1');
  assert.equal(ready.expectation.evidenceId, 'evidence-retract-1');
});

test('真实撤回父事件未确认（结构化等待标记 conflict）→ wait，不上抛', () => {
  const waitError = realParentWait('evidence-original-1');
  assert.equal((waitError as { code?: string }).code, EXPLICIT_DECISION_CONFLICT);
  const projector = createExplicitDecisionEnvelopeProjector(throwingPort(waitError));
  const projection = projector.project({ ...SCOPE }, 'outbox-2');
  assert.deepEqual(projection, {
    kind: 'wait',
    reason: EXPLICIT_DECISION_WAIT_PARENT_NOT_DELIVERED,
    outboxEventId: 'outbox-2',
    parentEvidenceId: 'evidence-original-1',
  });
});

test('仅文案含等待字样不判 wait：普通 Error、缺 CONFLICT 码的标记对象一律原样上抛', () => {
  const textOnly = new Error('xx 撤回父事件未确认：parent-9');
  assert.equal(rethrowOf(textOnly, 'outbox-2'), textOnly);
  const markerNoCode = Object.assign(new Error('撤回父事件未确认：parent-9'), {
    explicitDecisionWait: EXPLICIT_DECISION_PARENT_WAIT_MARKER,
  });
  assert.equal(rethrowOf(markerNoCode, 'outbox-2'), markerNoCode);
  const wrongCode = {
    code: EXPLICIT_DECISION_NOT_FOUND,
    explicitDecisionWait: EXPLICIT_DECISION_PARENT_WAIT_MARKER,
    detail: '撤回父事件未确认：parent-9',
  };
  assert.equal(rethrowOf(wrongCode, 'outbox-2'), wrongCode);
});

test('其余 conflict / notFound（含等待文案的 ID）原样上抛同一对象，不判 wait', () => {
  const boomConflict = conflict('出站事件与决策原件不一致：x');
  assert.equal(rethrowOf(boomConflict, 'outbox-1'), boomConflict);
  const boomMissing = notFound('出站事件不存在：outbox-1');
  assert.equal(rethrowOf(boomMissing, 'outbox-1'), boomMissing);
  const markedNotFound = notFound('出站事件不存在：x撤回父事件未确认：p');
  assert.equal(rethrowOf(markedNotFound, 'x撤回父事件未确认：p'), markedNotFound);
  const markedConflict = conflict('出站事件与决策原件不一致：x撤回父事件未确认：p');
  assert.equal(rethrowOf(markedConflict, 'outbox-1'), markedConflict);
});

test('真实缺件ID含等待文案：store notFound 原样上抛，不被吞成 wait', () => {
  const missingPort = {
    getOutboxEvent: (_scope: unknown, outboxEventId: string): never => {
      throw notFound(`出站事件不存在：${outboxEventId}`);
    },
  };
  const markerId = 'x撤回父事件未确认：p';
  let caught: unknown;
  try {
    createExplicitDecisionEnvelopeProjector(missingPort).project({ ...SCOPE }, markerId);
  } catch (err) {
    caught = err;
  }
  assert.equal((caught as { code?: string }).code, EXPLICIT_DECISION_NOT_FOUND);
  assert.equal((caught as { explicitDecisionWait?: unknown }).explicitDecisionWait, undefined);
  assert.ok(String(caught).includes(markerId));
});

test('无库/连接异常原样上抛，不静默、不降级为 wait', () => {
  const boom = new Error('connection refused');
  let caught: unknown;
  try {
    createExplicitDecisionEnvelopeProjector(throwingPort(boom)).project({ ...SCOPE }, 'outbox-1');
  } catch (err) {
    caught = err;
  }
  assert.equal(caught, boom);
});

test('端口形状非法：构造期即拒', () => {
  assert.throws(() => createExplicitDecisionEnvelopeProjector(undefined));
  assert.throws(() => createExplicitDecisionEnvelopeProjector(null));
  assert.throws(() => createExplicitDecisionEnvelopeProjector({}));
  assert.throws(() => createExplicitDecisionEnvelopeProjector({ getOutboxEvent: 'x' }));
});

test('封闭入参：域与事件键逐一校验，坏入参显式拒', () => {
  const projector = createExplicitDecisionEnvelopeProjector(fixedPort({ event: recordedEvent, record: recordedRecord }));
  assert.throws(() => projector.project(null, 'outbox-1'));
  assert.throws(() => projector.project({ ...SCOPE, orgId: '' }, 'outbox-1'));
  assert.throws(() => projector.project({ ...SCOPE }, ''));
  assert.throws(() => projector.project({ ...SCOPE }, 42));
});

test('错绑快照：撤回目标与被撤原件不一致 → conflict', () => {
  const corrupt: ExplicitDecisionOutboxSnapshot = {
    event: retractedEvent,
    record: { ...retractedRecord, retractsEvidenceId: 'evidence-other' },
    retracts: { record: recordedRecord, parentEvent: recordedEvent },
  };
  assert.throws(() => projectReady(corrupt));
});

test('RECORDED 快照损坏：状态非 ACTIVE 或带撤回绑定 → conflict', () => {
  assert.throws(() => projectReady({
    event: recordedEvent,
    record: { ...recordedRecord, state: 'RETRACTED' },
  }));
  assert.throws(() => projectReady({
    event: recordedEvent,
    record: { ...recordedRecord, retractsEvidenceId: 'x' },
  }));
});

test('同内容异原件：信封摘要与原件号共同区分，串号回执拒绝', () => {
  const twinRecord: ExplicitDecisionRecord = {
    ...recordedRecord,
    evidenceId: 'evidence-original-2',
  };
  const twinSnapshot: ExplicitDecisionOutboxSnapshot = {
    event: { ...recordedEvent, outboxEventId: 'outbox-3', evidenceId: 'evidence-original-2' },
    record: twinRecord,
  };
  const original = projectReady({ event: recordedEvent, record: recordedRecord });
  const twin = projectReady(twinSnapshot);
  assert.notEqual(original.envelope.contentDigest, twin.envelope.contentDigest);
  const swapped = ackOf(original);
  swapped.evidenceId = 'evidence-original-2';
  swapped.contentDigest = twin.envelope.contentDigest;
  assert.throws(() => verifyExplicitDecisionReceipt(swapped, original.expectation));
});

test('回执逐字回显通过；duplicate:true 幂等回执放行并保留标记', () => {
  const ready = projectReady(retractSnapshot);
  const verified = verifyExplicitDecisionReceipt(ackOf(ready), ready.expectation);
  assert.equal(verified.accepted, true);
  assert.equal(verified.eventId, 'outbox-2');
  assert.equal(verified.evidenceId, 'evidence-retract-1');
  assert.equal(verified.targetEvidenceId, 'evidence-original-1');
  assert.equal(verified.duplicate, undefined);
  const duplicated = verifyExplicitDecisionReceipt(ackOf(ready, { duplicate: true }), ready.expectation);
  assert.equal(duplicated.duplicate, true);
  assert.throws(() => verifyExplicitDecisionReceipt(ackOf(ready, { duplicate: 'yes' }), ready.expectation));
});

test('accepted:false 保留上游 errorCode 后缀；accepted:true 带 errorCode 拒', () => {
  const ready = projectReady({ event: recordedEvent, record: recordedRecord });
  const rejected = ackOf(ready, { accepted: false, errorCode: 'INBOX_PAYLOAD_CONFLICT' });
  let message = '';
  try {
    verifyExplicitDecisionReceipt(rejected, ready.expectation);
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  assert.equal(message, `${EXPLICIT_DECISION_RECEIPT_INVALID}:INBOX_PAYLOAD_CONFLICT`);
  assert.throws(() => verifyExplicitDecisionReceipt(ackOf(ready, { errorCode: 'X' }), ready.expectation));
});

test('回显不全 / 仅ok / 未知键 / 非对象一律显式拒', () => {
  const ready = projectReady({ event: recordedEvent, record: recordedRecord });
  const missingRole = ackOf(ready);
  delete missingRole.roleId;
  assert.throws(() => verifyExplicitDecisionReceipt(missingRole, ready.expectation));
  assert.throws(() => verifyExplicitDecisionReceipt({}, ready.expectation));
  assert.throws(() => verifyExplicitDecisionReceipt({ ok: true }, ready.expectation));
  assert.throws(() => verifyExplicitDecisionReceipt(ackOf(ready, { status: 'done' }), ready.expectation));
  assert.throws(() => verifyExplicitDecisionReceipt(null, ready.expectation));
  assert.throws(() => verifyExplicitDecisionReceipt('ack', ready.expectation));
  assert.throws(() => verifyExplicitDecisionReceipt([], ready.expectation));
});

test('错域/缺域回执拒绝；RECORD 回执夹带撤回映射拒绝', () => {
  const ready = projectReady({ event: recordedEvent, record: recordedRecord });
  const wrongOrg = ackOf(ready);
  (wrongOrg.scope as Record<string, unknown>).orgId = 'o-2';
  assert.throws(() => verifyExplicitDecisionReceipt(wrongOrg, ready.expectation));
  const missingRegion = ackOf(ready);
  delete (missingRegion.scope as Record<string, unknown>).regionId;
  assert.throws(() => verifyExplicitDecisionReceipt(missingRegion, ready.expectation));
  assert.throws(() => verifyExplicitDecisionReceipt(
    ackOf(ready, { targetEvidenceId: 'evidence-original-1' }),
    ready.expectation,
  ));
  const wrongTarget = projectReady(retractSnapshot);
  const mismatched = ackOf(wrongTarget, { targetEvidenceId: 'evidence-original-9' });
  assert.throws(() => verifyExplicitDecisionReceipt(mismatched, wrongTarget.expectation));
});

test('期望形状封闭：空期望、未知键、撤回缺目标、RECORD 带目标均拒', () => {
  const ready = projectReady({ event: recordedEvent, record: recordedRecord });
  assert.throws(() => verifyExplicitDecisionReceipt(ackOf(ready), {}));
  assert.throws(() => verifyExplicitDecisionReceipt(ackOf(ready), { ...ready.expectation, extra: 1 } as Record<string, unknown>));
  const retractReady = projectReady(retractSnapshot);
  const { targetEvidenceId: _dropped, ...retractExpectation } = retractReady.expectation;
  assert.throws(() => verifyExplicitDecisionReceipt(ackOf(retractReady), retractExpectation));
  assert.throws(() => verifyExplicitDecisionReceipt(
    ackOf(ready),
    { ...ready.expectation, targetEvidenceId: 'evidence-original-1' } as Record<string, unknown>,
  ));
});

test('只读工厂不实际 ACK：端口 acknowledgeOutbox 全程不被调用', () => {
  let ackCalls = 0;
  const port = {
    getOutboxEvent: () => retractSnapshot,
    acknowledgeOutbox: () => {
      ackCalls += 1;
    },
  };
  const projector = createExplicitDecisionEnvelopeProjector(port);
  const projection = projector.project({ ...SCOPE }, 'outbox-2');
  assert.equal(projection.kind, 'ready');
  const ready = projection as ExplicitDecisionEnvelopeReady;
  verifyExplicitDecisionReceipt(ackOf(ready), ready.expectation);
  assert.equal(ackCalls, 0);
});

test('同一快照重复投影摘要确定性一致', () => {
  const ready1 = projectReady({ event: recordedEvent, record: recordedRecord });
  const ready2 = projectReady({ event: recordedEvent, record: recordedRecord });
  assert.equal(ready1.envelope.contentDigest, ready2.envelope.contentDigest);
});

// ── DEC1C4B2AR 存量不兼容件投影识别：专用错误码、非 wait、不 ACK、错误含原 ID、撤回只核透传键 ──

test('DEC1C4B2AR 存量 RECORDED 违 token：投影显式拒（非 wait、含原ID、不 ACK）', () => {
  let ackCalls = 0;
  const badRecord: ExplicitDecisionRecord = { ...recordedRecord, evidenceId: 'ev 1', idempotencyKey: 'idem x' };
  const projector = createExplicitDecisionEnvelopeProjector({
    getOutboxEvent: () => ({
      event: { ...recordedEvent, evidenceId: 'ev 1', idempotencyKey: 'idem x', payload: JSON.stringify(badRecord) },
      record: badRecord,
    }),
    acknowledgeOutbox: () => {
      ackCalls += 1;
    },
  });
  let caught: unknown;
  try {
    projector.project({ ...SCOPE }, 'outbox-1');
  } catch (err) {
    caught = err;
  }
  assert.equal((caught as { code?: string }).code, EXPLICIT_DECISION_DELIVERY_INVALID);
  assert.match(String(caught), /ev 1/);
  assert.equal(ackCalls, 0);
});

test('DEC1C4B2AR 撤回投影只核透传键：本地撤回号违 token 放行；透传键违 token 显式拒', () => {
  const localBad: ExplicitDecisionRecord = { ...retractedRecord, evidenceId: 'ret ract-1' };
  const ready = projectReady({
    event: { ...retractedEvent, evidenceId: 'ret ract-1', payload: JSON.stringify(localBad) },
    record: localBad,
    retracts: retractSnapshot.retracts,
  });
  assert.equal(ready.envelope.retract?.retractEvidenceId, 'ret ract-1');
  assert.equal(ready.expectation.evidenceId, 'ret ract-1');
  const badKey: ExplicitDecisionRecord = { ...retractedRecord, sourceEventId: 'src x' };
  let caught: unknown;
  try {
    projectReady({
      event: { ...retractedEvent, payload: JSON.stringify(badKey) },
      record: badKey,
      retracts: retractSnapshot.retracts,
    });
  } catch (err) {
    caught = err;
  }
  assert.equal((caught as { code?: string }).code, EXPLICIT_DECISION_DELIVERY_INVALID);
});
