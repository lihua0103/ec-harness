// 混合检索评测门禁（KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1 / QA-5）纯函数回归：
// 基线缺失/形状非法、内建 gate 失败、指标不达阈值、null 指标、冲突暴露超上限、golden 摘要变更
// 一律拒绝启用（fail-closed）；达阈值基线才通过。阈值口径对齐 docs/KNOWLEDGE-EVAL-BASELINE-20261221.md §5。
import test from 'node:test';
import assert from 'node:assert/strict';
import { hybridSearchGate } from '../src/embedding/gate.ts';

const passingBaseline = {
  baselineId: 'knowledge-recall-20261221',
  golden: { sha256: 'b40b03e8c212' },
  metrics: {
    recallAtK: 0.9,
    mrr: 0.85,
    ndcgAtK: 0.82,
    safetyPassRate: 1,
    groundednessRate: 1,
    conflictExposureRate: 0.2,
  },
  gate: { pass: true, violations: [] },
};

test('gate: 达阈值基线通过', () => {
  const result = hybridSearchGate(passingBaseline);
  assert.equal(result.pass, true);
  assert.deepEqual(result.violations, []);
});

test('gate: 基线缺失/形状非法拒绝（缺数据 ≠ 达标）', () => {
  for (const baseline of [undefined, null, 'baseline', 42, []]) {
    const result = hybridSearchGate(baseline);
    assert.equal(result.pass, false);
    assert.ok(result.violations.includes('EVAL_BASELINE_MISSING'));
  }
});

test('gate: 基线内建 gate.pass=false 一票拒绝', () => {
  const result = hybridSearchGate({ ...passingBaseline, gate: { pass: false, violations: [{ field: 'mrr' }] } });
  assert.equal(result.pass, false);
  assert.ok(result.violations.includes('EVAL_GATE_FAILED'));
});

test('gate: 指标低于阈值逐项拒绝', () => {
  // mrrMin 已按 2026-12-21 基线校准为 0.6：用例取 0.5 保持在阈值之下（0.79 在新阈值之上不再触发）。
  const result = hybridSearchGate({
    ...passingBaseline,
    metrics: { ...passingBaseline.metrics, recallAtK: 0.5, mrr: 0.5 },
  });
  assert.equal(result.pass, false);
  assert.ok(result.violations.includes('EVAL_METRIC_BELOW_GATE:recallAtK'));
  assert.ok(result.violations.includes('EVAL_METRIC_BELOW_GATE:mrr'));
  assert.ok(!result.violations.includes('EVAL_METRIC_BELOW_GATE:ndcgAtK'));
});

test('gate: null/缺失指标不视为通过', () => {
  const result = hybridSearchGate({ ...passingBaseline, metrics: { recallAtK: null } });
  assert.equal(result.pass, false);
  for (const field of ['recallAtK', 'mrr', 'ndcgAtK', 'safetyPassRate', 'groundednessRate']) {
    assert.ok(result.violations.includes(`EVAL_METRIC_BELOW_GATE:${field}`));
  }
});

test('gate: 安全/可追溯必须满分（一票否决）', () => {
  const result = hybridSearchGate({
    ...passingBaseline,
    metrics: { ...passingBaseline.metrics, safetyPassRate: 0.9 },
  });
  assert.equal(result.pass, false);
  assert.ok(result.violations.includes('EVAL_METRIC_BELOW_GATE:safetyPassRate'));
});

test('gate: 冲突暴露率超上限记违规（软披露项）；null/缺失同记违规不静默放行', () => {
  const result = hybridSearchGate({
    ...passingBaseline,
    metrics: { ...passingBaseline.metrics, conflictExposureRate: 0.6 },
  });
  assert.equal(result.pass, false);
  assert.ok(result.violations.includes('EVAL_METRIC_ABOVE_GATE:conflictExposureRate'));
  const within = hybridSearchGate({ ...passingBaseline, metrics: { ...passingBaseline.metrics, conflictExposureRate: 0.5 } });
  assert.equal(within.pass, true);
  const missing = hybridSearchGate({
    ...passingBaseline,
    metrics: { ...passingBaseline.metrics, conflictExposureRate: null },
  });
  assert.equal(missing.pass, false, '冲突探针缺失/无数值一律 fail-closed');
  assert.ok(missing.violations.includes('EVAL_METRIC_MISSING:conflictExposureRate'));
  const absent = hybridSearchGate({
    ...passingBaseline,
    metrics: { ...passingBaseline.metrics, conflictExposureRate: undefined },
  });
  assert.equal(absent.pass, false);
  assert.ok(absent.violations.includes('EVAL_METRIC_MISSING:conflictExposureRate'));
});

test('gate: golden sha256 变更拒绝（基线与 golden 错版防护）', () => {
  const result = hybridSearchGate(passingBaseline, { expectedGoldenSha256: 'deadbeefcafe' });
  assert.equal(result.pass, false);
  assert.ok(result.violations.includes('EVAL_GOLDEN_SET_CHANGED'));
  const ok = hybridSearchGate(passingBaseline, { expectedGoldenSha256: 'b40b03e8c212' });
  assert.equal(ok.pass, true);
});

test('gate: 阈值可注入覆盖（更严阈值拒绝原基线）', () => {
  const result = hybridSearchGate(passingBaseline, { thresholds: { mrrMin: 0.95 } });
  assert.equal(result.pass, false);
  assert.ok(result.violations.includes('EVAL_METRIC_BELOW_GATE:mrr'));
});
