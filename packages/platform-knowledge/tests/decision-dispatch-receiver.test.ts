/** DECOUT2 知识端原始事件受信接收与持久 ACK 测试：全程无库（真 submitEvidence/retractEvidence + 内存 SQL 桩）。
 *  覆盖普通/撤回真实落账与同键重放、PC 信封摘要与 PK 指纹区分、PK 随机撤回ID 与 PC 证据ID 区分、
 *  当前岗变化下已持久撤回重放、错域/错岗/错目标/错内容/缺授权/冒充 operator/自报/假 ACK/损坏快照拒绝。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  DECISION_EVIDENCE_SCHEMA_VERSION,
  contentFingerprint,
  type DecisionEvidenceOptions,
} from '../src/feedback/decision-evidence-v1.js';
import { retractEvidence, submitEvidence } from '../src/pg/store/decision-evidence.js';
import {
  createDecisionDispatchReceiver,
  DECISION_DISPATCH_EVENT_RECORDED,
  DECISION_DISPATCH_EVENT_RETRACTED,
  DECISION_DISPATCH_FORBIDDEN,
  DECISION_DISPATCH_INVALID,
  DECISION_DISPATCH_MISMATCH,
  type DecisionDispatchWriteResult,
} from '../src/feedback/decision-dispatch-receiver.js';

const TARGET_SHA = 'a'.repeat(64);
const KNOWLEDGE_SHA = 'b'.repeat(64);
const OBSERVED_AT = '2026-01-01T00:00:00.000Z';
const SCOPE = { tenantId: 't-1', projectId: 'p-1', orgId: 'o-1', regionId: 'r-1' };
const PRINCIPAL = { kind: 'service', actorId: 'svc-1', orgId: 'o-1', region: 'r-1' };
const RESOLVER = () => ({ revision: 3, contentDigest: KNOWLEDGE_SHA, scope: 'shared' as const });

const EVIDENCE_COLUMNS = [
  'schema_version', 'evidence_id', 'idempotency_key', 'run_id', 'project_id', 'scenario_id', 'role_id',
  'target_object_type', 'target_business_object_id', 'target_version', 'target_revision', 'target_sha256',
  'target_visit_id', 'target_form_id', 'target_field_name', 'knowledge_entry_id', 'knowledge_revision',
  'knowledge_content_digest', 'knowledge_scope', 'decision', 'reason_code', 'rationale',
  'next_round_planned_round_id', 'next_round_criterion_id', 'next_round_status', 'usage_events',
  'correction_id', 'retracts_evidence_id', 'observed_at', 'source_event_id', 'state', 'org_id', 'region_id',
] as const;

function makeConn() {
  const evidenceRows: Record<string, unknown>[] = [];
  const byEvidence = new Map<string, Record<string, unknown>>();
  const byKey = new Map<string, Record<string, unknown>>();
  const conn = {
    instanceOrgId: 'o-1',
    transaction<T>(fn: () => T): T {
      return fn();
    },
    query(sql: string, params: unknown[]): Record<string, unknown>[] {
      if (sql.includes('FROM knowledge_revisions')) {
        const [entryId, revision, orgId, regionId] = params as [string, number, string, string];
        return entryId === 'entry-1' && revision === 3 && orgId === 'o-1' && regionId === 'r-1'
          ? [{ digest: KNOWLEDGE_SHA, scope: 'shared' }]
          : [];
      }
      if (sql.includes('WHERE idempotency_key = ? FOR UPDATE')) {
        const row = byKey.get(params[0] as string);
        return row ? [row] : [];
      }
      if (sql.includes('WHERE evidence_id = ? FOR UPDATE')) {
        const row = byEvidence.get(params[0] as string);
        return row ? [row] : [];
      }
      if (sql.includes('WHERE evidence_id = ?')) {
        return byEvidence.has(params[0] as string) ? [{ present: 1 }] : [];
      }
      throw new Error(`UNSTUBBED_SQL: ${sql}`);
    },
    execute(sql: string, params: unknown[]): void {
      if (!sql.startsWith('INSERT INTO knowledge_decision_evidence')) throw new Error(`UNSTUBBED_SQL: ${sql}`);
      const row: Record<string, unknown> = {};
      EVIDENCE_COLUMNS.forEach((column, index) => {
        row[column] = params[index];
      });
      evidenceRows.push(row);
      byEvidence.set(row.evidence_id as string, row);
      byKey.set(row.idempotency_key as string, row);
    },
  };
  return { conn, evidenceRows };
}

interface Snapshot {
  event: Record<string, unknown>;
  record: Record<string, unknown>;
  retracts?: { record: Record<string, unknown>; parentEvent: Record<string, unknown> };
}
interface WriteCall {
  kind: 'submit' | 'retract';
  result: DecisionDispatchWriteResult;
}

function pkWritePort(conn: ReturnType<typeof makeConn>['conn'], calls: WriteCall[] = []) {
  return {
    submit(input: Record<string, unknown>, options: DecisionEvidenceOptions): DecisionDispatchWriteResult {
      const result = submitEvidence(conn, input, options, RESOLVER);
      calls.push({ kind: 'submit', result });
      return result;
    },
    retract(
      evidenceId: string,
      input: Record<string, unknown>,
      options: DecisionEvidenceOptions,
    ): DecisionDispatchWriteResult {
      const result = retractEvidence(conn, evidenceId, input, options);
      calls.push({ kind: 'retract', result });
      return result;
    },
  };
}

const BASE_RECORD: Record<string, unknown> = {
  schemaVersion: DECISION_EVIDENCE_SCHEMA_VERSION,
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
  target: {
    objectType: 'field', businessObjectId: 'bo-1', version: 'v1.0.0', revision: 2,
    sha256: TARGET_SHA, formId: 'form-1', fieldName: 'lab-value',
  },
  knowledgeRef: { entryId: 'entry-1', revision: 3, contentDigest: KNOWLEDGE_SHA, scope: 'shared' },
  decision: 'ADOPTED',
  reasonCode: 'APPLICABLE',
  rationale: 'reason-1',
  nextRoundCheck: { plannedRoundId: 'round-1', criterionId: 'crit-1', status: 'PENDING' },
  usageEvents: [{ kind: 'RETRIEVED', eventId: 'usage-1', runId: 'run-1' }],
  observedAt: OBSERVED_AT,
  sourceEventId: 'source-1',
  state: 'ACTIVE',
};

function recordedSnapshot(
  recordOverrides: Record<string, unknown> = {},
  eventOverrides: Record<string, unknown> = {},
): Snapshot {
  const record: Record<string, unknown> = { ...BASE_RECORD, ...recordOverrides };
  const event: Record<string, unknown> = {
    outboxEventId: 'outbox-1', tenantId: SCOPE.tenantId, projectId: SCOPE.projectId,
    orgId: SCOPE.orgId, regionId: SCOPE.regionId, evidenceId: record.evidenceId,
    eventType: DECISION_DISPATCH_EVENT_RECORDED, idempotencyKey: record.idempotencyKey,
    payload: JSON.stringify(record), state: 'PENDING', createdAt: OBSERVED_AT,
    ...eventOverrides,
  };
  return { event, record };
}

function retractSnapshot(
  retractOverrides: Record<string, unknown> = {},
  originalOverrides: Record<string, unknown> = {},
): Snapshot {
  const original: Record<string, unknown> = { ...BASE_RECORD, ...originalOverrides };
  const record: Record<string, unknown> = {
    ...original,
    evidenceId: 'evidence-retract-1',
    idempotencyKey: 'idem-retract-1',
    correctionId: 'corr-1',
    retractsEvidenceId: original.evidenceId,
    state: 'RETRACTED',
    ...retractOverrides,
  };
  const event: Record<string, unknown> = {
    outboxEventId: 'outbox-2', tenantId: SCOPE.tenantId, projectId: SCOPE.projectId,
    orgId: SCOPE.orgId, regionId: SCOPE.regionId, evidenceId: record.evidenceId,
    eventType: DECISION_DISPATCH_EVENT_RETRACTED, idempotencyKey: record.idempotencyKey,
    payload: JSON.stringify(record), state: 'PENDING', createdAt: OBSERVED_AT,
  };
  const parentEvent: Record<string, unknown> = {
    outboxEventId: 'outbox-1', tenantId: SCOPE.tenantId, projectId: SCOPE.projectId,
    orgId: SCOPE.orgId, regionId: SCOPE.regionId, evidenceId: original.evidenceId,
    eventType: DECISION_DISPATCH_EVENT_RECORDED, idempotencyKey: original.idempotencyKey,
    payload: JSON.stringify(original), state: 'DELIVERED', createdAt: OBSERVED_AT, deliveredAt: OBSERVED_AT,
  };
  return { event, record, retracts: { record: original, parentEvent } };
}

function pcEnvelopeBase(snapshot: Snapshot, scope: Record<string, string>): Record<string, unknown> {
  const { event, record } = snapshot;
  if (event.eventType === DECISION_DISPATCH_EVENT_RECORDED) {
    const request = {
      schemaVersion: record.schemaVersion, evidenceId: record.evidenceId, idempotencyKey: record.idempotencyKey,
      runId: record.runId, projectId: record.projectId, scenarioId: record.scenarioId,
      target: record.target, knowledgeRef: record.knowledgeRef, decision: record.decision,
      reasonCode: record.reasonCode, rationale: record.rationale, nextRoundCheck: record.nextRoundCheck,
      usageEvents: record.usageEvents,
      ...(record.correctionId !== undefined ? { correctionId: record.correctionId } : {}),
      observedAt: record.observedAt, sourceEventId: record.sourceEventId, state: record.state,
    };
    return {
      channel: 'explicit-decision/v1', eventId: event.outboxEventId, eventType: event.eventType,
      scope, request, trusted: { roleId: record.roleId },
    };
  }
  const request = {
    idempotencyKey: record.idempotencyKey, sourceEventId: record.sourceEventId,
    observedAt: record.observedAt, rationale: record.rationale,
    ...(record.correctionId !== undefined ? { correctionId: record.correctionId } : {}),
  };
  assert.ok(snapshot.retracts);
  return {
    channel: 'explicit-decision/v1', eventId: event.outboxEventId, eventType: event.eventType,
    scope, request,
    retract: { targetEvidenceId: record.retractsEvidenceId, retractEvidenceId: record.evidenceId },
    trusted: { roleId: snapshot.retracts.record.roleId },
  };
}

function pcDigest(snapshot: Snapshot, scope: Record<string, string>): string {
  return createHash('sha256').update(JSON.stringify(pcEnvelopeBase(snapshot, scope))).digest('hex');
}

function pcExpectation(snapshot: Snapshot, scope: Record<string, string>): Record<string, unknown> {
  const { event, record } = snapshot;
  const isRetract = event.eventType === DECISION_DISPATCH_EVENT_RETRACTED;
  const roleId = isRetract ? snapshot.retracts?.record.roleId : record.roleId;
  return {
    eventId: event.outboxEventId, eventType: event.eventType, scope,
    evidenceId: record.evidenceId, idempotencyKey: record.idempotencyKey,
    roleId, contentDigest: pcDigest(snapshot, scope),
    ...(isRetract ? { targetEvidenceId: record.retractsEvidenceId } : {}),
  };
}

const ACK_REQUIRED = ['accepted', 'eventId', 'idempotencyKey', 'evidenceId', 'contentDigest', 'roleId', 'scope'];

function assertAck(ackInput: unknown, snapshot: Snapshot, scope: Record<string, string>, duplicate = false): void {
  const ack = ackInput as Record<string, unknown>;
  const exp = pcExpectation(snapshot, scope);
  const keys = [
    ...ACK_REQUIRED,
    ...(exp.targetEvidenceId !== undefined ? ['targetEvidenceId'] : []),
    ...(duplicate ? ['duplicate'] : []),
  ].sort();
  assert.deepEqual(Object.keys(ack).sort(), keys);
  assert.equal(ack.accepted, true);
  assert.equal(ack.eventId, exp.eventId);
  assert.equal(ack.idempotencyKey, exp.idempotencyKey);
  assert.equal(ack.evidenceId, exp.evidenceId);
  assert.equal(ack.contentDigest, exp.contentDigest);
  assert.equal(ack.roleId, exp.roleId);
  assert.deepEqual(ack.scope, scope);
  if (exp.targetEvidenceId !== undefined) assert.equal(ack.targetEvidenceId, exp.targetEvidenceId);
  else assert.equal('targetEvidenceId' in ack, false);
  if (duplicate) assert.equal(ack.duplicate, true);
  else assert.equal('duplicate' in ack, false);
}

function receiverWith(getSnapshot: () => unknown, write: unknown) {
  return createDecisionDispatchReceiver({
    originalReader: { getOutboxEvent: () => getSnapshot() },
    write,
  });
}

test('RECORDED 首写持久落账并返回 PC verify 最小 ACK（信封摘要≠PK指纹）', () => {
  const { conn, evidenceRows } = makeConn();
  const snapshot = recordedSnapshot();
  const calls: WriteCall[] = [];
  const receiver = receiverWith(() => snapshot, pkWritePort(conn, calls));
  const ack = receiver.receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' });
  assertAck(ack, snapshot, SCOPE);
  assert.equal(evidenceRows.length, 1);
  const row = evidenceRows[0];
  assert.equal(row.evidence_id, 'evidence-original-1');
  assert.equal(row.role_id, 'clinical-role-a');
  assert.equal(row.org_id, 'o-1');
  assert.equal(row.region_id, 'r-1');
  assert.equal(row.state, 'ACTIVE');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].result.duplicate, false);
  assert.notEqual(ack.contentDigest, contentFingerprint(calls[0].result.record));
  assert.equal(ack.contentDigest, pcDigest(snapshot, SCOPE));
});

test('RECORDED 同键重放保留 duplicate 语义且不重复落账', () => {
  const { conn, evidenceRows } = makeConn();
  const snapshot = recordedSnapshot();
  const calls: WriteCall[] = [];
  const receiver = receiverWith(() => snapshot, pkWritePort(conn, calls));
  const first = receiver.receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' });
  const second = receiver.receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' });
  assertAck(first, snapshot, SCOPE);
  assertAck(second, snapshot, SCOPE, true);
  assert.equal(evidenceRows.length, 1);
  assert.equal(calls[1].result.duplicate, true);
});

test('RETRACT 首写：ACK 回显 PC 证据ID，PK 随机撤回ID 仅持久绑定目标', () => {
  const { conn, evidenceRows } = makeConn();
  let current: Snapshot = recordedSnapshot();
  const calls: WriteCall[] = [];
  const receiver = receiverWith(() => current, pkWritePort(conn, calls));
  receiver.receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' });
  current = retractSnapshot();
  const ack = receiver.receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-2' });
  assertAck(ack, current, SCOPE);
  assert.equal(evidenceRows.length, 2);
  const retractRow = evidenceRows.find((row) => row.idempotency_key === 'idem-retract-1');
  assert.ok(retractRow);
  assert.equal(retractRow.retracts_evidence_id, 'evidence-original-1');
  assert.equal(retractRow.state, 'RETRACTED');
  assert.notEqual(retractRow.evidence_id, 'evidence-retract-1');
  assert.match(String(retractRow.evidence_id), /^[0-9a-f-]{36}$/);
  const result = calls[1].result;
  assert.equal(result.duplicate, false);
  assert.equal(result.retractsEvidenceId, 'evidence-original-1');
  assert.notEqual(result.record.evidenceId, 'evidence-retract-1');
  const ackRecord = ack as unknown as Record<string, unknown>;
  assert.equal(ackRecord.evidenceId, 'evidence-retract-1');
  assert.equal(ackRecord.targetEvidenceId, 'evidence-original-1');
  assert.notEqual(ackRecord.contentDigest, contentFingerprint(result.record));
});

test('RETRACT 重放 duplicate 且当前岗变化不丢失已持久撤回', () => {
  const { conn, evidenceRows } = makeConn();
  let current: Snapshot = recordedSnapshot();
  const calls: WriteCall[] = [];
  const receiver = receiverWith(() => current, pkWritePort(conn, calls));
  receiver.receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' });
  current = retractSnapshot();
  const first = receiver.receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-2' });
  const firstRow = evidenceRows.find((row) => row.idempotency_key === 'idem-retract-1');
  assert.ok(firstRow);
  current = retractSnapshot({ roleId: 'clinical-role-b' });
  const replay = receiver.receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-2' });
  assertAck(first, retractSnapshot(), SCOPE);
  assertAck(replay, current, SCOPE, true);
  assert.equal(evidenceRows.length, 2);
  assert.equal(evidenceRows.find((row) => row.idempotency_key === 'idem-retract-1')?.evidence_id, firstRow.evidence_id);
  assert.equal(calls[1].result.duplicate, false);
  assert.equal(calls[2].result.duplicate, true);
  assert.equal(calls[2].result.record.roleId, 'clinical-role-a');
});

test('错域原件直接拒，不调用写端', () => {
  let writes = 0;
  const write = {
    submit: () => { writes += 1; throw new Error('no'); },
    retract: () => { writes += 1; throw new Error('no'); },
  };
  const badEvent = recordedSnapshot({}, { orgId: 'o-2' });
  assert.throws(
    () => receiverWith(() => badEvent, write).receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' }),
    new RegExp(DECISION_DISPATCH_MISMATCH),
  );
  const badRecord = recordedSnapshot({ regionId: 'r-2' });
  assert.throws(
    () => receiverWith(() => badRecord, write).receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' }),
    new RegExp(DECISION_DISPATCH_MISMATCH),
  );
  assert.equal(writes, 0);
});

test('跨域重放被 PK 域绑定拒绝，不返回 ACK', () => {
  const { conn, evidenceRows } = makeConn();
  let current: Snapshot = recordedSnapshot();
  const receiver = receiverWith(() => current, pkWritePort(conn));
  receiver.receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' });
  const scope2 = { ...SCOPE, regionId: 'r-2' };
  current = recordedSnapshot({ regionId: 'r-2' }, { regionId: 'r-2' });
  assert.throws(() => receiver.receive({ ...PRINCIPAL, region: 'r-2' }, { scope: scope2, outboxEventId: 'outbox-1' }));
  assert.equal(evidenceRows.length, 1);
});

test('错岗：撤回可信岗取被撤原件，与 PK 持久原件不符拒绝', () => {
  const { conn, evidenceRows } = makeConn();
  let current: Snapshot = recordedSnapshot();
  const receiver = receiverWith(() => current, pkWritePort(conn));
  receiver.receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' });
  current = retractSnapshot({}, { roleId: 'clinical-role-b' });
  assert.throws(() => receiver.receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-2' }));
  assert.equal(evidenceRows.length, 1);
});

test('错目标：撤回目标/被撤原件/父事件不一致直接拒；目标不存在由 PK 拒', () => {
  let writes = 0;
  const write = {
    submit: () => { writes += 1; throw new Error('no'); },
    retract: () => { writes += 1; throw new Error('no'); },
  };
  const wrongTarget = retractSnapshot({ retractsEvidenceId: 'evidence-other' });
  assert.throws(
    () => receiverWith(() => wrongTarget, write).receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-2' }),
    new RegExp(DECISION_DISPATCH_MISMATCH),
  );
  const wrongParent = retractSnapshot();
  assert.ok(wrongParent.retracts);
  wrongParent.retracts.parentEvent.evidenceId = 'evidence-other';
  assert.throws(
    () => receiverWith(() => wrongParent, write).receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-2' }),
    new RegExp(DECISION_DISPATCH_MISMATCH),
  );
  assert.equal(writes, 0);
  const { conn, evidenceRows } = makeConn();
  const missingTarget = retractSnapshot({}, { evidenceId: 'evidence-missing' });
  assert.throws(() => receiverWith(() => missingTarget, pkWritePort(conn))
    .receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-2' }));
  assert.equal(evidenceRows.length, 0);
});

test('写端返回与可信原件不一致或仅 ok/duplicate/NextRoundReceipt 一律拒，不返回 ACK', () => {
  const { conn } = makeConn();
  const snapshot = recordedSnapshot();
  const real = pkWritePort(conn);
  const tampered = {
    submit(input: Record<string, unknown>, options: DecisionEvidenceOptions): DecisionDispatchWriteResult {
      const result = real.submit(input, options);
      return { ...result, record: { ...result.record, rationale: 'tampered' } };
    },
    retract: real.retract,
  };
  assert.throws(
    () => receiverWith(() => snapshot, tampered).receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' }),
    new RegExp(DECISION_DISPATCH_MISMATCH),
  );
  const fakeOk = { submit: () => ({ ok: true }), retract: () => ({ ok: true }) };
  assert.throws(
    () => receiverWith(() => snapshot, fakeOk).receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' }),
    new RegExp(DECISION_DISPATCH_INVALID),
  );
  const nextRoundReceipt = {
    submit: () => ({
      evidenceId: 'evidence-original-1', plannedRoundId: 'round-1', criterionId: 'crit-1',
      outcome: 'IMPROVED', receiptId: 'receipt-1', observedAt: OBSERVED_AT,
    }),
    retract: () => ({}),
  };
  assert.throws(
    () => receiverWith(() => snapshot, nextRoundReceipt)
      .receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' }),
    new RegExp(DECISION_DISPATCH_INVALID),
  );
  const dupTampered = {
    submit(input: Record<string, unknown>, options: DecisionEvidenceOptions): DecisionDispatchWriteResult {
      const result = real.submit(input, options);
      return { record: { ...result.record, rationale: 'tampered-dup' }, duplicate: true };
    },
    retract: real.retract,
  };
  assert.throws(
    () => receiverWith(() => snapshot, dupTampered)
      .receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' }),
    new RegExp(DECISION_DISPATCH_MISMATCH),
  );
});

test('缺授权/冒充 operator/域不符拒绝且不读原件不写；请求自报额外键拒绝', () => {
  let reads = 0;
  let writes = 0;
  const reader = { getOutboxEvent: () => { reads += 1; return recordedSnapshot(); } };
  const write = {
    submit: () => { writes += 1; throw new Error('no'); },
    retract: () => { writes += 1; throw new Error('no'); },
  };
  const receiver = createDecisionDispatchReceiver({ originalReader: reader, write });
  const req = { scope: { ...SCOPE }, outboxEventId: 'outbox-1' };
  const forbidden = new RegExp(DECISION_DISPATCH_FORBIDDEN);
  assert.throws(() => receiver.receive(undefined, req), forbidden);
  assert.throws(() => receiver.receive({ ...PRINCIPAL, kind: 'operator' }, req), forbidden);
  assert.throws(() => receiver.receive({ ...PRINCIPAL, actorId: '' }, req), forbidden);
  assert.throws(() => receiver.receive({ ...PRINCIPAL, orgId: 'o-2' }, req), forbidden);
  assert.throws(() => receiver.receive({ ...PRINCIPAL, region: 'r-2' }, req), forbidden);
  assert.throws(() => receiver.receive({ ...PRINCIPAL, tenantId: 't-2' }, req), forbidden);
  assert.throws(() => receiver.receive({ ...PRINCIPAL, region: 'r-1', regionId: 'r-2' }, req), forbidden);
  assert.equal(reads, 0);
  assert.equal(writes, 0);
  const invalid = new RegExp(DECISION_DISPATCH_INVALID);
  assert.throws(() => receiver.receive(PRINCIPAL, { ...req, payload: '{}' }), invalid);
  assert.throws(() => receiver.receive(PRINCIPAL, { ...req, roleId: 'clinical-role-a' }), invalid);
  assert.throws(() => receiver.receive(PRINCIPAL, { ...req, trusted: { roleId: 'x' } }), invalid);
  assert.throws(() => receiver.receive(PRINCIPAL, { ...req, envelope: {} }), invalid);
  assert.throws(() => receiver.receive(PRINCIPAL, { scope: { ...SCOPE, extra: 'x' }, outboxEventId: 'outbox-1' }), invalid);
  assert.throws(() => receiver.receive(PRINCIPAL, {
    scope: { tenantId: 't-1', projectId: 'p-1', orgId: 'o-1' }, outboxEventId: 'outbox-1',
  }), invalid);
  assert.throws(() => receiver.receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: '' }), invalid);
  assert.equal(reads, 0);
});

test('快照契约损坏显式拒，不调用写端', () => {
  let writes = 0;
  const write = {
    submit: () => { writes += 1; throw new Error('no'); },
    retract: () => { writes += 1; throw new Error('no'); },
  };
  const mismatch = new RegExp(DECISION_DISPATCH_MISMATCH);
  const invalid = new RegExp(DECISION_DISPATCH_INVALID);
  const badSchema = recordedSnapshot({ schemaVersion: 'wrong' });
  assert.throws(() => receiverWith(() => badSchema, write)
    .receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' }), mismatch);
  const badBind = recordedSnapshot({}, { evidenceId: 'evidence-other' });
  assert.throws(() => receiverWith(() => badBind, write)
    .receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' }), mismatch);
  const badType = recordedSnapshot({}, { eventType: 'UNKNOWN' });
  assert.throws(() => receiverWith(() => badType, write)
    .receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' }), invalid);
  const badState = recordedSnapshot({ state: 'RETRACTED' });
  assert.throws(() => receiverWith(() => badState, write)
    .receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' }), mismatch);
  const recordWithRetracts = recordedSnapshot();
  recordWithRetracts.retracts = { record: BASE_RECORD, parentEvent: BASE_RECORD };
  assert.throws(() => receiverWith(() => recordWithRetracts, write)
    .receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' }), mismatch);
  const noRetracts = retractSnapshot();
  delete (noRetracts as Record<string, unknown>).retracts;
  assert.throws(() => receiverWith(() => noRetracts, write)
    .receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-2' }), invalid);
  const retractActive = retractSnapshot({ state: 'ACTIVE' });
  assert.throws(() => receiverWith(() => retractActive, write)
    .receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-2' }), mismatch);
  const retractRunMismatch = retractSnapshot({ runId: 'run-2' });
  assert.throws(() => receiverWith(() => retractRunMismatch, write)
    .receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-2' }), mismatch);
  const badRole = recordedSnapshot({ roleId: '' });
  assert.throws(() => receiverWith(() => badRole, write)
    .receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' }), invalid);
  const badEventId = recordedSnapshot();
  badEventId.event.outboxEventId = 'outbox-9';
  assert.throws(() => receiverWith(() => badEventId, write)
    .receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' }), mismatch);
  assert.equal(writes, 0);
});

test('服务主体支持 regionId 别名且 tenantId 匹配四域', () => {
  const { conn } = makeConn();
  const snapshot = recordedSnapshot();
  const receiver = receiverWith(() => snapshot, pkWritePort(conn));
  const ack = receiver.receive(
    { kind: 'service', actorId: 'svc-1', tenantId: 't-1', orgId: 'o-1', regionId: 'r-1' },
    { scope: { ...SCOPE }, outboxEventId: 'outbox-1' },
  );
  assertAck(ack, snapshot, SCOPE);
});

test('工厂端口形状非法构造期拒；读原件异常原样上抛', () => {
  const invalid = new RegExp(DECISION_DISPATCH_INVALID);
  assert.throws(() => createDecisionDispatchReceiver(undefined), invalid);
  assert.throws(() => createDecisionDispatchReceiver({}), invalid);
  assert.throws(() => createDecisionDispatchReceiver({
    originalReader: {}, write: { submit: () => ({}), retract: () => ({}) },
  }), invalid);
  assert.throws(() => createDecisionDispatchReceiver({
    originalReader: { getOutboxEvent: () => ({}) }, write: {},
  }), invalid);
  const boom = new Error('connection refused');
  let writes = 0;
  const receiver = createDecisionDispatchReceiver({
    originalReader: { getOutboxEvent: () => { throw boom; } },
    write: {
      submit: () => { writes += 1; throw new Error('no'); },
      retract: () => { writes += 1; throw new Error('no'); },
    },
  });
  assert.throws(
    () => receiver.receive(PRINCIPAL, { scope: { ...SCOPE }, outboxEventId: 'outbox-1' }),
    (err) => err === boom,
  );
  assert.equal(writes, 0);
});
