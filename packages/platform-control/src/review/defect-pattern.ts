/** 角色间经验回流：QC 发现归为缺陷模式候选，独立岗位验证后进入责任岗位的预检清单。
 *  纯数据内核——不接任何现有流程，不落库；状态迁移只经过这三个纯函数。 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';

/** 候选/验证结果的公共字段；status 由各变体自行声明，保证三者互不赋值。 */
interface DefectPatternRecord {
  /** 由来源 Run 与发现键稳定推导，同样输入必得同一 ID。 */
  id: string;
  /** QC 发现的业务键（应用发现键口径，如 AE.S01）。 */
  findingKey: string;
  /** 发现类别（issue / metric 等应用声明口径）。 */
  kind: string;
  /** 人读的一句话概括。 */
  summary: string;
  /** 责任岗位：验证通过后预检清单归属的岗位 ID。 */
  ownerRoleId: string;
  /** 提出该候选的来源运行 ID。 */
  sourceRunId: string;
  proposedAt: string;
}

/** 缺陷模式候选：一条 QC 发现被提名为可复用模式，尚待验证。 */
export interface DefectPatternCandidate extends DefectPatternRecord {
  status: 'CANDIDATE';
}

/** 验证通过的缺陷模式：进入责任岗位的预检清单。 */
export interface VerifiedDefectPattern extends DefectPatternRecord {
  status: 'VERIFIED';
  /** 做出验证的岗位 ID（必须不同于责任岗位）。 */
  verifiedBy: string;
  /** 接受时间（预检清单按它升序排列）。 */
  verifiedAt: string;
  /** 验证备注，必填。 */
  note: string;
}

/** 被驳回的缺陷模式：永不进入任何预检清单。 */
export interface RejectedDefectPattern extends DefectPatternRecord {
  status: 'REJECTED';
  verifiedBy: string;
  verifiedAt: string;
  note: string;
}

/** 预检清单条目：责任岗位在后续 Run 开工前逐条核对的材料。 */
export interface PrecheckItem {
  patternId: string;
  findingKey: string;
  kind: string;
  summary: string;
  sourceRunId: string;
  /** 接受时间（升序键）。 */
  acceptedAt: string;
}

/** 由来源 Run 与发现键稳定推导候选 ID：纯哈希，不取当下时间，同样输入必得同一 ID。 */
const defectPatternId = (sourceRunId: string, findingKey: string): string =>
  `defect-pattern-${createHash('sha256').update(`${sourceRunId}\n${findingKey}`).digest('hex').slice(0, 32)}`;

/** 把一条 QC 发现提名为缺陷模式候选；发现键或责任岗位为空即拒绝提名。 */
export function proposeDefectPattern(input: {
  findingKey: string;
  kind: string;
  summary: string;
  ownerRoleId: string;
  sourceRunId: string;
}): DefectPatternCandidate {
  if (typeof input?.findingKey !== 'string' || !input.findingKey.trim()) {
    throw new PlatformError('DEFECT_PATTERN_INPUT_INVALID', 'findingKey');
  }
  if (typeof input?.ownerRoleId !== 'string' || !input.ownerRoleId.trim()) {
    throw new PlatformError('DEFECT_PATTERN_INPUT_INVALID', 'ownerRoleId');
  }
  return {
    id: defectPatternId(input.sourceRunId, input.findingKey),
    status: 'CANDIDATE',
    findingKey: input.findingKey,
    kind: input.kind,
    summary: input.summary,
    ownerRoleId: input.ownerRoleId,
    sourceRunId: input.sourceRunId,
    proposedAt: new Date().toISOString(),
  };
}

/** 独立验证一条候选：验证人岗位与责任岗位相同即拒绝（自证无效），备注必填；
 *  accepted 决定走向——true 得 VerifiedDefectPattern，false 得 RejectedDefectPattern。 */
export function verifyCandidate(
  candidate: DefectPatternCandidate,
  verification: { verifierRoleId: string; accepted: boolean; note: string; at: string },
): VerifiedDefectPattern | RejectedDefectPattern {
  if (verification.verifierRoleId === candidate.ownerRoleId) {
    throw new PlatformError('DEFECT_PATTERN_SELF_VERIFIED', candidate.id);
  }
  if (typeof verification?.note !== 'string' || !verification.note.trim()) {
    throw new PlatformError('DEFECT_PATTERN_NOTE_REQUIRED', candidate.id);
  }
  const stamp = {
    verifiedBy: verification.verifierRoleId,
    verifiedAt: verification.at,
    note: verification.note,
  };
  if (verification.accepted) return { ...candidate, status: 'VERIFIED', ...stamp };
  return { ...candidate, status: 'REJECTED', ...stamp };
}

/** 汇总某岗位的预检清单：只收责任岗位匹配的已验证条目，按接受时间升序；被拒条目
 *  类型上就传不进来，运行时仍按状态兜底排除，绝不进任何清单。 */
export function precheckListFor(verified: readonly VerifiedDefectPattern[], roleId: string): PrecheckItem[] {
  return verified
    .filter((pattern) => pattern.status === 'VERIFIED' && pattern.ownerRoleId === roleId)
    .sort((first, second) => Date.parse(first.verifiedAt) - Date.parse(second.verifiedAt))
    .map((pattern) => ({
      patternId: pattern.id,
      findingKey: pattern.findingKey,
      kind: pattern.kind,
      summary: pattern.summary,
      sourceRunId: pattern.sourceRunId,
      acceptedAt: pattern.verifiedAt,
    }));
}
