/** 输入变更事件的校验与落地：先校验事件号未重复、生效序号连续、目标 Work 一致、代次未过期，再按
 *  种类处理。来源新版只记事件并提示；显式替换与改范围建新基线代次，仅当前代为 ACTIVE 时封存旧代；
 *  强制失效使当前代作废、围堵消费、暂停指定在途步骤并登记已交付影响。任何种类都不退还已花预算。 */

import {
  InputChangeState, InputChangeEvent, InputChangeResult, InputGeneration, InputChangeEffects,
  copyInputChangeState, freezeInputChangeState, findInputGeneration, InputChangeError,
} from './state.js';

/** 把事件登记进状态并算出落地结果：先复制状态写入变更与事件水位，再整体冻结。
 *  @param state 当前输入变更状态，函数不修改它
 *  @param event 已通过校验的事件
 *  @param changes 本事件带来的状态字段变更
 *  @param effects 本事件的效果
 *  @returns ok:true 的冻结新状态与效果 */
const commitEvent = (
  state: InputChangeState,
  event: InputChangeEvent,
  changes: Partial<InputChangeState>,
  effects: InputChangeEffects,
): InputChangeResult => {
  const next = copyInputChangeState({
    ...state, ...changes, events: [...state.events, event], lastEffectiveSeq: event.effectiveSeq,
  });
  return { ok: true, state: freezeInputChangeState(next), effects };
};

/** 处理显式替换 / 改范围：建新基线代次（基线摘要取源修订）；旧代为 ACTIVE 时封存并记 supersededBy，
 *  INVALIDATED 等其他终态保持原样。
 *  @param state 当前输入变更状态，函数不修改它
 *  @param event 已通过校验的替换或改范围事件
 *  @returns 成功时为冻结的新状态与效果；当前代记录缺失时返回 INPUT_CHANGE_GENERATION_STALE */
const applyReplaceOrScope = (
  state: InputChangeState,
  event: InputChangeEvent,
): InputChangeResult => {
  const oldGeneration = findInputGeneration(state, state.activeGeneration);
  if (!oldGeneration) return { ok: false, code: 'INPUT_CHANGE_GENERATION_STALE' };
  const nextGeneration = state.activeGeneration + 1;
  const sealsActive = oldGeneration.state === 'ACTIVE';
  const sealedOld: InputGeneration = sealsActive
    ? { ...oldGeneration, state: 'SEALED', sealedAt: event.at, supersededBy: nextGeneration }
    : oldGeneration;
  const opened: InputGeneration = {
    generation: nextGeneration,
    baselineDigest: event.sourceRevision,
    state: 'ACTIVE',
    createdAt: event.at,
  };
  const effects: InputChangeEffects = {
    generationChanged: true,
    ...(sealsActive ? { sealedGeneration: state.activeGeneration } : {}),
    consumptionBlockedGenerations: [state.activeGeneration],
    pausedSteps: [],
    budgetRefunded: 0,
    notices: sealsActive ? ['GENERATION_SEALED'] : [],
  };
  return commitEvent(state, event, {
    activeGeneration: nextGeneration,
    generations: [
      ...state.generations.map((record) => (record.generation === oldGeneration.generation ? sealedOld : record)),
      opened,
    ],
  }, effects);
};

/** 处理强制失效：当前代作废（不换代），围堵该代消费、暂停指定在途步骤、登记已交付影响待追踪。
 *  @param state 当前输入变更状态，函数不修改它
 *  @param event 已通过校验的强制失效事件
 *  @returns 冻结的新状态与效果 */
const applyForceInvalidate = (
  state: InputChangeState,
  event: InputChangeEvent,
): InputChangeResult => {
  const pausedSteps = (event.affectedStepIds ?? []).map((stepId) => ({ generation: event.generation, stepId }));
  const delivered = (event.delivered ?? []).map((item) => ({
    generation: event.generation,
    packageId: item.packageId,
    version: item.version,
    trace: 'PENDING' as const,
  }));
  const effects: InputChangeEffects = {
    generationChanged: false,
    consumptionBlockedGenerations: [state.activeGeneration],
    pausedSteps,
    budgetRefunded: 0,
    notices: ['INPUT_INVALIDATED'],
  };
  if (pausedSteps.length > 0) effects.notices = [...effects.notices, 'STEPS_PAUSED'];
  if (delivered.length > 0) effects.notices = [...effects.notices, 'DELIVERED_IMPACT_PENDING'];
  return commitEvent(state, event, {
    generations: state.generations.map((record) =>
      record.generation === state.activeGeneration ? { ...record, state: 'INVALIDATED' as const } : record),
    pausedSteps: [...state.pausedSteps, ...pausedSteps],
    deliveredImpact: [...state.deliveredImpact, ...delivered],
  }, effects);
};

/** 校验顺序：事件号不得与已登记事件重复（重复即抛 INPUT_CHANGE_EVENT_DUPLICATE，状态零写入）；
 *  生效序号必须等于 lastEffectiveSeq+1；目标 Work 必须一致；事件代次必须是当前代。
 *  @param state 当前输入变更状态，函数不修改它
 *  @param event 待登记事件（其嵌套数组会被深拷贝）
 *  @returns 成功时返回冻结的新状态与效果；校验失败时返回 ok:false 与错误码
 *  @throws InputChangeError code=INPUT_CHANGE_EVENT_DUPLICATE 当 eventId 已登记 */
export function applyInputChange(state: InputChangeState, event: InputChangeEvent): InputChangeResult {
  if (state.events.some((record) => record.eventId === event.eventId)) {
    throw new InputChangeError('INPUT_CHANGE_EVENT_DUPLICATE', event.eventId);
  }
  if (event.effectiveSeq !== state.lastEffectiveSeq + 1) {
    return { ok: false, code: 'INPUT_CHANGE_EVENT_OUT_OF_ORDER' };
  }
  if (event.targetWorkId !== state.workId) {
    return { ok: false, code: 'INPUT_CHANGE_TARGET_MISMATCH' };
  }
  if (event.generation !== state.activeGeneration) {
    return { ok: false, code: 'INPUT_CHANGE_GENERATION_STALE' };
  }
  if (event.kind === 'SOURCE_NEW_VERSION') {
    // 来源新版：资料库新增版本不改变已冻结 Work——不换代、不暂停、不围堵，只记事件并提示。
    return commitEvent(state, event, {}, {
      generationChanged: false,
      consumptionBlockedGenerations: [],
      pausedSteps: [],
      budgetRefunded: 0,
      notices: ['SOURCE_NEW_VERSION_AVAILABLE'],
    });
  }
  if (event.kind === 'EXPLICIT_REPLACE' || event.kind === 'SCOPE_CHANGE') {
    return applyReplaceOrScope(state, event);
  }
  return applyForceInvalidate(state, event);
}
