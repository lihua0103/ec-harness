// 真实 PG 候选分页，合成的临床个案和历史项目修订。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { KnowledgeService, digest } from '../src/index.ts';

const tenant = { orgId: 'test-org', region: 'test-region' };
const reviewer = { ...tenant, kind: 'operator', actorId: 'test-reviewer' };
const context = { ...tenant, pluginId: 'dm-dvp', projectId: 'mine' };
const options = { projectId: context.projectId, pluginId: context.pluginId };

function clinicalCandidate(service, ctx, runId) {
  const evidence = { runId, correctionId: 'corr', artifactDigest: digest(runId), artifactRef: digest('ref') };
  const clinical = {
    scenario: 'dvp.produce', roleId: 'clinical.dm', edc: 'rave', baseline: 'S1', visit: 'V1', form: 'LAB',
    field: 'FIELD1', condition: 'SCHEDULED', before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'QC',
  };
  const sourceEvent = {
    contributor: 'platform-control', projectionVersion: 'l01-case/1', kind: 'revision.manual_edited',
    eventId: `revision:${runId}:correction:corr`, runId, artifactDigest: evidence.artifactDigest,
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
  }, 'test-proposer');
  assert.equal(proposal.status, 'DELIVERED', proposal.code);
  return { id: proposal.knowledgeId, runId };
}

test('临床清单跨过整页无权候选，仅对本项目按复核权计入展示上限', t => {
  const service = new KnowledgeService(':memory:');
  t.after(() => service.close());
  clinicalCandidate(service, { ...context, projectId: 'neighbor' }, 'other');
  const rows = Array.from({ length: 35 }, (_, i) => clinicalCandidate(service, context, 'test-run-' + i))
    .sort((a, b) => a.id < b.id ? -1 : 1);
  const last = rows.at(-1);
  const checked = [];
  service.setClinicalReviewAuthority(input => {
    checked.push(input.runId);
    if (input.runId !== last.runId) throw new Error('denied');
    return { source: 'test-posts', capturedAt: '2020-01-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' };
  });
  const visible = service.reviewCandidates(reviewer, context, { ...options, limit: 1 });
  assert.deepEqual(visible.map(row => [row.candidateId, row.projectId]), [[last.id, 'mine']]);
  assert.deepEqual(checked, rows.map(row => row.runId));
});

test('其他项目占满旧的默认截断窗口时仍可见本项目，跨页同名修订按降序保留', t => {
  const service = new KnowledgeService(':memory:');
  t.after(() => service.close());
  const draft = {
    ...context, kind: 'technical_method', scope: 'project', title: 'test', cause: 'test',
    method: 'test', problemSignal: 'test', scenarios: [], edc: [], topics: [],
    preconditions: [], notApplicable: [], counterexamples: [], sources: [],
  };
  service.store.transaction(() => {
    for (let i = 0; i < 401; i++)
      service.store.insert({ ...draft, knowledgeId: 'a-' + i, projectId: 'neighbor' }, 0);
    for (let i = 0; i < 31; i++)
      service.store.insert({ ...draft, knowledgeId: 'own-' + i }, 0);
    service.store.insert({ ...draft, knowledgeId: 'z' }, 0);
    service.store.insert({ ...draft, knowledgeId: 'z', method: 'new' }, 1);
  });
  const visible = service.reviewCandidates(reviewer, context, options);
  assert.equal(visible.length, 33);
  assert.ok(visible.every(row => row.projectId === 'mine'));
  assert.deepEqual(visible.slice(-2).map(row => [row.candidateId, row.revision]), [['z', 2], ['z', 1]]);
  const latest = service.reviewCandidates(reviewer, context, { ...options, candidateId: 'z' });
  assert.deepEqual(latest.map(row => row.revision), [2]);
  assert.deepEqual(service.reviewCandidates(reviewer, context, { ...options, candidateId: 'a-0' }), []);
});
