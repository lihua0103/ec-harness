/** 「AI 库设计 vs 人工 ALS」对照引擎入口：读两侧工作簿 → 五层对照 → 命名诊断 → 指标 → 落盘四件产物。
 *  只导出处理函数（工具注册由 index.ts 统一接线）；不在此注册工具。 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { EdcBuildError } from '../../errors.js';
import type { AlsDesign } from '../../model/als-design.js';
import { readAlsWorkbook } from '../../model/als-workbook.js';
import {
  compareDictionaries,
  compareFields,
  compareFolders,
  compareForms,
  compareMatrices,
  type DictionaryCompareResult,
  type FieldCompareResult,
  type FolderCompareResult,
  type FormCompareResult,
  type MatrixCompareResult,
} from './compare.js';
import { buildDiffWorkbookSheets } from './excel.js';
import { buildAttributionTemplate, buildManifest, serializeItemsNdjson } from './manifest.js';
import { computeMetrics } from './metrics.js';
import { diagnoseNaming } from './naming.js';
import type {
  AlsDiffFiles,
  AlsDiffRoundInput,
  AlsDiffRoundResult,
  DiffItem,
  DiffManifest,
  Metrics,
  NamingDiagnosis,
  SectionSummaries,
} from './types.js';
import { serializeXlsx } from './xlsx.js';

export type { AlsDiffRoundInput, AlsDiffRoundResult, DiffManifest, Metrics } from './types.js';

interface LayerComparisons {
  folders: FolderCompareResult;
  forms: FormCompareResult;
  fields: FieldCompareResult;
  dictionaries: DictionaryCompareResult;
  matrices: MatrixCompareResult;
}

interface WorkbookWriteInput {
  outDir: string;
  manifest: DiffManifest;
  metrics: Metrics;
  naming: NamingDiagnosis;
  comparisons: LayerComparisons;
  items: readonly DiffItem[];
}

function validateInput(input: AlsDiffRoundInput): void {
  if (!(input.baseline instanceof Uint8Array) || !(input.generated instanceof Uint8Array)) {
    throw new EdcBuildError('ALS_DIFF_INPUT_INVALID', 'baseline 与 generated 必须是工作簿字节（Uint8Array）');
  }
  for (const field of ['roundId', 'runId'] as const) {
    const value = (input[field] ?? '').trim();
    if (!value) throw new EdcBuildError('ALS_DIFF_INPUT_INVALID', `${field} 不能为空`);
    if (/[\\/\u0000-\u001f]/.test(value) || value.includes('..')) {
      throw new EdcBuildError('ALS_DIFF_INPUT_INVALID', `${field} 不能包含路径分隔符、控制字符或 ..：${value}`);
    }
  }
  if (!input.outDir || !input.outDir.trim()) {
    throw new EdcBuildError('ALS_DIFF_INPUT_INVALID', 'outDir 不能为空');
  }
}

async function readArm(bytes: Uint8Array, fileName: string | undefined): Promise<AlsDesign> {
  try {
    return await readAlsWorkbook(bytes, fileName !== undefined ? { fileName } : {});
  } catch (error) {
    if (error instanceof EdcBuildError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new EdcBuildError('ALS_DIFF_WORKBOOK_UNREADABLE', `无法读取 ALS 工作簿：${reason}`);
  }
}

function compareAll(baseline: AlsDesign, generated: AlsDesign): LayerComparisons {
  const folders = compareFolders(baseline.folders, generated.folders);
  const forms = compareForms(baseline.forms, generated.forms);
  const fields = compareFields(baseline.fields, generated.fields, forms.matchedFormKeys);
  const dictionaries = compareDictionaries(baseline.dictionaries, generated.dictionaries);
  const matrices = compareMatrices(baseline.matrices, generated.matrices);
  return { folders, forms, fields, dictionaries, matrices };
}

function collectItems(comparisons: LayerComparisons): DiffItem[] {
  return [
    ...comparisons.folders.items,
    ...comparisons.forms.items,
    ...comparisons.fields.items,
    ...comparisons.dictionaries.items,
    ...comparisons.matrices.items,
  ];
}

function collectSections(comparisons: LayerComparisons): SectionSummaries {
  return {
    folders: comparisons.folders.summary,
    forms: comparisons.forms.summary,
    fields: comparisons.fields.summary,
    dictionaries: comparisons.dictionaries.summary,
    matrices: comparisons.matrices.summary,
  };
}

function computeAllMetrics(
  baseline: AlsDesign,
  generated: AlsDesign,
  sections: SectionSummaries,
  comparisons: LayerComparisons,
  naming: NamingDiagnosis,
): Metrics {
  return computeMetrics({
    sections,
    formStats: { matchedTotal: comparisons.forms.matchedTotal, fullyEqual: comparisons.forms.fullyEqual },
    fieldStats: { matchedTotal: comparisons.fields.matchedTotal, fullyEqual: comparisons.fields.fullyEqual },
    dictionaryStats: {
      entryIntersection: comparisons.dictionaries.entryIntersection,
      entryUnion: comparisons.dictionaries.entryUnion,
    },
    matrixStats: {
      cellIntersection: comparisons.matrices.cellIntersection,
      cellUnion: comparisons.matrices.cellUnion,
    },
    naming,
    baselineCounts: { forms: baseline.forms.length, fields: baseline.fields.length },
    generatedCounts: { forms: generated.forms.length, fields: generated.fields.length },
  });
}

function writeOutputs(input: WorkbookWriteInput): AlsDiffFiles {
  const { outDir, manifest, metrics, naming, comparisons, items } = input;
  const roundId = manifest.roundId;
  const files: AlsDiffFiles = {
    manifestPath: join(outDir, `round-${roundId}-diff.json`),
    itemsPath: join(outDir, `round-${roundId}-items.ndjson`),
    attributionTemplatePath: join(outDir, `round-${roundId}-attribution.template.json`),
    excelPath: join(outDir, `round-${roundId}-完整对照差异.xlsx`),
  };
  writeFileSync(files.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  writeFileSync(files.itemsPath, serializeItemsNdjson(items), 'utf8');
  const template = buildAttributionTemplate(roundId, manifest.runId, items, manifest.differingTotal);
  writeFileSync(files.attributionTemplatePath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
  const sheets = buildDiffWorkbookSheets({
    manifest,
    metrics,
    naming,
    folders: comparisons.folders.rows,
    forms: comparisons.forms.rows,
    fields: comparisons.fields.rows,
    dictionaries: comparisons.dictionaries.rows,
    matrices: comparisons.matrices.rows,
    items,
  });
  writeFileSync(files.excelPath, serializeXlsx(sheets));
  return files;
}

/** 公开处理函数：roundId/runId + 两侧工作簿字节 → 落盘 manifest、差异清单、归因模板与 Excel。 */
export async function alsDiffRound(input: AlsDiffRoundInput): Promise<AlsDiffRoundResult> {
  validateInput(input);
  const baseline = await readArm(input.baseline, input.baselineFileName);
  const generated = await readArm(input.generated, input.generatedFileName);
  const comparisons = compareAll(baseline, generated);
  const items = collectItems(comparisons);
  const sections = collectSections(comparisons);
  const manifest = buildManifest({
    roundId: input.roundId.trim(),
    runId: input.runId.trim(),
    baseline: { sha256: baseline.source.sha256, format: baseline.format },
    generated: { sha256: generated.source.sha256, format: generated.format },
    sections,
  });
  const naming = diagnoseNaming(generated, { project: input.project, draftName: input.draftName });
  const metrics = computeAllMetrics(baseline, generated, sections, comparisons, naming);
  const outDir = resolve(input.outDir);
  mkdirSync(outDir, { recursive: true });
  const files = writeOutputs({ outDir, manifest, metrics, naming, comparisons, items });
  return { manifest, metrics, files };
}
