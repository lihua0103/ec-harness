// Five synthetic plugin profiles, real PG-backed service, no model, no direct state writes.
// Metadata is the only input. The QA oracle is fixed separately from the observed correction.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkerKnowledgeReader, searchPluginPinned } from '../lib/cordis.js';
import { buildRunInputManifest } from '../lib/retrieval.js';
import {
  KnowledgeService, buildAcceptanceSuite, clinicalReviewWindow, compareClinicalRows,
  createApprovedAbstractionChecker, digest,
} from '../lib/index.js';

const tenant = { orgId: 'synthetic', region: 'test' };
const operator = { ...tenant, kind: 'operator', actorId: 'release-owner' };
const validator = { ...tenant, kind: 'validator', actorId: 'independent-qc' };
const dispatcher = { ...tenant, kind: 'service', actorId: 'dispatcher' };

// Independently authored holdout expectations. No field keys, study names or captured text.
const expected = {
  'dm-dvp': '复核该访视的必填依据，检查缺失值及方案规定的豁免条件。',
  'dm-listing': '分列来源标记与派生标记，核对批准术语表版本和匹配依据。',
  'ec-clinical-dm-participants': '按实际事件时间核对顺序，保留原始访视标识并单列未知时间。',
  'ec-clinical-dm-viz': '按授权分析人群和受试者唯一键去重，复核重复访视与跨中心计数。',
  'edc-build': '仅拟定条件显示配置，回放触发、未触发与撤销触发时的历史值处理。',
};
const examples = [
  ['dm-dvp', 'dvp.produce', 'clinical.dm', 'OPTIONAL', 'REQUIRED'],
  ['dm-listing', 'listing.produce', 'clinical.medical', 'SOURCE_ONLY', 'DUAL_FLAG'],
  ['ec-clinical-dm-participants', 'participants.produce', 'clinical.pm', 'VISIT_ORDER', 'EVENT_ORDER'],
  ['ec-clinical-dm-viz', 'viz.denominator', 'clinical.stats', 'OBSERVATIONS', 'UNIQUE_SUBJECTS'],
  ['edc-build', 'build.field', 'clinical.edc-builder', 'ALWAYS_VISIBLE', 'CONDITIONAL_DISPLAY'],
];
// Same facet filters as the installed method tools. Keep the platform independent of plugin code.
const filters = {
  'dm-dvp': { topics: ['cases', 'design'], miss: ['template', 'writer'] },
  'dm-listing': { topics: ['medical'], miss: ['pk'] },
  'ec-clinical-dm-participants': { topics: ['page'], miss: ['channel'] },
  'ec-clinical-dm-viz': { topics: ['acceptance'], miss: ['style'] },
  'edc-build': { topics: ['edc-build', 'database-design'], miss: ['parsing'] },
};
const buildCard = {
  scenarioFamily: 'field-design', appliesTo: { pageSet: ['EC'], edcFamilies: ['rave'] },
  evidenceSlots: [{ slot: 'crf-matrix', sourcePriority: ['matrix-workbook', 'reference-als'], requiredWhen: 'compile-form-from-matrix-row' }],
  triage: [{ page: 'EC', rule: 'convention' }], conflictsWith: [],
};
const buildQueries = [
  ['edc-build', 'database-design', 'als'],
  ['edc-build', 'database-design', 'convention'],
  ['edc-build', 'convention'],
];
function worker(t, service, context, runId, snapshot) {
  const home = mkdtempSync(join(tmpdir(), 'synthetic-worker-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, 'binding.json');
  const { records, snapshotDigest } = snapshot;
  writeFileSync(path, JSON.stringify({ runId, context, records, snapshotDigest }));
  const { projectId, pluginId } = context;
  return createWorkerKnowledgeReader(path, service, [{ ...tenant, pluginId, projectIds: [projectId] }]);
}
const claim = 'Matches the separately specified review prompt for this metadata change';
const abstraction = (method) => ({
  applicability: ['Synthetic metadata review after local applicability checks'],
  method, validationStrategy: claim, limitations: ['Not an instruction to update clinical data'],
  syntheticCases: [{ input: 'Missing context', expected: 'Hold for independent review' }], version: '1.0.0',
});

for (const [pluginId, scenario, roleId, before, after] of examples) {
  test(pluginId + ' | clinical correction → independent evidence → new Run only → withdrawal', async (t) => {
    const { topics, miss } = filters[pluginId];
    const build = pluginId === 'edc-build';
    const service = new KnowledgeService(':memory:', {
      safetyChecker: createApprovedAbstractionChecker([{ abstraction: abstraction(expected[pluginId]), topics }]),
    });
    t.after(() => service.close());
    // Listing's medical facet must not replace the authenticated workflow scenario.
    const frozen = pluginId === 'dm-listing' ? { scenario } : {};
    const context = { ...tenant, pluginId, projectId: 'synthetic-study' };
    const aggregate = pluginId === 'ec-clinical-dm-viz';
    const scope = {
      scenario, roleId, baseline: 'baselineS', edc: 'rave', condition: 'localCondition',
      visit: aggregate ? 'NA' : 'visitS', form: aggregate ? 'NA' : 'formS', field: 'privateField',
    };
    const row = (action) => ({ key: 'row1', scope, action });
    const [change] = compareClinicalRows([row(before)], [row(after)], pluginId, 'QC');
    assert.equal(change.state, 'REVIEW');
    const evidence = {
      runId: 'source-run', correctionId: 'corr-synthetic',
      inputDigest: digest(row(before)), artifactDigest: digest(row(after)), artifactRef: digest([pluginId, change]),
    };
    const event = {
      eventId: 'revision:source-run:correction:corr-synthetic', contributor: 'platform-control',
      projectionVersion: 'l01-case/1', kind: 'revision.manual_edited', runId: evidence.runId,
      inputDigest: evidence.inputDigest, artifactDigest: evidence.artifactDigest,
      payloadVersion: 2, semantics: { note: 'QC', evidence, clinical: change.clinical },
    };
    const project = () => service.captureFromProjection(context, { event, disposition: 'PENDING_ANALYSIS' });
    assert.equal(project().duplicate, false);
    assert.equal(project().duplicate, true);
    const records = service.learningCases(context, { status: 'PENDING' });
    assert.equal(records.length, 1);
    assert.deepEqual(records[0].sourceEvent.semantics, event.semantics);
    const [brief] = clinicalReviewWindow(records).cases;
    assert.equal(brief.clinical.roleId, roleId);
    assert.equal(brief.clinical.conflict, false);
    const submitted = service.captureSafeAbstract(context, {
      schemaVersion: 1, sourceCaseId: brief.caseId, idempotencyKey: randomUUID(),
      abstraction: abstraction(brief.clinical.advice), topics, ...(build ? { cardMeta: buildCard } : {}),
    }, 'synthetic-proposer');
    assert.equal(submitted.status, 'DELIVERED', JSON.stringify(submitted));
    const { knowledgeId, revision } = submitted;
    const record = service.get(context, knowledgeId, revision);
    assert.equal(record.state, 'CANDIDATE');
    assert.equal(record.scope, 'plugin');
    assert.deepEqual(record.topics, topics);
    if (build) assert.deepEqual(record.cardMeta, buildCard);
    assert.doesNotMatch(JSON.stringify(record), /synthetic-study|privateField|corr-synthetic|localCondition|SYN-DICT|SYN-FIELD/);

    // Host mapping only. All snapshots, bindings, approval checks and exclusions are service-owned.
    const associations = new Map();
    service.setRunBindingResolver((id) => associations.get(id));
    const bind = (runId, inputManifest) => {
      const binding = service.bindKnowledge(dispatcher, {
        pluginId, projectId: context.projectId, ...frozen, appId: pluginId, appVersion: '1.0.0',
        releaseDigest: digest(['synthetic-application', pluginId]), idempotencyKey: runId,
      });
      associations.set(runId, {
        bindId: binding.bindId, bindDigest: binding.bindDigest, snapshotDigest: binding.snapshot.snapshotDigest, context: binding.snapshot.context, inputManifest,
      });
      return binding;
    };
    const read = (runId) => service.readPinned(context, { pluginId, runId });
    assert.equal(bind('while-pending').snapshot.total, 0);
    const moved = { ...scope, baseline: 'changedBaseline' };
    const [remapped] = compareClinicalRows([row(before)], [{ ...row(after), scope: moved }], pluginId, 'QC');
    const unchanged = compareClinicalRows([row(before)], [row(before)], pluginId, 'QC');
    const facts = { expected: expected[pluginId], remapped: remapped.state, unchangedCount: unchanged.length };
    const suite = buildAcceptanceSuite({
      record, evidence: { documents: { oracle: facts }, sha256: { oracle: digest(facts) } },
      spec: {
        suiteId: 'accept-metadata',
        checks: [{ claim, evidence: 'oracle', pointer: '/expected', op: 'eq', value: record.method }],
        guards: [
          { id: 'no-auto-transfer', group: 'negative', evidence: 'oracle', pointer: '/remapped', op: 'eq', value: 'HOLD' },
          { id: 'no-change', group: 'boundary', evidence: 'oracle', pointer: '/unchangedCount', op: 'eq', value: 0 },
        ],
      },
    });
    const unregister = service.registerValidator(pluginId, suite);
    try {
      await assert.rejects(service.validate(context, knowledgeId, revision, suite.id, operator), /ACTIVATION_NOT_ALLOWED/);
      const validated = await service.validate(context, knowledgeId, revision, suite.id, validator);
      assert.equal(validated.state, 'CANDIDATE');
      assert.equal(validated.validationScope, 'CONTENT_CLAIMS');
      assert.equal(validated.passed, true);
    } finally { unregister(); }
    const reviewer = { ...operator, actorId: 'synthetic-business-reviewer', pluginIds: [pluginId] };
    const accept = principal => service.acceptReviewCandidate(principal, context, knowledgeId, revision);
    assert.throws(() => accept(reviewer), /KNOWLEDGE_REVIEW_NOT_ALLOWED/);
    assert.deepEqual(service.reviewCandidates(reviewer, context), []);
    assert.throws(() => service.publishRelease(operator, {
      pluginId, audience: 'org:synthetic', entries: [{ knowledgeId, revision }], expectedVersion: 0,
    }), /RELEASE_ENTRY_NOT_ACTIVE/);
    service.setClinicalReviewAuthority(request => {
      assert.ok(Object.isFrozen(request) && Object.isFrozen(request.clinical));
      assert.deepEqual(request, {
        ...context, actorId: reviewer.actorId, roleId, scenario, runId: evidence.runId, correctionId: evidence.correctionId,
        artifactRef: evidence.artifactRef, artifactDigest: evidence.artifactDigest, clinical: change.clinical,
      });
      return { source: 'synthetic-posts', capturedAt: '2020-01-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' };
    });
    const [ready] = service.reviewCandidates(reviewer, context, { projectId: context.projectId, candidateId: knowledgeId });
    assert.equal(ready.lifecycle, 'VALIDATED');
    assert.equal(ready.clinicalRoleId, roleId);
    assert.equal(ready.projectId, context.projectId);
    assert.equal(ready.validation.outcome, 'PASSED');
    assert.equal(bind('while-validated').snapshot.total, 0);
    const accepted = accept(reviewer);
    assert.equal(accepted.lifecycle, 'ACTIVE');
    assert.equal(accepted.acceptedEvents.length, 1);
    assert.equal(accepted.acceptedEvents[0].acceptedBy, reviewer.actorId);
    assert.deepEqual(accepted.acceptedEvents[0].receiptDigests, [ready.validation.receiptDigest]);
    assert.equal(service.get(context, knowledgeId, revision).state, 'ACTIVE');
    assert.equal(accept(reviewer).acceptedEvents.length, 1);
    const published = service.publishRelease(operator, {
      pluginId, audience: 'org:synthetic', entries: [{ knowledgeId, revision }], expectedVersion: 0,
    });
    // The trusted review ledger is synthetic. Lifecycle state and withdrawal are read from PG.
    const reader = { ...operator, actorId: 'learning-auditor', pluginIds: [pluginId] };
    const ref = { projectId: context.projectId, caseId: brief.caseId };
    const batch = { pluginId, cases: [ref, ref] }; // replay of a correction cannot double its support
    // Synthetic approved concepts, never copied from source OIDs or supplied by the user.
    const concepts = {
      dictionaryId: 'SYN-DICT', dictionaryVersion: 'V1', baselineClass: 'SYN-BASE',
      visit: aggregate ? 'AGGREGATE-VISITS' : 'SYN-VISIT', form: aggregate ? 'AGGREGATE-FORMS' : 'SYN-FORM',
      field: 'SYN-FIELD', condition: 'SYN-CONDITION',
    };
    const notBeforeMs = 1, expiresAtMs = Date.UTC(2099,0,1);
    const bindingDigest = digest(['clinical-mapping-v1', tenant.orgId, tenant.region, pluginId, ref.projectId,
      ref.caseId, 'synthetic-family', knowledgeId, revision, digest(event), record.contentDigest,
      reviewer.actorId, notBeforeMs, expiresAtMs, concepts]);
    const grant = (request) => {
      assert.deepEqual(request, { ...tenant, actorId: reader.actorId, pluginId, ...ref });
      return {
        authorized: true, familyId: 'synthetic-family', original: true, use: 'LEARNING',
        review: {
          independent: true, reviewerId: reviewer.actorId, caseId: ref.caseId, knowledgeId, revision,
          sourceDigest: digest(event), contentDigest: record.contentDigest,
          mapping: { state: 'APPROVED', notBeforeMs, expiresAtMs, concepts, bindingDigest },
        },
      };
    };
    assert.throws(() => service.clinicalPatterns(reader, batch, () => ({ authorized: false })),
      /CLINICAL_PATTERN_FORBIDDEN/);
    assert.throws(() => service.clinicalPatterns({ ...reader, pluginIds: [] }, batch, grant),
      /CLINICAL_PATTERN_FORBIDDEN/);
    const patterns = service.clinicalPatterns(reader, batch, grant);
    assert.equal(patterns.length, 1);
    assert.equal(patterns[0].basis, 'MAPPED_CONCEPTS');
    assert.equal(patterns[0].reason, 'SINGLE_FAMILY');
    assert.equal(patterns[0].state, 'PENDING');
    assert.equal(patterns[0].caseCount, 1);
    assert.deepEqual(patterns[0].outcomes, [{ after, caseCount: 1, familyCount: 1 }]);
    assert.doesNotMatch(JSON.stringify(patterns), /synthetic-study|privateField|corr-synthetic|localCondition|SYN-DICT|SYN-FIELD/);
    assert.equal(read('while-pending').items.length, 0);
    // Fully scoped caller, exercising the service filters, not the model or plugin dispatcher.
    const search = (runId, query) => service.searchPinnedForRun(context, runId, {
      states: ['ACTIVE'], topics: query, limit: build ? 32 : 100,
    });
    assert.deepEqual(search('while-pending', topics).items, []);
    const next = bind('next-run', build ? buildRunInputManifest(['matrix-workbook']) : undefined);
    assert.equal(next.release.releaseId, published.release.releaseId);
    const result = read('next-run');
    assert.equal(result.evidence.status, 'BOUND');
    assert.deepEqual(result.items.map(r => r.method), [expected[pluginId]]);
    assert.equal(result.evidence.returned[0].contentDigest, record.contentDigest);
    const queries = build ? buildQueries : [topics];
    for (const query of queries) {
      const hit = search('next-run', query);
      assert.deepEqual(hit.items.map(r => r.contentDigest), [record.contentDigest]);
      assert.deepEqual(hit.missingSlots, []);
    }
    assert.deepEqual(search('next-run', miss).items, []);
    assert.equal(next.snapshot.context.scenario, frozen.scenario);
    const readerPort = worker(t, service, next.snapshot.context, 'next-run', next.snapshot);
    const host = { get: () => readerPort, clinicalKnowledge: service };
    const pluginSearch = (terms) => searchPluginPinned(host, { pluginId }, 'next-run', {
      states: ['ACTIVE'], topics: terms, limit: 100,
    }, pluginId === 'dm-listing' ? 'medical' : undefined);
    if (!build) {
      const page = pluginSearch(topics);
      assert.deepEqual(page.items.map(r => r.method), [expected[pluginId]]);
      assert.equal('bind' in page, false);
      assert.deepEqual(pluginSearch(miss).items, []);
    } else {
      for (const query of buildQueries) {
        const methods = readerPort.read(pluginId, query);
        assert.deepEqual(methods.map(item => item.edcFamilies), [['rave']]);
        assert.deepEqual(methods.map(item => item.method), [expected[pluginId]]);
        assert.ok(methods.every(item => !item.edcFamilies.includes('other') && !item.edcFamilies.includes('any')));
      }
      assert.deepEqual(readerPort.read(pluginId, miss), []);
      const incomplete = bind('no-matrix', buildRunInputManifest(['protocol']));
      assert.deepEqual(search('no-matrix', topics).missingSlots.map(x => x.knowledgeId), [knowledgeId]);
      const blocked = worker(t, service, context, 'no-matrix', incomplete.snapshot);
      assert.deepEqual(blocked.read(pluginId, buildQueries[0]), []);
    }
    // A deterministic consumer cites the exact returned revision, not a claim of actual model use.
    const cited = service.cite(context, 'next-run', next.snapshot,
      result.items.map(({ knowledgeId, revision }) => ({ knowledgeId, revision })));
    assert.equal(cited.recorded.length, 1);
    service.withdrawRelease(operator, published.release.releaseId, 'Synthetic rule no longer applicable');
    assert.deepEqual(service.clinicalPatterns(reader, batch, grant), []);
    assert.deepEqual(search('next-run', queries[0]).items, []);
    if (build) assert.deepEqual(readerPort.read(pluginId, buildQueries[0]), []);
    else assert.deepEqual(pluginSearch(topics).items, []);
    const reread = read('next-run');
    assert.equal(reread.items.length, 0);
    assert.deepEqual(reread.evidence.excluded.map(x => x.reason), ['WITHDRAWN']);
    assert.ok(service.citations(context, 'next-run').some(c => c.knowledgeId === knowledgeId && c.revision === revision));
    assert.equal(bind('post-withdrawal').snapshot.total, 0);
  });
}
