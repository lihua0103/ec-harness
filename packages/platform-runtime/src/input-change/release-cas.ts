/** 放行乐观锁：取令牌后若又落地输入变更（换代或序号推进），旧令牌即过期，放行被拒。 */

import { InputChangeState, InputChangeErrorCode, findInputGeneration } from './state.js';

export type InputReleaseCheck =
  | { ok: true; generation: number; effectiveSeq: number }
  | { ok: false; code: InputChangeErrorCode };

/** 放行令牌：`${activeGeneration}:${lastEffectiveSeq}`，绑定当前代次与事件水位。 */
export const releaseCasToken = (state: InputChangeState): string => `${state.activeGeneration}:${state.lastEffectiveSeq}`;

/** 放行校验：令牌与当前不等（取令牌后又有事件落地，如强制失效）→ INPUT_RELEASE_CAS_STALE；
 *  令牌仍新鲜但当前代非 ACTIVE（强制失效围堵）→ INPUT_RELEASE_BLOCKED；通过则返回放行时的
 *  代次与生效序号。 */
export function assertReleaseCas(state: InputChangeState, expectedToken: string): InputReleaseCheck {
  if (expectedToken !== releaseCasToken(state)) {
    return { ok: false, code: 'INPUT_RELEASE_CAS_STALE' };
  }
  const generation = findInputGeneration(state, state.activeGeneration);
  if (!generation || generation.state !== 'ACTIVE') {
    return { ok: false, code: 'INPUT_RELEASE_BLOCKED' };
  }
  return { ok: true, generation: state.activeGeneration, effectiveSeq: state.lastEffectiveSeq };
}
