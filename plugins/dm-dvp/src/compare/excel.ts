/** 完整对照差异 Excel：sheet 结构与 dvp-full-diff 一致（汇总/分页汇总/整体统计/表头对照/
 *  全量_* / 差异明细_* / 原始表清单）。 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import { cellValue, gridCols, sanitizeSheetName, writeMinimalXlsx } from './workbook.js';
import { normCol, resolveSheetPage } from './normalize.js';
import { STANDARD_PAGES } from './types.js';
import type { OtherStat, OverallMetrics, PageStat, SheetGrid, SheetRows } from './types.js';

export interface ComparisonExcelInput {
  projectName?: string;
  roundId: string;
  baselinePath: string;
  generatedPath: string;
  baselineSha256: string;
  generatedSha256: string;
  baseGrids: Map<string, SheetGrid>;
  genGrids: Map<string, SheetGrid>;
  pageStats: PageStat[];
  otherStats: OtherStat[];
  metrics: OverallMetrics;
}

const pct = (v: number | null | undefined): string => (v === null || v === undefined ? 'NA' : `${(v * 100).toFixed(2)}%`);
const scaleText = (v: number | null | undefined): string => (v === null || v === undefined ? 'NA' : v.toFixed(2));
const jsonText = (v: unknown): string => JSON.stringify(v);

function fieldLevelKv(input: ComparisonExcelInput): Record<string, string> {
  const level = input.metrics.fieldLevel;
  return {
    '整体统计-字段级覆盖率': level === null ? 'NA' : pct(level.coverage),
    '整体统计-字段级额外率': level === null ? 'NA' : pct(level.extraRate),
    '整体统计-字段级属性一致率': level === null ? 'NA' : pct(level.attrConsistency),
    '整体统计-字段级规模比': level === null ? 'NA' : scaleText(level.scaleRatio),
  };
}

function buildSummaryRows(input: ComparisonExcelInput): SheetRows {
  const { metrics, pageStats, otherStats } = input;
  const overallKv: Record<string, string> = {
    '整体统计-页规划覆盖率': pct(metrics.pagePlanCoverage),
    '整体统计-规则规模比': scaleText(metrics.ruleScaleRatio),
    '整体统计-类型分布相似度': pct(metrics.typeDistSimilarity),
    '整体统计-设计覆盖率': pct(metrics.designCoverage),
    '整体统计-规则有效率': pct(metrics.ruleValidRate),
    '整体统计-编码字段一致率': pct(metrics.codingConsistency),
    '整体统计-编码字段填充率': pct(metrics.codingFillGen),
    '整体统计-整体比例': pct(metrics.overallRatio),
    ...fieldLevelKv(input),
  };
  const otherText = otherStats.length
    ? otherStats.map((o) => `${o.key}(${o.baseRows}行基线/${o.genRows}行生成)`).join(' | ')
    : '无';
  return [
    ['指标', '值'],
    ['项目', input.projectName ?? ''],
    ['轮次', input.roundId],
    ['基线文件名', resolvePath(input.baselinePath)],
    ['基线sha256', input.baselineSha256],
    ['生成文件名', resolvePath(input.generatedPath)],
    ['生成sha256', input.generatedSha256],
    ['基线总行数(四页规则行)', metrics.totals.baseline],
    ['生成总行数(四页规则行)', metrics.totals.generated],
    ['总体匹配', metrics.totals.matched],
    ['并集', metrics.totals.union],
    ['匹配率', pct(metrics.matchRate)],
    ['差异率', metrics.matchRate === null ? 'NA' : pct(1 - metrics.matchRate)],
    ['结构覆盖率', pct(metrics.structuralCoverageRate)],
    ...Object.entries(overallKv),
    ['结论', metrics.verdict],
    ['结论口径', `匹配率阈值${pct(metrics.target)}沿用轮末比对器；差异逐条见「差异明细_*」sheet；整体指标口径见「整体统计」sheet`],
    ['非标准页(Other)', otherText],
    [],
    ['页', '基线行数', '生成行数', '匹配', '差异', '基线独有', '生成独有', '并集', '匹配率', '差异率', '结构覆盖率'],
    ...pageStats.map((s) => [
      s.page, s.cmp.baselineRows, s.cmp.generatedRows, s.cmp.matched, s.cmp.differing,
      s.cmp.baselineOnly, s.cmp.generatedOnly, s.cmp.union,
      pct(s.cmp.matchRate), pct(s.cmp.diffRate), pct(s.cmp.structuralCoverageRate),
    ]),
  ];
}

function buildPageSummaryRows(input: ComparisonExcelInput): SheetRows {
  const rows: SheetRows = [[
    '页', '基线sheet名', '生成sheet名', '基线行数', '生成行数', '匹配', '差异', '基线独有', '生成独有',
    '并集', '匹配率', '差异率', '结构覆盖率', '缺失键数', '多余键数', '维度分布JSON', '备注',
  ]];
  for (const s of input.pageStats) {
    const note: string[] = [];
    if (!s.baseSheet) note.push('基线缺页');
    if (!s.genSheet) note.push('生成缺页');
    if (s.baseOffset > 0) note.push(`基线表头位于第${s.baseOffset + 1}行(前有说明行)`);
    if (s.genOffset > 0) note.push(`生成表头位于第${s.genOffset + 1}行(前有说明行)`);
    if (s.baseSheet && s.genSheet) {
      if (s.baseHeader.length !== s.genHeader.length) note.push(`表头列数不同(基线${s.baseHeader.length}/生成${s.genHeader.length})，疑生成列错位`);
      else if (s.baseHeader.map(normCol).join('|') !== s.genHeader.map(normCol).join('|')) note.push('表头名不同');
    }
    if (!note.length) note.push('结构一致');
    rows.push([
      s.page, s.baseSheet ?? '(缺)', s.genSheet ?? '(缺)',
      s.cmp.baselineRows, s.cmp.generatedRows, s.cmp.matched, s.cmp.differing,
      s.cmp.baselineOnly, s.cmp.generatedOnly, s.cmp.union,
      pct(s.cmp.matchRate), pct(s.cmp.diffRate), pct(s.cmp.structuralCoverageRate),
      s.cmp.coverage.missing, s.cmp.coverage.extra,
      jsonText(s.cmp.detail.dimensions),
      note.join(';'),
    ]);
  }
  for (const o of input.otherStats) {
    const match = o.union > 0 ? o.matched / o.union : null;
    rows.push([
      o.key, o.baseSheet ?? '(缺)', o.genSheet ?? '(缺)',
      o.baseRows, o.genRows, o.matched, o.differing,
      o.baseOnlyRows, o.genOnlyRows, o.union,
      pct(match), pct(match === null ? null : 1 - match), pct(null),
      '', '', '', '非标准页(Other)：按键行对齐，不计入匹配率口径',
    ]);
  }
  return rows;
}

function buildOverallRows(input: ComparisonExcelInput): SheetRows {
  const { metrics, pageStats } = input;
  const fieldStats = metrics.fieldStats;
  const fieldLevel = metrics.fieldLevel;
  const fieldNoteBase = fieldStats === null ? '无法识别字段键列(FieldOID/ItemOID)，整块记NA'
    : `字段键=${fieldStats.keyMode}；基线唯一键${fieldStats.baseUnique}个/覆盖${fieldStats.covered}/生成多出${fieldStats.genExtra}；字段级行数 基线${fieldStats.baseRows}/生成${fieldStats.genRows}`;
  const rows: SheetRows = [
    ['指标', '口径', '值', '说明'],
    ['页规划覆盖率', '基线规则行数>0 的页（标准四页+Other页）中，生成规则行数>0 的页数占比',
      pct(metrics.pagePlanCoverage), '标准页计规则行数；Other 页计去表头后的数据行数'],
    ['规则规模比', '生成总规则行数 / 基线总规则行数（标准四页）', scaleText(metrics.ruleScaleRatio), '数值保留2位；基线0行记NA'],
    ['类型分布相似度', '1 − 0.5×Σ_p|share_gen(p) − share_base(p)|', pct(metrics.typeDistSimilarity),
      'p=所有出现过的页（标准页+Other页）；share=该页行数/该侧总行数；标准页计规则行数、Other页计去表头后的数据行数；两侧均无行记NA'],
    ['设计覆盖率', 'Σ_标准页 covered / Σ_标准页 baseline', pct(metrics.designCoverage), '键集合覆盖加权，非页均值；标准页基线键总数为0记NA'],
    ['规则有效率', 'Σ_标准页 covered / Σ_标准页 generated', pct(metrics.ruleValidRate), '覆盖键占生成键比例；生成键总数为0记NA'],
    ['编码字段一致率', '配对行(exact/key/entity全用，逐页合计)在共同编码列上归一值相等格数 / 可比较总格数',
      pct(metrics.codingConsistency), '表头归一(全角转半角/去空白下划线连字符斜杠/去括号内容/is·query前缀/mandatory→required)；'
      + '排除自由文本·逻辑列(text/message/description/comment/logic/condition/依据/说明/备注/报告等)与纯标签列(pretext/formname等)；'
      + '布尔词归一，其余trim+小写+全角归一；可比较=两侧不同时为空（两侧都空跳过，一侧为空计不一致）；无可比较格记NA'],
    ['编码字段填充率(生成侧)', '生成侧所有规则行 × 生成侧编码列的非空格率', pct(metrics.codingFillGen), '生成行×编码列；无编码列记NA'],
    ['编码字段填充率(基线侧)', '基线侧所有规则行 × 基线侧编码列的非空格率', pct(metrics.codingFillBase), '同上口径的基线侧'],
    ['逻辑列填充率(生成侧)', '生成侧规则行 × logic/condition 列非空率', pct(metrics.logicFillGen), '只衡量逻辑编码是否填写，不比较中文伪码与 fire-when 文本'],
    ['逻辑列填充率(基线侧)', '基线侧规则行 × logic/condition 列非空率', pct(metrics.logicFillBase), '同上口径的基线侧'],
    ['整体比例', '等权平均(设计覆盖率, 规则有效率, 编码字段一致率, 编码字段填充率(生成侧), 类型分布相似度)',
      pct(metrics.overallRatio), `任一NA的项不参与平均并标注；${metrics.overallRatioNote}`],
    ['字段级覆盖率', 'FieldEditChecks 页：基线字段键被生成字段键覆盖数 / 基线唯一字段键数',
      fieldLevel === null ? 'NA' : pct(fieldLevel.coverage), fieldNoteBase],
    ['字段级额外率', '生成多出字段键数 / 基线唯一字段键数',
      fieldLevel === null ? 'NA' : pct(fieldLevel.extraRate), `${fieldNoteBase}；基线0键记NA`],
    ['字段级属性一致率', '两侧共有字段的布尔属性（必填Required/IsRequired、Log/IsLog、未来日期*Future*、不合规异常*Conform*，表头归一同名对齐）归一值相等格数 / 可比较总格数',
      fieldLevel === null ? 'NA' : pct(fieldLevel.attrConsistency),
      `${fieldNoteBase}；可比属性${fieldStats?.attrCount ?? 0}个(${(fieldStats?.attrNames ?? []).join('/') || '无'})；`
      + '布尔归一 Y/YES/TRUE/1/是→true、N/NO/FALSE/0/否→false、空→空(空格不可比较)；无法识别属性列或无可比较格记NA'],
    ['字段级规模比', '生成字段级行数 / 基线字段级行数（FieldEditChecks 页含字段键的数据行）',
      fieldLevel === null ? 'NA' : scaleText(fieldLevel.scaleRatio), `${fieldNoteBase}；基线0行记NA`],
    [],
    ['页', '配对行数', '可比较格数', '一致格数', '编码字段一致率', '基线编码列数', '生成编码列数',
      '编码字段填充率(基线)', '编码字段填充率(生成)', '逻辑列填充率(基线)', '逻辑列填充率(生成)'],
    ...pageStats.map((s) => {
      const c = s.coding;
      return [
        s.page, c.pairCount, c.cmpCells, c.equalCells, pct(c.cmpCells > 0 ? c.equalCells / c.cmpCells : null),
        c.baseCodeColCount, c.genCodeColCount,
        pct(c.baseFill.total > 0 ? c.baseFill.nonEmpty / c.baseFill.total : null),
        pct(c.genFill.total > 0 ? c.genFill.nonEmpty / c.genFill.total : null),
        pct(c.baseLogicFill.total > 0 ? c.baseLogicFill.nonEmpty / c.baseLogicFill.total : null),
        pct(c.genLogicFill.total > 0 ? c.genLogicFill.nonEmpty / c.genLogicFill.total : null),
      ];
    }),
  ];
  return rows;
}

function buildHeaderRows(input: ComparisonExcelInput): SheetRows {
  const rows: SheetRows = [['页', '基线sheet', '基线列数', '基线表头(JSON)', '生成sheet', '生成列数', '生成表头(JSON)', '表头一致']];
  for (const s of input.pageStats) {
    const same = Boolean(s.baseSheet && s.genSheet)
      && s.baseHeader.map(normCol).join('|') === s.genHeader.map(normCol).join('|');
    rows.push([
      s.page, s.baseSheet ?? '(缺)', s.baseHeader.length, jsonText(s.baseHeader),
      s.genSheet ?? '(缺)', s.genHeader.length, jsonText(s.genHeader), same ? '是' : '否',
    ]);
  }
  rows.push([]);
  rows.push(['未匹配页sheet名', '来源', '行数(含表头)']);
  for (const [source, grids] of [['基线', input.baseGrids], ['生成', input.genGrids]] as const) {
    for (const [name, grid] of grids) {
      if (resolveSheetPage(name) === null) rows.push([name, source, grid.length]);
    }
  }
  return rows;
}

function buildInventoryRows(input: ComparisonExcelInput): SheetRows {
  const rows: SheetRows = [['来源', 'sheet名', '行数(含表头)', '列数', '首行前10列摘要(JSON)']];
  for (const [source, grids] of [['基线', input.baseGrids], ['生成', input.genGrids]] as const) {
    for (const [name, grid] of grids) {
      rows.push([
        source, name, grid.length, gridCols(grid),
        jsonText((grid[0] ?? []).slice(0, 10).map((v) => String(v ?? ''))),
      ]);
    }
  }
  return rows;
}

export interface BuiltSheet {
  name: string;
  rows: SheetRows;
}

export function buildComparisonSheets(input: ComparisonExcelInput): BuiltSheet[] {
  const pageMap = new Map(input.pageStats.map((stat) => [stat.page, stat]));
  return [
    { name: '汇总', rows: buildSummaryRows(input) },
    { name: '分页汇总', rows: buildPageSummaryRows(input) },
    { name: '整体统计', rows: buildOverallRows(input) },
    { name: '表头对照', rows: buildHeaderRows(input) },
    ...STANDARD_PAGES.flatMap((page) => {
      const stat = pageMap.get(page);
      return [
        { name: `全量_${page}`, rows: stat?.fullRows ?? [] },
        { name: `差异明细_${page}`, rows: stat?.diffRows ?? [] },
      ];
    }),
    ...input.otherStats.flatMap((other) => [
      { name: sanitizeSheetName(`全量_${other.key}`), rows: other.fullRows },
      { name: sanitizeSheetName(`差异明细_${other.key}`), rows: other.diffRows },
    ]),
    { name: '原始表清单', rows: buildInventoryRows(input) },
  ];
}

export function writeComparisonExcel(filePath: string, input: ComparisonExcelInput): { path: string; bytes: number; sheets: Array<{ name: string; rows: number }> } {
  const sheets = buildComparisonSheets(input);
  const outAbs = resolvePath(filePath);
  mkdirSync(dirname(outAbs), { recursive: true });
  const outBytes = writeMinimalXlsx(sheets.map((sheet) => ({
    name: sheet.name,
    rows: sheet.rows.map((row) => row.map(cellValue)),
  })));
  writeFileSync(outAbs, outBytes);
  return { path: outAbs, bytes: outBytes.length, sheets: sheets.map((sheet) => ({ name: sheet.name, rows: sheet.rows.length })) };
}
