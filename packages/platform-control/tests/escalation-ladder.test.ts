import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ESCALATION_LADDER, decideRound, fallbackOf, roundLimitOf, ruleOf,
  type FindingLevel,
} from '../src/formation-executor/escalation-ladder.js';

/** 架构表的五级顺序，用于逐位核对阶梯表。 */
const LEVELS: readonly FindingLevel[] = [
  'blocking', 'important', 'contributor-conflict', 'producer-reviewer-deadlock', 'business-ruling',
];

test('五级顺序与数量与架构表一致', () => {
  assert.equal(ESCALATION_LADDER.length, 5);
  assert.deepEqual(ESCALATION_LADDER.map((rule) => rule.level), [...LEVELS]);
});

test('轮次上限逐个为 2 / 2 / 1 / 1 / null', () => {
  assert.equal(roundLimitOf('blocking'), 2);
  assert.equal(roundLimitOf('important'), 2);
  assert.equal(roundLimitOf('contributor-conflict'), 1);
  assert.equal(roundLimitOf('producer-reviewer-deadlock'), 1);
  assert.equal(roundLimitOf('business-ruling'), null);
});

test('阻断：attempts=1 继续重试，attempts=2 转兜底', () => {
  assert.deepEqual(decideRound('blocking', 1), {
    level: 'blocking', attempts: 1, roundLimit: 2, exhausted: false, action: 'retry',
  });
  assert.deepEqual(decideRound('blocking', 2), {
    level: 'blocking', attempts: 2, roundLimit: 2, exhausted: true, action: 'fallback',
  });
});

test('重要：与阻断同为上限 2', () => {
  assert.equal(decideRound('important', 1)?.action, 'retry');
  assert.equal(decideRound('important', 2)?.action, 'fallback');
  assert.equal(fallbackOf('important'), 'adopt-conservative');
});

test('供稿岗位意见对立：attempts=1 即转兜底', () => {
  assert.deepEqual(decideRound('contributor-conflict', 1), {
    level: 'contributor-conflict', attempts: 1, roundLimit: 1, exhausted: true, action: 'fallback',
  });
  assert.equal(fallbackOf('contributor-conflict'), 'both-opinions-in-package');
});

test('生产者与复核者僵局：上限 1，兜底带双方证据', () => {
  assert.equal(decideRound('producer-reviewer-deadlock', 0)?.action, 'retry');
  assert.equal(decideRound('producer-reviewer-deadlock', 1)?.action, 'fallback');
  assert.equal(fallbackOf('producer-reviewer-deadlock'), 'a1-package-with-both-evidence');
});

test('业务裁定：无上限，attempts=99 仍继续重试', () => {
  assert.deepEqual(decideRound('business-ruling', 99), {
    level: 'business-ruling', attempts: 99, roundLimit: null, exhausted: false, action: 'retry',
  });
  assert.equal(fallbackOf('business-ruling'), 'a1-package-timeout-per-wait-policy');
});

test('未知级别：三个查询函数都返回 undefined', () => {
  assert.equal(ruleOf('unknown-level'), undefined);
  assert.equal(roundLimitOf('unknown-level'), undefined);
  assert.equal(fallbackOf('unknown-level'), undefined);
  assert.equal(decideRound('unknown-level', 0), undefined);
});

test('非法 attempts：负数、小数、NaN 都返回 undefined', () => {
  assert.equal(decideRound('blocking', -1), undefined);
  assert.equal(decideRound('blocking', 1.5), undefined);
  assert.equal(decideRound('blocking', Number.NaN), undefined);
});
