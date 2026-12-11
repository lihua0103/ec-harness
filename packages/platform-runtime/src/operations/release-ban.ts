/** 发布封禁与回退效力（REL-05 / ENT-08）：常规回滚只改变新 Work 的默认解析，在途 Work 仍引用原版；
 *  紧急封禁、撤权或知识撤回立即阻止受影响的新增读取、派发、放行与下载，冻结引用留作审计；
 *  安全紧急封禁还须拒绝新增输入与交互回答、发出取消并核对旧进程树；
 *  退回指针、紧急封禁及数据迁移回退分开执行。纯函数、确定性，不改入参。 */

/** 发布动作种类：退回指针、紧急封禁、数据迁移回退（ENT-08：三者分开执行）。 */
export type ReleaseActionKind = 'pointer-rollback' | 'emergency-ban' | 'data-migration-rollback';

/** 封禁级别：normal 常规紧急封禁；safety 安全紧急封禁（阻断面更宽，且须取消并核对旧树）。 */
export type BanLevel = 'normal' | 'safety';

/** 请求种类：读取、派发、放行、下载、新增输入、交互回答。 */
export type RequestKind = 'read' | 'dispatch' | 'release' | 'download' | 'input' | 'answer';

/** 动作效力：blocked 为该动作阻断的请求种类集合；safetyCancellation 为真表示须发出取消并核对旧进程树。 */
export interface ReleaseActionEffect {
  kind: ReleaseActionKind;
  level?: BanLevel;
  blocked: ReadonlySet<RequestKind>;
  safetyCancellation: boolean;
}

/** 请求裁定：ALLOWED 放行；BLOCKED_FROZEN_FOR_AUDIT 受阻，冻结引用留作审计。 */
export type RequestVerdict = 'ALLOWED' | 'BLOCKED_FROZEN_FOR_AUDIT';

/** 在途封禁步骤收口结论：CONTROLLED_RETRY_ALLOWED 证据齐全可受控重试；UNKNOWN 证据缺失、
 *  留 UNKNOWN 禁止重派；HELD 证据证明未收口，继续扣住。 */
export type BannedStepVerdict = 'CONTROLLED_RETRY_ALLOWED' | 'UNKNOWN' | 'HELD';

/** 在途封禁步骤收口证据：oldTreeStopped 旧进程树是否已停、sideEffectsProven 副作用是否有证据，
 *  两者允许"证据缺失"（null）；dependenciesChecked 依赖是否已核对。 */
export interface BannedStepEvidence {
  oldTreeStopped: boolean | null;
  sideEffectsProven: boolean | null;
  dependenciesChecked: boolean;
}

/** 常规紧急封禁固定阻断的请求种类。 */
const NORMAL_BAN_BLOCKED: readonly RequestKind[] = ['read', 'dispatch', 'release', 'download'];

/** 安全紧急封禁在常规阻断之外追加的请求种类。 */
const SAFETY_EXTRA_BLOCKED: readonly RequestKind[] = ['input', 'answer'];

/** 计算动作效力：指针回滚为空集（只影响新 Work 的默认解析，在途 Work 仍引用原版）；
 *  普通紧急封禁阻断 read、dispatch、release、download；安全封禁再加 input、answer 并标记须发出取消
 *  与核对旧进程树（level 缺省视为 normal，且仅对 emergency-ban 生效）；数据迁移回退为空集。 */
export function releaseActionEffect(action: { kind: ReleaseActionKind; level?: BanLevel }): ReleaseActionEffect {
  if (action.kind === 'emergency-ban') {
    const safety = action.level === 'safety';
    const blocked = safety ? [...NORMAL_BAN_BLOCKED, ...SAFETY_EXTRA_BLOCKED] : [...NORMAL_BAN_BLOCKED];
    return { kind: action.kind, level: action.level, blocked: new Set<RequestKind>(blocked), safetyCancellation: safety };
  }
  return { kind: action.kind, level: action.level, blocked: new Set<RequestKind>(), safetyCancellation: false };
}

/** 裁定单个请求：请求种类在阻断集合内且确属受影响（affected）才受阻，冻结引用留作审计；否则放行。 */
export function decideRequest(effect: ReleaseActionEffect, request: { kind: RequestKind; affected: boolean }): RequestVerdict {
  return effect.blocked.has(request.kind) && request.affected ? 'BLOCKED_FROZEN_FOR_AUDIT' : 'ALLOWED';
}

/** 收口裁定（REL-05 验收）：任一证据缺失先记 UNKNOWN（无法证明即留 UNKNOWN，禁止重派）；
 *  证据齐备但任一为假 → HELD（继续扣住）；旧树已停、副作用有证据、依赖已核对三项全真
 *  → CONTROLLED_RETRY_ALLOWED（受控重试）。 */
export function settleBannedStep(evidence: BannedStepEvidence): BannedStepVerdict {
  if (evidence.oldTreeStopped === null || evidence.sideEffectsProven === null) return 'UNKNOWN';
  if (!evidence.oldTreeStopped || !evidence.sideEffectsProven || !evidence.dependenciesChecked) return 'HELD';
  return 'CONTROLLED_RETRY_ALLOWED';
}
