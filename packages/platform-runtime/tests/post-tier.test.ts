import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TIER_POLICY, POST_TIER_ORDER, PostTierError, capAutonomyLevel, decideTier,
  type TierDecisionRecord,
} from '../src/formation/index.js';

const baseInput = {
  scenarioId: 'scenario-daily-report',
  roleId: 'lead-writer',
  tier: undefined,
  scenarioMaxConcurrency: 4,
  scenarioHasIndependentReview: false,
};

const isInputInvalid = (error: unknown): boolean =>
  error instanceof PostTierError && error.code === 'POST_TIER_INPUT_INVALID';

test('同一任务在三个档位下的记录互不相等，自治档位与并发随档位调整', () => {
  const junior = decideTier({ ...baseInput, tier: 'junior' });
  const senior = decideTier({ ...baseInput, tier: 'senior' });
  const expert = decideTier({ ...baseInput, tier: 'expert' });
  assert.notDeepEqual(junior, senior);
  assert.notDeepEqual(senior, expert);
  assert.notDeepEqual(junior, expert);
  assert.deepEqual(
    [junior.autonomyCap, senior.autonomyCap, expert.autonomyCap],
    ['A1', 'A2', 'A3'],
  );
  assert.equal(junior.maxConcurrency, 2);
  assert.equal(senior.maxConcurrency, 4);
  assert.equal(expert.maxConcurrency, 4);
  assert.deepEqual([...POST_TIER_ORDER], ['junior', 'senior', 'expert']);
});

test('档位未知时按初阶最保守处理并如实标未知', () => {
  const unknown = decideTier(baseInput);
  assert.equal(unknown.tierKnown, false);
  assert.equal(unknown.tier, undefined);
  assert.equal(unknown.appliedTier, 'junior');
  const knownJunior: TierDecisionRecord = { ...decideTier({ ...baseInput, tier: 'junior' }) };
  const inferred: TierDecisionRecord = { ...unknown, tier: 'junior', tierKnown: true };
  assert.deepEqual(inferred, knownJunior);
});

test('初阶要求独立复核、缺复核记缺口；场景有复核或资深不要求则无缺口', () => {
  assert.equal(decideTier({ ...baseInput, tier: 'junior' }).reviewGap, true);
  assert.equal(decideTier({ ...baseInput, tier: 'junior', scenarioHasIndependentReview: true }).reviewGap, false);
  assert.equal(decideTier({ ...baseInput, tier: 'senior' }).reviewGap, false);
});

test('场景并发不是不小于 1 的整数即拒绝', () => {
  for (const scenarioMaxConcurrency of [0, 2.5]) {
    assert.throws(() => decideTier({ ...baseInput, scenarioMaxConcurrency }), isInputInvalid);
  }
});

test('自治档位封顶按顺序表下标取较小者', () => {
  assert.equal(capAutonomyLevel('A3', 'A1'), 'A1');
  assert.equal(capAutonomyLevel('A0', 'A3'), 'A0');
  assert.equal(capAutonomyLevel('A2', 'A2'), 'A2');
});

test('部署策略可按档覆盖默认调整', () => {
  const record = decideTier({
    ...baseInput,
    tier: 'senior',
    policy: { senior: { autonomyCap: 'A2', maxConcurrencyCap: 1, independentReviewRequired: false } },
  });
  assert.equal(record.maxConcurrency, 1);
  assert.equal(decideTier({ ...baseInput, tier: 'senior' }).maxConcurrency, 4);
});

test('判定结果与默认策略均深冻结不可变', () => {
  const record = decideTier({ ...baseInput, tier: 'junior' });
  assert.equal(Object.isFrozen(record), true);
  assert.equal(Object.isFrozen(DEFAULT_TIER_POLICY), true);
  assert.equal(Object.isFrozen(DEFAULT_TIER_POLICY.junior), true);
});
