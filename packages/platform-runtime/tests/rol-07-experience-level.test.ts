import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPERIENCE_LEVELS, EXPERIENCE_THRESHOLDS, experienceLevelOf,
  type ExperienceLevel, type RoleScenarioRecord,
} from '../src/decision/track-record.js';

const record = (overrides: Partial<RoleScenarioRecord> = {}): RoleScenarioRecord => ({
  roleId: 'role-a', scenarioId: 'scenario-a',
  completed: 20, qcHits: 2, corrected: 1, adoptions: 5, opportunities: 10,
  ...overrides,
});

test('returns null when the record does not reach the junior completion threshold', () => {
  const below = EXPERIENCE_THRESHOLDS.juniorCompleted - 1;
  assert.equal(experienceLevelOf(record({ completed: below, qcHits: 0, corrected: 0 })), null);
  assert.equal(experienceLevelOf(record({ completed: 0, qcHits: 0, corrected: 0 })), null);
});

test('maps each boundary value to junior, senior or expert', () => {
  // 初阶边界：完成数刚够，被纠正率等于资深上限（严格低于才升档）。
  assert.equal(experienceLevelOf(record({ completed: 5, qcHits: 0, corrected: 1 })), 'junior');
  // 资深边界：完成数刚够，被纠正率低于 0.2。
  assert.equal(experienceLevelOf(record({ completed: 15, qcHits: 0, corrected: 2 })), 'senior');
  // 完成数够专家但 QC 命中率低于 0.2，停在资深。
  assert.equal(experienceLevelOf(record({ completed: 30, qcHits: 5, corrected: 2 })), 'senior');
  // 专家边界：完成数、被纠正率、QC 命中率三项同时达标。
  assert.equal(experienceLevelOf(record({ completed: 30, qcHits: 6, corrected: 2 })), 'expert');
  // 被纠正率等于 0.1 不算严格低于专家上限，退回资深。
  assert.equal(experienceLevelOf(record({ completed: 30, qcHits: 6, corrected: 3 })), 'senior');
});

test('uses the pre-registered thresholds and honours an explicit override', () => {
  assert.equal(experienceLevelOf(record({ completed: 15, qcHits: 0, corrected: 2 })), 'senior');
  assert.equal(experienceLevelOf(
    record({ completed: 15, qcHits: 0, corrected: 2 }),
    { ...EXPERIENCE_THRESHOLDS, seniorCompleted: 16 },
  ), 'junior');
});

test('output domain equals the declared experience level set', () => {
  const seen = new Set<ExperienceLevel>();
  for (let completed = 0; completed <= 40; completed += 1) {
    for (let corrected = 0; corrected <= completed; corrected += 1) {
      for (let qcHits = 0; qcHits <= completed; qcHits += 1) {
        const level = experienceLevelOf(record({ completed, corrected, qcHits }));
        if (level !== null) seen.add(level);
      }
    }
  }
  assert.deepEqual([...seen].sort(), [...EXPERIENCE_LEVELS].sort());
});
