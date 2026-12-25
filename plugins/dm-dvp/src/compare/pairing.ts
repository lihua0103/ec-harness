/** 规则配对与逐列对照：移植 dvp-full-diff 的 pairRules / alignColumns / diffOfPair，
 *  entity 级配对仅限同规则类型（同页且 Query Type / Dynamic Type 一致），配不上的记为 ambiguous。 */
import { norm, normCol } from './normalize.js';
import { rowCells } from './workbook.js';
import type { ExtractedRule, SheetGrid } from './types.js';

export type PairTier = 'exact' | 'key' | 'entity';

export interface RulePair {
  b: ExtractedRule;
  g: ExtractedRule;
  tier: PairTier;
}

export interface PairResult {
  pairs: RulePair[];
  baseOnly: ExtractedRule[];
  genOnly: ExtractedRule[];
}

const exactKeyOf = (rule: ExtractedRule): string =>
  JSON.stringify([rule.key, rule.textPresent, rule.logicKey, rule.visit, rule.required]);

const ruleTypeOf = (rule: ExtractedRule): string => {
  const candidate = rule as ExtractedRule & { type?: string };
  return String(candidate.ruleType ?? candidate.type ?? '');
};

const scopeKeyOf = (rule: ExtractedRule, page?: string): string =>
  JSON.stringify([rule.page ?? page ?? '', ruleTypeOf(rule)]);

const markUnpaired = (rule: ExtractedRule): ExtractedRule => ({ ...rule, ambiguous: true });

/** 规则配对：① 精确键(同 comparePage) ② 同 key（键同内容异）③ 同 entityKey 且同规则类型；余下仅单侧。 */
export function pairRules(baseRules: ExtractedRule[], genRules: ExtractedRule[], page?: string): PairResult {
  const usedGen = new Set<number>();
  const pairs: RulePair[] = [];
  const byExact = new Map<string, number[]>();
  genRules.forEach((rule, i) => {
    if (rule.ambiguous) return;
    const k = exactKeyOf(rule);
    const list = byExact.get(k) ?? [];
    list.push(i);
    byExact.set(k, list);
  });
  const leftExact: ExtractedRule[] = [];
  for (const rule of baseRules) {
    const queue = rule.ambiguous ? undefined : byExact.get(exactKeyOf(rule));
    const gi = queue && queue.length ? queue.pop() : undefined;
    if (gi !== undefined) {
      usedGen.add(gi);
      pairs.push({ b: rule, g: genRules[gi] as ExtractedRule, tier: 'exact' });
    } else {
      leftExact.push(rule);
    }
  }
  const byKey = new Map<string, number[]>();
  genRules.forEach((rule, i) => {
    if (usedGen.has(i) || rule.ambiguous) return;
    const list = byKey.get(rule.key) ?? [];
    list.push(i);
    byKey.set(rule.key, list);
  });
  const leftKey: ExtractedRule[] = [];
  for (const rule of leftExact) {
    const queue = rule.ambiguous ? undefined : byKey.get(rule.key);
    const gi = queue && queue.length ? queue.shift() : undefined;
    if (gi !== undefined) {
      usedGen.add(gi);
      pairs.push({ b: rule, g: genRules[gi] as ExtractedRule, tier: 'key' });
    } else {
      leftKey.push(rule);
    }
  }
  const byEntity = new Map<string, number[]>();
  genRules.forEach((rule, i) => {
    // 与 exact/key 两层同口径：ambiguous 规则不进 entity 层候选（两侧统一排除）。
    if (usedGen.has(i) || rule.ambiguous) return;
    const k = `${scopeKeyOf(rule, page)}\u0000${rule.entityKey}`;
    const list = byEntity.get(k) ?? [];
    list.push(i);
    byEntity.set(k, list);
  });
  const baseOnly: ExtractedRule[] = [];
  for (const rule of leftKey) {
    const queue = rule.ambiguous ? undefined : byEntity.get(`${scopeKeyOf(rule, page)}\u0000${rule.entityKey}`);
    const gi = queue && queue.length ? queue.shift() : undefined;
    if (gi !== undefined) {
      usedGen.add(gi);
      pairs.push({ b: rule, g: genRules[gi] as ExtractedRule, tier: 'entity' });
    } else {
      baseOnly.push(markUnpaired(rule));
    }
  }
  const genOnly = genRules.filter((_, i) => !usedGen.has(i)).map(markUnpaired);
  return { pairs, baseOnly, genOnly };
}

export interface ColumnAlignment {
  align: number[];
  baseOnlyCols: number[];
  genOnlyCols: number[];
}

/** 按归一列名对齐两侧表头，返回对齐映射与仅单侧列。 */
export function alignColumns(baseHeader: string[], genHeader: string[]): ColumnAlignment {
  const byName = new Map<string, number[]>();
  genHeader.forEach((h, i) => {
    const n = normCol(h);
    if (n === '') return;
    const list = byName.get(n) ?? [];
    list.push(i);
    byName.set(n, list);
  });
  const align = new Array<number>(baseHeader.length).fill(-1);
  const usedGen = new Set<number>();
  const baseOnlyCols: number[] = [];
  baseHeader.forEach((h, i) => {
    const queue = byName.get(normCol(h));
    const gi = queue && queue.length ? queue.shift() : undefined;
    if (gi !== undefined) {
      align[i] = gi;
      usedGen.add(gi);
    } else {
      baseOnlyCols.push(i);
    }
  });
  const genOnlyCols = genHeader.map((_, i) => i).filter((i) => !usedGen.has(i));
  return { align, baseOnlyCols, genOnlyCols };
}

export interface ColDiff {
  label: string;
  baseVal: string;
  genVal: string;
}

export interface StructDiff {
  label: string;
  baseVal: string;
  genVal: string;
  tag: string;
}

/** 配对行逐列对照：列名对齐后比单元格；列数/表头/单侧列差异如实入 struct。 */
export function diffOfPair(
  baseGrid: SheetGrid, genGrid: SheetGrid, bRow: number, gRow: number, baseHeader: string[], genHeader: string[],
): { colDiffs: ColDiff[]; struct: StructDiff[] } {
  const { align, baseOnlyCols, genOnlyCols } = alignColumns(baseHeader, genHeader);
  const bCells = rowCells(baseGrid, bRow);
  const gCells = rowCells(genGrid, gRow);
  const colDiffs: ColDiff[] = [];
  baseHeader.forEach((h, i) => {
    const gi = align[i] ?? -1;
    if (gi < 0) return;
    const bv = bCells[i] ?? '';
    const gv = gCells[gi] ?? '';
    if (norm(bv) !== norm(gv)) colDiffs.push({ label: norm(h) || `列#${i + 1}`, baseVal: bv, genVal: gv });
  });
  const struct: StructDiff[] = [];
  if (baseHeader.length !== genHeader.length) {
    struct.push({ label: '列数', baseVal: String(baseHeader.length), genVal: String(genHeader.length), tag: `列数不同:${baseHeader.length}vs${genHeader.length}` });
  }
  if (baseHeader.map(normCol).join('|') !== genHeader.map(normCol).join('|')) {
    struct.push({ label: '表头', baseVal: JSON.stringify(baseHeader), genVal: JSON.stringify(genHeader), tag: '表头不同' });
  }
  for (const i of baseOnlyCols) {
    const label = `列仅基线:${norm(baseHeader[i]) || i + 1}`;
    struct.push({ label, baseVal: bCells[i] ?? '', genVal: '', tag: label });
  }
  for (const gi of genOnlyCols) {
    const label = `列仅生成:${norm(genHeader[gi]) || gi + 1}`;
    struct.push({ label, baseVal: '', genVal: gCells[gi] ?? '', tag: label });
  }
  return { colDiffs, struct };
}

export const keySummary = (rule: ExtractedRule): string => `${rule.id || '无编号'}#${rule.key.slice(0, 8)}`;
