/** 定向返修（ORC-05）：结构化发现按候选修订回流责任角色，新 Run 只修受影响项；未涉部分
 *  必须与原版本一致；修改说明绑定新修订；两轮仍不合格转裁决或保留「未通过」。 */

import type { FindingLocation } from './dispute-levels.js';

/** 返修轮次上限：repairVerdict 按 rounds < 此值给出 'repair-again'，达上限即 'escalate-or-keep-failed'。 */
export const MAX_REPAIR_ROUNDS = 2;

export class RepairError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

export interface RepairFinding {
  readonly id: string;
  readonly location: FindingLocation;
}

export interface RepairCandidate {
  readonly candidateId: string;
  readonly revision: string;
  /** 按行拆分的候选正文（行内不含换行符）。 */
  readonly lines: readonly string[];
}

export interface AffectedItem {
  readonly findingIds: readonly string[];
  readonly startLine: number;
  readonly endLine: number;
}

export interface RepairRequest {
  /** 新返修 Run 的编号，与被修 Run 不同。 */
  readonly runId: string;
  readonly repairedRunId: string;
  readonly baseCandidateId: string;
  readonly baseRevision: string;
  /** 只含受影响的行区间；重叠区间已合并。 */
  readonly items: readonly AffectedItem[];
}

export interface ChangeNote {
  /** 修改说明绑定到的新修订号。 */
  readonly revision: string;
  readonly note: string;
}

export type RepairVerdictOutcome = 'repair-again' | 'escalate-or-keep-failed';

export interface RepairVerdict {
  readonly withinRoundLimit: boolean;
  readonly outcome: RepairVerdictOutcome;
}

/** 生成定向返修请求：只携带发现命中的行区间（重叠合并），新 Run 编号与被修 Run 不同。
 *  入参：findings 结构化发现（至少一条）；candidate 被修候选；repairedRunId 被修 Run 编号。
 *  返回：带新 runId 与受影响项清单的返修请求。
 *  错误：findings 为空抛 RepairError('REPAIR_NO_FINDINGS')；行区间越界或非法抛
 *  RepairError('REPAIR_LOCATION_INVALID')。
 *  不变量：items 不包含发现区间之外的行；runId !== repairedRunId。 */
export function buildRepairRequest(
  findings: readonly RepairFinding[],
  candidate: RepairCandidate,
  repairedRunId: string,
): RepairRequest {
  if (findings.length === 0) {
    throw new RepairError('REPAIR_NO_FINDINGS', '返修请求必须携带至少一条发现');
  }
  const ordered = [...findings].sort(
    (left, right) =>
      left.location.startLine - right.location.startLine || left.location.endLine - right.location.endLine,
  );
  const items: AffectedItem[] = [];
  for (const finding of ordered) {
    const { startLine, endLine } = finding.location;
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine || endLine > candidate.lines.length) {
      throw new RepairError(
        'REPAIR_LOCATION_INVALID',
        `发现 ${finding.id} 的行区间 ${startLine}-${endLine} 越界或非法（候选共 ${candidate.lines.length} 行）`,
      );
    }
    const last = items.length > 0 ? items[items.length - 1] : undefined;
    if (last !== undefined && startLine <= last.endLine) {
      items[items.length - 1] = {
        findingIds: [...last.findingIds, finding.id],
        startLine: last.startLine,
        endLine: Math.max(last.endLine, endLine),
      };
    } else {
      items.push({ findingIds: [finding.id], startLine, endLine });
    }
  }
  const runId = `repair-${repairedRunId}`;
  if (runId === repairedRunId) {
    throw new RepairError('REPAIR_RUN_ID_COLLISION', `新 Run 编号 ${runId} 与被修 Run 相同`);
  }
  return {
    runId,
    repairedRunId,
    baseCandidateId: candidate.candidateId,
    baseRevision: candidate.revision,
    items,
  };
}

/** 校验未涉行与原版本一致：除发现命中的行区间外，两版逐行相同（行数变化视为不一致）。
 *  入参：before/after 原版与新版正文；findings 本次返修的发现清单。
 *  返回：一致时无返回值。
 *  错误：任一未涉行不同抛 RepairError('REPAIR_SCOPE_VIOLATION')。
 *  不变量：只读入参，不修改文本。 */
export function verifyUnaffected(before: string, after: string, findings: readonly RepairFinding[]): void {
  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');
  const affected = new Set<number>();
  for (const finding of findings) {
    for (let line = finding.location.startLine; line <= finding.location.endLine; line += 1) {
      affected.add(line);
    }
  }
  const longest = Math.max(beforeLines.length, afterLines.length);
  for (let index = 0; index < longest; index += 1) {
    const lineNumber = index + 1;
    if (affected.has(lineNumber)) continue;
    const oldLine = index < beforeLines.length ? beforeLines[index] : '';
    const newLine = index < afterLines.length ? afterLines[index] : '';
    if (oldLine !== newLine) {
      throw new RepairError('REPAIR_SCOPE_VIOLATION', `第 ${lineNumber} 行不在返修范围内但内容发生变化`);
    }
  }
}

/** 生成绑定到新修订的修改说明。
 *  入参：newRevision 新修订号（非空）；note 修改说明（不得空白）。
 *  返回：绑定修订号的修改说明。
 *  错误：修订号为空抛 RepairError('REPAIR_REVISION_EMPTY')；说明空白抛
 *  RepairError('REPAIR_NOTE_EMPTY')。
 *  不变量：changeNote.revision 即新修订号，随新回执一起绑定新工件。 */
export function createChangeNote(newRevision: string, note: string): ChangeNote {
  if (newRevision.length === 0) {
    throw new RepairError('REPAIR_REVISION_EMPTY', '修改说明必须绑定非空修订号');
  }
  if (note.trim().length === 0) {
    throw new RepairError('REPAIR_NOTE_EMPTY', '修改说明不得为空');
  }
  return { revision: newRevision, note };
}

/** 依据已用轮次给出返修裁决。
 *  入参：rounds 已完成的返修轮次（非负整数）。
 *  返回：未达上限（2 轮）outcome 为 'repair-again'（每轮新 Run）；达上限为
 *  'escalate-or-keep-failed'，由调用方按级别二选一：可转裁决的级别转裁决，阻断级保留
 *  「未通过 QC」不交付。
 *  错误：rounds 非法抛 RepairError('REPAIR_ROUNDS_INVALID')。
 *  不变量：同轮次同结论，不依赖候选内容。 */
export function repairVerdict(rounds: number): RepairVerdict {
  if (!Number.isInteger(rounds) || rounds < 0) {
    throw new RepairError('REPAIR_ROUNDS_INVALID', `返修轮次 ${rounds} 非法，须为非负整数`);
  }
  const withinRoundLimit = rounds < MAX_REPAIR_ROUNDS;
  return { withinRoundLimit, outcome: withinRoundLimit ? 'repair-again' : 'escalate-or-keep-failed' };
}
