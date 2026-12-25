/** 步骤认领、结果提交与 UNKNOWN 证据处置：RUN-01/RUN-02 的槽位互斥、尝试上限与租约版本——
 *  runId 即认领凭据，每次新尝试对应一次新认领；过期 worker 晚到不产生第二次有效提交；
 *  UNKNOWN 占用槽位，须按证据收口（架构：任何死局都有打破机制）。 */

import {
  Formation, FormationErrorCode, FormationResult, FormationStep, ResolutionDisposition, StepOutcome,
  MAX_STEP_ATTEMPTS, deepFreezeFormation, dependencySatisfied, findStep, replaceStep,
} from './formation-state.js';

const applyOutcome = (
  step: FormationStep,
  request: { outcome: StepOutcome; outputRevision?: string; inputRevision?: string },
): FormationStep => {
  const next = { ...step };
  if (request.outcome === 'DONE') {
    next.state = 'DONE';
    next.outputRevision = request.outputRevision;
    next.inputRevision = request.inputRevision;
    next.activeRunId = undefined;
    return next;
  }
  if (request.outcome === 'UNKNOWN') {
    // UNKNOWN 占用槽位：保留 activeRunId，以便同一认领按证据处置收口。
    next.state = 'UNKNOWN';
    return next;
  }
  next.state = request.outcome === 'FAILED' ? 'FAILED' : 'CANCELLED';
  next.activeRunId = undefined;
  return next;
};

const claimableRefusal = (formation: Formation, step: FormationStep): FormationErrorCode | undefined => {
  if (formation.cancelRequested) return 'STEP_NOT_READY';
  if (step.state === 'RUNNING' || step.state === 'UNKNOWN') return 'STEP_SLOT_OCCUPIED';
  if (step.state === 'FAILED') {
    return step.attempts >= MAX_STEP_ATTEMPTS ? 'STEP_ATTEMPT_EXHAUSTED' : undefined;
  }
  if (step.state !== 'PENDING') return 'STEP_NOT_READY';
  if (!dependencySatisfied(formation, step)) return 'STEP_NOT_READY';
  return undefined;
};

/** 认领步骤：槽位被 RUNNING/UNKNOWN 占用、依赖未满足或尝试已耗尽即拒绝；成功置 RUNNING 并登记租约 runId。 */
export function claimStep(formation: Formation, request: { stepId: string; runId: string }): FormationResult {
  const step = findStep(formation, request.stepId);
  if (!step) return { ok: false, code: 'STEP_NOT_FOUND' };
  const refusal = claimableRefusal(formation, step);
  if (refusal !== undefined) return { ok: false, code: refusal };
  const claimed = replaceStep(formation, request.stepId, (item) => ({
    ...item,
    state: 'RUNNING',
    activeRunId: request.runId,
    attempts: item.attempts + 1,
  }));
  return { ok: true, formation: claimed };
}

/** 提交步骤结果：runId 必须等于 activeRunId；过期 worker 晚到返回 STALE_ATTEMPT_SUBMISSION 且状态不变；
 *  步骤须处于 RUNNING（UNKNOWN 租约仍在，须按证据走 resolveUnknownStep 收口，否则返回 STEP_NOT_RUNNING）；
 *  DONE 时一并记录 inputRevision（该步消费的输入修订，供稿步骤即主笔草稿的修订）。 */
export function markStep(
  formation: Formation,
  request: { stepId: string; runId: string; outcome: StepOutcome; outputRevision?: string; inputRevision?: string },
): FormationResult {
  const step = findStep(formation, request.stepId);
  if (!step) return { ok: false, code: 'STEP_NOT_FOUND' };
  if (step.activeRunId === undefined || step.activeRunId !== request.runId) {
    return { ok: false, code: 'STALE_ATTEMPT_SUBMISSION' };
  }
  if (step.state !== 'RUNNING') return { ok: false, code: 'STEP_NOT_RUNNING' };
  const marked = replaceStep(formation, request.stepId, (item) => applyOutcome(item, request));
  return { ok: true, formation: marked };
}

/** 按证据处置 UNKNOWN 步骤：runId 须等于 activeRunId（否则 STALE_ATTEMPT_SUBMISSION）、evidenceRef
 *  非空（否则 RESOLUTION_EVIDENCE_REQUIRED）、步骤须处于 UNKNOWN（否则 STEP_NOT_UNKNOWN）；
 *  处置为 FAILED 后可按既有重试规则再认领，处置为 DONE 记输出修订并清空租约；同时写入 resolutions 记录。 */
export function resolveUnknownStep(
  formation: Formation,
  request: {
    stepId: string;
    runId: string;
    disposition: ResolutionDisposition;
    evidenceRef: string;
    outputRevision?: string;
  },
): FormationResult {
  const step = findStep(formation, request.stepId);
  if (!step) return { ok: false, code: 'STEP_NOT_FOUND' };
  if (step.activeRunId === undefined || step.activeRunId !== request.runId) {
    return { ok: false, code: 'STALE_ATTEMPT_SUBMISSION' };
  }
  if (request.evidenceRef.length === 0) return { ok: false, code: 'RESOLUTION_EVIDENCE_REQUIRED' };
  if (step.state !== 'UNKNOWN') return { ok: false, code: 'STEP_NOT_UNKNOWN' };
  const resolved = replaceStep(formation, request.stepId, (item) => ({
    ...item,
    state: request.disposition,
    activeRunId: undefined,
    outputRevision: request.disposition === 'DONE' ? request.outputRevision : item.outputRevision,
  }));
  const next: Formation = {
    ...resolved,
    resolutions: [
      ...resolved.resolutions,
      { stepId: request.stepId, disposition: request.disposition, evidenceRef: request.evidenceRef },
    ],
  };
  return { ok: true, formation: deepFreezeFormation(next) };
}
