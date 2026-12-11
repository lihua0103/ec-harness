/** 消费与推进围堵：代次封存或失效后，其交接件不可再被消费、步骤不可推进、成果不可并入当前代。 */

import { InputChangeState, InputChangeCheck, findInputGeneration } from './state.js';

/** 交接件消费许可：代次非 ACTIVE 或不等于当前代即拒（封存、失效或历史代次一律不可消费）。 */
export function canConsumeHandoff(state: InputChangeState, query: { generation: number }): InputChangeCheck {
  const generation = findInputGeneration(state, query.generation);
  if (!generation || generation.state !== 'ACTIVE' || query.generation !== state.activeGeneration) {
    return { ok: false, code: 'INPUT_GENERATION_INACTIVE' };
  }
  return { ok: true };
}

/** 步骤推进许可：先判代次——步骤不属于当前代即拒；再按 {generation, stepId} 成对判是否暂停；
 *  最后确认所属代次仍为 ACTIVE。
 *  @param state 当前输入变更状态
 *  @param query 待推进步骤的代次与步骤号
 *  @returns 可推进 { ok: true }；否则带 INPUT_GENERATION_INACTIVE 或 INPUT_STEP_PAUSED
 *  @throws 无 */
export function canProceedStep(state: InputChangeState, query: { generation: number; stepId: string }): InputChangeCheck {
  const generation = findInputGeneration(state, query.generation);
  if (!generation || query.generation !== state.activeGeneration) {
    return { ok: false, code: 'INPUT_GENERATION_INACTIVE' };
  }
  const paused = state.pausedSteps.some(
    (step) => step.generation === query.generation && step.stepId === query.stepId);
  if (paused) return { ok: false, code: 'INPUT_STEP_PAUSED' };
  if (generation.state !== 'ACTIVE') return { ok: false, code: 'INPUT_GENERATION_INACTIVE' };
  return { ok: true };
}

/** 成果并入许可：仅当前 ACTIVE 代次的成果可并入；旧代结果不可向新代合并或放行。 */
export function canMergeResult(state: InputChangeState, query: { fromGeneration: number }): InputChangeCheck {
  const generation = findInputGeneration(state, query.fromGeneration);
  if (!generation || generation.state !== 'ACTIVE' || query.fromGeneration !== state.activeGeneration) {
    return { ok: false, code: 'INPUT_RESULT_MERGE_BLOCKED' };
  }
  return { ok: true };
}
