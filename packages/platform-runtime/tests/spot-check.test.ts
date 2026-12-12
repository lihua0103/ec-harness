import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HIGH_APPROVAL_RATE, SHORT_REVIEW_MS, SpotCheckError, downgradeOneLevel, parseSpotCheckPolicy,
  planMisjudgment, selectForSpotCheck,
  type SpotCandidate, type SpotCheckPolicy, type SpotSelection,
} from '../src/decision/index.js';

const candidate = (decisionId: string, overrides: Partial<SpotCandidate> = {}): SpotCandidate =>
  ({ decisionId, level: 'A2', ...overrides });

const policy = (rateByLevel: SpotCheckPolicy['rateByLevel'] = {}, seed = 'spot-seed'): SpotCheckPolicy =>
  ({ rateByLevel, seed });

const isSpotCheckError = (code: string) => (error: unknown): boolean =>
  error instanceof SpotCheckError && error.code === code;

test('A1 candidates are never selected even when the level rate selects everything', () => {
  const selection = selectForSpotCheck(
    [candidate('a2-one'), candidate('a1-one', { level: 'A1' }), candidate('a0-one', { level: 'A0' })],
    policy({ A2: 1, A3: 1 }),
  );
  assert.deepEqual(selection.selected.map((item) => item.decisionId), ['a2-one']);
});

test('rate 0 selects only forced candidates, rate 1 selects every A2/A3 candidate', () => {
  const candidates = [
    candidate('forced-high', { approvedRate: HIGH_APPROVAL_RATE + 0.01 }),
    candidate('plain-b'),
    candidate('plain-a'),
  ];
  const zero = selectForSpotCheck(candidates, policy({ A2: 0, A3: 0 }));
  assert.deepEqual(zero.selected.map((item) => item.decisionId), ['forced-high']);
  assert.deepEqual(zero.reasons, { 'forced-high': 'HIGH_APPROVAL_RATE' });

  const full = selectForSpotCheck(candidates, policy({ A2: 1, A3: 1 }));
  assert.deepEqual(full.selected.map((item) => item.decisionId), ['forced-high', 'plain-a', 'plain-b']);
  assert.equal(full.reasons['plain-a'], 'RANDOM');
});

test('selection is deterministic and independent of input order', () => {
  const candidates = [
    candidate('c-one'),
    candidate('c-two', { level: 'A3' }),
    candidate('c-three', { reviewMillis: SHORT_REVIEW_MS - 1 }),
    candidate('c-four'),
  ];
  const first: SpotSelection = selectForSpotCheck(candidates, policy({ A2: 1, A3: 1 }));
  const second = selectForSpotCheck(candidates, policy({ A2: 1, A3: 1 }));
  assert.deepEqual(first, second);
  assert.deepEqual(first.selected.map((item) => item.decisionId), ['c-four', 'c-one', 'c-three', 'c-two']);
  assert.deepEqual(selectForSpotCheck([...candidates].reverse(), policy({ A2: 1, A3: 1 })), first);
});

test('unusually high approval rate forces selection and wins over short review', () => {
  const selection = selectForSpotCheck(
    [
      candidate('high', { approvedRate: HIGH_APPROVAL_RATE + 0.01 }),
      candidate('both', { approvedRate: HIGH_APPROVAL_RATE + 0.01, reviewMillis: SHORT_REVIEW_MS - 1 }),
      candidate('exact-rate', { approvedRate: HIGH_APPROVAL_RATE }),
      candidate('below-threshold', { approvedRate: HIGH_APPROVAL_RATE - 0.01 }),
    ],
    policy({ A2: 0, A3: 0 }),
  );
  assert.deepEqual(selection.reasons, { high: 'HIGH_APPROVAL_RATE', both: 'HIGH_APPROVAL_RATE' });
});

test('unusually short review forces selection only below the threshold', () => {
  const selection = selectForSpotCheck(
    [candidate('short', { reviewMillis: SHORT_REVIEW_MS - 1 }), candidate('exact', { reviewMillis: SHORT_REVIEW_MS })],
    policy({ A2: 0, A3: 0 }),
  );
  assert.deepEqual(selection.reasons, { short: 'SHORT_REVIEW' });
  assert.deepEqual(selection.selected.map((item) => item.decisionId), ['short']);
});

test('policy parsing rejects a missing or empty seed and an out-of-range rate', () => {
  assert.throws(() => parseSpotCheckPolicy({ rateByLevel: {} }), isSpotCheckError('SPOT_CHECK_SEED_MISSING'));
  assert.throws(() => parseSpotCheckPolicy({ rateByLevel: {}, seed: '' }), isSpotCheckError('SPOT_CHECK_SEED_MISSING'));
  assert.throws(() => parseSpotCheckPolicy({ seed: 's', rateByLevel: { A2: 1.5 } }), isSpotCheckError('SPOT_CHECK_RATE_INVALID'));
  assert.throws(() => parseSpotCheckPolicy({ seed: 's', rateByLevel: { A3: -0.1 } }), isSpotCheckError('SPOT_CHECK_RATE_INVALID'));
  assert.deepEqual(parseSpotCheckPolicy({ seed: 's', rateByLevel: { A2: 0.2 } }), { seed: 's', rateByLevel: { A2: 0.2 } });
});

test('downgradeOneLevel steps A3 to A0 and keeps A0', () => {
  assert.equal(downgradeOneLevel('A3'), 'A2');
  assert.equal(downgradeOneLevel('A2'), 'A1');
  assert.equal(downgradeOneLevel('A1'), 'A0');
  assert.equal(downgradeOneLevel('A0'), 'A0');
});

test('misjudgment plan covers package, suspension, rollback, downgrade and the learning case', () => {
  const plan = planMisjudgment({
    decisionId: 'dec-42',
    level: 'A2',
    roleId: 'physician',
    scenarioId: 'triage',
    subject: '出院小结自动放行复核',
    downstreamObjectIds: ['run-7', 'artifact-8'],
    evidenceRefs: ['run:run-7/evidence.json'],
    rootCause: '证据引用过期导致误放行',
  });
  assert.deepEqual(plan.createA1Package, { subject: '出院小结自动放行复核', evidenceRefs: ['run:run-7/evidence.json'] });
  assert.deepEqual(plan.suspendDownstream, ['run-7', 'artifact-8']);
  assert.deepEqual(plan.rollback, { decisionId: 'dec-42' });
  assert.deepEqual(plan.downgrade, { roleId: 'physician', scenarioId: 'triage', from: 'A2', to: 'A1' });
  assert.deepEqual(plan.learningCase, {
    subject: '出院小结自动放行复核', rootCause: '证据引用过期导致误放行', evidenceRefs: ['run:run-7/evidence.json'],
  });
});
