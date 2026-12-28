// L1/EL-09+EL-11 自检：PC 纠错 outbox → 真实收件箱 + 纠错事实耐久落账（只有事实，
// effect 恒 NOT_PROVEN，不伪造采纳/拒绝或决策回执）与显式决策证据提交（服务端角色/
// 项目/区域一律取自已认证作用域与权威 Run 登记，缺权威来源拒采 body）。
// 纯函数级：不起真实服务、不读库、不发外网、不连 PG；端口用注入假件。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CORRECTION_DELIVERY_FORBIDDEN,
  CORRECTION_DELIVERY_UNWIRED,
  CORRECTION_FACT_INVALID,
  CORRECTION_FACT_NOT_PERSISTED,
  DECISION_EVIDENCE_FORBIDDEN,
  deliverCorrectionInbox,
  parseCorrectionFact,
  submitExplicitDecisionEvidence,
} from '../src/feedback/correction-delivery.ts';
import { INBOX_PAYLOAD_CONFLICT } from '../src/feedback/feedback-inbox.ts';
import { createDecisionEvidenceLedger } from '../src/feedback/decision-evidence-v1.ts';

const factPayload = {
  schemaVersion: 'decision-evidence/v1',
  outboxMessageId: 'correx-de:corr-1',
  state: 'PENDING_DELIVERY',
  note: 'correctionId 只证明操作发生，不证明改善',
  idempotencyKey: 'idem-1',
  runId: 'run-1',
  projectId: 'p1',
  target: { objectType: 'artifact', businessObjectId: 'art-1', version: 'plan-v7', revision: 2, sha256: 'a'.repeat(64) },
  scope: { edcVersion: 'edc-v1', visitId: 'V1', formId: 'AE', fieldName: 'AE_SEV', condition: '' },
  reasonCode: 'FIELD_VALUE_CORRECTED',
  evidenceDigest: 'b'.repeat(64),
  operatorRef: 'operator:qa1',
  confirmedAt: '2026-12-22T10:00:00Z',
};
const delivery = { eventId: 'ev-1', idempotencyKey: 'idem-1', sourceService: 'platform-control', projectId: 'p1', payload: factPayload };
const servicePrincipal = { actorId: 'service:platform-control', kind: 'service', orgId: 'acme', region: 'eu' };
const registeredRun = () => ({ context: { orgId: 'acme', region: 'eu', projectId: 'p1' } });

/** 假端口：inbox 事务内真实回调 apply（除非 fakeNoApply），事实落账可计数。 */
const portOf = ({ inboxResult, callApply = true, facts = [] } = {}) => ({
  feedbackInboxApply: (_delivery, apply) => {
    if (callApply) apply(factPayload);
    return inboxResult ?? { eventId: 'ev-1', idempotencyKey: 'idem-1', duplicate: false, applied: true, state: 'APPLIED' };
  },
  recordCorrectionFact: (fact) => { facts.push(fact); return fact; },
  ...({}),
});
const inboxRejected = { eventId: 'ev-1', idempotencyKey: 'idem-1', duplicate: false, applied: false, state: 'REJECTED', errorCode: INBOX_PAYLOAD_CONFLICT };
const inboxDuplicate = { eventId: 'ev-1', idempotencyKey: 'idem-1', duplicate: true, applied: true, state: 'APPLIED' };

test('L1：正常投递——事实耐久落账，ack accepted+NOT_PROVEN，事实无决定/知识引用字段', () => {
  const facts = [];
  const ack = deliverCorrectionInbox(portOf({ facts }), servicePrincipal, delivery, { resolveRun: registeredRun });
  assert.deepEqual(ack, { eventId: 'ev-1', idempotencyKey: 'idem-1', accepted: true, effect: 'NOT_PROVEN' });
  assert.equal(facts.length, 1);
  assert.deepEqual(facts[0], {
    correctionMessageId: 'correx-de:corr-1', idempotencyKey: 'idem-1', runId: 'run-1', projectId: 'p1',
    target: factPayload.target, scope: factPayload.scope, reasonCode: factPayload.reasonCode,
    evidenceDigest: factPayload.evidenceDigest, operatorRef: factPayload.operatorRef,
    confirmedAt: factPayload.confirmedAt, effect: 'NOT_PROVEN',
  });
  assert.ok(!('decision' in facts[0]) && !('knowledgeRef' in facts[0]) && !('usageEvents' in facts[0]));
});

test('L1：未装配拒——端口缺失/事实持久层缺失/run 登记缺一律 CORRECTION_DELIVERY_UNWIRED', () => {
  assert.throws(() => deliverCorrectionInbox(undefined, servicePrincipal, delivery, { resolveRun: registeredRun }), new RegExp(CORRECTION_DELIVERY_UNWIRED));
  const noFactPort = { feedbackInboxApply: () => inboxDuplicate, recordCorrectionFact: undefined };
  assert.throws(() => deliverCorrectionInbox(noFactPort, servicePrincipal, delivery, { resolveRun: registeredRun }), new RegExp(CORRECTION_DELIVERY_UNWIRED));
  assert.throws(() => deliverCorrectionInbox(portOf(), servicePrincipal, delivery, {}), new RegExp(CORRECTION_DELIVERY_UNWIRED));
});

test('L1：错租户/错项目/错 run/错主体一律 FORBIDDEN，不落账不冒关联', () => {
  const facts = [];
  const foreignRun = () => ({ context: { orgId: 'other', region: 'eu', projectId: 'p1' } });
  assert.throws(() => deliverCorrectionInbox(portOf({ facts }), servicePrincipal, delivery, { resolveRun: foreignRun }), new RegExp(CORRECTION_DELIVERY_FORBIDDEN));
  assert.throws(() => deliverCorrectionInbox(portOf({ facts }), servicePrincipal, delivery, { resolveRun: () => undefined }), new RegExp(CORRECTION_DELIVERY_FORBIDDEN));
  const wrongProject = { ...delivery, projectId: 'p2' };
  assert.throws(() => deliverCorrectionInbox(portOf({ facts }), servicePrincipal, wrongProject, { resolveRun: registeredRun }), new RegExp(CORRECTION_DELIVERY_FORBIDDEN));
  const operator = { actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu' };
  assert.throws(() => deliverCorrectionInbox(portOf({ facts }), operator, delivery, { resolveRun: registeredRun }), new RegExp(CORRECTION_DELIVERY_FORBIDDEN));
  assert.equal(facts.length, 0);
});

test('L1/L5：同键异内容拒绝与重投只确认——确认只读核实（写调用=0），拒绝码透传', () => {
  const ack = deliverCorrectionInbox(portOf({ inboxResult: inboxRejected }), servicePrincipal, delivery, { resolveRun: registeredRun });
  assert.deepEqual(ack, { eventId: 'ev-1', idempotencyKey: 'idem-1', accepted: false, effect: 'NOT_PROVEN', errorCode: INBOX_PAYLOAD_CONFLICT });
  const writes = [];
  const reads = [];
  // L5：重复确认只经只读 verifyCorrectionFact 核实事实存在且一致；recordCorrectionFact 写调用必须为 0。
  const verifyPort = {
    feedbackInboxApply: () => inboxDuplicate,
    recordCorrectionFact: (fact) => { writes.push(fact); return { record: fact, duplicate: true }; },
    verifyCorrectionFact: (fact) => { reads.push(fact); return { verified: true, record: fact }; },
  };
  const dup = deliverCorrectionInbox(verifyPort, servicePrincipal, delivery, { resolveRun: registeredRun });
  assert.deepEqual(dup, { eventId: 'ev-1', idempotencyKey: 'idem-1', accepted: true, effect: 'NOT_PROVEN', duplicate: true });
  assert.equal(writes.length, 0);
  assert.equal(reads.length, 1);
});

test('L4/L5：重复 inbox 记录但事实不存在——只读核实 verified:false 连续两次都拒绝，绝不写回修补', () => {
  const writes = [];
  // 收件箱行已 APPLIED（重投不回调 apply），只读核实缺行（MISSING）→ 拒绝确认，写调用=0。
  const missingFact = {
    feedbackInboxApply: () => inboxDuplicate,
    recordCorrectionFact: (fact) => { writes.push(fact); return { record: fact, duplicate: false }; },
    verifyCorrectionFact: () => ({ verified: false, reason: 'MISSING' }),
  };
  assert.throws(() => deliverCorrectionInbox(missingFact, servicePrincipal, delivery, { resolveRun: registeredRun }), new RegExp(CORRECTION_FACT_NOT_PERSISTED));
  // 连续重试仍拒绝（无自动修补审计：写调用始终为 0，事实不会被补回）。
  assert.throws(() => deliverCorrectionInbox(missingFact, servicePrincipal, delivery, { resolveRun: registeredRun }), new RegExp(CORRECTION_FACT_NOT_PERSISTED));
  assert.equal(writes.length, 0);
  // 缺只读核实能力（未装配）→ CORRECTION_DELIVERY_UNWIRED，仍不回退写入。
  const noVerify = {
    feedbackInboxApply: () => inboxDuplicate,
    recordCorrectionFact: (fact) => { writes.push(fact); return { record: fact, duplicate: true }; },
  };
  assert.throws(() => deliverCorrectionInbox(noVerify, servicePrincipal, delivery, { resolveRun: registeredRun }), new RegExp(CORRECTION_DELIVERY_UNWIRED));
  assert.equal(writes.length, 0);
  // 内容不符（CONTENT_MISMATCH）→ 拒绝；核实记录带非 NOT_PROVEN effect → 拒绝（纠错不意味着已采用）。
  const mismatch = {
    feedbackInboxApply: () => inboxDuplicate,
    recordCorrectionFact: () => { writes.push(1); return undefined; },
    verifyCorrectionFact: () => ({ verified: false, reason: 'CONTENT_MISMATCH' }),
  };
  assert.throws(() => deliverCorrectionInbox(mismatch, servicePrincipal, delivery, { resolveRun: registeredRun }), new RegExp(CORRECTION_FACT_NOT_PERSISTED));
  const adoptedFact = {
    feedbackInboxApply: () => inboxDuplicate,
    recordCorrectionFact: () => { writes.push(1); return undefined; },
    verifyCorrectionFact: (fact) => ({ verified: true, record: { ...fact, effect: 'ADOPTED' } }),
  };
  assert.throws(() => deliverCorrectionInbox(adoptedFact, servicePrincipal, delivery, { resolveRun: registeredRun }), new RegExp(CORRECTION_FACT_INVALID));
  assert.equal(writes.length, 0);
});

test('L1：不允许空回调伪成功——端口谎报 APPLIED 而未真实落账即 CORRECTION_FACT_NOT_PERSISTED', () => {
  assert.throws(() => deliverCorrectionInbox(portOf({ callApply: false }), servicePrincipal, delivery, { resolveRun: registeredRun }), new RegExp(CORRECTION_FACT_NOT_PERSISTED));
});

test('L3：无真实写入不发 ack——事实持久层空返回/非 NOT_PROVEN effect 一律拒绝', () => {
  const noReturn = { ...portOf(), recordCorrectionFact: () => undefined };
  assert.throws(() => deliverCorrectionInbox(noReturn, servicePrincipal, delivery, { resolveRun: registeredRun }), new RegExp(CORRECTION_FACT_NOT_PERSISTED));
  const adopted = { ...portOf(), recordCorrectionFact: (fact) => ({ record: { ...fact, effect: 'ADOPTED' }, duplicate: false }) };
  assert.throws(() => deliverCorrectionInbox(adopted, servicePrincipal, delivery, { resolveRun: registeredRun }), new RegExp(CORRECTION_FACT_INVALID));
  // 持久层返回真实落账结果（duplicate:true 重放）→ ack 仍只确认，不代表已采用。
  const replayedPort = { ...portOf(), recordCorrectionFact: (fact) => ({ record: fact, duplicate: true }) };
  const ack = deliverCorrectionInbox(replayedPort, servicePrincipal, delivery, { resolveRun: registeredRun });
  assert.equal(ack.accepted, true);
  assert.equal(ack.effect, 'NOT_PROVEN');
});

test('L1：事实形状封闭——缺字段/未知键/非 PENDING_DELIVERY/带决定字段一律 CORRECTION_FACT_INVALID', () => {
  assert.throws(() => parseCorrectionFact({ ...factPayload, scope: undefined }), new RegExp(CORRECTION_FACT_INVALID));
  assert.throws(() => parseCorrectionFact({ ...factPayload, unexpected: 1 }), new RegExp(CORRECTION_FACT_INVALID));
  assert.throws(() => parseCorrectionFact({ ...factPayload, state: 'APPLIED' }), new RegExp(CORRECTION_FACT_INVALID));
  assert.throws(() => parseCorrectionFact({ ...factPayload, target: { ...factPayload.target, objectType: 'rule' } }), new RegExp(CORRECTION_FACT_INVALID));
  assert.throws(() => parseCorrectionFact(null), new RegExp(CORRECTION_FACT_INVALID));
});

test('L1：显式决策正例——trustedRole/项目/区域全部来自服务端作用域与登记，幂等结果透传', () => {
  const optionsSeen = [];
  const port = {
    ...portOf(),
    decisionEvidenceSubmit: (input, options) => {
      optionsSeen.push(options);
      return { record: { evidenceId: 'evd-1', decision: input.decision }, duplicate: false };
    },
  };
  const input = {
    schemaVersion: 'decision-evidence/v1', evidenceId: 'evd-1', idempotencyKey: 'idem-d1', runId: 'run-1',
    projectId: 'p1', scenarioId: 'sc-1', target: {}, knowledgeRef: {}, decision: 'ADOPTED', reasonCode: 'X',
    rationale: 'why', nextRoundCheck: { status: 'PENDING' }, usageEvents: [], observedAt: '2026-12-22T10:00:00Z',
    sourceEventId: 'sev-1', state: 'ACTIVE',
  };
  const out = submitExplicitDecisionEvidence(port, servicePrincipal, input, { trustedRole: 'clinical.dm', resolveRun: registeredRun });
  assert.equal(out.duplicate, false);
  assert.equal(out.record.evidenceId, 'evd-1');
  assert.deepEqual(optionsSeen[0], { trustedRole: 'clinical.dm', trustedProjectId: 'p1', trustedRegion: 'eu' });
});

test('L1：显式决策反例——缺服务端角色/未装配登记/未知 run/项目不符/主体不足/端口缺能力', () => {
  const port = { ...portOf(), decisionEvidenceSubmit: () => { throw new Error('must not be called'); } };
  const input = { projectId: 'p1', runId: 'run-1' };
  assert.throws(() => submitExplicitDecisionEvidence(port, servicePrincipal, input, { resolveRun: registeredRun }), new RegExp(DECISION_EVIDENCE_FORBIDDEN));
  assert.throws(() => submitExplicitDecisionEvidence(port, servicePrincipal, input, { trustedRole: 'clinical.dm' }), new RegExp(CORRECTION_DELIVERY_UNWIRED));
  assert.throws(() => submitExplicitDecisionEvidence(port, servicePrincipal, input, { trustedRole: 'clinical.dm', resolveRun: () => undefined }), new RegExp(DECISION_EVIDENCE_FORBIDDEN));
  assert.throws(() => submitExplicitDecisionEvidence(port, servicePrincipal, { ...input, projectId: 'p2' }, { trustedRole: 'clinical.dm', resolveRun: registeredRun }), new RegExp(DECISION_EVIDENCE_FORBIDDEN));
  const agent = { actorId: 'agent-1', kind: 'agent', orgId: 'acme', region: 'eu' };
  assert.throws(() => submitExplicitDecisionEvidence(port, agent, input, { trustedRole: 'clinical.dm', resolveRun: registeredRun }), new RegExp(DECISION_EVIDENCE_FORBIDDEN));
  assert.throws(() => submitExplicitDecisionEvidence(portOf(), servicePrincipal, input, { trustedRole: 'clinical.dm', resolveRun: registeredRun }), new RegExp(CORRECTION_DELIVERY_UNWIRED));
});

test('DE-01：显式决策经真实内存账本收口——PENDING 受理，自报 PASSED 与无权威解析器拒绝', () => {
  const digest = 'c'.repeat(64);
  const ledger = createDecisionEvidenceLedger({
    trustedOrganizationId: 'acme', trustedRegion: 'eu',
    resolveKnowledge: (entryId) => entryId === 'kn-1' ? { revision: 2, contentDigest: digest, scope: 'project' } : undefined,
  });
  const decisionInput = {
    schemaVersion: 'decision-evidence/v1', idempotencyKey: 'idem-d1', runId: 'run-1', projectId: 'p1',
    scenarioId: 'sc-1',
    target: { objectType: 'artifact', businessObjectId: 'art-1', version: 'plan-v1', revision: 1, sha256: 'a'.repeat(64) },
    knowledgeRef: { entryId: 'kn-1', revision: 2, contentDigest: digest, scope: 'project' },
    decision: 'ADOPTED', reasonCode: 'APPLICABLE', rationale: 'synthetic decision',
    nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING' },
    usageEvents: [{ kind: 'RETRIEVED', eventId: 'evt-1', runId: 'run-1' }],
    observedAt: '2026-12-22T10:00:00.000Z', sourceEventId: 'sev-1', state: 'ACTIVE',
  };
  const ledgerPort = { ...portOf(), decisionEvidenceSubmit: (input, opts) => ledger.submit(input, opts) };
  const accepted = submitExplicitDecisionEvidence(ledgerPort, servicePrincipal, decisionInput,
    { trustedRole: 'clinical.dm', resolveRun: registeredRun });
  assert.equal(accepted.duplicate, false);
  assert.equal(ledger.effectView({ projectId: 'p1' })[0].effectNotProven, true);
  assert.throws(() => submitExplicitDecisionEvidence(ledgerPort, servicePrincipal, {
    ...decisionInput, idempotencyKey: 'idem-d-passed',
    nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PASSED' },
  }, { trustedRole: 'clinical.dm', resolveRun: registeredRun }), /DECISION_EVIDENCE_INVALID/);
  const bareLedger = createDecisionEvidenceLedger({ trustedOrganizationId: 'acme', trustedRegion: 'eu' });
  const barePort = { ...portOf(), decisionEvidenceSubmit: (input, opts) => bareLedger.submit(input, opts) };
  assert.throws(() => submitExplicitDecisionEvidence(barePort, servicePrincipal, {
    ...decisionInput, idempotencyKey: 'idem-d-no-resolver',
  }, { trustedRole: 'clinical.dm', resolveRun: registeredRun }), /DECISION_EVIDENCE_INVALID/);
  assert.equal(bareLedger.list().length, 0);
});

test('DE-01：纠错投递与显式决策分账——纠错路径不调用决策提交口且 effect 恒 NOT_PROVEN', () => {
  let decisionCalls = 0;
  const port = {
    ...portOf(),
    decisionEvidenceSubmit: () => { decisionCalls++; return { record: {}, duplicate: false }; },
  };
  const ack = deliverCorrectionInbox(port, servicePrincipal, delivery, { resolveRun: registeredRun });
  assert.equal(ack.accepted, true);
  assert.equal(ack.effect, 'NOT_PROVEN');
  assert.equal(decisionCalls, 0);
});
