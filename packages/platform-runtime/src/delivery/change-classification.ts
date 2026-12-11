/** 差异与影响分析（DLV-06）：区分输入、结构、规则、代码、结果、环境六类变化；
 *  任一侧该类证据未知即不可比较并单独标注，不以哈希相同等同业务等价。全部纯函数，不改入参。 */

/** 差异类别：六类互不推导，键序固定。 */
export type ChangeClass = 'input' | 'structure' | 'rule' | 'code' | 'result' | 'environment';

/** 差异类别固定键序，供展示与遍历使用。 */
export const CHANGE_CLASSES: readonly ChangeClass[] = ['input', 'structure', 'rule', 'code', 'result', 'environment'];

/** 单类证据摘要：字符串为已知值（可为空字符串），null 表示该侧未知。 */
export type ChangeEvidence = string | null;

/** 差异比较的事实对：六类各带证据，未知类如实置 null，不从其他类推导。 */
export interface ChangeFacts {
  input: ChangeEvidence;
  structure: ChangeEvidence;
  rule: ChangeEvidence;
  code: ChangeEvidence;
  result: ChangeEvidence;
  environment: ChangeEvidence;
}

/** 不可比较项：该类任一侧证据未知，附哪一侧未知的原因标注。 */
export interface IncomparableEntry {
  class: ChangeClass;
  reason: string;
}

/** 差异比较报告：classes 为确知发生变化的类别（双侧已知且不等）；incomparable 为不可比较项；
 *  hashEqualButNotEquivalent 表示已知证据全等但存在不可比较项（哈希相同不等于业务等价）。 */
export interface ChangeReport {
  classes: ChangeClass[];
  incomparable: IncomparableEntry[];
  hashEqualButNotEquivalent: boolean;
}

/** 单类比较结论：CHANGED 双侧已知且不等；EQUAL 双侧已知且等；INCOMPARABLE 任一侧未知（带 side）。 */
type ClassOutcome = { kind: 'CHANGED' } | { kind: 'EQUAL' } | { kind: 'INCOMPARABLE'; side: 'before' | 'after' };

/** 逐类比较：任一侧为 null 即 INCOMPARABLE 并标注未知侧；否则按字符串是否相等给 CHANGED/EQUAL。 */
const compareClass = (name: ChangeClass, before: ChangeEvidence, after: ChangeEvidence): ClassOutcome => {
  if (before === null || after === null) {
    return { kind: 'INCOMPARABLE', side: before === null ? 'before' : 'after' };
  }
  return before === after ? { kind: 'EQUAL' } : { kind: 'CHANGED' };
};

/** 差异分类：按固定键序逐类比较，输入 `before`、`after` 两份六类事实；返回 ChangeReport。
 *  不修改入参；出现变化的类别与不可比较项都按 CHANGE_CLASSES 键序排列。 */
export function classifyChange(before: ChangeFacts, after: ChangeFacts): ChangeReport {
  const report: ChangeReport = { classes: [], incomparable: [], hashEqualButNotEquivalent: false };
  let knownAllEqual = true;
  for (const name of CHANGE_CLASSES) {
    const outcome = compareClass(name, before[name], after[name]);
    if (outcome.kind === 'CHANGED') {
      report.classes.push(name);
      knownAllEqual = false;
    }
    if (outcome.kind === 'INCOMPARABLE') {
      report.incomparable.push({ class: name, reason: `${outcome.side}.${name} 未知，该类不可比较` });
    }
  }
  report.hashEqualButNotEquivalent = knownAllEqual && report.incomparable.length > 0;
  return report;
}
