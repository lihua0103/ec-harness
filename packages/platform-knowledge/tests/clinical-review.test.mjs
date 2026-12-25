// 临床来源只由真实 PG 学习链建立。负例只在本测试的临时数据库模拟旧版、丢失或损坏的个案。
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { KnowledgeService, createValidationReceipt, digest } from '../lib/index.js';

const tenant = { orgId: 'synthetic-org', region: 'synthetic-region' };
const ctx = { ...tenant, pluginId: 'dm-dvp', projectId: 'synthetic-project' };
const reviewer = { ...tenant, kind: 'operator', actorId: 'test-qc', pluginIds: [ctx.pluginId] };
const author = { ...reviewer, actorId: 'test-proposer' };
const validator = { ...tenant, kind: 'validator', actorId: 'test-executor' };
const grant = { source: 'test-posts', capturedAt: '2020-01-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' };
const clinical = {
  scenario: 'dvp.produce', roleId: 'clinical.dm', edc: 'rave', baseline: 'S1', visit: 'V1', form: 'LAB',
  field: 'FIELD1', condition: 'SCHEDULED', before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'QC',
};
const cases = [
  { id: 'normal', group: 'positive', input: 'x', expected: 'X' },
  { id: 'unchanged', group: 'negative', input: 'Y', expected: 'Y' },
  { id: 'empty', group: 'boundary', input: '', expected: '' },
];
const suite = record => ({
  id: 'test-case-suite', version: '1.0.0', knowledgeIds: [record.knowledgeId], cases,
  coverage: [{ knowledgeId: record.knowledgeId, claims: record.claims, candidateDigest: record.contentDigest }],
  execute: (_, c) => c.input.toUpperCase(),
});

function fixture(t) {
  const service = new KnowledgeService(':memory:');
  t.after(() => service.close());
  service.registerValidatorFactory(ctx.pluginId, 'test-case-suite', suite);
  const evidence = { runId: 'synthetic-run', correctionId: 'corr-1', artifactDigest: digest('value'), artifactRef: digest('ref') };
  const sourceEvent = {
    contributor: 'platform-control', projectionVersion: 'l01-case/1', kind: 'revision.manual_edited',
    eventId: 'revision:synthetic-run:correction:corr-1', runId: evidence.runId, artifactDigest: evidence.artifactDigest,
    payloadVersion: 2, semantics: { note: 'QC', evidence, clinical },
  };
  const { caseId } = service.learningCaseOpen(ctx, { sourceEvent, hypothesisKey: 'PENDING_ANALYSIS' }).case;
  const proposal = service.captureSafeAbstract(ctx, {
    schemaVersion: 1, sourceCaseId: caseId, idempotencyKey: randomUUID(),
    abstraction: {
      applicability: ['Synthetic strings only'], method: 'Convert labels to uppercase',
      validationStrategy: 'Uppercase labels preserve digits', limitations: ['ASCII input only'],
      syntheticCases: [{ input: 'a', expected: 'A' }], version: '1.0.0',
    },
  }, author.actorId);
  assert.equal(proposal.status, 'DELIVERED', proposal.code);
  const { knowledgeId, revision } = proposal;
  const get = () => service.get(ctx, knowledgeId, revision);
  const list = (principal = reviewer) => service.reviewCandidates(principal, ctx, { candidateId: knowledgeId });
  const accept = (principal = reviewer) => service.acceptReviewCandidate(principal, ctx, knowledgeId, revision);
  return { service, get, list, accept, caseId, knowledgeId, revision, sourceEvent };
}

test('V1 lacks central execution permission and cannot activate even after authorized clinical review', t => {
  const { service, get, accept, list, knowledgeId, revision } = fixture(t);
  const activeSuite = suite(get());
  const req = service.createValidationRequestFor(ctx, knowledgeId, revision, activeSuite.id, author.actorId);
  const results = cases.map(c => ({
    id: c.id, group: c.group, passed: activeSuite.execute(get(), c) === c.expected,
    actualDigest: digest(activeSuite.execute(get(), c)), expectedDigest: digest(c.expected),
  }));
  const receipt = createValidationReceipt(req, validator.actorId, results, { exit: { outcome: 'COMPLETED', code: 0 } });
  const submit = () => service.validateWithReceipt(ctx, knowledgeId, revision, req, receipt, [validator.actorId]);
  const result = submit();
  assert.equal(result.state, 'CANDIDATE');
  assert.equal(result.validationScope, 'CONTENT_CLAIMS');
  assert.equal(result.reason, 'CLINICAL_REVIEW_REQUIRED');
  assert.equal(submit().duplicate, true);
  service.setClinicalReviewAuthority(() => grant);
  assert.equal(list()[0].validation.outcome, 'FAILED');
  assert.throws(accept, /KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED/);
  assert.equal(get().state, 'CANDIDATE');
});

test('the real validation pump defers activation and rechecks signer, post validity and scope on every call', async t => {
  const { service, get, list, accept } = fixture(t);
  const result = await service.drainValidationTasks({ executorId: validator.actorId });
  assert.deepEqual(result, { claimed: 1, activated: 0, notActivated: 1, retried: 0, dead: 0 });
  for (const resolver of [
    undefined, () => undefined, () => true, () => { throw new Error('sensitive detail'); }, async () => grant,
    () => ({ ...grant, source: '' }), () => ({ ...grant, expiresAt: '2001-01-01T00:00:00Z' }),
    () => ({ ...grant, capturedAt: '2095-01-01T00:00:00Z' }), () => ({ ...grant, expiresAt: 'invalid' }),
  ]) {
    service.setClinicalReviewAuthority(resolver);
    assert.deepEqual(list(), []);
    assert.throws(accept, /^Error: KNOWLEDGE_REVIEW_NOT_ALLOWED$/);
  }
  service.setClinicalReviewAuthority(() => grant);
  for (const principal of [author, validator, { ...reviewer, pluginIds: [] }, { ...reviewer, region: 'different' },
    { ...reviewer, kind: 'agent' }, { ...reviewer, kind: 'service' }, { ...reviewer, actorId: validator.actorId }])
    assert.throws(() => accept(principal), /KNOWLEDGE_REVIEW_NOT_ALLOWED/);
  assert.deepEqual(list(author), []);
  assert.equal(get().state, 'CANDIDATE');
  const ready = list()[0];
  assert.equal(ready.lifecycle, 'VALIDATED');
  assert.equal(ready.receipts[0].outcome, 'CLINICAL_REVIEW_REQUIRED');
  assert.equal(ready.acceptedEvents, undefined);
  assert.equal(accept().lifecycle, 'ACTIVE');
  assert.throws(() => accept(author), /KNOWLEDGE_REVIEW_NOT_ALLOWED/);
  assert.equal(accept().acceptedEvents.length, 1);
});

test('missing role, altered correction and deleted case never turn a clinical record into a regular candidate', async t => {
  const { service, get, list, accept, caseId, sourceEvent, knowledgeId, revision } = fixture(t);
  const db = service.store.getConnection();
  const writeEvent = value => db.execute('UPDATE learning_cases SET source_event=? WHERE case_id=?', [JSON.stringify(value), caseId]);
  service.setClinicalReviewAuthority(() => grant);
  for (const mutation of [{ roleId: undefined }, { roleId: 'clinical.qc' }, { field: 'DIFFERENT' }]) {
    writeEvent({ ...sourceEvent, semantics: { ...sourceEvent.semantics, clinical: { ...clinical, ...mutation } } });
    const result = await service.validate(ctx, knowledgeId, revision, 'test-case-suite', validator);
    assert.equal(result.state, 'CANDIDATE');
    assert.deepEqual(list(), []);
    assert.throws(accept, /KNOWLEDGE_REVIEW_NOT_ALLOWED/);
  }
  writeEvent(sourceEvent);
  assert.equal(list()[0].lifecycle, 'VALIDATED');
  db.execute('DELETE FROM learning_cases WHERE case_id=?', [caseId]);
  assert.equal((await service.validate(ctx, knowledgeId, revision, 'test-case-suite', validator)).state, 'CANDIDATE');
  assert.deepEqual(list(), []);
  assert.throws(accept, /KNOWLEDGE_REVIEW_NOT_ALLOWED/);
  assert.equal(get().state, 'CANDIDATE');
});

test('legacy ACTIVE without an independent business review cannot be re-published or counted', async t => {
  const { service, accept, caseId, sourceEvent, knowledgeId, revision, get } = fixture(t);
  service.setClinicalReviewAuthority(() => grant);
  await service.validate(ctx, knowledgeId, revision, 'test-case-suite', validator);
  // Reproduce only the persisted lifecycle from the legacy release in this synthetic fixture.
  service.store.getConnection().execute("UPDATE knowledge_revisions SET state='ACTIVE' WHERE id=? AND revision=?", [knowledgeId, revision]);
  assert.throws(accept, /KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED/);
  assert.throws(() => service.publishRelease(reviewer, {
    pluginId: ctx.pluginId, audience: 'synthetic', entries: [{ knowledgeId, revision }], expectedVersion: 0,
  }), /RELEASE_ENTRY_NOT_ACTIVE/);
  assert.throws(() => service.clinicalPatterns(reviewer, {
    pluginId: ctx.pluginId, cases: [{ caseId, projectId: ctx.projectId }],
  }, () => ({
    authorized: true, familyId: 'test-family', use: 'LEARNING', original: true,
    review: { caseId, knowledgeId, revision, reviewerId: reviewer.actorId, independent: true,
      sourceDigest: digest(sourceEvent), contentDigest: get().contentDigest },
  })), /CLINICAL_PATTERN_EVIDENCE_MISMATCH/);
});

function signalSourceEvent(suffix = 'signal') {
  const runId = `run-signal-${suffix}`;
  const eventId = `learning-fresh:${runId}:evt-1`;
  const artifactRef = digest(`signal-ref-${suffix}`);
  const artifactDigest = digest(`signal-digest-${suffix}`);
  return {
    eventId, contributor: 'dm-dvp', projectionVersion: 'l01-case/1', kind: 'run.succeeded', runId,
    payloadVersion: 2,
    semantics: {
      clinical: {
        roleId: 'clinical.dm-programmer', scenario: 'dvp.distill', roleVersion: '2.0.0',
        artifactRef, artifactDigest,
        clinical: { kind: 'run.succeeded', runId, eventId, contributor: 'dm-dvp', projectionVersion: 'l01-case/1' },
      },
    },
  };
}

async function signalFixture(t, suffix = 'signal') {
  const service = new KnowledgeService(':memory:');
  t.after(() => service.close());
  service.registerValidatorFactory(ctx.pluginId, 'test-case-suite', suite);
  const sourceEvent = signalSourceEvent(suffix);
  const { caseId } = service.learningCaseOpen(ctx, { sourceEvent, hypothesisKey: 'PENDING_ANALYSIS' }).case;
  const proposal = service.captureSafeAbstract(ctx, {
    schemaVersion: 1, sourceCaseId: caseId, idempotencyKey: randomUUID(),
    abstraction: {
      applicability: ['Synthetic strings only'], method: 'Convert labels to uppercase',
      validationStrategy: 'Uppercase labels preserve digits', limitations: ['ASCII input only'],
      syntheticCases: [{ input: 'a', expected: 'A' }], version: '1.0.0',
    },
  }, author.actorId);
  assert.equal(proposal.status, 'DELIVERED', proposal.code);
  await service.drainValidationTasks({ executorId: validator.actorId });
  const { knowledgeId, revision } = proposal;
  const get = () => service.get(ctx, knowledgeId, revision);
  const list = (principal = reviewer) => service.reviewCandidates(principal, ctx, { candidateId: knowledgeId });
  const accept = (principal = reviewer) => service.acceptReviewCandidate(principal, ctx, knowledgeId, revision);
  return { service, get, list, accept, caseId, knowledgeId, revision, sourceEvent };
}

test('learning-signal clinical source: no correctionId required, reviewer activates ACTIVE and idempotent re-accept succeeds', async t => {
  const { service, get, list, accept, sourceEvent } = await signalFixture(t, 'ok');
  const inputs = [];
  service.setClinicalReviewAuthority(input => {
    inputs.push(input);
    assert.ok(Object.isFrozen(input) && Object.isFrozen(input.clinical));
    return grant;
  });
  assert.throws(() => accept({ ...reviewer, kind: 'agent' }), /KNOWLEDGE_REVIEW_NOT_ALLOWED/);
  assert.throws(() => accept(author), /KNOWLEDGE_REVIEW_NOT_ALLOWED/);
  assert.deepEqual(list(author), []);
  const view = accept();
  assert.equal(view.lifecycle, 'ACTIVE');
  assert.equal(get().state, 'ACTIVE');
  assert.ok(inputs.length >= 1);
  for (const input of inputs) {
    assert.equal(Object.hasOwn(input, 'correctionId'), false);
    assert.equal(input.roleId, 'clinical.dm-programmer');
    assert.equal(input.scenario, 'dvp.distill');
    assert.equal(input.roleVersion, '2.0.0');
    assert.equal(input.artifactRef, sourceEvent.semantics.clinical.artifactRef);
    assert.equal(input.artifactDigest, sourceEvent.semantics.clinical.artifactDigest);
    assert.equal(input.clinical.roleId, 'clinical.dm-programmer');
    assert.equal(input.clinical.artifactRef, sourceEvent.semantics.clinical.artifactRef);
    assert.equal(input.clinical.clinical.kind, 'run.succeeded');
    assert.equal(input.clinical.clinical.runId, sourceEvent.runId);
  }
  const again = accept();
  assert.equal(again.lifecycle, 'ACTIVE');
  assert.equal(again.acceptedEvents.length, 1);
  assert.throws(() => accept(author), /KNOWLEDGE_REVIEW_NOT_ALLOWED/);
  assert.throws(() => accept({ ...reviewer, kind: 'service' }), /KNOWLEDGE_REVIEW_NOT_ALLOWED/);
});

test('learning-signal clinical source rejects missing roleId and tampered artifactRef', async t => {
  const missingRole = await signalFixture(t, 'missing-role');
  missingRole.service.setClinicalReviewAuthority(() => grant);
  const missingEvent = structuredClone(missingRole.sourceEvent);
  delete missingEvent.semantics.clinical.roleId;
  missingRole.service.store.getConnection().execute(
    'UPDATE learning_cases SET source_event=? WHERE case_id=?', [JSON.stringify(missingEvent), missingRole.caseId],
  );
  assert.deepEqual(missingRole.list(), []);
  assert.throws(() => missingRole.accept(), /KNOWLEDGE_REVIEW_NOT_ALLOWED/);
  assert.equal(missingRole.get().state, 'CANDIDATE');

  const tampered = await signalFixture(t, 'tampered-ref');
  tampered.service.setClinicalReviewAuthority(() => grant);
  const tamperedEvent = structuredClone(tampered.sourceEvent);
  tamperedEvent.semantics.clinical.artifactRef = digest('tampered-artifact-ref');
  tampered.service.store.getConnection().execute(
    'UPDATE learning_cases SET source_event=? WHERE case_id=?', [JSON.stringify(tamperedEvent), tampered.caseId],
  );
  assert.deepEqual(tampered.list(), []);
  assert.throws(() => tampered.accept(), /KNOWLEDGE_REVIEW_NOT_ALLOWED/);
  assert.equal(tampered.get().state, 'CANDIDATE');
});
