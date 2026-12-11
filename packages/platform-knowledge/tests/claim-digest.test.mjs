// KNW-08：主张摘要纯函数内核测试——正文、单条主张、主张集合、覆盖绑定各自可复算，
// 顺序无关；非法 claimId、重复 claimId、空集合按稳定拒绝码抛错。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalJson,
  claimDigest,
  claimSetDigest,
  contentDigest,
  coverageDigest,
  verifyClaimSetDigest,
} from '../lib/index.js';

const HEX = /^[0-9a-f]{64}$/;
const claimA = { claimId: 'claim-a', claim: '阈值必须为正数', checkType: 'json-pointer-eq', checkArgs: { pointer: '/threshold', equals: 1 } };
const claimB = { claimId: 'claim-b', claim: '结果必须落在区间内', checkType: 'case-eq', checkArgs: { pointer: '/result' } };

const errorCode = (fn) => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error instanceof Error && 'code' in error ? error.code : undefined;
  }
};

test('canonicalJson is independent of key insertion order', () => {
  const left = { b: [1, { d: true, c: 'x' }], a: null };
  const right = { a: null, b: [1, { c: 'x', d: true }] };
  assert.equal(canonicalJson(left), canonicalJson(right));
  assert.equal(canonicalJson({ a: 1 }), '{"a":1}');
  assert.notEqual(canonicalJson({ a: 1 }), canonicalJson({ a: 2 }));
});

test('contentDigest changes when the candidate body changes', () => {
  const body = { title: '方法', method: '先校验再执行', claims: ['阈值必须为正数'] };
  const edited = { ...body, method: '先执行再校验' };
  assert.equal(contentDigest(body), contentDigest({ claims: body.claims, method: body.method, title: body.title }));
  assert.notEqual(contentDigest(body), contentDigest(edited));
  assert.match(contentDigest(body), HEX);
});

test('claimDigest is independent of key order but sensitive to each content field', () => {
  const reordered = { checkArgs: claimA.checkArgs, checkType: claimA.checkType, claim: claimA.claim, claimId: claimA.claimId };
  assert.equal(claimDigest(claimA), claimDigest(reordered));
  assert.notEqual(claimDigest(claimA), claimDigest({ ...claimA, claim: '阈值必须为非负数' }));
  assert.notEqual(claimDigest(claimA), claimDigest({ ...claimA, checkType: 'case-eq' }));
  assert.notEqual(claimDigest(claimA), claimDigest({ ...claimA, checkArgs: { pointer: '/threshold', equals: 2 } }));
  assert.match(claimDigest(claimA), HEX);
});

test('claimDigest excludes case bindings from the claim content', () => {
  // 用例绑定属于 coverage，不属于主张内容：附加 caseIds 不改变 claimDigest。
  assert.equal(claimDigest(claimA), claimDigest({ ...claimA, caseIds: ['pos', 'neg'] }));
});

test('claimSetDigest ignores input order', () => {
  assert.equal(claimSetDigest([claimA, claimB]), claimSetDigest([claimB, claimA]));
  assert.match(claimSetDigest([claimA, claimB]), HEX);
});

test('claimSetDigest changes when one claim changes', () => {
  const changed = [claimA, { ...claimB, claim: '结果必须落在闭区间内' }];
  assert.notEqual(claimSetDigest([claimA, claimB]), claimSetDigest(changed));
});

test('claimSetDigest rejects an empty set with CLAIM_SET_EMPTY', () => {
  assert.equal(errorCode(() => claimSetDigest([])), 'CLAIM_SET_EMPTY');
});

test('claimSetDigest rejects a blank claimId with CLAIM_ID_INVALID', () => {
  assert.equal(errorCode(() => claimSetDigest([{ ...claimA, claimId: '   ' }])), 'CLAIM_ID_INVALID');
  assert.equal(errorCode(() => claimSetDigest([{ ...claimA, claimId: '' }])), 'CLAIM_ID_INVALID');
});

test('claimSetDigest rejects a duplicate claimId with CLAIM_ID_DUPLICATE', () => {
  assert.equal(errorCode(() => claimSetDigest([claimA, { ...claimB, claimId: claimA.claimId }])), 'CLAIM_ID_DUPLICATE');
});

test('verifyClaimSetDigest accepts a matching digest and rejects a mismatched one', () => {
  const setDigest = claimSetDigest([claimA, claimB]);
  assert.equal(verifyClaimSetDigest([claimB, claimA], setDigest), true);
  assert.equal(verifyClaimSetDigest([claimA], setDigest), false);
  assert.equal(verifyClaimSetDigest([], setDigest), false);
});

const coverage = {
  knowledgeId: 'claim.digest',
  candidateRevision: 3,
  contentDigest: contentDigest({ method: '先校验再执行' }),
  claimSetDigest: claimSetDigest([claimA, claimB]),
  suiteId: 'suite-digest',
  suiteVersion: '1.0.0',
  caseIds: ['pos', 'neg', 'edge'],
  expectedDigests: ['aaa', 'bbb'],
};

test('coverageDigest is stable and ignores case/expected order', () => {
  assert.equal(coverageDigest(coverage), coverageDigest({ ...coverage, caseIds: ['edge', 'pos', 'neg'], expectedDigests: ['bbb', 'aaa'] }));
  assert.match(coverageDigest(coverage), HEX);
});

test('coverageDigest changes when candidateRevision changes', () => {
  assert.notEqual(coverageDigest(coverage), coverageDigest({ ...coverage, candidateRevision: 4 }));
});

test('coverageDigest changes when contentDigest changes', () => {
  assert.notEqual(coverageDigest(coverage), coverageDigest({ ...coverage, contentDigest: contentDigest({ method: '换了正文' }) }));
});

test('coverageDigest changes when claimSetDigest changes', () => {
  assert.notEqual(coverageDigest(coverage), coverageDigest({ ...coverage, claimSetDigest: claimSetDigest([claimA]) }));
});

test('coverageDigest changes when suiteId or suiteVersion changes', () => {
  assert.notEqual(coverageDigest(coverage), coverageDigest({ ...coverage, suiteId: 'suite-other' }));
  assert.notEqual(coverageDigest(coverage), coverageDigest({ ...coverage, suiteVersion: '2.0.0' }));
});

test('coverageDigest changes when caseIds or expectedDigests change', () => {
  assert.notEqual(coverageDigest(coverage), coverageDigest({ ...coverage, caseIds: ['pos', 'neg'] }));
  assert.notEqual(coverageDigest(coverage), coverageDigest({ ...coverage, caseIds: ['pos', 'neg', 'edge', 'extra'] }));
  assert.notEqual(coverageDigest(coverage), coverageDigest({ ...coverage, expectedDigests: ['aaa', 'ccc'] }));
});

test('every digest produced by the kernel is 64 lowercase hex characters', () => {
  const values = [
    contentDigest({ method: 'x' }),
    claimDigest(claimA),
    claimSetDigest([claimA]),
    coverageDigest(coverage),
  ];
  for (const value of values) assert.match(value, HEX);
});
