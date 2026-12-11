import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adjustedAutonomyLevel, assertThresholdsEditable, buildTrackRecord, trackMetric,
  type AutonomyThresholds, type OutcomeFact, type RoleScenarioRecord,
} from '../src/decision/track-record.js';
import { InputChangeError } from '../src/input-change/state.js';

const fact = (kind: OutcomeFact['kind'], source: OutcomeFact['source'] = 'CONTROL_PLANE'): OutcomeFact =>
  ({ roleId: 'role-a', scenarioId: 'scenario-a', kind, source });

const outcomes = (...kinds: OutcomeFact['kind'][]): OutcomeFact[] => kinds.map((kind) => fact(kind));

const record = (overrides: Partial<RoleScenarioRecord> = {}): RoleScenarioRecord => ({
  roleId: 'role-a', scenarioId: 'scenario-a',
  completed: 20, qcHits: 2, corrected: 1, adoptions: 5, opportunities: 10,
  ...overrides,
});

const thresholds: AutonomyThresholds = { relaxCompleted: 10, relaxCorrectedRate: 0.1, tightenCorrectedRate: 0.3 };

const adjust = (overrides: Partial<Parameters<typeof adjustedAutonomyLevel>[0]> = {}) => adjustedAutonomyLevel({
  base: 'A1', action: 'release', tenantCap: 'A3', record: record(), thresholds, environmentChanged: false,
  ...overrides,
});

test('relaxes one level within the action range when completed and corrected-rate thresholds are met', () => {
  const result = adjust();
  assert.equal(result.level, 'A2');
  assert.equal(result.direction, 'RELAXED');
  assert.deepEqual(result.basis, ['COMPLETED_THRESHOLD_MET', 'CORRECTED_RATE_BELOW_RELAX_THRESHOLD', 'ACTION_RANGE_RELAX_APPLIED']);
});

test('tightens one level when the corrected rate reaches the tighten threshold', () => {
  const result = adjust({ base: 'A3', action: 'other', record: record({ corrected: 6 }) });
  assert.equal(result.level, 'A2');
  assert.equal(result.direction, 'TIGHTENED');
  assert.deepEqual(result.basis, ['CORRECTED_RATE_AT_OR_ABOVE_TIGHTEN_THRESHOLD', 'ACTION_RANGE_TIGHTEN_APPLIED']);
});

test('never relaxes past the tenant cap', () => {
  const result = adjust({ tenantCap: 'A1' });
  assert.equal(result.level, 'A1');
  assert.equal(result.direction, 'UNCHANGED');
  assert.equal(result.basis.includes('TENANT_CAP_REACHED'), true);
});

test('resets to the base level after a validator or model-routing change', () => {
  const result = adjust({ environmentChanged: true });
  assert.equal(result.level, 'A1');
  assert.equal(result.direction, 'RESET');
  assert.deepEqual(result.basis, ['ENVIRONMENT_CHANGED']);
});

test('counts only control-plane, validation-receipt and human-correction sources', () => {
  const built = buildTrackRecord([
    ...outcomes('COMPLETED', 'COMPLETED', 'COMPLETED'),
    fact('COMPLETED', 'OTHER'),
    fact('QC_HIT', 'VALIDATION_RECEIPT'),
    fact('CORRECTED', 'HUMAN_CORRECTION'),
    fact('ADOPTED', 'OTHER'),
  ], 'role-a', 'scenario-a');
  assert.deepEqual(built, {
    roleId: 'role-a', scenarioId: 'scenario-a',
    completed: 3, qcHits: 1, corrected: 1, adoptions: 0, opportunities: 0,
  });
});

test('returns null for ratios with a zero denominator and real values for all four metrics', () => {
  const empty = buildTrackRecord([], 'role-a', 'scenario-a');
  assert.equal(trackMetric(empty, 'completed'), 0);
  assert.equal(trackMetric(empty, 'qcHitRate'), null);
  assert.equal(trackMetric(empty, 'correctedRate'), null);
  assert.equal(trackMetric(empty, 'adoptionRate'), null);
  const full = record();
  assert.equal(trackMetric(full, 'completed'), 20);
  assert.equal(trackMetric(full, 'qcHitRate'), 0.1);
  assert.equal(trackMetric(full, 'correctedRate'), 0.05);
  assert.equal(trackMetric(full, 'adoptionRate'), 0.5);
});

test('rejects threshold edits from a role other than the named administrator', () => {
  assert.throws(
    () => assertThresholdsEditable({ actorRole: 'physician', adminRole: 'autonomy-admin' }),
    (error: unknown) => error instanceof InputChangeError && error.code === 'AUTONOMY_THRESHOLD_FORBIDDEN',
  );
  assert.doesNotThrow(() => assertThresholdsEditable({ actorRole: 'autonomy-admin', adminRole: 'autonomy-admin' }));
});
