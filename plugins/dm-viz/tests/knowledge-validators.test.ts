// dm-viz 验收套件回归：固定正/反/边界用例复现 pairs/acceptance 交付判据。纯函数级断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import { vizAcceptanceSuite, vizAcceptanceSuiteTopics } from '../src/knowledge-validators.js';
import { vizSeeds, VIZ_SEED_TOPICS } from '../src/knowledge-seeds.js';

interface SuiteCaseOutcome { verdicts: string[]; result: string }

test('acceptance suite cases reproduce expected outcomes: positive, negative, boundary', async () => {
  const groups = new Set(vizAcceptanceSuite.cases.map((testCase) => testCase.group));
  assert.ok(groups.has('positive') && groups.has('negative') && groups.has('boundary'), '三组判据缺一不可');
  for (const group of ['positive', 'negative', 'boundary']) {
    assert.ok(vizAcceptanceSuite.cases.some((testCase) => testCase.group === group), `${group} 组至少一例`);
  }
  for (const testCase of vizAcceptanceSuite.cases) {
    const actual = await vizAcceptanceSuite.execute({} as never, testCase);
    assert.deepEqual(actual, testCase.expected, `case ${testCase.id} 不匹配`);
  }
});

test('pending pair never defaults to pass: the negative case fails acceptance', async () => {
  const negatives = vizAcceptanceSuite.cases.filter((testCase) => testCase.group === 'negative');
  assert.ok(negatives.length >= 1, 'pending 反例必须存在');
  for (const testCase of negatives) {
    const actual = (await vizAcceptanceSuite.execute({} as never, testCase)) as SuiteCaseOutcome;
    assert.ok(actual.verdicts.includes('pending'), `${testCase.id} 必须携带 pending 配对`);
    assert.equal(actual.result, 'fail', 'pending 不得默认通过');
  }
});

test('boundary keeps diff pairs non-blocking while pending still blocks', async () => {
  const boundaries = vizAcceptanceSuite.cases.filter((testCase) => testCase.group === 'boundary');
  assert.ok(boundaries.length >= 2, 'diff 不阻断与 pending 阻断的边界各一例');
  const outcomes = await Promise.all(boundaries.map(async (testCase) => ({
    id: testCase.id,
    actual: (await vizAcceptanceSuite.execute({} as never, testCase)) as SuiteCaseOutcome,
  })));
  const diffOnly = outcomes.find((entry) => entry.id === 'diff-pair-does-not-block');
  const diffPlusPending = outcomes.find((entry) => entry.id === 'pending-blocks-despite-diff');
  assert.ok(diffOnly && diffPlusPending, '两个边界用例必须同时注册');
  assert.equal(diffOnly!.actual.result, 'pass', 'diff 配对不阻止交付');
  assert.equal(diffPlusPending!.actual.result, 'fail', 'diff 之外出现 pending 仍阻断');
});

test('suite targets acceptance-topic seeds with catalogue topics and digest-bound coverage', () => {
  const acceptanceSeed = vizSeeds.find((seed) => seed.knowledgeId === 'dm-viz.chart.acceptance');
  assert.ok(acceptanceSeed, 'acceptance 种子必须存在');
  assert.deepEqual(vizAcceptanceSuite.knowledgeIds, ['dm-viz.chart.acceptance']);
  // 复用 seed topics：套件主题面与插件目录（VIZ_SEED_TOPICS）同源。
  assert.deepEqual(vizAcceptanceSuiteTopics, [...(VIZ_SEED_TOPICS['dm-viz.chart.acceptance'] ?? [])]);
  assert.deepEqual(acceptanceSeed.topics, [...vizAcceptanceSuiteTopics]);
  for (const entry of vizAcceptanceSuite.coverage ?? []) {
    assert.match(entry.candidateDigest, /^[a-f0-9]{64}$/, 'coverage 摘要必须是 sha256 hex');
    for (const evidence of entry.evidence ?? []) {
      assert.equal(evidence.suiteId, vizAcceptanceSuite.id);
      assert.equal(evidence.suiteVersion, vizAcceptanceSuite.version);
      for (const caseId of evidence.caseIds) {
        assert.ok(vizAcceptanceSuite.cases.some((testCase) => testCase.id === caseId), `evidence 用例 ${caseId} 必须在套件内`);
      }
    }
  }
});
