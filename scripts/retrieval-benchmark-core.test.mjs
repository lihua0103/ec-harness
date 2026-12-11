// 检索基准纯函数自测：分位数（含空样本与边界）、查询集构造的确定性与配额、
// 汇总 pass 真值表、参数解析的默认值与非法输入。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_OPTIONS,
  TARGETS,
  buildQuerySet,
  createSeededRandom,
  nearestRankPercentile,
  parseArgs,
  summarizeResults,
} from './lib/retrieval-benchmark-core.mjs';

const hitPool = Array.from({ length: 12 }, (_, index) => `命中词${index}`);
const missPool = Array.from({ length: 12 }, (_, index) => `未命词${index}`);

test('最近秩分位数：空样本返回 null，单样本返回该值', () => {
  assert.equal(nearestRankPercentile([], 0.5), null);
  assert.equal(nearestRankPercentile([], 0.95), null);
  assert.equal(nearestRankPercentile([7.5], 0.5), 7.5);
  assert.equal(nearestRankPercentile([7.5], 0.95), 7.5);
});

test('最近秩分位数：取排序后第 ceil(p×n) 个，p50/p95 边界正确', () => {
  const samples = [5, 1, 4, 2, 3];
  assert.equal(nearestRankPercentile(samples, 0.5), 3, 'ceil(0.5×5)=3 → 第 3 个');
  assert.equal(nearestRankPercentile(samples, 0.95), 5, 'ceil(0.95×5)=5 → 第 5 个');
  assert.equal(nearestRankPercentile([1, 2, 3, 4], 0.25), 1, 'ceil(0.25×4)=1 → 第 1 个');
  assert.equal(nearestRankPercentile([1, 2, 3, 4], 1), 4, 'p=1 → 最大值');
  assert.deepEqual(samples, [5, 1, 4, 2, 3], '不得修改入参');
});

test('最近秩分位数：非法入参明确报错', () => {
  assert.throws(() => nearestRankPercentile([1, 2], 0), /percentile 必须在 \(0,1\] 内/);
  assert.throws(() => nearestRankPercentile([1, 2], 1.5), /percentile 必须在 \(0,1\] 内/);
  assert.throws(() => nearestRankPercentile([1, Number.NaN], 0.5), /有限数值/);
});

test('查询集：命中与未命中各 repeat 条且互不重复', () => {
  const { hit, miss } = buildQuerySet({ seed: 7, hitTerms: hitPool, missTerms: missPool, repeat: 6 });
  assert.equal(hit.length, 6);
  assert.equal(miss.length, 6);
  assert.equal(new Set(hit).size, 6);
  assert.equal(new Set(miss).size, 6);
  assert.ok(hit.every((term) => hitPool.includes(term)));
  assert.ok(miss.every((term) => missPool.includes(term)));
});

test('查询集：同 seed 结果相同，不同 seed 结果不同', () => {
  const args = { hitTerms: hitPool, missTerms: missPool, repeat: 8 };
  const first = buildQuerySet({ ...args, seed: 42 });
  const second = buildQuerySet({ ...args, seed: 42 });
  const other = buildQuerySet({ ...args, seed: 43 });
  assert.deepEqual(first, second);
  assert.notDeepEqual(first.hit, other.hit);
});

test('查询集：词池不足或 repeat 非法时报错', () => {
  assert.throws(
    () => buildQuerySet({ seed: 1, hitTerms: hitPool.slice(0, 2), missTerms: missPool, repeat: 5 }),
    /命中词不足/,
  );
  assert.throws(
    () => buildQuerySet({ seed: 1, hitTerms: hitPool, missTerms: missPool, repeat: 0 }),
    /repeat 必须是正整数/,
  );
});

test('汇总：达标时 pass 为 true，字段齐全', () => {
  const result = summarizeResults({ hitSamples: [1, 2, 3], missSamples: [0.5, 1, 1.5] });
  assert.equal(result.hit.samples, 3);
  assert.equal(result.miss.samples, 3);
  assert.equal(result.hit.p50Ms, 2);
  assert.equal(result.hit.p95Ms, 3);
  assert.equal(result.pass, true);
});

test('汇总：任一 p50 或 p95 超限时 pass 为 false', () => {
  const over = TARGETS.p95Ms + 1;
  assert.equal(summarizeResults({ hitSamples: [1, 2, over], missSamples: [1, 2, 3] }).pass, false, '命中 p95 超限');
  assert.equal(summarizeResults({ hitSamples: [1, 2, 3], missSamples: [1, 2, over] }).pass, false, '未命中 p95 超限');
  const slowP50 = TARGETS.p50Ms + 1;
  assert.equal(summarizeResults({ hitSamples: [slowP50, slowP50, slowP50], missSamples: [1, 2, 3] }).pass, false, '命中 p50 超限');
  assert.equal(summarizeResults({ hitSamples: [1, 2, 3], missSamples: [slowP50, slowP50, slowP50] }).pass, false, '未命中 p50 超限');
  assert.equal(summarizeResults({ hitSamples: [], missSamples: [1] }).pass, false, '空样本不判通过');
});

test('参数解析：缺省值来自 DEFAULT_OPTIONS，可覆盖数值与输出路径', () => {
  assert.deepEqual(parseArgs([]), {
    rows: DEFAULT_OPTIONS.rows,
    repeat: DEFAULT_OPTIONS.repeat,
    seed: DEFAULT_OPTIONS.seed,
    warmup: DEFAULT_OPTIONS.warmup,
  });
  assert.deepEqual(parseArgs(['--rows', '2000', '--repeat=30', '--seed', '9', '--warmup', '0', '--out', 'x.json']), {
    rows: 2000,
    repeat: 30,
    seed: 9,
    warmup: 0,
    out: 'x.json',
  });
});

test('参数解析：非法值、缺值与未知参数报错', () => {
  assert.throws(() => parseArgs(['--rows', '0']), /--rows 必须大于 0/);
  assert.throws(() => parseArgs(['--rows', 'abc']), /--rows 必须是非负整数/);
  assert.throws(() => parseArgs(['--repeat']), /--repeat 缺少取值/);
  assert.throws(() => parseArgs(['--unknown', '1']), /未知参数/);
  assert.throws(() => parseArgs(['--out', '']), /--out 不能为空/);
});

test('随机源：同 seed 序列一致，不同 seed 序列不同', () => {
  const first = createSeededRandom(11);
  const second = createSeededRandom(11);
  const third = createSeededRandom(12);
  const left = [first(), first(), first()];
  const right = [second(), second(), second()];
  const other = [third(), third(), third()];
  assert.deepEqual(left, right);
  assert.notDeepEqual(left, other);
  assert.ok(left.every((value) => value >= 0 && value < 1));
});
