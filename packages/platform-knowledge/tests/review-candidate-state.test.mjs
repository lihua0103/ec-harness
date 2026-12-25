/** 审核面候选状态处置：service.setReviewCandidateState + POST /review/candidates/state。
 *  覆盖：CANDIDATE→REVOKED（reason/code + 审计事件）、CAS 失配、非法迁移、
 *  Phase 0 误激活处置（ACTIVE→REVOKED/SUPERSEDED/CONFLICT，审计带 previousState，终态不可复活）、
 *  非 operator，以及 signed service presentation（purpose knowledge.review.state）HTTP 路由。
 *  全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, createKnowledgeServiceServer, credentialAuthenticator } from '../lib/index.js';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-review-state-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: receiptChecker });
  return { root, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const ctx = (over = {}) => ({ pluginId: 'demo', orgId: 'acme', region: 'eu', ...over });
const operator = { actorId: 'op-review-1', kind: 'operator', orgId: 'acme', region: 'eu' };
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
const cases = [
  { id: 'pos', group: 'positive', input: 1, expected: 1 },
  { id: 'neg', group: 'negative', input: 2, expected: 2 },
  { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
];

const activate = async (service, id, record) => {
  service.registerValidator('demo', {
    id: `suite-${id}`, version: '1.0.0', knowledgeIds: [id], cases,
    execute: async (_r, c) => c.input,
    coverage: [{ knowledgeId: id, candidateDigest: record.contentDigest, claims: ['claim-a'] }],
  });
  const out = await service.validate(ctx(), id, record.revision, `suite-${id}`, validator);
  assert.equal(out.state, 'ACTIVE');
};

test('operator 将 CANDIDATE 置为 REVOKED：返回 candidateId/revision/state，读回终态并留审计事件', () => {
  const { service, close } = makeService();
  try {
    const record = service.capture(ctx(), receiptSeed('k-state-1'));
    const result = service.setReviewCandidateState(
      operator, ctx(), 'k-state-1', record.revision, 'REVOKED', 'operator revoked', 'INCORRECT',
    );
    assert.equal(result.candidateId, 'k-state-1');
    assert.equal(result.revision, record.revision);
    assert.equal(result.state, 'REVOKED');
    assert.equal(service.get(ctx(), 'k-state-1').state, 'REVOKED');
    const audit = service.events(ctx(), 'k-state-1').items.find(
      (event) => event.operation === 'REVOKED' && event.revision === record.revision,
    );
    assert.ok(audit, '必须存在状态变更审计事件');
    assert.equal(audit.details.source, 'operator-review');
    assert.equal(audit.details.state, 'REVOKED');
    assert.equal(audit.details.reason, 'operator revoked');
    assert.equal(audit.details.code, 'INCORRECT');
    assert.equal(audit.details.actorId, operator.actorId);
  } finally { close(); }
});

test('revision 不符抛 KNOWLEDGE_REVISION_STALE；非法 state/空 reason/非法 code 抛对应错误且不改状态', () => {
  const { service, close } = makeService();
  try {
    const record = service.capture(ctx(), receiptSeed('k-state-2'));
    assert.throws(
      () => service.setReviewCandidateState(operator, ctx(), 'k-state-2', record.revision + 1, 'REVOKED', 'stale', 'OTHER'),
      /KNOWLEDGE_REVISION_STALE/,
    );
    assert.throws(
      () => service.setReviewCandidateState(operator, ctx(), 'k-state-2', record.revision, 'ACTIVE', 'bad state'),
      /KNOWLEDGE_TRANSITION_INVALID/,
    );
    assert.throws(
      () => service.setReviewCandidateState(operator, ctx(), 'k-state-2', record.revision, 'CONFLICT', '   '),
      /KNOWLEDGE_TRANSITION_INVALID/,
    );
    assert.throws(
      () => service.setReviewCandidateState(operator, ctx(), 'k-state-2', record.revision, 'SUPERSEDED', 'bad code', 'NOPE'),
      /REVOCATION_CODE_INVALID/,
    );
    assert.equal(service.get(ctx(), 'k-state-2').state, 'CANDIDATE');
  } finally { close(); }
});

test('Phase 0：误激活（ACTIVE）可撤回——审计带 previousState，终态不可复活；CAS 失配仍拒；非 operator 拒', async () => {
  const { service, close } = makeService();
  try {
    const active = service.capture(ctx(), receiptSeed('k-state-3'));
    await activate(service, 'k-state-3', active);
    assert.throws(
      () => service.setReviewCandidateState(operator, ctx(), 'k-state-3', active.revision + 1, 'REVOKED', 'stale'),
      /KNOWLEDGE_REVISION_STALE/,
    );
    const revoked = service.setReviewCandidateState(
      operator, ctx(), 'k-state-3', active.revision, 'REVOKED', '误激活撤回', 'INCORRECT',
    );
    assert.equal(revoked.state, 'REVOKED');
    assert.equal(service.get(ctx(), 'k-state-3').state, 'REVOKED');
    const audit = service.events(ctx(), 'k-state-3').items.find(
      (event) => event.operation === 'REVOKED' && event.revision === active.revision,
    );
    assert.ok(audit, 'ACTIVE 撤回必须留状态变更审计事件');
    assert.equal(audit.details.previousState, 'ACTIVE');
    assert.equal(audit.details.state, 'REVOKED');
    assert.equal(audit.details.reason, '误激活撤回');
    assert.equal(audit.details.code, 'INCORRECT');
    assert.equal(audit.details.actorId, operator.actorId);
    // 终态不得复活/二次改判：再次处置与验收激活一律 KNOWLEDGE_REVIEW_STATE_INVALID。
    assert.throws(
      () => service.setReviewCandidateState(operator, ctx(), 'k-state-3', active.revision, 'CONFLICT', 'again'),
      /KNOWLEDGE_REVIEW_STATE_INVALID/,
    );
    assert.throws(
      () => service.acceptReviewCandidate(operator, ctx(), 'k-state-3', active.revision),
      /KNOWLEDGE_REVIEW_STATE_INVALID/,
    );
    const candidate = service.capture(ctx(), receiptSeed('k-state-4'));
    assert.throws(
      () => service.setReviewCandidateState(validator, ctx(), 'k-state-4', candidate.revision, 'REVOKED', 'not operator'),
      /KNOWLEDGE_REVIEW_NOT_ALLOWED/,
    );
    assert.equal(service.get(ctx(), 'k-state-4').state, 'CANDIDATE');
  } finally { close(); }
});

test('Phase 0：误激活（ACTIVE）可标 SUPERSEDED/CONFLICT，审计事件带 previousState=ACTIVE', async () => {
  const { service, close } = makeService();
  try {
    const a = service.capture(ctx(), receiptSeed('k-state-5'));
    await activate(service, 'k-state-5', a);
    const superseded = service.setReviewCandidateState(
      operator, ctx(), 'k-state-5', a.revision, 'SUPERSEDED', '重复激活替代', 'SUPERSEDED',
    );
    assert.equal(superseded.state, 'SUPERSEDED');
    assert.equal(service.get(ctx(), 'k-state-5').state, 'SUPERSEDED');
    const b = service.capture(ctx(), receiptSeed('k-state-6'));
    await activate(service, 'k-state-6', b);
    const conflict = service.setReviewCandidateState(
      operator, ctx(), 'k-state-6', b.revision, 'CONFLICT', '激活条目与他条冲突', 'INCORRECT',
    );
    assert.equal(conflict.state, 'CONFLICT');
    assert.equal(service.get(ctx(), 'k-state-6').state, 'CONFLICT');
    for (const [id, revision, state] of [['k-state-5', a.revision, 'SUPERSEDED'], ['k-state-6', b.revision, 'CONFLICT']]) {
      const audit = service.events(ctx(), id).items.find(
        (event) => event.operation === state && event.revision === revision,
      );
      assert.ok(audit, `${state} 必须留审计事件`);
      assert.equal(audit.details.previousState, 'ACTIVE');
      assert.equal(audit.details.actorId, operator.actorId);
    }
  } finally { close(); }
});

test('HTTP POST /review/candidates/state 走 signed service presentation（knowledge.review.state）', async (t) => {
  const { service, close } = makeService();
  t.after(close);
  const record = service.capture(ctx(), receiptSeed('k-state-http'));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const tenant = { orgId: 'acme', region: 'eu' };
  const principal = { ...tenant, actorId: 'op-review-http', kind: 'operator', pluginIds: ['demo'] };
  const serviceToken = randomUUID();
  const server = createKnowledgeServiceServer({
    service,
    authenticator: credentialAuthenticator([
      { token: randomUUID(), principal: { ...principal, actorId: 'other', kind: 'agent' } },
    ]),
    serviceAuthenticator: credentialAuthenticator([{ token: serviceToken, principal }]),
    serviceTrust: { trustedUpstreams: ['gateway'], audience: 'knowledge', acceptedPurposes: ['knowledge.review.state'] },
    verifyServiceSignature: (r) => verify(
      null,
      Buffer.from(JSON.stringify([r.presentation, r.purpose, r.method, r.path, r.bodySha256, r.actorId, r.kind])),
      publicKey,
      Buffer.from(r.signature, 'base64'),
    ),
    authorizeLearningProject: () => true,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const path = '/review/candidates/state';
  const body = JSON.stringify({
    context: { pluginId: 'demo', projectId: 'p1', ...tenant }, // 审核路由委托项目为 p1
    candidateId: 'k-state-http', expectedRevision: record.revision,
    state: 'REVOKED', reason: 'HTTP revoked', code: 'OPERATOR_REQUEST',
  });
  const now = Date.now();
  const purpose = 'knowledge.review.state';
  const presentation = JSON.stringify({
    subjectService: 'gateway', audience: 'knowledge', keyId: 'ephemeral', purposes: [purpose],
    notBefore: new Date(now).toISOString(), notAfter: new Date(now + 60_000).toISOString(),
    delegation: { subject: principal.actorId, kind: 'operator', projectId: 'p1' },
  });
  const bodySha256 = createHash('sha256').update(body).digest('hex');
  const payload = JSON.stringify([presentation, purpose, 'POST', path, bodySha256, principal.actorId, principal.kind]);
  const response = await fetch(origin + path, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${serviceToken}`,
      'content-type': 'application/json',
      'x-dsh-service-presentation': presentation,
      'x-dsh-purpose': purpose,
      'x-dsh-service-signature': sign(null, Buffer.from(payload), privateKey).toString('base64'),
    },
    body,
  });
  const json = await response.json();
  assert.equal(response.status, 200, JSON.stringify(json));
  assert.equal(json.result.candidateId, 'k-state-http');
  assert.equal(json.result.revision, record.revision);
  assert.equal(json.result.state, 'REVOKED');
  assert.equal(service.get(ctx(), 'k-state-http').state, 'REVOKED');
});
