// 学习链岗位维度（v22）：capture / propose / accept 全链携带 roleId/scenario/roleVersion 并落库可查。
// capture 指纹 v3 纳入岗位维度（未声明时与 v2 语义等价、旧回执兼容重放）；accept 证据按个案来源核对场景与岗位版本。
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { KnowledgeService, digest } from '../src/index.ts';
import { parseClinicalCorrection } from '../src/learning/clinical-correction.ts';

const tenant = { orgId: 'role-org', region: 'role-region' };
const ctx = { ...tenant, pluginId: 'dm-dvp', projectId: 'role-project' };
const reviewer = { ...tenant, kind: 'operator', actorId: 'role-qc', pluginIds: [ctx.pluginId] };
const author = { ...reviewer, actorId: 'role-proposer' };
const validator = { ...tenant, kind: 'validator', actorId: 'role-executor' };
const grant = { source: 'role-posts', capturedAt: '2020-01-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' };
const clinical = {
  scenario: 'dvp.produce', roleId: 'clinical.dm', edc: 'rave', baseline: 'S1', visit: 'V1', form: 'LAB',
  field: 'FIELD1', condition: 'SCHEDULED', before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'QC',
  roleVersion: 'protocol-v3',
};
const cases = [
  { id: 'normal', group: 'positive', input: 'x', expected: 'X' },
  { id: 'unchanged', group: 'negative', input: 'Y', expected: 'Y' },
  { id: 'empty', group: 'boundary', input: '', expected: '' },
];
const suite = record => ({
  id: 'role-case-suite', version: '1.0.0', knowledgeIds: [record.knowledgeId], cases,
  coverage: [{ knowledgeId: record.knowledgeId, claims: record.claims, candidateDigest: record.contentDigest }],
  execute: (_, c) => c.input.toUpperCase(),
});
const abstraction = {
  applicability: ['Synthetic strings only'], method: 'Convert labels to uppercase',
  validationStrategy: 'Uppercase labels preserve digits', limitations: ['ASCII input only'],
  syntheticCases: [{ input: 'a', expected: 'A' }], version: '1.0.0',
};

function clinicalSourceEvent() {
  const evidence = { runId: 'role-run', correctionId: 'role-corr-1', artifactDigest: digest('value'), artifactRef: digest('ref') };
  return {
    contributor: 'platform-control', projectionVersion: 'l01-case/1', kind: 'revision.manual_edited',
    eventId: 'revision:role-run:correction:role-corr-1', runId: evidence.runId, artifactDigest: evidence.artifactDigest,
    payloadVersion: 2, semantics: { note: 'QC', evidence, clinical },
  };
}

test('parseClinicalCorrection：roleVersion 可选、其余键仍封闭', () => {
  assert.equal(parseClinicalCorrection({ ...clinical, roleVersion: 'protocol-v3' }, 'dm-dvp').roleVersion, 'protocol-v3');
  const { roleVersion, ...withoutVersion } = clinical;
  assert.equal(parseClinicalCorrection(withoutVersion, 'dm-dvp').roleVersion, undefined);
  assert.throws(() => parseClinicalCorrection({ ...clinical, roleVersion: 'has space' }, 'dm-dvp'), /CLINICAL_CORRECTION_INVALID/);
  assert.throws(() => parseClinicalCorrection({ ...clinical, unrelated: 1 }, 'dm-dvp'), /CLINICAL_CORRECTION_INVALID/);
});

test('capture-safe 携带岗位维度：个案落 role 列、指纹 v3 绑定岗位、同键异岗位不复用回执', t => {
  const service = new KnowledgeService(':memory:');
  t.after(() => service.close());
  const { caseId } = service.learningCaseOpen(ctx, { sourceEvent: clinicalSourceEvent(), hypothesisKey: 'PENDING_ANALYSIS' }).case;
  const db = service.store.getConnection();
  const row = db.query('SELECT role_id, scenario, role_version FROM learning_cases WHERE case_id=?', [caseId])[0];
  assert.equal(row.role_id, 'clinical.dm');
  assert.equal(row.scenario, 'dvp.produce');
  assert.equal(row.role_version, 'protocol-v3');

  const input = { schemaVersion: 1, sourceCaseId: caseId, idempotencyKey: randomUUID(), abstraction };
  const roleCtx = { ...ctx, roleId: 'clinical.dm', scenario: 'dvp.produce', roleVersion: 'protocol-v3' };
  const first = service.captureSafeAbstract(roleCtx, input, author.actorId);
  assert.equal(first.status, 'DELIVERED', first.code);
  const replay = service.captureSafeAbstract(roleCtx, input, author.actorId);
  assert.equal(replay.status, 'DELIVERED');
  assert.equal(replay.duplicate, true);
  // 同幂等键但岗位版本不同：不得复用回执。
  assert.throws(
    () => service.captureSafeAbstract({ ...roleCtx, roleVersion: 'protocol-v4' }, input, author.actorId),
    /LEARNING_CASE_ALREADY_PROPOSED/,
  );
});

test('未声明岗位维度的 capture 兼容旧行为：同键重放返回原回执', t => {
  const service = new KnowledgeService(':memory:');
  t.after(() => service.close());
  const { caseId } = service.learningCaseOpen(ctx, { sourceEvent: clinicalSourceEvent(), hypothesisKey: 'PENDING_ANALYSIS' }).case;
  const input = { schemaVersion: 1, sourceCaseId: caseId, idempotencyKey: randomUUID(), abstraction };
  const first = service.captureSafeAbstract(ctx, input, author.actorId);
  assert.equal(first.status, 'DELIVERED', first.code);
  assert.equal(service.captureSafeAbstract(ctx, input, author.actorId).duplicate, true);
});

test('非临床个案角色列为 NULL；提案台账可带角色维度落库', t => {
  const service = new KnowledgeService(':memory:');
  t.after(() => service.close());
  const plainSource = { eventId: 'run-plain', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-plain' };
  const { caseId } = service.learningCaseOpen(ctx, { sourceEvent: plainSource, hypothesisKey: 'PLAIN' }).case;
  const db = service.store.getConnection();
  const row = db.query('SELECT role_id, scenario, role_version FROM learning_cases WHERE case_id=?', [caseId])[0];
  assert.equal(row.role_id, null);
  assert.equal(row.scenario, null);
  const key = randomUUID();
  service.store.learningProposalInsert({
    orgId: ctx.orgId, region: ctx.region, idempotencyKey: key, caseId,
    knowledgeId: 'k.role.ledger', revision: 1, contentDigest: digest('c'), draftDigest: digest('d'),
    roleId: 'clinical.dm', scenario: 'dvp.produce', roleVersion: 'protocol-v3',
  });
  const led = db.query('SELECT role_id, scenario, role_version FROM learning_proposals WHERE idempotency_key=?', [key])[0];
  assert.equal(led.role_id, 'clinical.dm');
  assert.equal(led.scenario, 'dvp.produce');
  assert.equal(led.role_version, 'protocol-v3');
});

test('accept 链：复核证据带场景与岗位版本，ACTIVE 复验按个案来源核对', async t => {
  const service = new KnowledgeService(':memory:');
  t.after(() => service.close());
  service.registerValidatorFactory(ctx.pluginId, 'role-case-suite', suite);
  const { caseId } = service.learningCaseOpen(ctx, { sourceEvent: clinicalSourceEvent(), hypothesisKey: 'PENDING_ANALYSIS' }).case;
  const proposal = service.captureSafeAbstract(ctx, {
    schemaVersion: 1, sourceCaseId: caseId, idempotencyKey: randomUUID(), abstraction,
  }, author.actorId);
  assert.equal(proposal.status, 'DELIVERED', proposal.code);
  const { knowledgeId, revision } = proposal;
  await service.drainValidationTasks({ executorId: validator.actorId });
  service.setClinicalReviewAuthority(() => grant);
  const view = service.acceptReviewCandidate(reviewer, ctx, knowledgeId, revision);
  assert.equal(view.lifecycle, 'ACTIVE');
  const db = service.store.getConnection();
  const event = db.query(
    "SELECT details FROM knowledge_events WHERE id=? AND operation='KNOWLEDGE_REVIEW_ACCEPTED' ORDER BY sequence DESC LIMIT 1",
    [knowledgeId])[0];
  const proof = JSON.parse(String(event.details)).clinicalReview;
  assert.equal(proof.roleId, 'clinical.dm');
  assert.equal(proof.scenario, 'dvp.produce');
  assert.equal(proof.roleVersion, 'protocol-v3');

  // 个案临床段岗位版本或场景被改：ACTIVE 记录不得通过 hasClinicalReview 复验。
  const source = JSON.parse(String(db.query('SELECT source_event FROM learning_cases WHERE case_id=?', [caseId])[0].source_event));
  db.execute('UPDATE learning_cases SET source_event=? WHERE case_id=?',
    [JSON.stringify({ ...source, semantics: { ...source.semantics, clinical: { ...clinical, roleVersion: 'protocol-v4' } } }), caseId]);
  assert.throws(() => service.acceptReviewCandidate(reviewer, ctx, knowledgeId, revision), /KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED/);
  db.execute('UPDATE learning_cases SET source_event=? WHERE case_id=?',
    [JSON.stringify({ ...source, semantics: { ...source.semantics, clinical: { ...clinical, scenario: 'dvp.revise' } } }), caseId]);
  assert.throws(() => service.acceptReviewCandidate(reviewer, ctx, knowledgeId, revision), /KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED/);
});
