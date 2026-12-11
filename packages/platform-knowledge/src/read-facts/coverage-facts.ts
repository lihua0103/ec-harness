/** 覆盖矩阵事实（控制面只读供数）：把 ACTIVE/CANDIDATE 卡记录按 cardMeta.appliesTo 展开成
 *  pageSet × edcFamilies 的事实行——一行 = 某页 × 某 EDC 族上该记录（该状态）有一张卡。
 *  没有卡元数据或 appliesTo 的记录不产出事实行并计入 skipped（非卡记录是常态，不是错误）。
 *  纯映射：不持 db、不做租户过滤（上游已按可信主体收窄）。 */
import type { CardMeta } from '../safety.js';

/** 覆盖矩阵的展开输入：库内精简行（见 KnowledgeStore.listStatesLean）。 */
export interface CoverageRecordRef {
  pluginId: string;
  knowledgeId: string;
  revision: number;
  state: 'ACTIVE' | 'CANDIDATE';
  /** KT-1 场景判定卡元数据（写入时经封闭校验）；null/缺失 = 非卡。 */
  cardMeta?: CardMeta | null;
}

/** 一条覆盖事实：validators 是该记录验证回执里的验证者标识，回执不可得时为空数组。 */
export interface CoverageFact {
  pluginId: string;
  scenarioFamily: string;
  pageSet: string;
  edcFamily: string;
  state: 'ACTIVE' | 'CANDIDATE';
  knowledgeId: string;
  validators: readonly string[];
}

/** 按记录取验证者标识（回执 → 验证请求 → validatorId，去重）；纯回调，由持有 db 的一侧注入。 */
export type CoverageFactValidators = (record: CoverageRecordRef) => readonly string[];

/** 记录精简行 → 覆盖事实行；skipped 只计「有记录但无可展开 appliesTo」的行。 */
export function coverageFactsOf(
  records: readonly CoverageRecordRef[],
  validatorsOf: CoverageFactValidators,
): { facts: CoverageFact[]; skipped: number } {
  const facts: CoverageFact[] = [];
  let skipped = 0;
  for (const record of records) {
    const appliesTo = record.cardMeta?.appliesTo;
    if (!record.cardMeta || !appliesTo || appliesTo.pageSet.length === 0 || appliesTo.edcFamilies.length === 0) {
      skipped += 1;
      continue;
    }
    const validators = validatorsOf(record);
    for (const page of appliesTo.pageSet) {
      for (const edcFamily of appliesTo.edcFamilies) {
        facts.push({
          pluginId: record.pluginId,
          scenarioFamily: record.cardMeta.scenarioFamily,
          pageSet: page,
          edcFamily,
          state: record.state,
          knowledgeId: record.knowledgeId,
          validators,
        });
      }
    }
  }
  return { facts, skipped };
}
