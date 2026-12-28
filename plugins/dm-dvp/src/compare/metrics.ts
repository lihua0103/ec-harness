/** 编码/字段统计与六项整体指标：移植 dvp-full-diff 的 fieldStatsForPage / codingStatsForPage 与
 *  整体统计口径；修正：编码一致率一侧为空另一侧非空计入不一致（两侧都空才跳过）；Other 页行数
 *  统一为去表头后的数据行。 */
import {
  codeColsOf, fieldKeyAlias, fieldOidColOf, formOidColOf, isFieldAttrHeader,
  logicColsOf, norm, normCodeCell, normCodeHeader, normFieldAttr,
} from './normalize.js';
import { fieldReferenceCell, type FieldDictionary } from './rules.js';
import { rowCells } from './workbook.js';
import type { RulePair } from './pairing.js';
import type {
  CodingStats, ExtractedRule, FieldLevelMetrics, FieldStats, OtherMetric, OtherStat,
  OverallMetrics, PageMetric, PageStat, SheetGrid,
} from './types.js';

/** 字段级统计：字段键集合覆盖/额外 + 共有字段布尔属性一致率 + 两侧字段级行数。
 *  两侧都有 FormOID 时键用 FormOID.FieldOID（fieldKeyAlias 忽略分隔符与大小写差异）。 */
export function fieldStatsForPage(baseSub: SheetGrid, genSub: SheetGrid): FieldStats | null {
  const baseHeader = (baseSub[0] ?? []).map((v) => String(v ?? ''));
  const genHeader = (genSub[0] ?? []).map((v) => String(v ?? ''));
  const bField = fieldOidColOf(baseHeader);
  const gField = fieldOidColOf(genHeader);
  if (bField < 0 || gField < 0) return null;
  const bForm = formOidColOf(baseHeader);
  const gForm = formOidColOf(genHeader);
  const useForm = bForm >= 0 && gForm >= 0;
  const collect = (sub: SheetGrid, fCol: number, formCol: number): { keys: Map<string, number>; rows: number } => {
    const keys = new Map<string, number>();
    let rows = 0;
    for (let r = 1; r < sub.length; r++) {
      const cells = sub[r] ?? [];
      const f = normCodeCell(fCol >= 0 ? cells[fCol] : '');
      if (!f) continue;
      rows += 1;
      const form = useForm && formCol >= 0 ? normCodeCell(cells[formCol]) : '';
      const k = useForm && form ? fieldKeyAlias(form, f) : normCodeCell(f);
      if (!keys.has(k)) keys.set(k, r);
    }
    return { keys, rows };
  };
  const base = collect(baseSub, bField, bForm);
  const gen = collect(genSub, gField, gForm);
  const covered = [...base.keys.keys()].filter((k) => gen.keys.has(k)).length;
  const genExtra = [...gen.keys.keys()].filter((k) => !base.keys.has(k)).length;
  const gAttrByName = new Map(genHeader.flatMap((h, i) => (isFieldAttrHeader(h) ? [[normCodeHeader(h), i] as [string, number]] : [])));
  const commonAttrs = baseHeader.flatMap((h, i) => {
    const gi = isFieldAttrHeader(h) ? gAttrByName.get(normCodeHeader(h)) : undefined;
    return gi === undefined ? [] : [[normCodeHeader(h), i, gi] as [string, number, number]];
  });
  let cmpCells = 0;
  let equalCells = 0;
  for (const [k, br] of base.keys) {
    const gr = gen.keys.get(k);
    if (gr === undefined) continue;
    for (const [, bi, gi] of commonAttrs) {
      const bv = normFieldAttr(baseSub[br]?.[bi]);
      const gv = normFieldAttr(genSub[gr]?.[gi]);
      if (bv === '' || gv === '') continue;
      cmpCells += 1;
      if (bv === gv) equalCells += 1;
    }
  }
  return {
    baseRows: base.rows,
    genRows: gen.rows,
    baseUnique: base.keys.size,
    covered,
    genExtra,
    cmpCells,
    equalCells,
    attrCount: commonAttrs.length,
    attrNames: commonAttrs.map(([n]) => n),
    keyMode: useForm ? 'FormOID+FieldOID' : 'FieldOID',
  };
}

/** 单侧填充率取样：rules 行 × cols 列，取归一值/原值非空格数。 */
function fillSample(
  grid: SheetGrid, cols: number[], rules: ExtractedRule[], offset: number, isNonEmpty: (value: string) => boolean,
): { nonEmpty: number; total: number } {
  let nonEmpty = 0;
  for (const rule of rules) {
    const cells = rowCells(grid, rule.row + offset);
    for (const c of cols) if (isNonEmpty(cells[c] ?? '')) nonEmpty += 1;
  }
  return { nonEmpty, total: rules.length * cols.length };
}

/** C 编码统计（逐页）：配对行共同编码列归一值比对 + 两侧编码列/逻辑列填充率。
 *  可比较口径：两侧都空才跳过；一侧为空、另一侧非空计不一致。 */
/** 字段引用类编码列：两侧分别可能是中文标签或 OID，比较前按字段字典统一归一（唯一映射才改写）。 */
const FIELD_REFERENCE_CODE_COLUMNS = new Set(['querytargetedfield', 'relatedfield', 'fieldname']);

export function codingStatsForPage(
  baseGrid: SheetGrid, genGrid: SheetGrid, baseHeader: string[], genHeader: string[],
  baseRules: ExtractedRule[], genRules: ExtractedRule[], pairs: RulePair[], baseOffset: number, genOffset: number,
  dict?: FieldDictionary,
): CodingStats {
  const baseCols = codeColsOf(baseHeader);
  const genCols = codeColsOf(genHeader);
  const genColByName = new Map(genCols.map((j) => [normCodeHeader(genHeader[j]), j]));
  const commonCols = baseCols.flatMap((i) => {
    const j = genColByName.get(normCodeHeader(baseHeader[i]));
    return j === undefined ? [] : [[i, j] as [number, number]];
  });
  const formCol = baseHeader.findIndex((h) => /^(Form Name|表单|CRF Page|CRF Page\/Domain|Domain)/i.test(norm(h)));
  let cmpCells = 0;
  let equalCells = 0;
  for (const pair of pairs) {
    const bCells = rowCells(baseGrid, pair.b.row + baseOffset);
    const gCells = rowCells(genGrid, pair.g.row + genOffset);
    const formHint = formCol >= 0 ? norm(bCells[formCol]) : '';
    for (const [i, j] of commonCols) {
      const name = normCodeHeader(baseHeader[i]);
      const fieldRef = FIELD_REFERENCE_CODE_COLUMNS.has(name);
      const bv = fieldRef && dict ? fieldReferenceCell(bCells[i], dict, formHint) : normCodeCell(bCells[i]);
      const gv = fieldRef && dict ? fieldReferenceCell(gCells[j], dict, formHint) : normCodeCell(gCells[j]);
      if (bv === '' && gv === '') continue;
      cmpCells += 1;
      if (bv === gv) equalCells += 1;
    }
  }
  return {
    pairCount: pairs.length,
    cmpCells,
    equalCells,
    genFill: fillSample(genGrid, genCols, genRules, genOffset, (v) => normCodeCell(v) !== ''),
    baseFill: fillSample(baseGrid, baseCols, baseRules, baseOffset, (v) => normCodeCell(v) !== ''),
    genLogicFill: fillSample(genGrid, logicColsOf(genHeader), genRules, genOffset, (v) => String(v ?? '').trim() !== ''),
    baseLogicFill: fillSample(baseGrid, logicColsOf(baseHeader), baseRules, baseOffset, (v) => String(v ?? '').trim() !== ''),
    baseCodeColCount: baseCols.length,
    genCodeColCount: genCols.length,
  };
}

export interface MetricsInput {
  roundId: string;
  runId: string;
  target: number;
  pageStats: PageStat[];
  otherStats: OtherStat[];
  fieldStats: FieldStats | null;
}

/** 整体统计：A 整体规划 / B 设计 / C 编码 / D 整体比例 / E 字段级处理。 */
export function computeMetrics({ roundId, runId, target, pageStats, otherStats, fieldStats }: MetricsInput): OverallMetrics {
  const totals = pageStats.reduce(
    (acc, s) => ({
      baseline: acc.baseline + s.cmp.baselineRows,
      generated: acc.generated + s.cmp.generatedRows,
      matched: acc.matched + s.cmp.matched,
      union: acc.union + s.cmp.union,
    }),
    { baseline: 0, generated: 0, matched: 0, union: 0 },
  );
  const matchRate = totals.union > 0 ? totals.matched / totals.union : null;
  const diffRate = matchRate === null ? null : 1 - matchRate;
  const coveredAll = pageStats.reduce((acc, s) => acc + s.cmp.coverage.covered, 0);
  const baselineKeysAll = pageStats.reduce((acc, s) => acc + s.cmp.coverage.baseline, 0);
  const structuralCoverageRate = baselineKeysAll > 0 ? coveredAll / baselineKeysAll : null;

  const pages: PageMetric[] = pageStats.map((s) => ({
    page: s.page,
    baselineRows: s.cmp.baselineRows,
    generatedRows: s.cmp.generatedRows,
    matched: s.cmp.matched,
    differing: s.cmp.differing,
    baselineOnly: s.cmp.baselineOnly,
    generatedOnly: s.cmp.generatedOnly,
    union: s.cmp.union,
    matchRate: s.cmp.matchRate,
    diffRate: s.cmp.diffRate,
    structuralCoverageRate: s.cmp.structuralCoverageRate,
    coverage: s.cmp.coverage,
    dimensions: s.cmp.detail.dimensions,
    percentVerdict: s.cmp.matchRate === null ? 'NA' : s.cmp.matchRate >= target ? 'PASS' : 'FAIL',
    coding: s.coding,
    statusCount: s.statusCount,
    baseSheet: s.baseSheet,
    genSheet: s.genSheet,
  }));
  const others: OtherMetric[] = otherStats.map((o) => {
    const otherMatch = o.union > 0 ? o.matched / o.union : null;
    return {
      key: o.key,
      baseSheet: o.baseSheet,
      genSheet: o.genSheet,
      baseRows: o.baseRows,
      genRows: o.genRows,
      matched: o.matched,
      differing: o.differing,
      baseOnlyRows: o.baseOnlyRows,
      genOnlyRows: o.genOnlyRows,
      union: o.union,
      matchRate: otherMatch,
      diffRate: otherMatch === null ? null : 1 - otherMatch,
    };
  });

  const codingTotals = pageStats.reduce((acc, s) => {
    acc.cmpCells += s.coding.cmpCells;
    acc.equalCells += s.coding.equalCells;
    for (const key of ['genFill', 'baseFill', 'genLogicFill', 'baseLogicFill'] as const) {
      acc[key].nonEmpty += s.coding[key].nonEmpty;
      acc[key].total += s.coding[key].total;
    }
    return acc;
  }, {
    cmpCells: 0,
    equalCells: 0,
    genFill: { nonEmpty: 0, total: 0 },
    baseFill: { nonEmpty: 0, total: 0 },
    genLogicFill: { nonEmpty: 0, total: 0 },
    baseLogicFill: { nonEmpty: 0, total: 0 },
  });

  // A 整体规划：标准页计规则行数，Other 页统一计去表头后的数据行数。
  const planPages = [
    ...pageStats.filter((s) => s.cmp.baselineRows > 0).map((s) => ({ base: s.cmp.baselineRows, gen: s.cmp.generatedRows })),
    ...otherStats.filter((o) => o.baseRows > 0).map((o) => ({ base: o.baseRows, gen: o.genRows })),
  ];
  const pagePlanCoverage = planPages.length > 0 ? planPages.filter((p) => p.gen > 0).length / planPages.length : null;
  const ruleScaleRatio = totals.baseline > 0 ? totals.generated / totals.baseline : null;

  // 类型分布相似度：标准页计规则行数，Other 页计去表头后的数据行数。
  const typeShares = [
    ...pageStats.map((s) => ({ base: s.cmp.baselineRows, gen: s.cmp.generatedRows })),
    ...otherStats.map((o) => ({ base: o.baseRows, gen: o.genRows })),
  ];
  const typeBaseTotal = typeShares.reduce((a, p) => a + p.base, 0);
  const typeGenTotal = typeShares.reduce((a, p) => a + p.gen, 0);
  const typeDistSimilarity = typeBaseTotal === 0 && typeGenTotal === 0 ? null
    : 1 - 0.5 * typeShares.reduce((a, p) => a
      + Math.abs((typeBaseTotal > 0 ? p.base / typeBaseTotal : 0) - (typeGenTotal > 0 ? p.gen / typeGenTotal : 0)), 0);

  const designCoverage = structuralCoverageRate;
  const ruleValidRate = totals.generated > 0 ? coveredAll / totals.generated : null;
  const codingConsistency = codingTotals.cmpCells > 0 ? codingTotals.equalCells / codingTotals.cmpCells : null;
  const codingFillGen = codingTotals.genFill.total > 0 ? codingTotals.genFill.nonEmpty / codingTotals.genFill.total : null;
  const codingFillBase = codingTotals.baseFill.total > 0 ? codingTotals.baseFill.nonEmpty / codingTotals.baseFill.total : null;
  const logicFillGen = codingTotals.genLogicFill.total > 0 ? codingTotals.genLogicFill.nonEmpty / codingTotals.genLogicFill.total : null;
  const logicFillBase = codingTotals.baseLogicFill.total > 0 ? codingTotals.baseLogicFill.nonEmpty / codingTotals.baseLogicFill.total : null;

  const ratioParts: Array<[string, number | null]> = [
    ['设计覆盖率', designCoverage],
    ['规则有效率', ruleValidRate],
    ['编码字段一致率', codingConsistency],
    ['编码字段填充率(生成侧)', codingFillGen],
    ['类型分布相似度', typeDistSimilarity],
  ];
  const ratioValid = ratioParts.filter(([, v]) => v !== null) as Array<[string, number]>;
  const overallRatio = ratioValid.length > 0 ? ratioValid.reduce((a, [, v]) => a + v, 0) / ratioValid.length : null;
  const overallRatioNote = `参与平均 ${ratioValid.length}/${ratioParts.length} 项`
    + (ratioValid.length < ratioParts.length ? `；NA 未参与：${ratioParts.filter(([, v]) => v === null).map(([n]) => n).join('、')}` : '');

  const fieldLevel: FieldLevelMetrics | null = fieldStats === null ? null : {
    coverage: fieldStats.baseUnique > 0 ? fieldStats.covered / fieldStats.baseUnique : null,
    extraRate: fieldStats.baseUnique > 0 ? fieldStats.genExtra / fieldStats.baseUnique : null,
    attrConsistency: fieldStats.cmpCells > 0 ? fieldStats.equalCells / fieldStats.cmpCells : null,
    scaleRatio: fieldStats.baseRows > 0 ? fieldStats.genRows / fieldStats.baseRows : null,
  };

  const verdict = matchRate === null ? 'NA' : matchRate >= target ? 'PASS' : 'FAIL';
  const percentFail = matchRate === null || matchRate < target || pages.some((p) => p.percentVerdict === 'FAIL');

  return {
    roundId,
    runId,
    target,
    verdict,
    percentFail,
    matchRate,
    diffRate,
    structuralCoverageRate,
    totals,
    coveredAll,
    baselineKeysAll,
    pagePlanCoverage,
    ruleScaleRatio,
    typeDistSimilarity,
    designCoverage,
    ruleValidRate,
    codingConsistency,
    codingFillGen,
    codingFillBase,
    logicFillGen,
    logicFillBase,
    overallRatio,
    overallRatioNote,
    fieldLevel,
    fieldStats,
    pages,
    others,
  };
}
