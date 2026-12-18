/** 岗位×场景战绩账：累计可信结局的完成、QC 命中、被纠正、知识采用与机会数，并据此在动作区间与租户上限内调整自治档位。
 *  纯函数：不读系统时钟、不改入参；无数据的比率返回 null，不以 0 冒充。 */
import type { AutonomyLevel } from './decision-policy.js';
import { InputChangeError } from '../input-change/state.js';

export type OutcomeKind = 'COMPLETED' | 'QC_HIT' | 'CORRECTED' | 'ADOPTED' | 'OPPORTUNITY';

export type OutcomeSource = 'CONTROL_PLANE' | 'VALIDATION_RECEIPT' | 'HUMAN_CORRECTION' | 'OTHER';

/** 一条结局事实：岗位、场景、结局种类与来源；只有可信来源参与战绩累计。 */
export interface OutcomeFact {
  roleId: string;
  scenarioId: string;
  kind: OutcomeKind;
  source: OutcomeSource;
}

/** 一个岗位×场景的战绩计数；比率由 trackMetric 按计数现算。 */
export interface RoleScenarioRecord {
  roleId: string;
  scenarioId: string;
  completed: number;
  qcHits: number;
  corrected: number;
  adoptions: number;
  opportunities: number;
}

/** 战绩指标名：完成数，以及 QC 命中率、被纠正率、知识采用率三个比率。 */
export type TrackMetric = 'completed' | 'qcHitRate' | 'correctedRate' | 'adoptionRate';

/** 可进入战绩的结局来源：控制面结局、验证域回执、人的纠正；OTHER（如模型自述）不计。 */
const TRUSTED_SOURCES: ReadonlySet<OutcomeSource> = new Set([
  'CONTROL_PLANE', 'VALIDATION_RECEIPT', 'HUMAN_CORRECTION',
]);

/** 按岗位+场景累计可信来源的结局事实；角色或场景不匹配、来源不可信的事实一律跳过。 */
export function buildTrackRecord(
  outcomes: readonly OutcomeFact[],
  roleId: string,
  scenarioId: string,
): RoleScenarioRecord {
  const record: RoleScenarioRecord = {
    roleId, scenarioId, completed: 0, qcHits: 0, corrected: 0, adoptions: 0, opportunities: 0,
  };
  for (const fact of outcomes) {
    if (fact.roleId !== roleId || fact.scenarioId !== scenarioId) continue;
    if (!TRUSTED_SOURCES.has(fact.source)) continue;
    switch (fact.kind) {
      case 'COMPLETED': record.completed += 1; break;
      case 'QC_HIT': record.qcHits += 1; break;
      case 'CORRECTED': record.corrected += 1; break;
      case 'ADOPTED': record.adoptions += 1; break;
      case 'OPPORTUNITY': record.opportunities += 1; break;
    }
  }
  return record;
}

/** 取比率：分母为 0 返回 null，表示如实无数据而不是 0。 */
const ratio = (numerator: number, denominator: number): number | null =>
  denominator === 0 ? null : numerator / denominator;

/** 取一个战绩指标：completed 是计数（零返回 0）；三个比率的分母为 0 时返回 null。 */
export function trackMetric(record: RoleScenarioRecord, metric: TrackMetric): number | null {
  switch (metric) {
    case 'completed': return record.completed;
    case 'qcHitRate': return ratio(record.qcHits, record.completed);
    case 'correctedRate': return ratio(record.corrected, record.completed);
    case 'adoptionRate': return ratio(record.adoptions, record.opportunities);
  }
}

/** 经验档位：按战绩推导；档位通过 tierAdjustmentOf 调整队形与自治档（ROL-07），
 *  与自治档 A1–A3 是两个可联动的维度而不是彼此隔离。 */
export type ExperienceLevel = 'junior' | 'senior' | 'expert';

/** 经验档位全集（预登记，顺序即由低到高）；角色卡声明同此集合。 */
export const EXPERIENCE_LEVELS: readonly ExperienceLevel[] = ['junior', 'senior', 'expert'];

/** 经验档位阈值：预登记常量，可由调用方显式覆盖；内核不按数据猜门槛。 */
export interface ExperienceThresholds {
  /** 进入初阶所需的最少完成数。 */
  juniorCompleted: number;
  /** 进入资深所需的最少完成数。 */
  seniorCompleted: number;
  /** 资深允许的被纠正率上限（严格低于）。 */
  seniorCorrectedRate: number;
  /** 进入专家所需的最少完成数。 */
  expertCompleted: number;
  /** 专家允许的被纠正率上限（严格低于）。 */
  expertCorrectedRate: number;
  /** 专家所需的最低 QC 命中率（达到或等于）。 */
  expertQcHitRate: number;
}

/** 预登记默认阈值：完成数 5/15/30，被纠正率 0.2/0.1，专家 QC 命中率 0.2。 */
export const EXPERIENCE_THRESHOLDS: ExperienceThresholds = {
  juniorCompleted: 5,
  seniorCompleted: 15,
  seniorCorrectedRate: 0.2,
  expertCompleted: 30,
  expertCorrectedRate: 0.1,
  expertQcHitRate: 0.2,
};

/** 按战绩推导经验档位：未达初阶完成数或缺少比率时返回 null（数据不足，不猜）；
 *  否则从低到高取满足的最高档，阈值全部来自预登记常量。 */
export function experienceLevelOf(
  record: RoleScenarioRecord,
  thresholds: ExperienceThresholds = EXPERIENCE_THRESHOLDS,
): ExperienceLevel | null {
  if (record.completed < thresholds.juniorCompleted) return null;
  const correctedRate = trackMetric(record, 'correctedRate');
  const qcHitRate = trackMetric(record, 'qcHitRate');
  if (correctedRate === null || qcHitRate === null) return null;
  if (record.completed >= thresholds.expertCompleted
    && correctedRate < thresholds.expertCorrectedRate
    && qcHitRate >= thresholds.expertQcHitRate) {
    return 'expert';
  }
  if (record.completed >= thresholds.seniorCompleted
    && correctedRate < thresholds.seniorCorrectedRate) {
    return 'senior';
  }
  return 'junior';
}

/** 经验档位对队形与自治档的调整：初阶收紧一档并转生产—QC 独立复核，资深按声明，
 *  专家放宽一档并转单人直达；未知档位不调整（不猜）。 */
export interface ExperienceTierAdjustment {
  tier: ExperienceLevel | null;
  /** 自治档平移：-1 收紧、0 不变、+1 放宽（调用方再套动作区间与租户上限）。 */
  autonomyDelta: -1 | 0 | 1;
  /** 建议队形：未给出时沿用场景声明。 */
  formation: 'single-direct' | 'production-qc' | undefined;
  /** 是否必须带独立复核。 */
  requiresIndependentReview: boolean;
  basis: string[];
}

/** 按经验档位给出队形与自治档调整（ROL-07）：纯函数、不读时钟；未知档位不调整。 */
export function tierAdjustmentOf(tier: ExperienceLevel | null): ExperienceTierAdjustment {
  switch (tier) {
    case 'junior':
      return {
        tier, autonomyDelta: -1, formation: 'production-qc', requiresIndependentReview: true,
        basis: ['ROLE_TIER_JUNIOR', 'FORMATION_PRODUCTION_QC', 'AUTONOMY_TIGHTENED_ONE_LEVEL'],
      };
    case 'expert':
      return {
        tier, autonomyDelta: 1, formation: 'single-direct', requiresIndependentReview: false,
        basis: ['ROLE_TIER_EXPERT', 'FORMATION_SINGLE_DIRECT', 'AUTONOMY_RELAXED_ONE_LEVEL'],
      };
    case 'senior':
      return {
        tier, autonomyDelta: 0, formation: undefined, requiresIndependentReview: false,
        basis: ['ROLE_TIER_SENIOR', 'FORMATION_AS_DECLARED'],
      };
    default:
      return {
        tier: null, autonomyDelta: 0, formation: undefined, requiresIndependentReview: false,
        basis: ['ROLE_TIER_UNKNOWN', 'FORMATION_AS_DECLARED'],
      };
  }
}

/** 按档位调整平移自治档（A0–A3 边界钳制）；只做机械平移，区间与租户上限由调用方再判定。 */
export function shiftAutonomyByTier(level: AutonomyLevel, delta: -1 | 0 | 1): AutonomyLevel {
  const index = Math.min(LEVELS.length - 1, Math.max(0, levelIndex(level) + delta));
  return LEVELS[index];
}

/** 自治调整阈值：由具名管理员配置，内核只读不写。 */
export interface AutonomyThresholds {
  /** 放宽所需的最少完成数。 */
  relaxCompleted: number;
  /** 放宽允许的被纠正率上限（严格低于才放宽）。 */
  relaxCorrectedRate: number;
  /** 收紧触发的被纠正率下限（达到或超过即收紧）。 */
  tightenCorrectedRate: number;
}

/** 动作类别：交付放行 A1↔A2，其余动作 A2↔A3。 */
export type TrackAction = 'release' | 'other';

/** 调整结论：档位、方向与命中的条件名。 */
export interface AdjustedLevel {
  level: AutonomyLevel;
  direction: 'RELAXED' | 'TIGHTENED' | 'UNCHANGED' | 'RESET';
  basis: string[];
}

/** 调整输入：初始档、动作、租户上限、战绩、阈值与验证器/模型路由是否已变更。 */
interface AdjustAutonomyInput {
  base: AutonomyLevel;
  action: TrackAction;
  tenantCap: AutonomyLevel;
  record: RoleScenarioRecord;
  thresholds: AutonomyThresholds;
  environmentChanged: boolean;
}

export interface LevelRange {
  readonly min: AutonomyLevel;
  readonly max: AutonomyLevel;
}

const LEVELS: readonly AutonomyLevel[] = ['A0', 'A1', 'A2', 'A3'];

/** 动作允许的档位区间：放行 A1–A2，其余动作 A2–A3。 */
export const ACTION_RANGES: Record<TrackAction, LevelRange> = {
  release: { min: 'A1', max: 'A2' },
  other: { min: 'A2', max: 'A3' },
};

/** 档位序号：A0=0…A3=3，用于比较宽严。 */
const levelIndex = (level: AutonomyLevel): number => LEVELS.indexOf(level);

/** 档位是否落在动作允许区间内（含两端）。 */
const inRange = (level: AutonomyLevel, range: LevelRange): boolean =>
  levelIndex(level) >= levelIndex(range.min) && levelIndex(level) <= levelIndex(range.max);

/** 区间内平移一档；已到边界返回 undefined。 */
const shiftWithinRange = (
  level: AutonomyLevel,
  delta: -1 | 1,
  range: LevelRange,
): AutonomyLevel | undefined => {
  const targetIndex = levelIndex(level) + delta;
  if (targetIndex < 0 || targetIndex >= LEVELS.length) return undefined;
  const target = LEVELS[targetIndex];
  return inRange(target, range) ? target : undefined;
};

/** 收紧一档；区间下界或越界时保持不动并说明原因。 */
const tighten = (input: AdjustAutonomyInput, range: LevelRange): AdjustedLevel => {
  const next = shiftWithinRange(input.base, -1, range);
  if (next === undefined) {
    return {
      level: input.base,
      direction: 'UNCHANGED',
      basis: ['CORRECTED_RATE_AT_OR_ABOVE_TIGHTEN_THRESHOLD', 'ACTION_RANGE_LOWER_BOUND'],
    };
  }
  return {
    level: next,
    direction: 'TIGHTENED',
    basis: ['CORRECTED_RATE_AT_OR_ABOVE_TIGHTEN_THRESHOLD', 'ACTION_RANGE_TIGHTEN_APPLIED'],
  };
};

/** 按战绩在动作区间与租户上限内调整档位；环境变更（验证器或模型路由）一律回初始档。 */
export function adjustedAutonomyLevel(input: AdjustAutonomyInput): AdjustedLevel {
  const range = ACTION_RANGES[input.action];
  if (!range || levelIndex(input.base) < 0 || levelIndex(input.tenantCap) < 0) {
    return { level: 'A0', direction: 'TIGHTENED', basis: ['INVALID_POLICY_LIMIT'] };
  }
  const ceiling = Math.min(levelIndex(input.tenantCap), levelIndex(range.max));
  if (levelIndex(input.base) > ceiling) {
    const reason = levelIndex(input.tenantCap) <= levelIndex(range.max)
      ? 'TENANT_CAP_REACHED' : 'ACTION_RANGE_UPPER_BOUND';
    return {
      level: LEVELS[ceiling], direction: input.environmentChanged ? 'RESET' : 'TIGHTENED',
      basis: input.environmentChanged ? ['ENVIRONMENT_CHANGED', reason] : [reason],
    };
  }
  if (input.environmentChanged) {
    return { level: input.base, direction: 'RESET', basis: ['ENVIRONMENT_CHANGED'] };
  }
  if (!inRange(input.base, range)) {
    return { level: input.base, direction: 'UNCHANGED', basis: ['BASE_OUTSIDE_ACTION_RANGE'] };
  }
  const correctedRate = trackMetric(input.record, 'correctedRate');
  if (correctedRate !== null && correctedRate >= input.thresholds.tightenCorrectedRate) {
    return tighten(input, range);
  }
  const relaxable = input.record.completed >= input.thresholds.relaxCompleted
    && correctedRate !== null
    && correctedRate < input.thresholds.relaxCorrectedRate;
  if (!relaxable) {
    return { level: input.base, direction: 'UNCHANGED', basis: ['NO_THRESHOLD_MET'] };
  }
  const next = shiftWithinRange(input.base, 1, range);
  if (next === undefined) {
    return {
      level: input.base,
      direction: 'UNCHANGED',
      basis: ['COMPLETED_THRESHOLD_MET', 'CORRECTED_RATE_BELOW_RELAX_THRESHOLD', 'ACTION_RANGE_UPPER_BOUND'],
    };
  }
  if (levelIndex(next) > levelIndex(input.tenantCap)) {
    return {
      level: input.base,
      direction: 'UNCHANGED',
      basis: ['COMPLETED_THRESHOLD_MET', 'CORRECTED_RATE_BELOW_RELAX_THRESHOLD', 'TENANT_CAP_REACHED'],
    };
  }
  return {
    level: next,
    direction: 'RELAXED',
    basis: ['COMPLETED_THRESHOLD_MET', 'CORRECTED_RATE_BELOW_RELAX_THRESHOLD', 'ACTION_RANGE_RELAX_APPLIED'],
  };
}

/** 阈值只能由具名管理员修改：操作者岗位与管理员岗位不一致时抛 AUTONOMY_THRESHOLD_FORBIDDEN。 */
export function assertThresholdsEditable(input: { actorRole: string; adminRole: string }): void {
  if (input.actorRole !== input.adminRole) {
    throw new InputChangeError('AUTONOMY_THRESHOLD_FORBIDDEN');
  }
}
