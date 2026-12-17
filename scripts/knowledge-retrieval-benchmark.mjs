// 检索端到端延迟基准（NFR-01 / WP-11）：在临时合成知识库上计时命中与未命中查询。
// 入口只做参数解析、建库造数、计时与写文件；分位数、查询集与汇总逻辑在
// scripts/lib/retrieval-benchmark-core.mjs（纯函数）。数据全部合成，不含真实项目信息。
import { randomBytes } from 'node:crypto';
import { deferDrop } from '../packages/platform-knowledge/tests/deferred-drop.mjs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  TARGETS,
  buildQuerySet,
  createSeededRandom,
  nearestRankPercentile,
  parseArgs,
  summarizeResults,
} from './lib/retrieval-benchmark-core.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const knowledgePackagePath = join(root, 'packages', 'platform-knowledge', 'package.json');
const knowledgeEntryPath = join(root, 'packages', 'platform-knowledge', 'lib', 'index.js');
const pgSchemaDir = join(root, 'packages', 'platform-knowledge', 'pg');
const pgDriverPackage = join(root, 'packages', 'platform-control', 'package.json');
// PG 引擎只应用检索所需的建表与索引层；rls-policies 与 identity 不影响单连接计时。
const PG_SCHEMA_FILES = ['knowledge-schema.sql', 'search-indexes.sql'];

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
 * 计时一次异步检索。
 * 用途：PG 引擎的查询是 Promise，用同一套 performance.now 口径量取端到端毫秒数。
 * 参数：search 为无参异步函数，执行一次检索并返回结果对象。
 * 返回：{ elapsedMs, result }。
 */
async function measureAsync(search) {
  const start = performance.now();
  const result = await search();
  return { elapsedMs: performance.now() - start, result };
}

/**
 * PG 连接参数。
 * 用途：与 scripts/pg-schema 的既有约定同源，只从环境变量取，缺省本地开发值。
 * 参数：database 为目标库名。
 * 返回：pg Client 的配置对象。
 */
function pgConnectionOptions(database) {
  return {
    host: process.env.PGHOST ?? 'localhost',
    port: Number(process.env.PGPORT ?? 5432),
    user: process.env.PGUSER ?? 'postgres',
    password: process.env.PGPASSWORD ?? '123456',
    database,
  };
}

/**
 * 装载 pg 驱动。
 * 用途：知识包未声明 pg 依赖，沿用同仓 control 包的已安装驱动。
 * 参数：无。
 * 返回：pg 的 Client 构造函数。
 */
async function loadPgClient() {
  const require = createRequire(pgDriverPackage);
  const modulePath = require.resolve('pg');
  const namespace = await import(pathToFileURL(modulePath).href);
  return namespace.default?.Client ?? namespace.Client;
}

/**
 * 应用 PG 建表与检索索引层。
 * 用途：按 search-indexes.sql 的约定建出 body_bigrams/body_chars 与 GIN/trgm 索引；
 *       psql 元命令（\encoding 等）不发给服务端。
 * 参数：client 为已连接的 pg Client。
 * 返回：无。
 */
async function applyPgSchema(client) {
  for (const file of PG_SCHEMA_FILES) {
    const text = readFileSync(join(pgSchemaDir, file), 'utf8')
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith('\\'))
      .join('\n');
    await client.query(text);
  }
}

/**
 * 把同一份合成语料装进 PG。
 * 用途：会话级临时 staging 表分批写入后一次 INSERT…SELECT 计算 bigram/chars，保证夹具与 SQLite 同构；
 *       临时表随基准连接关闭自动消失，运行期零删表语句。
 * 参数：client 为已连接的 pg Client；corpus 为 buildCorpus 的返回值。
 * 返回：无。
 */
async function loadCorpusIntoPg(client, corpus) {
  const COLUMNS = 5;
  const BATCH = 200;
  await client.query(
    'CREATE TEMP TABLE bench_staging(id text NOT NULL, scope text NOT NULL, plugin_id text, project_id text, body text NOT NULL)',
  );
  for (let start = 0; start < corpus.records.length; start += BATCH) {
    const batch = corpus.records.slice(start, start + BATCH);
    const tuples = [];
    const params = [];
    batch.forEach((record, row) => {
      const placeholders = [];
      for (let column = 0; column < COLUMNS; column += 1) placeholders.push(`$${row * COLUMNS + column + 1}`);
      tuples.push(`(${placeholders.join(',')})`);
      params.push(
        record.knowledgeId,
        record.scope,
        record.pluginId,
        record.projectId ?? null,
        JSON.stringify(record),
      );
    });
    await client.query(`INSERT INTO bench_staging VALUES ${tuples.join(',')}`, params);
  }
  await client.query(
    `INSERT INTO knowledge_revisions (id,revision,digest,state,scope,plugin_id,project_id,body,created_at,body_bigrams,body_chars)
     SELECT id,1,md5(body),'ACTIVE',scope,plugin_id,project_id,body,
            to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            zh_bigrams(body),zh_chars(body)
     FROM bench_staging`,
  );
  // 不 DROP：bench_staging 是 CREATE TEMP TABLE，随连接关闭自动回收。
  await client.query('ANALYZE knowledge_revisions');
}

/**
 * 转义 LIKE 模式字符：`\`、`%`、`_` 前各加一个 `\`。
 * 用途：逐字复刻产品 escapeLike（search.ts:38-40、corpus.ts:11-13）。
 * 参数：value 为原始查询词。
 * 返回：转义后的字符串。
 */
function escapeLike(value) {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * 构造方案 D 的正文谓词：单字走 chars、双字走 bigrams、三字+ 走 ILIKE（trigram 索引）。
 * 用途：与产品逐字同构——packages/platform-knowledge/src/pg/store/search.ts:43-47 的
 *       bodyPredicate 与 corpus.ts:16-20。本脚本用 node 直接运行，无法 import 产品 TS 源码，
 *       故此处复刻；产品谓词变更时必须同步本函数（tests/knowledge-benchmark-predicate-parity.test.ts 防漂移）。
 * 参数：term 为查询词；add 为把参数入列并返回占位符的函数。
 * 返回：SQL 谓词片段。
 */
export function pgBodyPredicate(term, add) {
  const length = [...term].length;
  if (length === 1) return `r.body_chars @> ARRAY[${add(term)}]::text[]`;
  if (length === 2) return `r.body_bigrams @> ARRAY[${add(term)}]::text[]`;
  return `r.body ILIKE ${add(`%${escapeLike(term)}%`)} ESCAPE '\\'`;
}

/**
 * 构造与 ftsPage 等价的引用查询。
 * 用途：状态/作用域过滤、每 id 取最新命中修订、按作用域级别与正文长度排序。
 * 参数：term 为单个查询词。
 * 返回：{ sql, params }。
 */
function buildPgRefQuery(term) {
  const params = [];
  const add = (value) => {
    params.push(value);
    return `$${params.length}`;
  };
  const predicate = pgBodyPredicate(term, add);
  const pluginScope = add(PLUGIN_ID);
  const projectPlugin = add(PLUGIN_ID);
  const project = add(QUERY_PROJECT_ID);
  const sql = `WITH matched AS (
      SELECT r.id AS id, r.revision AS revision
      FROM knowledge_revisions r
      WHERE (${predicate}) AND r.state IN ('ACTIVE') AND (
        r.scope='shared' OR (r.plugin_id=${pluginScope} AND r.scope='plugin')
        OR (r.plugin_id=${projectPlugin} AND r.project_id=${project} AND r.scope='project'))
    ),
    newest AS (SELECT id, MAX(revision) AS revision FROM matched GROUP BY id)
    SELECT r.id AS id, r.revision AS revision
    FROM matched x JOIN newest n ON x.id=n.id AND x.revision=n.revision
    JOIN knowledge_revisions r ON r.id=x.id AND r.revision=n.revision
    ORDER BY CASE r.scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, char_length(r.body), r.id`;
  return { sql, params };
}

/**
 * 执行基准 PG 流程：临时库建 schema、装同一份合成语料、冷查询、预热、计时、汇总并清理。
 * 参数：options 为 parseArgs 的返回值（engine=pg）。
 * 返回：结果对象。
 */
async function runPgBenchmark(options) {
  const packageJson = JSON.parse(readFileSync(knowledgePackagePath, 'utf8'));
  const Client = await loadPgClient();
  const database = `bench_${randomBytes(4).toString('hex')}`;
  const admin = new Client(pgConnectionOptions('postgres'));
  let client;
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${database}"`);
    deferDrop(database); // CREATE 成功后登记延迟删库清单（运行期零 DROP）。
    client = new Client(pgConnectionOptions(database));
    await client.connect();
    await applyPgSchema(client);
    const corpus = buildCorpus(options);
    await loadCorpusIntoPg(client, corpus);

    const search = async (query) => {
      const refsStart = process.hrtime.bigint();
      const { sql, params } = buildPgRefQuery(query);
      const refs = (await client.query(sql, params)).rows;
      const refsMs = Number(process.hrtime.bigint() - refsStart) / 1e6;
      const page = refs.slice(0, QUERY_LIMIT);
      const items = [];
      let bodyMs = 0;
      let decodeMs = 0;
      if (page.length > 0) {
        // 当前页正文一次批量取回（与产品 ftsPage 同构），按 id:revision 建 Map 后按 refs 原顺序组装。
        const placeholders = page.map((_, index) => `($${index * 2 + 1},$${index * 2 + 2})`).join(',');
        const bodyParams = page.flatMap((ref) => [String(ref.id), Number(ref.revision)]);
        const bodyStart = process.hrtime.bigint();
        const rows = (await client.query(
          `SELECT id, revision, body FROM knowledge_revisions WHERE (id, revision) IN (${placeholders})`,
          bodyParams,
        )).rows;
        bodyMs = Number(process.hrtime.bigint() - bodyStart) / 1e6;
        const decodeStart = process.hrtime.bigint();
        const byRef = new Map(rows.map((row) => [`${String(row.id)}:${Number(row.revision)}`, row]));
        for (const ref of page) {
          const row = byRef.get(`${String(ref.id)}:${Number(ref.revision)}`);
          if (row) items.push({ id: String(row.id), knowledgeId: JSON.parse(String(row.body)).knowledgeId });
        }
        decodeMs = Number(process.hrtime.bigint() - decodeStart) / 1e6;
      }
      return { total: refs.length, items, phases: { refsMs, bodyMs, decodeMs } };
    };

    const firstQuery = corpus.hitTerms[0];
    const first = await measureAsync(() => search(firstQuery));
    if (first.result.total < 1) throw new Error(`首次冷查询未命中：${firstQuery}`);
    const firstQueryMs = roundMs(first.elapsedMs);

    for (let round = 0; round < options.warmup; round += 1) {
      const hitQuery = corpus.hitTerms[round % corpus.hitTerms.length];
      const missQuery = corpus.missTerms[round % corpus.missTerms.length];
      if ((await search(hitQuery)).total < 1) throw new Error(`预热命中查询未命中：${hitQuery}`);
      if ((await search(missQuery)).total !== 0) throw new Error(`预热未命中查询出现命中：${missQuery}`);
    }

    const hitSamples = [];
    const phaseSamples = { refs: [], body: [], decode: [] };
    for (const query of corpus.hitTerms) {
      const { elapsedMs, result } = await measureAsync(() => search(query));
      if (result.total < 1) throw new Error(`命中查询未命中：${query}`);
      hitSamples.push(elapsedMs);
      phaseSamples.refs.push(result.phases.refsMs);
      phaseSamples.body.push(result.phases.bodyMs);
      phaseSamples.decode.push(result.phases.decodeMs);
    }
    const missSamples = [];
    for (const query of corpus.missTerms) {
      const { elapsedMs, result } = await measureAsync(() => search(query));
      if (result.total !== 0) throw new Error(`未命中查询返回结果：${query}`);
      missSamples.push(elapsedMs);
    }

    const recallTopK = [];
    for (const query of corpus.hitTerms.slice(0, RECALL_QUERIES)) {
      recallTopK.push({ query, ids: (await search(query)).items.map((item) => item.knowledgeId) });
    }

    const summary = summarizeResults({ hitSamples, missSamples, targets: TARGETS });
    // 分阶段 p50 只统计命中查询，与 hit 指标同口径；用于判定端到端耗时的构成。
    const phaseP50Ms = {
      refs: roundMs(nearestRankPercentile(phaseSamples.refs, 0.5)),
      body: roundMs(nearestRankPercentile(phaseSamples.body, 0.5)),
      decode: roundMs(nearestRankPercentile(phaseSamples.decode, 0.5)),
    };
    const output = {
      engine: 'pg',
      meta: { bodyFetch: 'batch', phaseP50Ms },
      rows: options.rows,
      repeat: options.repeat,
      seed: options.seed,
      concurrency: 1,
      warmup: options.warmup,
      environment: collectEnvironment(),
      knowledge: {
        name: packageJson.name,
        version: packageJson.version,
        searchMode: 'pg-bigram-trgm',
        schemaFiles: PG_SCHEMA_FILES,
      },
      pg: {
        host: process.env.PGHOST ?? 'localhost',
        port: Number(process.env.PGPORT ?? 5432),
        database,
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
    if (client !== undefined) await client.end().catch(() => {});
    if (admin !== undefined) {
      // 运行期零 DROP：库名已在 CREATE 成功后登记延迟删库清单。
      await admin.end().catch(() => {});
    }
  }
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
  console.log(`合成检索基准：engine=${output.engine ?? 'sqlite'} rows=${output.rows} repeat=${output.repeat} seed=${output.seed} warmup=${output.warmup} concurrency=${output.concurrency}`);
  console.log(`  firstQueryMs=${output.firstQueryMs} ms`);
  console.log(line('hit ', output.hit));
  console.log(line('miss', output.miss));
  if (output.meta?.phaseP50Ms !== undefined) {
    const { refs, body, decode } = output.meta.phaseP50Ms;
    console.log(`  phases: refs=${refs}ms body=${body}ms decode=${decode}ms`);
  }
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
    const options = parseArgs(process.argv.slice(2));
    await (options.engine === 'pg' ? runPgBenchmark(options) : runBenchmark(options));
  } catch (error) {
    console.error(`合成检索基准失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
