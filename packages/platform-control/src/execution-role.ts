/** 岗位归属只读取控制面已存的 Run。多候选岗位须由队形或岗位镜头消歧。 */
import type { RunRecord } from './store.js';

export type ExecutionRole = { kind: 'bound'; roleId: string } | { kind: 'conflict' | 'absent' };

export function executionRoleOf(run: RunRecord): ExecutionRole {
  const lens = (run as RunRecord & { roleLensBinding?: { roleId?: string; workId?: string } }).roleLensBinding;
  const formation = (run.context as { formation?: { roleId?: string } } | undefined)?.formation;
  const roles = run.clinicalRoleSelection?.roles ?? [];
  if ((lens !== undefined && (!lens?.roleId || (run.workId && lens.workId && run.workId !== lens.workId)))
      || (formation !== undefined && !formation?.roleId)
      || (lens && formation && lens.roleId !== formation.roleId)) return { kind: 'conflict' };
  const roleId = lens?.roleId ?? formation?.roleId ?? (roles.length === 1 ? roles[0].id : undefined);
  if (roleId === undefined) return { kind: 'absent' };
  if (typeof roleId !== 'string' || !roleId.trim() || (roles.length && !roles.some(r => r.id === roleId))) {
    return { kind: 'conflict' };
  }
  return { kind: 'bound', roleId };
}
