/** dm-dvp 对照引擎统一入口：compareRound 产出差异集 manifest（diff/capture/rules/attribution
 *  模板）、完整对照差异 Excel 与六项整体指标。 */
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import {
  canonicalGrids, firstLineHeader, headerRowIndex, noteRowOffset, readWorkbookGrids, rowCells,
} from './workbook.js';
import {
  buildFieldDictionary, comparePage, extractRules,
} from './rules.js';
import { diffOfPair, keySummary, pairRules } from './pairing.js';
import {
  codingStatsForPage, computeMetrics, fieldStatsForPage,
} from './metrics.js';
import { compareOtherSheet } from './other-sheet.js';
import {
  requireSafeId, writeManifestArtifacts, type AttributionTemplate, type CaptureManifest, type DiffManifest,
} from './manifest.js';
import { writeComparisonExcel } from './excel.js';
import { resolveSheetPage } from './normalize.js';
import { STANDARD_PAGES } from './types.js';
import type {
  FieldStats, OtherStat, OverallMetrics, PageStat, SheetGrid, SheetRows, StandardPage,
} from './types.js';

export * from './normalize.js';
export * from './workbook.js';
export * from './rules.js';
export * from './pairing.js';
export * from './metrics.js';
export * from './other-sheet.js';
export * from './manifest.js';
export * from './excel.js';

export interface AnalyzeOptions {
  target?: number;
  roundId?: string;
  runId?: string;
}

export interface ComparisonAnalysis {
  baseGrids: Map<string, SheetGrid>;
  genGrids: Map<string, SheetGrid>;
  pageStats: PageStat[];
  otherStats: OtherStat[];
  metrics: OverallMetrics;
}

function analyzePage(
  page: StandardPage, baseGrids: Map<string, SheetGrid>, genGrids: Map<string, SheetGrid>,
  dict: ReturnType<typeof buildFieldDictionary>,
): { stat: PageStat; fieldStats: FieldStats | null } {
  const baseSheet = [...baseGrids.keys()].find((name) => resolveSheetPage(name) === page) ?? null;
  const genSheet = [...genGrids.keys()].find((name) => resolveSheetPage(name) === page) ?? null;
  const baseGrid = (baseSheet ? baseGrids.get(baseSheet) : undefined) ?? [];
  const genGrid = (genSheet ? genGrids.get(genSheet) : undefined) ?? [];
  const baseNote = noteRowOffset(baseGrid);
  const genNote = noteRowOffset(genGrid);
  const baseOffset = baseNote + headerRowIndex(baseGrid.slice(baseNote));
  const genOffset = genNote + headerRowIndex(genGrid.slice(genNote));
  const baseSub = firstLineHeader(baseGrid.slice(baseOffset));
  const genSub = firstLineHeader(genGrid.slice(genOffset));
  const baseHeader = (baseSub[0] ?? []).map((v) => String(v ?? ''));
  const genHeader = (genSub[0] ?? []).map((v) => String(v ?? ''));
  const baseRules = baseSheet ? extractRules(baseSub, page, dict).rules : [];
  const genRules = genSheet ? extractRules(genSub, page, dict).rules : [];
  const cmp = comparePage(page, baseRules, genRules);
  const { pairs, baseOnly, genOnly } = pairRules(baseRules, genRules, page);
  const coding = codingStatsForPage(baseGrid, genGrid, baseHeader, genHeader, baseRules, genRules, pairs, baseOffset, genOffset, dict);
  const fieldStats = page === 'FieldEditChecks' ? fieldStatsForPage(baseSub, genSub) : null;

  const fullRows: SheetRows = [['状态', '基线行号', '生成行号', '基线行(JSON数组)', '生成行(JSON数组)', '差异列(JSON)']];
  const diffRows: SheetRows = [['状态', '基线行号', '生成行号', '键摘要', '列/位置', '基线值', '生成值']];
  const statusCount: Record<string, number> = { 精确匹配: 0, 键同内容异: 0, 实体同类型异: 0, 仅基线: 0, 仅生成: 0 };
  for (const pair of pairs) {
    const bRow = pair.b.row + baseOffset;
    const gRow = pair.g.row + genOffset;
    const bCells = rowCells(baseGrid, bRow);
    const gCells = rowCells(genGrid, gRow);
    const { colDiffs, struct } = diffOfPair(baseGrid, genGrid, bRow, gRow, baseHeader, genHeader);
    const hasDiff = colDiffs.length > 0 || struct.length > 0;
    const status = pair.tier === 'entity' ? '实体同类型异' : hasDiff ? '键同内容异' : '精确匹配';
    statusCount[status] = (statusCount[status] ?? 0) + 1;
    const labels = [...struct.map((item) => item.tag), ...colDiffs.map((item) => item.label)];
    fullRows.push([status, bRow, gRow, JSON.stringify(bCells), JSON.stringify(gCells), JSON.stringify(labels)]);
    if (!hasDiff) continue;
    const summary = keySummary(pair.b);
    for (const item of struct) diffRows.push([status, bRow, gRow, summary, item.label, item.baseVal, item.genVal]);
    for (const item of colDiffs) diffRows.push([status, bRow, gRow, summary, item.label, item.baseVal, item.genVal]);
  }
  for (const rule of baseOnly) {
    statusCount['仅基线'] = (statusCount['仅基线'] ?? 0) + 1;
    const bRow = rule.row + baseOffset;
    const json = JSON.stringify(rowCells(baseGrid, bRow));
    fullRows.push(['仅基线', bRow, '', json, '', '["仅基线整行"]']);
    diffRows.push(['仅基线', bRow, '', keySummary(rule), '整行', json, '']);
  }
  for (const rule of genOnly) {
    statusCount['仅生成'] = (statusCount['仅生成'] ?? 0) + 1;
    const gRow = rule.row + genOffset;
    const json = JSON.stringify(rowCells(genGrid, gRow));
    fullRows.push(['仅生成', '', gRow, '', json, '["仅生成整行"]']);
    diffRows.push(['仅生成', '', gRow, keySummary(rule), '整行', '', json]);
  }
  return {
    stat: {
      page, baseSheet, genSheet, baseHeader, genHeader, cmp, statusCount, baseOffset, genOffset, coding, fullRows, diffRows,
    },
    fieldStats,
  };
}

function collectOtherStats(baseGrids: Map<string, SheetGrid>, genGrids: Map<string, SheetGrid>): OtherStat[] {
  const sheetsByKey = new Map<string, { baseSheet: string | null; genSheet: string | null }>();
  const sources: Array<[Map<string, SheetGrid>, 'baseSheet' | 'genSheet']> = [
    [baseGrids, 'baseSheet'],
    [genGrids, 'genSheet'],
  ];
  const standardSet = new Set<string>(STANDARD_PAGES);
  for (const [grids, source] of sources) {
    for (const [name, grid] of grids) {
      const resolved = resolveSheetPage(name);
      if (resolved !== null && standardSet.has(resolved)) continue;
      // 用户口径（2026-12-28）：全部非标准 sheet（含治理页与其他专属页）都按引擎 others 口径逐 sheet 统计。
      const key = resolved ?? `Other:${name}`;
      if (!grid.some((row) => row.some((v) => v !== undefined && v !== ''))) continue;
      let entry = sheetsByKey.get(key);
      if (!entry) {
        entry = { baseSheet: null, genSheet: null };
        sheetsByKey.set(key, entry);
      }
      entry[source] = name;
    }
  }
  const out: OtherStat[] = [];
  for (const [key, entry] of sheetsByKey) {
    const baseGrid = (entry.baseSheet ? baseGrids.get(entry.baseSheet) : undefined) ?? [];
    const genGrid = (entry.genSheet ? genGrids.get(entry.genSheet) : undefined) ?? [];
    out.push(compareOtherSheet(key, entry.baseSheet, entry.genSheet, baseGrid, genGrid));
  }
  return out;
}

/** 分析两本工作簿：四标准页 + Other 页对照、完整明细行与整体指标。 */
export function analyzeComparison(
  baselineBytes: Buffer, generatedBytes: Buffer, options: AnalyzeOptions = {},
): ComparisonAnalysis {
  const target = options.target ?? 0.9;
  const baseGrids = readWorkbookGrids(baselineBytes);
  const genGrids = readWorkbookGrids(generatedBytes);
  const dict = buildFieldDictionary(canonicalGrids(baseGrids));
  if (!dict.byLabel.size) Object.assign(dict, buildFieldDictionary(canonicalGrids(genGrids)));
  const pageStats: PageStat[] = [];
  let fieldStats: FieldStats | null = null;
  for (const page of STANDARD_PAGES) {
    const analyzed = analyzePage(page, baseGrids, genGrids, dict);
    pageStats.push(analyzed.stat);
    if (page === 'FieldEditChecks') fieldStats = analyzed.fieldStats;
  }
  const otherStats = collectOtherStats(baseGrids, genGrids);
  const metrics = computeMetrics({
    roundId: options.roundId ?? '',
    runId: options.runId ?? '',
    target,
    pageStats,
    otherStats,
    fieldStats,
  });
  return { baseGrids, genGrids, pageStats, otherStats, metrics };
}

export interface CompareRoundInput {
  baselinePath: string;
  generatedPath: string;
  roundId: string;
  runId: string;
  outDir: string;
  target?: number;
  projectName?: string;
}

export interface CompareRoundFiles {
  manifestPath: string;
  capturePath: string;
  rulesPath: string;
  attributionTemplatePath: string;
  excelPath: string;
}

export interface CompareRoundResult {
  manifest: DiffManifest;
  capture: CaptureManifest;
  attributionTemplate: AttributionTemplate;
  metrics: OverallMetrics;
  files: CompareRoundFiles;
}

/** 统一对照入口：产出 manifest/capture/rules/attribution 模板 + 完整对照差异 Excel + 六项指标。 */
export function compareRound(input: CompareRoundInput): CompareRoundResult {
  const roundId = requireSafeId(input.roundId, 'roundId');
  const target = input.target ?? 0.9;
  const baselineAbs = resolvePath(input.baselinePath);
  const generatedAbs = resolvePath(input.generatedPath);
  const outDir = resolvePath(input.outDir);
  const baselineBytes = readFileSync(baselineAbs);
  const generatedBytes = readFileSync(generatedAbs);
  const analysis = analyzeComparison(baselineBytes, generatedBytes, {
    target, roundId, runId: input.runId,
  });
  mkdirSync(outDir, { recursive: true });
  const manifestArtifacts = writeManifestArtifacts({
    outDir, roundId, runId: input.runId,
    baselinePath: baselineAbs, generatedPath: generatedAbs,
    baselineBytes, generatedBytes, pageStats: analysis.pageStats,
    baseGrids: analysis.baseGrids, genGrids: analysis.genGrids,
  });
  const excelPath = join(outDir, `round-${roundId}-full-diff.xlsx`);
  writeComparisonExcel(excelPath, {
    projectName: input.projectName ?? '',
    roundId,
    baselinePath: baselineAbs,
    generatedPath: generatedAbs,
    baselineSha256: manifestArtifacts.manifest.baseline.sha256,
    generatedSha256: manifestArtifacts.manifest.generated.sha256,
    baseGrids: analysis.baseGrids,
    genGrids: analysis.genGrids,
    pageStats: analysis.pageStats,
    otherStats: analysis.otherStats,
    metrics: analysis.metrics,
  });
  const files: CompareRoundFiles = { ...manifestArtifacts.files, excelPath };
  return {
    manifest: manifestArtifacts.manifest,
    capture: manifestArtifacts.capture,
    attributionTemplate: manifestArtifacts.attributionTemplate,
    metrics: analysis.metrics,
    files,
  };
}
