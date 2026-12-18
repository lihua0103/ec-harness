/** 知识引用入参映射：四要素各自独立成立或缺失，缺的要素如实不设，不补造。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { knowledgeCitationInputOf, knowledgeCitationsResponse } from '../src/api-data/knowledge-citation-input.js';
import type { RunCitationFact } from '../src/api-data/knowledge-citation-input.js';

const fact = (overrides: Partial<RunCitationFact> = {}): RunCitationFact => ({
  runId: 'run-1',
  snapshotDigest: 'f'.repeat(64),
  knowledgeId: 'kn-1',
  revision: 3,
  contentDigest: 'digest-1',
  citedBy: 'rule-7',
  citedAt: '2026-01-01T00:00:00.000Z',
  locator: '方案 p.12',
  edcFamilies: [],
  conflictsWith: [],
  ...overrides,
});

test('完整事实映射出四要素：source 取定位，适用性含页集合与 EDC 族', () => {
  const citation = knowledgeCitationInputOf(fact({
    pageSet: 'FEC',
    edcFamilies: ['Rave', 'Inform'],
    conflictsWith: ['kn-2', 'kn-3'],
    validationScope: 'CRF 一致性',
  }));
  assert.deepEqual(citation, {
    source: '方案 p.12',
    applicability: '页集合 FEC；EDC 族 Rave、Inform',
    counterExamples: ['kn-2', 'kn-3'],
    validationScope: 'CRF 一致性',
  });
});

test('只有页集合或只有 EDC 族时适用性只写其一', () => {
  assert.equal(knowledgeCitationInputOf(fact({ pageSet: 'MR' })).applicability, '页集合 MR');
  assert.equal(knowledgeCitationInputOf(fact({ edcFamilies: ['ODM'] })).applicability, 'EDC 族 ODM');
});

test('页集合与 EDC 族都没有时不给适用性', () => {
  const citation = knowledgeCitationInputOf(fact());
  assert.equal('applicability' in citation, false);
});

test('空冲突清单不给反例，缺验证范围不给验证范围', () => {
  const citation = knowledgeCitationInputOf(fact({ pageSet: 'EC', edcFamilies: ['Rave'] }));
  assert.equal('counterExamples' in citation, false);
  assert.equal('validationScope' in citation, false);
});

test('响应体逐条映射且顺序一致', () => {
  const response = knowledgeCitationsResponse([
    fact({ locator: 'ALS c.3', pageSet: 'EC', edcFamilies: ['Rave'] }),
    fact({ runId: 'run-2', knowledgeId: 'kn-9' }),
  ]);
  assert.equal(response.items.length, 2);
  assert.equal(response.items[0].source, 'ALS c.3');
  assert.deepEqual(response.items[1], { source: '方案 p.12' });
});

test('空事实清单给空 items', () => {
  assert.deepEqual(knowledgeCitationsResponse([]), { items: [] });
});

test('真实 pageSet 数组、空值和不合法的混合条目不会破坏其余引用', () => {
  const cases = [fact({ pageSet: [' FEC ', 'EC'] }), fact({ pageSet: [] }),
    fact({ pageSet: ['MR'], edcFamilies: ['Rave'] }), fact({pageSet: JSON.parse('[1, "x"]')})];
  assert.deepEqual(knowledgeCitationsResponse(cases).items.map((item) => item.applicability),
    ['页集合 FEC、EC', undefined, '页集合 MR；EDC 族 Rave', undefined]);
});

test('既往通过的范围和最近一次失败的回执分列显示', () => {
  const lastValidationAttempt = { id: 'attempt-2', scope: 'new', passed: false };
  const item = knowledgeCitationInputOf(fact({ validationScope: 'old', validationReceiptId: 'attempt-1', lastValidationAttempt }));
  assert.equal(item.validationScope, 'old');
  assert.equal(item.validationReceiptId, 'attempt-1');
  assert.deepEqual(item.lastValidationAttempt, lastValidationAttempt);
  assert.equal(knowledgeCitationInputOf(fact({ lastValidationAttempt })).validationScope, undefined);
});
