/** 候选修订的差异校验（ORC-05）：修订只能改发现指向的位置，未涉部分必须与原版本逐行一致；
 *  独立复核回执只认新工件（引用与摘要都对上新修订）。纯函数，不读文件、不落库。 */
import { PlatformError } from '../registry.js';

/** 行区间（1 起、闭区间）。 */
export interface LineRange {
  from: number;
  to: number;
}

/** 一条发现的修订位置：原版本行区间与修订后行区间。 */
export interface RevisionFindingChange {
  findingKey: string;
  originalRange: LineRange;
  revisedRange: LineRange;
}

/** 校验入参：原/修订按行给（调用方负责切行），发现位置与修改说明必填。 */
export interface RevisionScopeInput {
  originalLines: readonly string[];
  revisedLines: readonly string[];
  changes: readonly RevisionFindingChange[];
  changeNote: string;
}

/** 校验结论：通过时给出变更行数。 */
export interface RevisionScopeResult {
  ok: true;
  changedLines: number;
}

/** 未涉部分：把给定区间按 1 起闭区间转成下标集合后剔除，保序返回剩余行。 */
const outside = (lines: readonly string[], ranges: readonly LineRange[]): string[] => {
  const covered = new Set<number>();
  for (const range of ranges) {
    for (let index = range.from; index <= range.to; index++) covered.add(index - 1);
  }
  return lines.filter((_line, index) => !covered.has(index));
};

const validRange = (range: LineRange | undefined, lineCount: number): boolean =>
  range !== undefined
  && Number.isInteger(range.from)
  && Number.isInteger(range.to)
  && range.from >= 1
  && range.to >= range.from
  && range.to <= lineCount;

/** 校验修订范围：修改说明为空 → REVISION_CHANGE_NOTE_REQUIRED；没有发现位置 →
 *  REVISION_FINDINGS_REQUIRED；区间越界 → REVISION_RANGE_INVALID；发现位置内实际未改 →
 *  REVISION_UNCHANGED_FINDING；未涉部分行数或内容与原版本不一致 → REVISION_SCOPE_VIOLATION。 */
export function verifyRevisionScope(input: RevisionScopeInput): RevisionScopeResult {
  if (typeof input?.changeNote !== 'string' || !input.changeNote.trim()) {
    throw new PlatformError('REVISION_CHANGE_NOTE_REQUIRED');
  }
  const changes = input.changes ?? [];
  if (changes.length === 0) throw new PlatformError('REVISION_FINDINGS_REQUIRED');
  for (const change of changes) {
    if (!validRange(change.originalRange, input.originalLines.length)
      || !validRange(change.revisedRange, input.revisedLines.length)) {
      throw new PlatformError('REVISION_RANGE_INVALID', change.findingKey);
    }
    const originalSlice = input.originalLines.slice(change.originalRange.from - 1, change.originalRange.to);
    const revisedSlice = input.revisedLines.slice(change.revisedRange.from - 1, change.revisedRange.to);
    if (originalSlice.join('\n') === revisedSlice.join('\n')) {
      throw new PlatformError('REVISION_UNCHANGED_FINDING', change.findingKey);
    }
  }
  const untouchedOriginal = outside(input.originalLines, changes.map((change) => change.originalRange));
  const untouchedRevised = outside(input.revisedLines, changes.map((change) => change.revisedRange));
  if (untouchedOriginal.length !== untouchedRevised.length) {
    throw new PlatformError(
      'REVISION_SCOPE_VIOLATION',
      `line-count:${untouchedOriginal.length}/${untouchedRevised.length}`,
    );
  }
  for (let index = 0; index < untouchedOriginal.length; index++) {
    if (untouchedOriginal[index] !== untouchedRevised[index]) {
      throw new PlatformError('REVISION_SCOPE_VIOLATION', `line:${index + 1}`);
    }
  }
  const changedLines = changes.reduce(
    (total, change) => total + (change.revisedRange.to - change.revisedRange.from + 1),
    0,
  );
  return { ok: true, changedLines };
}

/** 独立复核回执：必须通过、引用新工件、摘要等于新修订摘要，缺一即 REVISION_RECEIPT_MISMATCH。 */
export function bindRevisionReceipt(input: {
  revisedRef: string;
  revisedDigest: string;
  receipt: { artifactRef: string; artifactDigest: string; verdict: string };
}): void {
  const receipt = input?.receipt;
  if (receipt === undefined
    || receipt.verdict !== 'passed'
    || receipt.artifactRef !== input.revisedRef
    || receipt.artifactDigest !== input.revisedDigest) {
    throw new PlatformError('REVISION_RECEIPT_MISMATCH', input?.revisedRef ?? 'receipt');
  }
}
