/** T2 子差异集：只保留 t2 条目，重算分节 differing 与 attribution，写出 manifest 与 NDJSON，
 *  再用沉淀工具的差异集校验逻辑（假 templateBySha 返回非空）自检一次。 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EdcBuildError } from '../../errors.js';
import { EDC_BUILD_PLUGIN_ID } from '../../knowledge-seeds.js';
import { validateDiffManifest, type CaptureKnowledge } from '../knowledge-capture.js';
import { SECTION_NAMES } from './round-files.js';
import type {
  AttributionRecordItem,
  ParentDiff,
  ParentItemLine,
  ParentSectionCounts,
} from './types.js';

export interface T2SubsetResult {
  manifestPath: string;
  itemsPath: string;
  differingTotal: number;
}

interface SectionCount {
  baselineCount: number;
  generatedCount: number;
  matched: number;
  differing: number;
}

function countT2BySection(items: readonly AttributionRecordItem[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const name of SECTION_NAMES) counts[name] = 0;
  for (const item of items) {
    if (item.class === 't2') counts[item.section] = (counts[item.section] ?? 0) + 1;
  }
  return counts;
}

function childSections(parent: ParentDiff['sections'], counts: Record<string, number>): ParentSectionCounts {
  const of = (name: keyof ParentSectionCounts): SectionCount => ({
    baselineCount: parent[name].baselineCount,
    generatedCount: parent[name].generatedCount,
    matched: parent[name].matched,
    differing: counts[name] ?? 0,
  });
  return {
    folders: of('folders'),
    forms: of('forms'),
    fields: of('fields'),
    dictionaries: of('dictionaries'),
    matrices: of('matrices'),
  };
}

function filterT2Lines(
  lines: readonly ParentItemLine[],
  t2Ids: ReadonlySet<string>,
): string[] {
  const kept = lines.filter((line) => t2Ids.has(line.id)).map((line) => line.line);
  if (kept.length !== t2Ids.size) {
    throw new EdcBuildError('DIFF_ATTRIBUTION_T2_MISMATCH', 'T2 归因条目与逐条差异明细无法一一对应');
  }
  return kept;
}

function selfCheckKnowledge(): CaptureKnowledge {
  return {
    templateBySha: async ({ pluginId, sha256 }) => ({
      template: pluginId === EDC_BUILD_PLUGIN_ID ? { version: 1, sha256 } : null,
    }),
  };
}

export async function writeT2Subset(input: {
  base: string;
  roundId: string;
  runId: string;
  parent: ParentDiff;
  items: readonly AttributionRecordItem[];
  lines: readonly ParentItemLine[];
}): Promise<T2SubsetResult> {
  const t2Ids = new Set(input.items.filter((item) => item.class === 't2').map((item) => item.id));
  const differingTotal = t2Ids.size;
  const keptLines = filterT2Lines(input.lines, t2Ids);
  const sections = childSections(input.parent.sections, countT2BySection(input.items));
  const itemsText = `${keptLines.join('\n')}\n`;
  const itemsBytes = Buffer.from(itemsText, 'utf8');
  const itemsRef = `round-${input.roundId}-items.t2.ndjson`;
  const itemsPath = join(input.base, itemsRef);
  writeFileSync(itemsPath, itemsBytes);
  const manifest = {
    schemaVersion: 1,
    kind: 'edc-build-round-diff' as const,
    roundId: input.roundId,
    runId: input.runId,
    baseline: input.parent.baseline,
    generated: input.parent.generated,
    sections,
    differingTotal,
    attribution: {
      t1: 0,
      t2: differingTotal,
      t3: 0,
      templateDrift: 0,
      pluginDefect: 0,
      unclassified: 0,
    },
    itemsRef,
    itemsSha256: createHash('sha256').update(itemsBytes).digest('hex'),
  };
  const manifestName = `round-${input.roundId}-diff.t2.json`;
  const manifestPath = join(input.base, manifestName);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await validateDiffManifest(input.base, manifestName, selfCheckKnowledge());
  return { manifestPath, itemsPath, differingTotal };
}
