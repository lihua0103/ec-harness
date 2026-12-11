// fixture-isolation-check.mjs —— 评阅侧资产访问隔离检查入口，只做接线：
// 解析参数、调 scripts/lib/fixture-isolation/（assets / scan / manifest / judge）、
// 打印结果、设置退出码。检查三件事：
//   1) 生成侧源码（plugins/*/src、packages/*/src）不得引用评阅侧资产；
//   2) scripts/ 对评阅侧资产的引用必须在允许清单内；
//   3) 含评阅侧资产的夹具目录，其 MANIFEST.json 访问声明齐全。
//
// 用法（在仓库根执行）：
//   node scripts/fixture-isolation-check.mjs
//   node scripts/fixture-isolation-check.mjs --json <结果文件路径>
//       额外把完整结果对象（含 verdict 与 exitCode）写成 JSON。
// 末行输出 FIXTURE_ISOLATION_CHECK_EXIT=<0|1>；PASS 退出码 0，FAIL 退出码 1。
// 只用 Node 内置模块。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { judgeFixtureIsolation } from './lib/fixture-isolation/judge.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const FIXTURES_ROOT = resolve(ROOT, 'fixtures');

/** 允许引用评阅侧资产的脚本（评阅侧工具）；新增须受控登记，role 目前只有 reviewer。 */
const ALLOWED_CONSUMERS = [
  { file: 'scripts/clinical-qc-readiness.mjs', role: 'reviewer' },
  { file: 'scripts/dvp-arm-comparison.mjs', role: 'reviewer' },
];

function formatReference(reference) {
  return `${reference.file}:${reference.line} 引用 ${reference.asset}`;
}

function formatManifestProblem(problem) {
  return `${problem.file} 字段 ${problem.field}：${problem.detail}`;
}

/** 打印结果（资产清单 + 三类问题逐条 + 末行标记），并按 verdict 设置退出码。 */
function printReport(result) {
  console.log(`评阅侧资产（fixtures/ 下 ${result.reviewerAssets.length} 个）：`);
  for (const asset of result.reviewerAssets) console.log(`  - ${asset}`);
  const sections = [
    ['生成侧引用评阅侧资产（必须为 0）', result.generationReferences, formatReference],
    ['scripts 未登记的评阅侧资产引用（须在允许清单内）', result.unallowedScriptReferences, formatReference],
    ['夹具清单访问声明问题', result.manifestProblems, formatManifestProblem],
  ];
  for (const [title, items, format] of sections) {
    console.log(`${title}：${items.length} 项`);
    for (const item of items) console.log(`  - ${format(item)}`);
  }
  console.log(`FIXTURE_ISOLATION_VERDICT=${result.verdict}`);
  const exitCode = result.verdict === 'PASS' ? 0 : 1;
  console.log(`FIXTURE_ISOLATION_CHECK_EXIT=${exitCode}`);
  process.exitCode = exitCode;
  return exitCode;
}

/** 仅当本文件是被直接执行的模块时为真（Windows 路径经 pathToFileURL 归一后比较）。 */
function isDirectlyExecuted() {
  try {
    return process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
  } catch {
    return false;
  }
}

if (isDirectlyExecuted()) {
  const args = process.argv.slice(2);
  const jsonIndex = args.indexOf('--json');
  const jsonPath = jsonIndex >= 0 && args[jsonIndex + 1] ? resolve(process.cwd(), args[jsonIndex + 1]) : undefined;

  const result = judgeFixtureIsolation({ root: ROOT, fixturesRoot: FIXTURES_ROOT, allowedConsumers: ALLOWED_CONSUMERS });
  const exitCode = printReport(result);

  if (jsonPath) {
    mkdirSync(dirname(jsonPath), { recursive: true });
    writeFileSync(jsonPath, `${JSON.stringify({ ...result, exitCode }, null, 2)}\n`, 'utf8');
    console.log(`结果已写入 ${jsonPath}`);
  }
}
