/** 项目档案守卫（PRJ-03/06/ARCH-07）：检索路径不得携带项目相似度选项（不做项目相似度检索）；
 *  EDC 收窄口径按优先级解析：高置信档案 > 调用方显式 context.edc > 未知标注；
 *  低置信/未知档案字段不参与排除，也不覆盖调用方显式 context.edc。 */
import { narrowByEdc, type EdcApplicabilityReason, type EdcApplicabilityResult, type EdcApplicabilityStatus, type EdcProjectContext, type EdcUnknownSide } from './edc-narrowing.js';
import { toEdcProjectContext, type ProfileConfidence, type ProjectProfile } from '../profile/project-profile.js';
import type { KnowledgeContext } from '../schema.js';

/** 禁令键（PRJ-06）：检索选项出现任一键即拒绝——档案只用于绑定收窄、覆盖统计与使用账维度。 */
const FORBIDDEN_KEYS: readonly string[] = ['similarProject', 'projectCluster', 'projectSimilarity'];

/** 旧式 edc 标签的单条判定（narrowRecordByLegacyEdc 出参）：三态结果与原因。 */
export interface EdcNarrowingVerdict {
  applicable: boolean;
  status: EdcApplicabilityStatus;
  reason: EdcApplicabilityReason;
  unknownSide?: EdcUnknownSide;
}

/** 库内档案 basis（PRJ-06/07）：修订号、确认状态与待确认新修订（stale 提示）。 */
export interface NarrowingProfileBasis {
  revision: number;
  status: 'draft' | 'confirmed';
  pendingRevision?: number;
}

/** 收窄口径依据（ARCH-07 披露）：来源、档案 edcFamily 置信度与库内档案 basis。 */
export interface NarrowingProvenance {
  source: 'profile' | 'context' | 'unknown';
  /** 档案在场时如实带出 edcFamily 字段置信度（低置信不参与判定）。 */
  profileConfidence?: ProfileConfidence;
  /** 档案在场但其 edcFamily 未被采用（低置信/未知/空值）时标注。 */
  profileIgnored?: true;
  /** 使用库内档案时的修订依据（draft/stale 如实披露）。 */
  profileBasis?: NarrowingProfileBasis;
}

function forbiddenError(key: string): Error & { code: string } {
  return Object.assign(new Error(`PROJECT_SIMILARITY_FORBIDDEN: 检索选项携带禁用的项目相似度键: ${key}`), {
    code: 'PROJECT_SIMILARITY_FORBIDDEN',
  });
}

/** 检索选项守卫（PRJ-06）：options 顶层出现 similarProject/projectCluster/projectSimilarity 一类键→ PROJECT_SIMILARITY_FORBIDDEN。 */
export function assertNoProjectSimilarity(options: unknown): void {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return;
  for (const key of Object.keys(options)) {
    if (FORBIDDEN_KEYS.includes(key)) throw forbiddenError(key);
  }
}

/** 收窄口径解析（PRJ-03/CD-07/ARCH-07）：优先级 高置信档案 > 显式 context.edc > 未知标注。
 *  档案 edcFamily 高置信且有值 → 用档案；低置信/未知/空值 → 不覆盖显式 context.edc（缺省则未知）；
 *  无档案 → 回退 context.edc，两者皆缺返回 null（本次检索不做 EDC 收窄）。
 *  provenance 如实带出来源/置信度/档案 basis 供未知披露与操作者确认。 */
export function resolveNarrowing(
  profile: ProjectProfile | null,
  context: KnowledgeContext,
  profileBasis?: NarrowingProfileBasis,
): { narrowing: EdcProjectContext | null; provenance: NarrowingProvenance } {
  if (profile) {
    const profileConfidence = profile.edcFamily.confidence;
    const edc = toEdcProjectContext(profile);
    if (edc.edcFamily !== null) {
      return {
        narrowing: { edcFamily: edc.edcFamily },
        provenance: { source: 'profile', profileConfidence, ...(profileBasis ? { profileBasis } : {}) },
      };
    }
    // 低置信/未知档案：不参与排除，也不覆盖调用方显式 context.edc（ARCH-07）。
    if (context.edc) {
      return {
        narrowing: { edcFamily: context.edc },
        provenance: {
          source: 'context',
          profileConfidence,
          profileIgnored: true,
          ...(profileBasis ? { profileBasis } : {}),
        },
      };
    }
    return {
      narrowing: { edcFamily: null },
      provenance: { source: 'unknown', profileConfidence, profileIgnored: true, ...(profileBasis ? { profileBasis } : {}) },
    };
  }
  if (context.edc) return { narrowing: { edcFamily: context.edc }, provenance: { source: 'context' } };
  return { narrowing: null, provenance: { source: 'unknown' } };
}

/** 收窄上下文解析（兼容入口）：返回 resolveNarrowing 的 narrowing（无取消标记时与旧行为一致，除低置信不覆盖显式 edc）。 */
export function resolveNarrowingContext(profile: ProjectProfile | null, context: KnowledgeContext): EdcProjectContext | null {
  return resolveNarrowing(profile, context).narrowing;
}

/** 单条记录的旧式 edc 标签判定（ARCH-07 三态）：逐个旧值比对本族（任一命中即已知适用）；
 *  无命中时未知优先于已知不适用（保留为候选并披露）；旧空值/旧 any 按记录侧未知，不取得通配资格。
 *  候选完全没有旧式标签时同样按记录侧未知处理（不静默丢弃）。 */
export function narrowRecordByLegacyEdc(edcValues: readonly string[], project: EdcProjectContext): EdcNarrowingVerdict {
  let firstUnknown: EdcApplicabilityResult | undefined;
  let firstInapplicable: EdcApplicabilityResult | undefined;
  for (const value of edcValues) {
    const result = narrowByEdc({ legacyEdc: value }, project);
    if (result.status === 'KNOWN_APPLICABLE') return pick(result);
    if (result.status === 'UNKNOWN') {
      firstUnknown ??= result;
      continue;
    }
    firstInapplicable ??= result;
  }
  const chosen = firstUnknown ?? firstInapplicable;
  if (chosen) return pick(chosen);
  return {
    applicable: true,
    status: 'UNKNOWN',
    reason: 'EDC_UNKNOWN',
    unknownSide: project.edcFamily === null ? 'both' : 'record',
  };
}

function pick(result: EdcApplicabilityResult): EdcNarrowingVerdict {
  return {
    applicable: result.applicable,
    status: result.status,
    reason: result.reason,
    ...(result.unknownSide !== undefined ? { unknownSide: result.unknownSide } : {}),
  };
}
