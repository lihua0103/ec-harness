// EL-16 项目簇配对 bootstrap（纯 JS，node 可直跑，无外部依赖）。
// 口径：按项目簇整簇重抽并保持簇内配对；簇内等权（簇均值 = 簇内配对差异算术平均）、
// 簇间等权（每次重抽等概率抽簇，点估计为各簇均值等权平均）。
// 确定性伪随机 mulberry32，同 seed/B/实现版本可完全复现；B 缺省 2000（预登记要求 ≥2000）。
// 样本不足（无配对或簇数 < 2）返回 BLOCKED / INSUFFICIENT_EVIDENCE 语义，不伪造估计。

export const IMPLEMENTATION_VERSION = 'paired-cluster-bootstrap/1';
export const PRNG_NAME = 'mulberry32';
export const DEFAULT_BOOTSTRAP_RESAMPLES = 2000;

/** 确定性伪随机数发生器（mulberry32）；返回 [0,1) 的纯函数序列。 */
export function mulberry32(seed) {
  if (!Number.isInteger(seed)) throw new TypeError('seed 必须为整数');
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  if (q <= 0) return sorted[0];
  if (q >= 1) return sorted[sorted.length - 1];
  const position = (sorted.length - 1) * q;
  const base = Math.floor(position);
  const rest = position - base;
  const lower = sorted[base];
  const upper = sorted[Math.min(base + 1, sorted.length - 1)];
  return lower + (upper - lower) * rest;
}

function mean(values) {
  if (values.length === 0) return null;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function estimateIcc(clusters) {
  const clusterCount = clusters.length;
  const pairCount = clusters.reduce((sum, cluster) => sum + cluster.differences.length, 0);
  if (clusterCount < 2) return { icc: null, reason: 'INSUFFICIENT_CLUSTERS' };
  if (pairCount <= clusterCount) return { icc: null, reason: 'WITHIN_CLUSTER_DF_ZERO' };
  const all = [];
  for (const cluster of clusters) for (const diff of cluster.differences) all.push(diff);
  const grand = mean(all);
  let ssb = 0;
  let ssw = 0;
  let sumNiSquared = 0;
  for (const cluster of clusters) {
    const n = cluster.differences.length;
    const center = mean(cluster.differences);
    ssb += n * (center - grand) ** 2;
    for (const diff of cluster.differences) ssw += (diff - center) ** 2;
    sumNiSquared += n * n;
  }
  const msb = ssb / (clusterCount - 1);
  const msw = ssw / (pairCount - clusterCount);
  const n0 = (pairCount - sumNiSquared / pairCount) / (clusterCount - 1);
  const denominator = msb + (n0 - 1) * msw;
  if (!(n0 > 0) || !Number.isFinite(denominator) || Math.abs(denominator) < 1e-12) {
    return { icc: null, reason: 'ICC_UNDEFINED' };
  }
  const icc = (msb - msw) / denominator;
  if (!Number.isFinite(icc)) return { icc: null, reason: 'ICC_UNDEFINED' };
  return { icc, reason: null };
}

function paramsOf(seed, B, alpha) {
  return Object.freeze({
    seed,
    B,
    alpha,
    prng: PRNG_NAME,
    implementationVersion: IMPLEMENTATION_VERSION,
    oneSidedConfidence: 1 - alpha,
    twoSidedConfidence: 1 - alpha,
  });
}

function blockedResult(seed, B, alpha, pairCount, clusterCount, reason) {
  return Object.freeze({
    status: 'BLOCKED',
    code: 'INSUFFICIENT_EVIDENCE',
    reason,
    blocked: true,
    meanDifference: null,
    pooledPairMean: null,
    lowerBound: null,
    ci: Object.freeze([null, null]),
    clusterSizes: Object.freeze([]),
    clusters: Object.freeze([]),
    clusterCount,
    pairCount,
    icc: null,
    iccReason: reason,
    params: paramsOf(seed, B, alpha),
  });
}

/** 项目簇配对 bootstrap。
 *
 * @param {{ pairs: Array<{ clusterId: string, difference?: number, treatment?: number, control?: number }>, seed: number, B?: number, alpha?: number }} input
 * @returns 冻结的可复现结果；样本不足返回 status=BLOCKED、code=INSUFFICIENT_EVIDENCE。
 */
export function pairedClusterBootstrap(input) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.pairs)) {
    throw new TypeError('pairs 必须为数组');
  }
  const seed = input.seed;
  if (!Number.isInteger(seed)) throw new TypeError('seed 必须为整数');
  const B = input.B === undefined ? DEFAULT_BOOTSTRAP_RESAMPLES : input.B;
  if (!Number.isInteger(B) || B < 1) throw new TypeError('B 必须为正整数');
  const alpha = input.alpha === undefined ? 0.05 : input.alpha;
  if (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new TypeError('alpha 必须在 (0,1) 内');
  }
  const groups = new Map();
  for (const pair of input.pairs) {
    if (!pair || typeof pair !== 'object') throw new TypeError('配对记录无效');
    const clusterId = pair.clusterId;
    if (typeof clusterId !== 'string' || clusterId.trim() === '') throw new TypeError('clusterId 必须为非空字符串');
    let difference;
    if (typeof pair.difference === 'number') difference = pair.difference;
    else if (typeof pair.treatment === 'number' && typeof pair.control === 'number') {
      difference = pair.treatment - pair.control;
    } else {
      throw new TypeError('配对记录需提供 difference 或 treatment/control');
    }
    if (!Number.isFinite(difference)) throw new TypeError('配对差异必须为有限数值');
    const list = groups.get(clusterId) ?? [];
    list.push(difference);
    groups.set(clusterId, list);
  }
  const clusters = [...groups.entries()].map(([clusterId, differences]) => ({
    clusterId,
    differences,
    meanDifference: mean(differences),
  }));
  const pairCount = input.pairs.length;
  if (pairCount === 0) return blockedResult(seed, B, alpha, 0, 0, 'NO_PAIRS');
  if (clusters.length < 2) {
    return blockedResult(seed, B, alpha, pairCount, clusters.length, 'INSUFFICIENT_CLUSTERS');
  }
  const clusterCount = clusters.length;
  const clusterMeans = clusters.map((cluster) => cluster.meanDifference);
  const meanDifference = mean(clusterMeans);
  const allDifferences = [];
  for (const cluster of clusters) for (const diff of cluster.differences) allDifferences.push(diff);
  const pooledPairMean = mean(allDifferences);
  const rng = mulberry32(seed);
  const statistics = new Array(B);
  for (let b = 0; b < B; b += 1) {
    let sum = 0;
    for (let j = 0; j < clusterCount; j += 1) {
      const index = Math.min(clusterCount - 1, Math.floor(rng() * clusterCount));
      sum += clusterMeans[index];
    }
    statistics[b] = sum / clusterCount;
  }
  const sorted = [...statistics].sort((a, b) => a - b);
  const lowerBound = quantile(sorted, alpha);
  const ciLower = quantile(sorted, alpha / 2);
  const ciUpper = quantile(sorted, 1 - alpha / 2);
  const iccResult = estimateIcc(clusters);
  return Object.freeze({
    status: 'OK',
    code: null,
    blocked: false,
    meanDifference,
    pooledPairMean,
    lowerBound,
    ci: Object.freeze([ciLower, ciUpper]),
    clusterSizes: Object.freeze(clusters.map((cluster) => cluster.differences.length)),
    clusters: Object.freeze(clusters.map((cluster) => Object.freeze({
      clusterId: cluster.clusterId,
      size: cluster.differences.length,
      meanDifference: cluster.meanDifference,
    }))),
    clusterCount,
    pairCount,
    icc: iccResult.icc,
    iccReason: iccResult.reason,
    params: paramsOf(seed, B, alpha),
  });
}

export default pairedClusterBootstrap;
