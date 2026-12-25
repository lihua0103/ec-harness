/** EL-08：受信岗位透传与检索收窄网关。
 *
 *  受信字段（orgId/regionId/projectId/sceneId/edcRevisions/roleId 等）只来自服务端冻结计划、
 *  绑定与鉴权主体；请求体自报的岗位/机构/项目等一律记录并忽略，绝不作为授权依据；
 *  自报值与受信值冲突时抛 TrustedRoleError（message = TRUSTED_ROLE_MISMATCH）并附审计记录。
 *  收窄顺序固定：先鉴权与范围/版本/撤回校验 → 再按受信岗位收窄 → 最后交给检索。
 *  鉴权与范围校验不可关闭；TRUSTED_ROLE_GATE（默认关）只切换受信岗位收窄的旧/新口径。
 *  错误按包内既有风格 throw new Error('CODE')（TrustedRoleError 为带审计的 Error 子类）。 */

export const TRUSTED_ROLE_MISMATCH = 'TRUSTED_ROLE_MISMATCH';
export const TRUSTED_ROLE_GATE_ENV = 'TRUSTED_ROLE_GATE';
export const TRUSTED_ROLE_AUTH_REQUIRED = 'KNOWLEDGE_AUTH_REQUIRED';

/** 受信岗位上下文：只由 resolveTrustedRole 从服务端来源产出。 */
export interface TrustedRoleContext {
  orgId: string;
  regionId?: string;
  projectId: string;
  sceneId?: string;
  edcRevisions: readonly string[];
  roleId: string;
  roleVersion?: string;
  pluginId?: string;
  actorId?: string;
  /** 鉴权主体是否被授予受信 roleId；false 时 authorizeAndNarrow 直接拒绝且不触碰条目。 */
  authorized: boolean;
}

export interface TrustedPrincipal {
  actorId?: string;
  orgId?: string;
  regionId?: string;
  /** 鉴权主体被授予的岗位集合（服务端鉴权结果）。 */
  roleIds?: readonly string[];
}

export interface FrozenPlanSource {
  orgId?: string;
  regionId?: string;
  projectId?: string;
  sceneId?: string;
  scenario?: string;
  edcRevisions?: readonly string[];
  roleId?: string;
  roleVersion?: string;
  pluginId?: string;
}

export interface TrustedBindingSource {
  orgId?: string;
  regionId?: string;
  region?: string;
  projectId?: string;
  sceneId?: string;
  scenario?: string;
  edcRevisions?: readonly string[];
  roleId?: string;
  roleVersion?: string;
  pluginId?: string;
}

export interface ResolveTrustedRoleInput {
  principal?: TrustedPrincipal | null;
  frozenPlan?: FrozenPlanSource | null;
  binding?: TrustedBindingSource | null;
  /** 请求体（未受信）：其中的授权相关字段只记录、不采信；与受信值冲突即拒绝。 */
  request?: Record<string, unknown> | null;
}

export interface TrustedRoleConflict {
  field: string;
  trusted: unknown;
  reported: unknown;
}

export interface TrustedRoleAudit {
  decision: 'ACCEPTED' | 'REJECTED';
  code?: typeof TRUSTED_ROLE_MISMATCH;
  actorId?: string;
  roleId?: string;
  orgId?: string;
  projectId?: string;
  ignoredSelfReportedFields: readonly string[];
  conflicts: readonly TrustedRoleConflict[];
  missingTrustedFields: readonly string[];
}

export class TrustedRoleError extends Error {
  readonly code = TRUSTED_ROLE_MISMATCH;
  readonly audit: TrustedRoleAudit;

  constructor(audit: TrustedRoleAudit) {
    super(TRUSTED_ROLE_MISMATCH);
    this.name = 'TrustedRoleError';
    this.audit = audit;
  }
}

export interface TrustedRoleResolution {
  context: TrustedRoleContext;
  audit: TrustedRoleAudit;
}

/** 请求体中可能被模型/调用方自报的授权相关字段（固定顺序记录）。 */
const SELF_REPORTED_AUTH_FIELDS: readonly string[] = Object.freeze([
  'roleId', 'roles', 'roleVersion', 'orgId', 'regionId', 'region', 'projectId',
  'sceneId', 'scenario', 'edcRevisions', 'pluginId', 'actorId', 'authorized',
]);

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const canonical = (value: unknown): string => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return 'null';
};

/** 开关 TRUSTED_ROLE_GATE：默认关；仅 '1'/'true'（忽略大小写与空白）视为打开。 */
export function trustedRoleGateEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env[TRUSTED_ROLE_GATE_ENV];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value === '1' || value === 'true';
}

interface ResolvedTrustedFields {
  orgId?: string;
  regionId?: string;
  projectId?: string;
  sceneId?: string;
  edcRevisions: string[];
  roleId?: string;
  roleVersion?: string;
  pluginId?: string;
  actorId?: string;
  authorized: boolean;
}

interface FieldResolution {
  value?: string;
  missing: boolean;
  conflicts: TrustedRoleConflict[];
}

function resolveTrustedText(
  field: string,
  sources: readonly { source: string; value: unknown }[],
): FieldResolution {
  const present: string[] = [];
  for (const item of sources) {
    if (!isNonEmptyString(item.value)) continue;
    present.push(item.value);
  }
  if (present.length === 0) return { missing: true, conflicts: [] };
  const trusted = present[0];
  const conflicts: TrustedRoleConflict[] = [];
  for (const other of present.slice(1)) {
    if (other !== trusted) conflicts.push({ field, trusted, reported: other });
  }
  return { value: trusted, missing: false, conflicts };
}

function resolveTrustedRevisions(
  sources: readonly { source: string; value: unknown }[],
): { value: string[]; conflicts: TrustedRoleConflict[] } {
  const lists: string[][] = [];
  for (const item of sources) {
    if (!Array.isArray(item.value)) continue;
    const normalized = [...new Set(item.value.filter((entry): entry is string => isNonEmptyString(entry)))]
      .sort(compareCodeUnits);
    lists.push(normalized);
  }
  if (lists.length === 0) return { value: [], conflicts: [] };
  const trusted = lists[0];
  const conflicts: TrustedRoleConflict[] = [];
  for (const other of lists.slice(1)) {
    if (canonical(other) !== canonical(trusted)) {
      conflicts.push({ field: 'edcRevisions', trusted, reported: other });
    }
  }
  return { value: trusted, conflicts };
}

function trustedExpectation(field: string, fields: ResolvedTrustedFields): unknown {
  switch (field) {
    case 'roleId':
      return fields.roleId;
    case 'roles':
      return fields.roleId !== undefined ? [fields.roleId] : undefined;
    case 'roleVersion':
      return fields.roleVersion;
    case 'orgId':
      return fields.orgId;
    case 'regionId':
    case 'region':
      return fields.regionId;
    case 'projectId':
      return fields.projectId;
    case 'sceneId':
    case 'scenario':
      return fields.sceneId;
    case 'edcRevisions':
      return fields.edcRevisions;
    case 'pluginId':
      return fields.pluginId;
    case 'actorId':
      return fields.actorId;
    case 'authorized':
      return fields.authorized;
    default:
      return undefined;
  }
}

function normalizeReportedValue(field: string, value: unknown): unknown {
  if (field === 'roles' || field === 'edcRevisions') {
    if (!Array.isArray(value)) return value;
    return [...new Set(value.filter((entry): entry is string => isNonEmptyString(entry)))].sort(compareCodeUnits);
  }
  return value;
}

/** 从服务端冻结计划/绑定/鉴权主体解析受信岗位上下文。
 *  成功返回 { context, audit }；受信来源互相冲突、缺少关键受信字段或请求自报与受信值冲突时
 *  抛 TrustedRoleError（message=TRUSTED_ROLE_MISMATCH，err.audit 为审计记录），不采用自报值。 */
export function resolveTrustedRole(input: ResolveTrustedRoleInput): TrustedRoleResolution {
  const principal = input.principal ?? undefined;
  const frozenPlan = input.frozenPlan ?? undefined;
  const binding = input.binding ?? undefined;
  const request = input.request && typeof input.request === 'object' ? input.request : undefined;

  const conflicts: TrustedRoleConflict[] = [];
  const collect = (field: string, sources: readonly { source: string; value: unknown }[], required: boolean) => {
    const resolved = resolveTrustedText(field, sources);
    conflicts.push(...resolved.conflicts);
    return { value: resolved.value, missing: required && resolved.missing };
  };
  const orgId = collect('orgId', [
    { source: 'principal', value: principal?.orgId },
    { source: 'frozenPlan', value: frozenPlan?.orgId },
    { source: 'binding', value: binding?.orgId },
  ], true);
  const regionId = collect('regionId', [
    { source: 'principal', value: principal?.regionId },
    { source: 'frozenPlan', value: frozenPlan?.regionId },
    { source: 'binding', value: binding?.regionId ?? binding?.region },
  ], false);
  const projectId = collect('projectId', [
    { source: 'frozenPlan', value: frozenPlan?.projectId },
    { source: 'binding', value: binding?.projectId },
  ], true);
  const sceneId = collect('sceneId', [
    { source: 'frozenPlan', value: frozenPlan?.sceneId ?? frozenPlan?.scenario },
    { source: 'binding', value: binding?.sceneId ?? binding?.scenario },
  ], false);
  const roleId = collect('roleId', [
    { source: 'frozenPlan', value: frozenPlan?.roleId },
    { source: 'binding', value: binding?.roleId },
  ], true);
  const roleVersion = collect('roleVersion', [
    { source: 'frozenPlan', value: frozenPlan?.roleVersion },
    { source: 'binding', value: binding?.roleVersion },
  ], false);
  const pluginId = collect('pluginId', [
    { source: 'frozenPlan', value: frozenPlan?.pluginId },
    { source: 'binding', value: binding?.pluginId },
  ], false);
  const actorId = collect('actorId', [
    { source: 'principal', value: principal?.actorId },
  ], false);
  const revisions = resolveTrustedRevisions([
    { source: 'frozenPlan', value: frozenPlan?.edcRevisions },
    { source: 'binding', value: binding?.edcRevisions },
  ]);
  conflicts.push(...revisions.conflicts);

  const authorized = actorId.value !== undefined && roleId.value !== undefined
    && Array.isArray(principal?.roleIds) && principal.roleIds.includes(roleId.value);

  const fields: ResolvedTrustedFields = {
    ...(orgId.value !== undefined ? { orgId: orgId.value } : {}),
    ...(regionId.value !== undefined ? { regionId: regionId.value } : {}),
    ...(projectId.value !== undefined ? { projectId: projectId.value } : {}),
    ...(sceneId.value !== undefined ? { sceneId: sceneId.value } : {}),
    edcRevisions: revisions.value,
    ...(roleId.value !== undefined ? { roleId: roleId.value } : {}),
    ...(roleVersion.value !== undefined ? { roleVersion: roleVersion.value } : {}),
    ...(pluginId.value !== undefined ? { pluginId: pluginId.value } : {}),
    ...(actorId.value !== undefined ? { actorId: actorId.value } : {}),
    authorized,
  };

  const ignoredSelfReportedFields: string[] = [];
  if (request) {
    for (const field of SELF_REPORTED_AUTH_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(request, field)) continue;
      const reportedRaw = request[field];
      if (reportedRaw === undefined || reportedRaw === null) continue;
      ignoredSelfReportedFields.push(field);
      const expected = trustedExpectation(field, fields);
      const reported = normalizeReportedValue(field, reportedRaw);
      if (expected === undefined || canonical(expected) !== canonical(reported)) {
        conflicts.push({ field, trusted: expected, reported });
      }
    }
  }

  const missingTrustedFields: string[] = [
    ...(orgId.missing ? ['orgId'] : []),
    ...(projectId.missing ? ['projectId'] : []),
    ...(roleId.missing ? ['roleId'] : []),
  ];

  if (conflicts.length > 0 || missingTrustedFields.length > 0) {
    throw new TrustedRoleError({
      decision: 'REJECTED',
      code: TRUSTED_ROLE_MISMATCH,
      ...(fields.actorId !== undefined ? { actorId: fields.actorId } : {}),
      ...(fields.roleId !== undefined ? { roleId: fields.roleId } : {}),
      ...(fields.orgId !== undefined ? { orgId: fields.orgId } : {}),
      ...(fields.projectId !== undefined ? { projectId: fields.projectId } : {}),
      ignoredSelfReportedFields,
      conflicts,
      missingTrustedFields,
    });
  }

  const context: TrustedRoleContext = Object.freeze({
    orgId: fields.orgId as string,
    ...(fields.regionId !== undefined ? { regionId: fields.regionId } : {}),
    projectId: fields.projectId as string,
    ...(fields.sceneId !== undefined ? { sceneId: fields.sceneId } : {}),
    edcRevisions: Object.freeze([...fields.edcRevisions]),
    roleId: fields.roleId as string,
    ...(fields.roleVersion !== undefined ? { roleVersion: fields.roleVersion } : {}),
    ...(fields.pluginId !== undefined ? { pluginId: fields.pluginId } : {}),
    ...(fields.actorId !== undefined ? { actorId: fields.actorId } : {}),
    authorized,
  });
  const audit: TrustedRoleAudit = Object.freeze({
    decision: 'ACCEPTED',
    ...(fields.actorId !== undefined ? { actorId: fields.actorId } : {}),
    roleId: context.roleId,
    orgId: context.orgId,
    projectId: context.projectId,
    ignoredSelfReportedFields: Object.freeze(ignoredSelfReportedFields),
    conflicts: Object.freeze([]),
    missingTrustedFields: Object.freeze([]),
  });
  return { context, audit };
}

/** 候选知识条目（检索收窄输入）：旧版字段可缺省，缺字段不得被当作“共用”。 */
export interface RetrievalCandidateEntry {
  knowledgeId: string;
  revision?: number;
  state?: string;
  withdrawn?: boolean;
  revoked?: boolean;
  releaseWithdrawn?: boolean;
  expiresAt?: string;
  validUntil?: string;
  scope?: string;
  pluginId?: string;
  projectId?: string;
  orgId?: string;
  region?: string;
  regionId?: string;
  /** 仅 shared:true 或 scope:'shared' 才是显式共用；缺省/旧版缺字段不视为共用。 */
  shared?: boolean;
  roles?: readonly string[];
  roleId?: string;
  roleVersion?: string;
  [key: string]: unknown;
}

export type ExclusionReason =
  | 'INPUT_INVALID'
  | 'WITHDRAWN'
  | 'NON_ACTIVE'
  | 'EXPIRED'
  | 'VERSION_MISMATCH'
  | 'CROSS_ORG'
  | 'CROSS_REGION'
  | 'CROSS_PROJECT'
  | 'CROSS_PLUGIN'
  | 'SCOPE_UNVERIFIED'
  | 'ROLE_NOT_AUTHORIZED';

export interface ExcludedCandidate {
  knowledgeId: string | null;
  revision?: number;
  reason: ExclusionReason;
}

export type NarrowedEntry<T extends RetrievalCandidateEntry> = T & { legacyVersion?: 'legacy' };

export interface AuthorizeAndNarrowResult<T extends RetrievalCandidateEntry> {
  entries: readonly NarrowedEntry<T>[];
  excluded: readonly ExcludedCandidate[];
  legacy: readonly { knowledgeId: string; revision?: number }[];
  gate: 'ON' | 'OFF';
  audit: {
    roleId: string;
    orgId: string;
    projectId: string;
    gate: 'ON' | 'OFF';
    considered: number;
    returned: number;
    legacyReturned: number;
    excludedCount: number;
  };
}

function assertAuthorizedContext(context: TrustedRoleContext): void {
  if (
    !context
    || context.authorized !== true
    || !isNonEmptyString(context.orgId)
    || !isNonEmptyString(context.projectId)
    || !isNonEmptyString(context.roleId)
  ) {
    throw new Error(TRUSTED_ROLE_AUTH_REQUIRED);
  }
}

function scopeExclusionReason(entry: RetrievalCandidateEntry, context: TrustedRoleContext): ExclusionReason | undefined {
  const shared = entry.shared === true || entry.scope === 'shared';
  const legacy = entry.shared === undefined;
  const entryOrg = entry.orgId;
  if (shared) {
    if (!isNonEmptyString(entryOrg)) return 'SCOPE_UNVERIFIED';
    if (entryOrg !== context.orgId) return 'CROSS_ORG';
  } else if (entryOrg !== undefined) {
    if (!isNonEmptyString(entryOrg) || entryOrg !== context.orgId) return 'CROSS_ORG';
  } else if (!legacy) {
    return 'SCOPE_UNVERIFIED';
  }
  const entryRegion = entry.regionId ?? entry.region;
  if (entryRegion !== undefined) {
    if (!isNonEmptyString(entryRegion)) return 'CROSS_REGION';
    if (!isNonEmptyString(context.regionId)) return 'SCOPE_UNVERIFIED';
    if (entryRegion !== context.regionId) return 'CROSS_REGION';
  }
  if (shared) return undefined;
  if (entry.pluginId !== undefined) {
    if (!isNonEmptyString(entry.pluginId)) return 'CROSS_PLUGIN';
    if (!isNonEmptyString(context.pluginId)) return 'SCOPE_UNVERIFIED';
    if (entry.pluginId !== context.pluginId) return 'CROSS_PLUGIN';
  }
  if (entry.projectId !== undefined) {
    if (!isNonEmptyString(entry.projectId) || entry.projectId !== context.projectId) return 'CROSS_PROJECT';
    return undefined;
  }
  if (entry.scope === 'project') return 'SCOPE_UNVERIFIED';
  if (entry.pluginId !== undefined) return undefined;
  return 'SCOPE_UNVERIFIED';
}

function declaredRolesOf(entry: RetrievalCandidateEntry): string[] {
  const roles: string[] = [];
  if (Array.isArray(entry.roles)) {
    for (const role of entry.roles) {
      if (isNonEmptyString(role)) roles.push(role);
    }
  }
  if (isNonEmptyString(entry.roleId)) roles.push(entry.roleId);
  return [...new Set(roles)];
}

/** 固定顺序收窄：先鉴权（不可关闭）→ 范围/版本/撤回/过期校验（不可关闭）→ 按受信岗位收窄。
 *  无权限直接抛 KNOWLEDGE_AUTH_REQUIRED，且在校验前不读取任何候选条目（不泄露命中）。
 *  TRUSTED_ROLE_GATE 打开时对旧版缺字段条目标注 legacyVersion:'legacy'；关闭时退回旧收窄口径
 *  （不标 legacy），但鉴权与范围校验仍最先执行。 */
export function authorizeAndNarrow<T extends RetrievalCandidateEntry>(input: {
  context: TrustedRoleContext;
  candidateEntries: readonly T[];
  env?: Readonly<Record<string, string | undefined>>;
  now?: string;
}): AuthorizeAndNarrowResult<T> {
  assertAuthorizedContext(input.context);
  const context = input.context;
  const gateOn = trustedRoleGateEnabled(input.env ?? process.env);
  const parsedNow = input.now !== undefined ? Date.parse(input.now) : Date.now();
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const entries: NarrowedEntry<T>[] = [];
  const excluded: ExcludedCandidate[] = [];
  const legacy: { knowledgeId: string; revision?: number }[] = [];
  let considered = 0;

  for (const entry of input.candidateEntries ?? []) {
    considered += 1;
    const knowledgeId = entry && typeof entry === 'object' && isNonEmptyString(entry.knowledgeId)
      ? entry.knowledgeId : null;
    const revision = entry && typeof entry === 'object' && typeof entry.revision === 'number'
      ? entry.revision : undefined;
    const exclude = (reason: ExclusionReason) => {
      excluded.push({ knowledgeId, ...(revision !== undefined ? { revision } : {}), reason });
    };
    if (!entry || typeof entry !== 'object' || knowledgeId === null) {
      exclude('INPUT_INVALID');
      continue;
    }
    if (
      entry.withdrawn === true
      || entry.revoked === true
      || entry.releaseWithdrawn === true
      || entry.state === 'REVOKED'
      || entry.state === 'WITHDRAWN'
    ) {
      exclude('WITHDRAWN');
      continue;
    }
    if (entry.state !== undefined && entry.state !== 'ACTIVE') {
      exclude('NON_ACTIVE');
      continue;
    }
    const expiry = entry.expiresAt ?? entry.validUntil;
    if (expiry !== undefined) {
      const expiryMs = typeof expiry === 'string' ? Date.parse(expiry) : Number.NaN;
      if (!Number.isFinite(expiryMs) || expiryMs <= nowMs) {
        exclude('EXPIRED');
        continue;
      }
    }
    // ARCH03：roleVersion 可缺，缺省不得当作匹配依据——仅两侧都声明且不同才排除；
    // 条目声明而受信上下文未声明（或反之）时不因缺字段排除（不当缺省=不匹配）。
    if (
      entry.roleVersion !== undefined
      && context.roleVersion !== undefined
      && entry.roleVersion !== context.roleVersion
    ) {
      exclude('VERSION_MISMATCH');
      continue;
    }
    const scopeReason = scopeExclusionReason(entry, context);
    if (scopeReason !== undefined) {
      exclude(scopeReason);
      continue;
    }
    const declaredRoles = declaredRolesOf(entry);
    if (declaredRoles.length > 0 && !declaredRoles.includes(context.roleId)) {
      exclude('ROLE_NOT_AUTHORIZED');
      continue;
    }
    const legacyEntry = entry.shared === undefined;
    if (legacyEntry) legacy.push({ knowledgeId, ...(revision !== undefined ? { revision } : {}) });
    entries.push({
      ...entry,
      ...(gateOn && legacyEntry ? { legacyVersion: 'legacy' as const } : {}),
    });
  }

  return {
    entries,
    excluded,
    legacy,
    gate: gateOn ? 'ON' : 'OFF',
    audit: {
      roleId: context.roleId,
      orgId: context.orgId,
      projectId: context.projectId,
      gate: gateOn ? 'ON' : 'OFF',
      considered,
      returned: entries.length,
      legacyReturned: legacy.length,
      excludedCount: excluded.length,
    },
  };
}
