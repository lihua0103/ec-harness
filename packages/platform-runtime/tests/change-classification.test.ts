import test from 'node:test';
import assert from 'node:assert/strict';
import { CHANGE_CLASSES, ChangeFacts, classifyChange } from '../src/delivery/index.js';

const known = (overrides: Partial<ChangeFacts> = {}): ChangeFacts => ({
  input: 'inputs@sha256:1111',
  structure: 'structure-v1',
  rule: 'ruleset-v1',
  code: 'code-v1',
  result: 'result-v1',
  environment: 'env-prod',
  ...overrides,
});

test('六类变化各有一例被正确归类，其余类不受牵连', () => {
  for (const name of CHANGE_CLASSES) {
    const before = known();
    const after = known({ [name]: `${name}-changed` } as Partial<ChangeFacts>);
    const report = classifyChange(before, after);
    assert.deepEqual([...report.classes], [name], `类别 ${name} 应被归类`);
    assert.deepEqual([...report.incomparable], []);
    assert.equal(report.hashEqualButNotEquivalent, false);
  }
});

test('六类同时变化：全部归类且顺序与固定键序一致', () => {
  const report = classifyChange(known(), known({
    input: 'inputs@sha256:2222',
    structure: 'structure-v2',
    rule: 'ruleset-v2',
    code: 'code-v2',
    result: 'result-v2',
    environment: 'env-staging',
  }));
  assert.deepEqual([...report.classes], [...CHANGE_CLASSES]);
  assert.deepEqual([...report.incomparable], []);
  assert.equal(report.hashEqualButNotEquivalent, false);
});

test('任一侧未知即不可比较：不归入变化并带哪侧未知的标注', () => {
  const report = classifyChange(
    known({ input: null, rule: null, structure: 'structure-v2' }),
    known({ input: 'inputs@sha256:2222' }),
  );
  assert.deepEqual([...report.classes], ['structure']);
  assert.deepEqual([...report.incomparable], [
    { class: 'input', reason: 'before.input 未知，该类不可比较' },
    { class: 'rule', reason: 'before.rule 未知，该类不可比较' },
  ]);
  assert.equal(report.hashEqualButNotEquivalent, false);
});

test('after 侧未知同样标注为不可比较', () => {
  const report = classifyChange(known(), known({ environment: null }));
  assert.deepEqual([...report.classes], []);
  assert.deepEqual([...report.incomparable], [
    { class: 'environment', reason: 'after.environment 未知，该类不可比较' },
  ]);
});

test('已知证据全等但存在不可比较项：标注哈希相同不等于业务等价', () => {
  const report = classifyChange(known(), known({ structure: null }));
  assert.deepEqual([...report.classes], []);
  assert.deepEqual([...report.incomparable.map((entry) => entry.class)], ['structure']);
  assert.equal(report.hashEqualButNotEquivalent, true);
});

test('双侧全部已知且全等：无变化、无不可比较、无等价误标', () => {
  const report = classifyChange(known(), known());
  assert.deepEqual([...report.classes], []);
  assert.deepEqual([...report.incomparable], []);
  assert.equal(report.hashEqualButNotEquivalent, false);
});

test('有确知变化时即便存在不可比较项也不标注哈希等价', () => {
  const report = classifyChange(known(), known({ structure: 'structure-v2', code: null }));
  assert.deepEqual([...report.classes], ['structure']);
  assert.equal(report.hashEqualButNotEquivalent, false);
});

test('分类不改入参', () => {
  const before = known({ input: null });
  const after = known({ structure: 'structure-v2' });
  const beforeSnapshot = { ...before };
  const afterSnapshot = { ...after };
  classifyChange(before, after);
  assert.deepEqual({ ...before }, beforeSnapshot);
  assert.deepEqual({ ...after }, afterSnapshot);
});
