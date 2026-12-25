/** 自主审计事实流的持久化（autonomy-audit-store）：autonomy_audit_events 只追加表的读写。
 *  sequence 由库内 AUTOINCREMENT 分配并保序，event_id 由 UNIQUE 去重；重复追加按幂等处理，
 *  不写第二行、返回既有行的 sequence。全部函数收 db 参数，供 PlatformStore 一行委托；不自带事务。 */
import type { PgConnection } from './pg/pg-connection.js';
import { PlatformError } from './registry.js';

/** 追加时的审计事实；event_id 是幂等键，可空事实列如实给 null。 */
export interface AutonomyAuditRecord {
  eventId: string;
  traceId: string | null;
  eventType: string;
  tenantId: string | null;
  actor: string | null;
  action: string | null;
  autonomyLevel: string | null;
  /** 依据的规范化 JSON 文本（如 ["POLICY:P-1"]）；省略时由 document 的 basis 数组派生，
   *  旧调用方与旧记录都无需改动。 */
  basis?: string | null;
  outcome: string | null;
  /** 事实发生时刻（ISO 文本），区间查询按它做闭区间过滤。 */
  at: string;
  /** 事件正文（JSON 字符串），模块原样存取。 */
  document: string;
}

/** 读回形态：审计事实加库内分配的 sequence。 */
export interface AutonomyAuditRow extends AutonomyAuditRecord {
  sequence: number;
}

/** 过滤条件：可选等值过滤与 at 的闭区间。
 *  tenantId / actor / action / autonomyLevel / basis 五个等值条件同样下推到 SQL（列在表上，不需要解 document）。
 *  basis 按该列的规范化 JSON 文本等值过滤（如 '["POLICY:P-1"]'）。
 *  等值条件给空串（或纯空白）时按未传处理；eventTypes 空清单按未传处理。 */
export interface AutonomyAuditFilterQuery {
  traceId?: string;
  /** 单值事件类型，按等值过滤。 */
  eventType?: string;
  /** 多值事件类型，非空清单按 IN 过滤；与 eventType 同时给出时两个条件同时生效。 */
  eventTypes?: readonly string[];
  tenantId?: string;
  actor?: string;
  action?: string;
  /** 档位列（autonomy_level）等值过滤。 */
  autonomyLevel?: string;
  /** 依据列（basis）的规范化 JSON 文本等值过滤。 */
  basis?: string;
  from?: string;
  to?: string;
}

/** 列表查询条件：过滤条件加分页，limit 必填、offset 可选。 */
export interface AutonomyAuditQuery extends AutonomyAuditFilterQuery {
  limit: number;
  offset?: number;
}

const nullableText = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/** autonomy_audit_events 一行的解码；可空列如实给 null。
 *  basis 列有值时才带上该键，旧记录（列为 NULL）保持既有行形状。 */
const decodeRow = (row: Record<string, unknown>): AutonomyAuditRow => ({
  sequence: Number(row.sequence),
  eventId: String(row.event_id),
  traceId: nullableText(row.trace_id),
  eventType: String(row.event_type),
  tenantId: nullableText(row.tenant_id),
  actor: nullableText(row.actor),
  action: nullableText(row.action),
  autonomyLevel: nullableText(row.autonomy_level),
  outcome: nullableText(row.outcome),
  at: String(row.at),
  document: String(row.document),
  ...(row.basis === null || row.basis === undefined ? {} : { basis: String(row.basis) }),
});

/** 依据列的落库文本：调用方显式给出时原样使用；否则从事件正文的 basis 数组派生 JSON 文本。
 *  正文不是对象、basis 不是字符串数组时给 null（旧调用方与损坏正文都不阻断写入）。 */
export function basisColumnText(record: AutonomyAuditRecord): string | null {
  if (record.basis !== undefined) return record.basis;
  let parsed: unknown;
  try {
    parsed = JSON.parse(record.document);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const basis = (parsed as Record<string, unknown>).basis;
  if (!Array.isArray(basis) || !basis.every((item) => typeof item === 'string')) return null;
  return JSON.stringify(basis);
}

/** 存量库补 basis 列；列已有则不动，重复执行无副作用。
 *  第 5 级阶梯不收敛，旧库靠首次写入时按需补列。
 *  列探测用 information_schema（PG 无 PRAGMA，同 misc-crud.ts 的 revision 补列写法）。 */
const ensureBasisColumn = (db: PgConnection): void => {
  const columns = db
    .prepare("SELECT 1 AS hit FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='autonomy_audit_events' AND column_name='basis'")
    .all();
  if (columns.length === 0) {
    db.exec('ALTER TABLE autonomy_audit_events ADD COLUMN basis TEXT');
  }
};

/** 追加一条审计事实，返回该事实的 sequence：新写入时为库内新分配的号，event_id 已存在时
 *  不写第二行、也不抛原始 UNIQUE 错误，返回既有行的 sequence（同一条事实重放幂等）。
 *  不自带事务。副作用：至多插一行。 */
export function autonomyAuditAppend(db: PgConnection, record: AutonomyAuditRecord): number {
  ensureBasisColumn(db);
  const inserted = db.prepare(
    `INSERT INTO autonomy_audit_events(event_id,trace_id,event_type,tenant_id,actor,action,autonomy_level,basis,outcome,at,document)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(event_id) DO NOTHING RETURNING sequence`,
  ).get(
    record.eventId, record.traceId, record.eventType, record.tenantId, record.actor, record.action,
    record.autonomyLevel, basisColumnText(record), record.outcome, record.at, record.document,
  ) as { sequence: unknown } | undefined;
  if (inserted !== undefined) return Number(inserted.sequence);
  const existing = autonomyAuditGet(db, record.eventId);
  if (existing === undefined) throw new Error(`audit append lost the existing row for event_id=${record.eventId}`);
  return existing.sequence;
}

/** 按 event_id 读取一条审计事实；不存在返回 undefined。只读。 */
export function autonomyAuditGet(db: PgConnection, eventId: string): AutonomyAuditRow | undefined {
  const row = db.prepare('SELECT * FROM autonomy_audit_events WHERE event_id=?').get(eventId);
  return row ? decodeRow(row) : undefined;
}

/** 等值筛选值：空串与纯空白按「未传」处理，返回 undefined 表示跳过该条件。 */
const filterValue = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === '' ? undefined : value;

/** 多值筛选：去掉空串与纯空白项后去重保序；空清单按「未传」处理。 */
const filterValues = (values: readonly string[] | undefined): string[] => {
  if (values === undefined) return [];
  return [...new Set(values.filter((value) => value.trim() !== ''))];
};

/** 校验分页参数：limit 必须是正整数，offset 若给出必须是非负整数；不合法抛 AUTONOMY_AUDIT_QUERY_INVALID。 */
const assertPage = (query: AutonomyAuditQuery): void => {
  if (!Number.isSafeInteger(query.limit) || query.limit < 1) {
    throw new PlatformError('AUTONOMY_AUDIT_QUERY_INVALID', `limit=${String(query.limit)}`);
  }
  if (query.offset !== undefined && (!Number.isSafeInteger(query.offset) || query.offset < 0)) {
    throw new PlatformError('AUTONOMY_AUDIT_QUERY_INVALID', `offset=${String(query.offset)}`);
  }
};

/** 由过滤条件拼出 WHERE 子句与参数：列表与总数共用，保证两边同口径。 */
const buildWhere = (query: AutonomyAuditFilterQuery): { clause: string; values: Array<string | number> } => {
  const where: string[] = [];
  const values: Array<string | number> = [];
  const pushEquals = (column: string, value: string | undefined): void => {
    const filter = filterValue(value);
    if (filter === undefined) return;
    where.push(`${column}=?`);
    values.push(filter);
  };
  pushEquals('trace_id', query.traceId);
  pushEquals('event_type', query.eventType);
  const eventTypes = filterValues(query.eventTypes);
  if (eventTypes.length > 0) {
    where.push(`event_type IN (${eventTypes.map(() => '?').join(',')})`);
    values.push(...eventTypes);
  }
  pushEquals('tenant_id', query.tenantId);
  pushEquals('actor', query.actor);
  pushEquals('action', query.action);
  pushEquals('autonomy_level', query.autonomyLevel);
  pushEquals('basis', query.basis);
  const from = filterValue(query.from);
  if (from !== undefined) {
    where.push('at>=?');
    values.push(from);
  }
  const to = filterValue(query.to);
  if (to !== undefined) {
    where.push('at<=?');
    values.push(to);
  }
  return { clause: where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`, values };
};

/** 按可选条件（trace_id / event_type 或 eventTypes 多值 / tenant_id / actor / action /
 *  autonomy_level / basis 等值、at 闭区间）列出审计事实，按 sequence 倒序，最多 limit 条、
 *  可跳 offset 条；没有返回空数组。条件全部下推到 SQL。空串筛选等同未传；
 *  limit / offset 不合法抛 AUTONOMY_AUDIT_QUERY_INVALID。 */
export function autonomyAuditList(db: PgConnection, query: AutonomyAuditQuery): AutonomyAuditRow[] {
  assertPage(query);
  const { clause, values } = buildWhere(query);
  const rows = db.prepare(
    `SELECT * FROM autonomy_audit_events${clause} ORDER BY sequence DESC LIMIT ? OFFSET ?`,
  ).all(...values, query.limit, query.offset ?? 0);
  return rows.map((row) => decodeRow(row));
}

/** 同 autonomyAuditList 过滤条件下的总条数（不分页），没有命中返回 0。条件全部下推到 SQL，
 *  与列表共用同一 WHERE 拼装。只读。 */
export function autonomyAuditCount(db: PgConnection, query: AutonomyAuditFilterQuery = {}): number {
  const { clause, values } = buildWhere(query);
  const row = db.prepare(`SELECT COUNT(*) AS count FROM autonomy_audit_events${clause}`).get(...values);
  return Number(row?.count ?? 0);
}

/** 四要素齐全率的 SQL 聚合口径（C-13）：不再全表载入 JS 统计。total 为命中行数；complete 为
 *  actor/level/outcome 非空文本、basis 非空数组（canonicalJson 的 '[]' 之外）、且 trace_id 不带
 *  audit-recorder 的 :defaults= 兜底留痕标记（留痕要素按合同视为不齐全）的行数。corrupted 在
 *  SQL 口径恒为 0（document NOT NULL；行级损坏由完整性检查点的逐行校验负责，不走本读口）。
 *  条件全部下推 SQL，租户条件经 buildWhere 同口径生效。只读。 */
export function autonomyAuditCompletenessStats(
  db: PgConnection,
  query: AutonomyAuditFilterQuery = {},
): { total: number; complete: number; corrupted: number } {
  const { clause, values } = buildWhere(query);
  const row = db.prepare(
    `SELECT COUNT(*) AS "total",
       COALESCE(SUM(CASE WHEN actor IS NOT NULL AND actor <> ''
          AND autonomy_level IS NOT NULL AND autonomy_level <> ''
          AND outcome IS NOT NULL AND outcome <> ''
          AND basis IS NOT NULL AND basis <> '' AND basis <> '[]'
          AND (trace_id IS NULL OR trace_id NOT LIKE '%:defaults=%')
         THEN 1 ELSE 0 END), 0) AS "complete"
     FROM autonomy_audit_events${clause}`,
  ).get(...values) as { total: number | string; complete: number | string } | undefined;
  return { total: Number(row?.total ?? 0), complete: Number(row?.complete ?? 0), corrupted: 0 };
}
