/** EL-08/CR01+CR02/CR06（G6）+ G10（CR03）+ G14（EL-12/CR01/CR04）：学习面受信岗位解析器工厂。
 *
 *  G6 口径：岗位只由「同一实例的权威 Run 登记」（service.setRunBindingResolver 注入的
 *  真实绑定解析；authority-cli 为 installed.resolveRunBinding，cordis 为其绑定投影闭包）
 *  按请求 runId 逐请求解析；严禁按任意文件路径读请求侧绑定充当授权（文件工厂已废除）。
 *  请求体/路径自报岗位一律不采信（核对在 http.ts contextFrom），绝不硬编码 authorized。
 *  请求缺 runId/占位 'scoring'、登记未命中（未知 run）→ undefined（不盖章，自报岗位仍被
 *  http 面拒）；登记抛错或形状非法 → null（失败关闭）；生产缺登记注入 → null（缺证拒绝
 *  授权），开发态缺注入 → undefined（保持普通非学习请求与本地流程不变）。绑定租户与请求
 *  主体租户逐维核对（'default' 缺省归一），不属于请求主体的登记不盖章。
 *  G10（CR03）：同租户不得借他人 Run 的岗位——生产态登记必须返回真实运行授权事实
 *  `authorizedFor {runId, actorId, projectId, role, roleVersion?, orgId?, region?, evidenceRef}`
 *  （控制面独立持久授权端口按实际认证 principal 派生），逐项核对请求主体 actorId、
 *  orgId/region 域覆盖、Run 项目 projectId、运行 runId、临床岗位与版本及证据引用；
 *  缺运行授权事实、主体不符、域/项目/运行不符、岗位缺失/不符、或非 operator 的可信服务
 *  委派（无受信依据）一律返回 null（失败关闭，不盖章、不采信自报岗位）。岗位不得仅取
 *  登记绑定顶层 role 自证：生产态绑定声明岗位必须与授权事实的岗位/版本逐项一致。
 *  runId 仅作登记查找键，不是授权本身。 */

export interface TrustedLearningRole {
  roleId: string;
  roleVersion?: string;
}

export interface LearningRoleRequest {
  readonly actorId: string;
  readonly kind: string;
  readonly orgId: string;
  readonly region: string;
  readonly projectId?: string;
  /** 请求 run（学习写入体 runId/sourceRunId）：登记查找键，不是授权本身。缺省视为无 run。 */
  readonly runId?: string;
  /** G14：请求声明的临床岗位及版本，只用于与授权事实比对，绝不作为事实来源。 */
  readonly role?: string;
  readonly roleVersion?: string;
}

/** 权威 Run 登记（第二参为请求主体上下文：实际认证 principal + 请求项目；旧一参实现仍兼容）。 */
export type LearningRoleRegistry = (runId: string, request?: LearningRoleRequest) => unknown;

export type LearningRoleResolver =
  (request: LearningRoleRequest) => TrustedLearningRole | null | undefined;

/** 真实运行授权事实（G10/G14）：控制面按独立持久授权证据映射，不来自请求自报或绑定自证。 */
export interface RunAuthorizationFacts {
  runId: string;
  actorId: string;
  projectId: string;
  role: string;
  roleVersion?: string;
  orgId?: string;
  region?: string;
  kind?: string;
  evidenceRef: string;
}

/** 受信岗位形状校验（与 run-binding-file parseRunBindingRole 同口径）：roleId 非空字符串；
 *  roleVersion 缺省或非空字符串；undefined 原样返回（未声明）；其余形状一律 null。 */
export function trustedRoleOf(value: unknown): TrustedLearningRole | null | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object') return null;
  const roleId = (value as { roleId?: unknown }).roleId;
  const roleVersion = (value as { roleVersion?: unknown }).roleVersion;
  if (typeof roleId !== 'string' || roleId.trim() === '') return null;
  if (roleVersion !== undefined && (typeof roleVersion !== 'string' || roleVersion.trim() === '')) return null;
  return roleVersion !== undefined ? { roleId, roleVersion } : { roleId };
}

/** 租户归一（与 cordis bindingTemplateTenant 同口径）：空缺/空白 → 'default'
 *  （学习轮驱动以 x-dsh-org/x-dsh-region=default 登记与请求）。 */
export const tenantValueOf = (value: unknown): string =>
  typeof value === 'string' && value.trim() !== '' ? value : 'default';

const isNonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** CR06：绑定租户与请求主体租户逐维核对（org/region 各自独立）。绑定未声明租户维度按
 *  'default' 缺省参与核对：绑定缺维度而主体显式声明非缺省租户 → 不属于该主体，不盖章。 */
export function bindingTenantMatches(
  binding: { orgId?: unknown; region?: unknown } | null | undefined,
  request: Pick<LearningRoleRequest, 'orgId' | 'region'>,
): boolean {
  if (!binding || typeof binding !== 'object') return false;
  return tenantValueOf(binding.orgId) === tenantValueOf(request.orgId)
    && tenantValueOf(binding.region) === tenantValueOf(request.region);
}

const isUsableRunId = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && value !== 'scoring';

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** G14（EL-12/CR01/CR04）：运行授权事实形状校验——必须声明 runId/actorId/projectId/role/
 *  evidenceRef 非空字符串，可选 roleVersion/orgId/region/kind 必须为非空字符串；其余形状
 *  一律 null（不可证实，失败关闭）。 */
export function runAuthorizationFactsOf(value: unknown): RunAuthorizationFacts | null {
  const record = recordOf(value);
  if (!record) return null;
  if (!isNonEmpty(record.runId) || !isNonEmpty(record.actorId) || !isNonEmpty(record.projectId)) return null;
  if (!isNonEmpty(record.role) || !isNonEmpty(record.evidenceRef)) return null;
  if (record.roleVersion !== undefined && !isNonEmpty(record.roleVersion)) return null;
  if (record.orgId !== undefined && !isNonEmpty(record.orgId)) return null;
  if (record.region !== undefined && !isNonEmpty(record.region)) return null;
  if (record.kind !== undefined && !isNonEmpty(record.kind)) return null;
  return {
    runId: record.runId,
    actorId: record.actorId,
    projectId: record.projectId,
    role: record.role,
    evidenceRef: record.evidenceRef,
    ...(record.roleVersion !== undefined ? { roleVersion: record.roleVersion as string } : {}),
    ...(record.orgId !== undefined ? { orgId: record.orgId as string } : {}),
    ...(record.region !== undefined ? { region: record.region as string } : {}),
    ...(record.kind !== undefined ? { kind: record.kind as string } : {}),
  };
}

/** G10（CR03）+ G14（EL-12/CR01/CR04）：解析结果必须带独立持久运行授权事实且与请求主体、
 *  域（org/region，缺维度按 'default' 归一后逐维覆盖核对）、运行 runId、项目、临床岗位与
 *  版本一致；生产态缺事实/缺岗位证据/缺版本/主体或域或运行或项目不符/非 operator（无可信
 *  服务委派依据）一律 false（失败关闭）。开发态无授权事实保持 G6 旧行为（仅租户核对），
 *  有事实则同样必须匹配（错即 false）。绑定顶层 role 不得自证：已声明岗位必须与事实逐项一致。 */
function authorizedRunOf(
  resolved: Record<string, unknown>,
  request: LearningRoleRequest,
  production: boolean,
): boolean {
  const contextValue = resolved.context;
  const context = contextValue === undefined
    ? { orgId: resolved.orgId, region: resolved.region }
    : recordOf(contextValue);
  if (context === undefined) return false;
  if (!bindingTenantMatches(context, request)) return false;
  const factsRaw = resolved.authorizedFor;
  if (!production && factsRaw === undefined) return true;
  if (production && request.kind !== 'operator') return false;
  const facts = runAuthorizationFactsOf(factsRaw);
  if (facts === null) return false;
  if (facts.actorId !== request.actorId) return false;
  if (facts.kind !== undefined && facts.kind !== request.kind) return false;
  if (facts.runId !== request.runId) return false;
  if (production && facts.roleVersion === undefined) return false;
  if (tenantValueOf(facts.orgId) !== tenantValueOf(request.orgId)) return false;
  if (tenantValueOf(facts.region) !== tenantValueOf(request.region)) return false;
  if (request.role !== undefined && request.role !== facts.role) return false;
  if (request.roleVersion !== undefined && request.roleVersion !== facts.roleVersion) return false;
  const declared = trustedRoleOf(resolved.role);
  if (declared === null) return false;
  if (declared !== undefined) {
    if (declared.roleId !== facts.role) return false;
    if ((declared.roleVersion ?? undefined) !== (facts.roleVersion ?? undefined)) return false;
  }
  const runProject = isNonEmpty(context.projectId) ? context.projectId
    : isNonEmpty(resolved.projectId) ? resolved.projectId as string : undefined;
  if (runProject === undefined || facts.projectId !== runProject) return false;
  if (isNonEmpty(request.projectId) && request.projectId !== runProject) return false;
  return true;
}

/** G6/G10/G14：由同一实例的权威 Run 登记构建学习面受信岗位解析器（cordis / authority-cli 共用）。
 *  registry 即 service.setRunBindingResolver 的同一解析函数（权威登记，生产含身份/摘要校验）；
 *  逐请求以「请求 runId + 实际认证主体请求」查登记，命中且授权事实与主体/域/运行/项目/
 *  岗位与版本一致才取登记绑定顶层 role（绑定 role 只作被事实核对的声明，不自证）。
 *  production：registry 未注入 → null；开发态未注入 → undefined。G16：生产态登记未命中
 *  （无授权事实/未知 run/非对象）一律返回 null 显式拒绝，绝不回落 undefined 绕过拒绝标记；
 *  未提供可用 runId（普通非学习路径）仍在最前返回 undefined（区分普通路径）。
 *  registry 查询抛错、解析形状非法、授权事实缺失/不符 → null（失败关闭）。 */
export function learningRoleResolverOfRegistry(
  registry: LearningRoleRegistry | undefined,
  opts: { production?: boolean } = {},
): LearningRoleResolver {
  const production = opts.production === true;
  return (request) => {
    if (!isUsableRunId(request?.runId)) return undefined;
    if (registry === undefined) return production ? null : undefined;
    let resolved: unknown;
    try {
      resolved = registry(request.runId as string, request);
    } catch {
      return null;
    }
    // G16：生产态缺登记/缺授权事实是非对象值 → null（显式拒绝标记），不是 undefined。
    if (!resolved || typeof resolved !== 'object') return production ? null : undefined;
    const record = resolved as Record<string, unknown>;
    if (!authorizedRunOf(record, request, production)) {
      return production ? null : undefined;
    }
    return trustedRoleOf(record.role);
  };
}

/** G10/G14（CR03/CR01/CR04）：激活上下文等路由的运行授权核对（核主体、域、运行、项目与
 *  临床岗位证据，不自授）。以同一权威登记按实际认证 principal + runId 查找；生产态运行
 *  授权事实须覆盖主体/域/运行/项目/岗位与版本且与登记声明岗位一致才返回 true。生产态缺
 *  登记/缺事实/缺岗位证据/非 operator 一律 false（失败关闭）；开发态缺事实保持旧行为
 *  （凭登记租户一致放行），有事实则仍须逐项一致。 */
export function learningRunAuthorizationOfRegistry(
  registry: LearningRoleRegistry | undefined,
  opts: { production?: boolean } = {},
): (request: LearningRoleRequest) => boolean {
  const production = opts.production === true;
  return (request) => {
    if (!isUsableRunId(request?.runId)) return false;
    if (registry === undefined) return !production;
    if (production && request.kind !== 'operator') return false;
    if (!isNonEmpty(request.actorId)) return false;
    let resolved: unknown;
    try {
      resolved = registry(request.runId as string, request);
    } catch {
      return false;
    }
    const record = recordOf(resolved);
    if (!record) return false;
    if (!authorizedRunOf(record, request, production)) return false;
    if (!production) return true;
    // 生产态：项目维度必须可证实（运行项目存在且与请求声明一致，已在 authorizedRunOf 核对）。
    const context = recordOf(record.context) ?? { orgId: record.orgId, region: record.region };
    return isNonEmpty(context.projectId);
  };
}
