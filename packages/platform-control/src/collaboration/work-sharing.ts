/** 工作共享范围、转交与协作内复核的纯逻辑（WB-09 协作的共享/转交部分）。
 *
 *  共享范围是工作上的协作元数据（谁能看），与工作修订号无关：写入前只做 expectedRevision 比对，
 *  不改 work 记录，因此不推高修订号。范围目前没有专用表，走内存端口 WorkShareStore；装配方未注入
 *  时用本模块的进程内缺省实现（重启即丢），后续落库由 store.ts 的表迁移承接。
 *  转交只允许当前负责人（或未分派时的有权限者）发起；复核人独立性是纯断言，执行人由调用方给。 */
import { PlatformError } from '../registry.js';

/** 共享范围：private 仅负责人可见、project 项目内可见、team 团队内可见。 */
export type WorkShareScope = 'private' | 'project' | 'team';

/** 未设置过的默认范围：沿用「只有负责人看得到」的收紧口径。 */
export const DEFAULT_WORK_SHARE_SCOPE: WorkShareScope = 'private';

/** 共享范围的读写端口；装配方可换成落库实现，本模块不关心存储形态。 */
export interface WorkShareStore {
  get(workId: string): WorkShareScope | undefined;
  set(workId: string, scope: WorkShareScope): void;
}

/** 进程内缺省端口：未注入时使用；跨实例共享同一张 Map，重启即丢。 */
const memoryShares = new Map<string, WorkShareScope>();

export const inMemoryWorkShareStore: WorkShareStore = {
  get: (workId) => memoryShares.get(workId),
  set: (workId, scope) => { memoryShares.set(workId, scope) },
};

/** 范围取值校验：只认三个封闭值，其余（含大小写不符）按字段名报 WORK_INVALID。 */
export function requireShareScope(value: unknown): WorkShareScope {
  if (value === 'private' || value === 'project' || value === 'team') return value;
  throw new PlatformError('WORK_INVALID', 'scope');
}

/** 读取共享范围：未设置按 DEFAULT_WORK_SHARE_SCOPE，不写端口。 */
export function readShareScope(store: WorkShareStore, workId: string): WorkShareScope {
  return store.get(workId) ?? DEFAULT_WORK_SHARE_SCOPE;
}

/** 写入共享范围：范围非法先拒，合法才落端口。 */
export function writeShareScope(store: WorkShareStore, workId: string, scope: unknown): WorkShareScope {
  const normalized = requireShareScope(scope);
  store.set(workId, normalized);
  return normalized;
}

/** 转交发起权：工作已有负责人时只有负责人本人能转交；未分派时由 work.assign 鉴权放行。
 *  旧负责人在转交后不再等于当前负责人，因此失去后续转交权。 */
export function assertCanTransfer(currentAssignee: string | null | undefined, actorId: string): void {
  if (currentAssignee === null || currentAssignee === undefined) return;
  if (currentAssignee === actorId) return;
  throw new PlatformError(
    'WORK_TRANSFER_DENIED',
    `工作当前负责人是 ${currentAssignee}，${actorId} 不能转交`,
  );
}

/** 转交目标：非空文本（去首尾空白后入库）；与当前负责人相同视为无效转交。 */
export function requireTransferTarget(value: unknown, currentAssignee: string | null | undefined): string {
  const target = typeof value === 'string' ? value.trim() : '';
  if (target === '') throw new PlatformError('WORK_INVALID', 'toActor');
  if (target === currentAssignee) throw new PlatformError('WORK_TRANSFER_INVALID', 'toActor');
  return target;
}

/** 协作内复核：复核人必须独立于执行人，相同即 WORK_REVIEWER_NOT_INDEPENDENT。
 *  runId → 执行人的查表在装配方（service.ts），本模块只做判定。 */
export function assertReviewerIndependent(executorId: string, reviewerId: string): void {
  if (typeof executorId !== 'string' || executorId.trim() === '') {
    throw new PlatformError('WORK_INVALID', 'executorId');
  }
  if (typeof reviewerId !== 'string' || reviewerId.trim() === '') {
    throw new PlatformError('WORK_INVALID', 'reviewerId');
  }
  if (executorId === reviewerId) {
    throw new PlatformError('WORK_REVIEWER_NOT_INDEPENDENT', reviewerId);
  }
}
