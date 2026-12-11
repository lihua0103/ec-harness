/** 派发就绪与整合门禁：RUN-01 在并发上限内放行 PENDING 步骤；ORC-10 要求当前队形版本所需输入
 *  修订齐备或已记录获准降级才派发整合——每份 DONE 供稿依据的草稿修订须等于主笔当前输出修订
 *  （收到过期稿保持等待），缺一份必需交接保持等待，供稿全部获准降级（缺岗已标注）则放行整合。 */

import {
  Formation, FormationCheck, FormationStep, dependencySatisfied, findStep,
} from './formation-state.js';

/** 就绪步骤：依赖满足（DONE 或 DEGRADED）的 PENDING 步骤，按计划顺序放行，使 runningCount + 放行数 ≤ maxConcurrency。 */
export function readySteps(
  formation: Formation,
  limits: { runningCount: number; maxConcurrency: number },
): readonly FormationStep[] {
  const budget = limits.maxConcurrency - limits.runningCount;
  const ready: FormationStep[] = [];
  if (budget <= 0) return ready;
  for (const step of formation.steps) {
    if (ready.length >= budget) break;
    if (step.state !== 'PENDING') continue;
    if (!dependencySatisfied(formation, step)) continue;
    ready.push(step);
  }
  return ready;
}

/** 汇总供稿输入门禁状态：total 为供稿步骤总数，degradedCount 为获准降级数；
 *  任一非降级供稿未 DONE 即 pending，任一 DONE 供稿依据的草稿修订不等于主笔当前输出修订即 mismatch。 */
const integrationInputs = (
  formation: Formation,
  leadRevision: string | undefined,
): { pending: boolean; mismatch: boolean; degradedCount: number; total: number } => {
  let pending = false;
  let mismatch = false;
  let degradedCount = 0;
  let total = 0;
  for (const step of formation.steps) {
    if (step.kind !== 'contribution') continue;
    total += 1;
    if (step.state === 'DEGRADED') {
      degradedCount += 1;
      continue;
    }
    if (step.state !== 'DONE') {
      pending = true;
      continue;
    }
    if (step.inputRevision !== leadRevision) mismatch = true;
  }
  return { pending, mismatch, degradedCount, total };
};

/** 整合门禁：供稿全部获准降级即放行（缺岗标注见队形 degradations）；否则每份 DONE 供稿依据的
 *  草稿修订须等于主笔当前输出修订——缺一份、未完成或主笔输出未就绪返回等待，过期稿返回不匹配。 */
export function canIntegrate(formation: Formation, integrationStepId: string): FormationCheck {
  const step = findStep(formation, integrationStepId);
  if (!step || step.kind !== 'integration') return { ok: false, code: 'STEP_NOT_FOUND' };
  const lead = formation.steps.find((item) => item.kind === 'lead');
  const inputs = integrationInputs(formation, lead?.outputRevision);
  if (inputs.total === 0) return { ok: false, code: 'INTEGRATION_INPUTS_PENDING' };
  if (inputs.degradedCount === inputs.total) return { ok: true };
  if (inputs.pending) return { ok: false, code: 'INTEGRATION_INPUTS_PENDING' };
  if (inputs.mismatch) return { ok: false, code: 'INTEGRATION_REVISION_MISMATCH' };
  return { ok: true };
}
