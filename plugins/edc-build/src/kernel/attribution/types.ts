/** edc_build_attribute_round 工具：三分账归因、归因结果与 T2 子差异集的共享类型。 */
import type { Attribution, DiffSection } from '../als-diff/types.js';

export const ATTRIBUTION_CLASSES = ['t1', 't2', 't3', 'templateDrift', 'pluginDefect', 'unclassified'] as const;

export type AttributionClass = (typeof ATTRIBUTION_CLASSES)[number];

export type AttributionTotals = Attribution;

export interface TemplateItem {
  id: string;
  section: DiffSection;
  key: string;
  dimension: string;
}

export interface AttributionRecordItem {
  id: string;
  section: DiffSection;
  key: string;
  dimension: string;
  class: AttributionClass;
  reason: string;
}

export interface Assignment {
  class: AttributionClass;
  reason: string;
}

export interface ParentSectionCounts {
  folders: { baselineCount: number; generatedCount: number; matched: number; differing: number };
  forms: { baselineCount: number; generatedCount: number; matched: number; differing: number };
  fields: { baselineCount: number; generatedCount: number; matched: number; differing: number };
  dictionaries: { baselineCount: number; generatedCount: number; matched: number; differing: number };
  matrices: { baselineCount: number; generatedCount: number; matched: number; differing: number };
}

export interface DiffArmLike {
  sha256: string;
  format: string;
}

export interface ParentDiff {
  roundId: string;
  runId: string;
  baseline: DiffArmLike;
  generated: DiffArmLike;
  sections: ParentSectionCounts;
  differingTotal: number;
}

export interface ParentItemLine {
  id: string;
  section: DiffSection;
  line: string;
}

export interface AttributionFiles {
  attributionPath: string;
  t2ManifestPath?: string;
  t2ItemsPath?: string;
}

export interface AttributionRoundEnvelope {
  ok: boolean;
  code: string;
  totals: AttributionTotals;
  t2DifferingTotal: number;
  files: AttributionFiles;
  notice: string;
}
