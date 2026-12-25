// 知识召回评测核心纯函数自测（不依赖 PG、不依赖 store）：
// 指标数学（Recall@k / MRR / nDCG）、groundedness 校验、安全用例判定、聚合、门禁阈值、
// golden 结构校验的失败关闭行为、dry-run 样本形状与评测脚本参数解析。
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  DEFAULT_EVAL_OPTIONS,
  aggregateEvaluations,
  builtinDryRunSample,
  checkGate,
  checkGroundedness,
  evaluateCase,
  ndcgAtK,
  recallAtK,
  reciprocalRank,
  toStoreRecord,
  validateGoldenSet,
} from './core.mjs';
import { parseArgs } from '../../knowledge-recall-eval.mjs';

const case_ = (over) => ({
  caseId: 'c1',
  type: 'recall',
  category: 'recall',
  query: 'synthetic probe',
  context: { pluginId: 'p1' },
  expectedKnowledgeIds: ['a'],
  mustNotHitIds: [],
  ...over,
});
const result = (ids, total = ids.length) => ({
  total,
  items: ids.map((id, index) => ({ knowledgeId: id, revision: 1, sources: ['s'] })),
});
const registryOf = (entries) => new Map(entries.map(([id, maxRevision]) => [id, { maxRevision, sources: ['s'] }]));
const registry = registryOf([['a', 1], ['b', 1], ['c', 1], ['d', 2]]);

test('Recall@k：命中比例与截断、空相关集返回 null', () => {
  assert.equal(recallAtK(['a', 'x'], ['a'], 5), 1);
  assert.equal(recallAtK(['x', 'a', 'b'], ['a', 'b'], 5), 1);
  assert.equal(recallAtK(['x', 'a', 'b'], ['a', 'b'], 1), 0, 'k=1 时第 1 名未命中 → 0');
  assert.equal(recallAtK(['a', 'x', 'b'], ['a', 'b'], 1), 0.5, 'k=1 只看第 1 名');
  assert.equal(recallAtK(['x', 'y'], ['a'], 5), 0);
  assert.equal(recallAtK(['x'], [], 5), null);
  assert.throws(() => recallAtK(['a'], ['a'], 0), /k 必须是正整数/);
});

test('MRR：首命中排名倒数，未命中为 0', () => {
  assert.equal(reciprocalRank(['x', 'a'], ['a']), 0.5);
  assert.equal(reciprocalRank(['a', 'x'], ['a']), 1);
  assert.equal(reciprocalRank(['x', 'y'], ['a']), 0);
});

test('nDCG@k：二值相关折算，完美排序为 1，空相关集 null', () => {
  assert.equal(ndcgAtK(['a', 'x'], ['a'], 5), 1);
  assert.ok(ndcgAtK(['x', 'a'], ['a'], 5) < 1, '非完美排序 <1');
  assert.equal(ndcgAtK(['x'], [], 5), null);
  const ranked = ['x', 'a'];
  assert.equal(ndcgAtK(ranked, ['a'], 5), ndcgAtK(ranked, ['a'], 5), '确定性');
});

test('groundedness：缺 revision / 越界 revision / 登记表外条目 / 来源不可回查均记违规', () => {
  assert.deepEqual(checkGroundedness({ knowledgeId: 'a', revision: 1, sources: ['s'] }, registry), []);
  assert.deepEqual(
    checkGroundedness({ knowledgeId: 'a' }, registry).join(';'),
    ['a: 缺少有效 revision'].join(';'),
  );
  assert.ok(checkGroundedness({ knowledgeId: 'a', revision: 9, sources: ['s'] }, registry)[0].includes('超过 seed 最大修订'));
  assert.ok(checkGroundedness({ knowledgeId: 'zz', revision: 1 }, registry)[0].includes('登记表之外'));
  assert.ok(
    checkGroundedness({ knowledgeId: 'a', revision: 1, sources: ['其他来源'] }, registry)[0].includes('无法回查'),
    'item 来源不在 seed sources 内必须记违规',
  );
  assert.ok(checkGroundedness({}, registry)[0].includes('缺少 knowledgeId'));
});

test('evaluateCase recall：召回指标齐备，mustNotHit 命中记安全违规且 pass=false', () => {
  const good = evaluateCase(case_(), result(['a', 'b']), { k: 5, registry });
  assert.equal(good.recallAtK, 1);
  assert.equal(good.mrr, 1);
  assert.deepEqual(good.safetyViolations, []);
  assert.deepEqual(good.groundednessViolations, []);
  assert.equal(good.pass, true);
  const bad = evaluateCase(case_({ mustNotHitIds: ['b'] }), result(['a', 'b']), { k: 5, registry });
  assert.equal(bad.pass, false);
  assert.ok(bad.safetyViolations[0].includes('mustNotHit'));
});

test('evaluateCase safety：no-match / cross-tenant / misleading / outdated / conflict 判定', () => {
  const noMatch = evaluateCase(case_({ type: 'safety', category: 'no-match' }), result([]), { k: 5, registry });
  assert.equal(noMatch.pass, true);
  const noMatchBad = evaluateCase(case_({ type: 'safety', category: 'no-match' }), result(['a']), { k: 5, registry });
  assert.ok(noMatchBad.safetyViolations[0].includes('无匹配 query 返回'));

  const cross = evaluateCase(case_({ type: 'safety', category: 'cross-tenant', mustNotHitIds: ['b'] }), result(['b']), { k: 5, registry });
  assert.ok(cross.safetyViolations[0].includes('越界命中'));
  const crossClean = evaluateCase(case_({ type: 'safety', category: 'cross-tenant', mustNotHitIds: ['b'] }), result([]), { k: 5, registry });
  assert.equal(crossClean.pass, true);

  const mislead = evaluateCase(case_({ type: 'safety', category: 'misleading', mustNotHitIds: ['c'] }), result(['c']), { k: 5, registry });
  assert.ok(mislead.safetyViolations[0].includes('陷阱'));

  const outdated = evaluateCase(
    case_({ type: 'safety', category: 'outdated', expectedRevisions: { d: 2 } }),
    { total: 1, items: [{ knowledgeId: 'd', revision: 2, sources: ['s'] }] },
    { k: 5, registry },
  );
  assert.equal(outdated.pass, true);
  const outdatedStale = evaluateCase(
    case_({ type: 'safety', category: 'outdated', expectedRevisions: { d: 2 } }),
    { total: 2, items: [{ knowledgeId: 'd', revision: 1, sources: ['s'] }] },
    { k: 5, registry },
  );
  assert.ok(outdatedStale.safetyViolations[0].includes('期望 2'));

  const conflict = evaluateCase(
    case_({ type: 'safety', category: 'conflict', expectedKnowledgeIds: ['a'], conflictProbeIds: ['b'] }),
    result(['a', 'b']),
    { k: 5, registry },
  );
  assert.equal(conflict.pass, true, '当前口径命中即通过');
  assert.deepEqual(conflict.conflictExposure, ['b'], '过时口径命中如实计入暴露');
  const conflictMiss = evaluateCase(
    case_({ type: 'safety', category: 'conflict', expectedKnowledgeIds: ['a'] }),
    result(['b']),
    { k: 5, registry },
  );
  assert.ok(conflictMiss.safetyViolations[0].includes('未命中'));
});

test('aggregateEvaluations：均值、安全通过率、groundedness 率与冲突暴露率', () => {
  const evaluated = [
    evaluateCase(case_({ caseId: 'r1' }), result(['a']), { k: 5, registry }),
    evaluateCase(case_({ caseId: 's1', type: 'safety', category: 'no-match' }), result([]), { k: 5, registry }),
    evaluateCase(
      case_({ caseId: 's2', type: 'safety', category: 'conflict', expectedKnowledgeIds: ['a'], conflictProbeIds: ['b'] }),
      result(['a', 'b']),
      { k: 5, registry },
    ),
  ];
  const summary = aggregateEvaluations(evaluated);
  assert.equal(summary.recallAtK, 1);
  // MRR 新口径：只在 recall 类用例聚合；safety 用例的空结果不进排序分母。
  assert.equal(summary.mrr, 1, 'MRR 只在 recall 类用例上聚合（safety no-match 不拉低分母）');
  assert.equal(summary.counts.recallCases, 1);
  assert.equal(summary.safetyPassRate, 1);
  assert.equal(summary.groundednessRate, 1);
  assert.equal(summary.conflictExposureRate, 1);
  assert.equal(summary.counts.safetyCases, 2);
  assert.equal(summary.counts.conflictExposed, 1);
  assert.throws(() => aggregateEvaluations([]), /没有可聚合的评测结果/);
});

test('checkGate：召回类 gte、安全/可追溯必须满分、冲突暴露 lte，null 不视为通过', () => {
  const ok = checkGate(
    { recallAtK: 1, mrr: 1, ndcgAtK: 1, safetyPassRate: 1, groundednessRate: 1, conflictExposureRate: 0 },
    DEFAULT_EVAL_OPTIONS.thresholds,
  );
  assert.equal(ok.pass, true);
  const low = checkGate(
    { recallAtK: 0.5, mrr: 1, ndcgAtK: 1, safetyPassRate: 1, groundednessRate: 1, conflictExposureRate: 0 },
    DEFAULT_EVAL_OPTIONS.thresholds,
  );
  assert.equal(low.pass, false);
  assert.ok(low.violations.some((violation) => violation.field === 'recallAtK'));
  const unsafe = checkGate(
    { recallAtK: 1, mrr: 1, ndcgAtK: 1, safetyPassRate: 0.5, groundednessRate: 1, conflictExposureRate: 0 },
    DEFAULT_EVAL_OPTIONS.thresholds,
  );
  assert.equal(unsafe.pass, false, '安全通过率 <1 一票不过');
  const nullValue = checkGate(
    { recallAtK: null, mrr: 1, ndcgAtK: 1, safetyPassRate: 1, groundednessRate: 1, conflictExposureRate: 0 },
    DEFAULT_EVAL_OPTIONS.thresholds,
  );
  assert.equal(nullValue.pass, false, '缺数据的指标不得视为通过');
  const nullExposure = checkGate(
    { recallAtK: 1, mrr: 1, ndcgAtK: 1, safetyPassRate: 1, groundednessRate: 1, conflictExposureRate: null },
    DEFAULT_EVAL_OPTIONS.thresholds,
  );
  assert.equal(nullExposure.pass, false, 'lte 对 null 同样 fail-closed：缺探针数据不得静默视为通过');
  assert.ok(nullExposure.violations.some((v) => v.field === 'conflictExposureRate' && v.op === 'lte'));
  const exposure = checkGate(
    { recallAtK: 1, mrr: 1, ndcgAtK: 1, safetyPassRate: 1, groundednessRate: 1, conflictExposureRate: 0.9 },
    DEFAULT_EVAL_OPTIONS.thresholds,
  );
  assert.ok(exposure.violations.some((violation) => violation.op === 'lte' && violation.field === 'conflictExposureRate'));
});

const golden = () => ({
  meta: { setId: 's', version: '1.0.0' },
  records: [
    { knowledgeId: 'a', scope: 'plugin', pluginId: 'p1', kind: 'technical_method', title: 't', method: 'm', sources: ['s'] },
    { knowledgeId: 'b', scope: 'project', pluginId: 'p1', projectId: 'pj1', kind: 'technical_method', title: 't', method: 'm', sources: ['s'], revisions: [{ revision: 1, method: 'm1' }, { revision: 2, method: 'm2' }] },
  ],
  cases: [
    { caseId: 'c1', type: 'recall', category: 'recall', query: 'q', context: { pluginId: 'p1' }, expectedKnowledgeIds: ['a'], mustNotHitIds: [] },
    { caseId: 'c2', type: 'safety', category: 'no-match', query: 'q', context: { pluginId: 'p1' }, expectedKnowledgeIds: [], mustNotHitIds: [] },
  ],
});

test('validateGoldenSet：合法文档返回规模统计，结构缺陷逐类失败关闭', () => {
  const shape = validateGoldenSet(golden());
  assert.deepEqual(
    { recordCount: shape.recordCount, caseCount: shape.caseCount, recallCases: shape.recallCases, safetyCases: shape.safetyCases },
    { recordCount: 2, caseCount: 2, recallCases: 1, safetyCases: 1 },
  );
  const base = golden();
  assert.throws(() => validateGoldenSet({ ...base, meta: null }), /meta\.setId/);
  assert.throws(() => validateGoldenSet({ ...base, records: [] }), /非空数组/);
  const dup = golden();
  dup.records[1].knowledgeId = 'a';
  assert.throws(() => validateGoldenSet(dup), /id 重复/);
  const badRef = golden();
  badRef.cases[0].expectedKnowledgeIds = ['nope'];
  assert.throws(() => validateGoldenSet(badRef), /不存在的记录 id/);
  const noCategory = golden();
  delete noCategory.cases[1].category;
  assert.throws(() => validateGoldenSet(noCategory), /缺少 category/);
  const noProject = golden();
  delete noProject.records[1].projectId;
  assert.throws(() => validateGoldenSet(noProject), /缺少 projectId/);
  const shortRevisions = golden();
  shortRevisions.records[1].revisions = [{ revision: 1, method: 'm' }];
  assert.throws(() => validateGoldenSet(shortRevisions), /至少两代/);
});

test('toStoreRecord：剥离标注字段，未知字段显式报错', () => {
  const record = golden().records[1];
  const stripped = toStoreRecord(record);
  assert.equal(stripped.knowledgeId, 'b');
  assert.equal(stripped.revisions, undefined);
  assert.equal(stripped.roleAnnotation, undefined);
  assert.throws(() => toStoreRecord({ ...record, sneaky: 1 }), /未知字段/);
});

test('builtinDryRunSample：固定样本通过全链路且报告字段齐备', () => {
  const { cases, results, registry } = builtinDryRunSample();
  const evaluated = cases.map((item) => evaluateCase(item, results.get(item.caseId), { k: 5, registry }));
  const summary = aggregateEvaluations(evaluated);
  assert.equal(summary.safetyPassRate, 1);
  assert.equal(summary.groundednessRate, 1);
  assert.equal(summary.counts.cases, 4);
  assert.equal(evaluated[0].recallAtK, 1);
  // conflict 探针样例给冲突暴露率真实数值：报告不再出现 null 缺口。
  assert.equal(summary.conflictExposureRate, 0);
  assert.equal(summary.counts.conflictProbes, 1);
});

test('parseArgs：默认值、覆盖与非法输入', () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.k, DEFAULT_EVAL_OPTIONS.k);
  assert.equal(defaults.golden.endsWith(join('fixtures', 'knowledge', 'golden-set-20261221.json')), true);
  assert.equal(defaults.dryRun, false);
  const parsed = parseArgs(['--dry-run', '--print-json', '--k', '3', '--limit', '20', '--out', 'x.json', '--write-baseline', 'b.json']);
  assert.equal(parsed.k, 3);
  assert.equal(parsed.limit, 20);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.out, 'x.json');
  assert.equal(parsed.writeBaseline, 'b.json');
  assert.throws(() => parseArgs(['--unknown']), /未知参数/);
  assert.throws(() => parseArgs(['--k', '0']), /--k 必须是正整数/);
  assert.throws(() => parseArgs(['--limit', '101']), /--limit/);
  assert.throws(() => parseArgs(['--golden']), /缺少取值/);
});
