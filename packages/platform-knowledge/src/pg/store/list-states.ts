/** 覆盖矩阵供数（只读精简行）的 PG 版：指定状态的全部记录，不分页（不受 listByStates 的
 *  500 条上限截断）；只取展开事实行所需的列。与 SQLite 口 store.ts:2076 listStatesLean 同语义：
 *  - 状态去重后全量取回，按 id、revision 倒序；
 *  - 租户口径与 listByStates 相同：带归属的行必须一致，NULL 旧行在未提供对应过滤值时可见；
 *  - cardMeta 用 JSON 切片取值：SQLite 口是 json_extract(r.body,'$.cardMeta')，PG 侧 body 是
 *    TEXT 原字节（ADR-0007 D7），读整行后在 JS 里 JSON.parse 取 cardMeta，不转 jsonb。
 */
import type { State } from '../../schema.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

export function listStatesLean(
  conn: PgKnowledgeConn,
  states: readonly State[],
  tenant?: { orgId?: string; region?: string },
): Array<{ pluginId: string; knowledgeId: string; revision: number; state: State; cardMeta: unknown }> {
  const stateList = [...new Set(states)];
  if (stateList.length === 0) return [];
  // 租户/区域来自可信上下文；NULL 旧行与 v21 的「未声明」隔离行 '' 仅在对应过滤值提供时按旧口径可见。
  const orgClause = tenant?.orgId !== undefined ? "AND (r.org_id=? OR r.org_id IS NULL OR r.org_id='')" : '';
  const regionClause = tenant?.region !== undefined ? "AND (r.region=? OR r.region IS NULL OR r.region='')" : '';
  const args: unknown[] = [...stateList];
  if (tenant?.orgId !== undefined) args.push(tenant.orgId);
  if (tenant?.region !== undefined) args.push(tenant.region);
  const rows = conn.query(
    `SELECT r.id,r.revision,r.state,r.plugin_id,r.body FROM knowledge_revisions r WHERE r.state IN (${stateList.map(() => '?').join(',')})
      ${orgClause} ${regionClause} ORDER BY r.id,r.revision DESC`,
    args,
  );
  return rows.map((row: PgRow) => {
    let cardMeta: unknown = null;
    try {
      const parsed = JSON.parse(String(row.body)) as { cardMeta?: unknown } | null;
      cardMeta = parsed?.cardMeta === undefined ? null : parsed.cardMeta;
    } catch {
      cardMeta = null;
    }
    return {
      pluginId: String(row.plugin_id ?? ''),
      knowledgeId: String(row.id),
      revision: Number(row.revision),
      state: String(row.state) as State,
      cardMeta,
    };
  });
}
