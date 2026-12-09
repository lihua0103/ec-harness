/** 开发阶段默认角色账号。
 *
 *  用途：本地/开发部署不接企业身份服务时，用固定角色账号驱动职责分离（审核、发布、QA、QC、试点）。
 *  默认账号是 admin（当前开发阶段），其余角色账号只用于验证“非管理员不能做治理动作”。
 *  生产环境必须由企业身份服务映射同义角色，不直接复用这些 dev 账号。
 */
import type { PlatformRole, Principal } from './policy.js';

export interface DevAccount {
  /** 账号标识：写入证据与日志的主体，形如 dev:qa。 */
  actorId: string;
  role: PlatformRole;
  /** 供界面/文档展示的中文名。 */
  label: string;
  orgId?: string;
  region?: string;
}

export const DEV_ACCOUNTS: readonly DevAccount[] = [
  { actorId: 'dev:admin', role: 'admin', label: '管理员（开发默认）' },
  { actorId: 'dev:publisher', role: 'publisher', label: '发布方' },
  { actorId: 'dev:reviewer', role: 'reviewer', label: '知识审核方' },
  { actorId: 'dev:qa', role: 'qa', label: 'QA' },
  { actorId: 'dev:qc', role: 'qc', label: '独立业务 QC' },
  { actorId: 'dev:pilot', role: 'pilot', label: '试点负责人' },
  { actorId: 'dev:employee', role: 'employee', label: '普通员工' },
  { actorId: 'dev:legal', role: 'legal', label: '法务' },
  { actorId: 'dev:supply', role: 'supply', label: '供应链' },
] as const;

export const DEFAULT_DEV_ACCOUNT = DEV_ACCOUNTS[0];

export function isPlatformRole(value: unknown): value is PlatformRole {
  return typeof value === 'string' && DEV_ACCOUNTS.some((account) => account.role === value);
}

/** 按账号标识取默认角色账号；未命中回退 admin（开发阶段默认）。 */
export function devPrincipal(actorId?: string): Principal {
  const account = actorId === undefined
    ? DEFAULT_DEV_ACCOUNT
    : DEV_ACCOUNTS.find((entry) => entry.actorId === actorId || entry.role === actorId) ?? DEFAULT_DEV_ACCOUNT;
  return {
    actorId: account.actorId,
    kind: 'operator',
    role: account.role,
    ...(account.orgId !== undefined ? { orgId: account.orgId } : {}),
    ...(account.region !== undefined ? { region: account.region } : {}),
  };
}
