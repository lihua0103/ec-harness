// No clinical data or DB required. Only persistence and transport are test doubles.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { KnowledgeService, type KnowledgeStoreLike } from '../src/service.ts';
import { digest, normalizeDraft, type KnowledgeDraft, type KnowledgeRecord } from '../src/schema.ts';
import type { LearningCaseRecord, LearningCaseProposal, LearningCaseSourceEvent, LearningCaseStatus } from '../src/learning.ts';
import { learningCaseUpdateStatus } from '../src/pg/store/learning.ts';
import type { PgKnowledgeConn } from '../src/pg/store/connection.ts';

const ctx = { orgId: 'org', region: 'eu', pluginId: 'dm-dvp', projectId: 'study1' };
const correction = {
  roleId: 'clinical.dm', scenario: 'dvp.produce', edc: 'rave', baseline: 'V1', visit: 'W6', form: 'LAB',
  field: 'RESULT', condition: 'scheduled', before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'PROTOCOL',
} as const;
const event = (key: string) => ({
  hypothesisKey: 'manual',
  sourceEvent: {
    eventId: `revision:R1:correction:${key}`, contributor: 'platform-control', projectionVersion: 'l01-case/1',
    kind: 'revision.manual_edited' as const, runId: 'R1', payloadVersion: 2,
    artifactDigest: 'b'.repeat(64),
    semantics: { note: 'PROTOCOL', evidence: { runId: 'R1', correctionId: key,
      artifactDigest: 'b'.repeat(64), artifactRef: 'c'.repeat(64) }, clinical: correction },
  },
});
const input = (sourceCaseId: string) => ({
  schemaVersion: 1 as const, sourceCaseId, idempotencyKey: randomUUID(), title: 'Review applicable visits',
  abstraction: {
    applicability: ['Visit rules'], method: 'Check for exceptions', validationStrategy: 'Synthetic replay',
    limitations: ['Requires evidence'], syntheticCases: [{ input: 'excused', expected: 'omit' }], version: '1.0.0',
  },
});
function fixture() {
  const cases = new Map<string, LearningCaseRecord>();
  const snapshots = new Map<string, { fingerprint: string; knowledgeId: string; revision: number }>();
  const records = new Map<string, KnowledgeRecord>();
  const store = {
    flags: () => undefined,
    transaction: <T>(run: () => T) => run(),
    learningCaseGet: (id: string) => cases.get(id),
    learningCaseByEventKey: (_tenant: unknown, plugin: string, key: string, hypothesis: string) =>
      [...cases.values()].find(c => c.pluginId === plugin && c.sourceEvent.eventId === key && c.hypothesisKey === hypothesis),
    learningCaseInsert: (record: LearningCaseRecord) => { cases.set(record.caseId, record); },
    learningCaseUpdateStatus: (caseId: string, status: LearningCaseStatus, proposal: LearningCaseProposal) =>
      cases.set(caseId, { ...cases.get(caseId)!, status, proposal }),
    saveSnapshot: snapshots.set.bind(snapshots),
    optionalSnapshot: snapshots.get.bind(snapshots),
    insert: (draft: KnowledgeDraft) => {
      const row: KnowledgeRecord = { ...draft, revision: 1, contentDigest: digest(draft), state: 'CANDIDATE', createdAt: 'now' };
      records.set(row.knowledgeId, row);
      return row;
    },
    get: records.get.bind(records),
    triageDecisionUpsert: () => {},
    learningProposalGet: (): unknown => undefined,
  };
  const service = new KnowledgeService(store as unknown as KnowledgeStoreLike, { topicVocabulary: new Set(['dvp']) });
  const candidate = () => input(service.learningCaseOpen(ctx, event('one')).case.caseId);
  return { service, store, records, snapshots, candidate };
}

test('clinical case replay compares evidence, position and action and masks foreign projects', () => {
  const { service } = fixture();
  const original = service.learningCaseOpen(ctx, event('one'));
  assert.equal(service.learningCaseOpen(ctx, event('one')).case.caseId, original.case.caseId);
  for (const change of [{ after: 'CONDITIONAL' }, { visit: 'W8' }, { roleId: 'clinical.dbd' }]) {
    const next = event('one');
    const semantics = { ...next.sourceEvent.semantics, clinical: { ...correction, ...change } };
    assert.throws(() => service.learningCaseOpen(ctx, { ...next, sourceEvent: { ...next.sourceEvent, semantics } }),
      /LEARNING_CASE_EVENT_CONFLICT/);
  }
  const changed = event('one');
  const alteredEvidence = { ...changed.sourceEvent.semantics.evidence, artifactDigest: 'a'.repeat(64) };
  const changedDigest = {
    ...changed.sourceEvent, artifactDigest: alteredEvidence.artifactDigest,
    semantics: { ...changed.sourceEvent.semantics, evidence: alteredEvidence },
  };
  assert.throws(() => service.learningCaseOpen(ctx, { ...changed, sourceEvent: changedDigest }), /LEARNING_CASE_EVENT_CONFLICT/);
  assert.throws(() => service.learningCaseOpen({ ...ctx, projectId: 'study2' }, changed), /LEARNING_CASE_NOT_FOUND/);
  assert.throws(() => service.learningCaseOpen({ pluginId: 'dm-dvp' }, changed), /LEARNING_CASE_SOURCE_INVALID/);
  assert.throws(() => service.learningCaseOpen({ ...ctx, pluginId: 'dm-listing' }, changed), /LEARNING_CASE_SOURCE_INVALID/);
});

test('same event cannot change run/correction identity even when internal references agree', () => {
  const { service } = fixture();
  const original = service.learningCaseOpen(ctx, event('one'));
  for (const [runId, correctionId] of [['R2','one'], ['R1','two']]) {
    const forged = event('one');
    forged.sourceEvent.runId = runId;
    forged.sourceEvent.semantics.evidence = { runId, correctionId };
    assert.throws(() => service.learningCaseOpen(ctx, forged), /LEARNING_CASE_SOURCE_INVALID/);
  }
  assert.deepEqual(service.learningCaseOpen(ctx, event('one')).case, original.case);
});

test('case insert race applies the same collision check', () => {
  const { service, store } = fixture();
  const insert = store.learningCaseInsert;
  store.learningCaseInsert = row => { insert({ ...row, category: 'other' }); throw new Error('unique conflict'); };
  assert.throws(() => service.learningCaseOpen(ctx, event('race')), /LEARNING_CASE_EVENT_CONFLICT/);
});

test('legacy note-only replay retains the original text and receipt', () => {
  const { service } = fixture();
  const { artifactRef: _ref, ...evidence } = event('old').sourceEvent.semantics.evidence;
  const old = { evidence };
  const open = (note: string) => service.learningCaseOpen(ctx, {
    hypothesisKey: 'manual', sourceEvent: { ...event('old').sourceEvent, semantics: { ...old, note } },
  });
  open('first');
  assert.equal(open('second').case.sourceEvent.semantics?.note, 'first');
});

test('a safe receipt covers source case, principal, metadata and full abstraction', () => {
  const { service, records, candidate } = fixture();
  const original = candidate();
  const accepted = service.captureSafeAbstract(ctx, original);
  assert.equal(accepted.status, 'DELIVERED');
  assert.deepEqual(service.captureSafeAbstract(ctx, original), { ...accepted, duplicate: true });
  const cardMeta = {
    scenarioFamily: 'field-design', appliesTo: { pageSet: ['EC'], edcFamilies: ['rave'] },
    evidenceSlots: [{ slot: 'field', sourcePriority: ['crf'], requiredWhen: 'present' }],
    triage: [{ page: 'EC', rule: 'check' }], conflictsWith: [],
  } as const;
  for (const patch of [{ title: 'other' }, { topics: ['dvp'] }, { cardMeta },
    { abstraction: { ...original.abstraction, method: 'different' } }]) {
    assert.throws(() => service.captureSafeAbstract(ctx, { ...original, ...patch }), /LEARNING_CASE_ALREADY_PROPOSED/);
  }
  assert.throws(() => service.captureSafeAbstract(ctx, original, 'second-actor'), /LEARNING_CASE_ALREADY_PROPOSED/);
  const second = service.learningCaseOpen(ctx, event('two')).case.caseId;
  const payload = { ...original, sourceCaseId: second };
  assert.equal(service.captureSafeAbstract(ctx, payload).status, 'NO_OUTPUT');
  assert.equal(records.size, 1);
  assert.equal([...records.values()][0].state, 'CANDIDATE');
});

test('historical receipt requires same case and original revision with same metadata', () => {
  const { service, records, snapshots, candidate } = fixture();
  const req = candidate();
  const initial = service.captureSafeAbstract(ctx, req);
  assert.equal(initial.status, 'DELIVERED');
  [...snapshots.values()][0].fingerprint = digest(req.abstraction);
  assert.deepEqual(service.captureSafeAbstract(ctx, req), { ...initial, duplicate: true });
  assert.throws(() => service.captureSafeAbstract(ctx, { ...req, title: 'new' }), /LEARNING_CASE_ALREADY_PROPOSED/);
  records.clear();
  assert.throws(() => service.captureSafeAbstract(ctx, req), /LEARNING_CASE_ALREADY_PROPOSED/);
});

test('sensitive title fails hygiene without echo or candidate creation', () => {
  const { service, records, candidate } = fixture();
  const result = service.captureSafeAbstract(ctx, { ...candidate(), title: 'review fixture@example.invalid' });
  assert.deepEqual(result, { status: 'NO_OUTPUT', code: 'HYGIENE_REJECTED', hits: { EMAIL: 1 } });
  assert.equal(records.size, 0);
});

test('legacy proposal receipt cannot be borrowed by a different case', () => {
  const { service, store, candidate } = fixture();
  const caseId = candidate().sourceCaseId;
  const draft = {
    knowledgeId: 'dvp.test', kind: 'technical_method' as const, title: 'Synthetic', problemSignal: 'Missing',
    cause: 'Unclear rule', method: 'Review', scenarios: [], edc: [], topics: [], preconditions: [],
    notApplicable: [], counterexamples: [], sources: ['method'],
  };
  store.learningProposalGet = () => ({
    caseId: 'another-case', draftDigest: digest(normalizeDraft({ ...draft, scope: 'plugin', pluginId: ctx.pluginId })),
  });
  assert.throws(() => service.proposeFromCase(ctx, { actorId: 'reviewer' },
    { caseId, contributionConfirmed: true, idempotencyKey: 'key', draft }), /LEARNING_PROPOSAL_CONFLICT/);
});

test('PG conditional status write rejects stale versions and closed cases', () => {
  const row = { case_id: 'C', source_event: '{}', status: 'PENDING', updated_at: 'version1', proposal: null };
  const pg = {
    query: () => [row],
    transaction: <T>(run: () => T) => run(),
    execute: (sql: string, args: string[]) => {
      assert.match(sql, /AND status=\? AND updated_at=\?/);
      assert.deepEqual(args.slice(-2), ['PENDING', 'version1']);
      return 0;
    },
  } as unknown as PgKnowledgeConn;
  assert.throws(() => learningCaseUpdateStatus(pg, 'C', 'CONFLICT'), /LEARNING_CASE_STALE/);
  row.status = 'PROPOSED';
  assert.throws(() => learningCaseUpdateStatus(pg, 'C', 'PENDING'), /LEARNING_CASE_ALREADY_PROPOSED/);
});

test('F07 历史纠正没有工件版本指纹，保留原案但不得提案', () => {
  const { service } = fixture();
  const old = event('legacy');
  const { artifactRef: _ref, ...evidence } = old.sourceEvent.semantics.evidence;
  const sourceEvent = { ...old.sourceEvent, semantics: { ...old.sourceEvent.semantics, evidence } };
  const { case: record } = service.learningCaseOpen(ctx, { ...old, sourceEvent });
  assert.throws(() => service.captureSafeAbstract(ctx, input(record.caseId)), /LEARNING_CASE_EVIDENCE_UNVERIFIED/);
  assert.equal(service.learningCaseVisible(ctx, record.caseId).status, 'PENDING');
});

test('信号临床语义：插件开案请求形状可沉淀为提案且证据引用取 clinical.artifactRef', () => {
  const { service } = fixture();
  const signalContext = { ...ctx, roleId: 'clinical.dm', scenario: 'dvp.distill', roleVersion: '2.0.0' };
  const witnessRunId = 'run-lead-1';
  const eventId = `learning-fresh:run-c1:${randomUUID()}`;
  const sourceEvent = {
    eventId, contributor: 'dm-dvp', projectionVersion: 'l01-case/1', kind: 'run.succeeded',
    runId: witnessRunId, payloadVersion: 2,
    semantics: { clinical: {
      roleId: 'clinical.dm', scenario: 'dvp.distill', roleVersion: '2.0.0',
      artifactRef: 'a'.repeat(64), artifactDigest: 'artifact-v1',
      clinical: { kind: 'run.succeeded', runId: witnessRunId, eventId, contributor: 'dm-dvp', projectionVersion: 'l01-case/1' },
    } },
  } as unknown as LearningCaseSourceEvent;
  const opened = service.learningCaseOpen(signalContext, { sourceEvent, hypothesisKey: 'PENDING_ANALYSIS' });
  assert.equal(opened.case.status, 'PENDING');
  const captured = service.captureSafeAbstract(signalContext, input(opened.case.caseId), undefined, witnessRunId);
  assert.equal(captured.status, 'DELIVERED');
  const visible = service.learningCaseVisible(signalContext, opened.case.caseId);
  assert.equal(visible.status, 'PROPOSED');
  assert.equal(visible.proposal?.knowledgeId, captured.knowledgeId);
  assert.throws(() => service.captureSafeAbstract(signalContext, input(opened.case.caseId), undefined, witnessRunId),
    /LEARNING_CASE_ALREADY_PROPOSED/);
});
