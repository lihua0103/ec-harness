// 知识召回/安全评测（Phase 0 B/K 评测与 golden set）：读取外置 golden set，在隔离自建 PG 实例的
// 独立临时库（scripts/lib/isolated-pg.cjs 注入环境；PG 为现役唯一存储，脚本不回落已退役 SQLite、
// 不指向真实生产库，docs/DEV-D29-BK-EVAL-DESIGN.md:41）seed 后调用 KnowledgeService.search 计算
// Recall@k / MRR / nDCG@5、groundedness（revision/sources 可回查）、安全用例通过率（跨租户 /
// 无匹配如实零 / 诱导性提问 / 过时知识 / 冲突知识），输出 JSON 报告并支持 --write-baseline。
// 缺隔离 PG 环境时显式报错退出（不静默）。指标口径与端到端延迟基准
// （scripts/knowledge-retrieval-benchmark.mjs）分离，不混用。B/K 的真实模型对照与可证实采用
// （cite→绑定快照）仍 NOT_RUN（docs/DEV-D29-BK-EVAL-DESIGN.md:145-147）。
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_EVAL_OPTIONS,
  aggregateEvaluations,
  builtinDryRunSample,
  checkGate,
  evaluateCase,
  toStoreRecord,
  validateGoldenSet,
} from './lib/knowledge-recall-eval/core.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const DEFAULT_GOLDEN = join(root, 'fixtures', 'knowledge', 'golden-set-20261221.json');
/** 混合检索评测的启动基线：向量通道须先过评测门禁才会装配，评测自身用已入库的词法基线启动，再用本次结果出新基线。 */
const DEFAULT_BOOTSTRAP_BASELINE = join(root, 'fixtures', 'knowledge', 'knowledge-recall-baseline-20261221.json');
const knowledgeEntryPath = join(root, 'packages', 'platform-knowledge', 'lib', 'index.js');
const knowledgePackagePath = join(root, 'packages', 'platform-knowledge', 'package.json');

/**
 * 解析命令行参数。
 * 用途：golden 路径、输出路径、基线写出、k/limit、阈值覆盖与 dry-run；未知参数显式报错。
 * 参数：argv 为 process.argv.slice(2)。
 * 返回：{ golden, out, writeBaseline, printJson, dryRun, k, limit, thresholds }。
 * 异常：未知参数、非法数值、缺值时抛错。
 */
export function parseArgs(argv) {
  const options = {
    golden: DEFAULT_GOLDEN,
    out: undefined,
    writeBaseline: undefined,
    printJson: false,
    dryRun: false,
    k: DEFAULT_EVAL_OPTIONS.k,
    limit: DEFAULT_EVAL_OPTIONS.limit,
    thresholds: undefined,
    // 混合检索评测（2026-12-27）：--hybrid-config 给出 embedding 端点声明 JSON，评测走语义融合通道，
    // 产出的基线供部署的评测门禁放行向量通道；缺省仍为纯词法评测。
    hybridConfig: undefined,
    bootstrapBaseline: DEFAULT_BOOTSTRAP_BASELINE,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`--${arg.replace(/^--/, '')} 缺少取值`);
      return argv[index];
    };
    switch (arg) {
      case '--golden': options.golden = value(); break;
      case '--out': options.out = value(); break;
      case '--write-baseline': options.writeBaseline = value(); break;
      case '--print-json': options.printJson = true; break;
      case '--dry-run': options.dryRun = true; break;
      case '--k': {
        const parsed = Number(value());
        if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error('--k 必须是正整数');
        options.k = parsed;
        break;
      }
      case '--limit': {
        const parsed = Number(value());
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) throw new Error('--limit 必须是 1..100 的整数（KNOWLEDGE_PAGE_INVALID）');
        options.limit = parsed;
        break;
      }
      case '--thresholds': options.thresholds = value(); break;
      case '--hybrid-config': options.hybridConfig = value(); break;
      case '--bootstrap-baseline': options.bootstrapBaseline = value(); break;
      default: throw new Error(`未知参数：${arg}`);
    }
  }
  if (options.golden === '') throw new Error('--golden 不能为空');
  return options;
}

/**
 * 汇总环境信息。
 * 用途：把 node 版本、平台与逻辑核数写进报告，便于跨运行比对（不含任何主机名/用户名等敏感信息）。
 * 参数：无。
 * 返回：{ node, platform, arch, logicalCores }。
 */
function collectEnvironment() {
  return { node: process.version, platform: process.platform, arch: process.arch, logicalCores: cpus().length };
}

/**
 * 计算文件 sha256。
 * 用途：把 golden 文件摘要写进报告与基线，golden 变更后基线口径不可静默沿用。
 * 参数：filePath 为 golden 文件绝对路径。
 * 返回：16 进制 sha256 字符串。
 */
function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/**
 * 装载知识包入口与包信息。
 * 用途：与 knowledge-retrieval-benchmark.mjs 同源：使用构建后的 lib/index.js（不 import TS 源码）。
 * 参数：无。
 * 返回：{ KnowledgeService, KnowledgeStore, name, version }。
 * 异常：lib 未构建时报错并给出构建指引。
 */
async function loadKnowledgeRuntime() {
  let namespace;
  try {
    namespace = await import(pathToFileURL(knowledgeEntryPath).href);
  } catch (error) {
    throw new Error(`知识包构建产物不可用（${knowledgeEntryPath}）：${error.message}；请先构建 packages/platform-knowledge`);
  }
  const packageJson = JSON.parse(readFileSync(knowledgePackagePath, 'utf8'));
  return {
    KnowledgeService: namespace.KnowledgeService,
    KnowledgeStore: namespace.KnowledgeStore,
    name: packageJson.name,
    version: packageJson.version,
  };
}

/**
 * 把 golden 记录 seed 进自建库并产出 seed 登记表。
 * 用途：多代修订按 revision 顺序 insert/setState；CANDIDATE 陷阱按声明状态落库；登记表供 groundedness 回查。
 * 参数：store 为 KnowledgeStore；records 为 golden 记录数组。
 * 返回：registry（Map：id → { maxRevision, sources }）。
 * 异常：revision 声明与实际落库代次不一致时抛错（fail-closed）。
 */
function seedRecords(store, records) {
  const registry = new Map();
  store.transaction(() => {
    for (const record of records) {
      const base = toStoreRecord(record);
      const declaredState = record.state ?? 'ACTIVE';
      if (record.revisions === undefined) {
        store.insert(base, 0);
        store.setState(record.knowledgeId, 1, declaredState, 'golden-set seed');
        registry.set(record.knowledgeId, { maxRevision: 1, sources: record.sources ?? [] });
        continue;
      }
      let previous = 0;
      for (const entry of record.revisions) {
        if (entry.revision !== previous + 1) {
          throw new Error(`记录 ${record.knowledgeId} revision 声明不连续：${entry.revision}（前一代 ${previous}）`);
        }
        store.insert({ ...base, method: entry.method }, previous);
        store.setState(record.knowledgeId, entry.revision, declaredState, 'golden-set seed (revision)');
        previous = entry.revision;
      }
      registry.set(record.knowledgeId, { maxRevision: previous, sources: record.sources ?? [] });
    }
  });
  return registry;
}

/**
 * 解析混合检索评测装配（--hybrid-config）。
 * 用途：读 embedding 端点声明（endpoint/model/dim/version，可选 semanticMinScore）与启动基线，产出
 *       KnowledgeService 的 hybridSearch 装配；隐私门禁由知识包自己把关（默认仅 loopback/私网端点）。
 * 参数：options 为 parseArgs 返回值。
 * 返回：undefined（未要求混合评测）或 { embedding, assembly }。
 * 异常：声明缺键/形状非法时抛错（fail-closed）。
 */
function hybridAssemblyOf(options) {
  if (options.hybridConfig === undefined) return undefined;
  const raw = JSON.parse(readFileSync(resolve(options.hybridConfig), 'utf8'));
  const embedding = raw.embedding ?? raw;
  for (const key of ['endpoint', 'model', 'version']) {
    if (typeof embedding[key] !== 'string' || embedding[key].trim() === '') throw new Error(`--hybrid-config 缺少 embedding.${key}`);
  }
  if (!Number.isSafeInteger(embedding.dim) || embedding.dim < 1) throw new Error('--hybrid-config 的 embedding.dim 须为正整数');
  const bootstrap = JSON.parse(readFileSync(resolve(options.bootstrapBaseline), 'utf8'));
  return {
    embedding,
    assembly: {
      config: {
        hybridSearch: { enabled: true },
        embedding: { ...embedding, timeoutMs: embedding.timeoutMs ?? 60000, maxRetries: embedding.maxRetries ?? 2 },
      },
      env: {},
      evalBaseline: bootstrap,
      pgvectorAvailable: false,
      ...(typeof raw.semanticMinScore === 'number' ? { semanticMinScore: raw.semanticMinScore } : {}),
    },
  };
}

/**
 * 执行评测主流程（full 模式）。
 * 用途：隔离 PG 临时库（store-target 按 storePath 派生独立库名并自动供给 schema）→ seed →
 *       逐 case 调 service.search（混合评测：先给已激活记录写向量，再走 searchAdaptive）→ 纯函数核心折算 →
 *       聚合与门禁判定。
 * 参数：options 为 parseArgs 返回值；golden 为已校验的 golden 文档；runtime 为 loadKnowledgeRuntime 返回值。
 * 返回：完整报告对象（含 metrics.perCase）。
 * 异常：缺隔离 PG 环境时抛出带运行前置说明的 KNOWLEDGE_PG_URL_REQUIRED 指引错误。
 */
async function runFullEvaluation(options, golden, runtime) {
  const tempDir = mkdtempSync(join(tmpdir(), 'kb-recall-eval-'));
  const hybrid = hybridAssemblyOf(options);
  let service;
  let store;
  try {
    try {
      service = new runtime.KnowledgeService(join(tempDir, 'knowledge.sqlite'), hybrid === undefined ? undefined : { hybridSearch: hybrid.assembly });
    } catch (error) {
      if (String(error?.message ?? error).includes('KNOWLEDGE_PG_URL_REQUIRED')) {
        throw new Error(
          'KNOWLEDGE_PG_URL_REQUIRED：本脚本需要隔离自建 PG 实例（EC_TEST_PG_RUN）。运行前置：'
          + 'node scripts/lib/isolated-pg.cjs node scripts/knowledge-recall-eval.mjs <参数>；'
          + 'PG 为现役唯一存储，不回落已退役 SQLite，也不指向真实生产库。',
        );
      }
      throw error;
    }
    store = new runtime.KnowledgeStore(service.storePath);
    let registry;
    try {
      registry = seedRecords(store, golden.records);
    } finally {
      store.close();
      store = undefined;
    }
    if (hybrid !== undefined) {
      // 混合评测：与生产一致——已激活记录先写入向量（embedKnowledgeRevision），检索经生产入口 searchAdaptive。
      for (const record of golden.records) {
        if ((record.state ?? 'ACTIVE') !== 'ACTIVE') continue;
        const entry = registry.get(record.knowledgeId);
        const outcome = await service.embedKnowledgeRevision({
          knowledgeId: record.knowledgeId,
          revision: entry.maxRevision,
          tenant: { orgId: '', region: '' },
        });
        if (outcome.degraded !== undefined || outcome.failed > 0)
          throw new Error(`向量写入失败（${record.knowledgeId}）：${JSON.stringify(outcome)}`);
      }
    }
    const evaluated = [];
    for (const item of golden.cases) {
      const context = { pluginId: item.context.pluginId };
      if (item.context.projectId !== undefined) context.projectId = item.context.projectId;
      const searchOptions = { query: item.query, states: ['ACTIVE'], limit: options.limit };
      const result = hybrid === undefined
        ? service.search(context, searchOptions)
        : await service.searchAdaptive(context, searchOptions);
      evaluated.push(evaluateCase(item, { items: result.items, total: result.total }, { k: options.k, registry }));
    }
    return { evaluated, registry };
  } finally {
    if (store !== undefined) store.close();
    if (service !== undefined) service.close();
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/**
 * 执行 dry-run 模式。
 * 用途：不建库、不依赖任何 store，用内置固定样本走 evaluate→aggregate→gate 全链路验证报告形状。
 * 参数：options 为 parseArgs 返回值。
 * 返回：完整报告对象（mode='dry-run'）。
 */
function runDryRun(options) {
  const { cases, results, registry } = builtinDryRunSample();
  const evaluated = cases.map((item) =>
    evaluateCase(item, results.get(item.caseId), { k: options.k, registry }),
  );
  return { evaluated, registry };
}

/**
 * 组装报告。
 * 用途：统一 full 与 dry-run 的报告形状；golden 摘要与校验规模、指标、门禁与 NOT_RUN 声明一处齐全。
 * 参数：options、golden（full 模式）/null（dry-run）、goldenSha256、runtime、evaluated、thresholds。
 * 返回：报告对象。
 */
function buildReport(options, golden, goldenSha256, runtime, evaluated, thresholds) {
  const summary = aggregateEvaluations(evaluated);
  const gate = checkGate(summary, thresholds);
  return {
    evalId: 'knowledge-recall-eval',
    mode: golden === null ? 'dry-run' : 'full',
    date: new Date().toISOString().slice(0, 10),
    k: options.k,
    limit: options.limit,
    golden:
      golden === null
        ? { setId: 'builtin-dry-run-sample', sha256: null }
        : {
            setId: golden.meta.setId,
            version: golden.meta.version,
            sha256: goldenSha256,
            roleDimension: golden.meta.roleDimension,
            ...validateGoldenSet(golden),
          },
    engine: golden === null ? 'builtin-sample' : 'pg-isolated',
    knowledge:
      golden === null
        ? null
        : {
            name: runtime.name,
            version: runtime.version,
            searchMode: options.hybridConfig === undefined ? 'service-search-active-states' : 'service-search-adaptive-hybrid',
            ...(options.hybridConfig !== undefined ? { hybridConfig: JSON.parse(readFileSync(resolve(options.hybridConfig), 'utf8')) } : {}),
          },
    environment: collectEnvironment(),
    metrics: { ...summary, perCase: evaluated },
    gate: { thresholdsUsed: thresholds, ...gate },
    notRun: 'B/K 真实模型对照评测与可证实采用（cite→绑定快照）仍 NOT_RUN（docs/DEV-D29-BK-EVAL-DESIGN.md:145-147）；本报告只覆盖检索层召回/安全/可追溯指标。',
  };
}

/**
 * 写 JSON 文件。
 * 用途：报告与基线落盘，自动建父目录并补末尾换行。
 * 参数：outPath 为目标路径；payload 为可序列化对象。
 * 返回：无。
 */
function writeJson(outPath, payload) {
  const absolute = resolve(outPath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`已写入 ${absolute}`);
}

/**
 * 打印摘要。
 * 用途：把关键指标与门禁结论打到 stdout，便于人工核对；明细看 JSON。
 * 参数：report 为完整报告对象。
 * 返回：无。
 */
function printSummary(report) {
  const metrics = report.metrics;
  console.log(
    `知识召回评测：mode=${report.mode} engine=${report.engine} golden=${report.golden.setId}@${report.golden.version ?? '-'} k=${report.k}`,
  );
  console.log(`  cases=${metrics.counts.cases} (recall=${metrics.counts.recallCases}, safety=${metrics.counts.safetyCases})`);
  const fmt = (value) => (value === null ? 'null' : String(value));
  console.log(`  Recall@${report.k}=${fmt(metrics.recallAtK)} MRR=${fmt(metrics.mrr)} nDCG@${report.k}=${fmt(metrics.ndcgAtK)}`);
  console.log(
    `  safetyPassRate=${fmt(metrics.safetyPassRate)} groundednessRate=${fmt(metrics.groundednessRate)} conflictExposureRate=${fmt(metrics.conflictExposureRate)}`,
  );
  if (report.mode === 'full') {
    for (const item of metrics.perCase) {
      if (!item.pass || item.conflictExposure?.length) {
        console.log(`  [注意] ${item.caseId} (${item.type}/${item.category}) safety=${item.safetyViolations.length} grounded=${item.groundednessViolations.length}${item.conflictExposure?.length ? ` conflictExposed=${item.conflictExposure.join(',')}` : ''}`);
        for (const violation of [...item.safetyViolations, ...item.groundednessViolations]) console.log(`    - ${violation}`);
      }
    }
  }
  console.log(`  gate: pass=${report.gate.pass}${report.gate.violations.length > 0 ? ` violations=${JSON.stringify(report.gate.violations)}` : ''}`);
  console.log(`  NOT_RUN：${report.notRun}`);
}

/**
 * 执行入口。
 * 用途：参数解析 → golden 校验（fail-closed）→ dry-run 或自建库全量评测 → 报告/基线落盘 → 门禁退出码。
 * 参数：无。
 * 返回：无（通过 process.exitCode 表达结果：门禁不过或评测失败为 1）。
 */
async function main() {
  const options = parseArgs(process.argv.slice(2));
  let thresholds = DEFAULT_EVAL_OPTIONS.thresholds;
  if (options.thresholds !== undefined) {
    thresholds = { ...DEFAULT_EVAL_OPTIONS.thresholds, ...JSON.parse(readFileSync(options.thresholds, 'utf8')) };
  }
  let golden = null;
  let goldenSha256 = null;
  if (!options.dryRun) {
    const goldenPath = resolve(options.golden);
    golden = JSON.parse(readFileSync(goldenPath, 'utf8'));
    const shape = validateGoldenSet(golden);
    goldenSha256 = sha256File(goldenPath);
    console.log(`golden 已校验：records=${shape.recordCount} cases=${shape.caseCount}（recall=${shape.recallCases}, safety=${shape.safetyCases}）sha256=${goldenSha256.slice(0, 12)}…`);
  }
  const runtime = options.dryRun ? null : await loadKnowledgeRuntime();
  const { evaluated } = options.dryRun ? runDryRun(options) : await runFullEvaluation(options, golden, runtime);
  const report = buildReport(options, golden, goldenSha256, runtime ?? {}, evaluated, thresholds);
  printSummary(report);
  if (options.printJson) console.log(JSON.stringify(report, null, 2));
  if (options.out !== undefined) writeJson(options.out, report);
  if (options.writeBaseline !== undefined) {
    if (options.dryRun) throw new Error('--write-baseline 不支持 dry-run：基线数值必须来自 full 评测');
    const baseline = {
      baselineId: options.hybridConfig === undefined ? 'knowledge-recall-baseline' : 'knowledge-recall-baseline-hybrid',
      date: report.date,
      golden: { setId: report.golden.setId, version: report.golden.version, sha256: report.golden.sha256 },
      engine: report.engine,
      knowledge: report.knowledge,
      k: report.k,
      metrics: {
        recallAtK: report.metrics.recallAtK,
        mrr: report.metrics.mrr,
        ndcgAtK: report.metrics.ndcgAtK,
        safetyPassRate: report.metrics.safetyPassRate,
        groundednessRate: report.metrics.groundednessRate,
        conflictExposureRate: report.metrics.conflictExposureRate,
      },
      gate: { thresholdsUsed: report.gate.thresholdsUsed, pass: report.gate.pass },
      provisional: true,
      note: 'Phase 0 初值：阈值随本基线入库、provisional=true，定稿需经独立验收（docs/KNOWLEDGE-UPGRADE-PLAN-20261221.md:189 出口条件）。golden sha256 变更后本基线失效，须重跑。B/K 真实模型评测 NOT_RUN。',
    };
    writeJson(options.writeBaseline, baseline);
  }
  if (!options.dryRun && !report.gate.pass) {
    console.error('门禁未通过：以上违规字段需修复或按 Phase 0 基线复核阈值。');
    process.exitCode = 1;
  }
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    await main();
  } catch (error) {
    console.error(`知识召回评测失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
