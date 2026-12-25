/** Other 页对照：按行键（该行前 3 个非空单元格归一后拼接）对齐，允许中间插行；
 *  行数口径统一为去表头后的数据行（首行表头单独对照，不计入数据行匹配/差异计数）。 */
import { norm, normCodeCell } from './normalize.js';
import { rowCells } from './workbook.js';
import type { OtherStat, SheetGrid, SheetRows } from './types.js';

/** 行键：取该行前 3 个非空单元格归一值拼接。 */
export function rowKeyFor(cells: unknown[]): string {
  const parts: string[] = [];
  for (const value of cells) {
    const text = String(value ?? '').trim();
    if (!text) continue;
    parts.push(normCodeCell(text));
    if (parts.length === 3) break;
  }
  return parts.join('|');
}

interface OtherRow {
  rowNo: number;
  cells: string[];
  key: string;
}

function collectDataRows(grid: SheetGrid): OtherRow[] {
  const rows: OtherRow[] = [];
  for (let i = 1; i < grid.length; i++) {
    const cells = rowCells(grid, i + 1);
    if (!cells.some((v) => String(v ?? '').trim() !== '')) continue;
    rows.push({ rowNo: i + 1, cells, key: rowKeyFor(cells) });
  }
  return rows;
}

function cellDiffs(baseCells: string[], genCells: string[]): Array<{ col: number; base: string; gen: string }> {
  const diffs: Array<{ col: number; base: string; gen: string }> = [];
  const len = Math.max(baseCells.length, genCells.length);
  for (let c = 0; c < len; c++) {
    const bv = baseCells[c] ?? '';
    const gv = genCells[c] ?? '';
    if (norm(bv) !== norm(gv)) diffs.push({ col: c + 1, base: bv, gen: gv });
  }
  return diffs;
}

export type OtherAlignment = Omit<OtherStat, 'key' | 'baseSheet' | 'genSheet'>;

export function alignOtherSheet(baseGrid: SheetGrid, genGrid: SheetGrid): OtherAlignment {
  const fullRows: SheetRows = [['状态', '基线行号', '生成行号', '基线行(JSON数组)', '生成行(JSON数组)', '差异列(JSON)']];
  const diffRows: SheetRows = [['状态', '基线行号', '生成行号', '键摘要', '列/位置', '基线值', '生成值']];

  const headerBase = baseGrid.length ? rowCells(baseGrid, 1) : [];
  const headerGen = genGrid.length ? rowCells(genGrid, 1) : [];
  if (baseGrid.length || genGrid.length) {
    const headerDiffs = cellDiffs(headerBase, headerGen);
    const headerStatus = headerDiffs.length ? '表头不同' : '精确匹配';
    fullRows.push([
      headerStatus, baseGrid.length ? 1 : '', genGrid.length ? 1 : '',
      JSON.stringify(headerBase), JSON.stringify(headerGen),
      JSON.stringify(headerDiffs.map((d) => `列#${d.col}`)),
    ]);
    for (const diff of headerDiffs) {
      diffRows.push(['表头不同', 1, 1, '表头', `列#${diff.col}`, diff.base, diff.gen]);
    }
  }

  const baseRows = collectDataRows(baseGrid);
  const genRows = collectDataRows(genGrid);
  const genQueues = new Map<string, number[]>();
  genRows.forEach((row, idx) => {
    const queue = genQueues.get(row.key) ?? [];
    queue.push(idx);
    genQueues.set(row.key, queue);
  });
  const usedGen = new Set<number>();
  const pairs: Array<{ b: OtherRow; g: OtherRow }> = [];
  const baseOnly: OtherRow[] = [];
  for (const row of baseRows) {
    const queue = genQueues.get(row.key);
    const gi = queue && queue.length ? queue.shift() : undefined;
    if (gi !== undefined) {
      usedGen.add(gi);
      pairs.push({ b: row, g: genRows[gi] as OtherRow });
    } else {
      baseOnly.push(row);
    }
  }
  const genOnly = genRows.filter((_, idx) => !usedGen.has(idx));

  let matched = 0;
  let contentDiff = 0;
  for (const pair of pairs) {
    const diffs = cellDiffs(pair.b.cells, pair.g.cells);
    if (!diffs.length) {
      matched += 1;
      fullRows.push(['精确匹配', pair.b.rowNo, pair.g.rowNo, JSON.stringify(pair.b.cells), JSON.stringify(pair.g.cells), '[]']);
      continue;
    }
    contentDiff += 1;
    fullRows.push([
      '内容异', pair.b.rowNo, pair.g.rowNo, JSON.stringify(pair.b.cells), JSON.stringify(pair.g.cells),
      JSON.stringify(diffs.map((d) => `列#${d.col}`)),
    ]);
    for (const diff of diffs) {
      diffRows.push(['内容异', pair.b.rowNo, pair.g.rowNo, `行${pair.b.rowNo}`, `列#${diff.col}`, diff.base, diff.gen]);
    }
  }
  for (const row of baseOnly) {
    const json = JSON.stringify(row.cells);
    fullRows.push(['仅基线', row.rowNo, '', json, '', '["仅基线整行"]']);
    diffRows.push(['仅基线', row.rowNo, '', '整行', '整行', json, '']);
  }
  for (const row of genOnly) {
    const json = JSON.stringify(row.cells);
    fullRows.push(['仅生成', '', row.rowNo, '', json, '["仅生成整行"]']);
    diffRows.push(['仅生成', '', row.rowNo, '整行', '整行', '', json]);
  }

  const baseOnlyRows = baseOnly.length;
  const genOnlyRows = genOnly.length;
  const differing = contentDiff + baseOnlyRows + genOnlyRows;
  return {
    baseRows: baseRows.length,
    genRows: genRows.length,
    matched,
    differing,
    baseOnlyRows,
    genOnlyRows,
    union: matched + differing,
    fullRows,
    diffRows,
  };
}

export function compareOtherSheet(
  key: string, baseSheet: string | null, genSheet: string | null, baseGrid: SheetGrid, genGrid: SheetGrid,
): OtherStat {
  return { key, baseSheet, genSheet, ...alignOtherSheet(baseGrid, genGrid) };
}
