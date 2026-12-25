/** AI 库设计 vs 人工 ALS 对照引擎：共享类型与稳定键名。 */
import type { AlsFormat } from '../../model/als-design.js';

export type DiffSection = 'folders' | 'forms' | 'fields' | 'dictionaries' | 'matrices';

export interface DiffItem {
  id: string;
  section: DiffSection;
  key: string;
  dimension: string;
  baseline?: unknown;
  generated?: unknown;
}

export interface SectionSummary {
  baselineCount: number;
  generatedCount: number;
  matched: number;
  differing: number;
}

export type SectionSummaries = Record<DiffSection, SectionSummary>;

export type AttributionKey = 't1' | 't2' | 't3' | 'templateDrift' | 'pluginDefect' | 'unclassified';
export type Attribution = Record<AttributionKey, number>;

export interface DiffArm {
  sha256: string;
  format: AlsFormat;
}

export interface DiffManifest {
  schemaVersion: 1;
  kind: 'edc-build-round-diff';
  roundId: string;
  runId: string;
  baseline: DiffArm;
  generated: DiffArm;
  sections: SectionSummaries;
  differingTotal: number;
  attribution: Attribution;
}

export type MetricValue = number | 'NA';

export type MetricKey =
  | 'folderCoverage'
  | 'formCoverage'
  | 'formAttributeConsistency'
  | 'fieldCoverage'
  | 'fieldAttributeConsistency'
  | 'dictionaryCoverage'
  | 'dictionaryEntryConsistency'
  | 'matrixConsistency'
  | 'namingConformity'
  | 'formScaleRatio'
  | 'fieldScaleRatio'
  | 'overall';

export type Metrics = Record<MetricKey, MetricValue> & {
  /** 分母为 0 记 NA 时的说明（键为指标名）。 */
  naReasons: Partial<Record<MetricKey, string>>;
};

export interface NamingViolation {
  target: string;
  value: string;
  reason: string;
}

export interface NamingRuleResult {
  rule: string;
  label: string;
  skipped: boolean;
  total: number;
  failed: number;
  passed: boolean;
  violations: NamingViolation[];
}

export interface NamingDiagnosis {
  rules: NamingRuleResult[];
  evaluated: number;
  passed: number;
  conformity: MetricValue;
}

export interface AttributionItem {
  id: string;
  section: DiffSection;
  key: string;
  dimension: string;
  class: 'unclassified';
  reason: string;
}

export interface AttributionTemplate {
  roundId: string;
  runId: string;
  differingTotal: number;
  items: AttributionItem[];
}

export interface AlsDiffRoundInput {
  roundId: string;
  runId: string;
  baseline: Uint8Array;
  generated: Uint8Array;
  outDir: string;
  project?: string;
  draftName?: string;
  baselineFileName?: string;
  generatedFileName?: string;
}

export interface AlsDiffFiles {
  manifestPath: string;
  itemsPath: string;
  attributionTemplatePath: string;
  excelPath: string;
}

export interface AlsDiffRoundResult {
  manifest: DiffManifest;
  metrics: Metrics;
  files: AlsDiffFiles;
}
