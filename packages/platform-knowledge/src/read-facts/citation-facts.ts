/** 运行知识引用事实（控制面只读供数）：一条引用对应一条事实；locator 固定为
 *  knowledge:<knowledgeId>@<revision>。卡元数据切片与验证范围只在来源确有时给出——
 *  引用记录取不到对应知识修订时不猜，只保留引用自带字段。纯映射：不持 db、不做租户过滤。 */
import type { CardMeta } from '../safety.js';
import type { CitationRecord } from '../store.js';

/** 引用来源侧事实：记录卡元数据切片 + 该修订最新回执的验证范围（找不到来源时不给）。 */
export interface CitationFactSource {
  cardMeta?: CardMeta | null;
  validationScope?: string;
}

/** 一条运行引用事实：引用自带字段恒在，来源侧字段可缺省。 */
export interface RunCitationFact {
  runId: string;
  knowledgeId: string;
  revision: number;
  contentDigest: string;
  citedBy: string;
  citedAt: string;
  locator: string;
  scenarioFamily?: string;
  pageSet?: readonly string[];
  edcFamilies: readonly string[];
  conflictsWith: readonly string[];
  validationScope?: string;
}

/** 按 knowledgeId + revision 取引用来源事实；取不到（已撤销/越界修订）返回 undefined。 */
export type CitationFactRecordOf = (knowledgeId: string, revision: number) => CitationFactSource | undefined;

/** 引用台账 → 引用事实：一进一出，不改序、不去重（与 citationsForRun 的台账口径一致）。 */
export function runCitationFactsOf(
  citations: readonly CitationRecord[],
  recordOf: CitationFactRecordOf,
): RunCitationFact[] {
  return citations.map((citation) => {
    const source = recordOf(citation.knowledgeId, citation.revision);
    const meta = source?.cardMeta;
    return {
      runId: citation.runId,
      knowledgeId: citation.knowledgeId,
      revision: citation.revision,
      contentDigest: citation.contentDigest,
      citedBy: citation.citedBy,
      citedAt: citation.citedAt,
      locator: `knowledge:${citation.knowledgeId}@${citation.revision}`,
      ...(meta?.scenarioFamily !== undefined ? { scenarioFamily: meta.scenarioFamily } : {}),
      ...(meta?.appliesTo !== undefined ? { pageSet: [...meta.appliesTo.pageSet] } : {}),
      edcFamilies: meta?.appliesTo ? [...meta.appliesTo.edcFamilies] : [],
      conflictsWith: (meta?.conflictsWith ?? []).map((ref) => ref.knowledgeId),
      ...(source?.validationScope !== undefined ? { validationScope: source.validationScope } : {}),
    };
  });
}
