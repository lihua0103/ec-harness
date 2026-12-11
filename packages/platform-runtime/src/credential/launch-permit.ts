/** 启动许可的一次性消费（RUN-02 / 架构 1388 行）：一个认领 epoch 的启动许可只可由有效态
 *  转入一次已消费；重复消费、epoch 落后、已撤销分别得到不同拒绝码，供控制面审计。
 *  许可按 (runId, epoch) 唯一登记，注册表是进程内的确定性状态。 */

export type LaunchPermitState = 'granted' | 'consumed' | 'revoked';

export interface LaunchPermitRecord {
  readonly runId: string;
  readonly epoch: number;
  readonly state: LaunchPermitState;
}

export interface LaunchPermitRegistry {
  readonly permits: Map<string, LaunchPermitRecord>;
}

export interface LaunchPermitRequest {
  readonly runId: string;
  readonly epoch: number;
}

export class LaunchPermitError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

export type LaunchPermitConsumption =
  | { readonly ok: true; readonly record: LaunchPermitRecord }
  | {
      readonly ok: false;
      readonly code:
        | 'LAUNCH_PERMIT_ALREADY_CONSUMED'
        | 'LAUNCH_PERMIT_EPOCH_STALE'
        | 'LAUNCH_PERMIT_REVOKED'
        | 'LAUNCH_PERMIT_NOT_FOUND';
    };

const permitKey = (runId: string, epoch: number): string => `${runId}\u0000${epoch}`;

const requirePermitInput = (runId: string, epoch: number): void => {
  if (typeof runId !== 'string' || !runId.trim()) {
    throw new LaunchPermitError('LAUNCH_PERMIT_INVALID', 'runId 必须是非空字符串');
  }
  if (!Number.isSafeInteger(epoch) || epoch < 1) {
    throw new LaunchPermitError('LAUNCH_PERMIT_INVALID', 'epoch 必须是不小于 1 的整数');
  }
};

/** 创建空的启动许可注册表。 */
export function createLaunchPermitRegistry(): LaunchPermitRegistry {
  return { permits: new Map() };
}

/** 登记启动许可：(runId, epoch) 重复登记抛 LAUNCH_PERMIT_ALREADY_GRANTED，非法入参抛
 *  LAUNCH_PERMIT_INVALID；成功返回 granted 状态的记录。 */
export function grantLaunchPermit(registry: LaunchPermitRegistry, request: LaunchPermitRequest): LaunchPermitRecord {
  requirePermitInput(request.runId, request.epoch);
  const key = permitKey(request.runId, request.epoch);
  if (registry.permits.has(key)) {
    throw new LaunchPermitError('LAUNCH_PERMIT_ALREADY_GRANTED', `启动许可已登记: ${request.runId} epoch ${request.epoch}`);
  }
  const record: LaunchPermitRecord = { runId: request.runId, epoch: request.epoch, state: 'granted' };
  registry.permits.set(key, record);
  return record;
}

/** 消费启动许可：每个 (runId, epoch) 只能从 granted 消费一次；epoch 落后（同 runId 已有更高
 *  epoch）→ LAUNCH_PERMIT_EPOCH_STALE，已撤销 → LAUNCH_PERMIT_REVOKED，已消费 →
 *  LAUNCH_PERMIT_ALREADY_CONSUMED，未登记 → LAUNCH_PERMIT_NOT_FOUND。 */
export function consumeLaunchPermit(registry: LaunchPermitRegistry, request: LaunchPermitRequest): LaunchPermitConsumption {
  requirePermitInput(request.runId, request.epoch);
  for (const existing of registry.permits.values()) {
    if (existing.runId === request.runId && existing.epoch > request.epoch) {
      return { ok: false, code: 'LAUNCH_PERMIT_EPOCH_STALE' };
    }
  }
  const key = permitKey(request.runId, request.epoch);
  const record = registry.permits.get(key);
  if (!record) return { ok: false, code: 'LAUNCH_PERMIT_NOT_FOUND' };
  if (record.state === 'revoked') return { ok: false, code: 'LAUNCH_PERMIT_REVOKED' };
  if (record.state === 'consumed') return { ok: false, code: 'LAUNCH_PERMIT_ALREADY_CONSUMED' };
  const consumed: LaunchPermitRecord = { ...record, state: 'consumed' };
  registry.permits.set(key, consumed);
  return { ok: true, record: consumed };
}

/** 撤销启动许可：撤销是终态，未登记抛 LAUNCH_PERMIT_NOT_FOUND；成功返回 revoked 状态的记录。 */
export function revokeLaunchPermit(registry: LaunchPermitRegistry, request: LaunchPermitRequest): LaunchPermitRecord {
  requirePermitInput(request.runId, request.epoch);
  const key = permitKey(request.runId, request.epoch);
  const record = registry.permits.get(key);
  if (!record) {
    throw new LaunchPermitError('LAUNCH_PERMIT_NOT_FOUND', `启动许可未登记: ${request.runId} epoch ${request.epoch}`);
  }
  const revoked: LaunchPermitRecord = { ...record, state: 'revoked' };
  registry.permits.set(key, revoked);
  return revoked;
}
