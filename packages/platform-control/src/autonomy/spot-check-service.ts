/** 抽检采样服务：把三个来源的候选按租户策略抽成样本并落库，写一条操作审计。
 *  入口只做编排——取数在 spot-check-candidates.ts、写入在 spot-check-store.ts；本模块不判档位、
 *  不接 http/service/scheduler，误判处置由后续任务接线。异常自动处置不走比例，全部入选。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { selectForSpotCheck, type SpotCandidate, type SpotCheckPolicy } from '@ec-clinical/platform-runtime';
import {
  autoDispositionCandidates,
  decisionAuditCandidates,
  decisionPackageCandidates,
  type SpotCandidateBatch,
  type SpotCandidateRef,
} from './spot-check-candidates.js';
import {
  spotCheckInsert,
  type SpotCheckReason,
  type SpotCheckRecord,
} from './spot-check-store.js';

/** 采样依赖：库、策略取用、时钟与操作审计。actor 缺省用模块内的采样主体名。 */
export interface SpotCheckServiceDeps {
  db: PgConnection;
  /** 每次采样现取策略：租户改比例后下一轮即生效。 */
  policyOf(): SpotCheckPolicy;
  now(): string;
  audit(actor: string, action: string, target: string, details: unknown): void;
  /** 采样审计的 actor；缺省取 SPOT_CHECK_ACTOR。 */
  actor?: string;
}

/** 采样审计的缺省执行主体名。 */
export const SPOT_CHECK_ACTOR = 'spot-check-sampler';

/** 采样结果：sampled 为落库条数、candidates 为参与抽取的候选数、byReason 为各原因的入选条数。 */
export interface SpotCheckSampleResult {
  sampled: number;
  candidates: number;
  byReason: Partial<Record<SpotCheckReason, number>>;
}

/** 单轮每个来源的读取上限。 */
const DEFAULT_LIMIT = 50;

/** 一轮候选的收集结果：来源引用总表、参与比例抽样的候选、异常处置直接入选的候选与候选总数。 */
interface CollectedCandidates {
  refs: Map<string, SpotCandidateRef>;
  proportional: SpotCandidate[];
  forced: Array<{ candidate: SpotCandidate; reason: SpotCheckReason }>;
  total: number;
}

/** 把三个来源的候选合并成一轮：异常处置与 NFR-09 阈值达标的包直接入选，其余交给比例抽样；
 *  引用按 decisionId 归并。 */
function collectCandidates(db: PgConnection, limit: number): CollectedCandidates {
  const batches: SpotCandidateBatch[] = [
    decisionAuditCandidates(db, limit),
    decisionPackageCandidates(db, limit),
    autoDispositionCandidates(db, limit),
  ];
  const refs = new Map<string, SpotCandidateRef>();
  const proportional: SpotCandidate[] = [];
  const forced: CollectedCandidates['forced'] = [];
  let total = 0;
  for (const batch of batches) {
    for (const candidate of batch.candidates) {
      total += 1;
      const ref = batch.refs.get(candidate.decisionId);
      if (ref === undefined) continue;
      refs.set(candidate.decisionId, ref);
      if (ref.forcedReason !== undefined) {
        forced.push({ candidate, reason: ref.forcedReason });
        continue;
      }
      proportional.push(candidate);
    }
  }
  return { refs, proportional, forced, total };
}

/** 入选候选 + 来源引用 → 待插入的样本行；sampleId 由来源唯一确定，重复写入由主键拦住。 */
const recordOf = (
  candidate: SpotCandidate,
  ref: SpotCandidateRef,
  reason: SpotCheckReason,
  sampledAt: string,
): SpotCheckRecord => ({
  sampleId: `spot:${ref.sourceKind}:${ref.sourceRef}`,
  sourceKind: ref.sourceKind,
  sourceRef: ref.sourceRef,
  runId: ref.runId ?? null,
  workId: ref.workId ?? null,
  action: ref.action ?? null,
  // 落库记真实路由层级：决定包来源恒为 A1，其余取候选档位。
  level: ref.storedLevel ?? candidate.level,
  roleId: candidate.roleId ?? null,
  scenarioId: candidate.scenarioId ?? null,
  subject: ref.subject,
  reason,
  sampledAt,
  status: 'PENDING',
  verdictBy: null,
  verdictAt: null,
  verdictNote: null,
  planJson: null,
  appliedAt: null,
});

/** 采样主体：只暴露 sample 一个方法，依赖在构造时固定。 */
export class SpotCheckService {
  constructor(private readonly deps: SpotCheckServiceDeps) {}

  /** 采样一轮：三个来源各取最多 limit 条 → 异常处置直接入选、其余交内核比例抽样 →
   *  逐条落库（已采样来源在适配器里已被跳过）→ 写一条 SPOT_CHECK_SAMPLED 操作审计。
   *  同一策略与同一库状态下重复调用不再产生新行。 */
  sample(limit: number = DEFAULT_LIMIT): SpotCheckSampleResult {
    const { db } = this.deps;
    const collected = collectCandidates(db, limit);
    const selection = selectForSpotCheck(collected.proportional, this.deps.policyOf());
    const picked: Array<{ candidate: SpotCandidate; reason: SpotCheckReason }> = [
      ...collected.forced,
      ...selection.selected.map((candidate) => ({
        candidate,
        reason: (selection.reasons[candidate.decisionId] ?? 'RANDOM') as SpotCheckReason,
      })),
    ];
    const sampledAt = this.deps.now();
    const byReason: Partial<Record<SpotCheckReason, number>> = {};
    let sampled = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { candidate, reason } of picked) {
        const ref = collected.refs.get(candidate.decisionId);
        if (ref === undefined) continue;
        spotCheckInsert(db, recordOf(candidate, ref, reason, sampledAt));
        sampled += 1;
        byReason[reason] = (byReason[reason] ?? 0) + 1;
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
      throw error;
    }
    this.deps.audit(this.deps.actor ?? SPOT_CHECK_ACTOR, 'SPOT_CHECK_SAMPLED', 'spot_checks', {
      sampled,
      candidates: collected.total,
      byReason,
      sampledAt,
    });
    return { sampled, candidates: collected.total, byReason };
  }
}

/** 抽检采样服务工厂：与其它数据服务同形，返回持有依赖的实例。 */
export function createSpotCheckService(deps: SpotCheckServiceDeps): SpotCheckService {
  return new SpotCheckService(deps);
}
