/** 决定包的持久化（decision-package-store）：decision_packages 一张表的读写。document 列存
 *  决定包的规范化 JSON 字符串，模块不解释其内容；到期查询只认 PENDING/ESCALATED。
 *  全部函数收 db 参数，供 PlatformStore 一行委托；多语句方法不自带事务。 */
import type { PgConnection } from './pg/pg-connection.js';
import { PlatformError } from './registry.js';

/** 决定包状态的封闭枚举；只有 PENDING/ESCALATED 算未决。 */
export type DecisionPackageStatus = 'PENDING' | 'ESCALATED' | 'DECIDED' | 'EXPIRED' | 'WITHDRAWN';

/** decision_packages 一行的内存形态；可空列如实给 null，不补默认值。 */
export interface DecisionPackageRecord {
  packageId: string;
  runId: string;
  /** work_id 可空：决定包可以不绑定单个工作。 */
  workId: string | null;
  scenarioId: string;
  subject: string;
  status: DecisionPackageStatus;
  level: number;
  /** 到期时刻；null 表示不设到期，永不进入到期查询结果。 */
  validUntil: string | null;
  /** 决定包正文（规范化 JSON 字符串），模块原样存取。 */
  document: string;
  createdAt: string;
  updatedAt: string;
}

const STATUSES: readonly DecisionPackageStatus[] = ['PENDING', 'ESCALATED', 'DECIDED', 'EXPIRED', 'WITHDRAWN'];

/** 终态集合：只有这三个状态不再允许任何流转。 */
const TERMINAL_STATUSES: readonly DecisionPackageStatus[] = ['DECIDED', 'EXPIRED', 'WITHDRAWN'];

const isTerminalStatus = (status: DecisionPackageStatus): boolean => TERMINAL_STATUSES.includes(status);

/** 把行里的 status 收敛到封闭枚举；越界值在这里显式报错而不是悄悄带出去。 */
function statusOf(value: unknown): DecisionPackageStatus {
  const text = String(value);
  const hit = STATUSES.find((item) => item === text);
  if (hit === undefined) throw new PlatformError('DECISION_PACKAGE_DOCUMENT_INVALID', `status=${text}`);
  return hit;
}

/** decision_packages 一行的解码；可空列缺省如实给 null。 */
const decodeRow = (row: Record<string, unknown>): DecisionPackageRecord => ({
  packageId: String(row.package_id),
  runId: String(row.run_id),
  workId: row.work_id === null || row.work_id === undefined ? null : String(row.work_id),
  scenarioId: String(row.scenario_id),
  subject: String(row.subject),
  status: statusOf(row.status),
  level: Number(row.level),
  validUntil: row.valid_until === null || row.valid_until === undefined ? null : String(row.valid_until),
  document: String(row.document),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

/** 插入一条决定包；package_id 重复由主键当场拒绝。不自带事务。副作用：插一行。 */
export function decisionPackageInsert(db: PgConnection, record: DecisionPackageRecord): void {
  db.prepare(
    `INSERT INTO decision_packages(package_id,run_id,work_id,scenario_id,subject,status,level,valid_until,document,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    record.packageId, record.runId, record.workId, record.scenarioId, record.subject, record.status,
    record.level, record.validUntil, record.document, record.createdAt, record.updatedAt,
  );
}

/** 按 package_id 读取一条决定包；不存在返回 undefined。只读。 */
export function decisionPackageGet(db: PgConnection, packageId: string): DecisionPackageRecord | undefined {
  const row = db.prepare('SELECT * FROM decision_packages WHERE package_id=?').get(packageId);
  return row ? decodeRow(row) : undefined;
}

/** 按 package_id 整体更新 status/level/valid_until/document/updated_at；返回是否命中一行，
 *  不存在返回 false 且零写入。不自带事务。副作用：至多改一行。 */
export function decisionPackageSave(db: PgConnection, record: DecisionPackageRecord): boolean {
  const result = db.prepare(
    'UPDATE decision_packages SET status=?, level=?, valid_until=?, document=?, updated_at=? WHERE package_id=?',
  ).run(record.status, record.level, record.validUntil, record.document, record.updatedAt, record.packageId);
  return Number(result.changes) === 1;
}

/** 列出已到期且未决（PENDING/ESCALATED）的决定包，按 valid_until 升序、package_id 稳定排序；
 *  最多 limit 条，没有返回空数组。只读。 */
export function decisionPackageDue(db: PgConnection, now: string, limit: number): DecisionPackageRecord[] {
  const rows = db.prepare(
    "SELECT * FROM decision_packages WHERE status IN ('PENDING','ESCALATED') AND valid_until<=? ORDER BY valid_until, package_id LIMIT ?",
  ).all(now, limit);
  return rows.map((row) => decodeRow(row));
}

/** 带比对的整体更新：只有库内行仍是 expected 的 status 与 level 时才写入，返回 'SAVED'。
 *  命中 0 行时按 package_id 重读：行不存在或已到终态抛 DECISION_PACKAGE_CLOSED（调用方停止流转），
 *  行未决但状态或层级已被别人改过抛 DECISION_PACKAGE_CHANGED（调用方刷新后重试）。
 *  valid_until/document/updated_at 与 decisionPackageSave 同口径整列覆盖。不自带事务。副作用：至多改一行。 */
export function decisionPackageCompareAndSave(
  db: PgConnection,
  record: DecisionPackageRecord,
  expected: { status: DecisionPackageStatus; level: number },
): 'SAVED' {
  const result = db.prepare(
    'UPDATE decision_packages SET status=?, level=?, valid_until=?, document=?, updated_at=?'
    + ' WHERE package_id=? AND status=? AND level=?',
  ).run(
    record.status, record.level, record.validUntil, record.document, record.updatedAt,
    record.packageId, expected.status, expected.level,
  );
  if (Number(result.changes) === 1) return 'SAVED';
  const current = decisionPackageGet(db, record.packageId);
  if (current === undefined || isTerminalStatus(current.status)) {
    throw new PlatformError('DECISION_PACKAGE_CLOSED', record.packageId);
  }
  throw new PlatformError('DECISION_PACKAGE_CHANGED', record.packageId);
}

/** 到期候选的分页读取：未决（PENDING/ESCALATED）且 updated_at 不晚于 staleBefore，按 updated_at、
 *  package_id 键集排序；after 为上一页最后一行（updated_at 与 packageId），null 表示从头读。
 *  不设 valid_until 的包也参与（到期与否由内核判），最多 limit 条。只读。 */
export function decisionPackageDueOpen(
  db: PgConnection,
  staleBefore: string,
  after: { updatedAt: string; packageId: string } | null,
  limit: number,
): DecisionPackageRecord[] {
  const rows = after === null
    ? db.prepare(
      "SELECT * FROM decision_packages WHERE status IN ('PENDING','ESCALATED') AND updated_at<=?"
      + ' ORDER BY updated_at, package_id LIMIT ?',
    ).all(staleBefore, limit)
    : db.prepare(
      "SELECT * FROM decision_packages WHERE status IN ('PENDING','ESCALATED') AND updated_at<=?"
      + ' AND (updated_at>? OR (updated_at=? AND package_id>?))'
      + ' ORDER BY updated_at, package_id LIMIT ?',
    ).all(staleBefore, after.updatedAt, after.updatedAt, after.packageId, limit);
  return rows.map((row) => decodeRow(row));
}

/** 某 Run 的全部决定包，按 created_at、package_id 升序；没有返回空数组。只读。 */
export function decisionPackageListByRun(db: PgConnection, runId: string): DecisionPackageRecord[] {
  const rows = db.prepare('SELECT * FROM decision_packages WHERE run_id=? ORDER BY created_at, package_id')
    .all(runId);
  return rows.map((row) => decodeRow(row));
}

/** 全部未决（PENDING/ESCALATED）决定包，按 created_at、package_id 升序；没有返回空数组。只读。 */
export function decisionPackageListOpen(db: PgConnection): DecisionPackageRecord[] {
  const rows = db.prepare(
    "SELECT * FROM decision_packages WHERE status IN ('PENDING','ESCALATED') ORDER BY created_at, package_id",
  ).all();
  return rows.map((row) => decodeRow(row));
}

/** 查询入参：各筛选条件可选、互相叠加（AND）；status 传 'OPEN' 表示伪状态，即 PENDING 或
 *  ESCALATED。limit/offset 必填，窗口越界由查询当场拒绝。 */
export interface DecisionPackageQuery {
  runId?: string;
  workId?: string;
  status?: DecisionPackageStatus | 'OPEN';
  /** 候选人；匹配 document 里 routing.assignees 数组的任一元素。 */
  assignee?: string;
  limit: number;
  offset: number;
}

/** 一页结果：当页行按调用方的排序给出，total 是忽略窗口后的命中总数。 */
export interface DecisionPackagePage {
  items: DecisionPackageRecord[];
  total: number;
}

/** 单页上限；与到期查询不同，这里是人工翻页入口，超过上限直接拒绝而不截断。 */
const QUERY_LIMIT_MAX = 200;

/** 未决的 SQL 片段，与模块顶部「只有 PENDING/ESCALATED 算未决」一致。 */
const OPEN_STATUS_CLAUSE = "status IN ('PENDING','ESCALATED')";

/** 候选人匹配：document 不是合法 JSON、或 routing.assignees 不是数组时等价于没有候选人。
 *  SQLite 的 json_valid/json_each 在 PG 侧用 pg_input_is_valid + jsonb_array_elements_text 表达；
 *  嵌套 CASE 保证非法 JSON 不会被强转。 */
const ASSIGNEE_CLAUSE = 'EXISTS (SELECT 1 FROM jsonb_array_elements_text('
  + "CASE WHEN pg_input_is_valid(decision_packages.document,'jsonb')"
  + " THEN CASE WHEN jsonb_typeof(decision_packages.document::jsonb->'routing'->'assignees')='array'"
  + " THEN decision_packages.document::jsonb->'routing'->'assignees' END END) AS t(assignee)"
  + ' WHERE assignee=?)';

/** 窗口校验：limit 必须 1..200、offset 必须 ≥ 0 的整数，越界以字段名报错。 */
function assertQueryWindow(limit: number, offset: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > QUERY_LIMIT_MAX) {
    throw new PlatformError('DECISION_PACKAGE_QUERY_INVALID', 'limit');
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new PlatformError('DECISION_PACKAGE_QUERY_INVALID', 'offset');
  }
}

/** 把可选条件拼成 WHERE 子句与参数，顺序固定，便于总数与当页共用同一份条件。 */
function queryFilter(query: DecisionPackageQuery): { where: string; params: (string | number)[] } {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (query.runId !== undefined) {
    clauses.push('run_id=?');
    params.push(query.runId);
  }
  if (query.workId !== undefined) {
    clauses.push('work_id=?');
    params.push(query.workId);
  }
  if (query.status === 'OPEN') {
    clauses.push(OPEN_STATUS_CLAUSE);
  } else if (query.status !== undefined) {
    clauses.push('status=?');
    params.push(query.status);
  }
  if (query.assignee !== undefined) {
    clauses.push(ASSIGNEE_CLAUSE);
    params.push(query.assignee);
  }
  return { where: clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`, params };
}

/** 共用的一页读取：同一份条件先数总数再取当页，两者之间不加锁、不自带事务。只读。 */
function queryPage(
  db: PgConnection,
  query: DecisionPackageQuery,
  orderBy: string,
): DecisionPackagePage {
  assertQueryWindow(query.limit, query.offset);
  const { where, params } = queryFilter(query);
  const counted = db.prepare(`SELECT COUNT(*) AS total FROM decision_packages${where}`).get(...params);
  const total = Number(counted?.total ?? 0);
  const rows = db.prepare(
    `SELECT * FROM decision_packages${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
  ).all(...params, query.limit, query.offset);
  return { items: rows.map((row) => decodeRow(row)), total };
}

/** 按 run/work/status/assignee 组合筛选并分页，条件之间是 AND；排序 created_at 降序、package_id
 *  升序，total 是过滤后、窗口前的命中总数。limit 1..200、offset ≥ 0，越界抛
 *  DECISION_PACKAGE_QUERY_INVALID（message 为越界字段名）。只读。 */
export function decisionPackageQuery(db: PgConnection, query: DecisionPackageQuery): DecisionPackagePage {
  return queryPage(db, query, 'created_at DESC, package_id ASC');
}

/** 某人的未决待办：PENDING/ESCALATED 且 routing.assignees 含该人，按 valid_until、created_at、
 *  package_id 升序（最早到期在前，valid_until 为 null 的按 SQLite 升序排在最前）；窗口规则与
 *  total 语义同 decisionPackageQuery。只读。 */
export function decisionPackageListForAssignee(
  db: PgConnection,
  assignee: string,
  limit: number,
  offset: number,
): DecisionPackagePage {
  return queryPage(db, { status: 'OPEN', assignee, limit, offset }, 'valid_until, created_at, package_id');
}
