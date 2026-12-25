/** 检索 role 维度过滤（Phase 0，KNOWLEDGE-UPGRADE-PLAN-20261221 §2.5 断链补齐）：
 *
 *  capture 上下文七键已带 roleId（learning_cases role_id 列 + 候选指纹 v3），但检索侧此前没有
 *  role 过滤。本模块给出唯一判定口径：
 *  - 记录 `roles` 为空/缺省 = 未声明岗位维度 → 对任何 roleId 查询都适用（存量兼容，不因过滤消失）。
 *  - 记录声明 `roles` 时 → 仅当包含请求 roleId 才适用；不匹配的记录排除并记原因 ROLE_NOT_APPLICABLE。
 *  - 请求了 roleId 但本次扫描的候选里没有任何带 roles 声明的记录 = 角色维度未覆盖：显式降级为
 *    不过滤并在结果元数据标记 degraded: 'ROLE_DIMENSION_NOT_COVERED'（不静默，调用方可见）。
 *
 *  纯函数——不读库、不改状态；服务入口负责把计数与排除项并入检索返回。 */
import type { KnowledgeRecord } from '../schema.js';

/** 角色过滤排除原因（并入检索 excludedReasons，与 EDC/权威排除同构）。 */
export type RoleFilterExclusionReason = 'ROLE_NOT_APPLICABLE';

/** 单条记录对请求 roleId 的适用判定。UNTAGGED = 未声明岗位维度（不排除，计入 untagged）。 */
export type RoleVerdict =
  | { verdict: 'APPLICABLE' }
  | { verdict: 'UNTAGGED' }
  | { verdict: 'ROLE_MISMATCH' };

export function roleVerdict(
  record: Pick<KnowledgeRecord, 'roles'>,
  roleId: string,
): RoleVerdict {
  const roles = record.roles;
  if (!Array.isArray(roles) || roles.length === 0) return { verdict: 'UNTAGGED' };
  return roles.includes(roleId) ? { verdict: 'APPLICABLE' } : { verdict: 'ROLE_MISMATCH' };
}

/** 一次检索的 role 过滤计数（跨页累计；applied 与 degraded 由此派生）。 */
export interface RoleFilterScan {
  /** 扫描到的带 roles 声明的候选数（含被排除的）。 */
  tagged: number;
  /** 未声明 roles 的候选数（保留，视为全岗位适用）。 */
  untagged: number;
  /** 因 ROLE_MISMATCH 被排除的候选数。 */
  mismatch: number;
}

export function emptyRoleScan(): RoleFilterScan {
  return { tagged: 0, untagged: 0, mismatch: 0 };
}

/** 检索结果元数据（字段名固化在测试里，不得静默变更）：请求了 roleId 时必返回。 */
export interface RoleFilterMeta {
  /** 调用方请求的岗位过滤。 */
  requested: string;
  /** 本次是否实际按岗位过滤（候选池里存在带 roles 声明的记录）。 */
  applied: boolean;
  taggedScanned: number;
  untaggedScanned: number;
  excluded: number;
  /** 角色维度未覆盖时的显式降级标记；已覆盖时不出该键。 */
  degraded?: 'ROLE_DIMENSION_NOT_COVERED';
}

/** 由扫描计数合成结果元数据：tagged=0 → 显式降级（applied=false + degraded 标记），不静默。 */
export function roleFilterMeta(requested: string, scan: RoleFilterScan): RoleFilterMeta {
  const applied = scan.tagged > 0;
  return {
    requested,
    applied,
    taggedScanned: scan.tagged,
    untaggedScanned: scan.untagged,
    excluded: scan.mismatch,
    ...(applied ? {} : { degraded: 'ROLE_DIMENSION_NOT_COVERED' as const }),
  };
}
