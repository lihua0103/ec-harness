/** KG5 r1 AC2 控制面只读脱敏清点（纯映射层）：把精确租户的全部修订行折叠成非负整数计数。
 *  只回计数，不回 knowledgeId、正文或任何项目内容；不写库、不判废——
 *  「元数据不完整」只是计数，绝不是无效；「历史修订」只是非 latest 的修订行，不是失效；
 *  latest = 该 item 的最高修订（不代表「生效」，生效是 state 口径，如 ACTIVE）。
 *  三类互斥：非卡（无 cardMeta，常态）≠ 元数据不完整（有 cardMeta 但缺可用 appliesTo）
 *  ≠ 正文不可解析（body 为空或非法 JSON，无法判定卡属性，不伪装成非卡）。 */

/** 清点事实：全部字段为非负整数；byState 固定五键（与 knowledge_revisions 的 state CHECK 同域）。 */
export interface InventoryFacts {
  /** 该租户 namespace 下全部修订行数（含历史，不分页不设上限）。 */
  totalRevisions: number;
  /** 去重后的 item（knowledgeId）数。 */
  distinctItems: number;
  /** 每 item 最高修订的行数（每 item 恰一行；不代表生效）。 */
  latestRevisions: number;
  /** 非 latest 的修订行数（历史；历史≠失效）。 */
  historyRevisions: number;
  byState: { ACTIVE: number; CANDIDATE: number; REVOKED: number; SUPERSEDED: number; CONFLICT: number };
  /** 无 cardMeta 的修订行数（非卡是常态，不是错误，也不是空壳）。 */
  nonCardRevisions: number;
  /** state=CANDIDATE 且 holds.held=true 的修订行数（holds 与卡属性正交，照常计数）。 */
  heldCandidates: number;
  /** 有 cardMeta 但 appliesTo 不可用的修订行数（元数据不完整绝非无效，不判废）。 */
  incompleteCardRevisions: number;
  /** body 为空或非法 JSON 的修订行数（无法解析 ≠ 非卡）。 */
  unparseableRevisions: number;
}

/** 清点输入行：由持有 db 的一侧注入；body 只在 SQL 侧解析成 cardMeta/parseFailed，正文本身不进入本层。 */
export interface InventoryRevisionRow {
  knowledgeId: string;
  revision: number;
  state: string;
  /** body JSON 的 cardMeta 取值；正文不可解析时调用方置 parseFailed=true 且给 null。 */
  cardMeta: unknown;
  /** body 为空或非法 JSON：无法判定卡属性，计入 unparseableRevisions。 */
  parseFailed: boolean;
  /** 同租户 knowledge_revision_holds.held；无 hold 行或 held=false 为 false。 */
  held: boolean;
}

const STATES = ['ACTIVE', 'CANDIDATE', 'REVOKED', 'SUPERSEDED', 'CONFLICT'] as const;

type StateKey = (typeof STATES)[number];

/** 卡元数据可用性：cardMeta 为对象且 appliesTo.pageSet/edcFamilies 均为非空数组才算可用。 */
function cardMetaUsable(cardMeta: unknown): boolean {
  if (cardMeta === null || cardMeta === undefined) return false;
  if (typeof cardMeta !== 'object' || Array.isArray(cardMeta)) return false;
  const appliesTo = (cardMeta as { appliesTo?: unknown }).appliesTo;
  if (appliesTo === null || typeof appliesTo !== 'object' || Array.isArray(appliesTo)) return false;
  const { pageSet, edcFamilies } = appliesTo as { pageSet?: unknown; edcFamilies?: unknown };
  return Array.isArray(pageSet) && pageSet.length > 0 && Array.isArray(edcFamilies) && edcFamilies.length > 0;
}

/** 记录行 → 计数；latest 判定不依赖输入顺序（按 knowledgeId 取最高 revision）。 */
export function inventoryFactsOf(rows: readonly InventoryRevisionRow[]): InventoryFacts {
  const facts: InventoryFacts = {
    totalRevisions: rows.length,
    distinctItems: new Set(rows.map((row) => row.knowledgeId)).size,
    latestRevisions: 0,
    historyRevisions: 0,
    byState: { ACTIVE: 0, CANDIDATE: 0, REVOKED: 0, SUPERSEDED: 0, CONFLICT: 0 },
    nonCardRevisions: 0,
    heldCandidates: 0,
    incompleteCardRevisions: 0,
    unparseableRevisions: 0,
  };
  const latestByItem = new Map<string, number>();
  for (const row of rows) {
    const current = latestByItem.get(row.knowledgeId);
    if (current === undefined || row.revision > current) latestByItem.set(row.knowledgeId, row.revision);
  }
  for (const row of rows) {
    if (latestByItem.get(row.knowledgeId) === row.revision) facts.latestRevisions += 1;
    else facts.historyRevisions += 1;
    if (!(STATES as readonly string[]).includes(row.state)) {
      // 数据合同（knowledge_revisions.state CHECK）只有五态：未知状态是合同破坏，拒绝不伪零。
      throw new Error(`KNOWLEDGE_INVENTORY_STATE_INVALID:${row.state}`);
    }
    facts.byState[row.state as StateKey] += 1;
    if (row.parseFailed) {
      facts.unparseableRevisions += 1;
    } else if (!cardMetaUsable(row.cardMeta)) {
      // 无 cardMeta = 非卡（常态）；有 cardMeta 但 appliesTo 不可用 = 元数据不完整（不是无效）。
      if (row.cardMeta === null || row.cardMeta === undefined) facts.nonCardRevisions += 1;
      else facts.incompleteCardRevisions += 1;
    }
    if (row.state === 'CANDIDATE' && row.held) facts.heldCandidates += 1;
  }
  return facts;
}
