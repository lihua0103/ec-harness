/** DEC1C3RA1：Run 执行授权事实（operator 九字段）的纯签发与重核核心。
 *  无存储、无 I/O、不改既有凭据链：受信时钟、目录岗位授权读者、受信岗位版本读者由
 *  createRunAuthorizer 工厂注入（部署侧装配），绝不取自请求体。
 *  口径（产品/QA 已定）：不取首岗或默认岗；目录 clinicalGrant 无版本，岗位版本走独立
 *  受信读者并与 Run 冻结选岗交叉核对；冻结选岗只用于比对；旧 Run 历史不补；禁止重签
 *  补录；重核只认已有快照并按当前实权与受信版本判定；错误区分无资格（NO_QUALIFICATION）
 *  与受信读者异常（UNAVAILABLE），固定文案不泄露目录细节。 */
import { randomUUID } from 'node:crypto';

/** 受信目录岗位授权（与 policy.ClinicalGrant 同形状；目录不含岗位版本）。 */
export interface DirectoryClinicalGrant {
  readonly subjectId: string;
  readonly orgId?: string;
  readonly region?: string;
  readonly projectId: string;
  readonly clinicalRoles: readonly string[];
  readonly source: string;
  readonly capturedAt: string;
  readonly expiresAt: string;
}

/** 窄化已认证主体：不含平台权限角色，也不含临床岗位（两者与授权事实分离）。 */
export interface AuthorizationPrincipal {
  readonly actorId: string;
  readonly kind: 'operator' | 'service';
  readonly orgId?: string;
  readonly region?: string;
}

/** Run 冻结的选岗投影（只用于比对，绝不作为事实来源）。 */
export interface FrozenRoleSelection {
  readonly roles?: ReadonlyArray<{ readonly id: string; readonly version?: string }>;
}

/** 签发产物：九字段事实 + 冻结的签发时间/目录来源/有效期，只读。 */
export interface RunAuthorizationSnapshot {
  readonly runId: string;
  readonly actorId: string;
  readonly projectId: string;
  readonly kind: 'operator';
  readonly role: string;
  readonly roleVersion: string;
  readonly orgId?: string;
  readonly region?: string;
  readonly evidenceRef: string;
  readonly issuedAt: string;
  readonly source: string;
  readonly validUntil: string;
}

/** 无资格的具体口径（粗粒度代码，不含目录数据）。 */
export type RunAuthorizationDenial =
  | 'blank-input'
  | 'proxy'
  | 'role-selection-missing'
  | 'role-ambiguous'
  | 'version-missing'
  | 'version-conflict'
  | 'grant-missing'
  | 'grant-incomplete'
  | 'grant-expired'
  | 'domain-mismatch'
  | 'not-in-grant-role'
  | 'already-issued'
  | 'snapshot-mismatch';

export class RunAuthorizationError extends Error {
  constructor(
    /** NO_QUALIFICATION=策略判定无资格；UNAVAILABLE=受信读者/时钟异常（非资格问题）。 */
    readonly code: 'NO_QUALIFICATION' | 'UNAVAILABLE',
    readonly denial: RunAuthorizationDenial | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'RunAuthorizationError';
  }
}

/** 注入的受信读者集合：全部由部署工厂提供，请求体没有对应入口。 */
export interface RunAuthorizerDeps {
  readonly now: () => string;
  readonly grantOf: (
    principal: AuthorizationPrincipal,
    projectId: string,
  ) => DirectoryClinicalGrant | undefined;
  readonly roleVersionOf: (role: string) => string | undefined;
  readonly evidenceRefOf?: () => string;
}

export interface IssueRunAuthorizationInput {
  readonly runId: string;
  /** 服务端解析的运行项目（Work/知识绑定归属），不取自请求体。 */
  readonly projectId: string;
  readonly orgId?: string;
  readonly region?: string;
  readonly clinicalRoleSelection?: FrozenRoleSelection;
  /** 队形步骤的明确岗位（formation.roleId）；给定时优先且必须精确命中。 */
  readonly formationRoleId?: string;
  /** 该 Run 已有快照即拒绝，禁止重签补录。 */
  readonly existing?: RunAuthorizationSnapshot;
}

export interface RecheckRunAuthorizationInput {
  readonly snapshot: RunAuthorizationSnapshot;
  readonly principal: AuthorizationPrincipal;
  /** 当前 Run 上下文（防串用交叉核：快照必须仍属于这一 Run/项目）。 */
  readonly run?: { readonly runId: string; readonly projectId: string };
}

export interface RunAuthorizer {
  issue(input: IssueRunAuthorizationInput, principal: AuthorizationPrincipal): RunAuthorizationSnapshot;
  recheck(input: RecheckRunAuthorizationInput): RunAuthorizationSnapshot;
}

const deny: (denial: RunAuthorizationDenial) => never = (denial) => {
  throw new RunAuthorizationError('NO_QUALIFICATION', denial, `run authorization denied: ${denial}`);
};

/** 受信读者抛错一律归一为 UNAVAILABLE，原始异常细节不外泄。 */
const readTrusted = <T>(read: () => T): T => {
  try {
    return read();
  } catch {
    throw new RunAuthorizationError('UNAVAILABLE', undefined, 'trusted authorization reader failed');
  }
};

const trustedNowMs = (deps: RunAuthorizerDeps): { iso: string; ms: number } => {
  const iso = readTrusted(deps.now);
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    throw new RunAuthorizationError('UNAVAILABLE', undefined, 'trusted clock returned an invalid timestamp');
  }
  return { iso, ms };
};

const nonBlank = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

const sameTenant = (a: string | undefined, b: string | undefined): boolean =>
  (a ?? 'default') === (b ?? 'default');

/** 目录授权完整性：来源、捕获/到期时刻可解析，岗位清单非空且无空白占位。 */
const grantComplete = (grant: DirectoryClinicalGrant): boolean =>
  nonBlank(grant.subjectId) !== undefined
  && nonBlank(grant.projectId) !== undefined
  && nonBlank(grant.source) !== undefined
  && Array.isArray(grant.clinicalRoles)
  && grant.clinicalRoles.length > 0
  && grant.clinicalRoles.every((role) => nonBlank(role) !== undefined)
  && !Number.isNaN(Date.parse(grant.capturedAt))
  && !Number.isNaN(Date.parse(grant.expiresAt));

const grantActive = (grant: DirectoryClinicalGrant, nowMs: number): boolean =>
  Date.parse(grant.capturedAt) <= nowMs && nowMs < Date.parse(grant.expiresAt);

/** 同主体/同项目/同域（org/region，缺省归一 default）/目录同岗/未过期；任一缺口即拒。 */
const assertGrantCovers = (
  grant: DirectoryClinicalGrant | undefined,
  principal: AuthorizationPrincipal,
  role: string,
  scope: { projectId: string; orgId?: string; region?: string },
  nowMs: number,
): DirectoryClinicalGrant => {
  if (grant === undefined) deny('grant-missing');
  if (!grantComplete(grant)) deny('grant-incomplete');
  if (grant.subjectId !== principal.actorId) deny('domain-mismatch');
  if (grant.projectId !== scope.projectId) deny('domain-mismatch');
  if (!sameTenant(grant.orgId, principal.orgId) || !sameTenant(grant.region, principal.region)) {
    deny('domain-mismatch');
  }
  if (!sameTenant(grant.orgId, scope.orgId) || !sameTenant(grant.region, scope.region)) {
    deny('domain-mismatch');
  }
  if (!grant.clinicalRoles.includes(role)) deny('not-in-grant-role');
  if (!grantActive(grant, nowMs)) deny('grant-expired');
  return grant;
};

/** 岗位来源二选一：明确队形岗，或冻结选岗恰为唯一岗；首岗/默认岗一律不可得。 */
const resolveRole = (input: IssueRunAuthorizationInput): string => {
  if (input.formationRoleId !== undefined && nonBlank(input.formationRoleId) === undefined) {
    deny('blank-input');
  }
  const formationRole = nonBlank(input.formationRoleId);
  if (formationRole !== undefined) return formationRole;
  const roles = input.clinicalRoleSelection?.roles ?? [];
  if (roles.length === 0) deny('role-selection-missing');
  if (roles.length > 1) deny('role-ambiguous');
  const roleId = nonBlank(roles[0].id);
  if (roleId === undefined) deny('blank-input');
  return roleId;
};

/** 冻结选岗自报的版本（唯一岗路径才有）：只用于与受信读者比对。 */
const declaredVersionOf = (input: IssueRunAuthorizationInput): string | undefined => {
  if (input.formationRoleId !== undefined) return undefined;
  const roles = input.clinicalRoleSelection?.roles ?? [];
  return roles.length === 1 ? nonBlank(roles[0].version) : undefined;
};

/** 版本只来自独立受信读者：缺版本即拒（禁止默认版本），自报不符即冲突。 */
const assertTrustedVersion = (
  role: string,
  declaredVersion: string | undefined,
  deps: RunAuthorizerDeps,
): string => {
  const version = nonBlank(readTrusted(() => deps.roleVersionOf(role)));
  if (version === undefined) deny('version-missing');
  if (declaredVersion !== undefined && declaredVersion !== version) deny('version-conflict');
  return version;
};

/** 重核入口的快照形状核：kind 必须是 operator，核心字段与时刻完整可解析。 */
const snapshotShapeOf = (
  value: RunAuthorizationSnapshot,
): RunAuthorizationSnapshot => {
  if (!value || typeof value !== 'object' || value.kind !== 'operator') deny('snapshot-mismatch');
  const fields = [
    value.runId, value.actorId, value.projectId, value.role, value.roleVersion,
    value.evidenceRef, value.issuedAt, value.source, value.validUntil,
  ];
  if (fields.some((field) => nonBlank(field) === undefined)) deny('blank-input');
  if (Number.isNaN(Date.parse(value.issuedAt)) || Number.isNaN(Date.parse(value.validUntil))) {
    deny('snapshot-mismatch');
  }
  return value;
};

/** DEC1C3RA1 纯核心工厂：签发与重核共用同一组受信读者，调用方无法注入请求事实。 */
export function createRunAuthorizer(deps: RunAuthorizerDeps): RunAuthorizer {
  const evidenceRefOf = (): string => deps.evidenceRefOf?.() ?? `runauth:${randomUUID()}`;
  const issue = (
    input: IssueRunAuthorizationInput,
    principal: AuthorizationPrincipal,
  ): RunAuthorizationSnapshot => {
    if (input.existing !== undefined) deny('already-issued');
    const runId = nonBlank(input.runId);
    const projectId = nonBlank(input.projectId);
    if (runId === undefined || projectId === undefined) deny('blank-input');
    if (nonBlank(principal.actorId) === undefined) deny('blank-input');
    if (principal.kind !== 'operator') deny('proxy');
    const role = resolveRole(input);
    const roleVersion = assertTrustedVersion(role, declaredVersionOf(input), deps);
    const orgId = nonBlank(input.orgId);
    const region = nonBlank(input.region);
    const { iso, ms } = trustedNowMs(deps);
    const grant = readTrusted(() => deps.grantOf(principal, projectId));
    const covered = assertGrantCovers(grant, principal, role, { projectId, orgId, region }, ms);
    // 事实主体恒等于已认证主体：结构上杜绝代签；九字段 + 签发时间/来源/有效期一并冻结。
    return Object.freeze({
      runId,
      actorId: principal.actorId,
      projectId,
      kind: 'operator' as const,
      role,
      roleVersion,
      ...(orgId !== undefined ? { orgId } : {}),
      ...(region !== undefined ? { region } : {}),
      evidenceRef: evidenceRefOf(),
      issuedAt: iso,
      source: covered.source,
      validUntil: covered.expiresAt,
    });
  };
  const recheck = (input: RecheckRunAuthorizationInput): RunAuthorizationSnapshot => {
    const snapshot = snapshotShapeOf(input.snapshot);
    const principal = input.principal;
    if (principal.kind !== 'operator') deny('proxy');
    if (principal.actorId !== snapshot.actorId) deny('proxy');
    if (!sameTenant(principal.orgId, snapshot.orgId) || !sameTenant(principal.region, snapshot.region)) {
      deny('domain-mismatch');
    }
    if (input.run !== undefined
      && (nonBlank(input.run.runId) !== snapshot.runId || nonBlank(input.run.projectId) !== snapshot.projectId)) {
      deny('snapshot-mismatch');
    }
    const { ms } = trustedNowMs(deps);
    if (ms >= Date.parse(snapshot.validUntil)) deny('grant-expired');
    // 只认已有快照并核当前实权：目录授权缺失即视为撤回；版本被替换即冲突；绝不重签改写。
    const grant = readTrusted(() => deps.grantOf(principal, snapshot.projectId));
    assertGrantCovers(grant, principal, snapshot.role, snapshot, ms);
    const currentVersion = nonBlank(readTrusted(() => deps.roleVersionOf(snapshot.role)));
    if (currentVersion === undefined) deny('version-missing');
    if (currentVersion !== snapshot.roleVersion) deny('version-conflict');
    return snapshot;
  };
  return { issue, recheck };
}
