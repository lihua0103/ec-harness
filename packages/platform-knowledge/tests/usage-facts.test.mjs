// KNW-29：知识使用事实测试——七种类别均可建成事实、非法输入返回 null、返回值已冻结、
// 未观测事实保留未知、unknownFacts 只取未知，以及 usageRatio 的分母与封顶行为。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUsageFact, unknownFacts, usageRatio } from '../lib/index.js';

const KINDS = [
  'RECALLED',
  'CANDIDATE_SELECTED',
  'CONTEXT_LOADED',
  'CITED',
  'ARTIFACT_ADOPTED',
  'HUMAN_CORRECTED',
  'FINAL_OUTCOME',
];

const baseInput = (patch = {}) => ({
  factId: 'fact-001',
  kind: 'RECALLED',
  runId: 'run-001',
  roleId: 'role-001',
  knowledge: { knowledgeId: 'knw-001', revision: 3 },
  artifact: { artifactId: 'artifact-001', revision: 2 },
  observation: { observed: true, at: '2026-12-09T00:00:00.000Z', evidenceRef: 'receipt:receipt-001' },
  ...patch,
});

const unobservedFact = (patch = {}) => buildUsageFact(baseInput({ observation: { observed: false }, ...patch }));

test('each of the seven usage fact kinds builds a fact', () => {
  for (const kind of KINDS) {
    const fact = buildUsageFact(baseInput({ kind }));
    assert.notEqual(fact, null, kind);
    assert.equal(fact.kind, kind);
  }
});

test('a fact carries its run, role, knowledge and artifact bindings', () => {
  const fact = buildUsageFact(baseInput());
  assert.equal(fact.factId, 'fact-001');
  assert.equal(fact.runId, 'run-001');
  assert.equal(fact.roleId, 'role-001');
  assert.deepEqual(fact.knowledge, { knowledgeId: 'knw-001', revision: 3 });
  assert.deepEqual(fact.artifact, { artifactId: 'artifact-001', revision: 2 });
  assert.deepEqual(fact.observation, {
    observed: true,
    at: '2026-12-09T00:00:00.000Z',
    evidenceRef: 'receipt:receipt-001',
  });
});

test('an unknown kind is rejected', () => {
  assert.equal(buildUsageFact(baseInput({ kind: 'MODEL_INTERNAL_JUDGMENT' })), null);
});

test('blank ids are rejected', () => {
  assert.equal(buildUsageFact(baseInput({ factId: '  ' })), null);
  assert.equal(buildUsageFact(baseInput({ runId: '' })), null);
  assert.equal(buildUsageFact(baseInput({ roleId: '\t' })), null);
});

test('the built fact is deeply frozen', () => {
  const fact = buildUsageFact(baseInput());
  assert.equal(Object.isFrozen(fact), true);
  assert.equal(Object.isFrozen(fact.knowledge), true);
  assert.equal(Object.isFrozen(fact.artifact), true);
  assert.equal(Object.isFrozen(fact.observation), true);
  assert.throws(() => {
    'use strict';
    fact.kind = 'CITED';
  }, TypeError);
});

test('an unobservable judgment is kept as observed:false', () => {
  const fact = unobservedFact();
  assert.equal(fact.observation.observed, false);
  assert.deepEqual(fact.observation, { observed: false });
});

test('unknownFacts keeps only unobserved facts', () => {
  const observed = buildUsageFact(baseInput({ factId: 'fact-observed' }));
  const unknownA = unobservedFact({ factId: 'fact-unknown-a' });
  const unknownB = unobservedFact({ factId: 'fact-unknown-b', kind: 'CONTEXT_LOADED' });
  const kept = unknownFacts([observed, unknownA, unknownB]);
  assert.deepEqual(kept.map((fact) => fact.factId), ['fact-unknown-a', 'fact-unknown-b']);
});

test('unknownFacts returns an empty list when every fact is observed', () => {
  assert.deepEqual(unknownFacts([buildUsageFact(baseInput())]), []);
});

test('usageRatio reports null when the denominator is empty', () => {
  assert.equal(usageRatio([buildUsageFact(baseInput())], []), null);
});

test('usageRatio divides numerator count by denominator count', () => {
  const numerator = [buildUsageFact(baseInput({ factId: 'n-1' })), buildUsageFact(baseInput({ factId: 'n-2' }))];
  const denominator = [
    buildUsageFact(baseInput({ factId: 'd-1' })),
    buildUsageFact(baseInput({ factId: 'd-2' })),
    buildUsageFact(baseInput({ factId: 'd-3' })),
    buildUsageFact(baseInput({ factId: 'd-4' })),
  ];
  assert.equal(usageRatio(numerator, denominator), 0.5);
});

test('usageRatio caps a numerator larger than the denominator at one', () => {
  const numerator = [
    buildUsageFact(baseInput({ factId: 'n-1' })),
    buildUsageFact(baseInput({ factId: 'n-2' })),
    buildUsageFact(baseInput({ factId: 'n-3' })),
  ];
  const denominator = [buildUsageFact(baseInput({ factId: 'd-1' }))];
  assert.equal(usageRatio(numerator, denominator), 1);
});

test('usageRatio of equal lists is one', () => {
  const facts = [buildUsageFact(baseInput({ factId: 'f-1' })), buildUsageFact(baseInput({ factId: 'f-2' }))];
  assert.equal(usageRatio(facts, facts), 1);
});
