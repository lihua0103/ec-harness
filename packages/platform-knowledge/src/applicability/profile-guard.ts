/** 项目档案守卫（PRJ-03/06）：检索路径不得携带项目相似度选项（不做项目相似度检索）；
 *  EDC 收窄口径由档案置信度解析（CD-07：项目族未知只允许显式通配）。 */
import { narrowByEdc, type EdcApplicabilityReason, type EdcApplicabilityResult, type EdcProjectContext } from './edc-narrowing.js';
import { toEdcProjectContext, type ProjectProfile } from '../profile/project-profile.js';
import type { KnowledgeContext } from '../schema.js';

/** 禁令键（PRJ-06）：检索选项出现任一键即拒绝——档案只用于绑定收窄、覆盖统计与使用账维度。 */
const FORBIDDEN_KEYS: readonly string[] = ['similarProject', 'projectCluster', 'projectSimilarity'];

/** 旧式 edc 标签的单条判定（narrowRecordByLegacyEdc 出参）：applicable 与首个不可用原因。 */
export interface EdcNarrowingVerdict {
  applicable: boolean;
  reason: EdcApplicabilityReason;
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

/** 收窄口径解析（PRJ-03/CD-07）：档案在场即以档案为准——edcFamily 高置信给确定族，否则按项目族未知
 *  （只放行显式通配）；无档案时回退调用方上下文的显式 edc（旧口径）；两者皆缺返回 null（本次检索不做 EDC 收窄）。 */
export function resolveNarrowingContext(profile: ProjectProfile | null, context: KnowledgeContext): EdcProjectContext | null {
  if (profile) return toEdcProjectContext(profile);
  if (context.edc) return { edcFamily: context.edc };
  return null;
}

/** 单条记录的旧式 edc 标签判定：记录无 appliesTo 声明，逐个旧值比对本族（任一命中即适用）；
 *  旧 `any` 不取得通配资格，旧空值按未知失败关闭；排除时返回首个不可用原因。 */
export function narrowRecordByLegacyEdc(edcValues: readonly string[], project: EdcProjectContext): EdcNarrowingVerdict {
  let first: EdcApplicabilityResult | undefined;
  for (const value of edcValues) {
    const result = narrowByEdc({ legacyEdc: value }, project);
    if (result.applicable) return { applicable: true, reason: result.reason };
    first ??= result;
  }
  return first
    ? { applicable: first.applicable, reason: first.reason }
    : { applicable: false, reason: 'LEGACY_EMPTY_UNKNOWN' };
}
