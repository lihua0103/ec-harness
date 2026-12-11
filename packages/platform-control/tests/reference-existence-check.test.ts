/** 引用确定性校验（QCP-07）用例：已知集合缺失或为空时如实跳过、命中任一集合即通过、
 *  未命中按集合情况记原因、空引用跳过、同一 (key, ref) 只记一条。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkReferences } from '../src/delivery/reference-existence-check.js';

const finding = (key: string, evidenceRefs?: readonly string[]) =>
  evidenceRefs === undefined ? { key } : { key, evidenceRefs };

test('known === undefined：不校验，无 violation', () => {
  const result = checkReferences([finding('a', ['in-1'])], undefined);
  assert.equal(result.checked, false);
  assert.deepEqual(result.violations, []);
});

test('inputIds 与 knowledgeIds 都为空数组：不校验，无 violation', () => {
  const result = checkReferences([finding('a', ['in-1'])], { inputIds: [], knowledgeIds: [] });
  assert.equal(result.checked, false);
  assert.deepEqual(result.violations, []);
});

test('全部引用都在 inputIds 内：无 violation', () => {
  const result = checkReferences([finding('a', ['in-1', 'in-2']), finding('b', ['in-3'])], {
    inputIds: ['in-1', 'in-2', 'in-3'],
  });
  assert.equal(result.checked, true);
  assert.deepEqual(result.violations, []);
});

test('全部引用都在 knowledgeIds 内：无 violation', () => {
  const result = checkReferences([finding('a', ['k-1']), finding('b', ['k-2'])], {
    knowledgeIds: ['k-1', 'k-2'],
  });
  assert.equal(result.checked, true);
  assert.deepEqual(result.violations, []);
});

test('引用命中两个集合之一即可通过', () => {
  const result = checkReferences([finding('a', ['in-1', 'k-1']), finding('b', ['k-2'])], {
    inputIds: ['in-1'],
    knowledgeIds: ['k-1', 'k-2'],
  });
  assert.equal(result.checked, true);
  assert.deepEqual(result.violations, []);
});

test('引用不在任一集合：一条 violation，reason 为 unknown，key 与 ref 正确', () => {
  const result = checkReferences([finding('a', ['in-1', 'ghost'])], {
    inputIds: ['in-1'],
    knowledgeIds: ['k-1'],
  });
  assert.equal(result.checked, true);
  assert.equal(result.violations.length, 1);
  assert.deepEqual(result.violations[0], { key: 'a', ref: 'ghost', reason: 'unknown' });
});

test('只有 inputIds 非空时未命中记 unknown-input', () => {
  const result = checkReferences([finding('a', ['ghost'])], { inputIds: ['in-1'] });
  assert.equal(result.violations.length, 1);
  assert.deepEqual(result.violations[0], { key: 'a', ref: 'ghost', reason: 'unknown-input' });
});

test('只有 knowledgeIds 非空时未命中记 unknown-knowledge', () => {
  const result = checkReferences([finding('a', ['ghost'])], { knowledgeIds: ['k-1'] });
  assert.equal(result.violations.length, 1);
  assert.deepEqual(result.violations[0], { key: 'a', ref: 'ghost', reason: 'unknown-knowledge' });
});

test('空字符串与纯空白 ref 被跳过不记违规', () => {
  const result = checkReferences([finding('a', ['', '   ', 'in-1'])], { inputIds: ['in-1'] });
  assert.equal(result.checked, true);
  assert.deepEqual(result.violations, []);
});

test('同一 (key, ref) 重复出现只记一条，保序', () => {
  const result = checkReferences(
    [finding('a', ['ghost', 'ghost', 'other']), finding('b', ['ghost'])],
    { inputIds: ['in-1'] },
  );
  assert.equal(result.violations.length, 3);
  assert.deepEqual(
    result.violations.map((violation) => `${violation.key}:${violation.ref}`),
    ['a:ghost', 'a:other', 'b:ghost'],
  );
});
