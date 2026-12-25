/** KG5 r1 AC2：精确租户脱敏清点的 PG 版（只读、单条一致 SELECT、不分页不设上限——500 条以上不丢）。
 *  - 租户两维都必须显式给出：强制精确匹配现有 namespace（COALESCE 口径同 list-states.ts 的 K-14），
 *    无通配、无 fail-open；缺失直接抛 KNOWLEDGE_INVENTORY_TENANT_REQUIRED，不静默按 0 计。
 *  - 查询失败原样抛出：库不可用/holds 表缺失 ≠ 计数 0。
 *  - body 只为解析 cardMeta 取回，解析后立即丢弃，不进入返回值（返回值只有计数，无 ID/正文）。
 *  - holds 表同租户左连接：org_id/region 与修订行同 namespace 的 hold 才算数；无 hold 行 = 未持有。
 *  - 计数口径见 read-facts/inventory-facts.ts：历史≠失效、元数据不完整≠无效、非卡≠空壳/不可解析。 */
import type { PgKnowledgeConn, PgRow } from './connection.js';
import { inventoryFactsOf, type InventoryFacts, type InventoryRevisionRow } from '../../read-facts/inventory-facts.js';

export function inventoryFacts(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
): InventoryFacts {
  const orgId = tenant?.orgId;
  const region = tenant?.region;
  // 与 service 层 inventoryFacts 同口径（service.ts:4260）：非字符串/空白串（trim 后为空）一律拒绝，
  // 不静默按 0 计；非空 ID 原样精确匹配现有 namespace，不 trim、不回退旧空 namespace。
  if (typeof orgId !== 'string' || orgId.trim() === '' || typeof region !== 'string' || region.trim() === '') {
    throw new Error('KNOWLEDGE_INVENTORY_TENANT_REQUIRED');
  }
  const rows = conn.query(
    `SELECT r.id, r.revision, r.state, r.body, h.held
       FROM knowledge_revisions r
       LEFT JOIN knowledge_revision_holds h
         ON h.org_id = ? AND h.region = ? AND h.knowledge_id = r.id AND h.revision = r.revision
      WHERE COALESCE(r.org_id,'') = ? AND COALESCE(r.region,'') = ?
      ORDER BY r.id, r.revision DESC`,
    [orgId, region, orgId, region],
  );
  return inventoryFactsOf(rows.map((row: PgRow) => toInventoryRow(row)));
}

/** 修订行 → 清点输入行；body 在此解析后丢弃，只保留 cardMeta 与 parseFailed 标志。 */
function toInventoryRow(row: PgRow): InventoryRevisionRow {
  let cardMeta: unknown = null;
  let parseFailed = false;
  const raw = row.body === null || row.body === undefined ? '' : String(row.body);
  if (raw.trim() === '') {
    parseFailed = true; // 空正文无法解析：与非法 JSON 同计入「无法解析」，不伪装成非卡。
  } else {
    try {
      const parsed = JSON.parse(raw) as { cardMeta?: unknown } | null;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) parseFailed = true;
      else cardMeta = parsed.cardMeta === undefined ? null : parsed.cardMeta;
    } catch {
      parseFailed = true;
    }
  }
  return {
    knowledgeId: String(row.id),
    revision: Number(row.revision),
    state: String(row.state),
    cardMeta,
    parseFailed,
    held: toStrictHeld(row.held),
  };
}

/** 连接层布尔契约（node-postgres：BOOLEAN→true/false；LEFT JOIN 未命中→null=无 hold 行）：
 *  其余形状是合同破坏，拒绝不猜测、不静默当 false。 */
function toStrictHeld(value: unknown): boolean {
  if (value === true) return true;
  if (value === false || value === null || value === undefined) return false;
  throw new Error('KNOWLEDGE_INVENTORY_HOLD_CONTRACT_INVALID');
}
