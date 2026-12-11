/** 角色级凭据校验（ROL-03 / ISO-03 / RUN-02）：执行域读正文与执行工具前校验签名、单值受众、
 *  UTC 时间窗与活跃 launch 对应关系——runId/roleRef/leaseEpoch 三元组、launchRef 必须匹配
 *  已登记的 launchId 与 fencingToken。校验只看凭据本身，角色的自述、提示词声明、编排计划
 *  都不改变凭据内容。 */
import type { RoleCredential } from './role-credential.js';
import { RoleCredentialError } from './role-credential.js';

export type RoleCredentialRejectionCode =
  | 'ROLE_CREDENTIAL_SIGNATURE_INVALID'
  | 'ROLE_CREDENTIAL_EXPIRED'
  | 'ROLE_CREDENTIAL_AUDIENCE_MISMATCH'
  | 'ROLE_CREDENTIAL_LAUNCH_MISMATCH'
  | 'ROLE_CREDENTIAL_EPOCH_STALE';

export interface RegisteredLaunch {
  readonly runId: string;
  readonly launchId: string;
  readonly fencingToken: number;
  readonly leaseEpoch: number;
}

export interface RoleCredentialVerifyOptions {
  readonly now: string;
  readonly verifySignature: (credential: RoleCredential) => boolean;
  readonly expectedAudience: string;
  readonly launch: RegisteredLaunch;
}

export type RoleCredentialVerification =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: RoleCredentialRejectionCode };

/** 全量校验：签名 → 受众 → 时间窗 → launch（runId/launchId/fencingToken）→ epoch，任一不符
 *  返回 { ok: false, code }，全部通过返回 { ok: true }；凭据 epoch 落后于活跃 launch 记 EPOCH_STALE。 */
export function verifyRoleCredential(
  credential: RoleCredential,
  options: RoleCredentialVerifyOptions,
): RoleCredentialVerification {
  if (!options.verifySignature(credential)) return { ok: false, code: 'ROLE_CREDENTIAL_SIGNATURE_INVALID' };
  if (credential.audience !== options.expectedAudience) {
    return { ok: false, code: 'ROLE_CREDENTIAL_AUDIENCE_MISMATCH' };
  }
  const now = Date.parse(options.now);
  const expiresAt = Date.parse(credential.expiresAt);
  if (Number.isNaN(now) || Number.isNaN(expiresAt) || now > expiresAt) {
    return { ok: false, code: 'ROLE_CREDENTIAL_EXPIRED' };
  }
  if (credential.runId !== options.launch.runId) return { ok: false, code: 'ROLE_CREDENTIAL_LAUNCH_MISMATCH' };
  if (credential.launchRef.launchId !== options.launch.launchId) {
    return { ok: false, code: 'ROLE_CREDENTIAL_LAUNCH_MISMATCH' };
  }
  if (credential.launchRef.fencingToken !== options.launch.fencingToken) {
    return { ok: false, code: 'ROLE_CREDENTIAL_LAUNCH_MISMATCH' };
  }
  if (credential.leaseEpoch < options.launch.leaseEpoch) return { ok: false, code: 'ROLE_CREDENTIAL_EPOCH_STALE' };
  if (credential.leaseEpoch > options.launch.leaseEpoch) return { ok: false, code: 'ROLE_CREDENTIAL_LAUNCH_MISMATCH' };
  return { ok: true };
}

/** 工具执行前校验：不在凭据 actions 内抛 TOOL_NOT_GRANTED——actions 是「发起人授权 ∩ 角色工具面」，
 *  交集为空时即使角色卡列了该工具也拒。 */
export function assertToolAllowed(credential: RoleCredential, toolName: string): void {
  if (!credential.actions.includes(toolName)) {
    throw new RoleCredentialError('TOOL_NOT_GRANTED', `工具 ${toolName} 不在凭据 actions 内，执行被控制面拒绝`);
  }
}

/** 数据读取前校验：scope 不在凭据 dataVisibility 内抛 DATA_SCOPE_NOT_VISIBLE。 */
export function assertDataVisible(credential: RoleCredential, scope: string): void {
  if (!credential.dataVisibility.includes(scope)) {
    throw new RoleCredentialError('DATA_SCOPE_NOT_VISIBLE', `数据面 ${scope} 不在凭据数据可见面内，读取被拒`);
  }
}

/** 两方来源可查：凭据同时携带发起人与数字角色引用，返回 { initiatorId, roleRef }。 */
export function credentialOrigins(credential: RoleCredential): { readonly initiatorId: string; readonly roleRef: string } {
  return { initiatorId: credential.initiatorId, roleRef: credential.roleRef };
}
