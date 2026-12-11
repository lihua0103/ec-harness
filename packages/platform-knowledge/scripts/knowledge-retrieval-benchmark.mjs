// 知识检索基准（TC-SED-51 / NFR-01）：进程内造 N 条合成知识记录 → 走知识服务检索内核
// （service.search，FTS5 trigram 路径）→ 命中与未命中**分报** p50 / p95 / 样本数 / 召回 / 排序，
// 并把数据分布、版本、硬件、编码、并发、冷热缓存、重复次数写进报告。
// 数据纪律：记录与查询全部为合成串（syn.* 前缀、固定 seed），不含任何真实租户/项目/业务数据；
// 不读 .runtime、不连外部服务、不依赖 4310/3197。度量项拿不到就写 UNKNOWN 并注明原因，不补零。
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PACKAGE = join(REPO, 'packages', 'platform-knowledge');
const USAGE = [
  '用法: node knowledge-retrieval-benchmark.mjs [--evidence <目录>] [--records <N>] [--repeats <N>] [--concurrency <N>] [--self-test]',
  '  --evidence   证据目录，相对仓库根，默认 evidence/acceptance-20261210/TC-SED-51',
  '  --records    合成记录条数，默认 30000（NFR-01 口径）',
  '  --repeats    重复轮数，默认 3（三次一致才可判 PASS）',
  '  --concurrency 并发数，默认 1（同步 SQLite 驱动只支持串行，>1 记 UNKNOWN）',
  '  --self-test  用 200 条记录跑最小闭环，输出 SELF-TEST OK 后退出 0',
  '  --help       打印本用法后退出 0',
].join('\n');

const SEED = 20261210;
const DEFAULT_EVIDENCE = 'evidence/acceptance-20261210/TC-SED-51';
const PLUGIN_ID = 'bench-plugin';
const PROJECT_ID = 'bench-project';
const ORG_ID = 'bench-org';
const REGION = 'region-alpha';
const PAGE_LIMIT = 20;
const THRESHOLDS = { p50: 30, p95: 120 };
const COHORTS = 12;
const MAX_TOPICS = 500;

function parseArgs(argv) {
  const options = {
    evidence: DEFAULT_EVIDENCE, records: 30000, repeats: 3, concurrency: 1,
    selfTest: false, help: false, invalid: false,
  };
  const numeric = (name, raw, min) => {
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < min) {
      console.error(`参数 ${name} 需要 >= ${min} 的整数，收到: ${raw}`);
      options.invalid = true;
      return options[name];
    }
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help') options.help = true;
    else if (arg === '--self-test') options.selfTest = true;
    else if (arg === '--evidence') options.evidence = argv[(index += 1)] ?? options.evidence;
    else if (arg === '--records') options.records = numeric('records', argv[(index += 1)], 1);
    else if (arg === '--repeats') options.repeats = numeric('repeats', argv[(index += 1)], 1);
    else if (arg === '--concurrency') options.concurrency = numeric('concurrency', argv[(index += 1)], 1);
    else {
      console.error(`未知参数: ${arg}`);
      options.invalid = true;
    }
  }
  return options;
}

function loadKernel() {
  createRequire(join(PACKAGE, 'package.json'))('tsx/esm/api').register();
  return import(pathToFileURL(join(PACKAGE, 'src', 'index.ts')).href);
}

// ── 确定性合成数据（固定 seed，同参数必得同数据）────────────────────────────
/** mulberry32：32 位状态、无外部依赖，保证跨平台同 seed 同序列。 */
function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad = (value, width = 5) => String(value).padStart(width, '0');

/** 生成参数只由记录条数决定：主题数与队列大小在 200 条的最小闭环下同样成立。 */
function layoutOf(total) {
  return {
    topicCount: Math.max(1, Math.min(MAX_TOPICS, Math.floor(total / 20) || 1)),
    cohortSize: Math.max(1, Math.ceil(total / COHORTS)),
  };
}

/** 单条合成记录：形状与真实知识记录一致（scope/kind/正文/场景/主题/租户），内容全为合成串。
 *  scope 按索引均分三档；nonce 由固定 seed 的确定性随机序列给出（只落 sources，不参与查询口径）。 */
function draftOf(index, layout, nonce) {
  const scope = index % 3 === 0 ? 'project' : index % 3 === 1 ? 'plugin' : 'shared';
  const cohort = Math.floor(index / layout.cohortSize);
  const topic = topicNameOf(index, layout);
  return {
    knowledgeId: `syn.rec.${pad(index)}`,
    scope,
    kind: 'technical_method',
    ...(scope === 'shared' ? {} : { pluginId: PLUGIN_ID }),
    ...(scope === 'project' ? { projectId: PROJECT_ID } : {}),
    orgId: ORG_ID,
    region: REGION,
    title: `Synthetic record ${index} 合成记录`,
    problemSignal: `signalgrp${pad(index % 1000, 4)} 合成信号`,
    cause: `cause ${index} 合成原因`,
    method: `method alpha synth cohort${pad(cohort, 2)} uniq${pad(index)} 合成方法`,
    scenarios: ['syn-scenario'],
    edc: [],
    topics: [topic],
    preconditions: [],
    notApplicable: [],
    counterexamples: [],
    sources: [`synthetic-nonce-${pad(nonce, 6)}`],
  };
}

const topicNameOf = (index, layout) => `syn.topic.${pad(index % layout.topicCount, 4)}`;

/** 检索用例：唯一命中 / 主题+队列命中 / 信号+队列命中 / 未命中；期望集合由生成模型直接算出，不扫库。 */
function queriesOf(total, layout) {
  const queries = [];
  const collect = (predicate) => {
    const ids = [];
    for (let index = 0; index < total; index += 1) if (predicate(index)) ids.push(`syn.rec.${pad(index)}`);
    return ids;
  };
  const uniqueCount = Math.min(8, total);
  for (let slot = 0; slot < uniqueCount; slot += 1) {
    const index = Math.min(total - 1, Math.floor((slot + 0.5) * (total / uniqueCount)));
    queries.push({ id: `unique-${pad(slot, 2)}`, kind: 'hit', query: `uniq${pad(index)}`, expected: [`syn.rec.${pad(index)}`] });
  }
  const cohortCount = Math.max(1, Math.ceil(total / layout.cohortSize));
  for (let slot = 0; slot < 8; slot += 1) {
    const cohort = slot % cohortCount;
    const topic = topicNameOf(slot * 7, layout);
    const expected = collect((index) => topicNameOf(index, layout) === topic && Math.floor(index / layout.cohortSize) === cohort);
    queries.push({ id: `topic-cohort-${pad(slot, 2)}`, kind: 'hit', query: `${topic} cohort${pad(cohort, 2)}`, expected });
  }
  for (let slot = 0; slot < 4; slot += 1) {
    const cohort = slot % cohortCount;
    const group = (slot * 11) % 1000;
    const expected = collect((index) => index % 1000 === group && Math.floor(index / layout.cohortSize) === cohort);
    queries.push({ id: `signal-cohort-${pad(slot, 2)}`, kind: 'hit', query: `signalgrp${pad(group, 4)} cohort${pad(cohort, 2)}`, expected });
  }
  for (let slot = 0; slot < 8; slot += 1) {
    queries.push({ id: `absent-${pad(slot, 2)}`, kind: 'miss', query: `absentzzz${pad(slot * 37, 4)}`, expected: [] });
  }
  return queries;
}

/** 宽口径观察项：单词全库命中（含 CJK 单 token），只如实记读数、不参与 NFR-01 分报样本与断言。 */
function wideQueriesOf(total, layout) {
  const cohortCount = Math.max(1, Math.ceil(total / layout.cohortSize));
  return [
    { id: 'wide-topic-only', query: topicNameOf(7, layout) },
    { id: 'wide-method-cohort', query: `method alpha cohort${pad(cohortCount - 1, 2)}` },
    { id: 'wide-cjk', query: '合成记录' },
    { id: 'wide-signal', query: `signalgrp${pad(7, 4)}` },
  ];
}


/** 落库：同一事务写入 + 置 ACTIVE，返回耗时（毫秒）与状态分布。
 *  nonce 由固定 seed 的随机序列给出，保证「同 seed 同数据」不是靠索引算术推出来的。 */
function ingest(service, total, layout) {
  const started = process.hrtime.bigint();
  const states = { project: 0, plugin: 0, shared: 0 };
  const random = makeRandom(SEED);
  service.store.transaction(() => {
    for (let index = 0; index < total; index += 1) {
      const nonce = Math.floor(random() * 1_000_000);
      const draft = draftOf(index, layout, nonce);
      const record = service.store.insert(draft, 0);
      service.store.setState(record.knowledgeId, record.revision, 'ACTIVE', { reason: 'synthetic-benchmark' });
      states[draft.scope] += 1;
    }
  });
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, states };
}

/** 最近秩分位数：空样本返回 null（不补零）。 */
function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return Number(sorted[rank - 1].toFixed(3));
}

const scopeRank = (scope) => (scope === 'project' ? 0 : scope === 'plugin' ? 1 : 2);

/** 跑一轮：逐查询计时，记录命中集、召回与排序正确性；宽口径观察项单独计时，不进分报样本。 */
function runRound(service, context, queries, wideQueries, round) {
  const samples = [];
  for (const spec of queries) {
    const started = process.hrtime.bigint();
    const result = service.search(context, { query: spec.query, limit: PAGE_LIMIT });
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    const ids = result.items.map((record) => record.knowledgeId);
    const ranks = result.items.map((record) => scopeRank(record.scope));
    const orderOk = ranks.every((rank, position) => position === 0 || ranks[position - 1] <= rank);
    const uniqueOk = spec.id.startsWith('unique-') ? ids[0] === spec.expected[0] : null;
    // 期望集合可能远大于一页：召回按「返回页内属于期望集合的条数 / min(|期望|, 页大小)」计，
    // 即一页是否被相关条目填满；不按期望集合的前 N 条比对（那会受排序影响而误判）。
    const expectedSet = new Set(spec.expected);
    const recalled = ids.filter((id) => expectedSet.has(id)).length;
    samples.push({
      round, id: spec.id, kind: spec.kind, query: spec.query, ms: Number(ms.toFixed(3)),
      total: result.total, returned: ids.length, searchMode: result.searchMode,
      expectedCount: spec.expected.length,
      recall: spec.expected.length ? Number((recalled / Math.min(spec.expected.length, PAGE_LIMIT)).toFixed(4)) : null,
      zeroResult: ids.length === 0,
      orderOk, uniqueTop1Ok: uniqueOk,
    });
  }
  const wide = [];
  for (const spec of wideQueries) {
    const started = process.hrtime.bigint();
    const result = service.search(context, { query: spec.query, limit: PAGE_LIMIT });
    wide.push({
      round, id: spec.id, query: spec.query,
      ms: Number((Number(process.hrtime.bigint() - started) / 1e6).toFixed(3)),
      total: result.total, returned: result.items.length, searchMode: result.searchMode,
    });
  }
  return { samples, wide };
}

/** 按命中/未命中分报：p50、p95、样本数、召回、排序。未命中集召回口径为「零结果率」。 */
function summarize(samples, kind) {
  const subset = samples.filter((sample) => sample.kind === kind);
  const times = subset.map((sample) => sample.ms);
  const recalls = subset.map((sample) => sample.recall).filter((value) => value !== null);
  const orderChecks = subset.filter((sample) => sample.orderOk !== null);
  const zeroResultRate = subset.length ? Number((subset.filter((sample) => sample.zeroResult).length / subset.length).toFixed(4)) : null;
  return {
    samples: subset.length,
    p50ms: percentile(times, 50),
    p95ms: percentile(times, 95),
    maxMs: times.length ? Number(Math.max(...times).toFixed(3)) : null,
    minMs: times.length ? Number(Math.min(...times).toFixed(3)) : null,
    // 命中集按期望集合与返回页的交集计召回；未命中集没有可召回集合，召回记「正确零结果率」并如实标注口径。
    recall: kind === 'hit'
      ? (recalls.length ? Number((recalls.reduce((sum, value) => sum + value, 0) / recalls.length).toFixed(4)) : null)
      : zeroResultRate,
    recallDefinition: kind === 'hit'
      ? '返回页(limit=20)内属于期望命中集合的条数 / min(|期望集合|, 20) 的均值；1.0 表示一页被相关条目填满'
      : '未命中集不适用集合召回；此字段记「正确判零率」（返回零结果的比例），与 zeroResultRate 同值',
    zeroResultRate,
    orderOkRate: orderChecks.length ? Number((orderChecks.filter((sample) => sample.orderOk).length / orderChecks.length).toFixed(4)) : null,
    uniqueTop1Rate: (() => {
      const unique = subset.filter((sample) => sample.uniqueTop1Ok !== null);
      return unique.length ? Number((unique.filter((sample) => sample.uniqueTop1Ok).length / unique.length).toFixed(4)) : null;
    })(),
    searchModes: [...new Set(subset.map((sample) => sample.searchMode))],
  };
}

function packageVersion() {
  try {
    return JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8')).version ?? 'UNKNOWN';
  } catch {
    return 'UNKNOWN';
  }
}

function hardware() {
  const cpu = cpus()[0];
  return {
    cpu: cpu?.model ?? 'UNKNOWN',
    cpuCount: cpus().length || 'UNKNOWN',
    totalMemBytes: totalmem(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
  };
}

/** 三次一致（06 分册口径：同一条用例重复执行三次，三次结果一致方可 PASS）：
 *  判定一致性看各轮阈值/召回/排序/零结果/top1 是否全过且相同——这才是「结果一致」；
 *  墙钟分位数受机器负载影响，只作为读数与波动记录（timingStable / deltas），不参与判定，
 *  否则同一脚本在忙碌机器上会被随机判 FAIL，把性能读数误当成确定性结论。 */
function consistencyOf(roundSummaries, keys) {
  const verdictOf = (summary) => {
    const ok = keys.every((key) => {
      const item = summary[key];
      return item.samples > 0 && item.p50ms !== null && item.p50ms <= THRESHOLDS.p50 && item.p95ms !== null && item.p95ms <= THRESHOLDS.p95;
    });
    return { ok, hitRecall: summary.hit.recall, hitOrder: summary.hit.orderOkRate, hitTop1: summary.hit.uniqueTop1Rate, missZero: summary.miss.zeroResultRate };
  };
  const verdicts = roundSummaries.map((round) => ({ round: round.round, ...verdictOf(round.summary) }));
  const verdictConsistent = verdicts.every((item) => item.ok && item.hitRecall === 1 && item.hitOrder === 1 && item.hitTop1 === 1 && item.missZero === 1);
  const warm = roundSummaries.filter((round) => round.cache !== 'cold');
  const deltas = [];
  let timingStable = true;
  if (warm.length >= 2) {
    const base = warm[0].summary;
    for (let index = 1; index < warm.length; index += 1) {
      for (const key of keys) {
        for (const field of ['p50ms', 'p95ms']) {
          const before = base[key]?.[field];
          const after = warm[index].summary[key]?.[field];
          if (before === null || before === undefined || after === null || after === undefined) continue;
          const floor = field === 'p50ms' ? 2 : 4;
          const tolerance = Math.max(floor, before * 0.5);
          const delta = Number((after - before).toFixed(3));
          const within = Math.abs(delta) <= tolerance;
          if (!within) timingStable = false;
          deltas.push({ round: warm[index].round, metric: `${key}.${field}`, before, after, delta, tolerance: Number(tolerance.toFixed(3)), within });
        }
      }
    }
  }
  return {
    consistent: verdictConsistent,
    verdictConsistent,
    timingStable,
    note: 'consistent 只判「三次结果一致」（各轮阈值/召回/排序/零结果/top1 全过且相同）；墙钟分位数波动另记 timingStable 与 deltas，不参与 PASS/FAIL',
    verdicts,
    deltas,
  };
}

function markdownOf(report) {
  // null 记 N/A（该类别不适用）；UNKNOWN 只留给真正拿不到的度量项，两者不混用。
  const cell = (value) => (value === null || value === undefined ? 'N/A' : String(value));
  const lines = [
    '# 知识检索基准报告（TC-SED-51 / NFR-01）',
    '',
    `- 生成时间：${report.generatedAt}`,
    `- 记录数：${report.dataset.records}（合成，固定 seed=${SEED}）`,
    `- 检索入口：${report.retrievalEntry.name}（${report.retrievalEntry.mode}）`,
    `- 判定：${report.summary.status}（退出码 ${report.summary.exitCode}）`,
    '',
    '## 1 命中 / 未命中分报',
    '',
    '| 类别 | 样本数 | p50 (ms) | p95 (ms) | 最小 | 最大 | 召回 | 零结果率 | 排序正确率 | 唯一命中 top1 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const kind of ['hit', 'miss']) {
    const item = report.metrics[kind];
    lines.push(`| ${kind === 'hit' ? '命中' : '未命中'} | ${cell(item.samples)} | ${cell(item.p50ms)} | ${cell(item.p95ms)} | ${cell(item.minMs)} | ${cell(item.maxMs)} | ${cell(item.recall)} | ${cell(item.zeroResultRate)} | ${cell(item.orderOkRate)} | ${cell(item.uniqueTop1Rate)} |`);
  }
  lines.push(
    '',
    `- 阈值：p50 ≤ ${THRESHOLDS.p50} ms、p95 ≤ ${THRESHOLDS.p95} ms（NFR-01）；命中集召回口径：${report.metrics.hit.recallDefinition}`,
    `- 未命中集召回口径：${report.metrics.miss.recallDefinition}`,
    `- 排序口径：返回页按 scope 细→粗（project→plugin→shared）单调不减；唯一命中用例另核 top1 是否为目标记录。`,
    `- 检索模式：命中 ${report.metrics.hit.searchModes.join('/')}；未命中 ${report.metrics.miss.searchModes.join('/')}`,
    '',
    '## 2 报告完整性（06 分册 TC-NFR-01）',
    '',
    '| 度量项 | 值 |',
    '| --- | --- |',
    `| 数据分布 | ${report.dataset.distribution} |`,
    `| 版本 | ${report.environment.packageVersion}（@ec-clinical/platform-knowledge） |`,
    `| 硬件 | CPU: ${report.environment.hardware.cpu} × ${report.environment.hardware.cpuCount}；内存: ${report.environment.hardware.totalMemBytes} B；${report.environment.hardware.platform} / Node ${report.environment.hardware.node} |`,
    `| 编码 | ${report.environment.encoding.text}（${report.environment.encoding.normalization}） |`,
    `| 并发 | 请求 ${report.concurrency.requested}；实际 ${report.concurrency.applied} |`,
    `| 冷热缓存 | ${report.cache.cold} / ${report.cache.warm} |`,
    `| 重复次数 | ${report.repeats}（三次判定一致：${report.consistency.verdictConsistent}；墙钟波动 timingStable=${report.consistency.timingStable}） |`,
    '',
    '## 3 逐轮读数',
    '',
    '| 轮次 | 缓存 | 命中 p50 | 命中 p95 | 命中样本 | 未命中 p50 | 未命中 p95 | 未命中样本 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  );
  for (const round of report.rounds) {
    lines.push(`| ${round.round} | ${round.cache} | ${cell(round.summary.hit.p50ms)} | ${cell(round.summary.hit.p95ms)} | ${round.summary.hit.samples} | ${cell(round.summary.miss.p50ms)} | ${cell(round.summary.miss.p95ms)} | ${round.summary.miss.samples} |`);
  }
  lines.push('', `- 一致性口径：${report.consistency.note}`);
  for (const verdict of report.consistency.verdicts) {
    lines.push(`- 第 ${verdict.round} 轮判定：阈值全过=${verdict.ok}，召回=${cell(verdict.hitRecall)}，排序=${cell(verdict.hitOrder)}，top1=${cell(verdict.hitTop1)}，未命中判零=${cell(verdict.missZero)}`);
  }
  for (const delta of report.consistency.deltas) {
    lines.push(`- 墙钟波动 第 ${delta.round} 轮 ${delta.metric}：${delta.before} → ${delta.after}（Δ ${delta.delta}，容差 ${delta.tolerance}，在容差内=${delta.within}）`);
  }
  lines.push('', '## 4 宽口径观察项（不计入 NFR-01 分报与断言）', '');
  lines.push('| 用例 | 查询 | 返回总数 | 页内条数 | 单次耗时 (ms) | 模式 |', '| --- | --- | --- | --- | --- | --- |');
  for (const item of report.wideQueries) {
    lines.push(`| ${item.id} | ${item.query} | ${cell(item.total)} | ${cell(item.returned)} | ${cell(item.ms)} | ${cell(item.searchMode)} |`);
  }
  lines.push(
    '',
    '单词全库命中的查询（如 CJK 单 token、全库共享的 signal/method 词）会命中全部或数千条记录，单次读数显著高于分报样本；',
    '它们不是 TC-SED-51 的检索口径（该用例要求的是分报的 p50/p95），只作观察，不参与断言，也不得用来替代分报读数。',
    '',
    '## 5 UNKNOWN 与限制',
    '',
  );
  if (report.unknowns.length) for (const entry of report.unknowns) lines.push(`- ${entry.metric}：${entry.reason}`);
  else lines.push('- 无');
  lines.push('', '## 6 断言', '');
  for (const check of report.checks) lines.push(`- ${check.pass ? 'PASS' : 'FAIL'} ${check.name}：期望 ${check.expected}，实际 ${check.actual}`);
  return `${lines.join('\n')}\n`;
}

/** 断言：阈值、零结果、召回、排序、一致性与记录数。全部通过才退出 0。 */
function checksOf(report) {
  const checks = [];
  const add = (name, expected, actual) => checks.push({ name, expected, actual, pass: expected === actual });
  for (const kind of ['hit', 'miss']) {
    const item = report.metrics[kind];
    add(`${kind}.p50<=${THRESHOLDS.p50}ms`, true, item.p50ms !== null && item.p50ms <= THRESHOLDS.p50);
    add(`${kind}.p95<=${THRESHOLDS.p95}ms`, true, item.p95ms !== null && item.p95ms <= THRESHOLDS.p95);
    add(`${kind}.samples>0`, true, item.samples > 0);
  }
  add('miss.zeroResultRate==1', 1, report.metrics.miss.zeroResultRate);
  add('miss.recall==1', 1, report.metrics.miss.recall);
  add('hit.recall==1', 1, report.metrics.hit.recall);
  add('hit.orderOkRate==1', 1, report.metrics.hit.orderOkRate);
  add('hit.uniqueTop1Rate==1', 1, report.metrics.hit.uniqueTop1Rate);
  add('consistent', true, report.consistency.consistent);
  add('dataset.records==requested', report.dataset.requested, report.dataset.records);
  return checks;
}

function unknownsOf(report, options) {
  const entries = [
    {
      metric: 'pinned.readPinned/searchPinned.p50/p95',
      reason: 'readPinned 走 Run 绑定快照（service.ts:1168）而 searchPinned 对快照逐条解码，复杂度 O(snapshot.records)：30 000 条下单次实测约 10 s 量级，不属于 NFR-01 的 FTS5 trigram 检索口径；本报告只测 service.search（service.ts:788）的 FTS5 路径，未测绑定快照路径的分位数。',
    },
    {
      metric: 'cache.osPageCacheCold',
      reason: '进程内无法清空操作系统页缓存；「冷」只指首轮（索引页尚未被检索预热），真实冷盘缓存读数拿不到。',
    },
  ];
  if (report.environment.hardware.cpu === 'UNKNOWN') entries.push({ metric: 'hardware.cpu', reason: 'os.cpus() 返回空，CPU 型号拿不到。' });
  if (report.environment.packageVersion === 'UNKNOWN') entries.push({ metric: 'version', reason: 'packages/platform-knowledge/package.json 读取失败。' });
  if (options.concurrency > 1) {
    entries.push({
      metric: 'concurrency.applied',
      reason: '存储层为 node:sqlite DatabaseSync（同步驱动），同一进程内无法真并发；--concurrency 只记录请求值，测量仍为串行。',
    });
  }
  return entries;
}

function buildReport({ options, total, layout, ingestResult, rounds, wide, unknowns }) {
  const allSamples = rounds.flatMap((round) => round.samples);
  const roundSummaries = rounds.map((round) => ({
    round: round.round,
    cache: round.round === 0 ? 'cold' : 'warm',
    summary: { hit: summarize(round.samples, 'hit'), miss: summarize(round.samples, 'miss') },
  }));
  const consistency = consistencyOf(roundSummaries, ['hit', 'miss']);
  const distribution = `scope 分布 project=${ingestResult.states.project} / plugin=${ingestResult.states.plugin} / shared=${ingestResult.states.shared}；主题数 ${layout.topicCount}（每记录 1 个 syn.topic.NNNN）；队列数 ${Math.ceil(total / layout.cohortSize)}（每队列 ${layout.cohortSize} 条）；状态全部 ACTIVE；租户 ${ORG_ID} / 区域 ${REGION}`;
  const report = {
    evidenceType: 'knowledge-retrieval-benchmark',
    generatedAt: new Date().toISOString(),
    retrievalEntry: {
      name: 'KnowledgeService.search',
      file: 'packages/platform-knowledge/src/service.ts:788',
      mode: 'FTS5_TRIGRAM（词长 <3 或含引号时降级作用域子串扫描）',
      snapshotPath: 'UNKNOWN（readPinned/searchPinned 未测，原因见 unknowns）',
    },
    dataset: { requested: options.records, records: total, seed: SEED, distribution, ingestMs: Number(ingestResult.ms.toFixed(1)) },
    environment: {
      packageVersion: packageVersion(),
      hardware: hardware(),
      encoding: {
        text: 'UTF-8',
        normalization: 'NFKC + toLocaleLowerCase，与 service.search 的分词口径一致',
        locale: Intl.DateTimeFormat().resolvedOptions().locale,
        stdoutEncoding: process.stdout.isTTY ? 'tty' : 'pipe',
      },
    },
    concurrency: {
      requested: options.concurrency,
      applied: options.concurrency === 1 ? 'SERIAL' : 'UNKNOWN',
    },
    cache: {
      cold: '首轮（round 0）视作冷：检索索引页尚未被查询预热',
      warm: '第 2 轮起视作热：同进程内索引页已缓存',
      osPageCacheCold: 'UNKNOWN',
    },
    repeats: rounds.length,
    metrics: { hit: summarize(allSamples, 'hit'), miss: summarize(allSamples, 'miss') },
    wideQueries: wide,
    rounds: roundSummaries,
    consistency,
    unknowns,
    thresholds: THRESHOLDS,
    summary: { status: 'PENDING', exitCode: 0 },
    checks: [],
  };
  report.checks = checksOf(report);
  const failed = report.checks.filter((check) => !check.pass);
  report.summary = { status: failed.length ? 'FAIL' : 'PASS', exitCode: failed.length ? 1 : 0, failed: failed.map((check) => check.name) };
  return report;
}

function writeEvidence(evidenceDir, report) {
  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(join(evidenceDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(join(evidenceDir, 'report.md'), markdownOf(report), 'utf8');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || options.invalid) {
    if (options.invalid) console.error(USAGE);
    else console.log(USAGE);
    return options.invalid ? 2 : 0;
  }
  if (options.selfTest) {
    // 自检只把记录数降到 200，重复轮数保持默认 3：多轮一致性路径必须被自检覆盖。
    options.records = 200;
    options.evidence = options.evidence === DEFAULT_EVIDENCE ? 'evidence/acceptance-20261210/TC-SED-51-self-test' : options.evidence;
  }
  let kernel;
  try {
    kernel = await loadKernel();
  } catch (error) {
    console.error('[TC-SED-51] 无法加载平台源码（需要 packages/platform-knowledge 下的 tsx）:', error);
    return 2;
  }
  const { KnowledgeService } = kernel;
  if (typeof KnowledgeService !== 'function') {
    console.error('[TC-SED-51] 加载结果缺少 KnowledgeService 导出。');
    return 2;
  }
  const root = mkdtempSync(join(tmpdir(), 'kn-retrieval-bench-'));
  const context = { pluginId: PLUGIN_ID, projectId: PROJECT_ID, orgId: ORG_ID, region: REGION };
  let service;
  try {
    service = new KnowledgeService(join(root, 'knowledge.sqlite'), {});
    const total = options.records;
    const layout = layoutOf(total);
    const ingestResult = ingest(service, total, layout);
    const queries = queriesOf(total, layout);
    const wideQueries = wideQueriesOf(total, layout);
    const rounds = [];
    const wide = [];
    for (let round = 0; round < options.repeats; round += 1) {
      const outcome = runRound(service, context, queries, wideQueries, round);
      rounds.push({ round, samples: outcome.samples });
      wide.push(...outcome.wide);
    }
    const environment = { hardware: hardware(), packageVersion: packageVersion() };
    const unknowns = unknownsOf({ environment, concurrency: options.concurrency }, options);
    const report = buildReport({ options, total, layout, ingestResult, rounds, wide, unknowns });
    const evidenceDir = resolve(REPO, options.evidence);
    writeEvidence(evidenceDir, report);
    console.log(`[TC-SED-51] 证据: ${join(evidenceDir, 'report.json')}`);
    console.log(`[TC-SED-51] 报告: ${join(evidenceDir, 'report.md')}`);
    console.log(`[TC-SED-51] 命中 p50/p95: ${report.metrics.hit.p50ms}/${report.metrics.hit.p95ms} ms（样本 ${report.metrics.hit.samples}）`);
    console.log(`[TC-SED-51] 未命中 p50/p95: ${report.metrics.miss.p50ms}/${report.metrics.miss.p95ms} ms（样本 ${report.metrics.miss.samples}）`);
    console.log(`[TC-SED-51] 召回 ${report.metrics.hit.recall} / 排序 ${report.metrics.hit.orderOkRate} / 一致 ${report.consistency.consistent} / 记录 ${report.dataset.records}`);
    if (report.summary.exitCode !== 0) console.error(`[TC-SED-51] 未通过: ${report.summary.failed.join(', ')}`);
    if (options.selfTest) {
      if (report.summary.exitCode !== 0) {
        console.error('[TC-SED-51] SELF-TEST FAILED');
        return report.summary.exitCode;
      }
      console.log('SELF-TEST OK');
      return 0;
    }
    console.log(`[TC-SED-51] 结果: ${report.summary.status}（退出码 ${report.summary.exitCode}）`);
    return report.summary.exitCode;
  } catch (error) {
    console.error('[TC-SED-51] 基准执行失败:', error);
    return 2;
  } finally {
    try {
      service?.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

process.exitCode = await main().catch((error) => {
  // 兜底：main 内部已 catch，这里防未预期拒绝把退出码留成 0。
  console.error('[TC-SED-51] 未捕获异常:', error);
  return 2;
});
