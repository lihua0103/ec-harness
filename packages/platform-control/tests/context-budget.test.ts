/** 角色上下文预算与分段（ORC-11）：默认值来源标注、单段/强制分段覆盖完整区间、预算表读写。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT_BUDGET_INPUT_INVALID,
  DEFAULT_CONTEXT_BUDGET,
  DEFAULT_CONTEXT_BUDGET_NOTE,
  contextBudgetFor,
  contextBudgetGet,
  contextBudgetUpsert,
  segment,
} from '../src/orchestration/context-budget.js';
import { applyContextBudgetSchema } from '../src/orchestration/context-budget-schema.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

test('an unconfigured role falls back to the documented default and says so', (t) => {
  const budget = contextBudgetFor('clinical.qc');
  assert.equal(budget.maxTokens, DEFAULT_CONTEXT_BUDGET.maxTokens);
  assert.equal(budget.source, 'default');
  assert.equal(budget.note, DEFAULT_CONTEXT_BUDGET_NOTE);
});

test('an explicitly configured role is reported with role-card source', (t) => {
  const budget = contextBudgetFor('clinical.qc', {
    'clinical.qc': { maxTokens: 8000, segmentPolicy: 'fixed-window' },
  });
  assert.equal(budget.maxTokens, 8000);
  assert.equal(budget.source, 'role-card');
  assert.equal(budget.note, undefined);
});

test('input within budget yields a single unforced segment', (t) => {
  const result = segment(1000, { maxTokens: 4000, segmentPolicy: 'fixed-window' });
  assert.equal(result.forced, false);
  assert.deepEqual(result.segments, [{ index: 0, from: 0, to: 1000, tokens: 1000 }]);
});

test('over-budget input is segmented into contiguous windows covering the full range', (t) => {
  const result = segment(10000, { maxTokens: 3000, segmentPolicy: 'fixed-window' });
  assert.equal(result.forced, true);
  assert.deepEqual(result.segments.map((entry) => [entry.from, entry.to]), [
    [0, 3000], [3000, 6000], [6000, 9000], [9000, 10000],
  ]);
  // 覆盖完整性：首段从 0 起、每段 to 等于下段 from、末段到 inputTokens，总 tokens 等于输入。
  assert.equal(result.segments[0]?.from, 0);
  for (let index = 1; index < result.segments.length; index += 1) {
    assert.equal(result.segments[index]?.from, result.segments[index - 1]?.to);
  }
  assert.equal(result.segments.at(-1)?.to, 10000);
  assert.equal(result.segments.reduce((sum, entry) => sum + entry.tokens, 0), 10000);
  result.segments.forEach((entry, index) => assert.equal(entry.index, index));
});

test('a single-policy role over budget is flagged forced without silently splitting', (t) => {
  const result = segment(9000, { maxTokens: 4000, segmentPolicy: 'single' });
  assert.equal(result.forced, true);
  assert.equal(result.segments.length, 1);
  assert.deepEqual(result.segments[0], { index: 0, from: 0, to: 9000, tokens: 9000 });
});

test('illegal input tokens are rejected with a stable code', (t) => {
  assert.throws(() => segment(-1, { maxTokens: 10, segmentPolicy: 'fixed-window' }), (error: unknown) =>
    (error as { code?: string }).code === CONTEXT_BUDGET_INPUT_INVALID);
});

test('the budget table round-trips an upsert and a re-upsert', (t) => {
  const db = openFixtureDb(t);
  applyContextBudgetSchema(db);
  assert.equal(contextBudgetGet(db, 'clinical.qc'), undefined);
  contextBudgetUpsert(db, {
    roleId: 'clinical.qc', maxTokens: 16000, segmentPolicy: 'fixed-window', updatedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.deepEqual(contextBudgetGet(db, 'clinical.qc'), {
    roleId: 'clinical.qc', maxTokens: 16000, segmentPolicy: 'fixed-window', updatedAt: '2026-01-01T00:00:00.000Z',
  });
  contextBudgetUpsert(db, {
    roleId: 'clinical.qc', maxTokens: 8000, segmentPolicy: 'single', updatedAt: '2026-01-02T00:00:00.000Z',
  });
  assert.equal(contextBudgetGet(db, 'clinical.qc')?.maxTokens, 8000);
  assert.equal(contextBudgetGet(db, 'clinical.qc')?.segmentPolicy, 'single');
  closeFixtureDb(db);
});

test('the budget schema rejects a policy outside the closed enum', (t) => {
  const db = openFixtureDb(t);
  applyContextBudgetSchema(db);
  assert.throws(() => db.prepare(
    "INSERT INTO context_budgets(role_id,max_tokens,segment_policy,updated_at) VALUES('r',10,'bogus','t')",
  ).run());
  closeFixtureDb(db);
});
