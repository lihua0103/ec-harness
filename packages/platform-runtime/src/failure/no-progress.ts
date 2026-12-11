/** 无进展熔断（FAL-03）：连续三次相同工具加参数、超步骤上限、超时间上限或产物长期不
 *  增长即停止原派发；观察摘要变化视为有新证据，会打断重复计数。每个派发只允许一次
 *  纠偏，纠偏提案必须引用最新观察并给出可检验的目的与停止条件，且在剩余预算与授权内。 */

export type NoProgressReason =
  | 'NO_PROGRESS_IDENTICAL_CALLS'
  | 'STEP_LIMIT_EXCEEDED'
  | 'TIME_LIMIT_EXCEEDED'
  | 'ARTIFACT_STALLED';

export interface NoProgressLimits {
  readonly maxIdenticalCalls: number;
  readonly maxSteps: number;
  readonly maxDurationMs: number;
  readonly artifactStallMs: number;
}

/** 一次派发观察：tool/argsDigest 判重复，observationDigest/artifactBytes 判新证据，
 *  elapsedMs 为自派发开始的累计毫秒，artifactBytes 为累计产物字节数。 */
export interface NoProgressObservation {
  readonly tool?: string;
  readonly argsDigest?: string;
  readonly observationDigest?: string;
  readonly artifactBytes?: number;
  readonly elapsedMs?: number;
}

export interface NoProgressVerdict {
  readonly stop: boolean;
  readonly reason?: NoProgressReason;
  readonly identicalCount: number;
  readonly newEvidence: boolean;
}

/** 熔断器状态快照，供 validateCorrectiveProposal 之类的纯函数使用。 */
export interface NoProgressSnapshot extends NoProgressVerdict {
  readonly steps: number;
  readonly correctiveUsed: boolean;
}

export interface CorrectiveProposal {
  readonly citesLatestObservation: boolean;
  readonly purpose: string;
  readonly stopCondition: string;
  readonly withinBudget: boolean;
  readonly withinAuthorization: boolean;
}

export interface CorrectiveOutcome {
  readonly allowed: boolean;
  readonly outcome: 'correct-once' | 'end' | 'pending';
  readonly evidence: string;
}

export interface NoProgressDetector {
  /** 记录一次派发观察并返回熔断判定：先判重复调用，再依次判步骤、时间与产物停滞。 */
  observe(observation: NoProgressObservation): NoProgressVerdict;
  /** 返回当前累计状态的只读快照。 */
  snapshot(): NoProgressSnapshot;
  /** 在纠偏被放行后调用：同一派发内不允许第二次纠偏。 */
  markCorrectiveUsed(): void;
}

interface DetectorState {
  steps: number;
  identicalCount: number;
  lastCallKey?: string;
  lastObservationDigest?: string;
  lastArtifactBytes?: number;
  lastGrowthElapsedMs: number;
  lastStop?: NoProgressReason;
  lastNewEvidence: boolean;
  correctiveUsed: boolean;
}

const CALL_SEPARATOR = '|';

/** 创建无进展熔断器：阈值在创建时固定，observe 为纯状态推进，不依赖时钟。 */
export function createNoProgressDetector(limits: NoProgressLimits): NoProgressDetector {
  const state: DetectorState = {
    steps: 0,
    identicalCount: 0,
    lastGrowthElapsedMs: 0,
    lastNewEvidence: false,
    correctiveUsed: false,
  };

  const hasNewEvidence = (observation: NoProgressObservation): boolean => {
    if (observation.observationDigest !== undefined && observation.observationDigest !== state.lastObservationDigest) {
      return true;
    }
    return observation.artifactBytes !== undefined
      && state.lastArtifactBytes !== undefined
      && observation.artifactBytes > state.lastArtifactBytes;
  };

  const trackIdenticalCalls = (observation: NoProgressObservation, newEvidence: boolean): void => {
    if (observation.tool === undefined || observation.argsDigest === undefined) return;
    const callKey = `${observation.tool}${CALL_SEPARATOR}${observation.argsDigest}`;
    if (callKey === state.lastCallKey && !newEvidence) {
      state.identicalCount += 1;
    } else {
      state.identicalCount = 1;
    }
    state.lastCallKey = callKey;
  };

  const trackArtifacts = (observation: NoProgressObservation): void => {
    if (observation.artifactBytes === undefined) return;
    if (state.lastArtifactBytes === undefined || observation.artifactBytes > state.lastArtifactBytes) {
      state.lastArtifactBytes = observation.artifactBytes;
      state.lastGrowthElapsedMs = observation.elapsedMs ?? state.lastGrowthElapsedMs;
    }
  };

  const resolveStopReason = (observation: NoProgressObservation): NoProgressReason | undefined => {
    if (state.identicalCount >= limits.maxIdenticalCalls) return 'NO_PROGRESS_IDENTICAL_CALLS';
    if (state.steps >= limits.maxSteps) return 'STEP_LIMIT_EXCEEDED';
    if (observation.elapsedMs !== undefined && observation.elapsedMs >= limits.maxDurationMs) {
      return 'TIME_LIMIT_EXCEEDED';
    }
    const stalledSinceGrowth = observation.artifactBytes !== undefined
      && observation.elapsedMs !== undefined
      && observation.elapsedMs - state.lastGrowthElapsedMs >= limits.artifactStallMs;
    if (stalledSinceGrowth) return 'ARTIFACT_STALLED';
    return undefined;
  };

  return {
    observe(observation: NoProgressObservation): NoProgressVerdict {
      state.steps += 1;
      const newEvidence = hasNewEvidence(observation);
      trackIdenticalCalls(observation, newEvidence);
      trackArtifacts(observation);
      state.lastObservationDigest = observation.observationDigest ?? state.lastObservationDigest;
      state.lastNewEvidence = newEvidence;
      const reason = resolveStopReason(observation);
      state.lastStop = reason;
      return { stop: reason !== undefined, reason, identicalCount: state.identicalCount, newEvidence };
    },
    snapshot(): NoProgressSnapshot {
      return {
        steps: state.steps,
        identicalCount: state.identicalCount,
        stop: state.lastStop !== undefined,
        reason: state.lastStop,
        newEvidence: state.lastNewEvidence,
        correctiveUsed: state.correctiveUsed,
      };
    },
    markCorrectiveUsed(): void {
      state.correctiveUsed = true;
    },
  };
}

const hasText = (value: string): boolean => value.trim().length > 0;

/** 校验纠偏提案：每派发仅一次；超预算/超授权或无可检验新动作 → end；缺目的或停止
 *  条件（前提缺失不可判）→ pending；全部合规且尚有新证据 → correct-once。 */
export function validateCorrectiveProposal(
  proposal: CorrectiveProposal,
  detectorState: NoProgressSnapshot,
): CorrectiveOutcome {
  if (detectorState.correctiveUsed) {
    return { allowed: false, outcome: 'end', evidence: '本派发已用过一次纠偏，不得再次放行' };
  }
  if (!proposal.withinBudget) {
    return { allowed: false, outcome: 'end', evidence: '剩余预算耗尽，终止原派发' };
  }
  if (!proposal.withinAuthorization) {
    return { allowed: false, outcome: 'end', evidence: '纠偏超出授权范围，终止原派发' };
  }
  if (!proposal.citesLatestObservation || !detectorState.newEvidence) {
    return { allowed: false, outcome: 'end', evidence: '未引用最新观察或没有新证据，无可验证的新动作，结束' };
  }
  if (!hasText(proposal.purpose) || !hasText(proposal.stopCondition)) {
    return { allowed: false, outcome: 'pending', evidence: '纠偏缺少目的或停止条件，前提缺失转待决' };
  }
  return { allowed: true, outcome: 'correct-once', evidence: '纠偏合规：引用最新观察，目的与停止条件可检验，预算与授权内' };
}
