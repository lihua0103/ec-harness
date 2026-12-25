/** 指标计算：0–1 比例（分母为 0 记 NA 并写入 naReasons）、规模比与整体比例。 */
import type { MetricKey, Metrics, MetricValue, NamingDiagnosis, SectionSummaries } from './types.js';

export interface MetricInputs {
  sections: SectionSummaries;
  formStats: { matchedTotal: number; fullyEqual: number };
  fieldStats: { matchedTotal: number; fullyEqual: number };
  dictionaryStats: { entryIntersection: number; entryUnion: number };
  matrixStats: { cellIntersection: number; cellUnion: number };
  naming: NamingDiagnosis;
  baselineCounts: { forms: number; fields: number };
  generatedCounts: { forms: number; fields: number };
}

const OVERALL_KEYS: readonly MetricKey[] = [
  'folderCoverage',
  'formCoverage',
  'formAttributeConsistency',
  'fieldCoverage',
  'fieldAttributeConsistency',
  'dictionaryCoverage',
  'dictionaryEntryConsistency',
  'matrixConsistency',
];

export function computeMetrics(input: MetricInputs): Metrics {
  const naReasons: Partial<Record<MetricKey, string>> = {};
  const ratio = (key: MetricKey, numerator: number, denominator: number, reason: string): MetricValue => {
    if (denominator === 0) {
      naReasons[key] = reason;
      return 'NA';
    }
    return numerator / denominator;
  };

  const metrics: Record<MetricKey, MetricValue> = {
    folderCoverage: ratio(
      'folderCoverage',
      input.sections.folders.matched,
      input.sections.folders.baselineCount,
      '基线访视数为 0（分母为 0）',
    ),
    formCoverage: ratio(
      'formCoverage',
      input.sections.forms.matched,
      input.sections.forms.baselineCount,
      '基线表单数为 0（分母为 0）',
    ),
    formAttributeConsistency: ratio(
      'formAttributeConsistency',
      input.formStats.fullyEqual,
      input.formStats.matchedTotal,
      '没有任何匹配上的表单（分母为 0）',
    ),
    fieldCoverage: ratio(
      'fieldCoverage',
      input.sections.fields.matched,
      input.sections.fields.baselineCount,
      '基线字段数为 0（分母为 0）',
    ),
    fieldAttributeConsistency: ratio(
      'fieldAttributeConsistency',
      input.fieldStats.fullyEqual,
      input.fieldStats.matchedTotal,
      '没有任何匹配上的字段（分母为 0）',
    ),
    dictionaryCoverage: ratio(
      'dictionaryCoverage',
      input.sections.dictionaries.matched,
      input.sections.dictionaries.baselineCount,
      '基线码表数为 0（分母为 0）',
    ),
    dictionaryEntryConsistency: ratio(
      'dictionaryEntryConsistency',
      input.dictionaryStats.entryIntersection,
      input.dictionaryStats.entryUnion,
      '匹配码表的 codedValue 集合均为空或没有匹配码表（分母为 0）',
    ),
    matrixConsistency: ratio(
      'matrixConsistency',
      input.matrixStats.cellIntersection,
      input.matrixStats.cellUnion,
      '两侧均无访视矩阵格子（分母为 0）',
    ),
    namingConformity: ratio(
      'namingConformity',
      input.naming.passed,
      input.naming.evaluated,
      '没有可评估的命名规范检查项（分母为 0）',
    ),
    formScaleRatio: ratio(
      'formScaleRatio',
      input.generatedCounts.forms,
      input.baselineCounts.forms,
      '基线表单数为 0（分母为 0）',
    ),
    fieldScaleRatio: ratio(
      'fieldScaleRatio',
      input.generatedCounts.fields,
      input.baselineCounts.fields,
      '基线字段数为 0（分母为 0）',
    ),
    overall: 'NA',
  };

  const included = OVERALL_KEYS.map((key) => metrics[key]).filter((value): value is number => typeof value === 'number');
  if (included.length === 0) {
    naReasons.overall = '纳入整体比例的指标全部为 NA';
    metrics.overall = 'NA';
  } else {
    metrics.overall = included.reduce((sum, value) => sum + value, 0) / included.length;
  }

  return { ...metrics, naReasons };
}
