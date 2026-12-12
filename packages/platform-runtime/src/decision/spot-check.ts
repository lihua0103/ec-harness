/** A2/A3 抽检：按档位比例做确定性抽样，同意率异常高或审阅时长异常短强制入检；误判给出四步处置计划与降一档。
 *  纯函数：不改入参、同一输入同一输出；策略解析不符抛 SpotCheckError（带 code）；本文件不碰审计与存储。 */
import { createHash } from 'node:crypto';
import type { AutonomyLevel } from './decision-policy.js';

/** 同意率异常高的阈值：候选同意率严格高于该值（95%）即强制抽检。 */
export const HIGH_APPROVAL_RATE = 0.95;

/** 审阅时长异常短的阈值（毫秒）：低于该值（2 分钟）即强制抽检。 */
export const SHORT_REVIEW_MS = 120000;

/** 抽检领域错误：code 为机器可读的错误码（如 SPOT_CHECK_SEED_MISSING）。 */
export class SpotCheckError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

/** 抽检策略：各档位的抽检比例（0–1，未配置按 1 全检）与确定性抽样用的种子。 */
export interface SpotCheckPolicy {
  rateByLevel: { A2?: number; A3?: number };
  seed: string;
}

/** 抽检候选：一条 A2/A3 决定及其可选的角色、场景、同意率与审阅时长（毫秒）。 */
export interface SpotCandidate {
  decisionId: string;
  level: AutonomyLevel;
  roleId?: string;
  scenarioId?: string;
  approvedRate?: number;
  reviewMillis?: number;
}

/** 抽检结果：入选候选按 decisionId 字典序，reasons 以 decisionId 为键给出入选原因。 */
export interface SpotSelection {
  selected: SpotCandidate[];
  reasons: Record<string, 'RANDOM' | 'HIGH_APPROVAL_RATE' | 'SHORT_REVIEW'>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 解析抽检策略：seed 缺失或为空串抛 SPOT_CHECK_SEED_MISSING；比例不是 0–1 的数抛 SPOT_CHECK_RATE_INVALID。 */
export function parseSpotCheckPolicy(value: unknown): SpotCheckPolicy {
  if (!isPlainObject(value) || typeof value['seed'] !== 'string' || value['seed'].length === 0) {
    throw new SpotCheckError('SPOT_CHECK_SEED_MISSING', '抽检策略缺少非空 seed');
  }
  const rawRates = value['rateByLevel'];
  if (rawRates !== undefined && !isPlainObject(rawRates)) {
    throw new SpotCheckError('SPOT_CHECK_RATE_INVALID', '抽检比例必须是对象');
  }
  const rateByLevel: { A2?: number; A3?: number } = {};
  const source = rawRates === undefined ? {} : rawRates;
  for (const level of ['A2', 'A3'] as const) {
    const rate = source[level];
    if (rate === undefined) continue;
    if (typeof rate !== 'number' || rate < 0 || rate > 1) {
      throw new SpotCheckError('SPOT_CHECK_RATE_INVALID', `档位 ${level} 的抽检比例必须是 0 到 1 的数`);
    }
    rateByLevel[level] = rate;
  }
  return { rateByLevel, seed: value['seed'] };
}

/** 确定性抽样的哈希：sha256(seed + '\n' + decisionId) 前 4 字节转无符号整数再除以 2^32，落在 [0,1)。 */
export function spotHash(seed: string, decisionId: string): number {
  const digest = createHash('sha256').update(`${seed}\n${decisionId}`, 'utf8').digest();
  return digest.readUInt32BE(0) / 0x100000000;
}

/** 档位的抽检比例：策略未配置该档时按 1 处理，即该档全检。 */
const rateFor = (policy: SpotCheckPolicy, level: 'A2' | 'A3'): number =>
  level === 'A2' ? (policy.rateByLevel.A2 ?? 1) : (policy.rateByLevel.A3 ?? 1);

/** 强制入检原因（NFR-09 两条件或）：同意率高于 95% 优先记 HIGH_APPROVAL_RATE，
 *  其次审阅时长低于 2 分钟记 SHORT_REVIEW，否则不强制。 */
const forcedReason = (candidate: SpotCandidate): 'HIGH_APPROVAL_RATE' | 'SHORT_REVIEW' | undefined => {
  if (candidate.approvedRate !== undefined && candidate.approvedRate > HIGH_APPROVAL_RATE) return 'HIGH_APPROVAL_RATE';
  if (candidate.reviewMillis !== undefined && candidate.reviewMillis < SHORT_REVIEW_MS) return 'SHORT_REVIEW';
  return undefined;
};

const byDecisionId = (a: SpotCandidate, b: SpotCandidate): number => {
  if (a.decisionId !== b.decisionId) return a.decisionId < b.decisionId ? -1 : 1;
  return 0;
};

/** 从候选中选出抽检对象：只考虑 A2/A3；异常项强制入检，其余按档位比例确定性抽样记 RANDOM。
 *  入参顺序不影响结果，输出按 decisionId 字典序；同一输入两次调用结果一致。 */
export function selectForSpotCheck(candidates: readonly SpotCandidate[], policy: SpotCheckPolicy): SpotSelection {
  const selected: SpotCandidate[] = [];
  const reasons: SpotSelection['reasons'] = {};
  for (const candidate of candidates) {
    if (candidate.level !== 'A2' && candidate.level !== 'A3') continue;
    const reason = forcedReason(candidate)
      ?? (spotHash(policy.seed, candidate.decisionId) < rateFor(policy, candidate.level) ? 'RANDOM' : undefined);
    if (reason === undefined) continue;
    selected.push(candidate);
    reasons[candidate.decisionId] = reason;
  }
  selected.sort(byDecisionId);
  return { selected, reasons };
}

/** 降一档：A3→A2、A2→A1、A1→A0；A0 保持 A0。 */
export function downgradeOneLevel(level: AutonomyLevel): AutonomyLevel {
  const next: Record<AutonomyLevel, AutonomyLevel> = { A0: 'A0', A1: 'A0', A2: 'A1', A3: 'A2' };
  return next[level];
}

/** 误判处置计划：A1 决定包、挂起的下游对象、回滚目标、角色×场景降档与学习个案。 */
export interface MisjudgmentPlan {
  createA1Package: { subject: string; evidenceRefs: string[] };
  suspendDownstream: string[];
  rollback: { decisionId: string };
  downgrade: { roleId: string; scenarioId: string; from: AutonomyLevel; to: AutonomyLevel };
  learningCase: { subject: string; rootCause: string; evidenceRefs: string[] };
}

/** 误判处置入参：被判误判的决定、其档位与角色×场景、主题、下游对象、证据引用与根因。 */
export interface MisjudgmentInput {
  decisionId: string;
  level: AutonomyLevel;
  roleId: string;
  scenarioId: string;
  subject: string;
  downstreamObjectIds: readonly string[];
  evidenceRefs: readonly string[];
  rootCause: string;
}

/** 生成误判处置计划：回滚该决定、该角色×场景降一档（from 取传入档位）、生成 A1 决定包、挂起下游，
 *  并把根因写成学习个案；四步同时给出，入参数组复制进结果不改入参。 */
export function planMisjudgment(input: MisjudgmentInput): MisjudgmentPlan {
  return {
    createA1Package: { subject: input.subject, evidenceRefs: [...input.evidenceRefs] },
    suspendDownstream: [...input.downstreamObjectIds],
    rollback: { decisionId: input.decisionId },
    downgrade: { roleId: input.roleId, scenarioId: input.scenarioId, from: input.level, to: downgradeOneLevel(input.level) },
    learningCase: { subject: input.subject, rootCause: input.rootCause, evidenceRefs: [...input.evidenceRefs] },
  };
}
