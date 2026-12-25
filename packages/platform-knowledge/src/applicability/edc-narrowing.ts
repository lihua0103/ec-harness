/** EDC 适用收窄（KNW-01/ARCH-07）：声明优先、族内优先、any 通配、不跨范围兜底（架构 §5.2 / CD-07）。
 *  ARCH-07 三态：已知命中保留、已知不适用排除、未知保留为候选并带 EDC_UNKNOWN 披露——
 *  未知绝不静默等同 any，也不因无法判定而丢弃候选。 */
import { EDC_WILDCARD } from './edc-families.js';

export type EdcApplicabilityReason =
  | 'FAMILY_MATCH'
  | 'WILDCARD_ANY'
  | 'EDC_NOT_APPLICABLE'
  | 'EDC_UNKNOWN'
  | 'EDC_DECLARATION_CONFLICT'
  /** @deprecated ARCH-07 起未知统一给 EDC_UNKNOWN；保留旧码仅供历史类型/外部夹具兼容。 */
  | 'PROJECT_EDC_UNKNOWN_NON_WILDCARD'
  /** @deprecated ARCH-07 起未知统一给 EDC_UNKNOWN；保留旧码仅供历史类型/外部夹具兼容。 */
  | 'LEGACY_EMPTY_UNKNOWN';

/** ARCH-07 三态：known applicable / known inapplicable / unknown。 */
export type EdcApplicabilityStatus = 'KNOWN_APPLICABLE' | 'KNOWN_INAPPLICABLE' | 'UNKNOWN';

/** 未知侧：项目 EDC 未定（project）、候选记录旧式标签为空/any（record）或两侧皆未定（both）。 */
export type EdcUnknownSide = 'project' | 'record' | 'both';

export interface EdcApplicabilityCard {
  appliesTo?: { edcFamilies?: readonly string[] };
  legacyEdc?: string | null;
}

export interface EdcProjectContext {
  edcFamily: string | null;
}

export interface EdcApplicabilityResult {
  /** true = 保留为候选（已知适用或未知）；仅已知不适用为 false。 */
  applicable: boolean;
  /** 三态判定结果；UNKNOWN 必须伴随 reason='EDC_UNKNOWN' 与 unknownSide 披露。 */
  status: EdcApplicabilityStatus;
  reason: EdcApplicabilityReason;
  /** 仅 status='UNKNOWN' 时给出：未知发生在项目侧还是记录侧。 */
  unknownSide?: EdcUnknownSide;
  conflict?: { declared: readonly string[]; legacy: string };
}

export interface EdcExclusion<T> {
  record: T;
  reason: EdcApplicabilityReason;
}

/** 未知保留为候选的记录（ARCH-07）：kept 内如实披露，不静默等同 any。 */
export interface EdcUnknownEntry<T> {
  record: T;
  reason: 'EDC_UNKNOWN';
  unknownSide: EdcUnknownSide;
}

export interface EdcFilterResult<T> {
  kept: T[];
  excluded: EdcExclusion<T>[];
  /** 适用性未知但按三态保留在 kept 内的记录（可与 kept 对照披露）。 */
  unknown: EdcUnknownEntry<T>[];
}

/** 收窄比较键：NFKC + 去首尾空白 + 小写，与注册表同一归一约定；收窄不依赖注册表实例。 */
function narrowingKey(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

/** 按声明优先判定单条知识对项目的 EDC 适用性；已知冲突/不适用返回 applicable:false，
 *  项目族或记录标签未知返回 applicable:true + status:'UNKNOWN' + reason:'EDC_UNKNOWN'（保留为候选）。 */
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
        status: 'KNOWN_INAPPLICABLE',
        reason: 'EDC_DECLARATION_CONFLICT',
        conflict: { declared: [...declared], legacy: legacyRaw },
      };
    }
    if (projectKey === null) {
      // 显式通配仍已知适用；非通配无法判定 → 未知保留并披露（不静默等同 any）。
      return declaredKeys.includes(EDC_WILDCARD)
        ? { applicable: true, status: 'KNOWN_APPLICABLE', reason: 'WILDCARD_ANY' }
        : { applicable: true, status: 'UNKNOWN', reason: 'EDC_UNKNOWN', unknownSide: 'project' };
    }
    if (declaredKeys.includes(projectKey))
      return { applicable: true, status: 'KNOWN_APPLICABLE', reason: 'FAMILY_MATCH' };
    if (declaredKeys.includes(EDC_WILDCARD))
      return { applicable: true, status: 'KNOWN_APPLICABLE', reason: 'WILDCARD_ANY' };
    return { applicable: false, status: 'KNOWN_INAPPLICABLE', reason: 'EDC_NOT_APPLICABLE' };
  }

  // 无声明：旧空值/旧 any 按记录侧未知处理（未经治理不取得通配资格，也不静默等同 any）。
  if (legacyKey === null || legacyKey === EDC_WILDCARD) {
    return {
      applicable: true,
      status: 'UNKNOWN',
      reason: 'EDC_UNKNOWN',
      unknownSide: projectKey === null ? 'both' : 'record',
    };
  }
  // 无声明但有非空旧值：旧值视作单一族的旧式声明，只做本族比对，不放宽到其他族。
  if (projectKey === null) {
    return { applicable: true, status: 'UNKNOWN', reason: 'EDC_UNKNOWN', unknownSide: 'project' };
  }
  if (legacyKey === projectKey) return { applicable: true, status: 'KNOWN_APPLICABLE', reason: 'FAMILY_MATCH' };
  return { applicable: false, status: 'KNOWN_INAPPLICABLE', reason: 'EDC_NOT_APPLICABLE' };
}

/** 逐条收窄（ARCH-07 三态）：已知适用与未知保留进 kept（未知另列 unknown 披露），已知不适用进 excluded。 */
export function filterKnowledgeByEdc<T extends EdcApplicabilityCard>(
  records: readonly T[],
  project: EdcProjectContext,
): EdcFilterResult<T> {
  const kept: T[] = [];
  const excluded: EdcExclusion<T>[] = [];
  const unknown: EdcUnknownEntry<T>[] = [];
  for (const record of records) {
    const result = narrowByEdc(record, project);
    if (result.applicable) {
      kept.push(record);
      if (result.status === 'UNKNOWN') {
        unknown.push({ record, reason: 'EDC_UNKNOWN', unknownSide: result.unknownSide ?? 'project' });
      }
    } else excluded.push({ record, reason: result.reason });
  }
  return { kept, excluded, unknown };
}
