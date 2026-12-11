/** 分歧裁决五级（ORC-05，架构 §4.7）：阻断、重要、供稿岗位意见对立、生产者与复核者僵局、
 *  业务裁定。每级给出处理方、轮次上限与兜底；每轮自修是一个新 Run（运行合同：重试即新 Run）。
 *  本文件自带最小发现结构（severity/id/location），不依赖任何复核实现。 */

export interface FindingLocation {
  /** 行区间，1 起始、含端点，限同一文档内。 */
  readonly startLine: number;
  readonly endLine: number;
}

export interface DisputeFinding {
  readonly id: string;
  readonly severity: string;
  readonly location: FindingLocation;
}

export type DisputeLevel = 'blocking' | 'major' | 'contributor-conflict' | 'deadlock' | 'business-ruling';

/** 分歧五级的封闭词汇表，classifyDispute 归类发现的 severity 时取值必须在此内。 */
export const DISPUTE_LEVELS: readonly DisputeLevel[] = [
  'blocking', 'major', 'contributor-conflict', 'deadlock', 'business-ruling',
];

/** 各级轮次上限；business-ruling 无轮次上限（null 表示直接由人处理）。 */
export const DISPUTE_ROUND_LIMITS: Readonly<{
  blocking: number;
  major: number;
  'contributor-conflict': number;
  deadlock: number;
  'business-ruling': null;
}> = {
  blocking: 2,
  major: 2,
  'contributor-conflict': 1,
  deadlock: 1,
  'business-ruling': null,
};

export class DisputeError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

export type DisputeActor = 'producer' | 'data-management-owner' | 'arbitration-run' | 'incumbent-role-holder';

export interface DisputeFallback {
  readonly disposition:
    | 'qc-not-passed-no-delivery'
    | 'conservative-wording-marked'
    | 'both-opinions-into-package'
    | 'human-package-with-evidence';
  readonly deliverable: boolean;
  readonly autonomyLevel: 'A0' | 'A1';
}

export interface DisputeAction {
  readonly level: DisputeLevel;
  readonly action:
    | 'new-self-repair-run'
    | 'owner-adjudication'
    | 'arbitration-run'
    | 'human-ruling'
    | 'mark-qc-not-passed'
    | 'conservative-baseline'
    | 'escalate-human-package';
  readonly actor: DisputeActor;
  readonly autonomyLevel: 'A0' | 'A1';
  /** true 时必须使用与被修 Run 不同的 Run 编号（每轮自修/仲裁都是新 Run）。 */
  readonly newRun: boolean;
  /** 轮次未达上限为 null；达上限时本处置即兜底，fallback 同步给出兜底语义。 */
  readonly fallback: DisputeFallback | null;
}

/** 把发现的 severity 归类到五级之一。
 *  入参：带 id/severity/location 的最小发现结构。
 *  返回：五级之一。
 *  错误：severity 不在五级词汇内抛 DisputeError('DISPUTE_LEVEL_UNKNOWN')。
 *  不变量：归类不改写发现本身。 */
export function classifyDispute(finding: DisputeFinding): DisputeLevel {
  switch (finding.severity) {
    case 'blocking':
    case 'major':
    case 'contributor-conflict':
    case 'deadlock':
    case 'business-ruling':
      return finding.severity;
    default:
      throw new DisputeError(
        'DISPUTE_LEVEL_UNKNOWN',
        `发现 ${finding.id} 的级别 ${finding.severity} 不属于五级分歧`,
      );
  }
}

/** 给出某级分歧在当前轮次的下一步处置。
 *  入参：level 五级之一；roundsSoFar 已用轮次（非负整数）；sameFindingRecurring 同一发现
 *  是否反复出现（生产者与复核者僵局的触发信号）。
 *  返回：处理方、自治级别、是否新 Run 及兜底。
 *  错误：roundsSoFar 非法时抛 DisputeError('DISPUTE_ROUNDS_INVALID')。
 *  不变量：非 business-ruling 且 sameFindingRecurring 为真时按僵局处理，仲裁轮次从 0 起算；
 *  供稿岗位意见对立中涉及方案条款的发现，由调用方直接走 business-ruling 转 A1，不在此静默择一。 */
export function nextDisputeAction(level: DisputeLevel, roundsSoFar: number, sameFindingRecurring = false): DisputeAction {
  if (!Number.isInteger(roundsSoFar) || roundsSoFar < 0) {
    throw new DisputeError('DISPUTE_ROUNDS_INVALID', `轮次 ${roundsSoFar} 非法，须为非负整数`);
  }
  const escalateToDeadlock = sameFindingRecurring && level !== 'deadlock' && level !== 'business-ruling';
  const effective: DisputeLevel = escalateToDeadlock ? 'deadlock' : level;
  const rounds = escalateToDeadlock ? 0 : roundsSoFar;
  switch (effective) {
    case 'blocking': {
      if (rounds < DISPUTE_ROUND_LIMITS.blocking) {
        return { level, action: 'new-self-repair-run', actor: 'producer', autonomyLevel: 'A0', newRun: true, fallback: null };
      }
      return {
        level, action: 'mark-qc-not-passed', actor: 'producer', autonomyLevel: 'A0', newRun: false,
        fallback: { disposition: 'qc-not-passed-no-delivery', deliverable: false, autonomyLevel: 'A0' },
      };
    }
    case 'major': {
      if (rounds < DISPUTE_ROUND_LIMITS.major) {
        return { level, action: 'owner-adjudication', actor: 'data-management-owner', autonomyLevel: 'A0', newRun: false, fallback: null };
      }
      return {
        level, action: 'conservative-baseline', actor: 'data-management-owner', autonomyLevel: 'A0', newRun: false,
        fallback: { disposition: 'conservative-wording-marked', deliverable: true, autonomyLevel: 'A0' },
      };
    }
    case 'contributor-conflict': {
      if (rounds < DISPUTE_ROUND_LIMITS['contributor-conflict']) {
        return { level, action: 'owner-adjudication', actor: 'data-management-owner', autonomyLevel: 'A0', newRun: false, fallback: null };
      }
      return {
        level, action: 'escalate-human-package', actor: 'data-management-owner', autonomyLevel: 'A1', newRun: false,
        fallback: { disposition: 'both-opinions-into-package', deliverable: false, autonomyLevel: 'A1' },
      };
    }
    case 'deadlock': {
      if (rounds < DISPUTE_ROUND_LIMITS.deadlock) {
        return { level, action: 'arbitration-run', actor: 'arbitration-run', autonomyLevel: 'A0', newRun: true, fallback: null };
      }
      return {
        level, action: 'escalate-human-package', actor: 'incumbent-role-holder', autonomyLevel: 'A1', newRun: false,
        fallback: { disposition: 'human-package-with-evidence', deliverable: false, autonomyLevel: 'A1' },
      };
    }
    case 'business-ruling':
      return { level, action: 'human-ruling', actor: 'incumbent-role-holder', autonomyLevel: 'A1', newRun: false, fallback: null };
  }
}

/** 僵局仲裁只裁被指定的那一条发现。
 *  入参：findings 候选发现的清单；targetId 被指定仲裁的发现 id。
 *  返回：id 匹配的那一条发现（只此一条）。
 *  错误：清单中没有目标 id 时抛 DisputeError('ARBITRATION_TARGET_NOT_FOUND')。
 *  不变量：不扩展、不裁剪目标发现的内容。 */
export function arbitrationScope(findings: readonly DisputeFinding[], targetId: string): DisputeFinding {
  const target = findings.find((finding) => finding.id === targetId);
  if (target === undefined) {
    throw new DisputeError('ARBITRATION_TARGET_NOT_FOUND', `仲裁目标发现 ${targetId} 不在发现清单中`);
  }
  return target;
}
