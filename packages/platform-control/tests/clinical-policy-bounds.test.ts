import test from 'node:test';
import assert from 'node:assert/strict';
import { DECISION_LEVELS, resolvePolicyAdjustment, resolveEffectiveLevel } from '../src/autonomy/decision-policy.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

test('所有原始档位 × 租户上限 × 经验档 × 动作 × 重置 × 更正率均满足硬约束', () => {
  let count = 0;
  for (const level of DECISION_LEVELS) for (const tenantCap of DECISION_LEVELS)
  for (const tier of [null, 'junior', 'senior', 'expert'] as const)
  for (const action of ['other', 'release'] as const) for (const environmentChanged of [false, true])
  for (const corrected of [0, 12]) {
    const db = { prepare: () => ({ all: () => [{ policy_id: 'p', action, role_id: 'dm', scenario_id: 's', level, version: 1 }] }) };
    const result = resolvePolicyAdjustment(db as unknown as PgConnection, 's', 'dm', action, undefined, {
      action, tenantCap, environmentChanged, tier, verifiedCompletions: 30,
      record: { roleId: 'dm', scenarioId: 's', completed: 30, corrected, qcHits: 15, opportunities: 30, adoptions: 29 },
      thresholds: { relaxCompleted: 20, tightenCorrectedRate: .25, relaxCorrectedRate: .1 },
    });
    assert.ok(result);
    const ceiling = [tenantCap, action === 'release' ? 'A2' : 'A3'].sort()[0];
    assert.ok(result.level <= ceiling);
    assert.ok(resolveEffectiveLevel(result.level, true) <= 'A1');
    if (level === 'A0') assert.equal(result.level, 'A0');
    if (environmentChanged) {
      assert.equal(result.level, [ceiling, level].sort()[0]);
      assert.equal(result.direction, 'RESET');
    }
    if (result.direction === 'RELAXED') {
      assert.ok(result.level > level);
      assert.equal(corrected, 0);
      assert.equal(DECISION_LEVELS.indexOf(result.level), DECISION_LEVELS.indexOf(level) + 1);
    }
    count++;
  }
  assert.equal(count, 512);
});
