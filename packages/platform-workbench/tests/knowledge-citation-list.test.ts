import assert from 'node:assert/strict';
import test from 'node:test';
import type { KnowledgeCitationInput } from '../src/view-models/knowledge-citation.js';
import { isCitationComplete, knowledgeCitationListView, knowledgeCitationView } from '../src/view-models/knowledge-citation.js';

const fullCitation: KnowledgeCitationInput = {
  source: 'Protocol v3 §4.2',
  applicability: '门诊随访数据',
  counterExamples: ['急诊分诊'],
  validationScope: '2025 Q3 抽样复核',
};
const partialCitation: KnowledgeCitationInput = {
  source: '指南 2024',
  applicability: '住院流程',
};

test('KNW-17: the citation list view keeps order and shapes each entry independently', () => {
  const entries = [fullCitation, partialCitation, {}];
  const list = knowledgeCitationListView(entries);
  assert.equal(list.count, 3);
  assert.equal(list.empty, false);
  assert.deepEqual(
    list.views.map((view) => view.map((element) => element.known)),
    [
      [true, true, true, true],
      [true, true, false, false],
      [false, false, false, false],
    ],
  );
  // 顺序与输入一致：逐条与单对象视图求值相同。
  entries.forEach((entry, index) => {
    assert.deepEqual(list.views[index], knowledgeCitationView(entry));
  });
});

test('KNW-17: an empty citation list is empty with count 0, a missing-elements entry is not', () => {
  const empty = knowledgeCitationListView([]);
  assert.equal(empty.count, 0);
  assert.equal(empty.empty, true);
  assert.deepEqual(empty.views, []);

  const oneUnknown = knowledgeCitationListView([{}]);
  assert.equal(oneUnknown.count, 1);
  assert.equal(oneUnknown.empty, false);
  assert.equal(isCitationComplete(oneUnknown.views[0]), false);
});

test('KNW-17: a single-entry list matches the legacy single-object result', () => {
  const list = knowledgeCitationListView([fullCitation]);
  assert.equal(list.count, 1);
  assert.deepEqual(list.views[0], knowledgeCitationView(fullCitation));
  assert.deepEqual(
    list.views[0].map((element) => element.key),
    ['citation.source', 'citation.applicability', 'citation.counterExamples', 'citation.validationScope'],
  );
  assert.equal(isCitationComplete(list.views[0]), true);
});
