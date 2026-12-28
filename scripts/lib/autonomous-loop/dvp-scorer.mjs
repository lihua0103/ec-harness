// 平台学习闭环的 DVP 评分模块（部署配置 scorerModule 指向本文件）：
// 调 dm-dvp 对照引擎 compareRound 对生成工作簿与人工基线做六项指标对照，返回 overallRatio 与摘要。
// 项目路径全部来自闭环配置渲染的 context（baselinePath / generatedPath / compareOutDir / deliverableExcelPath），
// 本模块不含任何项目名、阈值或业务口径。
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ENGINE = join(ROOT, 'plugins', 'dm-dvp', 'lib', 'index.js');
let compareRoundPromise;

function loadCompareRound() {
  if (!compareRoundPromise) {
    compareRoundPromise = import(pathToFileURL(ENGINE).href).then((mod) => {
      if (typeof mod.compareRound !== 'function') throw new Error('compareRound 未导出');
      return mod.compareRound;
    });
  }
  return compareRoundPromise;
}

const existsFile = (file) => {
  try { return typeof file === 'string' && statSync(file).isFile(); } catch { return false; }
};

const finiteOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

export default async function scoreRound({ round, formation, context }) {
  const baselinePath = context.baselinePath;
  const generatedPath = context.generatedPath;
  const outDir = context.compareOutDir ?? join(dirname(generatedPath ?? ''), 'comparison', `L${round.round}`);
  if (!existsFile(baselinePath)) return { overallRatio: null, failureCode: 'BASELINE_NOT_FOUND', metrics: { baselinePath } };
  if (!existsFile(generatedPath)) return { overallRatio: null, failureCode: 'GENERATED_NOT_FOUND', metrics: { generatedPath } };
  const compareRound = await loadCompareRound();
  const steps = Array.isArray(formation?.steps) ? formation.steps : [];
  const lead = steps.find((step) => step.stepId === 'lead') ?? steps[0];
  const runId = lead?.runId ?? 'unknown';
  mkdirSync(outDir, { recursive: true });
  const perSheetTargetRatio = finiteOrNull(Number(context.perSheetTargetRatio ?? '0.8')) ?? 0.8;
  const result = await compareRound({
    baselinePath,
    generatedPath,
    roundId: context.roundTag ?? `R${round.round}`,
    runId,
    outDir,
    target: perSheetTargetRatio,
  });
  const metrics = result?.metrics ?? {};
  const sourcePath = typeof result?.files?.excelPath === 'string' && result.files.excelPath
    ? result.files.excelPath
    : join(outDir, `round-${context.roundTag ?? `R${round.round}`}-full-diff.xlsx`);
  if (context.deliverableExcelPath && existsFile(sourcePath)) {
    mkdirSync(dirname(context.deliverableExcelPath), { recursive: true });
    copyFileSync(sourcePath, context.deliverableExcelPath);
  }
  const overallRatio = finiteOrNull(metrics.overallRatio);
  const sheets = [
    ...(Array.isArray(metrics.pages) ? metrics.pages : []).map((p) => ({
      sheet: String(p.page ?? ''), sheetKind: 'standard',
      matchRate: finiteOrNull(p.matchRate), structuralCoverageRate: finiteOrNull(p.structuralCoverageRate),
      percentVerdict: typeof p.percentVerdict === 'string' ? p.percentVerdict : null,
      baselineRows: p.baselineRows ?? null, generatedRows: p.generatedRows ?? null,
      matched: p.matched ?? null, differing: p.differing ?? null, union: p.union ?? null,
    })),
    ...(Array.isArray(metrics.others) ? metrics.others : []).map((o) => ({
      sheet: String(o.key ?? '').replace(/^Other:/, ''), sheetKey: String(o.key ?? ''), sheetKind: 'other',
      matchRate: finiteOrNull(o.matchRate), structuralCoverageRate: null,
      percentVerdict: o.matchRate === null || o.matchRate === undefined ? 'NA' : (o.matchRate >= perSheetTargetRatio ? 'PASS' : 'FAIL'),
      baselineRows: o.baseRows ?? null, generatedRows: o.genRows ?? null,
      matched: o.matched ?? null, differing: o.differing ?? null, union: o.union ?? null,
      baseSheet: o.baseSheet ?? null, genSheet: o.genSheet ?? null,
    })),
  ];
  const sheetsBelowTarget = sheets.filter((s) => typeof s.matchRate !== 'number' || s.matchRate < perSheetTargetRatio)
    .map((s) => ({ sheet: s.sheet, matchRate: s.matchRate }));
  const allSheetsPass = sheets.length > 0 && sheetsBelowTarget.length === 0;
  return {
    overallRatio,
    ...(overallRatio === null ? { failureCode: 'METRIC_OVERALL_RATIO_MISSING' } : {}),
    metrics: {
      perSheetTargetRatio,
      allSheetsPass,
      sheetsBelowTarget,
      sheets,
      pagePlanCoverage: finiteOrNull(metrics.pagePlanCoverage),
      ruleScaleRatio: finiteOrNull(metrics.ruleScaleRatio),
      typeDistSimilarity: finiteOrNull(metrics.typeDistSimilarity),
      designCoverage: finiteOrNull(metrics.designCoverage),
      ruleValidRate: finiteOrNull(metrics.ruleValidRate),
      codingConsistency: finiteOrNull(metrics.codingConsistency),
      overallRatio,
      excelPath: sourcePath,
      outDir,
    },
  };
}
