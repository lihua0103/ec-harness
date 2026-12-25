/** 评分侧对照：调用 dm-dvp 对照引擎、整理六项指标 + 整体比例 + 差异总数、另存完整对照差异 Excel。 */
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { codedError } from '../dvp-learning-round/errors.mjs';

export const METRIC_FIELDS = [
  'pagePlanCoverage',
  'ruleScaleRatio',
  'typeDistSimilarity',
  'designCoverage',
  'ruleValidRate',
  'codingConsistency',
  'overallRatio',
  'diffTotal',
];

export function compareEnginePath(root) {
  return join(root, 'plugins', 'dm-dvp', 'lib', 'index.js');
}

/** 加载对照引擎导出 compareRound；lib 不存在或未导出时给出稳定错误码。 */
export async function loadCompareRound(root) {
  const enginePath = compareEnginePath(root);
  if (!existsSync(enginePath)) throw codedError('COMPARE_ENGINE_MISSING', enginePath);
  let mod;
  try {
    mod = await import(pathToFileURL(enginePath).href);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw codedError('COMPARE_ENGINE_LOAD_FAILED', message);
  }
  if (typeof mod?.compareRound !== 'function') {
    throw codedError('COMPARE_ENGINE_MISSING', 'compareRound 未导出');
  }
  return mod.compareRound;
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 差异总数：优先累加标准页与 Other 页的 differing；缺失时回落 totals.union - totals.matched。 */
export function diffTotalOf(metrics) {
  if (!metrics || typeof metrics !== 'object') return null;
  const rows = [
    ...(Array.isArray(metrics.pages) ? metrics.pages : []),
    ...(Array.isArray(metrics.others) ? metrics.others : []),
  ];
  if (rows.length > 0) {
    let total = 0;
    let seen = false;
    for (const row of rows) {
      const value = finiteOrNull(row?.differing);
      if (value !== null) {
        total += value;
        seen = true;
      }
    }
    if (seen) return total;
  }
  const union = finiteOrNull(metrics.totals?.union);
  const matched = finiteOrNull(metrics.totals?.matched);
  if (union !== null && matched !== null) return Math.max(0, union - matched);
  return finiteOrNull(metrics.diffTotal);
}

export function emptyMetricsSummary() {
  return Object.fromEntries(METRIC_FIELDS.map((field) => [field, null]));
}

/** 把对照引擎 metrics 收敛为摘要固定字段（字段齐全，缺值落 null）。 */
export function summarizeMetrics(metrics) {
  const summary = emptyMetricsSummary();
  if (!metrics || typeof metrics !== 'object') return summary;
  summary.pagePlanCoverage = finiteOrNull(metrics.pagePlanCoverage);
  summary.ruleScaleRatio = finiteOrNull(metrics.ruleScaleRatio);
  summary.typeDistSimilarity = finiteOrNull(metrics.typeDistSimilarity);
  summary.designCoverage = finiteOrNull(metrics.designCoverage);
  summary.ruleValidRate = finiteOrNull(metrics.ruleValidRate);
  summary.codingConsistency = finiteOrNull(metrics.codingConsistency);
  summary.overallRatio = finiteOrNull(metrics.overallRatio);
  summary.diffTotal = diffTotalOf(metrics);
  return summary;
}

function isRealFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** 同时落 outDir 与交付目录另存路径；返回另存后的绝对路径。 */
export function saveDeliverableExcel({ sourcePath, deliverableExcelPath }) {
  if (!isRealFile(sourcePath)) throw codedError('COMPARE_EXCEL_MISSING', sourcePath);
  mkdirSync(dirname(deliverableExcelPath), { recursive: true });
  copyFileSync(sourcePath, deliverableExcelPath);
  return deliverableExcelPath;
}

/** 评分：生成件存在时调用 compareRound，并另存完整对照差异 Excel。 */
export async function scoreProject({ locations, roundId, runId, compareRound }) {
  if (typeof compareRound !== 'function') throw codedError('COMPARE_ENGINE_MISSING', 'compareRound 不可调用');
  const result = await compareRound({
    baselinePath: locations.baselinePath,
    generatedPath: locations.generatedPath,
    roundId,
    runId,
    outDir: locations.compareOutDir,
  });
  const sourcePath = typeof result?.files?.excelPath === 'string' && result.files.excelPath
    ? result.files.excelPath
    : join(locations.compareOutDir, `round-${roundId}-full-diff.xlsx`);
  const deliverableExcelPath = saveDeliverableExcel({
    sourcePath,
    deliverableExcelPath: locations.deliverableExcelPath,
  });
  return {
    metrics: summarizeMetrics(result?.metrics),
    rawMetrics: result?.metrics ?? null,
    files: result?.files ?? null,
    sourcePath,
    deliverableExcelPath,
  };
}
