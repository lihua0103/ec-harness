/** 差异集 manifest 产出：与 rc 同形的 round-<id>-diff.json / capture.json / rules.ndjson，
 *  另出 round-<id>-attribution.template.json 供逐条归因。 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { DvpError } from '../parse.js';
import { rowCells, sha256, sha256Hex } from './workbook.js';
import type { DifferenceItem, PageStat, SheetGrid } from './types.js';

export interface DiffManifestPage {
  page: string;
  baselineRows: number;
  generatedRows: number;
  matched: number;
  differing: number;
  coverage: PageStat['cmp']['coverage'];
  structuralCoverageRate: number | null;
  observedDifferences: Record<string, number>;
}

export interface CaptureManifestPage {
  page: string;
  baselineRows: number;
  generatedRows: number;
  matched: number;
  differing: number;
}

export type AttributionSide = 'baseline' | 'generated';

export interface AttributionTemplateItem {
  id: string;
  page: string;
  row: number;
  keyHash: string;
  dimension: string;
  side: AttributionSide;
  pairId: string;
  text: string | null;
  class: 'unclassified';
  reason: string;
}

export interface AttributionTemplate {
  roundId: string;
  runId: string;
  differingTotal: number;
  items: AttributionTemplateItem[];
}

export interface DiffManifest {
  schemaVersion: 1;
  kind: 'dvp-round-diff';
  roundId: string;
  runId: string;
  baseline: { path: string; sha256: string };
  generated: { path: string; sha256: string };
  pages: DiffManifestPage[];
  attribution: { t1: number; t2: number; t3: number; templateDrift: number; pluginDefect: number; unclassified: number };
  rulesRef: string;
  rulesSha256: string;
}

export interface CaptureManifest {
  schemaVersion: 1;
  kind: 'dvp-round-diff';
  roundId: string;
  runId: string;
  baseline: { path: string; sha256: string };
  generated: { path: string; sha256: string };
  pages: CaptureManifestPage[];
  attribution: DiffManifest['attribution'];
  rulesRef: string;
  rulesSha256: string;
}

export interface ManifestWriteInput {
  outDir: string;
  roundId: string;
  runId: string;
  baselinePath: string;
  generatedPath: string;
  baselineBytes: Buffer;
  generatedBytes: Buffer;
  pageStats: PageStat[];
  baseGrids?: Map<string, SheetGrid>;
  genGrids?: Map<string, SheetGrid>;
}

export interface ManifestFiles {
  manifestPath: string;
  capturePath: string;
  rulesPath: string;
  attributionTemplatePath: string;
}

export function buildRulesNdjson(pageStats: PageStat[]): string {
  return pageStats.map((p) => JSON.stringify({ page: p.page, ...p.cmp.detail })).join('\n') + '\n';
}

/** 同一页同 keyHash 的两侧差异按行对齐后取同一个 pairId（page + keyHash + row）；
 *  优先同行配对，余下按出现顺序配对，单侧条目沿用自身行号照常生成。 */
export function assignPairIds(
  page: string,
  baseline: DifferenceItem[],
  extra: DifferenceItem[],
): { baseline: string[]; extra: string[] } {
  const baseIds = baseline.map(() => '');
  const extraIds = extra.map(() => '');
  const baselineByKey = new Map<string, number[]>();
  const extraByKey = new Map<string, number[]>();
  baseline.forEach((item, index) => {
    const list = baselineByKey.get(item.keyHash) ?? [];
    list.push(index);
    baselineByKey.set(item.keyHash, list);
  });
  extra.forEach((item, index) => {
    const list = extraByKey.get(item.keyHash) ?? [];
    list.push(index);
    extraByKey.set(item.keyHash, list);
  });
  const keys = [...new Set([...baselineByKey.keys(), ...extraByKey.keys()])];
  for (const keyHash of keys) {
    const makeId = (row: number): string => `${page}:${keyHash}:${row}`;
    const remainingBaseline: number[] = [];
    const remainingExtra = [...(extraByKey.get(keyHash) ?? [])];
    for (const bi of baselineByKey.get(keyHash) ?? []) {
      const row = baseline[bi]?.row ?? 0;
      const matchAt = remainingExtra.findIndex((ei) => extra[ei]?.row === row);
      if (matchAt >= 0) {
        const [ei] = remainingExtra.splice(matchAt, 1);
        const id = makeId(row);
        baseIds[bi] = id;
        if (ei !== undefined) extraIds[ei] = id;
      } else {
        remainingBaseline.push(bi);
      }
    }
    const pairCount = Math.min(remainingBaseline.length, remainingExtra.length);
    for (let i = 0; i < pairCount; i += 1) {
      const bi = remainingBaseline[i] as number;
      const ei = remainingExtra[i] as number;
      const id = makeId(baseline[bi]?.row ?? 0);
      baseIds[bi] = id;
      extraIds[ei] = id;
    }
    for (const bi of remainingBaseline.slice(pairCount)) baseIds[bi] = makeId(baseline[bi]?.row ?? 0);
    for (const ei of remainingExtra.slice(pairCount)) extraIds[ei] = makeId(extra[ei]?.row ?? 0);
  }
  return { baseline: baseIds, extra: extraIds };
}

/** 轮次/运行标识（与工具层 requireId 同规则）：非空、不含路径分隔符、不是 . 或 ..。 */
export function requireSafeId(value: unknown, field: string, code = 'COMPARE_ARGUMENT_INVALID'): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new DvpError(code, `${field} 必填且必须是非空字符串`);
  }
  const text = value.trim();
  if (/[\\/]/.test(text) || text === '.' || text === '..') {
    throw new DvpError(code, `${field} 不能包含路径分隔符`);
  }
  return text;
}

const MAX_TEMPLATE_TEXT = 400;

function templateRowText(grid: SheetGrid | undefined, rowNo: number): string | null {
  if (!grid || !Number.isInteger(rowNo) || rowNo < 1 || rowNo > grid.length) return null;
  const cells = rowCells(grid, rowNo);
  if (!cells.length) return null;
  return cells.join(' | ').slice(0, MAX_TEMPLATE_TEXT);
}

export function buildAttributionTemplate(
  roundId: string,
  runId: string,
  pageStats: PageStat[],
  grids: { baseGrids?: Map<string, SheetGrid>; genGrids?: Map<string, SheetGrid> } = {},
): AttributionTemplate {
  const items: AttributionTemplateItem[] = [];
  let differingTotal = 0;
  for (const stat of pageStats) {
    let seq = 0;
    const baselineItems = stat.cmp.detail.baselineMissing;
    const extraItems = stat.cmp.detail.extra;
    const pairIds = assignPairIds(stat.page, baselineItems, extraItems);
    const baseGrid = stat.baseSheet ? grids.baseGrids?.get(stat.baseSheet) : undefined;
    const genGrid = stat.genSheet ? grids.genGrids?.get(stat.genSheet) : undefined;
    baselineItems.forEach((item, index) => {
      seq += 1;
      differingTotal += 1;
      items.push({
        id: `${stat.page}:${item.keyHash}:${item.dimension}:${seq}`,
        page: stat.page,
        row: item.row,
        keyHash: item.keyHash,
        dimension: item.dimension,
        side: 'baseline',
        pairId: pairIds.baseline[index] ?? `${stat.page}:${item.keyHash}:${item.row}`,
        text: templateRowText(baseGrid, item.row + stat.baseOffset),
        class: 'unclassified',
        reason: '',
      });
    });
    extraItems.forEach((item, index) => {
      seq += 1;
      differingTotal += 1;
      items.push({
        id: `${stat.page}:${item.keyHash}:${item.dimension}:${seq}`,
        page: stat.page,
        row: item.row,
        keyHash: item.keyHash,
        dimension: item.dimension,
        side: 'generated',
        pairId: pairIds.extra[index] ?? `${stat.page}:${item.keyHash}:${item.row}`,
        text: templateRowText(genGrid, item.row + stat.genOffset),
        class: 'unclassified',
        reason: '',
      });
    });
  }
  return { roundId, runId, differingTotal, items };
}

export function buildManifest(input: ManifestWriteInput, rulesRef: string, rulesSha256: string): DiffManifest {
  const roundId = requireSafeId(input.roundId, 'roundId');
  const pages: DiffManifestPage[] = input.pageStats.map((stat) => ({
    page: stat.page,
    baselineRows: stat.cmp.baselineRows,
    generatedRows: stat.cmp.generatedRows,
    matched: stat.cmp.matched,
    differing: stat.cmp.differing,
    coverage: stat.cmp.coverage,
    structuralCoverageRate: stat.cmp.structuralCoverageRate,
    observedDifferences: stat.cmp.detail.dimensions,
  }));
  const differingTotal = pages.reduce((sum, page) => sum + page.differing, 0);
  return {
    schemaVersion: 1,
    kind: 'dvp-round-diff',
    roundId,
    runId: input.runId,
    baseline: { path: resolvePath(input.baselinePath), sha256: sha256Hex(input.baselineBytes) },
    generated: { path: resolvePath(input.generatedPath), sha256: sha256Hex(input.generatedBytes) },
    pages,
    attribution: { t1: 0, t2: 0, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: differingTotal },
    rulesRef,
    rulesSha256,
  };
}

export function buildCaptureManifest(manifest: DiffManifest): CaptureManifest {
  return {
    schemaVersion: 1,
    kind: 'dvp-round-diff',
    roundId: manifest.roundId,
    runId: manifest.runId,
    baseline: manifest.baseline,
    generated: manifest.generated,
    pages: manifest.pages.map(({ page, baselineRows, generatedRows, matched, differing }) => ({
      page, baselineRows, generatedRows, matched, differing,
    })),
    attribution: manifest.attribution,
    rulesRef: manifest.rulesRef,
    rulesSha256: manifest.rulesSha256,
  };
}

export function writeManifestArtifacts(input: ManifestWriteInput): {
  manifest: DiffManifest;
  capture: CaptureManifest;
  attributionTemplate: AttributionTemplate;
  files: ManifestFiles;
} {
  const roundId = requireSafeId(input.roundId, 'roundId');
  const outDir = resolvePath(input.outDir);
  mkdirSync(outDir, { recursive: true });
  const rulesPath = join(outDir, `round-${roundId}-rules.ndjson`);
  const rulesNdjson = buildRulesNdjson(input.pageStats);
  const rulesSha256 = sha256(rulesNdjson);
  const rulesRef = rulesPath.replaceAll('\\', '/');
  const manifest = buildManifest({ ...input, roundId }, rulesRef, rulesSha256);
  const capture = buildCaptureManifest(manifest);
  const attributionTemplate = buildAttributionTemplate(roundId, input.runId, input.pageStats, {
    ...(input.baseGrids ? { baseGrids: input.baseGrids } : {}),
    ...(input.genGrids ? { genGrids: input.genGrids } : {}),
  });
  const manifestPath = join(outDir, `round-${roundId}-diff.json`);
  const capturePath = join(outDir, `round-${roundId}-capture.json`);
  const attributionTemplatePath = join(outDir, `round-${roundId}-attribution.template.json`);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  writeFileSync(rulesPath, rulesNdjson);
  writeFileSync(capturePath, JSON.stringify(capture, null, 2));
  writeFileSync(attributionTemplatePath, JSON.stringify(attributionTemplate, null, 2));
  return {
    manifest,
    capture,
    attributionTemplate,
    files: { manifestPath, capturePath, rulesPath, attributionTemplatePath },
  };
}
