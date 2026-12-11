/** 全局停止守卫：把 runtime 的停止开关状态机接到控制面存储端口上。
 *  只做「读状态 → 调内核 → 写回 → 审计」的编排，不判定档位、不读系统时钟；错误码以内核为准。 */
import {
  assertDispatchAllowed as assertKernelDispatchAllowed,
  releaseGlobalStop,
  stopAdjustedLevel,
  triggerGlobalStop,
  type AutonomyLevel,
  type GlobalStopResult,
  type GlobalStopState,
  type ReleaseGlobalStopInput,
  type TriggerGlobalStopInput,
} from '@ec-clinical/platform-runtime';
import type { GlobalStopRecord } from '../global-stop-store.js';

/** 全局停止的存储端口：get 读当前行，set 覆盖写回，audit 记录内核返回的变更事件；
 *  transaction 可选，提供时状态写入与审计写入同事务提交。 */
export interface GlobalStopPorts {
  get(): GlobalStopRecord;
  set(record: GlobalStopRecord): void;
  audit(event: unknown): void;
  transaction?<T>(action: () => T): T;
}

/** 状态与审计同事务提交：端口没有 transaction 时逐笔提交。 */
const commitStop = (ports: GlobalStopPorts, record: GlobalStopRecord, event: unknown): void => {
  const write = (): void => {
    ports.set(record);
    ports.audit(event);
  };
  if (ports.transaction === undefined) write();
  else ports.transaction(write);
};

/** 在同一事务里「读状态 → 调内核 → 写回并审计」：读与判重都在事务内完成，
 *  并发触发时后到者读到已激活状态，由内核抛 GLOBAL_STOP_ALREADY_ACTIVE，不写第二行审计、不推进代次。 */
const commitTransition = (
  ports: GlobalStopPorts,
  transition: (current: GlobalStopState) => GlobalStopResult,
): GlobalStopResult => {
  const run = (): GlobalStopResult => {
    const result = transition(globalStopView(ports));
    commitStop(ports, toGlobalStopRecord(result.state), result.event);
    return result;
  };
  return ports.transaction === undefined ? run() : ports.transaction(run);
};

/** 表行 → 内核状态：可空列 null 还原为 undefined（该事实未发生）。 */
export function toGlobalStopState(record: GlobalStopRecord): GlobalStopState {
  const state: GlobalStopState = { active: record.active, epoch: record.epoch };
  if (record.triggeredBy !== null) state.triggeredBy = record.triggeredBy;
  if (record.triggeredAt !== null) state.triggeredAt = record.triggeredAt;
  if (record.releasedBy !== null) state.releasedBy = record.releasedBy;
  if (record.releasedAt !== null) state.releasedAt = record.releasedAt;
  if (record.confirmationBy !== undefined && record.confirmationBy !== null) state.confirmationBy = record.confirmationBy;
  return state;
}

/** 内核状态 → 表行：未发生的可空字段落为 null；确认人未发生时留 undefined（表上无该列时自然丢弃）。 */
export function toGlobalStopRecord(state: GlobalStopState): GlobalStopRecord {
  return {
    active: state.active,
    epoch: state.epoch,
    triggeredBy: state.triggeredBy ?? null,
    triggeredAt: state.triggeredAt ?? null,
    releasedBy: state.releasedBy ?? null,
    releasedAt: state.releasedAt ?? null,
    ...(state.confirmationBy === undefined ? {} : { confirmationBy: state.confirmationBy }),
  };
}

/** 当前状态视图：读取存储并还原成内核状态形状，只读。 */
export function globalStopView(ports: GlobalStopPorts): GlobalStopState {
  return toGlobalStopState(ports.get());
}

/** 触发全局停止：读状态与写入在同一事务里，内核判重并递增 epoch，成功后写回并审计；
 *  重复触发（含并发第二次触发）由内核抛 GLOBAL_STOP_ALREADY_ACTIVE，不写审计、不推进代次。 */
export function triggerStop(ports: GlobalStopPorts, input: TriggerGlobalStopInput): GlobalStopResult {
  return commitTransition(ports, (current) => triggerGlobalStop(current, input));
}

/** 解除全局停止：须第二人确认；未激活或确认不合规由内核原样拒绝，成功后把状态（含解除确认人）写回并审计。 */
export function releaseStop(ports: GlobalStopPorts, input: ReleaseGlobalStopInput): GlobalStopResult {
  return commitTransition(ports, (current) => releaseGlobalStop(current, input));
}

/** 停止激活期间禁止新派发：交给内核断言，激活时抛 GLOBAL_STOP_DISPATCH_BLOCKED。 */
export function assertDispatchAllowed(ports: GlobalStopPorts): void {
  assertKernelDispatchAllowed(globalStopView(ports));
}

/** 按当前停止状态校正档位并原样保留记录类型；未激活时原样返回入参。 */
export function stopAdjustedRecord<T extends { level: AutonomyLevel; basis: string[] }>(
  ports: GlobalStopPorts,
  record: T,
): T {
  return stopAdjustedLevel(globalStopView(ports), record);
}
