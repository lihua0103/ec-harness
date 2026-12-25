/** K-13（CODE-REVIEW-20261221）：租户键统一口径。
 *
 *  写入侧（audit-chain 事件、knowledge_citations、knowledge_tags、影响索引）历史上把缺省租户
 *  归一为 'default'；读取侧却混用 ''（如 context.orgId ?? ''），导致 '' 永不命中 'default' 行、
 *  临床复核事件/引用读空。本模块提供读写两侧共用的唯一归一函数：
 *  - NULL / undefined / '' 一律归一为 LEGACY_TENANT_KEY（'default'）；
 *  - 真实租户标识原样保留。
 *  新代码禁止再写 `orgId ?? ''` 或 `orgId ?? 'default'` 这类口径分叉。
 */

export const LEGACY_TENANT_KEY = 'default';

/** 单个租户键归一：缺省/空串 → 'default'，其余原样。 */
export function normalizeTenantKey(value: string | null | undefined): string {
  return value === null || value === undefined || value === '' ? LEGACY_TENANT_KEY : String(value);
}

/** (orgId, region) 成对归一：读取侧过滤与写入侧落库共用，保证两侧键空间一致。 */
export function normalizeNamespace(namespace?: {
  orgId?: string | null;
  region?: string | null;
}): { orgId: string; region: string } {
  return { orgId: normalizeTenantKey(namespace?.orgId), region: normalizeTenantKey(namespace?.region) };
}

/** CR-02（CODE-REVIEW-20261221）：knowledge_feedback 表键空间映射。
 *
 *  反馈行键是 '' 口径（缺省租户落 ''），与 knowledge_events/citations/tags 的 'default' 口径不同表空间。
 *  本函数把调用方命名空间强制归一到反馈表行键：'' 与 'default' 产出同一键（不改变既有 '' 行为），
 *  真实租户标识原样保留。feedbackCounts / feedbackList 必须经它读，防止未来传归一键 'default' 读空。
 */
export function feedbackTenantKey(namespace: { orgId: string; region: string }): { orgId: string; region: string } {
  return {
    orgId: namespace.orgId === LEGACY_TENANT_KEY ? '' : String(namespace.orgId),
    region: namespace.region === LEGACY_TENANT_KEY ? '' : String(namespace.region),
  };
}
