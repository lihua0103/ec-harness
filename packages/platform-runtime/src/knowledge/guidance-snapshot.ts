/** EL-07：角色指引快照五跳一致校验（中心 manifest → 部署清单 → 发布清单 clinicalRoles →
 *  运行时 plan.clinicalRoles → worker 执行）。
 *
 *  每一跳只传递并核对角色清单（roleId/version/guidance）与摘要，不在中途重算省略，
 *  也不回退到旧默认指导语：缺指导语、缺角色、摘要不一致一律返回 GUIDANCE_SNAPSHOT_MISMATCH。
 *  本模块纯函数、返回结果对象（不抛异常，除 computeGuidanceDigest 入参非法时抛错）。
 *  GUIDANCE_DIGEST_STRICT 默认关：关闭时只记录差异不阻断（{ ok:true, strict:false, differences }）。 */
import { createHash } from 'node:crypto';

export const GUIDANCE_SNAPSHOT_MISMATCH = 'GUIDANCE_SNAPSHOT_MISMATCH';
export const GUIDANCE_DIGEST_STRICT_ENV = 'GUIDANCE_DIGEST_STRICT';

export interface GuidanceRole {
  roleId: string;
  version: string;
  guidance: string;
}

export interface RoleRef {
  roleId: string;
  version?: string;
}

export type GuidanceHopName =
  | 'manifest'
  | 'deploymentRoles'
  | 'releaseRoles'
  | 'planRoles'
  | 'workerRoles'
  | 'requiredVsActual';

export type GuidanceDifferenceReason =
  | 'HOP_MISSING'
  | 'ROLE_INVALID'
  | 'MISSING_GUIDANCE'
  | 'ROLE_MISSING'
  | 'ROLE_EXTRA'
  | 'ROLE_CHANGED'
  | 'DIGEST_MISMATCH'
  | 'DECLARED_DIGEST_MISMATCH'
  | 'REQUIRED_ROLE_NOT_ACTUAL'
  | 'REQUIRED_VERSION_MISMATCH';

export interface GuidanceDifference {
  atHop: GuidanceHopName;
  reason: GuidanceDifferenceReason;
  message: string;
  roleId?: string;
  version?: string;
  expectedDigest?: string;
  actualDigest?: string;
}

export interface GuidanceChainInput {
  manifest?: unknown;
  deploymentRoles?: unknown;
  releaseRoles?: unknown;
  planRoles?: unknown;
  workerRoles?: unknown;
  requiredRoles?: unknown;
  actualRoles?: unknown;
  env?: Readonly<Record<string, string | undefined>>;
  strict?: boolean;
}

export type GuidanceVerificationResult =
  | { ok: true; strict: boolean; digest?: string; differences: readonly GuidanceDifference[] }
  | {
      ok: false;
      strict: true;
      code: typeof GUIDANCE_SNAPSHOT_MISMATCH;
      atHop: GuidanceHopName;
      details: GuidanceDifference;
      differences: readonly GuidanceDifference[];
    };

export interface RoleRequirementComparison {
  ok: boolean;
  /** 场景职责清单要求的角色（与 actualRoles 分字段保存，不互相替代）。 */
  requiredRoles: readonly RoleRef[];
  /** 冻结队形实际出场的角色（与 requiredRoles 分字段保存）。 */
  actualRoles: readonly RoleRef[];
  missingActual: readonly RoleRef[];
  extraActual: readonly RoleRef[];
  versionMismatch: readonly { roleId: string; requiredVersion?: string; actualVersion?: string }[];
}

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

const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const compareRoles = (left: GuidanceRole, right: GuidanceRole): number =>
  compareCodeUnits(left.roleId, right.roleId)
  || compareCodeUnits(left.version, right.version)
  || compareCodeUnits(left.guidance, right.guidance);

const roleKey = (role: { roleId: string; version: string }): string => `${role.roleId}@${role.version}`;

function digestRoles(roles: readonly GuidanceRole[]): string {
  const body = [...roles]
    .sort(compareRoles)
    .map(({ roleId, version, guidance }) => ({ roleId, version, guidance }));
  return createHash('sha256').update(canonical(body)).digest('hex');
}

function normalizeRoles(
  rawRoles: readonly unknown[],
  atHop: GuidanceHopName,
): { roles: GuidanceRole[]; differences: GuidanceDifference[] } {
  const roles: GuidanceRole[] = [];
  const differences: GuidanceDifference[] = [];
  const seen = new Map<string, GuidanceRole>();
  for (const raw of rawRoles) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      differences.push({ atHop, reason: 'ROLE_INVALID', message: '角色条目不是对象' });
      continue;
    }
    const record = raw as Record<string, unknown>;
    const roleId = typeof record.roleId === 'string' ? record.roleId : typeof record.id === 'string' ? record.id : undefined;
    const version = typeof record.version === 'string' ? record.version : undefined;
    if (!roleId || roleId.trim() === '' || !version || version.trim() === '') {
      differences.push({
        atHop,
        reason: 'ROLE_INVALID',
        message: '角色条目缺少 roleId/version',
        ...(roleId && roleId.trim() !== '' ? { roleId } : {}),
      });
      continue;
    }
    const guidance = record.guidance;
    if (typeof guidance !== 'string' || guidance.trim() === '') {
      differences.push({
        atHop,
        reason: 'MISSING_GUIDANCE',
        roleId,
        version,
        message: `角色 ${roleId}@${version} 缺少指导语（不回退默认指导语）`,
      });
      continue;
    }
    const key = `${roleId}@${version}`;
    const previous = seen.get(key);
    if (previous) {
      if (previous.guidance !== guidance) {
        differences.push({
          atHop,
          reason: 'ROLE_CHANGED',
          roleId,
          version,
          message: `角色 ${key} 重复出现且指导语不一致`,
        });
      }
      continue;
    }
    const normalized: GuidanceRole = { roleId, version, guidance };
    seen.set(key, normalized);
    roles.push(normalized);
  }
  roles.sort(compareRoles);
  return { roles, differences };
}

interface ExtractedHop {
  missing: boolean;
  rolesRaw: readonly unknown[];
  declaredDigest?: string;
}

function extractHop(value: unknown): ExtractedHop {
  if (value === undefined || value === null) return { missing: true, rolesRaw: [] };
  if (Array.isArray(value)) return { missing: false, rolesRaw: value };
  if (typeof value !== 'object') return { missing: true, rolesRaw: [] };
  const record = value as Record<string, unknown>;
  let declaredDigest =
    typeof record.guidanceDigest === 'string' && record.guidanceDigest.trim() !== '' ? record.guidanceDigest : undefined;
  let list: readonly unknown[] | undefined;
  if (Array.isArray(record.roles)) list = record.roles;
  else if (Array.isArray(record.clinicalRoles)) list = record.clinicalRoles;
  else if (record.clinicalRoles && typeof record.clinicalRoles === 'object') {
    const inner = record.clinicalRoles as Record<string, unknown>;
    if (Array.isArray(inner.roles)) {
      list = inner.roles;
      if (declaredDigest === undefined && typeof inner.guidanceDigest === 'string' && inner.guidanceDigest.trim() !== '') {
        declaredDigest = inner.guidanceDigest;
      }
    }
  }
  if (!list) return { missing: true, rolesRaw: [] };
  return { missing: false, rolesRaw: list, ...(declaredDigest !== undefined ? { declaredDigest } : {}) };
}

/** 计算角色指引摘要：只取 roleId/version/guidance，按 roleId、version 排序后取 sha256。
 *  入参非法（非数组、空清单、缺岗位/版本/指导语、重复角色指导语冲突）抛 GUIDANCE_SNAPSHOT_MISMATCH。 */
export function computeGuidanceDigest(roles: readonly unknown[]): string {
  if (!Array.isArray(roles) || roles.length === 0) throw new Error(GUIDANCE_SNAPSHOT_MISMATCH);
  const normalized = normalizeRoles(roles, 'manifest');
  if (normalized.differences.length > 0 || normalized.roles.length === 0) {
    throw new Error(GUIDANCE_SNAPSHOT_MISMATCH);
  }
  return digestRoles(normalized.roles);
}

/** 开关 GUIDANCE_DIGEST_STRICT：默认关；仅 '1'/'true'（忽略大小写与空白）视为打开。 */
export function guidanceStrictEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env[GUIDANCE_DIGEST_STRICT_ENV];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value === '1' || value === 'true';
}

function normalizeRefs(raw: unknown): RoleRef[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { roles?: unknown }).roles)
      ? ((raw as { roles: unknown[] }).roles)
      : [];
  const refs: RoleRef[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item === 'string' && item.trim() !== '') {
      const key = `${item}@`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({ roleId: item });
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const roleId = typeof record.roleId === 'string' ? record.roleId : typeof record.id === 'string' ? record.id : undefined;
    if (!roleId || roleId.trim() === '') continue;
    const version = typeof record.version === 'string' && record.version.trim() !== '' ? record.version : undefined;
    const key = `${roleId}@${version ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ roleId, ...(version !== undefined ? { version } : {}) });
  }
  refs.sort((left, right) => compareCodeUnits(left.roleId, right.roleId)
    || compareCodeUnits(left.version ?? '', right.version ?? ''));
  return refs;
}

/** 角色要求 vs 实际出场：分字段记录并比对；requiredRoles 与 actualRoles 不得互相替代。
 *  要求角色未出现记入 missingActual；同岗位版本不符记入 versionMismatch；多余出场记入 extraActual。 */
export function compareRequiredVsActual(input: {
  requiredRoles?: unknown;
  actualRoles?: unknown;
}): RoleRequirementComparison {
  const requiredRoles = normalizeRefs(input.requiredRoles);
  const actualRoles = normalizeRefs(input.actualRoles);
  const actualByExactKey = new Map<string, RoleRef>();
  const actualById = new Map<string, RoleRef[]>();
  for (const actual of actualRoles) {
    actualByExactKey.set(`${actual.roleId}@${actual.version ?? ''}`, actual);
    const existing = actualById.get(actual.roleId);
    if (existing) existing.push(actual);
    else actualById.set(actual.roleId, [actual]);
  }
  const missingActual: RoleRef[] = [];
  const versionMismatch: { roleId: string; requiredVersion?: string; actualVersion?: string }[] = [];
  const versionMismatchIds = new Set<string>();
  const matchedActualKeys = new Set<string>();
  for (const required of requiredRoles) {
    const exactKey = `${required.roleId}@${required.version ?? ''}`;
    if (actualByExactKey.has(exactKey)) {
      matchedActualKeys.add(exactKey);
      continue;
    }
    const sameRole = actualById.get(required.roleId);
    if (sameRole && sameRole.length > 0) {
      versionMismatchIds.add(required.roleId);
      versionMismatch.push({
        roleId: required.roleId,
        ...(required.version !== undefined ? { requiredVersion: required.version } : {}),
        ...(sameRole[0].version !== undefined ? { actualVersion: sameRole[0].version } : {}),
      });
      continue;
    }
    missingActual.push(required);
  }
  const requiredKeys = new Set(requiredRoles.map((role) => `${role.roleId}@${role.version ?? ''}`));
  const extraActual = actualRoles.filter((actual) => {
    const key = `${actual.roleId}@${actual.version ?? ''}`;
    if (requiredKeys.has(key) || matchedActualKeys.has(key)) return false;
    return !versionMismatchIds.has(actual.roleId);
  });
  return {
    ok: missingActual.length === 0 && versionMismatch.length === 0,
    requiredRoles,
    actualRoles,
    missingActual,
    extraActual,
    versionMismatch,
  };
}

/** 五跳校验：manifest（基准）→ deploymentRoles → releaseRoles → planRoles → workerRoles；
 *  可选 requiredRoles/actualRoles 一并核对（要求角色未实际出场阻断）。
 *  strict 打开（或显式 strict:true）时首个差异即返回 GUIDANCE_SNAPSHOT_MISMATCH；
 *  关闭时返回 { ok:true, strict:false, differences } 仅记录不阻断。 */
export function verifyGuidanceChain(input: GuidanceChainInput): GuidanceVerificationResult {
  const strict = input.strict ?? guidanceStrictEnabled(input.env ?? process.env);
  const differences: GuidanceDifference[] = [];
  const hops: readonly (readonly [Exclude<GuidanceHopName, 'requiredVsActual'>, unknown])[] = [
    ['manifest', input.manifest],
    ['deploymentRoles', input.deploymentRoles],
    ['releaseRoles', input.releaseRoles],
    ['planRoles', input.planRoles],
    ['workerRoles', input.workerRoles],
  ];
  let referenceRoles: GuidanceRole[] | undefined;
  let referenceDigest: string | undefined;

  for (const [hop, rawHop] of hops) {
    const extracted = extractHop(rawHop);
    if (extracted.missing) {
      differences.push({ atHop: hop, reason: 'HOP_MISSING', message: `${hop} 角色清单缺失` });
      continue;
    }
    const normalized = normalizeRoles(extracted.rolesRaw, hop);
    differences.push(...normalized.differences);
    if (normalized.roles.length === 0) {
      differences.push({ atHop: hop, reason: 'HOP_MISSING', message: `${hop} 角色清单为空` });
      continue;
    }
    if (hop === 'manifest') {
      referenceRoles = normalized.roles;
      referenceDigest = digestRoles(normalized.roles);
      if (extracted.declaredDigest !== undefined && extracted.declaredDigest !== referenceDigest) {
        differences.push({
          atHop: 'manifest',
          reason: 'DECLARED_DIGEST_MISMATCH',
          expectedDigest: referenceDigest,
          actualDigest: extracted.declaredDigest,
          message: 'manifest 声明的指引摘要与角色清单不一致',
        });
      }
      continue;
    }
    if (referenceRoles === undefined || referenceDigest === undefined) {
      const hopDigest = digestRoles(normalized.roles);
      if (extracted.declaredDigest !== undefined && extracted.declaredDigest !== hopDigest) {
        differences.push({
          atHop: hop,
          reason: 'DECLARED_DIGEST_MISMATCH',
          expectedDigest: hopDigest,
          actualDigest: extracted.declaredDigest,
          message: `${hop} 声明的指引摘要与角色清单不一致`,
        });
      }
      continue;
    }
    const hopMap = new Map(normalized.roles.map((role) => [roleKey(role), role]));
    const referenceMap = new Map(referenceRoles.map((role) => [roleKey(role), role]));
    for (const reference of referenceRoles) {
      const key = roleKey(reference);
      const hopRole = hopMap.get(key);
      if (!hopRole) {
        differences.push({
          atHop: hop,
          reason: 'ROLE_MISSING',
          roleId: reference.roleId,
          version: reference.version,
          message: `${hop} 缺少角色 ${key}`,
        });
        continue;
      }
      if (hopRole.guidance !== reference.guidance) {
        differences.push({
          atHop: hop,
          reason: 'ROLE_CHANGED',
          roleId: reference.roleId,
          version: reference.version,
          message: `${hop} 角色 ${key} 指导语与 manifest 不一致`,
        });
      }
    }
    for (const role of normalized.roles) {
      if (!referenceMap.has(roleKey(role))) {
        differences.push({
          atHop: hop,
          reason: 'ROLE_EXTRA',
          roleId: role.roleId,
          version: role.version,
          message: `${hop} 出现 manifest 未声明的角色 ${roleKey(role)}`,
        });
      }
    }
    const hopDigest = digestRoles(normalized.roles);
    if (hopDigest !== referenceDigest) {
      differences.push({
        atHop: hop,
        reason: 'DIGEST_MISMATCH',
        expectedDigest: referenceDigest,
        actualDigest: hopDigest,
        message: `${hop} 角色指引摘要与 manifest 不一致`,
      });
    }
    if (extracted.declaredDigest !== undefined && extracted.declaredDigest !== referenceDigest) {
      differences.push({
        atHop: hop,
        reason: 'DECLARED_DIGEST_MISMATCH',
        expectedDigest: referenceDigest,
        actualDigest: extracted.declaredDigest,
        message: `${hop} 声明的指引摘要与 manifest 不一致`,
      });
    }
  }

  if (input.requiredRoles !== undefined || input.actualRoles !== undefined) {
    const comparison = compareRequiredVsActual({
      requiredRoles: input.requiredRoles ?? [],
      actualRoles: input.actualRoles ?? [],
    });
    for (const ref of comparison.missingActual) {
      differences.push({
        atHop: 'requiredVsActual',
        reason: 'REQUIRED_ROLE_NOT_ACTUAL',
        roleId: ref.roleId,
        ...(ref.version !== undefined ? { version: ref.version } : {}),
        message: `要求角色 ${ref.roleId}${ref.version !== undefined ? `@${ref.version}` : ''} 未实际出场`,
      });
    }
    for (const mismatch of comparison.versionMismatch) {
      differences.push({
        atHop: 'requiredVsActual',
        reason: 'REQUIRED_VERSION_MISMATCH',
        roleId: mismatch.roleId,
        ...(mismatch.requiredVersion !== undefined ? { version: mismatch.requiredVersion } : {}),
        message: `要求角色 ${mismatch.roleId} 版本 ${mismatch.requiredVersion ?? '-'} 与实际出场版本 ${mismatch.actualVersion ?? '-'} 不一致`,
      });
    }
  }

  if (differences.length === 0) {
    return {
      ok: true,
      strict,
      ...(referenceDigest !== undefined ? { digest: referenceDigest } : {}),
      differences: [],
    };
  }
  if (!strict) {
    return { ok: true, strict: false, differences };
  }
  const first = differences[0];
  return {
    ok: false,
    strict: true,
    code: GUIDANCE_SNAPSHOT_MISMATCH,
    atHop: first.atHop,
    details: first,
    differences,
  };
}
