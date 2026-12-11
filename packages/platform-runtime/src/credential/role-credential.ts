/** 角色级凭据签发（ROL-03 / ISO-03）：控制面按「发起人授权 ∩ 角色工具面」计算 actions，
 *  数据可见面写在凭据里；凭据时效受 Run 生命周期（runEndsAt）与 maxTtlMs 双上限约束，
 *  leaseEpoch 与 runId/roleRef 同现。凭据对象深冻结并携带签名，签名算法由调用方注入，
 *  本包不选算法；提示词或计划里的事后声明不改变凭据。 */

export interface RoleCredentialInitiator {
  readonly id: string;
  readonly grants: readonly string[];
}

export interface RoleCredentialRole {
  readonly ref: string;
  readonly toolSurface: readonly string[];
  readonly dataVisibility: readonly string[];
}

export interface RoleCredentialLaunchRef {
  readonly launchId: string;
  readonly fencingToken: number;
}

export interface RoleCredential {
  readonly version: number;
  readonly issuer: string;
  readonly audience: string;
  readonly subjectService: string;
  readonly orgId: string;
  readonly region: string;
  readonly projectId: string;
  readonly actions: readonly string[];
  readonly dataVisibility: readonly string[];
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly grantRef: string;
  readonly credentialId: string;
  readonly initiatorId: string;
  readonly runId: string;
  readonly roleRef: string;
  readonly leaseEpoch: number;
  readonly launchRef: RoleCredentialLaunchRef;
  readonly signature: string;
}

export type RoleCredentialPayload = Omit<RoleCredential, 'signature'>;

export type RoleCredentialSigner = (payload: RoleCredentialPayload) => string;

export interface RoleCredentialRequest {
  readonly version: number;
  readonly issuer: string;
  readonly audience: string;
  readonly subjectService: string;
  readonly orgId: string;
  readonly region: string;
  readonly projectId: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly runEndsAt: string;
  readonly maxTtlMs: number;
  readonly grantRef: string;
  readonly credentialId: string;
  readonly initiator: RoleCredentialInitiator;
  readonly role: RoleCredentialRole;
  readonly runId: string;
  readonly leaseEpoch: number;
  readonly launchRef: RoleCredentialLaunchRef;
}

export class RoleCredentialError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const requireText = (value: string, label: string): void => {
  if (typeof value !== 'string' || !value.trim()) {
    throw new RoleCredentialError('ROLE_CREDENTIAL_INVALID', `${label} 必须是非空字符串`);
  }
};

const requireInstant = (value: string, label: string): number => {
  const time = Date.parse(value);
  if (Number.isNaN(time)) {
    throw new RoleCredentialError('ROLE_CREDENTIAL_INVALID', `${label} 必须是可解析的 UTC 时间`);
  }
  return time;
};

/** 结构校验：必填字段非空、leaseEpoch ≥ 1 且与 runId/roleRef 同现、launchRef 完整、maxTtlMs 为正。 */
const validateRequest = (input: RoleCredentialRequest): void => {
  if (input.version !== 1) throw new RoleCredentialError('ROLE_CREDENTIAL_INVALID', 'version 必须是 1');
  requireText(input.issuer, 'issuer');
  requireText(input.audience, 'audience');
  requireText(input.subjectService, 'subjectService');
  requireText(input.orgId, 'orgId');
  requireText(input.region, 'region');
  requireText(input.projectId, 'projectId');
  requireText(input.grantRef, 'grantRef');
  requireText(input.credentialId, 'credentialId');
  requireText(input.initiator.id, 'initiator.id');
  requireText(input.role.ref, 'role.ref');
  requireText(input.runId, 'runId');
  requireText(input.launchRef.launchId, 'launchRef.launchId');
  if (!Number.isSafeInteger(input.leaseEpoch) || input.leaseEpoch < 1) {
    throw new RoleCredentialError('ROLE_CREDENTIAL_INVALID', 'leaseEpoch 必须是不小于 1 的整数');
  }
  if (!Number.isSafeInteger(input.launchRef.fencingToken) || input.launchRef.fencingToken < 1) {
    throw new RoleCredentialError('ROLE_CREDENTIAL_INVALID', 'launchRef.fencingToken 必须是不小于 1 的整数');
  }
  if (!Number.isSafeInteger(input.maxTtlMs) || input.maxTtlMs < 1) {
    throw new RoleCredentialError('ROLE_CREDENTIAL_INVALID', 'maxTtlMs 必须是正整数');
  }
  for (const grant of input.initiator.grants) requireText(grant, 'initiator.grants[]');
  for (const tool of input.role.toolSurface) requireText(tool, 'role.toolSurface[]');
  for (const scope of input.role.dataVisibility) requireText(scope, 'role.dataVisibility[]');
};

/** 时效校验：expiresAt 晚于 issuedAt、不超过 Run 生命周期（runEndsAt）、不超过 maxTtlMs。 */
const validateWindow = (input: RoleCredentialRequest): void => {
  const issuedAt = requireInstant(input.issuedAt, 'issuedAt');
  const expiresAt = requireInstant(input.expiresAt, 'expiresAt');
  const runEndsAt = requireInstant(input.runEndsAt, 'runEndsAt');
  if (expiresAt <= issuedAt) {
    throw new RoleCredentialError('ROLE_CREDENTIAL_INVALID', 'expiresAt 必须晚于 issuedAt');
  }
  if (expiresAt > runEndsAt) {
    throw new RoleCredentialError('ROLE_CREDENTIAL_TTL_EXCEEDS_RUN', '凭据时效不能超过 Run 生命周期（runEndsAt）');
  }
  if (expiresAt - issuedAt > input.maxTtlMs) {
    throw new RoleCredentialError('ROLE_CREDENTIAL_TTL_TOO_LONG', '凭据时效超过 maxTtlMs，短期凭据被拒');
  }
};

/** 求交集：保留发起人授权的顺序并去重，两边不同时具备的一律不进凭据。 */
const intersect = (grants: readonly string[], toolSurface: readonly string[]): string[] => {
  const surface = new Set(toolSurface);
  const picked = new Set<string>();
  const actions: string[] = [];
  for (const grant of grants) {
    if (surface.has(grant) && !picked.has(grant)) {
      picked.add(grant);
      actions.push(grant);
    }
  }
  return actions;
};

function deepFreeze(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    Object.freeze(value);
    return;
  }
  if (isJsonObject(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
}

/** 签发角色级凭据：actions 取「发起人授权 ∩ 角色工具面」，时效受 runEndsAt 与 maxTtlMs 双上限
 *  约束；无效请求抛 ROLE_CREDENTIAL_* 错误，成功返回深冻结且带签名的凭据对象。 */
export function issueRoleCredential(input: RoleCredentialRequest, sign: RoleCredentialSigner): RoleCredential {
  validateRequest(input);
  validateWindow(input);
  const payload: RoleCredentialPayload = {
    version: input.version,
    issuer: input.issuer,
    audience: input.audience,
    subjectService: input.subjectService,
    orgId: input.orgId,
    region: input.region,
    projectId: input.projectId,
    actions: intersect(input.initiator.grants, input.role.toolSurface),
    dataVisibility: [...input.role.dataVisibility],
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    grantRef: input.grantRef,
    credentialId: input.credentialId,
    initiatorId: input.initiator.id,
    runId: input.runId,
    roleRef: input.role.ref,
    leaseEpoch: input.leaseEpoch,
    launchRef: { ...input.launchRef },
  };
  deepFreeze(payload);
  const credential: RoleCredential = { ...payload, signature: sign(payload) };
  deepFreeze(credential);
  return credential;
}
