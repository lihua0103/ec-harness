/** 操作审计读口（按动作 / 目标筛选并分页）：只读 audit_events，按 sequence 倒序给一页与筛选后的
 *  总数。与 store.auditList 同口径的条目形状，多出 action / target 两个等值过滤。本模块不开库、
 *  不写行；筛选与分页参数全部下推到 SQL 并参数化。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { AuditEntry } from '../store.js';
import type { AuditListPage } from './audit-routes.js';

/** 读口入参：action / target 缺省即不过滤，limit / offset 缺省分别为 50 / 0。 */
export interface OperationAuditQuery {
  action?: string;
  target?: string;
  offset?: number;
  limit?: number;
}

/** 每页缺省条数。 */
const DEFAULT_LIMIT = 50;
/** 每页上限：超出按上限收，不拒绝请求。 */
const MAX_LIMIT = 200;

/** audit_events 一行的解码：details 从 JSON 文本还原，correlation_id 为空时不带该字段，
 *  与 store 的读口同一形状。 */
const decodeRow = (row: Record<string, unknown>): AuditEntry => ({
  sequence: Number(row.sequence),
  actor: String(row.actor),
  action: String(row.action),
  target: String(row.target),
  details: JSON.parse(String(row.details)),
  createdAt: String(row.created_at),
  ...(row.correlation_id ? { correlationId: String(row.correlation_id) } : {}),
});

/** 等值筛选值：未给与空串按「不过滤」处理，返回 undefined 表示跳过该条件。 */
const filterValue = (value: string | undefined): string | undefined =>
  value === undefined || value === '' ? undefined : value;

/** 每页条数：缺省 50，超出上限按 200 截断；非正整数按缺省处理。 */
const pageLimit = (limit: number | undefined): number => {
  if (limit === undefined || !Number.isSafeInteger(limit) || limit < 1) return DEFAULT_LIMIT;
  return Math.min(limit, MAX_LIMIT);
};

/** 跳过的条数：缺省 0；非非负安全整数按 0 处理。 */
const pageOffset = (offset: number | undefined): number => {
  if (offset === undefined || !Number.isSafeInteger(offset) || offset < 0) return 0;
  return offset;
};

/** 拼 WHERE 子句与占位参数：只产出等值条件，调用方输入一律走占位符。 */
const whereOf = (query: OperationAuditQuery): { clause: string; values: string[] } => {
  const conditions: string[] = [];
  const values: string[] = [];
  const pushEquals = (column: string, value: string | undefined): void => {
    const filter = filterValue(value);
    if (filter === undefined) return;
    conditions.push(`${column}=?`);
    values.push(filter);
  };
  pushEquals('action', query.action);
  pushEquals('target', query.target);
  return { clause: conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`, values };
};

/** 按 action / target 等值筛选后倒序分页，total 为筛选后的总数；items 与 total 在同一个只读
 *  事务里读出，是同一快照。空串条件等同未给。只读：不写库、不改行。 */
export function listOperationAudit(db: PgConnection, query: OperationAuditQuery): AuditListPage {
  const limit = pageLimit(query.limit);
  const offset = pageOffset(query.offset);
  const { clause, values } = whereOf(query);
  const page = (): AuditListPage => {
    const total = Number(
      (db.prepare(`SELECT COUNT(*) AS count FROM audit_events${clause}`).get(...values) as { count: number }).count,
    );
    const rows = db
      .prepare(`SELECT * FROM audit_events${clause} ORDER BY sequence DESC LIMIT ? OFFSET ?`)
      .all(...values, limit, offset) as Array<Record<string, unknown>>;
    return { items: rows.map(decodeRow), total };
  };
  // 已在外部事务里时直接读：外层事务本身就是这份快照，不再嵌套开启。
  if (db.isTransaction) return page();
  db.exec('BEGIN DEFERRED');
  try {
    const result = page();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
