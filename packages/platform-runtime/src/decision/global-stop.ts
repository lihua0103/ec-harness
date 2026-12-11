/** 全局停止开关：一次触发、一次确认解除的开关状态机。激活时把一切自治档位压到 A1 并阻断新派发。
 *  纯函数：不改入参、返回新对象；状态不符抛 GlobalStopError（带 code）；本文件不碰档位判定与存储。 */
import type { AutonomyLevel } from './decision-policy.js';

/** 全局停止开关状态：active 是否生效、epoch 变更代数，以及触发/解除的操作者、时间与解除确认人。 */
export interface GlobalStopState {
  active: boolean;
  epoch: number;
  triggeredBy?: string;
  triggeredAt?: string;
  releasedBy?: string;
  releasedAt?: string;
  /** 解除时出具确认的第二人，供落库与审计核对。 */
  confirmationBy?: string;
}

/** 全局停止审计事件：开关每次变更写一条，带类型、操作者、时间与变更后的代数；解除事件带确认人。 */
export interface GlobalStopAuditEvent {
  type: 'GLOBAL_STOP_TRIGGERED' | 'GLOBAL_STOP_RELEASED';
  actor: string;
  at: string;
  epoch: number;
  confirmationBy?: string;
}

/** 开关变更结果：变更后的状态与对应的审计事件。 */
export interface GlobalStopResult {
  state: GlobalStopState;
  event: GlobalStopAuditEvent;
}

/** 全局停止领域错误：code 为机器可读的错误码（如 GLOBAL_STOP_ALREADY_ACTIVE）。 */
export class GlobalStopError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

/** 触发入参：触发操作者与触发时间。 */
export interface TriggerGlobalStopInput { actor: string; at: string }

/** 解除入参：解除操作者、解除时间与第二确认人（必须存在且不同于操作者）。 */
export interface ReleaseGlobalStopInput { actor: string; at: string; confirmationBy: string }

/** 全局停止开关的初始状态：未激活、代数 0。 */
export function initialGlobalStop(): GlobalStopState {
  return { active: false, epoch: 0 };
}

/** 触发全局停止：置 active、代数加一并记录触发者；已激活再触发抛 GLOBAL_STOP_ALREADY_ACTIVE；成功返回新状态与审计事件。 */
export function triggerGlobalStop(state: GlobalStopState, input: TriggerGlobalStopInput): GlobalStopResult {
  if (state.active) throw new GlobalStopError('GLOBAL_STOP_ALREADY_ACTIVE', '全局停止已激活，不能重复触发');
  const next: GlobalStopState = {
    active: true,
    epoch: state.epoch + 1,
    triggeredBy: input.actor,
    triggeredAt: input.at,
  };
  return { state: next, event: { type: 'GLOBAL_STOP_TRIGGERED', actor: input.actor, at: input.at, epoch: next.epoch } };
}

/** 解除全局停止：先判未激活（抛 GLOBAL_STOP_NOT_ACTIVE），再判第二确认人（trim 后为空或等于操作者
 *  抛 GLOBAL_STOP_RELEASE_UNCONFIRMED）；成功后 active 置否、代数加一、保留触发者记录并记下确认人，
 *  返回新状态与带 confirmationBy 的审计事件。 */
export function releaseGlobalStop(state: GlobalStopState, input: ReleaseGlobalStopInput): GlobalStopResult {
  if (!state.active) throw new GlobalStopError('GLOBAL_STOP_NOT_ACTIVE', '全局停止未激活，不能解除');
  const confirmationBy = input.confirmationBy.trim();
  if (confirmationBy === '' || confirmationBy === input.actor) {
    throw new GlobalStopError('GLOBAL_STOP_RELEASE_UNCONFIRMED', '解除全局停止需要第二人确认');
  }
  const next: GlobalStopState = {
    active: false,
    epoch: state.epoch + 1,
    triggeredBy: state.triggeredBy,
    triggeredAt: state.triggeredAt,
    releasedBy: input.actor,
    releasedAt: input.at,
    confirmationBy,
  };
  return {
    state: next,
    event: { type: 'GLOBAL_STOP_RELEASED', actor: input.actor, at: input.at, epoch: next.epoch, confirmationBy },
  };
}

/** 按停止开关校正档位：激活时把档位压到 A1，并在 basis 末尾追加 GLOBAL_STOP（已有该依据则不重复追加）；
 *  未激活原样返回，不改入参。 */
export function stopAdjustedLevel<T extends { level: AutonomyLevel; basis: string[] }>(
  state: GlobalStopState,
  record: T,
): T {
  if (!state.active) return record;
  const basis = record.basis.includes('GLOBAL_STOP') ? [...record.basis] : [...record.basis, 'GLOBAL_STOP'];
  return { ...record, level: 'A1', basis };
}

/** 断言当前允许新派发：停止开关激活时抛 GLOBAL_STOP_DISPATCH_BLOCKED，未激活时直接通过。 */
export function assertDispatchAllowed(state: GlobalStopState): void {
  if (state.active) throw new GlobalStopError('GLOBAL_STOP_DISPATCH_BLOCKED', '全局停止激活期间禁止新派发');
}
