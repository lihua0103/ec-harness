/** 生产升档重验。摘要用于检测记录错配，不代替可信的评分来源和独立签批。
 *  同修订的评测集持有用例清单，这里只记录下标和判定值，不复制评分引用或调用方其他字段。 */
import { createHash } from 'node:crypto';
import {
  evaluatePromotion, type EvaluationRun, type EvaluationSet, type PromotionVerdict,
} from './evaluation-set.js';
import type { RoleEvaluationRunRecord, RoleEvaluationSetRecord } from './role-evaluation-store.js';

type ArmResult = Pick<EvaluationRun, 'arm' | 'passed' | 'score'> & { index: number };
type Receipt = { version: 2; results: ArmResult[]; digest: string };
type ScoreTarget = Pick<RoleEvaluationSetRecord, 'setId' | 'revision' | 'masterDigest' | 'roleId' | 'scenarioId'>;
/** 独立评分台账由宿主按当前租户和冻结版本查取。查询不接收提交者的分数、结果或签批人。 */
export type ScoreWitnessSource = (target: Readonly<ScoreTarget>) => (ScoreTarget & {
  reviewerId: string;
  recordId: string;
  runs: readonly EvaluationRun[];
}) | undefined;
type StoredVerdict = PromotionVerdict & { evidence?: Receipt };
type Identity = Pick<RoleEvaluationRunRecord, 'runId' | 'actor' | 'createdAt'>;

function missing(): PromotionVerdict {
  return { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' };
}

function checksum(set: RoleEvaluationSetRecord, run: Identity, results: ArmResult[], reviewerId: string, recordId: string): string {
  const { setId, revision, roleId, scenarioId, masterDigest, minSamples, minPassRate, entries } = set;
  return createHash('sha256').update(JSON.stringify([
    'role-evaluation/2', run.runId, run.actor, run.createdAt, reviewerId, recordId,
    setId, revision, roleId, scenarioId, masterDigest, minSamples, minPassRate,
    entries.cases.map(c => [c.caseId, c.roleId, c.scenarioId, c.blindPairWith, c.scoringKeyRef]),
    entries.holdoutCaseIds, results.map(r => [r.index, r.arm, r.passed, r.score]),
  ])).digest('hex');
}

/** 通过的评测已经过 evaluatePromotion 的去重和矛盾结果检查。 */
export function promotionEvidence(
  set: RoleEvaluationSetRecord, run: Identity, rows: readonly EvaluationRun[], source?: ScoreWitnessSource,
): Receipt | undefined {
  const positions = new Map(set.entries.cases.map((item, index) => [item.caseId, index]));
  const unique = new Map<string, ArmResult>();
  for (const { setId, caseId, arm, passed, score } of rows) {
    const index = positions.get(caseId);
    if (setId === set.setId && index !== undefined) {
      unique.set(index + ':' + arm, { index, arm, passed, score });
    }
  }
  const results = [...unique.values()];
  try {
    const { setId, revision, roleId, scenarioId, masterDigest } = set;
    const witness = source?.({ setId, revision, roleId, scenarioId, masterDigest });
    if (witness instanceof Promise) {
      void witness.catch(() => undefined);
      return undefined;
    }
    const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.trim() === v && !v.includes('\0');
    if (!witness || witness.setId !== setId || witness.revision !== revision ||
        witness.masterDigest !== masterDigest || witness.roleId !== roleId || witness.scenarioId !== scenarioId ||
        !id(witness.recordId) || !id(witness.reviewerId) || !id(run.actor) || witness.reviewerId === run.actor ||
        !Array.isArray(witness.runs) || witness.runs.length !== results.length) return undefined;
    for (const row of witness.runs) {
      const index = positions.get(row.caseId);
      const key = index + ':' + row.arm;
      const match = unique.get(key);
      if (row.setId !== setId || !match || row.arm !== match.arm || row.passed !== match.passed ||
          row.score !== match.score) return undefined;
      unique.delete(key);
    }
    if (unique.size !== 0) return undefined;
    return { version: 2, results, digest: checksum(set, run, results, witness.reviewerId, witness.recordId) };
  } catch {
    // 台账不可用、损坏或错误信息包含内部细节时，统一拒绝，绝不采信客户端自报结论。
    return undefined;
  }
}

function parse(text: string): StoredVerdict | undefined {
  try {
    return JSON.parse(text) as StoredVerdict;
  } catch {
    return undefined;
  }
}

/** 运行历史只提供结论。即使读取生产环境留下的记录，也不外发逐臂结果。 */
export function publicVerdict(text: string): PromotionVerdict {
  const value = parse(text);
  if (value?.ok === false && typeof value.code === 'string') return { ok: false, code: value.code };
  if (value?.ok === true && Number.isSafeInteger(value.samples) && value.samples > 0 &&
      Number.isFinite(value.passRate) && value.passRate >= 0 && value.passRate <= 1) {
    return { ok: true, samples: value.samples, passRate: value.passRate };
  }
  return missing();
}

export function recheckPromotion(
  set: RoleEvaluationSetRecord, current: EvaluationSet, run: RoleEvaluationRunRecord, seenCaseIds: readonly string[],
  source?: ScoreWitnessSource,
): PromotionVerdict {
  const summary = publicVerdict(run.verdict);
  if (!summary.ok) return summary;
  const evidence = parse(run.verdict)?.evidence;
  if (run.setId !== set.setId || run.setRevision !== set.revision || run.roleId !== set.roleId ||
      run.scenarioId !== set.scenarioId || run.passRate !== summary.passRate || run.samples !== summary.samples ||
      evidence?.version !== 2 || !Array.isArray(evidence.results) || evidence.results.length !== summary.samples ||
      !evidence.results.every(r => Number.isSafeInteger(r?.index) && r.index >= 0 && r.index < current.cases.length)) return missing();
  const rows = evidence.results.map(({ index, arm, passed, score }) => ({
    setId: set.setId, caseId: current.cases[index].caseId, arm, passed, score,
  }));
  const result = evaluatePromotion({
    set: current, runs: rows, minSamples: set.minSamples, minPassRate: set.minPassRate, seenCaseIds,
  });
  if (!result.ok || result.samples !== summary.samples || result.passRate !== summary.passRate) return missing();
  const verified = promotionEvidence(set, run, rows, source);
  if (!verified || verified.digest !== evidence.digest) return missing();
  return result;
}
