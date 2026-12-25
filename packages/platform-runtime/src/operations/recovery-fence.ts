/** 恢复代次栅栏（R10 / NFR-04）：recoveryEpoch 保存于独立于恢复集的单调权威。恢复时先停发、
 *  推进代次并确认所有写入口已安装栅栏，再恢复服务；领取、写入、回执和外发许可均绑定并复验代次，
 *  旧代次回执只供对账；无法证明外部结果的事项留 UNKNOWN，新代次验权与外部效果核对完成后才准重派；
 *  有新写入时不存在用旧备份覆盖的路径。确定性状态机，不改入参数组。 */

/** 栅栏阶段：SERVING 正常服务；DRAINING 已停发、代次已推进、等写入口确认；FENCED 全部写入口已装栅栏
 *  （与转 RECOVERING 同一刻发生的瞬时状态）；RECOVERING 外部效果核对与新代次验权中。 */
export type RecoveryPhase = 'SERVING' | 'DRAINING' | 'FENCED' | 'RECOVERING';

/** 许可种类：领取、写入、回执、外发，均绑定代次。 */
export type PermitKind = 'claim' | 'write' | 'receipt' | 'outbound';

/** 许可复验结论：ALLOWED 放行；RECONCILE_ONLY 旧代次回执只供对账；REJECTED 拒绝。 */
export type PermitVerdict = 'ALLOWED' | 'RECONCILE_ONLY' | 'REJECTED';

/** 重派结论：ALLOWED 可重派；UNKNOWN 外部结果未证明、留 UNKNOWN 不重派；REJECTED 拒绝重派。 */
export type RedispatchVerdict = 'ALLOWED' | 'UNKNOWN' | 'REJECTED';

/** 恢复代次栅栏：单调权威 epoch、各写入口的栅栏确认与外部效果核对结果、最近一次阶段迁移时刻。 */
export interface RecoveryFence {
  epoch: number;
  phase: RecoveryPhase;
  writers: readonly string[];
  fencedWriters: ReadonlySet<string>;
  externalChecked: boolean;
  unknownCount: number;
  updatedAt: number | null;
}

/** 恢复栅栏域错误：携带稳定错误码，message 为人读补充。 */
export class RecoveryFenceError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

/** 外部效果核对输入：checked 为是否完成核对；unknownCount 为无法证明外部结果的事项数。 */
export interface ExternalCheckResult {
  checked: boolean;
  unknownCount: number;
}

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** 创建栅栏：初始 SERVING，epoch 取输入代次（非负整数，否则抛 RECOVERY_EPOCH_INVALID），
 *  写入口列表拷贝留存，栅栏确认集为空。 */
export function createRecoveryFence(input: { epoch: number; writers: readonly string[] }): RecoveryFence {
  if (!isNonNegativeInteger(input.epoch)) {
    throw new RecoveryFenceError('RECOVERY_EPOCH_INVALID', `代次必须为非负整数: ${String(input.epoch)}`);
  }
  return {
    epoch: input.epoch,
    phase: 'SERVING',
    writers: [...input.writers],
    fencedWriters: new Set<string>(),
    externalChecked: false,
    unknownCount: 0,
    updatedAt: null,
  };
}

/** 开始恢复（SERVING → DRAINING）：先停发，代次加一（单调权威只增不减），并清空上一轮核对状态。
 *  仅 SERVING 阶段可开始，否则抛 RECOVERY_FENCE_INCOMPLETE。不改动入参，返回新冻结栅栏。 */
export function beginRecovery(fence: RecoveryFence, at: number): RecoveryFence {
  if (fence.phase !== 'SERVING') {
    throw new RecoveryFenceError('RECOVERY_FENCE_INCOMPLETE', `仅 SERVING 阶段可开始恢复，当前 ${fence.phase}`);
  }
  return Object.freeze({
    epoch: fence.epoch + 1,
    phase: 'DRAINING',
    writers: fence.writers,
    fencedWriters: new Set<string>(),
    externalChecked: false,
    unknownCount: 0,
    updatedAt: at,
  });
}

/** 确认一个写入口已安装栅栏；未知写入口抛 RECOVERY_WRITER_UNKNOWN，仅 DRAINING 阶段可确认
 *  （其余阶段抛 RECOVERY_FENCE_INCOMPLETE）。全部写入口确认后越过 FENCED 进入 RECOVERING
 *  （外部效果核对与新代次验权阶段）。不改动入参，返回新冻结栅栏。 */
export function confirmWriterFenced(fence: RecoveryFence, writerId: string): RecoveryFence {
  if (!fence.writers.includes(writerId)) {
    throw new RecoveryFenceError('RECOVERY_WRITER_UNKNOWN', `未知写入口: ${writerId}`);
  }
  if (fence.phase !== 'DRAINING') {
    throw new RecoveryFenceError('RECOVERY_FENCE_INCOMPLETE', `仅 DRAINING 阶段可确认写入口栅栏，当前 ${fence.phase}`);
  }
  const fencedWriters = new Set([...fence.fencedWriters, writerId]);
  return Object.freeze({
    ...fence,
    fencedWriters,
    phase: fencedWriters.size === fence.writers.length ? 'RECOVERING' : fence.phase,
  });
}

/** 记录外部效果核对结果；unknownCount 须为非负整数、且仅 RECOVERING 阶段可记录，
 *  否则抛 RECOVERY_FENCE_INCOMPLETE。不改动入参，返回新冻结栅栏。 */
export function recordExternalCheck(fence: RecoveryFence, result: ExternalCheckResult): RecoveryFence {
  if (!isNonNegativeInteger(result.unknownCount)) {
    throw new RecoveryFenceError('RECOVERY_FENCE_INCOMPLETE', `unknownCount 必须为非负整数: ${String(result.unknownCount)}`);
  }
  if (fence.phase !== 'RECOVERING') {
    throw new RecoveryFenceError('RECOVERY_FENCE_INCOMPLETE', `仅 RECOVERING 阶段可记录外部效果核对，当前 ${fence.phase}`);
  }
  return Object.freeze({ ...fence, externalChecked: result.checked, unknownCount: result.unknownCount });
}

/** 恢复服务（→ SERVING）：仅 RECOVERING 阶段可恢复，且须全部写入口已确认栅栏、外部效果已核对
 *  且未知事项为 0；任一不满足抛 RECOVERY_FENCE_INCOMPLETE，不得带栅栏缺口恢复服务。
 *  不改动入参，返回新冻结栅栏。 */
export function resumeServing(fence: RecoveryFence): RecoveryFence {
  if (fence.phase !== 'RECOVERING') {
    throw new RecoveryFenceError('RECOVERY_FENCE_INCOMPLETE', `仅 RECOVERING 阶段可恢复服务，当前 ${fence.phase}`);
  }
  const allFenced = fence.fencedWriters.size === fence.writers.length;
  if (!allFenced || !fence.externalChecked || fence.unknownCount !== 0) {
    throw new RecoveryFenceError(
      'RECOVERY_FENCE_INCOMPLETE',
      `无法恢复服务: 栅栏 ${fence.fencedWriters.size}/${fence.writers.length}，` +
        `外部核对 ${String(fence.externalChecked)}，未知事项 ${String(fence.unknownCount)}`,
    );
  }
  return Object.freeze({ ...fence, phase: 'SERVING' });
}

/** 复验许可代次：当前代次且 SERVING → ALLOWED；旧代次回执 → RECONCILE_ONLY（只供对账）；
 *  其余旧代次许可、晚于当前代次的许可或非 SERVING 阶段 → REJECTED。 */
export function checkPermit(fence: RecoveryFence, permit: { epoch: number; kind: PermitKind }): PermitVerdict {
  if (permit.epoch === fence.epoch) return fence.phase === 'SERVING' ? 'ALLOWED' : 'REJECTED';
  if (permit.epoch > fence.epoch) return 'REJECTED';
  return permit.kind === 'receipt' ? 'RECONCILE_ONLY' : 'REJECTED';
}

/** 备份可恢复性（NFR-04）：备份只覆盖到 backup.epoch；若已存在比它新的事实
 *  （newestFactEpoch 大于 backup.epoch），恢复它会用旧备份覆盖新事实，抛 BACKUP_STALE_OVER_NEW_FACTS。
 *  fence 标识执行核对所处的恢复代次权威上下文，本身不参与判定。 */
export function assertBackupRestorable(fence: RecoveryFence, backup: { epoch: number; newestFactEpoch: number }): void {
  if (backup.newestFactEpoch > backup.epoch) {
    throw new RecoveryFenceError(
      'BACKUP_STALE_OVER_NEW_FACTS',
      `备份代次 ${String(backup.epoch)} 落后于最新事实代次 ${String(backup.newestFactEpoch)}，恢复将覆盖新事实`,
    );
  }
}

/** 重派裁定（R10）：非当前代次一律 REJECTED（旧回执只供对账，不重派）；
 *  当前代次但外部结果未证明 → UNKNOWN（留 UNKNOWN，不重派）；当前代次且外部结果已证明，
 *  仍须 SERVING（验权与核对完成）才 ALLOWED，恢复中一律 REJECTED。 */
export function redispatchDecision(
  fence: RecoveryFence,
  item: { epoch: number; externalEffect: 'proven' | 'unknown' },
): RedispatchVerdict {
  if (item.epoch !== fence.epoch) return 'REJECTED';
  if (item.externalEffect === 'unknown') return 'UNKNOWN';
  return fence.phase === 'SERVING' ? 'ALLOWED' : 'REJECTED';
}
