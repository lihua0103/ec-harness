// TRN-01 角色 × 场景评测集内核：合法集合通过校验，六种非法情形各返回对应失败码；
// 升档判定按 未锁定 → 低样本 → 留出缺臂 → 通过率不足 依次拦截，重复运行只算一次。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluatePromotion,
  validateEvaluationSet,
  type EvaluationCase,
  type EvaluationRun,
  type EvaluationSet,
} from '../src/training/evaluation-set.js';

const caseOf = (overrides: Partial<EvaluationCase> = {}): EvaluationCase => ({
  caseId: 'case-1',
  roleId: 'role-reviewer',
  scenarioId: 'scenario-s1',
  scoringKeyRef: 'scoring-key:case-1',
  ...overrides,
});

const pairedCase = (caseId: string, pairWith: string): EvaluationCase =>
  caseOf({ caseId, scoringKeyRef: `scoring-key:${caseId}`, blindPairWith: pairWith });

const setOf = (overrides: Partial<EvaluationSet> = {}): EvaluationSet => ({
  setId: 'set-r1',
  roleId: 'role-reviewer',
  scenarioId: 'scenario-s1',
  version: 1,
  cases: [pairedCase('case-h1', 'case-t1'), pairedCase('case-t1', 'case-h1')],
  holdoutCaseIds: ['case-h1'],
  status: 'LOCKED',
  ...overrides,
});

const run = (overrides: Partial<EvaluationRun> = {}): EvaluationRun => ({
  setId: 'set-r1',
  caseId: 'case-h1',
  arm: 'treatment',
  passed: true,
  score: 1,
  ...overrides,
});

test('a well-formed blind-paired holdout set passes validation', () => {
  const set = setOf();
  assert.deepEqual(validateEvaluationSet(set, { seenCaseIds: [] }), { ok: true });
});

test('an empty set is rejected as EVALUATION_SET_EMPTY', () => {
  const set = setOf({ cases: [], holdoutCaseIds: [] });
  assert.deepEqual(validateEvaluationSet(set, { seenCaseIds: [] }), {
    ok: false,
    code: 'EVALUATION_SET_EMPTY',
  });
});

test('a case with a foreign role or scenario is rejected as ROLE_SCENARIO_MISMATCH', () => {
  const set = setOf({ cases: [pairedCase('case-h1', 'case-t1'), caseOf({ caseId: 'case-t1', roleId: 'role-other', blindPairWith: 'case-h1' })] });
  assert.deepEqual(validateEvaluationSet(set, { seenCaseIds: [] }), {
    ok: false,
    code: 'EVALUATION_SET_ROLE_SCENARIO_MISMATCH',
  });
});

test('a case without a scoring master reference is rejected as KEY_MISSING', () => {
  const set = setOf({ cases: [pairedCase('case-h1', 'case-t1'), caseOf({ caseId: 'case-t1', scoringKeyRef: '  ', blindPairWith: 'case-h1' })] });
  assert.deepEqual(validateEvaluationSet(set, { seenCaseIds: [] }), {
    ok: false,
    code: 'EVALUATION_SET_KEY_MISSING',
  });
});

test('a case whose scoringKeyRef field is absent (JSON input) is KEY_MISSING, not a TypeError', () => {
  const absent = { caseId: 'case-t1', roleId: 'role-reviewer', scenarioId: 'scenario-s1', blindPairWith: 'case-h1' };
  const set = setOf({ cases: [pairedCase('case-h1', 'case-t1'), absent as unknown as EvaluationCase] });
  assert.deepEqual(validateEvaluationSet(set, { seenCaseIds: [] }), {
    ok: false,
    code: 'EVALUATION_SET_KEY_MISSING',
  });
});

test('a holdout id pointing at no case is rejected as HOLDOUT_UNKNOWN', () => {
  const set = setOf({ holdoutCaseIds: ['case-h1', 'case-missing'] });
  assert.deepEqual(validateEvaluationSet(set, { seenCaseIds: [] }), {
    ok: false,
    code: 'EVALUATION_SET_HOLDOUT_UNKNOWN',
  });
});

test('an unpaired holdout or a pair pointing at a missing case is rejected as BLIND_PAIR_INCOMPLETE', () => {
  const unpaired = setOf({ cases: [caseOf({ caseId: 'case-h1' }), pairedCase('case-t1', 'case-h1')] });
  assert.deepEqual(validateEvaluationSet(unpaired, { seenCaseIds: [] }), {
    ok: false,
    code: 'EVALUATION_SET_BLIND_PAIR_INCOMPLETE',
  });
  const dangling = setOf({ cases: [pairedCase('case-h1', 'case-gone'), pairedCase('case-t1', 'case-h1')] });
  assert.deepEqual(validateEvaluationSet(dangling, { seenCaseIds: [] }), {
    ok: false,
    code: 'EVALUATION_SET_BLIND_PAIR_INCOMPLETE',
  });
});

test('a holdout case seen during training or development is rejected as HOLDOUT_LEAK', () => {
  const set = setOf();
  assert.deepEqual(validateEvaluationSet(set, { seenCaseIds: ['case-t1', 'case-h1'] }), {
    ok: false,
    code: 'EVALUATION_SET_HOLDOUT_LEAK',
  });
});

test('a draft set never promotes', () => {
  const verdict = evaluatePromotion({
    set: setOf({ status: 'DRAFT' }),
    runs: [run(), run({ caseId: 'case-t1', arm: 'control' })],
    minPassRate: 0.5,
    minSamples: 2,
  });
  assert.deepEqual(verdict, { ok: false, code: 'EVALUATION_SET_NOT_LOCKED' });
});

test('insufficient samples keep the role at its current tier (EVALUATION_LOW_SAMPLE)', () => {
  const verdict = evaluatePromotion({
    set: setOf(),
    runs: [run()],
    minPassRate: 0.5,
    minSamples: 2,
  });
  assert.deepEqual(verdict, { ok: false, code: 'EVALUATION_LOW_SAMPLE' });
});

test('a holdout case missing either arm is EVALUATION_HOLDOUT_UNPAIRED', () => {
  const verdict = evaluatePromotion({
    set: setOf(),
    runs: [run(), run({ caseId: 'case-t1', arm: 'treatment' })],
    minPassRate: 0.5,
    minSamples: 2,
  });
  assert.deepEqual(verdict, { ok: false, code: 'EVALUATION_HOLDOUT_UNPAIRED' });
});

test('a pass rate below the threshold blocks promotion (EVALUATION_BELOW_THRESHOLD)', () => {
  const verdict = evaluatePromotion({
    set: setOf(),
    runs: [
      run({ passed: false, score: 0 }),
      run({ caseId: 'case-h1', arm: 'control', passed: false, score: 0 }),
      run({ caseId: 'case-t1', arm: 'control' }),
    ],
    minPassRate: 0.5,
    minSamples: 3,
  });
  assert.deepEqual(verdict, { ok: false, code: 'EVALUATION_BELOW_THRESHOLD' });
});

test('a passing promotion reports the pass rate rounded to four decimals and the sample count', () => {
  const verdict = evaluatePromotion({
    set: setOf(),
    runs: [
      run(),
      run({ caseId: 'case-h1', arm: 'control', passed: false, score: 0 }),
      run({ caseId: 'case-t1', arm: 'treatment' }),
    ],
    minPassRate: 0.5,
    minSamples: 3,
  });
  assert.deepEqual(verdict, { ok: true, passRate: 0.6667, samples: 3 });
});

test('duplicate runs for the same case and arm count only once, and foreign runs never count', () => {
  const verdict = evaluatePromotion({
    set: setOf(),
    runs: [
      run(),
      run(),
      run({ caseId: 'case-h1', arm: 'control' }),
      run({ caseId: 'case-t1', arm: 'control' }),
      run({ setId: 'set-other', caseId: 'case-h1', arm: 'treatment', passed: false, score: 0 }),
    ],
    minPassRate: 0.5,
    minSamples: 3,
  });
  assert.deepEqual(verdict, { ok: true, passRate: 1, samples: 3 });
});
