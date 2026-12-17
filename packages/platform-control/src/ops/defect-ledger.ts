/** 缺陷台账（OPS-04 / REG-08）：把已定位根因的缺陷在代码内登记——缺陷编号、根因结论、
 *  复现用例引用与状态一行一条。用途：门禁挂死这类「已复现修复」的根因结论不再只留在
 *  测试注释里，而是可查询的台账事实，供审计与回归对照。
 *
 *  载体：control 库 defect_ledger 表（DDL 与 pg/control-schema.sql / pg/schema-ladder.sql
 *  同文，三方一致由 CTL-SCH-01 对表集合核对）。登记幂等：同编号重复登记不覆盖、不写第二行
 *  （首次登记为准），读回既有行。 */
import { identifier, PlatformError } from '../registry.js';
import type { PgConnection } from '../pg/pg-connection.js';

/** 缺陷状态的封闭枚举：OPEN（已登记待修）、FIXED（已修复未复现确认）、VERIFIED（复现修复
 *  已确认）、CLOSED（归档）。REG-08 一例按复现修复事实登记为 VERIFIED。 */
export type DefectStatus = 'OPEN' | 'FIXED' | 'VERIFIED' | 'CLOSED';

export const DEFECT_STATUSES: readonly DefectStatus[] = ['OPEN', 'FIXED', 'VERIFIED', 'CLOSED'];

/** 台账一行：缺陷编号为主键，复现用例引用是测试文件与用例名的清单（JSON 数组落库）。 */
export interface DefectLedgerEntry {
  defectId: string;
  rootCause: string;
  reproRefs: readonly string[];
  status: DefectStatus;
  recordedBy: string;
  recordedAt: string;
}

/** 登记入参：recordedBy 由服务层从主体补齐，recordedAt 由存储层取当前时刻。 */
export interface DefectRecordInput {
  defectId: string;
  rootCause: string;
  reproRefs?: readonly string[];
  status?: DefectStatus;
}

/** 建表 DDL 原文；与 pg/control-schema.sql 中同名表逐字段一致，可重放。 */
export const DEFECT_LEDGER_SCHEMA_DDL = `
    -- OPS-04 / REG-08 缺陷台账：一行一个已定位根因的缺陷；登记幂等（同编号只写一次）。
    CREATE TABLE IF NOT EXISTS defect_ledger(
      defect_id TEXT PRIMARY KEY,
      root_cause TEXT NOT NULL,
      repro_refs TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('OPEN','FIXED','VERIFIED','CLOSED')),
      recorded_by TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
`;

/** 建表；重复执行无副作用。 */
export function applyDefectLedgerSchema(db: PgConnection): void {
  db.exec(DEFECT_LEDGER_SCHEMA_DDL);
}

const LEDGER_COLUMNS = 'defect_id,root_cause,repro_refs,status,recorded_by,recorded_at';

const isStatus = (value: unknown): value is DefectStatus =>
  typeof value === 'string' && DEFECT_STATUSES.some((status) => status === value);

/** 台账入口的编号校验：底层通用标识错误统一映射为台账输入错误（业务口径），原始错误
 *  挂在 cause 上供诊断；其余错误原样穿透，绝不吞错。 */
const ledgerIdentifier = (value: unknown): string => {
  try {
    return identifier(value);
  } catch (error) {
    if (error instanceof PlatformError && error.code === 'PLATFORM_IDENTIFIER_INVALID') {
      const wrapped = new PlatformError('DEFECT_LEDGER_INPUT_INVALID', `defectId: ${String(value)}`);
      wrapped.cause = error;
      throw wrapped;
    }
    throw error;
  }
};

/** 登记前的封闭校验：编号形状、根因结论非空、复现引用逐条非空、状态封闭。不合法抛
 *  DEFECT_LEDGER_INPUT_INVALID（零写入，发生在任何 DB 访问之前）。 */
function assertRecord(input: DefectRecordInput): { defectId: string; reproRefs: readonly string[]; status: DefectStatus } {
  const defectId = ledgerIdentifier(input.defectId);
  if (typeof input.rootCause !== 'string' || !input.rootCause.trim()) {
    throw new PlatformError('DEFECT_LEDGER_INPUT_INVALID', 'rootCause');
  }
  const reproRefs = input.reproRefs ?? [];
  if (!Array.isArray(reproRefs) || reproRefs.some((ref) => typeof ref !== 'string' || !ref.trim())) {
    throw new PlatformError('DEFECT_LEDGER_INPUT_INVALID', 'reproRefs');
  }
  if (input.status !== undefined && !isStatus(input.status)) {
    throw new PlatformError('DEFECT_LEDGER_INPUT_INVALID', `status: ${String(input.status)}`);
  }
  return { defectId, reproRefs, status: input.status ?? 'OPEN' };
}

const toEntry = (row: Record<string, unknown>): DefectLedgerEntry => ({
  defectId: String(row.defect_id),
  rootCause: String(row.root_cause),
  reproRefs: JSON.parse(String(row.repro_refs)) as string[],
  status: String(row.status) as DefectStatus,
  recordedBy: String(row.recorded_by),
  recordedAt: String(row.recorded_at),
});

/** 幂等登记一条缺陷：同编号已有行时原样读回（created=false），不覆盖首次登记。
 *  副作用：可能插入一行。 */
export function recordDefect(
  db: PgConnection,
  input: DefectRecordInput,
  recordedBy: string,
  recordedAt: string = new Date().toISOString(),
): { entry: DefectLedgerEntry; created: boolean } {
  const { defectId, reproRefs, status } = assertRecord(input);
  if (typeof recordedBy !== 'string' || !recordedBy.trim()) {
    throw new PlatformError('DEFECT_LEDGER_INPUT_INVALID', 'recordedBy');
  }
  const result = db.prepare(
    `INSERT INTO defect_ledger(${LEDGER_COLUMNS}) VALUES(?,?,?,?,?,?)
     ON CONFLICT(defect_id) DO NOTHING`,
  ).run(defectId, input.rootCause, JSON.stringify(reproRefs), status, recordedBy, recordedAt);
  const existing = db.prepare(`SELECT ${LEDGER_COLUMNS} FROM defect_ledger WHERE defect_id=?`).get(defectId);
  if (existing === undefined) throw new PlatformError('DEFECT_LEDGER_INPUT_INVALID', defectId);
  return { entry: toEntry(existing), created: Number(result.changes) > 0 };
}

/** 按编号取一条缺陷；未登记返回 undefined。只读；编号不合法同样按台账输入错误拒绝。 */
export function defectOf(db: PgConnection, defectId: string): DefectLedgerEntry | undefined {
  const row = db.prepare(`SELECT ${LEDGER_COLUMNS} FROM defect_ledger WHERE defect_id=?`).get(ledgerIdentifier(defectId));
  return row === undefined ? undefined : toEntry(row);
}

/** 全部缺陷（按编号稳定排序）。只读。 */
export function listDefects(db: PgConnection): DefectLedgerEntry[] {
  return db.prepare(`SELECT ${LEDGER_COLUMNS} FROM defect_ledger ORDER BY defect_id`).all()
    .map((row) => toEntry(row));
}
