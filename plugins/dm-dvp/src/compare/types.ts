/** 对照引擎共享类型：规则记录、分页对比结果、编码/字段统计与 Other 页对照结果。 */

export const STANDARD_PAGES = ['FieldEditChecks', 'EditChecks', 'ManualReview', 'Dynamic'] as const;
export type StandardPage = (typeof STANDARD_PAGES)[number];

export type SheetGrid = string[][];
export type RowCell = string | number;
export type SheetRows = RowCell[][];

export interface ExtractedRule {
  row: number;
  id: string;
  key: string;
  /** 覆盖键外的等价语义键（如 ManualReview 一行用「、」合并多张表单时，每个表单一键）。 */
  extraKeys?: readonly string[];
  ambiguous: boolean;
  visit: string;
  required: string;
  textPresent: boolean;
  entityKey: string;
  logicKey: string | null;
  page: string;
  ruleType: string;
}

export interface DifferenceItem {
  row: number;
  keyHash: string;
  dimension: string;
}

export interface CoverageCounts {
  baseline: number;
  generated: number;
  covered: number;
  missing: number;
  extra: number;
}

export type DimensionCounts = Record<string, number>;

export interface PageComparison {
  page: string;
  baselineRows: number;
  generatedRows: number;
  matched: number;
  differing: number;
  union: number;
  matchRate: number | null;
  diffRate: number | null;
  structuralCoverageRate: number | null;
  baselineOnly: number;
  generatedOnly: number;
  coverage: CoverageCounts;
  detail: {
    matched: number;
    coverage: CoverageCounts;
    baselineMissing: DifferenceItem[];
    extra: DifferenceItem[];
    dimensions: DimensionCounts;
  };
}

export interface CodingStats {
  pairCount: number;
  cmpCells: number;
  equalCells: number;
  genFill: { nonEmpty: number; total: number };
  baseFill: { nonEmpty: number; total: number };
  genLogicFill: { nonEmpty: number; total: number };
  baseLogicFill: { nonEmpty: number; total: number };
  baseCodeColCount: number;
  genCodeColCount: number;
}

export interface FieldStats {
  baseRows: number;
  genRows: number;
  baseUnique: number;
  covered: number;
  genExtra: number;
  cmpCells: number;
  equalCells: number;
  attrCount: number;
  attrNames: string[];
  keyMode: string;
}

export interface FieldLevelMetrics {
  coverage: number | null;
  extraRate: number | null;
  attrConsistency: number | null;
  scaleRatio: number | null;
}

export interface PageStat {
  page: StandardPage;
  baseSheet: string | null;
  genSheet: string | null;
  baseHeader: string[];
  genHeader: string[];
  cmp: PageComparison;
  statusCount: Record<string, number>;
  baseOffset: number;
  genOffset: number;
  coding: CodingStats;
  fullRows: SheetRows;
  diffRows: SheetRows;
}

export interface OtherStat {
  key: string;
  baseSheet: string | null;
  genSheet: string | null;
  baseRows: number;
  genRows: number;
  matched: number;
  differing: number;
  baseOnlyRows: number;
  genOnlyRows: number;
  union: number;
  fullRows: SheetRows;
  diffRows: SheetRows;
}

export interface PageMetric {
  page: string;
  baselineRows: number;
  generatedRows: number;
  matched: number;
  differing: number;
  baselineOnly: number;
  generatedOnly: number;
  union: number;
  matchRate: number | null;
  diffRate: number | null;
  structuralCoverageRate: number | null;
  coverage: CoverageCounts;
  dimensions: DimensionCounts;
  percentVerdict: string;
  coding: CodingStats;
  statusCount: Record<string, number>;
  baseSheet: string | null;
  genSheet: string | null;
}

export interface OtherMetric {
  key: string;
  baseSheet: string | null;
  genSheet: string | null;
  baseRows: number;
  genRows: number;
  matched: number;
  differing: number;
  baseOnlyRows: number;
  genOnlyRows: number;
  union: number;
  matchRate: number | null;
  diffRate: number | null;
}

export interface OverallMetrics {
  roundId: string;
  runId: string;
  target: number;
  verdict: string;
  percentFail: boolean;
  matchRate: number | null;
  diffRate: number | null;
  structuralCoverageRate: number | null;
  totals: { baseline: number; generated: number; matched: number; union: number };
  coveredAll: number;
  baselineKeysAll: number;
  pagePlanCoverage: number | null;
  ruleScaleRatio: number | null;
  typeDistSimilarity: number | null;
  designCoverage: number | null;
  ruleValidRate: number | null;
  codingConsistency: number | null;
  codingFillGen: number | null;
  codingFillBase: number | null;
  logicFillGen: number | null;
  logicFillBase: number | null;
  overallRatio: number | null;
  overallRatioNote: string;
  fieldLevel: FieldLevelMetrics | null;
  fieldStats: FieldStats | null;
  pages: PageMetric[];
  others: OtherMetric[];
}
