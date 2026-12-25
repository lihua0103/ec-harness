/** 队形视图纯数据整理：步骤状态摘要与评分侧 runId（lead 步优先，否则首个有 runId 的步骤）。 */

export function formationStepsSummary(view) {
  const steps = Array.isArray(view?.steps) ? view.steps : [];
  return steps.map((step) => ({
    stepId: step?.stepId ?? null,
    roleId: step?.roleId ?? null,
    state: step?.state ?? null,
    runId: step?.runId ?? null,
    lastReason: step?.lastReason ?? null,
  }));
}

/** CR05（A8）：评分侧 runId 只取真实运行标识（lead 步优先，其次首个带 runId 的步骤）；
 *  没有真实 runId 或遇到占位 'scoring' 一律返回 null，由调用方拒绝（不得回退 workId/scoring 占位）。 */
export function pickFormationRunId(view) {
  const steps = Array.isArray(view?.steps) ? view.steps : [];
  const lead = steps.find((step) => step?.stepId === 'lead')
    ?? steps.find((step) => typeof step?.runId === 'string' && step.runId.trim());
  const runId = typeof lead?.runId === 'string' ? lead.runId.trim() : '';
  if (!runId || runId === 'scoring') return null;
  return runId;
}

export function formatStepStates(view) {
  const steps = Array.isArray(view?.steps) ? view.steps : [];
  return steps.map((step) => `${step.stepId}:${step.state}`).join(' ');
}
