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

/** 阈值键 → 环境变量名：解析为正整数才覆盖默认值，否则回落默认并记一行 warn。 */
const NO_PROGRESS_LIMIT_ENV_NAMES: Record<keyof NoProgressLimits, string> = {
  maxIdenticalCalls: 'DSH_NO_PROGRESS_MAX_IDENTICAL_CALLS',
  maxSteps: 'DSH_NO_PROGRESS_MAX_STEPS',
  maxDurationMs: 'DSH_NO_PROGRESS_MAX_DURATION_MS',
  artifactStallMs: 'DSH_NO_PROGRESS_ARTIFACT_STALL_MS',
};

/** 默认阈值：重复次数来自需求 FAL-03 的「连续三次」，其余按常见派发预算取语义默认值；
 *  可用 DSH_NO_PROGRESS_* 环境变量按键覆盖（真实 DVP 项目 40 步不够时由 W5 脚本放宽）。 */
export function defaultNoProgressLimits(): NoProgressLimits {
  const defaults: NoProgressLimits = {
    maxIdenticalCalls: 3,
    maxSteps: 40,
    maxDurationMs: 900_000,
    artifactStallMs: 300_000,
  };
  const limits = { ...defaults } as { -readonly [K in keyof NoProgressLimits]: NoProgressLimits[K] };
  for (const key of Object.keys(NO_PROGRESS_LIMIT_ENV_NAMES) as Array<keyof NoProgressLimits>) {
    const envName = NO_PROGRESS_LIMIT_ENV_NAMES[key];
    const raw = process.env[envName]?.trim();
    if (raw === undefined || raw === '') continue;
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      limits[key] = parsed;
    } else {
      console.warn(`[control] ${envName}=${raw} 不是正整数，回落默认 ${String(defaults[key])}`);
    }
  }
  return limits;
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
