// 检索端到端延迟基准（NFR-01 / WP-11）：在临时合成知识库上计时命中与未命中查询。
// 入口只做参数解析、建库造数、计时与写文件；分位数、查询集与汇总逻辑在
// scripts/lib/retrieval-benchmark-core.mjs（纯函数）。数据全部合成，不含真实项目信息。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  TARGETS,
  buildQuerySet,
  createSeededRandom,
  parseArgs,
  summarizeResults,
} from './lib/retrieval-benchmark-core.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const knowledgePackagePath = join(root, 'packages', 'platform-knowledge', 'package.json');
const knowledgeEntryPath = join(root, 'packages', 'platform-knowledge', 'lib', 'index.js');

const PLUGIN_ID = 'kb-bench';
const PROJECT_COUNT = 8;
const QUERY_PROJECT_ID = 'kb-project-0';
const SEGMENTS_PER_RECORD = 3;
const MAX_VOCABULARY = 512;
const QUERY_LIMIT = 10;
const RECALL_QUERIES = 5;
const PLUGIN_SCOPE_EVERY = 5;

// 词表字符集：只用于合成正文，与未命中词使用的生僻字集合完全不相交（去重后逐字互异）。
const TERM_ALPHABET = [
  ...new Set([
    ...'甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥天地玄黄宇宙洪荒日月盈昃辰宿列张寒来暑往秋收冬藏',
  ]),
];
const RARE_ALPHABET = [...'鑫龘靐齉爩麤灪龖'];
const SEGMENT_SUFFIXES = ['合成条目', '合成依据', '合成场景'];

/**
 * 生成指定数量的 4 字合成词。
 * 用途：为合成正文提供固定词表；同参数结果完全一致。
 * 参数：size 为词数（1..MAX_VOCABULARY，且不超过字符集容量）。
 * 返回：长度为 size 的字符串数组。
 */
function buildVocabulary(size) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_VOCABULARY) throw new Error(`词表规模非法：${size}`);
  const radix = TERM_ALPHABET.length;
  if (size > radix ** 4) throw new Error(`词表规模超出字符集容量：${size}`);
  const words = [];
  for (let index = 0; index < size; index += 1) {
    const chars = [];
    let value = index;
    for (let digit = 0; digit < 4; digit += 1) {
      chars.push(TERM_ALPHABET[value % radix]);
      value = Math.floor(value / radix);
    }
    words.push(chars.join(''));
  }
  return words;
}

/**
 * 生成指定数量的词表外词。
 * 用途：构造正文中不存在的查询词；字符取自生僻字集合，与正文词表不相交。
 * 参数：size 为词数（≥1）。
 * 返回：长度为 size 的唯一字符串数组。
 */
function buildMissTerms(size) {
  const radix = RARE_ALPHABET.length;
  const digits = 6;
  if (size > radix ** digits) throw new Error(`未命中词规模超出字符集容量：${size}`);
  const terms = [];
  for (let index = 0; index < size; index += 1) {
    const chars = [];
    let value = index;
    for (let digit = 0; digit < digits; digit += 1) {
      chars.push(RARE_ALPHABET[value % radix]);
      value = Math.floor(value / radix);
    }
    terms.push(chars.join(''));
  }
  if (new Set(terms).size !== terms.length) throw new Error('未命中词生成失败：出现重复词');
  return terms;
}

/**
 * 按 seed 构造合成记录与查询词池。
 * 参数：options 含 rows（记录数）、seed（随机种子）、repeat（每类查询数）。
 * 返回：{ records, distribution, hitTerms, missTerms }。
 */
function buildCorpus({ rows, seed, repeat }) {
  const vocabulary = buildVocabulary(Math.min(MAX_VOCABULARY, rows));
  const missTerms = buildMissTerms(Math.max(repeat, MAX_VOCABULARY));
  const random = createSeededRandom(seed);
  const pick = () => vocabulary[Math.floor(random() * vocabulary.length)];
  const records = [];
  let pluginScoped = 0;
  let projectScoped = 0;
  const projectIds = new Set();
  for (let index = 0; index < rows; index += 1) {
    const anchor = vocabulary[index % vocabulary.length];
    const segments = [];
    for (let segment = 0; segment < SEGMENTS_PER_RECORD; segment += 1) {
      const head = segment === 0 ? anchor : pick();
      segments.push(`${head}${pick()}${pick()}${SEGMENT_SUFFIXES[segment]}`);
    }
    const knowledgeId = `kb-bench-${String(index).padStart(6, '0')}`;
    // 每个词的首个出现固定在插件作用域，保证按项目上下文检索也能命中。
    const isProjectScope = index >= vocabulary.length && index % PLUGIN_SCOPE_EVERY === 0;
    if (isProjectScope) {
      projectScoped += 1;
      projectIds.add(index % PROJECT_COUNT);
    } else pluginScoped += 1;
    records.push({
      knowledgeId,
      scope: isProjectScope ? 'project' : 'plugin',
      pluginId: PLUGIN_ID,
      ...(isProjectScope ? { projectId: `kb-project-${index % PROJECT_COUNT}` } : {}),
      kind: 'technical_method',
      title: `${anchor}合成条目${index}`,
      problemSignal: `${pick()}合成信号${index}`,
      cause: `${pick()}合成原因${index}`,
      method: segments.join('；'),
      scenarios: ['synthetic-retrieval'],
      edc: [],
      topics: ['synthetic-retrieval'],
      preconditions: ['合成数据专用'],
      notApplicable: ['真实项目'],
      counterexamples: [],
      sources: [`synthetic-corpus-${seed}`],
    });
  }
  const querySet = buildQuerySet({ seed, hitTerms: vocabulary, missTerms, repeat });
  return {
    records,
    hitTerms: querySet.hit,
    missTerms: querySet.miss,
    distribution: {
      pluginCount: 1,
      projectCount: projectIds.size,
      segmentsPerRecord: SEGMENTS_PER_RECORD,
      vocabularySize: vocabulary.length,
      scopeMix: { plugin: pluginScoped, project: projectScoped },
      queryLimit: QUERY_LIMIT,
    },
  };
}

/**
 * 毫秒取整。
 * 用途：结果里只保留三位小数，避免浮点噪声。
 * 参数：value 为毫秒数。
 * 返回：四舍五入到 0.001 ms 的数值。
 */
function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * 汇总环境信息。
 * 用途：把 node 版本、平台、架构、CPU 型号与逻辑核数写进结果，便于跨运行比对。
 * 参数：无。
 * 返回：{ node, platform, arch, cpuModel, logicalCores }。
 */
function collectEnvironment() {
  const cores = cpus();
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuModel: cores.length > 0 ? String(cores[0].model) : 'unknown',
    logicalCores: cores.length,
  };
}

/**
 * 计时一次检索。
 * 用途：用 performance.now 量取端到端毫秒数并保留检索结果。
 * 参数：search 为无参函数，执行一次检索并返回结果对象。
 * 返回：{ elapsedMs, result }。
 */
function measure(search) {
  const start = performance.now();
  const result = search();
  return { elapsedMs: performance.now() - start, result };
}

/**
 * 打印摘要。
 * 用途：把行数、样本数与命中/未命中分位数打到 stdout，便于人工核对。
 * 参数：output 为完整结果对象。
 * 返回：无。
 */
function printSummary(output) {
  const line = (label, value) =>
    `  ${label}: p50=${value.p50Ms === null ? 'null' : `${value.p50Ms} ms`} p95=${value.p95Ms === null ? 'null' : `${value.p95Ms} ms`} samples=${value.samples}`;
  console.log(`合成检索基准：rows=${output.rows} repeat=${output.repeat} seed=${output.seed} warmup=${output.warmup} concurrency=${output.concurrency}`);
  console.log(`  firstQueryMs=${output.firstQueryMs} ms`);
  console.log(line('hit ', output.hit));
  console.log(line('miss', output.miss));
  console.log(`  targets: p50<=${output.targets.p50Ms} ms, p95<=${output.targets.p95Ms} ms; pass=${output.pass}`);
}

/**
 * 写结果 JSON。
 * 用途：把结果落到 --out 指定路径，自动建父目录并补末尾换行。
 * 参数：outPath 为输出路径（可相对当前工作目录）；output 为可序列化对象。
 * 返回：无。
 */
function writeResult(outPath, output) {
  const absolute = resolve(outPath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
  console.log(`结果已写入 ${absolute}`);
}

/**
 * 执行基准主流程：建库、造数、冷查询、预热、命中/未命中计时、汇总并写文件。
 * 参数：options 为 parseArgs 的返回值。
 * 返回：结果对象。
 */
async function runBenchmark(options) {
  const packageJson = JSON.parse(readFileSync(knowledgePackagePath, 'utf8'));
  const { KnowledgeService, KnowledgeStore } = await import(pathToFileURL(knowledgeEntryPath).href);
  const tempDir = mkdtempSync(join(tmpdir(), 'kb-retrieval-benchmark-'));
  let service;
  let store;
  try {
    service = new KnowledgeService(join(tempDir, 'knowledge.sqlite'));
    const corpus = buildCorpus(options);
    store = new KnowledgeStore(service.storePath);
    try {
      store.transaction(() => {
        for (const record of corpus.records) {
          store.insert(record, 0);
          store.setState(record.knowledgeId, 1, 'ACTIVE', 'synthetic benchmark activation');
        }
      });
    } finally {
      store.close();
      store = undefined;
    }
    const context = { pluginId: PLUGIN_ID, projectId: QUERY_PROJECT_ID };
    const search = (query) => service.search(context, { states: ['ACTIVE'], query, limit: QUERY_LIMIT });
    const firstQuery = corpus.hitTerms[0];
    const first = measure(() => search(firstQuery));
    if (first.result.total < 1) throw new Error(`首次冷查询未命中：${firstQuery}`);
    const firstQueryMs = roundMs(first.elapsedMs);

    for (let round = 0; round < options.warmup; round += 1) {
      const hitQuery = corpus.hitTerms[round % corpus.hitTerms.length];
      const missQuery = corpus.missTerms[round % corpus.missTerms.length];
      if (search(hitQuery).total < 1) throw new Error(`预热命中查询未命中：${hitQuery}`);
      if (search(missQuery).total !== 0) throw new Error(`预热未命中查询出现命中：${missQuery}`);
    }

    const hitSamples = [];
    for (const query of corpus.hitTerms) {
      const { elapsedMs, result } = measure(() => search(query));
      if (result.total < 1) throw new Error(`命中查询未命中：${query}`);
      hitSamples.push(elapsedMs);
    }
    const missSamples = [];
    for (const query of corpus.missTerms) {
      const { elapsedMs, result } = measure(() => search(query));
      if (result.total !== 0) throw new Error(`未命中查询返回结果：${query}`);
      missSamples.push(elapsedMs);
    }

    const recallTopK = [];
    for (const query of corpus.hitTerms.slice(0, RECALL_QUERIES)) {
      recallTopK.push({ query, ids: search(query).items.map((item) => item.knowledgeId) });
    }

    const summary = summarizeResults({ hitSamples, missSamples, targets: TARGETS });
    const output = {
      rows: options.rows,
      repeat: options.repeat,
      seed: options.seed,
      concurrency: 1,
      warmup: options.warmup,
      environment: collectEnvironment(),
      knowledge: {
        name: packageJson.name,
        version: packageJson.version,
        searchMode: service.searchMode,
      },
      distribution: corpus.distribution,
      firstQueryMs,
      hit: { ...summary.hit, recallTopK },
      miss: summary.miss,
      targets: { ...TARGETS },
      pass: summary.pass,
    };
    printSummary(output);
    if (options.out !== undefined) writeResult(options.out, output);
    return output;
  } finally {
    if (store !== undefined) store.close();
    if (service !== undefined) service.close();
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    await runBenchmark(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`合成检索基准失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
