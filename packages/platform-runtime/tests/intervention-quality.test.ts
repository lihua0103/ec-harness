import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SPOT_CHECK_TRIGGER, autoSpotCheck, interventionQuality,
  type DecisionPackageOutcome, type ScenarioInterventionQuality,
} from '../src/decision/intervention-quality.js';

const outcome = (overrides: Partial<DecisionPackageOutcome> = {}): DecisionPackageOutcome => ({
  packageId: 'package-1', scenarioId: 'scenario-a', decisionCount: 1,
  reviewMs: 180000, spotChecked: false, misjudged: false,
  ...overrides,
});

const quality = (overrides: Partial<ScenarioInterventionQuality> = {}): ScenarioInterventionQuality => ({
  scenarioId: 'scenario-a', packages: 4, firstPassRate: 0.75, medianReviewMs: 180000, spotCheckMisjudgeRate: null,
  ...overrides,
});

test('reports the three metrics with real values per scenario', () => {
  const result = interventionQuality([
    outcome({ packageId: 'p1', decisionCount: 1, reviewMs: 120000, spotChecked: true, misjudged: true }),
    outcome({ packageId: 'p2', decisionCount: 1, reviewMs: 240000 }),
    outcome({ packageId: 'p3', decisionCount: 3, reviewMs: 60000, spotChecked: true }),
    outcome({ packageId: 'p4', decisionCount: 2, reviewMs: 300000 }),
    outcome({ packageId: 'p5', scenarioId: 'scenario-b', decisionCount: 1, reviewMs: 90000 }),
  ]);
  assert.deepEqual(result, [
    { scenarioId: 'scenario-a', packages: 4, firstPassRate: 0.5, medianReviewMs: 180000, spotCheckMisjudgeRate: 0.5 },
    { scenarioId: 'scenario-b', packages: 1, firstPassRate: 1, medianReviewMs: 90000, spotCheckMisjudgeRate: null },
  ]);
});

test('leaves metrics empty when there is no sample instead of filling zero', () => {
  const empty = interventionQuality([]);
  assert.deepEqual(empty, []);
  const noSpotCheck = interventionQuality([outcome()]);
  assert.equal(noSpotCheck[0]?.firstPassRate, 1);
  assert.equal(noSpotCheck[0]?.spotCheckMisjudgeRate, null);
});

test('triggers automatic spot-check when the pass rate is above the default line', () => {
  assert.equal(autoSpotCheck(quality({ firstPassRate: 0.96, medianReviewMs: 180000 }), DEFAULT_SPOT_CHECK_TRIGGER), true);
});

test('triggers automatic spot-check when the median review is shorter than two minutes', () => {
  assert.equal(autoSpotCheck(quality({ firstPassRate: 0.5, medianReviewMs: 119999 }), DEFAULT_SPOT_CHECK_TRIGGER), true);
});

test('does not trigger when neither condition is met and stays quiet for null quality', () => {
  assert.equal(autoSpotCheck(quality({ firstPassRate: 0.95, medianReviewMs: 120000 }), DEFAULT_SPOT_CHECK_TRIGGER), false);
  assert.equal(autoSpotCheck(null, DEFAULT_SPOT_CHECK_TRIGGER), false);
});
