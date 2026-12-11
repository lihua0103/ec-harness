import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCandidateRevisions } from '../src/delivery/candidate-revision-check.js';

const finding = (key: string, boundCandidateRevision?: string) =>
  boundCandidateRevision === undefined ? { key } : { key, boundCandidateRevision };

test('known === undefined：不校验，无 violation', () => {
  const result = checkCandidateRevisions([finding('a', '3'), finding('b', '9')], undefined);
  assert.equal(result.checked, false);
  assert.deepEqual(result.violations, []);
});

test('known 为空对象：不校验，无 violation', () => {
  const result = checkCandidateRevisions([finding('a', '3')], {});
  assert.equal(result.checked, false);
  assert.deepEqual(result.violations, []);
});

test('发现未带 boundCandidateRevision：跳过，无 violation', () => {
  const result = checkCandidateRevisions([finding('a'), finding('b')], { pkg: '3' });
  assert.equal(result.checked, true);
  assert.deepEqual(result.violations, []);
});

test('修订在值集合内：无 violation', () => {
  const result = checkCandidateRevisions([finding('a', '3'), finding('b', '7')], { pkg: '3', other: '7' });
  assert.equal(result.checked, true);
  assert.deepEqual(result.violations, []);
});

test('修订不在集合内：一条 violation，key 正确', () => {
  const result = checkCandidateRevisions([finding('a', '4')], { pkg: '3' });
  assert.equal(result.checked, true);
  assert.equal(result.violations.length, 1);
  assert.deepEqual(result.violations[0], { key: 'a', boundCandidateRevision: '4' });
});

test('多条混合：只报未命中的', () => {
  const result = checkCandidateRevisions(
    [finding('hit', '3'), finding('miss', '5'), finding('skip')],
    { pkg: '3' },
  );
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].key, 'miss');
  assert.equal(result.violations[0].boundCandidateRevision, '5');
});

test('同一 key 重复出现各算各的', () => {
  const result = checkCandidateRevisions([finding('dup', '3'), finding('dup', '5')], { pkg: '3' });
  assert.equal(result.violations.length, 1);
  assert.deepEqual(result.violations[0], { key: 'dup', boundCandidateRevision: '5' });
});
