// Synthetic corrections only. The test binds each approved mapping to the source event.
import assert from 'node:assert/strict';
import test from 'node:test';
import { clinicalAdvice, clinicalReviewWindow, digest, summarizeClinicalPatterns } from '../lib/index.js';

const concepts = {
  dictionaryId: 'SYN-TERM', dictionaryVersion: 'v2', baselineClass: 'BL-2', visit: 'W6',
  form: 'CHEMISTRY', field: 'SERUM', condition: 'PLANNED',
};

function sample(id, patch = {}, terms = {}, familyId = 'family-' + id) {
  const runId = 'run-' + id;
  const correctionId = 'edit-' + id;
  const knowledgeId = 'know-' + id;
  const clinical = {
    roleId: 'clinical.dm', scenario: 'dvp.produce', edc: 'RAVE1', baseline: 'source-' + id, visit: 'visit-' + id,
    form: 'form-' + id, field: 'field-' + id, condition: 'condition-' + id, before: 'OPTIONAL',
    after: 'REQUIRED', reasonCode: 'PROTOCOL', ...patch,
  };
  const row = {
    caseId: id, orgId: 'ORG', region: 'EU', pluginId: 'dm-dvp', projectId: 'project-' + id, status: 'PROPOSED',
    sourceEvent: {
      contributor: 'platform-control', projectionVersion: 'l01-case/1', eventId: `revision:${runId}:correction:${correctionId}`,
      runId, kind: 'revision.manual_edited', payloadVersion: 2,
      artifactDigest: digest([runId]),
      semantics: { note: 'PROTOCOL', evidence: { runId, correctionId, artifactDigest: digest([runId]),
        artifactRef: digest([runId, correctionId]) }, clinical },
    },
    hypothesisKey: 'CORRECTION', createdAt: '2026-12-17', updatedAt: '2026-12-17',
    proposal: { sourceCaseId: id, knowledgeId, revision: 1, proposedBy: 'author', proposedAt: '2026-12-17' },
  };
  const reviewerId = 'independentQC';
  const contentDigest = digest([knowledgeId]);
  const mapped = { ...concepts, ...terms };
  const expiresAtMs = Date.UTC(2099, 0, 1);
  const bindingDigest = digest(['clinical-mapping-v1', row.orgId, row.region, row.pluginId, row.projectId,
    id, familyId, knowledgeId, 1, digest(row.sourceEvent), contentDigest, reviewerId, 1, expiresAtMs, mapped]);
  const proof = {
    authorized: true, caseId: id, familyId, knowledgeId, revision: 1, reviewerId, contentDigest,
    state: 'ACTIVE', original: true, independent: true, use: 'LEARNING',
    mapping: { state: 'APPROVED', notBeforeMs: 1, expiresAtMs, concepts: mapped, bindingDigest },
  };
  return { row, proof };
}

const alternative = { roleId: 'clinical.dbd', after: 'CONDITIONAL' };
function summarize(...samples) {
  const evidence = new Map(samples.map(s => [s.row, s.proof]));
  return summarizeClinicalPatterns([...evidence.keys()], row => evidence.get(row));
}

test('same approved context: a dissenting role holds all groups without pooling counts or disclosing mappings', () => {
  const a = sample('a'), b = sample('b'), c = sample('c', alternative), d = sample('d', { roleId: 'clinical.qc' });
  const out = summarize(a, b, c, d);
  assert.deepEqual(out, summarize(d, c, b, a));
  assert.equal(out.length, 3);
  for (const group of out) {
    assert.equal(group.reason, 'CONFLICT');
    assert.equal(group.state, 'PENDING');
    const n = group.roleId === 'clinical.dm' ? 2 : 1;
    assert.equal(group.familyCount, n);
    assert.equal(group.caseCount, n);
    assert.deepEqual(group.outcomes, [{
      after: group.roleId === 'clinical.dbd' ? 'CONDITIONAL' : 'REQUIRED', caseCount: n, familyCount: n,
    }]);
  }
  assert.doesNotMatch(JSON.stringify(out), /family-|project-|know-|independentQC|SYN-TERM|CHEMISTRY|field-/);
});

test('agreement across roles adds no support to another group, even for the same project family', () => {
  const a = sample('a'), b = sample('b'), c = sample('c', { roleId: 'clinical.dbd' }, {}, 'family-a');
  const out = summarize(a, b, c);
  assert.deepEqual(out.find(g => g.roleId === 'clinical.dm'), summarize(a, b)[0]);
  assert.deepEqual(out.find(g => g.roleId === 'clinical.dbd'), summarize(c)[0]);
  assert.equal(summarize(c)[0].reason, 'SINGLE_FAMILY');
});

test('distinct concept, version, baseline, scenario, EDC or previous action cannot create a cross-role conflict', () => {
  const a = sample('a'), b = sample('b');
  const separated = [
    ...Object.keys(concepts).map(key => sample('c', alternative, { [key]: 'OTHER-CODE' })),
    ...[{ scenario: 'dvp.revise' }, { edc: 'ZELTA' }, { before: 'REQUIRED' }].map(p => sample('c', { ...alternative, ...p })),
  ];
  for (const c of separated) {
    const out = summarize(a, b, c);
    assert.equal(out.length, 2);
    assert.deepEqual(out.find(g => g.roleId === 'clinical.dm'), summarize(a, b)[0]);
    assert.equal(out.find(g => g.roleId === 'clinical.dbd').reason, 'SINGLE_FAMILY');
  }
});

test('withdrawn, unverified, expired, held-out or excluded evidence never creates a conflict', () => {
  const a = sample('a'), b = sample('b');
  const expected = summarize(a, b);
  assert.equal(expected[0].reason, 'REVIEW');
  for (const change of [{ state: 'REVOKED' }, { independent: false }, { original: false }, { use: 'EXCLUDED' },
    { mapping: { state: 'REVOKED' } }, { mapping: { state: 'APPROVED', notBeforeMs: 1, expiresAtMs: 2 } }]) {
    const c = sample('c', alternative);
    Object.assign(c.proof, change);
    assert.deepEqual(summarize(a, b, c), expected);
  }
  const c = sample('c', alternative);
  const held = sample('d', alternative, {}, 'family-c');
  held.proof.use = 'HOLDOUT';
  assert.deepEqual(summarize(a, b, c, held), expected);
  assert.deepEqual(summarize(held, c, a, b), expected);
});

test('unmapped historical data stays role-specific and cannot contradict a mapped group', t => {
  const mode = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development';
  t.after(() => { if (mode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = mode; });
  const a = sample('a'), b = sample('b'), c = sample('c', alternative);
  delete c.proof.mapping;
  assert.deepEqual(summarize(a, b, c).find(g => g.roleId === 'clinical.dm'), summarize(a, b)[0]);
  delete a.proof.mapping;
  delete b.proof.mapping;
  const out = summarize(a, b, c);
  assert.equal(out.length, 2);
  assert.ok(out.every(g => g.basis === 'ACTION_ONLY' && g.reason !== 'CONFLICT'));
});

test('role checks cover 27 allowed scenario-role pairs without broadening the nine source roles', () => {
  const dvp = ['dm', 'dbd', 'stats', 'qc'];
  const listing = ['dm', 'dbd', 'stats', 'medical'];
  const scenarios = [
    ['dvp.produce', 'OPTIONAL', 'REQUIRED', [...dvp, 'dm-programmer', 'dm-lead', 'medical']],
    ['dvp.revise', 'OPTIONAL', 'REQUIRED', dvp],
    ['listing.produce', 'SOURCE_ONLY', 'DUAL_FLAG', [...listing, 'qc']],
    ['listing.rerun-batch', 'SOURCE_ONLY', 'DUAL_FLAG', listing],
    ['participants.produce', 'VISIT_ORDER', 'EVENT_ORDER', ['pm', 'dm', 'stats', 'qc']],
    ['viz.denominator', 'OBSERVATIONS', 'UNIQUE_SUBJECTS', ['dm', 'stats']],
    ['build.field', 'ALWAYS_VISIBLE', 'CONDITIONAL_DISPLAY', ['edc-builder']],
  ];
  const roles = new Set(scenarios.flatMap(s => s[3]));
  assert.equal(roles.size, 9);
  for (const [scenario, before, after, allowed] of scenarios) {
    const prompts = new Set();
    const actions = new Set();
    for (const role of [...roles, 'stat-programmer', 'qa']) {
      const c = sample('private', { scenario, before, after, roleId: 'clinical.' + role,
        ...(scenario === 'viz.denominator' ? { visit: 'NA', form: 'NA' } : {}) }).row.sourceEvent.semantics.clinical;
      if (!allowed.includes(role)) {
        assert.throws(() => clinicalAdvice(c, 'roleCheck'), /CLINICAL_CORRECTION_INVALID/);
        continue;
      }
      const check = clinicalAdvice(c, 'roleCheck');
      assert.match(check, /？$/);
      assert.doesNotMatch(check, /private|RAVE1|PROTOCOL|自动批准|自动发布/);
      prompts.add(check);
      actions.add(clinicalAdvice(c));
    }
    assert.equal(prompts.size, allowed.length, scenario);
    assert.equal(actions.size, 1, scenario);
  }
});

test('review surface separates role checks from the original method and suppresses them on conflict or no reuse', () => {
  const dm = sample('private').row;
  const dbd = sample('b', { roleId: 'clinical.dbd' }).row;
  dbd.projectId = dm.projectId;
  const clinical = dm.sourceEvent.semantics.clinical;
  Object.assign(dbd.sourceEvent.semantics.clinical, clinical, { roleId: 'clinical.dbd' });
  const read = () => clinicalReviewWindow([dm, dbd]).cases.map(c => c.clinical);
  const [first, second] = read();
  assert.equal(first.advice, '复核该访视的必填依据，检查缺失值及方案规定的豁免条件。');
  assert.equal(first.advice, second.advice);
  assert.match(first.roleCheck, /例外/);
  assert.match(second.roleCheck, /重复/);
  assert.throws(() => clinicalAdvice(clinical, 'approve'), /CLINICAL_CORRECTION_INVALID/);
  dbd.sourceEvent.semantics.clinical.after = 'CONDITIONAL';
  assert.ok(read().every(x => x.conflict && !Object.hasOwn(x, 'roleCheck')));
  dbd.status = 'NO_REUSABLE';
  assert.equal(read()[0].roleCheck, first.roleCheck);
  assert.ok(!Object.hasOwn(read()[1], 'roleCheck'));
});
