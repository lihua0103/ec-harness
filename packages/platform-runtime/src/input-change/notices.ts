/** 界面提示与新版 Run 引用：由状态推导应展示的提示码，并给出启动新 Run 必须携带的输入引用。 */

import { InputChangeState, InputChangeError, findInputGeneration } from './state.js';

/** 界面提示码集合：
 *  - 有来源新版事件且该代仍是当前 ACTIVE 代 → SOURCE_NEW_VERSION_AVAILABLE；
 *  - 当前代 SEALED → GENERATION_SEALED；当前代 INVALIDATED → INPUT_INVALIDATED；
 *  - 存在被暂停的在途步骤 → STEPS_PAUSED；
 *  - 存在未追踪完毕的已交付影响 → DELIVERED_IMPACT_PENDING。 */
export function inputChangeNotices(state: InputChangeState): readonly string[] {
  const notices: string[] = [];
  const active = findInputGeneration(state, state.activeGeneration);
  if (active?.state === 'ACTIVE'
    && state.events.some((event) => event.kind === 'SOURCE_NEW_VERSION' && event.generation === state.activeGeneration)) {
    notices.push('SOURCE_NEW_VERSION_AVAILABLE');
  }
  if (active?.state === 'SEALED') notices.push('GENERATION_SEALED');
  if (active?.state === 'INVALIDATED') notices.push('INPUT_INVALIDATED');
  if (state.pausedSteps.length > 0) notices.push('STEPS_PAUSED');
  if (state.deliveredImpact.some((item) => item.trace === 'PENDING')) notices.push('DELIVERED_IMPACT_PENDING');
  return Object.freeze(notices);
}

export interface InputRunReference {
  workId: string;
  generation: number;
  baselineDigest: string;
  afterEffectiveSeq: number;
}

/** 新版 Run 引用：在新输入上启动 Run 必须携带的目标 Work、当前代次、基线摘要与事件水位。 */
export function newRunReference(state: InputChangeState): InputRunReference {
  const active = findInputGeneration(state, state.activeGeneration);
  if (!active) throw new InputChangeError('INPUT_CHANGE_GENERATION_STALE', `缺少当前代次 ${state.activeGeneration}`);
  return Object.freeze({
    workId: state.workId,
    generation: active.generation,
    baselineDigest: active.baselineDigest,
    afterEffectiveSeq: state.lastEffectiveSeq,
  });
}
