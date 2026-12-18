import assert from 'node:assert/strict';
import test from 'node:test';
import { KnowledgeService, type KnowledgeStoreLike } from '../src/service.ts';
import type { ProjectionRecord } from '../src/store.ts';
import type { LearningCaseRecord, LearningCaseSourceEvent } from '../src/learning.ts';
import { digest } from '../src/schema.ts';

const context = { pluginId: 'dm-dvp', projectId: 'P1', orgId: 'ORG', region: 'CN' };
const clinical = {
  scenario: 'dvp.produce', roleId: 'clinical.dm-programmer', edc: 'RAVE', baseline: 'V1',
  visit: 'V12', form: 'LAB', field: 'URINE', condition: 'SCHEDULED',
  before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'QC' as const,
};
const evidence = { runId: 'private-run', correctionId: 'corr-1', inputDigest: digest('input'), artifactDigest: digest('artifact') };
const event: LearningCaseSourceEvent = {
  eventId: 'revision:private-run:correction:corr-1', runId: evidence.runId, contributor: 'platform-control',
  projectionVersion: 'l01-case/1', kind: 'revision.manual_edited', payloadVersion: 2,
  inputDigest: evidence.inputDigest, artifactDigest: evidence.artifactDigest,
  semantics: { note: 'QC', clinical, evidence },
};

function fixture() {
  let cases: LearningCaseRecord[] = [];
  let projections: ProjectionRecord[] = [];
  const store = {
    flags: () => undefined,
    transaction: <T>(action: () => T) => {
      const previous = [cases.length, projections.length];
      try { return action(); }
      catch (error) {
        cases = cases.slice(0, previous[0]);
        projections = projections.slice(0, previous[1]);
        throw error;
      }
    },
    projection: (key: string) => projections.find((p) => p.projectionKey === key),
    recordProjection: (row: ProjectionRecord) => { projections.push(row); },
    learningCaseByEventKey: (tenant: typeof context, plugin: string, id: string, hypothesis: string) =>
      cases.find(c => c.orgId === tenant.orgId && c.region === tenant.region && c.pluginId === plugin
        && c.sourceEvent.eventId === id && c.hypothesisKey === hypothesis),
    learningCaseGet: (id: string) => cases.find((c) => c.caseId === id),
    learningCaseInsert: (row: LearningCaseRecord) => { cases.push(row); },
  };
  const service = new KnowledgeService(store as unknown as KnowledgeStoreLike);
  const send = (source = event, ctx = context) =>
    service.captureFromProjection(ctx, { event: source, disposition: 'PENDING_ANALYSIS' });
  return { store, send, rows: () => ({ cases, projections }) };
}

test('结构化投影保留完整的项目个案，投影表不出现 Run、访问位置或正文', () => {
  const { send, rows } = fixture();
  const first = send();
  assert.equal(first.duplicate, false);
  assert.deepEqual(send(), { ...first, duplicate: true });
  assert.equal(rows().cases.length, 1);
  assert.equal(rows().projections.length, 1);
  assert.equal(rows().cases[0].hypothesisKey, 'PENDING_ANALYSIS');
  assert.deepEqual(rows().cases[0].sourceEvent, event);
  assert.doesNotMatch(JSON.stringify(rows().projections), /private-run|URINE|corr-1|SCHEDULED/);
  assert.throws(() => send({ ...event, semantics: { ...event.semantics!, clinical: { ...clinical, visit: 'V14' } } }),
    /LEARNING_CASE_EVENT_CONFLICT/);
  assert.throws(() => send(event, { ...context, projectId: 'P2' }), /LEARNING_CASE_EVENT_CONFLICT/);
  assert.throws(() => send({ ...event, semantics: { ...event.semantics!, note: 'forbidden' } }),
    /LEARNING_CASE_SOURCE_INVALID/);
  assert.equal(rows().cases.length, 1);
  assert.equal(rows().projections.length, 1);
});

test('不同组织或区域的同事件分别开立，插件错配导致整次投影失败', () => {
  const { send, rows } = fixture();
  assert.throws(() => send(event, { ...context, pluginId: 'dm-listing' }), /LEARNING_CASE_SOURCE_INVALID/);
  assert.equal(rows().projections.length, 0);
  const results = [send(), send(event, { ...context, orgId: 'other' }), send(event, { ...context, region: 'EU' })];
  assert.equal(new Set(results.map((result) => result.projectionKey)).size, 3);
  assert.equal(new Set(rows().projections.map((p) => p.eventId)).size, 3);
  assert.equal(rows().cases.length, 3);
});

test('开案失败回滚投影，重试仍能完整开案', () => {
  const { send, rows, store } = fixture();
  const insert = store.learningCaseInsert;
  store.learningCaseInsert = () => { throw new Error('SYNTHETIC_STORAGE_FAILURE'); };
  assert.throws(() => send(), /SYNTHETIC_STORAGE_FAILURE/);
  assert.deepEqual(rows(), { cases: [], projections: [] });
  store.learningCaseInsert = insert;
  assert.equal(send().duplicate, false);
  assert.deepEqual(rows().cases[0].sourceEvent, event);
});

test('非结构化 WP-B 旧纠正和审阅语义不丢失，全局旧键保持不变', () => {
  const { send, rows } = fixture();
  const manual = { ...event, semantics: { note: 'old note', evidence } };
  const review = {
    ...event, kind: 'review.commented' as const, eventId: 'review:commented',
    semantics: { note: 'comment', evidence: { runId: event.runId, reviewId: 'review-1' } },
  };
  for (const source of [manual, review]) {
    const { eventId, contributor, projectionVersion } = source;
    assert.equal(send(source).projectionKey, digest({ eventId, contributor, projectionVersion }));
    assert.equal(send(source).duplicate, true);
    assert.deepEqual(rows().cases.at(-1)?.sourceEvent, source);
  }
});
