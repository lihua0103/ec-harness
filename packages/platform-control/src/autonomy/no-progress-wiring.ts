/** 无进展熔断适配（FAL-03）：把 runtime 的 NoProgressDetector 接到控制面一侧，只做
 *  「观察 → 判决 → 纠偏校验」的转调，不写库、不读时钟、不持有跨 Run 状态。
 *  同一 Run 内连续相同工具加参数且无新证据即计数，达到 maxIdenticalCalls 返回
 *  NO_PROGRESS_IDENTICAL_CALLS；纠偏每 Run 只放行一次，判决与证据文本全部以内核为准。
 *  默认阈值取自需求 FAL-03 原文：连续三次相同工具和参数即停止原派发（maxIdenticalCalls=3）；
 *  其余上限为语义默认值，调用方应按实际预算覆盖。 */
import {
  createNoProgressDetector,
  validateCorrectiveProposal,
  type CorrectiveOutcome,
  type CorrectiveProposal,
  type NoProgressDetector,
  type NoProgressLimits,
  type NoProgressObservation,
  type NoProgressSnapshot,
  type NoProgressVerdict,
} from '@ec-clinical/platform-runtime';

/** Run 级进展跟踪端口：一个 Run 一个实例，观察与纠偏都落在这个 Run 的计数上。 */
export interface RunProgressTracker {
  observe(observation: NoProgressObservation): NoProgressVerdict;
  propose(corrective: CorrectiveProposal): CorrectiveOutcome;
  snapshot(): NoProgressSnapshot;
}

/** 默认阈值：重复次数来自需求 FAL-03 的「连续三次」，其余按常见派发预算取语义默认值。 */
export function defaultNoProgressLimits(): NoProgressLimits {
  return {
    maxIdenticalCalls: 3,
    maxSteps: 40,
    maxDurationMs: 900_000,
    artifactStallMs: 300_000,
  };
}

/** 创建 Run 级跟踪器：内部只持有一个内核熔断器实例，纠偏放行后立即标记已用。 */
export function createRunProgressTracker(limits: NoProgressLimits): RunProgressTracker {
  const detector: NoProgressDetector = createNoProgressDetector(limits);
  return {
    observe(observation: NoProgressObservation): NoProgressVerdict {
      return detector.observe(observation);
    },
    propose(corrective: CorrectiveProposal): CorrectiveOutcome {
      const outcome = validateCorrectiveProposal(corrective, detector.snapshot());
      if (outcome.allowed) detector.markCorrectiveUsed();
      return outcome;
    },
    snapshot(): NoProgressSnapshot {
      return detector.snapshot();
    },
  };
}
