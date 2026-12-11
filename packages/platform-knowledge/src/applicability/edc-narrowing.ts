/** EDC 适用收窄（KNW-01）：声明优先、族内优先、any 通配、不跨范围兜底（架构 §5.2 / CD-07）。 */
import { EDC_WILDCARD } from './edc-families.js';

export type EdcApplicabilityReason =
  | 'FAMILY_MATCH'
  | 'WILDCARD_ANY'
  | 'EDC_NOT_APPLICABLE'
  | 'PROJECT_EDC_UNKNOWN_NON_WILDCARD'
  | 'LEGACY_EMPTY_UNKNOWN'
  | 'EDC_DECLARATION_CONFLICT';

export interface EdcApplicabilityCard {
  appliesTo?: { edcFamilies?: readonly string[] };
  legacyEdc?: string | null;
}

export interface EdcProjectContext {
  edcFamily: string | null;
}

export interface EdcApplicabilityResult {
  applicable: boolean;
  reason: EdcApplicabilityReason;
  conflict?: { declared: readonly string[]; legacy: string };
}

export interface EdcExclusion<T> {
  record: T;
  reason: EdcApplicabilityReason;
}

export interface EdcFilterResult<T> {
  kept: T[];
  excluded: EdcExclusion<T>[];
}

/** 收窄比较键：NFKC + 去首尾空白 + 小写，与注册表同一归一约定；收窄不依赖注册表实例。 */
function narrowingKey(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

/** 按声明优先判定单条知识对项目的 EDC 适用性；冲突与排除都返回 applicable:false 并给出原因。 */
export function narrowByEdc(card: EdcApplicabilityCard, project: EdcProjectContext): EdcApplicabilityResult {
  const declared = card.appliesTo?.edcFamilies;
  const projectKey = project.edcFamily === null ? null : narrowingKey(project.edcFamily);
  const legacyRaw = typeof card.legacyEdc === 'string' && card.legacyEdc.trim() !== '' ? card.legacyEdc : null;
  const legacyKey = legacyRaw === null ? null : narrowingKey(legacyRaw);

  if (declared !== undefined) {
    const declaredKeys = declared.map(narrowingKey);
    if (legacyRaw !== null && !declaredKeys.includes(narrowingKey(legacyRaw))) {
      return {
        applicable: false,
        reason: 'EDC_DECLARATION_CONFLICT',
        conflict: { declared: [...declared], legacy: legacyRaw },
      };
    }
    if (projectKey === null) {
      return declaredKeys.includes(EDC_WILDCARD)
        ? { applicable: true, reason: 'WILDCARD_ANY' }
        : { applicable: false, reason: 'PROJECT_EDC_UNKNOWN_NON_WILDCARD' };
    }
    if (declaredKeys.includes(projectKey)) return { applicable: true, reason: 'FAMILY_MATCH' };
    if (declaredKeys.includes(EDC_WILDCARD)) return { applicable: true, reason: 'WILDCARD_ANY' };
    return { applicable: false, reason: 'EDC_NOT_APPLICABLE' };
  }

  // 无声明：旧空值按未知处理，旧 `any` 未经治理同样不取得通配资格（架构 §5.2）。
  if (legacyKey === null || legacyKey === EDC_WILDCARD) {
    return { applicable: false, reason: 'LEGACY_EMPTY_UNKNOWN' };
  }
  // 无声明但有非空旧值：旧值视作单一族的旧式声明，只做本族比对，不放宽到其他族。
  if (projectKey === null) return { applicable: false, reason: 'PROJECT_EDC_UNKNOWN_NON_WILDCARD' };
  if (legacyKey === projectKey) return { applicable: true, reason: 'FAMILY_MATCH' };
  return { applicable: false, reason: 'EDC_NOT_APPLICABLE' };
}

/** 逐条收窄：保留 applicable 的记录，排除项带原因；全部排除时 kept 如实返回空数组。 */
export function filterKnowledgeByEdc<T extends EdcApplicabilityCard>(
  records: readonly T[],
  project: EdcProjectContext,
): EdcFilterResult<T> {
  const kept: T[] = [];
  const excluded: EdcExclusion<T>[] = [];
  for (const record of records) {
    const result = narrowByEdc(record, project);
    if (result.applicable) kept.push(record);
    else excluded.push({ record, reason: result.reason });
  }
  return { kept, excluded };
}
