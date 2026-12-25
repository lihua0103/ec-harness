/** 操作审计读口（按动作 / 目标筛选并分页）：只读 audit_events，按 sequence 倒序给一页与筛选后的
 *  总数。与 store.auditList 同口径的条目形状，多出 action / target 两个等值过滤。本模块不开库、
 *  不写行；筛选与分页参数全部下推到 SQL 并参数化。
 *
 *  OPS-02 性能修复：
 *  - 不再每页包 BEGIN DEFERRED/COMMIT（两次额外桥往返）；页查询直接读，页数据实时。
 *  - 无筛选 total 走短 TTL 缓存（键为连接实例，TTL 可配，避免每页 COUNT(*) 全表扫描）；
 *    带过滤的 total 仍逐次统计，命中 (action,sequence) / (target,sequence) 索引。 */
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

/** 读口可选参数（测试可注入时钟与 TTL）：缺省 Date.now 与 AUDIT_TOTAL_CACHE_TTL_MS（未设 2000ms）。 */
export interface OperationAuditQueryOptions {
  now?: () => number;
  totalCacheTtlMs?: number;
}

/** 每页缺省条数。 */
const DEFAULT_LIMIT = 50;
/** 每页上限：超出按上限收，不拒绝请求。 */
const MAX_LIMIT = 200;
/** 无筛选 total 缓存缺省 TTL。 */
const DEFAULT_TOTAL_CACHE_TTL_MS = 2000;

/** 无筛选 total 短 TTL 缓存：每连接实例一条，TTL 内沿用；写入更新后最多滞后一个 TTL。 */
interface TotalCacheEntry { total: number; at: number }
const unfilteredTotalCache = new WeakMap<PgConnection, TotalCacheEntry>();

/** 环境变量 AUDIT_TOTAL_CACHE_TTL_MS → 非负安全整数；未设或非法回落缺省。 */
const totalCacheTtlFromEnv = (): number => {
  const raw = process.env.AUDIT_TOTAL_CACHE_TTL_MS;
  if (raw === undefined || raw === '') return DEFAULT_TOTAL_CACHE_TTL_MS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : DEFAULT_TOTAL_CACHE_TTL_MS;
};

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

/** 统计筛选后的行数（参数化）。 */
const countRows = (db: PgConnection, clause: string, values: readonly string[]): number =>
  Number((db.prepare(`SELECT COUNT(*) AS count FROM audit_events${clause}`).get(...values) as { count: number }).count);

/** 按 action / target 等值筛选后倒序分页，total 为筛选后的总数；空串条件等同未给。
 *  读页与 total 各自直读（不再显式事务）：无筛选 total 走短 TTL 缓存，过滤 total 逐次统计。只读。 */
export function listOperationAudit(
  db: PgConnection,
  query: OperationAuditQuery,
  options: OperationAuditQueryOptions = {},
): AuditListPage {
  const limit = pageLimit(query.limit);
  const offset = pageOffset(query.offset);
  const { clause, values } = whereOf(query);
  let total: number;
  if (clause === '') {
    const ttl = options.totalCacheTtlMs ?? totalCacheTtlFromEnv();
    const now = (options.now ?? Date.now)();
    const cached = unfilteredTotalCache.get(db);
    if (ttl > 0 && cached !== undefined && now >= cached.at && now - cached.at < ttl) {
      total = cached.total;
    } else {
      total = countRows(db, clause, values);
      if (ttl > 0) unfilteredTotalCache.set(db, { total, at: now });
    }
  } else {
    total = countRows(db, clause, values);
  }
  const rows = db
    .prepare(`SELECT * FROM audit_events${clause} ORDER BY sequence DESC LIMIT ? OFFSET ?`)
    .all(...values, limit, offset) as Array<Record<string, unknown>>;
  return { items: rows.map(decodeRow), total };
}
