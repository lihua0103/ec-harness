/** KNW-23：按预算把已排序的命中装配成上下文。
 *
 *  职责边界：纯函数——不读库、不改条目集合、不重排。排序与缺证/冲突披露由 rankPinnedRecords
 *  完成；这里只按给定顺序装入，预算不足时停止装入并如实报告（不静默截断、不改变命中集合）。
 *  装入清单只记 id/revision/计量值，不复制正文；前提与反例随条目本身由调用方读取。
 */
import { canonical, type KnowledgeRecord } from './schema.js';
import type { ConflictDisclosure, MissingSlotDisclosure, RankResult } from './retrieval.js';

export const KNOWLEDGE_CONTEXT_BUDGET_INVALID = 'KNOWLEDGE_CONTEXT_BUDGET_INVALID';

/** 上下文预算：条目数与字符数任一触顶即停止装入；缺省表示该维度不限。 */
export interface ContextBudget {
  maxItems?: number;
  maxChars?: number;
  /** 单条计量（字符数）；缺省按 canonical(record) 长度。 */
  measure?: (record: KnowledgeRecord) => number;
}

/** 一条装入清单：只记标识与计量，不复制正文。 */
export interface ContextLoadEntry {
  knowledgeId: string;
  revision: number;
  chars: number;
}

/** 一条因预算未装入的条目：原因只有 BUDGET_EXCEEDED。 */
export interface ContextDropEntry {
  knowledgeId: string;
  revision: number;
  reason: 'BUDGET_EXCEEDED';
}

/** 装配结果：装入清单、未装入清单、预算口径与用量；缺证/冲突原样随上下文披露。 */
export interface ContextAssembly {
  loaded: ContextLoadEntry[];
  dropped: ContextDropEntry[];
  /** truncated=true 表示有条目因预算未装入（预算不足如实报告）。 */
  budget: {
    maxItems: number | null;
    maxChars: number | null;
    usedItems: number;
    usedChars: number;
    truncated: boolean;
  };
  missingSlots: MissingSlotDisclosure[];
  conflicts: ConflictDisclosure[];
}

/** 预算维度校验：缺省→不限；非负安全整数→原值；其余整条拒绝。 */
function limitOf(value: number | undefined): number | null {
  if (value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(KNOWLEDGE_CONTEXT_BUDGET_INVALID);
  return value;
}

/** 按预算顺序装入：触顶即停止，其后条目全部记 BUDGET_EXCEEDED（保持排序，不跳装小条目）。 */
export function assembleContext(ranked: RankResult, budget: ContextBudget = {}): ContextAssembly {
  const maxItems = limitOf(budget.maxItems);
  const maxChars = limitOf(budget.maxChars);
  const measure = budget.measure ?? ((record: KnowledgeRecord) => canonical(record).length);
  const loaded: ContextLoadEntry[] = [];
  const dropped: ContextDropEntry[] = [];
  let usedChars = 0;
  let full = false;
  for (const record of ranked.items) {
    if (full) {
      dropped.push({ knowledgeId: record.knowledgeId, revision: record.revision, reason: 'BUDGET_EXCEEDED' });
      continue;
    }
    const chars = measure(record);
    if (!Number.isSafeInteger(chars) || chars < 0) throw new Error(KNOWLEDGE_CONTEXT_BUDGET_INVALID);
    const overItems = maxItems !== null && loaded.length >= maxItems;
    const overChars = maxChars !== null && usedChars + chars > maxChars;
    if (overItems || overChars) {
      full = true;
      dropped.push({ knowledgeId: record.knowledgeId, revision: record.revision, reason: 'BUDGET_EXCEEDED' });
      continue;
    }
    usedChars += chars;
    loaded.push({ knowledgeId: record.knowledgeId, revision: record.revision, chars });
  }
  return {
    loaded,
    dropped,
    budget: { maxItems, maxChars, usedItems: loaded.length, usedChars, truncated: dropped.length > 0 },
    missingSlots: [...ranked.missingSlots],
    conflicts: [...ranked.conflicts],
  };
}
