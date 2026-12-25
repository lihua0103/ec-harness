// EL-16 项目簇配对 bootstrap 单测：整簇重抽保持配对、簇内/簇间等权、簇规模/ICC/双侧 CI、
// 单侧 95% 下界、种子与 B≥2000 可复现、样本不足返回 BLOCKED/INSUFFICIENT_EVIDENCE。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BOOTSTRAP_RESAMPLES,
  IMPLEMENTATION_VERSION,
  mulberry32,
  pairedClusterBootstrap,
} from './cluster-bootstrap.mjs';

const B = 2000;

function varyingPairs() {
  return [
    { clusterId: 'cluster-a', treatment: 1.2, control: 1.0 },
    { clusterId: 'cluster-a', treatment: 0.9, control: 0.5 },
    { clusterId: 'cluster-b', treatment: 1.5, control: 1.0 },
    { clusterId: 'cluster-b', treatment: 0.8, control: 0.7 },
    { clusterId: 'cluster-b', treatment: 1.1, control: 0.8 },
    { clusterId: 'cluster-c', treatment: 0.4, control: 0.5 },
    { clusterId: 'cluster-d', treatment: 1.3, control: 0.7 },
    { clusterId: 'cluster-d', treatment: 1.0, control: 0.8 },
  ];
}

test('mulberry32 确定性纯函数：同种子同序列，不同种子不同序列', () => {
  const a1 = mulberry32(42);
  const a2 = mulberry32(42);
  const b = mulberry32(43);
  const first = [a1(), a1(), a1()];
  const second = [a2(), a2(), a2()];
  const other = [b(), b(), b()];
  assert.deepEqual(first, second);
  assert.notDeepEqual(first, other);
  assert.equal(first.every((value) => value >= 0 && value < 1), true);
});

test('整簇重抽保持簇内配对，簇内等权、簇间等权', () => {
  // 簇 A 有 4 对差异 +1（簇均值 1），簇 B 有 1 对差异 -1（簇均值 -1）。
  // 簇内等权：簇均值是簇内配对差异算术平均；簇间等权：点估计 = (1 + (-1))/2 = 0，
  // 不是把所有配对合并等权的 0.6。
  const pairs = [
    ...Array.from({ length: 4 }, () => ({ clusterId: 'cluster-a', difference: 1 })),
    { clusterId: 'cluster-b', difference: -1 },
  ];
  const result = pairedClusterBootstrap({ pairs, seed: 7, B });
  assert.equal(result.status, 'OK');
  assert.equal(result.blocked, false);
  assert.equal(result.meanDifference, 0);
  assert.ok(Math.abs(result.pooledPairMean - 0.6) < 1e-12);
  assert.deepEqual(result.clusterSizes, [4, 1]);
  assert.deepEqual(result.clusters, [
    { clusterId: 'cluster-a', size: 4, meanDifference: 1 },
    { clusterId: 'cluster-b', size: 1, meanDifference: -1 },
  ]);
  assert.equal(result.clusterCount, 2);
  assert.equal(result.pairCount, 5);
  // 每次重抽整簇：统计量只能是两簇均值的等权组合（-1、0、1），不会出现配对拆分产生的中间值。
  assert.ok(result.lowerBound >= -1 && result.lowerBound <= 1);
  assert.ok(result.ci[0] >= -1 && result.ci[1] <= 1);
});

test('全正差异时单侧 95% 下界 > 0，且双侧 CI 覆盖下界', () => {
  const pairs = [
    { clusterId: 'cluster-a', difference: 1 },
    { clusterId: 'cluster-a', difference: 1 },
    { clusterId: 'cluster-b', difference: 1 },
    { clusterId: 'cluster-c', difference: 1 },
  ];
  const result = pairedClusterBootstrap({ pairs, seed: 11, B });
  assert.equal(result.status, 'OK');
  assert.equal(result.meanDifference, 1);
  assert.equal(result.lowerBound, 1);
  assert.ok(result.lowerBound > 0);
  assert.deepEqual(result.ci, [1, 1]);

  const varied = pairedClusterBootstrap({ pairs: varyingPairs(), seed: 11, B });
  assert.equal(varied.status, 'OK');
  assert.ok(varied.ci[0] <= varied.lowerBound);
  assert.ok(varied.lowerBound <= varied.ci[1]);
  assert.ok(varied.lowerBound <= varied.ci[1]);
});

test('簇规模、可估 ICC、双侧 CI、种子与 B≥2000 可复现', () => {
  assert.equal(DEFAULT_BOOTSTRAP_RESAMPLES, 2000);
  const first = pairedClusterBootstrap({ pairs: varyingPairs(), seed: 123, B });
  const second = pairedClusterBootstrap({ pairs: varyingPairs(), seed: 123, B: 2000 });
  assert.deepEqual(first, second);
  assert.equal(first.params.seed, 123);
  assert.equal(first.params.B, 2000);
  assert.equal(first.params.alpha, 0.05);
  assert.equal(first.params.implementationVersion, IMPLEMENTATION_VERSION);
  assert.equal(first.params.prng, 'mulberry32');
  assert.deepEqual(first.clusterSizes, [2, 3, 1, 2]);
  assert.equal(first.ci.length, 2);
  assert.ok(Number.isFinite(first.ci[0]) && Number.isFinite(first.ci[1]));
  assert.ok(first.ci[0] <= first.ci[1]);
  assert.equal(typeof first.icc, 'number');
  assert.ok(Number.isFinite(first.icc));
  assert.equal(first.iccReason, null);
});

test('种子变化结果变化但同种子稳定', () => {
  const a = pairedClusterBootstrap({ pairs: varyingPairs(), seed: 123, B });
  const b = pairedClusterBootstrap({ pairs: varyingPairs(), seed: 123, B });
  const c = pairedClusterBootstrap({ pairs: varyingPairs(), seed: 124, B });
  assert.deepEqual(a, b);
  assert.notDeepEqual([a.lowerBound, ...a.ci], [c.lowerBound, ...c.ci]);
});

test('簇内方差为零或不可估时 ICC 返回 null 并给出原因', () => {
  const equal = pairedClusterBootstrap({
    pairs: [
      { clusterId: 'cluster-a', difference: 1 },
      { clusterId: 'cluster-a', difference: 1 },
      { clusterId: 'cluster-b', difference: 1 },
    ],
    seed: 5,
    B,
  });
  assert.equal(equal.status, 'OK');
  assert.equal(equal.icc, null);
  assert.equal(typeof equal.iccReason, 'string');
  assert.ok(equal.iccReason.length > 0);
});

test('样本不足（无配对或簇数 < 2）返回 BLOCKED / INSUFFICIENT_EVIDENCE 语义', () => {
  const empty = pairedClusterBootstrap({ pairs: [], seed: 1, B });
  assert.equal(empty.status, 'BLOCKED');
  assert.equal(empty.code, 'INSUFFICIENT_EVIDENCE');
  assert.equal(empty.blocked, true);
  assert.equal(empty.lowerBound, null);
  assert.deepEqual(empty.ci, [null, null]);

  const singleCluster = pairedClusterBootstrap({
    pairs: [
      { clusterId: 'only-cluster', treatment: 1, control: 0 },
      { clusterId: 'only-cluster', treatment: 1, control: 0 },
    ],
    seed: 1,
    B,
  });
  assert.equal(singleCluster.status, 'BLOCKED');
  assert.equal(singleCluster.code, 'INSUFFICIENT_EVIDENCE');
  assert.equal(singleCluster.clusterCount, 1);
  assert.equal(singleCluster.pairCount, 2);
  assert.equal(singleCluster.meanDifference, null);
  assert.equal(singleCluster.lowerBound, null);
  assert.equal(singleCluster.params.B, 2000);
  assert.equal(singleCluster.params.seed, 1);
});
