/** 收尾与取消：assertFinalizable 把候选放行门禁落成纯校验；cancelFormation 记录 Work 级
 *  持久取消意图，PENDING 一律跳过，进行中的步骤由各 Run 按取消结果自行收口。 */

import {
  Formation, FormationCheck, FormationResult, FormationStep, StepState,
  copyFormation, deepFreezeFormation,
} from './formation-state.js';

const FINAL_STATES: readonly StepState[] = ['DONE', 'DEGRADED', 'SKIPPED'];

const reviewPassed = (
  review: FormationStep | undefined,
  reviewOutputRevision: string | undefined,
  candidateRevision: string,
): boolean =>
  review !== undefined && review.state === 'DONE' && reviewOutputRevision === candidateRevision;

/** 收尾门禁：全部步骤终态（DONE/DEGRADED/SKIPPED）；有独立复核步骤时，复核 FAILED 即不可放行
 *  （优先于终态检查），复核须 DONE 且其输出修订等于候选修订，否则 REVIEW_STALE；
 *  单步骤队形无复核步骤（inferStepKinds 仅授 lead），复核门跳过，其余门禁照查；来源清单不全不可收尾。 */
export function assertFinalizable(
  formation: Formation,
  evidence: { candidateRevision: string; reviewOutputRevision?: string; sourceListComplete: boolean },
): FormationCheck {
  const review = formation.steps.find((step) => step.kind === 'review');
  if (review !== undefined && review.state === 'FAILED') {
    return { ok: false, code: 'REVIEW_FAILED_NOT_RELEASABLE' };
  }
  for (const step of formation.steps) {
    if (!FINAL_STATES.includes(step.state)) return { ok: false, code: 'STEPS_NOT_TERMINAL' };
  }
  if (review !== undefined && !reviewPassed(review, evidence.reviewOutputRevision, evidence.candidateRevision)) {
    return { ok: false, code: review.state === 'DONE' ? 'REVIEW_STALE' : 'REVIEW_FAILED_NOT_RELEASABLE' };
  }
  if (!evidence.sourceListComplete) return { ok: false, code: 'SOURCE_LIST_INCOMPLETE' };
  return { ok: true };
}

/** 取消队形：置 cancelRequested，PENDING → SKIPPED，RUNNING/UNKNOWN 保留原状态等待按取消结果收口。 */
export function cancelFormation(formation: Formation): FormationResult {
  const next = copyFormation(formation);
  next.cancelRequested = true;
  next.steps = next.steps.map((step) => (step.state === 'PENDING' ? { ...step, state: 'SKIPPED' } : step));
  return { ok: true, formation: deepFreezeFormation(next) };
}
