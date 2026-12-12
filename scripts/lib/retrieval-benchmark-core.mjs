// 检索基准纯函数：参数解析、确定性随机、分位数、查询集构造与结果汇总。
// 本模块不导入知识包，也不做任何 IO，便于用 node --test 直接验证。

/** 默认参数：rows 为合成记录数，repeat 为每类查询数，warmup 为预热轮数。 */
export const DEFAULT_OPTIONS = Object.freeze({
  rows: 30_000,
  repeat: 200,
  seed: 1,
  warmup: 20,
});

/** NFR-01 的目标值（毫秒）：命中与未命中的 p50、p95 均须达标。 */
export const TARGETS = Object.freeze({ p50Ms: 30, p95Ms: 120 });

const INTEGER_FLAGS = Object.freeze({
  '--rows': 'rows',
  '--repeat': 'repeat',
  '--seed': 'seed',
  '--warmup': 'warmup',
});

/** 支持的检索引擎：sqlite 为默认（与既有证据一致），pg 走方案 D 的 bigram/trgm 索引。 */
export const ENGINES = Object.freeze(['sqlite', 'pg']);

/**
 * 解析非负整数参数。
 * 用途：把命令行里的十进制字符串转成数值并拒绝非法输入。
 * 参数：flag 为参数名（用于报错）；value 为原始字符串；positive 为 true 时要求大于 0。
 * 返回：解析后的安全整数。
 */
function parseInteger(flag, value, { positive }) {
  if (!/^\d+$/.test(value)) throw new Error(`${flag} 必须是非负整数，收到：${value}`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${flag} 超出安全整数范围：${value}`);
  if (positive && parsed < 1) throw new Error(`${flag} 必须大于 0，收到：${value}`);
  return parsed;
}

/**
 * 解析命令行参数。
 * 用途：把 --rows/--repeat/--seed/--out/--warmup/--engine 转成运行配置，非法输入直接抛错。
 * 参数：argv 为 process.argv.slice(2) 得到的字符串数组。
 * 返回：{ rows, repeat, seed, warmup, out?, engine? }；未给 --out/--engine 时结果不含对应字段。
 */
export function parseArgs(argv) {
  if (!Array.isArray(argv)) throw new TypeError('argv 必须是数组');
  let rows = DEFAULT_OPTIONS.rows;
  let repeat = DEFAULT_OPTIONS.repeat;
  let seed = DEFAULT_OPTIONS.seed;
  let warmup = DEFAULT_OPTIONS.warmup;
  let out;
  let engine;
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (typeof raw !== 'string' || !raw.startsWith('--')) throw new Error(`无法识别的参数：${String(raw)}`);
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    let value = eq >= 0 ? raw.slice(eq + 1) : undefined;
    if (value === undefined) {
      if (index + 1 >= argv.length) throw new Error(`${flag} 缺少取值`);
      value = argv[(index += 1)];
    }
    if (flag === '--out') {
      if (value.trim() === '') throw new Error('--out 不能为空');
      out = value;
      continue;
    }
    if (flag === '--engine') {
      if (!ENGINES.includes(value)) throw new Error(`--engine 只能是 ${ENGINES.join('/')}，收到：${value}`);
      engine = value;
      continue;
    }
    const field = INTEGER_FLAGS[flag];
    if (field === undefined) throw new Error(`未知参数：${flag}`);
    const parsed = parseInteger(flag, value, { positive: field === 'rows' || field === 'repeat' });
    if (field === 'rows') rows = parsed;
    else if (field === 'repeat') repeat = parsed;
    else if (field === 'seed') seed = parsed;
    else warmup = parsed;
  }
  return {
    rows,
    repeat,
    seed,
    warmup,
    ...(out === undefined ? {} : { out }),
    ...(engine === undefined ? {} : { engine }),
  };
}

/**
 * 创建确定性伪随机数发生器（mulberry32）。
 * 用途：同一 seed 产生同一序列，供语料洗牌与查询选择复现。
 * 参数：seed 为非负安全整数。
 * 返回：无参函数，每次调用返回 [0, 1) 的浮点数。
 */
export function createSeededRandom(seed) {
  if (!Number.isSafeInteger(seed) || seed < 0) throw new Error(`seed 必须是非负安全整数，收到：${seed}`);
  let state = (seed >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * 返回洗牌后的新数组（Fisher-Yates），不修改入参。
 * 用途：按给定随机源打乱词表或查询池。
 * 参数：items 为任意数组；random 为返回 [0,1) 的函数。
 * 返回：新数组，元素与入参相同。
 */
export function shuffleCopy(items, random) {
  if (!Array.isArray(items)) throw new TypeError('items 必须是数组');
  if (typeof random !== 'function') throw new TypeError('random 必须是函数');
  const out = [...items];
  for (let index = out.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [out[index], out[swap]] = [out[swap], out[index]];
  }
  return out;
}

/**
 * 最近秩法分位数：排序后取第 ceil(p×n) 个。
 * 用途：计算 p50/p95，样本为空时如实返回 null。
 * 参数：samples 为非负有限数值数组；percentile 在 (0,1] 内。
 * 返回：对应分位数值；samples 为空时返回 null。
 */
export function nearestRankPercentile(samples, percentile) {
  if (!Array.isArray(samples)) throw new TypeError('samples 必须是数组');
  if (typeof percentile !== 'number' || !Number.isFinite(percentile) || percentile <= 0 || percentile > 1)
    throw new RangeError(`percentile 必须在 (0,1] 内，收到：${String(percentile)}`);
  if (samples.some((value) => typeof value !== 'number' || !Number.isFinite(value)))
    throw new TypeError('samples 只能包含有限数值');
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((left, right) => left - right);
  const rank = Math.ceil(percentile * sorted.length);
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1];
}

/**
 * 校验词表入参。
 * 用途：确认词池非空、每项为非空字符串且不重复。
 * 参数：name 为字段名（用于报错）；terms 为待校验数组。
 * 返回：无；非法时抛错。
 */
function assertTerms(name, terms) {
  if (!Array.isArray(terms) || terms.length === 0) throw new Error(`${name} 必须是非空数组`);
  if (terms.some((term) => typeof term !== 'string' || term.trim() === ''))
    throw new Error(`${name} 每项必须是非空字符串`);
  if (new Set(terms).size !== terms.length) throw new Error(`${name} 不允许重复项`);
}

/**
 * 构造命中/未命中各 repeat 条的查询集。
 * 用途：按 seed 从两个词池确定性抽取，保证同 seed 复现、异 seed 不同。
 * 参数：seed 随机种子；hitTerms 为正文中实际出现的词；missTerms 为词表外的词；repeat 为每类条数。
 * 返回：{ hit, miss }，两个长度均为 repeat 且互不重复的数组。
 */
export function buildQuerySet({ seed, hitTerms, missTerms, repeat }) {
  if (!Number.isSafeInteger(repeat) || repeat < 1) throw new Error(`repeat 必须是正整数，收到：${repeat}`);
  assertTerms('hitTerms', hitTerms);
  assertTerms('missTerms', missTerms);
  if (hitTerms.length < repeat) throw new Error(`命中词不足：需要 ${repeat} 条，只有 ${hitTerms.length} 条`);
  if (missTerms.length < repeat) throw new Error(`未命中词不足：需要 ${repeat} 条，只有 ${missTerms.length} 条`);
  const hit = shuffleCopy(hitTerms, createSeededRandom(seed)).slice(0, repeat);
  const miss = shuffleCopy(missTerms, createSeededRandom((seed ^ 0x85ebca6b) >>> 0)).slice(0, repeat);
  return { hit, miss };
}

/**
 * 毫秒取整。
 * 用途：结果里只保留三位小数，避免浮点噪声。
 * 参数：value 为毫秒数或 null。
 * 返回：四舍五入到 0.001 ms 的数值；null 原样返回。
 */
function roundMilliseconds(value) {
  return value === null ? null : Math.round(value * 1000) / 1000;
}

/**
 * 汇总一类耗时样本。
 * 用途：把样本数组折成 p50、p95 与样本数三字段。
 * 参数：samples 为端到端毫秒样本数组。
 * 返回：{ p50Ms, p95Ms, samples }。
 */
function summarizeClass(samples) {
  return {
    p50Ms: roundMilliseconds(nearestRankPercentile(samples, 0.5)),
    p95Ms: roundMilliseconds(nearestRankPercentile(samples, 0.95)),
    samples: samples.length,
  };
}

/**
 * 汇总命中与未命中耗时并判定是否达标。
 * 用途：生成结果 JSON 的 hit/miss/pass 字段；任一 p50 或 p95 缺失或超限即 false。
 * 参数：hitSamples/missSamples 为端到端毫秒样本；targets 可覆盖默认目标。
 * 返回：{ hit: {p50Ms,p95Ms,samples}, miss: {...}, pass }。
 */
export function summarizeResults({ hitSamples, missSamples, targets = TARGETS } = {}) {
  if (!Array.isArray(hitSamples) || !Array.isArray(missSamples)) throw new TypeError('hitSamples 与 missSamples 必须是数组');
  if (!targets || typeof targets.p50Ms !== 'number' || typeof targets.p95Ms !== 'number')
    throw new TypeError('targets 必须包含数值 p50Ms 与 p95Ms');
  const hit = summarizeClass(hitSamples);
  const miss = summarizeClass(missSamples);
  const pass =
    hit.p50Ms !== null &&
    hit.p95Ms !== null &&
    miss.p50Ms !== null &&
    miss.p95Ms !== null &&
    hit.p50Ms <= targets.p50Ms &&
    hit.p95Ms <= targets.p95Ms &&
    miss.p50Ms <= targets.p50Ms &&
    miss.p95Ms <= targets.p95Ms;
  return { hit, miss, pass };
}
