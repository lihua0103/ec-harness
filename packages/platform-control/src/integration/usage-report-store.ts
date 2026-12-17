/** WB-07 / ENT-07 用量报告的持久化（usage-report-store）：usage_reports 一张表的读写。
 *  按 Work + 来源 + report_id 幂等：摘要相同视为重复上报，摘要不同视为冲突，都不写第二行。
 *  全部函数收 db 参数，供服务层一行委托；不自带事务。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** usage_reports 一行的内存形态；payload 是上报正文的规范 JSON 原文。 */
export interface UsageReportRecord {
  reportId: string;
  tenantId: string;
  projectId: string;
  workId: string;
  /** 关联的 Run；来源没给时为 null。 */
  runId: string | null;
  /** 上报来源（如外部回执通道名），与 work_id、report_id 一起构成幂等键。 */
  source: string;
  /** 上报时的临床角色；来源没给时为 null。 */
  roleId: string | null;
  /** 模型标识与版本；来源没给时为 null。 */
  modelId: string | null;
  modelVersion: string | null;
  /** COMPLETE 表示本次报告观测齐全，PARTIAL 表示有缺项。 */
  completeness: 'COMPLETE' | 'PARTIAL';
  /** 上报正文的规范 JSON 原文。 */
  payload: string;
  /** payload 的 sha256 十六进制摘要，用于判同与判冲突。 */
  payloadDigest: string;
  /** 来源自称的报告时间。 */
  reportedAt: string;
  /** 控制面收到报告的时间。 */
  receivedAt: string;
}

/** 项目读口一页的默认条数；服务层翻页按同一页宽判断是否读完。 */
export const USAGE_REPORT_PAGE_SIZE = 500;

const nullableText = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/** usage_reports 一行的解码；可空列如实给 null。 */
const decodeRow = (row: Record<string, unknown>): UsageReportRecord => ({
  reportId: String(row.report_id),
  tenantId: String(row.tenant_id),
  projectId: String(row.project_id),
  workId: String(row.work_id),
  runId: nullableText(row.run_id),
  source: String(row.source),
  roleId: nullableText(row.role_id),
  modelId: nullableText(row.model_id),
  modelVersion: nullableText(row.model_version),
  completeness: String(row.completeness) as UsageReportRecord['completeness'],
  payload: String(row.payload),
  payloadDigest: String(row.payload_digest),
  reportedAt: String(row.reported_at),
  receivedAt: String(row.received_at),
});

/** 写入一条用量报告，按 work_id + source + report_id 幂等。
 *
 *  @returns 'INSERTED' 新写入；'SAME' 同一报告摘要相同，不写；'CONFLICT' 同一报告摘要不同，不写。
 *  副作用：INSERTED 时插入一行，其余情况不写库。
 *  并发同号时由复合主键裁决：ON CONFLICT DO NOTHING 让第二条写入静默落空，
 *  再回查该键的摘要判同/判冲突，不向调用方抛原生 SQLITE_CONSTRAINT。 */
export function usageReportInsert(
  db: PgConnection,
  record: UsageReportRecord,
): 'INSERTED' | 'SAME' | 'CONFLICT' {
  const inserted = db.prepare(
    `INSERT INTO usage_reports(report_id,tenant_id,project_id,work_id,run_id,source,role_id,
       model_id,model_version,completeness,payload,payload_digest,reported_at,received_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(work_id, source, report_id) DO NOTHING`,
  ).run(
    record.reportId, record.tenantId, record.projectId, record.workId, record.runId, record.source,
    record.roleId, record.modelId, record.modelVersion, record.completeness, record.payload,
    record.payloadDigest, record.reportedAt, record.receivedAt,
  );
  if (Number(inserted.changes) > 0) return 'INSERTED';
  const existing = db
    .prepare('SELECT payload_digest FROM usage_reports WHERE work_id=? AND source=? AND report_id=?')
    .get(record.workId, record.source, record.reportId);
  return String(existing?.payload_digest) === record.payloadDigest ? 'SAME' : 'CONFLICT';
}

/** 某 Work 的全部用量报告，按 reported_at、report_id 升序；没有返回空数组。只读。 */
export function usageReportsForWork(db: PgConnection, workId: string): UsageReportRecord[] {
  const rows = db.prepare(
    'SELECT * FROM usage_reports WHERE work_id=? ORDER BY reported_at, report_id',
  ).all(workId);
  return rows.map((row) => decodeRow(row));
}

/** 某项目的一页用量报告，按 received_at、report_id 降序，跳过前 offset 条、最多 limit 条；
 *  没有返回空数组。offset 让调用方能翻页读全，不被单页截断。只读。 */
export function usageReportsForProject(
  db: PgConnection,
  projectId: string,
  limit = USAGE_REPORT_PAGE_SIZE,
  offset = 0,
): UsageReportRecord[] {
  const rows = db.prepare(
    'SELECT * FROM usage_reports WHERE project_id=? ORDER BY received_at DESC, report_id DESC LIMIT ? OFFSET ?',
  ).all(projectId, limit, offset);
  return rows.map((row) => decodeRow(row));
}
