import test from 'node:test';
import assert from 'node:assert/strict';
import { materializeScenarioCard, MATERIALIZER_INPUT_INVALID } from '../src/card-materializer.ts';

const ref = { knowledgeId: 'dm-dvp.card.synthetic', revision: 2, contentDigest: 'a'.repeat(64) };
const formEvidence = {
  artifacts: ['als_form_visit_matrix', 'protocol_schedule_table'],
  forms: [{
    formId: 'F1', formName: 'Synthetic Form', visits: ['V1', 'V2'],
    fields: [
      { fieldId: 'F1A', fieldName: 'Synthetic Required', required: true, displayVisits: ['V2'] },
      { fieldId: 'F1B', fieldName: 'Synthetic Optional', required: false },
    ],
  }],
};

test('card materializer maps visit applicability and preserves project values only in rules', () => {
  const result = materializeScenarioCard({ scenarioFamily: 'visit-applicability', evidence: formEvidence, knowledgeRef: ref });
  assert.equal(result.rules.length, 1);
  assert.equal(result.rules[0].ruleId, 'CARD-VISIT-F1-F1A');
  assert.equal(result.rules[0].visits, 'V2');
  assert.deepEqual(result.rules[0].knowledgeRef, ref);
  assert.equal(result.excluded[0].reason, 'field_not_required');
  assert.equal(result.coverage.anchors.length, 1);
  assert.equal(result.coverage.anchors[0].anchorId, 'card:F1:F1A');
});

test('visit applicability reports missing form visits and excludes optional fields', () => {
  const result = materializeScenarioCard({ scenarioFamily: 'visit-applicability', evidence: {
    artifacts: ['als_form_visit_matrix'],
    forms: [{ formId: 'F1', formName: 'Form', visits: [], fields: [{ fieldId: 'A', fieldName: 'A', required: true }] }],
  } });
  assert.equal(result.rules.length, 0);
  assert.deepEqual(result.pending, [{ kind: 'field', ref: 'F1:A', reason: 'matrix_missing' }]);
});

test('date-window keeps original unit and offsets', () => {
  const result = materializeScenarioCard({ scenarioFamily: 'date-window', evidence: {
    artifacts: ['protocol_schedule_table'], forms: [], dateWindows: [{ windowId: 'W1', anchorVisit: 'V1', from: -48, to: 48, unit: 'hour', includeEndpoints: true }],
  } });
  assert.equal(result.rules[0].logic, 'collected date is outside anchor V1 by -48..48 hour inclusive');
  assert.equal(result.coverage.anchors[0].source, 'PROTOCOL');
});

test('visit, form and field design emit deterministic coverage anchors', () => {
  for (const scenarioFamily of ['visit-design', 'form-design', 'field-design'] as const) {
    const result = materializeScenarioCard({ scenarioFamily, evidence: formEvidence });
    assert.equal(result.rules.length, scenarioFamily === 'visit-design' ? 1 : 2);
    assert.equal(result.coverage.anchors.length, result.rules.length);
    assert.ok(result.rules.every((rule) => rule.anchorRef.startsWith('card:')));
  }
});

test('rule-design delegates universal patterns to coverage materializer', () => {
  const result = materializeScenarioCard({ scenarioFamily: 'rule-design', evidence: {
    artifacts: ['universal'], forms: [], universalRules: [{ anchorId: 'A1', title: 'Date order', page: 'EditChecks', source: 'UNIVERSAL', ref: 'U-1', pattern: { kind: 'DATE_ORDER', field: 'A.START', secondField: 'A.END' } }],
  } });
  assert.equal(result.rules.length, 1);
  assert.equal(result.rules[0].ruleId, 'U-A1');
  assert.equal(result.rules[0].anchorRef, 'A1');
  assert.match(result.rules[0].logic, />/);
});

test('missing artifacts and conflicts are explicit', () => {
  const result = materializeScenarioCard({ scenarioFamily: 'date-window', availableArtifacts: ['als_form_visit_matrix'], conflicts: ['dm-dvp.other-card'], evidence: { artifacts: [], forms: [] } });
  assert.deepEqual(result.pending, [{ kind: 'artifact', ref: 'PROTOCOL', reason: 'required_artifact_unavailable' }]);
  assert.deepEqual(result.conflicts, ['dm-dvp.other-card']);
  assert.ok(result.notices.includes('CONFLICT_DISCLOSED:dm-dvp.other-card'));
});

test('unknown evidence keys and malformed knowledge refs fail closed', () => {
  assert.throws(() => materializeScenarioCard({ scenarioFamily: 'form-design', evidence: { artifacts: [], forms: [], unexpected: true } }), new RegExp(MATERIALIZER_INPUT_INVALID));
  assert.throws(() => materializeScenarioCard({ scenarioFamily: 'form-design', evidence: { artifacts: [], forms: [] }, knowledgeRef: { ...ref, revision: 0 } }), new RegExp(MATERIALIZER_INPUT_INVALID));
});
