// L7/EL-11 回归：收件箱 apply 瞬时失败不永久拒绝（原样上抛回滚、可重试），仅明确业务冲突
// 持久 REJECTED；事实与收件箱同事务；CONFIRM 无事实/内容不符只读拒绝（写调用=0），纠错恒 NOT_PROVEN。
// 纯假连接（带事务快照回滚），不连真实 PG、不起服务、不发外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFeedbackInboxDelivery } from '../src/pg/store/decision-evidence.ts';
import { recordCorrectionFact, verifyCorrectionFact, CORRECTION_FACT_CONFLICT } from '../src/pg/store/correction-facts.ts';
import {
  deliverCorrectionInbox,
  normalizeCorrectionFact,
  CorrectionDeterministicRejection,
  CORRECTION_DELIVERY_FORBIDDEN,
  CORRECTION_FACT_INVALID,
  CORRECTION_FACT_NOT_PERSISTED,
} from '../src/feedback/correction-delivery.ts';
import { inboxPayloadDigest } from '../src/feedback/feedback-inbox.ts';
import { IDEMPOTENCY_KEY_REUSED } from '../src/feedback/decision-evidence-v1.ts';

const factPayload = (overrides = {}) => ({
  schemaVersion: 'decision-evidence/v1',
  outboxMessageId: 'correx-de:retry-1',
  state: 'PENDING_DELIVERY',
  note: 'correctionId 只证明操作发生，不证明改善',
  idempotencyKey: 'idem-retry-1',
  runId: 'run-1',
  projectId: 'p1',
  target: { objectType: 'artifact', businessObjectId: 'art-1', version: 'plan-v7', revision: 2, sha256: 'a'.repeat(64) },
  scope: { edcVersion: 'edc-v1', visitId: 'V1', formId: 'AE', fieldName: 'AE_SEV', condition: '' },
  reasonCode: 'FIELD_VALUE_CORRECTED',
  evidenceDigest: 'b'.repeat(64),
  operatorRef: 'operator:qa1',
  confirmedAt: '2026-12-22T10:00:00Z',
  ...overrides,
});
const deliveryOf = (payload = factPayload(), extra = {}) => ({
  eventId: payload.outboxMessageId, idempotencyKey: payload.idempotencyKey,
  sourceService: 'platform-control', projectId: payload.projectId, payload, ...extra,
});
const servicePrincipal = { actorId: 'service:platform-control', kind: 'service', orgId: 'acme', region: 'eu' };
const registeredRun = () => ({ context: { orgId: 'acme', region: 'eu', projectId: 'p1' } });

const factRowOf = (payload, effect = 'NOT_PROVEN') => ({
  correction_message_id: payload.outboxMessageId, idempotency_key: payload.idempotencyKey,
  run_id: payload.runId, project_id: payload.projectId, target_object_type: payload.target.objectType,
  target_business_object_id: payload.target.businessObjectId, target_version: payload.target.version,
  target_revision: payload.target.revision, target_sha256: payload.target.sha256,
  scope: JSON.stringify(payload.scope), reason_code: payload.reasonCode,
  evidence_digest: payload.evidenceDigest, operator_ref: payload.operatorRef,
  confirmed_at: payload.confirmedAt, effect,
});
const inboxRowOf = (payload, overrides = {}) => ({
  event_id: payload.outboxMessageId, idempotency_key: payload.idempotencyKey,
  source_service: 'platform-control', project_id: payload.projectId,
  payload_digest: inboxPayloadDigest(payload), state: 'APPLIED', error_code: null, ...overrides,
});

/** 内存假连接：收件箱+纠错事实 SQL，transaction 支持快照回滚（模拟 PG 事务语义）。 */
const makeConn = () => {
  const inbox = [];
  const facts = [];
  const state = { executeCalls: 0, failNextAppliedUpdate: false };
  const snapshot = () => ({ inbox: inbox.map((row) => ({ ...row })), facts: facts.map((row) => ({ ...row })) });
  const restore = (snap) => { inbox.length = 0; inbox.push(...snap.inbox); facts.length = 0; facts.push(...snap.facts); };
  const conn = {
    auditRetryLimit: 0,
    query(sql, params = []) {
      if (/^SELECT event_id FROM feedback_inbox WHERE idempotency_key = \? FOR UPDATE$/.test(sql)) {
        return inbox.filter((row) => row.idempotency_key === params[0]).map((row) => ({ event_id: row.event_id }));
      }
      if (/^SELECT payload_digest, state, error_code FROM feedback_inbox WHERE event_id = \? FOR UPDATE$/.test(sql)) {
        return inbox.filter((row) => row.event_id === params[0]).map((row) => ({
          payload_digest: row.payload_digest, state: row.state, error_code: row.error_code ?? null,
        }));
      }
      if (/^SELECT \* FROM knowledge_correction_facts WHERE correction_message_id = \? OR idempotency_key = \?( FOR UPDATE)?$/.test(sql)) {
        return facts.filter((row) => row.correction_message_id === params[0] || row.idempotency_key === params[1])
          .map((row) => ({ ...row }));
      }
      throw new Error(`UNEXPECTED_QUERY:${sql}`);
    },
    execute(sql, params = []) {
      state.executeCalls += 1;
      if (/^INSERT INTO feedback_inbox\(/.test(sql)) {
        inbox.push({
          event_id: params[0], idempotency_key: params[1], source_service: params[2],
          project_id: params[3], payload_digest: params[4], state: params[5], error_code: null,
        });
        return 1;
      }
      if (/^UPDATE feedback_inbox SET state = 'APPLIED'/.test(sql)) {
        if (state.failNextAppliedUpdate) { state.failNextAppliedUpdate = false; throw new Error('TRANSIENT_WRITE_FAIL'); }
        const row = inbox.find((item) => item.event_id === params[0]);
        if (row) { row.state = 'APPLIED'; row.error_code = null; }
        return row ? 1 : 0;
      }
      if (/^UPDATE feedback_inbox SET state = 'REJECTED'/.test(sql)) {
        const row = inbox.find((item) => item.event_id === params[1]);
        if (row) { row.state = 'REJECTED'; row.error_code = params[0]; }
        return row ? 1 : 0;
      }
      if (/^INSERT INTO knowledge_correction_facts\(/.test(sql)) {
        facts.push({
          correction_message_id: params[0], idempotency_key: params[1], run_id: params[2], project_id: params[3],
          target_object_type: params[4], target_business_object_id: params[5], target_version: params[6],
          target_revision: params[7], target_sha256: params[8], scope: params[9], reason_code: params[10],
          evidence_digest: params[11], operator_ref: params[12], confirmed_at: params[13], effect: params[14],
        });
        return 1;
      }
      throw new Error(`UNEXPECTED_EXECUTE:${sql}`);
    },
    transaction(action) {
      const snap = snapshot();
      try { return action(); } catch (error) { restore(snap); throw error; }
    },
  };
  return { conn, inbox, facts, state };
};

test('L7：瞬时失败原样上抛并回滚事实+收件箱，重投可重试成功（不永久 REJECTED）', () => {
  const { conn, inbox, facts, state } = makeConn();
  const delivery = deliveryOf(factPayload());
  const applyFact = (payload) => { recordCorrectionFact(conn, normalizeCorrectionFact(payload)); };
  // 事实已写入后，收件箱 APPLIED 更新瞬时失败 → 整个事务回滚（收件箱与事实都不留行）。
  state.failNextAppliedUpdate = true;
  assert.throws(() => applyFeedbackInboxDelivery(conn, delivery, applyFact), /TRANSIENT_WRITE_FAIL/);
  assert.equal(inbox.length, 0);
  assert.equal(facts.length, 0);
  // 重投可重试成功：收件箱 APPLIED 且事实恰一行，未留 REJECTED。
  const retried = applyFeedbackInboxDelivery(conn, delivery, applyFact);
  assert.equal(retried.state, 'APPLIED');
  assert.equal(retried.applied, true);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].state, 'APPLIED');
  assert.equal(facts.length, 1);
  assert.equal(facts[0].effect, 'NOT_PROVEN');
  // apply 内瞬时异常（非业务冲突）同样原样上抛、回滚、可重试，不写 REJECTED。
  const transient = deliveryOf(factPayload({ outboxMessageId: 'correx-de:retry-2', idempotencyKey: 'idem-retry-2' }));
  assert.throws(() => applyFeedbackInboxDelivery(conn, transient, () => { throw new Error('DB_CONNECTION_RESET'); }),
    /DB_CONNECTION_RESET/);
  assert.equal(inbox.some((row) => row.event_id === 'correx-de:retry-2'), false);
  const retried2 = applyFeedbackInboxDelivery(conn, transient, applyFact);
  assert.equal(retried2.state, 'APPLIED');
  assert.equal(inbox.filter((row) => row.event_id === 'correx-de:retry-2' && row.state === 'APPLIED').length, 1);
  assert.equal(facts.length, 2);
});

test('L7：明确业务冲突持久 REJECTED 且重投不重放（CORRECTION_FACT_CONFLICT/IDEMPOTENCY_KEY_REUSED）', () => {
  const { conn, inbox, facts } = makeConn();
  const base = factPayload();
  const first = applyFeedbackInboxDelivery(conn, deliveryOf(base), (payload) => {
    recordCorrectionFact(conn, normalizeCorrectionFact(payload));
  });
  assert.equal(first.state, 'APPLIED');
  assert.equal(facts.length, 1);
  // 新 event/新键但同 correctionMessageId、异内容 → apply 内 recordCorrectionFact 抛 CORRECTION_FACT_CONFLICT → 持久 REJECTED。
  const conflicting = deliveryOf(factPayload({
    outboxMessageId: 'correx-de:retry-1', idempotencyKey: 'idem-retry-conflict', evidenceDigest: 'c'.repeat(64),
  }), { eventId: 'ev-conflict-2' });
  let conflictApplies = 0;
  const rejected = applyFeedbackInboxDelivery(conn, conflicting, (payload) => {
    conflictApplies += 1;
    recordCorrectionFact(conn, normalizeCorrectionFact(payload));
  });
  assert.equal(rejected.state, 'REJECTED');
  assert.equal(rejected.errorCode, CORRECTION_FACT_CONFLICT);
  assert.equal(inbox.find((row) => row.event_id === 'ev-conflict-2').state, 'REJECTED');
  assert.equal(inbox.find((row) => row.event_id === 'ev-conflict-2').error_code, CORRECTION_FACT_CONFLICT);
  const again = applyFeedbackInboxDelivery(conn, conflicting, () => { conflictApplies += 1; });
  assert.equal(again.state, 'REJECTED');
  assert.equal(again.errorCode, CORRECTION_FACT_CONFLICT);
  assert.equal(conflictApplies, 1);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].evidence_digest, base.evidenceDigest);
  // IDEMPOTENCY_KEY_REUSED：显式决策证据同键异内容冲突（受控类型）同样持久 REJECTED。
  const reuse = { eventId: 'ev-reuse', idempotencyKey: 'inbox-key-reuse', sourceService: 'platform-control', payload: { decision: 'ADOPTED' } };
  let reuseApplies = 0;
  const reuseRejected = applyFeedbackInboxDelivery(conn, reuse, () => {
    reuseApplies += 1;
    throw new CorrectionDeterministicRejection(IDEMPOTENCY_KEY_REUSED);
  });
  assert.equal(reuseRejected.state, 'REJECTED');
  assert.equal(reuseRejected.errorCode, IDEMPOTENCY_KEY_REUSED);
  const reuseAgain = applyFeedbackInboxDelivery(conn, reuse, () => { reuseApplies += 1; });
  assert.equal(reuseAgain.state, 'REJECTED');
  assert.equal(reuseAgain.errorCode, IDEMPOTENCY_KEY_REUSED);
  assert.equal(reuseApplies, 1);
  // 受控 CORRECTION_FACT_INVALID（抛点在无写入的校验阶段）同样持久 REJECTED。
  const invalid = { eventId: 'ev-invalid', idempotencyKey: 'inbox-key-invalid', sourceService: 'platform-control', payload: { bad: true } };
  let invalidApplies = 0;
  const invalidRejected = applyFeedbackInboxDelivery(conn, invalid, () => {
    invalidApplies += 1;
    throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  });
  assert.equal(invalidRejected.state, 'REJECTED');
  assert.equal(invalidRejected.errorCode, CORRECTION_FACT_INVALID);
  assert.equal(applyFeedbackInboxDelivery(conn, invalid, () => { invalidApplies += 1; }).state, 'REJECTED');
  assert.equal(invalidApplies, 1);
});

test('L8：同名存储错误不按 message/name 认业务冲突——原样上抛回滚，可重试不吞错', () => {
  const { conn, inbox, facts } = makeConn();
  const delivery = deliveryOf(factPayload());
  // 存储异常伪装成业务码同名 message/name/code → 非受控类型，必须上抛并回滚。
  const storageError = Object.assign(new Error('CORRECTION_FACT_CONFLICT'), {
    name: 'CorrectionDeterministicRejection',
    code: 'CORRECTION_FACT_CONFLICT',
    deterministicRejection: true,
  });
  assert.throws(() => applyFeedbackInboxDelivery(conn, delivery, () => { throw storageError; }), /CORRECTION_FACT_CONFLICT/);
  assert.equal(inbox.length, 0);
  assert.equal(facts.length, 0);
  // 同名 IDEMPOTENCY_KEY_REUSED / CORRECTION_FACT_INVALID 存储异常同样不得持久 REJECTED。
  for (const [code, tag] of [[IDEMPOTENCY_KEY_REUSED, 'reused'], [CORRECTION_FACT_INVALID, 'invalid']]) {
    const other = deliveryOf(factPayload({ outboxMessageId: `correx-de:retry-${tag}`, idempotencyKey: `idem-retry-${tag}` }));
    assert.throws(() => applyFeedbackInboxDelivery(conn, other, () => { throw new Error(code); }), new RegExp(code));
    assert.equal(inbox.some((row) => row.event_id === `correx-de:retry-${tag}`), false);
  }
  // 回滚后重投真实落账成功（仍仅一行收件箱+一行事实）。
  const retried = applyFeedbackInboxDelivery(conn, delivery, (payload) => {
    recordCorrectionFact(conn, normalizeCorrectionFact(payload));
  });
  assert.equal(retried.state, 'APPLIED');
  assert.equal(inbox.length, 1);
  assert.equal(facts.length, 1);
});

test('L8：纠错投递抛点核验——NOT_PERSISTED 与写入后 INVALID 一律回滚（不持久拒绝、不留部分写）', () => {
  const payload = factPayload();
  const delivery = deliveryOf(payload);
  // NOT_PERSISTED（未能证实落库）：apply 内抛出 → 回滚收件箱行，原样上抛。
  const missing = makeConn();
  const missingPort = {
    feedbackInboxApply: (d, apply) => applyFeedbackInboxDelivery(missing.conn, d, apply),
    recordCorrectionFact: () => undefined,
    verifyCorrectionFact: () => ({ verified: false, reason: 'MISSING' }),
  };
  assert.throws(() => deliverCorrectionInbox(missingPort, servicePrincipal, delivery, { resolveRun: registeredRun }),
    new RegExp(CORRECTION_FACT_NOT_PERSISTED));
  assert.equal(missing.inbox.length, 0);
  assert.equal(missing.facts.length, 0);
  // 写入后校验 INVALID（requireNotProven 在 recordCorrectionFact 之后抛）：已写事实与收件箱同事务回滚。
  const postWrite = makeConn();
  const postWritePort = {
    feedbackInboxApply: (d, apply) => applyFeedbackInboxDelivery(postWrite.conn, d, apply),
    recordCorrectionFact: (fact) => {
      const stored = recordCorrectionFact(postWrite.conn, fact);
      return { record: { ...stored.record, effect: 'ADOPTED' }, duplicate: stored.duplicate };
    },
    verifyCorrectionFact: () => ({ verified: false, reason: 'MISSING' }),
  };
  assert.throws(() => deliverCorrectionInbox(postWritePort, servicePrincipal, delivery, { resolveRun: registeredRun }),
    new RegExp(CORRECTION_FACT_INVALID));
  assert.equal(postWrite.inbox.length, 0);
  assert.equal(postWrite.facts.length, 0);
});

test('L7：CONFIRM 无事实/内容不符只读拒绝（写调用=0），正常确认零写入且纠错恒 NOT_PROVEN', () => {
  // 正常投递 + 重投确认：确认只读核实，写次数不增，ack 恒 NOT_PROVEN（纠错不计采纳）。
  const ok = makeConn();
  const port = {
    feedbackInboxApply: (delivery, apply) => applyFeedbackInboxDelivery(ok.conn, delivery, apply),
    recordCorrectionFact: (fact) => recordCorrectionFact(ok.conn, fact),
    verifyCorrectionFact: (fact) => verifyCorrectionFact(ok.conn, fact),
  };
  const delivery = deliveryOf(factPayload());
  const ack = deliverCorrectionInbox(port, servicePrincipal, delivery, { resolveRun: registeredRun });
  assert.deepEqual(ack, { eventId: 'correx-de:retry-1', idempotencyKey: 'idem-retry-1', accepted: true, effect: 'NOT_PROVEN' });
  assert.equal(ok.facts.length, 1);
  assert.equal(ok.facts[0].effect, 'NOT_PROVEN');
  const writesAfterFirst = ok.state.executeCalls;
  const dup = deliverCorrectionInbox(port, servicePrincipal, delivery, { resolveRun: registeredRun });
  assert.deepEqual(dup, { eventId: 'correx-de:retry-1', idempotencyKey: 'idem-retry-1', accepted: true, effect: 'NOT_PROVEN', duplicate: true });
  assert.equal(ok.state.executeCalls, writesAfterFirst);
  // CONFIRM 无事实：收件箱行 APPLIED 但事实缺失 → 连续拒，写调用=0，事实不被补写。
  const payload = factPayload();
  const missing = makeConn();
  missing.inbox.push(inboxRowOf(payload));
  const missingPort = {
    feedbackInboxApply: (d, apply) => applyFeedbackInboxDelivery(missing.conn, d, apply),
    recordCorrectionFact: (fact) => recordCorrectionFact(missing.conn, fact),
    verifyCorrectionFact: (fact) => verifyCorrectionFact(missing.conn, fact),
  };
  const missingDelivery = deliveryOf(payload);
  assert.throws(() => deliverCorrectionInbox(missingPort, servicePrincipal, missingDelivery, { resolveRun: registeredRun }),
    new RegExp(CORRECTION_FACT_NOT_PERSISTED));
  assert.throws(() => deliverCorrectionInbox(missingPort, servicePrincipal, missingDelivery, { resolveRun: registeredRun }),
    new RegExp(CORRECTION_FACT_NOT_PERSISTED));
  assert.equal(missing.state.executeCalls, 0);
  assert.equal(missing.facts.length, 0);
  assert.equal(missing.inbox[0].state, 'APPLIED');
  // CONFIRM 内容不符：事实存在但值不同 → CONTENT_MISMATCH 拒绝，写调用=0，不改既有事实。
  const mismatch = makeConn();
  mismatch.inbox.push(inboxRowOf(payload));
  const stored = factRowOf(payload);
  stored.evidence_digest = 'f'.repeat(64);
  mismatch.facts.push(stored);
  const mismatchPort = {
    feedbackInboxApply: (d, apply) => applyFeedbackInboxDelivery(mismatch.conn, d, apply),
    recordCorrectionFact: (fact) => recordCorrectionFact(mismatch.conn, fact),
    verifyCorrectionFact: (fact) => verifyCorrectionFact(mismatch.conn, fact),
  };
  assert.throws(() => deliverCorrectionInbox(mismatchPort, servicePrincipal, missingDelivery, { resolveRun: registeredRun }),
    new RegExp(CORRECTION_FACT_NOT_PERSISTED));
  assert.equal(mismatch.state.executeCalls, 0);
  assert.equal(mismatch.facts[0].evidence_digest, 'f'.repeat(64));
});

test('L10：实际入口确定性业务失败只处理一次——坏业务体/真冲突经收件箱持久 REJECTED，重投不重放', () => {
  const { conn, inbox, facts, state } = makeConn();
  const port = {
    feedbackInboxApply: (d, apply) => applyFeedbackInboxDelivery(conn, d, apply),
    recordCorrectionFact: (fact) => recordCorrectionFact(conn, fact),
    verifyCorrectionFact: (fact) => verifyCorrectionFact(conn, fact),
  };
  // 业务体字段非法（缺 reasonCode）但可信身份/scope 可证明：确定性失败进入收件箱，一次 REJECTED，不落事实。
  const badDelivery = deliveryOf(factPayload({ outboxMessageId: 'correx-de:bad-1', idempotencyKey: 'idem-bad-1', reasonCode: '' }));
  const badAck = deliverCorrectionInbox(port, servicePrincipal, badDelivery, { resolveRun: registeredRun });
  assert.deepEqual(badAck, {
    eventId: 'correx-de:bad-1', idempotencyKey: 'idem-bad-1', accepted: false, effect: 'NOT_PROVEN', errorCode: CORRECTION_FACT_INVALID,
  });
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].state, 'REJECTED');
  assert.equal(inbox[0].error_code, CORRECTION_FACT_INVALID);
  assert.equal(facts.length, 0);
  const writesAfterBad = state.executeCalls;
  assert.deepEqual(deliverCorrectionInbox(port, servicePrincipal, badDelivery, { resolveRun: registeredRun }), badAck);
  assert.equal(state.executeCalls, writesAfterBad);
  assert.equal(inbox.length, 1);
  assert.equal(facts.length, 0);
  // 真冲突：同 correctionMessageId 异内容 → recordCorrectionFact 受控抛 CORRECTION_FACT_CONFLICT，收件箱记 REJECTED 一次。
  const first = deliveryOf(factPayload({ outboxMessageId: 'correx-de:same-1', idempotencyKey: 'idem-same-1' }));
  assert.equal(deliverCorrectionInbox(port, servicePrincipal, first, { resolveRun: registeredRun }).accepted, true);
  assert.equal(facts.length, 1);
  const conflict = deliveryOf(factPayload({
    outboxMessageId: 'correx-de:same-1', idempotencyKey: 'idem-same-conflict', evidenceDigest: 'c'.repeat(64),
  }), { eventId: 'ev-same-conflict' });
  const conflictAck = deliverCorrectionInbox(port, servicePrincipal, conflict, { resolveRun: registeredRun });
  assert.deepEqual(conflictAck, {
    eventId: 'ev-same-conflict', idempotencyKey: 'idem-same-conflict', accepted: false, effect: 'NOT_PROVEN', errorCode: CORRECTION_FACT_CONFLICT,
  });
  assert.equal(inbox.find((row) => row.event_id === 'ev-same-conflict').state, 'REJECTED');
  assert.equal(facts.length, 1);
  assert.equal(facts[0].evidence_digest, 'b'.repeat(64));
  const conflictWrites = state.executeCalls;
  assert.deepEqual(deliverCorrectionInbox(port, servicePrincipal, conflict, { resolveRun: registeredRun }), conflictAck);
  assert.equal(state.executeCalls, conflictWrites);
});

test('L10：未鉴权/串租户/不可证明 scope 在事务外拒绝——不写收件箱不占幂等键', () => {
  const { conn, inbox, facts, state } = makeConn();
  const port = {
    feedbackInboxApply: (d, apply) => applyFeedbackInboxDelivery(conn, d, apply),
    recordCorrectionFact: (fact) => recordCorrectionFact(conn, fact),
    verifyCorrectionFact: (fact) => verifyCorrectionFact(conn, fact),
  };
  const delivery = deliveryOf(factPayload({ outboxMessageId: 'correx-de:unauth-1', idempotencyKey: 'idem-unauth-1' }));
  assert.throws(() => deliverCorrectionInbox(port, { actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu' }, delivery, { resolveRun: registeredRun }),
    new RegExp(CORRECTION_DELIVERY_FORBIDDEN));
  assert.throws(() => deliverCorrectionInbox(port, servicePrincipal, delivery, {
    resolveRun: () => ({ context: { orgId: 'other', region: 'eu', projectId: 'p1' } }),
  }), new RegExp(CORRECTION_DELIVERY_FORBIDDEN));
  const noProject = { ...delivery };
  delete noProject.projectId;
  assert.throws(() => deliverCorrectionInbox(port, servicePrincipal, noProject, { resolveRun: registeredRun }),
    new RegExp(CORRECTION_DELIVERY_FORBIDDEN));
  assert.throws(() => deliverCorrectionInbox(port, servicePrincipal,
    deliveryOf(factPayload({ outboxMessageId: 'correx-de:norun-1', idempotencyKey: 'idem-norun-1', runId: '' })), { resolveRun: registeredRun }),
    new RegExp(CORRECTION_DELIVERY_FORBIDDEN));
  assert.throws(() => deliverCorrectionInbox(port, servicePrincipal, delivery, { resolveRun: () => undefined }),
    new RegExp(CORRECTION_DELIVERY_FORBIDDEN));
  assert.throws(() => deliverCorrectionInbox(port, servicePrincipal, delivery, {
    resolveRun: () => ({ context: { orgId: 'acme', region: 'eu', projectId: 'p2' } }),
  }), new RegExp(CORRECTION_DELIVERY_FORBIDDEN));
  assert.equal(state.executeCalls, 0);
  assert.equal(inbox.length, 0);
  assert.equal(facts.length, 0);
  // 串项目业务体（信封/登记 p1，事实 payload projectId p2）在 apply 内 FORBIDDEN → 回滚不写收件箱/事实。
  const wrongFact = deliveryOf(factPayload({ projectId: 'p2', outboxMessageId: 'correx-de:wrong-1', idempotencyKey: 'idem-wrong-1' }), { projectId: 'p1' });
  assert.throws(() => deliverCorrectionInbox(port, servicePrincipal, wrongFact, { resolveRun: registeredRun }),
    new RegExp(CORRECTION_DELIVERY_FORBIDDEN));
  assert.equal(inbox.length, 0);
  assert.equal(facts.length, 0);
});
