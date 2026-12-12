/** KNW-27：适用边界（appliesTo）比较与修订/变体判定。
 *
 *  纯函数——不读库、不碰服务。比较口径为 NFKC + 去首尾空白 + 小写 + 去重 + 排序，
 *  因此大小写、空白与声明顺序差异不算边界变化；卡与非卡（无 cardMeta / 显式 null）视为不同边界。
 */
import type { CardMeta } from '../safety.js';

/** 规范化后的适用边界：两列均去重并按字典序排列。 */
export interface ApplicabilityBoundary {
  pageSet: string[];
  edcFamilies: string[];
}

/** 同 ID 更新的去向：边界相同→新修订；边界不同→必须另建变体/新 ID。 */
export type ApplicabilityUpdateRoute = 'REVISION' | 'VARIANT_REQUIRES_NEW_ID';

/** 比较键：NFKC + 去首尾空白 + 小写，与检索收窄的归一约定一致。 */
function normalizeTokens(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.normalize('NFKC').trim().toLowerCase()))].sort();
}

/** 记录/草稿的适用边界；无 cardMeta（非卡）或显式 null 返回 null。 */
export function applicabilityBoundaryOf(value: { cardMeta?: CardMeta | null }): ApplicabilityBoundary | null {
  const meta = value.cardMeta;
  if (!meta) return null;
  return { pageSet: normalizeTokens(meta.appliesTo.pageSet), edcFamilies: normalizeTokens(meta.appliesTo.edcFamilies) };
}

const sameTokens = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/** 两条适用边界是否相同：都非卡视为相同；一卡一非卡或任一列不同视为不同。 */
export function sameApplicabilityBoundary(
  left: { cardMeta?: CardMeta | null },
  right: { cardMeta?: CardMeta | null },
): boolean {
  const a = applicabilityBoundaryOf(left);
  const b = applicabilityBoundaryOf(right);
  if (a === null || b === null) return a === b;
  return sameTokens(a.pageSet, b.pageSet) && sameTokens(a.edcFamilies, b.edcFamilies);
}

/** 判定同一方法同 ID 更新的去向：边界相同走新修订；边界不同必须另建变体或新 ID。 */
export function applicabilityUpdateRoute(
  previous: { cardMeta?: CardMeta | null },
  next: { cardMeta?: CardMeta | null },
): ApplicabilityUpdateRoute {
  return sameApplicabilityBoundary(previous, next) ? 'REVISION' : 'VARIANT_REQUIRES_NEW_ID';
}
