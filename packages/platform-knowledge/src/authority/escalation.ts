/** 跨权威升级事项（KNW-21）：从冲突披露推导「两条都适用、都带权威元数据、权威主体不同」的升级。
 *  纯函数——不读库、不改状态；适用集合由调用方以 lookup 供给（不适用 → undefined）。 */
import type { ConflictDisclosure } from '../retrieval.js';
import type { KnowledgeRecord } from '../schema.js';
import type { AuthorityCategory, KnowledgeAuthority } from './authority-meta.js';

/** 一条跨权威升级：冲突双方 knowledgeId（字典序）、对应类别列表与权威主体对。 */
export interface AuthorityEscalation {
  knowledgeIds: [string, string];
  reason: 'AUTHORITY_CONFLICT';
  categories: AuthorityCategory[];
  authorities: [string, string];
}

/** 从冲突披露推导升级事项：lookup(knowledgeId) 返回 undefined 表示该条已不适用（被排除/不可见）。
 *  两条都适用、都带权威元数据且 authority 主体不同 → 产出一条；按 knowledgeId 字典序去重，
 *  字段顺序与 knowledgeIds 排序一致。 */
export function deriveAuthorityEscalations(
  conflicts: readonly ConflictDisclosure[],
  lookup: (knowledgeId: string) => KnowledgeRecord | undefined,
): AuthorityEscalation[] {
  const escalations: AuthorityEscalation[] = [];
  const seenPairs = new Set<string>();
  for (const conflict of conflicts) {
    const firstAuthority = lookup(conflict.knowledgeId)?.authority;
    const secondAuthority = lookup(conflict.with)?.authority;
    if (!firstAuthority || !secondAuthority) continue;
    if (firstAuthority.authority === secondAuthority.authority) continue;
    const orderedIds = [conflict.knowledgeId, conflict.with].sort();
    const pair: [string, string] = [orderedIds[0], orderedIds[1]];
    const pairKey = pair.join('|');
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    const firstIsFirst = pair[0] === conflict.knowledgeId;
    const leadAuthority: KnowledgeAuthority = firstIsFirst ? firstAuthority : secondAuthority;
    const otherAuthority: KnowledgeAuthority = firstIsFirst ? secondAuthority : firstAuthority;
    escalations.push({
      knowledgeIds: pair,
      reason: 'AUTHORITY_CONFLICT',
      categories: [leadAuthority.category, otherAuthority.category],
      authorities: [leadAuthority.authority, otherAuthority.authority],
    });
  }
  return escalations;
}
