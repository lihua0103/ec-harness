import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/service.ts';
import { digest } from '../src/schema.ts';
import { validationFacts } from '../src/read-facts/citation-facts.ts';
import { registerProfileExtraction } from '../src/profile/index.ts';
import { confirmProjectProfile } from '../src/pg/store/profile-confirm.ts';
import { PROFILE_FIELD_KEYS } from '../src/profile/project-profile.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const tenant = { orgId: 'synthetic-org', region: 'test' };
const context = { ...tenant, pluginId: 'dm-dvp', projectId: 'synthetic-project' };
const principal = { ...tenant, actorId: 'dispatcher', kind: 'service' };
const input = { pluginId: context.pluginId, projectId: context.projectId, appId: context.pluginId,
  appVersion: '1.0.0', releaseDigest: 'c'.repeat(64) };
const refs = ['alpha', 'beta'].map(knowledgeId => ({ knowledgeId, revision: 1, contentDigest: digest(knowledgeId) }));
const snapshot = { context, records: refs, snapshotDigest: digest({ context, records: refs }) };
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'knw-integrity-'));
  const path = join(home, 'knowledge.sqlite');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const open = () => {
    const service = new KnowledgeService(path, { safetyChecker: safeChecker });
    t.after(() => service.close());
    return service;
  };
  return { path, open };
}
function expectCounts(service, run, n) {
  assert.equal(service.citations(context, run).length, n);
  const usage = service.store.usageFactsFor(run);
  assert.equal(usage.length, n);
  assert.ok(usage.every(fact => fact.kind === 'CITED'));
}

test('Citations reject a bad first, middle or last item and roll back both ledgers on write interruption', t => {
  const service = fixture(t).open();
  const run = 'run-batch';
  const cite = rows => service.cite(context, run, snapshot, rows);
  for (const at of [0, 1, 2]) {
    const rows = [...refs];
    rows.splice(at, 0, { knowledgeId: 'invalid', revision: null });
    assert.throws(() => cite(rows), /CITATION_INVALID/);
    expectCounts(service, run, 0);
  }
  assert.equal(cite([...refs, { ...refs[1], contentDigest: digest('wrong') }]).recorded.length, 0);
  expectCounts(service, run, 0);
  const original = service.store.usageFactRecord.bind(service.store);
  service.store.usageFactRecord = fact => {
    if (fact.knowledge.knowledgeId === 'beta') throw Error('synthetic interruption');
    return original(fact);
  };
  assert.throws(() => cite(refs), /synthetic interruption/);
  expectCounts(service, run, 0);
  service.store.usageFactRecord = original;
  assert.equal(cite(refs).recorded.length, 2);
  assert.equal(cite(refs).existing.length, 2);
  expectCounts(service, run, 2);
  assert.equal(Number(service.store.getConnection().query('SELECT COUNT(*) AS n FROM knowledge_usage_fact_scope')[0].n), 2);
});

test('Repair a historical CITED gap from the original receipt without attributing the retry actor', t => {
  const service = fixture(t).open();
  const runId = 'run-old';
  const citedAt = '2026-01-01T12:00:00.000Z';
  service.store.recordCitation({ ...refs[0], runId, snapshotDigest: snapshot.snapshotDigest, citedBy: 'original', citedAt }, tenant);
  assert.equal(service.cite(context, runId, snapshot, [refs[0]], 'new-actor').existing.length, 1);
  expectCounts(service, runId, 1);
  const [fact] = service.store.usageFactsFor(runId);
  assert.equal(fact.roleId, 'original');
  assert.equal(fact.observation.at, citedAt);
});

test('Authorized role and actor are independent and a retry cannot change either field', t => {
  const service = fixture(t).open();
  const runId = 'role-run';
  service.cite(context, runId, snapshot, [refs[0]], 'operator-a', 'clinical.dm');
  for (const [actor, role] of [['operator-b', 'clinical.dm'], ['operator-a', 'clinical.qc']])
    assert.throws(() => service.cite(context, runId, snapshot, [refs[0]], actor, role), /CITATION_RECEIPT_MISMATCH/);
  assert.equal(service.cite(context, runId, snapshot, [refs[0]], 'operator-a', 'clinical.dm').existing.length, 1);
  expectCounts(service, runId, 1);
  assert.equal(service.store.usageFactsFor(runId)[0].roleId, 'clinical.dm');
  assert.equal(service.citations(context, runId)[0].citedBy, 'operator-a');
});

test('Concurrent PG citation retries leave one fact and one dimension row per original receipt', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const service = f.open();
  const runId = 'run-race';
  const workers = [0, 1].map(() => fork(new URL('./fixtures/citation-worker.mjs', import.meta.url), [f.path],
    { execArgv: ['--import', import.meta.resolve('tsx')] }));
  t.after(() => workers.forEach(worker => { if (worker.connected) worker.disconnect(); }));
  const exits = workers.map(worker => once(worker, 'exit'));
  await Promise.all(workers.map(worker => once(worker, 'message')));
  const results = workers.map(worker => once(worker, 'message'));
  workers.forEach((worker, i) => worker.send({ runId, snapshot, actor: 'actor-' + i }));
  assert.deepEqual((await Promise.all(results)).map(([result]) => result.inserted).sort(), [0, 2]);
  assert.ok((await Promise.all(exits)).every(([code]) => code === 0));
  expectCounts(service, runId, 2);
  const facts = service.store.usageFactsFor(runId);
  assert.equal(new Set(facts.map(fact => fact.roleId)).size, 1);
});

test('Validation projection keeps the latest attempt separate from same-digest, unexpired, successful evidence', () => {
  const now = Date.parse('2026-05-01T00:00:00Z');
  const good = { id: 'a', passed: true, scope: 'CONTENT_CLAIMS', digest: 'current', recordedAt: '2026-04-01T00:00:00Z' };
  const failed = { ...good, id: 'z', passed: false, scope: 'TOOL_REGRESSION_ONLY' };
  const stale = { ...good, id: 'stale', digest: 'old' };
  const expired = { ...good, id: 'expired', expiresAt: '2026-05-01T00:00:00Z' };
  const evaluate = rows => validationFacts(rows, 'current', now);
  for (const rows of [[good, failed], [failed, good]]) {
    const facts = evaluate(rows);
    assert.equal(facts.validationReceiptId, good.id);
    assert.equal(facts.validationScope, good.scope);
    assert.equal(facts.lastValidationAttempt.passed, false);
    assert.equal(facts.lastValidationAttempt.id, failed.id);
  }
  for (const row of [failed, stale, expired, { ...good, expiresAt: 'invalid' }, { ...good, recordedAt: '2100-01-01' }])
    assert.equal(evaluate([row]).validationScope, undefined);
});

function addProfile(service, edcFamily, seed) {
  const document = Object.fromEntries(PROFILE_FIELD_KEYS.map(key => [key,
    key === 'edcFamily' ? { value: edcFamily, confidence: 'high', evidence: [] } : { value: null, confidence: 'unknown', evidence: [] }]));
  const conn = service.store.getConnection();
  const { revision } = registerProfileExtraction(conn, {
    projectId: context.projectId, inputDigest: seed.repeat(64), actor: 'synthetic-extractor',
    protocolVersion: 'v1', alsVersion: 'v1', document,
  });
  confirmProjectProfile(conn, { projectId: context.projectId, revision, actor: 'independent-qc', reason: 'synthetic review' });
}
const card = family => ({
  scenarioFamily: 'rule-design', appliesTo: { pageSet: ['EC'], edcFamilies: [family] },
  evidenceSlots: [{ slot: 'rule-source', sourcePriority: ['protocol'], requiredWhen: 'always' }],
  triage: [{ page: 'EC', rule: 'rule-1' }], conflictsWith: [],
});
function insertRecord(service, knowledgeId, edc, family) {
  const record = service.store.insert({ ...tenant, pluginId: context.pluginId, scope: 'plugin', kind: 'technical_method',
    knowledgeId, title: 'synthetic', problemSignal: 'synthetic', cause: 'synthetic', method: 'synthetic', scenarios: [],
    edc, topics: [], preconditions: [], notApplicable: [], counterexamples: [], sources: [],
    ...(family ? { cardMeta: card(family) } : {}) }, 0);
  service.store.setState(knowledgeId, record.revision, 'ACTIVE', 'synthetic fixture');
}
function associate(service, binding) {
  service.setRunBindingResolver(() => ({
    context, bindId: binding.bindId, bindDigest: binding.bindDigest, bindingEpoch: binding.bindingEpoch,
    snapshotDigest: binding.snapshot.snapshotDigest,
  }));
}

test('Profile is immutable across instances and new generations use the newly confirmed profile, including FTS', t => {
  const f = fixture(t);
  const service = f.open();
  addProfile(service, 'Rave', 'a');
  insertRecord(service, 'rave-card', [], 'rave');
  insertRecord(service, 'zelta-card', [], 'zelta');
  insertRecord(service, 'any-card', ['any'], 'any');
  insertRecord(service, 'empty', []);
  insertRecord(service, 'conflict', ['Zelta'], 'rave');
  const old = service.bindKnowledge(principal, input);
  assert.equal(old.profileBasis.revision, 1);
  const ids = result => result.items.map(item => item.knowledgeId).sort();
  const query = { query: 'synthetic' };
  // ARCH-07：empty 记录无 EDC 标签与声明，按记录侧未知保留并披露（不再因未知排除）。
  assert.deepEqual(ids(service.search({ ...context, edc: 'rave' }, query)), ['any-card', 'empty', 'rave-card']);
  const unknownTagged = service.search({ ...context, edc: 'rave' }, query).items.find(item => item.knowledgeId === 'empty');
  assert.equal(unknownTagged.applicabilityUnknown, true, '未知候选在条目上如实标注');
  addProfile(service, 'Zelta', 'b');
  const another = f.open();
  const read = () => another.readPinned(context, { ...query, runId: 'source-run', pluginId: context.pluginId });
  associate(another, old);
  assert.deepEqual(ids(read()), ['any-card', 'empty', 'rave-card']);
  assert.equal(read().profileBasis.revision, 1);
  assert.equal(another.store.profileForRetrieval(context.projectId, old.issuedAt).revision, 1);
  const next = another.bindKnowledge(principal, input);
  associate(another, next);
  assert.equal(read().profileBasis.revision, 2);
  assert.deepEqual(ids(read()), ['any-card', 'empty', 'zelta-card']);
  assert.deepEqual(ids(another.search(context, query)), ['any-card', 'empty', 'zelta-card']);
  const get = another.store.optionalSnapshot.bind(another.store);
  another.store.optionalSnapshot = key => key.startsWith('binding-profile:') ? undefined : get(key);
  assert.throws(read, /BIND_STALE/);
});

test('Safe proposals use only the source run EDC even after a profile change and reject client-supplied EDC', t => {
  const service = fixture(t).open();
  addProfile(service, 'Rave', 'a');
  const old = service.bindKnowledge(principal, input);
  associate(service, old);
  addProfile(service, 'Zelta', 'b');
  const sourceCaseId = service.learningCaseOpen(context, {
    sourceEvent: { eventId: 'evt', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'source-run' },
    hypothesisKey: 'PENDING_ANALYSIS',
  }).case.caseId;
  const payload = { schemaVersion: 1, sourceCaseId, idempotencyKey: randomUUID(),
    abstraction: safeSeed('method').abstraction, cardMeta: card('rave') };
  const submit = ctx => service.captureSafeAbstract(ctx, payload, 'synthetic-proposer', 'source-run');
  assert.equal(submit({ ...context, edc: 'rave' }).status, 'NO_OUTPUT');
  const result = submit(context);
  assert.equal(result.status, 'DELIVERED');
  const candidate = service.get(context, result.knowledgeId, result.revision);
  assert.equal(candidate.kind, 'edc_method');
  assert.deepEqual(candidate.edc, ['rave']);
  assert.equal(candidate.contentDigest, result.contentDigest);
  assert.equal(submit(context).contentDigest, result.contentDigest);
});
