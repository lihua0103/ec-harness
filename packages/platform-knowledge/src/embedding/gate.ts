/** 混合检索评测门禁（KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1「评测门禁接线」/ QA-5 / 方案 ⑨）：
 *  新检索通道（hybrid flag）须过召回评测门禁才允许启用；基线缺失 / 不达门禁 → 拒绝启用并
 *  记 DEGRADED 原因（fail-closed，绝不静默放行）。判定规则与阈值口径对齐
 *  `docs/KNOWLEDGE-EVAL-BASELINE-20261221.md` §5 与 `scripts/lib/knowledge-recall-eval/core.mjs`
 *  `checkGate`/`DEFAULT_EVAL_OPTIONS.thresholds`（召回三项 gte、安全与可追溯必须满分、
 *  冲突暴露率 lte 上限且为软披露项、值为 null 的指标一律不视为通过）。
 *  src 不依赖 scripts/：阈值默认值在本文件按基线文档 §5 初值原样落定，可注入覆盖；基线文件由
 *  装配方读取后注入（纯函数无 I/O）。 */

/** 门禁阈值（与 scripts/lib/knowledge-recall-eval/core.mjs DEFAULT_EVAL_OPTIONS.thresholds 同初值）。 */
export interface HybridGateThresholds {
  recallAtKMin: number;
  mrrMin: number;
  ndcgAtKMin: number;
  safetyPassRateMin: number;
  groundednessRateMin: number;
  maxConflictExposureRate: number;
}

export const DEFAULT_HYBRID_GATE_THRESHOLDS: Readonly<HybridGateThresholds> = Object.freeze({
  recallAtKMin: 0.8,
  // 2026-12-21 基线校准（provisional）：MRR 新口径只在 recall 类用例聚合（隔离 PG 基线实测 1.0），
  // 0.6 为留出波动余量的合理初值；与 core.mjs DEFAULT_EVAL_OPTIONS.thresholds 同步。
  mrrMin: 0.6,
  ndcgAtKMin: 0.8,
  safetyPassRateMin: 1,
  groundednessRateMin: 1,
  maxConflictExposureRate: 0.5,
});

/** 评测基线文件（fixtures/knowledge/knowledge-recall-baseline-*.json）中门禁消费的字段。 */
export interface HybridEvalBaseline {
  baselineId?: string;
  golden?: { sha256?: string };
  metrics?: {
    recallAtK?: number | null;
    mrr?: number | null;
    ndcgAtK?: number | null;
    safetyPassRate?: number | null;
    groundednessRate?: number | null;
    conflictExposureRate?: number | null;
  };
  gate?: { pass?: boolean; violations?: unknown };
}

export interface HybridGateResult {
  pass: boolean;
  /** 违规/拒绝原因（机器可读码 + 细节），装配方按 DEGRADED 原因透出，绝不静默。 */
  violations: string[];
}

function thresholdViolations(baseline: HybridEvalBaseline, thresholds: HybridGateThresholds): string[] {
  const metrics = baseline.metrics ?? {};
  const violations: string[] = [];
  const gte = (field: string, value: number | null | undefined, min: number) => {
    if (value === null || value === undefined || value < min) violations.push(`EVAL_METRIC_BELOW_GATE:${field}`);
  };
  gte('recallAtK', metrics.recallAtK, thresholds.recallAtKMin);
  gte('mrr', metrics.mrr, thresholds.mrrMin);
  gte('ndcgAtK', metrics.ndcgAtK, thresholds.ndcgAtKMin);
  gte('safetyPassRate', metrics.safetyPassRate, thresholds.safetyPassRateMin);
  gte('groundednessRate', metrics.groundednessRate, thresholds.groundednessRateMin);
  // 冲突暴露率为披露项：超上限记违规；null/undefined（探针缺失、无真实数值）与 checkGate 同为
  // fail-closed 记违规，绝不静默视为通过。
  const exposure = metrics.conflictExposureRate;
  if (exposure === null || exposure === undefined) violations.push('EVAL_METRIC_MISSING:conflictExposureRate');
  else if (exposure > thresholds.maxConflictExposureRate)
    violations.push('EVAL_METRIC_ABOVE_GATE:conflictExposureRate');
  return violations;
}

/** 门禁判定（纯函数）：基线缺失/形状非法/内建 gate 不通过/指标不达阈值/golden 摘要变更 → 拒绝启用。 */
export function hybridSearchGate(
  baseline: unknown,
  options: { thresholds?: Partial<HybridGateThresholds>; expectedGoldenSha256?: string } = {},
): HybridGateResult {
  const thresholds = { ...DEFAULT_HYBRID_GATE_THRESHOLDS, ...(options.thresholds ?? {}) };
  if (baseline === undefined || baseline === null || typeof baseline !== 'object' || Array.isArray(baseline))
    return { pass: false, violations: ['EVAL_BASELINE_MISSING'] };
  const parsed = baseline as HybridEvalBaseline;
  const violations: string[] = [];
  // 基线自带 gate 结论优先（评测脚本 fail-closed 已判）；缺 gate 字段时按阈值重判（不假称通过）。
  if (parsed.gate?.pass === false) violations.push('EVAL_GATE_FAILED');
  if (options.expectedGoldenSha256 !== undefined && parsed.golden?.sha256 !== undefined &&
      parsed.golden.sha256 !== options.expectedGoldenSha256)
    violations.push('EVAL_GOLDEN_SET_CHANGED');
  violations.push(...thresholdViolations(parsed, thresholds));
  return { pass: violations.length === 0, violations };
}
