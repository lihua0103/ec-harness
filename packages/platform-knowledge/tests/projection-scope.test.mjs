/** 合成投影经过真实 PG 存储，覆盖先过滤后分页、范围内认领和无归属历史记录。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KnowledgeService, KnowledgeStore, digest } from '../lib/index.js';

const context = { orgId: 'synthetic', region: 'CN', pluginId: 'dm-dvp', projectId: 'one' };
const principal = { actorId: 'analyst', orgId: context.orgId, region: context.region, pluginIds: [context.pluginId] };
const event = id => ({
  eventId: id, runId: id, contributor: 'platform-control', projectionVersion: 'l01-case/1', kind: 'run.failed',
});
const zero = { delivered: 0, pendingAnalysis: 0, claimed: 0, candidate: 0, noReusable: 0 };

test('投影列表、指标、重放、认领均绑定到授权组织、区域、插件与项目', t => {
  const store = new KnowledgeStore(':memory:');
  const service = new KnowledgeService(store);
  t.after(() => service.close());
  const payload = { event: event('owned'), disposition: 'PENDING_ANALYSIS' };
  const { projectionKey } = service.captureFromProjection(context, payload);
  assert.equal(service.captureFromProjection(context, payload).duplicate, true);
  for (const [index, delta] of [
    { projectId: 'two' }, { orgId: 'other' }, { region: 'EU' }, { pluginId: 'another' },
  ].entries()) {
    const other = { ...context, ...delta };
    const reviewer = { ...principal, orgId: other.orgId, region: other.region, pluginIds: [other.pluginId] };
    assert.deepEqual(service.projectionMetrics(other), zero);
    assert.deepEqual(service.listProjections(other), []);
    assert.equal(service.claimProjection(other, projectionKey, reviewer), undefined);
    assert.throws(() => service.captureFromProjection(other, payload), /LEARNING_CASE_EVENT_CONFLICT/);
    service.captureFromProjection(other, { event: event('unrelated-' + index) });
    assert.deepEqual(service.projectionMetrics(other), { ...zero, delivered: 1, noReusable: 1 });
  }
  const unbound = { ...context, projectId: undefined };
  assert.deepEqual(service.listProjections(unbound), []);
  assert.deepEqual(service.projectionMetrics(unbound), zero);
  assert.equal(service.claimProjection(unbound, projectionKey, principal), undefined);
  for (const delta of [{ orgId: 'other' }, { region: 'EU' }, { pluginIds: [] }]) {
    assert.equal(service.claimProjection(context, projectionKey, { ...principal, ...delta }), undefined);
  }
  assert.equal(store.projection(projectionKey).claimant, undefined);
  assert.deepEqual(service.listProjections(context, { limit: 1 }).map(row => row.eventId), ['owned']);
  assert.deepEqual(service.listProjections(context, { outcome: 'NO_REUSABLE_CONCLUSION' }), []);
  assert.deepEqual(service.projectionMetrics(context), { ...zero, delivered: 1, pendingAnalysis: 1 });
  const claimed = service.claimProjection(context, projectionKey, principal);
  assert.equal(claimed.claimant, principal.actorId);
  assert.equal(service.claimProjection(context, projectionKey, { ...principal, actorId: 'late' }).claimant, principal.actorId);
  assert.deepEqual(service.projectionMetrics(context), { ...zero, delivered: 1, claimed: 1 });
});

test('临床投影不向复盘面披露范围摘要、来源指纹或原始 Run，历史孤立行无权查看或认领', t => {
  const store = new KnowledgeStore(':memory:');
  const service = new KnowledgeService(store);
  t.after(() => service.close());
  const source = clinicalEvent();
  const { projectionKey } = service.captureFromProjection(context, { event: source, disposition: 'PENDING_ANALYSIS' });
  const raw = store.projection(projectionKey);
  assert.ok(raw.detail.projectionScopeV1 && raw.detail.sourceDigest);
  const legacy = {
    ...event('legacy'), projectionKey: 'legacy', pluginId: context.pluginId, createdAt: '2100-01-01T00:00:00Z',
    outcome: 'PENDING_ANALYSIS', detail: { runId: 'legacy', note: JSON.stringify(raw.detail), nested: raw.detail },
  };
  store.recordProjection(legacy);
  service.learningCaseOpen(context, { sourceEvent: event('legacy'), hypothesisKey: 'PENDING_ANALYSIS' });
  const visible = service.listProjections(context, { limit: 1 });
  assert.equal(visible[0].projectionKey, projectionKey);
  assert.doesNotMatch(JSON.stringify(visible), /projectionScopeV1|sourceDigest|private-|corr-1/);
  assert.equal(service.claimProjection(context, 'legacy', principal), undefined);
  assert.deepEqual(service.projectionMetrics(context), { ...zero, delivered: 1, pendingAnalysis: 1 });
  assert.deepEqual(service.listProjections({ ...context, projectId: 'two' }), []);
  assert.deepEqual(service.projectionMetrics({ ...context, projectId: 'two' }), zero);
  assert.equal(store.projection('legacy').claimant, undefined);
});

function clinicalEvent() {
  const evidence = { runId: 'private-run', correctionId: 'corr-1', inputDigest: digest('in'), artifactDigest: digest('out') };
  const clinical = {
    scenario: 'dvp.produce', roleId: 'clinical.dm', edc: 'RAVE', baseline: 'V1', visit: 'V12',
    form: 'LAB', field: 'private-field', condition: 'SCHEDULED', before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'QC',
  };
  return {
    ...event('revision:private-run:correction:corr-1'), runId: evidence.runId,
    inputDigest: evidence.inputDigest, artifactDigest: evidence.artifactDigest,
    kind: 'revision.manual_edited', payloadVersion: 2, semantics: { note: 'QC', evidence, clinical },
  };
}

test('暂停学习阻止直接临床开案与投影，保留已存个案，恢复后可幂等投递', t => {
  const service = new KnowledgeService(':memory:');
  t.after(() => service.close());
  const operator = { ...principal, kind: 'operator' };
  const input = { sourceEvent: clinicalEvent(), hypothesisKey: 'PENDING_ANALYSIS' };
  const open = () => service.learningCaseOpen(context, input);
  const project = () => service.captureFromProjection(context, { event: input.sourceEvent, disposition: 'PENDING_ANALYSIS' });
  service.setLearningEnabled(operator, false);
  assert.throws(open, /LEARNING_DISABLED/);
  assert.throws(project, /LEARNING_DISABLED/);
  assert.deepEqual(service.learningCases(context), []);
  assert.deepEqual(service.projectionMetrics(context), zero);
  service.setLearningEnabled(operator, true);
  service.setTenantLearningEnabled(operator, context, false);
  assert.throws(open, /LEARNING_DISABLED/);
  assert.throws(project, /LEARNING_DISABLED/);
  service.setTenantLearningEnabled(operator, context, true);
  const { case: original, duplicate } = open();
  assert.equal(duplicate, false);
  service.setTenantLearningEnabled(operator, context, false);
  assert.deepEqual(service.learningCases(context), [original]);
  assert.throws(open, /LEARNING_DISABLED/);
  service.setTenantLearningEnabled(operator, context, true);
  assert.deepEqual(open(), { case: original, duplicate: true });
  assert.equal(project().duplicate, false);
  assert.equal(service.learningCases(context).length, 1);
});
