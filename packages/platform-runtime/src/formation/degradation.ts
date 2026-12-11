/** 降级处置（FAL-05）：供稿步骤重试耗尽后按场景可降级角色表由补位角色接管；主笔、整合、
 *  独立复核与确定性校验步骤不在可降级表内，天然不可降级（架构：复核与确定性校验不在降级之列）。 */

import {
  Formation, FormationResult, MAX_STEP_ATTEMPTS, deepFreezeFormation, findStep, replaceStep,
} from './formation-state.js';

/** 降级步骤：仅可降级表中处于待降级（重试耗尽）的供稿步骤可降；未获准拒绝；成功记 DEGRADED 并写入缺岗标注。 */
export function degradeStep(formation: Formation, request: { stepId: string; approved: boolean }): FormationResult {
  const step = findStep(formation, request.stepId);
  if (!step) return { ok: false, code: 'STEP_NOT_FOUND' };
  const substitute: string | undefined = formation.degradable[request.stepId];
  if (step.kind !== 'contribution' || substitute === undefined) {
    return { ok: false, code: 'STEP_NOT_DEGRADABLE' };
  }
  if (!request.approved) return { ok: false, code: 'DEGRADATION_NOT_APPROVED' };
  if (step.state !== 'FAILED' || step.attempts < MAX_STEP_ATTEMPTS) {
    return { ok: false, code: 'DEGRADATION_NOT_PENDING' };
  }
  const replaced = replaceStep(formation, request.stepId, (item) => ({
    ...item,
    state: 'DEGRADED',
    degradedTo: substitute,
    activeRunId: undefined,
  }));
  const degraded: Formation = {
    ...replaced,
    degradations: [
      ...replaced.degradations,
      { stepId: request.stepId, fromRoleId: step.roleId, degradedTo: substitute, vacancyNoted: true },
    ],
  };
  return { ok: true, formation: deepFreezeFormation(degraded) };
}
